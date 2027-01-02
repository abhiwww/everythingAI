/**
 * Market payments (Phase 1).
 *
 * Money movement model for a completed marketplace job:
 *  1. Customer creates an idempotent payment order for the agreed amount.
 *  2. Razorpay (or the local mock in tests) authorizes/captures the payment.
 *  3. Captured funds create exactly one payout credit for the worker net of
 *     the platform fee (10% by default; Gold members pay 0% while enabled).
 *  4. Credits are batched into payouts by the queue/export flow. Refunds
 *     reverse amounts and are audited; partial refunds remain explicit.
 *
 * The legacy in-memory demo "pay" action remains available only in local mode
 * and is never used when PostgreSQL is configured.
 */
import { Router, type Request } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db, isPostgresConfigured } from '../../db/index.js';
import { transaction, WorkflowError } from '../../db/transaction.js';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { asyncHandler } from '../../middleware/error.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import {
  captureProviderPayment,
  createProviderOrder,
  createProviderPayout,
  createProviderRefund,
  fetchProviderPayment,
  isMockPaymentsEnabled,
  mockPaymentSignature,
  selectedPaymentProvider,
  verifyProviderPayment,
  verifyWebhookSignature,
  type PaymentStatus,
} from './provider.js';
import { createNotification } from '../notifications/service.js';
import { enqueueJob, QUEUE_NAMES } from '../../lib/queue.js';
import { publishMarketEvent } from '../../lib/realtime.js';

const router = Router();

export interface MarketPayment {
  id: string;
  jobId: string;
  payerId: string;
  workerId: string;
  provider: string;
  status: PaymentStatus;
  amountPaise: number;
  feePaise: number;
  netPaise: number;
  currency: string;
  providerOrderId: string | null;
  providerPaymentId: string | null;
  idempotencyKey: string;
  failureCode: string | null;
  failureMessage: string | null;
  authorizedAt: string | Date | null;
  capturedAt: string | Date | null;
  refundedAt: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

function paymentFromRow(row: any): MarketPayment {
  return {
    id: row.id,
    jobId: row.job_id,
    payerId: row.payer_id,
    workerId: row.worker_id,
    provider: row.provider,
    status: row.status,
    amountPaise: Number(row.amount_paise),
    feePaise: Number(row.fee_paise ?? 0),
    netPaise: Number(row.net_paise),
    currency: row.currency ?? config.paymentCurrency,
    providerOrderId: row.provider_order_id ?? null,
    providerPaymentId: row.provider_payment_id ?? null,
    idempotencyKey: row.idempotency_key,
    failureCode: row.failure_code ?? null,
    failureMessage: row.failure_message ?? null,
    authorizedAt: row.authorized_at ?? null,
    capturedAt: row.captured_at ?? null,
    refundedAt: row.refunded_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicPayment(payment: MarketPayment) {
  return {
    id: payment.id,
    jobId: payment.jobId,
    payerId: payment.payerId,
    workerId: payment.workerId,
    provider: payment.provider,
    status: payment.status,
    amountPaise: payment.amountPaise,
    feePaise: payment.feePaise,
    netPaise: payment.netPaise,
    amount: payment.amountPaise / 100,
    fee: payment.feePaise / 100,
    net: payment.netPaise / 100,
    currency: payment.currency,
    providerOrderId: payment.providerOrderId,
    providerPaymentId: payment.providerPaymentId,
    failureCode: payment.failureCode,
    failureMessage: payment.failureMessage,
    authorizedAt: payment.authorizedAt,
    capturedAt: payment.capturedAt,
    refundedAt: payment.refundedAt,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

function assertPaymentsEnabled() {
  if (!config.featurePayments) {
    throw new WorkflowError(503, 'Payments are not enabled');
  }
}

function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new WorkflowError(400, 'Check the payment details and try again.');
  return result.data;
}

async function feeForPayer(q: any, payerId: string): Promise<number> {
  const member = (await q.query('SELECT enabled FROM market_memberships WHERE user_id = $1', [payerId])).rows[0];
  if (member?.enabled) return 0;
  return Math.min(10000, Math.max(0, Math.floor(config.paymentFeeBps)));
}

async function audit(q: any, actorId: string | null, action: string, subjectId: string | null, metadata: any) {
  await q.query(
    `INSERT INTO market_audit_events (actor_id, action, subject_type, subject_id, metadata)
     VALUES ($1, $2, 'payment', $3, $4::jsonb)`,
    [actorId, action, subjectId, JSON.stringify(metadata ?? {})],
  );
}

async function recordProviderEvent(
  q: any,
  input: {
    paymentId: string | null;
    provider: string;
    providerEventId: string | null;
    eventType: string;
    payload: unknown;
    signatureValid: boolean;
    processed?: boolean;
  },
) {
  const inserted = (await q.query(
    `INSERT INTO market_payment_events (payment_id, provider, provider_event_id, event_type, payload, signature_valid, processed_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
     ON CONFLICT (provider, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      input.paymentId,
      input.provider,
      input.providerEventId,
      input.eventType,
      JSON.stringify(input.payload ?? {}),
      input.signatureValid,
      input.processed ? new Date().toISOString() : null,
    ],
  )).rows[0];
  return Boolean(inserted);
}

async function settleCapturedPayment(q: any, payment: MarketPayment): Promise<MarketPayment> {
  // Exactly one payout credit per captured payment (unique payment_id).
  await q.query(
    `INSERT INTO market_payout_credits (id, payment_id, worker_id, amount_paise)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (payment_id) DO NOTHING`,
    [randomUUID(), payment.id, payment.workerId, payment.netPaise],
  );

  await q.query(
    `UPDATE market_jobs
     SET payment_status = 'captured', payment_id = $2,
         paid_amount_paise = $3, paid_fee_paise = $4, paid_net_paise = $5,
         details = jsonb_set(COALESCE(details, '{}'::jsonb), '{paid}', $6::jsonb, true),
         updated_at = now()
     WHERE id = $1`,
    [
      payment.jobId,
      payment.id,
      payment.amountPaise,
      payment.feePaise,
      payment.netPaise,
      JSON.stringify({ gross: payment.amountPaise / 100, fee: payment.feePaise / 100, net: payment.netPaise / 100 }),
    ],
  );
  return payment;
}

async function transitionPayment(
  q: any,
  paymentId: string,
  patch: {
    status?: PaymentStatus;
    providerPaymentId?: string | null;
    feePaise?: number;
    failureCode?: string | null;
    failureMessage?: string | null;
    authorized?: boolean;
    captured?: boolean;
    refunded?: boolean;
  },
): Promise<MarketPayment> {
  const current = (await q.query('SELECT * FROM market_payments WHERE id = $1 FOR UPDATE', [paymentId])).rows[0];
  if (!current) throw new WorkflowError(404, 'Payment not found');
  const before = paymentFromRow(current);
  const feePaise = patch.feePaise ?? before.feePaise;
  const netPaise = before.amountPaise - feePaise;
  const now = new Date().toISOString();

  const updated = (await q.query(
    `UPDATE market_payments
     SET status = $2,
         provider_payment_id = COALESCE($3, provider_payment_id),
         fee_paise = $4,
         net_paise = $5,
         failure_code = $6,
         failure_message = $7,
         authorized_at = CASE WHEN $8 THEN COALESCE(authorized_at, $9::timestamptz) ELSE authorized_at END,
         captured_at = CASE WHEN $10 THEN COALESCE(captured_at, $9::timestamptz) ELSE captured_at END,
         refunded_at = CASE WHEN $11 THEN COALESCE(refunded_at, $9::timestamptz) ELSE refunded_at END,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [
      paymentId,
      patch.status ?? before.status,
      patch.providerPaymentId ?? null,
      feePaise,
      netPaise,
      patch.failureCode ?? null,
      patch.failureMessage ?? null,
      Boolean(patch.authorized),
      now,
      Boolean(patch.captured),
      Boolean(patch.refunded),
    ],
  )).rows[0];
  const payment = paymentFromRow(updated);

  await q.query(
    `UPDATE market_jobs
     SET payment_status = $2, payment_id = $3, updated_at = now()
     WHERE id = $1`,
    [payment.jobId, payment.status, payment.id],
  );

  if (payment.status === 'captured') {
    await settleCapturedPayment(q, payment);
  }
  return payment;
}

async function notifyPaymentParticipants(payment: MarketPayment, title: string, body: string, type: string) {
  // Serialize creates: when called inside an outer transaction the nested
  // transaction() helper reuses that client, and pg clients cannot run
  // concurrent queries safely.
  for (const userId of [payment.payerId, payment.workerId]) {
    try {
      const row = await createNotification({
        userId,
        type,
        title,
        body,
        data: { jobId: payment.jobId, paymentId: payment.id, status: payment.status },
      });
      logger.debug({ notificationId: row.id, userId, type }, 'Payment notification created');
    } catch (error) {
      logger.warn({ err: error, userId, paymentId: payment.id, type }, 'Payment notification creation failed');
    }
  }
  await publishMarketEvent({
    type: 'market.payment_updated',
    userIds: [payment.payerId, payment.workerId],
    jobId: payment.jobId,
    paymentId: payment.id,
  }).catch((error) => logger.debug({ err: error, paymentId: payment.id }, 'Payment realtime publish skipped'));
}

// ---------------------------------------------------------------------------
// Create / fetch payments
// ---------------------------------------------------------------------------

const createPaymentSchema = z.object({
  jobId: z.string().uuid(),
  idempotencyKey: z.string().trim().min(8).max(128),
});

router.post(
  '/orders',
  authenticate,
  rateLimit({ windowMs: 60 * 1000, max: 20, name: 'payments-create' }),
  asyncHandler(async (req, res) => {
    assertPaymentsEnabled();
    if (!isPostgresConfigured()) {
      throw new WorkflowError(503, 'Payments require PostgreSQL. Local demo payments remain available in the market flow.');
    }
    const { jobId, idempotencyKey } = parseBody(createPaymentSchema, req.body);
    const payerId = req.user!.id;

    // Idempotent creation happens inside the same transaction as job locking.
    const created = await transaction(async (q) => {
      const existing = (await q.query('SELECT * FROM market_payments WHERE idempotency_key = $1', [idempotencyKey])).rows[0];
      if (existing) {
        const payment = paymentFromRow(existing);
        if (payment.payerId !== payerId || payment.jobId !== jobId) {
          throw new WorkflowError(409, 'Idempotency key was already used for a different payment');
        }
        return payment;
      }

      const job = (await q.query('SELECT * FROM market_jobs WHERE id = $1 FOR UPDATE', [jobId])).rows[0];
      if (!job || job.customer !== payerId) throw new WorkflowError(404, 'Completed job not found');
      if (job.state !== 'done') throw new WorkflowError(409, 'This job is not completed yet');
      if (!job.worker) throw new WorkflowError(409, 'This job has no assigned worker');
      const agreed = Number(job.agreed_amount ?? job.details?.agreed ?? 0);
      if (!Number.isFinite(agreed) || agreed <= 0) throw new WorkflowError(409, 'No agreed amount is available for this job');

      const amountPaise = Math.round(agreed * 100);
      const feeBps = await feeForPayer(q, payerId);
      const feePaise = Math.round((amountPaise * feeBps) / 10000);
      const paymentId = randomUUID();
      const inserted = (await q.query(
        `INSERT INTO market_payments
           (id, job_id, payer_id, worker_id, provider, status, amount_paise, fee_paise, net_paise, currency, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, 'created', $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          paymentId,
          jobId,
          payerId,
          job.worker,
          selectedPaymentProvider(),
          amountPaise,
          feePaise,
          amountPaise - feePaise,
          config.paymentCurrency,
          idempotencyKey,
        ],
      )).rows[0];
      const payment = paymentFromRow(inserted);

      await q.query(
        `UPDATE market_jobs SET payment_status = 'created', payment_id = $2, updated_at = now() WHERE id = $1`,
        [jobId, payment.id],
      );

      const order = await createProviderOrder({
        paymentId: payment.id,
        jobId,
        amountPaise,
        currency: payment.currency,
        receipt: payment.id.slice(0, 40),
        notes: { jobId, paymentId: payment.id },
      });
      const withOrder = (await q.query(
        'UPDATE market_payments SET provider_order_id = $2, updated_at = now() WHERE id = $1 RETURNING *',
        [payment.id, order.providerOrderId],
      )).rows[0];
      await audit(q, payerId, 'payment.order_created', payment.id, { jobId, provider: order.provider, amountPaise });
      return paymentFromRow(withOrder);
    });

    const checkout: any = {
      payment: publicPayment(created),
      provider: created.provider,
      providerOrderId: created.providerOrderId,
      keyId: selectedPaymentProvider() === 'razorpay' ? config.razorpayKeyId : 'mock',
    };
    if (isMockPaymentsEnabled()) {
      checkout.mock = {
        providerOrderId: created.providerOrderId,
        providerPaymentId: `pay_mock_${created.id.replaceAll('-', '').slice(0, 20)}`,
        signature: mockPaymentSignature(created.providerOrderId ?? '', `pay_mock_${created.id.replaceAll('-', '').slice(0, 20)}`),
      };
    }
    res.status(created.status === 'created' ? 201 : 200).json(checkout);
  }),
);

router.get(
  '/:id',
  authenticate,
  rateLimit({ windowMs: 60 * 1000, max: 120, name: 'payments-read' }),
  asyncHandler(async (req, res) => {
    assertPaymentsEnabled();
    if (!isPostgresConfigured()) throw new WorkflowError(503, 'Payments require PostgreSQL');
    const id = parseBody(z.string().uuid(), req.params.id);
    const row = (await db().query('SELECT * FROM market_payments WHERE id = $1', [id])).rows[0];
    if (!row) throw new WorkflowError(404, 'Payment not found');
    const payment = paymentFromRow(row);
    const privileged = req.user!.role === 'admin';
    if (!privileged && payment.payerId !== req.user!.id && payment.workerId !== req.user!.id) {
      throw new WorkflowError(404, 'Payment not found');
    }
    res.json({ payment: publicPayment(payment) });
  }),
);

router.get(
  '/job/:jobId',
  authenticate,
  rateLimit({ windowMs: 60 * 1000, max: 120, name: 'payments-by-job' }),
  asyncHandler(async (req, res) => {
    assertPaymentsEnabled();
    if (!isPostgresConfigured()) throw new WorkflowError(503, 'Payments require PostgreSQL');
    const jobId = parseBody(z.string().uuid(), req.params.jobId);
    const job = (await db().query('SELECT customer, worker FROM market_jobs WHERE id = $1', [jobId])).rows[0];
    if (!job || (job.customer !== req.user!.id && job.worker !== req.user!.id && req.user!.role !== 'admin')) {
      throw new WorkflowError(404, 'Payment not found');
    }
    const rows = (await db().query(
      'SELECT * FROM market_payments WHERE job_id = $1 ORDER BY created_at DESC LIMIT 20',
      [jobId],
    )).rows;
    res.json({ payments: rows.map((row: any) => publicPayment(paymentFromRow(row))) });
  }),
);

// ---------------------------------------------------------------------------
// Provider callback / verification
// ---------------------------------------------------------------------------

const verifySchema = z.object({
  providerOrderId: z.string().trim().min(1).max(128),
  providerPaymentId: z.string().trim().min(1).max(128),
  signature: z.string().trim().min(1).max(512),
});

router.post(
  '/verify',
  authenticate,
  rateLimit({ windowMs: 60 * 1000, max: 30, name: 'payments-verify' }),
  asyncHandler(async (req, res) => {
    assertPaymentsEnabled();
    if (!isPostgresConfigured()) throw new WorkflowError(503, 'Payments require PostgreSQL');
    const input = parseBody(verifySchema, req.body);
    if (!verifyProviderPayment(input)) {
      throw new WorkflowError(400, 'Payment verification failed');
    }

    let payment: MarketPayment;
    await transaction(async (q) => {
      const row = (await q.query('SELECT * FROM market_payments WHERE provider_order_id = $1 FOR UPDATE', [input.providerOrderId])).rows[0];
      if (!row) throw new WorkflowError(404, 'Payment order not found');
      const current = paymentFromRow(row);
      if (current.payerId !== req.user!.id) throw new WorkflowError(403, 'This payment belongs to another customer');

      let status: PaymentStatus = 'captured';
      let feePaise = current.feePaise;
      if (selectedPaymentProvider() === 'razorpay') {
        const snapshot = await fetchProviderPayment(input.providerPaymentId).catch(() => null);
        if (!snapshot) throw new WorkflowError(502, 'Could not confirm payment with Razorpay');
        if (snapshot.providerOrderId && snapshot.providerOrderId !== input.providerOrderId) {
          throw new WorkflowError(400, 'Payment verification failed');
        }
        if (snapshot.amountPaise !== current.amountPaise) throw new WorkflowError(400, 'Payment amount mismatch');
        status = snapshot.status === 'failed' ? 'failed' : 'captured';
        feePaise = snapshot.feePaise ?? current.feePaise;
      }

      payment = await transitionPayment(q, current.id, {
        status,
        providerPaymentId: input.providerPaymentId,
        feePaise,
        authorized: true,
        captured: status === 'captured',
        failureCode: status === 'failed' ? 'payment_failed' : null,
        failureMessage: status === 'failed' ? 'The provider reported a failed payment' : null,
      });
      const recorded = await recordProviderEvent(q, {
        paymentId: payment.id,
        provider: payment.provider,
        providerEventId: `verify:${payment.id}:${input.providerPaymentId}`,
        eventType: `payment.${status}`,
        payload: input,
        signatureValid: true,
        processed: true,
      });
      if (recorded) await audit(q, req.user!.id, `payment.${status}`, payment.id, { jobId: payment.jobId });
    });

    if (payment!.status === 'captured') {
      await notifyPaymentParticipants(payment!, 'Payment received', `Your job payment of ₹${(payment!.amountPaise / 100).toFixed(2)} was captured.`, 'payment.captured');
    }
    res.json({ payment: publicPayment(payment!) });
  }),
);

// ---------------------------------------------------------------------------
// Refunds (admin or payer-initiated within policy; here: admin + payer)
// ---------------------------------------------------------------------------

const refundSchema = z.object({
  amountPaise: z.number().int().positive().optional(),
  reason: z.string().trim().min(3).max(500).optional(),
});

router.post(
  '/:id/refund',
  authenticate,
  requireRole('admin'),
  rateLimit({ windowMs: 60 * 1000, max: 20, name: 'payments-refund' }),
  asyncHandler(async (req, res) => {
    assertPaymentsEnabled();
    if (!isPostgresConfigured()) throw new WorkflowError(503, 'Payments require PostgreSQL');
    const id = parseBody(z.string().uuid(), req.params.id);
    const input = parseBody(refundSchema, req.body ?? {});
    const reason = input.reason ?? 'Refund requested by ShoporA support';

    let payment: MarketPayment;
    await transaction(async (q) => {
      const row = (await q.query('SELECT * FROM market_payments WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!row) throw new WorkflowError(404, 'Payment not found');
      const current = paymentFromRow(row);
      if (!['captured', 'authorized', 'partially_refunded'].includes(current.status)) {
        throw new WorkflowError(409, 'This payment cannot be refunded');
      }
      if (!current.providerPaymentId) throw new WorkflowError(409, 'No provider payment is available to refund');
      const amountPaise = input.amountPaise ?? current.amountPaise;
      if (amountPaise > current.amountPaise) throw new WorkflowError(400, 'Refund exceeds the payment amount');

      await createProviderRefund(current.providerPaymentId, amountPaise, reason);
      const statusPower: PaymentStatus = amountPaise >= current.amountPaise ? 'refunded' : 'partially_refunded';
      payment = await transitionPayment(q, current.id, {
        status: statusPower,
        refunded: statusPower === 'refunded',
        failureMessage: reason,
      });

      if (statusPower === 'refunded') {
        await q.query(
          `UPDATE market_payout_credits SET amount_paise = 0 WHERE payment_id = $1 AND payout_id IS NULL`,
          [payment.id],
        );
      }
      await recordProviderEvent(q, {
        paymentId: payment.id,
        provider: payment.provider,
        providerEventId: `refund:${payment.id}:${Date.now()}`,
        eventType: 'payment.refund_created',
        payload: { amountPaise, reason },
        signatureValid: true,
        processed: true,
      });
      await audit(q, req.user!.id, 'payment.refund_created', payment.id, { amountPaise, reason, jobId: payment.jobId });
    });

    await notifyPaymentParticipants(payment!, 'Refund issued', `A refund of ₹${((input.amountPaise ?? payment!.amountPaise) / 100).toFixed(2)} was issued for your job.`, 'payment.refunded');
    res.json({ payment: publicPayment(payment!) });
  }),
);

// ---------------------------------------------------------------------------
// Webhooks. Express raw-body parsing for this prefix is installed in index.ts.
// ---------------------------------------------------------------------------

router.post(
  '/webhook',
  rateLimit({ windowMs: 60 * 1000, max: 300, name: 'payments-webhook' }),
  asyncHandler(async (req: Request, res) => {
    assertPaymentsEnabled();
    const rawBody = (req as any).rawBody as Buffer | undefined;
    if (!rawBody) throw new WorkflowError(400, 'Missing webhook body');
    const signature = req.header('x-razorpay-signature') || req.header('x-mock-signature') || req.header('x-shopora-signature');
    const valid = verifyWebhookSignature(rawBody, signature);
    let payload: any;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new WorkflowError(400, 'Invalid webhook payload');
    }

    if (!isPostgresConfigured()) {
      res.json({ received: true, processed: false });
      return;
    }

    const eventType = String(payload?.event ?? payload?.type ?? 'payment.unknown');
    const provider = selectedPaymentProvider();
    const paymentEntity = payload?.payload?.payment?.entity;
    const providerOrderId = paymentEntity?.order_id ? String(paymentEntity.order_id) : null;
    const providerPaymentId = paymentEntity?.id ? String(paymentEntity.id) : payload?.providerPaymentId ? String(payload.providerPaymentId) : null;
    const providerEventId = payload?.event_id ? String(payload.event_id) : providerPaymentId ? `webhook:${providerPaymentId}:${eventType}` : null;

    if (!valid) {
      await transaction(async (q) => {
        await recordProviderEvent(q, {
          paymentId: null,
          provider,
          providerEventId: providerEventId ? `${providerEventId}:invalid` : null,
          eventType,
          payload,
          signatureValid: false,
          processed: false,
        });
      }).catch(() => undefined);
      res.status(401).json({ error: 'invalid_signature', message: 'Invalid webhook signature' });
      return;
    }

    const webhookResult = await transaction(async (q) => {
      let paymentId: string | null = null;
      if (providerOrderId) {
        const row = (await q.query('SELECT id FROM market_payments WHERE provider_order_id = $1', [providerOrderId])).rows[0];
        paymentId = row?.id ?? null;
      }
      const recorded = await recordProviderEvent(q, {
        paymentId,
        provider,
        providerEventId,
        eventType,
        payload,
        signatureValid: true,
        processed: false,
      });
      if (!recorded || !paymentId) return { firstTime: recorded, payment: null as MarketPayment | null };

      const row = (await q.query('SELECT * FROM market_payments WHERE id = $1 FOR UPDATE', [paymentId])).rows[0];
      if (!row) return { firstTime: recorded, payment: null as MarketPayment | null };
      const current = paymentFromRow(row);
      const statusRaw = String(paymentEntity?.status ?? payload?.status ?? '').toLowerCase();
      const status: PaymentStatus =
        eventType.includes('refund') || statusRaw === 'refunded'
          ? 'refunded'
          : statusRaw === 'failed' || eventType.includes('failed')
            ? 'failed'
            : statusRaw === 'authorized'
              ? 'authorized'
              : 'captured';
      const updatedPayment = await transitionPayment(q, current.id, {
        status,
        providerPaymentId,
        feePaise: paymentEntity?.fee === undefined ? current.feePaise : Number(paymentEntity.fee),
        authorized: status === 'authorized' || status === 'captured',
        captured: status === 'captured',
        refunded: status === 'refunded',
        failureCode: paymentEntity?.error_code ?? null,
        failureMessage: paymentEntity?.error_description ?? null,
      });
      await q.query(
        'UPDATE market_payment_events SET processed_at = now() WHERE payment_id = $1 AND provider_event_id = $2',
        [updatedPayment.id, providerEventId],
      );
      return { firstTime: recorded, payment: updatedPayment as MarketPayment | null };
    });

    const notifiedPayment = webhookResult.payment;
    if (notifiedPayment) {
      await notifyPaymentParticipants(
        notifiedPayment,
        notifiedPayment.status === 'failed' ? 'Payment failed' : notifiedPayment.status === 'refunded' ? 'Refund issued' : 'Payment received',
        `Status for your job payment is now ${notifiedPayment.status}.`,
        `payment.${notifiedPayment.status}`,
      ).catch(() => undefined);
    }
    res.json({ received: true, processed: Boolean(webhookResult.firstTime), paymentId: notifiedPayment?.id ?? null });
  }),
);

// ---------------------------------------------------------------------------
// Payout batching (admin-triggered; queue processes the durable payout row)
// ---------------------------------------------------------------------------

router.post(
  '/payouts/run',
  authenticate,
  requireRole('admin'),
  rateLimit({ windowMs: 60 * 1000, max: 10, name: 'payments-payouts-run' }),
  asyncHandler(async (req, res) => {
    assertPaymentsEnabled();
    if (!isPostgresConfigured()) throw new WorkflowError(503, 'Payments require PostgreSQL');
    const workers = (await db().query(
      `SELECT DISTINCT worker_id FROM market_payout_credits
       WHERE payout_id IS NULL AND amount_paise > 0
       ORDER BY worker_id LIMIT 100`,
    )).rows;
    const payoutIds: string[] = [];
    for (const row of workers) {
      const payoutId = await createPayoutBatch(row.worker_id, req.user!.id);
      if (payoutId) {
        payoutIds.push(payoutId);
        await enqueueJob(QUEUE_NAMES.payouts, { kind: 'payout', payoutId });
      }
    }
    res.json({ payouts: payoutIds });
  }),
);

export async function createPayoutBatch(workerId: string, actorId?: string): Promise<string | null> {
  return transaction(async (q) => {
    const credits = (await q.query(
      `SELECT * FROM market_payout_credits
       WHERE worker_id = $1 AND payout_id IS NULL AND amount_paise >= $2
       ORDER BY created_at ASC LIMIT 500 FOR UPDATE`,
      [workerId, config.payoutMinPaise],
    )).rows;
    if (!credits.length) return null;
    const total = credits.reduce((sum: number, credit: any) => sum + Number(credit.amount_paise), 0);
    if (total <= 0) return null;

    const payoutId = randomUUID();
    await q.query(
      `INSERT INTO market_payouts (id, worker_id, provider, status, amount_paise, currency)
       VALUES ($1, $2, $3, 'queued', $4, $5)`,
      [payoutId, workerId, selectedPaymentProvider(), total, config.paymentCurrency],
    );
    await q.query(
      'UPDATE market_payout_credits SET payout_id = $2 WHERE worker_id = $1 AND payout_id IS NULL AND amount_paise >= $3',
      [workerId, payoutId, config.payoutMinPaise],
    );
    await audit(q, actorId ?? null, 'payout.batch_created', payoutId, { workerId, amountPaise: total, credits: credits.length });
    return payoutId;
  });
}

export async function processPayoutById(payoutId: string): Promise<void> {
  if (!isPostgresConfigured()) return;
  const row = (await db().query('SELECT * FROM market_payouts WHERE id = $1', [payoutId])).rows[0];
  if (!row || row.status !== 'queued') return;
  await db().query("UPDATE market_payouts SET status = 'processing', updated_at = now() WHERE id = $1", [payoutId]);
  try {
    const providerPayout = await createProviderPayout({
      workerId: row.worker_id,
      amountPaise: Number(row.amount_paise),
      currency: row.currency,
      payoutId,
    });
    await db().query(
      `UPDATE market_payouts
       SET status = 'processed', provider_payout_id = $2, processed_at = now(), updated_at = now()
       WHERE id = $1`,
      [payoutId, providerPayout.providerPayoutId],
    );
    await createNotification({
      userId: row.worker_id,
      type: 'payout.processed',
      title: 'Payout processed',
      body: `Your payout of ₹${(Number(row.amount_paise) / 100).toFixed(2)} has been processed.`,
      data: { payoutId },
    }).catch(() => undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Payout failed';
    await db().query(
      `UPDATE market_payouts SET status = 'failed', failure_code = 'payout_failed', failure_message = $2, updated_at = now() WHERE id = $1`,
      [payoutId, message.slice(0, 500)],
    );
    logger.warn({ err: error, payoutId }, 'Payout processing failed');
    throw error;
  }
}

// Capture is intentionally separate from verification for providers configured
// in authorize-only mode; Razorpay orders created above use auto-capture.
export async function captureAuthorizedPayment(paymentId: string): Promise<void> {
  if (!isPostgresConfigured()) return;
  const row = (await db().query('SELECT * FROM market_payments WHERE id = $1', [paymentId])).rows[0];
  if (!row) return;
  const payment = paymentFromRow(row);
  if (payment.status !== 'authorized' || !payment.providerPaymentId) return;
  await captureProviderPayment(payment.providerPaymentId, payment.amountPaise);
  await transaction(async (q) => {
    await transitionPayment(q, payment.id, { status: 'captured', captured: true });
  });
}

export default router;

/**
 * Payment providers.
 *
 * Razorpay is used in production when configured. The mock provider is a
 * deterministic, fully local implementation for tests and offline demo: it
 * creates orders locally, verifies callback signatures with a shared secret,
 * and can simulate authorize/capture/refund outcomes. It is never selected in
 * production (config fails startup).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import { WorkflowError } from '../../db/transaction.js';

export type PaymentProviderName = 'razorpay' | 'mock';
export type PaymentStatus = 'created' | 'authorized' | 'captured' | 'failed' | 'refunded' | 'partially_refunded';

export interface CreateOrderInput {
  paymentId: string;
  jobId: string;
  amountPaise: number;
  currency: string;
  receipt: string;
  notes?: Record<string, string>;
}

export interface CreateOrderResult {
  provider: PaymentProviderName;
  providerOrderId: string;
}

export interface VerifyPaymentInput {
  providerOrderId: string;
  providerPaymentId: string;
  signature: string;
}

export interface ProviderPaymentSnapshot {
  providerOrderId: string;
  providerPaymentId: string;
  status: PaymentStatus;
  amountPaise: number;
  feePaise?: number;
  failureCode?: string | null;
  failureMessage?: string | null;
}

export function selectedPaymentProvider(): PaymentProviderName {
  if (config.nodeEnv === 'production') return 'razorpay';
  return config.paymentProvider === 'razorpay' ? 'razorpay' : 'mock';
}

export function isMockPaymentsEnabled(): boolean {
  return selectedPaymentProvider() === 'mock';
}

function mockSecret(): string {
  return process.env.MOCK_PAYMENT_SECRET || config.jwtAccessSecret || 'mock-payments';
}

function razorpayAuthHeader(): string {
  return `Basic ${Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64')}`;
}

async function razorpayFetch(path: string, init: RequestInit = {}): Promise<any> {
  if (!config.razorpayKeyId || !config.razorpayKeySecret) {
    throw new WorkflowError(503, 'Razorpay is not configured');
  }
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    ...init,
    headers: {
      Authorization: razorpayAuthHeader(),
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(10000),
  });
  const payload = await response.json().catch(() => null) as any;
  if (!response.ok) {
    const message = payload?.error?.description || payload?.error?.message || `Razorpay request failed (${response.status})`;
    throw new WorkflowError(502, message);
  }
  return payload;
}

function mockOrderId(paymentId: string): string {
  return `order_mock_${paymentId.replaceAll('-', '').slice(0, 24)}`;
}

function mockSignature(orderId: string, paymentId: string): string {
  return createHmac('sha256', mockSecret()).update(`${orderId}|${paymentId}`).digest('hex');
}

export async function createProviderOrder(input: CreateOrderInput): Promise<CreateOrderResult> {
  const provider = selectedPaymentProvider();
  if (provider === 'mock') {
    return { provider, providerOrderId: mockOrderId(input.paymentId) };
  }

  const order = await razorpayFetch('/orders', {
    method: 'POST',
    body: JSON.stringify({
      amount: input.amountPaise,
      currency: input.currency,
      receipt: input.receipt.slice(0, 40),
      notes: input.notes ?? {},
      payment_capture: 1,
    }),
  });
  if (!order?.id) throw new WorkflowError(502, 'Razorpay did not return an order id');
  return { provider, providerOrderId: String(order.id) };
}

export function verifyProviderPayment(input: VerifyPaymentInput): boolean {
  const provider = selectedPaymentProvider();
  if (provider === 'mock') {
    const expected = mockSignature(input.providerOrderId, input.providerPaymentId);
    const a = Buffer.from(expected);
    const b = Buffer.from(input.signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  if (!config.razorpayKeySecret) return false;
  const expected = createHmac('sha256', config.razorpayKeySecret)
    .update(`${input.providerOrderId}|${input.providerPaymentId}`)
    .digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(input.signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const provider = selectedPaymentProvider();
  if (provider === 'mock') {
    const expected = createHmac('sha256', mockSecret()).update(rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  if (!config.razorpayWebhookSecret) return false;
  const expected = createHmac('sha256', config.razorpayWebhookSecret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function mockPaymentSignature(providerOrderId: string, providerPaymentId: string): string {
  return mockSignature(providerOrderId, providerPaymentId);
}

export function mockWebhookSignature(rawBody: Buffer): string {
  return createHmac('sha256', mockSecret()).update(rawBody).digest('hex');
}

function mapRazorpayPaymentStatus(status: unknown): PaymentStatus {
  switch (String(status ?? '').toLowerCase()) {
    case 'captured': return 'captured';
    case 'authorized': return 'authorized';
    case 'refunded': return 'refunded';
    case 'failed': return 'failed';
    default: return 'created';
  }
}

export async function fetchProviderPayment(providerPaymentId: string): Promise<ProviderPaymentSnapshot | null> {
  const provider = selectedPaymentProvider();
  if (provider === 'mock') return null;
  const payment = await razorpayFetch(`/payments/${encodeURIComponent(providerPaymentId)}`);
  return {
    providerOrderId: String(payment.order_id ?? ''),
    providerPaymentId: String(payment.id ?? providerPaymentId),
    status: mapRazorpayPaymentStatus(payment.status),
    amountPaise: Number(payment.amount ?? 0),
    feePaise: payment.fee === undefined ? undefined : Number(payment.fee),
    failureCode: payment.error_code ?? null,
    failureMessage: payment.error_description ?? null,
  };
}

export async function captureProviderPayment(providerPaymentId: string, amountPaise: number): Promise<void> {
  if (selectedPaymentProvider() === 'mock') return;
  await razorpayFetch(`/payments/${encodeURIComponent(providerPaymentId)}/capture`, {
    method: 'POST',
    body: JSON.stringify({ amount: amountPaise, currency: config.paymentCurrency }),
  });
}

export async function createProviderRefund(
  providerPaymentId: string,
  amountPaise: number,
  reason: string,
): Promise<{ providerRefundId: string }> {
  if (selectedPaymentProvider() === 'mock') {
    return { providerRefundId: `rfnd_mock_${randomBytes(8).toString('hex')}` };
  }
  const refund = await razorpayFetch(`/payments/${encodeURIComponent(providerPaymentId)}/refund`, {
    method: 'POST',
    body: JSON.stringify({ amount: amountPaise, speed: 'normal', notes: { reason } }),
  });
  return { providerRefundId: String(refund?.id ?? `rfnd_${Date.now()}`) };
}

export async function createProviderPayout(input: {
  workerId: string;
  amountPaise: number;
  currency: string;
  payoutId: string;
}): Promise<{ providerPayoutId: string }> {
  if (selectedPaymentProvider() === 'mock') {
    return { providerPayoutId: `pout_mock_${input.payoutId.replaceAll('-', '').slice(0, 20)}` };
  }
  // RazorpayX payout creation requires a linked account/fund source configured
  // by operations. Keep the boundary explicit rather than fabricating a payout.
  throw new WorkflowError(503, 'RazorpayX payouts are not configured for this deployment');
}

export function providerEventId(payload: any): string | null {
  const possible = payload?.event_id ?? payload?.id ?? payload?.payload?.payment?.entity?.id;
  return possible ? String(possible) : null;
}

export function providerPaymentFromWebhook(payload: any): ProviderPaymentSnapshot | null {
  const entity = payload?.payload?.payment?.entity;
  if (!entity?.id) return null;
  return {
    providerOrderId: String(entity.order_id ?? ''),
    providerPaymentId: String(entity.id),
    status: mapRazorpayPaymentStatus(entity.status),
    amountPaise: Number(entity.amount ?? 0),
    feePaise: entity.fee === undefined ? undefined : Number(entity.fee),
    failureCode: entity.error_code ?? null,
    failureMessage: entity.error_description ?? null,
  };
}

export function paymentFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? {})).digest('hex');
}

export function logPaymentProviderSelected(): void {
  logger.info({ provider: selectedPaymentProvider(), paymentsEnabled: config.featurePayments }, 'Payment provider selected');
}

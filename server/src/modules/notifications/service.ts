/**
 * Durable notifications.
 *
 * PostgreSQL rows are created by the caller transaction (or a follow-up write
 * in local mode), then this service:
 *  - publishes a realtime event,
 *  - enqueues delivery to BullMQ when Redis is available,
 *  - otherwise delivers immediately in-process.
 *
 * External channels are deliberately provider-configured:
 *  - email: SMTP via nodemailer when NOTIFICATION_PROVIDER=smtp
 *  - WhatsApp: Twilio WhatsApp REST when NOTIFICATION_PROVIDER=twilio
 *  - push: Expo Push API for registered Expo tokens
 * In log mode, delivery is recorded locally only and never claims to have sent
 * an external message.
 */
import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { activeTransaction, db, isPostgresConfigured } from '../../db/index.js';
import { transaction, WorkflowError } from '../../db/transaction.js';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import { enqueueJob, QUEUE_NAMES } from '../../lib/queue.js';
import { publishMarketEvent } from '../../lib/realtime.js';

export type NotificationChannel = 'in_app' | 'email' | 'whatsapp' | 'push';

export interface CreateNotificationInput {
  userId: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  channels?: NotificationChannel[];
}

export interface NotificationRow {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  channels: string[];
  status: string;
  attempts: number;
  last_error: string | null;
  read_at: string | Date | null;
  sent_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> };

function defaultChannels(): NotificationChannel[] {
  const channels: NotificationChannel[] = ['in_app'];
  if (config.notificationProvider === 'smtp') channels.push('email');
  if (config.notificationProvider === 'twilio') channels.push('whatsapp');
  channels.push('push');
  return channels;
}

async function insertNotification(q: Queryable, input: CreateNotificationInput): Promise<NotificationRow> {
  const id = randomUUID();
  const channels = input.channels?.length ? input.channels : defaultChannels();
  const inserted = await q.query(
    `INSERT INTO notifications (id, user_id, type, title, body, data, channels)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING *`,
    [id, input.userId, input.type, input.title, input.body, JSON.stringify(input.data ?? {}), channels],
  );
  return inserted.rows[0] as NotificationRow;
}

/** Create inside the caller's DB client/transaction when one is supplied. */
export async function createNotificationWithClient(
  q: Queryable,
  input: CreateNotificationInput,
): Promise<NotificationRow> {
  return insertNotification(q, input);
}

/**
 * Create a notification and schedule delivery. Safe to call after a job/payment
 * transaction has committed; in PostgreSQL mode it uses its own transaction so
 * a notification row is never lost because Redis is briefly unavailable.
 *
 * Important: AsyncLocalStorage can retain the just-committed outer client in
 * the caller's async context. Re-entering transaction() would then reuse that
 * released client instead of beginning a fresh transaction. Run the insert in
 * an explicit empty ALS context whenever an ambient client is present.
 */
export async function createNotification(input: CreateNotificationInput): Promise<NotificationRow> {
  let row: NotificationRow;
  if (isPostgresConfigured()) {
    const insert = () => transaction((client) => insertNotification(client, input));
    row = activeTransaction.getStore()
      ? await activeTransaction.run(undefined as unknown as never, insert)
      : await insert();
  } else {
    row = await insertNotification(db(), input);
  }

  await publishMarketEvent({
    type: 'market.notification',
    userIds: [row.user_id],
    notificationId: row.id,
    jobId: typeof row.data?.jobId === 'string' ? row.data.jobId : undefined,
  }).catch(() => undefined);

  await enqueueJob(QUEUE_NAMES.notifications, { kind: 'notification', notificationId: row.id }).catch((error) => {
    logger.warn({ err: error, notificationId: row.id }, 'Notification enqueue failed; will be retried by cleanup');
  });
  return row;
}

async function markNotification(id: string, patch: Partial<{
  status: string;
  attempts: number;
  last_error: string | null;
  sent_at: string | null;
}>): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  let index = 2;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    sets.push(`${key} = $${index++}`);
    params.push(value);
  }
  sets.push('updated_at = now()');
  await db().query(`UPDATE notifications SET ${sets.join(', ')} WHERE id = $1`, params);
}

async function getUserContact(userId: string): Promise<{ email: string | null; phone: string | null }> {
  const result = await db().query('SELECT email, phone FROM users WHERE id = $1', [userId]);
  const row = result.rows[0];
  return { email: row?.email ?? null, phone: row?.phone ?? null };
}

async function getExpoTokens(userId: string): Promise<string[]> {
  try {
    const result = await db().query(
      "SELECT token FROM user_devices WHERE user_id = $1 AND provider = 'expo'",
      [userId],
    );
    return result.rows.map((row: any) => String(row.token)).filter((token) => /^ExponentPushToken\[/.test(token));
  } catch {
    return [];
  }
}

async function sendEmail(to: string, subject: string, body: string): Promise<void> {
  if (config.notificationProvider !== 'smtp') return;
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort ? Number(config.smtpPort) : 587,
    secure: Number(config.smtpPort) === 465,
    auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPass } : undefined,
  });
  await transporter.sendMail({ from: config.emailFrom, to, subject, text: body });
}

async function sendWhatsApp(toPhone: string, body: string): Promise<void> {
  if (config.notificationProvider !== 'twilio') return;
  if (!config.twilioAccountSid || !config.twilioAuthToken || !config.whatsappFrom) {
    throw new WorkflowError(503, 'WhatsApp notifications are not configured');
  }
  const form = new URLSearchParams({
    To: toPhone.startsWith('whatsapp:') ? toPhone : `whatsapp:${toPhone}`,
    From: config.whatsappFrom.startsWith('whatsapp:') ? config.whatsappFrom : `whatsapp:${config.whatsappFrom}`,
    Body: body.slice(0, 1600),
  });
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.twilioAccountSid)}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) throw new Error(`WhatsApp provider rejected message (${response.status})`);
}

async function sendExpoPush(tokens: string[], title: string, body: string, data: Record<string, unknown>): Promise<void> {
  if (tokens.length === 0) return;
  const messages = tokens.map((to) => ({
    to,
    title,
    body,
    data,
    sound: 'default',
  }));
  const response = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(config.expoPushAccessToken ? { Authorization: `Bearer ${config.expoPushAccessToken}` } : {}),
    },
    body: JSON.stringify(messages),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Expo Push rejected messages (${response.status})`);
}

export async function deliverNotificationById(notificationId: string): Promise<void> {
  const found = await db().query('SELECT * FROM notifications WHERE id = $1', [notificationId]);
  const row = found.rows[0] as NotificationRow | undefined;
  if (!row || row.status === 'sent') return;

  const attempts = Number(row.attempts ?? 0) + 1;
  await markNotification(row.id, { status: 'processing', attempts });

  try {
    const contact = await getUserContact(row.user_id);
    const channels = Array.isArray(row.channels) && row.channels.length ? row.channels : defaultChannels();
    const delivered: string[] = [];

    if (channels.includes('in_app')) delivered.push('in_app');

    if (channels.includes('email')) {
      if (contact.email && config.notificationProvider === 'smtp') {
        await sendEmail(contact.email, row.title, row.body);
        delivered.push('email');
      } else if (config.notificationProvider === 'log') {
        logger.info({ notificationId: row.id, userId: row.user_id }, 'Notification email logged (provider=log)');
        delivered.push('email');
      }
    }

    if (channels.includes('whatsapp')) {
      if (contact.phone && config.notificationProvider === 'twilio') {
        await sendWhatsApp(contact.phone, `${row.title}\n${row.body}`);
        delivered.push('whatsapp');
      } else if (config.notificationProvider === 'log') {
        logger.info({ notificationId: row.id, userId: row.user_id }, 'Notification WhatsApp logged (provider=log)');
        delivered.push('whatsapp');
      }
    }

    if (channels.includes('push')) {
      const tokens = await getExpoTokens(row.user_id);
      if (tokens.length) {
        await sendExpoPush(tokens, row.title, row.body, row.data ?? {});
        delivered.push('push');
      } else if (config.notificationProvider === 'log') {
        delivered.push('push');
      }
    }

    await markNotification(row.id, {
      status: delivered.length ? 'sent' : 'skipped',
      sent_at: delivered.length ? new Date().toISOString() : null,
      last_error: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Notification delivery failed';
    await markNotification(row.id, {
      status: attempts >= 5 ? 'failed' : 'queued',
      last_error: message.slice(0, 500),
    }).catch(() => undefined);
    throw error;
  }
}

export async function registerUserDevice(input: {
  userId: string;
  provider: 'expo' | 'web';
  token: string;
  platform?: string | null;
}): Promise<{ id: string }> {
  const id = randomUUID();
  const result = await db().query(
    `INSERT INTO user_devices (id, user_id, provider, token, platform)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, provider, token)
     DO UPDATE SET platform = EXCLUDED.platform, updated_at = now()
     RETURNING id`,
    [id, input.userId, input.provider, input.token, input.platform ?? null],
  );
  return { id: result.rows[0]?.id ?? id };
}

export async function listNotifications(userId: string, limit = 50): Promise<NotificationRow[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit) || 50));
  const result = await db().query(
    'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2',
    [userId, safeLimit],
  );
  return result.rows as NotificationRow[];
}

export async function markNotificationRead(userId: string, notificationId: string): Promise<boolean> {
  const result = await db().query(
    'UPDATE notifications SET read_at = now(), updated_at = now() WHERE id = $1 AND user_id = $2',
    [notificationId, userId],
  );
  return Boolean(result.rowCount);
}

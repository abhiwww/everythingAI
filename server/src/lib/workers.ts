/**
 * Background processors and retention cleanup.
 *
 * Durable rows in PostgreSQL are the source of truth. Queue jobs only carry
 * ids, so a worker restart or Redis outage cannot lose work: cleanup scans
 * retry queued notifications, expire stale auth artefacts, prune old market
 * GPS/audit-adjacent data where safe, and migrate legacy bytea media to S3.
 */
import { db, isPostgresConfigured } from '../db/index.js';
import { logger } from '../logger.js';
import { deliverNotificationById } from '../modules/notifications/service.js';
import { processPayoutById } from '../modules/payments/routes.js';
import { enqueueJob, QUEUE_NAMES, registerQueueProcessor, type ShoporaJobData } from './queue.js';
import { publishMarketEvent } from './realtime.js';
import { getMarketMediaBytes, putMarketMedia, verifyStoredObject } from './storage.js';
import { config } from '../config.js';

let processorsRegistered = false;

async function cleanupExpiredAuthData(): Promise<void> {
  if (!isPostgresConfigured()) return;
  const statements = [
    "DELETE FROM phone_verifications WHERE expires_at < now() - interval '1 day'",
    "DELETE FROM sessions WHERE expires_at < now() - interval '1 day'",
    "UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE expires_at < now() AND revoked_at IS NULL",
    "DELETE FROM refresh_tokens WHERE expires_at < now() - interval '30 days' AND revoked_at IS NOT NULL",
    "DELETE FROM admin_step_up_grants WHERE expires_at < now() - interval '1 day'",
    "DELETE FROM market_payment_events WHERE created_at < now() - interval '365 days' AND processed_at IS NOT NULL",
  ];
  for (const sql of statements) {
    await db().query(sql).catch((error) => logger.debug({ err: error }, 'Cleanup statement skipped'));
  }
}

async function retryQueuedNotifications(): Promise<void> {
  if (!isPostgresConfigured()) return;
  const rows = (await db().query(
    `SELECT id FROM notifications
     WHERE status IN ('queued', 'processing')
       AND attempts < 5
       AND updated_at < now() - interval '2 minutes'
     ORDER BY created_at ASC LIMIT 100`,
  )).rows;
  for (const row of rows) {
    await enqueueJob(QUEUE_NAMES.notifications, { kind: 'notification', notificationId: row.id }).catch(() => undefined);
  }
}

async function retryQueuedPayouts(): Promise<void> {
  if (!isPostgresConfigured()) return;
  const rows = (await db().query(
    "SELECT id FROM market_payouts WHERE status = 'queued' ORDER BY created_at ASC LIMIT 100",
  )).rows;
  for (const row of rows) {
    await enqueueJob(QUEUE_NAMES.payouts, { kind: 'payout', payoutId: row.id }).catch(() => undefined);
  }
}

export async function migrateLegacyMedia(limit = 50): Promise<number> {
  if (!isPostgresConfigured() || config.storageProvider !== 's3') return 0;
  const rows = (await db().query(
    `SELECT id, job_id, kind, data, content_md5
     FROM market_job_media
     WHERE storage_key IS NULL AND data IS NOT NULL
     ORDER BY created_at ASC LIMIT $1`,
    [limit],
  )).rows;

  let migrated = 0;
  for (const row of rows) {
    const bytes = await getMarketMediaBytes({ data: row.data });
    if (!bytes) continue;
    const stored = await putMarketMedia(row.job_id, row.kind, bytes).catch((error) => {
      logger.warn({ err: error, mediaId: row.id }, 'Media migration upload failed');
      return null;
    });
    if (!stored?.key) continue;
    const verified = await verifyStoredObject(stored.key, stored.contentMd5).catch(() => false);
    if (!verified) continue;
    await db().query(
      `UPDATE market_job_media
       SET storage_provider = 's3', storage_key = $2, storage_etag = $3,
           content_md5 = $4, byte_size = $5, migrated_at = now()
       WHERE id = $1`,
      [row.id, stored.key, stored.etag, stored.contentMd5, stored.byteSize],
    );
    migrated++;
  }
  return migrated;
}

export async function runCleanup(): Promise<void> {
  await cleanupExpiredAuthData().catch((error) => logger.warn({ err: error }, 'Auth cleanup failed'));
  await retryQueuedNotifications().catch((error) => logger.warn({ err: error }, 'Notification retry scan failed'));
  await retryQueuedPayouts().catch((error) => logger.warn({ err: error }, 'Payout retry scan failed'));
}

async function processJob(job: { name: string; data: ShoporaJobData }): Promise<void> {
  const { data } = job;
  switch (data.kind) {
    case 'notification':
      await deliverNotificationById(data.notificationId);
      await publishMarketEvent({
        type: 'market.notification',
        userIds: [],
        notificationId: data.notificationId,
      }).catch(() => undefined);
      return;
    case 'payout':
      await processPayoutById(data.payoutId);
      return;
    case 'cleanup':
      await runCleanup();
      return;
    case 'media-migration':
      await migrateLegacyMedia();
      return;
  }
}

export async function startBackgroundWorkers(): Promise<void> {
  if (processorsRegistered) return;
  processorsRegistered = true;
  await registerQueueProcessor(QUEUE_NAMES.notifications, processJob);
  await registerQueueProcessor(QUEUE_NAMES.payouts, processJob);
  await registerQueueProcessor(QUEUE_NAMES.cleanup, processJob);
  await registerQueueProcessor(QUEUE_NAMES.mediaMigration, processJob);
  logger.info('Background workers registered');
}

export async function runOneOffCleanupForTests(): Promise<void> {
  await runCleanup();
}

/**
 * BullMQ queue backed by Redis, with a small in-process fallback for tests and
 * offline development. The durable source of truth remains PostgreSQL: jobs
 * carry ids only, and processors reload the corresponding rows.
 */
import { Queue, Worker, type JobsOptions } from 'bullmq';
import { getRedis, isRedisConfigured } from '../redis.js';
import { logger } from '../logger.js';

export const QUEUE_NAMES = {
  notifications: 'shopora-notifications',
  payouts: 'shopora-payouts',
  cleanup: 'shopora-cleanup',
  mediaMigration: 'shopora-media-migration',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export type ShoporaJobData =
  | { kind: 'notification'; notificationId: string }
  | { kind: 'payout'; payoutId: string }
  | { kind: 'cleanup' }
  | { kind: 'media-migration'; mediaId?: string };

interface MemoryJob {
  name: string;
  data: ShoporaJobData;
  opts?: JobsOptions;
}

const memoryQueues = new Map<QueueName, MemoryJob[]>();
const memoryWorkers = new Map<QueueName, (job: { name: string; data: ShoporaJobData }) => Promise<void>>();
let bullQueues: Map<QueueName, Queue<ShoporaJobData>> | null = null;
let bullWorkers: Worker<ShoporaJobData>[] = [];
let queueUnavailable = false;

function redisConnectionFromUrl(url: string) {
  const parsed = new URL(url);
  return {
    host: parsed.hostname || 'localhost',
    port: parsed.port ? Number(parsed.port) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0,
    maxRetriesPerRequest: null as null,
    enableReadyCheck: false,
  };
}

async function bullConnection() {
  if (process.env.NODE_ENV === 'test' || queueUnavailable || !isRedisConfigured()) return null;
  const redis = await getRedis();
  if (!redis) return null;
  return redisConnectionFromUrl(process.env.REDIS_URL as string);
}

async function getBullQueues(): Promise<Map<QueueName, Queue<ShoporaJobData>> | null> {
  if (bullQueues) return bullQueues;
  const connection = await bullConnection();
  if (!connection) return null;
  bullQueues = new Map(
    Object.values(QUEUE_NAMES).map((name) => [
      name,
      new Queue<ShoporaJobData>(name, {
        connection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: { count: 1000 },
        },
      }),
    ]),
  );
  return bullQueues;
}

function memoryQueue(name: QueueName): MemoryJob[] {
  let queue = memoryQueues.get(name);
  if (!queue) {
    queue = [];
    memoryQueues.set(name, queue);
  }
  return queue;
}

async function drainMemoryQueue(name: QueueName): Promise<void> {
  const processor = memoryWorkers.get(name);
  const queue = memoryQueue(name);
  if (!processor) return;
  while (queue.length > 0) {
    const job = queue.shift() as MemoryJob;
    try {
      await processor({ name: job.name, data: job.data });
    } catch (error) {
      logger.warn({ err: error, queue: name, kind: job.data.kind }, 'In-memory queue job failed');
    }
  }
}

export async function enqueueJob(
  queueName: QueueName,
  data: ShoporaJobData,
  opts: JobsOptions = {},
): Promise<{ queued: boolean; transport: 'bullmq' | 'memory' }> {
  const queues = await getBullQueues().catch(() => null);
  if (queues) {
    try {
      const queue = queues.get(queueName) as Queue<ShoporaJobData>;
      await queue.add(data.kind, data, opts);
      return { queued: true, transport: 'bullmq' };
    } catch (error) {
      logger.warn({ err: error, queue: queueName, kind: data.kind }, 'BullMQ enqueue failed; using memory fallback');
    }
  }
  memoryQueue(queueName).push({ name: data.kind, data, opts });
  void drainMemoryQueue(queueName).catch(() => undefined);
  return { queued: true, transport: 'memory' };
}

export async function registerQueueProcessor(
  queueName: QueueName,
  processor: (job: { name: string; data: ShoporaJobData }) => Promise<void>,
): Promise<void> {
  memoryWorkers.set(queueName, processor);
  const connection = await bullConnection();
  if (!connection) {
    await drainMemoryQueue(queueName).catch(() => undefined);
    return;
  }
  try {
    const worker = new Worker<ShoporaJobData>(queueName, async (job) => processor({ name: job.name, data: job.data }), {
      connection,
      concurrency: queueName === QUEUE_NAMES.cleanup ? 1 : 5,
    });
    worker.on('failed', (job, error) => {
      logger.warn({ err: error, queue: queueName, jobId: job?.id, kind: job?.data.kind }, 'Queue job failed');
    });
    bullWorkers.push(worker);
  } catch (error) {
    logger.warn({ err: error, queue: queueName }, 'Could not start BullMQ worker; memory processor remains active');
  }
  await drainMemoryQueue(queueName).catch(() => undefined);
}

export async function scheduleCleanupJobs(): Promise<void> {
  await enqueueJob(QUEUE_NAMES.cleanup, { kind: 'cleanup' }, {
    jobId: 'shopora-cleanup-hourly',
  } as JobsOptions);
  await enqueueJob(QUEUE_NAMES.mediaMigration, { kind: 'media-migration' }, {
    jobId: 'shopora-media-migration-quarter-hourly',
  } as JobsOptions);
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled(bullWorkers.map((worker) => worker.close()));
  bullWorkers = [];
  if (bullQueues) {
    await Promise.allSettled([...bullQueues.values()].map((queue) => queue.close()));
    bullQueues = null;
  }
  memoryQueues.clear();
  memoryWorkers.clear();
}

/** Test helper: wait until in-memory queues are drained. */
export async function drainQueuesForTests(): Promise<void> {
  for (const name of Object.values(QUEUE_NAMES)) {
    await drainMemoryQueue(name).catch(() => undefined);
  }
}

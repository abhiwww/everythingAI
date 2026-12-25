import { createClient, type RedisClientType } from 'redis';
import { logger } from './logger.js';

let client: RedisClientType | null = null;
let connecting: Promise<RedisClientType | null> | null = null;
let unavailable = false;

export function isRedisConfigured(): boolean {
  return Boolean(process.env.REDIS_URL);
}

/** Lazily connects to Redis when configured. Tests and local demos fall back to in-process stores. */
export async function getRedis(): Promise<RedisClientType | null> {
  if (process.env.NODE_ENV === 'test' || unavailable) return null;
  if (client?.isReady) return client;
  if (connecting) return connecting;
  const url = process.env.REDIS_URL;
  if (!url) return null;
  connecting = (async () => {
    const candidate = createClient({
      url,
      socket: {
        connectTimeout: 2000,
        reconnectStrategy: (retries) => (retries > 3 ? false : Math.min(retries * 200, 1000)),
      },
    });
    candidate.on('error', (err) => logger.warn({ err: err.message }, 'Redis connection error'));
    try {
      await candidate.connect();
      client = candidate as RedisClientType;
      logger.info('Connected to Redis');
      return client;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Redis unavailable; using in-process fallback');
      unavailable = true;
      candidate.disconnect().catch(() => undefined);
      return null;
    } finally {
      connecting = null;
    }
  })();
  return connecting;
}

/** In production we refuse to start without shared rate-limit/presence state. */
export async function assertRedisReady(): Promise<void> {
  if (process.env.NODE_ENV !== 'production') return;
  if (!isRedisConfigured()) throw new Error('REDIS_URL is required in production');
  const redis = await getRedis();
  if (!redis) throw new Error('Could not connect to Redis');
}

export async function closeRedis(): Promise<void> {
  if (client) {
    await client.quit().catch(() => undefined);
    client = null;
  }
}

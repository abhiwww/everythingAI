/**
 * Realtime market events.
 *
 * PostgreSQL remains the source of truth. This module fans out lightweight
 * notifications over SSE (and Redis pub/sub when Redis is available) so clients
 * can refresh themselves instead of relying solely on polling. Events never
 * contain job payloads, GPS fixes, photos, or payment secrets.
 */
import type { Response } from 'express';
import { getRedis } from '../redis.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

export type MarketEventType =
  | 'market.board_changed'
  | 'market.job_created'
  | 'market.job_action'
  | 'market.payment_updated'
  | 'market.notification';

export interface MarketRealtimeEvent {
  id: string;
  type: MarketEventType;
  userIds: string[];
  jobId?: string;
  notificationId?: string;
  paymentId?: string;
  createdAt: string;
}

const CHANNEL = 'shopora:market-events';
const subscribers = new Map<string, Set<Response>>();

function keyForUser(userId: string): string {
  return `market:${userId}`;
}

export function subscribeMarketEvents(userId: string, res: Response): void {
  let set = subscribers.get(userId);
  if (!set) {
    set = new Set();
    subscribers.set(userId, set);
  }
  set.add(res);
}

export function unsubscribeMarketEvents(userId: string, res: Response): void {
  const set = subscribers.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) subscribers.delete(userId);
}

function deliverLocal(event: MarketRealtimeEvent): void {
  const payload = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const userId of event.userIds) {
    const set = subscribers.get(userId);
    if (!set) continue;
    for (const res of [...set]) {
      try {
        res.write(payload);
      } catch {
        unsubscribeMarketEvents(userId, res);
      }
    }
  }
}

export async function publishMarketEvent(input: Omit<MarketRealtimeEvent, 'id' | 'createdAt'>): Promise<void> {
  if (!config.featureRealtime) return;
  const event: MarketRealtimeEvent = {
    ...input,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    createdAt: new Date().toISOString(),
    userIds: [...new Set(input.userIds.filter(Boolean))],
  };
  if (event.userIds.length === 0) return;

  deliverLocal(event);

  try {
    const redis = await getRedis();
    if (redis) {
      // Avoid echo loops in multi-process deployments: local delivery above is
      // enough for this process, other processes receive via pub/sub.
      await redis.publish(CHANNEL, JSON.stringify(event));
    }
  } catch (error) {
    logger.debug({ err: error }, 'Redis realtime publish skipped');
  }
}

let redisSubscriberStarted = false;

export async function startRealtimeSubscriber(): Promise<void> {
  if (redisSubscriberStarted || !config.featureRealtime) return;
  redisSubscriberStarted = true;
  try {
    const redis = await getRedis();
    if (!redis) return;
    const duplicate = redis.duplicate();
    await duplicate.subscribe(CHANNEL, () => undefined);
    duplicate.on('message', (_channel: string, message: string) => {
      try {
        const event = JSON.parse(message) as MarketRealtimeEvent;
        // publishMarketEvent already delivered locally in the originating
        // process; this is intentionally idempotent for clients that simply
        // refetch on any event.
        deliverLocal(event);
      } catch {
        // Ignore malformed pub/sub payloads.
      }
    });
    duplicate.on('error', (error: Error) => logger.debug({ err: error }, 'Realtime Redis subscriber error'));
  } catch (error) {
    logger.debug({ err: error }, 'Realtime Redis subscriber unavailable; local SSE only');
  }
}

export function realtimeSubscriberCount(userId?: string): number {
  if (userId) return subscribers.get(keyForUser(userId))?.size ?? subscribers.get(userId)?.size ?? 0;
  let total = 0;
  for (const set of subscribers.values()) total += set.size;
  return total;
}

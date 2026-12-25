/**
 * Distributed fixed-window rate limiter.
 * Uses Redis when configured (required in production) and an in-process map
 * for tests / local development. After authentication, limits are keyed by
 * user id rather than IP so shared NATs don't lock out an entire household.
 */

import { Request, Response, NextFunction } from 'express';
import { logger } from '../logger.js';
import { getRedis } from '../redis.js';
import type { AuthenticatedRequest } from './auth.js';

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const INCREMENT_WINDOW = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return count
`;

function getWindowKey(windowMs: number): number {
  return Math.floor(Date.now() / windowMs);
}

export function rateLimit(options: {
  windowMs?: number;
  max?: number;
  message?: string;
  name?: string;
  /** Override the identity (defaults to authenticated user id, else client IP). */
  keyGenerator?: (req: Request) => string | undefined;
  /** Return false to skip counting this request (e.g. health checks). */
  skip?: (req: Request) => boolean;
}) {
  const store = new Map<string, RateLimitEntry>();
  const windowMs = options.windowMs ?? 60 * 1000;
  const max = options.max ?? 60;
  const message = options.message ?? 'Too many requests, please try again later';
  const name = options.name ?? 'default';

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (options.skip?.(req)) {
        next();
        return;
      }
      const custom = options.keyGenerator?.(req);
      const userId = (req as AuthenticatedRequest).user?.id;
      const identity = custom
        ? `custom:${custom}`
        : userId
          ? `user:${userId}`
          : `ip:${req.ip ?? 'unknown'}`;
      const window = getWindowKey(windowMs);
      const key = `rl:${name}:${identity}:${window}`;
      const resetAt = (window + 1) * windowMs;
      let count: number;

      const redis = await getRedis();
      if (redis) {
        try {
          count = Number(await redis.eval(INCREMENT_WINDOW, { keys: [key], arguments: [String(windowMs)] }));
        } catch (err) {
          logger.warn({ err: (err as Error).message }, 'Redis rate limit failed; using local fallback');
          count = memoryIncrement(store, key, windowMs);
        }
      } else {
        count = memoryIncrement(store, key, windowMs);
      }

      if (count > max) {
        logger.warn({ name, identity, window }, 'Rate limit exceeded');
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
        res.status(429).json({
          error: 'rate_limited',
          message,
          retry_after: Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)),
        });
        return;
      }

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)));
      res.setHeader('X-RateLimit-Reset', String(resetAt));
      next();
    } catch (err) {
      next(err);
    }
  };
}

function memoryIncrement(store: Map<string, RateLimitEntry>, key: string, windowMs: number): number {
  const now = Date.now();
  if (store.size > 10_000) {
    for (const [k, value] of store) if (value.resetAt < now) store.delete(k);
  }
  let entry = store.get(key);
  if (!entry || entry.resetAt < now) {
    entry = { count: 0, resetAt: now + windowMs };
    store.set(key, entry);
  }
  entry.count++;
  return entry.count;
}

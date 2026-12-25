import { getRedis } from '../../redis.js';

export type Fix = { lat: number; lng: number; accuracy?: number };

const PREFIX = 'market:pos:';
const ttlMs = 45_000;
const memory = new Map<string, Fix & { expires: number }>();

function pruneMemory() {
  const now = Date.now();
  for (const [key, fix] of memory) if (fix.expires <= now) memory.delete(key);
}

export async function setPosition(key: string, fix: Fix | null): Promise<void> {
  const redis = await getRedis();
  if (redis) {
    try {
      if (fix) await redis.set(PREFIX + key, JSON.stringify(fix), { PX: ttlMs });
      else await redis.del(PREFIX + key);
      return;
    } catch {
      // Fall through to the in-process store; presence is best-effort.
    }
  }
  if (fix) memory.set(key, { ...fix, expires: Date.now() + ttlMs });
  else memory.delete(key);
}

export async function getPosition(key: string): Promise<Fix | null> {
  const redis = await getRedis();
  if (redis) {
    try {
      const raw = await redis.get(PREFIX + key);
      return raw ? (JSON.parse(raw) as Fix) : null;
    } catch {
      // fall through
    }
  }
  const fix = memory.get(key);
  if (!fix) return null;
  if (fix.expires <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy };
}

export async function getPositions(keys: string[]): Promise<Map<string, Fix>> {
  const result = new Map<string, Fix>();
  if (keys.length === 0) return result;
  const redis = await getRedis();
  if (redis) {
    try {
      const values = await redis.mGet(keys.map((key) => PREFIX + key));
      values.forEach((raw, index) => {
        if (raw) result.set(keys[index], JSON.parse(raw) as Fix);
      });
      return result;
    } catch {
      // fall through
    }
  }
  pruneMemory();
  for (const key of keys) {
    const fix = memory.get(key);
    if (fix) result.set(key, { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy });
  }
  return result;
}

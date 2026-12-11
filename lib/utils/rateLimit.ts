import { client, safeRedisOperation } from "@/lib/redis";

// Fixed-window rate limit for public routes (no login yet), e.g. vendor sign-up.
// Uses Redis when it is enabled and connected, so the limit holds across server
// instances; otherwise falls back to this instance's memory.

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the window resets (0 when allowed) */
  retryAfterSec: number;
}

const memory = new Map<string, { count: number; resetAt: number }>();

const memoryHit = (key: string, limit: number, windowSec: number): RateLimitResult => {
  const now = Date.now();
  let entry = memory.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowSec * 1000 };
    memory.set(key, entry);
  }
  entry.count += 1;

  // Drop finished windows now and then so the map can't grow without limit
  if (memory.size > 5000) {
    for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k);
  }

  return entry.count <= limit
    ? { allowed: true, retryAfterSec: 0 }
    : { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
};

/**
 * Counts one attempt for `key` and says whether it is within `limit` per `windowSec`.
 * Never throws: if Redis fails mid-request, the memory counter is used instead.
 */
export const hitRateLimit = async (key: string, limit: number, windowSec: number): Promise<RateLimitResult> => {
  const redisKey = `ratelimit:${key}`;
  const fromRedis = await safeRedisOperation<RateLimitResult | null>(async () => {
    if (!client) return null;
    const count = await client.incr(redisKey);
    if (count === 1) await client.expire(redisKey, windowSec);
    if (count <= limit) return { allowed: true, retryAfterSec: 0 };
    const ttl = await client.ttl(redisKey);
    return { allowed: false, retryAfterSec: ttl > 0 ? ttl : windowSec };
  }, null);

  return fromRedis ?? memoryHit(key, limit, windowSec);
};

/** Best-effort client IP for rate limiting (behind a proxy, the first forwarded address). */
export const clientIp = (req: Request): string => {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim() || "unknown";
  return req.headers.get("x-real-ip")?.trim() || "unknown";
};

/** For tests only */
export const resetMemoryRateLimits = () => memory.clear();

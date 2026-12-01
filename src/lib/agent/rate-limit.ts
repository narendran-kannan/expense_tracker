/**
 * Best-effort in-memory token bucket for agent traffic.
 *
 * Serverless deployments get one bucket per instance, which is intentional:
 * this is a runaway-agent guard, not a billing system. A leaked token still
 * has a short TTL and a single-purpose audience.
 */
import { getInsightsForceCooldownSeconds, getRateLimitRps } from "./config";

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const buckets = new Map<string, Bucket>();
const FORCE_KEYS = new Map<string, number>();

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

function prune(now: number) {
  if (buckets.size < 5000) return;
  for (const [key, bucket] of buckets) {
    if (now - bucket.updatedAt > 10 * 60 * 1000) buckets.delete(key);
  }
}

/**
 * Consume one token for `key`. Burst capacity is twice the configured RPS so
 * short bursts (a UI listing followed by a detail fetch) are not throttled.
 */
export function checkRateLimit(
  key: string,
  rps: number = getRateLimitRps(),
  now: number = Date.now()
): RateLimitResult {
  prune(now);

  const capacity = Math.max(1, rps * 2);
  const refillPerMs = rps / 1000;
  const bucket = buckets.get(key) ?? { tokens: capacity, updatedAt: now };
  const elapsed = Math.max(0, now - bucket.updatedAt);
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
  bucket.updatedAt = now;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSeconds: 0 };
  }

  buckets.set(key, bucket);
  const retryAfterSeconds = Math.max(1, Math.ceil((1 - bucket.tokens) / rps));
  return { allowed: false, remaining: 0, retryAfterSeconds };
}

/**
 * Cooldown for `insights.get?force=true`. Regeneration hits an external model,
 * so an agent loop must not be able to drive it without bound.
 */
export function checkInsightsForceCooldown(
  principal: string,
  now: number = Date.now()
): { allowed: boolean; retryAfterSeconds: number } {
  const cooldownMs = getInsightsForceCooldownSeconds() * 1000;
  const last = FORCE_KEYS.get(principal) ?? 0;
  const elapsed = now - last;
  if (elapsed < cooldownMs) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000)),
    };
  }
  FORCE_KEYS.set(principal, now);
  return { allowed: true, retryAfterSeconds: 0 };
}

/** Test seam. */
export function resetRateLimits() {
  buckets.clear();
  FORCE_KEYS.clear();
}

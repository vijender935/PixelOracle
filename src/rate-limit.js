import { MCP_RATE_LIMIT, MCP_RATE_WINDOW_MS } from './constants.js';

const buckets = new Map();

export function resetRateLimitBuckets() {
  buckets.clear();
}

export function checkRateLimit(key, limit = MCP_RATE_LIMIT, windowMs = MCP_RATE_WINDOW_MS, now = Date.now()) {
  const bucketKey = String(key || 'anonymous');
  const current = buckets.get(bucketKey);
  if (!current || now - current.start >= windowMs) {
    buckets.set(bucketKey, { start: now, count: 1 });
    return { allowed: true, remaining: limit - 1, retryAfterMs: 0 };
  }
  if (current.count >= limit) {
    return { allowed: false, remaining: 0, retryAfterMs: windowMs - (now - current.start) };
  }
  current.count += 1;
  return { allowed: true, remaining: limit - current.count, retryAfterMs: 0 };
}

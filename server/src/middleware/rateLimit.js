const MAX_BUCKETS = 10000;

export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 100,
  keyPrefix = 'global',
  skipInTest = true,
  message = 'Too many requests. Please try again shortly.'
} = {}) {
  const buckets = new Map();

  function pruneExpired(now) {
    if (buckets.size < MAX_BUCKETS) return;
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
    if (buckets.size >= MAX_BUCKETS) {
      buckets.clear();
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    if (skipInTest && process.env.NODE_ENV === 'test') {
      return next();
    }

    const now = Date.now();
    pruneExpired(now);

    const ip =
      req.ip ||
      req.socket?.remoteAddress ||
      'unknown';
    const bucketKey = `${keyPrefix}:${ip}`;
    let entry = buckets.get(bucketKey);

    if (!entry || entry.resetAt <= now) {
      entry = {
        count: 0,
        resetAt: now + windowMs
      };
      buckets.set(bucketKey, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > max) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message,
          details: null
        }
      });
    }

    return next();
  };
}

export const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  keyPrefix: 'auth',
  message: 'Too many authentication attempts. Please wait a few minutes and try again.'
});

export const guestLookupRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyPrefix: 'guest_lookup',
  message: 'Too many booking lookup attempts. Please try again shortly.'
});

export const apiRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 400,
  keyPrefix: 'api',
  message: 'Rate limit exceeded. Please slow down and try again.'
});

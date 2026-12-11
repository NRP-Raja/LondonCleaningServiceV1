const DEFAULT_MAX_BUCKETS = 10000;

function getClientIp(req) {
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

function normalizeBucketKey(keyPrefix, rawKey) {
  const cleanKey = String(rawKey ?? 'unknown').trim().toLowerCase() || 'unknown';
  return `${keyPrefix}:${cleanKey}`;
}

export function createKeyedRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 100,
  keyPrefix = 'global',
  maxBuckets = DEFAULT_MAX_BUCKETS,
  skipInTest = true
} = {}) {
  const effectiveMaxBuckets = Math.max(1, Math.floor(Number(maxBuckets) || DEFAULT_MAX_BUCKETS));
  const buckets = new Map();

  function evictIfNeeded(now) {
    if (buckets.size < effectiveMaxBuckets) return;

    // 1. Delete expired entries first
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }

    // 2. Bounded LRU eviction: remove ONLY the oldest entries (Map insertion order)
    while (buckets.size >= effectiveMaxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  function touch(bucketKey, entry) {
    buckets.delete(bucketKey);
    buckets.set(bucketKey, entry);
  }

  function check(rawKey, now = Date.now()) {
    if (skipInTest && process.env.NODE_ENV === 'test') {
      return {
        allowed: true,
        limited: false,
        count: 0,
        remaining: max,
        retryAfterSec: 0,
        resetAt: now + windowMs
      };
    }

    const bucketKey = normalizeBucketKey(keyPrefix, rawKey);
    const entry = buckets.get(bucketKey);
    if (!entry) {
      return {
        allowed: true,
        limited: false,
        count: 0,
        remaining: max,
        retryAfterSec: 0,
        resetAt: now + windowMs
      };
    }

    if (entry.resetAt <= now) {
      buckets.delete(bucketKey);
      return {
        allowed: true,
        limited: false,
        count: 0,
        remaining: max,
        retryAfterSec: 0,
        resetAt: now + windowMs
      };
    }

    // Refresh recency on active access
    touch(bucketKey, entry);

    const remaining = Math.max(0, max - entry.count);
    const allowed = entry.count < max;
    const retryAfterSec = allowed
      ? 0
      : Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    return {
      allowed,
      limited: !allowed,
      count: entry.count,
      remaining,
      retryAfterSec,
      resetAt: entry.resetAt
    };
  }

  function consume(rawKey, now = Date.now()) {
    if (skipInTest && process.env.NODE_ENV === 'test') {
      return {
        allowed: true,
        limited: false,
        count: 0,
        remaining: max,
        retryAfterSec: 0,
        resetAt: now + windowMs
      };
    }

    const bucketKey = normalizeBucketKey(keyPrefix, rawKey);
    let entry = buckets.get(bucketKey);

    if (entry && entry.resetAt > now) {
      entry.count += 1;
      touch(bucketKey, entry);
    } else {
      if (entry) {
        buckets.delete(bucketKey);
      }
      evictIfNeeded(now);
      entry = {
        count: 1,
        resetAt: now + windowMs
      };
      buckets.set(bucketKey, entry);
    }

    const remaining = Math.max(0, max - entry.count);
    const allowed = entry.count <= max;
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    return {
      allowed,
      limited: !allowed,
      count: entry.count,
      remaining,
      retryAfterSec,
      resetAt: entry.resetAt
    };
  }

  function reset(rawKey) {
    const bucketKey = normalizeBucketKey(keyPrefix, rawKey);
    return buckets.delete(bucketKey);
  }

  function clear() {
    buckets.clear();
  }

  function size() {
    return buckets.size;
  }

  return {
    check,
    consume,
    recordFailure: consume,
    reset,
    clear,
    size
  };
}

export const createKeyedTracker = createKeyedRateLimiter;

export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 100,
  keyPrefix = 'global',
  maxBuckets = DEFAULT_MAX_BUCKETS,
  skipInTest = true,
  keyGenerator = null,
  message = 'Too many requests. Please try again shortly.'
} = {}) {
  const limiter = createKeyedRateLimiter({
    windowMs,
    max,
    keyPrefix,
    maxBuckets,
    skipInTest
  });

  const rateLimitMiddleware = function rateLimitMiddleware(req, res, next) {
    if (skipInTest && process.env.NODE_ENV === 'test') {
      return next();
    }

    const rawKey =
      typeof keyGenerator === 'function' ? keyGenerator(req) : getClientIp(req);
    const result = limiter.consume(rawKey);

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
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

  rateLimitMiddleware.limiter = limiter;
  rateLimitMiddleware.reset = (key) => limiter.reset(key);
  rateLimitMiddleware.clear = () => limiter.clear();
  return rateLimitMiddleware;
}

export const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  keyPrefix: 'auth',
  message:
    'Too many authentication attempts. Please wait a few minutes and try again.'
});

export const guestLookupRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyPrefix: 'guest_lookup',
  message: 'Too many booking lookup attempts. Please try again shortly.'
});

export const bookingCreateRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyPrefix: 'booking_create',
  message: 'Too many booking creation attempts. Please try again shortly.'
});

export const uploadRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyPrefix: 'upload',
  keyGenerator: (req) =>
    req.user?.id ? `user:${req.user.id}` : `ip:${getClientIp(req)}`,
  message: 'Too many photo upload attempts. Please try again shortly.'
});

export const exportRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyPrefix: 'export',
  keyGenerator: (req) =>
    req.user?.id ? `user:${req.user.id}` : `ip:${getClientIp(req)}`,
  message: 'Too many export requests. Please try again shortly.'
});

export const photoDownloadRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyPrefix: 'photo_download',
  message: 'Too many photo download requests. Please try again shortly.'
});

export const apiRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 400,
  keyPrefix: 'api',
  message: 'Rate limit exceeded. Please slow down and try again.'
});

export const loginAccountTracker = createKeyedTracker({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: 'login_account',
  skipInTest: true
});

export const guestReferenceTracker = createKeyedTracker({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyPrefix: 'guest_ref',
  skipInTest: true
});

'use strict';

/**
 * Rate limiter đơn giản trong bộ nhớ (đủ dùng cho một instance Node.js).
 * Nếu triển khai nhiều instance, nên thay bằng Redis store.
 */
function createRateLimiter({ windowMs, max, message = 'Bạn thao tác quá nhanh, vui lòng thử lại sau.' }) {
  const hits = new Map();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, Math.max(10000, windowMs));
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  return function rateLimit(req, res, next) {
    const key = `${req.ip}|${req.baseUrl}${req.path}`;
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: message, retryAfter });
    }
    return next();
  };
}

module.exports = { createRateLimiter };

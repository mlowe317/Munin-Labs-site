// In-memory fixed-window rate limiter. Per instance only: put a shared limiter
// (or the host's WAF) in front for multi-instance deployments.

export function createRateLimiter({ windowMs = 60_000, max = 120, key = (req) => req.ip || 'unknown' } = {}) {
  const hits = new Map();
  return function rateLimit(req, res, next) {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, e] of hits) if (e.resetAt <= now) hits.delete(k);
    const k = key(req);
    let entry = hits.get(k);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(k, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
    }
    return next();
  };
}

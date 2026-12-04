const buckets = new Map();

function limited(action, limit) {
  return (req, res, next) => {
    const now = Date.now();
    if (buckets.size >= 10_000) {
      for (const [key, bucket] of buckets) if (bucket.until <= now) buckets.delete(key);
    }
    const key = action + ":" + req.user._id;
    const existing = buckets.get(key);
    const bucket = existing?.until > now ? existing : { count: 0, until: now + 60_000 };
    if (bucket.count >= limit || (!existing && buckets.size >= 10_000)) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.until - now) / 1000))));
      return res.status(429).send({ message: "Too many Community requests. Try again shortly." });
    }
    bucket.count += 1;
    buckets.set(key, bucket);
    return next();
  };
}

module.exports = { limited };

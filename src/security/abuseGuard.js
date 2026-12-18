const memoryBuckets = new Map();

export function parseIdSet(envValue = '') {
  return new Set(
    String(envValue || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  );
}

export function isUserBanned(userId, envKey = 'AI_BANNED_USER_IDS') {
  if (!userId) return false;
  const banned = parseIdSet(process.env[envKey]);
  return banned.has(String(userId));
}

export function isRepeatedSpam(text = '', threshold = 8) {
  return new RegExp(`(.)\\1{${threshold},}`).test(text);
}

export function checkBurstRateLimit(key, { maxRequests = 5, windowMs = 15_000 } = {}) {
  const now = Date.now();
  const entry = memoryBuckets.get(key);

  if (!entry || now > entry.resetAt) {
    memoryBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: maxRequests - 1, retryAfterMs: 0 };
  }

  if (entry.count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(0, entry.resetAt - now),
    };
  }

  entry.count += 1;
  return {
    allowed: true,
    remaining: maxRequests - entry.count,
    retryAfterMs: 0,
  };
}

// Pembersihan ringan bucket lama agar memori tidak membengkak
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryBuckets.entries()) {
    if (now > entry.resetAt) {
      memoryBuckets.delete(key);
    }
  }
}, 60_000).unref?.();

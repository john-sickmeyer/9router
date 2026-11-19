const REFRESH_RESULT_TTL_MS = 10_000;
const refreshDedupCache = new Map();
// Next may bundle the dashboard and the background scheduler separately. They
// still share one Node process and must only exchange a rotating Claude grant once.
const claudeCache = globalThis[Symbol.for("9router.claudeRefreshDedup")] ??= new Map();

export async function dedupRefresh(provider, oldToken, fn, log) {
  if (!oldToken) return fn();
  const key = `${provider}:${oldToken}`;
  const cache = provider === "claude" ? claudeCache : refreshDedupCache;
  const hit = cache.get(key);
  if (hit) {
    if (hit.promise) {
      log?.info?.("TOKEN_REFRESH", `Reusing in-flight refresh for ${provider}`);
      return hit.promise;
    }
    if (hit.expiresAt > Date.now()) {
      log?.info?.("TOKEN_REFRESH", `Reusing recent refresh result for ${provider}`);
      return hit.result;
    }
    cache.delete(key);
  }
  const promise = (async () => {
    try {
      const result = await fn();
      const ttl = provider === "claude" && result?.error === "invalid_grant" ? 30 * 60 * 1000 : REFRESH_RESULT_TTL_MS;
      const entry = { result, expiresAt: Date.now() + ttl };
      cache.set(key, entry);
      if (provider === "claude") {
        setTimeout(() => { if (cache.get(key) === entry) cache.delete(key); }, ttl).unref?.();
      }
      return result;
    } catch (err) {
      cache.delete(key);
      throw err;
    }
  })();
  cache.set(key, { promise });
  return promise;
}

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { CLAUDE_QUOTA_RECHECK_MS, CLAUDE_QUOTA_RESET_TOLERANCE_MS, QUOTA_LOOKUP_TIMEOUT_MS } from "open-sse/config/errorConfig.js";
import { MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { checkAndRefreshToken } from "./tokenRefresh.js";
import { hasIncludedClaudeUsage, hasClaudeExtraUsage } from "open-sse/services/claudeRouting.js";
import { getClaudeQuotaBlock } from "./claudeQuota.js";

const QUOTA_LOCK_PREFIX = "claudeQuotaLock_";
const checks = new Map();
const metadataKey = key => QUOTA_LOCK_PREFIX + key.slice(MODEL_LOCK_PREFIX.length);
const activeLocks = connection => Object.keys(connection).filter(key => key.startsWith(MODEL_LOCK_PREFIX)
  && Date.parse(connection[key]) > Date.now());
const quotaNames = (key) => {
  if (key === MODEL_LOCK_ALL) return ["session (5h)", "weekly (7d)"];
  const family = /^modelLock_claude-([a-z]+)-/.exec(key)?.[1];
  return family ? [`weekly ${family} (7d)`] : [];
};

export function claudeQuotaLockUpdate(model, expiry, status, quota) {
  return { [`${QUOTA_LOCK_PREFIX}${model || "__all"}`]: Number(status) === 429 && quota?.name
    ? { expiry, window: quota.name } : null };
}

function lockWindow(connection, key, usage) {
  const metadata = connection[metadataKey(key)];
  if (metadata !== undefined) return metadata?.expiry === connection[key] ? metadata.window : null;
  if ([401, 403].includes(Number(connection.errorCode))) return null;
  // Legacy records shared one lastError across models. Match the lock's exact
  // reset time to a real quota window instead of trusting that unrelated error.
  return quotaNames(key).find(name => {
    const reset = Date.parse(usage?.quotas?.[name]?.resetAt);
    return Number.isFinite(reset) && Math.abs(reset - Date.parse(connection[key])) <= CLAUDE_QUOTA_RESET_TOLERANCE_MS;
  }) || null;
}

export async function reconcileClaudeQuota(connection, usage) {
  if (connection.provider !== "claude" || !usage?.quotas || usage.stale) return connection;
  const locks = activeLocks(connection);
  const windows = new Map(locks.map(key => [key, lockWindow(connection, key, usage)]));
  const clear = locks.filter(key => {
    const window = windows.get(key);
    const remaining = usage.quotas[window]?.remainingPercentage;
    if (!window || !Number.isFinite(remaining) || remaining <= 0) return false;
    const quota = usage.quotas[window];
    if (!(window === "session (5h)" && quota.idle === true) && !Number.isFinite(Date.parse(quota.resetAt))) return false;
    // A reset of one window cannot override another exhausted applicable window.
    const model = key === MODEL_LOCK_ALL ? null : key.slice(MODEL_LOCK_PREFIX.length).split("@")[0];
    return !getClaudeQuotaBlock(usage, model, Date.now(), true);
  });
  // Learn the quota scope of existing locks before a later reset can move the
  // window's timestamp. This migrates old records only from matching live data.
  const learned = locks.filter(key => connection[metadataKey(key)] === undefined && windows.get(key));
  if (!clear.length && !learned.length) return connection;
  const patch = Object.fromEntries([
    ...learned.map(key => [metadataKey(key), { expiry: connection[key], window: windows.get(key) }]),
    ...clear.flatMap(key => [[key, null], [metadataKey(key), null]]),
  ]);
  if (clear.length && !locks.some(key => !clear.includes(key))) Object.assign(patch, {
    testStatus: "unavailable", lastError: null, lastErrorAt: null, errorCode: null, backoffLevel: 0,
  });
  const ifUnchanged = Object.fromEntries([...Object.keys(connection).filter(key => key.startsWith(MODEL_LOCK_PREFIX)),
    "lastError", "lastErrorAt", "errorCode"].map(key => [key, connection[key]]));
  return await updateProviderConnection(connection.id, patch, { ifUnchanged }) || connection;
}

export async function refreshClaudeQuota(connection, { force = false } = {}) {
  const locks = activeLocks(connection);
  if (!locks.length) return force ? lookupClaudeQuota(connection, true) : undefined;
  const state = JSON.stringify([connection.lastErrorAt, locks.map(key => [key, connection[key]])]);
  const cached = checks.get(connection.id);
  if (cached?.state === state) {
    if (cached.pending) {
      if (!force) return cached.promise;
      await cached.promise; // A reset needs a new read after any pre-reset lookup.
    } else if (!force && cached.expiresAt > Date.now()) return cached.promise;
  }
  const entry = { state, pending: true, expiresAt: Date.now() + CLAUDE_QUOTA_RECHECK_MS };
  entry.promise = lookupClaudeQuota(connection, true).finally(() => { entry.pending = false; });
  checks.set(connection.id, entry);
  return entry.promise;
}

async function lookupClaudeQuota(connection, force) {
  const signal = AbortSignal.timeout(QUOTA_LOOKUP_TIMEOUT_MS);
  const deadline = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  try {
    return await Promise.race([deadline, (async () => {
      const credentials = await checkAndRefreshToken("claude", connection);
      if (signal.aborted) return;
      const proxy = await resolveConnectionProxyConfig(credentials.providerSpecificData || {});
      const usage = await getClaudeUsage(credentials.accessToken, proxy, { force, signal });
      if (signal.aborted) return;
      await reconcileClaudeQuota(connection, usage);
      return usage;
    })()]);
  } catch {
    // Failed reads do not establish recovery and never remove locks.
  }
}

// Evaluate outside the shared selection mutex. Unknown billing state skips only
// the affected connection. Reuse the provider's per-token cached usage reads.
export async function prepareClaudePool(model, fast, bindings, excluded, standardBindings = []) {
  const approved = new Map(bindings.map(binding => [binding.connectionId, binding]));
  const standard = new Map(standardBindings.map(binding => [binding.connectionId, binding]));
  const decisions = new Map();
  const connections = await getProviderConnections({ provider: "claude", isActive: true });
  await Promise.all(connections.filter(c => c.isActive !== false && c.authType === "oauth" && c.accessToken
    && !excluded.has(c.id) && (fast ? approved.has(c.id) : !approved.has(c.id) || standard.has(c.id))).map(async connection => {
    const binding = (fast ? approved : standard).get(connection.id) || null;
    const locks = activeLocks(connection);
    const usage = locks.length && (fast || !binding) ? await refreshClaudeQuota(connection) : await lookupClaudeQuota(connection, false);
    if (binding ? !hasClaudeExtraUsage(usage) : !hasIncludedClaudeUsage(usage, model)) return;
    // Verified Extra Usage can cover an included-quota hold. Other holds still apply.
    const includedLocks = new Map(locks.filter(key => binding && (key === MODEL_LOCK_ALL || key === MODEL_LOCK_PREFIX + model)
      && lockWindow(connection, key, usage)).map(key => [key, connection[key]]));
    decisions.set(connection.id, { binding,
      loginAt: connection.providerSpecificData?.claudeReauthorizedAt,
      allowsLocks(current, lockKey) {
        if (!binding || current.lastErrorAt !== connection.lastErrorAt) return false;
        const relevant = activeLocks(current).filter(key => key === MODEL_LOCK_ALL || key === MODEL_LOCK_PREFIX + model
          || key === MODEL_LOCK_PREFIX + lockKey);
        return relevant.length > 0 && relevant.every(key => includedLocks.get(key) === current[key]);
      },
    });
  }));
  return decisions;
}

export async function recoverClaudeQuotaForSelection(model, excluded, onlyConnectionId = null) {
  const connections = (await getProviderConnections({ provider: "claude", isActive: true }))
    .filter(connection => !excluded.has(connection.id) && (!onlyConnectionId || connection.id === onlyConnectionId));
  const relevant = connection => activeLocks(connection).some(key => key === MODEL_LOCK_ALL || key === `${MODEL_LOCK_PREFIX}${model}`);
  const work = Promise.all(connections.filter(connection => connection.accessToken && relevant(connection))
    .map(connection => refreshClaudeQuota(connection)));
  if (connections.every(relevant)) await work;
  else void work.catch(() => {}); // Restore reset accounts without delaying healthy traffic.
}
/**
 * Recover Claude OAuth model locks invalidated by a usage reset outside 9router.
 *
 * A Claude 429 carries the upstream window reset time (often hours or days away),
 * and the local model lock keeps that deadline. A limit reset grant consumed in
 * claude.ai or Claude Code frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the OAuth usage endpoint whether the window is still
 * exhausted and clear the stale lock when it is not.
 */

import { isModelLockActive, buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 5 min instead of adding one GET per request.
// Matches the usage cache TTL so a probe never reads fresher data than the UI.
const PROBE_TTL_MS = 300_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: false,
  };
}

function isWindowExhausted(window) {
  if (!window || typeof window !== "object") return false;
  if (typeof window.used === "number") return window.used >= 100;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage <= 0;
  return false;
}

/**
 * Return true only when a live Claude OAuth usage payload explicitly shows
 * capacity available for the requested model (all applicable windows < 100%).
 * Any error payload or missing quota data returns false so the lock stays.
 * @param {object|null|undefined} usage
 * @param {string|null} model
 * @returns {boolean}
 */
export function isClaudeUsageAvailable(usage, model = null) {
  if (usage?.plan !== "Claude Code") return false;
  const quotas = usage?.quotas;
  if (!quotas || typeof quotas !== "object") return false;

  const entries = Object.entries(quotas).filter(([, w]) =>
    w && typeof w === "object" && (typeof w.used === "number" || typeof w.remainingPercentage === "number")
  );
  if (entries.length === 0) return false;

  if (isWindowExhausted(quotas["session (5h)"])) return false;
  if (isWindowExhausted(quotas["weekly (7d)"])) return false;

  const lowerModel = model ? String(model).toLowerCase() : null;
  for (const [key, window] of entries) {
    const match = key.match(/^weekly (.+) \(7d\)$/);
    if (!match) continue;
    const family = match[1].trim().toLowerCase();
    // When a model is specified, only block on a matching model-scoped weekly
    // window; for an account-level lock (model === null), require every window.
    if (!lowerModel || lowerModel.includes(family)) {
      if (isWindowExhausted(window)) return false;
    }
  }

  return true;
}

async function probeConnection(conn, model) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `claude | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
    if (!isClaudeUsageAvailable(usage, model)) return false;

    await updateProviderConnection(connection.id, {
      testStatus: "active",
      ...buildClearModelLocksUpdate(connection),
    });
    log.info("AUTH", `claude | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Claude OAuth connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverClaudeRateLimitLocks(providerId, model) {
  if (providerId !== "claude") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      !activeLocks(conn).some(key => Object.hasOwn(conn, metadataKey(key))) &&
      conn.authType === "oauth" && isModelLockActive(conn, model) && Number(conn.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn, model)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery failed: ${error.message}`);
    return false;
  }
}

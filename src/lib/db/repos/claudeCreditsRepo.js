import { createHash, randomInt, randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { CREDIT_PROBE, CREDIT_RECHECK_MS, FABLE_CAPACITY_TRIAL_MS, FABLE_POOL_WAIT_MS, LEGACY_CREDIT_RECHECK_MS } from "../../../../open-sse/config/claudeCredits.js";
import { checkFallbackError } from "../../../../open-sse/services/accountFallback.js";
import { MEMORY_CONFIG } from "../../../../open-sse/config/runtimeConfig.js";

const SCOPE = "studioClaudeCredits";
const SESSION_SCOPE = "studioClaudeCreditSessions";
const fingerprint = key => createHash("sha256").update(key).digest("hex");
const capacityReset = link => Math.max(link.capacity?.until || 0, link.capacity?.trialUntil || 0);

function read(db, id) {
  const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, id]);
  return row ? JSON.parse(row.value) : null;
}

function write(db, id, link) {
  db.run("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
    [SCOPE, id, JSON.stringify(link)]);
}

function keyMatches(link, connection) {
  return connection?.apiKey && link.keyHash === fingerprint(connection.apiKey);
}

function recordedLimit(link, now) {
  if (link.balanceUsd == null || link.estimateRetiredAt) return null;
  if (Date.parse(link.expiresAt) <= now) return "grant-expired";
  if (link.spentUsd >= link.balanceUsd) return "estimate-exhausted";
  if (link.unpriced) return "unpriced-usage";
  return null;
}

function setOffline(link, reason, since) {
  delete link.capacity;
  link.offlineAt = new Date(since).toISOString();
  link.offlineReason = reason;
  link.retryAt = new Date(since + CREDIT_RECHECK_MS).toISOString();
}

// Old links recorded only a six-hour retry time. Keep the original failure
// time when converting them to the weekly schedule.
function normalizeRecovery(link, now) {
  // The previous release parked rate-limited keys for a week when the pool fell
  // back to OAuth. Schedule one real recovery probe for each unverified hold.
  if (link.offlineReason === "capacity" && Date.parse(link.retryAt) > now &&
      !(Date.parse(link.lastProbeAt) >= Date.parse(link.offlineAt))) {
    link.retryAt = new Date(now).toISOString();
    return true;
  }
  if (link.offlineAt) return false;
  if (link.retryAt) {
    const since = Date.parse(link.retryAt) - LEGACY_CREDIT_RECHECK_MS;
    setOffline(link, "balance", Number.isFinite(since) ? since : now);
    return true;
  }
  const reason = recordedLimit(link, now);
  if (!reason) return false;
  setOffline(link, reason, reason === "grant-expired" ? Date.parse(link.expiresAt) : now);
  return true;
}

function activeAccount(db, link) {
  return db.get("SELECT id FROM providerConnections WHERE id=? AND provider='claude' AND authType='oauth' AND isActive=1", [link.accountId]);
}

function activeKey(db, id, link) {
  if (!activeAccount(db, link)) return null;
  const row = db.get("SELECT data FROM providerConnections WHERE id=? AND provider='anthropic' AND authType='apikey' AND isActive=1", [id]);
  const key = row && JSON.parse(row.data);
  return keyMatches(link, key) ? key : null;
}

export async function claudeCreditDashboard(connections) {
  const db = await getAdapter();
  const keys = connections.filter(c => c.provider === "anthropic" && c.authType === "apikey");
  const accounts = connections.filter(c => c.provider === "claude" && c.authType === "oauth");
  const links = [];
  for (const row of db.all("SELECT key,value FROM kv WHERE scope=?", [SCOPE])) {
    const link = JSON.parse(row.value);
    const key = keys.find(k => k.id === row.key);
    const account = accounts.find(a => a.id === link.accountId);
    const keyChanged = !keyMatches(link, key);
    const paused = keyChanged || key?.isActive === false || !account || account.isActive === false;
    const now = Date.now();
    normalizeRecovery(link, now);
    const reset = capacityReset(link);
    const cooldownUntil = reset > now ? new Date(reset).toISOString() : null;
    links.push({ keyId: row.key, accountId: link.accountId, keyChanged,
      status: paused ? "paused" : link.retryAt ? "offline" : cooldownUntil ? "cooldown" : "online", cooldownUntil,
      remainingUsd: link.estimateRetiredAt || link.balanceUsd == null ? null : Math.max(0, link.balanceUsd - link.spentUsd),
      expiresAt: link.estimateRetiredAt ? null : link.expiresAt, retryAt: link.retryAt,
      offlineAt: link.offlineAt ?? null, offlineReason: link.offlineReason ?? null,
      lastProbeAt: link.lastProbeAt ?? null, lastProbeStatus: link.lastProbeStatus ?? null,
      lastProbeModel: link.lastProbeModel ?? null, lastProbeReason: link.lastProbeReason ?? null,
      spentUsd: link.spentUsd, unpriced: link.unpriced });
  }
  const identity = c => ({ id: c.id, name: c.email || c.name || c.id, active: c.isActive !== false });
  return { accounts: accounts.map(identity), keys: keys.map(identity), links };
}

export async function saveClaudeCreditLink(input) {
  const db = await getAdapter();
  const { keyId, accountId, action } = input || {};
  if (typeof keyId !== "string" || !keyId) throw new Error("Select an Anthropic API key.");
  if (action === "unlink") {
    db.run("DELETE FROM kv WHERE scope=? AND key=?", [SCOPE, keyId]);
    return;
  }
  if (action !== "link" || input.promoOnly !== true) throw new Error("Confirm the organization's promotional-only billing setup.");
  const balance = input.balanceUsd ?? null;
  const expiry = input.expiresAt ?? null;
  if (balance !== null && (!Number.isFinite(balance) || balance < 0 || typeof expiry !== "string" || !(Date.parse(expiry) > Date.now()))) {
    throw new Error("Enter the current promotional balance and a future expiry.");
  }
  if (balance === null && expiry !== null) throw new Error("Enter both balance and expiry, or leave both blank.");
  db.transaction(() => {
    const account = db.get("SELECT id FROM providerConnections WHERE id=? AND provider='claude' AND authType='oauth'", [accountId || ""]);
    const key = db.get("SELECT data FROM providerConnections WHERE id=? AND provider='anthropic' AND authType='apikey'", [keyId]);
    const secret = key && JSON.parse(key.data).apiKey;
    if (!account || !secret) throw new Error("Select a saved Claude account and Anthropic key.");
    const keyHash = fingerprint(secret);
    for (const row of db.all("SELECT key,value FROM kv WHERE scope=? AND key<>?", [SCOPE,keyId])) {
      const other = JSON.parse(row.value);
      if (other.accountId === accountId || other.keyHash === keyHash) throw new Error("This account or key already has a link. Remove it before relinking.");
    }
    const link = { accountId, keyHash, revision: randomUUID(), balanceUsd: balance,
      expiresAt: expiry && new Date(expiry).toISOString(), spentUsd: 0, unpriced: 0, retryAt: null };
    const prior = read(db, keyId);
    if (prior?.keyHash === keyHash && prior.accountId === accountId) {
      normalizeRecovery(prior, Date.now());
      // Editing the estimate is independent of proving the credential recovered.
      Object.assign(link, { offlineAt: prior.offlineAt, offlineReason: prior.offlineReason, retryAt: prior.retryAt,
        lastProbeAt: prior.lastProbeAt, lastProbeStatus: prior.lastProbeStatus, lastProbeModel: prior.lastProbeModel,
        lastProbeReason: prior.lastProbeReason, probeLeaseUntil: prior.probeLeaseUntil, capacity: prior.capacity });
    }
    normalizeRecovery(link, Date.now());
    write(db, keyId, link);
  });
}

export async function hasClaudeCreditLinks() {
  const db = await getAdapter();
  return Boolean(db.get("SELECT 1 FROM kv WHERE scope=? LIMIT 1", [SCOPE]));
}

export function claudeCreditSessionKey(apiKey, model, sessionId) {
  return sessionId ? fingerprint(JSON.stringify([apiKey || null, model, sessionId])) : null;
}

// Reserve an alternate during selection for fair placement, but keep the
// cache owner until the alternate has actually accepted a request.
export async function assignClaudeCreditSession(available, sessionKey, now = Date.now(), waiting = false) {
  if (!sessionKey) return available[randomInt(available.length)];
  const db = await getAdapter();
  return db.transaction(() => {
    db.run("DELETE FROM kv WHERE scope=? AND json_extract(value,'$.lastUsedAt')<=?", [SESSION_SCOPE, now - MEMORY_CONFIG.sessionTtlMs]);
    const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SESSION_SCOPE, sessionKey]);
    const previous = row && JSON.parse(row.value);
    const home = previous?.version === 2 ? previous.connectionId : null;
    let selected = available.find(c => c.id === home);
    if (!selected && previous?.attemptUntil > now) selected = available.find(c => c.id === previous.attemptId);
    if (!selected) {
      const counts = new Map(db.all(`SELECT CASE WHEN json_extract(value,'$.attemptUntil')>?
        THEN json_extract(value,'$.attemptId') ELSE json_extract(value,'$.connectionId') END AS id, count(*) AS n
        FROM kv WHERE scope=? AND key<>? AND json_extract(value,'$.version')=2 GROUP BY id`, [now, SESSION_SCOPE, sessionKey]).map(r => [r.id, r.n]));
      // Old rows recorded the last rejected key too. Keep it in a tie, but
      // distribute previously unverified sessions when the old rows piled up.
      const tie = available.find(c => c.id === previous?.connectionId) || available[0];
      selected = available.reduce((least, c) => (counts.get(c.id) || 0) < (counts.get(least.id) || 0) ? c : least, tie);
    }
    const next = { version: 2, connectionId: home || selected.id, lastUsedAt: now };
    if (waiting && previous?.attemptUntil > now && (selected.id === next.connectionId || previous.attemptId === selected.id)) {
      Object.assign(next, { attemptId: previous.attemptId, attemptToken: previous.attemptToken, attemptUntil: previous.attemptUntil });
    } else if (selected.id !== next.connectionId) {
      Object.assign(next, { attemptId: selected.id, attemptUntil: now + FABLE_POOL_WAIT_MS });
      if (!waiting) next.attemptToken = randomUUID();
    }
    db.run("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
      [SESSION_SCOPE, sessionKey, JSON.stringify(next)]);
    return next.attemptToken && !waiting ? { ...selected, claudeSessionAttempt: next.attemptToken } : selected;
  });
}

export async function settleClaudeCreditSession(sessionKey, attemptToken, accepted) {
  if (!attemptToken) return;
  const db = await getAdapter();
  db.run(`UPDATE kv SET value=json_remove(
    json_set(value,'$.connectionId',CASE WHEN ? THEN json_extract(value,'$.attemptId') ELSE json_extract(value,'$.connectionId') END),
    '$.attemptId','$.attemptToken','$.attemptUntil') WHERE scope=? AND key=? AND json_extract(value,'$.attemptToken')=?`,
    [accepted ? 1 : 0, SESSION_SCOPE, sessionKey, attemptToken]);
}

// Gate the first retries on a key whose rate limit just reset. A new 429
// supplies the real reset; a confirmed completion clears the backoff.
export async function admitClaudeCreditAttempt(keyId, revision, model, now = Date.now()) {
  const db = await getAdapter();
  return db.transaction(() => {
    const link = read(db, keyId);
    if (!link || link.revision !== revision || link.retryAt) return false;
    if (link.capacity?.model !== model) return null;
    if (capacityReset(link) > now) return false;
    link.capacity.trialUntil = now + FABLE_CAPACITY_TRIAL_MS;
    link.capacity.trialToken = randomUUID();
    write(db, keyId, link);
    return link.capacity.trialToken;
  });
}

export async function confirmClaudeCreditTrial(keyId, revision, token) {
  const db = await getAdapter();
  db.transaction(() => {
    const link = read(db, keyId);
    if (!link || link.revision !== revision || link.capacity?.trialToken !== token) return;
    delete link.capacity;
    write(db, keyId, link);
  });
}

export async function eligibleClaudeCreditKeys(connections, now = Date.now(), { includeUnlinked = false, model, cooldowns } = {}) {
  const db = await getAdapter();
  const eligible = new Map();
  for (const c of connections) {
    const link = read(db, c.id);
    if (!link) {
      if (includeUnlinked) eligible.set(c.id, null);
      continue;
    }
    if (c.isActive === false || !keyMatches(link, c) || link.retryAt || recordedLimit(link, now) || !activeAccount(db, link)) continue;
    const until = capacityReset(link);
    if (until > now && (!model || link.capacity.model === model)) {
      cooldowns?.set(c.id, new Date(until).toISOString());
      continue;
    }
    eligible.set(c.id, link.revision);
  }
  return eligible;
}

export async function suspendClaudeCredits(keyId, revision, reason, now = Date.now()) {
  const db = await getAdapter();
  db.transaction(() => {
    const link = read(db, keyId);
    if (!link || link.revision !== revision || link.retryAt) return;
    setOffline(link, reason, now);
    write(db, keyId, link);
  });
}

export async function noteClaudeCreditCapacity(keyId, revision, model, result, now = Date.now()) {
  const db = await getAdapter();
  db.transaction(() => {
    const link = read(db, keyId);
    if (!link || link.revision !== revision || link.retryAt) return;
    const retry = checkFallbackError(result.status, result.error, link.capacity?.level || 0, "anthropic");
    const priorUntil = link.capacity?.model === model ? link.capacity.until : 0;
    const retryAt = result.resetsAtMs > now ? result.resetsAtMs : now + retry.cooldownMs;
    link.capacity = { model, until: Math.max(priorUntil, retryAt), level: retry.newBackoffLevel ?? 0 };
    write(db, keyId, link);
  });
}

export async function claimClaudeCreditProbe(now = Date.now()) {
  const db = await getAdapter();
  return db.transaction(() => {
    for (const row of db.all("SELECT key,value FROM kv WHERE scope=? ORDER BY key", [SCOPE])) {
      const link = JSON.parse(row.value);
      if (normalizeRecovery(link, now)) write(db, row.key, link);
      if (!link.retryAt || Date.parse(link.retryAt) > now || link.probeLeaseUntil > now) continue;
      const key = activeKey(db, row.key, link);
      if (!key) continue;
      link.probeId = randomUUID();
      link.probeLeaseUntil = now + CREDIT_PROBE.leaseMs;
      write(db, row.key, link);
      return { keyId: row.key, revision: link.revision, probeId: link.probeId,
        apiKey: key.apiKey, providerSpecificData: key.providerSpecificData };
    }
    return null;
  });
}

export async function finishClaudeCreditProbe(claim, result, now = Date.now()) {
  const db = await getAdapter();
  return db.transaction(() => {
    const link = read(db, claim.keyId);
    if (!link || link.revision !== claim.revision || link.probeId !== claim.probeId || !activeKey(db, claim.keyId, link)) return false;
    delete link.probeId;
    delete link.probeLeaseUntil;
    link.lastProbeAt = new Date(now).toISOString();
    link.lastProbeStatus = result.status;
    link.lastProbeModel = result.model ?? null;
    link.lastProbeReason = result.reason ?? null;
    if (result.ok) {
      // A successful completion proves availability, but cannot price a renewed grant.
      if (link.balanceUsd != null && (link.offlineReason === "balance" || recordedLimit(link, now))) {
        link.estimateRetiredAt = link.lastProbeAt;
      }
      link.retryAt = null;
      link.offlineAt = null;
      link.offlineReason = null;
      link.revision = randomUUID();
    } else if (result.reason === "capacity") {
      // The next scan can retry a temporarily throttled health check.
      link.retryAt = new Date(Math.max(now + CREDIT_PROBE.tickMs, result.resetsAtMs || 0)).toISOString();
    } else {
      if (result.reason === "balance" || result.reason === "credentials") link.offlineReason = result.reason;
      link.retryAt = new Date(now + CREDIT_RECHECK_MS).toISOString();
    }
    write(db, claim.keyId, link);
    return true;
  });
}

// The usage-history writer calls this inside its transaction after deduplication.
export function debitClaudeCredit(db, entry) {
  if (entry.provider !== "anthropic") return;
  const link = read(db, entry.connectionId);
  if (!link || (entry.claudeCreditRevision && link.revision !== entry.claudeCreditRevision)) return;
  // A metered success after the reset ends this sequence of rate limits. A
  // late completion from an older stream must preserve a newer cooldown.
  if (link.capacity && (!entry.status || entry.status === "ok") && link.capacity.model === entry.model
      && capacityReset(link) <= Date.parse(entry.timestamp)) delete link.capacity;
  if (entry.cost > 0) link.spentUsd += entry.cost;
  else if (Object.values(entry.tokens || {}).some(v => typeof v === "number" && v > 0)) link.unpriced++;
  normalizeRecovery(link, Date.now());
  write(db, entry.connectionId, link);
}

import { createHash, randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { CREDIT_RECHECK_MS } from "../../../../open-sse/config/claudeCredits.js";

const SCOPE = "studioClaudeCredits";
const fingerprint = key => createHash("sha256").update(key).digest("hex");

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

export async function claudeCreditDashboard(connections) {
  const db = await getAdapter();
  const keys = connections.filter(c => c.provider === "anthropic" && c.authType === "apikey");
  const accounts = connections.filter(c => c.provider === "claude" && c.authType === "oauth");
  const links = [];
  for (const row of db.all("SELECT key,value FROM kv WHERE scope=?", [SCOPE])) {
    const link = JSON.parse(row.value);
    const key = keys.find(k => k.id === row.key);
    links.push({ keyId: row.key, accountId: link.accountId, keyChanged: !keyMatches(link, key),
      remainingUsd: link.balanceUsd == null ? null : Math.max(0, link.balanceUsd - link.spentUsd),
      expiresAt: link.expiresAt, retryAt: link.retryAt, spentUsd: link.spentUsd, unpriced: link.unpriced });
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
    write(db, keyId, { accountId, keyHash, revision: randomUUID(), balanceUsd: balance,
      expiresAt: expiry && new Date(expiry).toISOString(), spentUsd: 0, unpriced: 0, retryAt: null });
  });
}

export async function hasClaudeCreditLinks() {
  const db = await getAdapter();
  return Boolean(db.get("SELECT 1 FROM kv WHERE scope=? LIMIT 1", [SCOPE]));
}

export async function eligibleClaudeCreditKeys(connections, now = Date.now()) {
  const db = await getAdapter();
  const eligible = new Map();
  for (const c of connections) {
    const link = read(db, c.id);
    if (!link || !keyMatches(link, c) || Date.parse(link.retryAt) > now) continue;
    if (link.balanceUsd !== null && (Date.parse(link.expiresAt) <= now || link.spentUsd >= link.balanceUsd || link.unpriced)) continue;
    if (!db.get("SELECT id FROM providerConnections WHERE id=? AND provider='claude' AND authType='oauth' AND isActive=1", [link.accountId])) continue;
    eligible.set(c.id, link.revision);
  }
  return eligible;
}

export async function suspendClaudeCredits(keyId, revision) {
  const db = await getAdapter();
  db.transaction(() => {
    const link = read(db, keyId);
    if (link?.revision !== revision) return;
    link.retryAt = new Date(Date.now() + CREDIT_RECHECK_MS).toISOString();
    write(db, keyId, link);
  });
}

// The usage-history writer calls this inside its transaction after deduplication.
export function debitClaudeCredit(db, entry) {
  if (entry.provider !== "anthropic") return;
  const link = read(db, entry.connectionId);
  if (!link) return;
  if (entry.cost > 0) link.spentUsd += entry.cost;
  else if (Object.values(entry.tokens || {}).some(v => typeof v === "number" && v > 0)) link.unpriced++;
  write(db, entry.connectionId, link);
}

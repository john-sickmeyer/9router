import { createHash, randomInt, randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { MEMORY_CONFIG } from "../../../../open-sse/config/runtimeConfig.js";
import { API_SESSION_ATTEMPT_MS } from "../../../../open-sse/config/apiAvailability.js";

export const OPENAI_SESSION_SCOPE = "studioOpenaiApiSessions";

// Stateless calls get an even rotation without creating a cache owner.
export async function rotateOpenaiAccount(available) {
  if (available.length === 1) return available[0];
  const db = await getAdapter();
  return db.transaction(() => {
    const scope = "studioOpenaiApiRotation";
    const turns = db.all("SELECT key, CAST(value AS INTEGER) AS turn FROM kv WHERE scope=?", [scope]);
    const lastUsed = new Map(turns.map(row => [row.key, row.turn]));
    const next = available.reduce((oldest, c) => (lastUsed.get(c.id) || 0) < (lastUsed.get(oldest.id) || 0) ? c : oldest);
    const turn = turns.reduce((max, row) => Math.max(max, row.turn), 0) + 1;
    db.run("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value", [scope, next.id, String(turn)]);
    return next;
  });
}

export function apiSessionKey(apiKey, namespace, sessionId) {
  return sessionId ? createHash("sha256").update(JSON.stringify([apiKey || null, namespace, sessionId])).digest("hex") : null;
}

export async function openaiStoredSessionOwner(sessionKey, now = Date.now()) {
  if (!sessionKey) return null;
  const db = await getAdapter();
  return db.transaction(() => {
    const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [OPENAI_SESSION_SCOPE, sessionKey]);
    const session = row && JSON.parse(row.value);
    if (!session?.connectionId || session.lastUsedAt <= now - MEMORY_CONFIG.sessionTtlMs) return null;
    db.run("UPDATE kv SET value=json_set(value,'$.lastUsedAt',?) WHERE scope=? AND key=?", [now, OPENAI_SESSION_SCOPE, sessionKey]);
    return session.connectionId;
  });
}

// Reserve an alternate during selection for fair placement, but keep the
// cache owner until the alternate has actually accepted a request.
export async function assignApiSession(scope, available, sessionKey, now = Date.now(), waiting = false) {
  if (!sessionKey) return available[randomInt(available.length)];
  const db = await getAdapter();
  return db.transaction(() => {
    db.run("DELETE FROM kv WHERE scope=? AND json_extract(value,'$.lastUsedAt')<=?", [scope, now - MEMORY_CONFIG.sessionTtlMs]);
    const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, sessionKey]);
    const previous = row && JSON.parse(row.value);
    const home = previous?.version === 2 ? previous.connectionId : null;
    let selected = available.find(c => c.id === home);
    if (!selected && previous?.attemptUntil > now) selected = available.find(c => c.id === previous.attemptId);
    if (!selected) {
      const counts = new Map(db.all(`SELECT CASE WHEN json_extract(value,'$.attemptUntil')>?
        THEN json_extract(value,'$.attemptId') ELSE json_extract(value,'$.connectionId') END AS id, count(*) AS n
        FROM kv WHERE scope=? AND key<>? AND json_extract(value,'$.version')=2 GROUP BY id`, [now, scope, sessionKey]).map(r => [r.id, r.n]));
      // Old rows recorded the last rejected key too. Keep it in a tie, but
      // distribute previously unverified sessions when the old rows piled up.
      const tie = available.find(c => c.id === previous?.connectionId) || available[0];
      selected = available.reduce((least, c) => (counts.get(c.id) || 0) < (counts.get(least.id) || 0) ? c : least, tie);
    }
    const next = { version: 2, connectionId: home || selected.id, lastUsedAt: now };
    if (waiting && previous?.attemptUntil > now && (selected.id === next.connectionId || previous.attemptId === selected.id)) {
      Object.assign(next, { attemptId: previous.attemptId, attemptToken: previous.attemptToken, attemptUntil: previous.attemptUntil });
    } else if (selected.id !== next.connectionId) {
      Object.assign(next, { attemptId: selected.id, attemptUntil: now + API_SESSION_ATTEMPT_MS });
      if (!waiting) next.attemptToken = randomUUID();
    }
    db.run("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
      [scope, sessionKey, JSON.stringify(next)]);
    return next.attemptToken && !waiting ? { ...selected, apiSessionAttempt: next.attemptToken } : selected;
  });
}

export async function settleApiSession(scope, sessionKey, attemptToken, accepted) {
  if (!attemptToken) return;
  const db = await getAdapter();
  db.run(`UPDATE kv SET value=json_remove(
    json_set(value,'$.connectionId',CASE WHEN ? THEN json_extract(value,'$.attemptId') ELSE json_extract(value,'$.connectionId') END),
    '$.attemptId','$.attemptToken','$.attemptUntil') WHERE scope=? AND key=? AND json_extract(value,'$.attemptToken')=?`,
    [accepted ? 1 : 0, scope, sessionKey, attemptToken]);
}

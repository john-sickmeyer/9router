import { v4 as uuidv4 } from "uuid";
import { decodeJwtPayload, extractCodexAccountInfo } from "../../oauth/providerHelpers.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { speedOwner, SPEED_HEALTH_SCOPE, speedHealthKey } from "open-sse/services/ultrafastPolicy.js";
import { CODEX_RESERVE_SCOPE } from "open-sse/services/codexQuotaReserve.js";

const OPTIONAL_FIELDS = [
  "displayName", "email", "globalPriority", "defaultModel",
  "accessToken", "refreshToken", "expiresAt", "tokenType",
  "scope", "projectId", "apiKey", "testStatus",
  "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn", "errorCode",
  "consecutiveUseCount", "idToken", "lastRefreshAt",
];

const MODEL_LOCK_PREFIX = "modelLock_";

function resetHealthStateOnActivation(existing, patch) {
  if (existing.provider === "openai" && existing.authType === "apikey") {
    if (patch.apiKey && patch.apiKey !== existing.apiKey) {
      patch = { ...patch, testStatus: "active", studioOpenaiAvailability: null,
        studioOpenaiAvailabilityRevision: uuidv4(), studioOpenaiProbeLease: null, studioOpenaiProbeUntil: null };
    } else if (patch.isActive === false && existing.studioOpenaiProbeLease) {
      patch = { ...patch, studioOpenaiProbeLease: null, studioOpenaiProbeUntil: null };
    }
  }
  if (patch?.testStatus !== "active") return patch;
  if (existing.studioOpenaiAvailability?.status === "offline" && !Object.hasOwn(patch, "studioOpenaiAvailability")) {
    return { ...patch, testStatus: "unavailable", lastError: existing.lastError,
      lastErrorAt: existing.lastErrorAt, errorCode: existing.errorCode };
  }

  // Credential validation cannot restore quota or prove that another model
  // recovered. Only an explicit model success or expiry may clear those locks.
  const activeLocks = Object.keys(existing || {}).filter(key => key.startsWith(MODEL_LOCK_PREFIX)
    && new Date(Object.hasOwn(patch, key) ? patch[key] : existing[key]).getTime() > Date.now());
  if (activeLocks.length && (patch.studioOpenaiAvailability?.status === "online" || ![401, 403].includes(Number(existing.errorCode)))) {
    return {
      ...patch,
      testStatus: "unavailable",
      lastError: existing.lastError,
      lastErrorAt: existing.lastErrorAt,
      errorCode: existing.errorCode,
      backoffLevel: existing.backoffLevel,
    };
  }

  const normalized = {
    ...patch,
    testStatus: "active",
    lastError: Object.hasOwn(patch, "lastError") ? patch.lastError : null,
    lastErrorAt: Object.hasOwn(patch, "lastErrorAt") ? patch.lastErrorAt : null,
    errorCode: null,
    rateLimitedUntil: null,
    backoffLevel: 0,
  };

  for (const key of Object.keys(existing || {})) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) normalized[key] = null;
  }

  return normalized;
}

function rowToConn(row) {
  if (!row) return null;
  const extra = parseJson(row.data, {});
  return {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function connToRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  return {
    id,
    provider,
    authType,
    name: name ?? null,
    email: email ?? null,
    priority: priority ?? null,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(rest),
    createdAt,
    updatedAt,
  };
}

function upsert(db, c) {
  const r = connToRow(c);
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

function deriveConnectionName(data, fallbackName) {
  if (data.provider === "github") {
    return data.providerSpecificData?.githubLogin
      || data.providerSpecificData?.githubEmail
      || data.email
      || data.providerSpecificData?.githubName
      || fallbackName;
  }
  return fallbackName;
}

export async function getProviderConnections(filter = {}) {
  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.provider) { where.push("provider = ?"); params.push(filter.provider); }
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM providerConnections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const rows = db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// Older OAuth connections sometimes have only an email in the display name.
export function oauthLoginEmail(connection) {
  const label = [connection.email, connection.name, connection.displayName]
    .find(value => typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()));
  return label?.trim().toLowerCase() || null;
}

export const claudeLoginEmail = oauthLoginEmail;

function clearCredentialError(existing, updated, now) {
  if (Number(existing.errorCode) !== 401 && existing.testStatus !== "expired") return;
  const held = Date.parse(existing.rateLimitedUntil) > now.getTime()
    || Object.entries(existing).some(([key, value]) => key.startsWith(MODEL_LOCK_PREFIX) && Date.parse(value) > now.getTime());
  Object.assign(updated, { testStatus: held ? "unavailable" : "active", lastError: null, lastErrorAt: null, errorCode: null });
  if (!held) updated.backoffLevel = 0;
}

export function codexLoginIdentity(connection) {
  const settings = connection.providerSpecificData || {};
  const id = extractCodexAccountInfo(connection.idToken);
  const access = extractCodexAccountInfo(connection.accessToken);
  const claims = decodeJwtPayload(connection.idToken) || {};
  const accessClaims = decodeJwtPayload(connection.accessToken) || {};
  const auth = "https://api.openai.com/auth";
  const profile = "https://api.openai.com/profile";
  return {
    email: oauthLoginEmail({ email: id.email || access.email || accessClaims[profile]?.email }) || oauthLoginEmail(connection),
    accountId: settings.chatgptAccountId || id.chatgptAccountId || access.chatgptAccountId || null,
    userId: claims[auth]?.chatgpt_user_id || accessClaims[auth]?.chatgpt_user_id || null,
  };
}

export async function replaceCodexLogin(id, attempt, tokens) {
  const db = await getAdapter();
  const verified = codexLoginIdentity(tokens);
  const conflict = message => Object.assign(new Error(message), { code: "CODEX_LOGIN_CONFLICT" });
  return db.transaction(() => {
    const existing = rowToConn(db.get("SELECT * FROM providerConnections WHERE id=?", [id]));
    if (existing?.provider !== "codex" || existing.authType !== "oauth") return null;
    const settings = existing.providerSpecificData || {};
    if ((settings.codexReauthorizedAt || null) !== attempt.previousLoginAt) {
      throw conflict("This connection already has a newer login. Refresh the page to see it.");
    }
    const current = codexLoginIdentity(existing);
    const expectedEmail = current.email || attempt.email;
    const expectedAccount = current.accountId || attempt.accountId;
    const expectedUser = current.userId || attempt.userId;
    if (!verified.email || !verified.accountId || (!expectedEmail && !expectedUser && !expectedAccount)
      || (expectedEmail && expectedEmail !== verified.email)
      || (expectedAccount && expectedAccount !== verified.accountId)
      || (expectedUser && expectedUser !== verified.userId)) {
      throw conflict("This OpenAI login belongs to a different account or workspace. Sign in with the account shown.");
    }
    if (!current.email && !current.userId && !current.accountId) {
      const others = db.all("SELECT * FROM providerConnections WHERE provider='codex' AND authType='oauth' AND id<>?", [id]);
      if (others.map(rowToConn).map(codexLoginIdentity).some(other => other.email === verified.email && other.accountId === verified.accountId)) {
        throw conflict("This OpenAI account already belongs to another connection.");
      }
    }
    const now = new Date();
    const at = now.toISOString();
    const updated = { ...existing, email: verified.email, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
      idToken: tokens.idToken, expiresIn: tokens.expiresIn, expiresAt: new Date(now.getTime() + tokens.expiresIn * 1000).toISOString(),
      lastRefreshAt: at, updatedAt: at, providerSpecificData: { ...settings,
        ...(tokens.providerSpecificData?.chatgptPlanType ? { chatgptPlanType: tokens.providerSpecificData.chatgptPlanType } : {}),
        chatgptAccountId: verified.accountId, codexReauthorizedAt: at },
    };
    clearCredentialError(existing, updated, now);
    upsert(db, updated);
    return { id, email: verified.email };
  });
}

export async function replaceClaudeLogin(id, attempt, account, tokens) {
  const db = await getAdapter();
  const conflict = message => Object.assign(new Error(message), { code: "CLAUDE_LOGIN_CONFLICT" });
  return db.transaction(() => {
    const existing = rowToConn(db.get("SELECT * FROM providerConnections WHERE id=?", [id]));
    if (existing?.provider !== "claude" || existing.authType !== "oauth") return null;
    const settings = existing.providerSpecificData || {};
    const email = account.email.trim().toLowerCase();
    const expectedId = settings.claudeAccountId || attempt.accountId;
    const currentEmail = claudeLoginEmail(existing);
    const matches = expectedId ? account.uuid === expectedId :
      email === attempt.email && (!currentEmail || email === currentEmail);
    if (!matches) {
      throw conflict("This login belongs to a different Claude account. Sign in again with the selected account.");
    }
    if ((settings.claudeReauthorizedAt || null) !== attempt.previousLoginAt) {
      throw conflict("This connection was reauthorized in another window. Refresh the page to see its current login.");
    }
    // If an unlabelled legacy row has lost its original profile, the operator
    // supplies its intended email. Do not let that claim take another row's identity.
    if (!expectedId && !currentEmail) {
      const others = db.all("SELECT * FROM providerConnections WHERE provider='claude' AND authType='oauth' AND id<>?", [id]);
      if (others.map(rowToConn).some(c => claudeLoginEmail(c) === email || c.providerSpecificData?.claudeAccountId === account.uuid)) {
        throw conflict("This Claude account already belongs to another connection.");
      }
    }
    const now = new Date();
    const at = now.toISOString();
    const updated = {
      ...existing, email: account.email.trim(), accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn, expiresAt: new Date(now.getTime() + tokens.expiresIn * 1000).toISOString(),
      lastRefreshAt: at, updatedAt: at,
      ...(tokens.scope ? { scope: tokens.scope } : {}),
      providerSpecificData: { ...settings, claudeAccountId: account.uuid, claudeReauthorizedAt: at },
    };
    // A credential check establishes identity. Independent model quota holds
    // survive even when a later 401 became the account's most recent error.
    clearCredentialError(existing, updated, now);
    upsert(db, updated);
    return { id, email: updated.email };
  });
}

// Called in the same transaction as the health transition. Recovery may only
// reopen the exact connection and identity that this monitor closed.
export function setUltrafastRoutingInTransaction(db, id, owner, active) {
  const c = rowToConn(db.get("SELECT * FROM providerConnections WHERE id=?", [id]));
  if (!c || !owner || speedOwner(c) !== owner || c.isActive === active) return false;
  if (active && c.studioUltrafastAutoOff !== owner) return false;
  if (active) delete c.studioUltrafastAutoOff;
  else c.studioUltrafastAutoOff = owner;
  c.isActive = active;
  c.updatedAt = new Date().toISOString();
  upsert(db,c);
  return true;
}

function respectManualSwitch(db, existing, data, merged) {
  if (!Object.hasOwn(data,"isActive") || !["codex","openai"].includes(existing.provider)) return;
  if (existing.studioUltrafastAutoOff || existing.isActive !== data.isActive) {
    db.run("DELETE FROM kv WHERE scope=? AND key=?", [SPEED_HEALTH_SCOPE,speedHealthKey(existing.provider,existing.id)]);
  }
  delete merged.studioUltrafastAutoOff;
}

// Internal sync reorder — must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) — see createProviderConnection.
function reorderInTx(db, providerId) {
  const list = db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [providerId]).map(rowToConn);
  list.sort((a, b) => {
    const pDiff = (a.priority || 0) - (b.priority || 0);
    if (pDiff !== 0) return pDiff;
    return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
  });
  list.forEach((c, i) => {
    const want = i + 1;
    if ((c.priority || 0) !== want) {
      db.run(`UPDATE providerConnections SET priority = ? WHERE id = ?`, [want, c.id]);
    }
  });
}

export async function createProviderConnection(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  let result;

  db.transaction(() => {
    // apikey connections are deduped by name and need only the current max
    // priority, so query for those directly instead of loading the whole pool
    // (O(pool) per key — the other half of the import cost in #4311). The oauth
    // branch below still scans, because its identity rules compare fields
    // inside providerSpecificData and have no single-column equivalent.
    const isApikey = data.authType === "apikey" && !!data.name;
    const all = isApikey
      ? db.all(
          `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`,
          [data.provider, "apikey", data.name]
        ).map(rowToConn)
      : db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [data.provider]).map(rowToConn);
    const poolSize = isApikey
      ? db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider])?.n ?? all.length
      : all.length;

    let existing = null;
    if (data.authType === "oauth" && data.email) {
      const incomingUsername = data.providerSpecificData?.username;
      const incomingWs = data.providerSpecificData?.chatgptAccountId;
      existing = all.find(c => {
        if (c.authType !== "oauth" || c.email !== data.email) return false;

        // Codex/OpenAI can issue multiple OAuth grants for the same email.
        // Refresh tokens are rotated single-use; collapsing a new login onto an
        // existing bare-email row overwrites the first account's token pair and
        // makes it look "invalid" after adding a second account. Only update an
        // existing Codex row when both rows expose the same ChatGPT account ID.
        if (data.provider === "codex") {
          const existingWs = c.providerSpecificData?.chatgptAccountId;
          return !!incomingWs && !!existingWs && incomingWs === existingWs;
        }

        // Workspace providers use workspace ID when both sides have it
        const existingWs = c.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs && !existingWs) return false;
        if (!incomingWs && existingWs) return false;
        // Non-workspace providers: match on (email + username) so cross-IdP
        // accounts don't overwrite each other. Require username on both sides
        // — if only one side has it, treat as a distinct identity rather than
        // collapsing onto the bare-email fallback (which would re-introduce
        // the cross-IdP overwrite).
        const existingUsername = c.providerSpecificData?.username;
        if (incomingUsername && existingUsername) {
          return incomingUsername === existingUsername;
        }
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (data.authType === "apikey" && data.name) {
      existing = all.find(c => c.authType === "apikey" && c.name === data.name);
    }
    // access_token: never dedup — user manages duplicates manually

    if (existing) {
      // Name collision on an apikey connection used to silently replace the
      // stored apiKey, so a script that reused names ("Key 1", "Key 2", …)
      // destroyed existing pool entries with no 409 and no warning. Callers that
      // genuinely mean "update this one" pass allowOverwrite; everyone else gets
      // a typed error naming the row that would have been replaced. #4311
      if (data.allowOverwrite === false) {
        const err = new Error(
          `A connection named "${existing.name}" already exists for provider "${data.provider}". ` +
          `Pass allowOverwrite: true to replace it.`
        );
        err.code = "PROVIDER_NAME_CONFLICT";
        err.existingId = existing.id;
        err.existingName = existing.name;
        throw err;
      }
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = { ...existing, ...normalized, updatedAt: now };
      respectManualSwitch(db, existing, data, merged);
      upsert(db, merged);
      result = merged;
      return;
    }

    let connectionName = data.name || null;
    if (!connectionName && (data.authType === "oauth" || data.authType === "access_token")) {
      connectionName = deriveConnectionName(data, data.email || `Account ${poolSize + 1}`);
    }
    let connectionPriority = data.priority;
    if (!connectionPriority) {
      // MAX(priority)+1 in SQL rather than a reduce over the loaded pool: the
      // apikey path no longer has the whole pool in memory, and the aggregate
      // is served by the index instead of a row scan. #4311
      const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [data.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }

    const conn = {
      id: uuidv4(),
      provider: data.provider,
      authType: data.authType || "oauth",
      name: connectionName,
      priority: connectionPriority,
      isActive: data.isActive !== undefined ? data.isActive : true,
      createdAt: now,
      updatedAt: now,
    };
    for (const f of OPTIONAL_FIELDS) {
      if (data[f] !== undefined && data[f] !== null) conn[f] = data[f];
    }
    if (data.providerSpecificData && Object.keys(data.providerSpecificData).length > 0) {
      conn.providerSpecificData = data.providerSpecificData;
    }
    if (data.email !== undefined) conn.email = data.email;

    upsert(db, conn);
    // No reorderInTx here. `conn.priority` is already MAX(priority)+1, so the
    // row sorts last and the resulting order is what reorderInTx would have
    // produced anyway. The rewrite cost ~2N statements per insert — O(pool) —
    // which made a 5k-key import O(n*m): ~25M statements at a 5k pool, and it
    // serialized every parallel writer on the same transaction. #4311
    result = conn;
  });

  return result;
}

// Critical: OAuth refresh token race — atomic merge inside transaction
export async function updateProviderConnection(id, data, { ifUnchanged = {} } = {}) {
  const db = await getAdapter();
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
    if (!row) { result = null; return; }
    const existing = rowToConn(row);
    if (Object.entries(ifUnchanged).some(([key, value]) => existing[key] !== value)) {
      result = existing;
      return;
    }
    const normalized = resetHealthStateOnActivation(existing, data);
    const merged = { ...existing, ...normalized, updatedAt: new Date().toISOString() };
    respectManualSwitch(db, existing, data, merged);
    upsert(db, merged);
    if (data.priority !== undefined) reorderInTx(db, existing.provider);
    result = merged;
  });
  return result;
}

export async function deleteProviderConnection(id) {
  const db = await getAdapter();
  let ok = false;
  db.transaction(() => {
    const row = db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
    if (!row) return;
    db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
    if (row.provider === "codex") db.run("DELETE FROM kv WHERE scope=? AND key=?", [CODEX_RESERVE_SCOPE,id]);
    reorderInTx(db, row.provider);
    ok = true;
  });
  return ok;
}

export async function deleteProviderConnectionsByProvider(providerId) {
  const db = await getAdapter();
  const before = db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  db.transaction(() => {
    db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
    if (providerId === "codex") db.run("DELETE FROM kv WHERE scope=?", [CODEX_RESERVE_SCOPE]);
  });
  return before?.n || 0;
}

export async function reorderProviderConnections(providerId) {
  const db = await getAdapter();
  db.transaction(() => reorderInTx(db, providerId));
}

export async function cleanupProviderConnections() {
  const db = await getAdapter();
  const fieldsToCheck = [
    "displayName", "email", "globalPriority", "defaultModel",
    "accessToken", "refreshToken", "expiresAt", "tokenType",
    "scope", "projectId", "apiKey", "testStatus",
    "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn",
    "consecutiveUseCount",
  ];
  let cleaned = 0;
  db.transaction(() => {
    const rows = db.all(`SELECT * FROM providerConnections`);
    for (const row of rows) {
      const conn = rowToConn(row);
      let dirty = false;
      for (const f of fieldsToCheck) {
        if (conn[f] === null || conn[f] === undefined) {
          if (f in conn) { delete conn[f]; cleaned++; dirty = true; }
        }
      }
      if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
        delete conn.providerSpecificData;
        cleaned++;
        dirty = true;
      }
      if (dirty) upsert(db, conn);
    }
  });
  return cleaned;
}

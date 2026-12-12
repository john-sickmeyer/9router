import { ASTRA_PINGS, SPEED_INTERVAL_MS, SPEED_BATCH_LIMIT, ASTRA_FAST_MIN_RATIO } from "open-sse/config/ultrafastHealth.js";
import { compareAstra, astraQualified } from "open-sse/services/astraSpeed.js";
import { randomInt, randomUUID } from "node:crypto";
import { getAdapter } from "@/lib/db/driver.js";
import { getProviderConnectionById, getProviderConnections } from "@/lib/localDb";
import { readQuotaDecisions, refreshQuotaInventory } from "./codexQuotaReserve.js";
import { openaiOffline } from "./openaiAvailability.js";
import { setUltrafastRoutingInTransaction } from "@/lib/db/repos/connectionsRepo.js";
import { isControlDraining, recordControl } from "./audit.js";
import { claimIdleSpeedProbe, releaseIdleSpeedProbe, speedTraffic } from "./speedTraffic.js";
import { enrollUltrafastAccounts, runUltrafastProbe } from "@/sse/services/ultrafastProbe.js";
import { applyLiveSpeed, applyProbeSpeed, newSpeedHealth, speedQualified, speedOwner, SPEED_TIMING, ULTRAFAST_PING,
  SPEED_HEALTH_SCOPE as SCOPE, speedHealthKey as keyFor } from "open-sse/services/ultrafastPolicy.js";
import { ULTRAFAST_BANDS } from "open-sse/services/ultrafastMeasurement.js";

const MODE = "studioUltrafastMode";
const runtime = globalThis[Symbol.for("9router.studio.ultrafast.scheduler")] ||= { timer: null, current: null };
export const speedMonitorEnabled = () => Boolean(process.env.STUDIO_RELEASE) && process.env.STUDIO_CURATED_CATALOG === "1";
export const monitorsUltrafast = controls => speedMonitorEnabled() && controls?.tier === "ultrafast" && ["openai","codex"].includes(controls.provider);

function get(db, key) {
  const value = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, key])?.value;
  return value ? JSON.parse(value) : null;
}
function put(db, key, row) {
  db.run("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value", [SCOPE, key, JSON.stringify(row)]);
}
function readMode(db) {
  return db.get("SELECT value FROM _meta WHERE key=?", [MODE])?.value === "observe" ? "observe" : "enforce";
}
// Run after control, quota, billing, user-disabled and model restrictions.
// Speed evidence only orders accounts: 0 = recently qualified (or observe
// mode), 1 = untested or checking, 2 = measured slow or without an identity.
// No account is switched off or refused because of its Ultrafast speed.
export async function rankUltrafastAccounts(provider, candidates, now = Date.now()) {
  const ranks = new Map();
  if (!candidates.length) return ranks;
  const db = await getAdapter();
  db.transaction(() => {
    const observe = readMode(db) === "observe";
    for (const connection of candidates) {
      const owner = speedOwner(connection);
      const key = keyFor(provider, connection.id);
      let row = get(db, key);
      if (!row || row.owner !== owner) {
        row = newSpeedHealth(connection.id, provider, owner, now);
        put(db, key, row);
      } else if (now - row.lastDemand >= 60_000) {
        row.lastDemand = now;
        put(db, key, row);
      }
      ranks.set(connection.id, observe || (owner && speedQualified(row, now)) ? 0 : !owner || row.status === "suspended" ? 2 : 1);
    }
  });
  startUltrafastMonitor();
  return ranks;
}
export async function qualifiedAstraAccounts(provider, candidates, now = Date.now()) {
  if (!candidates.length) return [];
  const db = await getAdapter();
  return candidates.filter(c => astraQualified(c, get(db, keyFor(provider, c.id)), now));
}

export async function recordLiveDelivery(connection, model, delivery) {
  if (!delivery || delivery.partial || !connection) return;
  const key = keyFor(connection.provider, connection.id);
  const owner = speedOwner(connection);
  const db = await getAdapter();
  let transition;
  db.transaction(() => {
    const row = get(db,key);
    if (!row || !owner || owner !== row.owner) return;
    const next = applyLiveSpeed(row, model, delivery, Date.now());
    put(db,key,next);
    if (row.status !== next.status) transition = next.status;
  });
  if (transition) await recordControl({ state: "ultrafast-" + transition, requestId: randomUUID(),
    provider: connection.provider, connectionId: connection.id, model, source: "live", delivery });
}

export function startUltrafastMonitor() {
  if (!speedMonitorEnabled() || runtime.timer) return;
  runtime.timer = setInterval(() => {
    if (runtime.current || isControlDraining()) return;
    runtime.current = tick().catch(() => console.error("[Studio] Ultrafast probe scheduler unavailable"))
      .finally(() => { runtime.current = null; });
  }, 2000);
  runtime.timer.unref?.();
}
function enrollNewConnections(now) {
  if (runtime.enrolling || now < (runtime.nextInventory || 0)) return;
  runtime.nextInventory = now + 5 * 60_000;
  // Enrollment must not depend on Sol access. Each pinned probe separately
  // enforces the model, provider, current quota and disabled-account guards.
  runtime.enrolling = Promise.all(["codex","openai"].map(async provider => {
    const candidates = (await getProviderConnections({provider,isActive:true}))
      .filter(c => c.provider === provider && c.isActive !== false && !openaiOffline(c) && speedOwner(c));
    // The enable switch can change while inventory awaits the database.
    if (candidates.length) {
      const db = await getAdapter();
      db.transaction(() => {
        for (const c of candidates) {
          const live = db.get("SELECT isActive FROM providerConnections WHERE id=? AND provider=?", [c.id,provider]);
          if (!live?.isActive) continue;
          const key = keyFor(provider,c.id), owner = speedOwner(c);
          if (get(db,key)?.owner !== owner) put(db,key,newSpeedHealth(c.id,provider,owner,now));
        }
      });
    }
    if (provider === "openai") await enrollUltrafastAccounts(provider);
  }))
    .catch(() => console.error("[Studio] Ultrafast connection inventory unavailable"))
    .finally(() => { runtime.enrolling = null; });
}
export async function requestCodexSpeedTest(connectionId) {
  const connection = await getProviderConnectionById(connectionId);
  if (connection?.provider !== "codex") return "Codex connection not found.";
  const owner = speedOwner(connection);
  if (!owner || (connection.isActive === false && connection.studioUltrafastAutoOff !== owner)) {
    return "This connection is manually disabled or needs authorization.";
  }
  const reserve = (await readQuotaDecisions([connection]))[connectionId];
  if (reserve?.held && !reserve.pingAllowed) return "This account needs quota or funded credits to test.";
  const db = await getAdapter();
  const now = Date.now();
  const key = keyFor("codex", connectionId);
  db.transaction(() => {
    const existing = get(db, key);
    const row = existing?.owner === owner ? existing : newSpeedHealth(connectionId, "codex", owner, now);
    if (row.manualQueued || row.lease?.until > now) return;
    put(db, key, { ...row, manualQueued: true,
      nextProbe: Math.min(row.nextProbe, Math.max(now, (row.lastProbe?.at || 0) + SPEED_TIMING.confirm)) });
  });
  startUltrafastMonitor();
  return null;
}

// The earlier policy switched slow connections off and marked them. Reopen
// each marked connection whose identity still matches; others stay as they are.
function restoreLegacySpeedSwitches(db) {
  const reopened = [];
  db.transaction(() => {
    for (const { id, owner } of db.all("SELECT id, json_extract(data,'$.studioUltrafastAutoOff') AS owner FROM providerConnections WHERE provider IN ('openai','codex') AND isActive=0 AND json_extract(data,'$.studioUltrafastAutoOff') IS NOT NULL")) {
      if (setUltrafastRoutingInTransaction(db, id, owner, true)) reopened.push(id);
    }
    for (const stored of db.all("SELECT key,value FROM kv WHERE scope=?", [SCOPE])) {
      const row = JSON.parse(stored.value);
      if (row.autoOff) put(db, stored.key, { ...row, autoOff: false });
    }
  });
  return reopened;
}

async function tick() {
  const db = await getAdapter();
  const now = Date.now();
  if (!runtime.legacyRestored) {
    runtime.legacyRestored = true;
    for (const connectionId of restoreLegacySpeedSwitches(db)) await recordControl({ requestId:randomUUID(), connectionId,
      model:ULTRAFAST_PING.model, state:"ultrafast-routing-on", source:"policy", reason:"speed-never-disables" });
  }
  refreshQuotaInventory(now);
  enrollNewConnections(now);
  const rows = db.all("SELECT key,value FROM kv WHERE scope=?", [SCOPE]).map(r => ({ key:r.key, ...JSON.parse(r.value) }));
  // Enroll pre-upgrade rows once, retaining Sol history and outstanding leases.
  for (const row of rows) {
    if (!row.astra && !row.cyclePending && !(row.lease?.until > now)) {
      row.nextProbe = now;
      row.cyclePending = true;
      const { key, ...value } = row;
      put(db,key,value);
    }
  }
  const group = r => r.provider;
  const serving = new Set(rows.filter(r => speedQualified(r,now)).map(group));
  const due = rows.filter(row => {
    if (row.nextProbe > now || row.lease?.until > now) return false;
    const traffic = speedTraffic(row.connectionId, now);
    return !traffic.requests.length && traffic.quietUntil <= now;
  });
  const rank = r => (serving.has(group(r)) ? 4 : 0) + (r.fastStreak === 1 || r.slowStreak === 1 ? 0 : 1);
  due.sort((a,b) => Number(Boolean(b.manualQueued)) - Number(Boolean(a.manualQueued)) || rank(a) - rank(b) || a.nextProbe - b.nextProbe || a.key.localeCompare(b.key));
  // Keep production traffic first. Each worker serializes a single account.
  runtime.workers ||= new Map();
  for (const selected of due) {
    if (runtime.workers.size >= SPEED_BATCH_LIMIT) break;
    if (runtime.workers.has(selected.key)) continue;
    const job = probeAccount(db, selected, now)
      .catch(() => console.error("[Studio] Speed cycle failed"))
      .finally(() => runtime.workers.delete(selected.key));
    runtime.workers.set(selected.key, job);
  }
}

async function probeAccount(db, selected, now) {
  const connection = await getProviderConnectionById(selected.connectionId);
  if (!connection || (connection.isActive === false && connection.studioUltrafastAutoOff !== selected.owner) || connection.provider !== selected.provider || speedOwner(connection) !== selected.owner) {
    db.transaction(() => { if (get(db,selected.key)?.owner === selected.owner) db.run("DELETE FROM kv WHERE scope=? AND key=?", [SCOPE,selected.key]); });
    return;
  }
  const lease = { id:randomUUID(), until:now + 300_000 };
  const idle = claimIdleSpeedProbe(selected.connectionId);
  if (!idle) return;
  try {
    let claimed = false;
    db.transaction(() => {
      const row = get(db,selected.key);
      if (!row || row.owner !== selected.owner || row.generation !== selected.generation || row.nextProbe > now || row.lease?.until > now) return;
      put(db,selected.key,{ ...row, lease }); claimed = true;
    });
    if (!claimed) return;
    const measure = async (spec, id, start) => {
      if (idle.signal.aborted || isControlDraining()) return null;
      try { return await runUltrafastProbe(selected, id, idle.signal, spec, start); }
      catch { return { classification:"insufficient", reason:"probe-error", tps:null }; }
    };
    const sample = { ...await measure(ULTRAFAST_PING, lease.id), id:lease.id };
    const start = randomInt(100,600);
    const order = selected.astra?.order === "standard-first" ? "fast-first" : "standard-first";
    const pair = {};
    for (const name of order === "standard-first" ? ["standard","fast"] : ["fast","standard"]) {
      const id = randomUUID(), spec = ASTRA_PINGS[name];
      const result = await measure(spec, id, start);
      if (!result) break;
      pair[name] = { ...result, requestId:id };
    }
    const current = await getProviderConnectionById(selected.connectionId);
    const valid = current && current.provider === selected.provider && current.isActive !== false
      && speedOwner(current) === selected.owner && lease.until > Date.now();
    const interrupted = !valid || !pair.standard || !pair.fast || idle.signal.aborted || isControlDraining();
    let status, previous;
    db.transaction(() => {
      const row = get(db, selected.key);
      if (!row || row.lease?.id !== lease.id) return;
      if (interrupted || idle.signal.aborted) {
        put(db, selected.key, { ...row, lease:null, nextProbe:Math.max(row.nextProbe, Date.now()+SPEED_TIMING.quiet) });
        return;
      }
      if (selected.generation !== row.generation || selected.owner !== row.owner) {
        put(db,selected.key,{ ...row, lease:null }); return;
      }
      previous = row.status;
      const next = applyProbeSpeed({ ...row, manualQueued: false }, sample, Date.now()); status = next.status;
      next.astra = compareAstra(row.provider, pair.standard, pair.fast, Date.now(), order);
      delete next.cyclePending;
      next.nextProbe = now + SPEED_INTERVAL_MS;
      put(db,selected.key,next);
    });
    if (status) for (const [name,delivery] of Object.entries(pair)) {
      const spec = ASTRA_PINGS[name];
      await recordControl({requestId:delivery.requestId, state:"astra-probe", source:"probe", connectionId:selected.connectionId,
        provider:selected.provider, model:spec.model, requestedEffort:spec.effort, requestedTier:spec.tier, delivery});
    }
    if (status) await recordControl({ requestId:lease.id, state: previous !== status ? "ultrafast-" + status : "ultrafast-probe",
      source:"probe", connectionId:selected.connectionId, provider:selected.provider, model:ULTRAFAST_PING.model,
      requestedEffort:ULTRAFAST_PING.effort, requestedTier:ULTRAFAST_PING.tier, delivery:sample });
    else if (idle.signal.aborted) await recordControl({ requestId:lease.id, state:"ultrafast-probe-deferred", source:"probe",
      connectionId:selected.connectionId, provider:selected.provider, model:ULTRAFAST_PING.model, reason:"live-traffic-arrived" });
  } finally { releaseIdleSpeedProbe(selected.connectionId, idle); }
}
export async function ultrafastStatus() {
  if (!speedMonitorEnabled()) return { enabled:false };
  startUltrafastMonitor();
  const db = await getAdapter();
  const active = new Map(db.all("SELECT id,isActive FROM providerConnections WHERE provider IN ('openai','codex')").map(c=>[c.id,Boolean(c.isActive)]));
  const codex = await getProviderConnections({ provider:"codex" });
  const byId = new Map([...codex,...await getProviderConnections({provider:"openai"})].map(c=>[c.id,c]));
  const reserves = await readQuotaDecisions(codex);
  const rows = db.all("SELECT value FROM kv WHERE scope=?", [SCOPE]).map(r => {
    const { owner, lease, generation, ...row } = JSON.parse(r.value);
    const traffic = speedTraffic(row.connectionId);
    const speedEligible = speedQualified(row,Date.now());
    const reserve = reserves[row.connectionId];
    const account = byId.get(row.connectionId);
    const astraFastQualified = Boolean(account && astraQualified(account, { ...row,owner }, Date.now()));
    return { ...row, astraFastQualified, speedEligible, connectionActive:active.get(row.connectionId),
      eligible:active.get(row.connectionId) === true && speedEligible && (row.provider !== "codex" || reserve?.routable === true),
      probing:Boolean(lease?.until > Date.now()), activeRequests:traffic.requests, nextProbe:Math.max(row.nextProbe,traffic.quietUntil) };
  }).filter(row=>row.connectionActive !== undefined);
  return { enabled:true, mode:readMode(db), intervalMs:SPEED_INTERVAL_MS, astraPings:ASTRA_PINGS, minRatio:ASTRA_FAST_MIN_RATIO, ping:ULTRAFAST_PING, bands:ULTRAFAST_BANDS, rows, reserves };
}
export async function setUltrafastMode(mode) {
  if (!["observe","enforce"].includes(mode)) throw new Error("Unknown Ultrafast mode");
  const db = await getAdapter();
  db.run("INSERT INTO _meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [MODE,mode]);
}

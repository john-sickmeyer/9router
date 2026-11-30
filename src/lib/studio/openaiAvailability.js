import { classifyOpenaiFailure } from "open-sse/services/openaiPlatform.js";
import { randomUUID } from "node:crypto";
import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { API_PROBE_LEASE_MS, API_RECOVERY_INTERVAL_MS, API_RECOVERY_TICK_MS } from "open-sse/config/apiAvailability.js";

export const openaiOffline = c => c.provider === "openai" && c.studioOpenaiAvailability?.status === "offline";
const iso = at => new Date(at).toISOString();
const owner = c => ({ apiKey: c.apiKey, studioOpenaiAvailabilityRevision: c.studioOpenaiAvailabilityRevision });

export async function suspendOpenaiConnection(connection, reason, code, status, now = Date.now()) {
  if (openaiOffline(connection)) return;
  const availability = { ...connection.studioOpenaiAvailability, status: "offline", reason, code: code || null,
    offlineAt: iso(now), nextCheckAt: iso(now + API_RECOVERY_INTERVAL_MS) };
  await updateProviderConnection(connection.id, { studioOpenaiAvailability: availability,
    studioOpenaiAvailabilityRevision: randomUUID(), studioOpenaiProbeLease: null, studioOpenaiProbeUntil: null,
    testStatus: "unavailable", errorCode: status, lastErrorAt: iso(now),
    lastError: "OpenAI API " + reason + " unavailable. Recovery check scheduled." }, { ifUnchanged: owner(connection) });
}

export async function noteOpenaiRefusal(connection, result) {
  if (connection?.provider !== "openai" || connection.authType !== "apikey" || result.fallbackSafe === false) return null;
  const { code, type, param } = result.upstreamError || {};
  const kind = classifyOpenaiFailure(result.status, code, type, param);
  if (result.upstreamError && (kind === "billing" || kind === "credentials")) {
    await suspendOpenaiConnection(connection, kind, code, result.status);
  }
  return kind;
}

// The lease lives in SQLite, so workers and restarts cannot duplicate a health check.
export async function claimOpenaiProbe(now = Date.now()) {
  const active = await getProviderConnections({ provider: "openai", isActive: true });
  for (const c of active) {
    const state = c.studioOpenaiAvailability;
    if (c.authType !== "apikey" || !c.apiKey || state?.status === "online" ||
        Date.parse(state?.nextCheckAt) > now || c.studioOpenaiProbeUntil > now) continue;
    const lease = randomUUID();
    const saved = await updateProviderConnection(c.id, { studioOpenaiProbeLease: lease,
      studioOpenaiProbeUntil: now + API_PROBE_LEASE_MS }, { ifUnchanged: {
      ...owner(c), isActive: true, studioOpenaiProbeLease: c.studioOpenaiProbeLease,
    } });
    if (saved?.studioOpenaiProbeLease === lease) return saved;
  }
  return null;
}

export async function finishOpenaiProbe(claim, result, now = Date.now()) {
  const previous = claim.studioOpenaiAvailability;
  const state = { ...previous, lastCheckedAt: iso(now), lastCheckStatus: result.status ?? null,
    lastCheckModel: result.model ?? null, lastCheckReason: result.reason ?? null };
  const patch = { studioOpenaiAvailability: state, studioOpenaiAvailabilityRevision: randomUUID(),
    studioOpenaiProbeLease: null, studioOpenaiProbeUntil: null };
  if (result.ok) {
    Object.assign(state, { status: "online", reason: null, code: null, offlineAt: null, nextCheckAt: null });
    Object.assign(patch, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null });
  } else if (result.reason === "billing" || result.reason === "credentials") {
    Object.assign(state, { status: "offline", reason: result.reason, code: result.code || null,
      offlineAt: previous?.offlineAt || iso(now), nextCheckAt: iso(now + API_RECOVERY_INTERVAL_MS) });
    Object.assign(patch, { testStatus: "unavailable", errorCode: result.status, lastErrorAt: iso(now),
      lastError: "OpenAI API " + result.reason + " unavailable. Recovery check scheduled." });
  } else {
    // A transport or model error cannot establish that the account ran out of capacity.
    state.status = previous?.status || "unverified";
    const delay = result.reason === "model" ? API_RECOVERY_INTERVAL_MS : API_RECOVERY_TICK_MS;
    state.nextCheckAt = iso(Math.max(now + delay, result.resetsAtMs || 0));
  }
  const saved = await updateProviderConnection(claim.id, patch, { ifUnchanged: {
    ...owner(claim), studioOpenaiProbeLease: claim.studioOpenaiProbeLease, isActive: true,
  } });
  return saved?.studioOpenaiAvailabilityRevision === patch.studioOpenaiAvailabilityRevision;
}

export function openaiAccountAvailability(c) {
  const state = c.studioOpenaiAvailability || {};
  return { id: c.id, name: c.name || c.email || c.id, isActive: c.isActive !== false,
    fallbackOnly: c.studioOpenaiFallbackOnly === true, status: c.isActive === false ? "paused" : state.status || "unverified",
    offlineAt: state.offlineAt || null, reason: state.reason || null, code: state.code || null,
    nextCheckAt: state.nextCheckAt || null, lastCheckedAt: state.lastCheckedAt || null,
    lastCheckModel: state.lastCheckModel || null, lastCheckReason: state.lastCheckReason || null, lastCheckStatus: state.lastCheckStatus ?? null };
}

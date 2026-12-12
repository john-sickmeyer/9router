import { ASTRA_PINGS, SPEED_INTERVAL_MS, ASTRA_FAST_MIN_RATIO, ULTRAFAST_BANDS } from "../config/ultrafastHealth.js";
import { speedOwner } from "./ultrafastPolicy.js";

export const needsAstraQualification = c => ["openai","codex"].includes(c?.provider)
  && c?.model === ASTRA_PINGS.fast.model && c.tier === ASTRA_PINGS.fast.tier;

// Some Codex accounts accept Astra but reject the CLI's Persistent effort.
// Remember explicit pre-stream refusals separately, keyed by account identity.
// Never put a model-wide lock on a rejection of Persistent alone.
const refusals = globalThis[Symbol.for("9router.astraRefusals")] ??= new Map();
function refusalKey(connection) {
  const owner = connection?.provider === "codex" && speedOwner(connection);
  return owner && connection.id ? JSON.stringify([connection.id, owner]) : null;
}
export function noteAstraRefusal(connection, controls, result, now = Date.now()) {
  if (controls?.provider !== "codex" || controls.model !== ASTRA_PINGS.fast.model ||
      result?.success !== false || result.status !== 400 || result.fallbackSafe === false) return false;
  const { code } = result.upstreamError || {};
  const effort = code === "unsupported_value" && controls.persistent && controls.effort === "disabled"
    && /'disabled' is not supported with the 'gpt-6\.3-astra' model/i.test(result.error);
  const model = code === "model_not_found" && /'gpt-6\.3-astra' model is not supported when using Codex with a ChatGPT account/i.test(result.error);
  const key = refusalKey(connection);
  if (!key || (!effort && !model)) return false;
  const hold = refusals.get(key) || {};
  hold[model ? "model" : "persistent"] = now + SPEED_INTERVAL_MS;
  refusals.set(key, hold);
  if (refusals.size > 1024) refusals.delete(refusals.keys().next().value);
  return true;
}
export function astraAvailable(connection, controls, now = Date.now()) {
  if (controls?.provider !== "codex" || controls.model !== ASTRA_PINGS.fast.model) return true;
  const key = refusalKey(connection);
  const hold = key && refusals.get(key);
  if (!hold) return true;
  if (hold.model > now || (controls.persistent && hold.persistent > now)) return false;
  if (!(hold.persistent > now)) refusals.delete(key);
  return true;
}

// Same owner, same lease, same exact workload with separate uncached requests.
// A "default" label from ChatGPT cannot verify service tier or billing. Public
// API reports of a fallback are conclusive and never qualify.
export function compareAstra(provider, standard, fast, at, order) {
  const valid = (s, spec) => Number.isFinite(s?.tps) && s.tps > 0 && !s.partial && !s.reason
    && s.reportedModel === spec.model && s.sentTier === spec.tier && s.sentEffort === spec.effort
    && s.referenceTokens >= ULTRAFAST_BANDS.minTokens && s.tokensAfterFirst >= ULTRAFAST_BANDS.minAfterFirst && s.reads >= 3 && s.durationMs > 0;
  const matched = valid(standard, ASTRA_PINGS.standard) && valid(fast, ASTRA_PINGS.fast)
    && standard.referenceTokens === fast.referenceTokens && standard.reportedTier === "default"
    && standard.requestId && fast.requestId && standard.requestId !== fast.requestId;
  const ratio = matched ? fast.tps / standard.tps : null;
  const tierConfirmed = fast?.reportedTier === "priority";
  const tierAllowed = tierConfirmed || (provider === "codex" && fast?.reportedTier === "default");
  const reason = !matched ? "incomplete-pair" : !tierAllowed ? "tier-mismatch"
    : ratio < ASTRA_FAST_MIN_RATIO ? "below-cutoff" : null;
  return {standard, fast, at, order, ratio, reason, tierConfirmed,
    qualifiedUntil: reason ? 0 : at + SPEED_INTERVAL_MS, threshold: ASTRA_FAST_MIN_RATIO};
}
export function astraQualified(connection, row, now) {
  const pair = row?.astra;
  if (!pair || !Number.isFinite(pair.qualifiedUntil) || pair.at > now || !Number.isFinite(pair.at) || pair.qualifiedUntil <= now
      || row.connectionId !== connection.id || row.provider !== connection.provider
      || !row.owner || row.owner !== speedOwner(connection)) return false;
  return compareAstra(row.provider, pair.standard, pair.fast, pair.at, pair.order).qualifiedUntil > now;
}

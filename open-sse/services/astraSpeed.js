import { ASTRA_PINGS, SPEED_INTERVAL_MS, ASTRA_FAST_MIN_RATIO, ULTRAFAST_BANDS } from "../config/ultrafastHealth.js";
import { speedOwner } from "./ultrafastPolicy.js";

export const needsAstraQualification = c => ["openai","codex"].includes(c?.provider)
  && c?.model === ASTRA_PINGS.fast.model && c.tier === ASTRA_PINGS.fast.tier;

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

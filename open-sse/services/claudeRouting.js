import { STANDARD_FABLE_MODEL, standardFableExtraAccounts } from "../config/studioControls.js";

export class ClaudeAdmissionError extends Error {}

// Only provider-reported windows that apply to this model constrain included usage.
export function isClaudeQuotaWindow(name, model) {
  if (name === "session (5h)" || name === "weekly (7d)") return true;
  const family = /^weekly (.+) \(7d\)$/.exec(name)?.[1];
  return Boolean(family && model?.toLowerCase().startsWith(`claude-${family}-`));
}

export function hasIncludedClaudeUsage(usage, model) {
  if (!usage || usage.stale || !Object.hasOwn(usage, "extraUsage")) return false;
  if (usage.extraUsage !== null && usage.extraUsage?.is_enabled !== false) return false;
  const windows = Object.entries(usage.quotas || {}).filter(([name]) => isClaudeQuotaWindow(name, model));
  return windows.length > 0 && windows.every(([, q]) => Number.isFinite(q?.remainingPercentage)
    && q.remainingPercentage > 0 && q.remainingPercentage <= 100);
}

export function hasClaudeExtraUsage(usage) {
  const extra = usage?.extraUsage;
  if (usage?.stale || extra?.is_enabled !== true || extra.spend_limit_reached === true
    || extra.credits_can_pay === "no" || extra.credits_can_pay === false) return false;
  return extra.monthly_limit === null || (Number.isFinite(extra.monthly_limit)
    && Number.isFinite(extra.used_credits) && extra.used_credits >= 0 && extra.used_credits < extra.monthly_limit);
}

// Choose only among already-admitted connections. If the preferred account
// cannot serve this request, the caller keeps the ordinary pool strategy.
export function preferredIncludedFableConnection(settings, eligible, model, fast) {
  const binding = settings?.studioClaudeFableIncludedAccount;
  if (fast || model !== STANDARD_FABLE_MODEL || !binding?.connectionId || !binding.accountUuid
    || standardFableExtraAccounts(settings, model).some(account => account.connectionId === binding.connectionId)) return null;
  return eligible.find(c => c.provider === "claude" && c.authType === "oauth"
    && c.id === binding.connectionId && (c.providerSpecificData?.claudeAccountId
      ? c.providerSpecificData.claudeAccountId === binding.accountUuid
      : Boolean(binding.accountEmail) && typeof c.email === "string" && c.email.trim().toLowerCase() === binding.accountEmail)) || null;
}

import { connectionSupportsControls, controlLockKey } from "open-sse/services/studioControls.js";
import { getClaudeExtraUsageAccounts, isStudioCuratedCatalogEnabled, standardFableExtraAccounts, STANDARD_FABLE_EXTRA_LOCK } from "open-sse/config/studioControls.js";
import { isFableCreditModel } from "open-sse/services/claudeCredits.js";
import { admitClaudeCreditAttempt, assignClaudeCreditSession, eligibleClaudeCreditKeys, settleClaudeCreditSession } from "@/lib/db/repos/claudeCreditsRepo.js";
import { openaiOffline } from "@/lib/studio/openaiAvailability.js";
import { isOpenaiPoolEnabled } from "open-sse/config/openaiPlatform.js";
import { assignApiSession, OPENAI_SESSION_SCOPE, openaiStoredSessionOwner, rotateOpenaiAccount } from "@/lib/db/repos/apiSessionRepo.js";
import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, getModelLockUntil, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { codexQuotaLockUpdate, recoverCodexQuotaForSelection, hasOnlyCodexUsageLocks } from "./codexQuota.js";
import { preferredIncludedFableConnection } from "open-sse/services/claudeRouting.js";
import { prepareClaudePool, claudeQuotaLockUpdate, recoverClaudeQuotaForSelection } from "./claudeQuotaRecovery.js";
import { needsAstraQualification, astraAvailable } from "open-sse/services/astraSpeed.js";
import { monitorsUltrafast, rankUltrafastAccounts, qualifiedAstraAccounts } from "@/lib/studio/ultrafastHealth.js";
import { speedOwner } from "open-sse/services/ultrafastPolicy.js";
import { reserveEnabled, prepareQuotaReserve, readQuotaDecisions, claimNearQuota } from "@/lib/studio/codexQuotaReserve.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";
import * as log from "../utils/logger.js";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional connection selection constraints
 * @param {string} [options.authType] - Require connections of the given authentication type
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Also cover model callers outside the chat handler, such as the combo judge.
  if (isStudioCuratedCatalogEnabled() && resolveProviderId(provider) === "anthropic" && !isFableCreditModel(model)) return null;
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (!recoverRateLimitLocks || isStudioCuratedCatalogEnabled()) return credentials;

  // A Codex or Claude usage limit can be reset outside 9router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  if (!await recoverRateLimitLocks(providerId, model)) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options.ultrafastProbeConnectionId || options.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  const lockKey = controlLockKey(model, options.requestControls);
  const claude = resolveProviderId(provider) === "claude";
  const fast = claude && options.requestControls?.tier === "priority";
  const claudeSettings = claude && (isStudioCuratedCatalogEnabled() || fast) ? await getSettings() : null;
  const claudePool = claudeSettings ? await prepareClaudePool(model, fast, getClaudeExtraUsageAccounts(claudeSettings),
    excludeSet, standardFableExtraAccounts(claudeSettings, model)) : null;
  const creditCooldowns = options.claudeCreditsOnly ? new Map() : null;
  // Quota HTTP reads run outside the shared selection mutex.
  if (resolveProviderId(provider) === "codex") {
    await recoverCodexQuotaForSelection(model, options.requestControls, excludeSet, requestedModel);
    if (reserveEnabled() && !options.ultrafastEnrollOnly) {
      const candidates = options.ultrafastProbeConnectionId
        ? [await getProviderConnectionById(options.ultrafastProbeConnectionId)].filter(c => c?.provider === "codex" &&
          (c.isActive !== false || (options.ultrafastProbeOwner && c.studioUltrafastAutoOff === options.ultrafastProbeOwner)))
        : await getProviderConnections({ provider:"codex", isActive:true });
      await prepareQuotaReserve(candidates.filter(c => !excludeSet.has(c.id)));
    }
  }
  if (claude && !claudePool) {
    await recoverClaudeQuotaForSelection(model, excludeSet);
  }
  const requiredAuthType = options?.authType;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    let allConnections;
    if (options.ultrafastProbeConnectionId) {
      const exact = await getProviderConnectionById(options.ultrafastProbeConnectionId);
      const owned = exact && options.ultrafastProbeOwner && exact.studioUltrafastAutoOff === options.ultrafastProbeOwner
        && speedOwner(exact) === options.ultrafastProbeOwner;
      allConnections = exact?.provider === providerId && (exact.isActive !== false || owned) ? [exact] : [];
    } else allConnections = await getProviderConnections({ provider: providerId, isActive: true });
    const checkClaudeCredits = options.claudeCreditsOnly || (providerId === "anthropic" && isStudioCuratedCatalogEnabled());
    const claudeCreditKeys = checkClaudeCredits
      ? await eligibleClaudeCreditKeys(allConnections, Date.now(), { includeUnlinked: !options.claudeCreditsOnly, model, cooldowns: creditCooldowns }) : null;
    if (claudeCreditKeys) allConnections = allConnections.filter(c => claudeCreditKeys.has(c.id) || creditCooldowns?.has(c.id));
    if (providerId === "openai" && options.openaiAccountScoped && options.openaiSessionKey) {
      const home = await openaiStoredSessionOwner(options.openaiSessionKey);
      if (home) allConnections = allConnections.filter(c => c.id === home);
    }
    if (providerId === "openai" && options.apiStage) {
      allConnections = allConnections.filter(c => (c.studioOpenaiFallbackOnly === true) === (options.apiStage === "fallback"));
      if (!allConnections.length) return { stageEmpty: true, stageReason: "api-capacity-unavailable" };
    }
    if (providerId === "openai" && allConnections.length && allConnections.every(openaiOffline)) {
      const retryAfter = allConnections.map(c => c.studioOpenaiAvailability.nextCheckAt).filter(Boolean).sort()[0];
      return { allRateLimited: true, stageReason: "api-offline", retryAfter,
        retryAfterHuman: formatRetryAfter(retryAfter), lastError: "OpenAI API accounts are offline. Availability checks are scheduled." };
    }
    // A dashboard edit may have completed while provider usage was being read.
    const policySettings = claudePool ? await getSettings() : null;
    const standardBindings = new Map((fast ? [] : standardFableExtraAccounts(policySettings, model))
      .map(account => [account.connectionId, account.accountUuid]));
    const accountLockKey = c => standardBindings.has(c.id) ? STANDARD_FABLE_EXTRA_LOCK : lockKey;
    const isLocked = c => creditCooldowns?.has(c.id) || isModelLockActive(c, model) || isModelLockActive(c, accountLockKey(c));
    const currentBindings = claudePool ? new Map(getClaudeExtraUsageAccounts(policySettings)
      .map(a => [a.connectionId, a.accountUuid])) : null;
    const connections = allConnections.filter(c => (!requiredAuthType || c.authType === requiredAuthType) && connectionSupportsControls(c, options.requestControls));
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      if (allConnections.length && options.requestControls) return { noEligibleControls: true };
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    let availableConnections = connections.filter(c => {
      if (options.ultrafastProbeConnectionId && options.ultrafastProbeConnectionId !== c.id) return false;
      if (openaiOffline(c)) return false;
      if (excludeSet.has(c.id)) return false;
      const decision = claudePool?.get(c.id);
      const standardExtra = standardBindings.has(c.id);
      const boundUuid = standardBindings.get(c.id) ?? currentBindings?.get(c.id);
      if (claudePool && (c.isActive === false || c.authType !== "oauth" || !decision
        || decision.loginAt !== c.providerSpecificData?.claudeReauthorizedAt
        || (!fast && !standardExtra && currentBindings.has(c.id))
        || boundUuid !== decision.binding?.accountUuid)) return false;
      if (isLocked(c) && !decision?.allowsLocks(c, accountLockKey(c)) && !(providerId === "codex" && options.ultrafastEnrollOnly &&
          hasOnlyCodexUsageLocks(c, model, options.requestControls))) return false;
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    if (standardBindings.size && availableConnections.length) {
      const included = availableConnections.filter(c => !standardBindings.has(c.id));
      if (included.length) availableConnections = included;
      else {
        // Try the first eligible paid account, even when the previous turn used the backup.
        const first = [...standardBindings.keys()].find(id => availableConnections.some(c => c.id === id));
        availableConnections = availableConnections.filter(c => c.id === first);
      }
    }
    let reserve;
    if (providerId === "codex" && reserveEnabled() && !options.ultrafastEnrollOnly && availableConnections.length) {
      reserve = await readQuotaDecisions(availableConnections);
      const held = availableConnections.some(c => reserve[c.id]?.held);
      availableConnections = availableConnections.filter(c => options.ultrafastProbeConnectionId
        ? reserve[c.id]?.pingAllowed : reserve[c.id]?.admissionAvailable);
      if (!availableConnections.length) {
        const retryAfter = new Date(Date.now() + 30_000).toISOString();
        return { quotaReserveUnavailable:true, reserveHeld:held, allRateLimited:true, retryAfter,
          retryAfterHuman:formatRetryAfter(retryAfter), lastErrorCode:503,
          lastError:held ? "Codex capacity is held for the 1% ping reserve." : "Awaiting fresh Codex quota readings." };
      }
    }
    if (providerId === "codex" && isStudioCuratedCatalogEnabled() && !options.ultrafastProbeConnectionId &&
        !options.ultrafastEnrollOnly && availableConnections.length) {
      availableConnections = availableConnections.filter(c => astraAvailable(c, options.requestControls));
      if (!availableConnections.length) return { stageEmpty:true, stageReason:"astra-controls-unavailable" };
    }
    // This gate precedes sticky sessions, preferred accounts and fallback.
    // The internal probe is pinned to its one account and cannot rotate.
    if (isStudioCuratedCatalogEnabled() && !options.ultrafastProbeConnectionId && !options.ultrafastEnrollOnly
        && needsAstraQualification(options.requestControls) && availableConnections.length) {
      try { availableConnections = await qualifiedAstraAccounts(providerId, availableConnections); }
      catch { availableConnections = []; }
      if (!availableConnections.length) return { stageEmpty:true, stageReason:"astra-fast-not-qualified" };
    }
    const speedRanked = !options.ultrafastProbeConnectionId && monitorsUltrafast(options.requestControls);
    // Without speed evidence every account belongs to the first speed stage.
    if (options.speedStage === "slow" && !speedRanked) return { stageEmpty: true, stageReason: "codex-capacity-unavailable" };
    if (speedRanked && availableConnections.length) {
      // Speed evidence orders accounts; it never removes the last way to serve a request.
      let ranks = new Map();
      try {
        ranks = await rankUltrafastAccounts(providerId, availableConnections);
      } catch {
        log.warn("AUTH", "Ultrafast qualification data is unavailable; using normal account order");
      }
      const rank = c => ranks.get(c.id) ?? 1;
      if (options.speedStage === "ready") availableConnections = availableConnections.filter(c => rank(c) <= 1);
      else if (options.speedStage === "slow") availableConnections = availableConnections.filter(c => rank(c) === 2);
      availableConnections = availableConnections.map((c, i) => [c, i])
        .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([c]) => c);
      if (!availableConnections.length) return { stageEmpty: true, stageReason: "codex-ultrafast-measured-slow" };
    }
    if (options.ultrafastEnrollOnly) return null;
    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isLocked(c);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isLocked(c));
      const lockTimes = c => [getModelLockUntil(c, model), getModelLockUntil(c, accountLockKey(c)), creditCooldowns?.get(c.id)];
      const expiries = lockedConns.map(c => lockTimes(c)
        .filter(Boolean).sort().at(-1)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        let sessionRetryAt;
        if (creditCooldowns?.size && options.creditSessionKey) {
          const cooling = lockedConns.filter(c => creditCooldowns.has(c.id));
          if (cooling.length) {
            const home = await assignClaudeCreditSession(cooling, options.creditSessionKey, Date.now(), true);
            sessionRetryAt = lockTimes(home).filter(Boolean).sort().at(-1);
          }
        }
        const earliestConn = lockedConns.find(c => lockTimes(c).includes(earliest));
        const unavailableMessage = providerId === "claude"
          ? "All Claude accounts are at a usage limit or in cooldown for this model."
          : creditCooldowns?.has(earliestConn?.id) ? "Linked Anthropic API keys are temporarily unavailable for this model."
          : earliestConn?.lastError || null;
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${unavailableMessage?.slice(0, 100)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          sessionRetryAt,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: unavailableMessage,
          lastErrorCode: providerId === "claude" ? null : earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = policySettings || await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    let claudeCreditTrial;
    // Pin to preferred connection if specified and available
    if (options.claudeCreditsOnly) {
      connection = await assignClaudeCreditSession(availableConnections, options.creditSessionKey);
      claudeCreditTrial = await admitClaudeCreditAttempt(connection.id, claudeCreditKeys.get(connection.id), model);
      if (claudeCreditTrial === false) {
        await settleClaudeCreditSession(options.creditSessionKey, connection.claudeSessionAttempt, false);
        return { retrySelection: true };
      }
    } else if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (!connection && providerId === "claude" && policySettings) {
      connection = preferredIncludedFableConnection(policySettings, availableConnections, model, fast);
    }
    if (!connection && providerId === "openai" && isOpenaiPoolEnabled() && !options.openaiAccountScoped) {
      connection = options.openaiSessionKey
        ? await assignApiSession(OPENAI_SESSION_SCOPE, availableConnections, options.openaiSessionKey)
        : await rotateOpenaiAccount(availableConnections);
    }
    if (connection) {
      // An explicit pin or a session assignment takes precedence over the general strategy.
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    if (reserve && !options.ultrafastProbeConnectionId) claimNearQuota(connection, reserve[connection.id]);

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      ...(claudePool && { claudeSubscriptionOnly: !claudePool.get(connection.id).binding,
        claudeFastAccount: fast ? claudePool.get(connection.id).binding : null,
        claudeStandardExtraUsageAccount: !fast ? claudePool.get(connection.id).binding : null }),
      claudeCreditRevision: claudeCreditKeys?.get(connection.id),
      claudeCreditTrial,
      apiSessionAttempt: connection.apiSessionAttempt,
      claudeSessionAttempt: connection.claudeSessionAttempt,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys.
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, quota = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);
  const now = Date.now();

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - now;
    newBackoffLevel = 0;
  } else if (Number.isFinite(resetsAtMs) && resetsAtMs > now) {
    shouldFallback = true;
    // A provider's explicit retry/reset time can span a weekly usage window.
    cooldownMs = resetsAtMs - now;
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const lockUpdate = buildModelLockUpdate(githubResetAtMs ? null : model, cooldownMs, now);

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    ...(resolveProviderId(provider) === "codex"
      ? codexQuotaLockUpdate(model, Object.values(lockUpdate)[0], status, reason) : {}),
    ...(resolveProviderId(provider) === "claude"
      ? claudeQuotaLockUpdate(model, Object.values(lockUpdate)[0], status, quota) : {}),
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const snapshot = currentConnection._connection || currentConnection;
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || (conn.lastErrorAt && conn.lastErrorAt !== snapshot.lastErrorAt)) return;
  if (openaiOffline(conn)) return;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all" && !currentConnection.claudeFastAccount && !currentConnection.claudeStandardExtraUsageAccount) return true;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}

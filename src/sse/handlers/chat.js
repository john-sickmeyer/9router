import "open-sse/index.js";
import { noteAstraRefusal } from "open-sse/services/astraSpeed.js";
import { splitControlModel, resolveControls, controlLockKey } from "open-sse/services/studioControls.js";
import { isLithosKimiModel } from "open-sse/config/lithosai.js";
import { refreshOpenaiControlCapabilities } from "@/lib/studio/capabilities.js";
import { OPENAI_POOL_PROVIDER, OPENAI_ELIGIBILITY_RECHECK_MS } from "open-sse/config/openaiPlatform.js";
import { pooledConversationError } from "open-sse/services/openaiPlatform.js";
import { noteOpenaiRefusal } from "@/lib/studio/openaiAvailability.js";
import { apiSessionKey, OPENAI_SESSION_SCOPE, settleApiSession } from "@/lib/db/repos/apiSessionRepo.js";
import { getClaudeExtraUsageAccounts, isStudioCuratedCatalogEnabled, standardFableExtraAccounts, STANDARD_FABLE_EXTRA_LOCK } from "open-sse/config/studioControls.js";
import { routeClaudeCredits, claudeCreditFailure, canUseClaudeCredits, isFableCreditModel } from "open-sse/services/claudeCredits.js";
import { claudeCreditSessionKey, confirmClaudeCreditTrial, hasClaudeCreditLinks, noteClaudeCreditCapacity, settleClaudeCreditSession, suspendClaudeCredits } from "@/lib/db/repos/claudeCreditsRepo.js";
import { routeOpenaiPool } from "../services/openaiPool.js";
import { recordControl, isControlDraining } from "@/lib/studio/audit.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { checkClaudeQuota } from "../services/claudeQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { finishNearQuota, observeQuotaHeaders } from "@/lib/studio/codexQuotaReserve.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint, FORMATS } from "open-sse/translator/formats.js";
import { detectFormat } from "open-sse/services/provider.js";
import { createCodexTurnRoute } from "open-sse/services/codexTurnState.js";
import { monitorsUltrafast, recordLiveDelivery } from "@/lib/studio/ultrafastHealth.js";
import { speedSessionId } from "@/lib/studio/speedTraffic.js";
import { extractClientSessionId, resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  if (isControlDraining()) return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "9Router is draining for a Studio update. Retry shortly.", { "Retry-After": "30" });
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);
  const explicitControls = Boolean(body.service_tier || body.speed || body.reasoning?.effort || body.reasoning_effort || body.output_config?.effort || /[@(]/.test(modelStr));

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, (explicitControls ? comboModels : augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings)), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, (explicitControls ? [modelStr] : augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings)), [modelStr]);
  // Resolve aliases before allowing a modality adapter to switch away from an explicit Lithos target.
  const target = soloAugmented.length > 1 ? await getModelInfo(modelStr) : null;
  if (soloAugmented.length > 1 && !isLithosKimiModel(target.provider, target.model)) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null, poolOutcome = null) {
  const requestedControls = splitControlModel(modelStr);
  // Keep legacy thinking suffixes in model resolution; only strip the speed marker.
  const resolveName = requestedControls.speed
    ? requestedControls.model + (requestedControls.effort ? `(${requestedControls.effort})` : "")
    : modelStr;
  const modelInfo = await getModelInfo(resolveName);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  if (modelInfo.provider === OPENAI_POOL_PROVIDER) {
    const settings = await getSettings();
    return routeOpenaiPool({ body, model: modelInfo.model, requested: requestedControls,
      providerThinking: settings.providerThinking?.codex,
      run: (provider, requestBody, outcome, baseModel) => handleSingleModelChat(requestBody,
        `${provider}/${baseModel}`, clientRawRequest, request, apiKey, requestedModel, outcome),
    });
  }
  // Bare Claude model IDs can resolve to the public API through prefix inference.
  // On Studio, put them through the same subscription and credit policy as cc/.
  const bareClaude = !modelStr.includes("/") && modelStr.startsWith("claude-");
  const modelProvider = isStudioCuratedCatalogEnabled() && modelInfo.provider === "anthropic" && bareClaude
    ? "claude" : modelInfo.provider;
  if (isStudioCuratedCatalogEnabled() && modelProvider === "anthropic" && !isFableCreditModel(modelInfo.model)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Studio reserves the Anthropic API for Fable. Select a Claude subscription model using cc/.");
  }
  const controlSettings = await getSettings();
  let requestControls;
  try {
    requestControls = resolveControls(modelProvider, modelInfo.model, body, requestedControls,
      controlSettings.providerThinking?.[modelProvider], getClaudeExtraUsageAccounts(controlSettings));
  } catch (error) {
    const headers = error.status === 503 ? { "x-9router-route-policy": "claude-fast-extra-usage" } : null;
    return errorResponse(error.status || HTTP_STATUS.BAD_REQUEST, error.message, headers);
  }
  const fast = modelProvider === "claude" && requestControls?.tier === "priority";
  const subscriptionRoute = modelProvider === "claude" && isStudioCuratedCatalogEnabled();
  if (!subscriptionRoute && !fast && !poolOutcome && modelProvider === "claude" &&
      canUseClaudeCredits(modelStr, modelInfo.model, clientRawRequest?.headers || {}, body) && await hasClaudeCreditLinks()) {
    const sessionId = extractClientSessionId(clientRawRequest?.headers, body, "claude-credits", false);
    const sessionKey = claudeCreditSessionKey(apiKey, splitControlModel(modelInfo.model).model, sessionId);
    return routeClaudeCredits((member, outcome) => {
      outcome.member = member;
      outcome.creditSessionKey = sessionKey;
      return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, requestedModel, outcome);
    }, request?.signal);
  }
  const provider = poolOutcome?.member || modelProvider;
  const creditAttempt = provider === "anthropic" && poolOutcome?.policy === "claude-api-first";
  const model = requestControls?.model || modelInfo.model;
  if (provider === "openai") await refreshOpenaiControlCapabilities();
  const openaiSessionKey = provider === "openai"
    ? apiSessionKey(apiKey, "openai-platform", extractClientSessionId(clientRawRequest?.headers, body, "openai-platform", false)) : null;
  // Direct stored Responses without a session ID rely on the explicit provider's
  // existing selection policy to retrieve account-owned resources on the next turn.
  const openaiAccountScoped = provider === "openai" && !poolOutcome && (Boolean(pooledConversationError({ ...body, store: false }))
    || (!openaiSessionKey && (body.store === true || (body.input !== undefined && body.store !== false))));
  const controlRequestId = poolOutcome?.requestId || crypto.randomUUID();
  const sessionId = monitorsUltrafast(requestControls) ? speedSessionId(clientRawRequest?.headers, body) : null;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";
  const sourceFormatOverride = request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null;
  const turnRoute = provider === "codex" && request && (sourceFormatOverride || detectFormat(body)) === FORMATS.OPENAI_RESPONSES
    ? createCodexTurnRoute(request.headers, body, apiKey) : null;

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    if (request?.signal?.aborted) return errorResponse(499, "Request aborted");
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      claudeCreditsOnly: creditAttempt,
      creditSessionKey: creditAttempt ? poolOutcome.creditSessionKey : null,
      requestedModel: requestedModel || model, requestControls, preferredConnectionId: turnRoute?.preferredConnectionId,
      openaiSessionKey, openaiAccountScoped, apiStage: poolOutcome?.stage?.apiStage, speedStage: poolOutcome?.stage?.speedStage,
    });

    if (credentials?.retrySelection) continue;
    if ((subscriptionRoute || fast) && (!credentials || credentials.noEligibleControls || credentials.allRateLimited)) {
      const message = fast ? "No selected Claude Fast account has available Extra Usage."
        : standardFableExtraAccounts(controlSettings, model).length ? "No Claude OAuth account has available included capacity or authorized Fable Extra Usage."
        : "No Claude OAuth account has available included capacity for this model.";
      const headers = { "x-9router-route-policy": fast ? "claude-fast-extra-usage" : "claude-included-oauth",
        "x-9router-request-id": controlRequestId };
      return credentials?.retryAfter ? unavailableResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, message,
        credentials.retryAfter, credentials.retryAfterHuman, headers) : errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, message, headers);
    }
    if (credentials?.quotaReserveUnavailable) {
      if (poolOutcome) { poolOutcome.canFallback = true; poolOutcome.reason = "codex-quota-reserve"; }
      return errorResponse(503, credentials.lastError, {
        "Retry-After":"30", "x-9router-codex-quota":credentials.reserveHeld ? "reserved" : "awaiting-quota" });
    }
    if (credentials?.stageEmpty) {
      // This routing stage had no candidate; the shared route moves to its next stage.
      if (poolOutcome) { poolOutcome.canFallback = true; poolOutcome.empty = excludeConnectionIds.size === 0; poolOutcome.reason = credentials.stageReason; }
      if (excludeConnectionIds.size) return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
      if (credentials.stageReason === "astra-fast-not-qualified") {
        return errorResponse(503, "No eligible GPT-6.3 Astra Fast account has a fresh qualifying speed test. Choose Standard or retry later.", {"Retry-After":"60"});
      }
      return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `No ${provider} account in this routing stage for ${model}.`);
    }
    if (credentials?.noEligibleControls) {
      if (poolOutcome?.policy === "claude-api-first") poolOutcome.exhausted = true;
      if (poolOutcome) { poolOutcome.canFallback = true; poolOutcome.empty = excludeConnectionIds.size === 0; poolOutcome.reason ||= "api-model-unavailable"; }
      return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `No eligible account for ${provider}/${model} at ${requestControls?.tier || "standard"} speed and ${requestControls?.effort || "default"} effort. Refresh account capabilities in Studio controls.`);
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (poolOutcome?.policy === "claude-api-first") {
        poolOutcome.exhausted = true;
        poolOutcome.retryAt = Date.parse(credentials?.retryAfter);
        poolOutcome.sessionRetryAt = Date.parse(credentials?.sessionRetryAt);
      }
      // A stage with no account to try should not mask an earlier, more useful failure.
      if (poolOutcome && !excludeConnectionIds.size && !credentials) poolOutcome.empty = true;
      if (poolOutcome) { poolOutcome.canFallback = true; poolOutcome.reason ||= credentials?.stageReason
        || `${provider === "openai" ? "api" : provider}-capacity-unavailable`; }
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    if (creditAttempt) poolOutcome.canFallback = false;
    const selectedLock = credentials.claudeStandardExtraUsageAccount ? STANDARD_FABLE_EXTRA_LOCK : controlLockKey(model, requestControls);

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[creditAttempt ? "claude" : provider] || null;
    let result;
    try {
    const refreshGuard = ["claude", "codex"].includes(provider) ? { ifUnchanged: { refreshToken: refreshedCredentials.refreshToken } } : undefined;
    result = await handleChatCore({
      body: { ...structuredClone(body), model: `${provider}/${model}` },
      modelInfo: { provider, model },
      requestControls: fast ? { ...requestControls, claudeFastAccount: credentials.claudeFastAccount } : requestControls,
      ultrafastSample: monitorsUltrafast(requestControls) ? {} : undefined,
      onProviderHeaders: provider === "codex" ? headers => observeQuotaHeaders(credentials._connection, model, headers) : undefined,
      onControlEvent: requestControls ? async (event) => {
        if (["completed", "failed", "cancelled", "bypassed"].includes(event.state)) {
            if (provider === "codex") finishNearQuota(credentials.connectionId);
        }
        if (event.delivery) {
          // Diagnostic writes must not turn successfully streamed output into a client failure.
          try { await recordLiveDelivery(credentials._connection, model, { ...event.delivery, requestId:controlRequestId,
            ...(sessionId ? {sessionId} : {}), effort:requestControls.effort }); }
          catch { log.warn("STUDIO", "Could not persist live Ultrafast evidence"); }
        }
        if (poolOutcome?.policy) event = { ...event, routePolicy: poolOutcome.policy };
        return recordControl({
        requestId: controlRequestId, connectionId: credentials.connectionId,
        ...(sessionId ? {sessionId} : {}),
        provider, model, requestedTier: requestControls.tier || "default",
        requestedEffort: requestControls.effort,
        ...(poolOutcome ? { routePolicy: "openai-api-first", routeStage: poolOutcome.stage?.name, fallbackReason: poolOutcome.fallbackReason } : {}), ...event,
      }); } : null,
      credentials: turnRoute ? { ...refreshedCredentials, codexTurnRoute: turnRoute } : refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      clientSignal: request?.signal,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      studioSaverManaged: !!chatSettings.studioSaverManaged,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomVerifiedLossless: !!chatSettings.headroomVerifiedLossless,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        }, refreshGuard);
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, selectedLock);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    } catch (error) {
      if (requestControls) await recordControl({ requestId: controlRequestId, connectionId: credentials.connectionId, provider, model, state: "failed", error: "Request preparation failed" });
      return errorResponse(HTTP_STATUS.BAD_GATEWAY, "Failed to prepare provider request");
    } finally {
      try {
        if (provider === "openai" && credentials.apiSessionAttempt) {
          await settleApiSession(OPENAI_SESSION_SCOPE, openaiSessionKey, credentials.apiSessionAttempt, result?.success === true);
        }
        if (credentials.claudeSessionAttempt) await settleClaudeCreditSession(poolOutcome.creditSessionKey, credentials.claudeSessionAttempt, result?.success === true);
        if (result?.success && credentials.claudeCreditTrial) await confirmClaudeCreditTrial(credentials.connectionId, credentials.claudeCreditRevision, credentials.claudeCreditTrial);
      } catch { log.warn("AUTH", "Could not save the confirmed API session route"); }
    }

    // Some upstream preparation failures return early instead of throwing.
    // Always clear the drain tracker for a failed attempt.
    if (!result.success && requestControls) {
      await recordControl({ requestId: controlRequestId, connectionId: credentials.connectionId, provider, model, state: "failed", status: result.status });
    }
    if (provider === "codex" && isStudioCuratedCatalogEnabled()
        && noteAstraRefusal(credentials._connection, requestControls, result)) {
      await result.response.body?.cancel();
      excludeConnectionIds.add(credentials.connectionId);
      lastStatus = HTTP_STATUS.SERVICE_UNAVAILABLE;
      lastError = "No available Codex account accepts the requested GPT-6.3 Astra settings.";
      lastHeaders = { "Retry-After": "60" };
      continue;
    }
    if ((subscriptionRoute || fast) && !result.success && result.fallbackSafe === false) return result.response;
    if ((subscriptionRoute || fast) && result.claudeAdmissionRefused) {
      excludeConnectionIds.add(credentials.connectionId);
      await result.response.body?.cancel();
      continue;
    }
    if ((fast || credentials.claudeStandardExtraUsageAccount) && !result.success) {
      // Keep an Extra Usage refusal separate from an included subscription hold.
      const reason = claudeCreditFailure(result);
      const extraUsageRefused = result.upstreamError && (result.status === 402 || (result.status === 400
        && /extra usage (?:is |has been )?(?:disabled|exhausted)|fast mode requires extra usage/i.test(result.error)));
      if (!extraUsageRefused && !["capacity", "balance", "credentials"].includes(reason) && result.status !== 429) return result.response;
      await markAccountUnavailable(credentials.connectionId, result.status === 400 || result.status === 402 ? 429 : result.status,
        result.error, provider, selectedLock, result.resetsAtMs);
      excludeConnectionIds.add(credentials.connectionId);
      await result.response.body?.cancel();
      continue;
    }
    if (result.success) {
      turnRoute?.forwardTo(result.response.headers, credentials.connectionId);
      result.response.headers.set("x-9router-request-id", controlRequestId);
      if (subscriptionRoute || fast) {
        result.response.headers.set("x-9router-serving-provider", "claude");
        result.response.headers.set("x-9router-route-policy", fast ? "claude-fast-extra-usage" :
          credentials.claudeStandardExtraUsageAccount ? "claude-standard-extra-usage" : "claude-included-oauth");
      }
      if (requestControls) {
        result.response.headers.set("x-9router-requested-speed", requestControls.tier || "default");
        if (requestControls.effort) result.response.headers.set("x-9router-requested-effort", requestControls.effort);
      }
      return result.response;
    }

    if (creditAttempt || (provider === "anthropic" && credentials.claudeCreditRevision)) {
      const reason = claudeCreditFailure(result);
      if (creditAttempt) poolOutcome.canFallback = Boolean(reason);
      if (!reason) return result.response;
      if (creditAttempt) poolOutcome.reason = `api-${reason}`;
      if (reason === "balance" || reason === "credentials") {
        await suspendClaudeCredits(credentials.connectionId, credentials.claudeCreditRevision, reason);
      } else if (reason === "capacity") {
        await noteClaudeCreditCapacity(credentials.connectionId, credentials.claudeCreditRevision, model, result);
      } else {
        // A Haiku health check cannot establish entitlement to a different model.
        await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs);
      }
      excludeConnectionIds.add(credentials.connectionId);
      await result.response.body?.cancel();
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }
    if (poolOutcome?.policy === "claude-api-first" && result.fallbackSafe === false) return result.response;
    const failureKind = provider === "openai" ? await noteOpenaiRefusal(credentials._connection, result) : null;
    if (poolOutcome) { poolOutcome.canFallback = Boolean(failureKind); poolOutcome.reason = failureKind ? `api-${failureKind}` : null; }
    if (failureKind === "billing" || failureKind === "credentials") {
      await result.response.body?.cancel();
      excludeConnectionIds.add(credentials.connectionId);
      lastError = "OpenAI API " + failureKind + " unavailable";
      lastStatus = result.status;
      continue;
    }
    if (failureKind === "continuity") return result.response;
    // Public API request/schema failures are not account-capacity failures.
    if (provider === "openai" && !failureKind) return result.response;

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped && claudeError.errorScope !== "model") return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (failureKind === "tier" || failureKind === "model") resetsAtMs = Date.now() + OPENAI_ELIGIBILITY_RECHECK_MS;
    let lockModel = controlLockKey(model, requestControls);
    let claudeQuota = null;
    if (failureKind === "model") lockModel = model;
    if (provider === "openai" && [401, 403].includes(result.status)) lockModel = null;
    if (provider === "claude" && result.status === 429) {
      const quota = await checkClaudeQuota({ ...credentials, accessToken: refreshedCredentials.accessToken }, model, subscriptionRoute);
      if (quota) {
        claudeQuota = quota;
        resetsAtMs = Math.max(resetsAtMs || 0, quota.resetsAtMs);
        if (quota.accountWide) lockModel = null;
      } else if (claudeError?.requestScoped) {
        // Preserve Studio's short model cooldown for an explicit subscription
        // rate limit, never an account-wide lock without quota evidence.
        if (!subscriptionRoute || !/rate limit reached/i.test(result.error)) return result.response;
      }
    }
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, lockModel, resetsAtMs, claudeQuota)).shouldFallback;

    if (shouldFallback) {
      if (subscriptionRoute) await result.response.body?.cancel();
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers, provider);
      continue;
    }

    return result.response;
  }
}

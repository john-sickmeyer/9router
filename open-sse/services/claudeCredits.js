import { setTimeout as delay } from "node:timers/promises";
import { ANTHROPIC_MODELS_URL, ANTHROPIC_MESSAGES_URL, CLAUDE_AGENT_SDK_UA, CREDIT_PROBE, FABLE_MODEL_ID, FABLE_POOL_WAIT_MS } from "../config/claudeCredits.js";
import { ANTHROPIC_API_VERSION } from "../providers/shared.js";
import { splitControlModel } from "./studioControls.js";
import { detectClientTool } from "../utils/clientDetector.js";
import { parseUpstreamError, errorResponse, unavailableResponse } from "../utils/error.js";
import { formatRetryAfter } from "./accountFallback.js";

function listModels(headers, signal, fetcher, limit, afterId) {
  const url = new URL(ANTHROPIC_MODELS_URL);
  url.searchParams.set("limit", limit);
  if (afterId) url.searchParams.set("after_id", afterId);
  return fetcher(url.toString(), { method: "GET", headers, redirect: "error", signal });
}

export async function validateAnthropicKey(key, fetcher = fetch) {
  try {
    const headers = { "x-api-key": key, "anthropic-version": ANTHROPIC_API_VERSION };
    const response = await listModels(headers, AbortSignal.timeout(10000), fetcher, 1);
    if (!response.ok) return { valid: false, error: `Anthropic model discovery returned HTTP ${response.status}.` };
    if (!Array.isArray((await response.json()).data)) return { valid: false, error: "Unexpected Anthropic model list." };
    return { valid: true, error: null };
  } catch {
    return { valid: false, error: "Could not retrieve the Anthropic model list." };
  }
}

async function readProbeError(response) {
  const { message, upstreamError, resetsAtMs } = await parseUpstreamError(response);
  const reason = claudeCreditFailure({ status: response.status, upstreamError, error: message });
  return { error: { ...upstreamError, message }, reason, resetsAtMs };
}

async function discoverProbeModels(headers, signal, fetcher) {
  const models = new Map();
  const cursors = new Set();
  let afterId;
  do {
    const response = await listModels(headers, signal, fetcher, CREDIT_PROBE.pageSize, afterId);
    if (!response.ok) {
      const { reason, resetsAtMs } = await readProbeError(response);
      return { models: [], status: response.status, reason: reason || "catalog", resetsAtMs };
    }
    const page = await response.json();
    if (!Array.isArray(page.data)) throw new Error("Invalid Anthropic model list");
    for (const model of page.data) {
      if (model?.lifecycle === "active" && CREDIT_PROBE.lines.includes(model.line) && typeof model.id === "string" && model.id) {
        models.set(model.id, model);
      }
    }
    if (!page.has_more) break;
    afterId = page.last_id;
    if (typeof afterId !== "string" || !afterId || cursors.has(afterId)) throw new Error("Invalid Anthropic model cursor");
    cursors.add(afterId);
  } while (!signal.aborted);
  signal.throwIfAborted();
  // Anthropic lists newest first. Keep that order within each official model line.
  return { models: CREDIT_PROBE.lines.flatMap(line => [...models.values()].filter(model => model.line === line)), status: 200 };
}

function probeControls(capabilities) {
  const types = capabilities?.thinking?.types;
  const low = capabilities?.effort?.low?.supported === true;
  const controls = low ? { output_config: { effort: "low" } } : {};
  if (types?.disabled?.supported) controls.thinking = { type: "disabled" };
  else if (low && types?.between_tools?.supported) controls.thinking = { type: "between_tools" };
  else if (capabilities?.thinking?.supported && !low && types?.adaptive?.supported) return null;
  return controls;
}

function modelRejected(status, error, model) {
  if (status === 404 || status === 410) return true;
  if (![400, 403, 422].includes(status)) return false;
  const message = typeof error?.message === "string" ? error.message.toLowerCase() : "";
  if (error?.type === "billing_error" || /credit balance|insufficient (?:funds|credits)|out of credits/.test(message)) return false;
  const namesModel = /\bmodel\b/.test(message) || message.includes(model.toLowerCase());
  if (namesModel && /not found|unknown model|not available|unavailable|unsupported|not supported|retir|deprecat|does not exist|access to|insufficient permission|permission to|not (?:authorized|allowed|enabled|permitted)/.test(message)) return true;
  return status !== 403 && /\b(thinking|effort|max_tokens)\b/.test(message)
    && /not support|unsupported|not allowed|invalid|must be|at least/.test(message);
}

// Listing the catalog does not exercise billing. Only a completed Messages
// request using the same key can restore Fable admission.
export async function probeClaudeCreditKey(apiKey, fetcher = fetch) {
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_API_VERSION };
  const signal = AbortSignal.timeout(CREDIT_PROBE.timeoutMs);
  let last = { ok: false, status: null, model: null, reason: "catalog" };
  try {
    const catalog = await discoverProbeModels(headers, signal, fetcher);
    if (catalog.status !== 200) return { ...last, status: catalog.status, reason: catalog.reason, resetsAtMs: catalog.resetsAtMs };
    last.reason = "no-suitable-model";
    for (const model of catalog.models) {
      const controls = probeControls(model.capabilities);
      if (!controls) continue;
      last = { ok: false, status: null, model: model.id, reason: "inference" };
      const response = await fetcher(ANTHROPIC_MESSAGES_URL, {
        method: "POST", redirect: "error", signal, headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model: model.id, max_tokens: CREDIT_PROBE.maxTokens, ...controls,
          stream: false, messages: [{ role: "user", content: "Reply OK." }] }),
      });
      last.status = response.status;
      if (!response.ok) {
        const { error, reason, resetsAtMs } = await readProbeError(response);
        if (!modelRejected(response.status, error, model.id)) return { ...last, reason: reason || last.reason, resetsAtMs };
        last.reason = "model-unavailable";
        continue;
      }
      const message = await response.json();
      const hasText = Array.isArray(message.content) && message.content.some(block => block?.type === "text" && block.text?.trim());
      // A model with required thinking can spend the entire tiny output budget
      // before emitting text. Its metered, token-capped completion still proves inference.
      const cappedOutput = message.stop_reason === "max_tokens" && Array.isArray(message.content)
        && Number.isInteger(message.usage?.output_tokens) && message.usage.output_tokens > 0
        && message.usage.output_tokens <= CREDIT_PROBE.maxTokens;
      const ok = message.type === "message" && message.role === "assistant" && message.model === model.id
        && ["end_turn", "max_tokens"].includes(message.stop_reason) && (hasText || cappedOutput);
      return { ...last, model: typeof message.model === "string" && message.model ? message.model : model.id,
        ok, reason: ok ? null : "incomplete-message", usage: message.usage };
    }
    return last;
  } catch {
    return last;
  }
}

export function isFableCreditModel(resolvedModel) {
  return FABLE_MODEL_ID.test(splitControlModel(resolvedModel).model);
}

export function canUseClaudeCredits(modelName, resolvedModel, headers, body) {
  if (!isFableCreditModel(resolvedModel)) return false;
  // Studio's canonical picker and cc/ aliases can use the pool. Explicit
  // claude/ remains the OAuth diagnostic. Preserve org-scoped conversation state.
  if (!(modelName.startsWith("claude-") || modelName.startsWith("cc/"))) return false;
  if (detectClientTool(headers, body) === "claude" && !CLAUDE_AGENT_SDK_UA.test(headers["user-agent"] || "")) return false;
  if (body.container || body.previous_response_id || body.conversation) return false;
  const hasFile = value => value && typeof value === "object" &&
    (typeof value.file_id === "string" || Object.values(value).some(hasFile));
  return !hasFile(body.messages || body.input);
}

export function claudeCreditFailure(result) {
  if (result.fallbackSafe === false || !result.upstreamError) return null;
  const { status, error, upstreamError } = result;
  if ([400, 402, 403].includes(status) && (upstreamError.type === "billing_error" ||
      /credit balance (?:is )?too low|insufficient (?:prepaid )?credits|out of (?:api )?credits/i.test(error))) return "balance";
  if ([401, 403].includes(status)) return "credentials";
  if (status === 404 && upstreamError.type === "not_found_error") return "model";
  if ([429, 503, 529].includes(status)) return "capacity";
  return null;
}

export async function routeClaudeCredits(run, signal) {
  const route = { policy: "claude-api-first", requestId: crypto.randomUUID() };
  const deadline = Date.now() + FABLE_POOL_WAIT_MS;
  for (;;) {
    if (signal?.aborted) return errorResponse(499, "Request aborted");
    const api = { ...route };
    const apiResponse = await run("anthropic", api);
    if (apiResponse.ok) {
      apiResponse.headers.set("x-9router-serving-provider", "anthropic");
      apiResponse.headers.set("x-9router-route-policy", route.policy);
      return apiResponse;
    }
    if (!api.canFallback) return apiResponse;
    await apiResponse.body?.cancel();

    const subscription = { ...route, fallbackReason: api.reason || "api-capacity-unavailable" };
    const response = await run("claude", subscription);
    const retryAt = Math.min(api.retryAt || Infinity, subscription.retryAt || Infinity);
    if (response.ok || !subscription.exhausted || !Number.isFinite(retryAt)) {
      response.headers.set("x-9router-serving-provider", "claude");
      response.headers.set("x-9router-route-policy", route.policy);
      response.headers.set("x-9router-fallback-reason", subscription.fallbackReason);
      return response;
    }
    await response.body?.cancel();
    const now = Date.now();
    if (now >= deadline || retryAt > deadline) {
      return unavailableResponse(429, "No linked Anthropic API key or Claude subscription can serve this Fable request yet.",
        retryAt, formatRetryAfter(retryAt), { "x-9router-route-policy": route.policy, "x-9router-request-id": route.requestId });
    }
    // After both pools refuse a turn, distribute the waiters over their own
    // funded keys. An earlier subscription or the overall deadline still wins.
    const wakeAt = api.sessionRetryAt > now && api.sessionRetryAt <= deadline
      ? Math.min(api.sessionRetryAt, subscription.retryAt || Infinity) : retryAt;
    try {
      // A timer callback can arrive before this wall-clock reset timestamp.
      do {
        await delay(Math.max(1, wakeAt - Date.now()), undefined, { signal });
      } while (Date.now() < wakeAt);
    } catch (error) {
      if (signal?.aborted) return errorResponse(499, "Request aborted");
      throw error;
    }
  }
}

import { ANTHROPIC_MODELS_URL, ANTHROPIC_MESSAGES_URL, CLAUDE_AGENT_SDK_UA, CREDIT_PROBE, FABLE_MODEL_ID } from "../config/claudeCredits.js";
import { ANTHROPIC_API_VERSION } from "../providers/shared.js";
import { splitControlModel } from "./studioControls.js";
import { detectClientTool } from "../utils/clientDetector.js";

export async function validateAnthropicKey(key, fetcher = fetch) {
  try {
    const response = await fetcher(ANTHROPIC_MODELS_URL, {
      headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_API_VERSION },
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { valid: false, error: `Anthropic model discovery returned HTTP ${response.status}.` };
    if (!Array.isArray((await response.json()).data)) return { valid: false, error: "Unexpected Anthropic model list." };
    return { valid: true, error: null };
  } catch {
    return { valid: false, error: "Could not retrieve the Anthropic model list." };
  }
}

// Model discovery succeeds even when an organization has run out of credit.
// Keep this internal health request pinned to the key that failed.
export async function probeClaudeCreditKey(apiKey, fetcher = fetch) {
  try {
    const response = await fetcher(ANTHROPIC_MESSAGES_URL, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(CREDIT_PROBE.timeoutMs),
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_API_VERSION },
      body: JSON.stringify({ model: CREDIT_PROBE.model, max_tokens: CREDIT_PROBE.maxTokens,
        thinking: { type: "disabled" }, stream: false, messages: [{ role: "user", content: "Reply OK." }] }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, status: response.status };
    }
    const message = await response.json();
    const ok = message.type === "message" && message.role === "assistant" && message.model === CREDIT_PROBE.model
      && ["end_turn", "max_tokens"].includes(message.stop_reason)
      && message.content?.some(block => block.type === "text" && block.text?.trim());
    return { ok: Boolean(ok), status: response.status, usage: message.usage };
  } catch {
    return { ok: false, status: null };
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

export async function routeClaudeCredits(run, onFallback) {
  const outcome = { policy: "claude-api-first", requestId: crypto.randomUUID() };
  const api = await run("anthropic", outcome);
  if (!api.ok && !outcome.canFallback) return api;
  let response = api;
  let provider = "anthropic";
  if (!api.ok) {
    await api.body?.cancel();
    try { await onFallback?.(outcome); }
    catch { console.warn("[Studio] Could not update Claude API capacity before OAuth fallback"); }
    provider = "claude";
    outcome.fallbackReason = outcome.reason || "api-capacity-unavailable";
    response = await run(provider, outcome);
    response.headers.set("x-9router-fallback-reason", outcome.fallbackReason);
  }
  response.headers.set("x-9router-serving-provider", provider);
  response.headers.set("x-9router-route-policy", outcome.policy);
  return response;
}

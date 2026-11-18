import { errorResponse } from "open-sse/utils/error.js";
import { resolveControls } from "open-sse/services/studioControls.js";
import { pooledConversationError, normalizePublicResponses } from "open-sse/services/openaiPlatform.js";
import { OPENAI_POOL_MODELS } from "open-sse/config/openaiPlatform.js";

// Only uncommitted HTTP failures reach the next stage. An accepted stream is
// returned immediately; later failures never replay model output or tool calls.
export async function routeOpenaiPool({ body, model, requested, providerThinking, run }) {
  const continuityError = pooledConversationError(body);
  if (continuityError) return errorResponse(400, continuityError);
  let controls;
  try {
    controls = resolveControls("openai", model, body, requested, providerThinking);
  } catch (error) { return errorResponse(400, error.message); }
  if (!controls || !OPENAI_POOL_MODELS.includes(controls.model)) return errorResponse(400, "Unsupported shared OpenAI model or controls");
  const tier = controls?.tier || "default";
  const effort = controls?.effort || null;
  const requestBody = { ...structuredClone(body), store: false, service_tier: tier };
  if (effort) requestBody.reasoning = { ...requestBody.reasoning, effort };
  let apiCompatible = true;
  try { normalizePublicResponses(requestBody); } catch { apiCompatible = false; }
  let last;
  const requestId = crypto.randomUUID();
  let fallbackReason = apiCompatible ? null : "conversation-requires-codex";
  // Grant credits first, then Codex subscriptions, then API accounts the operator
  // marked for paid usage. For Ultrafast, Codex accounts measured slow come last
  // instead of the request being refused.
  const ultrafast = tier === "ultrafast";
  const codex = ultrafast ? { provider: "codex", name: "codex", speedStage: "ready" } : { provider: "codex", name: "codex" };
  const stages = [
    ...(apiCompatible ? [{ provider: "openai", name: "api-credits", creditStage: "funded" }] : []),
    codex,
    ...(apiCompatible ? [{ provider: "openai", name: "api-paid-usage", creditStage: "overage" }] : []),
    ...(ultrafast ? [{ provider: "codex", name: "codex-slow-ultrafast", speedStage: "slow" }] : []),
  ];
  for (const [index, stage] of stages.entries()) {
    const outcome = { requestId, fallbackReason, stage };
    const response = await run(stage.provider, requestBody, outcome, controls.model);
    if (response.ok) {
      response.headers.set("x-9router-route-policy", "openai-api-first");
      response.headers.set("x-9router-serving-provider", stage.provider);
      response.headers.set("x-9router-route-stage", stage.name);
      if (index > 0 || fallbackReason) response.headers.set("x-9router-fallback-reason", fallbackReason || "api-unavailable");
      await last?.body?.cancel();
      return response;
    }
    // A stage with no candidate keeps the more informative earlier failure.
    if (outcome.empty && last) await response.body?.cancel();
    else { await last?.body?.cancel(); last = response; }
    if (!outcome.canFallback) return last;
    fallbackReason = outcome.reason || fallbackReason || "api-unavailable";
  }
  return last || errorResponse(503, "No compatible OpenAI route available");
}

import { API_PROBE_TIMEOUT_MS } from "../config/apiAvailability.js";
import { OPENAI_MODELS_URL, OPENAI_RESPONSES_URL, OPENAI_PROBE, OPENAI_PROBE_MODELS } from "../config/openaiPlatform.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { parseUpstreamError } from "../utils/error.js";
import { classifyOpenaiFailure } from "./openaiPlatform.js";

export function openaiProbeCandidates(catalog) {
  const candidates = new Map();
  for (const { id } of catalog || []) {
    const match = typeof id === "string" && id.match(OPENAI_PROBE_MODELS);
    if (match && !candidates.has(id)) candidates.set(id, { id, family: match[1] || match[2], dated: Boolean(match[3]) });
  }
  return [...candidates.values()].sort((a, b) => Number(a.dated) - Number(b.dated)
    || OPENAI_PROBE.families.indexOf(a.family) - OPENAI_PROBE.families.indexOf(b.family)
    || b.id.localeCompare(a.id, "en", { numeric: true })).map(c => c.id);
}

async function failure(response, model) {
  const { upstreamError, resetsAtMs } = await parseUpstreamError(response);
  const { code, type, param } = upstreamError || {};
  let reason = classifyOpenaiFailure(response.status, code, type, param);
  if (model && ([404, 410].includes(response.status) || ([400, 422].includes(response.status)
      && ["reasoning", "reasoning.effort", "max_output_tokens"].includes(param)))) reason = "model";
  return { ok: false, model, status: response.status, code, reason: reason || "request", resetsAtMs };
}

export async function probeOpenaiKey(apiKey, fetcher = fetch) {
  const options = { headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    redirect: "error", signal: AbortSignal.timeout(API_PROBE_TIMEOUT_MS) };
  let last = { ok: false, status: null, reason: "transport", model: null };
  try {
    const listing = await fetcher(OPENAI_MODELS_URL, options);
    if (!listing.ok) return await failure(listing, null);
    const { data } = await listing.json();
    if (!Array.isArray(data)) return { ...last, reason: "catalog" };
    const models = openaiProbeCandidates(data);
    last = { ...last, reason: "model" };
    for (const model of models.slice(0, OPENAI_PROBE.maxAttempts)) {
      const levels = getThinkingLevels("openai", model) || [];
      const gptGeneration = /^gpt-(\d+)/.exec(model);
      const reasoningFamily = /^o\d+-/.test(model) || Number(gptGeneration?.[1]) >= 5;
      const effort = levels.includes("low") || reasoningFamily ? "low" : null;
      const body = { model, input: "Reply OK.", max_output_tokens: OPENAI_PROBE.outputTokens,
        store: false, stream: false, service_tier: "default", ...(effort && { reasoning: { effort } }) };
      const response = await fetcher(OPENAI_RESPONSES_URL, { ...options, method: "POST", body: JSON.stringify(body) });
      if (!response.ok) {
        last = await failure(response, model);
        if (last.reason === "model") continue;
        return last;
      }
      const reply = await response.json();
      if (reply.error) {
        const { code, type, param } = reply.error;
        const reason = classifyOpenaiFailure(400, code, type, param);
        last = { ok: false, status: response.status, reason: reason || "request", code, model };
        if (reason === "model") continue;
        return last;
      }
      const reportedModel = reply.model;
      const sameModel = typeof reportedModel === "string" && (reportedModel === model || reportedModel.startsWith(model + "-"));
      const hasText = reply.output?.some(item => item.type === "message" && item.content?.some(part => part.type === "output_text" && part.text?.trim()));
      const capped = reply.status === "incomplete" && reply.incomplete_details?.reason === "max_output_tokens"
        && Number.isInteger(reply.usage?.output_tokens) && reply.usage.output_tokens > 0 && reply.usage.output_tokens <= OPENAI_PROBE.outputTokens;
      const ok = reply.object === "response" && sameModel && ((reply.status === "completed" && hasText) || capped);
      return { ok, model: sameModel ? reportedModel : model, status: response.status, reason: ok ? null : "incomplete-response",
        usage: sameModel ? reply.usage : null };
    }
    return last;
  } catch {
    return { ok: false, status: null, reason: "transport", model: last.model };
  }
}

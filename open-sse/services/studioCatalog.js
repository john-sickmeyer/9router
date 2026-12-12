import { LOCAL_LLM_ROUTE, LOCAL_LLM_CONTEXT, LOCAL_LLM_CAPABILITIES, LOCAL_LLM_EFFORTS } from "../config/localLlm.js";
import { STUDIO_VISIBLE_MODELS, pickerSpeeds, ASTRA_MODEL, SPEEDS, SPEED_NAMES, CLAUDE_FAST_MODELS, getClaudeExtraUsageAccounts, claudeFastEnabled, isStudioCuratedCatalogEnabled } from "../config/studioControls.js";
import { effortLevels } from "./studioControls.js";
import { isOpenaiPoolEnabled, OPENAI_POOL_CONTEXT, OPENAI_POOL_PROVIDER } from "../config/openaiPlatform.js";
import { MOONSHOT_K3_EFFORTS, MOONSHOT_K3_CONTEXT } from "../config/moonshot.js";
import { LITHOS_KIMI_CAPABILITIES, LITHOS_KIMI_EFFORTS } from "../config/lithosai.js";

export function publicLlmCatalog(models, headers, settings) {
  return isStudioCuratedCatalogEnabled()
    ? studioModelCatalog(models, { anthropic: Boolean(headers?.get("anthropic-version")), claudeFast: claudeFastEnabled(getClaudeExtraUsageAccounts(settings)) })
    : models;
}

// Keep the curated Codex families, with explicit speed-only choices. Effort stays
// independent, so the picker never grows into every speed/effort permutation.
export function studioModelCatalog(models, { anthropic = false, claudeFast = false } = {}) {
  const available = new Map(models.map(model => [model.id, model]));
  const catalog = STUDIO_VISIBLE_MODELS.flatMap(({ id, name, provider }) => {
    if (anthropic && provider !== "claude") return [];
    const pooled = provider === "codex" && isOpenaiPoolEnabled();
    const base = id.slice(id.indexOf("/") + 1);
    const source = available.get(id) || (provider === "vertex" ? available.get(`vertex/${base}`) : null) || (pooled ? available.get(`openai/${base}`) : null);
    if (!source) return [];
    const entry = { ...source, name, display_name: name };
    if (provider === "vertex") entry.id = id;
    if (provider === "lithosai") {
      return [{ ...entry, context_length: LITHOS_KIMI_CAPABILITIES.contextWindow,
        capabilities: { ...entry.capabilities, ...LITHOS_KIMI_CAPABILITIES,
          effort: { supported: true, ...Object.fromEntries(LITHOS_KIMI_EFFORTS.map(level => [level, { supported: true }])) } } }];
    }
    if (provider === "moonshot") {
      return [{ ...entry, context_length: MOONSHOT_K3_CONTEXT,
        capabilities: { ...entry.capabilities, reasoning: true, tools: true, vision: true,
          effort: { supported: true, ...Object.fromEntries(MOONSHOT_K3_EFFORTS.map(level => [level, { supported: true }])) } } }];
    }
    if (provider === "codex") {
      return pickerSpeeds(base).map(speed => {
        const label = speed === "standard" ? name : `${name} ${SPEED_NAMES[SPEEDS[speed]]}`;
        return { ...entry, id: `${pooled ? base : id}@${speed}`, name: label, display_name: label,
          studio_controls: { speed, effort: null, base_model: pooled ? base : id,
            ...(base === ASTRA_MODEL ? { persistent: true } : {}) },
          ...(pooled ? { context_length: OPENAI_POOL_CONTEXT, owned_by: OPENAI_POOL_PROVIDER } : {}) };
      });
    }
    // Claude's runtime reports canonical IDs. Matching them avoids a second
    // selected-model row beside the gateway-prefixed spelling in Happier.
    if (anthropic) entry.id = id.slice(id.indexOf("/") + 1);
    if (provider === "claude") {
      const levels = effortLevels(provider, id.slice(id.indexOf("/") + 1));
      entry.type = "model";
      entry.capabilities = {
        ...source.capabilities,
        effort: { supported: true, ...Object.fromEntries(levels.map(level => [level, { supported: true }])) },
      };
      if (source.context_length) entry.max_input_tokens = source.context_length;
      if (source.max_completion_tokens) entry.max_tokens = source.max_completion_tokens;
      if (claudeFast && CLAUDE_FAST_MODELS.has(base)) {
        return [entry, { ...entry, id: entry.id + "@fast", name: name + " Fast", display_name: name + " Fast",
          studio_controls: { speed: "fast", effort: null, base_model: entry.id } }];
      }
    }
    return [entry];
  });
  const local = available.get(LOCAL_LLM_ROUTE);
  if (!anthropic && local) catalog.push({ ...local, name: 'Deepseek', display_name: 'Deepseek',
    context_length: LOCAL_LLM_CONTEXT, capabilities: { ...LOCAL_LLM_CAPABILITIES,
      effort: { supported: true, ...Object.fromEntries(LOCAL_LLM_EFFORTS.map(level => [level, { supported: true }])) } } });
  return catalog;
}

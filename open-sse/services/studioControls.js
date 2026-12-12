import { ASTRA_MODEL, CONTROL_PROVIDERS, SPEEDS, CODEX_EFFORTS, CLAUDE_EFFORTS, CLAUDE_FAST_MODELS, claudeFastEnabled, CAPABILITY_TTL_MS, CODEX_RUNTIME_ONLY_EFFORTS, CODEX_RUNTIME_EFFORT_ERROR } from "../config/studioControls.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { OPENAI_POOL_MODELS } from "../config/openaiPlatform.js";

export class ControlError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// A model alias works even in clients with no independent speed selector.
export function splitControlModel(value) {
  let model = String(value || "");
  let effort = null;
  const suffix = model.match(/\(([^()]+)\)\s*$/);
  if (suffix) { effort = suffix[1].trim().toLowerCase(); model = model.slice(0, suffix.index); }
  const speed = model.match(/@([a-z]+)$/i);
  if (speed) model = model.slice(0, speed.index);
  return { model, effort, speed: speed?.[1]?.toLowerCase() || null };
}

function choose(values, label) {
  const specified = values.filter(v => v !== undefined && v !== null);
  if (specified.some(v => typeof v !== "string" || !v.trim())) throw new ControlError(`Invalid ${label}`);
  const unique = [...new Set(specified.map(v => v.toLowerCase()))];
  if (unique.length > 1) throw new ControlError(`Conflicting ${label}: ${unique.join(", ")}. Use one value in the model alias and request body.`);
  return unique[0] || null;
}

export function effortLevels(provider, model) {
  const levels = (provider === "codex" ? CODEX_EFFORTS[model] : CLAUDE_EFFORTS[model]) || getThinkingLevels(provider, model) || [];
  return provider === "codex" ? levels.filter(e => !CODEX_RUNTIME_ONLY_EFFORTS.has(e)) : levels;
}

export function resolveControls(provider, model, body, requested = {}, providerThinking = null, fastAccounts = []) {
  if (!CONTROL_PROVIDERS.has(provider)) return null;
  const parsed = splitControlModel(model);
  const base = parsed.model;
  const isCodex = provider === "codex" || provider === "openai";
  const speedInputs = [requested.speed, parsed.speed, isCodex ? body.service_tier : body.speed].filter(v => v != null);
  const tier = choose(speedInputs.map(v => {
    if (typeof v !== "string" || !Object.hasOwn(SPEEDS, v.toLowerCase())) throw new ControlError(`Unsupported speed: ${String(v)}`);
    return SPEEDS[v.toLowerCase()];
  }), "speed");
  if (isCodex && tier === "ultrafast" && base === ASTRA_MODEL) {
    throw new ControlError("GPT-6.3 Astra supports Standard and Fast only");
  }
  if (provider === "openai" && tier === "ultrafast" && !OPENAI_POOL_MODELS.includes(base)) {
    throw new ControlError(`Ultrafast has not been verified for ${base}`);
  }
  const claudeFast = !isCodex && tier === "priority";
  if (claudeFast && (!claudeFastEnabled(fastAccounts) || provider !== "claude")) {
    throw new ControlError("Claude Fast spends extra-usage credits and requires a selected Claude OAuth connection. Select accounts in Studio controls.",
      provider === "claude" && CLAUDE_FAST_MODELS.has(base) ? 503 : 400);
  }
  if (!isCodex && tier && tier !== "default" && (tier !== "priority" || !CLAUDE_FAST_MODELS.has(base))) {
    throw new ControlError(`Fast mode is not supported for ${base}`);
  }
  let effort = choose([requested.effort, parsed.effort, body.reasoning?.effort, body.reasoning_effort, body.output_config?.effort], "effort");
  // Legacy auto/budget suffixes still use the upstream thinking implementation.
  if (effort === "auto" || /^\d+$/.test(effort || "")) {
    if (tier) throw new ControlError("Use an explicit effort level with a speed alias");
    return null;
  }
  // Codex owns Persistent turns. The CLI serializes that runtime setting
  // as "disabled", not a fixed inference level. Keep it off other models.
  if (isCodex && base === ASTRA_MODEL && ["persistent", "disabled"].includes(effort)) {
    if (body.reasoning?.experimental?.persistent) throw new ControlError("Choose one Persistent interface");
    return { provider, model: base, tier, effort: "disabled", persistent: true };
  }
  if (isCodex && body.reasoning?.experimental?.persistent) {
    if (base !== ASTRA_MODEL || effort) throw new ControlError("Persistent requires Astra without a fixed effort");
    return { provider, model: base, tier, effort: null, persistentApi: body.reasoning.experimental.persistent };
  }
  if (!effort && providerThinking?.mode && !["auto", "on", "off"].includes(providerThinking.mode)) effort = providerThinking.mode;
  if (isCodex && CODEX_RUNTIME_ONLY_EFFORTS.has(effort)) throw new ControlError(CODEX_RUNTIME_EFFORT_ERROR);
  const levels = effortLevels(provider, base);
  if (effort && !levels.includes(effort)) throw new ControlError(`Unsupported effort '${effort}' for ${base}. Supported: ${levels.join(", ") || "none"}`);
  return { provider, model: base, tier, effort, ...(claudeFast ? { claudeFastAccounts: fastAccounts,
    ...(requested.speed || parsed.speed ? { pickerModel: base + "@fast" } : {}) } : {}) };
}

export function applyControls(body, controls) {
  if (!controls) return body;
  if (controls.provider === "codex" || controls.provider === "openai") {
    const responses = controls.provider === "codex" || Object.hasOwn(body, "input");
    if (controls.persistentApi) {
      body.reasoning = { ...body.reasoning, experimental: { ...body.reasoning?.experimental, persistent: controls.persistentApi } };
      delete body.reasoning.effort;
      const lite = Array.isArray(body.input) && body.input.find(item => item?.type === "additional_tools");
      const host = lite || body;
      host.tools ??= [];
      if (!host.tools.some(tool => tool?.type === "clock")) host.tools.push({type:"clock"});
    }
    if (controls.effort) {
      if (responses) body.reasoning = { ...body.reasoning, effort: controls.effort };
      else body.reasoning_effort = controls.effort;
    }
    if (responses) delete body.reasoning_effort;
    if (controls.provider === "codex" && controls.tier === "default") delete body.service_tier;
    else if (controls.tier) body.service_tier = controls.tier;
  } else {
    if (controls.effort) body.output_config = { ...body.output_config, effort: controls.effort };
    delete body.reasoning_effort;
    if (controls.tier) body.speed = controls.tier === "priority" ? "fast" : "standard";
  }
  return body;
}

export function assertOutboundControls(body, controls) {
  if (!controls) return;
  const isCodex = controls.provider === "codex" || controls.provider === "openai";
  const tier = isCodex ? body.service_tier || "default" : SPEEDS[body.speed || "standard"];
  const effort = isCodex ? body.reasoning?.effort || body.reasoning_effort : body.output_config?.effort;
  if (controls.persistentApi && (effort || !body.reasoning?.experimental?.persistent ||
      ![...(body.tools || []), ...(Array.isArray(body.input) ? body.input.flatMap(i => i?.tools || []) : [])].some(t => t?.type === "clock"))) {
    throw new ControlError("Outbound Persistent configuration changed");
  }
  if (controls.tier && tier !== controls.tier) throw new ControlError("Outbound speed differs from the requested speed");
  if (controls.effort && effort !== controls.effort) throw new ControlError("Outbound effort differs from the requested effort");
}

export function controlLockKey(model, controls) {
  return controls?.tier && controls.tier !== "default" ? `${model}@${controls.tier}` : model;
}

export function connectionSupportsControls(connection, controls, now = Date.now()) {
  if (controls?.provider === "claude" && controls.tier === "priority") {
    return connection.provider === "claude" && connection.authType === "oauth" && connection.isActive !== false
      && controls.claudeFastAccounts?.some(a => a.connectionId === connection.id);
  }
  // Studio Codex accounts share all speeds; only API model visibility is account-specific.
  if (controls?.provider !== "openai") return true;
  const catalog = connection.providerSpecificData?.studioCapabilities;
  const caps = catalog?.models?.[controls.model];
  return Boolean(caps && Number.isFinite(Date.parse(catalog.checkedAt))
    && now - Date.parse(catalog.checkedAt) < CAPABILITY_TTL_MS
    && (controls.persistent || !controls.effort || caps.efforts?.includes(controls.effort)));
}

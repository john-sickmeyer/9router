// Studio fork: explicit controls, separate from the generated provider registry.
// Model-level speed/effort controls shared by all Studio Codex accounts.
import { STUDIO_GEMINI_MODELS } from "./studioGemini.js";
import { STUDIO_KIMI_MODELS } from "./moonshot.js";
import { LITHOS_KIMI_MODEL, LITHOS_KIMI_ROUTE } from "./lithosai.js";
export const STUDIO_CONTROL_VERSION = 1;
export const CAPABILITY_TTL_MS = 6 * 60 * 60 * 1000;
export const CODEX_CATALOG_VERSION = "0.177.3";
export const CODEX_ROUTING_HINT_HEADER = "x-codex-routing-hint";
export const CODEX_TURN_STATE_HEADER = "x-codex-turn-state";
export const CODEX_UNCONFIRMED_SPEED_WARNING = "Codex did not confirm the served speed. Its ChatGPT endpoint can report default even when acceleration is observed; this is not proof of a downgrade or the billed tier.";
export const CODEX_RUNTIME_ONLY_EFFORTS = new Set(["ultra"]);
export const CODEX_RUNTIME_EFFORT_ERROR = "Unsupported effort 'ultra' on the inference API. Ultra is a Codex runtime orchestration mode; select it in a compatible native client. For a router model alias, choose an API effort such as max. Ultrafast speed is supported separately.";
export const CONTROL_PROVIDERS = new Set(["codex", "openai", "claude", "anthropic"]);
export const SPEEDS = { standard: "default", default: "default", auto: "default", fast: "priority", priority: "priority", ultrafast: "ultrafast" };
export const CODEX_EFFORTS = {
  "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.2-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6-sol": ["low", "medium", "high", "xhigh", "max"],
  "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
};
export const CLAUDE_FAST_MODELS = new Set(["claude-opus-5-5", "claude-fable-5-2"]);
export const STANDARD_FABLE_MODEL = "claude-fable-5-2";
export const STANDARD_FABLE_EXTRA_LOCK = STANDARD_FABLE_MODEL + "@standard-extra-usage";
export function standardFableExtraAccounts(settings, model) {
  const primary = settings?.studioClaudeFableStandardExtraUsageAccount;
  if (model !== STANDARD_FABLE_MODEL || !primary?.connectionId || !primary.accountUuid) return [];
  const backup = settings?.studioClaudeFableStandardExtraUsageBackup;
  return backup?.connectionId && backup.accountUuid && backup.connectionId !== primary.connectionId
    ? [primary, backup] : [primary];
}
// An explicit empty selection supersedes the legacy single-account binding.
export function getClaudeExtraUsageAccounts(settings) {
  const rows = Object.hasOwn(settings || {}, "studioClaudeExtraUsageAccounts")
    ? settings.studioClaudeExtraUsageAccounts : [settings?.studioClaudeFastAccount];
  if (!Array.isArray(rows)) return [];
  return rows.filter(a => typeof a?.connectionId === "string" && a.connectionId.trim()
    && typeof a.accountUuid === "string" && a.accountUuid.trim());
}
export const claudeFastEnabled = accounts => process.env.STUDIO_CLAUDE_FAST_ENABLED !== "0" && accounts.length > 0;
export const isStudioCuratedCatalogEnabled = () => process.env.STUDIO_CURATED_CATALOG === "1";
export const STUDIO_VISIBLE_MODELS = [
  { id: "cx/gpt-6.1-sol", provider: "codex", name: "GPT-6.1 Sol" },
  { id: "cx/gpt-6-astra", provider: "codex", name: "GPT-6 Astra" },
  { id: "cx/gpt-6.2-sol", provider: "codex", name: "GPT-6.2 Sol" },
  { id: "cx/gpt-6.2-astra", provider: "codex", name: "GPT-6.2 Astra" },
  { id: "cx/gpt-6.3-astra", provider: "codex", name: "GPT-6.3 Astra" },
  { id: "cc/claude-opus-5-5", provider: "claude", name: "Claude Opus 5.5" },
  { id: "cc/claude-fable-5-2", provider: "claude", name: "Claude Fable 5.2" },
  ...STUDIO_KIMI_MODELS,
  ...STUDIO_GEMINI_MODELS,
  { id: LITHOS_KIMI_ROUTE, provider: "lithosai", name: LITHOS_KIMI_MODEL.name },
];
// Speed-only picker variants: effort remains a native client control.
export const STUDIO_CODEX_PICKER_SPEEDS = ["standard", "fast", "ultrafast"];
export const STUDIO_CODEX_SPEED_OVERRIDES = {"gpt-6.3-astra":["standard","fast"]};
export const ASTRA_MODEL = "gpt-6.3-astra";
export const pickerSpeeds = model => Object.hasOwn(STUDIO_CODEX_SPEED_OVERRIDES, model)
  ? STUDIO_CODEX_SPEED_OVERRIDES[model] : STUDIO_CODEX_PICKER_SPEEDS;
export const STUDIO_MODEL_ALIASES = {
  "claude-fable-5-1": "cc/claude-fable-5-1",
  ...Object.fromEntries([...CLAUDE_FAST_MODELS].map(model => [model + "@fast", "cc/" + model + "@fast"])),
  ...Object.fromEntries(
    STUDIO_VISIBLE_MODELS.map(({ id }) => [id.slice(id.indexOf("/") + 1), id])
  ),
};
export const CLAUDE_EFFORTS = {
  "claude-opus-5-5": ["low", "medium", "high", "xhigh", "max"],
  "claude-opus-5": ["low", "medium", "high", "xhigh", "max"],
  "claude-opus-4-8": ["low", "medium", "high", "xhigh", "max"],
  "claude-fable-5-2": ["low", "medium", "high", "xhigh", "max"],
  "claude-fable-5-1": ["low", "medium", "high", "xhigh", "max"],
  "claude-fable-5": ["low", "medium", "high", "xhigh"],
  "claude-sonnet-5-5": ["low", "medium", "high", "xhigh", "max"],
  "claude-sonnet-5": ["low", "medium", "high", "xhigh"],
};
export const SPEED_NAMES = { default: "Standard", priority: "Fast", ultrafast: "Ultrafast" };
export const MAX_CONTROL_FRAME_BYTES = 4 * 1024 * 1024;
export const CONTROL_EVENTS = {
  completed: "response.completed", done: "response.done", failed: "response.failed",
  incomplete: "response.incomplete", error: "error", messageStart: "message_start",
  messageDelta: "message_delta", messageStop: "message_stop",
};

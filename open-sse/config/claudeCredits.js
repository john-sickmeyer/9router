import { API_RECOVERY_INTERVAL_MS, API_SESSION_ATTEMPT_MS, API_RECOVERY_TICK_MS, API_PROBE_LEASE_MS, API_PROBE_TIMEOUT_MS } from "./apiAvailability.js";
export const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models";
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const CREDIT_RECHECK_MS = API_RECOVERY_INTERVAL_MS;
export const LEGACY_CREDIT_RECHECK_MS = 6 * 60 * 60 * 1000;
// Keep the original request open across short input-token rate-limit windows.
export const FABLE_POOL_WAIT_MS = API_SESSION_ATTEMPT_MS;
export const FABLE_CAPACITY_TRIAL_MS = 3_000;
export const CREDIT_PROBE = Object.freeze({
  lines: Object.freeze(["haiku", "sonnet"]), pageSize: 100,
  maxTokens: 8, timeoutMs: API_PROBE_TIMEOUT_MS, leaseMs: API_PROBE_LEASE_MS, tickMs: API_RECOVERY_TICK_MS,
});

// Match canonical Fable version IDs, including dated versions.
export const FABLE_MODEL_ID = /^claude-fable-\d+(?:[.-]\d+)*(?:-latest)?$/;
// The official TypeScript and Python Agent SDKs identify their runtime in the CLI user agent.
export const CLAUDE_AGENT_SDK_UA = /^claude-cli\/[^\s]+\s+\([^,()]+,\s*sdk-(?:ts|py)(?:[,)]|\s+[,)]|$)/i;

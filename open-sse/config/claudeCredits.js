export const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models";
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const CREDIT_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
export const LEGACY_CREDIT_RECHECK_MS = 6 * 60 * 60 * 1000;
// Keep the original request open across short input-token rate-limit windows.
export const FABLE_POOL_WAIT_MS = 120_000;
export const FABLE_CAPACITY_TRIAL_MS = 3_000;
export const CREDIT_PROBE = Object.freeze({
  lines: Object.freeze(["haiku", "sonnet"]), pageSize: 100,
  maxTokens: 8, timeoutMs: 25_000, leaseMs: 120_000, tickMs: 60_000,
});

// Match canonical Fable version IDs, including dated versions.
export const FABLE_MODEL_ID = /^claude-fable-\d+(?:[.-]\d+)*(?:-latest)?$/;
// The official TypeScript and Python Agent SDKs identify their runtime in the CLI user agent.
export const CLAUDE_AGENT_SDK_UA = /^claude-cli\/[^\s]+\s+\([^,()]+,\s*sdk-(?:ts|py)(?:[,)]|\s+[,)]|$)/i;

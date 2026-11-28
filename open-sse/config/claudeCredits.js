export const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1";
export const CREDIT_RECHECK_MS = 6 * 60 * 60 * 1000;

// Match canonical Fable version IDs, including dated versions.
export const FABLE_MODEL_ID = /^claude-fable-\d+(?:[.-]\d+)*(?:-latest)?$/;
// The official TypeScript and Python Agent SDKs identify their runtime in the CLI user agent.
export const CLAUDE_AGENT_SDK_UA = /^claude-cli\/[^\s]+\s+\([^,()]+,\s*sdk-(?:ts|py)(?:[,)]|\s+[,)]|$)/i;

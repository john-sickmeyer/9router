import { ClaudeAdmissionError } from "./claudeRouting.js";
import { createHash } from "node:crypto";
import { QUOTA_LOOKUP_TIMEOUT_MS } from "../config/errorConfig.js";
import { CLAUDE_FAST_MODELS, STANDARD_FABLE_MODEL } from "../config/studioControls.js";
import { ANTHROPIC_API_VERSION } from "../providers/shared.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { U } from "./usage/shared.js";

// One verified token per enrolled connection. Token rotation requires a fresh identity check.
const verifiedIdentities = new Map();

export async function readClaudeOAuthAccount(token, proxyOptions, signal) {
  if (!token) return null;
  const timeout = AbortSignal.timeout(QUOTA_LOOKUP_TIMEOUT_MS);
  const response = await proxyAwareFetch(U("claude").profileUrl, {
    method: "GET", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Authorization: "Bearer " + token, "anthropic-version": ANTHROPIC_API_VERSION,
      "anthropic-beta": "oauth-2025-04-20" },
  }, proxyOptions);
  if (!response.ok) { await response.body?.cancel(); return null; }
  return (await response.json())?.account || null;
}

// Check the credential that will actually be sent. A reconnected or refreshed
// row can carry a new token, including during the executor's authentication retry.
export async function verifyClaudeFastIdentity(provider, body, credentials, headers, proxyOptions, signal) {
  const standard = credentials?.claudeStandardExtraUsageAccount;
  const account = standard || credentials?.studioControls?.claudeFastAccount;
  const outbound = new Headers(headers);
  const token = credentials?.accessToken;
  const allowedModel = standard ? body.model === STANDARD_FABLE_MODEL && (!body.speed || body.speed === "standard") : CLAUDE_FAST_MODELS.has(body.model);
  if (provider !== "claude" || !allowedModel || !account?.accountUuid
    || !account.connectionId || credentials.connectionId !== account.connectionId || !token
    || outbound.get("authorization") !== "Bearer " + token || outbound.has("x-api-key")) {
    throw new ClaudeAdmissionError("Claude Extra Usage requires the designated OAuth account.");
  }
  const fingerprint = createHash("sha256").update(token).digest("hex");
  const verifiedIdentity = verifiedIdentities.get(account.connectionId);
  if (verifiedIdentity?.fingerprint === fingerprint && verifiedIdentity.accountUuid === account.accountUuid) return;
  const profile = await readClaudeOAuthAccount(token, proxyOptions, signal).catch(error => {
    if (signal?.aborted) throw error;
    return null;
  });
  if (profile?.uuid !== account.accountUuid) throw new ClaudeAdmissionError("The designated Claude Extra Usage identity could not be verified.");
  verifiedIdentities.set(account.connectionId, { fingerprint, accountUuid: account.accountUuid });
}

import { createHash } from "node:crypto";
import { QUOTA_LOOKUP_TIMEOUT_MS } from "../config/errorConfig.js";
import { CLAUDE_FAST_MODELS } from "../config/studioControls.js";
import { ANTHROPIC_API_VERSION } from "../providers/shared.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { U } from "./usage/shared.js";

let verifiedIdentity = null;

// Check the credential that will actually be sent. A reconnected or refreshed
// row can carry a new token, including during the executor's authentication retry.
export async function verifyClaudeFastIdentity(provider, body, credentials, headers, proxyOptions, signal) {
  const account = credentials?.studioControls?.claudeFastAccount;
  const outbound = new Headers(headers);
  const token = credentials?.accessToken;
  if (provider !== "claude" || !CLAUDE_FAST_MODELS.has(body.model) || !account?.accountUuid
    || !account.connectionId || credentials.connectionId !== account.connectionId || !token
    || outbound.get("authorization") !== "Bearer " + token || outbound.has("x-api-key")) {
    throw new Error("Claude Fast requires the designated OAuth account.");
  }
  const fingerprint = createHash("sha256").update(token).digest("hex");
  if (verifiedIdentity?.fingerprint === fingerprint && verifiedIdentity.accountUuid === account.accountUuid) return;
  const timeout = AbortSignal.timeout(QUOTA_LOOKUP_TIMEOUT_MS);
  const response = await proxyAwareFetch(U("claude").profileUrl, {
    method: "GET", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Authorization: outbound.get("authorization"), "anthropic-version": ANTHROPIC_API_VERSION,
      "anthropic-beta": "oauth-2025-04-20" },
  }, proxyOptions);
  const profile = response.ok ? await response.json() : null;
  if (profile?.account?.uuid !== account.accountUuid) throw new Error("The designated Claude Fast identity could not be verified.");
  verifiedIdentity = { fingerprint, accountUuid: account.accountUuid };
}

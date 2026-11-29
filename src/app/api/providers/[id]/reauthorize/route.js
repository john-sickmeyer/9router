import { codexReauthorize } from "@/lib/oauth/codexReauthorize";
import { generateAuthData, exchangeTokens } from "@/lib/oauth/providers";
import { CLAUDE_CONFIG } from "@/lib/oauth/constants/oauth";
import { getProviderConnectionById, claudeLoginEmail, replaceClaudeLogin } from "@/lib/db/repos/connectionsRepo";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { PROVIDERS } from "open-sse/providers/index.js";
import { ANTHROPIC_API_VERSION } from "open-sse/providers/shared.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const attempts = new Map();
const signInTtlMs = 15 * 60 * 1000;
const fail = (error, status) => Response.json({ error }, { status });

async function getAccount(accessToken, proxy) {
  const response = await proxyAwareFetch(PROVIDERS.claude.usage.profileUrl, {
    headers: {
      Authorization: "Bearer " + accessToken,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": ANTHROPIC_API_VERSION,
    },
    signal: AbortSignal.timeout(10000),
  }, proxy);
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401) return null;
    throw new Error("Claude could not verify the account profile. Try signing in again.");
  }
  const { account } = await response.json();
  if (!account?.uuid || !claudeLoginEmail({ email: account.email })) {
    throw new Error("Claude did not return a verifiable account identity.");
  }
  return account;
}

export async function POST(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => null);
  if (!["start", "complete"].includes(body?.action)) return fail("Unknown login action.", 400);
  const connection = await getProviderConnectionById(id);
  if (!connection) return fail("Connection not found.", 404);
  if (connection.authType !== "oauth" || !["claude", "codex"].includes(connection.provider)) return fail("Select a Claude Code or Codex OAuth connection.", 400);
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData);
  if (connection.provider === "codex") return codexReauthorize(connection, body, proxy);
  const now = Date.now();
  for (const [state, attempt] of attempts) if (attempt.expiresAt <= now) attempts.delete(state);

  if (body.action === "start") {
    let email = claudeLoginEmail(connection);
    let accountId = connection.providerSpecificData?.claudeAccountId;
    if (!email && !accountId && connection.accessToken) {
      try {
        const oldAccount = await getAccount(connection.accessToken, proxy);
        email = claudeLoginEmail({ email: oldAccount?.email });
        accountId = oldAccount?.uuid;
      } catch { return fail("Claude could not verify this connection's existing profile. Try again.", 502); }
    }
    const { state, codeVerifier, authUrl } = await generateAuthData("claude", CLAUDE_CONFIG.manualRedirectUri);
    attempts.set(state, { id, codeVerifier, email, accountId, expiresAt: now + signInTtlMs,
      previousLoginAt: connection.providerSpecificData?.claudeReauthorizedAt || null });
    return Response.json({ state, authUrl, email, needsEmail: !email && !accountId }, { headers: { "Cache-Control": "no-store" } });
  }

  const attempt = attempts.get(body.state);
  if (!attempt || attempt.id !== id) return fail("This sign-in has expired or belongs to another connection. Start a fresh sign-in.", 409);
  const input = typeof body.code === "string" ? body.code.trim() : "";
  const [code, returnedState, ...extra] = input.split("#");
  if (!code || input.length > 4096 || extra.length || (returnedState !== undefined && returnedState !== body.state)) {
    return fail("Paste the sign-in code from this Claude authorization window.", 400);
  }
  const email = attempt.email || claudeLoginEmail({ email: body.email });
  if (!attempt.accountId && !email) return fail("Enter the Claude email for this connection.", 400);
  attempts.delete(body.state); // Consume before the first network await. Codes are single use.
  let tokens, account;
  try {
    tokens = await exchangeTokens("claude", code, CLAUDE_CONFIG.manualRedirectUri, attempt.codeVerifier, body.state);
    if (!tokens.accessToken || !tokens.refreshToken || !Number.isFinite(tokens.expiresIn) || tokens.expiresIn <= 0) {
      return fail("Claude returned an incomplete login. Start a fresh sign-in.", 502);
    }
    account = await getAccount(tokens.accessToken, proxy);
    if (!account) return fail("Claude rejected the new login. Start a fresh sign-in.", 401);
  } catch { return fail("Claude could not complete this sign-in. Start again and use the new code.", 502); }
  try {
    const saved = await replaceClaudeLogin(id, { ...attempt, email }, account, tokens);
    return saved ? Response.json(saved) : fail("Connection no longer exists.", 404);
  } catch (error) {
    // Only the identity/attempt conflicts above are suitable for the dashboard.
    if (error.code === "CLAUDE_LOGIN_CONFLICT") return fail(error.message, 409);
    return fail("Could not save the new Claude login. Try again.", 500);
  }
}

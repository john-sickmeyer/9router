import { randomUUID } from "node:crypto";
import { CODEX_CONFIG } from "./constants/oauth.js";
import { exchangeTokens, generateAuthData } from "./providers/index.js";
import { codexLoginIdentity, oauthLoginEmail, replaceCodexLogin } from "../db/repos/connectionsRepo.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const issuer = new URL(CODEX_CONFIG.authorizeUrl).origin;
const callback = "http://localhost:" + CODEX_CONFIG.fixedPort + CODEX_CONFIG.callbackPath;
const attempts = new Map();
const ttl = 15 * 60 * 1000;
const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function deviceRequest(path, body, proxy) {
  return proxyAwareFetch(issuer + "/api/accounts/deviceauth/" + path, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    redirect: "error", signal: AbortSignal.timeout(15000), body: JSON.stringify(body),
  }, proxy);
}

async function start(connection, method, proxy, now) {
  const identity = codexLoginIdentity(connection);
  const attempt = { ...identity, id: connection.id, previousLoginAt: connection.providerSpecificData?.codexReauthorizedAt || null,
    expiresAt: now + ttl, method };
  const info = { email: identity.email, needsEmail: !identity.email && !identity.accountId && !identity.userId, method };
  if (method === "browser") {
    const { state, codeVerifier, authUrl } = await generateAuthData("codex", callback);
    attempts.set(state, { ...attempt, codeVerifier });
    return json({ ...info, authUrl, state });
  }
  const response = await deviceRequest("usercode", { client_id: CODEX_CONFIG.clientId }, proxy);
  if (!response.ok) {
    await response.body?.cancel();
    return json({ error: "OpenAI could not start device sign-in. Try again or use browser sign-in." }, 502);
  }
  const data = await response.json();
  const userCode = data.user_code || data.usercode;
  if (typeof userCode !== "string" || !userCode || typeof data.device_auth_id !== "string" || !data.device_auth_id) {
    return json({ error: "OpenAI returned an incomplete device sign-in." }, 502);
  }
  const interval = Math.max(1, Number(data.interval) || 5);
  const state = randomUUID();
  attempts.set(state, { ...attempt, deviceId: data.device_auth_id, userCode, interval, nextPoll: now + interval * 1000 });
  return json({ ...info, state, userCode, authUrl: issuer + "/codex/device", interval });
}

function pending(attempt) {
  return json({ pending: true, interval: Math.max(1, Math.ceil(((attempt.nextPoll || Date.now() + 1000) - Date.now()) / 1000)) }, 202);
}

export async function codexReauthorize(connection, body, proxy) {
  const now = Date.now();
  for (const [state, item] of attempts) if (item.expiresAt <= now) attempts.delete(state);
  try {
    if (body.action === "start") {
      const method = body.method || "device";
      if (!["device", "browser"].includes(method)) return json({ error: "Unknown sign-in method." }, 400);
      return await start(connection, method, proxy, now);
    }
    const attempt = attempts.get(body.state);
    if (!attempt || attempt.id !== connection.id) return json({ error: "This sign-in expired or belongs to another connection. Start a fresh sign-in." }, 409);
    if (attempt.result) return json(attempt.result.data, attempt.result.status);
    const email = attempt.email || oauthLoginEmail({ email: body.email });
    if (!email && !attempt.userId && !attempt.accountId) return json({ error: "Enter the OpenAI account email for this connection." }, 400);
    if (attempt.inFlight || (attempt.method === "device" && now < attempt.nextPoll)) return pending(attempt);

    let code, verifier, redirectUri;
    if (attempt.method === "browser") {
      let url;
      try { url = new URL(body.code); } catch { /* The localhost callback is copied from the address bar. */ }
      if (!url || url.username || url.password || url.origin + url.pathname !== callback
        || url.searchParams.get("state") !== body.state || !(code = url.searchParams.get("code")) || code.length > 4096) {
        return json({ error: "Paste the complete localhost callback URL from this OpenAI sign-in." }, 400);
      }
      verifier = attempt.codeVerifier;
      redirectUri = callback;
    }
    attempt.inFlight = true;
    try {
      if (attempt.method === "device") {
        attempt.nextPoll = Date.now() + attempt.interval * 1000;
        const response = await deviceRequest("token", { device_auth_id: attempt.deviceId, user_code: attempt.userCode }, proxy);
        if (!response.ok) {
          await response.body?.cancel();
          if ([403, 404, 429].includes(response.status) || response.status >= 500) return pending(attempt);
          attempts.delete(body.state);
          return json({ error: "OpenAI declined this device sign-in. Start a fresh sign-in." }, 400);
        }
        const approved = await response.json();
        code = approved.authorization_code;
        verifier = approved.code_verifier;
        redirectUri = issuer + "/deviceauth/callback";
      }
      if (!code || !verifier) throw new Error("Incomplete authorization");
      let data, status;
      try {
        const tokens = await exchangeTokens("codex", code, redirectUri, verifier, body.state, { proxy });
        if (!tokens.accessToken || !tokens.refreshToken || !tokens.idToken || !Number.isFinite(tokens.expiresIn) || tokens.expiresIn <= 0) {
          throw new Error("Incomplete credentials");
        }
        data = await replaceCodexLogin(connection.id, { ...attempt, email }, tokens);
        status = data ? 200 : 404;
        if (!data) data = { error: "Connection no longer exists." };
      } catch (error) {
        status = error.code === "CODEX_LOGIN_CONFLICT" ? 409 : 502;
        data = { error: status === 409 ? error.message : "Could not complete OpenAI sign-in. Start a fresh sign-in." };
      }
      // A browser can retry after the save. Retain the receipt, discarding the single-use grant.
      attempts.set(body.state, { id: connection.id, expiresAt: attempt.expiresAt, result: { data, status } });
      return json(data, status);
    } finally {
      attempt.inFlight = false;
    }
  } catch {
    return json({ error: "OpenAI sign-in could not be reached. Try again." }, 502);
  }
}

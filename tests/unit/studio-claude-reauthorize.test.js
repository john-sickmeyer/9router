import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({ fetch: vi.fn(), exchange: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", async original => ({ ...await original(), proxyAwareFetch: network.fetch }));
vi.mock("@/lib/oauth/providers", async original => ({ ...await original(), exchangeTokens: network.exchange }));
const oldDir = process.env.DATA_DIR;
const ids = [];
const lock = "modelLock_claude-fable-5-2";
const future = "2099-01-01T00:00:00.000Z";
const tokens = { accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 28800, scope: "user:profile" };
const owner = { uuid: "owner-id", email: "owner@example.com" };
let dir, db, loginRoute, usageRoute;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-reauthorize-"));
  process.env.DATA_DIR = dir;
  db = await import("@/lib/localDb");
  loginRoute = await import("../../src/app/api/providers/[id]/reauthorize/route.js");
  usageRoute = await import("../../src/app/api/usage/[connectionId]/route.js");
});
afterEach(async () => {
  for (const id of ids.splice(0)) await db.deleteProviderConnection(id);
  vi.resetAllMocks();
});
afterAll(() => {
  if (oldDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = oldDir;
  fs.rmSync(dir, { force: true, recursive: true });
});
async function create(name = "OWNER@example.com") {
  const row = await db.createProviderConnection({ provider: "claude", authType: "oauth", name,
    accessToken: crypto.randomUUID(), refreshToken: crypto.randomUUID(), expiresAt: "2001-01-01T00:00:00Z" });
  ids.push(row.id);
  return row;
}
const post = (id, body) => loginRoute.POST(new Request("http://localhost", {
  method: "POST", body: JSON.stringify(body),
}), { params: Promise.resolve({ id }) });
const start = async id => (await post(id, { action: "start" })).json();
const finish = (id, attempt, extra = {}) => post(id, { action: "complete", state: attempt.state,
  code: "code#" + attempt.state, ...extra });
const quota = id => usageRoute.GET(new Request("http://localhost/api/usage/" + id + "?force=1"),
  { params: Promise.resolve({ connectionId: id }) });

it("reauthorizes a legacy email label on the same disabled row and preserves settings and a real Fable quota hold", async () => {
  const row = await create();
  await db.updateProviderConnection(row.id, { isActive: false, priority: 1, providerSpecificData: { proxyPoolId: "saved-proxy" },
    defaultModel: "claude-opus-5-5", [lock]: future, testStatus: "unavailable", errorCode: 401, lastError: "OAuth revoked" });
  const attempt = await start(row.id);
  expect(attempt.email).toBe(owner.email);
  expect(attempt.codeVerifier).toBeUndefined();
  expect(new URL(attempt.authUrl).searchParams.get("redirect_uri")).toBe("https://platform.claude.com/oauth/code/callback");
  network.exchange.mockResolvedValue(tokens);
  network.fetch.mockResolvedValueOnce(Response.json({ account: owner }));
  expect(await (await finish(row.id, attempt)).json()).toEqual({ id: row.id, email: owner.email });
  expect(network.exchange).toHaveBeenCalledWith("claude", "code", "https://platform.claude.com/oauth/code/callback", expect.any(String), attempt.state);
  expect(await db.getProviderConnectionById(row.id)).toMatchObject({
    name: row.name, createdAt: row.createdAt, email: owner.email, isActive: false,
    priority: 1, defaultModel: "claude-opus-5-5", [lock]: future, errorCode: null,
    testStatus: "unavailable", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
    providerSpecificData: { proxyPoolId: "saved-proxy", claudeAccountId: owner.uuid },
  });
  expect((await db.getProviderConnections({ provider: "claude" })).map(c => c.id)).toEqual([row.id]);
  expect((await finish(row.id, attempt)).status).toBe(409);
});

it("rejects a code for another row, mismatched state, and a different signed-in email", async () => {
  const row = await create(), other = await create("other@example.com");
  const attempt = await start(row.id);
  expect((await finish(other.id, attempt)).status).toBe(409);
  expect((await finish(row.id, attempt, { code: "code#wrong-window" })).status).toBe(400);
  expect(network.exchange).not.toHaveBeenCalled();
  network.exchange.mockResolvedValue(tokens);
  network.fetch.mockResolvedValueOnce(Response.json({ account: { uuid: "other", email: "other@example.com" } }));
  expect((await finish(row.id, attempt)).status).toBe(409);
  expect(await db.getProviderConnectionById(row.id)).toMatchObject({ accessToken: row.accessToken, email: null });
  expect(await db.getProviderConnectionById(other.id)).toMatchObject({ refreshToken: other.refreshToken });
});

it("requires an explicit email for a revoked unlabelled legacy connection and accepts a plain authorization code", async () => {
  const row = await create("Account 9");
  network.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  const attempt = await start(row.id);
  expect(attempt.needsEmail).toBe(true);
  expect((await finish(row.id, attempt)).status).toBe(400);
  network.exchange.mockResolvedValue(tokens);
  network.fetch.mockResolvedValueOnce(Response.json({ account: owner }));
  expect((await finish(row.id, attempt, { code: "plain-code", email: owner.email })).status).toBe(200);
});

it("requires the stored Claude UUID, and rejects an older login that finishes after another login", async () => {
  const row = await create();
  await db.updateProviderConnection(row.id, { providerSpecificData: { claudeAccountId: owner.uuid } });
  const older = await start(row.id), newer = await start(row.id), mismatch = await start(row.id);
  network.exchange.mockResolvedValue(tokens);
  network.fetch.mockImplementation(async () => Response.json({ account: owner }));
  network.fetch.mockResolvedValueOnce(Response.json({ account: { ...owner, uuid: "wrong" } }));
  expect((await finish(row.id, mismatch)).status).toBe(409);
  expect((await finish(row.id, newer)).status).toBe(200);
  expect((await finish(row.id, older)).status).toBe(409);
});

it("reports an invalid grant before a quota cooldown, and does not label a transient token-server error as a revoked login", async () => {
  const revoked = await create();
  network.fetch.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
  const result = await quota(revoked.id);
  expect(result.status).toBe(401);
  expect(await result.json()).toMatchObject({ code: "claude_reauthorization_required" });
  expect(network.fetch).toHaveBeenCalledTimes(1);
  const temporary = await create("second@example.com");
  network.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  network.fetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "90" } }));
  const response = await quota(temporary.id);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ retryAt: expect.any(String) });
});

it("keeps independently authorized Claude grants on the same connection out of each other's pending refresh", async () => {
  const { withCredentialRefreshLock } = await import("open-sse/services/oauthCredentialManager.js");
  let release;
  const old = withCredentialRefreshLock("claude", { id: "row", refreshToken: "older" },
    () => new Promise(resolve => { release = resolve; }));
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  try {
    const fresh = withCredentialRefreshLock("claude", { id: "row", refreshToken: "newer" }, () => "fresh");
    release("old");
    expect(await fresh).toBe("fresh");
    expect(await old).toBe("old");
  } finally { release("old"); }
});

it("deduplicates a quota refresh against the background refresh, and keeps a newer interactive login during an in-flight refresh", async () => {
  const row = await create();
  const { refreshClaudeOAuthToken } = await import("open-sse/services/tokenRefresh/providers.js");
  let resolveRefresh;
  network.fetch.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
  network.fetch.mockImplementation(async () => Response.json({ seven_day: { utilization: 25, resets_at: future } }));
  const pending = quota(row.id);
  await vi.waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
  const background = refreshClaudeOAuthToken(row.refreshToken, console);
  await db.updateProviderConnection(row.id, tokens);
  resolveRefresh(Response.json({ access_token: "old-in-flight", refresh_token: "old-rotation", expires_in: 28800 }));
  await background;
  expect((await pending).status).toBe(200);
  expect(network.fetch.mock.calls.filter(([url]) => url.endsWith("/oauth/token"))).toHaveLength(1);
  expect(network.fetch.mock.calls.at(-1)[1].headers.Authorization).toBe("Bearer " + tokens.accessToken);
  expect(await db.getProviderConnectionById(row.id)).toMatchObject({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken });
});

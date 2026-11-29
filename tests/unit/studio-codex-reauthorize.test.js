import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({ fetch: vi.fn(), exchange: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", async original => ({ ...await original(), proxyAwareFetch: network.fetch }));
vi.mock("@/lib/oauth/providers/index.js", async original => ({ ...await original(), exchangeTokens: network.exchange }));
const originalDir = process.env.DATA_DIR;
const ids = [];
const email = "owner@example.com", account = "workspace-1", user = "user-1";
let dir, db, login, usage;

function tokens(mail = email, workspace = account, member = user) {
  const claims = { email: mail, "https://api.openai.com/auth": { chatgpt_account_id: workspace, chatgpt_user_id: member } };
  return { accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600,
    idToken: "header." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature",
    email: mail, providerSpecificData: { chatgptAccountId: workspace, chatgptPlanType: "pro" } };
}
async function create() {
  const c = await db.createProviderConnection({ provider: "codex", authType: "oauth", name: email, email,
    accessToken: "expired-access", expiresAt: "2001-01-01T00:00:00Z", providerSpecificData: { chatgptAccountId: account, proxyPoolId: "proxy-a" } });
  ids.push(c.id);
  return c;
}
const post = (id, body) => login.POST(new Request("http://localhost", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const callback = state => "http://localhost:1455/auth/callback?code=approved&state=" + encodeURIComponent(state);

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-codex-login-"));
  process.env.DATA_DIR = dir;
  db = await import("@/lib/localDb");
  login = await import("../../src/app/api/providers/[id]/reauthorize/route.js");
  usage = await import("../../src/app/api/usage/[connectionId]/route.js");
});
afterEach(async () => {
  for (const id of ids.splice(0)) await db.deleteProviderConnection(id);
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
afterAll(() => {
  if (originalDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = originalDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

it("reconnects an expired access-only Codex row using device approval and returns the same receipt on retry", async () => {
  const c = await create();
  await db.updateProviderConnection(c.id, { isActive: false, priority: 2, testStatus: "expired", errorCode: 401,
    "modelLock_gpt-6.2-sol": "2099-01-01T00:00:00Z" });
  const before = await db.getProviderConnectionById(c.id);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  network.fetch.mockResolvedValueOnce(Response.json({ usercode: "ABCD-1234", device_auth_id: "secret-device-handle", interval: "5" }));
  const attempt = await (await post(c.id, { action: "start" })).json();
  expect(attempt).toMatchObject({ email, userCode: "ABCD-1234", authUrl: "https://auth.openai.com/codex/device", interval: 5 });
  expect(JSON.stringify(attempt)).not.toContain("secret-device-handle");
  expect((await post(c.id, { action: "complete", state: attempt.state })).status).toBe(202);
  expect(network.fetch).toHaveBeenCalledTimes(1);
  now += 5000;
  network.fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await post(c.id, { action: "complete", state: attempt.state })).status).toBe(202);
  now += 5000;
  network.fetch.mockResolvedValueOnce(Response.json({ authorization_code: "approved", code_verifier: "server-verifier" }));
  network.exchange.mockResolvedValueOnce(tokens());
  const complete = { action: "complete", state: attempt.state };
  for (let i = 0; i < 2; i++) expect(await (await post(c.id, complete)).json()).toEqual({ id: c.id, email });
  expect(network.exchange).toHaveBeenCalledTimes(1);
  expect(network.exchange).toHaveBeenCalledWith("codex", "approved", "https://auth.openai.com/deviceauth/callback", "server-verifier", attempt.state, expect.objectContaining({ proxy: expect.anything() }));
  expect(await db.getProviderConnectionById(c.id)).toMatchObject({ id: c.id, createdAt: c.createdAt, isActive: false, priority: before.priority,
    testStatus: "unavailable", errorCode: null, "modelLock_gpt-6.2-sol": "2099-01-01T00:00:00Z",
    ...tokens(), providerSpecificData: { chatgptAccountId: account, proxyPoolId: "proxy-a", codexReauthorizedAt: expect.any(String) } });
});

it("checks both account and workspace, rejects invalid callback state, and preserves the newest interactive login", async () => {
  const c = await create();
  const start = async () => (await post(c.id, { action: "start", method: "browser" })).json();
  const complete = (a, url = callback(a.state)) => post(c.id, { action: "complete", state: a.state, code: url });
  const a = await start(), b = await start(), old = await start(), fresh = await start();
  expect(new URL(a.authUrl).searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
  expect((await complete(a, callback(b.state))).status).toBe(400);
  network.exchange.mockResolvedValueOnce(tokens("different@example.com")).mockResolvedValueOnce(tokens(email, "wrong-workspace"));
  expect((await complete(a)).status).toBe(409);
  expect((await complete(b)).status).toBe(409);
  expect((await db.getProviderConnectionById(c.id)).accessToken).toBe("expired-access");
  network.exchange.mockResolvedValue(tokens());
  expect((await complete(fresh)).status).toBe(200);
  expect((await complete(old)).status).toBe(409);
  expect((await db.getProviderConnections({ provider: "codex" })).map(r => r.id)).toEqual([c.id]);
});

it("distinguishes a rejected access-only login from temporary quota endpoint failures", async () => {
  const c = await create();
  const check = () => usage.GET(new Request("http://localhost/api/usage/" + c.id + "?force=1"), { params: Promise.resolve({ connectionId: c.id }) });
  network.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  const offline = await check();
  expect(offline.status).toBe(401);
  expect(await offline.json()).toMatchObject({ code: "codex_reauthorization_required" });
  network.fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  const limited = await check();
  expect(limited.status).toBe(200);
  expect((await limited.json()).code).toBeUndefined();
});

it("rejects a different workspace member even when the email and workspace labels match", async () => {
  const c = await create();
  await db.updateProviderConnection(c.id, { idToken: tokens().idToken });
  const a = await (await post(c.id, { action: "start", method: "browser" })).json();
  network.exchange.mockResolvedValueOnce(tokens(email, account, "other-member"));
  const r = await post(c.id, { action: "complete", state: a.state, code: callback(a.state) });
  expect(r.status).toBe(409);
  expect((await db.getProviderConnectionById(c.id)).accessToken).toBe("expired-access");
});

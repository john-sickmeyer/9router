import { beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { canUseClaudeCredits, claudeCreditFailure, routeClaudeCredits, validateAnthropicKey } from "../../open-sse/services/claudeCredits.js";
import { CREDIT_PROBE, CREDIT_RECHECK_MS, FABLE_CAPACITY_TRIAL_MS, FABLE_POOL_WAIT_MS, LEGACY_CREDIT_RECHECK_MS } from "../../open-sse/config/claudeCredits.js";
import { MEMORY_CONFIG } from "../../open-sse/config/runtimeConfig.js";
import { extractClientSessionId } from "../../open-sse/utils/sessionManager.js";

const { state } = vi.hoisted(() => ({ state: {} }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.adapter }));
const { saveClaudeCreditLink, eligibleClaudeCreditKeys, suspendClaudeCredits, debitClaudeCredit, claudeCreditDashboard,
  claimClaudeCreditProbe, finishClaudeCreditProbe, noteClaudeCreditCapacity, assignClaudeCreditSession, claudeCreditSessionKey,
  settleClaudeCreditSession, admitClaudeCreditAttempt, confirmClaudeCreditTrial } =
  await import("@/lib/db/repos/claudeCreditsRepo.js");
const { runClaudeCreditRecovery } = await import("@/lib/studio/claudeCreditRecovery.js");

const key = { id: "api", provider: "anthropic", authType: "apikey", apiKey: "synthetic-key" };
const oauth = { id: "oauth", provider: "claude", authType: "oauth" };
const link = { action: "link", keyId: key.id, accountId: oauth.id, promoOnly: true };
const expiry = new Date(Date.now() + 86400000).toISOString();
const memory = new DatabaseSync(":memory:");
memory.exec("CREATE TABLE kv(scope,key,value,PRIMARY KEY(scope,key)); CREATE TABLE providerConnections(id PRIMARY KEY, provider, authType, isActive, data)");
const db = state.adapter = {
  run: (sql, args) => memory.prepare(sql).run(...args),
  get: (sql, args) => memory.prepare(sql).get(...args),
  all: (sql, args) => memory.prepare(sql).all(...args),
  transaction(fn) { memory.exec("BEGIN"); try { const result = fn(); memory.exec("COMMIT"); return result; } catch (error) { memory.exec("ROLLBACK"); throw error; } },
};
beforeEach(() => {
  memory.exec("DELETE FROM kv; DELETE FROM providerConnections;");
  for (const c of [key, oauth]) db.run("INSERT INTO providerConnections VALUES(?,?,?,?,?)",
    [c.id, c.provider, c.authType, 1, JSON.stringify(c)]);
});
afterAll(() => memory.close());

describe("Claude subscriber credits", () => {
  it("limits admission to the linked key and active subscription, and detects replacement", async () => {
    await expect(saveClaudeCreditLink({ ...link, promoOnly: false })).rejects.toThrow();
    await saveClaudeCreditLink(link);
    expect([...(await eligibleClaudeCreditKeys([key, { ...key, id: "other" }])).keys()]).toEqual([key.id]);
    expect((await eligibleClaudeCreditKeys([{ ...key, apiKey: "replacement" }])).size).toBe(0);
    expect(JSON.stringify(await claudeCreditDashboard([oauth, key]))).not.toContain(key.apiKey);
    db.run("UPDATE providerConnections SET isActive=0 WHERE id=?", [oauth.id]);
    expect((await eligibleClaudeCreditKeys([key])).size).toBe(0);
  });
  it("meters only linked API usage and stops at recorded balance or expiry", async () => {
    await saveClaudeCreditLink({ ...link, balanceUsd: 2, expiresAt: expiry });
    debitClaudeCredit(db, { provider: "claude", connectionId: oauth.id, cost: 2 });
    expect((await eligibleClaudeCreditKeys([key])).size).toBe(1);
    expect((await eligibleClaudeCreditKeys([key], Date.parse(expiry))).size).toBe(0);
    debitClaudeCredit(db, { provider: "anthropic", connectionId: key.id, cost: 2 });
    expect((await eligibleClaudeCreditKeys([key])).size).toBe(0);
    expect((await claudeCreditDashboard([oauth, key])).links[0].remainingUsd).toBe(0);
  });
  it("keeps each key offline until a due inference succeeds, and schedules failures for another full week", async () => {
    const firstFailure = Date.now(), due = firstFailure + CREDIT_RECHECK_MS;
    expect(CREDIT_RECHECK_MS).toBe(168 * 60 * 60 * 1000);
    await saveClaudeCreditLink(link);
    const rev = (await eligibleClaudeCreditKeys([key])).get(key.id);
    await suspendClaudeCredits(key.id, rev, "balance", firstFailure);
    await suspendClaudeCredits(key.id, rev, "balance", firstFailure + 3000);
    await saveClaudeCreditLink(link);
    expect((await claudeCreditDashboard([key, oauth])).links[0]).toMatchObject({
      status: "offline", offlineReason: "balance", retryAt: new Date(due).toISOString() });
    expect(await claimClaudeCreditProbe(due - 1)).toBeNull();
    expect((await eligibleClaudeCreditKeys([key], due + 1)).size).toBe(0);
    expect((await eligibleClaudeCreditKeys([key, { ...key, id: "unlinked" }], due, { includeUnlinked: true })).has(key.id)).toBe(false);
    const claim = await claimClaudeCreditProbe(due);
    expect(claim.apiKey).toBe(key.apiKey);
    expect(await claimClaudeCreditProbe(due + 1)).toBeNull();
    await finishClaudeCreditProbe(claim, { ok: false, status: 402 }, due + 100);
    const secondDue = due + 100 + CREDIT_RECHECK_MS;
    expect(await claimClaudeCreditProbe(secondDue - 1)).toBeNull();
    const recovered = await claimClaudeCreditProbe(secondDue);
    expect(await finishClaudeCreditProbe(recovered, { ok: true, status: 200, model: "replacement-model" }, secondDue)).toBe(true);
    await suspendClaudeCredits(key.id, rev, "balance", secondDue + 1);
    expect((await eligibleClaudeCreditKeys([key], secondDue + 1)).size).toBe(1);
    expect((await claudeCreditDashboard([key, oauth])).links[0]).toMatchObject({
      status: "online", retryAt: null, lastProbeStatus: 200, lastProbeModel: "replacement-model", lastProbeReason: null });
  });
  it("honors deactivation, key replacement, unlink and stale probe leases", async () => {
    await saveClaudeCreditLink(link);
    const now = Date.now(), due = now + CREDIT_RECHECK_MS;
    const rev = (await eligibleClaudeCreditKeys([key])).get(key.id);
    await suspendClaudeCredits(key.id, rev, "credentials", now);
    db.run("UPDATE providerConnections SET isActive=0 WHERE id=?", [oauth.id]);
    expect(await claimClaudeCreditProbe(due)).toBeNull();
    db.run("UPDATE providerConnections SET isActive=1 WHERE id=?", [oauth.id]);
    const interrupted = await claimClaudeCreditProbe(due);
    const retry = await claimClaudeCreditProbe(due + CREDIT_PROBE.leaseMs);
    expect(await finishClaudeCreditProbe(interrupted, { ok: true, status: 200 })).toBe(false);
    db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey: "new-key" }), key.id]);
    expect(await finishClaudeCreditProbe(retry, { ok: true, status: 200 })).toBe(false);
    expect(await claimClaudeCreditProbe(due + 2 * CREDIT_PROBE.leaseMs)).toBeNull();
    db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify(key), key.id]);
    await saveClaudeCreditLink(link);
    expect(await finishClaudeCreditProbe(retry, { ok: false, status: 403 })).toBe(false);
    await saveClaudeCreditLink({ ...link, action: "unlink" });
    expect(await claimClaudeCreditProbe(due + 3 * CREDIT_PROBE.leaseMs)).toBeNull();
  });
  it("converts legacy six-hour timers and restores expired estimates without inventing a new balance", async () => {
    const now = Date.now(), due = now + CREDIT_RECHECK_MS;
    await saveClaudeCreditLink(link);
    db.run("UPDATE kv SET value=json_set(value,'$.retryAt',?) WHERE key=?", [new Date(now + LEGACY_CREDIT_RECHECK_MS).toISOString(), key.id]);
    expect(await claimClaudeCreditProbe(now + LEGACY_CREDIT_RECHECK_MS)).toBeNull();
    expect((await claudeCreditDashboard([key, oauth])).links[0].retryAt).toBe(new Date(due).toISOString());
    await saveClaudeCreditLink({ ...link, action: "unlink" });
    await saveClaudeCreditLink({ ...link, balanceUsd: 2, expiresAt: expiry });
    const afterExpiry = Date.parse(expiry) + CREDIT_RECHECK_MS;
    const claim = await claimClaudeCreditProbe(afterExpiry);
    await finishClaudeCreditProbe(claim, { ok: true, status: 200 }, afterExpiry);
    expect((await eligibleClaudeCreditKeys([key], afterExpiry)).size).toBe(1);
    expect((await claudeCreditDashboard([key, oauth])).links[0]).toMatchObject({ status: "online", remainingUsd: null, expiresAt: null });
  });
  it("tries every due key independently and immediately prefers the one that recovered over OAuth", async () => {
    const keys = [key, { ...key, id: "api2", apiKey: "second-key" }];
    const secondAccount = { ...oauth, id: "oauth2" };
    for (const c of [keys[1], secondAccount]) db.run("INSERT INTO providerConnections VALUES(?,?,?,?,?)",
      [c.id, c.provider, c.authType, 1, JSON.stringify(c)]);
    await saveClaudeCreditLink(link);
    await saveClaudeCreditLink({ ...link, accountId: secondAccount.id, keyId: keys[1].id });
    const now = Date.now(), due = now + CREDIT_RECHECK_MS;
    for (const [id, revision] of await eligibleClaudeCreditKeys(keys)) await suspendClaudeCredits(id, revision, "balance", now);
    const route = () => routeClaudeCredits(async (provider, outcome) => {
      if (provider === "claude") return new Response("subscription");
      const eligible = await eligibleClaudeCreditKeys(keys, due);
      if (eligible.size) return new Response([...eligible.keys()][0]);
      outcome.canFallback = true;
      return new Response(null, { status: 503 });
    });
    expect(await (await route()).text()).toBe("subscription");
    const probe = vi.fn(async claim => ({ ok: claim.keyId === keys[1].id, status: claim.keyId === keys[1].id ? 200 : 402 }));
    const tick = at => runClaudeCreditRecovery({ claimNext: () => claimClaudeCreditProbe(at), probe,
      finish: (claim, result) => finishClaudeCreditProbe(claim, result, at), draining: () => false });
    await tick(due - 1);
    expect(probe).not.toHaveBeenCalled();
    await tick(due);
    await tick(due + 1);
    expect(probe.mock.calls.map(([c]) => c.apiKey)).toEqual(keys.map(k => k.apiKey));
    const response = await route();
    expect(response.headers.get("x-9router-serving-provider")).toBe("anthropic");
    expect(await response.text()).toBe(keys[1].id);
  });
  it("uses OAuth during a full rate limit and returns to the API at the provider's reset", async () => {
    await saveClaudeCreditLink(link);
    const model = "claude-fable-5-2", now = Date.now(), until = now + 120_000;
    const revision = (await eligibleClaudeCreditKeys([key])).get(key.id);
    await noteClaudeCreditCapacity(key.id, revision, model, { status: 429, error: "rate limit", resetsAtMs: until }, now);
    await noteClaudeCreditCapacity(key.id, revision, model, { status: 429, error: "rate limit", resetsAtMs: now + 50_000 }, now + 10);
    const route = time => routeClaudeCredits(async (provider, outcome) => {
      if (provider === "claude") return new Response("subscription");
      if ((await eligibleClaudeCreditKeys([key], time, { model })).size) return new Response("API");
      outcome.canFallback = true;
      return new Response(null, { status: 503 });
    });
    expect((await route(until - 1)).headers.get("x-9router-serving-provider")).toBe("claude");
    expect((await claudeCreditDashboard([key, oauth])).links[0]).toMatchObject({ status: "cooldown", retryAt: null });
    expect((await route(until)).headers.get("x-9router-serving-provider")).toBe("anthropic");
    expect(await claimClaudeCreditProbe(until)).toBeNull();
  });
  it("rechecks an old seven-day capacity hold once and respects each probe result", async () => {
    await saveClaudeCreditLink(link);
    const now = Date.now(), until = now + 120_000;
    const revision = (await eligibleClaudeCreditKeys([key])).get(key.id);
    await suspendClaudeCredits(key.id, revision, "capacity", now - 3600_000);
    const claim = await claimClaudeCreditProbe(now);
    expect(claim.keyId).toBe(key.id);
    expect(await claimClaudeCreditProbe(now + 1)).toBeNull();
    await finishClaudeCreditProbe(claim, { ok: false, status: 429, reason: "capacity", resetsAtMs: until }, now + 2);
    expect(await claimClaudeCreditProbe(until - 1)).toBeNull();
    const retry = await claimClaudeCreditProbe(until);
    await finishClaudeCreditProbe(retry, { ok: false, status: 400, reason: "balance" }, until + 1);
    expect((await claudeCreditDashboard([key, oauth])).links[0]).toMatchObject({ status: "offline", offlineReason: "balance",
      retryAt: new Date(until + 1 + CREDIT_RECHECK_MS).toISOString() });
  });
  it("balances concurrent sessions across eligible keys and moves only the session whose key is unavailable", async () => {
    const keys = ["a", "b", "c"].map(id => ({ id }));
    const now = Date.now();
    const sessions = ["1", "2", "3", "4", "5", "6"].map(id => claudeCreditSessionKey("gateway", "fable", id));
    const picks = await Promise.all(sessions.map(s => assignClaudeCreditSession(keys, s, now)));
    expect(picks.map(c => c.id)).toEqual(["a", "b", "c", "a", "b", "c"]);
    for (let i = 0; i < sessions.length; i++) {
      expect((await assignClaudeCreditSession([...keys].reverse(), sessions[i], now + 1)).id).toBe(picks[i].id);
    }
    const alternate1 = await assignClaudeCreditSession(keys.slice(1), sessions[0], now + 2);
    const alternate2 = await assignClaudeCreditSession(keys.slice(1), sessions[3], now + 2);
    expect([alternate1.id, alternate2.id]).toEqual(["b", "c"]);
    await settleClaudeCreditSession(sessions[0], alternate1.claudeSessionAttempt, true);
    await settleClaudeCreditSession(sessions[3], alternate2.claudeSessionAttempt, true);
    const after = await Promise.all(sessions.map(s => assignClaudeCreditSession(keys, s, now + 3)));
    expect(after.map(c => c.id)).toEqual(["b", "b", "c", "c", "b", "c"]);
    expect((await assignClaudeCreditSession(keys, "new", now + 4)).id).toBe("a");
    await assignClaudeCreditSession(keys, "later", now + MEMORY_CONFIG.sessionTtlMs + 10);
    expect(db.all("SELECT key FROM kv WHERE scope=?", ["studioClaudeCreditSessions"])).toEqual([{ key: "later" }]);
  });
  it("keeps each existing cache owner through a total refusal and ignores out-of-order responses", async () => {
    const keys = ["a","b","c"].map(id => ({id}));
    const owners = await Promise.all(keys.map((_,i) => assignClaudeCreditSession(keys, String(i))));
    for (let i=0; i<keys.length; i++) {
      for (const alternative of keys.filter(k=>k.id!==owners[i].id)) {
        const tryKey = await assignClaudeCreditSession([alternative], String(i));
        await settleClaudeCreditSession(String(i), tryKey.claudeSessionAttempt, false);
      }
      expect((await assignClaudeCreditSession(keys, String(i), Date.now(), true)).id).toBe(owners[i].id);
    }
    const stale = await assignClaudeCreditSession([keys[1]], "0");
    const latest = await assignClaudeCreditSession([keys[2]], "0");
    await settleClaudeCreditSession("0", latest.claudeSessionAttempt, true);
    await settleClaudeCreditSession("0", stale.claudeSessionAttempt, true);
    expect((await assignClaudeCreditSession(keys, "0")).id).toBe("c");
  });
  it("migrates unverified assignments that were piled onto the last rejected key", async () => {
    const keys = ["a","b","c"].map(id=>({id})), now = Date.now();
    for (let i=0;i<6;i++) db.run("INSERT INTO kv VALUES(?,?,?)", ["studioClaudeCreditSessions",String(i),JSON.stringify({connectionId:"c",lastUsedAt:now})]);
    const picks = await Promise.all(Array.from({length:6}, (_,i)=>assignClaudeCreditSession(keys,String(i),now+1)));
    expect(keys.map(c=>picks.filter(p=>p.id===c.id).length)).toEqual([2,2,2]);
  });
  it("assigns separate standby keys when the sessions' original account has gone offline", async () => {
    const original = {id:"a"}, survivors = [{id:"b"},{id:"c"}];
    await assignClaudeCreditSession([original], "one");
    await assignClaudeCreditSession([original], "two");
    const waiting = await Promise.all(["one","two"].map(s=>assignClaudeCreditSession(survivors,s,Date.now(),true)));
    expect(waiting.map(k=>k.id)).toEqual(["b","c"]);
    for (const s of ["one","two"]) expect(JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?",["studioClaudeCreditSessions",s]).value).connectionId).toBe("a");
  });
  it("admits one first retry per key and preserves a later provider refusal against an older success", async () => {
    const now = Date.now(), model="claude-fable-5-2";
    await saveClaudeCreditLink(link);
    const rev = (await eligibleClaudeCreditKeys([key])).get(key.id);
    expect(await admitClaudeCreditAttempt(key.id, rev, model, now)).toBeNull();
    await noteClaudeCreditCapacity(key.id, rev, model, {status:429,resetsAtMs:now+1000}, now);
    expect(await admitClaudeCreditAttempt(key.id, rev, model, now+999)).toBe(false);
    const first = await admitClaudeCreditAttempt(key.id, rev, model, now+1000);
    expect(typeof first).toBe("string");
    expect(await admitClaudeCreditAttempt(key.id, rev, model, now+1001)).toBe(false);
    const second = await admitClaudeCreditAttempt(key.id, rev, model, now+1000+FABLE_CAPACITY_TRIAL_MS);
    await noteClaudeCreditCapacity(key.id, rev, model, {status:429,resetsAtMs:now+20000}, now+5000);
    await confirmClaudeCreditTrial(key.id, rev, first);
    await confirmClaudeCreditTrial(key.id, rev, second);
    expect(await admitClaudeCreditAttempt(key.id, rev, model, now+19999)).toBe(false);
    const third = await admitClaudeCreditAttempt(key.id, rev, model, now+20000);
    await confirmClaudeCreditTrial(key.id, rev, third);
    expect(await admitClaudeCreditAttempt(key.id, rev, model, now+20001)).toBeNull();
  });
  it("waits for the session's own short reset when all keys and subscriptions are unavailable", async () => {
    const starts=[], now=Date.now();
    const response=await routeClaudeCredits(async (provider,stage)=>{
      starts.push(Date.now());
      if (starts.length===3) return new Response("OK");
      Object.assign(stage,{canFallback:true,exhausted:true,retryAt:provider==="anthropic"?now+5:now+2*FABLE_POOL_WAIT_MS});
      if (provider==="anthropic") stage.sessionRetryAt=now+40;
      return new Response(null,{status:503});
    });
    expect(response.status).toBe(200);
    expect(starts[2]).toBeGreaterThanOrEqual(now+40);
  });
  it("scopes stable native session IDs to a gateway credential and ignores per-request and user IDs", () => {
    const sid = "12345678-1234-1234-1234-123456789abc";
    const client = (headers, user) => extractClientSessionId(headers, { metadata: { user_id: user } }, "claude-credits", false);
    const id = client({ "x-claude-code-session-id": sid });
    expect(client({}, JSON.stringify({ session_id: sid }))).toBe(id);
    expect(client({}, "account_x_session_" + sid)).toBe(id);
    expect(client({ "x-client-request-id": "changing" }, "one-user")).toBeNull();
    expect(claudeCreditSessionKey("first", "fable", id)).not.toBe(claudeCreditSessionKey("second", "fable", id));
    expect(claudeCreditSessionKey("first", "fable", null)).toBeNull();
  });
  it("retains the earliest routable key reset and clears its backoff only on a later success", async () => {
    const now = Date.now(), until = now + 20_000, model = "claude-fable-5-2";
    await saveClaudeCreditLink(link);
    const revision = (await eligibleClaudeCreditKeys([key])).get(key.id);
    await noteClaudeCreditCapacity(key.id, revision, model, { status: 429, resetsAtMs: until }, now);
    const cooldowns = new Map();
    expect((await eligibleClaudeCreditKeys([key], now, { model, cooldowns })).size).toBe(0);
    expect(cooldowns.get(key.id)).toBe(new Date(until).toISOString());
    const success = { provider: "anthropic", connectionId: key.id, claudeCreditRevision: revision, model, status: "ok" };
    debitClaudeCredit(db, { ...success, timestamp: new Date(until - 1).toISOString() });
    expect((await claudeCreditDashboard([key, oauth])).links[0].status).toBe("cooldown");
    debitClaudeCredit(db, { ...success, timestamp: new Date(until + 1).toISOString() });
    expect((await claudeCreditDashboard([key, oauth])).links[0].status).toBe("online");
    await suspendClaudeCredits(key.id, revision, "balance", now);
    cooldowns.clear();
    await eligibleClaudeCreditKeys([key], now, { model, cooldowns });
    expect(cooldowns.size).toBe(0);
  });
  it("keeps the same request until the first short reset when OAuth is also exhausted", async () => {
    const attempts = [], until = Date.now() + 35;
    const response = await routeClaudeCredits(async (provider, stage) => {
      attempts.push([provider, stage.requestId, Date.now()]);
      if (attempts.length === 3) return new Response("OK");
      Object.assign(stage, { exhausted: true, canFallback: true, retryAt: provider === "anthropic" ? until : until + 7200_000 });
      return new Response(null, { status: 503 });
    });
    expect(attempts.map(a => a[0])).toEqual(["anthropic", "claude", "anthropic"]);
    expect(new Set(attempts.map(a => a[1])).size).toBe(1);
    expect(attempts[2][2]).toBeGreaterThanOrEqual(until);
    expect(response.headers.get("x-9router-serving-provider")).toBe("anthropic");
    expect(await response.text()).toBe("OK");
  });
  it.each(["anthropic", "claude"])("returns the earlier reset from %s when it exceeds the wait budget", async first => {
    const soon = Date.now() + FABLE_POOL_WAIT_MS + 10_000;
    const run = vi.fn(async (provider, stage) => {
      Object.assign(stage, { canFallback: true, exhausted: true, retryAt: provider === first ? soon : soon + 7200_000 });
      return new Response(null, { status: 503 });
    });
    const response = await routeClaudeCredits(run);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBe(Math.ceil((soon - Date.now()) / 1000));
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("does not replay an accepted subscription response or a cancelled waiting request", async () => {
    const controller = new AbortController();
    const run = vi.fn(async (provider, stage) => {
      if (provider === "anthropic") {
        Object.assign(stage, { canFallback: true, retryAt: Date.now() + 5000 });
        return new Response(null, { status: 503 });
      }
      return new Response("interrupted", { status: 502 });
    });
    expect((await routeClaudeCredits(run)).status).toBe(502);
    expect(run).toHaveBeenCalledTimes(2);
    const waiting = vi.fn(async (provider, stage) => {
      Object.assign(stage, { canFallback: true, exhausted: true, retryAt: Date.now() + 5000 });
      if (provider === "claude") setTimeout(() => controller.abort(), 5);
      return new Response(null, { status: 503 });
    });
    expect((await routeClaudeCredits(waiting, controller.signal)).status).toBe(499);
    expect(waiting).toHaveBeenCalledTimes(2);
  });
  it("uses only authenticated model discovery to validate a key", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ data: [] })).mockResolvedValueOnce(new Response(null,{status:429}));
    expect((await validateAnthropicKey(key.apiKey,fetcher)).valid).toBe(true);
    expect((await validateAnthropicKey(key.apiKey,fetcher)).valid).toBe(false);
    expect(fetcher.mock.calls[0][0]).toMatch(/\/v1\/models/);
    expect(fetcher.mock.calls[0][1].headers["x-api-key"]).toBe(key.apiKey);
  });
  it("preserves Claude Code, explicit OAuth routes and organization-bound files", () => {
    const fable = "claude-fable-5-2";
    const allowed = (name, headers = {}, body = {}, resolved = fable) => canUseClaudeCredits(name, resolved, headers, body);
    expect(allowed(fable)).toBe(true);
    expect(allowed("cc/" + fable, {}, {}, fable + "(high)")).toBe(true);
    expect(allowed("claude/" + fable)).toBe(false);
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "unknown", "claude-fable-5-2/opus"]) {
      expect(allowed("cc/" + fable, {}, {}, model)).toBe(false);
    }
    for (const runtime of ["sdk-ts", "sdk-py"]) {
      expect(allowed(fable, { "user-agent": `claude-cli/2.1.327 (external, ${runtime}, agent-sdk/0.2.0)`, "x-app": "cli" })).toBe(true);
    }
    for (const ua of ["claude-cli", "claude-cli/2.1.327 (external, cli)", "claude-cli/2.1.327 (external, sdk-cli)"]) {
      expect(allowed(fable, { "user-agent": ua })).toBe(false);
    }
    expect(allowed(fable, {}, { messages: [{ content: [{ source: { file_id: "file" } }] }] })).toBe(false);
  });
  it("falls back only for identified pre-response failures and reports the serving provider", async () => {
    expect(claudeCreditFailure({ status:400, upstreamError:{}, error:"Your credit balance is too low" })).toBe("balance");
    expect(claudeCreditFailure({ status:400, upstreamError:{}, error:"Invalid tool definition" })).toBeNull();
    expect(claudeCreditFailure({ status:429, fallbackSafe:false, upstreamError:{} })).toBeNull();
    const run = vi.fn(async (provider, outcome) => {
      if (provider === "anthropic") { outcome.canFallback = true; outcome.reason="api-balance"; return new Response(null,{status:400}); }
      return new Response("OK");
    });
    const response = await routeClaudeCredits(run);
    expect(run.mock.calls.map(c=>c[0])).toEqual(["anthropic","claude"]);
    expect(response.headers.get("x-9router-fallback-reason")).toBe("api-balance");
    const unknown=vi.fn(async()=>new Response(null,{status:400}));
    await routeClaudeCredits(unknown);
    expect(unknown).toHaveBeenCalledTimes(1);
  });
});

import { beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { canUseClaudeCredits, claudeCreditFailure, routeClaudeCredits, validateAnthropicKey } from "../../open-sse/services/claudeCredits.js";
import { CREDIT_RECHECK_MS } from "../../open-sse/config/claudeCredits.js";

const { state } = vi.hoisted(() => ({ state: {} }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.adapter }));
const { saveClaudeCreditLink, eligibleClaudeCreditKeys, suspendClaudeCredits, debitClaudeCredit, claudeCreditDashboard } =
  await import("@/lib/db/repos/claudeCreditsRepo.js");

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
  transaction(fn) { memory.exec("BEGIN"); try { fn(); memory.exec("COMMIT"); } catch (error) { memory.exec("ROLLBACK"); throw error; } },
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
  it("rechecks a provider-enforced balance without reopening a replaced link", async () => {
    await saveClaudeCreditLink(link);
    const rev = (await eligibleClaudeCreditKeys([key])).get(key.id);
    await suspendClaudeCredits(key.id, rev);
    expect((await eligibleClaudeCreditKeys([key])).size).toBe(0);
    expect((await eligibleClaudeCreditKeys([key], Date.now()+CREDIT_RECHECK_MS+1)).size).toBe(1);
    await saveClaudeCreditLink(link);
    await suspendClaudeCredits(key.id, rev);
    expect((await eligibleClaudeCreditKeys([key])).size).toBe(1);
    await saveClaudeCreditLink({ ...link, action: "unlink" });
    expect((await eligibleClaudeCreditKeys([key])).size).toBe(0);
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

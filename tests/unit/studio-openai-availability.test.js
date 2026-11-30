import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { probeOpenaiKey } from "../../open-sse/services/openaiAvailabilityProbe.js";
import { API_RECOVERY_INTERVAL_MS as WEEK, API_PROBE_LEASE_MS } from "../../open-sse/config/apiAvailability.js";

const now = Date.parse("2026-11-30T18:00:00Z");
const iso = time => new Date(time).toISOString();
const priorData = process.env.DATA_DIR;
let db, adapter, health, migrate, worker, route, directory;
beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "openai-availability-"));
  process.env.DATA_DIR = directory;
  vi.resetModules();
  db = await import("@/lib/localDb");
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  health = await import("@/lib/studio/openaiAvailability.js");
  worker = await import("@/lib/studio/openaiRecovery.js");
  route = await import("../../src/app/api/studio/openai-pool/route.js");
  ({ migrateOpenaiAvailability: migrate } = await import("@/lib/db/migrations/002-openai-availability.js"));
});
beforeEach(() => { adapter.run("DELETE FROM providerConnections"); });
afterAll(() => {
  if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
  fs.rmSync(directory, { recursive: true, force: true });
});
const account = (name, isActive = true) => db.createProviderConnection({ provider: "openai", authType: "apikey", name, apiKey: "test-" + name, isActive });
const ok = { ok: true, status: 200, model: "gpt-7-nano-2027-07-01", usage: { input_tokens: 4, output_tokens: 1 } };

describe("persisted availability", () => {
  it("removes grants, billing admin keys and the checkpoint and retains actual failure dates, identities and pausing", async () => {
    const api = await account("previously offline"); const paused = await account("paused", false);
    const other = await db.createProviderConnection({ provider: "codex", authType: "oauth", name: "subscription", accessToken: "unrelated" });
    const otherBefore = await db.getProviderConnectionById(other.id);
    const legacy = { studioOpenaiAdmin: { key: "admin-fixture", grants: [{ amount: 100 }] }, studioOpenaiAdminRev: "legacy",
      studioOpenaiOverage: { enabled: true }, studioBillingState: { status: "blocked", code: "insufficient_quota", blockedAt: iso(now - WEEK) } };
    for (const c of [api, paused]) await db.updateProviderConnection(c.id, legacy);
    adapter.run("INSERT OR REPLACE INTO _meta(key,value) VALUES('studioOpenaiCredits','fixture')");
    migrate(adapter, now); migrate(adapter, now);
    const saved = await db.getProviderConnectionById(api.id);
    expect(saved).toMatchObject({ id: api.id, apiKey: api.apiKey, priority: api.priority, studioOpenaiFallbackOnly: true,
      studioOpenaiAvailability: { status: "offline", offlineAt: iso(now - WEEK), nextCheckAt: iso(now) } });
    for (const k of Object.keys(legacy)) expect(saved).not.toHaveProperty(k);
    expect(adapter.get("SELECT value FROM _meta WHERE key='studioOpenaiCredits'")).toBeFalsy();
    expect(await db.getProviderConnectionById(other.id)).toEqual(otherBefore);
    expect((await db.getProviderConnectionById(paused.id)).isActive).toBe(false);
    const claimed = await health.claimOpenaiProbe(now);
    expect(claimed.id).toBe(api.id);
    await health.finishOpenaiProbe(claimed, ok, now);
    expect(await health.claimOpenaiProbe(now)).toBeNull();
    const view = await (await route.GET()).json();
    expect(view.accounts.find(a => a.id === api.id)).toMatchObject({ status: "online", nextCheckAt: null });
    const serialized = JSON.stringify(view);
    for (const secret of ["admin-fixture", api.apiKey, "grants", "balanceUsd", "studioOpenaiProbeLease"]) expect(serialized).not.toContain(secret);
  });

  it("migrates a legacy settings export imported into a running gateway", async () => {
    const a = await account("imported");
    await db.importDb({ providerConnections: [{ ...a, studioOpenaiAdmin: { key: "obsolete" },
      studioBillingState: { status: "retry", blockedAt: iso(now-WEEK) } }] });
    const saved = await db.getProviderConnectionById(a.id);
    expect(saved).not.toHaveProperty("studioOpenaiAdmin");
    expect(saved.studioOpenaiAvailability.status).toBe("offline");
    expect(await health.claimOpenaiProbe(Date.now()+10)).toMatchObject({ id: a.id, apiKey: a.apiKey });
  });

  it("holds a key for seven days, claims it once across concurrent scans and repeats exactly seven days after a refusal", async () => {
    const a = await account("held");
    await health.suspendOpenaiConnection(a, "billing", "insufficient_quota", 429, now);
    expect(await health.claimOpenaiProbe(now + WEEK - 1)).toBeNull();
    const claims = (await Promise.all(Array.from({length: 8}, () => health.claimOpenaiProbe(now + WEEK)))).filter(Boolean);
    expect(claims).toHaveLength(1);
    await health.finishOpenaiProbe(claims[0], { ok: false, reason: "billing", status: 429, code: "credit_balance_exhausted" }, now + WEEK + 1);
    const state = (await db.getProviderConnectionById(a.id)).studioOpenaiAvailability;
    expect(state).toMatchObject({ offlineAt: iso(now), nextCheckAt: iso(now + 2 * WEEK + 1), lastCheckedAt: iso(now + WEEK + 1) });
  });

  it("honors a temporary Retry-After, preserves other model locks, and refuses a stale completion from an expired lease", async () => {
    const a = await account("retry"); await health.suspendOpenaiConnection(a, "billing", "insufficient_quota", 429, now);
    const first = await health.claimOpenaiProbe(now + WEEK);
    const second = await health.claimOpenaiProbe(now + WEEK + API_PROBE_LEASE_MS);
    expect(await health.finishOpenaiProbe(first, ok, now + WEEK)).toBe(false);
    const next = now + WEEK + 600000;
    await health.finishOpenaiProbe(second, { ok: false, status: 429, reason: "capacity", resetsAtMs: next }, now + WEEK + API_PROBE_LEASE_MS);
    expect(await health.claimOpenaiProbe(next-1)).toBeNull();
    const lock = "2099-01-01T00:00:00Z";
    await db.updateProviderConnection(a.id, { "modelLock_gpt-6.1-sol@ultrafast": lock });
    expect(await health.finishOpenaiProbe(await health.claimOpenaiProbe(next), ok, next)).toBe(true);
    expect(await db.getProviderConnectionById(a.id)).toMatchObject({ studioOpenaiAvailability: { status: "online", nextCheckAt: null },
      "modelLock_gpt-6.1-sol@ultrafast": lock });
  });

  it("a live refusal wins over an earlier in-flight probe and changing or pausing a key invalidates its lease", async () => {
    const a = await account("rotate"); const initial = await health.claimOpenaiProbe(now);
    await health.suspendOpenaiConnection(a, "credentials", "invalid_api_key", 401, now);
    expect(await health.finishOpenaiProbe(initial, ok, now)).toBe(false);
    const old = await health.claimOpenaiProbe(now+WEEK);
    await db.updateProviderConnection(a.id, { apiKey: "replacement-fixture" });
    expect(await health.finishOpenaiProbe(old, ok, now+WEEK)).toBe(false);
    const fresh = await health.claimOpenaiProbe(now+WEEK);
    await db.updateProviderConnection(a.id, { isActive: false });
    await db.updateProviderConnection(a.id, { isActive: true });
    expect(await health.finishOpenaiProbe(fresh, ok, now+WEEK)).toBe(false);
  });

  it("runs the due queue through the low-cost probe and records metered usage separately", async () => {
    const a = await account("ready"); await account("paused", false);
    const probe = vi.fn(async () => ok), meter = vi.fn();
    await worker.runOpenaiRecovery({ probe, recordUsage: meter, draining: () => false });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(meter).toHaveBeenCalledWith(expect.objectContaining({ connectionId: a.id, provider: "openai", endpoint: "openai-availability", tokens: ok.usage }));
    expect((await db.getProviderConnectionById(a.id)).studioOpenaiAvailability.status).toBe("online");
    const response = await route.POST(new Request("http://test", { method: "POST", body: JSON.stringify({ action: "set-grants", connectionId: a.id, grants: [] }) }));
    expect(response.status).toBe(400);
  });
});

function catalog(models) { return Response.json({ data: models.map(id => ({ id })) }); }
function completed(model) { return Response.json({ object: "response", status: "completed", model, output: [
  { type: "message", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 3, output_tokens: 1 } }); }
const rejected = (code, status, param) => Response.json({ error: { code, param } }, { status, headers: { "retry-after": "120" } });
describe("low-cost model discovery", () => {
  it("uses the same inference key for listing and completion, skips specialist models and can replace a retired model", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(catalog(["gpt-7-nano", "gpt-4o-mini", "gpt-audio-mini", "gpt-5-pro"]))
      .mockResolvedValueOnce(rejected("model_not_found", 404, "model")).mockResolvedValueOnce(completed("gpt-4o-mini-2024-07-18"));
    expect(await probeOpenaiKey("test-key", fetcher)).toMatchObject({ ok: true, model: "gpt-4o-mini-2024-07-18" });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/v1/models","/v1/responses","/v1/responses"]);
    for (const [, opts] of fetcher.mock.calls) expect(opts.headers.Authorization).toBe("Bearer test-key");
    const bodies = fetcher.mock.calls.slice(1).map(([, opts]) => JSON.parse(opts.body));
    expect(bodies.map(b => b.model)).toEqual(["gpt-7-nano","gpt-4o-mini"]);
    expect(bodies[0].reasoning).toEqual({ effort: "low" });
    expect(bodies[1].reasoning).toBeUndefined();
    for (const b of bodies) expect(b).toMatchObject({ max_output_tokens: 32, store: false, service_tier: "default", stream: false });
  });
  it("requires actual inference and respects billing refusals and temporary capacity separately", async () => {
    for (const [code, reason] of [["insufficient_quota","billing"],["rate_limit_exceeded","capacity"]]) {
      const fetcher = vi.fn().mockResolvedValueOnce(catalog(["gpt-5.4-nano","gpt-4o-mini"])).mockResolvedValueOnce(rejected(code,429));
      expect(await probeOpenaiKey("fixture",fetcher)).toMatchObject({ ok: false, status: 429, reason, code });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetcher.mock.calls[1][1].body).reasoning).toEqual({ effort: "low" });
    }
    expect(await probeOpenaiKey("fixture", async () => catalog(["gpt-7-pro","gpt-4o-mini-transcribe"]))).toMatchObject({ ok: false, reason: "model" });
    const fetcher = vi.fn().mockResolvedValueOnce(catalog(["gpt-4o-mini"])).mockResolvedValueOnce(Response.json({ status:"completed", output: [] }));
    expect((await probeOpenaiKey("fixture",fetcher)).ok).toBe(false);
  });
});

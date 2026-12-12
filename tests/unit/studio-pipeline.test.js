import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import * as transport from "../../open-sse/utils/proxyFetch.js";
import * as speedHealth from "@/lib/studio/ultrafastHealth.js";
import * as quotaReserve from "@/lib/studio/codexQuotaReserve.js";
import { CODEX_TURN_STATE_HEADER } from "../../open-sse/config/studioControls.js";
const fx = vi.hoisted(() => ({ accounts: [], sent: [], events: [], failFirst: false, reportedTier: null, usage: null, realCodex: false }));
vi.mock("@/lib/db/repos/claudeCreditsRepo.js", async importOriginal => ({
  ...await importOriginal(),
  admitClaudeCreditAttempt: async () => null,
  hasClaudeCreditLinks: async () => fx.creditLinked,
  eligibleClaudeCreditKeys: async () => new Map(fx.creditBlocked ? [] : [["grant-key", "revision"]]),
  suspendClaudeCredits: async () => { fx.creditBlocked = true; },
  noteClaudeCreditCapacity: async () => {},
}));
vi.mock("../../open-sse/services/usage/claude.js", () => ({ getClaudeUsage: async token => fx.usageByToken?.[token] || fx.usage }));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, providerThinking: { codex: { mode: "low" } }, studioClaudeFastAccount: fx.fastAccount, studioClaudeFableConnectionId: fx.oldPin, studioClaudeFableStandardExtraUsageAccount: fx.standardFable, studioClaudeFableStandardExtraUsageBackup: fx.standardBackup, ...(fx.fastAccounts && { studioClaudeExtraUsageAccounts: fx.fastAccounts }) }),
  getProviderConnections: async (filter = {}) => fx.accounts.filter(c => !filter.provider || c.provider === filter.provider),
  getProviderConnectionById: async id => fx.accounts.find(c => c.id === id),
  updateProviderConnection: async (id, fields) => Object.assign(fx.accounts.find(c => c.id === id), fields),
  getModelAliases: async () => ({}), getComboByName: async () => null,
  getProviderNodes: async () => [], getCustomModels: async () => [], getCombos: async () => [],
  getProxyPools: async () => [], validateApiKey: async () => true,
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}), pickProxyPoolId: vi.fn() }));
vi.mock("@/lib/studio/capabilities", () => ({ refreshOpenaiControlCapabilities: async () => { throw new Error("Codex must not refresh account capabilities"); } }));
vi.mock("@/lib/studio/audit.js", () => ({ isControlDraining: () => false, recordControl: async e => fx.events.push(e) }));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: async () => null, enforceKeyAccess: async () => null, filterAdapterModels: async (_ctx, models) => models }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_p, c) => c, updateProviderCredentials: vi.fn() }));
vi.mock("@/lib/usageDb.js", () => ({ trackPendingRequest: vi.fn(), appendRequestLog: async () => {}, saveRequestDetail: async () => {}, saveRequestUsage: async () => {} }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({ createRequestLogger: async () => ({ logClientRawRequest() {}, logRawRequest() {}, logTargetRequest() {}, logProviderResponse() {}, logConvertedResponse() {}, logError() {} }) }));
vi.mock("../../open-sse/executors/index.js", async () => {
  const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
  const { assertOutboundControls } = await import("../../open-sse/services/studioControls.js");
  return { getExecutor: () => fx.realCodex ? new CodexExecutor() : ({ noAuth: true, async execute(args) {
    const isClaude = args.model.startsWith("claude-");
    const body = isClaude ? args.body : new CodexExecutor().transformRequest(args.model, args.body, true, args.credentials);
    assertOutboundControls(body, args.credentials.studioControls);
    fx.sent.push({ account: args.credentials.connectionId, body: structuredClone(body) });
    if (fx.astraRejection && args.credentials.connectionId === "one") return {
      transformedBody:body, response:Response.json({ error:fx.astraRejection },{status:400}) };
    if (fx.standardRefusal && args.credentials.connectionId === "primary") {
      const type = { 402: "billing_error", 429: "rate_limit_error", 503: "overloaded_error" }[fx.standardRefusal];
      return { transformedBody: body, response: Response.json({ error: { type, message: type } }, { status: fx.standardRefusal }) };
    }
    if (fx.fastRefusal && args.credentials.connectionId === "fastA") return { transformedBody: body,
      response: Response.json({ error: { type: "invalid_request_error", message: "Extra usage is disabled" } }, { status: 400 }) };
    if (fx.creditRefusal && args.credentials.connectionId === "grant-key") return { transformedBody: body,
      response: Response.json({ error: { type: "invalid_request_error", message: "Your credit balance is too low" } }, { status: 400 }) };
    if (fx.failFirst && fx.sent.length === 1) return { transformedBody: body, response: Response.json({ error: { message: "Rate limit reached" } }, { status: 429 }) };
    if (isClaude) return { transformedBody: body, response: Response.json({ id: "test", type: "message", role: "assistant", model: args.model,
      content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1, ...(body.speed ? { speed: body.speed } : {}) } }) };
    const payload = { type: "response.completed", response: { id: "test", status: "completed", service_tier: fx.reportedTier || body.service_tier, reasoning: body.reasoning, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 1, output_tokens: 1 } } };
    return { transformedBody: body, response: new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } }) };
  } }) };
});
const { handleChat } = await import("../../src/sse/handlers/chat.js");
beforeEach(() => {
  fx.astraRejection = null; fx.sent = []; fx.events = []; fx.failFirst = false; fx.reportedTier = null; fx.usage = null;
  fx.realCodex = false; fx.creditLinked = false; fx.creditRefusal = false; fx.creditBlocked = false;
  fx.fastRefusal = false; fx.fastAccount = null; fx.fastAccounts = null; fx.usageByToken = null; fx.oldPin = null; fx.standardFable = null;
  fx.standardBackup = null; fx.standardRefusal = null;
  fx.accounts = ["one", "two"].map(id => ({ id, provider: "codex", isActive: true, accessToken: "fixture" }));
});

describe("Codex turn-state through the Studio Responses route", () => {
  const model = "cx/gpt-6.2-sol@ultrafast";
  const markerA = "opaque.A+/==";
  const markerB = "opaque.B+/==";
  let replies, sent, session;

  beforeEach(() => {
    fx.realCodex = true;
    for (const account of fx.accounts) account.providerSpecificData = { workspaceId: account.id };
    session = crypto.randomUUID();
    replies = [];
    sent = [];
    vi.spyOn(transport, "proxyAwareFetch").mockImplementation(async (_url, init) => {
      const headers = new Headers(init.headers);
      sent.push({ account: headers.get("chatgpt-account-id"), state: headers.get(CODEX_TURN_STATE_HEADER), hint: headers.get("x-codex-routing-hint") });
      const reply = replies.shift();
      if (!reply) throw new Error("Unexpected provider call");
      const responseHeaders = new Headers({ "content-type": "text/event-stream" });
      if (reply.state) responseHeaders.set(CODEX_TURN_STATE_HEADER, reply.state);
      if (reply.status) return Response.json({ error: { message: "Rate limit reached" } }, { status: reply.status, headers: responseHeaders });
      const completed = { type: "response.completed", response: { id: "resp_test", model: "gpt-6.2-sol",
        status: "completed", service_tier: "ultrafast", output: [{ type: "message", role: "assistant",
          content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 1, output_tokens: 1 } } };
      return new Response("data: " + JSON.stringify(completed) + "\n\n", { headers: responseHeaders });
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  async function call({ state, stream = true, thread = session, key = "client-one", turn = "turn-one", path = "responses" } = {}) {
    const headers = new Headers({ "content-type": "application/json", session_id: thread,
      authorization: "Bearer " + key, "x-codex-turn-metadata": JSON.stringify({ turn_id: turn }) });
    if (state) headers.set(CODEX_TURN_STATE_HEADER, state);
    const input = path === "responses" ? { input: "Return OK" } : { messages: [{ role: "user", content: "Return OK" }] };
    const response = await handleChat(new Request("http://localhost/v1/" + path, {
      method: "POST", headers, body: JSON.stringify({ model, stream, ...input }),
    }));
    expect(response.status).toBe(200);
    await response.text();
    if (response.headers.has(CODEX_TURN_STATE_HEADER)) {
      expect(response.headers.get("access-control-expose-headers")).toContain(CODEX_TURN_STATE_HEADER);
    }
    return response.headers.get(CODEX_TURN_STATE_HEADER);
  }

  it.each([true, false])("passes an issued marker unchanged and prefers its eligible owner (stream=%s)", async stream => {
    replies.push({ state: markerA }, {}, {});
    expect(await call({ stream })).toBe(markerA);
    fx.accounts.reverse();
    expect(await call({ state: markerA, stream })).toBeNull();
    await call({ stream });
    expect(sent.map(r => [r.account, r.state])).toEqual([["one", null], ["one", markerA], ["two", null]]);
    expect(sent.every(r => r.hint === "model=gpt-6.2-sol;tier=ultrafast")).toBe(true);
    expect(fx.events).toContainEqual(expect.objectContaining({ state: "outbound", sentTurnState: true, receivedTurnState: false }));
  });

  it("rotates an unavailable owner without replaying its marker, including clients that keep echoing the first value", async () => {
    replies.push({ state: markerA }, { status: 429, state: "error-marker" }, { state: markerB }, {}, {});
    await call();
    expect(await call({ state: markerA })).toBe(markerB);
    await call({ state: markerA });
    await call({ state: markerB });
    expect(sent.map(r => [r.account, r.state])).toEqual([
      ["one", null], ["one", markerA], ["two", null], ["two", markerB], ["two", markerB],
    ]);
  });

  it("echoes a marker received before a same-account transport retry", async () => {
    replies.push({ status: 503, state: markerA }, {});
    expect(await call()).toBe(markerA);
    expect(sent.map(r => [r.account, r.state])).toEqual([["one", null], ["one", markerA]]);
  }, 20000);

  it("isolates fresh turns, different clients or sessions, changed OAuth workspaces and translated routes", async () => {
    replies.push({ state: markerA }, {}, {}, {}, {}, {}, { state: "translated-marker" });
    await call();
    await call({ state: "never-issued" });
    await call({ state: markerA, thread: "another-session" });
    await call({ state: markerA, key: "another-client" });
    await call({ state: markerA, turn: "next-turn" });
    fx.accounts[0].providerSpecificData.workspaceId = "reauthenticated-workspace";
    await call({ state: markerA });
    expect(await call({ state: markerA, path: "chat/completions" })).toBeNull();
    expect(sent.map(r => r.state)).toEqual(Array(7).fill(null));
  });
});
describe("Ultrafast admission through the Studio route", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(["standard","fast","ultrafast"])("keeps the Codex quota reserve out of %s routing and lets a funded internal ping through",async speed=>{
    vi.spyOn(quotaReserve,"reserveEnabled").mockReturnValue(true);
    vi.spyOn(quotaReserve,"prepareQuotaReserve").mockResolvedValue();
    const decisions={one:{admissionAvailable:false,held:true,pingAllowed:true},two:{admissionAvailable:true,held:false,pingAllowed:true}};
    vi.spyOn(quotaReserve,"readQuotaDecisions").mockResolvedValue(decisions);
    const route=()=>handleChat(new Request("http://local/v1/responses",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({model:"cx/gpt-6.2-sol@"+speed,input:"OK",stream:true})}));
    const good=await route();expect(good.status).toBe(200);await good.text();expect(fx.sent.map(r=>r.account)).toEqual(["two"]);
    decisions.two={...decisions.one,pingAllowed:false};
    const empty=await route();expect(empty.status).toBe(503);expect(empty.headers.get("retry-after")).toBe("30");
    expect(empty.headers.get("x-9router-codex-quota")).toBe("reserved");expect(fx.sent).toHaveLength(1);
    const { getProviderCredentials }=await import("@/sse/services/auth.js");
    const select=id=>getProviderCredentials("codex",null,"gpt-6.2-sol",{ultrafastProbeConnectionId:id,
      requestControls:{provider:"codex",model:"gpt-6.2-sol",tier:"ultrafast",effort:"low"}});
    expect((await select("one")).connectionId).toBe("one");expect((await select("two")).quotaReserveUnavailable).toBe(true);
  });
  it("never refuses Ultrafast for speed: slow accounts serve instead of returning 503", async () => {
    vi.spyOn(speedHealth,"monitorsUltrafast").mockImplementation(c=>c?.tier === "ultrafast");
    vi.spyOn(speedHealth,"rankUltrafastAccounts").mockResolvedValue(new Map([["one",2],["two",2]]));
    const request = speed => new Request("http://local/v1/responses", { method:"POST", headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ model:"cx/gpt-6.2-sol@"+speed, input:"OK",stream:true }) });
    const served = await handleChat(request("ultrafast"));
    expect(served.status).toBe(200);await served.text();
    expect(served.headers.get("x-9router-ultrafast-health")).toBeNull();
    expect(fx.sent.map(r=>r.account)).toEqual(["one"]);
    expect(fx.sent[0].body.service_tier).toBe("ultrafast");
  });
  it("prefers a speed-qualified account over an earlier slow one", async () => {
    vi.spyOn(speedHealth,"monitorsUltrafast").mockImplementation(c=>c?.tier === "ultrafast");
    vi.spyOn(speedHealth,"rankUltrafastAccounts").mockResolvedValue(new Map([["one",2],["two",0]]));
    const response = await handleChat(new Request("http://local/v1/responses", { method:"POST", headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ model:"cx/gpt-6.2-sol@ultrafast", input:"OK",stream:true }) }));
    expect(response.status).toBe(200);await response.text();expect(fx.sent.map(r=>r.account)).toEqual(["two"]);
  });
  it("uses normal order when speed data is unavailable instead of refusing", async () => {
    vi.spyOn(speedHealth,"monitorsUltrafast").mockImplementation(c=>c?.tier === "ultrafast");
    vi.spyOn(speedHealth,"rankUltrafastAccounts").mockRejectedValue(new Error("fixture"));
    const response = await handleChat(new Request("http://local/v1/responses", { method:"POST", headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ model:"cx/gpt-6.2-sol@ultrafast", input:"OK",stream:true }) }));
    expect(response.status).toBe(200);await response.text();expect(fx.sent.map(r=>r.account)).toEqual(["one"]);
  });
  it("keeps recovery probes pinned to the one named eligible account even when the regular pool has alternatives", async () => {
    vi.spyOn(speedHealth,"monitorsUltrafast").mockReturnValue(true);
    vi.spyOn(speedHealth,"rankUltrafastAccounts").mockResolvedValue(new Map([["one",0],["two",2]]));
    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const select = id => getProviderCredentials("codex",null,"gpt-6.2-sol",{ ultrafastProbeConnectionId:id,
      requestControls:{ provider:"codex",model:"gpt-6.2-sol",tier:"ultrafast",effort:"low" } });
    expect((await select("two")).connectionId).toBe("two");
    expect((await select("missing"))?.connectionId).toBeUndefined();
  });
});
describe("Studio client-to-provider pipeline", () => {
  it("uses the paired promotional key first and retains the same model and effort on billing fallback", async () => {
    fx.creditLinked = true;
    fx.accounts = [
      { id: "unrelated", provider: "anthropic", isActive: true, apiKey: "other-fixture" },
      { id: "grant-key", provider: "anthropic", isActive: true, apiKey: "credit-fixture" },
      { id: "subscriber", provider: "claude", isActive: true, accessToken: "oauth-fixture" },
    ];
    const send = () => handleChat(new Request("http://localhost/v1/messages", { method: "POST",
      headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.327 (external, sdk-ts, agent-sdk/0.2.0)", "x-app": "cli" }, body: JSON.stringify({
        model: "cc/claude-fable-5-2@standard(high)", stream: false, messages: [{ role: "user", content: "Hi" }], max_tokens: 12,
      }) }));
    const first = await send();
    expect(first.headers.get("x-9router-serving-provider")).toBe("anthropic");
    expect(await first.text()).toContain("OK");
    fx.creditRefusal = true;
    const fallback = await send();
    expect(fallback.headers.get("x-9router-serving-provider")).toBe("claude");
    expect(fallback.headers.get("x-9router-fallback-reason")).toBe("api-balance");
    expect(await fallback.text()).toContain("OK");
    await (await send()).text();
    expect(fx.sent.map(r => r.account)).toEqual(["grant-key", "grant-key", "subscriber", "subscriber"]);
    for (const r of fx.sent) expect(r.body).toMatchObject({ model: "claude-fable-5-2", output_config: { effort: "high" } });
  });
  it("keeps bare and cc/ non-Fable models on subscriptions and refuses direct API attempts without sending them", async () => {
    vi.stubEnv("STUDIO_CURATED_CATALOG", "1");
    try {
      fx.creditLinked = true;
      fx.usage = { quotas: { "weekly (7d)": { remainingPercentage: 40 } }, extraUsage: null };
      fx.accounts = [
        { id: "grant-key", provider: "anthropic", isActive: true, apiKey: "fixture" },
        { id: "subscriber", provider: "claude", authType: "oauth", isActive: true, accessToken: "fixture" },
      ];
      const send = model => handleChat(new Request("http://localhost/v1/messages", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({
          model, stream: false, max_tokens: 12, messages: [{ role: "user", content: "Hi" }],
        }) }));
      for (const model of ["claude-opus-5-5", "cc/claude-opus-5-5@standard(high)", "claude-sonnet-5-5"]) {
        const response = await send(model);
        expect(response.status).toBe(200);
        await response.text();
      }
      for (const model of ["anthropic/claude-opus-5-5", "anthropic/claude-haiku-5-5"]) {
        const response = await send(model);
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("reserves the Anthropic API for Fable");
      }
      expect(fx.sent.map(r => r.account)).toEqual(["subscriber", "subscriber", "subscriber"]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("serves Fast only on the designated OAuth account, including native speed fields and linked API keys", async () => {
    vi.stubEnv("STUDIO_CURATED_CATALOG", "1");
    try {
      fx.creditLinked = true;
      fx.usage = { quotas: { "weekly (7d)": { remainingPercentage: 40 } }, extraUsage: null };
      fx.fastAccount = { connectionId: "fast-owner", accountUuid: "account-fixture" };
      fx.accounts = [
        { id: "grant-key", provider: "anthropic", authType: "apikey", isActive: true, apiKey: "fixture" },
        { id: "other", provider: "claude", authType: "oauth", isActive: true, accessToken: "fixture" },
        { id: "fast-owner", provider: "claude", authType: "oauth", isActive: true, accessToken: "fixture" },
      ];
      fx.oldPin = "fast-owner";
      fx.accounts[2].accessToken = "fast-token";
      fx.usageByToken = { "fast-token": { ...fx.usage, extraUsage: { is_enabled: true, monthly_limit: 100, used_credits: 30 } } };
      const send = (model, speed) => handleChat(new Request("http://localhost/v1/messages", { method: "POST",
        headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.327 (external, sdk-ts, agent-sdk/0.2.0)" },
        body: JSON.stringify({ model, speed, stream: false, messages: [{ role: "user", content: "One word." }], max_tokens: 12 }),
      }));
      for (const base of ["claude-opus-5-5", "claude-fable-5-2"]) {
        for (const [model, speed] of [[base + "@fast", undefined], ["cc/" + base + "@fast(high)", undefined], [base, "fast"]]) {
          const response = await send(model, speed);
          expect(response.status).toBe(200);
          expect(response.headers.get("x-9router-route-policy")).toBe("claude-fast-extra-usage");
          expect((await response.json()).model).toBe(speed ? base : base + "@fast");
          expect(fx.sent.at(-1)).toMatchObject({ account: "fast-owner", body: { model: base, speed: "fast" } });
        }
      }
      fx.sent = []; fx.failFirst = true;
      const refused = await send("claude-fable-5-2@fast");
      expect(refused.status).toBe(503);
      expect(fx.sent.map(row => row.account)).toEqual(["fast-owner"]);
      fx.sent = []; fx.failFirst = false; fx.accounts[2].isActive = false;
      expect((await send("claude-fable-5-2@fast")).status).toBe(503);
      expect((await send("anthropic/claude-fable-5-2", "fast")).status).toBe(400);
      expect(fx.sent).toEqual([]);
      expect((await send("cc/claude-fable-5-2")).headers.get("x-9router-serving-provider")).toBe("claude");
      expect(fx.sent.map(row => row.account)).toEqual(["other"]);
    } finally { vi.unstubAllEnvs(); }
  });
  it("routes standard across included subscriptions and retries Fast only on funded selections", async () => {
    vi.stubEnv("STUDIO_CURATED_CATALOG", "1");
    try {
      const included = { extraUsage: null, quotas: { "weekly (7d)": { remainingPercentage: 75 },
        "weekly fable (7d)": { remainingPercentage: 50 } } };
      const funded = { ...included, extraUsage: { is_enabled: true, monthly_limit: 100, used_credits: 20 } };
      fx.creditLinked = true; fx.oldPin = "spent";
      fx.fastAccounts = ["spent", "fastA", "fastB"].map(connectionId => ({ connectionId, accountUuid: "uuid-" + connectionId }));
      const ids = ["spent", "unauthorizedPaid", "fableExhausted", "fastA", "fastB", "standardA", "standardB"];
      fx.accounts = ids.map(id => ({ id, provider: "claude", authType: "oauth", isActive: true, accessToken: id }));
      fx.usageByToken = { spent: { ...funded, extraUsage: { ...funded.extraUsage, used_credits: 100 } },
        unauthorizedPaid: funded, fastA: funded, fastB: funded, standardA: included, standardB: included,
        fableExhausted: { ...included, quotas: { ...included.quotas, "weekly fable (7d)": { remainingPercentage: 0 } } } };
      const send = model => handleChat(new Request("http://localhost/v1/messages", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 12,
          output_config: { effort: "max" }, messages: [{ role: "user", content: "Hi" }] }) }));
      fx.failFirst = true;
      let response = await send("claude-fable-5-2");
      expect(response.status).toBe(200);
      expect(response.headers.get("x-9router-route-policy")).toBe("claude-included-oauth");
      expect(fx.sent.map(r => r.account)).toEqual(["standardA", "standardB"]);
      expect(fx.sent.every(r => r.body.output_config.effort === "max")).toBe(true);
      fx.sent = [];
      fx.fastRefusal = true;
      response = await send("cc/claude-fable-5-2@fast(max)");
      expect(response.status).toBe(200);
      expect(response.headers.get("x-9router-route-policy")).toBe("claude-fast-extra-usage");
      expect(fx.sent.map(r => r.account)).toEqual(["fastA", "fastB"]);
      fx.usageByToken.fastB = fx.usageByToken.spent; fx.sent = []; fx.failFirst = false;
      expect((await send("claude-fable-5-2@fast")).status).toBe(503);
      expect(fx.sent).toEqual([]);
      fx.usageByToken.standardB = null;
      expect((await send("claude-fable-5-2")).status).toBe(503);
      expect(fx.sent).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });
  it("falls back from included Fable to the designated funded Standard account and preserves quota holds", async () => {
    vi.stubEnv("STUDIO_CURATED_CATALOG", "1");
    try {
      const model = "claude-fable-5-2";
      const reset = new Date(Date.now() + 86_400_000).toISOString();
      const exhausted = { quotas: { "weekly fable (7d)": { remainingPercentage: 0, resetAt: reset } }, extraUsage: null };
      const funded = { ...exhausted, extraUsage: { is_enabled: true, monthly_limit: 100, used_credits: 7 } };
      fx.usageByToken = { paid: funded, other: funded, included: { ...exhausted, quotas: { "weekly fable (7d)": { remainingPercentage: 30, resetAt: reset } } } };
      fx.accounts = ["other", "paid", "included"].map(id => ({ id, provider: "claude", authType: "oauth", isActive: true, accessToken: id }));
      fx.standardFable = { connectionId: "paid", accountUuid: "uuid-paid" };
      const account = fx.accounts[1];
      account["modelLock_" + model] = reset;
      account["claudeQuotaLock_" + model] = { expiry: reset, window: "weekly fable (7d)" };
      const send = m => handleChat(new Request("http://localhost/v1/messages", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ model: m, stream: false,
          max_tokens: 10, messages: [{ role: "user", content: "Hi" }] }) }));
      expect((await send(model)).headers.get("x-9router-route-policy")).toBe("claude-included-oauth");
      fx.usageByToken.included = exhausted;
      expect((await send("cc/" + model)).headers.get("x-9router-route-policy")).toBe("claude-standard-extra-usage");
      expect(fx.sent.map(r => r.account)).toEqual(["included", "paid"]);
      expect(fx.sent[1].body.speed).toBeUndefined();
      expect(account["modelLock_" + model]).toBe(reset);
      fx.accounts[2].isActive = false;
      expect((await send("cc/claude-opus-5-5")).status).toBe(503);
      account["modelLock_" + model + "@standard-extra-usage"] = reset;
      expect((await send(model)).status).toBe(503);
      delete account["modelLock_" + model + "@standard-extra-usage"];
      fx.usageByToken.paid = { ...funded, extraUsage: { ...funded.extraUsage, used_credits: 100 } };
      expect((await send(model)).status).toBe(503);
      expect(fx.sent).toHaveLength(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([402, 429, 503])("retries regular Fable on the verified backup after a primary HTTP %i", async status => {
    vi.stubEnv("STUDIO_CURATED_CATALOG", "1");
    try {
      const model = "claude-fable-5-2";
      const paid = { is_enabled: true, monthly_limit: 100, used_credits: 30, credits_can_pay: "yes" };
      const usage = { extraUsage: paid, quotas: { "weekly fable (7d)": { remainingPercentage: 0 } } };
      fx.accounts = ["other", "backup", "primary"].map(id => ({ id, provider: "claude", authType: "oauth", isActive: true, accessToken: id }));
      fx.standardFable = { connectionId: "primary", accountUuid: "uuid-primary" };
      fx.standardBackup = { connectionId: "backup", accountUuid: "uuid-backup" };
      fx.fastAccounts = [fx.standardFable, fx.standardBackup];
      fx.usageByToken = { primary: usage, backup: usage, other: usage };
      const send = () => handleChat(new Request("http://localhost/v1/messages", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 12,
          messages: [{ role: "user", content: "Hi" }] }) }));
      fx.standardRefusal = status;
      const response = await send();
      expect(response.status).toBe(200);
      expect(response.headers.get("x-9router-route-policy")).toBe("claude-standard-extra-usage");
      expect(fx.sent.map(attempt => attempt.account)).toEqual(["primary", "backup"]);
      expect(fx.sent.every(attempt => attempt.body.speed === undefined)).toBe(true);

      delete fx.accounts[2]["modelLock_" + model + "@standard-extra-usage"];
      fx.standardRefusal = null;
      fx.sent = [];
      fx.usageByToken.primary = { ...usage, extraUsage: { ...paid, used_credits: paid.monthly_limit } };
      expect((await send()).status).toBe(200);
      expect(fx.sent.map(attempt => attempt.account)).toEqual(["backup"]);
      fx.usageByToken.backup = { ...usage, extraUsage: { ...paid, credits_can_pay: "no" } };
      expect((await send()).status).toBe(503);
      expect(fx.sent).toHaveLength(1);
      fx.usageByToken.primary = usage;
      expect((await send()).status).toBe(200);
      expect(fx.sent.map(attempt => attempt.account)).toEqual(["backup", "primary"]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("rotates Claude after weekly exhaustion and skips it on subsequent requests", async () => {
    fx.accounts = ["one", "two"].map(id => ({ id, provider: "claude", isActive: true, accessToken: "fixture" }));
    fx.usage = { quotas: { "weekly (7d)": { remainingPercentage: 0, resetAt: "2099-01-01T00:00:00.000Z" } } };
    fx.failFirst = true;
    const send = () => handleChat(new Request("http://localhost/v1/messages", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cc/claude-opus-5-5", stream: false, max_tokens: 8, messages: [{ role: "user", content: "hi" }], output_config: { effort: "high" } }) }));
    const first = await send();
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("OK");
    expect(fx.accounts[0].modelLock___all).toBe("2099-01-01T00:00:00.000Z");
    expect((await send()).status).toBe(200);
    expect(fx.sent.map(row => row.account)).toEqual(["one", "two", "two"]);
    for (const { body } of fx.sent) expect(body.output_config.effort).toBe("high");
  });
  it.each(["gpt-6.1-sol", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.2-astra"].flatMap(model => ["standard", "fast", "ultrafast"].flatMap(speed => ["low", "high"].map(effort => ({ model, speed, effort })))))
  ("routes the native picker alias $model@$speed with independent $effort effort", async ({ model, speed, effort }) => {
    fx.accounts[0].providerSpecificData = { studioCapabilities: { checkedAt: "2000-01-01T00:00:00Z",
      models: { [model]: { tiers: ["priority"], efforts: [] } } } };
    fx.failFirst = true;
    const response = await handleChat(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "codex-cli/0.169.0" },
      body: JSON.stringify({ model: `${model}@${speed}`, reasoning: { effort }, input: "Preserve this conversation", stream: false }),
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("OK");
    expect(fx.sent.map(s => s.account)).toEqual(["one", "two"]);
    for (const { body } of fx.sent) {
      expect(body.model).toBe(model);
      expect(body.service_tier || "default").toBe({ standard: "default", fast: "priority", ultrafast: "ultrafast" }[speed]);
      expect(body.reasoning.effort).toBe(effort);
      expect(JSON.stringify(body.input)).toContain("Preserve this conversation");
    }
  });

  it("preserves useful output while clearly auditing ambiguous Codex default metadata", async () => {
    fx.reportedTier = "default";
    const response = await handleChat(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "codex-cli/0.169.0" },
      body: JSON.stringify({ model: "cx/gpt-6-astra@ultrafast(max)", input: "hi", stream: false }),
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("OK");
    expect(fx.events).toContainEqual(expect.objectContaining({ state: "completed", speedVerified: false, warning: expect.stringContaining("did not confirm") }));
    expect(fx.sent).toHaveLength(1);
  });
  it("surfaces a provider downgrade as failure through the full JSON handler", async () => {
    fx.reportedTier = "priority";
    const response = await handleChat(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cx/gpt-6-astra@ultrafast(max)", input: "hi", stream: false }),
    }));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(fx.events.some(e => e.state === "completed")).toBe(false);
  });

  it.each(["responses", "chat/completions"])("preserves controls and conversation through a 429 on /%s", async endpoint => {
    fx.failFirst = true;
    const body = { model: "cx/gpt-6-astra@ultrafast(max)", stream: false,
      ...(endpoint === "responses" ? { input: [{ role: "user", content: "Unique conversation context" }] } : { messages: [{ role: "user", content: "Unique conversation context" }] }) };
    const response = await handleChat(new Request(`http://localhost/v1/${endpoint}`, { method: "POST", headers: { "content-type": "application/json", "user-agent": endpoint === "responses" ? "codex-cli/0.169.0" : "test-client" }, body: JSON.stringify(body) }));
    expect(response.status).toBe(200);
    await response.text();
    expect(fx.sent.map(s => s.account)).toEqual(["one", "two"]);
    for (const { body: sent } of fx.sent) {
      expect(sent.service_tier).toBe("ultrafast"); expect(sent.reasoning.effort).toBe("max");
      expect(JSON.stringify(sent.input)).toContain("Unique conversation context");
    }
    expect(fx.events.some(e => e.state === "completed" && e.speedVerified)).toBe(true);
  });
});

describe("Astra 6.3 Studio admission",()=>{
  const send = (speed,effort) => handleChat(new Request("http://localhost/v1/responses",{
    method:"POST",headers:{"content-type":"application/json","user-agent":"codex-cli/0.177.3"},
    body:JSON.stringify({model:"cx/gpt-6.3-astra@"+speed,input:"fixture",stream:false,reasoning:{effort}})}));
  it("rotates only an explicit pre-stream refusal and remembers it for Persistent alone",async()=>{
    vi.stubEnv("STUDIO_CURATED_CATALOG","1");
    try {
      fx.accounts[0].accessToken="fixture-persistent";
      fx.astraRejection={type:"invalid_request_error",code:"unsupported_value",message:"Unsupported value: 'disabled' is not supported with the 'gpt-6.3-astra' model."};
      expect((await send("standard","disabled")).status).toBe(200);
      expect(fx.sent.map(r=>r.account)).toEqual(["one","two"]);
      expect(fx.sent.every(r=>r.body.reasoning.effort==="disabled" && !r.body.service_tier)).toBe(true);
      fx.astraRejection=null;
      expect((await send("standard","disabled")).status).toBe(200);
      expect(fx.sent.at(-1).account).toBe("two");
      expect((await send("standard","low")).status).toBe(200);
      expect(fx.sent.at(-1).account).toBe("one");
    } finally {vi.unstubAllEnvs();}
  });
  it("does not retry arbitrary 400 errors",async()=>{
    vi.stubEnv("STUDIO_CURATED_CATALOG","1");
    try {
      fx.astraRejection={type:"invalid_request_error",code:"unsupported_value",message:"Invalid input format."};
      expect((await send("standard","disabled")).status).toBe(400);
      expect(fx.sent).toHaveLength(1);
    } finally {vi.unstubAllEnvs();}
  });
  it("blocks unsupported speed and never falls back to an unmeasured account",async()=>{
    vi.stubEnv("STUDIO_CURATED_CATALOG","1");
    const gate=vi.spyOn(speedHealth,"qualifiedAstraAccounts").mockResolvedValue([]);
    try {
      expect((await send("ultrafast","low")).status).toBe(400);
      expect((await send("fast","low")).status).toBe(503);
      expect(fx.sent).toEqual([]);
      gate.mockImplementation(async (_p,cs)=>cs.filter(c=>c.id==="two"));
      expect((await send("fast","disabled")).status).toBe(200);
      expect(fx.sent[0]).toMatchObject({account:"two",body:{model:"gpt-6.3-astra",service_tier:"priority",reasoning:{effort:"disabled"}}});
      expect((await send("standard","low")).status).toBe(200);
      expect(fx.sent[1].body.service_tier).toBeUndefined();
      expect(fx.sent[1].body.reasoning.effort).toBe("low");
    } finally {gate.mockRestore();vi.unstubAllEnvs();}
  });
});

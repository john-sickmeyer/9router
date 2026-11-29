import { describe, expect, it, vi } from "vitest";
import { probeClaudeCreditKey } from "../../open-sse/services/claudeCredits.js";
import { runClaudeCreditRecovery } from "@/lib/studio/claudeCreditRecovery.js";

const key = "fixture-api-key";
const usage = { input_tokens: 4, output_tokens: 1 };
const haiku = { id: "new-small-model", line: "haiku", lifecycle: "active",
  capabilities: { thinking: { types: { disabled: { supported: true } } } } };
const sonnet = { id: "new-midrange-model", line: "sonnet", lifecycle: "active", capabilities: {
  thinking: { supported: true, types: { disabled: { supported: false }, between_tools: { supported: true } } },
  effort: { low: { supported: true } },
} };
const page = (data, extra = {}) => Response.json({ data, has_more: false, ...extra });
const message = (model, extra = {}) => Response.json({ model, role: "assistant", type: "message",
  stop_reason: "end_turn", content: [{type: "text", text: "OK"}], usage, ...extra });
const denial = (status, type, message) => Response.json({ error: { type, message } }, { status });
const postBodies = fetcher => fetcher.mock.calls.filter(([, request]) => request.method === "POST")
  .map(([, request]) => JSON.parse(request.body));

describe("Claude credit recovery model discovery", () => {
  it("finds the newest active Haiku across pages using the exact key and ignores names that mimic an eligible line", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(page([sonnet, { ...haiku, id: "old-haiku", lifecycle: "deprecated" },
        { ...haiku, id: "claude-haiku-impostor", line: null }], { has_more: true, last_id: "cursor:1" }))
      .mockResolvedValueOnce(page([haiku, { ...haiku, id: "older-active-small-model" }]))
      .mockResolvedValueOnce(message(haiku.id));
    expect(await probeClaudeCreditKey(key, fetcher)).toMatchObject({ ok: true, model: haiku.id, usage });
    expect(postBodies(fetcher)).toEqual([{ model: haiku.id, max_tokens: 8, thinking: { type: "disabled" },
      stream: false, messages: [{ role: "user", content: "Reply OK." }] }]);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/v1/models", "/v1/models", "/v1/messages"]);
    expect(new URL(fetcher.mock.calls[1][0]).searchParams.get("after_id")).toBe("cursor:1");
    const signal = fetcher.mock.calls[0][1].signal;
    for (const [url, options] of fetcher.mock.calls) {
      expect(new URL(url).origin).toBe("https://api.anthropic.com");
      expect(options).toMatchObject({ headers: { "x-api-key": key }, signal, redirect: "error" });
    }
  });

  it("tries a model available to that key after retirement or a model-specific denial and meters the model that served", async () => {
    const otherHaiku = { ...haiku, id: "second-small-model" };
    const fetcher = vi.fn().mockResolvedValueOnce(page([sonnet, haiku, otherHaiku]))
      .mockResolvedValueOnce(new Response(null, { status: 410 }))
      .mockResolvedValueOnce(denial(403, "permission_error", "This key does not have access to the requested model."))
      .mockResolvedValueOnce(message(sonnet.id));
    const claim = { keyId: "link", apiKey: key, revision: "unchanged" };
    const recordUsage = vi.fn(), finish = vi.fn();
    await runClaudeCreditRecovery({ claimNext: vi.fn().mockResolvedValueOnce(claim).mockResolvedValue(null),
      probe: c => probeClaudeCreditKey(c.apiKey, fetcher), finish, recordUsage, draining: () => false });
    const bodies = postBodies(fetcher);
    expect(bodies.map(b => b.model)).toEqual([haiku.id, otherHaiku.id, sonnet.id]);
    expect(bodies[2]).toMatchObject({ max_tokens: 8, thinking: { type: "between_tools" }, output_config: { effort: "low" } });
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: sonnet.id, connectionId: "link", tokens: usage }));
    expect(finish).toHaveBeenCalledWith(claim, expect.objectContaining({ ok: true, model: sonnet.id }));
  });

  it.each([
    [400, "invalid_request_error", "Your credit balance is too low to access the requested model."],
    [401, "authentication_error", "Invalid API key"],
    [402, "billing_error", "Insufficient credits"],
    [403, "permission_error", "Your organization cannot use the Messages API"],
    [429, "rate_limit_error", "Rate limit reached"],
    [529, "overloaded_error", "Overloaded"],
  ])("stops after a connection-wide HTTP %i failure", async (status, type, text) => {
    const fetcher = vi.fn().mockResolvedValueOnce(page([haiku, sonnet])).mockResolvedValueOnce(denial(status, type, text));
    expect(await probeClaudeCreditKey(key, fetcher)).toMatchObject({ ok: false, status, model: haiku.id });
    expect(postBodies(fetcher)).toHaveLength(1);
  });

  it.each(["catalog", "inference"])("keeps the provider retry time for a temporarily throttled %s", async stage => {
    const retryAt = Math.ceil((Date.now() + 120_000) / 1000) * 1000;
    const limited = Response.json({ error: { type: "rate_limit_error", message: "Input tokens per minute" } },
      { status: 429, headers: { "Retry-After": new Date(retryAt).toUTCString() } });
    const fetcher = vi.fn();
    if (stage === "inference") fetcher.mockResolvedValueOnce(page([haiku]));
    fetcher.mockResolvedValueOnce(limited);
    expect(await probeClaudeCreditKey(key, fetcher)).toMatchObject({ ok: false, status: 429, reason: "capacity", resetsAtMs: retryAt });
  });
  it("does not infer from retired, expensive or unknown lines or from a failed catalog lookup", async () => {
    const lists = [
      page([{ ...haiku, lifecycle: "retired" }, { ...sonnet, lifecycle: "deprecated" },
        { ...haiku, line: "fable" }, { ...haiku, line: "opus" }, { ...haiku, line: null }]),
      denial(403, "permission_error", "Cannot list models"), Response.json({ unexpected: [] }),
    ];
    for (const list of lists) {
      const fetcher = vi.fn().mockResolvedValueOnce(list);
      expect((await probeClaudeCreditKey(key, fetcher)).ok).toBe(false);
      expect(postBodies(fetcher)).toHaveLength(0);
    }
    const loopPage = () => page([haiku], { has_more: true, last_id: "repeated" });
    const repeat = vi.fn().mockResolvedValueOnce(loopPage()).mockResolvedValueOnce(loopPage());
    expect(await probeClaudeCreditKey(key, repeat)).toMatchObject({ ok: false, reason: "catalog" });
    expect(repeat).toHaveBeenCalledTimes(2);
  });

  it("can use a plain model or low adaptive effort and requires evidence of inference", async () => {
    const plain = { ...haiku, capabilities: null };
    const adaptive = { ...sonnet, capabilities: { thinking: { supported: true, types: { adaptive: { supported: true } } },
      effort: { low: { supported: true } } } };
    const fetcher = vi.fn().mockResolvedValueOnce(page([plain])).mockResolvedValueOnce(message(plain.id))
      .mockResolvedValueOnce(page([adaptive])).mockResolvedValueOnce(message(adaptive.id, { stop_reason: "max_tokens",
        content: [{ type: "thinking", thinking: "" }], usage: { input_tokens: 4, output_tokens: 8 } }))
      .mockResolvedValueOnce(page([plain])).mockResolvedValueOnce(Response.json({data: []}))
      .mockResolvedValueOnce(page([plain])).mockResolvedValueOnce(message("unexpected"))
      .mockRejectedValueOnce(new Error("timeout"));
    expect((await probeClaudeCreditKey(key, fetcher)).ok).toBe(true);
    expect((await probeClaudeCreditKey(key, fetcher)).ok).toBe(true);
    expect(await probeClaudeCreditKey(key, fetcher)).toMatchObject({ ok: false, reason: "incomplete-message" });
    expect((await probeClaudeCreditKey(key, fetcher)).ok).toBe(false);
    expect(await probeClaudeCreditKey(key, fetcher)).toMatchObject({ ok: false, reason: "catalog" });
    const [first, second] = postBodies(fetcher);
    expect(first.thinking).toBeUndefined();
    expect(first.output_config).toBeUndefined();
    expect(second.output_config).toEqual({effort: "low"});
  });
});

import { beforeEach, expect, it, vi } from "vitest";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

vi.mock("../../open-sse/utils/proxyFetch.js", async (original) => ({
  ...await original(), proxyAwareFetch: vi.fn(),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
}));

const model = "claude-fable-5-2";
const sdk = { "user-agent": "claude-cli/2.1.327 (external, sdk-ts, agent-sdk/0.2.0)" };
const signed = { type: "thinking", thinking: "", signature: "opaque-provider-reasoning" };
const update = { type: "thinking", thinking: "Checking results.", signature: "opaque-provider-update" };
const redacted = { type: "redacted_thinking", data: "opaque-provider-data" };
const firstMessages = [{ role: "user", content: [{ type: "text", text: "Read the evidence." }] }];
const transcript = [
  ...firstMessages,
  { role: "assistant", content: [signed, update, redacted,
    { type: "tool_use", id: "toolu_test", name: "Read", input: { path: "evidence.md" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_test", content: "Results" }] },
  { role: "system", content: "An appended instruction." },
  { role: "user", content: "Continue." },
];

// Anthropic excludes cache breakpoints from the signed conversation prefix.
function prefix(body) {
  const { system, tools, messages } = body;
  return JSON.parse(JSON.stringify({ system, tools, messages },
    (key, value) => key === "cache_control" ? undefined : value));
}

beforeEach(() => {
  vi.clearAllMocks();
  proxyAwareFetch.mockImplementation(async () => Response.json({
    type: "message", id: "msg_test", role: "assistant", model,
    content: [{ type: "text", text: "OK" }], stop_reason: "end_turn",
    usage: { input_tokens: 5, output_tokens: 1 },
  }));
});

it.each([
  ["anthropic", sdk], ["anthropic", {}], ["claude", sdk],
])("preserves the first turn and opaque Fable history on %s with %j", async (provider, headers) => {
  for (const messages of [firstMessages, transcript]) {
    const body = {
      model, stream: false, max_tokens: 128000, thinking: { type: "adaptive", display: "updates" },
      output_config: { effort: "max" }, system: [{ type: "text", text: "Plan carefully." }],
      tools: [{ name: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
      messages: structuredClone(messages),
    };
    const original = structuredClone(body);
    const result = await handleChatCore({
      body, modelInfo: { provider, model }, sourceFormatOverride: FORMATS.CLAUDE,
      credentials: provider === "anthropic" ? { apiKey: "fixture" } : { accessToken: "fixture" },
      clientRawRequest: { headers, body, endpoint: "/v1/messages" }, connectionId: "fixture",
      customPromptEnabled: true, customPrompt: "Would change the signed system prompt.",
      cavemanEnabled: true, cavemanLevel: "full", rtkEnabled: true,
      headroomEnabled: true, headroomUrl: "http://127.0.0.1:1", headroomVerifiedLossless: false,
      ponytailEnabled: true, ponytailLevel: "full", pxpipeEnabled: true, studioSaverManaged: true,
      log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    });
    expect(result.success).toBe(true);
    const wire = JSON.parse(proxyAwareFetch.mock.lastCall[1].body);
    expect(prefix(wire)).toEqual(prefix(original));
    expect(wire.thinking).toEqual(original.thinking);
    expect(wire.output_config).toEqual({ effort: "max" });
    expect(body).toEqual(original);
  }
});

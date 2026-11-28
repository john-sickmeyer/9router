import { describe, expect, it } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { CLAUDE_SYSTEM_PROMPT } from "../../open-sse/config/appConstants.js";

const model = "claude-fable-5-2";
const credentials = { apiKey: "synthetic-key" };
function translate(format, body, provider = "anthropic") {
  return translateRequest(format, FORMATS.CLAUDE, model, structuredClone(body), false,
    { ...credentials }, provider);
}

describe("Claude promotional credit API transport", () => {
  it("keeps the caller's system instructions and uses the public API identity", () => {
    const body = { model, messages: [{role:"system",content:"Answer in French."},{role:"user",content:"Hello"}] };
    const translated = translate(FORMATS.OPENAI, body);
    expect(translated.system.map(b=>b.text)).toEqual(["Answer in French."]);
    const headers = new Headers(new DefaultExecutor("anthropic").buildHeaders(credentials, false, undefined, model, translated));
    expect(headers.get("x-api-key")).toBe(credentials.apiKey);
    expect(headers.get("anthropic-beta")).not.toContain("claude-code");
    expect(headers.has("authorization")).toBe(false);
    expect(translate(FORMATS.OPENAI,body,"claude").system.map(b=>b.text)).toContain(CLAUDE_SYSTEM_PROMPT);
  });
  it("preserves the original Agent SDK user agent and beta headers for Anthropic", () => {
    const rawHeaders = { "user-agent": "claude-cli/2.1.327 (external, sdk-ts, agent-sdk/0.2.0)",
      "x-app": "cli", "anthropic-beta": "claude-code-20250219" };
    const headers = new Headers(new DefaultExecutor("anthropic").buildHeaders({ ...credentials, rawHeaders }, true, undefined, model));
    expect(headers.get("user-agent")).toBe(rawHeaders["user-agent"]);
    expect(headers.get("x-app")).toBe("cli");
    expect(headers.get("anthropic-beta")).toContain(rawHeaders["anthropic-beta"]);
  });
  it("keeps native context management, hosted tools and caller-supplied identity", () => {
    const body = { model, max_tokens:16, system:[{type:"text",text:CLAUDE_SYSTEM_PROMPT}],
      messages:[{role:"user",content:"Hello"}], context_management:{edits:[]},
      tools:[{type:"web_search_20250305",name:"web_search"}] };
    const translated = translate(FORMATS.CLAUDE, body);
    expect(translated.system[0].text).toBe(CLAUDE_SYSTEM_PROMPT);
    expect(translated.context_management).toEqual(body.context_management);
    expect(translated.tools[0].type).toBe(body.tools[0].type);
  });
});

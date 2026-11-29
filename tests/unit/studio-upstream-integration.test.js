import { describe, expect, it } from "vitest";
import codex from "../../open-sse/providers/registry/codex.js";
import claude from "../../open-sse/providers/registry/claude.js";
import providers from "../../open-sse/providers/registry/index.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

describe("Studio and upstream registry integration", () => {
  it("keeps canonical GPT 6.2 and Fable rows unique when both branches add them", () => {
    for (const model of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
      expect(codex.models.filter((entry) => entry.id === model)).toHaveLength(1);
    }
    expect(claude.models.filter((entry) => entry.id === "claude-fable-5-2")).toHaveLength(1);
  });

  it("retains Studio providers alongside new upstream providers without duplicate registration", () => {
    const ids = providers.map((provider) => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["moonshot", "lithosai", "deeprelay", "opendesign-go", "qwencloud", "synthetic", "sensenova-intl"]) {
      expect(ids).toContain(id);
    }
  });

  it("preserves OpenAI Max and the normalized Antigravity effort restrictions", () => {
    expect(getThinkingLevels("openai", "gpt-6.2-sol")).toContain("max");
    expect(getThinkingLevels("ag", "claude-opus-5-5")).toEqual(
      getThinkingLevels("antigravity", "claude-opus-5-5"),
    );
    expect(getThinkingLevels("ag", "claude-opus-5-5")).not.toContain("xhigh");
  });

  it("retains the native Fable forced-tool restriction through capability updates", () => {
    expect(getCapabilitiesForModel("claude", "claude-fable-5-2").forcedToolChoice).toBe(false);
  });
});

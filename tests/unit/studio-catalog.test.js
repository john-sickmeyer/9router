import { describe, it, expect, vi } from "vitest";
import { studioModelCatalog } from "../../open-sse/services/studioCatalog.js";
import { resolveControls } from "../../open-sse/services/studioControls.js";
import { getModelInfoCore } from "../../open-sse/services/model.js";

const models = [
  "cx/gpt-6.1-sol", "cx/gpt-6-astra", "cx/gpt-6.2-sol", "cx/gpt-6.2-astra", "cx/gpt-6.3-astra", "cx/gpt-6-sol", "cc/claude-opus-5-5",
  "cc/claude-fable-5-2", "cc/claude-fable-5-1", "cc/claude-sonnet-5-5", "cc/claude-opus-5-5@fast(max)",
  "cx/gpt-6-astra@ultrafast(max)", "free/example", "cx/gpt-6.1-sol",
].map(id => ({ id, context_length: 200000, max_completion_tokens: 32000, capabilities: { vision: true } }));

describe("Studio picker catalog", () => {
  it("advertises both Kimi K3.1 models when available, with their actual efforts", () => {
    const kimi = ["moonshot/kimi-k3.1-pro", "moonshot/kimi-k3.1-pro-highspeed"].map(id => ({ id }));
    const result = studioModelCatalog([...models, ...kimi]);
    expect(result.slice(-2).map(m => m.id)).toEqual(kimi.map(m => m.id));
    expect(result.at(-1).context_length).toBe(1048576);
    expect(Object.keys(result.at(-1).capabilities.effort)).toEqual(["supported", "low", "high", "max"]);
    expect(studioModelCatalog([...models, ...kimi], { anthropic: true })).toHaveLength(2);
  });
  it("advertises model-specific speed choices and two Claude models", () => {
    const catalog = studioModelCatalog(models);
    expect(catalog.map(m => m.id)).toEqual([
      "cx/gpt-6.1-sol@standard", "cx/gpt-6.1-sol@fast", "cx/gpt-6.1-sol@ultrafast",
      "cx/gpt-6-astra@standard", "cx/gpt-6-astra@fast", "cx/gpt-6-astra@ultrafast",
      "cx/gpt-6.2-sol@standard", "cx/gpt-6.2-sol@fast", "cx/gpt-6.2-sol@ultrafast",
      "cx/gpt-6.2-astra@standard", "cx/gpt-6.2-astra@fast", "cx/gpt-6.2-astra@ultrafast",
      "cx/gpt-6.3-astra@standard", "cx/gpt-6.3-astra@fast",
      "cc/claude-opus-5-5", "cc/claude-fable-5-2",
    ]);
    expect(catalog.slice(0, 3).map(m => m.name)).toEqual(["GPT-6.1 Sol", "GPT-6.1 Sol Fast", "GPT-6.1 Sol Ultrafast"]);
    for (const entry of catalog.slice(0, 14)) {
      expect(entry.studio_controls.effort).toBeNull();
      for (const effort of ["low", "high"]) {
        expect(resolveControls("codex", entry.id.slice(3), { reasoning: { effort } }))
          .toMatchObject({ effort, tier: { standard: "default", fast: "priority", ultrafast: "ultrafast" }[entry.studio_controls.speed] });
      }
    }
  });
  it("provides Anthropic effort capabilities to Happier and excludes other providers", () => {
    const catalog = studioModelCatalog(models, { anthropic: true });
    expect(catalog).toHaveLength(2);
    for (const model of catalog) {
      expect(model.id).toMatch(/^claude-/);
      expect(model.display_name).toMatch(/^Claude /);
      expect(model.max_input_tokens).toBe(200000);
      expect(model.capabilities.vision).toBe(true);
      expect(model.capabilities.effort).toEqual({ supported: true,
        low: { supported: true }, medium: { supported: true }, high: { supported: true },
        xhigh: { supported: true }, max: { supported: true },
      });
    }
  });
  it("does not resurrect unavailable or disabled models", () => {
    expect(studioModelCatalog(models.filter(m => m.id === "cc/claude-opus-5-5")).map(m => m.id)).toEqual(["cc/claude-opus-5-5"]);
    expect(studioModelCatalog([])).toEqual([]);
  });
  it.each([true, false])("shows separate Fast picker entries with native effort controls (Anthropic=%s)", anthropic => {
    const catalog = studioModelCatalog(models, { anthropic, claudeFast: true });
    for (const base of ["claude-opus-5-5", "claude-fable-5-2"]) {
      const id = anthropic ? base : "cc/" + base;
      const standard = catalog.find(m => m.id === id);
      expect(catalog.find(m => m.id === id + "@fast")).toMatchObject({
        display_name: standard.display_name + " Fast", capabilities: standard.capabilities,
        studio_controls: { speed: "fast", base_model: id },
      });
    }
    expect(studioModelCatalog([], { anthropic, claudeFast: true })).toEqual([]);
  });
  it("retains explicit Codex speed alias routing independently of discovery", () => {
    expect(resolveControls("codex", "gpt-6-astra@ultrafast(max)", {})).toMatchObject({ tier: "ultrafast", effort: "max" });
  });
  it("routes canonical Studio IDs to the account pool while respecting explicit operator aliases", async () => {
    vi.stubEnv("STUDIO_CURATED_CATALOG", "1");
    try {
      expect(await getModelInfoCore("claude-opus-5-5", {})).toEqual({ provider: "claude", model: "claude-opus-5-5" });
      expect(await getModelInfoCore("claude-fable-5-2", {})).toEqual({ provider: "claude", model: "claude-fable-5-2" });
      expect(await getModelInfoCore("claude-fable-5-1", {})).toEqual({ provider: "claude", model: "claude-fable-5-1" });
      expect(await getModelInfoCore("claude-opus-5-5", { "claude-opus-5-5": "anthropic/claude-opus-5-5" })).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
      vi.stubEnv("STUDIO_CURATED_CATALOG", "0");
      expect(await getModelInfoCore("claude-opus-5-5", {})).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    } finally { vi.unstubAllEnvs(); }
  });
});

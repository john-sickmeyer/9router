import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkstationTokenSource, mintWorkstationVertexToken } from "../../open-sse/services/studioVertexAdc.js";
import { detectFormatByEndpoint } from "../../open-sse/translator/formats.js";
import { googleStudioRoute } from "../../open-sse/config/studioGemini.js";

const mockToken = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/services/studioVertexAdc.js", async importActual => ({
  ...await importActual(), getWorkstationVertexToken: mockToken,
}));
import { VertexExecutor } from "../../open-sse/executors/vertex.js";
afterEach(() => { vi.unstubAllGlobals(); mockToken.mockReset(); });

describe("Vertex for Happier Gemini", () => {
  it("retries a cold gcloud timeout once and never exposes credential output", async () => {
    const timeout = Object.assign(new Error("private fixture"),{killed:true});
    const run=vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce({stdout:"fake-token\n"});
    expect(await mintWorkstationVertexToken(run)).toBe("fake-token");
    expect(run).toHaveBeenCalledTimes(2);
    const invalid=vi.fn().mockRejectedValue(new Error("private fixture"));
    await expect(mintWorkstationVertexToken(invalid)).rejects.toThrow("Studio could not refresh its Vertex workstation credentials");
    expect(invalid).toHaveBeenCalledTimes(1);
  });
  it("validates the billing project even on cache hits, coalesces refreshes and expires cached tokens", async () => {
    let now = 0, count = 0;
    const validate = vi.fn(async project => { if (project !== "test-project") throw Error("wrong project"); });
    const get = createWorkstationTokenSource({validate, issue: async () => "t" + (++count), now: () => now});
    expect(await Promise.all([get("test-project"),get("test-project")])).toEqual(["t1","t1"]);
    await expect(get("another-project")).rejects.toThrow("wrong project");
    expect(await get("test-project","t1")).toBe("t2");
    expect(await get("test-project","t1")).toBe("t2");
    now=250000; expect(await get("test-project")).toBe("t3");
  });
  it("resolves a saved selection to the canonical paid route before ordinary gateway admission", () => {
    const route = googleStudioRoute(["ag","gemini-4-neon-high:generateContent"]);
    expect(route.model).toBe("vx/gemini-4-neon-high");
    expect(detectFormatByEndpoint("/v1beta/models/ag/gemini-4-neon-high:generateContent", {model:route.model,contents:[]})).toBe("vertex");
    expect(detectFormatByEndpoint("/v1/chat/completions", {model:route.model,contents:[]})).toBeNull();
  });
  it.each([401,403])("sends exact native history to the project and retries only an expired token (%i)",async status=>{
    mockToken.mockResolvedValueOnce("test-first").mockResolvedValueOnce("test-second");
    const upstream=vi.fn().mockResolvedValueOnce(new Response("rejected",{status})).mockResolvedValueOnce(Response.json({candidates:[]}));
    vi.stubGlobal("fetch",upstream);
    const contents=[{role:"model",parts:[{thoughtSignature:"signed",functionCall:{name:"fixture",args:{}}}]}];
    const tools=[{functionDeclarations:[{name:"fixture",parametersJsonSchema:{type:"object"}}]}];
    const credentials={providerSpecificData:{projectId:"test-project",location:"global",studioWorkstationAdc:true}};
    const result=await new VertexExecutor().execute({model:"gemini-4-hydrogen-xhigh",body:{model:"internal",stream:true,contents,tools,generationConfig:{maxOutputTokens:30,thinkingConfig:{thinkingBudget:20,includeThoughts:true}}},stream:true,credentials});
    expect(result.response.status).toBe(status===401?200:403);
    expect(upstream).toHaveBeenCalledTimes(status===401?2:1);
    for(const [url,opts] of upstream.mock.calls){
      expect(url).toBe("https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-4-hydrogen:streamGenerateContent?alt=sse");
      expect(opts.headers["x-goog-user-project"]).toBe("test-project");
      expect(JSON.parse(opts.body)).toEqual({contents,tools,generationConfig:{maxOutputTokens:30,thinkingConfig:{includeThoughts:true,thinkingLevel:"XHIGH"}}});
    }
    expect(result.headers).not.toHaveProperty("Authorization");
    expect(credentials).not.toHaveProperty("accessToken");
    if(status===401) expect(mockToken).toHaveBeenLastCalledWith("test-project","test-first");
  });
});

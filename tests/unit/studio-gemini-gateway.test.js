import { describe, expect, it, vi } from "vitest";
import { STUDIO_GEMINI_MODELS, googleStudioRoute } from "../../open-sse/config/studioGemini.js";
import { handleStudioGemini } from "../../open-sse/services/geminiNativeGateway.js";
import { studioModelCatalog } from "../../open-sse/services/studioCatalog.js";
const model = "vx/gemini-4-hydrogen-high";
const req = () => new Request("http://router/v1beta/models/ag/gemini-4-hydrogen-high:generateContent?key=test", { method: "POST" });
const parts = [{ thoughtSignature: "test-signature", functionCall: { name: "read_fixture", args: { path: "fixture.txt" } } }];
const response = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { totalTokenCount: 19 } };

describe("Studio Gemini native gateway", () => {
  it("publishes the available Google presets without affecting the Claude catalog", () => {
    const rows = STUDIO_GEMINI_MODELS.map(({ id, name }) => ({ id, name }));
    expect(rows).toHaveLength(11);
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
    expect(studioModelCatalog(rows).map(row => row.id)).toEqual(rows.map(row => row.id));
    expect(studioModelCatalog(rows.slice(0, 1))).toHaveLength(1);
    expect(studioModelCatalog(rows, { anthropic: true })).toHaveLength(0);
    expect(googleStudioRoute(["gemini", "gemini-4-hydrogen-high:generateContent"])).toBeNull();
    expect(googleStudioRoute(["ag", "gemini-3.1-flash-image:generateContent"])).toBeNull();
    expect(googleStudioRoute(["antigravity", "gemini-4-carbon-medium:generateContent"]).model).toBe("vx/gemini-4-carbon-medium");
    expect(googleStudioRoute(["vx","gemini-4-carbon-xhigh:generateContent"])).toBeNull();
    expect(studioModelCatalog(rows.map(r=>({...r,id:r.id.replace("vx/","vertex/")}))).map(r=>r.id)).toEqual(rows.map(r=>r.id));
  });
  it("uses ordinary 9Router admission and preserves history, tools, images and usage", async () => {
    const native = { systemInstruction: { parts: [{ text: "inspect" }] }, contents: [
      { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "fixture" } }] },
      { role: "model", parts }, { role: "user", parts: [{ functionResponse: { name: "read_fixture", response: { result: "test" } } }] }
    ], tools: [{ functionDeclarations: [{ name: "read_fixture" }] }], generationConfig: { temperature: 0 } };
    const handle = vi.fn(async forwarded => {
      expect(forwarded.url).not.toContain("key=");
      expect(forwarded.headers.get("authorization")).toBe("Bearer test");
      expect(forwarded.headers.get("accept")).toBe("application/json");
      expect(await forwarded.json()).toEqual({ ...native, model, stream:false });
      return Response.json(response);
    });
    const out = await handleStudioGemini(req(), native, { model, action: "generateContent" }, handle);
    expect(await out.json()).toEqual(response); expect(handle).toHaveBeenCalledTimes(1);
  });
  it("preserves the CLI's JSON tool schemas without emitting duplicate parameter fields", async () => {
    const schema = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };
    const native = { tools: [{ functionDeclarations: [{name:"read_file",parametersJsonSchema:schema},{name:"test",parameters_json_schema:schema}] }] };
    await handleStudioGemini(req(), native, {model,action:"generateContent"}, async forwarded => {
      const body = await forwarded.json();
      expect(body.tools[0].functionDeclarations).toEqual(native.tools[0].functionDeclarations);
      return Response.json(response);
    });
    expect(native.tools[0].functionDeclarations[0]).toHaveProperty("parametersJsonSchema");
  });

  it("preserves signed calls and usage across split SSE chunks and multibyte text", async () => {
    const encoder = new TextEncoder();
    const data = encoder.encode(': ping\r\n\r\ndata: '+JSON.stringify(response)+'\r\n\r\ndata: '+JSON.stringify({candidates:[{content:{parts:[{text:"éclair"}]}}]})+'\n\ndata: {}\n\ndata: [DONE]\n\n');
    const upstream = new ReadableStream({ start(controller) {
      for (let i=0; i<data.length; i+=3) controller.enqueue(data.slice(i,i+3));
      controller.close();
    }});
    const out = await handleStudioGemini(req(), {}, { model, action: "streamGenerateContent" }, async forwarded => {
      expect(forwarded.headers.get("accept")).toBe("text/event-stream");
      return new Response(upstream, { headers: { "content-type": "text/event-stream" } });
    });
    const frames=(await out.text()).trim().split("\n\n").map(f=>JSON.parse(f.slice(6)));
    expect(frames).toEqual([response, {candidates:[{content:{parts:[{text:"éclair"}]}}]}]);
  });
  it("preserves upstream key and capacity errors and never bills unsupported actions", async () => {
    for(const status of [401,403,429,503]) {
      const result=await handleStudioGemini(req(), {}, { model, action: "streamGenerateContent" }, async () => new Response("rejected", {status}));
      expect(result.status).toBe(status); expect(await result.text()).toBe("rejected");
    }
    const handle = vi.fn();
    expect((await handleStudioGemini(req(), {}, {model,action:"other"},handle)).status).toBe(501);
    expect(handle).not.toHaveBeenCalled();
  });
});

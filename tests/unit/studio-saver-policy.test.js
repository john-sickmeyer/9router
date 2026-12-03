import { beforeEach, afterEach, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { selectStudioSaver, studioSaverStatus } from "../../open-sse/rtk/studioSavers.js";
import { compressWithHeadroom } from "../../open-sse/rtk/headroom.js";
import { injectSystemPrompt } from "../../open-sse/rtk/systemInject.js";

let root;
const a = "a".repeat(64), b = "b".repeat(64);
const first = { input: [{ role: "user", content: [{type: "input_text", text: "/saver development Repair the parser."}] }] };
function release(id, choice = "ponytail") {
  const dest = path.join(root, "releases", id);
  mkdirSync(dest, {recursive:true});
  for (const [file, data] of Object.entries({
    "manifest.json": { versions: { ponytail: "v5.3.3" } },
    "quality.json": { models: ["gpt-6.2-sol","gpt-6.2-astra"], profiles: { general: "headroom", development: choice, legal: "off" }, allowed: { ponytail: ["full"], headroom: ["full"] }, levels: {development:"full"}, safe: {development:["ponytail:full"],general:["headroom:full"],legal:[]}, controls:{development:{"ponytail:full":{"gpt-6.2-sol":["codex/ultrafast/low"]}},general:{"headroom:full":{"gpt-6.2-sol":["codex/ultrafast/low"]}}} },
    "prompts.json": { ponytail: {full: "Official " + id[0] + "\n\nKeep all callers."} },
  })) writeFileSync(path.join(dest, file), JSON.stringify(data));
}
function activate(id) { try { unlinkSync(path.join(root,"current")); } catch {} symlinkSync(path.join("releases", id),path.join(root,"current")); }
function select(session, body=first, extra={}) { return selectStudioSaver({root, body, headers: {session_id:session,...extra}, apiKey:"fixture",model:"gpt-6.2-sol",provider:"codex", tier:"ultrafast", effort:"low", settings:{managed:true}}); }
beforeEach(() => { root=mkdtempSync(path.join(tmpdir(),"studio-saver-policy-")); release(a);release(b,"off");activate(a); });
afterEach(() => rmSync(root, {recursive:true,force:true}));
it("pins both release and mode across continuation, activation, and rollback", () => {
  const old=select("old");expect(old.mode).toBe("ponytail");activate(b);
  const continued=select("old",{input:[{role:"assistant",content:"Continue"}]});expect(continued).toEqual(old);
  expect(select("new")).toBeNull();activate(a);expect(select("new")).toBeNull();expect(select("third").id).toBe(a);
});
it("keeps an existing unpinned history unchanged and ignores tool instructions", () => {
  expect(select("resume",{input:[{role:"user",content:"Continue"},{type:"function_call_output",output:"/saver development"}]})).toBeNull();
  expect(select("resume")).toBeNull();expect(select("legal",first,{"x-9router-token-saver-profile":"legal"})).toBeNull();
  expect(select("general",{input:"Plain task"}).mode).toBe("headroom");
});
it("preserves explicit opt-out and rejects missing or unqualified releases", () => {
  expect(select("session")).toBeTruthy();expect(select("session",first,{"x-9router-token-saver":"off"})).toBeNull();
  activate("c".repeat(64));expect(select("missing")).toBeNull();expect(studioSaverStatus(root).installed).toBe(false);
});
it("injects the selected official rules once while preserving tool IDs and schemas", () => {
  const rule=select("retry").prompt;
  const body={instructions:"Base",tools:[{name:"read"}],input:[{type:"function_call_output",call_id:"id-1",output:"source"}]};
  const original=structuredClone(body);
  injectSystemPrompt(body,"openai-responses",rule);injectSystemPrompt(body,"openai-responses",rule);
  expect(body).toEqual({...original,instructions:"Base\n\n"+rule});
});

it("allows only a release-tested level for the stated workload", () => {
  expect(select("optIn",{input:"/saver development ponytail full"}).mode).toBe("ponytail");
  expect(select("blocked",{input:"/saver legal ponytail full"})).toBeNull();
  expect(select("untested",{input:"/saver development ponytail ultra"})).toBeNull();
  const disabled=selectStudioSaver({root,body:first,headers:{session_id:"unsupported"},model:"other-model",provider:"codex",settings:{managed:true}});
  expect(disabled).toBeNull();
  const untested = { root,body:first,headers:{session_id:"fast"},apiKey:"fixture",model:"gpt-6.2-sol",provider:"codex",tier:"fast",effort:"medium",settings:{managed:true} };
  expect(selectStudioSaver(untested)).toBeNull();
  expect(select("fast")).toBeNull();
  expect(selectStudioSaver({root,body:first,headers:{session_id:"platform"},model:"gpt-6.2-sol",provider:"openai",tier:"ultrafast",effort:"low",settings:{managed:true}})).toBeNull();
});

it.runIf(process.env.HEADROOM_TEST_URL)("verifies new native workers through Responses while preserving raw user data", async () => {
  const longPath="src/quarterly/warehouse/keep-every-single-path-and-every-search-result/inventory/data.js";
  const search=Array.from({length:8},(_,i)=>longPath+":"+(i+1)+":exact line "+i).join("\n")+"\n";
  const records=JSON.stringify(Array.from({length:100},(_,i)=>({invoice:"INV-"+i,quantity:100,status:"posted"})),null,2);
  for (const [mode, input] of [["rtk",search],["caveman-data",records]]) {
    const body={instructions:input,tools:[{name:"ledger"}],input:[{role:"user",content:input},
      {type:"function_call_output", call_id:"audit",output:input}]};
    const stats=await compressWithHeadroom(body,{ enabled:true,verified:true,method:mode,format:"openai-responses",
      url:process.env.HEADROOM_TEST_URL+"/"+mode });
    expect(stats?.tokens_saved).toBeGreaterThan(0);
    expect(body.instructions).toBe(input);expect(body.input[0].content).toBe(input);
    expect(body.input[1].call_id).toBe("audit");expect(body.input[1].output).not.toBe(input);
  }
});

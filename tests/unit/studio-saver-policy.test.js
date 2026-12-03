import { beforeEach, afterEach, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { selectStudioSaver, studioSaverStatus } from "../../open-sse/rtk/studioSavers.js";
import { applyStudioSaverSteps } from "../../open-sse/rtk/headroom.js";
import { injectSystemPrompt } from "../../open-sse/rtk/systemInject.js";

let root;
const a = "a".repeat(64), b = "b".repeat(64);
const tools = {headroom:{mode:"verified-tables",codec:"densify"},rtk:{mode:"verified-search"},
  caveman:{tables:"off",writing:"off"},ponytail:{coding:"off"}};
const routes = {"gpt-6.2-sol":["codex/ultrafast/low"],"gpt-6.2-astra":["codex/ultrafast/low"]};

function release(id, settings = tools) {
  const dest = path.join(root, "releases", id);
  mkdirSync(dest, {recursive:true});
  const quality = {fixedSettings:{version:1, tools:settings, routes},controls:{general:{"headroom:full":routes},development:{"ponytail:full":routes}}};
  for (const [file, data] of Object.entries({"manifest.json":{versions:{ponytail:"v5.3.3"}},"quality.json":quality,
    "prompts.json":{ponytail:{full:"Released coding instructions"},caveman:{full:"Released writing instructions"}}})) {
    writeFileSync(path.join(dest,file),JSON.stringify(data));
  }
}

function activate(id) {
  if (existsSync(path.join(root,"current"))) unlinkSync(path.join(root,"current"));
  symlinkSync(path.join("releases",id),path.join(root,"current"));
}

function select(extra={}) {
  return selectStudioSaver({root, headers:{}, model:"gpt-6.2-sol", provider:"codex", tier:"ultrafast", effort:"low",settings:{managed:true},...extra});
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(),"studio-saver-policy-"));
  release(a); release(b,{...tools,headroom:{mode:"off"},caveman:{tables:"verified-toon",writing:"off"}}); activate(a);
});
afterEach(() => rmSync(root,{recursive:true,force:true}));

it("uses one identical configuration regardless of chat, topic, obsolete labels or history", () => {
  const fixed=select();
  expect(fixed.mode).toBe("fixed");
  expect(fixed.steps.map(x=>x.method)).toEqual(["headroom","rtk"]);
  expect(fixed.prompt).toBe("");
  for (const topic of ["legal","search","development","finance","off"]) {
    const headers={session_id:topic,"x-9router-token-saver-profile":topic};
    expect(select({headers,body:{input:"/saver "+topic}})).toEqual(fixed);
    expect(select({headers,body:{previous_response_id:"earlier",input:[{role:"assistant",content:"Continue"}]}})).toEqual(fixed);
  }
  expect(existsSync(path.join(root,"sessions"))).toBe(false);
});

it("applies a qualified release to both old and new chats and respects rollback", () => {
  const session={headers:{session_id:"old"}};
  expect(select(session).id).toBe(a);activate(b);
  expect(select(session)).toEqual(select({headers:{session_id:"new"}}));
  expect(select(session).steps.map(x=>x.method)).toEqual(["caveman-data","rtk"]);
  activate(a);expect(select(session).id).toBe(a);
  expect(studioSaverStatus(root).fixedSettings.tools).toEqual(tools);
});

it("keeps the request opt-out and passes through untested transport controls", () => {
  expect(select({headers:{"x-9router-token-saver":"OFF"}})).toBeNull();
  expect(select({model:"other"})).toBeNull();expect(select({provider:"openai"})).toBeNull();
  expect(select({tier:"fast"})).toBeNull();expect(select({effort:"high"})).toBeNull();
  activate("c".repeat(64));expect(select()).toBeNull();expect(studioSaverStatus(root).installed).toBe(false);
});

it("applies manual choices only with the global switch off", () => {
  expect(select({settings:{managed:false,headroom:true,verified:true}}).mode).toBe("headroom");
  expect(select({settings:{managed:false,ponytail:true,ponytailLevel:"full"}}).prompt).toBe("Released coding instructions");
  expect(select({settings:{managed:false}})).toBeNull();
  expect(select({settings:{managed:true,ponytail:true,caveman:true,rtk:false}})).toEqual(select());
});

it("injects the one qualified release instruction once and leaves native tool IDs intact", () => {
  const c="c".repeat(64);
  release(c,{...tools,ponytail:{coding:"full"}});activate(c);
  const policy=select();expect(policy.prompt).toBe("Released coding instructions");
  const body={instructions:"Base",tools:[{name:"read"}],input:[{type:"function_call_output",call_id:"t1",output:"source"}]};
  const original=structuredClone(body);
  injectSystemPrompt(body,"openai-responses",policy.prompt);injectSystemPrompt(body,"openai-responses",policy.prompt);
  expect(body).toEqual({...original,instructions:"Base\n\n"+policy.prompt});
});

it.runIf(process.env.HEADROOM_TEST_URL)("runs the same steps on a mixed request, preserves roles and produces stable replay", async () => {
  const longPath="src/quarterly/warehouse/keep-every-single-path-and-every-search-result/inventory/data.js";
  const search=Array.from({length:8},(_,i)=>longPath+":"+(i+1)+":exact line "+i).join("\n")+"\n";
  const records=JSON.stringify(Array.from({length:100},(_,i)=>({invoice:"INV-"+i,quantity:100,status:"posted"})),null,2);
  const original={instructions:records,tools:[{name:"ledger"}],input:[{role:"user",content:search},
    {type:"reasoning",id:"r1",encrypted_content:"retained"},
    ...[records,search,"Do not remove clause 4.2.",'[{"unit":1e-7}]'].map((output,i)=>({type:"function_call_output",call_id:"id-"+i,output}))]};
  for (const method of ["headroom","caveman-data"]) {
    const steps=[{method,url:process.env.HEADROOM_TEST_URL+(method==="headroom"?"":"/caveman-data")},
      {method:"rtk",url:process.env.HEADROOM_TEST_URL+"/rtk"}];
    const body=structuredClone(original);
    const options={enabled:true,format:"openai-responses",diagnostics:{}};
    const stats=await applyStudioSaverSteps(body,steps,options);
    expect(stats?.methods).toEqual([method,"rtk"]);expect(stats.tokens_saved).toBeGreaterThan(0);
    expect(body.instructions).toBe(records);expect(body.input.slice(0,2)).toEqual(original.input.slice(0,2));
    expect(body.input.slice(4)).toEqual(original.input.slice(4));
    expect(body.input[2].call_id).toBe("id-0");expect(body.input[3].call_id).toBe("id-1");
    const replay=structuredClone(original);await applyStudioSaverSteps(replay,steps,options);expect(replay).toEqual(body);
  }
});

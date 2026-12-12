import { describe, expect, it } from "vitest";
import { compareAstra, astraQualified, noteAstraRefusal, astraAvailable } from "../../open-sse/services/astraSpeed.js";
import { speedOwner } from "../../open-sse/services/ultrafastPolicy.js";
import { resolveControls, applyControls, assertOutboundControls } from "../../open-sse/services/studioControls.js";
const model="gpt-6.3-astra";
const s={sentTier:"default",requestId:"s",sentEffort:"low",reportedTier:"default",reportedModel:model,
  referenceTokens:767,tokensAfterFirst:765,reads:25,durationMs:14000,tps:50};
const f={...s,sentTier:"priority",requestId:"f",tps:62.5};
describe("Astra Fast",()=>{
  it("requires comparable complete samples and keeps tier evidence separate",()=>{
    const c={provider:"codex",id:"a",accessToken:"fixture"};
    const pair=compareAstra("codex",s,f,1000);
    const row={connectionId:c.id,provider:c.provider,owner:speedOwner(c),astra:pair};
    expect(pair).toMatchObject({ratio:1.25,tierConfirmed:false,reason:null});
    expect(astraQualified(c,row,1001)).toBe(true);
    expect(astraQualified({...c,accessToken:"changed"},row,1001)).toBe(false);
    expect(astraQualified(c,row,1801000)).toBe(false);
    for(const bad of [{tps:62.4},{partial:true},{tps:null},{reads:1},{sentEffort:"high"},{reportedModel:"other"},{referenceTokens:765},{reason:"output-mismatch"},{requestId:"s"}]){
      expect(compareAstra("codex",s,{...f,...bad},1000).qualifiedUntil).toBe(0);
    }
    expect(compareAstra("openai",s,f,1000).qualifiedUntil).toBe(0);
    expect(compareAstra("openai",s,{...f,reportedTier:"priority"},1000).tierConfirmed).toBe(true);
  });
  it("bounds model refusals to the exact account and never rotates accepted turns",()=>{
    const c={id:"test",provider:"codex",accessToken:"original"};
    const control={provider:"codex",model,effort:"low"};
    const refusal={success:false,status:400,upstreamError:{code:"model_not_found"},
      error:"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."};
    expect(noteAstraRefusal(c,control,{...refusal,fallbackSafe:false},1)).toBe(false);
    expect(noteAstraRefusal(c,control,{...refusal,success:true},1)).toBe(false);
    expect(noteAstraRefusal(c,control,refusal,1)).toBe(true);
    expect(astraAvailable(c,control,2)).toBe(false);
    expect(astraAvailable(c,{...control,model:"gpt-6.2-sol"},2)).toBe(true);
    expect(astraAvailable({...c,accessToken:"new"},control,2)).toBe(true);
    expect(astraAvailable(c,control,1800001)).toBe(true);
  });
  it("protects native and Responses Persistent contracts",()=>{
    for(const provider of ["openai","codex"]){
      expect(()=>resolveControls(provider,model,{service_tier:"ultrafast"})).toThrow();
      expect(()=>resolveControls(provider,"gpt-6.2-sol",{reasoning:{effort:"disabled"}})).toThrow();
    }
    const b={input:[],reasoning:{experimental:{persistent:{deadline:"24h"}}}};
    const ctrl=resolveControls("openai",model,b,{}, {mode:"medium"});
    applyControls(b,ctrl);assertOutboundControls(b,ctrl);
    expect(b.reasoning.effort).toBeUndefined();
    expect(b.tools).toEqual([{type:"clock"}]);
    expect(()=>resolveControls("openai",model,b,{effort:"high"})).toThrow();
  });
});

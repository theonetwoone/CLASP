'use strict';
// Run after tsc. Exercise the real provider factory, budget guard and HTTP encoders in memory.
const a = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'clasped-tuning-'));
process.env.CLASP_HOME = temp;
const { controls, customVision, validateTuning, launchSettings, replyCeiling } = require('../dist/core/integrations/clasped-tuning');
const desktop = require('../dist/core/integrations/clasped');
const { makeProvider } = require('../dist/core/providers');
const { OpenAIProvider } = require('../dist/core/providers/openai');
const { RUNTIME_ENDPOINT } = require('../dist/core/config');
const { resolveContextBudget } = require('../dist/core/context/request-budget');
const model = {id:'qwen4-heretic', backend:'ninfer', context:204800};
const atomic = {id:'qwen4-atomic', backend:'llama', context:98304};
const text = {id:'qwen4-abliterated', backend:'qwengine', context:65536};
const vision = {...text, id:'qwen4-abliterated-vision', context:204800};
const validate = (raw, profile=model, placement=true) => validateTuning(raw,profile,placement);
const custom = {context:131072, expertCacheMiB:2560, temperature:.65, topP:.87, topK:15,
  minP:.01, presencePenalty:.25, maxOutputTokens:4096};

function limits() {
  a.equal(customVision({...vision,vision:true}),false);
  a.equal(customVision({...model,vision:true}),false);
  a.equal(customVision({...text,vision:false}),false);
  a.equal(customVision({...atomic,vision:true}),false);
  const defaults = thinking => Object.fromEntries(controls(model,true,thinking).map(c=>[c.key,c.initial]));
  a.deepEqual([true,false].map(t=>[defaults(t).temperature,defaults(t).topP,defaults(t).presencePenalty]),
    [[1,.95,0],[.7,.8,1.5]]);
  a.deepEqual([8192,65536,204800].map(replyCeiling),[2048,16384,32768]);
  a.deepEqual(validate(undefined),{});
  a.deepEqual(validate({context:model.context}),{});
  a.deepEqual(validate(custom),custom);
  a.deepEqual(launchSettings(validate(custom)),{context:131072,expertCacheMiB:2560});
  a.deepEqual(launchSettings(validate({temperature:0,topP:1,minP:0})),{});
  a.deepEqual(launchSettings(validate({cpuMoe:40,topK:100},atomic)),{cpuMoe:40});
  a.deepEqual(validate({context:8192,maxOutputTokens:2048,topK:20},text),
    {context:8192,maxOutputTokens:2048,topK:20});
  a.deepEqual(validate({presencePenalty:-2,temperature:2,topK:64},model,false),
    {presencePenalty:-2,temperature:2,topK:64});
  for (const raw of [null, [], 0, 'bad', {unrecognized:1}, JSON.parse('{"__proto__":1}'),
    {temperature:null},{temperature:-1},{temperature:NaN},{topK:'12'},{topK:1.5},{topK:65},
    {topP:0},{topP:1.01},{minP:Infinity},{minP:.005},{presencePenalty:-2.1},{presencePenalty:2.1},
    {expertCacheMiB:512},{expertCacheMiB:2300},{expertCacheMiB:10752},{cpuMoe:16},
    {context:8191},{context:205824},{context:9000},{maxOutputTokens:128},{maxOutputTokens:33024},
    {context:8192,maxOutputTokens:2304}]) a.throws(()=>validate(raw), /Clasped|reply limit/);
  for (const [profile,raw] of [[text,{topK:21}],[vision,{context:65536}],[vision,{expertCacheMiB:2560}],
    [atomic,{expertCacheMiB:2048}],[atomic,{cpuMoe:11}],[atomic,{cpuMoe:41}],[atomic,{context:204800}]])
    a.throws(()=>validate(raw,profile), /Clasped/);
  a.throws(()=>validate({context:65536},model,false), /Clasped/);
  a.throws(()=>validate({expertCacheMiB:2560},model,false), /Clasped/);
}

const originalFetch = globalThis.fetch;
const originalRuntime = desktop.desktopRuntime;
const messages = [{role:'user',content:'Offline fixture'}];
const config = {provider:'openai', model:model.id, baseUrl:RUNTIME_ENDPOINT, apiKey:'clasp-local',
  useServerDefaults:true, toolMode:'native', contextWindow:model.context, vision:true};
const picks = b => Object.fromEntries(Object.entries(b).filter(([k])=>
  ['temperature','top_p','top_k','min_p','presence_penalty','repeat_penalty'].includes(k)));
const sse = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  {headers:{'content-type':'text/event-stream'}});
const sent = [];
function provider(raw,laptop) {
  const tuning=validate(raw);
  const context=tuning.context ?? model.context;
  desktop.desktopRuntime = ()=>({id:model.id,context,session:'offline',tuning,laptop});
  return makeProvider({...config,contextWindow:context});
}
async function request(p, opts={}, stream=false) {
  const start = sent.length;
  let answer;
  if(stream) {
    for await (const event of p.streamChat(messages,[],opts)) {
      if(event.type==='result') answer=event.result;
    }
  } else answer=await p.chat(messages,[],opts);
  a.equal(answer?.text,'ok');
  a.equal(sent.length,start+1);
  const body = sent[start];
  for(const key of ['context','expertCacheMiB','cpuMoe','maxOutputTokens','tuning'])
    a.equal(Object.hasOwn(body,key),false,key+' leaked to model');
  return body;
}
async function wire() {
  globalThis.fetch=async (url,init)=>{
    a.equal(url,RUNTIME_ENDPOINT+'/chat/completions');
    a.equal(init.method,'POST');
    const body=JSON.parse(init.body);
    sent.push(body);
    return body.stream ? sse() : Response.json({choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]});
  };
  for (const id of ["qwen4-local-a","qwen4-local-b","qwen4-local-c","qwen4-local-d"]) {
    const profile={...vision,id,vision:true};
    const slider=Object.fromEntries(controls(profile,true,true).map(c=>[c.key,c]));
    a.equal(slider.context.min,65536);
    a.deepEqual(validate({context:131072},profile),{context:131072});
    a.throws(()=>validate({context:32768},profile));
    const local=(tuning={})=>{
      desktop.desktopRuntime=()=>({id,customVision:customVision(profile),context:204800,session:'offline',tuning});
      return makeProvider({...config,model:id});
    };
    for(const stream of [false,true]) {
      const sent=await request(local(),{thinking:true},stream);
      a.equal(sent.temperature,slider.temperature.initial);
      a.equal(sent.presence_penalty,slider.presencePenalty.initial);
      a.equal(sent.temperature,.75);
      a.equal(sent.presence_penalty,.25);
    }
    const zero=await request(local({presencePenalty:0,temperature:0}));
    a.equal(zero.temperature,0);
    a.equal(zero.presence_penalty,0);
    a.equal((await request(local(),{temperature:0})).temperature,0);
  }
  const tuned=provider(custom);
  const budget=resolveContextBudget({provider:tuned,requestedOutputTokens:16384,buildLike:true});
  a.equal(budget.outputReserveTokens,4096);
  a.equal(budget.modelContextTokens,131072);
  for(const stream of [false,true]) {
    const body=await request(tuned,{maxTokens:16384,thinking:true},stream);
    a.deepEqual(picks(body),{temperature:.65,top_p:.87,top_k:15,min_p:.01,presence_penalty:.25});
    a.equal(body.max_tokens,4096);
    a.equal(tuned.lastRequestReceipt().outputReserveTokens,body.max_tokens);
    a.equal(tuned.lastRequestReceipt().contextWindow,131072);
  }
  const helper=await request(tuned,{temperature:0,maxTokens:384,thinking:false});
  a.equal(helper.temperature,0);
  a.equal(helper.max_tokens,384);
  const sparse=await request(provider({presencePenalty:0}),{thinking:false});
  a.deepEqual(picks(sparse),{presence_penalty:0});
  a.deepEqual(picks(await request(provider({temperature:0}))),{temperature:0});
  const reset=provider({});
  for(const thinking of [true,false]) {
    const body=await request(reset,{thinking,maxTokens:16384});
    a.deepEqual(picks(body),{});
    a.equal(body.max_tokens,16384);
    a.equal(reset.lastRequestReceipt().contextWindow,204800);
  }
  // Even if passed stale options, neither paired transport nor another engine inherits them.
  let pairedCalls=0;
  const laptop=async body=>{pairedCalls++; sent.push(structuredClone(body)); return sse();};
  const linked=provider({temperature:.65,topP:.87,maxOutputTokens:4096},laptop);
  const remote=await request(linked,{maxTokens:8192});
  a.equal(pairedCalls,1);
  a.deepEqual(picks(remote),{});
  a.equal(remote.max_tokens,8192);
  a.equal(linked.lastRequestReceipt().outputReserveTokens,8192);
  const other=tuning=>new OpenAIProvider(config,'ninfer',undefined,true,undefined,tuning);
  a.equal(other(custom).capabilities().maxOutputTokens,other().capabilities().maxOutputTokens);
  a.deepEqual(await request(other(custom),{maxTokens:8192}),await request(other(),{maxTokens:8192}));
}
async function main() {
  try {
    limits();
    await wire();
    console.log('PASS Clasped tuning bounds, budget, sparse JSON and SSE, helper overrides, reset and transport isolation');
  } finally {
    globalThis.fetch=originalFetch;
    desktop.desktopRuntime=originalRuntime;
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

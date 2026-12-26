// Offline model selection and reconnect test. Optional Windows host fixture accepts a synthetic worker.
const assert=require("node:assert/strict");
const {spawn}=require("node:child_process");
const {once}=require("node:events");
const {createInterface}=require("node:readline");
const {join}=require("node:path");
const fs=require("node:fs");
const root=fs.mkdtempSync(join(require("node:os").tmpdir(),"clasp-pc-"));
process.env.USERPROFILE=process.env.HOME=root;
delete process.env.CLASP_RUNTIME_SESSION;
const bridge=require("../dist/core/integrations/clasped");
const {LaptopLink}=require("../dist/core/integrations/laptop-link");
const {makeProvider}=require("../dist/core/providers");
const {loadConfig}=require("../dist/core/config");
let fetches=0;
global.fetch=()=>{ fetches++; throw Error("Unexpected unpaired HTTP request"); };
const status={connected:true,remembered:true,contextTokens:204800,maxOutputTokens:32768,
  model:"qwen4-abliterated-vision",vision:true,binding:"private-binding"};
let mode="", last;
const fake={
  status:()=>status, pair:async()=>status, reconnect:async()=>status, refresh:async()=>status,
  forget:async()=>{}, disconnect:async()=>{},cancelPending(){},
  async infer(binding,body,signal){
    assert.equal(binding,status.binding);
    assert.equal(body.stream,true);
    assert.ok(body.max_tokens<=status.maxOutputTokens);
    assert.ok(signal);
    last=body;
    if(mode==="offline")throw Error("Offline");
    const tool=body.tools && body.messages.at(-1).role!=="tool";
    const delta=tool ? {tool_calls:[{index:0,id:"call_123",type:"function",function:{name:"inspect",arguments:"{}"}}]} : {content:"Local test"};
    const parts=[{choices:[{delta}]},{choices:[],usage:{prompt_tokens:24,completion_tokens:8}}];
    if(mode!=="cut")parts.push({choices:[{delta:{},finish_reason:tool?"tool_calls":"stop"}]});
    return new Response(parts.map(frame=>"data: "+JSON.stringify(frame)+"\n\n").join("")+"data: [DONE]\n\n");
  }
};
async function main(){
  const worker=process.argv[2];
  let child;
  const store={testLoopback:true,path:join(root,"pc"),encode:s=>Buffer.from(s),decode:b=>b.toString()};
  let provider,code;
  const apply=()=>{
    const cfg=loadConfig(root);
    if(bridge.desktopRuntime()) {
      assert.equal(cfg.provider.vision,true);
      assert.equal(cfg.provider.contextWindow,204800);
      provider=makeProvider(cfg.provider);
    }
  };
  const change=action=>bridge.changeLaptopRuntime(action,code,true,apply);
  try{
    if(worker){
      child=spawn(worker,process.argv.slice(3),{windowsHide:true,stdio:["pipe","pipe","inherit"]});
      [code]=await once(createInterface({input:child.stdout}),"line");
    }
    bridge.configureLaptopLink(worker?new LaptopLink(store):fake);
    await change("pair");
    assert.equal(bridge.desktopRuntimeStatus().remote,true);
    assert.equal(bridge.desktopRuntimeStatus().laptop.binding,undefined);
    await assert.rejects(bridge.changeDesktopRuntime("qwen4-heretic",apply),/Disconnect/);
    const tools=[{name:"inspect",description:"Inspect test",parameters:{type:"object",properties:{}}}];
    const messages=[{role:"system",content:"Fixture"},{role:"user",content:"Check",attachments:[{mime:"image/png",
      data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]}];
    const opts={maxTokens:99000,timeoutMs:8000,claspedProgress:{headers(){throw Error("Polled a local service");}}};
    let first;
    for await(const ev of provider.streamChat(messages,tools,opts))if(ev.type==="result")first=ev.result;
    assert.equal(first.toolCalls[0].name,"inspect");
    assert.equal(first.usage.completion,8);
    if(!worker)assert(last.messages[1].content.some(p=>p.type==="image_url"));
    const next=[...messages,{role:"assistant",content:"",toolCalls:first.toolCalls,providerMeta:first.providerMeta},
      {role:"tool",toolCallId:first.toolCalls[0].id,name:"inspect",content:"done"}];
    const answer=await provider.chat(next,tools,opts);
    assert.equal(answer.text,"Local test");
    if(!worker){
      assert.equal(last.messages.at(-1).tool_call_id,"call_123");
      mode="cut";
      await assert.rejects(provider.chat(messages,tools,opts),/terminal/);
      mode="offline";
      await assert.rejects(provider.chat(messages,[],opts),/Offline/);
      mode="";
    }
    const old=provider;
    await change("refresh");
    await assert.rejects(old.chat(messages,[],opts),/changed/);
    await change("disconnect");
    if(worker)bridge.configureLaptopLink(new LaptopLink(store));
    await change("reconnect");
    assert.equal((await provider.chat(messages,[],opts)).text,"Local test");
    await change("forget");
    assert.equal(bridge.desktopRuntime(),undefined);
    await assert.rejects(provider.chat(messages,[],opts),/changed/);
    assert.equal(fetches,0);
    console.log("PASS linked provider, model context, image, tool replay, SSE usage, reconnect, stale request isolation",worker?"Windows TLS":"offline");
  }finally{
    await bridge.shutdownDesktopRuntime();
    if(child){child.stdin.end("stop\n"); if(child.exitCode===null)await once(child,"exit");assert.equal(child.exitCode,0);}
    fs.rmSync(root,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

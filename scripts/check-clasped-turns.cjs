// Offline regressions for a long Qwen4 tool run. Uses only synthetic workspaces.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const crypto = require("node:crypto"), assert = require("node:assert/strict");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "clasped-turns-"));
process.env.CLASP_HOME = path.join(sandbox, "home");
const { OpenAIProvider } = require("../dist/core/providers/openai");
const { writeRecoveryHint, runAgent } = require("../dist/core/agent/loop");
const { DEFAULT_CONFIG } = require("../dist/core/config");
const { Emitter } = require("../dist/core/events");
const { Registry } = require("../dist/core/tools/registry");
const { registerFsTools } = require("../dist/core/tools/fs");
const { CheckpointStore } = require("../dist/core/tools/checkpoints");
const { resolveContextBudget } = require("../dist/core/context/request-budget");
const config = { provider:"openai", model:"qwen4-abliterated-vision", baseUrl:"http://127.0.0.1:1/v1",
  useServerDefaults:true, apiKey:"offline", contextWindow:204800, vision:true, toolMode:"native" };
const adapter = new OpenAIProvider(config,"clasp-runtime",undefined,true);
const hash = text => crypto.createHash("sha256").update(text).digest("hex");
const tool = {name:"write_file", description:"Write a file", parameters:{type:"object",properties:{path:{type:"string"},content:{type:"string"}}}};
const reasoning = { level:"xhigh", guidance:"" };

function wireChecks() {
  const long = "Initial decision. A small dependency.\n".repeat(12) + "Long scratch. ".repeat(1200) + "\nLast decision.";
  const call = { id:"call-1", name:"write_file", arguments:{ path:"report.md", content:"内容\n".repeat(18000) } };
  const messages = [
    {role:"user", content:"keep the user's input"},
    {role:"assistant", content:"Complete visible text. ".repeat(600), reasoningText:long, toolCalls:[call]},
    {role:"tool", name:"write_file", toolCallId:"call-1", content:"OK hash " + hash(call.arguments.content)},
  ];
  const original = JSON.stringify(messages);
  const wire = (p=adapter, history=messages, opts={}) =>
    p.buildBody(history,[tool],{reasoning,maxTokens:16384,...opts},true).body;
  const first = wire();
  const assistant = first.messages[1];
  assert.equal(first.temperature,undefined);
  assert.equal(first.top_p,undefined);
  assert.equal(first.reasoning_effort,"xhigh");
  assert.equal(first.max_tokens,16384);
  assert.equal(wire(adapter,messages,{maxTokens:32768}).max_tokens,32768);
  assert.equal(wire(adapter,messages,{temperature:0}).temperature,0);
  assert.equal(adapter.resolveReasoning(reasoning).transport,"native");
  for (const [level, effort] of Object.entries({off:"off",low:"low",mid:"high",xhigh:"xhigh"})) {
    assert.equal(adapter.resolveReasoning({level,guidance:""}).resolved, effort);
    assert.equal(wire(adapter,messages,{reasoning:{level,guidance:""}}).reasoning_effort,effort);
  }
  assert.equal(assistant.content,messages[1].content);
  assert(assistant.reasoning_content.startsWith("Initial decision."));
  assert(assistant.reasoning_content.endsWith("Last decision."));
  assert(assistant.reasoning_content.length<=4096);
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments),call.arguments);
  assert.equal(assistant.tool_calls[0].id,call.id);
  assert.equal(first.messages[2].content,messages[2].content);
  assert.equal(first.messages[2].tool_call_id,call.id);
  assert.deepEqual(wire(adapter,[...messages,{role:"user",content:"Next"}]).messages.slice(0,3),first.messages);
  assert.equal(JSON.stringify(messages),original);
  for (const change of [{toolCalls:undefined},{reasoningMeta:{signature:"preserve"}},{reasoningText:"short"}]) {
    const row={...messages[1],...change};
    assert.equal(wire(adapter,[row]).messages[0].reasoning_content,row.reasoningText);
  }
  const explicit = new OpenAIProvider({...config,chatTemplateKwargs:{preserve_thinking:true}},"clasp-runtime",undefined,true);
  assert.equal(wire(explicit).messages[1].reasoning_content,long);
  for (const model of ["qwen4-switchable","qwen4-atomic","qwen4-heretic","qwen4-custom"]) {
    const other = new OpenAIProvider({...config,model},"clasp-runtime",undefined,true);
    assert.equal(other.resolveReasoning(reasoning).transport,"guidance-only");
    assert.equal(wire(other).messages[1].reasoning_content,long);
  }
  const budget = {provider:adapter,tools:[tool],currentMessageTokens:42702,requestedOutputTokens:32768};
  assert.equal(resolveContextBudget(budget).outputReserveTokens,16384);
  assert.equal(resolveContextBudget({...budget,outputLimitRecovery:true}).outputReserveTokens,32768);
  assert.equal(writeRecoveryHint({path:"invalid\npath",expectedSha256:"f".repeat(64),expectedBytes:10}),"");
  console.log("PASS Qwen4 wire, settings, large tool integrity, stable replay, opt-out and budget");
}

async function realLoop() {
  const root = path.join(sandbox, "project");
  const registry = new Registry();
  registerFsTools(registry);
  fs.mkdirSync(path.join(root,".git","hooks"),{recursive:true});
  fs.mkdirSync(path.join(root,".github"));
  fs.writeFileSync(path.join(root,".git","hooks","example"),"ignore");
  fs.writeFileSync(path.join(root,".github","keep"),"keep");
  const ctx = {root,runId:"files",approval:async()=>"allow",checkpoints:new CheckpointStore(root)};
  const list = await registry.dispatch("list_files",{},ctx);
  assert(list.output.includes(".github/keep") && !list.output.includes(".git/hooks"));
  assert((await registry.dispatch("list_files",{path:".git"},ctx)).output.includes(".git/hooks"));
  const stop = new AbortController();
  const calls = [];
  const content = "/* saved ✓ */\n".repeat(1300), end = ".last{display:grid}\n";
  const guard = {path:"style.css", expectedSha256:hash(content), expectedBytes:Buffer.byteLength(content)};
  const provider = {
    name:"clasp-runtime",estimateTokens:t=>Math.ceil(t.length/4),
    capabilities:()=>({...adapter.capabilities(),streaming:false}),
    resolveReasoning:v=>adapter.resolveReasoning(v),
    chat:async(messages,tools,opts)=>{
      if (!tools.length) throw Error("No auxiliary model calls in this fixture.");
      calls.push({messages:structuredClone(messages),max:opts.maxTokens});
      const result = {text:"",usage:{prompt:2000,completion:100}};
      const write = args=>({id:"write-"+calls.length,name:"write_file",arguments:args});
      if (calls.length===1) return {...result,toolCalls:[write({path:guard.path,content})]};
      if (calls.length===2) return {...result,providerMeta:{finish_reason:"length"},
        toolCalls:[write({path:"must-not-run",content:"discarded call"})]};
      if (calls.length===3) return {...result,toolCalls:[write({...guard,mode:"append",content:end})]};
      stop.abort();
      throw Error("Offline replay complete");
    },
  };
  const result = await runAgent({task:"Create a website with advanced textures and animation.",projectRoot:root,provider,registry,
    config:{...DEFAULT_CONFIG,provider:config,reasoning,intentClarify:"off",brainJudgment:"off"},adaptiveTaskLoop:true,
    systemPrompt:"Inspect and implement the requested project.",approval:async()=>"allow",emitter:new Emitter(),
    signal:stop.signal,maxIterations:8,intentClarify:"off",brainJudgment:"off"});
  assert.equal(calls.length,4, result.summary);
  assert.deepEqual(calls.map(c=>c.max),[16384,16384,32768,16384]);
  const ledger = fs.readFileSync(path.join(root,".clasp","runs",result.runId,"ledger.jsonl"),"utf8").trim().split(/\r?\n/).map(x=>JSON.parse(x));
  const initial = ledger.find(row=>row.kind==="model.requested" && row.data.receipt).data.receipt;
  const intent = initial.sections.find(s=>s.id==="runtime.reference-intent");
  assert(intent?.text && calls[0].messages.at(-1).content.includes(intent.text),"initial reference guidance must reach first request");
  const retry = JSON.stringify(calls[2].messages);
  assert(retry.includes(guard.expectedSha256) && retry.includes(String(guard.expectedBytes)));
  assert(retry.includes("Last successful file change") && !retry.includes("discarded call"));
  assert.equal(calls[2].messages[0].content,calls[1].messages[0].content);
  assert.equal(fs.readFileSync(path.join(root,guard.path),"utf8"),content+end);
  assert(!fs.existsSync(path.join(root,"must-not-run")));
  console.log("PASS real loop, first-turn reference guidance, 16k → 32k → 16k, no partial write, guarded append and Git discovery");
}

async function discoveryDecision(stance) {
  const root=path.join(sandbox,"open-"+stance);
  fs.mkdirSync(root,{recursive:true});
  const stop = new AbortController();
  const registry = new Registry();
  registerFsTools(registry);
  for (const name of ["web_search","browse_page"]) registry.register({
    name, description:"offline fixture", toolsets:["core","web"], tier:"network",
    parameters:{type:"object",properties:{}},
    handler:async()=>{throw Error("No external requests in this test");}
  });
  const captures=[];
  const provider={ name:"clasp-runtime",estimateTokens:t=>Math.ceil(t.length/4),
    capabilities:()=>({...adapter.capabilities(),streaming:false}),
    resolveReasoning:v=>adapter.resolveReasoning(v),
    chat:async(messages,tools,opts)=>{
      if (!tools.length)throw Error("No extra model call");
      captures.push({level:opts.reasoning.level,tools:tools.map(t=>t.name),body:JSON.stringify(messages)});
      if(captures.length>1){stop.abort();throw Error("Stopped after decision");}
      return {text:"",usage:{prompt:2000,completion:100},toolCalls:[{id:"list",name:"list_files",arguments:{}}]};
    }};
  await runAgent({task:"Build a website with original art direction and animation.",projectRoot:root,provider,registry,
    config:{...DEFAULT_CONFIG,provider:config,reasoning,researchStance:stance},researchStance:stance,
    adaptiveTaskLoop:true,systemPrompt:"Inspect and implement the requested project.",approval:async()=>"allow",
    emitter:new Emitter(),signal:stop.signal,maxIterations:8,intentClarify:"off",brainJudgment:"off",reasoning});
  // No semantic contract was available. A quality adjective or animation
  // request alone cannot lower effort or start a discovery pass.
  assert.deepEqual(captures.map(c=>c.level),["xhigh","xhigh"]);
  assert(!captures[0].body.includes("Evidence before concept"));
  if(stance==="auto")assert(captures[0].tools.includes("web_search"));
  assert(captures[0].tools.includes("write_file"));
  assert(!captures[1].body.includes("Evidence before concept"));
  assert.equal(reasoning.level,"xhigh");
  console.log("PASS discovery",stance,"and original reasoning on next turn");
}

async function discoveryStudy(mode) {
  const root=path.join(sandbox,"follow-"+mode);
  fs.mkdirSync(root,{recursive:true});
  const stop = new AbortController();
  const registry = new Registry();
  registerFsTools(registry);
  const url="https://studio.example/";
  const listing={url,galleryHost:"httpster.net",galleryUrl:"https://httpster.net/"};
  const page={url,mode:"both",shots:[{path:"wide.png",viewport:"wide"}],title:"Study",
    designProbe:"body { font-size: 16px; } h1 { font-size: 64px; }",
    designObservation:"Viewport 1264×761 scrollY=0\nComposition main [0,0,1264,750] grid\nMedia canvas [0,0,500,700] intrinsic=1000×1400 renderer unverified"};
  for(const name of ["web_search","browse_page","run_notes"]) registry.register({
    name, description:"offline fixture", toolsets:["core","web"], tier:name==="run_notes"?"read":"network",
    parameters:{type:"object",properties:{query:{type:"string"},url:{type:"string"},mode:{type:"string"},visualReferences:{type:"boolean"}}},
    handler:async()=>({ok:true,output:"Test reference",data:name==="web_search"?{hits:[listing]}:name==="browse_page"?page:{}})
  });
  const task="Create a visually stunning animated portfolio website. Include a hero, services and contact. Use HTML, CSS and JavaScript.";
  const captures=[], logs=[];
  const emitter=new Emitter();
  emitter.on(e=>{if(e.type==="status")logs.push(e.data.message)});
  const provider={ name:"clasp-runtime",estimateTokens:t=>Math.ceil(t.length/4),
    capabilities:()=>({...adapter.capabilities(),streaming:false}),
    resolveReasoning:v=>adapter.resolveReasoning(v),
    chat:async(messages,tools,opts)=>{
      if(!tools.length) return {text:JSON.stringify({objective:task,workspaceDelivery:"required",
        researchNeed:"not_needed",researchNeedRationale:"The implementation is familiar.",
        ...(mode==="legacy"?{}:{visualNeed:mode==="locked"?"locked":"explore"}),
        deliverables:["index.html"],criteria:[],verification:["Inspect the result"]})};
      captures.push({level:opts.reasoning.level,tools:tools.map(t=>t.name),body:JSON.stringify(messages)});
      const reply=(name,args)=>({text:"",usage:{prompt:2000,completion:100},toolCalls:[{id:"test"+captures.length,name,arguments:args}]});
      if(mode!=="locked" && captures.length===1)return reply("web_search",{query:"motion",visualReferences:true});
      if(mode!=="locked" && captures.length===2)return mode==="skip"?reply("run_notes",{}):reply("browse_page",{url,mode:"both"});
      stop.abort();throw Error("Offline stop");
    }};
  const result=await runAgent({task,projectRoot:root,provider,registry,config:{...DEFAULT_CONFIG,provider:config,reasoning,researchStance:"auto"},
    researchStance:"auto",adaptiveTaskLoop:true,forceAdaptiveTaskLoop:true,systemPrompt:"Implement the brief.",
    approval:async()=>"allow",emitter,signal:stop.signal,maxIterations:12,intentClarify:"off",brainJudgment:"off",reasoning});
  const records = fs.readFileSync(path.join(root,".clasp","runs",result.runId,"ledger.jsonl"),"utf8").trim().split(/\r?\n/).map(x=>JSON.parse(x));
  const trace = logs.filter(s=>String(s).includes("Visual research"));
  const explored=mode==="explore"||mode==="skip";
  assert.equal(captures[0].body.includes("Evidence before concept"),explored);
  assert.equal(captures[0].level,explored?"low":"xhigh");
  assert(!captures[0].body.includes("Before searching, contrast"));
  if(explored)assert(captures[0].body.includes("visualReferences=true"));
  if(mode==="locked"){assert.equal(trace.length,0);return;}
  assert.equal(captures.length,3,JSON.stringify(trace));
  assert.equal(captures[1].level,"xhigh");
  assert.equal(captures[2].level,"xhigh");
  assert(captures[0].tools.includes("write_file"));
  assert(captures[1].tools.includes("browse_page") && captures[1].tools.includes("run_notes") && !captures[1].tools.includes("write_file"), JSON.stringify([trace,captures[1].tools]));
  assert(captures[1].body.includes("studio.example"));
  assert(captures[2].tools.includes("write_file"));
  assert(trace.some(s=>s.includes("unreviewed links via httpster.net")));
  assert.equal(trace.some(s=>s.includes("measured studio.example")),mode!=="skip",JSON.stringify(trace));
  const summary=records.find(r=>r.data?.kind==="visual-discovery-summary")?.data;
  assert.equal(summary?.measuredReferences,mode==="skip"?0:1);
  assert.equal(summary?.visualSearchCalls,1);
  console.log("PASS model-selected discovery",mode,"and authoring restored");
}

(async()=>{wireChecks();await realLoop();await discoveryDecision("auto");await discoveryDecision("off");for(const mode of ["legacy","explore","skip","locked"])await discoveryStudy(mode);})()
  .finally(()=>fs.rmSync(sandbox,{recursive:true,force:true}))
  .catch(error=>{console.error(error);process.exitCode=1;});

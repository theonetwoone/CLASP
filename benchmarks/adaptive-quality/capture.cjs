// Match scripts/check-semantic-boundary.cjs at the serializer boundary. Run
// each build in a separate process so CommonJS cannot reuse the other build.
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const hash=bytes=>require('node:crypto').createHash('sha256').update(bytes).digest('hex');
const assert=require('node:assert/strict');
const [dist,out]=process.argv.slice(2);
assert.ok(dist&&out,'Usage: node capture.cjs DIST OUTPUT.json');
const repo=path.resolve(__dirname,'../..');
const build=path.resolve(dist),destination=path.resolve(out);
assert.ok(!fs.existsSync(destination),'Use a new output file');
process.chdir(repo);
const work=fs.mkdtempSync(path.join(os.tmpdir(),'clasp-quality-'));
const root=path.join(work,'workspace'),baselineDir=path.join(work,'baseline');
process.env.CLASP_HOME=path.join(work,'home');
for(const dir of [root,baselineDir,process.env.CLASP_HOME])fs.mkdirSync(dir);
const disabled=()=>{throw Error('Offline capture only')};
globalThis.fetch=disabled;
for(const op of ['spawn','spawnSync','execFile','execFileSync','exec','execSync','fork'])require('node:child_process')[op]=disabled;
for(const api of ['node:http','node:https'])for(const op of ['request','get'])require(api)[op]=disabled;
require('node:net').Socket.prototype.connect=disabled;
const load=name=>require(path.join(build,name));
load('core/context/environment').probeEnvironment=()=>'OS: win32 x64. Shell: PowerShell. Node available.\nproject: empty workspace';
const {EngineSession}=load('main/engine-session');
const {runAgent}=load('core/agent/loop');
const {OpenAIProvider}=load('core/providers/openai');
const {compileContext}=load('core/context/compiler');
const {DEFAULT_CONFIG}=load('core/config');
const {CapsuleStore}=load('core/memory/store');
const {Emitter}=load('core/events');
const {TodoStore}=load('core/tools/todo');
const {bootSqlJs}=load('core/sqljs');
const controller=load('core/agent/task-controller');
const task='Build me an impressive website with great animations and layout. I want advanced visual effects and textures throughout.';
async function main(){
 await bootSqlJs();
 const stance='eager';
 const config={...DEFAULT_CONFIG,baselineDir,researchStance:stance,
  provider:{...DEFAULT_CONFIG.provider,provider:'openai',model:'qwen4-abliterated-vision',baseUrl:'http://127.0.0.1:18084/v1',
   contextWindow:204800,maxOutputTokens:51200,toolMode:'native',vision:true,thinking:true,reasoningEffort:'xhigh',useServerDefaults:true},
  reasoning:{...DEFAULT_CONFIG.reasoning,level:'xhigh',enabled:true}};
 const provider=new OpenAIProvider(config.provider,'clasp-runtime',undefined,true);
 const base=provider.capabilities();
 provider.capabilities=()=>({...base,streaming:true,nativeTools:true,vision:true,contextWindow:204800,maxOutputTokens:51200,samplingWhileThinking:true});
 const store=new CapsuleStore(root),todoStore=new TodoStore(),emitter=new Emitter(),stop=new AbortController();
 const host={ensureInit(){},root,config,provider,store,todoStore,browsePage:disabled,capturePage:disabled,openPath:disabled,mcpClients:{listLive:()=>[]}};
 const registry=EngineSession.prototype.buildRegistry.call(host,provider);
 registry.dispatch=disabled;
 // Neutral, same intent on both versions. A style canary here would bias the
 // legacy run. This deliberately isolates downstream context assembly.
 const contract={...controller.fallbackTaskRunContract(task),objective:task,usedModel:true,
  firstMove:'Review the request',researchQuestions:[],unknowns:[],visualIntent:'open',
  visualNeed:'explore',researchNeed:'not_needed',workspaceDelivery:'required',
  criteria:[{id:'C1',kind:'deliverable',origin:'user',statement:'Deliver the requested work',
    evidenceRequired:[],acceptableEvidence:['render'],status:'unverified',evidenceIds:[],required:true}]};
 controller.createTaskRunContract=async()=>contract;
 let body;
 function collect(m,t,o,stream){
  if(!t.length)throw Error('Auxiliary calls unavailable');
  body??=provider.buildBody(m,t,o,stream).body;stop.abort();throw Error('Captured');
 }
 provider.chat=async(m,t=[],o)=>collect(m,t,o,false);
 provider.streamChat=async function*(m,t=[],o){collect(m,t,o,true)};
 try{
  await runAgent({task,projectRoot:root,provider,registry,config,systemPrompt:'',
   compileContext:(task,hints)=>compileContext({root,store,task,config,...hints,sessionMode:'new',serveMemory:true}),
   memoryStore:store,approval:disabled,emitter,todoStore,signal:stop.signal,maxIterations:50,intentClarify:'off',
   adaptiveTaskLoop:true,forceAdaptiveTaskLoop:true,brainJudgment:'off',researchStance:stance,reasoning:config.reasoning,
   capturePage:disabled,browsePage:disabled,openPath:disabled,webSearchBrowser:disabled,delegateTasks:disabled});
 }catch(error){if(!body)throw error}
 assert.equal(body.messages[1].content,task);
 const wire=JSON.stringify(body.messages);
 assert.doesNotMatch(wire,/MUSEUM_CANARY|PLANNER_CANARY|Bearer [a-zA-Z0-9._-]{16,}/);
 const modules=['agent/loop','agent/task-controller','context/compiler','context/research','providers/openai'];
 const hashes=Object.fromEntries(modules.map(k=>[k,hash(fs.readFileSync(path.join(build,'core',k+'.js')))]));
 const payload={task,stance,hashes,messages:body.messages,tools:body.tools};
 console.log(path.basename(destination),body.messages.map(m=>m.content.length),body.tools.length,'tools',hash(wire));
 fs.mkdirSync(path.dirname(destination),{recursive:true});
 fs.writeFileSync(destination,JSON.stringify(payload,null,2),{flag:'wx'});
}
main().catch(e=>{console.error(String(e.stack).slice(0,800));process.exitCode=1})
 .finally(()=>fs.rmSync(work,{force:true,recursive:true}));

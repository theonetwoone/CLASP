// Temporary desktop binding. Never persist credentials, expose them to the
// renderer, or start a process from a model path or a workspace setting.
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { desktopKit, managedHomes, setupBusy, setupStatus } from "./clasped-setup";

import { controls, customVision, launchSettings, validateTuning, type Engine, type Tuning } from "./clasped-tuning";
import type { LaptopLink } from "./laptop-link";
type RemoteInfer = (body:Record<string,unknown>, signal?:AbortSignal)=>Promise<Response>;
const sessionSettings=new Map<string,Tuning>();
type Selection = { customVision?:boolean; tuning?:Tuning; cpuMoe?:number; laptop?: RemoteInfer; id: string; context: number; vision: boolean; session: string; placement?: string; expertCacheMiB?: number };
type Speed = { output:number; first:number; long:number|null; samples:number; context:number; low:number; high:number;
  warm?:{output:number; context:number; samples:number; cache?:number; compact?:number; compactCache?:number} };
type Profile = Omit<Selection,"session"|"placement"|"laptop"> & { backend:Engine; label: string; draft: string; depth: number; installed: boolean; speed?:Speed };
// Only the per-user installation and the existing desktop integration are
// eligible. No executable or controller path is taken from the workspace.
const legacy = path.join(homedir(),"Documents","ChatGPT","Clasp","CLASP-Runtime");
const local = process.env.LOCALAPPDATA || path.join(homedir(),"AppData","Local");
const portable = path.join(local,"Clasped","CLASP-Runtime");
function interpreter(home:string) {
  return home!==legacy ? path.join(home,".venv","Scripts","python.exe") :
    path.join(local, "Programs","Python","Python312","python.exe");
}
let bridgeHome="";
const validId = /^qwen4-[a-z0-9-]{1,60}$/;
let chosen: Selection | undefined;
let proc: ChildProcessWithoutNullStreams | undefined;
let busy = false;
let waiting: ((data: Partial<Selection> & { error?: string; disconnected?:boolean }) => void) | undefined;

let link: LaptopLink | undefined;
export function configureLaptopLink(client: LaptopLink) { link=client; }
export function cancelLaptopLink() { link?.cancelPending(); }
export async function shutdownDesktopRuntime() {
  cancelLaptopLink();
  await Promise.allSettled([link?.disconnect(), stopBridge()]);
}

export function desktopRuntime() { return chosen; }
export function runtimeIsChanging() { return busy; }
// Optional, content-free benchmark summary. Do not copy prompts, paths,
// request histories or arbitrary JSON from a local profile into the UI.
function speedTable(home:string): Record<string,Speed & {depth:number;draft:string}> {
  try {
    const file=path.join(home,"profile-speeds.json");
    if(fs.statSync(file).size>65536)return {};
    return JSON.parse(fs.readFileSync(file,"utf8"))?.profiles || {};
  } catch { return {}; }
}
// Vision is a separate desktop worker using the same checkpoint. Keep the
// original text worker selectable even during an incomplete vision update.
const visionId="qwen4-abliterated-vision";
function hasVisionWorker(home:string): boolean {
  const dir=path.resolve(home,"..","Clasped-Vision");
  try {
    return [path.join(home,"clasp_vision.py"),path.join(dir,"encoder","encode.py"),
      ...["desktop.json","clasp-vision.exe","clasp-vision.dll"].map(name=>path.join(dir,"local",name))]
      .every(file=>fs.statSync(file).isFile());
  } catch { return false; }
}
function availableProfiles(home:string): Profile[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home,"profiles.json"),"utf8"));
    const speeds={...(desktopKit?.speeds as ReturnType<typeof speedTable>),...speedTable(home)};
    // Keep the baseline registrations stable for other applications and
    // comparisons. A desktop limit can only raise a registered window.
    let limits:Record<string,number>={};
    try {
      const file=path.join(home,"desktop-contexts.json");
      if(fs.statSync(file).size<=8192)limits=JSON.parse(fs.readFileSync(file,"utf8")) || {};
    } catch { /* Optional file. Both ends verify the actual window on load. */ }
    return Object.entries(raw).flatMap<Profile>(([id, entry]) => {
      if (id===visionId) return [];
      const row = entry as Record<string,unknown>;
      if (!validId.test(id) || !row || !Number.isInteger(row.context) || Number(row.context)<8192 ||
          Number(row.context)>1048576 || typeof row.vision!=="boolean" || typeof row.path!=="string") return [];
      const installed = ["path","table","adapter","library","projector","draft","manifest"].every(k => {
        if (row[k]==null) return true;
        const rel=String(row[k]).replace(/%(USERPROFILE|LOCALAPPDATA)%/gi,(_,v:string)=>process.env[v.toUpperCase()]||"");
        if (!rel || /^[\\/]{2}/.test(rel)) return false;
        return fs.existsSync(path.resolve(home,rel));
      });
      function measurement(key:string,depth:unknown,spec:unknown):Speed|undefined{
      const m = speeds[key];
      let speed: Speed | undefined;
      if(m && m.depth===depth && m.draft===spec &&
          [m.output,m.first,m.long??1,m.samples,m.context,m.low,m.high].every(n=>Number.isFinite(n)&&n>0&&n<=1048576)) {
        speed={output:m.output,first:m.first,long:m.long??null,samples:m.samples,context:m.context,low:m.low,high:m.high};
        const w=m.warm;
        if(w && Number.isFinite(w.output) && w.output>0 && w.output<10000 &&
            Number.isInteger(w.samples) && w.samples>=2 && w.samples<100000 && w.context===m.context) {
          speed.warm={output:w.output,context:w.context,samples:w.samples};
          if([w.cache,w.compact,w.compactCache].every(n=>typeof n==="number" && Number.isSafeInteger(n) && n>0 && n<65536)){
            Object.assign(speed.warm,{cache:w.cache,compact:w.compact,compactCache:w.compactCache});
          }
        }
      }
      return speed;
      }
      const speed=measurement(id,row.depth,row.spec);
      const ceiling=limits[id];
      const context=Number.isInteger(ceiling) && ceiling>Number(row.context) && ceiling>=98304 &&
        ceiling<=204800 && ceiling%256===0 ? ceiling : Number(row.context);
      const backend:Engine=/\.gguf$/i.test(row.path)?"llama":/\.ninfer$/i.test(row.path)?"ninfer":"qwengine";
      const base:Profile={id,backend, label:String(row.label || id).slice(0,90), context, vision:row.vision,speed,
               draft:String(row.spec || "none").slice(0,24), depth:Number(row.depth)||1, installed};
      if (id==="qwen4-abliterated" && !base.vision && hasVisionWorker(home)) {
        // Text throughput is not a measurement of the vision worker.
        const own=measurement(visionId,1,"dflash2");
        return [base,{id:visionId,backend:"qwengine",label:"Abliterated v3 · Clasped Vision",context:204800,
                vision:true,depth:1,draft:"dflash2",installed,...(own?.context===204800?{speed:own}:{})}];
      }
      return [base];
    });
  } catch { return []; }
}

function installations(){
  const homes=[...managedHomes(),...(fs.existsSync(path.join(portable,".configured"))?[portable]:[]),legacy];
  const byId=new Map<string,{home:string;profile:Profile}>();
  let available=false;
  for(const home of homes){
    const ready=fs.existsSync(interpreter(home))&&fs.existsSync(path.join(home,"desktop_bridge.py"));
    if(ready)available=true;
    for(const profile of availableProfiles(home)){
      profile.installed=profile.installed&&ready;
      const current=byId.get(profile.id);
      if(!current||(!current.profile.installed&&profile.installed))byId.set(profile.id,{home,profile});
    }
  }
  const catalog=(desktopKit?.catalog||[]).map(item=>{
    for(const id of item.profiles){
      if(byId.has(id))continue;
      const speed=desktopKit?.speeds[id] as Speed & {depth:number;draft:string};
      const text=id==="qwen4-abliterated";
      const label=item.label+(item.key==="abliterated"?(text?" · Text":" · Clasped Vision"):"");
      byId.set(id,{home:"",profile:{id,label,backend:item.key==="heretic"?"ninfer":item.key==="atomic"?"llama":"qwengine",installed:false,vision:!text,context:text?65536:item.key==="atomic"?98304:204800,
        depth:item.key==="heretic"?2:1,draft:item.key==="atomic"?"mtp":"dflash2",speed}});
    }
    return {...item,installed:item.profiles.some(id=>byId.get(id)?.profile.installed)};
  });
  return {available,byId,catalog};
}
export function desktopRuntimeStatus(thinking=true) {
  const external = process.env.CLASP_RUNTIME_SESSION ? process.env.CLASP_RUNTIME_PROFILE : undefined;
  const {available,byId,catalog}=installations();
  const status=link?.status();
  // Never send the pairing secret, worker binding or request transport to the renderer.
  const laptop=status && {connected:status.connected, remembered:status.remembered,
    name:status.name, address:status.address, model:status.model, busy:status.busy,
    vision:status.vision, contextTokens:status.contextTokens, maxOutputTokens:status.maxOutputTokens};
  const plans=new Map<string,boolean>();
  const profiles=[...byId.values()].map(({home,profile})=>{
    if(!profile.installed || external || chosen?.laptop)return profile;
    if(!plans.has(home))plans.set(home,bridgePlan(home).tunable);
    const placement=!!plans.get(home);
    const values=sessionSettings.get(profile.id);
    let tuning:Tuning={};
    try { tuning=validateTuning(values,profile,placement); } catch { /* Changed kit. Use its defaults. */ }
    return {...profile,tuning,placementControls:placement,controls:controls(profile,placement,thinking)};
  });
  return { laptop, remote:!!chosen?.laptop, available,bundled:!!desktopKit,catalog,setup:setupStatus(),profiles, cpuMoe:chosen?.cpuMoe,
           external:!!external, selected:chosen?.id || external || "", placement:chosen?.placement, expertCacheMiB:chosen?.expertCacheMiB,
           disconnected:!!chosen && (chosen.laptop ? !laptop?.connected : !proc), busy };
}
// Use this build's desktop bridge in memory for known, compatible older kits.
// Never rewrite an existing Python environment, profile or user-customized module.
function moduleHash(file:string):string {
  try {
    if(fs.statSync(file).size>256*1024)return "";
    return createHash("sha256").update(fs.readFileSync(file,"utf8").replace(/\r\n/g,"\n")).digest("hex");
  } catch {return "";}
}
function bridgePlan(home:string,resources=process.resourcesPath) {
  const script=path.join(home,"desktop_bridge.py");
  const kit=resources && path.join(resources,"clasped-tuning");
  const legacyBridge=moduleHash(script)==="221018b98e0c86c572a5894eb005c1210967506ff4152349868f0aeefc4950b6";
  // Only accept matching reviewed pairs. Mixing a different router with a
  // service changes what the model can load and which controls are valid.
  const allowedPair = kit && legacyBridge && [
    "7c4c3e7dbb89a2c066f917a633790130483a8af4f2379d552a778339fb32d0c0:a396686419fa06d0b817e107b6b1b0ece9bd9747293bf0b96255d6ff7f4b3584",
    "8a753aae86c3d93df3309d49c79cc4db3271634958e4b81aef649fed76e31307:859e393fc68527673718f38ccb9c4799b0dcc62625f07018725b51e1cd411098",
  ].includes(moduleHash(path.join(home,"service.py"))+":"+moduleHash(path.join(home,"routing.py")));
  const overlay=kit && allowedPair &&
    fs.existsSync(path.join(kit,"desktop_bridge.py")) && fs.existsSync(path.join(kit,"desktop_tuning.py"));
  const native=!legacyBridge && fs.existsSync(path.join(home,"desktop_tuning.py"));
  const transport=resources && path.join(resources,"clasp-mobile-link.py");
  const phone=transport && fs.existsSync(transport) && [
    "b5470a420b9dce1788611137dd92bbd07951f3de4d8745cd247ef45229233e5a",
    "71a4eaa05e1d60d94dbc106e63a88e89b954db8d0528cdd1972b240a0529ec47"
  ].includes(moduleHash(path.join(home,"mobile_link.py")));
  const args=["-I","-u","-B"];
  if (!overlay && !phone) return {args:[...args,script],tunable:native};
  // Keep the installed catalog as the source of every path and context limit.
  args.push("-c",[
    "import importlib.util,runpy,sys",
    "sys.path.insert(0,sys.argv[1])",
    "for name,file in zip(('mobile_link','desktop_tuning'),sys.argv[2:4]):",
    "    if not file: continue",
    "    spec=importlib.util.spec_from_file_location(name,file)",
    "    module=importlib.util.module_from_spec(spec)",
    "    sys.modules[name]=module",
    "    spec.loader.exec_module(module)",
    "runpy.run_path(sys.argv[4],run_name='__main__')",
  ].join("\n"),home,phone?transport:"",overlay?path.join(kit,"desktop_tuning.py"):"",
    overlay?path.join(kit,"desktop_bridge.py"):script);
  return {args,tunable:!!overlay||native};
}
export function bridgeArguments(home:string,resources=process.resourcesPath):string[] {
  return bridgePlan(home,resources).args;
}
function startBridge(home:string) {
  const child = spawn(interpreter(home),bridgeArguments(home),{cwd:home,windowsHide:true,stdio:"pipe"});
  bridgeHome=home;
  proc=child;
  const lines=createInterface({input:child.stdout});
  lines.on("line",line=>{
    if(proc!==child || !waiting)return;
    try { waiting(JSON.parse(line)); }
    catch { waiting({disconnected:true,error:"Clasped returned an invalid startup message."}); }
  });
  const done=()=>{
    if(proc!==child)return;
    proc=undefined;
    waiting?.({error:"Clasped closed. Check Python 3.12 and the runtime dependencies, then retry."});
  };
  child.stderr.resume(); // No unsanitized tracebacks or keys in IPC or logs.
  child.on("error",done);
  child.stdin.on("error",done);
  child.on("close",done);
  return child;
}
async function stopBridge() {
  const child=proc;
  if (!child) return;
  await new Promise<void>(resolve=>{
    const timer=setTimeout(()=>{if(child.exitCode===null)child.kill();},12000);
    child.once("close",()=>{clearTimeout(timer);resolve();});
    child.stdin.end();
  });
}

export type LaptopAction = "pair"|"reconnect"|"disconnect"|"refresh"|"forget";
export async function changeLaptopRuntime(action:LaptopAction, code:string, remember:boolean, apply:()=>void) {
  const client=link;
  if(!client) throw Error("Linked PCs require the Windows desktop app.");
  if(busy||setupBusy()) throw Error("Wait for Clasped to finish changing models.");
  if(process.env.CLASP_RUNTIME_SESSION || (chosen && !chosen.laptop))
    throw Error("Release the local model before using a linked PC.");
  if(chosen && action==="pair") throw Error("Disconnect before pairing a new computer.");
  const old=chosen;
  busy=true;
  try {
    if(action==="disconnect" || action==="forget") {
      if(old) {
        chosen=undefined;
        try { apply(); } catch(error) { chosen=old; throw error; }
      }
      if(action==="forget") await client.forget();
      else await client.disconnect();
      return;
    }
    const status=action==="pair" ? await client.pair(code,remember)
      : action==="refresh" ? await client.refresh() : await client.reconnect();
    const {model:id, contextTokens:context, maxOutputTokens:max, vision, binding}=status;
    if(!status.connected || !id || !validId.test(id) || !binding || typeof vision!=="boolean" ||
       !context || !Number.isInteger(context) || context<8192 || context>1048576 ||
       !max || !Number.isInteger(max) || max<1 || max>context)
      throw Error("No compatible model on this PC. Load a Clasped model there and reconnect.");
    const laptop:RemoteInfer=(body,signal)=>{
      if(chosen?.laptop!==laptop || body.model!==id)
        throw Error("The linked model changed. Start a new request.");
      const limit=typeof body.max_tokens==="number" ? body.max_tokens : max;
      return client.infer(binding,{...body,stream:true,max_tokens:Math.min(limit,max)},signal);
    };
    chosen={id,context,vision,session:"clasp-local",laptop};
    apply();
  } catch(error) {
    if(action!=="disconnect" && action!=="forget") {
      chosen=old;
      if(!old) await client.disconnect().catch(()=>{});
    }
    throw error;
  } finally { busy=false; }
}

export async function changeDesktopRuntime(id:string, apply:()=>void,requested?:unknown) {
  if(id&&setupBusy())throw new Error("Wait for Clasped setup or stop it before loading a model.");
  if(busy)throw new Error("Clasped is already changing models.");
  if(process.env.CLASP_RUNTIME_SESSION)throw new Error("Use the Clasped window for this externally launched session.");
  if(chosen?.laptop) {
    if(id)throw Error("Disconnect the linked PC before loading a local model.");
    return changeLaptopRuntime("disconnect","",false,apply);
  }
  const old=chosen;
  let invalidWorker=false;
  busy=true;
  try {
    if(!id) {
      if(!old)return;
      chosen=undefined;
      try { apply(); } catch(e) { chosen=old; throw e; }
      await stopBridge();
      return;
    }
    const entry=installations().byId.get(id);
    if(!entry?.profile.installed)throw new Error("This Clasped profile or a required file is unavailable.");
    const {profile,home}=entry;
    const tuning=validateTuning(requested,profile,bridgePlan(home).tunable);
    const launch=launchSettings(tuning);
    const customized=Object.keys(launch).length>0;
    const context=tuning.context ?? profile.context;
    if(proc&&bridgeHome!==home)await stopBridge();
    const child=proc||startBridge(home);
    const next=await new Promise<Selection>((resolve,reject)=>{
      const timer=setTimeout(()=>{ child.kill(); reject(new Error("Clasped model loading timed out.")); },385000);
      waiting=data=>{
        clearTimeout(timer);
        waiting=undefined;
        if(data?.error) {
          if(data.disconnected)invalidWorker=true;
          reject(new Error(String(data.error).slice(0,450))); return;
        }
        const accepted=data?.tuning;
        const mismatch=customized && (!accepted || Object.keys(accepted).length!==Object.keys(launch).length ||
          Object.entries(launch).some(([k,v])=>accepted[k as keyof Tuning]!==v));
        if(!data || data.id!==profile.id || mismatch || data.context!==context || data.vision!==profile.vision ||
            typeof data.session!=="string" || !/^[a-f0-9]{48}$/.test(data.session)) {
          invalidWorker=true;
          reject(new Error("The runtime and desktop profile disagree. Refresh Models and retry.")); return;
        }
        const cache=data.expertCacheMiB;
        const expertCacheMiB=typeof cache==="number"&&Number.isInteger(cache)&&cache>0&&cache<65536 ? cache : undefined;
        const cpuMoe=typeof data.cpuMoe==="number" && Number.isInteger(data.cpuMoe) && data.cpuMoe>=0 && data.cpuMoe<=40 ? data.cpuMoe : undefined;
        if ((launch.expertCacheMiB!=null && (!expertCacheMiB||expertCacheMiB>launch.expertCacheMiB)) ||
            (launch.cpuMoe!=null && (cpuMoe==null||cpuMoe<launch.cpuMoe))) {
          invalidWorker=true;
          reject(Error("The worker could not confirm the requested expert placement.")); return;
        }
        resolve({id,context,vision:profile.vision,customVision:customVision(profile),session:data.session,placement:data.placement,expertCacheMiB,cpuMoe,tuning});
      };
      child.stdin.write((customized?JSON.stringify({id,tuning:launch}):id)+"\n");
    });
    chosen=next;
    try { apply(); } catch(e) { invalidWorker=true; throw e; }
    if(Object.keys(tuning).length)sessionSettings.set(id,tuning);
    else sessionSettings.delete(id);
  } catch(e) {
    chosen=old;
    if(proc&&(invalidWorker||!old||installations().byId.get(old.id)?.home!==bridgeHome))await stopBridge();
    throw e;
  } finally { waiting=undefined; busy=false; }
}

// Temporary desktop binding. Never persist credentials, expose them to the
// renderer, or start a process from a model path or a workspace setting.
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

type Selection = { id: string; context: number; vision: boolean; session: string; placement?: string; expertCacheMiB?: number };
type Speed = { output:number; first:number; long:number|null; samples:number; context:number; low:number; high:number;
  warm?:{output:number; context:number; samples:number; cache?:number; compact?:number; compactCache?:number} };
type Profile = Omit<Selection,"session"|"placement"> & { label: string; draft: string; depth: number; installed: boolean; speed?:Speed };
// Only the per-user installation and the existing desktop integration are
// eligible. No executable or controller path is taken from the workspace.
const legacy = path.join(homedir(),"Documents","ChatGPT","Clasp","CLASP-Runtime");
const local = process.env.LOCALAPPDATA || path.join(homedir(),"AppData","Local");
const portable = path.join(local,"Clasped","CLASP-Runtime");
const home = fs.existsSync(path.join(portable,"desktop_bridge.py")) && fs.existsSync(path.join(portable,".configured")) ? portable : legacy;
const python = home===portable ? path.join(portable,".venv","Scripts","python.exe") :
    path.join(local, "Programs","Python","Python312","python.exe");
const script = path.join(home,"desktop_bridge.py");
const validId = /^qwen4-[a-z0-9-]{1,60}$/;
let chosen: Selection | undefined;
let proc: ChildProcessWithoutNullStreams | undefined;
let busy = false;
let waiting: ((data: Partial<Selection> & { error?: string }) => void) | undefined;

export function desktopRuntime() { return chosen; }
export function runtimeIsChanging() { return busy; }
// Optional, content-free benchmark summary. Do not copy prompts, paths,
// request histories or arbitrary JSON from a local profile into the UI.
function speedTable(): Record<string,Speed & {depth:number;draft:string}> {
  try {
    const file=path.join(home,"profile-speeds.json");
    if(fs.statSync(file).size>65536)return {};
    return JSON.parse(fs.readFileSync(file,"utf8"))?.profiles || {};
  } catch { return {}; }
}
// Vision is a separate desktop worker using the same checkpoint. Keep the
// original text worker selectable even during an incomplete vision update.
const visionId="qwen4-abliterated-vision";
function hasVisionWorker(): boolean {
  const dir=path.resolve(home,"..","Clasped-Vision");
  try {
    return [path.join(home,"clasp_vision.py"),path.join(dir,"encoder","encode.py"),
      ...["desktop.json","clasp-vision.exe","clasp-vision.dll"].map(name=>path.join(dir,"local",name))]
      .every(file=>fs.statSync(file).isFile());
  } catch { return false; }
}
function availableProfiles(): Profile[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home,"profiles.json"),"utf8"));
    const speeds=speedTable();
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
      const base:Profile={id, label:String(row.label || id).slice(0,90), context, vision:row.vision,speed,
               draft:String(row.spec || "none").slice(0,24), depth:Number(row.depth)||1, installed};
      if (id==="qwen4-abliterated" && !base.vision && hasVisionWorker()) {
        // Text throughput is not a measurement of the vision worker.
        const own=measurement(visionId,1,"dflash2");
        return [base,{id:visionId,label:"Abliterated v3 · Clasped Vision",context:204800,
                vision:true,depth:1,draft:"dflash2",installed,...(own?.context===204800?{speed:own}:{})}];
      }
      return [base];
    });
  } catch { return []; }
}

export function desktopRuntimeStatus() {
  const external = process.env.CLASP_RUNTIME_SESSION ? process.env.CLASP_RUNTIME_PROFILE : undefined;
  return { available:fs.existsSync(python) && fs.existsSync(script), profiles:availableProfiles(),
           external:!!external, selected:chosen?.id || external || "", placement:chosen?.placement, expertCacheMiB:chosen?.expertCacheMiB,
           disconnected:!!chosen && !proc, busy };
}
function startBridge() {
  const child = spawn(python,["-I","-u",script],{cwd:home,windowsHide:true,stdio:"pipe"});
  proc=child;
  const lines=createInterface({input:child.stdout});
  lines.on("line",line=>{
    if(proc!==child || !waiting)return;
    try { waiting(JSON.parse(line)); }
    catch { waiting({error:"Clasped returned an invalid startup message."}); }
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

export async function changeDesktopRuntime(id:string, apply:()=>void) {
  if(busy)throw new Error("Clasped is already changing models.");
  if(process.env.CLASP_RUNTIME_SESSION)throw new Error("Use the Clasped window for this externally launched session.");
  const old=chosen;
  busy=true;
  try {
    if(!id) {
      if(!old)return;
      chosen=undefined;
      try { apply(); } catch(e) { chosen=old; throw e; }
      await stopBridge();
      return;
    }
    const status=desktopRuntimeStatus();
    const profile=status.profiles.find(row=>row.id===id);
    if(!status.available || !profile?.installed)throw new Error("This Clasped profile or a required file is unavailable.");
    const child=proc||startBridge();
    const next=await new Promise<Selection>((resolve,reject)=>{
      const timer=setTimeout(()=>{ child.kill(); reject(new Error("Clasped model loading timed out.")); },385000);
      waiting=data=>{
        clearTimeout(timer);
        waiting=undefined;
        if(data?.error) { reject(new Error(String(data.error).slice(0,450))); return; }
        if(!data || data.id!==profile.id || data.context!==profile.context || data.vision!==profile.vision ||
            typeof data.session!=="string" || !/^[a-f0-9]{48}$/.test(data.session)) {
          reject(new Error("The runtime and desktop profile disagree. Refresh Models and retry.")); return;
        }
        const cache=data.expertCacheMiB;
        const expertCacheMiB=typeof cache==="number"&&Number.isInteger(cache)&&cache>0&&cache<65536 ? cache : undefined;
        resolve({id,context:profile.context,vision:profile.vision,session:data.session,placement:data.placement,expertCacheMiB});
      };
      child.stdin.write(id+"\n");
    });
    chosen=next;
    apply();
  } catch(e) {
    chosen=old;
    if(!old && proc)await stopBridge();
    throw e;
  } finally { waiting=undefined; busy=false; }
}

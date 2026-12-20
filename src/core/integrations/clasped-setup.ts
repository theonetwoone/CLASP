// Called from the main desktop frame only. Neither commands nor download URLs come from IPC.
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
type Model = {key:string;label:string;bytes:number;profiles:string[];sources:{repo:string;license:string;url:string}[]};
type Bundle = {sha256:string;catalog:Model[];speeds:Record<string,unknown>};
type Status = {phase:"running"|"complete"|"failed"|"cancelled";key:string;message:string};
const local=process.env.LOCALAPPDATA || path.join(homedir(),"AppData","Local");
const base=path.join(local,"Clasped","Managed");
const zip=path.join(process.resourcesPath || "", "clasped-runtime.zip");
function readBundle():Bundle|undefined {
  try {
    if(process.platform!=="win32" || !path.isAbsolute(zip) || !fs.statSync(zip).isFile())return;
    const info=JSON.parse(fs.readFileSync(path.join(__dirname,"clasped-bundle.json"),"utf8"));
    if(/^[a-f0-9]{64}$/.test(info.sha256) && Array.isArray(info.catalog) && info.catalog.length)return info;
  } catch { /* Optional on source builds. */ }
}
export const desktopKit=readBundle();
const installRoot=path.join(base,desktopKit?.sha256.slice(0,16)||"missing");
let status:Status|null=null;
let active:ChildProcess|undefined, cancelling=false;
export function setupStatus(){return status?{...status}:null}
export function setupBusy(){return status?.phase==="running"}
export function managedHomes():string[] {
  try {
    // Older kits retain their own absolute virtual environment paths after an update.
    return fs.readdirSync(base,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink()&&/^[a-f0-9]{16}$/.test(d.name))
      .map(d=>path.join(base,d.name)).filter(dir=>{
        try {return fs.readFileSync(path.join(dir,".clasped-kit"),"utf8").slice(0,16)===path.basename(dir)&&fs.existsSync(path.join(dir,"CLASP-Runtime",".configured"))} catch{return false}
      }).sort((a,b)=>a===installRoot?-1:b===installRoot?1:fs.statSync(path.join(b,"CLASP-Runtime",".configured")).mtimeMs-fs.statSync(path.join(a,"CLASP-Runtime",".configured")).mtimeMs)
      .map(dir=>path.join(dir,"CLASP-Runtime"));
  }catch{return []}
}
function progress(line:string) {
  if(!status||cancelling||!line.trim())return;
  if(line.startsWith("CLASP_PROGRESS ")){
    try {
      const row=JSON.parse(line.slice(15));
      const phase=({download:"Downloading",verify:"Verifying",dependencies:"Preparing dependencies",ready:"Finishing"} as Record<string,string>)[row.phase];
      if(!phase)return;
      const percent=Number.isFinite(row.completed)&&row.total>0?" · "+Math.min(100,Math.floor(100*row.completed/row.total))+"%":"";
      status.message=phase+(row.file?" "+path.basename(String(row.file)).slice(0,115):"")+percent;
    } catch { /* Never display malformed progress. */ }
  } else if(/^(Checking |Downloading |Fetching |Preparing |Installing |Registered|Keeping existing|Verifying )/.test(line)){
    status.message=line.replace(/https?:\/\/\S+/gi,"dependencies").slice(0,160);
  }
}
function invoke(program:string,args:string[],cwd:string,extra:NodeJS.ProcessEnv={}){
  return new Promise<void>((resolve,reject)=>{
    if(cancelling)return reject(Error("Cancelled"));
    const env={...process.env,...extra};
    for(const k of Object.keys(env))if(/^(?:PYTHON|PIP_|VIRTUAL_ENV|CLASP_RUNTIME_|HF_TOKEN|HUGGING_FACE_HUB_TOKEN)/i.test(k))delete env[k];
    env.PIP_CONFIG_FILE="NUL";
    const child=spawn(program,args,{cwd,windowsHide:true,stdio:["ignore","pipe","pipe"],env});
    active=child;
    let detail="",diagnostic="";
    for(const channel of [child.stdout,child.stderr]){
      createInterface({input:channel}).on("line",line=>{
        if(!line.trim())return;
        if(!line.startsWith("CLASP_PROGRESS ")){
          const clean=line.trim().replace(/https?:\/\/\S+/gi,"[source]").slice(0,320);
          if(channel===child.stderr)diagnostic=clean;
          else detail=clean;
        }
        progress(line);
      });
    }
    child.on("error",reject);
    child.once("close",code=>{
      if(child===active)active=undefined;
      if(code===0&&!cancelling)resolve();
      else reject(Error(diagnostic||detail||"Could not run Clasped setup. Check disk space, network and file permissions."));
    });
  });
}
export function cancelSetup(){
  if(!setupBusy())return;
  cancelling=true;
  status!.message="Stopping setup…";
  const child=active;
  if(child?.pid&&child.exitCode===null){
    // End only the owned installer tree, including a pip subprocess.
    const stop=spawn(path.join(process.env.SystemRoot||"C:\\Windows","System32","taskkill.exe"),["/pid",String(child.pid),"/t","/f"],{windowsHide:true,stdio:"ignore"});
    stop.on("error",()=>child.kill());
    stop.on("exit",code=>{if(code!==0&&child.exitCode===null)child.kill()});
  }
}
function plain(dir:string){
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw Error("Choose a local folder without directory links.");
}
async function extract(kit:Bundle){
  if(fs.existsSync(installRoot)) {
    plain(installRoot);
    if(fs.readFileSync(path.join(installRoot,".clasped-kit"),"utf8")!==kit.sha256)throw Error("The runtime installation is incomplete. Check your Clasped folder.");
    return;
  }
  const stage=fs.mkdtempSync(path.join(base,"stage-"));
  try {
    const ps=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    // Open for shared reads only. Keep the handle across both checksum and extraction.
    const script=[
      "$ErrorActionPreference='Stop'",
      "$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "$file=[IO.File]::OpenRead($env:KIT_FILE)",
      "try { if ((Get-FileHash -InputStream $file -Algorithm SHA256).Hash -ne $env:KIT_HASH) { throw 'Clasped checksum mismatch. Reinstall CLASP.' }",
      "[IO.Compression.ZipFile]::ExtractToDirectory($env:KIT_FILE,$env:KIT_STAGE) } finally { $file.Dispose() }"
    ].join("\n");
    await invoke(ps,["-NoLogo","-NoProfile","-NonInteractive","-Command",script],base,{KIT_FILE:zip,KIT_HASH:kit.sha256,KIT_STAGE:stage});
    for(const item of ["python/python.exe","setup_runtime.py","CLASP-Runtime/desktop_bridge.py","CLASP-Runtime/native/clasp-host.exe","Clasped-Vision/local/clasp-vision.exe"]){
      if(!fs.statSync(path.join(stage,item)).isFile())throw Error("Incomplete runtime package.");
    }
    fs.writeFileSync(path.join(stage,".clasped-kit"),kit.sha256,{flag:"wx"});
    fs.renameSync(stage,installRoot);
  } finally {
    if(path.dirname(stage)===base&&path.basename(stage).startsWith("stage-"))fs.rmSync(stage,{recursive:true,force:true});
  }
}
export function startSetup(key:string,mode:string,directory:string){
  const kit=desktopKit;
  if(!kit?.catalog.some(m=>m.key===key)||!kit||!["download","import"].includes(mode))throw Error("Select an available Clasped model and setup method.");
  if(setupBusy())throw Error("Finish the current model setup first.");
  if(!/^[a-z]:[\\/]/i.test(directory)||directory.length<4||path.resolve(directory).toLowerCase().startsWith(base.toLowerCase()+"\\"))throw Error("Choose a dedicated local model folder outside the runtime.");
  plain(directory);
  fs.mkdirSync(base,{recursive:true});
  plain(path.dirname(base));plain(base);
  const marker=path.join(base,"setup.lock");
  // A stale PID left by a crash may be reclaimed. Never run two pip installs together.
  if(fs.existsSync(marker)){
    const pid=Number(fs.readFileSync(marker,"utf8"));
    if(Number.isSafeInteger(pid)&&pid>0){
      try {process.kill(pid,0);throw Error("Clasped setup is running in another window.")}
      catch(e){if((e as NodeJS.ErrnoException).code!=="ESRCH")throw e}
    }
    fs.unlinkSync(marker);
  }
  fs.writeFileSync(marker,String(process.pid),{flag:"wx"});
  cancelling=false;
  status={phase:"running",key,message:"Checking the bundled runtime…"};
  void (async()=>{
    try {
      await extract(kit);
      status!.message="Preparing the private Python environment…";
      await invoke(path.join(installRoot,"python","python.exe"),["-I","-u","-B","-X","utf8",path.join(installRoot,"setup_runtime.py"),
        mode==="import"?"register":"install",key,"--directory",directory,"--yes"],installRoot);
      if(!fs.existsSync(path.join(installRoot,"CLASP-Runtime",".configured")))throw Error("Setup stopped before registering the profile.");
      status={phase:"complete",key,message:"Model verified. Select a profile to load it."};
    } catch(error) {
      status={phase:cancelling?"cancelled":"failed",key,message:cancelling?"Stopped. Verified files and resumable model downloads were kept.":String((error as Error).message||error).slice(0,350)};
    } finally {active=undefined;try{fs.unlinkSync(marker)}catch{/* next start checks for a stale lock */}}
  })();
}

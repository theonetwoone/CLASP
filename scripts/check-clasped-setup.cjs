// Isolate all per-user state and never download weights or load a GPU worker.
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),a=require('node:assert/strict'),cp=require('node:child_process');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'CLASP checks '));
const old=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=temp;
process.env.USERPROFILE=temp;
process.env.CLASP_HOME=path.join(temp,'private');
process.resourcesPath=path.resolve(process.argv[2]||'build/desktop');
const setup=require('../dist/core/integrations/clasped-setup');
const {desktopRuntimeStatus}=require('../dist/core/integrations/clasped');
const kit=setup.desktopKit;
a(kit,'Build the desktop bundle before running this check.');
const finish=async()=>{
 for(let i=0;i<1200&&setup.setupBusy();i++)await new Promise(r=>setTimeout(r,100));
 a(!setup.setupBusy(),'Controller setup timeout');
 return setup.setupStatus();
};
async function test(){
 const state=desktopRuntimeStatus();
 a.equal(state.catalog.length,3);a.equal(state.profiles.length,4);a.equal(state.available,false);
 a.equal(state.profiles.filter(m=>m.installed).length,0);
 a.equal(state.profiles.filter(m=>m.vision).length,3);
 a(state.profiles.every(m=>m.speed?.output>0));
 a.equal(state.setup,null);a.equal(fs.existsSync(path.join(temp,'Clasped')),false);
 a.throws(()=>setup.startSetup('all','download',temp));
 a.throws(()=>setup.startSetup('atomic','unattended',temp));
 a.throws(()=>setup.startSetup('heretic','download','..\\bad'));
 const models=path.join(temp,'Existing project');
 fs.mkdirSync(models);
 setup.startSetup('atomic','import',models);
 a.throws(()=>setup.startSetup('heretic','import',models));
 const first=await finish();
 console.log(first);
 a.equal(first.phase,'failed');a.match(first.message,/missing|not found|wrong size/i);
 a.deepEqual(fs.readdirSync(models),[]);
 const home=path.join(temp,'Clasped','Managed',kit.sha256.slice(0,16));
 const runtime=path.join(home,'CLASP-Runtime');
 a(!fs.existsSync(path.join(runtime,'.configured')));
 a(!fs.existsSync(path.join(runtime,'.venv')));
 a(!fs.existsSync(path.join(runtime,'engines','ninfer')));
 const run=(exe,args,opts={})=>{
   const r=cp.spawnSync(exe,args,{cwd:home,windowsHide:true,encoding:'utf8',timeout:145000,...opts});
   a.equal(r.status,0,String(r.error||r.stderr||r.stdout).slice(-600));return r.stdout;
 };
 const logs=run(path.join(home,'python','python.exe'),['-I','-B','-X','utf8','setup_runtime.py','bootstrap']);
 a.match(logs,/CLASP_PROGRESS.*ready/);
 a(!fs.existsSync(path.join(runtime,'.configured')));
 setup.startSetup('heretic','import',models);
 setup.cancelSetup();
 a.equal((await finish()).phase,'cancelled');
 a.deepEqual(fs.readdirSync(models),[]);
 if(process.argv[3]){
  const sample=path.resolve(process.argv[3]);
  const portable=path.join(temp,'Clasped');
  for(const name of ['CLASP-Runtime','Clasped-Vision']){
    const link=path.join(portable,name);
    fs.symlinkSync(path.join(sample,name),link,'junction');
  }
  try{
   const status=desktopRuntimeStatus();
   a.deepEqual(status.profiles.filter(m=>m.installed).map(m=>m.id).sort(),['qwen4-abliterated','qwen4-abliterated-vision']);
   a.equal(status.catalog.filter(m=>m.installed).length,1);
   console.log('Registered only Abliterated. Both input modes available.');
  }finally{for(const name of ['CLASP-Runtime','Clasped-Vision'])fs.unlinkSync(path.join(portable,name))}
 }
 console.log('PASS offline Windows kit, no installed Python dependency, explicit selection and cancellation');
}
test().then(()=>{if(path.dirname(temp)===os.tmpdir()&&path.basename(temp).startsWith('CLASP checks '))fs.rmSync(temp,{recursive:true,force:true})})
.catch(e=>{console.error(e);console.log('Retained QA folder',temp);process.exitCode=1});

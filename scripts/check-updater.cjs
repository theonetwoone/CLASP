// Offline update discovery and download checks. No process launches or live profile.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {Readable}=require("node:stream"),{EventEmitter}=require("node:events"),crypto=require("node:crypto");
const fixture=Buffer.from("installer bytes for updater test"),hash=crypto.createHash("sha256").update(fixture).digest("hex");
const current=require("../package.json").version, next=current.split(".").map((n,i)=>+n+(i===2?1:0)).join(".");
function release(v=next){
  const name="CLASP.Setup."+v+".exe";
  return {tag_name:"v"+v,body:"Changes",assets:[{name:"other.exe"},{name,size:fixture.length,digest:"sha256:"+hash,
    browser_download_url:"https://github.com/theonetwoone/CLASP/releases/download/v"+v+"/"+name}]};
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),"CLASP-updater-test-"));
const code=fs.readFileSync(path.join(__dirname,"../dist/main/update-service.js"),"utf8");
let launched=0,reply,bytes,location,config={autoUpdateCheck:false,custom:"preserve"};
function create(){
  const m={exports:{}};
  const https={get(url,options,callback){
    const req=new EventEmitter();
    process.nextTick(()=>{
      const api=url.includes("api.github.com");
      const res=Readable.from([api?Buffer.from(JSON.stringify(reply)):bytes]);
      res.statusCode=!api&&location?302:200;res.headers=location?{location}:{};
      callback(res);
    });
    return req;
  }};
  const mock={https,os:{tmpdir:()=>root},electron:{app:{getVersion:()=>current,quit(){}}},
    "../core/config":{loadConfig:()=>config,saveGlobalConfig:change=>Object.assign(config,change)},
    child_process:{spawn(file,args,opts){
      launched++;
      assert.match(file,/powershell\.exe$/i);
      assert.equal(opts.env.CLASP_SHA,hash);
      assert(fs.readFileSync(opts.env.CLASP_SETUP).equals(fixture));
      const child=new EventEmitter();child.unref=()=>{};process.nextTick(()=>child.emit("spawn"));return child;
    }}};
  new Function("exports","require","module","setTimeout",code)(m.exports,n=>mock[n]||require(n),m,()=>{});
  return m.exports;
}
(async()=>{
  const api=create();
  assert.equal(api.getUpdateSettings().autoCheck,false);
  assert.equal(api.saveUpdateSettings({autoCheck:true}).autoCheck,true);
  assert.equal(config.custom,"preserve");
  reply=release(current);assert.equal((await api.checkForUpdates(true)).available,false);
  reply=release();assert.equal((await api.checkForUpdates(true)).available,true);
  for(const change of [{name:"CLASP.Setup.old.exe"},{size:0},{browser_download_url:"https://example.org/setup.exe"},{digest:null}]){
    reply=release();Object.assign(reply.assets[1],change);
    assert.equal((await api.checkForUpdates(true)).ok,false);
  }
  reply=release();bytes=Buffer.alloc(fixture.length);
  assert.equal((await api.downloadAndInstallUpdate()).ok,false);
  bytes=Buffer.from("short");assert.equal((await api.downloadAndInstallUpdate()).ok,false);
  bytes=fixture;location="https://example.org/file";
  assert.equal((await api.downloadAndInstallUpdate()).ok,false);location=null;
  assert.equal(launched,0);assert.deepEqual(fs.readdirSync(root),[]);
  assert.equal((await api.downloadAndInstallUpdate()).ok,true);
  assert.equal((await api.downloadAndInstallUpdate()).ok,false);
  assert.equal(launched,1);
  console.log("PASS update discovery, consent, version, asset identity, redirect, length, SHA-256, single handoff");
})().finally(()=>fs.rmSync(root,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1;});

// Offline update discovery and handoff checks. No process launches, GitHub or live profile.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const {Readable} = require("node:stream"), {EventEmitter} = require("node:events"), crypto = require("node:crypto");
const ts = require("typescript");
const source = fs.readFileSync(path.join(__dirname, "../src/main/update-service.ts"), "utf8");
const {outputText: code} = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const sha = data => crypto.createHash("sha256").update(data).digest("hex");
const fixture = Buffer.from("installer bytes for updater test"), hash = sha(fixture);
const current = require("../package.json").version, next = current.split(".").map((n,i)=>+n+(i===2?1:0)).join(".");
function release(v=next) {
  const name = "CLASP.Setup."+v+".exe";
  return {tag_name:"v"+v, body:"Changes", html_url:"https://example.org", assets:[{name:"other.exe"},
    {name,size:fixture.length,digest:"sha256:"+hash, browser_download_url:"https://github.com/theonetwoone/CLASP/releases/download/v"+v+"/"+name}]};
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "CLASP-updater-test-"));
const native = path.join(root, "dist/native/windows-update");
fs.mkdirSync(native, {recursive:true});
const helper = Buffer.from("gui fixture"), helperPath = path.join(native,"clasp-update.exe");
fs.writeFileSync(helperPath, helper);
fs.writeFileSync(path.join(native,"manifest.json"), JSON.stringify({executable:"clasp-update.exe", sha256:sha(helper)}));
const fakeProcess = {pid:12345, platform:"win32", execPath:path.join(root, "CLASP test & programs", "CLASP.exe")};
const dirs = () => fs.readdirSync(root).filter(n => n.startsWith("CLASP-update-")).map(n => path.join(root, n));
let launched = 0, quits = 0, reply, bytes, location, failLaunch = false, blocked = false, config = {autoUpdateCheck:false, custom:"preserve"};
function create() {
  const m = {exports:{}};
  const https = {get(url, options, callback) {
    const req = new EventEmitter();
    process.nextTick(() => {
      const api = url.includes("api.github.com");
      const res = Readable.from([api ? Buffer.from(JSON.stringify(reply)) : bytes]);
      res.statusCode = !api && location ? 302 : 200;
      res.headers = location ? {location} : {};
      callback(res);
    });
    return req;
  }};
  const mock = {https,os:{tmpdir:()=>root},electron:{app:{isPackaged:true,getVersion:()=>current,getAppPath:()=>root,
    getAppMetrics:()=>[{pid:fakeProcess.pid},{pid:222}],on(){},quit(){quits++;}}},
    "../core/config":{loadConfig:()=>config, saveGlobalConfig:change=>Object.assign(config,change)},
    child_process:{spawn(file,args,opts) {
      launched++;
      assert.equal(path.basename(file), "clasp-update.exe");
      assert.deepEqual(args, [String(fakeProcess.pid),next,hash,fakeProcess.execPath]);
      assert.equal(opts.cwd, path.dirname(file));
      assert.equal(opts.stdio, "ignore");
      assert.equal(opts.env.CLASP_UPDATE_OWNED_PIDS,"12345,222");
      assert(!opts.shell);
      assert(fs.readFileSync(file).equals(helper));
      assert(fs.readFileSync(path.join(opts.cwd,release().assets[1].name)).equals(fixture));
      const child = new EventEmitter();
      child.unref = () => {};
      process.nextTick(() => {
        child.emit("spawn");
        assert.equal(quits,0,"a process id does not prove the helper started");
        if (blocked) {
          fs.writeFileSync(path.join(opts.cwd,"blocked"),"Close CLASP Link (PID 314) and try again.");
          child.emit("exit",0);
        } else if (failLaunch) child.emit("exit",1);
        else fs.writeFileSync(path.join(opts.cwd,"ready"),"");
      });
      return child;
    }}};
  new Function("exports","require","module","process","setTimeout",code)(
    m.exports,n=>mock[n]||require(n),m,fakeProcess,(cb,ms)=>ms===350 ? cb() : setTimeout(cb,ms));
  return m.exports;
}
(async()=>{
  const api = create();
  const download = () => api.downloadUpdate(next, hash);
  const install = () => api.installUpdate(next, hash, () => false);
  assert.equal(api.getUpdateSettings().autoCheck,false);
  assert.equal(api.saveUpdateSettings({autoCheck:true}).autoCheck,true);
  assert.equal(config.custom,"preserve");
  reply=release(current);assert.equal((await api.checkForUpdates(true)).available,false);
  reply=release();assert.equal((await api.checkForUpdates(true)).available,true);
  assert.equal((await api.checkForUpdates(true)).releaseUrl, "https://github.com/theonetwoone/CLASP/releases/tag/v"+next);
  for (const change of [{draft:true},{prerelease:true},{tag_name:""}]) {
    reply={...release(),...change};assert.equal((await api.checkForUpdates(true)).ok,false);
  }
  for(const change of [{name:"CLASP.Setup.old.exe"},{size:0},{browser_download_url:"https://example.org/setup.exe"},{digest:null}]){
    reply=release();Object.assign(reply.assets[1],change);
    assert.equal((await api.checkForUpdates(true)).ok,false);
  }
  reply=release();bytes=Buffer.alloc(fixture.length);
  await assert.rejects(install(), /Download/);
  await assert.rejects(api.downloadUpdate(current,hash), /release changed/);
  await assert.rejects(api.downloadUpdate(next,sha("other")), /release changed/);
  await assert.rejects(download(), /SHA-256/);
  bytes=Buffer.from("short");await assert.rejects(download(),/size/);
  bytes=fixture;location="https://example.org/file";
  await assert.rejects(download(),/origin/);location=null;
  const pending=download();
  assert.equal(api.updateProgress().downloading,true);
  api.cancelUpdate(next);assert.equal((await pending).ready,false);
  assert.equal(launched,0);assert.deepEqual(dirs(),[]);
  assert.equal((await download()).ready,true);
  assert.equal(api.updateProgress().bytes,fixture.length);
  assert.equal(launched,0,"verified download must wait for second confirmation");
  await assert.rejects(api.installUpdate(next,hash,()=>true),/current run/);
  await assert.rejects(api.installUpdate(current,hash,()=>false),/Download/);
  assert.equal(api.updateProgress().ready,true);
  fs.writeFileSync(path.join(dirs()[0],reply.assets[1].name),"tampered");
  await assert.rejects(install(),/changed/);
  await download();fs.writeFileSync(helperPath,"tampered");
  await assert.rejects(install(),/helper failed/);
  assert.equal(launched,0);assert.deepEqual(dirs(),[]);
  fs.writeFileSync(helperPath, helper);
  await download();failLaunch=true;
  await assert.rejects(install(),/could not open/);
  assert.equal(quits,0);assert.deepEqual(dirs(),[]);
  await download();failLaunch=false;blocked=true;
  await assert.rejects(install(),/CLASP Link \(PID 314\)/);
  assert.equal(quits,0);
  assert.equal(api.updateProgress().ready,true);
  assert.equal(api.updateProgress().installing,false);
  assert.deepEqual(fs.readdirSync(dirs()[0]),[reply.assets[1].name]);
  // Retry only from the package revalidated against the published digest.
  fs.writeFileSync(path.join(dirs()[0],reply.assets[1].name),"tampered");
  await assert.rejects(install(),/changed/);
  assert.deepEqual(dirs(),[]);
  await download();
  await assert.rejects(install(),/CLASP Link \(PID 314\)/);
  blocked=false;
  assert.equal((await install()).ok,true);
  await assert.rejects(install(),/in progress/);
  assert.equal(quits,1);assert.equal(launched,4);
  assert.equal(fs.readFileSync(path.join(dirs()[0],"confirmed"),"utf8"),next);
  console.log("PASS update discovery, consent, cancellation, digest, busy guard, handoff and failed startup recovery");
})().finally(()=>fs.rmSync(root,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1;});

// Offline regression for a local model emitting a broken JS rewrite, then hitting its output limit.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const crypto = require("node:crypto"), assert = require("node:assert/strict");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-local-syntax-"));
process.env.CLASP_HOME = path.join(sandbox, "home");
process.env.CLASP_REVERT_LOCAL_SYNTAX_CHECK = "0";
const { validateLocalJsMutation, runAgent } = require("../dist/core/agent/loop");
const { DEFAULT_CONFIG } = require("../dist/core/config");
const { Emitter } = require("../dist/core/events");
const { Registry } = require("../dist/core/tools/registry");
const { registerFsTools } = require("../dist/core/tools/fs");
const { CheckpointStore } = require("../dist/core/tools/checkpoints");
const hash = text => crypto.createHash("sha256").update(text).digest("hex");
const broken = "const broken = ;\n";
const valid = "throw new Error('test must never execute');\r\n";
const approval = async()=>"allow";

async function dispatchChecks() {
  const root = path.join(sandbox,"dispatch");
  fs.mkdirSync(root);
  const registry = new Registry();
  registerFsTools(registry);
  const validateFileMutation = (n,args,r)=>validateLocalJsMutation(root,"files",n,args,r);
  const ctx = {root,runId:"files",approval,checkpoints:new CheckpointStore(root),localProvider:true,validateFileMutation};
  const file = "entry & check $.js";
  const target = path.join(root,file);
  const write = content=>registry.dispatch("write_file",{path:file,content},ctx);
  const bad = await write(broken);
  assert(!bad.ok && bad.data?.revertedBySyntaxCheck && bad.data.changed === false, JSON.stringify(bad));
  assert.match(bad.error,/new file was removed/);
  assert(!bad.data.sha256 && !bad.data.diff && !bad.data.bytes && !fs.existsSync(target));
  fs.writeFileSync(target,"// user-created after failed write\n");
  assert.deepEqual(ctx.checkpoints.restore("files"),[]);
  assert.equal(fs.readFileSync(target,"utf8"),"// user-created after failed write\n");
  fs.unlinkSync(target);
  const good = await write(valid);
  assert(good.ok && good.output.includes("node --check passed"), JSON.stringify(good));
  const changed = await registry.dispatch("edit_file",{path:file,oldText:valid.trim(),newText:"function unfinished() {"},ctx);
  assert(!changed.ok && changed.data?.revertedBySyntaxCheck, JSON.stringify(changed));
  assert.match(changed.error,/previous bytes were restored/);
  assert.equal(fs.readFileSync(target,"utf8"),valid);
  const append = await registry.dispatch("write_file",{path:file,content:broken,mode:"append",
    expectedSha256:hash(valid),expectedBytes:Buffer.byteLength(valid)},ctx);
  assert(!append.ok && append.data?.revertedBySyntaxCheck, JSON.stringify(append));
  assert.equal(fs.readFileSync(target,"utf8"),valid);
  const journal = ()=>JSON.parse(fs.readFileSync(path.join(root,".clasp/checkpoints/files/journal.json"),"utf8"));
  assert.deepEqual(journal().map(e=>e.seq),[good.data.checkpointSeq]);
  // An earlier successful create is still undone on manual restore.
  assert.deepEqual(ctx.checkpoints.restore("files"),[file]);
  assert(!fs.existsSync(target));
  const manual = "existing.js";
  const manualTarget = path.join(root,manual);
  fs.writeFileSync(manualTarget,valid);
  const badEdit = await registry.dispatch("edit_file",{path:manual,oldText:valid.trim(),newText:broken},ctx);
  assert(badEdit.data?.revertedBySyntaxCheck);
  fs.writeFileSync(manualTarget,"// saved by user\n");
  ctx.checkpoints.restore("files");
  assert.equal(fs.readFileSync(manualTarget,"utf8"),"// saved by user\n");
  const newer = "let userEdit = ;\n";
  const entry = ctx.checkpoints.createExclusive("files",target,broken);
  fs.writeFileSync(target,newer);
  const raced = await validateFileMutation("write_file",{path:file},
    {ok:true,output:"stale",data:{sha256:hash(broken),mode:"create",checkpoint:null,checkpointSeq:entry.seq}});
  assert(!raced.ok && raced.data.status==="uncertain" && raced.data.workspaceChanged);
  assert.match(raced.error,/file changed during validation/);
  assert.equal(fs.readFileSync(target,"utf8"),newer);
  const later = ctx.checkpoints.snapshot("files",process.platform==="win32" ? path.join(root,file.toUpperCase()) : target);
  const stale = await validateFileMutation("write_file",{path:file},
    {ok:true,output:"stale",data:{sha256:hash(newer),mode:"create",checkpoint:null,checkpointSeq:entry.seq}});
  assert.match(stale.error,/checkpoint no longer matches/);
  assert.deepEqual(journal().slice(-2).map(e=>e.seq),[entry.seq,later.seq]);
  assert.equal(fs.readFileSync(target,"utf8"),newer);
  console.log("PASS create/edit/append rollback, literal filenames, exact bytes, active history and concurrent change protection");
}

async function loopChecks() {
  const root = path.join(sandbox,"project");
  fs.mkdirSync(root);
  const stop = new AbortController();
  const registry = new Registry();
  registerFsTools(registry);
  const calls = [];
  const provider = {
    name:"clasp-runtime",estimateTokens:t=>Math.ceil(t.length/4),
    capabilities:()=>({nativeTools:true,streaming:false,vision:false,contextWindow:204800,maxOutputTokens:51200}),
    chat:async(messages,tools)=>{
      if (!tools.length) throw Error("No auxiliary calls in offline test");
      calls.push(structuredClone(messages));
      const response = {text:"",usage:{prompt:2000,completion:100}};
      const write = content=>({id:"write-"+calls.length,name:"write_file",arguments:{path:"entry.js",content}});
      if (calls.length===1) return {...response,toolCalls:[write(broken)]};
      if (calls.length===2) return {...response,providerMeta:{finish_reason:"length"},toolCalls:[write("discarded call")]};
      if (calls.length===3) return {...response,toolCalls:[write(valid)]};
      stop.abort();
      throw Error("Offline replay complete");
    },
  };
  const config = {...DEFAULT_CONFIG,provider:{provider:"openai",model:"qwen4-abliterated-vision",
    baseUrl:"http://127.0.0.1:1/v1",useServerDefaults:true,apiKey:"offline",contextWindow:204800,toolMode:"native"},
    intentClarify:"off",brainJudgment:"off"};
  const result = await runAgent({task:"Create entry.js for the project.",projectRoot:root,provider,registry,
    config,adaptiveTaskLoop:true,systemPrompt:"Implement the requested file.",approval,emitter:new Emitter(),
    signal:stop.signal,maxIterations:8,intentClarify:"off",brainJudgment:"off"});
  assert.equal(calls.length,4,result.summary);
  assert(calls[1].some(m=>m.role==="tool"&&m.content.includes("new file was removed")));
  const retry = JSON.stringify(calls[2]);
  assert(!retry.includes(hash(broken)) && !retry.includes("Last successful file change"));
  assert.equal(fs.readFileSync(path.join(root,"entry.js"),"utf8"),valid);
  const ledger = fs.readFileSync(path.join(root,".clasp","runs",result.runId,"ledger.jsonl"),"utf8")
    .trim().split(/\r?\n/).map(x=>JSON.parse(x));
  const completed = ledger.filter(row=>/^tool\.(failed|succeeded|denied)$/.test(row.kind));
  assert.deepEqual(completed.map(row=>row.kind),["tool.failed","tool.succeeded"]);
  assert.deepEqual(ledger.filter(row=>row.kind==="evidence.recorded").map(row=>row.data.ok),[false,true]);
  console.log("PASS failed evidence and receipt, output-limit retry, immediate successful correction");
}

dispatchChecks().then(loopChecks)
  .finally(()=>fs.rmSync(sandbox,{recursive:true,force:true}))
  .catch(error=>{console.error(error);process.exitCode=1;});

/** Offline end-to-end harness checks. Only the scripted provider is used. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ActiveRecall } from "../core/memory/active-recall";
import { taskKeyMatcher, routeCapsules, phraseKeyHit, activationIndexFor } from "../core/memory/activation";
import { functionalMatchFor } from "../core/memory/functional-match";
import { Layer, normalizeCapsule, termHit, tokenize, type Capsule } from "../core/memory/capsule";
import { type MemoryBackend } from "../core/memory/store";
import { runAgent, modelToolResultContent, replaceablePromptId, retireChangedArtifact } from "../core/agent/loop";
import { readIdentifiedArtifactSnapshot } from "../core/agent/delivery-gate";
import { PromptAssembler } from "../core/context/prompt-assembler";
import { MockProvider } from "../core/providers/mock";
import { withRuntimeContract } from "../core/providers/runtime";
import { loadConfig } from "../core/config";
import { Emitter } from "../core/events";
import { Registry } from "../core/tools/registry";

const row = (id: string, extra: Partial<Capsule> = {}): Capsule => normalizeCapsule({
  id, kind: "memory", title: id, status: "approved", trigger: "spectrograph calibration",
  essence: "Check baseline.", procedure: "CONTROL_4312", createdAt: 1, updatedAt: 1, ...extra,
});
const makeStore = (rows: Capsule[]) => ({
  all: () => rows, get: (id: string) => rows.find(c => c.id === id), recordUse: () => {},
}) as unknown as MemoryBackend;
const estimate = (s: string) => Math.ceil(s.length / 4);
const focus = "spectrograph calibration warming drift";
const prefix = Array.from({length: 120}, (_, i) => "irrelevant" + i).join(" ");
const long = prefix + " " + focus;
const x = row("z_method", {
  b2: {shape: "causal", body: "Enact", causalLinks: [{from: "warming", to: "drift", because: "expansion"}]},
  b3: {body: "B3_RECOVERY", boundaries: ["Avoid extrapolation"]},
  graph: {contradict: ["a_variant"]},
});
async function checkLoop(enabled: boolean, root: string) {
  const mock = new MockProvider([{match: (_last, all) => !all.some(m => m.role === "tool"),
    reply: {toolCalls:[{name:"read_file", arguments:{path:"README.md"}}]}}],
    {toolCalls:[{name:"finish", arguments:{summary:"Read the project overview.",noWorkspaceChange:true}}]});
  const config = loadConfig(root);
  let steered = false;
  const result = await runAgent({
    task:"Summarize what this project is and how it is run.",projectRoot:root,
    provider:withRuntimeContract(mock,config.provider),registry:new Registry(),config,systemPrompt:"",
    compileContext:async () => ({systemPrompt:"",promptSections:[
      {id:"core", text:"Use project evidence."},{id:"contextPlan",text:"STALE_PLAN"}
    ],manifest:{servedMemory:[{id:x.id,depth:1,salience:1}]}}),
    steer: () => {
      if (!steered && mock.calls.length) {steered = true; return "Also explain " + focus;}
      return null;
    },
    memoryStore:makeStore([x]),serveMemory:enabled,approval:async () => "allow",emitter:new Emitter(),
    maxIterations:3,intentClarify:"off",brainJudgment:"off",researchStance:"off",
    adaptiveTaskLoop:true,forceAdaptiveTaskLoop:true,
  });
  assert(steered);
  const content = mock.calls.map(call => call.map(m => m.content).join("\n"));
  assert(!content[0].includes("CONTROL_4312"));
  assert(!content.some(v => v.includes("STALE_PLAN")));
  assert.equal(content.some(v => v.includes("CONTROL_4312")), enabled);
  assert(content.every(v => v.split("[CLASP_MID_TASK_CAPSULES_V1]").length <= 2));
  const records = fs.readFileSync(path.join(root,".clasp","runs",result.runId,"ledger.jsonl"),"utf8")
    .trim().split(/\r?\n/).map(v => JSON.parse(v));
  const events = records.filter(r=>r.kind==="capsules.reread" && r.data.served>0);
  assert.equal(events.length, enabled ? 1 : 0);
  if (enabled) assert.equal(events[0].data.delivered[0].deepened,true);
  for (const entry of records.filter(r=>r.kind==="model.requested" && r.data.receipt?.sections)) {
    assert(entry.data.receipt.sections.filter((item: any)=>item.id.startsWith("task.contract")).length<=1);
  }
}
export async function runActiveRecallCheck() {
  const sample = ["aeration","nordic","håndtag","udkast","aerating","samling","kaffebønner","交互设计语言","blender"];
  const query = prefix+" "+sample.join(" ")+" nordic nordic udkast";
  const matcher = taskKeyMatcher(query);
  assert(matcher.preview.length===64);
  for (const token of sample) {
    for(let i=0;i<token.length;i++){
      const left = token.slice(0,i), right = token.slice(i);
      for(const term of [token, left + right.slice(1), left+"y"+right, left+"z"+right.slice(1)]) {
        const parts = tokenize(query);
        assert.equal(!!matcher.match(term),parts.some(t=>termHit(term,t)),term);
        assert.equal(!!matcher.match(term+" nordic"),phraseKeyHit(term+" nordic",parts),term);
      }
    }
  }
  assert(!taskKeyMatcher("studio design studio layout").match("design layout"));
  assert(taskKeyMatcher("studio design studio layout").match("studio layout"));
  const clone = row("same-clock");
  const imported = makeStore([clone]);
  const firstRev = activationIndexFor(imported);
  assert.equal(activationIndexFor(imported).cost.source,"reused");
  const other = makeStore([row("same-clock",{trigger:"archive palette"})]);
  assert.notEqual(activationIndexFor(other).revision,firstRev.revision);
  assert.deepEqual(routeCapsules(other,"archive palette").activatedIds,["same-clock"]);
  clone.trigger = "mapping; not for porcelain";
  assert(routeCapsules(imported,"mapping porcelain").excludedIds.includes(clone.id));
  clone.procedure = "[object Object]";
  assert(activationIndexFor(imported).skipped.some(item=>item.id===clone.id));
  const anti = row("excluded",{trigger:"spectrograph calibration; not for porcelain"});
  const pending = row("pending",{status:"pending"});
  const variant = row("a_variant",{procedure:"ALTERNATE"});
  const store = makeStore([anti,variant,x,pending,row("failed",{kind:"failure"}),row("rejected",{status:"rejected"})]);
  const late = routeCapsules(store,long);
  assert(late.activatedIds?.includes(x.id));
  assert(routeCapsules(store,focus+" "+prefix+" porcelain").excludedIds.includes(anti.id));
  assert(functionalMatchFor(focus)(x).transformation);
  assert(!functionalMatchFor("drift warming")(x).transformation);
  const recall = new ActiveRecall([{id:x.id,depth:Layer.Essence}]);
  const delivered = recall.update(store,"steer",focus,long+" porcelain",1000,estimate);
  assert.deepEqual(delivered?.ids,[x.id,variant.id]);
  assert(delivered?.delivered[0].deepened);
  const first = recall.current(store,1000,estimate);
  assert(first.includes("CONTROL_4312") && first.includes("Avoid extrapolation"));
  assert(first.includes("contradict a_variant"));
  assert(!first.includes("B3_RECOVERY"));
  assert(!recall.current(store,1,estimate));
  const gap = recall.update(store,"gap",focus,long+" porcelain",1000,estimate);
  assert.deepEqual(gap?.ids,[x.id]);
  assert(recall.current(store,1000,estimate).includes("B3_RECOVERY"));
  assert(!recall.update(store,"gap",focus,long+" porcelain",1000,estimate));
  variant.procedure = "revised";
  assert(!recall.current(store,1000,estimate).includes("ALTERNATE"));
  variant.procedure = "ALTERNATE";
  const weak = new ActiveRecall([],Layer.Essence);
  weak.update(store,"inspection",long,long,900,estimate);
  assert(weak.current(store,900,estimate).includes("baseline"));
  assert(!weak.current(store,900,estimate).includes("CONTROL_4312"));
  assert(!weak.update(store,"inspection",focus,long,900,estimate));
  const revoked = row("revoke");
  const revStore = makeStore([revoked]);
  const probe = new ActiveRecall();
  probe.update(revStore,"steer",focus,long,1000,estimate);
  revoked.status = "rejected";
  assert.equal(probe.current(revStore,1000,estimate),"");
  const page = "    line\n".repeat(444);
  assert.equal(modelToolResultContent("memory_open",page,{capsulePage:true}),page);
  assert(modelToolResultContent("memory_read","x".repeat(30000)).includes("offset:0"));
  const base = fs.mkdtempSync(path.join(os.tmpdir(),"clasp-active-recall-"));
  const oldHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(base,"home");
  try {
    const file = path.join(base,"README.md");
    fs.writeFileSync(file,"ORIGINAL_BODY");
    const snap = readIdentifiedArtifactSnapshot(base,"README.md")!;
    const prompt = new PromptAssembler();
    prompt.add({id:replaceablePromptId("artifact.disk-snapshot",17),owner:"workspace-sensor",
      authority:"evidence",activationReason:"fixture",text:snap.body});
    assert(!retireChangedArtifact(prompt,base,snap));
    fs.writeFileSync(file,"REVISED_BODY");
    assert(retireChangedArtifact(prompt,base,snap));
    assert(!prompt.assemble().text.includes("ORIGINAL_BODY"));
    assert(prompt.assemble().text.includes(readIdentifiedArtifactSnapshot(base,"README.md")!.sha256));
    for (const enabled of [true,false]) {
      const root=path.join(base,String(enabled));
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root,"README.md"),"# Project\n");
      await checkLoop(enabled,root);
    }
  } finally {
    if(oldHome===undefined) delete process.env.CLASP_HOME; else process.env.CLASP_HOME=oldHome;
    if(path.dirname(base)===path.resolve(os.tmpdir()) && path.basename(base).startsWith("clasp-active-recall-"))
      fs.rmSync(base,{recursive:true,force:true});
  }
}
if(require.main===module) runActiveRecallCheck().then(()=>console.log("PASS active recall, late exclusions, typed matches, drift and live steer on/off")).catch(e=>{console.error(e);process.exitCode=1;});

// Offline regressions for host and model agreement, native discovery and visual freshness.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CoreKernel } from "../core/kernel/core-kernel";
import { Registry } from "../core/tools/registry";
import { registerFsTools } from "../core/tools/fs";
import { CheckpointStore } from "../core/tools/checkpoints";
import { inspectDesktopControls, registerWindowsDesktopTools } from "../core/tools/windows-desktop";
import { MockProvider } from "../core/providers/mock";
import {
  applyTaskCompletionVerdict, assessTaskVerdict, currentAuditVisuals, evidenceKindsForCriterion,
  fallbackTaskRunContract, judgeTaskCompletion, toCanonicalTaskContract, verifierEvidence,
  type TaskCompletionVerdict, type TaskEvidenceEntry, type TaskRunContract,
} from "../core/agent/task-controller";

async function checkEvidence(root: string) {
  const kernel = new CoreKernel(root, "fixture");
  const task = "Look up the applicable formula.";
  const contract = fallbackTaskRunContract(task);
  const primary = contract.criteria[0];
  const web = kernel.evidence.put("E1", "reference", { kind: "source" });
  const code = kernel.evidence.put("E2", "file", { kind: "code" });
  const proposal: TaskCompletionVerdict = {
    pass: true, usedModel: true, unmet: [], unsupportedClaims: [], nextAction: "", rationale: "checked",
    criteria: [{ id: primary.id, status: "met", evidenceIds: [web.ref], rationale: "reference" }],
  };
  const assess = (draft: TaskRunContract) => kernel.assessCompletion(toCanonicalTaskContract(draft));
  assert.equal(assessTaskVerdict(contract, proposal, assess).completion.accepted, true);
  assert.equal(primary.status, "unverified");
  assert.ok(evidenceKindsForCriterion("constraint", "Must do actual research before redesigning").includes("source"));
  assert.ok(evidenceKindsForCriterion("deliverable", "make sure you look up the effect and make a capsule about it after", true).includes("source"));
  assert.ok(evidenceKindsForCriterion("deliverable", "Find kilder til påstanden").includes("browser-state"));
  for (const text of ["Make the webpage look like the research examples", "Support eager loading",
    "Research an example and rewrite the program", "Research a reference and change index.html",
    "Do not research this", "Må ikke slå dette op", "The design is research-informed"]) {
    assert.ok(!evidenceKindsForCriterion("deliverable", text).includes("source"), text);
  }
  primary.acceptableEvidence = ["code"];
  const denied = assessTaskVerdict(contract, proposal, assess);
  assert.equal(denied.verdict.pass, false);
  assert.equal(denied.verdict.criteria[0].status, "unverified");
  assert.equal(contract.recovery.denialCount, 0);
  applyTaskCompletionVerdict(contract, denied.verdict);
  assert.equal(contract.recovery.denialCount, 1);
  assert.match(contract.recovery.nextExperiment, /matching existing E-ids/);
  proposal.criteria[0].evidenceIds.push(code.ref);
  assert.equal(assessTaskVerdict(contract, proposal, assess).completion.accepted, true);
  kernel.evidence.put("E3", "replacement", { kind: "code", supersedes: code.ref });
  assert.match(assessTaskVerdict(contract, proposal, assess).verdict.rationale, /superseded/);
  fs.appendFileSync(web.path, "corruption");
  assert.match(assessTaskVerdict(contract, proposal, assess).verdict.rationale, /damaged/);
  proposal.criteria[0].evidenceIds = ["evidence://fixture/absent"];
  assert.match(assessTaskVerdict(contract, proposal, assess).verdict.rationale, /missing/);
  proposal.criteria[0].evidenceIds = [];
  assert.equal(assessTaskVerdict(contract, proposal, assess).verdict.pass, false);

  const entries = Array.from({length: 60}, (_, i): TaskEvidenceEntry => ({
    tool: "read_file", ok: i !== 46, kind: "code", detail: "HEAD_" + i + "x".repeat(4096) + "TAIL_" + i,
    artifactRefs: [{ kind: "image", path: "x".repeat(900) }],
  }));
  for (const limit of [12000, 32000]) {
    const packet = verifierEvidence(entries, limit);
    assert.ok(packet.text.length <= limit);
    assert.ok(packet.text.includes("HEAD_12") && packet.text.includes("TAIL_59"));
    assert.equal(packet.ids.size, 47);
    assert.ok(!packet.ids.has("E1") && !packet.ids.has("E47") && packet.ids.has("E60"));
  }
  let prompt = "";
  const provider = new MockProvider([{ match: () => true, reply: (_, messages) => {
    prompt = messages.map(m => m.content).join("\n");
    return { text: JSON.stringify({ ...proposal, criteria: [{id: primary.id, status: "met", evidenceIds: ["E1","E47","E60"], rationale: "test"}] }) };
  }}]);
  const judged = await judgeTaskCompletion({provider, task, contract, evidence: entries, summary: "Checked.", effort: "compact"});
  assert.match(prompt, /C1 code\b/);
  assert.match(prompt, /E60 OK tool\/read_file \[code\]/);
  assert.deepEqual(judged.criteria[0].evidenceIds, ["E60"]);
}

function checkVisuals() {
  const shot = (id: string, file: string, tool = "inspect_artifact"): TaskEvidenceEntry => ({
    id, tool, source: "visual", ok: true, detail: file + " - shot", artifactRefs: [{kind:"image", path:id+".png"}],
  });
  const rows: TaskEvidenceEntry[] = [
    shot("external", "https://example.org", "browse_page"), shot("old", "index.html"),
    shot("other", "second.html"), {tool:"edit_file", ok:true, detail:"index.html - changed"},
    shot("wide", "index.html"), shot("narrow", "index.html"),
    {tool:"edit_file", ok:true, changed:false, detail:"index.html - unchanged"},
  ];
  assert.deepEqual(currentAuditVisuals(rows).map(e => e.id), ["narrow", "wide", "other"]);
  assert.deepEqual(currentAuditVisuals(rows.slice(0, 1)).map(e => e.id), ["external"]);
  assert.deepEqual(currentAuditVisuals(rows.slice(1,4)).map(e => e.id), ["other"]);
}

async function checkDesktop(root: string) {
  const target = {windowId:"w", processId:42, processStartedAt:"1", snapshotId:"s1"};
  const control = {elementId:"control", name:"Export Image", automationId:"FileExport", controlType:"ControlType.Button"};
  const pages = [
    {target, elements: [{ ...control, password:true, value:"secret" }], continuation:"s1"},
    {target, elements: [{...control, value:"not needed"}], continuation:null},
  ];
  const query = {windowId:"w", query:"button export"};
  const match = await inspectDesktopControls(query, target, async () => pages.shift()!);
  assert.equal((match.elements as unknown[]).length, 1);
  assert.ok(!JSON.stringify(match).includes("secret") && !JSON.stringify(match).includes("not needed"));
  assert.equal((match.search as any).pages, 2);
  assert.equal((match.elements as any[])[0].elementId, "control");
  await assert.rejects(inspectDesktopControls(query, target, async () => ({target:{...target,windowId:"other"}})), /changed/);
  const partial = await inspectDesktopControls(query, target, async () => ({target, elements:[], continuation:"s1"}));
  assert.equal((partial.search as any).complete, false);
  assert.equal((partial.search as any).pages, 5);
  const many = await inspectDesktopControls(query, target, async () => ({target, elements:Array(30).fill(control)}));
  assert.equal((many.search as any).omitted, 6);
  assert.equal((many.search as any).complete, false);
  const registry = new Registry();
  registerWindowsDesktopTools(registry);
  registerFsTools(registry);
  for (const name of ["desktop_inspect", "desktop_open", "desktop_act", "desktop_apps", "desktop_wait"]) {
    assert.equal(registry.evidenceKindFor(name), "tool");
  }
  const image = {mime:"image/png", data:"QUJD"};
  assert.equal(registry.evidenceKindFor("desktop_inspect", {
    parts:[{type:"image", image}], interpretation:"observation", evidenceRefs:[],
  }), "render");
  assert.equal(registry.evidenceKindFor("read_file"), "code");
  fs.writeFileSync(path.join(root,"example.png"), Buffer.alloc(512));
  const result = await registry.dispatch("read_file", {path:"example.png"}, {
    root, runId:"fixture", checkpoints:new CheckpointStore(root), approval:async () => "deny",
    getPayloadBudget: () => ({ maxReadBytes: 64, maxInlineChars: 80 } as any),
  });
  assert.equal(result.ok, true);
  assert.equal(result.evidenceKind, "document");
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-evidence-check-"));
  try {
    await checkEvidence(root);
    checkVisuals();
    await checkDesktop(root);
    console.log("Evidence, verdict, visual freshness and Windows control search checks passed.");
  } finally {
    fs.rmSync(root, {recursive:true, force:true});
  }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });

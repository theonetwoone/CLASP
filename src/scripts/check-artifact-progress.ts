/** Offline regressions for planned files, missing motion proof and repeat inspection. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyCraftTasteGate } from "../core/agent/craft-judge";
import { registerFinishTool } from "../core/agent/finish";
import { existingArtifactPath, runAgent } from "../core/agent/loop";
import { VerificationProgress } from "../core/agent/review-evidence";
import { fallbackTaskRunContract } from "../core/agent/task-controller";
import { loadConfig } from "../core/config";
import { Emitter } from "../core/events";
import { MockProvider } from "../core/providers/mock";
import { registerFsTools } from "../core/tools/fs";
import { Registry } from "../core/tools/registry";

async function initialPrompt(root: string) {
  const task = "Build an interactive exhibit in code for the attached reference.";
  const contract = { ...fallbackTaskRunContract(task), artifactTargets: ["index.html"] };
  const provider = new MockProvider([
    { match: (_m, all) => all.some(m => m.content.includes("optional adaptive task controller")),
      toolBound: "none", reply: { text: JSON.stringify(contract) } },
    { match: () => true, toolBound: "any", reply: { toolCalls: [{ name: "list_files", arguments: {} }] } },
  ]);
  const registry = new Registry();
  registerFsTools(registry);
  registerFinishTool(registry, () => undefined);
  await runAgent({ task, provider, registry, projectRoot: root, config: loadConfig(root),
    systemPrompt: "Inspect this project.", approval: async () => "allow", emitter: new Emitter(),
    forceAdaptiveTaskLoop: true, intentClarify: "off", maxIterations: 1 });
  const turn = provider.calls.find(messages => messages[0]?.content.includes("Inspect this project."));
  assert(turn, "The fixture must reach an agent turn");
  return turn.map(m => m.content).join("\n");
}

async function check() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-artifact-progress-"));
  const home = process.env.CLASP_HOME;
  try {
    process.env.CLASP_HOME = path.join(tmp, "home");
    const root = path.join(tmp, "project");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(tmp, "outside.html"), "outside");
    assert.equal(existingArtifactPath(root, "../outside.html"), "");
    assert.equal(existingArtifactPath(root, "."), "");
    const planned = await initialPrompt(root);
    assert.match(planned, /index\.html \(target only, disk identity unavailable\)/);
    assert.doesNotMatch(planned, /IDENTIFIED WORKDIR ARTIFACT/);
    fs.writeFileSync(path.join(root, "index.html"), "<h1>Existing</h1>");
    assert.match(await initialPrompt(root), /IDENTIFIED WORKDIR ARTIFACT/);
    fs.truncateSync(path.join(root, "index.html"), 1_500_001);
    assert.equal(existingArtifactPath(root, "index.html"), "index.html");

    const control = { type: "click", selector: "#spin", ok: true, state: {
      actionSubmitted: true, before: { spin: false }, after: { spin: true }, viewport: "wide", observation: "changed",
    }};
    const sample = { path: "index.html", renderCaptured: true, actionTrace: [control] };
    const progress = new VerificationProgress();
    for (let i = 1; i <= 4; i++) assert.equal(progress.observe(1, {}), i);
    assert.equal(progress.observe(1, sample), 0, "new click proof on the fifth capture must reach the reviewer");
    for (let i = 1; i <= 5; i++) {
      assert.equal(progress.observe(1, { ...sample, shots: [i] }), i, "same input and new filenames are idle");
    }
    assert.equal(progress.observe(2, sample), 0, "a change permits resampling");
    assert.equal(progress.observe(2, { actionTrace: [{ ...control, ok: false, selector: "#bad" }] }), 1);
    assert.equal(progress.observe(2, { actionTrace: [{ ...control, type: "waitFor" }] }), 2);
    assert.equal(progress.observe(2, { actionTrace: [{ ...control, selector: "#bad", state: {} }] }), 3);
    assert.equal(progress.observe(2, { ...sample, actionTrace: [{ ...control,
      state: { ...control.state, viewport: "narrow" } }] }), 0, "phone behavior is a distinct observation");
    const unchanged = { ...sample, actionTrace: [{ ...control, selector: "#locked",
      state: { ...control.state, after: control.state.before, observation: "unchanged" } }] };
    assert.equal(progress.observe(2, { ...unchanged, designPending: true }), 1);
    assert.equal(progress.observe(2, unchanged), 0, "a control may intentionally retain its state");
    assert.equal(progress.observe(2, unchanged), 1, "an identical unchanged state is not new proof");

    const audit = (regressions: string[]) => applyCraftTasteGate({
      pass: false, tells: [], assessmentOk: true, parityOk: false, rationale: "", usedModel: true,
      visualDelta: { pass: false, rationale: "", regressions,
        checks: [{ criterion: "Animation", verdict: "unproven", remainingDefect: "", before: "", after: "" }] },
    }, { baselineReads: [], uiWrites: [], reviewedAfterWrite: false, expectationsServed: false, standardServed: false });
    const missing = audit([]);
    assert(!missing.ok);
    assert.match(missing.message!, /Missing evidence for Animation/);
    assert.doesNotMatch(missing.message!, /visual-regression|make one bounded correction|repair/i);
    const mixed = audit(["Clipped label"]);
    assert(!mixed.ok);
    assert.match(mixed.message!, /Clipped label/);
    assert.match(mixed.message!, /Missing evidence for Animation/);
    console.log("Artifact prompt, action progress and visual feedback checks passed.");
  } finally {
    if (home === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = home;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });

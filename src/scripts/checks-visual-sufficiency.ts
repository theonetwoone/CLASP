import { strict as assert } from "node:assert";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  closeVisualSufficiencyGap, openSufficiencyQuestion, openVisualSufficiencyGap, renderSufficiencyBlock,
  resolveSufficiencyForDelegatedBatch, resolveSufficiencyGaps, sufficiencyFinishDenial,
} from "../core/agent/sufficiency";
import { SufficiencyEntrySchema } from "../core/kernel/contracts";

const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

async function checkGuards(root: string) {
  const runId = "run_visual";
  const shots = path.join(root, ".clasp", "shots", runId);
  fs.mkdirSync(path.join(shots, "before"), { recursive: true });
  const site = path.join(root, "first folder", "index.html");
  const other = path.join(root, "second", "index.html");
  const entries = openSufficiencyQuestion([], { openedBy: "fanout", question: "pending units" }).entries;
  for (const file of [site, other]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "v1");
  }
  const sha256 = crypto.createHash("sha256").update("v1").digest("hex");
  const gap = openVisualSufficiencyGap(entries, { path: site, sha256 });
  const both = openVisualSufficiencyGap(gap.entries, { path: other, sha256 }).entries;
  assert.deepEqual(SufficiencyEntrySchema.parse(gap.entry), gap.entry);
  assert.equal(sufficiencyFinishDenial(both), undefined);
  const resolved = resolveSufficiencyGaps(both, { openedBy: "fanout", reason: "done" }).resolved;
  assert.deepEqual(resolved.map((item) => item.id), [entries[0].id]);
  const afterBatch = resolveSufficiencyForDelegatedBatch(both, {
    units: ["first folder/index.html"], batch: { acceptedUnits: ["first folder/index.html"], rejectedUnits: [] },
  });
  assert.equal(afterBatch.entries.filter((item) => item.openedBy === "visual" && item.status === "open").length, 2);
  const shot = path.join(shots, "wide.png");
  const proof = {
    root, runId, requested: "./first folder/index.html#home", captured: site,
    startedAt: Date.now(), evidenceId: "E17", shots: [shot],
  };
  const invalid = async (delta: Partial<typeof proof>) =>
    assert.equal((await closeVisualSufficiencyGap(both, { ...proof, ...delta })).closed.length, 0);
  await invalid({});
  fs.writeFileSync(shot, "not a screenshot");
  await invalid({});
  fs.writeFileSync(shot, png);
  const before = path.join(shots, "before", "wide.png");
  fs.writeFileSync(before, png);
  await invalid({ shots: [before] });
  await invalid({ runId: "other" });
  await invalid({ evidenceId: "" });
  await invalid({ shots: [] });
  await invalid({ captured: other });
  await invalid({ requested: "https://example.invalid/index.html" });
  await invalid({ requested: "index.html", captured: "index.html" });
  await invalid({ startedAt: Date.now() + 5000 });
  const valid = await closeVisualSufficiencyGap(both, proof);
  assert.equal(valid.closed.length, 1);
  assert.equal(valid.closed[0].closedBy, "E17");
  assert.equal(valid.closed[0].visualArtifact?.path, site);
  assert(!renderSufficiencyBlock(valid.entries).includes("first folder"));
  assert(renderSufficiencyBlock(valid.entries).includes("second"));
  assert(renderSufficiencyBlock(valid.entries).includes("pending units"));
  fs.writeFileSync(site, "v2");
  await invalid({});
  const latest = { path: site, sha256: crypto.createHash("sha256").update("v2").digest("hex") };
  assert.equal(openVisualSufficiencyGap(both, latest).entries.length, both.length);
  const reopened = openVisualSufficiencyGap(valid.entries, latest);
  assert.notEqual(reopened.entry.id, gap.entry.id);
  assert.equal(reopened.entry.visualArtifact?.sha256, latest.sha256);
}

async function checkLoop(projectRoot: string) {
  const { runAgent } = await import("../core/agent/loop");
  const { Registry } = await import("../core/tools/registry");
  const { registerFsTools } = await import("../core/tools/fs");
  const { registerVerifyUiTool } = await import("../core/tools/verify_ui");
  const { MockProvider } = await import("../core/providers/mock");
  const { Emitter } = await import("../core/events");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { compileContext } = await import("../core/context/compiler");
  const { RunLedger } = await import("../core/kernel/run-ledger");
  fs.mkdirSync(projectRoot);
  const registry = new Registry();
  registerFsTools(registry);
  registerVerifyUiTool(registry);
  const config = loadConfig(projectRoot);
  const store = new CapsuleStore(projectRoot);
  const site = "index.html";
  fs.writeFileSync(path.join(projectRoot, site), "<h1>Heading</h1>");
  const provider = new MockProvider([
    { match: (m) => m.role === "user", reply: { toolCalls: [
      { name: "edit_file", arguments: { path: site, oldText: "Heading", newText: "Welcome" } },
    ] } },
    { match: (m) => m.name === "edit_file", reply: { toolCalls: [
      { name: "inspect_artifact", arguments: { path: site } },
    ] } },
  ]);
  const result = await runAgent({
    task: "In index.html replace Heading with Welcome then inspect the result.", projectRoot, provider, registry, config,
    systemPrompt: "", intentClarify: "off", maxIterations: 3,
    compileContext: (task) => compileContext({ root: projectRoot, task, store, config }),
    approval: async () => "allow", emitter: new Emitter(),
    capturePage: async ({ outDir }) => {
      const file = path.join(outDir, "wide.png");
      fs.writeFileSync(file, png);
      return [{ path: file, viewport: "wide", width: 1, height: 1 }];
    },
  });
  const ledger = RunLedger.forRun(projectRoot, result.runId).read();
  assert("events" in ledger);
  const { events } = ledger;
  const gap = events.find((e) => e.kind === "sufficiency.opened" && e.data.openedBy === "visual");
  const observed = events.find((e) => e.kind === "evidence.recorded" && e.data.tool === "inspect_artifact");
  const closure = events.find((e) => e.kind === "sufficiency.closed" && e.data.openedBy === "visual");
  assert(gap && observed && closure);
  const closed = SufficiencyEntrySchema.array().parse(closure.data.closed);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].closedBy, observed.data.evidenceId);
  assert.equal(closed[0].id, SufficiencyEntrySchema.parse(gap.data.entry).id);
  const scratch = fs.readFileSync(path.join(projectRoot, ".clasp", "runs", result.runId, "scratchpad.md"), "utf8");
  assert(!scratch.includes("No current render recorded"));
}

export async function runVisualSufficiencyCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-visual-test-"));
  const previous = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, "home");
  try {
    await checkGuards(root);
    await checkLoop(path.join(root, "site"));
  } finally {
    if (previous === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runVisualSufficiencyCheck().then(() => {
    console.log("Visual sufficiency guards and agent loop passed.");
    process.exit(0);
  });
}

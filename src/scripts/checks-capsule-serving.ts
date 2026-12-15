/** Offline regressions for capsule fidelity, field budgets and revision-bound recovery. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bandContent } from "../core/memory/bands";
import { Layer, normalizeCapsule, type Capsule } from "../core/memory/capsule";
import { capsuleEndpointHash, stampBandEdges } from "../core/memory/capsule-planes";
import { serveField, renderCapsuleForPrompt, type ServeOptions } from "../core/memory/field";
import { renderCapsuleOpen, type CapsuleOpenResult } from "../core/memory/navigation";
import { CapsuleStore, type MemoryBackend } from "../core/memory/store";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerMemoryTools } from "../core/tools/memory";
import { Registry } from "../core/tools/registry";

const query = "spectrum calibration";
const sample = (id: string, extra: Partial<Capsule> = {}): Capsule => normalizeCapsule({
  id, status: "approved", kind: "memory", title: id, trigger: query,
  essence: "Check the reference", procedure: "Compare curves", createdAt: 1, updatedAt: 1, ...extra,
});
function field(rows: Capsule[], opts: Partial<ServeOptions> = {}) {
  const store = { all: () => rows, get: (id: string) => rows.find(c => c.id === id) } as MemoryBackend;
  return serveField(store, query, { tokenBudget: 6000, ...opts });
}

export async function runCapsuleServingCheck(): Promise<void> {
  const code = "def transform(x):\r\n    if x:\r\n        return x * 2\r\n\r\n    return 0";
  const example = "if ready:\n    gather()\n\n    report()";
  const complex = sample("formal", {
    sourceSchema: "formal", procedure: "Legacy instruction", experience: "Legacy limit",
    b2: {
      shape: "formal", body: "Preserve raw readings", steps: ["Record the baseline"],
      beats: [{ name: "Turning point", what: "The reading climbs" }],
      causalLinks: [{ from: "warming", to: "drift", because: "expansion" }],
      claims: [{ claim: "Intervals vary", warrant: "sampled at different times" }],
      formalSteps: ["Derive the interpolation polynomial"],
      calibration: { source_supported: ["Matched range"], unresolved: ["Unknown endpoint"] },
      uncertainty: Array.from({ length: 19 }, (_, i) => `Unknown ${i}`),
      inferences: [{ claim: "Possible offset", because: "a transient" }],
    },
    b3: {
      body: "Reference state", boundaries: ["Never extrapolate"], failureModes: ["Probe slips"],
      variants: ["Alternative sensor"], terminalConditions: ["Curve stable"], recovery: "Repeat baseline",
      epistemicTags: [{ claim: "Approximate", status: "uncertain" }],
      counterexamples: ["Two maxima"], unresolved: ["Drift rate missing"],
    },
    evidence: "Methods appendix",
    exactAtoms: [
      { kind: "snippet", value: code, label: "Python", sourceRef: "section 4" },
      { kind: "threshold", value: "0.00125 µm" },
      { kind: "uncertainty", value: "Tolerance not specified" },
      { kind: "source_anchor", value: "Appendix section 9" },
    ],
    exemplars: example,
    bandEdges: [
      { from: "B0", to: "B1", relation: "activates", statement: "ORIENTATION_EDGE" },
      { from: "B2", to: "E", relation: "grounds", statement: "FORMULA_EDGE" },
    ],
  });
  stampBandEdges(complex);
  const bytes = JSON.stringify(complex), hash = capsuleEndpointHash(complex);
  const full = field([complex], { throughBand: "E", receiver: { novice: true } });
  assert.equal(full.serveIntent, "audit");
  assert.deepEqual(full.served[0].renderedBands, ["B0", "B1", "B2", "B3", "E"]);
  for (const fragment of [
    "Legacy instruction", "Legacy limit", "Preserve raw readings", "Record the baseline", "Turning point",
    "warming → drift because expansion", "sampled at different times", "Derive the interpolation polynomial",
    "Matched range", "Unknown endpoint", "Unknown 18", "Possible offset", "a transient",
    "Reference state", "Never extrapolate", "Probe slips", "Alternative sensor", "Curve stable",
    "Repeat baseline", "[uncertain] Approximate", "Two maxima", "Drift rate missing",
    "Methods appendix", "Appendix section 9", code, "@section 4", example, "FORMULA_EDGE",
  ]) assert.ok(full.text.includes(fragment), fragment);
  assert.equal(JSON.stringify(complex), bytes);
  assert.equal(capsuleEndpointHash(complex), hash);
  const mirrored = sample("mirrored", { procedure: "", b2: complex.b2, b3: complex.b3 });
  assert.equal(bandContent(mirrored, "B2").split("Matched range").length, 2);
  assert.equal(bandContent(mirrored, "B3").split("Probe slips").length, 2);
  const ordinary = field([complex]);
  assert.match(ordinary.text, /Never extrapolate/);
  assert.match(ordinary.text, /Tolerance not specified/);
  assert.ok(ordinary.text.includes(code));
  assert.ok(!ordinary.text.includes("Appendix section 9"));
  assert.ok(!ordinary.text.includes("FORMULA_EDGE"));
  assert.ok(!ordinary.text.includes("Alternative sensor"));
  assert.equal(ordinary.served[0].throughBand, "B2");
  assert.ok(ordinary.served[0].renderedBands.includes("E"));
  assert.ok(!field([complex], { includeExact: false }).text.includes(code));
  assert.deepEqual(field([complex], { throughBand: "B2" }).served[0].renderedBands, ["B0", "B1", "B2"]);
  assert.deepEqual(field([complex], { serveIntent: "audit", maxLayerCap: Layer.Procedure }).served[0].renderedBands,
    ["B0", "B1", "B2"]);
  const explicitAudit = field([complex], { serveIntent: "audit" });
  assert.ok(explicitAudit.text.includes("Methods appendix"));
  const risky = sample("high", {
    ...complex, reconstructionContract: { receiver: "human", promisedGrades: ["R4"], taskFamilies: ["audit"], risk: "high" },
  });
  assert.ok(field([risky]).text.includes("Appendix section 9"));
  for (const opts of [{ throughBand: "B0" as const }, { serveIntent: "audit" as const, maxLayerCap: Layer.Trigger }]) {
    const cue = field([complex], opts);
    assert.deepEqual(cue.served[0].renderedBands, ["B0"]);
    assert.doesNotMatch(cue.text, /ORIENTATION_EDGE|FORMULA_EDGE|Never extrapolate|def transform/);
  }
  const capped = field([complex], { serveIntent: "audit", receiver: { tier: "strong" } });
  assert.deepEqual(capped.served[0].renderedBands, ["B0", "B1"]);
  assert.ok(!capped.text.includes(code));
  assert.equal(field([sample("no-e")], { throughBand: "E" }).served[0].throughBand, "B2");
  assert.ok(field([sample("spine", { role: "spine", sourceSchema: "narrative" })], { throughBand: "B2" }).text.includes("Compare curves"));

  const large = sample("large", {
    exactAtoms: [{ kind: "snippet", value: "HUGE_SNIPPET_" + code.repeat(500) }, { kind: "threshold", value: "0.125" }],
    b3: { body: "B3 retained", boundaries: ["Only indoors"] },
  });
  const byteCost = (s: string) => Buffer.byteLength(s, "utf8");
  const bounded = field([large], { throughBand: "E", tokenBudget: 525, measureTokens: byteCost });
  assert.ok(byteCost(bounded.text) <= 525);
  assert.equal(bounded.served[0].throughBand, "B3");
  assert.deepEqual(bounded.served[0].deferredBands, ["E"]);
  assert.match(bounded.text, /B3 retained/);
  assert.match(bounded.text, /0\.125/);
  assert.doesNotMatch(bounded.text, /HUGE_SNIPPET/);
  assert.match(bounded.text, /memory_open large throughBand=E/);
  const limit = sample("limits", { b3: { body: "Large body ".repeat(600), boundaries: ["Never combine sources"] } });
  const middle = renderCapsuleForPrompt(limit, { throughBand: "B3", maxChars: 525 });
  assert.ok(middle && middle.text.length <= 525 && middle.text.includes("Never combine sources"));
  assert.equal(middle.throughBand, "B2");
  assert.deepEqual(middle.deferredBands, ["B3"]);
  const enormous = sample("oversized", { title: "Oversized".repeat(500), trigger: "special" });
  const small = sample("small");
  const after = field([enormous, small], { preferOrder: ["oversized", "small"], tokenBudget: 120 });
  assert.deepEqual(after.served.map(s => s.id), ["small"]);
  const legacy = field([small]);
  for (const measureTokens of [() => Number.NaN, () => 0, () => { throw new Error("offline"); }]) {
    assert.equal(field([small], { measureTokens }).text, legacy.text);
  }
  const twin = sample("second", { essence: "multilingual 🌐 漢字" });
  for (const budget of [1, 200, 320, 420, 625, 800, 900, 1100, 1700, 2200]) {
    const pair = field([small, twin], { tokenBudget: budget, measureTokens: byteCost });
    assert.ok(byteCost(pair.text) <= budget);
    assert.deepEqual(pair, field([small, twin], { tokenBudget: budget, measureTokens: byteCost }));
  }
  assert.equal(field([small, twin], { tokenBudget: 2200, measureTokens: byteCost }).competition?.pairs.length, 1);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-field-fixture-"));
  try {
    const store = new CapsuleStore(root, { file: path.join(root, "store.json") });
    const isolated = (id: string, overrides: Partial<Capsule> = {}) => sample(id, { trigger: "unrelated", ...overrides });
    const main = sample("primary", {
      kind: "skill", graph: {
        prereq: ["missing", "anti", "excluded", "pending", "bad", "failed", "prereq"],
        related: ["filler"], constrains: ["limit"],
      },
    });
    store.putMany([main, isolated("anti", { trigger: "color selection; not for spectrum calibration" }),
      isolated("excluded"), isolated("pending", { status: "pending" }), isolated("bad", { procedure: "[object Object]" }),
      isolated("failed", { kind: "failure" }), isolated("prereq"), isolated("filler"), isolated("limit")]);
    const coalition = serveField(store, query, {
      activation: { task: query, recordHistory: false }, excludeIds: ["excluded"], preferOrder: ["primary"], tokenBudget: 2000,
    });
    assert.ok(coalition.activation?.excludedIds.includes("anti"));
    assert.deepEqual(coalition.served.map(s => s.id), ["primary", "prereq", "limit"]);
    assert.ok(coalition.served.slice(1).every(s => s.pulled));
    assert.deepEqual(serveField(store, query, { throughBand: "B0", tokenBudget: 2000,
      excludeIds: ["excluded", "anti"], preferOrder: ["primary"] }).served.map(s => s.renderedBands), [["B0"], ["B0"], ["B0"]]);
    assert.equal(renderCapsuleForPrompt(store.get("pending")!, { throughBand: "E", maxChars: 800 }), null);

    const registry = new Registry();
    registerMemoryTools(registry, store);
    const ctx = { root, runId: "field-offline", approval: async () => "allow" as const, checkpoints: new CheckpointStore(root) };
    const open = (id: string, offset?: number, revision?: string) => registry.dispatch("memory_open", {
      id, throughBand: "E", bandChars: 4000,
      ...(offset !== undefined ? { offset } : {}), ...(revision ? { revision } : {}),
    }, ctx);
    store.putById(large);
    const expected = bandContent(store.get(large.id)!, "E");
    const initial = await open(large.id);
    assert.ok(initial.ok && Array.isArray(initial.data?.cursors));
    assert.ok(initial.output.includes("partial"));
    let recovered = "", offset = 0, revision: string | undefined;
    while (true) {
      const result = await open(large.id, offset, revision);
      assert.ok(result.ok, result.error);
      const page = result.data?.page as CapsuleOpenResult["page"];
      assert.ok(page && page.offset === offset && page.totalChars === expected.length);
      const slice = result.output.slice(result.output.indexOf("\n") + 1);
      assert.ok(slice.length <= 4000 && slice.length > 0);
      assert.equal(slice, expected.slice(offset, offset + slice.length));
      recovered += slice;
      revision = page.revision;
      if (page.nextOffset === undefined) break;
      assert.equal(page.nextOffset, recovered.length);
      offset = page.nextOffset;
    }
    assert.equal(recovered, expected);
    assert.ok(recovered.includes(code.repeat(500)));
    assert.equal((await open("pending", 0)).ok, false);
    assert.equal((await open(large.id, 100)).ok, false);
    store.putById({ ...large, exactAtoms: [{ kind: "quote", value: "changed".repeat(1000) }] });
    assert.equal((await open(large.id, 100, revision)).ok, false);
    const unicode = sample("unicode", { evidence: "x".repeat(199) + "🔬\r\nnext" });
    const page = renderCapsuleOpen(unicode, { throughBand: "E", offset: 0, bandChars: 200 });
    assert.equal(page.page?.nextOffset, 199);
    assert.throws(() => renderCapsuleOpen(unicode, { throughBand: "E", offset: 200, revision: page.page?.revision }), RangeError);
    assert.throws(() => renderCapsuleOpen(unicode, { throughBand: "E", offset: 202, revision: page.page?.revision }), RangeError);
    assert.throws(() => renderCapsuleOpen(unicode, { throughBand: "E", offset: 199, revision: page.page?.revision, scope: "other" }), RangeError);
    console.log(`PASS structured bands, exact atoms, caps, budgets, coalition filters and ${recovered.length} losslessly paged characters`);
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("clasp-field-fixture-")) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

if (require.main === module) {
  runCapsuleServingCheck().catch(error => { console.error(error); process.exitCode = 1; });
}

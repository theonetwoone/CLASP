import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { inventoryFolder, type InventoryEntry } from "../core/memory/ingest-inventory";
import { prepareFileCorpus } from "../core/media/file-corpus";
import { createIngestJob, parseCapsuleIngestRequest, saveIngestJob, loadIngestJob, ingestJobReceipt } from "../core/memory/ingest-job";
import { groundedGroupSlices, partitionIngestGroup, validateNoLostCoverage, type PartitionDecision } from "../core/memory/ingest-partition";
import { writeIngestNotebook } from "../core/memory/ingest-notebook";
import { recordRunSourceMap } from "../core/memory/source-map-ledger";
import { inspectIngestSource } from "../core/memory/ingest-inspect";
import { selectCoveragePack, hybridStructureChunks } from "../core/media/chunk";
import type { Provider } from "../core/providers/types";

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ingest-scale-"));
  try {
    const folder = path.join(root, "sources"); fs.mkdirSync(folder);
    for (let i = 0; i < 405; i++) fs.writeFileSync(path.join(folder, `${i}.txt`), `source ${i}`);
    for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(folder, `${i}.pdf`), "%PDF-fixture-only; never parsed");
    const deep = path.join(folder, ...Array.from({ length: 10 }, (_, i) => `level${i}`));
    fs.mkdirSync(deep, { recursive: true }); fs.writeFileSync(path.join(deep, "deep.md"), "deep source");
    fs.mkdirSync(path.join(folder, "gemini run .clasp"));
    fs.writeFileSync(path.join(folder, "gemini run .clasp", "history.json"), "must not enter source context");
    fs.writeFileSync(path.join(folder, "sound.wav"), Buffer.from([0, 1, 0, 2]));
    fs.writeFileSync(path.join(folder, "opaque.dat"), Buffer.from([0, 4, 2, 8]));
    const directory = path.join(root, ".clasp", "inventory");
    const collected = new Map<string, InventoryEntry>();
    let interrupted = false;
    await assert.rejects(inventoryFolder(folder, directory, async entries => {
      entries.forEach(item => collected.set(item.path, item));
      if (!interrupted) { interrupted = true; throw new Error("simulated job interruption after committed page"); }
    }), /simulated job interruption/);
    await inventoryFolder(folder, directory, async entries => { entries.forEach(item => collected.set(item.path, item)); });
    assert.equal([...collected.values()].filter(item => item.kind === "pdf").length, 7);
    assert.equal([...collected.values()].filter(item => item.kind === "text").length, 406);
    assert.ok(collected.has(path.join(deep, "deep.md")));
    assert.equal(collected.get(path.join(folder, "gemini run .clasp"))?.state, "excluded");
    assert.ok(!collected.has(path.join(folder, "gemini run .clasp", "history.json")));
    assert.equal(collected.get(path.join(folder, "sound.wav"))?.kind, "audio");
    assert.equal(collected.get(path.join(folder, "opaque.dat"))?.kind, "binary");
    const stateBefore = fs.readFileSync(path.join(directory, "inventory.json"), "utf8");
    await inventoryFolder(folder, directory, async entries => { entries.forEach(item => collected.set(item.path, item)); });
    assert.equal(fs.readFileSync(path.join(directory, "inventory.json"), "utf8"), stateBefore, "completed inventory does not enumerate again");

    const file = path.join(folder, "large.md");
    const text = Array.from({ length: 900 }, (_, i) => `## Section ${i}\nA grounded procedure ${i}, with constraints, explanation and exact value ${i + 1}.\n\n`).join("");
    fs.writeFileSync(file, text);
    const first = await prepareFileCorpus(file, root, 24000, 0);
    assert.equal(fs.readFileSync(first.canonical.contentPath, "utf8"), text);
    assert.ok(fs.statSync(first.canonical.contentPath).size > 60000);
    assert.equal(first.canonical.sections.length, 0, "full text is not duplicated into job manifest");
    assert.equal(first.done, false);
    let next = first.nextIndex;
    while (next < first.chunks) {
      const result = await prepareFileCorpus(file, root, 24000, next);
      assert.equal(result.corpusHash, first.corpusHash);
      assert.ok(result.nextIndex > next); next = result.nextIndex;
    }
    await assert.rejects(prepareFileCorpus(file, root, 0, 0), /no complete source section fits/);
    assert.throws(() => selectCoveragePack(hybridStructureChunks("retained evidence"), 0), /no available payload capacity/);

    const job = createIngestJob("scale_run", parseCapsuleIngestRequest(file));
    job.sources[0].canonical = { ...first.canonical, sourceId: job.sources[0].id };
    job.sources[0].state = "finalized";
    job.sources[0].notebookHash = "source_hash";
    saveIngestJob(root, job);
    const inspected = await inspectIngestSource(root, { jobId: job.id, sourceId: job.sources[0].id, sectionOffset: 1, limit: 1 });
    assert.equal(inspected.sections.length, 1);
    assert.equal(inspected.nextOffset, 2);
    const page = ingestJobReceipt(job, { limit: 1 }); assert.equal(page.page?.sourceTotal, 1);
    writeIngestNotebook(root, job.runId, { schemaVersion: 1, runId: job.runId, sourceHash: "source_hash", sourceLabel: file,
      expectedChunks: 1, passes: [{ id: "p1", contentHash: "pass1", mode: "sequential", chunkNumbers: [1], totalChunks: 1, coverageDone: true,
        createdAt: new Date().toISOString(), notedAt: new Date().toISOString(), observations: [{ kind: "procedure", statement: "known procedure", sourceRefs: ["one"] }],
        relations: [], capabilityCandidates: [], unresolved: [], auditPassed: true }], capabilityFamilies: [], finalizedAt: new Date().toISOString(), synthesis: "source meaning" });
    recordRunSourceMap({ root, runId: job.runId, sourceHash: "source_hash", sourceLabel: file, sourceMap: {
      evidence: [{ id: "one", section: "one", excerpt: "first grounded source" }, { id: "two", section: "two", excerpt: "second grounded source" }], edges: [] } });
    const group = { id: "group", key: "group", title: "source contracts", sourceIds: [job.sources[0].id], domainFacets: [],
      status: "ready" as const, proposalIds: [], unresolved: [], updatedAt: new Date().toISOString() };
    job.groups.push(group);
    const slices = groundedGroupSlices(root, job, group);
    const decision: PartitionDecision = { action: "split", groups: slices.map(slice => ({ title: slice.section, contract: slice.section, sliceIds: [slice.id], domainFacets: [] })),
      deferred: [], requestedSliceIds: [], relationships: [{ from: slices[0].id, to: slices[1].id, statement: "preserved unresolved cross-slice relationship" }], rationale: "independent contracts" };
    validateNoLostCoverage(slices, decision);
    assert.throws(() => validateNoLostCoverage(slices, { ...decision, groups: decision.groups.slice(0, 1) }), /lose source coverage/);
    assert.throws(() => validateNoLostCoverage(slices, { ...decision, requestedSliceIds: ["unknown"] }), /unknown source slice/);
    const provider: Provider = { name: "offline-partition-fixture", capabilities: () => ({ contextWindow: 32000, maxOutputTokens: 8000, nativeTools: false, vision: false, streaming: false }),
      estimateTokens: value => Math.ceil(value.length / 4), chat: async () => ({ text: JSON.stringify(decision), toolCalls: [], usage: { prompt: 0, completion: 0 } }) };
    await partitionIngestGroup(root, job, group, provider);
    assert.equal(job.groups[0].status, "partitioned");
    assert.equal(job.groups.length, 3);
    assert.equal(new Set(job.groups.slice(1).flatMap(item => item.sliceRefs!.map(slice => slice.id))).size, slices.length);
    assert.equal(loadIngestJob(root, job.id)?.groups.length, 3);
    assert.ok(job.groups[1].crossGroupRelations?.length);
    const stale = { ...job.groups[1], sliceRefs: [{ ...job.groups[1].sliceRefs![0], hash: "stale" }] };
    assert.throws(() => groundedGroupSlices(root, job, stale), /changed or disappeared/);
    console.log("Ingest scale offline assertions passed (no providers, extraction, embeddings or applications executed).");
  } finally {
    const resolved = path.resolve(root);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith("clasp-ingest-scale-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

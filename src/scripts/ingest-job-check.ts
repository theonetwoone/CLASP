import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";
import {
  createIngestJob,
  ingestJobReceipt,
  isMemorySectionCapsuleIngestRun,
  loadIngestJob,
  parseCapsuleIngestRequest,
  saveIngestJob,
  compactIngestJobReceipt,
  setIngestJobControl,
} from "../core/memory/ingest-job";
import { finalizeIngestNotebook, noteIngestPass, readIngestNotebook, recordIngestPass } from "../core/memory/ingest-notebook";
import { recordRunSourceMap, resolveCurrentRunSourceHandle } from "../core/memory/source-map-ledger";
import { applyCapsuleBandChanges, cancelMistakenChatCapsuleIngest, persistCanonicalSource, semanticSections } from "../core/tools/ingest";
import { createDefaultCapabilityCatalog } from "../core/kernel/capabilities";
import { parseDeepSeekToolCall } from "../core/providers/deepseek";
import { CheckpointStore } from "../core/tools/checkpoints";
import { MEMORY_SECTION_INGEST_CANCEL_REFUSAL } from "../core/agent/ingest-intent";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ingest-check-"));
try {
  // Parse the generated browser extraction JavaScript, without launching a
  // browser or executing extraction against any page.
  const browserModule = fs.readFileSync(path.join(__dirname, "../main/browse-page.js"), "utf8");
  const marker = browserModule.indexOf('const candidates = Array.from(document.querySelectorAll("main,article,[role=main]"))');
  assert.ok(marker > 0, "canonical extraction block must exist");
  const delimiter = String.fromCharCode(96);
  const literal = browserModule.slice(browserModule.lastIndexOf(delimiter, marker), browserModule.indexOf(delimiter, marker) + 1);
  assert.ok(!literal.includes("${"), "static syntax check must not execute interpolated expressions");
  const extractionSource = vm.runInNewContext(literal, Object.create(null), { timeout: 100 });
  new vm.Script(extractionSource);
  const urls = Array.from({ length: 50 }, (_, index) => `https://docs.example.test/page-${index + 1}`);
  const request = parseCapsuleIngestRequest(urls.join("\n"), "reconstruct the documentation");
  const job = createIngestJob("run_50", request);
  assert.equal(job.sources.length, 50, "all 50 supplied sources must enter one job");
  saveIngestJob(root, job);
  assert.equal(loadIngestJob(root, job.id)?.sources.length, 50, "durable queue must not evict records");
  assert.equal(compactIngestJobReceipt(job).totals.all, 50);
  assert.ok(compactIngestJobReceipt(job).sources.length < 50, "model receipt must not replay the full source list");
  assert.throws(() => setIngestJobControl(root, job.id, "invalid" as "pause"), /invalid ingest job control/);

  const topic = parseCapsuleIngestRequest("advanced accessible data visualization", "build reusable knowledge");
  assert.equal(topic.suppliedUrls.length, 0);
  assert.deepEqual(topic.discoveryTopics, ["advanced accessible data visualization"]);

  for (let index = 0; index < 50; index += 1) {
    recordRunSourceMap({ root, runId: "run_50", sourceHash: `hash_${index}`, sourceLabel: `source ${index}`, sourceMap: { evidence: [{ id: `E${index}`, section: "body", excerpt: `fact ${index}` }], edges: [] } });
  }
  assert.equal(resolveCurrentRunSourceHandle(root, "run_50", "hash_0")?.sourceMap.evidence[0].excerpt, "fact 0", "old source map must remain after 50 writes");

  const longText = `# Long source\n\n${"semantic body with durable detail. ".repeat(2_100)}\n\n## Code\n\n\`\`\`js\nconst value = 1;\n\`\`\``;
  const canonical = persistCanonicalSource(root, job, job.sources[0].id, urls[0], "Long source", longText, "direct");
  assert.ok(fs.statSync(canonical.contentPath).size > 60_000, "60K+ canonical body must remain complete on disk");
  assert.equal(fs.readFileSync(canonical.contentPath, "utf8"), longText);
  assert.ok(semanticSections(longText).some((section) => section.kind === "code"), "semantic inventory retains code");
  assert.ok(semanticSections("~~~\nif (true) {\n  preserveIndent();\n}\n~~~")[0].text.includes("  preserveIndent();"));

  const sourceHash = "partial-source";
  const recorded = recordIngestPass({ root, runId: "partial", sourceHash, sourceLabel: "partial", contentHash: "pack-1", content: "### CHUNK 1 / 1\nGrounded body", mode: "sequential", totalChunks: 1, coverageDone: true });
  noteIngestPass({ root, runId: "partial", sourceHash, passId: recorded.pass.id, observations: [{ kind: "concept", statement: "grounded partial survives", sourceRefs: ["E1"] }], relations: [{ from: "A", to: "B", relation: "complements", statement: "A complements B" }], unresolved: ["audit needs one boundary repair"], synthesis: "grounded partial source model", cumulativeSynthesis: "grounded partial source model" });
  const partial = readIngestNotebook(root, "partial", sourceHash);
  assert.equal(partial?.passes[0].unresolved[0], "audit needs one boundary repair", "audit gaps must not discard partial observations");
  assert.throws(() => finalizeIngestNotebook({ root, runId: "partial", sourceHash, synthesis: partial?.workingSynthesis }), /unresolved semantic audit/);
  noteIngestPass({ root, runId: "partial", sourceHash, passId: recorded.pass.id,
    observations: partial!.passes[0].observations, relations: partial!.passes[0].relations,
    unresolved: [], auditPassed: true, synthesis: "repaired boundary", cumulativeSynthesis: "grounded complete source model with repaired boundary" });
  const finalized = finalizeIngestNotebook({ root, runId: "partial", sourceHash, synthesis: partial?.workingSynthesis, capabilityFamilies: [] });
  assert.ok(finalized.finalizedAt, "complete coverage auto-finalization primitive must succeed");
  assert.equal(finalized.expectedChunks, 1, "coverage inventory must never use expectedChunks:0");
  const unknown = recordIngestPass({ root, runId: "unknown-coverage", sourceHash: "unknown", sourceLabel: "unknown", contentHash: "unknown-pack", content: "source", coverageDone: true, totalChunks: 0 });
  noteIngestPass({ root, runId: "unknown-coverage", sourceHash: "unknown", passId: unknown.pass.id, observations: [{ kind: "concept", statement: "source", sourceRefs: [] }], synthesis: "source" });
  assert.throws(() => finalizeIngestNotebook({ root, runId: "unknown-coverage", sourceHash: "unknown", synthesis: "source" }), /complete source coverage/);
  const malformed = parseDeepSeekToolCall("call_broken", "memory_propose", '{"kept":[{broken');
  assert.ok(malformed.argumentError);
  assert.equal(malformed.argumentError?.raw, '{"kept":[{broken');
  assert.equal(malformed.id, "call_broken");

  job.sources[0].state = "finalized";
  saveIngestJob(root, job);
  setIngestJobControl(root, job.id, "pause");
  const resumed = setIngestJobControl(root, job.id, "resume");
  assert.equal(resumed.sources[0].state, "finalized", "resume must not reacquire finalized source hashes");
  assert.equal(ingestJobReceipt(resumed).totals.finalized, 1);

  const before = { kind: "skill" as const, title: "Patch", trigger: "cue", essence: "grasp", procedure: "old B2", experience: "B3", evidence: "E", bandEdges: [{ from: "B1" as const, to: "B2" as const, relation: "executes" as const, statement: "edge" }] };
  const after = applyCapsuleBandChanges(before, { B2: "repaired B2" });
  assert.equal(after.procedure, "repaired B2");
  assert.equal(after.trigger, before.trigger);
  assert.equal(after.essence, before.essence);
  assert.equal(after.experience, before.experience);
  assert.deepEqual(after.bandEdges, before.bandEdges, "B2 repair must retain unrelated edges byte-for-byte");
  const typedBefore = { ...before, b2: { shape: "procedure", body: "stale typed B2" } };
  assert.equal(applyCapsuleBandChanges(typedBefore, { B2: "new complete B2" }).b2, undefined, "repaired B2 cannot retain contradictory stale structured B2");

  const ingestCapability = createDefaultCapabilityCatalog().get("capsule-ingest");
  assert.deepEqual(ingestCapability?.tools, ["capsule_ingest", "capsule_ingest_status", "capsule_ingest_cancel", "capsule_repair", "evidence_open"]);
  assert.ok(!ingestCapability?.tools.includes("memory_propose"), "legacy choreography must not be model-visible");
  assert.ok(!ingestCapability?.tools.includes("browse_page"), "browser routing stays inside the compound job");

  const chatJob = createIngestJob("run_chat_cancel", parseCapsuleIngestRequest("https://docs.example.test/cancel", "reconstruct"));
  saveIngestJob(root, chatJob);
  const chatCancel = cancelMistakenChatCapsuleIngest({
    root,
    runId: "run_chat_cancel",
    approval: async () => "allow",
    checkpoints: new CheckpointStore(root),
  });
  assert.equal(chatCancel.ok, true, "chat ingest cancel must succeed");
  assert.equal(chatCancel.data?.isolationReleaseRequested, true);
  assert.equal(loadIngestJob(root, chatJob.id)?.status, "cancelled");

  const memoryJob = createIngestJob("ingest_ui_direct", parseCapsuleIngestRequest("https://docs.example.test/memory", "reconstruct"));
  saveIngestJob(root, memoryJob);
  assert.equal(isMemorySectionCapsuleIngestRun(memoryJob.runId), true);
  const memoryCancel = cancelMistakenChatCapsuleIngest({
    root,
    runId: memoryJob.runId,
    approval: async () => "allow",
    checkpoints: new CheckpointStore(root),
    directCapsuleIngest: true,
  }, { jobId: memoryJob.id });
  assert.equal(memoryCancel.ok, false, "Memory-section ingest cancel must fail visibly");
  assert.ok(String(memoryCancel.error || "").includes("Memory-section"), memoryCancel.error);
  assert.equal(loadIngestJob(root, memoryJob.id)?.status, "queued", "Memory-section job must remain host-owned");

  const foreignCancel = cancelMistakenChatCapsuleIngest({
    root,
    runId: "later_chat",
    approval: async () => "allow",
    checkpoints: new CheckpointStore(root),
  }, { jobId: memoryJob.id });
  assert.equal(foreignCancel.ok, false);
  assert.equal(foreignCancel.error, MEMORY_SECTION_INGEST_CANCEL_REFUSAL);

  process.stdout.write("compound ingest narrow assertions passed\n");
} finally {
  const resolved = path.resolve(root);
  if (resolved.startsWith(path.resolve(os.tmpdir())) && path.basename(resolved).startsWith("clasp-ingest-check-")) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

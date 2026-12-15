// Exercise ingestion intent, source retention and unresolved defect reports that contradict
// capsule verification claims.

import fs from "fs";
import os from "os";
import path from "path";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

export async function runCapsuleIngestIntegrityCheck(checkFn: CheckFn): Promise<void> {
  const { isIngestAsk } = await import("../core/agent/ingest-intent");
  const { prepareTextIngest } = await import("../core/media/text-ingest");
  const { resolveCorpusAddress } = await import("../core/media/corpus-address");
  const {
    assessCapsuleApprovalClaims,
    findCapsuleOriginRun,
    steerReportsDefect,
    verificationClaims,
  } = await import("../core/memory/claim-integrity");
  const { currentRunSourceHandles, recordRunSourceMap } = await import("../core/memory/source-map-ledger");
  const { bootSqlJs } = await import("../core/sqljs");
  const { CapsuleStore } = await import("../core/memory/store");
  const { Registry } = await import("../core/tools/registry");
  const { registerMemoryTools } = await import("../core/tools/memory");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { loadConfig } = await import("../core/config");

  // ------------------------------------------------------------------ (a) capsule-creation asks
  const ingestAsk =
    "make a high quality global capsule of this effect so the team can apply it in future work https://example.test/guides/liquid-glass";
  checkFn(
    "(a1) 'make a high quality global capsule of this source' is an ingest/capsule ask",
    isIngestAsk(ingestAsk) === true &&
      isIngestAsk("make a capsule of this article") === true &&
      isIngestAsk("save this as a global capsule") === true,
    `owner=${isIngestAsk(ingestAsk)}`,
  );
  checkFn(
    "(a2) capsule questions and edits to an existing capsule stay out of the ingest route",
    isIngestAsk("how do I make a capsule?") === false &&
      isIngestAsk("make the capsule better") === false &&
      isIngestAsk("update the capsule from this URL") === false &&
      isIngestAsk("make a summary of the capsule") === false &&
      isIngestAsk("build a capsule wardrobe page") === false &&
      isIngestAsk("make a capsule hotel booking website") === false,
    "",
  );
  checkFn(
    "(a4) changing the subject of a capsule cannot suppress the request",
    ["CSS button", "UI component", "game plugin", "website repair", "how to fix broken layouts"].every(topic =>
      isIngestAsk("make a high quality global capsule of this " + topic)) &&
      isIngestAsk("Could you turn this into a project capsule?") &&
      isIngestAsk("save https://example.test/website as a global capsule") &&
      isIngestAsk('turn "example tutorial.pdf" into a capsule') &&
      isIngestAsk("capsule tutorial.pdf") &&
      !isIngestAsk("create a capsule-shaped button") &&
      !isIngestAsk("write a summary about capsules") &&
      !isIngestAsk("make a page with a capsule of text") &&
      !isIngestAsk("make a site about https://example.test/capsule") &&
      !isIngestAsk("write this to notes.md: 'make a capsule of this effect'"),
  );
  const { resolvedCapsuleIngestAsk } = await import("../core/agent/intent-clarify");
  checkFn(
    "(a3) an explicit capsule-creation ask isolates even without a routing-model receipt; quoted briefs stay out",
    resolvedCapsuleIngestAsk({ usedModel: true, kind: "ingest", needsFollowUp: false, task: ingestAsk }) === true &&
      resolvedCapsuleIngestAsk({ usedModel: false, kind: "ingest", needsFollowUp: false, task: ingestAsk }) === true &&
      resolvedCapsuleIngestAsk({ usedModel: true, kind: "ingest", needsFollowUp: false, task: 'write this text into notes.md: "make a high quality global capsule of this effect"' }) === false,
    "",
  );

  // ------------------------------------------------------------------ (b) text retention
  const ingestRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-capsule-ingest-"));
  try {
    const sourceText = `# Liquid Glass\n\n${"The displacement map bends the backdrop at the bezel. ".repeat(40)}\n`;
    const prepared = prepareTextIngest(sourceText, "https://example.test/liquid-glass", {
      projectRoot: ingestRoot,
      budgetChars: 4_000,
    });
    const textFile = path.join(ingestRoot, ".clasp", "ingest-corpus", `${prepared.corpusHash}.txt`);
    const range = resolveCorpusAddress(ingestRoot, {
      corpusHash: prepared.corpusHash,
      chars: { start: 0, end: 60 },
    });
    checkFn(
      "(b1) text/URL ingest retains the full .txt beside the chunk index and serves #chars",
      fs.existsSync(textFile) &&
        fs.readFileSync(textFile, "utf8") === sourceText &&
        range.ok === true &&
        range.output.includes(sourceText.slice(0, 60)),
      `textFile=${fs.existsSync(textFile)} rangeOk=${range.ok} ${range.error || ""}`.slice(0, 260),
    );
  } finally {
    fs.rmSync(ingestRoot, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------ (c) memory_write auto source-link
  await bootSqlJs();
  const memRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-capsule-link-"));
  try {
    const runId = "run_capsule_link_probe";
    const sourceHash = "b".repeat(64);
    recordRunSourceMap({
      root: memRoot,
      runId,
      sourceHash,
      sourceLabel: "https://example.test/liquid-glass",
      sourceMap: {
        evidence: [{
          id: "S1",
          section: "Bezel",
          excerpt: "The bezel height profile bends rays toward the normal; the displacement map stores the offset in R and G.",
        }],
        edges: [],
      },
    });
    checkFn(
      "(c1) current-run source handles are listed and project history is not needed",
      currentRunSourceHandles(memRoot, runId).length === 1 &&
        currentRunSourceHandles(memRoot, runId)[0]?.sourceHash === sourceHash,
      JSON.stringify(currentRunSourceHandles(memRoot, runId).map((h) => h.sourceHash.slice(0, 8))),
    );

    const store = new CapsuleStore(memRoot, { file: path.join(memRoot, "memory.json") });
    const registry = new Registry();
    registerMemoryTools(registry, store);
    const ctx = {
      root: memRoot,
      runId,
      approval: async () => "allow" as const,
      checkpoints: new CheckpointStore(memRoot),
    };
    const write = await registry.dispatch("memory_write", {
      kind: "skill",
      title: "Liquid glass refraction via SVG displacement",
      trigger: "When a web UI brief asks for real refractive glass rather than frosted blur.",
      essence: "A displacement map sampled as a backdrop filter bends the scene at the bezel.",
      procedure: "1. Compute the bezel profile.\n2. Encode displacement in R/G.\n3. Apply the SVG filter as backdrop-filter.",
      evidence: "Liquid glass source article: https://example.test/liquid-glass",
      sourceLabel: "https://example.test/liquid-glass",
    }, ctx);
    const stored = write.ok ? store.get(String(write.data?.id || "")) : undefined;
    const writeProbe = async (label: string, extra: Record<string, string>) => {
      const probe = await registry.dispatch("memory_write", {
        kind: "skill", title: label,
        trigger: "When a reader needs to distinguish observed and inferred behavior.",
        essence: "Isolate the relevant input before asserting that behavior followed from it.",
        procedure: "1. Change one input while preserving the other conditions.\n2. Compare the output before and after the change.",
        evidence: "Controlled comparison notes", ...extra,
      }, ctx);
      return { result: probe, entry: probe.ok ? store.get(String(probe.data?.id || "")) : undefined };
    };
    const wrong = await writeProbe("Different source", { sourceHash: "c".repeat(64) });
    const labelMismatch = await writeProbe("Another book", { sourceLabel: "https://example.test/other" });
    const short = await writeProbe("Prefix", { sourceHash: "ingest://" + sourceHash.slice(0, 16) });
    checkFn("(c3) mismatched explicit provenance never borrows the only retained source",
      !!wrong.entry && wrong.entry.sourceHash !== sourceHash &&
      /NOT RUN/.test(wrong.result.output) && !!labelMismatch.entry && !labelMismatch.entry.sourceHash &&
      /NOT RUN/.test(labelMismatch.result.output) && short.entry?.sourceHash === sourceHash,
      JSON.stringify([wrong, labelMismatch, short].map(p => [p.result.ok, p.result.error, p.entry?.sourceHash, p.result.output.slice(0,90)])));
    recordRunSourceMap({
      root: memRoot, runId, sourceHash: sourceHash.slice(0, 16) + "d".repeat(48),
      sourceLabel: "https://example.test/second",
      sourceMap: { evidence: [{ id: "S2", section: "Evidence", excerpt: "Measure the current state again." }], edges: [] },
    });
    const ambiguous = await writeProbe("Ambiguous prefix", { evidence: "ingest://" + sourceHash.slice(0, 16) });
    checkFn("(c4) a shared prefix cannot resolve to either source",
      !!ambiguous.entry && !ambiguous.entry.sourceHash && /NOT RUN/.test(ambiguous.result.output),
      ambiguous.result.error || ambiguous.result.output.slice(0,160));
    checkFn(
      "(c2) a capsule written after ingest auto-links sourceHash, declares identity and runs multi-depth",
      write.ok === true &&
        !!stored &&
        stored.sourceHash === sourceHash &&
        /\bowns capability:/i.test(String(stored.sliceIdentity || "")) &&
        /source auto-linked to this run's ingest/i.test(String(write.output || "")) &&
        !/multi-depth \(opt-in\): NOT RUN/i.test(String(write.output || "")),
      `ok=${write.ok} id=${write.data?.id} sourceHash=${stored?.sourceHash?.slice(0, 8)} identity=${String(stored?.sliceIdentity || "").slice(0, 90)} | ${String(write.error || write.output || "").slice(0, 220)}`,
    );
const candidate = await writeProbe("Correction tracking", { exemplars: "Verified render in the test window." });
    const id = candidate.entry?.id || "";
    const origin = candidate.entry?.claimOrigins?.[0];
    checkFn("(c5) a direct pending write identifies a claim without presenting it as proof",
      !!id && origin?.runId === runId && candidate.result.output.includes("pending claim only"),
      candidate.result.error || candidate.result.output.slice(0,200));
    const steers = path.join(memRoot, ".clasp", "runs", runId, "steers.json");
    fs.mkdirSync(path.dirname(steers), { recursive: true });
    fs.writeFileSync(steers, JSON.stringify([{ text: "The effect does not render.", at: Number(origin?.at || 0) + 1 }]));
    const edited = await registry.dispatch("memory_update", { id, title: "Independent check", evidence: "Source document" }, ctx);
    const reloaded = new CapsuleStore(memRoot, { file: path.join(memRoot, "memory.json") });
    const again = reloaded.get(id);
    const receipt = { schemaVersion: 1 as const, assessedAt: new Date().toISOString(), rounds: 1, detail: "fixture" };
    checkFn("(c6) a metadata edit, unrelated field, status touch and reload preserve the original claim conflict",
      edited.ok && edited.data?.approvalBlocked === true && !!again && again.claimOrigins?.[0]?.at === origin?.at &&
      reloaded.setStatus(id, "pending") && !reloaded.setStatus(id, "approved", receipt) &&
      !reloaded.get(id)?.reconstructionReceipt && reloaded.get(id)?.status === "pending",
      edited.output);
    reloaded.close();
    const corrected = await registry.dispatch("memory_update", { id, exemplars: "Not verified. Compare the output before asserting a change." }, ctx);
    const after = store.get(id);
    checkFn("(c7) exemplars can be corrected via the tool and a withdrawn claim clears only the conflict",
      corrected.ok && !!after && after.exemplars?.startsWith("Not verified.") === true &&
      assessCapsuleApprovalClaims(memRoot, after).ok && !store.setStatus(id, "approved") &&
      after.status === "pending" && !after.claimOrigins, corrected.output);
    const cleared = await registry.dispatch("memory_update", { id, exemplars: "" }, ctx);
    checkFn("(c8) empty exemplars clear the field and the prior revision must still be reconstructed",
      cleared.ok && !store.get(id)?.exemplars && store.setStatus(id, "approved", receipt), cleared.output);
    const pending = await registry.dispatch("memory_update", { id, exemplars: "Separate worked instance." }, ctx);
    const revision = store.get(String(pending.data?.id || ""));
    checkFn("(c9) approved examples remain unchanged until a separate pending revision is approved",
      pending.ok && !!revision && revision.id !== id && revision.revisionOf === id && revision.status === "pending" &&
      revision.exemplars === "Separate worked instance." && !revision.reconstructionReceipt &&
      store.get(id)?.status === "approved" && !store.get(id)?.exemplars, pending.output);
    store.close();
  } finally {
    fs.rmSync(memRoot, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------ (d) claim integrity
  const claimRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-capsule-claim-"));
  try {
    const runId = "run_claim_probe";
    const runDir = path.join(claimRoot, ".clasp", "runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const capsuleId = "cap_claim_probe";
    const createdAt = Date.parse("2026-12-14T18:01:45.000Z");
    const steerAt = Date.parse("2026-12-14T18:02:41.000Z");
    fs.writeFileSync(
      path.join(runDir, "steers.json"),
      JSON.stringify([{ text: "the simulated preview DOES NOT RENDER", at: new Date(steerAt).toISOString() }]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(runDir, "ledger.jsonl"),
      `${JSON.stringify({ kind: "evidence.recorded", sequence: 1, data: { tool: "memory_write", detail: `stored pending global capsule ${capsuleId}` } })}\n`,
      "utf8",
    );
    const otherDir = path.join(claimRoot, ".clasp", "runs", "run_a_reader");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "steers.json"), JSON.stringify([{ text: "wrong", at: steerAt }]));
    fs.writeFileSync(path.join(otherDir, "ledger.jsonl"), JSON.stringify({
      kind: "evidence.recorded", data: { tool: "memory_read", detail: capsuleId },
    }) + "\n" + JSON.stringify({
      kind: "evidence.recorded", data: { tool: "memory_write", detail: "stored pending global capsule " + capsuleId + "_other" },
    }));
    const stale = {
      id: capsuleId,
      createdAt,
      updatedAt: createdAt,
      evidence: "Example — https://example.test/liquid-glass; verified render of the reference page in this workspace (Chromium, 0 console errors).",
      exemplars: "Worked instance (verified in Chromium, 0 console errors): Rendered evidence: compressed inverted stripe ring at the lens rim.",
    };
    checkFn(
      "(d1) a defect report and the capsule's verification claims are both recognised",
      steerReportsDefect("the simulated preview DOES NOT RENDER") === true &&
        steerReportsDefect("looks fine now") === false &&
        verificationClaims(stale.evidence).length > 0 &&
        verificationClaims(stale.exemplars).length > 0,
      JSON.stringify({ claims: verificationClaims(`${stale.evidence}\n${stale.exemplars}`).slice(0, 2) }),
    );
    checkFn(
      "(d2) the run that wrote the capsule is found from its ledger (stale capsules are still caught)",
      findCapsuleOriginRun(claimRoot, capsuleId) === runId,
      String(findCapsuleOriginRun(claimRoot, capsuleId)),
    );
    const blocked = assessCapsuleApprovalClaims(claimRoot, stale);
    checkFn(
      "(d3) approval is blocked when a later user defect steer contradicts an un-updated verification claim",
      blocked.ok === false &&
        /contradicted/i.test(String(blocked.error || "")) &&
        /DOES NOT RENDER/.test(String(blocked.error || "")) &&
        (blocked.qualityIssues || []).some((issue) => /claim_conflicts_with_user_steer/.test(issue)),
      `ok=${blocked.ok} error=${String(blocked.error || "").slice(0, 200)}`,
    );
    checkFn(
      "(d4) a timestamp-only update cannot clear a claim conflict, withdrawing it can",
      assessCapsuleApprovalClaims(claimRoot, { ...stale, updatedAt: steerAt + 1_000 }).ok === false &&
        assessCapsuleApprovalClaims(claimRoot, { ...stale, evidence: "source article", exemplars: "procedure only" }).ok === true,
      "",
    );
const other = { ...stale, evidence: "Source title", exemplars: "" };
    checkFn("(d5) a surviving positive assertion in the served prose is still reviewable",
      !assessCapsuleApprovalClaims(claimRoot, { ...other, procedure: "Verified render in the test window." }).ok &&
      !assessCapsuleApprovalClaims(claimRoot, { ...other, experience: "Confirmed working." }).ok &&
      !assessCapsuleApprovalClaims(claimRoot, { ...other, essence: "The effect is visible." }).ok &&
      assessCapsuleApprovalClaims(claimRoot, { ...other, experience: "Not yet verified. Run an independent check." }).ok);
    const { reconstructionBypass } = await import("../core/memory/quality");
    const { makeReconstructionReceipt } = await import("../core/memory/reconstruction-receipt");
    const proof = (status: "supported" | "unverified" | "deficient", executed: boolean) => makeReconstructionReceipt({
      rounds: 1, detail: "fixture", sourceBasis: "retained-source",
      demonstrations: [{ probe: { id: "p", kind: "application", claimedCapability: "observable change",
        instruction: "Apply the method.", sourceSliceIds: ["s1"], executionRequired: true, executionReason: "observable" },
        receiverFingerprint: "a", judgeFingerprint: "b", sharedRuntime: false, sourceSlices: [{ id: "s1", hash: "abc" }],
        observedResult: "fixture", status, execution: executed ? "executed" : "not-executed",
        executionLaneAuthorized: executed, artifacts: executed ? ["sample"] : [],
        deficiencies: [], demonstratedLimitations: [], successfulBehaviors: [], rationale: "fixture" }],
    });
    checkFn("(d6) unverified, missing execution and deficient demonstrations cannot soften structural errors",
      !reconstructionBypass(proof("unverified", false)).softens &&
      !reconstructionBypass(proof("supported", false)).softens &&
      !reconstructionBypass(proof("deficient", true)).softens &&
      reconstructionBypass(proof("supported", true)).softens);
  } finally {
    fs.rmSync(claimRoot, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------ (e) wiring
  const rootSrc = path.resolve(__dirname, "..", "..");
  const engineSrc = fs.readFileSync(path.join(rootSrc, "src/main/engine-session.ts"), "utf8");
  const loopSrc = fs.readFileSync(path.join(rootSrc, "src/core/agent/loop.ts"), "utf8");
  const ingestIntentSrc = fs.readFileSync(path.join(rootSrc, "src/core/agent/ingest-intent.ts"), "utf8");
  checkFn(
    "(e1) approval calls the claim guard before probing; steer injection tells the model not to tune/claim its way to approval",
    engineSrc.includes("assessCapsuleApprovalClaims") &&
      engineSrc.includes("claimConflict") &&
      loopSrc.includes("steerReportsDefect") &&
      loopSrc.includes("DEFECT REPORT — DO NOT TUNE OR TALK IT INTO APPROVAL") &&
      loopSrc.includes("correct it with memory_update") &&
      ingestIntentSrc.includes("make a high quality global capsule of this effect"),
    "",
  );
}

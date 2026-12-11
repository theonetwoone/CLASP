/**
 * Phase 8 — INGEST COMPLETENESS.
 *
 * WHY THIS EXISTS
 *
 * The ingest lane decides "done" from a receipt: `planChunkPhasePass` reports `complete` once every
 * chunk position 1..N has an entry. An entry is a record that work happened — it is NOT the retained
 * text. A corpus that lost a chunk (truncated write, partially evicted store, a deleted row) still
 * reads `complete`, and every reader trusting the boolean reports a source as done that can no longer
 * be reopened. Phase 8's target: the acceptance reads `ingest://<corpusHash>#chunk=<n>` ADDRESSES.
 *
 * WHAT THIS ASSERTS (8a)
 *
 *   (a) a corpus whose every chunk address opens audits `complete`, and its pass is written `complete`;
 *   (b) deleting ONE chunk's retained text — one address out of N — makes the audit report that exact
 *       position missing AND the pass `needs-repair`, naming it. This is the plan's own acceptance:
 *       "deleting one evidence row must fail the ingest check";
 *   (c) an ABSENT corpus is not "complete": nothing to open means nothing to accept;
 *   (d) the two halves stay apart — a position the receipt never recorded is reported as
 *       "never recorded", not as lost text;
 *   (e) `totalChunks: 0` is not complete (a boolean that is true by accident is the defect).
 */

import fs from "fs";
import os from "os";
import path from "path";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

export async function runIngestCompletenessCheck(checkFn: CheckFn): Promise<void> {
  const { auditIngestAddresses } = await import("../core/memory/ingest-address-audit");
  const { writeCorpus, corpusDir } = await import("../core/media/pdf");

  const roots: string[] = [];
  const makeRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-8a-"));
    roots.push(root);
    return root;
  };

  const corpusHash = "a".repeat(64);
  /**
   * MEASURED while writing this fixture: `chunks[].index` is **0-based** — the resolver looks up
   * `item.index === address.chunk - 1` (`corpus-address.ts:211`), so a corpus numbered 1..N serves
   * `#chunk=2..N` and reports chunk 1 missing. The fixture numbers from 0, which is what
   * `hybridStructureChunks` produces.
   */
  const chunk = (index0: number, total: number, text: string) => ({
    index: index0,
    total,
    headingPath: ["Tide desk"],
    headingLevels: [1],
    text,
    start: index0 * 100,
    end: (index0 + 1) * 100,
    markedText: `# Tide desk\n${text}`,
  });
  const threeChunks = () => [
    chunk(0, 3, "the tide chart legend"),
    chunk(1, 3, "the narrow-width rule"),
    chunk(2, 3, "the palette decision"),
  ];

  try {
    // ── (a) every address opens ─────────────────────────────────────────────────────────────────
    const healthyRoot = makeRoot();
    writeCorpus(healthyRoot, {
      version: 1,
      corpusHash,
      sourcePath: "tide.pdf",
      pages: 3,
      chars: 300,
      chunkCount: 3,
      chunks: threeChunks(),
      at: Date.now(),
    });
    const healthy = auditIngestAddresses({
      projectRoot: healthyRoot,
      corpusHash,
      totalChunks: 3,
      receiptChunks: [1, 2, 3],
    });
    checkFn(
      "8a: a corpus whose every chunk address opens audits complete",
      healthy.complete && healthy.present.length === 3 && healthy.missing.length === 0 && healthy.totalChunks === 3,
      JSON.stringify({ complete: healthy.complete, present: healthy.present, missing: healthy.missing, summary: healthy.summary }),
    );

    // ── (b) ONE lost address fails the audit — the plan's own acceptance ────────────────────────
    const lossyRoot = makeRoot();
    writeCorpus(lossyRoot, {
      version: 1,
      corpusHash,
      sourcePath: "tide.pdf",
      pages: 3,
      chars: 300,
      chunkCount: 3,
      chunks: threeChunks(),
      at: Date.now(),
    });
    // Deleting one ROW, not the corpus: the file stays, its chunk 2 goes.
    const corpusFile = path.join(corpusDir(lossyRoot), `${corpusHash.slice(0, 16)}.json`);
    const stored = JSON.parse(fs.readFileSync(corpusFile, "utf8")) as { chunks: Array<{ index: number }> };
    stored.chunks = stored.chunks.filter((item) => item.index !== 1); // serves #chunk=2
    fs.writeFileSync(corpusFile, JSON.stringify(stored), "utf8");
    const lossy = auditIngestAddresses({
      projectRoot: lossyRoot,
      corpusHash,
      totalChunks: 3,
      receiptChunks: [1, 2, 3],
    });
    checkFn(
      "8a: deleting ONE chunk's retained text fails the audit, and the missing position is NAMED",
      !lossy.complete &&
        lossy.missing.length === 1 &&
        lossy.missing[0]?.chunk === 2 &&
        lossy.present.join(",") === "1,3" &&
        /do NOT reopen/.test(lossy.summary),
      JSON.stringify({ complete: lossy.complete, missing: lossy.missing, present: lossy.present, summary: lossy.summary.slice(0, 200) }),
    );

    // ── (c) absent corpus / zero chunks are not "complete" ──────────────────────────────────────
    const emptyRoot = makeRoot();
    const absent = auditIngestAddresses({ projectRoot: emptyRoot, corpusHash, totalChunks: 3, receiptChunks: [1, 2, 3] });
    const zero = auditIngestAddresses({ projectRoot: healthyRoot, corpusHash, totalChunks: 0, receiptChunks: [] });
    checkFn(
      "8a: nothing to open is not 'complete' — an absent corpus and zero chunks both fail",
      !absent.complete && absent.missing.length === 3 && !zero.complete && zero.totalChunks === 0,
      JSON.stringify({ absentMissing: absent.missing.length, absentComplete: absent.complete, zeroComplete: zero.complete }),
    );

    // ── (d) "never recorded" is a different fact from "text unreachable" ────────────────────────
    const partial = auditIngestAddresses({
      projectRoot: healthyRoot,
      corpusHash,
      totalChunks: 3,
      receiptChunks: [1, 3],
    });
    checkFn(
      "8a: a position the receipt never recorded is reported as unrecorded, not as lost text",
      !partial.complete &&
        partial.missing.length === 1 &&
        partial.missing[0]?.chunk === 2 &&
        /records no work/.test(String(partial.missing[0]?.reason)) &&
        // The two halves are reported separately, and this fixture has exactly one of each kind of
        // absence: chunk 2 was never recorded (0 lost text, 1 unrecorded).
        /0 retained text unreachable, 1 never recorded/.test(partial.summary),
      JSON.stringify({ missing: partial.missing, summary: partial.summary.slice(0, 220) }),
    );

    // ── (e) the PASS is written needs-repair when an address is gone (the wiring) ───────────────
    //
    // The dangerous case is a receipt that ALREADY holds every position: a healthy pass records all
    // three chunks, then the corpus loses one chunk's text. The receipt still says complete, and the
    // next pass keeps the unrevisited position — so positions alone would keep saying complete while
    // the text is gone. That is what the audit must catch.
    const { recordChunkPhasePass } = await import("../core/tools/ingest");
    const passRoot = makeRoot();
    writeCorpus(passRoot, {
      version: 1,
      corpusHash,
      sourcePath: "tide.pdf",
      pages: 3,
      chars: 300,
      chunkCount: 3,
      chunks: threeChunks(),
      at: Date.now(),
    });
    // MEASURED: the brief's own shape is `### CHUNK n / total` (`chunkPassEntries`, three hashes).
    const chunkBlocks = [1, 2, 3]
      .map((index) => `### CHUNK ${index} / 3\nsource: ${corpusHash}\nthe tide chart section ${index}\n`)
      .join("\n");
    const healthyPass = recordChunkPhasePass({
      root: passRoot,
      runId: "run_8a",
      sourceId: corpusHash,
      content: chunkBlocks,
      corpusHash,
      totalChunks: 3,
    });
    // Now the retained text for #chunk=2 goes, while the receipt keeps its position.
    const passFile = path.join(corpusDir(passRoot), `${corpusHash.slice(0, 16)}.json`);
    const passStored = JSON.parse(fs.readFileSync(passFile, "utf8")) as { chunks: Array<{ index: number }> };
    passStored.chunks = passStored.chunks.filter((item) => item.index !== 1); // serves #chunk=2
    fs.writeFileSync(passFile, JSON.stringify(passStored), "utf8");
    const pass = recordChunkPhasePass({
      root: passRoot,
      runId: "run_8a",
      sourceId: corpusHash,
      content: chunkBlocks,
      corpusHash,
      totalChunks: 3,
    });
    checkFn(
      "8a: a receipt that still holds every POSITION is written needs-repair when one address is gone",
      healthyPass.receiptState === "complete" &&
        pass.addressAudit?.complete === false &&
        pass.addressAudit.missing.includes(2) &&
        pass.receiptState === "needs-repair" &&
        /do NOT reopen/.test(pass.summary),
      JSON.stringify({
        healthyState: healthyPass.receiptState,
        state: pass.receiptState,
        audit: pass.addressAudit,
        summary: pass.summary.slice(0, 220),
      }),
    );
    // ── (f) 8b — a file cut to the budget is NOT covered ────────────────────────────────────────
    //
    // `collectFolderFiles` slices a text file to fit `MAX_SOURCE_CHARS` (100k) and used to leave only
    // an inline marker inside a prompt the coverage arithmetic never reads — and when the budget ran
    // out it `break`ed, so every remaining candidate vanished: not ingested, not skipped, not counted.
    // A folder pass could therefore report itself complete while most of the folder was never looked
    // at. MEASURED here with 4 files of 40k chars against the 100k budget.
    const folderRoot = makeRoot();
    const folder = path.join(folderRoot, "corpus");
    fs.mkdirSync(folder, { recursive: true });
    const filler = "tide chart section paragraph ".repeat(1_600); // ≈40k chars per file
    for (const name of ["01.md", "02.md", "03.md", "04.md"]) {
      fs.writeFileSync(path.join(folder, name), `${name}\n${filler}\n`, "utf8");
    }
    const { collectFolderFiles } = await import("../core/tools/ingest");
    const walk = await collectFolderFiles(folder, { projectRoot: folderRoot });
    checkFn(
      "8b: a file cut to the text budget is REPORTED and is not counted as covered",
      walk.truncated.length >= 1 &&
        walk.truncated.every((item) => item.kept > 0 && item.kept < item.total) &&
        // A partial read is not handled, so the pass cannot claim it is done and the file is named.
        walk.cursor.done === false &&
        walk.notReachedCount >= 1 &&
        walk.truncated.some((item) => walk.notReached.includes(item.rel)),
      JSON.stringify({
        truncated: walk.truncated,
        done: walk.cursor.done,
        notReached: walk.notReached,
        notReachedCount: walk.notReachedCount,
        files: walk.fileCount,
      }),
    );
    checkFn(
      "8b: the budget-exhausted tail is NAMED (every remaining candidate), not dropped by a silent break",
      // 4 files, ~40k each, 100k budget: the third is cut and the fourth is never reached — both must
      // be visible, which is what makes "the folder was covered" checkable at all.
      walk.notReachedCount >= 2 && walk.notReached.includes("04.md"),
      JSON.stringify({ notReached: walk.notReached, notReachedCount: walk.notReachedCount, cursor: walk.cursor }),
    );
    // ── (h)-(j) 8c — the receipt carries the QUESTION and a GROUNDED answer ─────────────────────
    //
    // `request.goal` already persisted the ask, but a receipt is what a reader actually sees: without
    // it, a completed ingest reported findings and proposal ids with no statement of what they were
    // supposed to answer. And an answer is only an answer when it rests on something: `grounded`
    // requires a confirmed finding AND a source read to the end.
    const { createIngestJob, ingestJobReceipt } = await import("../core/memory/ingest-job");
    const request = {
      goal: "What does the tide-chart paper say about narrow-width legends?",
      suppliedUrls: ["https://example.test/tide"],
      suppliedPaths: [],
      attachmentRefs: [],
      discoveryTopics: [],
      memoryScope: "project" as const,
      networkPolicy: "existing" as const,
    };
    const groundedJob = createIngestJob("run_8c", request);
    groundedJob.status = "completed";
    groundedJob.phase = "done";
    groundedJob.sources[0].state = "finalized";
    groundedJob.sources[0].proposalIds = ["prop_tide_1"];
    groundedJob.confirmedFindings = ["a legend-free encoding keeps the axes readable below 480px"];
    const groundedReceipt = ingestJobReceipt(groundedJob);
    checkFn(
      "8c: a completed ingest receipt states the QUESTION it was asked",
      groundedReceipt.question === request.goal,
      JSON.stringify({ question: groundedReceipt.question }),
    );
    checkFn(
      "8c: and answers it with the findings AND the evidence they rest on, marked grounded",
      groundedReceipt.answer?.grounded === true &&
        groundedReceipt.answer.findings.includes("a legend-free encoding keeps the axes readable below 480px") &&
        groundedReceipt.answer.evidenceRefs.includes(groundedJob.sources[0].id) &&
        groundedReceipt.answer.evidenceRefs.includes("prop_tide_1") &&
        /fully-read source/.test(groundedReceipt.answer.note),
      JSON.stringify({ answer: groundedReceipt.answer }),
    );

    const emptyJob = createIngestJob("run_8c_empty", request);
    emptyJob.status = "completed";
    emptyJob.phase = "done";
    emptyJob.sources[0].state = "finalized";
    const emptyReceipt = ingestJobReceipt(emptyJob);
    checkFn(
      "8c: a completed job with NOTHING confirmed says so instead of returning an empty success",
      emptyReceipt.answer?.grounded === false &&
        emptyReceipt.answer.findings.length === 0 &&
        /unresolved, not empty/.test(emptyReceipt.answer.note),
      JSON.stringify({ answer: emptyReceipt.answer }),
    );

    const runningJob = createIngestJob("run_8c_running", request);
    runningJob.status = "running";
    runningJob.confirmedFindings = ["a finding in flight"];
    const runningReceipt = ingestJobReceipt(runningJob);
    checkFn(
      "8c: a job still RUNNING has no answer — an answer to unfinished work would be a claim",
      runningReceipt.answer === undefined && runningReceipt.question === request.goal,
      JSON.stringify({ hasAnswer: !!runningReceipt.answer, status: runningReceipt.status, question: runningReceipt.question }),
    );
    // ── (l) 8d — folder mode requires EVERY DOCUMENT's own done ─────────────────────────────────
    //
    // The document skip paths (PDF/EPUB cap, exhausted budget, extraction failure) pushed to `skipped`
    // and nothing else, so `cursor.done` — computed over READABLE TEXT candidates — could be true while
    // a document had never been opened: a folder pass reporting COMPLETE with a PDF unread.
    const docRoot = makeRoot();
    const docFolder = path.join(docRoot, "corpus");
    fs.mkdirSync(docFolder, { recursive: true });
    fs.writeFileSync(path.join(docFolder, "a.md"), "# notes\nthe tide chart legend is dropped at narrow widths\n", "utf8");
    // Not a PDF at all: whatever the extractor does with it, it cannot be read to the end.
    fs.writeFileSync(path.join(docFolder, "b.pdf"), "%PDF-1.4\nthis is not a real document\n%%EOF\n", "utf8");
    const docWalk = await collectFolderFiles(docFolder, { projectRoot: docRoot });
    checkFn(
      "8d: a document the walk could not read blocks the folder's own `done`, and is NAMED",
      docWalk.cursor.done === false &&
        docWalk.notReached.includes("b.pdf") &&
        docWalk.notReachedCount >= 1 &&
        // Both facts are kept: it was skipped AND it is counted as not reached.
        docWalk.skipped.some((entry) => entry.startsWith("b.pdf")),
      JSON.stringify({
        done: docWalk.cursor.done,
        notReached: docWalk.notReached,
        notReachedCount: docWalk.notReachedCount,
        skipped: docWalk.skipped,
        partialDocuments: docWalk.partialDocuments,
      }),
    );
    checkFn(
      "8d: a readable text file alone does not make the folder complete while a document is unread",
      // The text file WAS read (it is in `files`), and the folder still says not-done.
      docWalk.files.some((entry) => entry.rel === "a.md") &&
        docWalk.cursor.done === false &&
        docWalk.partialDocuments.length === 0,
      JSON.stringify({ files: docWalk.files.map((entry) => entry.rel), done: docWalk.cursor.done }),
    );
  } finally {
    for (const root of roots) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // A fixture directory that cannot be removed must not fail the group.
      }
    }
  }
}

// Per-chunk ingest receipts — mechanical checks.
//
// The `chunk` phase of the durable ingest receipt must let a resumed or repeated ingest
// answer "already processed" from recorded identity alone: the chunk's own address plus
// sha256 of its text. These checks drive the real chunked lane (`prepareTextIngest` +
// the lane's own `recordChunkPhasePass`), never a fixture of the receipt format, and they
// assert the fallbacks too: a corrupt entry, an unreadable file and an unaddressable pass
// must PROCESS and say so instead of skipping in silence.
//
// Reverting the hash comparison in dist/core/memory/ingest-phase-receipt.js
// (prototype/chunk-receipt-revert.cjs) must turn the relevant checks red.

/** ~14 lines of deterministic prose per section: long enough to own a chunk, short
 *  enough that the section is not split, and long enough that no paragraph line is
 *  mistaken for a heading. */
const FILLER = "The retained section text is deterministic so the chunk hash depends only on these characters, " +
  "and a rewrite in another section cannot change it. ";

function fixtureSection(index: number, token: string): string {
  const body = Array.from(
    { length: 9 },
    (_, line) => `${FILLER}Line ${line + 1} of section ${index} carries the marker ${token}.`,
  ).join("\n\n");
  return `### Section ${index} — ${token}\n\n${body}`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The injected check sink is typed inline and locally on purpose: this module must not
 *  import the smoke harness that runs it. */
export async function runChunkReceiptCheck(
  checkFn: (name: string, ok?: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const crypto = await import("crypto");
  const { spawnSync } = await import("child_process");
  const { prepareTextIngest } = await import("../core/media/text-ingest");
  const { readCorpus } = await import("../core/media/pdf");
  const { corpusSliceAddress } = await import("../core/media/corpus-address");
  const { recordChunkPhasePass, chunkPassEntries } = await import("../core/tools/ingest");
  const {
    readChunkPhaseReceipt,
    readIngestPhaseReceipt,
    nextFailedIngestPhase,
    ingestPhasePath,
  } = await import("../core/memory/ingest-phase-receipt");

  const sha256 = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");
  const chunkHeaders = (body: string): string[] =>
    [...String(body || "").matchAll(/###\s+CHUNK\s+\d+\s*\/\s*\d+/gi)].map((match) => match[0]);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-chunk-receipt-"));
  const runId = "run_chunk_receipt";
  const sourceId = "src_chunkreceipt1";
  const label = "fixture-source.md";
  const budgetChars = 20_000;
  const receiptFile = (id: string, run = runId): string => ingestPhasePath(root, run, id, "chunk");
  /** The chunked source lane, as the ingest tool calls it. */
  const pass = (text: string, projectRoot = root) =>
    prepareTextIngest(text, label, {
      projectRoot,
      budgetChars,
      chunkFrom: 0,
      coverageMode: "sequential",
    });
  const record = (
    brief: { briefBody: string; corpusHash: string; chunkCount: number },
    id: string,
    run = runId,
    projectRoot = root,
  ) =>
    recordChunkPhasePass({
      root: projectRoot,
      runId: run,
      sourceId: id,
      content: brief.briefBody,
      corpusHash: brief.corpusHash,
      totalChunks: brief.chunkCount,
    });

  try {
    // Same-length tokens: editing one keeps the chunk boundaries (and chunk numbers) of
    // every other section, so the edit case tests identity, not a re-chunk.
    const tokens = ["alpha-k1x", "bravo-k2x", "charlie-k3x", "delta-k4x", "echo-k5x"];
    const sourceText = tokens.map((token, index) => fixtureSection(index + 1, token)).join("\n\n");

    const brief1 = pass(sourceText);
    const corpus1 = readCorpus(root, brief1.corpusHash);
    const headers1 = chunkHeaders(brief1.briefBody);
    const report1 = record(brief1, sourceId);
    const receipt1 = readChunkPhaseReceipt(root, runId, sourceId);

    checkFn(
      "a chunked pass records one receipt entry per produced chunk",
      report1.priorReceipt === "absent" &&
        report1.found === headers1.length &&
        report1.recorded === headers1.length &&
        headers1.length >= 3 &&
        report1.skipped === 0 &&
        report1.processed === report1.recorded &&
        receipt1.state === "usable" &&
        receipt1.entries.length === report1.recorded &&
        report1.receiptEntries === report1.recorded &&
        report1.receiptState === (headers1.length === brief1.chunkCount ? "complete" : "prepared"),
      `found=${report1.found} recorded=${report1.recorded} skipped=${report1.skipped} processed=${report1.processed} ` +
        `prior=${report1.priorReceipt} entries=${receipt1.entries.length} corpusChunks=${brief1.chunkCount}`,
    );

    const mismatches: string[] = [];
    for (const entry of receipt1.entries) {
      const chunk = corpus1?.chunks[entry.chunk - 1];
      if (!chunk || chunk.index !== entry.chunk - 1) {
        mismatches.push(`#${entry.chunk}:missing-from-corpus`);
        continue;
      }
      if (entry.address !== corpusSliceAddress(corpus1!.corpusHash, entry.chunk)) mismatches.push(`#${entry.chunk}:address`);
      if (entry.inputHash !== sha256(chunk.text)) mismatches.push(`#${entry.chunk}:hash`);
      if (entry.chars.start !== chunk.start || entry.chars.end !== chunk.end) mismatches.push(`#${entry.chunk}:chars`);
      const heading = chunk.headingPath.length ? chunk.headingPath.join(" › ") : "";
      if ((entry.headingPath || []).join(" › ") !== heading) mismatches.push(`#${entry.chunk}:heading`);
    }
    checkFn(
      "every recorded entry matches its retained chunk: address, sha256, chars, heading",
      mismatches.length === 0 && receipt1.entries.length >= 3,
      mismatches.slice(0, 6).join(", ") ||
        `${receipt1.entries.length} entries · hash=sha256(chunk text) · addresses=ingest://<corpusHash>#chunk=<n>`,
    );

    // A real gap, so a re-stamp (if the skip path ever rewrote entries) is visible.
    await sleep(25);
    const brief2 = pass(sourceText);
    const report2 = record(brief2, sourceId);
    const receipt2 = readChunkPhaseReceipt(root, runId, sourceId);
    const n = receipt1.entries.length;

    checkFn(
      "a second ingest of the same source skips exactly those chunks and says so",
      report2.priorReceipt === "usable" &&
        report2.recorded === n &&
        report2.skipped === n &&
        report2.skippedEntries.length === n &&
        report2.processed === 0 &&
        new RegExp(`skipped as already processed ${n}\\b`).test(report2.summary) &&
        /processed 0\b/.test(report2.summary) &&
        receipt2.entries.length === n,
      report2.summary,
    );

    checkFn(
      "a skipped chunk is not recomputed — its recorded identity and processedAt are untouched",
      JSON.stringify(receipt2.entries) === JSON.stringify(receipt1.entries) &&
        report2.processed === 0 &&
        !!receipt1.entries[0]?.processedAt,
      `entries identical=${JSON.stringify(receipt2.entries) === JSON.stringify(receipt1.entries)} · ` +
        `processedAt=${receipt1.entries[0]?.processedAt}`,
    );

    checkFn(
      "recording chunks does not change the pack the lane produces",
      chunkHeaders(brief2.briefBody).join("|") === headers1.join("|") &&
        brief2.coverage.nextIndex === brief1.coverage.nextIndex &&
        brief2.coverage.selected.length === brief1.coverage.selected.length &&
        brief2.chunkCount === brief1.chunkCount,
      `pack ${brief2.coverage.selected.length} chunk(s) · nextIndex ${brief2.coverage.nextIndex} · total ${brief2.chunkCount}`,
    );

    // Every occurrence (heading and all nine body lines), because the receipt hashes the
    // chunk TEXT: changing only the heading would leave the text — and its hash — intact.
    const editedText = sourceText.split("charlie-k3x").join("charlie-k9z");
    const brief3 = pass(editedText);
    const corpus3 = readCorpus(root, brief3.corpusHash);
    const editedChunk = (corpus3?.chunks.find((chunk) => chunk.text.includes("charlie-k9z"))?.index ?? -1) + 1;
    const report3 = record(brief3, sourceId);
    checkFn(
      "editing one chunk's text processes exactly that chunk and keeps the others skipped",
      editedChunk > 0 &&
        brief3.corpusHash !== brief1.corpusHash &&
        report3.recorded === headers1.length &&
        report3.processed === 1 &&
        report3.skipped === report3.recorded - 1 &&
        report3.processedEntries[0]?.chunk === editedChunk,
      `${report3.summary} · editedChunk=#${editedChunk}`,
    );

    const receipt3 = readChunkPhaseReceipt(root, runId, sourceId);
    const beforeEdit = receipt2.entries.find((entry) => entry.chunk === editedChunk);
    const afterEdit = receipt3.entries.find((entry) => entry.chunk === editedChunk);
    checkFn(
      "a changed chunk is re-recorded at its new address with its new hash",
      !!beforeEdit &&
        !!afterEdit &&
        beforeEdit.inputHash !== afterEdit.inputHash &&
        afterEdit.address === corpusSliceAddress(corpus3!.corpusHash, editedChunk) &&
        afterEdit.address !== beforeEdit.address,
      `#${editedChunk}: ${beforeEdit?.address} → ${afterEdit?.address}`,
    );

    const originalAddresses = new Map(receipt1.entries.map((entry) => [entry.chunk, entry.address]));
    const untouched = receipt3.entries.filter((entry) => entry.chunk !== editedChunk);
    const drifted = untouched.filter((entry) => originalAddresses.get(entry.chunk) !== entry.address);
    const rescan = chunkPassEntries({ root, content: brief1.briefBody, corpusHash: brief1.corpusHash }).entries;
    const rescanDrift = rescan.filter((entry) => originalAddresses.get(entry.chunk) !== entry.address);
    checkFn(
      "chunk addresses are stable across runs",
      untouched.length === n - 1 &&
        drifted.length === 0 &&
        rescan.length === n &&
        rescanDrift.length === 0 &&
        originalAddresses.size === n,
      `untouched=${untouched.length}/${n - 1} drift=${drifted.length} · re-scan ${rescan.length} address(es), drift=${rescanDrift.length}`,
    );

    // ------------------------------------------------------------------
    // Process boundary: another node process writes the receipt; this one must answer
    // from disk without ever having held the entries in memory.
    // ------------------------------------------------------------------
    const boundaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-chunk-receipt-child-"));
    const childRun = "run_chunk_child";
    const childSource = "src_chunkchild0001";
    const childCode = [
      'const path = require("path");',
      "const [root, runId, sourceId, label, text, budget] = process.argv.slice(1);",
      'const dist = path.join(process.env.CLASP_DIST, "");',
      'const { prepareTextIngest } = require(path.join(dist, "media/text-ingest.js"));',
      'const { recordChunkPhasePass } = require(path.join(dist, "tools/ingest.js"));',
      "const brief = prepareTextIngest(text, label, { projectRoot: root, budgetChars: Number(budget), chunkFrom: 0, coverageMode: \"sequential\" });",
      "const report = recordChunkPhasePass({ root, runId, sourceId, content: brief.briefBody, corpusHash: brief.corpusHash, totalChunks: brief.chunkCount });",
      'process.stdout.write(JSON.stringify({ recorded: report.recorded, skipped: report.skipped, processed: report.processed, corpusHash: brief.corpusHash, chunkCount: brief.chunkCount }));',
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["-e", childCode, boundaryRoot, childRun, childSource, label, sourceText, String(budgetChars)],
      { encoding: "utf8", env: { ...process.env, CLASP_DIST: path.join(__dirname, "..", "core") } },
    );
    let childReport: { recorded?: number; skipped?: number; processed?: number; corpusHash?: string; chunkCount?: number } = {};
    try {
      childReport = JSON.parse(String(child.stdout || "").trim() || "{}");
    } catch {
      childReport = {};
    }
    const childReceipt = readChunkPhaseReceipt(boundaryRoot, childRun, childSource);
    const boundaryBrief = pass(sourceText, boundaryRoot);
    const boundaryReport = record(boundaryBrief, childSource, childRun, boundaryRoot);
    checkFn(
      "the receipt survives a process boundary — a second process answers from disk",
      child.status === 0 &&
        childReport.recorded === brief1.chunkCount &&
        childReport.processed === brief1.chunkCount &&
        childReport.corpusHash === brief1.corpusHash &&
        childReceipt.state === "usable" &&
        childReceipt.entries.length === childReport.recorded &&
        boundaryReport.priorReceipt === "usable" &&
        boundaryReport.skipped === childReport.recorded &&
        boundaryReport.processed === 0,
      child.status !== 0
        ? `child exit ${child.status}: ${String(child.stderr || "").slice(0, 200)}`
        : `child recorded=${childReport.recorded} · this process then ${boundaryReport.summary}`,
    );
    fs.rmSync(boundaryRoot, { recursive: true, force: true });

    // ------------------------------------------------------------------
    // Fallbacks: a receipt that cannot answer must not answer "already processed".
    // ------------------------------------------------------------------
    const corruptSource = "src_chunkcorrupt01";
    const corruptBrief = pass(sourceText);
    const corruptFirst = record(corruptBrief, corruptSource);
    const corruptFile = receiptFile(corruptSource);
    const parsedReceipt = JSON.parse(fs.readFileSync(corruptFile, "utf8")) as { chunks: Array<Record<string, unknown>> };
    parsedReceipt.chunks[1].inputHash = "not-a-hash";
    fs.writeFileSync(corruptFile, JSON.stringify(parsedReceipt, null, 2), "utf8");
    const corruptSecond = record(corruptBrief, corruptSource);
    checkFn(
      "a corrupted chunk entry never marks chunks processed — the pass falls back and says so",
      corruptSecond.priorReceipt === "unusable" &&
        corruptSecond.skipped === 0 &&
        corruptSecond.processed === corruptFirst.recorded &&
        corruptSecond.recorded === corruptFirst.recorded &&
        /UNUSABLE/.test(corruptSecond.summary) &&
        /inputHash/.test(corruptSecond.receiptReason || ""),
      corruptSecond.summary,
    );

    await sleep(25);
    const corruptHealed = record(corruptBrief, corruptSource);
    checkFn(
      "the receipt is repaired by that fallback — the next pass skips again",
      corruptHealed.priorReceipt === "usable" &&
        corruptHealed.skipped === corruptFirst.recorded &&
        corruptHealed.processed === 0 &&
        readChunkPhaseReceipt(root, runId, corruptSource).state === "usable",
      corruptHealed.summary,
    );

    const brokenSource = "src_chunkbroken001";
    const brokenBrief = pass(sourceText);
    fs.mkdirSync(path.dirname(receiptFile(brokenSource)), { recursive: true });
    fs.writeFileSync(receiptFile(brokenSource), "{ this is not a receipt", "utf8");
    const brokenReport = record(brokenBrief, brokenSource);
    checkFn(
      "an unreadable receipt file falls back to processing and says so",
      brokenReport.priorReceipt === "unusable" &&
        brokenReport.recorded > 0 &&
        brokenReport.skipped === 0 &&
        brokenReport.processed === brokenReport.recorded &&
        /UNUSABLE/.test(brokenReport.summary),
      brokenReport.summary,
    );

    const unaddressed = recordChunkPhasePass({
      root,
      runId,
      sourceId: "src_unaddressed01",
      content: "### CHUNK 1/3\nbody one\n### CHUNK 2/3\nbody two\n### CHUNK 3/3\nbody three",
      corpusHash: "",
    });
    checkFn(
      "a chunked pass without a corpus address is reported, not silently dropped",
      unaddressed.recorded === 0 &&
        unaddressed.found === 3 &&
        /not recorded/.test(unaddressed.summary) &&
        /no corpus address/.test(unaddressed.summary),
      unaddressed.summary,
    );

    checkFn(
      "the chunk phase leaves the existing phase chain alone",
      nextFailedIngestPhase(root, runId, sourceId) === "observations" &&
        readIngestPhaseReceipt(root, runId, sourceId, "relations") === undefined &&
        readIngestPhaseReceipt(root, runId, sourceId, "chunk")?.phase === "chunk",
      `next=${nextFailedIngestPhase(root, runId, sourceId)} · relations=${String(
        readIngestPhaseReceipt(root, runId, sourceId, "relations"),
      )}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

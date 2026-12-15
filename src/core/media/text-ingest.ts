import * as crypto from "crypto";
import { hybridStructureChunks, renderHybridCorpus, selectCoveragePack } from "./chunk";
import { readCorpus, writeCorpus, writeCorpusText } from "./pdf";
import { mergeCarry, readCoverageState, renderCarryBriefSection, writeCoverageState } from "./ingest-coverage";

/** Hierarchical, resumable coverage for large text/code/document sources. */
export function prepareTextIngest(
  text: string,
  sourceLabel: string,
  opts: { projectRoot: string; budgetChars: number; chunkFrom?: number; coverageMode?: "sequential" | "stratified" },
): { briefBody: string; corpusHash: string; chunkCount: number; coverage: ReturnType<typeof selectCoveragePack> } {
  const corpusHash = crypto.createHash("sha256").update(text).digest("hex");
  const priorCorpus = readCorpus(opts.projectRoot, corpusHash);
  const chunks = priorCorpus?.chars === text.length && priorCorpus.chunkCount > 0
    ? priorCorpus.chunks
    : hybridStructureChunks(text, { maxChars: 2_800, mergePeers: true });
  const coverage = selectCoveragePack(chunks, Math.max(0, opts.budgetChars), {
    chunkFrom: opts.chunkFrom || 0,
    mode: opts.coverageMode,
  });
  const corpusPath = writeCorpus(opts.projectRoot, {
    version: 1, corpusHash, sourcePath: sourceLabel, pages: 0, chars: text.length,
    chunkCount: chunks.length, chunks, at: Date.now(),
  });
  // The second retained half: exact-range addressing (`#chars=a-b`) needs the full text.
  writeCorpusText(opts.projectRoot, corpusHash, text);
  const prior = readCoverageState(opts.projectRoot);
  const sameCorpusPrior = prior?.corpusHash === corpusHash ? prior : undefined;
  const last = coverage.selected[coverage.selected.length - 1];
  const carry = mergeCarry(sameCorpusPrior?.carry, {
    openHeadingPath: coverage.openHeadingPath || "",
    boundaryTail: last ? String(last.text || last.markedText || "").slice(-2_000) : "",
  });
  writeCoverageState(opts.projectRoot, {
    version: 1, sourceKey: sourceLabel, corpusHash, totalChunks: chunks.length,
    mode: coverage.mode, pass: coverage.pass, nextIndex: coverage.nextIndex,
    done: coverage.done, selectedCount: coverage.selected.length, at: Date.now(), carry,
  });
  return {
    briefBody: renderHybridCorpus(
      coverage,
      `TEXT SOURCE: ${sourceLabel}\nchars=${text.length} · chunks=${chunks.length} · semantic boundaries`,
      {
        resumeHint: `resumeCorpus=${corpusPath.replace(/^.*[\\/]/, "")} · corpusHash=${corpusHash.slice(0, 16)}`,
        carrySection: renderCarryBriefSection(carry) || undefined,
      },
    ),
    corpusHash,
    chunkCount: chunks.length,
    coverage,
  };
}

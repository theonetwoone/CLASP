// PDF → text → hybrid structure chunks + sequential coverage for ingest.
// Inspired by Docling HybridChunker (heading hierarchy + peer merge + split),
// adapted for plain text from pdf-parse (no DoclingDocument tree).

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  hybridStructureChunks,
  renderHybridCorpus,
  selectCoveragePack,
  HybridChunk,
  CoveragePack,
} from "./chunk";
import {
  mergeCarry,
  readCoverageState,
  renderCarryBriefSection,
  writeCoverageState,
} from "./ingest-coverage";
import { corpusSliceAddress } from "./corpus-address";

export interface PdfIngestResult {
  pages: number;
  chars: number;
  chunkCount: number;
  text: string;
  briefBody: string;
  /** Full hybrid chunk list (for resume / corpus). */
  chunks: HybridChunk[];
  coverage: CoveragePack;
  /** Content hash of full extracted text (stable across passes). */
  corpusHash: string;
  /** On-disk corpus path when projectRoot provided. */
  corpusPath?: string;
}

export async function preparePdfIngest(
  absPath: string,
  opts?: StructuredIngestOptions,
): Promise<PdfIngestResult> {
  const { text, pages } = await extractPdfText(absPath);
  return prepareStructuredIngest({
    text,
    units: pages,
    unitLabel: "pages",
    sourcePath: absPath,
    header: `PDF: ${absPath}`,
    opts,
  });
}

export interface StructuredIngestOptions {
  maxChars?: number;
  mergePeers?: boolean;
  /** Brief body budget (coverage pack size). */
  budgetChars?: number;
  /** Resume sequential coverage from this chunk index. */
  chunkFrom?: number;
  /** stratified (default at chunkFrom=0) or sequential deep pass. */
  coverageMode?: "sequential" | "stratified";
  projectRoot?: string;
}

export async function extractPdfText(absPath: string): Promise<{ text: string; pages: number }> {
  if (!fs.existsSync(absPath)) throw new Error(`PDF not found: ${absPath}`);
  const data = fs.readFileSync(absPath);
  // pdf-parse v2 class API
  const mod = await import("pdf-parse");
  const PDFParse = (mod as { PDFParse?: new (o: { data: Buffer }) => {
    getText: () => Promise<{ text: string; total?: number; pages?: unknown[] }>;
    destroy: () => Promise<void>;
  } }).PDFParse;
  if (!PDFParse) {
    throw new Error("pdf-parse PDFParse export missing — reinstall pdf-parse");
  }
  const parser = new PDFParse({ data });
  try {
    const result = await parser.getText();
    const text = String(result.text ?? "").trim();
    if (!text) throw new Error("PDF produced no extractable text (scanned/image-only?)");
    const pages =
      typeof result.total === "number"
        ? result.total
        : Array.isArray(result.pages)
          ? result.pages.length
          : Math.max(1, text.split(/\f/).length);
    return { text, pages };
  } finally {
    try {
      await parser.destroy();
    } catch {
      /* ignore */
    }
  }
}

function corpusHashOf(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function corpusDir(projectRoot: string): string {
  const dir = path.join(projectRoot, ".clasp", "ingest-corpus");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface StoredCorpus {
  version: 1;
  corpusHash: string;
  sourcePath: string;
  pages: number;
  chars: number;
  chunkCount: number;
  chunks: HybridChunk[];
  at: number;
}

export function writeCorpus(
  projectRoot: string,
  corpus: StoredCorpus,
): string {
  const file = path.join(corpusDir(projectRoot), `${corpus.corpusHash.slice(0, 16)}.json`);
  fs.writeFileSync(file, JSON.stringify(corpus), "utf8");
  return file;
}

// Retain the extracted text beside its chunk index so source-grounded memory can reopen and verify
// its original evidence.
export function writeCorpusText(
  projectRoot: string,
  corpusHash: string,
  text: string,
): string {
  const file = path.join(corpusDir(projectRoot), `${corpusHash}.txt`);
  fs.writeFileSync(file, text, "utf8");
  return file;
}

export function readCorpus(projectRoot: string, hashOrPrefix: string): StoredCorpus | null {
  const dir = corpusDir(projectRoot);
  const prefix = hashOrPrefix.replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 16);
  if (!prefix) return null;
  const exact = path.join(dir, `${prefix}.json`);
  if (fs.existsSync(exact)) {
    try {
      return JSON.parse(fs.readFileSync(exact, "utf8")) as StoredCorpus;
    } catch {
      return null;
    }
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix) && name.endsWith(".json")) {
        return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as StoredCorpus;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Hybrid-chunk any already-extracted document text and render the coverage brief.
 *
 * Extracted from the PDF path so every container that yields ordered text (PDF,
 * EPUB) shares one chunker, one corpus cache and one coverage/carry state — a
 * second format must not grow a second, subtly different pipeline.
 */
export function prepareStructuredIngest(input: {
  text: string;
  /** Pages for paged documents, chapters for spine-ordered containers. */
  units: number;
  /** Rendered as `pages≈N` / `chapters≈N` in the brief header. */
  unitLabel: string;
  sourcePath: string;
  /** Brief header line, e.g. `PDF: /path/to/book.pdf`. */
  header: string;
  opts?: StructuredIngestOptions;
}): PdfIngestResult {
  const { text, units, unitLabel, sourcePath, header } = input;
  const opts = input.opts;
  const corpusHash = corpusHashOf(text);
  if (opts?.projectRoot) {
    // Canonical extracted text is complete, independent of any selected coverage pack.
    const canonicalFile = path.join(corpusDir(opts.projectRoot), `${corpusHash}.txt`);
    if (!fs.existsSync(canonicalFile)) fs.writeFileSync(canonicalFile, text, "utf8");
  }
  let chunks: HybridChunk[];

  if (opts?.projectRoot) {
    const prior = readCorpus(opts.projectRoot, corpusHash);
    if (prior && prior.chunkCount > 0 && prior.chars === text.length) {
      chunks = prior.chunks;
    } else {
      chunks = hybridStructureChunks(text, {
        maxChars: opts?.maxChars ?? 2800,
        mergePeers: opts?.mergePeers !== false,
      });
    }
  } else {
    chunks = hybridStructureChunks(text, {
      maxChars: opts?.maxChars ?? 2800,
      mergePeers: opts?.mergePeers !== false,
    });
  }

  // Prefer caller budget (ingest pass chars). Legacy fallback stayed huge and
  // packed ~⅓ of a book into one brief → mega-skill collapse.
  const budget = Math.max(0, opts?.budgetChars ?? 48_000);
  const coverage = selectCoveragePack(chunks, budget, {
    chunkFrom: opts?.chunkFrom ?? 0,
    mode: opts?.coverageMode,
  });

  let corpusPath: string | undefined;
  let carrySection = "";
  if (opts?.projectRoot) {
    corpusPath = writeCorpus(opts.projectRoot, {
      version: 1,
      corpusHash,
      sourcePath,
      pages: units,
      chars: text.length,
      chunkCount: chunks.length,
      chunks,
      at: Date.now(),
    });
    const prior = readCoverageState(opts.projectRoot);
    const sameCorpusPrior = prior?.corpusHash === corpusHash ? prior : undefined;
    const last = coverage.selected[coverage.selected.length - 1];
    const boundaryTail = last
      ? String(last.text || last.markedText || "").slice(-2000)
      : undefined;
    // Persist coverage so finish + re-ingest resume stay honest.
    // COMPLETE writes done:true (keep carry) — do NOT delete; hollow gates need the file.
    // clearCoverageState runs after a successful ingest finish.
    {
      const carry = mergeCarry(sameCorpusPrior?.carry, {
        openHeadingPath: coverage.openHeadingPath || "",
        boundaryTail: boundaryTail || "",
        openFragments:
          coverage.straddlesNext && coverage.openHeadingPath
            ? [
                {
                  titleHint: coverage.openHeadingPath,
                  headingPath: coverage.openHeadingPath,
                  reason: "chunk boundary mid-heading — wait for next sequential pack",
                  fromChunkIndex: last?.index,
                },
              ]
            : (sameCorpusPrior?.carry?.openFragments ?? []).filter(
                (f) =>
                  f.reason !== "chunk boundary mid-heading — wait for next sequential pack",
              ),
      });
      writeCoverageState(opts.projectRoot, {
        version: 1,
        sourceKey: sourcePath,
        corpusHash,
        totalChunks: chunks.length,
        mode: coverage.mode,
        pass: coverage.pass,
        nextIndex: coverage.nextIndex,
        done: coverage.done,
        selectedCount: coverage.selected.length,
        at: Date.now(),
        carry,
      });
    }
    carrySection = renderCarryBriefSection(
      readCoverageState(opts.projectRoot)?.carry ?? sameCorpusPrior?.carry,
    );
  }

  const resumeHint = corpusPath
    ? `resumeCorpus=${path.basename(corpusPath)} · corpusHash=${corpusHash.slice(0, 16)}`
    : `corpusHash=${corpusHash.slice(0, 16)}`;

  const briefBody = renderHybridCorpus(
    coverage,
    `${header}\n${unitLabel}≈${units} · chars=${text.length} · chunks=${chunks.length} · hybrid-structure`,
    { resumeHint, carrySection: carrySection || undefined, sliceHint: corpusSliceAddress(corpusHash) },
  );

  return {
    pages: units,
    chars: text.length,
    chunkCount: chunks.length,
    text,
    briefBody,
    chunks,
    coverage,
    corpusHash,
    corpusPath,
  };
}


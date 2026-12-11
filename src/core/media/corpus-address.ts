// Address a retained source slice — "where exactly did this capsule come from?"
//
// Ingest retains the extracted source twice: `<corpusHash>.json` (the hybrid chunk
// index, each chunk carrying its exact `start`/`end` into the extracted text) and
// `<corpusHash>.txt` (that extracted text verbatim). The ingest brief prints the
// corpus hash, and a capsule's `sourceHash` is that same hash, so a later run can
// reopen the *exact* source text behind a capsule instead of trusting the capsule
// alone or re-reading a whole book.
//
// Address forms (the brief and the capsule evidence carry the hash):
//   ingest://<hashOrPrefix>                 → corpus identity + bounded chunk index
//   ingest://<hashOrPrefix>#chunk=<n>       → one chunk's exact retained text (1-based)
//   ingest://<hashOrPrefix>#chars=<a>-<b>   → exact character slice of the retained text
//
// When the corpus is gone this says so and names the expectation: capsules are
// designed to stand alone without their source, so a missing corpus is not an
// error in the capsule — it is an explicit "the source was removed" answer instead
// of an empty success.

import * as fs from "fs";
import * as path from "path";
import { corpusDir, readCorpus } from "./pdf";
import { resolveProjectSourceHandleByPrefix, resolveRunSourceHandle } from "../memory/source-map-ledger";

export interface CorpusAddress {
  corpusHash: string;
  chunk?: number;
  chars?: { start: number; end: number };
  excerpt?: string;
}

/** Parse `ingest://…` addresses; returns null for any other reference scheme. */
export function parseCorpusAddress(ref: string): CorpusAddress | null {
  const raw = String(ref || "").trim();
  if (!/^ingest:\/\//i.test(raw)) return null;
  const body = raw.replace(/^ingest:\/\//i, "");
  const hashPart = body.split("#")[0];
  const hash = hashPart.replace(/[^a-f0-9]/gi, "").toLowerCase();
  if (!hash) return null;
  const fragment = body.includes("#") ? body.slice(body.indexOf("#") + 1) : "";
  const address: CorpusAddress = { corpusHash: hash };
  const chunkMatch = fragment.match(/(?:^|&)chunk=(\d+)/i);
  if (chunkMatch) address.chunk = Math.max(1, Number(chunkMatch[1]));
  const charsMatch = fragment.match(/(?:^|&)chars=(\d+)-(\d+)/i);
  if (charsMatch) {
    const start = Math.max(0, Number(charsMatch[1]));
    const end = Math.max(start, Number(charsMatch[2]));
    address.chars = { start, end };
  }
  const excerptMatch = fragment.match(/(?:^|&)excerpt=([A-Za-z0-9._-]+)/);
  if (excerptMatch) address.excerpt = excerptMatch[1];
  return address;
}

export interface CorpusResolution {
  ok: boolean;
  output: string;
  /** Which form the answer took, for the caller's own bookkeeping. */
  kind?: "index" | "chunk" | "chars";
  /** Set when ok === false: why the address could not be served. */
  error?: string;
  data?: Record<string, unknown>;
}

const INDEX_CHAR_CAP = 4_000;
const EXCERPT_CHAR_CAP = 6_000;

/**
 * The other retained-source lane: the project's grounded source map for one ingest
 * handle. Evidence entries are the exact excerpts the distillation was grounded on,
 * so they answer "what did this capsule come from" even when no chunk corpus exists
 * — and they survive the run that recorded them.
 */
function resolveSourceMapAddress(projectRoot: string, address: CorpusAddress): CorpusResolution | null {
  // Addresses are printed with a 16-character hash, so resolve by prefix against
  // the project store before falling back to the exact-hash handle lookup.
  const handle =
    resolveProjectSourceHandleByPrefix(projectRoot, address.corpusHash) ??
    resolveRunSourceHandle(projectRoot, "", `ingest://${address.corpusHash}`);
  if (!handle) return null;
  const evidence = handle.sourceMap?.evidence ?? [];
  const identity =
    `source map ${handle.sourceHash.slice(0, 16)} · ${handle.sourceLabel} · ${evidence.length} grounded excerpt(s)`;
  if (address.excerpt) {
    const hit = evidence.find((entry) => entry.id === address.excerpt);
    if (!hit) {
      return {
        ok: false,
        output: "",
        error:
          `excerpt ${address.excerpt} is not in source map ${handle.sourceHash.slice(0, 16)}: ` +
          `it holds ${evidence.map((entry) => entry.id).slice(0, 20).join(", ") || "(none)"}`,
        data: { corpusHash: handle.sourceHash, excerpts: evidence.length },
      };
    }
    return {
      ok: true,
      kind: "chars",
      data: { sourceHash: handle.sourceHash, excerpt: hit.id, section: hit.section },
      output:
        `## GROUNDED EXCERPT · ${handle.sourceHash.slice(0, 16)} · ${hit.id}\n` +
        `${identity}\n` +
        `section: ${hit.section}${hit.sourceRef ? ` · ref: ${hit.sourceRef}` : ""}\n\n` +
        hit.excerpt,
    };
  }
  const lines: string[] = [];
  let used = 0;
  let shown = 0;
  for (const entry of evidence) {
    const line = `- ${entry.id} · ${entry.section}${entry.sourceRef ? ` · ${entry.sourceRef}` : ""}: ${entry.excerpt.replace(/\s+/g, " ").slice(0, 240)}`;
    if (used + line.length > EXCERPT_CHAR_CAP) break;
    lines.push(line);
    used += line.length + 1;
    shown += 1;
  }
  return {
    ok: true,
    kind: "index",
    data: { sourceHash: handle.sourceHash, excerpts: evidence.length, shown, sourceLabel: handle.sourceLabel },
    output:
      `## RETAINED SOURCE · ${handle.sourceHash.slice(0, 16)}\n` +
      `${identity}\n` +
      (shown < evidence.length
        ? `showing ${shown} of ${evidence.length} excerpt(s) (bounded); address one as ingest://${handle.sourceHash.slice(0, 16)}#excerpt=<id>\n\n`
        : `address one as ingest://${handle.sourceHash.slice(0, 16)}#excerpt=<id>\n\n`) +
      (lines.join("\n") || "(this source map recorded no grounded excerpts)"),
  };
}

function corpusTextPath(projectRoot: string, hashPrefix: string): string | null {
  const dir = corpusDir(projectRoot);
  const exact = path.join(dir, `${hashPrefix.slice(0, 16)}.txt`);
  if (fs.existsSync(exact)) return exact;
  try {
    const match = fs.readdirSync(dir).find((name) => name.startsWith(hashPrefix.slice(0, 16)) && name.endsWith(".txt"));
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

/** Resolve one address against whichever retained-source lane holds this hash. */
export function resolveCorpusAddress(
  projectRoot: string,
  address: CorpusAddress,
): CorpusResolution {
  const prefix = address.corpusHash.slice(0, 16);
  const corpus = readCorpus(projectRoot, prefix);
  const wantsExcerpt = !!address.excerpt;
  const wantsChunkOrChars = address.chunk !== undefined || !!address.chars;

  // An excerpt lives in the grounded source map; a chunk or character range lives in
  // the chunked corpus. Asking either store for the other form must fail loudly
  // rather than answer with a different shape of data.
  if (wantsExcerpt) {
    const grounded = resolveSourceMapAddress(projectRoot, address);
    if (grounded) return grounded;
    return {
      ok: false,
      output: "",
      error: corpus
        ? `source ${prefix} retains a chunked corpus, not grounded excerpts: address it as ingest://${prefix}#chunk=<n> or ingest://${prefix}#chars=<a>-<b>`
        : `no grounded source map is retained for ${prefix}, so #excerpt=<id> cannot be served`,
      data: { corpusHash: prefix, retained: !!corpus },
    };
  }

  if (!corpus) {
    if (wantsChunkOrChars) {
      const grounded = resolveSourceMapAddress(projectRoot, address);
      if (grounded) {
        return {
          ok: false,
          output: "",
          error:
            `source ${prefix} has no chunked corpus (it ingests through the compound job lane, which retains grounded excerpts instead of ` +
            `character-addressed chunks), so #${address.chunk !== undefined ? `chunk=${address.chunk}` : "chars"} cannot be served. ` +
            `Use ingest://${prefix}#excerpt=<id>, or the bare ingest://${prefix} for the retained index.`,
          data: { corpusHash: prefix, corpus: false, sourceMap: true },
        };
      }
      return {
        ok: false,
        output: "",
        error: `no retained source matches ${prefix}, so #${address.chunk !== undefined ? `chunk=${address.chunk}` : "chars"} cannot be served`,
        data: { corpusHash: prefix, retained: false },
      };
    }
    // Not every ingest lane retains a hybrid corpus. The compound job lane retains
    // the grounded source map instead, filed per project under
    // .clasp/ingest-source-maps/<hash>.json, which is what a capsule's sourceHash
    // points at when the ingest had no chunked corpus. Same address, either store.
    const grounded = resolveSourceMapAddress(projectRoot, address);
    if (grounded) return grounded;
    return {
      ok: false,
      output: "",
      error:
        `no retained source matches ${prefix} in this project: neither .clasp/ingest-corpus/<hash>.json (chunked source) ` +
        `nor .clasp/ingest-source-maps/<hash>.json (grounded source map). The source is not retained here, so this address ` +
        `cannot be reopened — the capsule must stand alone without it.`,
      data: { corpusHash: prefix, retained: false },
    };
  }
  const identity =
    `corpus ${corpus.corpusHash.slice(0, 16)} · ${corpus.chars} chars · ${corpus.chunkCount} chunks` +
    ` · pages≈${corpus.pages} · source ${path.basename(String(corpus.sourcePath || "")) || "(unnamed)"}`;

  if (address.chunk !== undefined) {
    const chunk = corpus.chunks.find((item) => item.index === address.chunk! - 1);
    if (!chunk) {
      return {
        ok: false,
        output: "",
        data: { corpusHash: prefix, chunkCount: corpus.chunkCount },
        error: `chunk ${address.chunk} does not exist in corpus ${prefix}: it holds ${corpus.chunkCount} chunk(s), addressed 1..${corpus.chunkCount}`,
      };
    }
    const breadcrumb = chunk.headingPath.length ? chunk.headingPath.join(" › ") : "(document root)";
    return {
      ok: true,
      kind: "chunk",
      data: { corpusHash: corpus.corpusHash, chunk: address.chunk, start: chunk.start, end: chunk.end, headingPath: chunk.headingPath },
      output:
        `## SOURCE SLICE · corpus ${corpus.corpusHash.slice(0, 16)} · chunk ${address.chunk}/${corpus.chunkCount}\n` +
        `${identity}\n` +
        `address: chars ${chunk.start}-${chunk.end} · heading ${breadcrumb}\n\n` +
        chunk.text,
    };
  }

  if (address.chars) {
    const textPath = corpusTextPath(projectRoot, prefix);
    if (!textPath) {
      return {
        ok: false,
        output: "",
        data: { corpusHash: prefix, retained: true, textFile: false },
        error:
          `corpus ${prefix} has a chunk index but its retained text file is gone, so an exact character range cannot be served. ` +
          `Use #chunk=<n> for a chunk's own retained text.`,
      };
    }
    const text = fs.readFileSync(textPath, "utf8");
    const start = Math.min(address.chars.start, text.length);
    const end = Math.min(address.chars.end, text.length);
    return {
      ok: true,
      kind: "chars",
      data: { corpusHash: corpus.corpusHash, start, end, requested: address.chars, clamped: start !== address.chars.start || end !== address.chars.end },
      output:
        `## SOURCE SLICE · corpus ${corpus.corpusHash.slice(0, 16)} · chars ${start}-${end}\n` +
        `${identity}\n\n` +
        text.slice(start, end),
    };
  }

  const lines: string[] = [];
  let used = 0;
  let shown = 0;
  for (const chunk of corpus.chunks) {
    const breadcrumb = chunk.headingPath.length ? chunk.headingPath.join(" › ") : "(document root)";
    const line = `${chunk.index + 1}. chars ${chunk.start}-${chunk.end} · ${breadcrumb}`;
    if (used + line.length > INDEX_CHAR_CAP) break;
    lines.push(line);
    used += line.length + 1;
    shown += 1;
  }
  return {
    ok: true,
    kind: "index",
    data: {
      corpusHash: corpus.corpusHash,
      chunks: corpus.chunkCount,
      chars: corpus.chars,
      shown,
      sourcePath: corpus.sourcePath,
    },
    output:
      `## RETAINED SOURCE · corpus ${corpus.corpusHash.slice(0, 16)}\n` +
      `${identity}\n` +
      (shown < corpus.chunkCount
        ? `index shows chunks 1..${shown} of ${corpus.chunkCount} (bounded); address any of them as ingest://${corpus.corpusHash.slice(0, 16)}#chunk=<n>\n\n`
        : `address any chunk as ingest://${corpus.corpusHash.slice(0, 16)}#chunk=<n>\n\n`) +
      lines.join("\n"),
  };
}

/** One-line address a capsule can carry so a later run can reopen its slice. */
export function corpusSliceAddress(corpusHash: string, chunk?: number): string {
  const hash = String(corpusHash || "").replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 16);
  if (!hash) return "";
  return chunk && chunk > 0 ? `ingest://${hash}#chunk=${chunk}` : `ingest://${hash}`;
}

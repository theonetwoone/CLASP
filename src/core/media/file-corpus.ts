import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { createHash } from "crypto";
import type { CanonicalSourceDocument } from "../memory/ingest-job";
import { atomicIngestJson, inventoryHash } from "../memory/ingest-inventory";

interface FileCorpus {
  schemaVersion: 1; fingerprint: string; hash: string; size: number; chunks: number;
  directory: string; headings: string[];
}
/**
 * True when the first bytes are not decodable text.
 *
 * The file-corpus lane exists for large *text* sources, but it was reached by any
 * oversized file — measured: a 33.6 MB EPUB ingested as a file produced a 35 MB
 * copy of the compressed bytes and 2,028 "sections" whose headings were binary
 * noise, which is what the distillation would then have read. Bytes that are not
 * text must be refused before anything is copied or chunked.
 */
function looksBinary(bytes: Buffer): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (!sample.length) return false;
  if (sample.includes(0)) return true;
  let control = 0;
  for (const byte of sample) {
    if (byte === 9 || byte === 10 || byte === 13) continue;
    if (byte < 32) control += 1;
  }
  return control / sample.length > 0.02;
}

/** Full bytes and individual transport sections are persisted separately. A
 * model request never receives the entire index or re-decodes the source. */
export async function prepareFileCorpus(file: string, root: string, budgetChars: number, cursor: number, signal?: AbortSignal) {
  const stat = fs.statSync(file);
  const head = Buffer.alloc(Math.min(stat.size, 8192));
  {
    const handle = fs.openSync(file, "r");
    try {
      const read = fs.readSync(handle, head, 0, head.length, 0);
      if (looksBinary(read === head.length ? head : head.subarray(0, read))) {
        throw new Error(
          `${path.basename(file)} is not a text source (binary content); ingest it through a format that extracts text ` +
            `(PDF/EPUB/subtitles) or convert it first — chunking raw bytes would produce unreadable sections`,
        );
      }
    } finally {
      fs.closeSync(handle);
    }
  }
  const fingerprint = inventoryHash(JSON.stringify({ file, bytes: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs }));
  const directory = path.join(root, ".clasp", "ingest-file-corpus", fingerprint);
  const manifest = path.join(directory, "manifest.json");
  let corpus: FileCorpus;
  if (fs.existsSync(manifest)) {
    corpus = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (corpus.schemaVersion !== 1 || corpus.fingerprint !== fingerprint) throw new Error("file corpus manifest needs repair; retained bytes unchanged");
  } else {
    fs.mkdirSync(directory, { recursive: true });
    const canonical = path.join(directory, "canonical.txt");
    fs.copyFileSync(file, canonical);
    const hasher = createHash("sha256");
    for await (const bytes of fs.createReadStream(canonical)) { signal?.throwIfAborted(); hasher.update(bytes); }
    const lines = readline.createInterface({ input: fs.createReadStream(canonical, { encoding: "utf8" }), crlfDelay: Infinity });
    const headings = new Set<string>();
    let heading = "Source", fence = false, buffer = "", count = 0;
    const indexFile = path.join(directory, "section-index.jsonl");
    const index = fs.openSync(indexFile, "w");
    const flush = (continues: boolean) => {
      if (!buffer.length) return;
      const entry = { id: `sec_${count + 1}`, heading, kind: fence ? "code" : "paragraph", hash: inventoryHash(buffer), chars: buffer.length, continues };
      atomicIngestJson(path.join(directory, `section-${count++}.json`), { ...entry, text: buffer });
      fs.writeSync(index, JSON.stringify(entry) + "\n");
      buffer = "";
    };
    try {
      for await (const line of lines) {
        signal?.throwIfAborted();
        const match = !fence && /^#{1,6}\s+(.+)$/.exec(line);
        if (match) { flush(false); heading = match[1]; headings.add(heading); }
        if (/^\s*(```|~~~)/.test(line)) fence = !fence;
        buffer += line + "\n";
        // Storage blocks, not request quotas: packs combine as many complete
        // blocks as fit. Long single lines retain explicit continuation markers.
        if (buffer.length >= 16_384) {
          while (buffer.length > 32_768) {
            let end = 16_384;
            if (/[\uD800-\uDBFF]/.test(buffer[end - 1])) end--;
            const rest = buffer.slice(end); buffer = buffer.slice(0, end); flush(true); buffer = rest;
          }
          flush(fence || !!line.trim());
        }
      }
      flush(false);
    } finally { lines.close(); fs.closeSync(index); }
    const after = fs.statSync(file);
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) throw new Error("source changed during inventory; restart acquisition from a stable file");
    corpus = { schemaVersion: 1, fingerprint, directory, hash: hasher.digest("hex"), size: stat.size, chunks: count, headings: [...headings] };
    atomicIngestJson(manifest, corpus);
  }
  if (!corpus.chunks) throw new Error("source has no text sections; empty files cannot certify reconstructive coverage");
  let next = cursor, output = `TEXT SOURCE: ${file}\ncorpusHash=${corpus.hash}\n`;
  while (next < corpus.chunks) {
    const section = JSON.parse(fs.readFileSync(path.join(directory, `section-${next}.json`), "utf8"));
    const block = `\n### CHUNK ${next + 1} / ${corpus.chunks}\n${section.heading}${section.continues ? " [continues in next storage section]" : ""}\n${section.text}`;
    if (output.length + block.length > budgetChars) break;
    output += block;
    next++;
  }
  if (next === cursor && next < corpus.chunks) throw new Error("no complete source section fits the current allocation; checkpoint with full source retained, not fabricated capacity");
  const canonical: CanonicalSourceDocument = { schemaVersion: 1, sourceId: "", source: file, title: path.basename(file),
    contentPath: path.join(directory, "canonical.txt"), blocksPath: manifest, sectionIndexPath: path.join(directory, "section-index.jsonl"),
    contentHash: corpus.hash, byteLength: corpus.size, headings: corpus.headings, codeBlocks: 0, tables: 0,
    mediaEvidence: [], relevantLinks: [], sections: [], sectionCount: corpus.chunks,
    extraction: { route: "file", quality: "good", diagnostics: ["Full original bytes retained; paginated line/heading sections. Code/table counts are not classified by this text adapter."], completeOnDisk: true } };
  return { output, corpusHash: corpus.hash, chunks: corpus.chunks, nextIndex: next, done: next === corpus.chunks, canonical };
}

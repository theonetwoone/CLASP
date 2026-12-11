// Archive sources: read the text inside a zip instead of refusing the container.
//
// Measured on the capsule test corpus, the two zips hold 34 MB whose readable part
// is 30+ text files (markdown, javascript, css, html, json, 22 plain-text scripts and
// a csv) — and a folder ingest reported both as NOT READ, so none of it could reach a
// capsule. The ZIP reader already exists for EPUB; this turns it into a source lane
// with explicit caps and explicit reasons for everything it leaves behind.
//
// Nothing is guessed: an entry is included only when its name is a readable text
// format by the canonical policy, never by content sniffing a text-looking binary.
// Directories, macOS resource forks, oversized entries, nested archives and binary
// formats are reported, so a partial ingest says what it did not read.

import * as fs from "fs";
import { isTextSourceName, extensionOf, ARCHIVE_EXTS } from "./source-formats";
import { ZipEntry, listZipEntries, readZipEntry } from "./zip";

export interface ZipTextEntry {
  /** `archive.zip/path/inside/entry.md` */
  rel: string;
  ext: string;
  text: string;
}

export interface ZipSkippedEntry {
  rel: string;
  reason: string;
}

export interface ZipTextSources {
  /** Archive label, e.g. "code.zip". */
  label: string;
  entries: ZipTextEntry[];
  skipped: ZipSkippedEntry[];
  entryCount: number;
  totalChars: number;
  /** True when a cap stopped the walk before every entry was considered. */
  capped: boolean;
}

export interface ZipSourceOptions {
  /** Uncompressed ceiling for the whole archive (default 256 MB). */
  maxTotalBytes?: number;
  /** Ceiling for one entry (default 8 MB). */
  maxEntryBytes?: number;
  maxEntries?: number;
  /** Total characters of extracted text (default 400 000). */
  maxChars?: number;
  /** Ceiling for one entry's text (default 120 000 chars). */
  maxEntryChars?: number;
}

const DEFAULTS = {
  maxTotalBytes: 256 * 1024 * 1024,
  maxEntryBytes: 8 * 1024 * 1024,
  maxEntries: 4_000,
  maxChars: 400_000,
  maxEntryChars: 120_000,
};

function baseName(rel: string): string {
  return String(rel || "").split("/").pop() || rel;
}

function isJunkEntry(name: string): boolean {
  if (name.endsWith("/")) return true;
  if (name.startsWith("__MACOSX/") || name.includes("/__MACOSX/")) return true;
  const base = baseName(name);
  return base.startsWith("._") || base === ".DS_Store" || base === "Thumbs.db";
}

/**
 * Text files inside a zip, in archive order, with caps and honest skip reasons.
 * Throws only when the container itself cannot be read; content problems are
 * reported per entry.
 */
export function readZipTextSources(absPath: string, options?: ZipSourceOptions): ZipTextSources {
  const opts = { ...DEFAULTS, ...(options || {}) };
  const label = String(absPath).split(/[\\/]/).pop() || absPath;
  const buf = fs.readFileSync(absPath);
  const entries = listZipEntries(buf, {
    maxTotalBytes: opts.maxTotalBytes,
    maxEntryBytes: opts.maxEntryBytes,
    maxEntries: opts.maxEntries,
  });
  const out: ZipTextSources = {
    label,
    entries: [],
    skipped: [],
    entryCount: entries.length,
    totalChars: 0,
    capped: false,
  };
  for (const entry of entries) {
    const rel = `${label}/${entry.name}`;
    if (isJunkEntry(entry.name)) {
      out.skipped.push({ rel, reason: entry.name.endsWith("/") ? "directory" : "platform junk" });
      continue;
    }
    const ext = extensionOf(entry.name);
    if (ARCHIVE_EXTS.has(ext)) {
      out.skipped.push({ rel, reason: "nested archive — extract it separately" });
      continue;
    }
    if (!isTextSourceName(entry.name)) {
      out.skipped.push({ rel, reason: `not a text format${ext ? ` (${ext})` : ""}` });
      continue;
    }
    if (entry.tooLarge) {
      out.skipped.push({ rel, reason: `too large (${Math.round(entry.uncompressedSize / 1024)} KB)` });
      continue;
    }
    if (out.totalChars >= opts.maxChars) {
      out.skipped.push({ rel, reason: `text budget reached (${opts.maxChars} chars)` });
      out.capped = true;
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readZipEntry(buf, entry as ZipEntry);
    } catch (error) {
      out.skipped.push({ rel, reason: `unreadable entry: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (bytes.includes(0)) {
      out.skipped.push({ rel, reason: "binary content despite a text extension" });
      continue;
    }
    let text = bytes.toString("utf8");
    if (text.length > opts.maxEntryChars) {
      text = `${text.slice(0, opts.maxEntryChars)}\n[… entry truncated at ${opts.maxEntryChars} chars]`;
    }
    out.entries.push({ rel, ext, text });
    out.totalChars += text.length;
  }
  return out;
}

/** One-line summary used in folder and single-file reports. */
export function summarizeZipTextSources(sources: ZipTextSources): string {
  const skippedByReason = new Map<string, number>();
  for (const item of sources.skipped) {
    const key = item.reason.replace(/\s*\(.*\)$/, "");
    skippedByReason.set(key, (skippedByReason.get(key) || 0) + 1);
  }
  const skipped = [...skippedByReason.entries()].map(([reason, count]) => `${reason} ×${count}`).join(", ");
  return (
    `${sources.label}: ${sources.entryCount} entries · ${sources.entries.length} text file(s) · ` +
    `${sources.totalChars} chars${sources.capped ? " (capped)" : ""}` +
    (skipped ? ` · skipped: ${skipped}` : "")
  );
}

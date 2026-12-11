// Canonical source-format policy.
//
// One list, imported everywhere a lane decides "can this be read as text?". Two
// copies existed (ingest and cost estimation) and had already diverged: the cost
// estimate called a subtitle file "unknown" while ingest read it happily, and every
// format added to one list silently stayed invisible to the other. Format routing is
// exactly where this project lost a book (raw EPUB chunked as text) and a PDF URL
// (binary decoded as text), so the classification lives in one place now.

export const TEXT_EXTS = new Set([
  ".md", ".markdown", ".txt", ".log", ".rst", ".adoc",
  ".html", ".htm", ".css", ".scss", ".less", ".js", ".jsx", ".mjs", ".cjs",
  ".ts", ".tsx", ".json", ".jsonl", ".ndjson", ".yml", ".yaml", ".toml", ".py", ".rs",
  ".go", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".rb", ".php", ".sh", ".bash",
  ".ps1", ".sql", ".svg", ".xml", ".csv", ".tsv", ".ini", ".cfg", ".conf",
  ".gitignore", ".dockerignore", ".env.example", ".vue", ".svelte", ".astro",
  // Caption and transcript formats. They are plain text with a time address per cue,
  // so they ingest like any other text and the model can cite "00:12:34" (the capsule
  // evidence plane accepts a timecode as its source hint). Measured on the capsule
  // test corpus: without these, 58 subtitle files were invisible to a folder ingest.
  ".srt", ".vtt", ".ass", ".ssa", ".sub", ".lrc",
]);

export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico"]);

/** Containers that need an extractor of their own (only .zip has one). */
export const ARCHIVE_EXTS = new Set([".zip", ".rar", ".7z", ".tar", ".gz", ".tgz", ".bz2"]);

/** Spine-ordered publication containers the media pipeline can open directly. */
export const EBOOK_EXTS = new Set([".epub"]);

/** Files with no extension that are still source text. */
export const EXTENSIONLESS_TEXT = new Set(["dockerfile", "makefile", "readme", "license", "licence", "changelog"]);

export function extensionOf(nameOrPath: string): string {
  const base = String(nameOrPath || "").split(/[\\/]/).pop() || "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Is this file name (or zip entry name) readable as text? */
export function isTextSourceName(nameOrPath: string): boolean {
  const base = String(nameOrPath || "").split(/[\\/]/).pop() || "";
  const ext = extensionOf(base);
  if (ext && TEXT_EXTS.has(ext)) return true;
  return !ext && EXTENSIONLESS_TEXT.has(base.toLowerCase());
}

// EPUB → ordered structured text, for the same hybrid chunker the PDF path uses.
//
// A book is the source CLASP is asked about most and an EPUB is a zip of XHTML in
// spine order, so "ingest the book" must not require the user to extract or convert
// it first. This reader follows the container → OPF → spine chain, which is the
// publication's real reading order, and converts each document's block structure to
// markdown headings/lists/fences so `hybridStructureChunks` can build a heading
// hierarchy instead of seeing one flat wall of text.
//
// Structure is never invented: a heading is emitted only where the document has one
// (or where its own <title> supplies it), and nothing is dropped silently — the
// caller reports which spine documents were skipped and why.

import * as fs from "fs";
import * as path from "path";
import { PdfIngestResult, StructuredIngestOptions, prepareStructuredIngest } from "./pdf";
import { ZipEntry, findZipEntry, listZipEntries, readZipEntry } from "./zip";

/** Extracted-text ceiling: protects memory on a 33 MB container of 900 pages. */
const MAX_EXTRACT_CHARS = 12_000_000;

export interface EpubExtract {
  text: string;
  /** Spine documents that produced text, in reading order. */
  chapters: number;
  title: string;
  creators: string[];
  /** Spine documents skipped as non-linear (covers, answers, indexes). */
  skippedNonLinear: number;
  /** Spine documents that were listed but produced no text. */
  emptyDocuments: string[];
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", middot: "·", bull: "•", laquo: "«", raquo: "»",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„",
  times: "×", divide: "÷", deg: "°", plusmn: "±", frac12: "½", frac14: "¼", frac34: "¾",
  sect: "§", para: "¶", dagger: "†", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£",
  yen: "¥", cent: "¢", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞", alpha: "α", beta: "β", gamma: "γ",
  delta: "δ", pi: "π", sigma: "σ", omega: "ω", micro: "µ", ohm: "Ω", prime: "′", Prime: "″",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

interface TagToken {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: string;
}

const VOID_TAGS = new Set(["br", "hr", "img", "meta", "link", "input", "source", "col", "area", "base"]);

function attributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of raw.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[match[1].toLowerCase()] = decodeHtmlEntities(match[3] ?? match[4] ?? match[5] ?? "");
  }
  return out;
}

/**
 * XHTML → markdown-ish text that keeps the document's own structure.
 *
 * Block tags open/close paragraphs, h1-h6 become `#`-level headings, li becomes a
 * bullet, pre becomes a fence, table cells become pipe-separated lines, and an img
 * contributes its alt text as a figure placeholder. Everything else is inlined.
 */
export function xhtmlToStructuredText(html: string): string {
  const withoutHidden = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, " ")
    .replace(/<\?[\s\S]*?\?>/g, " ")
    .replace(/<!DOCTYPE[^>]*>/gi, " ")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<head\b[\s\S]*?<\/head\s*>/gi, " ");

  const titleMatch = String(html || "").match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i);
  const docTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  const pieces: string[] = [];
  const headingStack: string[] = [];
  let sawHeading = false;
  let preDepth = 0;
  let at = 0;
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;
  let match: RegExpExecArray | null;

  const pushText = (raw: string): void => {
    if (!raw) return;
    if (preDepth > 0) {
      pieces.push(raw.replace(/\r\n?/g, "\n"));
      return;
    }
    pieces.push(decodeHtmlEntities(raw).replace(/\s+/g, " "));
  };

  while ((match = tagPattern.exec(withoutHidden)) !== null) {
    pushText(withoutHidden.slice(at, match.index));
    at = tagPattern.lastIndex;
    const tag: TagToken = { closing: match[1] === "/", name: match[2].toLowerCase(), attrs: match[3] || "", selfClosing: match[4] === "/" };
    const isVoid = VOID_TAGS.has(tag.name);
    const opening = !tag.closing;

    if (opening && !isVoid) headingStack.push(tag.name);
    if (tag.closing) {
      const last = headingStack.lastIndexOf(tag.name);
      if (last >= 0) headingStack.splice(last, 1);
    }
    const inHeading = headingStack.some((name) => /^h[1-6]$/.test(name));

    if (tag.name === "pre") {
      if (opening) { pieces.push("\n\n```\n"); preDepth += 1; }
      else { preDepth = Math.max(0, preDepth - 1); pieces.push("\n```\n\n"); }
      continue;
    }
    if (/^h[1-6]$/.test(tag.name)) {
      if (opening) {
        pieces.push(`\n\n${"#".repeat(Number(tag.name[1]))} `);
        sawHeading = true;
      } else {
        pieces.push("\n\n");
      }
      continue;
    }
    if (tag.name === "br") { pieces.push("\n"); continue; }
    if (tag.name === "hr") { pieces.push("\n\n---\n\n"); continue; }
    if (tag.name === "img") {
      const alt = attributes(tag.attrs).alt?.trim();
      if (alt) pieces.push(`\n\n[figure: ${alt}]\n\n`);
      continue;
    }
    if (tag.name === "li") { pieces.push(opening ? "\n- " : "\n"); continue; }
    if (tag.name === "td" || tag.name === "th") { pieces.push(opening ? " | " : " "); continue; }
    if (tag.name === "tr") { pieces.push(opening ? "\n" : "\n"); continue; }
    if (
      ["p", "div", "section", "article", "blockquote", "figure", "figcaption", "dt", "dd", "ul", "ol", "table", "dl", "aside", "header", "footer", "main", "nav"].includes(tag.name)
    ) {
      pieces.push("\n\n");
      continue;
    }
    if (inHeading && isVoid) pieces.push(" ");
  }
  pushText(withoutHidden.slice(at));

  let text = pieces.join("");
  // A chapter's own <title> is real structure when the document carries no heading.
  if (!sawHeading && docTitle) text = `\n\n## ${docTitle}\n\n${text}`;
  return normalizeStructuredText(text);
}

function normalizeStructuredText(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let blank = 0;
  for (const line of lines) {
    const compact = line.replace(/[ \t]+/g, " ").replace(/\s+$/, "");
    if (!compact.trim()) {
      blank += 1;
      if (blank > 1) continue;
      out.push("");
      continue;
    }
    blank = 0;
    out.push(compact.startsWith(" -") ? compact.trimStart() : compact);
  }
  return out.join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
}

interface OpfManifestItem {
  id: string;
  href: string;
  mediaType: string;
}

/** container.xml → OPF path. */
function opfPathFromContainer(xml: string): string {
  const fullPath = xml.match(/full-path\s*=\s*("([^"]*)"|'([^']*)')/i);
  const value = (fullPath?.[2] ?? fullPath?.[3] ?? "").trim();
  if (!value) throw new Error("EPUB container.xml does not name an OPF package (rootfile full-path missing)");
  return value.replace(/\\/g, "/");
}

interface OpfPackage {
  title: string;
  creators: string[];
  items: Map<string, OpfManifestItem>;
  spine: Array<{ idref: string; linear: boolean }>;
}

function parseOpf(xml: string): OpfPackage {
  const manifest = new Map<string, OpfManifestItem>();
  for (const match of xml.matchAll(/<item\b([^>]*)>/gi)) {
    const attrs = attributes(match[1]);
    if (!attrs.id || !attrs.href) continue;
    manifest.set(attrs.id, {
      id: attrs.id,
      href: attrs.href,
      mediaType: attrs["media-type"] || "",
    });
  }
  const spine: Array<{ idref: string; linear: boolean }> = [];
  for (const match of xml.matchAll(/<itemref\b([^>]*)>/gi)) {
    const attrs = attributes(match[1]);
    if (!attrs.idref) continue;
    spine.push({ idref: attrs.idref, linear: (attrs.linear || "yes").toLowerCase() !== "no" });
  }
  const title = decodeHtmlEntities(xml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title\s*>/i)?.[1] ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const creators = [...xml.matchAll(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator\s*>/gi)]
    .map((match) => decodeHtmlEntities(match[1]).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return { title, creators, items: manifest, spine };
}

function resolveHref(opfPath: string, href: string): string {
  const clean = href.split("#")[0].trim();
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    /* keep the raw href when it is not valid percent-encoding */
  }
  const dir = path.posix.dirname(opfPath);
  const joined = decoded.startsWith("/") ? decoded.slice(1) : path.posix.join(dir === "." ? "" : dir, decoded);
  return joined.replace(/\/{2,}/g, "/");
}

function readEntryText(buf: Buffer, entry: ZipEntry): string {
  return readZipEntry(buf, entry).toString("utf8").replace(/^\uFEFF/, "");
}

/** Ordered, structured text for one EPUB file. */
export function extractEpubText(absPath: string): EpubExtract {
  if (!fs.existsSync(absPath)) throw new Error(`EPUB not found: ${absPath}`);
  const buf = fs.readFileSync(absPath);
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
    // Some files are plain XHTML/HTML renamed to .epub; accept that honestly.
    const head = buf.toString("utf8", 0, Math.min(2048, buf.length)).trimStart().toLowerCase();
    if (head.startsWith("<?xml") || head.startsWith("<!doctype html") || head.startsWith("<html")) {
      const text = xhtmlToStructuredText(buf.toString("utf8"));
      if (!text) throw new Error("EPUB contains no extractable text");
      return { text, chapters: 1, title: "", creators: [], skippedNonLinear: 0, emptyDocuments: [] };
    }
    throw new Error("not an EPUB container (zip local header missing)");
  }
  const entries = listZipEntries(buf, { maxTotalBytes: 256 * 1024 * 1024, maxEntryBytes: 64 * 1024 * 1024 });
  const container = findZipEntry(entries, "META-INF/container.xml");
  if (!container) throw new Error("EPUB has no META-INF/container.xml");
  const opfPath = opfPathFromContainer(readEntryText(buf, container));
  const opfEntry = findZipEntry(entries, opfPath);
  if (!opfEntry) throw new Error(`EPUB package document not found in container: ${opfPath}`);
  const opf = parseOpf(readEntryText(buf, opfEntry));

  const parts: string[] = [];
  const emptyDocuments: string[] = [];
  let chapters = 0;
  let skippedNonLinear = 0;
  let chars = 0;
  for (const ref of opf.spine) {
    const item = opf.items.get(ref.idref);
    if (!item) continue;
    if (!ref.linear) { skippedNonLinear += 1; continue; }
    const resolved = resolveHref(opfPath, item.href);
    const entry = findZipEntry(entries, resolved);
    if (!entry) { emptyDocuments.push(`${resolved} (missing from container)`); continue; }
    const text = xhtmlToStructuredText(readEntryText(buf, entry));
    if (!text) { emptyDocuments.push(resolved); continue; }
    parts.push(text);
    chapters += 1;
    chars += text.length;
    if (chars > MAX_EXTRACT_CHARS) {
      throw new Error(`EPUB extracts to more than ${MAX_EXTRACT_CHARS} characters — split the book before ingesting`);
    }
  }
  if (!parts.length) throw new Error("EPUB spine produced no text (all documents empty)");
  return {
    text: parts.join("\n\n"),
    chapters,
    title: opf.title,
    creators: opf.creators,
    skippedNonLinear,
    emptyDocuments,
  };
}

export interface EpubIngestResult extends PdfIngestResult {
  title: string;
  creators: string[];
  /** Spine documents that produced text (same number as `pages` for an EPUB). */
  chapters: number;
  skippedNonLinear: number;
  emptyDocuments: string[];
}

/**
 * EPUB → hybrid chunks + coverage brief, sharing the PDF corpus/coverage plumbing
 * so a resume, a carry section and the `resumeCorpus=` handoff behave identically.
 */
export function prepareEpubIngest(absPath: string, opts?: StructuredIngestOptions): EpubIngestResult {
  const epub = extractEpubText(absPath);
  const header = epub.title
    ? `EPUB: ${absPath}\ntitle: ${epub.title}${epub.creators.length ? ` · author: ${epub.creators.join(", ")}` : ""}`
    : `EPUB: ${absPath}`;
  const result = prepareStructuredIngest({
    text: epub.text,
    units: epub.chapters,
    unitLabel: "chapters",
    sourcePath: absPath,
    header,
    opts,
  });
  return {
    ...result,
    title: epub.title,
    creators: epub.creators,
    chapters: epub.chapters,
    skippedNonLinear: epub.skippedNonLinear,
    emptyDocuments: epub.emptyDocuments,
  };
}

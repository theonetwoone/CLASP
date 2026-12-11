// Document chunking for PDF/text ingest.
//
// Two strategies:
// 1) overlappingChunks — legacy fixed char windows with overlap markers
// 2) hybridStructureChunks — Docling HybridChunker–inspired:
//    heading hierarchy → pack peers under a heading → split oversized → merge
//    undersized peers. No DoclingDocument (we only have plain text from pdf-parse),
//    but the same structural intent.
//
// Full-doc digest: selectCoveragePack never head-truncates silently — sequential
// passes with an explicit resume cursor, plus a TOC of the whole document.

export interface OverlapChunk {
  index: number;
  total: number;
  start: number;
  end: number;
  overlapPrev: { start: number; end: number } | null;
  overlapNext: { start: number; end: number } | null;
  uniqueStart: number;
  uniqueEnd: number;
  markedText: string;
}

export interface ChunkOptions {
  size?: number;
  overlap?: number;
}

/**
 * Split text into overlapping windows. Each window is annotated so overlapping
 * spans are explicit — count unique cores once when distilling.
 */
export function overlappingChunks(text: string, opts: ChunkOptions = {}): OverlapChunk[] {
  const size = Math.max(200, opts.size ?? 3500);
  const overlap = Math.min(Math.floor(size / 2), Math.max(0, opts.overlap ?? 500));
  const step = Math.max(1, size - overlap);
  const raw = String(text ?? "");
  if (!raw.trim()) return [];

  const windows: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < raw.length; start += step) {
    const end = Math.min(raw.length, start + size);
    windows.push({ start, end });
    if (end >= raw.length) break;
  }

  const total = windows.length;
  return windows.map((w, i) => {
    const prev = i > 0 ? windows[i - 1] : null;
    const next = i < total - 1 ? windows[i + 1] : null;
    const overlapPrev =
      prev && w.start < prev.end
        ? { start: w.start, end: Math.min(w.end, prev.end) }
        : null;
    const overlapNext =
      next && next.start < w.end
        ? { start: Math.max(w.start, next.start), end: w.end }
        : null;
    const uniqueStart = overlapPrev ? overlapPrev.end : w.start;
    const uniqueEnd = overlapNext ? overlapNext.start : w.end;

    const slice = (a: number, b: number) => raw.slice(a, b);
    const parts: string[] = [
      `### CHUNK ${i + 1}/${total}`,
      `span: chars [${w.start}, ${w.end}) of document`,
      overlapPrev
        ? `OVERLAP_WITH_PREV: chars [${overlapPrev.start}, ${overlapPrev.end}) — already in chunk ${i}; do NOT give extra weight`
        : `OVERLAP_WITH_PREV: none`,
      overlapNext
        ? `OVERLAP_WITH_NEXT: chars [${overlapNext.start}, ${overlapNext.end}) — also in chunk ${i + 2}; weight the UNIQUE core once`
        : `OVERLAP_WITH_NEXT: none`,
      `UNIQUE_CORE: chars [${uniqueStart}, ${uniqueEnd})`,
      ``,
      `<<<OVERLAP_PREV>>>`,
      overlapPrev ? slice(overlapPrev.start, overlapPrev.end) : "",
      `<<<END_OVERLAP_PREV / UNIQUE_CORE>>>`,
      slice(uniqueStart, uniqueEnd),
      `<<<END_UNIQUE / OVERLAP_NEXT>>>`,
      overlapNext ? slice(overlapNext.start, overlapNext.end) : "",
      `<<<END_OVERLAP_NEXT>>>`,
    ];

    return {
      index: i,
      total,
      start: w.start,
      end: w.end,
      overlapPrev,
      overlapNext,
      uniqueStart,
      uniqueEnd,
      markedText: parts.join("\n"),
    };
  });
}

/** Join marked chunks into one brief body with a weight rule header. */
export function renderOverlapCorpus(chunks: OverlapChunk[], title: string): string {
  if (!chunks.length) return `${title}\n\n(empty)`;
  return [
    title,
    "",
    "## Overlap weight rule",
    "Chunks share overlapping windows so context is not cut mid-thought.",
    "When distilling: treat OVERLAP_* spans as context only — extract facts/skills",
    "from UNIQUE_CORE once. Seeing the same sentence in two chunks is NOT two votes.",
    "",
    ...chunks.map((c) => c.markedText),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Hybrid structure chunking (Docling HybridChunker–inspired, plain-text)
// ---------------------------------------------------------------------------

export interface HybridChunk {
  index: number;
  total: number;
  /** Section heading breadcrumb (Docling contextualize). */
  headingPath: string[];
  /**
   * Heading level for each entry of headingPath, parallel to it (1 = top).
   * Always strictly increasing: an ancestor is always shallower than its
   * child. Exposed so a caller can assert the address invariant instead of
   * re-parsing the breadcrumb.
   */
  headingLevels: number[];
  text: string;
  start: number;
  end: number;
  /** Heading path + body for the distillation brief. */
  markedText: string;
}

export interface HybridChunkOptions {
  /** Soft max chars per chunk (~ Docling max_tokens * ~4). Default 2800. */
  maxChars?: number;
  /** Merge undersized successive peers with the same heading path. Default true. */
  mergePeers?: boolean;
}

/**
 * A heading line is a label, not a sentence.
 *
 * Measured on real PDFs in the capsule test corpus: a bank-training handout opens
 * with "31 March, deposited 1 April:" and a recipe opens with "2. Tilsæt kødet og
 * steg 5 min og pres evt. klumper ud med en gaffel.", and a 577-page book contains
 * "Chapter 1. Maybe on the smallest screens we would like a close-up of the scone
 * with a generous". Every one of those was detected as a heading, so the body was
 * filed under a bogus breadcrumb and the address a capsule inherits was wrong.
 *
 * Returns false for an empty remainder: a bare label ("Part 1", "1.") is a heading.
 */
function looksLikeProse(remainder: string): boolean {
  const text = String(remainder || "").trim().replace(/^[.:)\-–—]\s*/, "");
  if (!text) return false;
  if (/[:;,]$/.test(text)) return true;
  if (/\.$/.test(text) && text.split(/\s+/).length > 5) return true;
  // A sentence boundary is punctuation followed by a new sentence. The period of a
  // SECTION NUMBER is not one: "1. Reframing the problem" and "10. Measuring
  // reconstruction quality" are headings, and reading "1." as a sentence end rejected
  // every single-digit numbered heading — the nesting check below exists because of it.
  // A period directly after a digit therefore does not count, while the period in
  // "Steg 5. Server det varmt." still does.
  for (const match of text.matchAll(/[.!?]\s+["'(A-Z0-9]/g)) {
    if (match.index === undefined) continue;
    if (match.index > 0 && /\d/.test(text[match.index - 1])) continue;
    return true;
  }
  return text.split(/\s+/).length > 10;
}

function isHeadingLine(line: string): { level: number; title: string } | null {
  const t = line.trim();
  if (!t || t.length > 160) return null;
  // TOC / index noise: dotted leaders, tab+page, or "Chapter … 317" page tails.
  if (isLikelyTocOrIndexLine(t)) return null;
  const md = t.match(/^(#{1,6})\s+(.+)$/);
  if (md) return { level: md[1].length, title: md[2].trim() };
  if (/^(chapter|part|section|appendix)\s+[\dIVXLCDM]+([.:)\s].*)?$/i.test(t)) {
    if (!looksLikeProse(t.replace(/^(chapter|part|section|appendix)\s+[\dIVXLCDM]+/i, ""))) {
      return { level: 1, title: t };
    }
  }
  // Numbered heading: depth comes from the NUMBERING ITSELF ("1" → 1,
  // "1.1" → 2, "3.2.1" → 3). Counting every dot in the line used to inflate the
  // level whenever the title ended in a sentence period — "2.3 CSA2 (…)." read
  // as level 3 because of its trailing full stop.
  // The numbering may be closed by a period, colon or paren ("1. Signals and
  // noise", "2) Working"), which the pattern used to reject outright: a book
  // numbered "1. Title" got no headings at all, so every section merged under one
  // breadcrumb and the capsule addresses lost their structure. Segments are capped
  // at three digits so a sentence opening with a year ("2020. Something happened")
  // is not read as numbering.
  const numbered = t.match(/^(\d{1,3}(?:\.\d{1,3}){0,3})[.):]?\s+[A-Z].{2,100}$/);
  // A tab directly after the numbering is list layout, not a label: PDF and HTML
  // lists render as "2.\tThe animation-duration value (1 second)", which is an item
  // of a list under some other heading, not a heading of its own.
  const listItem = /^\d{1,3}(?:\.\d{1,3}){0,3}[.):]?[^\S\n]*\t/.test(t);
  if (numbered && !listItem && t.length < 120 && !looksLikeProse(t.slice(numbered[1].length))) {
    return { level: Math.min(4, numbered[1].split(".").length), title: t };
  }
  // Short ALL-CAPS title lines (manual/book style) — avoid shouting paragraphs.
  // Depth is 1, not 2: these documents have no markdown for the level above, and
  // a fabricated level 2 made each sibling nest inside the previous one
  // ("B0 - CUE › B1 - GRASP"), which corrupted the address and defeated peer
  // merging further down.
  if (
    t.length >= 8 &&
    t.length <= 80 &&
    /^[A-Z0-9][A-Z0-9 \-/&:']+$/.test(t) &&
    /[A-Z]/.test(t) &&
    !/[a-z]/.test(t)
  ) {
    return { level: 1, title: t };
  }
  return null;
}

/** PDF TOC / contents lines confuse hybrid heading paths (wrong chapter labels). */
function isLikelyTocOrIndexLine(t: string): boolean {
  if (/\.{3,}|·{3,}|…{2,}|_{4,}/.test(t)) return true;
  if (/\t\s*\d{1,4}\s*$/.test(t)) return true;
  // "Chapter 10: Responsive Images 317" or title + wide spaces + page
  if (
    /^(chapter|part|section|appendix)\b/i.test(t) &&
    /\s\d{1,4}\s*$/.test(t) &&
    (/\t/.test(t) || /\s{2,}\d{1,4}\s*$/.test(t))
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Contents blocks — a table of contents is a RUN, not a line
// ---------------------------------------------------------------------------
//
// `isLikelyTocOrIndexLine` above is per line and word-blind, so it only catches
// leader-dotted rows, tab+page rows, and "Chapter … 317" tails. A contents row
// with no leaders sails through and becomes a heading, and — being the first
// heading — a heading-path ANCESTOR that every later chunk inherits. Measured on
// the final-abstraction report (tmp/pdfs/benchmark-audit/final.txt, and the same
// block in tmp/pdfs/CLASP_FINAL_ABSTRACTION.txt:22-32):
//
//     Contents
//     FOUNDATION & ARCHITECTURE VALIDATION & DELIVERY
//     01  Reframing the problem 11  An optimization objective
//     ...
//     10  Measuring reconstruction quality 20  References
//
// The root breadcrumb of all 74 chunks was `10  Measuring reconstruction quality
// 20  References`: the address a model reads to decide where it is was a contents
// row. A two-column contents page flattens into `section title page-next-section
// title`, which is why the line ends in a TITLE and not in a page number.
//
// The shape, not the words: an extracted contents page is a RUN of consecutive
// rows, each carrying a page-like number, dense enough that it cannot be prose and
// structured consistently (its rows share a numeric shape). So a line is only ever
// condemned as navigation together with an eligible run of its neighbours — one
// line of body text that happens to end in a number can never be swallowed, and
// neither can a lone numbered document heading.

/**
 * A "page-like" tail. One page (`317`), a range (`12-14`), a page list (`212, 213`,
 * which is how an index cites two pages) or a roman numeral (`xiv`) — never a
 * decimal like `1.2`, and never followed by more text. Trailing punctuation
 * ("7." / "7:" / "7)") is allowed because reflowed rows carry it.
 */
const PAGE_TOKEN =
  /(?:^|\s)\d{1,4}(?:\s*[-\u2013\u2014]\s*\d{1,4})?(?:\s*,\s*\d{1,4})*["'\u201d\u2019]?[.)\]]?\s*$|(?:^|\s)[ivxlcdm]{1,7}["'\u201d\u2019]?[.)\]]?\s*$/i;

/** A section/part number that opens a row: `10`, `3.2`, `1.2.3`, `2.`. */
const SECTION_OPEN = /^(\d{1,3}(?:\.\d{1,3}){0,2})[.):]?\s+\S/;

/** Dot leaders are already handled per line; they are not the run signal either. */
const LEADERS = /\.{3,}|\u00b7{3,}|\u2026{2,}|_{4,}/;

/**
 * Is this line shaped like one row of an extracted contents page? Note that this is
 * only the per-line shape: a line is never condemned by it alone, only as part of an
 * eligible run (see detectContentsBlocks).
 *
 * Three shapes qualify, and all of them need a page-like number somewhere, not an
 * empty tail:
 *  a) single-column row — a title ending in a page-like tail with a DIGIT later in
 *     the line (`1 Introduction 5`, `Preface \txxv`). A digit is required: without it
 *     `31 March, deposited 1 April:` and `2. Tilsæt kødet … steg 5 min` would qualify,
 *     and the corpus measured those as body prose.
 *  b) a row whose own trailing page number was lost to extraction but which opens
 *     with a section number AND clearly leads with a TOC column — either the page
 *     column is set off by two spaces / a tab (`1  Signals and noise  12`) or the
 *     next adjacent line is another row (a wrapped title). The second reading is
 *     what a lone numbered heading in body text cannot fake, and it is allowed only
 *     inside an eligible run.
 *  c) a two-column row, whose LAST column is the next section's title rather than
 *     its own page number (`10  Measuring reconstruction quality 20  References` —
 *     this is the row that produced the defect). It carries two numeric groups of
 *     agreeing width, and the text after the second one must be a title, not a
 *     sentence continuation.
 */
function isContentsRowLine(line: string, nextLine: string, nextIsRow: boolean): boolean {
  const t = line.trim();
  if (!t || t.length > 160) return false;
  // Already known single-line noise (leaders, tab+page, "Chapter … 317").
  if (isLikelyTocOrIndexLine(t)) return false;
  const groups = t.match(/\d+/g);
  if (!groups || groups.length < 2) return false;
  const hasDigits = /\d/.test(t);

  const stripped = t.replace(LEADERS, " ").trim();
  if (!PAGE_TOKEN.test(stripped)) {
    // Shape (c): the last column is a title, so the row has no page tail at all. The
    // two numbers must agree in width (both 1-2 or both 3-4 digits), which keeps
    // `4 + 2 Two non-active support planes` (1 and 1) out; the density requirement
    // would keep such a line out of a run anyway.
    const three = stripped.match(/^(\d{1,4})\s+(.*?)\s+(\d{1,4})\s+[^0-9]{2,}$/);
    if (three && three[2].split(/\s+/).length >= 2) {
      const width = (g: string) => (g.length >= 3 ? 3 : 1);
      if (width(three[1]) === width(three[3])) return true;
    }
    // Shape (b).
    if (!SECTION_OPEN.test(stripped) || !hasDigits) return false;
    const setOff = t.includes("\t") || /\s{2,}/.test(t);
    if (!setOff && !(nextIsRow && t.length <= 80)) return false;
    return true;
  }

  // Shape (a): a real title before the page tail. Two words is the floor measured
  // on the corpus — `Part 1: The Fundamentals of Responsive Web Design \t1` and
  // `Chapter 3: Media and Container Queries \t61` are rows, while a heading whose
  // title is one word (`4 + 2`) is not.
  const head = stripped.replace(PAGE_TOKEN, " ").replace(LEADERS, " ").trim();
  if (head.split(/\s+/).filter(Boolean).length < 2) return false;
  if (!hasDigits) return false;
  // The tail must be a PAGE column, not the number of a section whose title
  // continues: `1. Introduction 5` is a heading (`Introduction 5` is not a title
  // with its own page number), `Part 1: The Fundamentals … 1` is a row.
  return /\d/.test(head.replace(SECTION_OPEN, " "));
}

/** A contents row whose title wrapped onto the next physical line. */
function isWrappedRowStart(prevLine: string, nextLine: string): boolean {
  const p = prevLine.trim();
  const n = nextLine.trim();
  return (
    p.length >= 8 &&
    p.length <= 80 &&
    p.split(/\s+/).length <= 12 &&
    !/\d/.test(p) &&
    /[A-Za-z]$/.test(p) &&
    n.split(/\s+/).filter(Boolean).length >= 3 &&
    PAGE_TOKEN.test(n) &&
    /\d/.test(n)
  );
}

export interface ContentsBlock {
  /** Inclusive-exclusive line index range, blank and banner lines included. */
  startLine: number;
  endLine: number;
  /** How many lines of the range are contents rows. */
  rowLines: number;
  /**
   * Last line that belongs to the block's own text. A contents block ENDS at its last
   * row, so a heading printed directly under a contents page (`10. Measuring
   * reconstruction quality` follows `20  References` in the real document) stays a
   * body heading instead of being absorbed as block text.
   */
  contentEndLine: number;
}

/**
 * Thresholds, measured rather than imagined.
 *
 * The real defect block (tmp/pdfs/benchmark-audit/final.txt:22-31; the same page in
 * CLASP_FINAL_ABSTRACTION.txt:23-32) is TEN rows in 10-12 lines: rows fill 83-100%
 * of the block. The 577-page responsive-web-design PDF's contents pages
 * (tmp/…, "-- 8 of 577 --" page banners inside a 320-row block) are the sparse case:
 * the banner line is the only filler, so measured density stays near 90%.
 *
 * MIN_ROWS = 4: three running headers or three numbered labels are a plausible
 * accident; nothing in the corpus that is really a contents block is shorter than
 * the ten-row page above (a part-title page contributes its rows in one block with
 * the rest of the contents).
 * MIN_DENSITY = 0.6: a run has to be predominantly rows, so prose that happens to
 * carry numbers cannot qualify no matter how it is spaced, while the banner-laden
 * book contents (≈0.9) and the defect block (≥0.83) both pass. Anything rejected
 * keeps the old behaviour line by line — a false negative is a wrong breadcrumb,
 * a false positive deletes text, and the text is the artefact.
 */
export const CONTENTS_BLOCK_MIN_ROWS = 4;
export const CONTENTS_BLOCK_MIN_DENSITY = 0.6;

/** Lines we may scan across while one contents row follows another: blank lines,
 *  page banners ("-- 8 of 577 --", "===== PAGE 2 ====="), and short non-numeric
 *  headings that column headers of a two-column contents page are made of
 *  ("FOUNDATION & ARCHITECTURE   VALIDATION & DELIVERY"). */
const CONTENTS_FILLER_MAX_CHARS = 60;
const CONTENTS_MAX_FILLER = 3;

function isContentsFillerLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (t.length > CONTENTS_FILLER_MAX_CHARS) return false;
  if (/\d/.test(t)) return false;
  return (
    /^[-\u2013\u2014_*\s]*$/.test(t) ||
    /^[-=]{2,}.*[-=]{2,}$/.test(t) ||
    /^[^a-z]*$/.test(t)
  );
}

/**
 * Detect contents blocks as runs of contents-row lines.
 *
 * Lines outside a block are untouched, so a document with no contents page gets
 * byte-identical chunking to before. Lines inside a block are navigation: they never
 * become headings. Lines of a block that are NOT rows (a standalone page number, a
 * stray sentence, a page banner) are kept in the chunk text — navigation text is
 * only removed when the row itself supplies nothing but a title and a page number;
 * see the RawBlock build in hybridStructureChunks for which side of that line each
 * run of lines lands on.
 */
export function detectContentsBlocks(raw: string): ContentsBlock[] {
  const lines = raw.split("\n");
  const n = lines.length;
  const rows: boolean[] = new Array(n).fill(false);
  const wrapped: boolean[] = new Array(n).fill(false);
  const nextIsRowOf = (i: number): boolean =>
    i + 1 < n && isContentsRowLine(lines[i + 1], i + 2 < n ? lines[i + 2] : "", false);

  for (let i = 0; i < n; i += 1) {
    if (isContentsRowLine(lines[i], i + 1 < n ? lines[i + 1] : "", nextIsRowOf(i))) rows[i] = true;
    if (i + 1 < n && isWrappedRowStart(lines[i], lines[i + 1])) wrapped[i] = true;
  }

  /** Two adjacent lines may hold one row (title wrapped onto its page number). */
  const covered = (i: number): boolean => rows[i] || wrapped[i] || (i > 0 && wrapped[i - 1]);

  const out: ContentsBlock[] = [];
  for (let i = 0; i < n; i += 1) {
    if (!rows[i]) continue;
    // Extend while rows keep appearing, tolerating up to CONTENTS_MAX_FILLER
    // non-row lines at a time (blank line, page banner, column header). A filler
    // run longer than that ends the block.
    let last = i;
    let j = i + 1;
    let filler = 0;
    while (j < n && filler <= CONTENTS_MAX_FILLER) {
      if (covered(j)) {
        last = j;
        filler = 0;
      } else if (isContentsFillerLine(lines[j])) {
        filler += 1;
      } else {
        break;
      }
      j += 1;
    }
    const endLine = last + 1;
    const rowLines = rows.slice(i, endLine).filter(Boolean).length;
    if (rowLines >= CONTENTS_BLOCK_MIN_ROWS && rowLines / (endLine - i) >= CONTENTS_BLOCK_MIN_DENSITY) {
      // The block's TEXT ends with its last row. The range above may have reached one
      // line further while looking for a continued run; a column header or a body
      // heading that happens to sit against the last row stays out of the block and
      // keeps its own life as text (see RawBlock.isNavigation).
      out.push({ startLine: i, endLine, rowLines, contentEndLine: last + 1 });
    }
    i = last;
  }
  return out;
}

/**
 * Per-line marks for one document. `inBlock` is what the chunker obeys: every line
 * of a contents block is navigation, so none of them can become a heading or a
 * heading-path ancestor. `drop` is the finer classification the block verdict is
 * built from — a row that is a title plus a page number is mechanical, while a bare
 * page number or a stray sentence inside the block is text. The chunker keeps the
 * whole block (see RawBlock.isNavigation), so `drop` decides nothing today; it is
 * reported so a caller can tell a real contents row from text that merely fell
 * inside a contents page, and prototype/toc-revert.cjs mutates the branch below.
 */
export interface ContentsLineMarks {
  inBlock: boolean;
  drop: boolean;
}

export function markContentsLines(raw: string): ContentsLineMarks[] {
  const lines = raw.split("\n");
  const marks: ContentsLineMarks[] = lines.map(() => ({ inBlock: false, drop: false }));
  const blocks = detectContentsBlocks(raw);
  if (!blocks.length) return marks;
  for (const block of blocks) {
    for (let i = block.startLine; i < block.endLine; i += 1) marks[i].inBlock = true;
    for (let i = block.startLine; i < block.endLine; i += 1) {
      const next = i + 1 < lines.length ? lines[i + 1] : "";
      const nextIsRow = i + 2 < lines.length ? isContentsRowLine(lines[i + 2], "", false) : false;
      marks[i].drop = isContentsRowLine(lines[i], next, nextIsRow) || isWrappedRowStart(lines[i], next);
      if (marks[i].drop) continue;
      // Not a row: it is a heading-shaped line only by accident of the extractor.
      // A standalone page number ("2") matches nothing here and stays text.
      const bareNumber = /^\d{1,4}$/.test(lines[i].trim());
      marks[i].drop = !bareNumber && isHeadingLine(lines[i]) !== null;
    }
  }
  return marks;
}

interface RawBlock {
  kind: "heading" | "body";
  level: number;
  text: string;
  start: number;
  end: number;
  /** Body blocks only: the exact source range of each line, so a split piece can
   *  report the range that really holds its text. */
  lines?: Array<{ start: number; end: number }>;
  /**
   * Navigation block (a contents block): its lines stay together as one piece so a
   * split can never separate a contents row from the page number it belongs to.
   */
  isNavigation?: boolean;
}

/** A piece of a block, with the source range it was cut from. */
interface BlockPiece {
  text: string;
  start: number;
  end: number;
}

function splitBlockToFit(raw: string, block: RawBlock, maxChars: number): BlockPiece[] {
  const lines = block.lines ?? [];
  // A contents block is ONE atomic piece: its rows are the document's map, and
  // splitting them across chunks would leave a chunk whose text is half a contents
  // page with no way to tell which page numbers belong to which title.
  if (!lines.length || block.isNavigation || block.text.length <= maxChars) {
    // Text is the slice, never a re-joined copy: the brief prints the range, the
    // digest is taken over the text, and the reconstruction probe reopens the
    // range. Any difference between them is a defect waiting to surface.
    return [{ text: raw.slice(block.start, block.end), start: block.start, end: block.end }];
  }
  const out: BlockPiece[] = [];
  let index = 0;
  while (index < lines.length) {
    const first = lines[index];
    const width = first.end - first.start;
    if (width > maxChars) {
      for (let at = first.start; at < first.end; at += maxChars) {
        const stop = Math.min(first.end, at + maxChars);
        out.push({ text: raw.slice(at, stop), start: at, end: stop });
      }
      index += 1;
      continue;
    }
    let end = index;
    let chars = 0;
    while (end < lines.length) {
      const len = lines[end].end - lines[end].start;
      if (end > index && chars + len + 1 > maxChars) break;
      chars += len + 1;
      end += 1;
    }
    const start = lines[index].start;
    const stop = lines[end - 1].end;
    out.push({ text: raw.slice(start, stop), start, end: stop });
    index = end;
  }
  return out;
}

function headingKey(path: string[]): string {
  return path.join(" › ");
}

function markHybrid(
  index: number,
  total: number,
  path: string[],
  text: string,
  range: { start: number; end: number },
): string {
  const breadcrumb = path.length ? path.join(" › ") : "(document root)";
  return [
    `### CHUNK ${index + 1}/${total}`,
    `heading: ${breadcrumb}`,
    // The chunk's exact character range in the source. Without it a capsule author
    // has only heading text to cite, so a source map cannot name the bytes it was
    // built from and nothing downstream can reopen them.
    `source: chars ${range.start}-${range.end}`,
    ``,
    text.trim(),
  ].join("\n");
}

/**
 * Structure-aware chunking inspired by Docling HybridChunker:
 * headings → pack body under heading until maxChars → split oversized → merge peers.
 */
export function hybridStructureChunks(
  text: string,
  opts: HybridChunkOptions = {},
): HybridChunk[] {
  const maxChars = Math.max(400, opts.maxChars ?? 2800);
  const mergePeers = opts.mergePeers !== false;
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) return [];

  // Prefer form-feed as page break; also keep blank-line paragraphs.
  const lines = raw.split("\n");
  // Contents blocks are marked BEFORE the scan: the marks are per source line, so
  // this is the one place that decides which lines are the document's own navigation.
  // With the marks empty this loop behaves exactly as it did before.
  const contentsMarks = markContentsLines(raw);
  const blocks: RawBlock[] = [];
  let offset = 0;
  let paraBuf: string[] = [];
  let paraRanges: Array<{ start: number; end: number }> = [];
  let paraStart = 0;
  /** Open fenced-code marker character ("`" or "~"), or null when not in a block. */
  let fence: string | null = null;
  // Character offset of the first character of every line, computed once so a
  // navigation block's source range can be derived without re-walking the text.
  const lineStarts: number[] = new Array(lines.length);
  {
    let at = 0;
    for (let i = 0; i < lines.length; i += 1) {
      lineStarts[i] = at;
      at += lines[i].length + (i < lines.length - 1 ? 1 : 0);
    }
  }
  /** First line of each contents block → the last line that block's TEXT reaches
   *  (its raw range may end on a heading; see ContentsBlock.contentEndLine). */
  const contentEndByLine = new Map<number, number>();
  for (const block of detectContentsBlocks(raw)) contentEndByLine.set(block.startLine, block.contentEndLine);
  /** Line range of the contents block being collected (null when between blocks). */
  let navStartLine: number | null = null;
  let navLastLine = 0;
  const flushPara = () => {
    const body = paraBuf.join("\n").trim();
    if (body) {
      const start = paraStart;
      const end = offset;
      blocks.push({ kind: "body", level: 0, text: body, start, end, lines: paraRanges });
    }
    paraBuf = [];
    paraRanges = [];
  };

  // One navigation piece per contents block, emitted where the block sits in the
  // source so it stays in document order and in its own chunk. Its text is the exact
  // source slice of the block — nothing is deleted, so the map is still retrievable;
  // it is simply not a heading and not an ancestor of one.
  const flushNavigation = () => {
    if (navStartLine === null) return;
    const first = navStartLine;
    const stop = navLastLine;
    const start = lineStarts[first];
    // End the range at the last character of the last row — not one newline further.
    // The extra byte is invisible in a trimmed slice but it is part of what callers
    // hash and reopen, so it stays out of the range.
    const end = lineStarts[stop] + lines[stop].length;
    const body = raw.slice(start, end).trim();
    if (body) {
      blocks.push({ kind: "body", level: 0, text: body, start, end, isNavigation: true });
    }
    navStartLine = null;
    navLastLine = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineStart = offset;
    offset += line.length + (i < lines.length - 1 ? 1 : 0);
    const mark = contentsMarks[i];

    // A contents block is the document's map, not its text. Its lines never become
    // headings and never become a heading-path ancestor: the whole block is
    // collected into ONE navigation body at this point in the source, so the body's
    // own headings (or no path at all) address the chunks and the contents keeps a
    // chunk of its own. Content is not lost — the block is navigation, and a
    // navigation block is text like any other once it is not a heading; the only
    // lines of it that could be removed without cost are the mechanical rows, and
    // removing them would drop the two TOC entries the project's own report measured
    // as missing from every chunk body. So they stay.
    if (mark.inBlock) {
      flushPara();
      if (navStartLine === null) {
        navStartLine = i;
        navLastLine = (contentEndByLine.get(i) ?? i + 1) - 1;
      }
      continue;
    }
    flushNavigation();

    // A fenced code block is ONE atomic body. Blank lines inside it are not
    // paragraph breaks, and a line inside it is never a heading — a shell
    // "# comment" or a YAML key must not become a section. Splitting on blank
    // lines used to leave chunks holding half a block, and sometimes a chunk
    // that was nothing but "```bash", which costs a model call and carries no
    // reconstructable content. Measured on tmp/hermes-agent-audit/AGENTS.md:
    // 25 blocks in the source produced 10 chunks with a half-open fence.
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!paraBuf.length) paraStart = lineStart;
      paraBuf.push(line);
      paraRanges.push({ start: lineStart, end: lineStart + line.length });
      if (fenceMatch && fenceMatch[1][0] === fence) {
        fence = null;
        flushPara();
      }
      continue;
    }
    if (fenceMatch) {
      // Keep the introducing prose paragraph separate from the block. A fence also
      // closes a contents block: code never continues a contents page.
      flushNavigation();
      flushPara();
      fence = fenceMatch[1][0];
      paraStart = lineStart;
      paraBuf.push(line);
      paraRanges.push({ start: lineStart, end: lineStart + line.length });
      continue;
    }

    if (line === "\f" || line.trim() === "\f") {
      flushNavigation();
      flushPara();
      continue;
    }
    const h = isHeadingLine(line);
    if (h) {
      // A heading closes any navigation being collected: the contents chunk is
      // emitted here, before the heading is pushed, so the block can never be
      // filed UNDER a body heading — a contents page addresses nothing, so its
      // chunk sits at the document root. It also closes the paragraph in both the
      // "heading straight after a blank line" and "heading straight after body"
      // cases, which is why this is one branch instead of two.
      flushNavigation();
      flushPara();
      blocks.push({
        kind: "heading",
        level: h.level,
        text: h.title,
        start: lineStart,
        end: lineStart + line.length,
      });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      continue;
    }
    if (!paraBuf.length) paraStart = lineStart;
    paraBuf.push(line);
      paraRanges.push({ start: lineStart, end: lineStart + line.length });
  }
  flushNavigation();
  flushPara();

  type Draft = {
    headingPath: string[];
    headingLevels: number[];
    text: string;
    start: number;
    end: number;
    /** True when this chunk is a contents block (the document's map). */
    isNavigation: boolean;
  };
  const drafts: Draft[] = [];
  /** Ancestors of the current heading, each with the level it was reported at. */
  const path: Array<{ level: number; text: string }> = [];

  const pushDraft = (d: Draft) => {
    if (!d.text.trim()) return;
    drafts.push(d);
  };

  let cur: Draft | null = null;
  const startCur = (
    entries: Array<{ level: number; text: string }>,
    start: number,
    isNavigation = false,
  ) => {
    cur = {
      headingPath: entries.map((entry) => entry.text),
      headingLevels: entries.map((entry) => entry.level),
      text: "",
      start,
      end: start,
      isNavigation,
    };
  };
  const commitCur = () => {
    if (cur && cur.text.trim()) pushDraft(cur);
    cur = null;
  };

  for (const b of blocks) {
    if (b.kind === "heading") {
      commitCur();
      // Pop by LEVEL, not by array length. The old rule ("while length >
      // level - 1") could not distinguish "this heading has no ancestor at the
      // level above" from "this heading is the parent", so a same-level sibling
      // with no real parent became a CHILD of its predecessor. Comparing levels
      // does: pop every ancestor that is not strictly shallower, then push.
      while (path.length && path[path.length - 1].level >= b.level) path.pop();
      path.push({ level: b.level, text: b.text });
      startCur(path, b.start);
      continue;
    }
    // A navigation block is addressed by nothing: it is the document's map, so it
    // sits at the root exactly like the front matter it came from. Without this the
    // block would inherit whatever heading was last seen — measured on the fixture,
    // the contents chunk was filed under the contents page's own column header.
    if (b.isNavigation) {
      commitCur();
      startCur([], b.start, true);
    }
    const pieces = splitBlockToFit(raw, b, maxChars);
    for (const piece of pieces) {
      if (!cur) startCur(path, piece.start, b.isNavigation === true);
      const c = cur!;
      if (!c.text) {
        c.text = piece.text;
        c.start = piece.start;
        c.end = piece.end;
      } else if ((c.text + "\n\n" + piece.text).length <= maxChars) {
        // Extend the range and re-derive the text from it. Concatenating the piece
        // texts instead inserted a normalised "\n\n" wherever the source had a
        // single newline, so the text stopped being the bytes at the range.
        c.end = piece.end;
        c.text = raw.slice(c.start, c.end);
      } else {
        commitCur();
        cur = {
          headingPath: path.map((entry) => entry.text),
          headingLevels: path.map((entry) => entry.level),
          text: piece.text,
          start: piece.start,
          end: piece.end,
          isNavigation: b.isNavigation === true,
        };
      }
      // If single piece filled the chunk, commit so next piece starts fresh.
      if (cur && cur.text.length >= maxChars * 0.95) commitCur();
    }
    // A contents block is a chunk of its own, so it never borrows room from the
    // paragraph that follows it. Measured on the fixture: left open, the block
    // absorbed the page markers and prose that came after it (chars 752-900 of the
    // source), which is 168 characters of body text filed inside the document's map.
    if (b.isNavigation) commitCur();
  }
  commitCur();

  let merged = drafts;
  if (mergePeers && drafts.length > 1) {
    const out: Draft[] = [];
    const minPeer = Math.floor(maxChars / 3);
    for (const d of drafts) {
      const prev = out[out.length - 1];
      if (
        prev &&
        // The document's map is never merged into a body chunk. Merging takes the
        // text from the joined source range, so a navigation chunk joined to a
        // neighbour would sweep unrelated sections into one chunk and print the map
        // twice — measured on the fixture: the contents page merged with the abstract
        // and its rows appeared in two chunks, which is exactly the "exactly once"
        // contract the check asserts and the addressability the map exists for.
        !prev.isNavigation &&
        !d.isNavigation &&
        headingKey(prev.headingPath) === headingKey(d.headingPath) &&
        prev.text.length < minPeer &&
        (prev.text + "\n\n" + d.text).length <= maxChars
      ) {
        // Take the merged text from the source range rather than rejoining with a
        // normalised separator: the range is what callers reopen and hash.
        prev.text = raw.slice(prev.start, d.end);
        prev.end = d.end;
      } else {
        out.push({ ...d, headingPath: [...d.headingPath], headingLevels: [...d.headingLevels] });
      }
    }
    merged = out;
  }

  const total = merged.length;
  return merged.map((d, i) => ({
    index: i,
    total,
    headingPath: d.headingPath,
    headingLevels: d.headingLevels,
    text: d.text,
    start: d.start,
    end: d.end,
    markedText: markHybrid(i, total, d.headingPath, d.text, { start: d.start, end: d.end }),
  }));
}

export interface CoveragePack {
  /** Chunks included in this brief pass. */
  selected: HybridChunk[];
  /** Next chunk index to resume (=== total when done). */
  nextIndex: number;
  total: number;
  /** Pass number (1-based). */
  pass: number;
  /** Estimated total passes at this budget. */
  totalPasses: number;
  /** Full-document heading map (always, so the editor sees the whole book). */
  toc: string[];
  /** Chars of selected bodies (approx). */
  selectedChars: number;
  done: boolean;
  /** stratified = whole-doc survey; sequential = deep resume. */
  mode: "sequential" | "stratified";
  /** Index of leading overlap chunk from prior pass (sequential resume). */
  overlapChunkIndex?: number;
  /** Heading path that continues into the next unselected chunk. */
  openHeadingPath?: string;
  /** True when pack ends mid-heading (next chunk shares headingPath). */
  straddlesNext: boolean;
}

function chunkHeadingKey(c: HybridChunk): string {
  return c.headingPath.length ? c.headingPath.join("\0") : "";
}

function headingLabel(c: HybridChunk): string {
  return c.headingPath.length ? c.headingPath.join(" › ") : "(root)";
}

function withBoundaryMeta(
  pack: Omit<CoveragePack, "straddlesNext" | "openHeadingPath"> & {
    straddlesNext?: boolean;
    openHeadingPath?: string;
  },
  chunks: HybridChunk[],
): CoveragePack {
  const last = pack.selected[pack.selected.length - 1];
  const next =
    !pack.done && pack.nextIndex < chunks.length ? chunks[pack.nextIndex] : undefined;
  const straddlesNext = !!(
    last &&
    next &&
    chunkHeadingKey(last) &&
    chunkHeadingKey(last) === chunkHeadingKey(next)
  );
  return {
    ...pack,
    straddlesNext,
    openHeadingPath: straddlesNext ? headingLabel(last) : undefined,
  };
}

/**
 * Coverage pack — stratified (whole-doc survey) or sequential (deep resume).
 * chunkFrom=0 defaults to stratified so pass 1 sees beginning→end, not only the front.
 * Sequential resumes prepend one overlap chunk so mid-capsule context is not dropped.
 */
export function selectCoveragePack(
  chunks: HybridChunk[],
  budgetChars: number,
  opts?: { chunkFrom?: number; mode?: "sequential" | "stratified" },
): CoveragePack {
  const total = chunks.length;
  const from = Math.max(0, Math.min(total, opts?.chunkFrom ?? 0));
  const mode: "sequential" | "stratified" =
    opts?.mode === "sequential" || from > 0 ? "sequential" : "stratified";

  const tocMap = new Map<string, number>();
  for (const c of chunks) {
    const key = c.headingPath.length ? c.headingPath.join(" › ") : "(root)";
    tocMap.set(key, (tocMap.get(key) || 0) + 1);
  }
  const toc = [...tocMap.entries()].map(([h, n]) => `- ${h} (${n} chunk${n > 1 ? "s" : ""})`);

  const bodyBudget = Math.max(0, budgetChars - 2_048);
  if (total > from && bodyBudget <= 0) throw new Error("source coverage has no available payload capacity; retain corpus and checkpoint");
  const selected: HybridChunk[] = [];
  let used = 0;

  if (mode === "stratified" && total > 0) {
    // Round-robin across ~16 positional buckets so late chapters appear in pass 1.
    const buckets = Math.min(16, total);
    const byBucket: HybridChunk[][] = Array.from({ length: buckets }, () => []);
    for (let i = 0; i < total; i += 1) {
      const b = Math.min(buckets - 1, Math.floor((i / total) * buckets));
      byBucket[b].push(chunks[i]);
    }
    const cursors = byBucket.map(() => 0);
    let guard = 0;
    while (used < bodyBudget && guard < total * 2) {
      guard += 1;
      let added = false;
      for (let b = 0; b < buckets; b += 1) {
        const list = byBucket[b];
        const idx = cursors[b];
        if (idx >= list.length) continue;
        const c = list[idx];
        cursors[b] = idx + 1;
        const cost = c.markedText.length + 8;
        if (used + cost > bodyBudget) {
          // Try smaller later buckets still.
          continue;
        }
        if (!selected.some((s) => s.index === c.index)) {
          selected.push(c);
          used += cost;
          added = true;
        }
        if (used >= bodyBudget) break;
      }
      if (!added) break;
    }
    selected.sort((a, b) => a.index === b.index ? 0 : a.index - b.index);
    if (!selected.length && total) {
      const remaining = chunks.filter((chunk) => chunk.index >= from);
      const smallest = remaining.slice().sort((a, b) =>
        (a.markedText.length - b.markedText.length) || (a.index - b.index),
      )[0];
      if (!smallest || budgetChars <= 0) {
        throw new Error("no complete source section fits this coverage allocation");
      }
      selected.push(smallest);
      used = smallest.markedText.length + 8;
    }
    const avg = Math.max(1, Math.floor(used / Math.max(1, selected.length)) || bodyBudget);
    const totalPasses = Math.max(1, Math.ceil((total * avg) / bodyBudget) || 1);
    return withBoundaryMeta(
      {
        selected,
        // After survey, deep sequential starts at 0 (agent should use coverageMode=sequential).
        nextIndex: 0,
        total,
        pass: 1,
        totalPasses,
        toc,
        selectedChars: used,
        done: selected.length >= total,
        mode: "stratified",
      },
      chunks,
    );
  }

  let overlapChunkIndex: number | undefined;
  // Mid-capsule continuity: always re-include the previous chunk when resuming.
  if (from > 0 && chunks[from - 1]) {
    const overlap = chunks[from - 1];
    selected.push(overlap);
    used += overlap.markedText.length + 8;
    overlapChunkIndex = overlap.index;
  }

  let i = from;
  for (; i < total; i += 1) {
    const c = chunks[i];
    if (selected.some((s) => s.index === c.index)) continue;
    const cost = c.markedText.length + 8;
    if (used + cost > bodyBudget) break;
    selected.push(c);
    used += cost;
  }
  if (i === from && from < total) {
    const forced = chunks[from];
    if (!forced || budgetChars <= 0) {
      throw new Error("no new complete section fits this coverage allocation; retained corpus remains resumable");
    }
    selected.push(forced);
    used += forced.markedText.length + 8;
    i = from + 1;
  }
  const nextIndex = i;
  const avg = Math.max(1, Math.floor(used / Math.max(1, selected.length)) || bodyBudget);
  const totalPasses = Math.max(1, Math.ceil((total * avg) / bodyBudget) || 1);
  const pass = Math.floor(from / Math.max(1, selected.length || 1)) + 1;
  return withBoundaryMeta(
    {
      selected,
      nextIndex,
      total,
      pass: Math.min(pass, totalPasses),
      totalPasses,
      toc,
      selectedChars: used,
      done: nextIndex >= total,
      mode: "sequential",
      overlapChunkIndex,
    },
    chunks,
  );
}

export function renderHybridCorpus(
  pack: CoveragePack,
  title: string,
  opts?: {
    resumeHint?: string;
    /** Extra carry block (family hint, open fragments, distilled titles). */
    carrySection?: string;
    /** Reopenable address of this corpus, so a capsule can cite its exact slice. */
    sliceHint?: string;
  },
): string {
  const {
    selected,
    toc,
    nextIndex,
    total,
    pass,
    totalPasses,
    done,
    mode,
    overlapChunkIndex,
    openHeadingPath,
    straddlesNext,
  } = pack;
  const span =
    selected.length === 0
      ? "none"
      : `${selected[0].index + 1}…${selected[selected.length - 1].index + 1} (${selected.length} sampled)`;
  const contentLines: string[] = [];
  for (const c of selected) {
    if (overlapChunkIndex !== undefined && c.index === overlapChunkIndex) {
      contentLines.push(
        `### CARRY OVERLAP (chunk ${c.index + 1}/${c.total} — end of previous pack; stitch mid-capsule here)`,
      );
    }
    contentLines.push(c.markedText);
  }
  const parts = [
    title,
    "",
    "## Hybrid structure chunking (Docling-inspired)",
    "Chunks follow heading hierarchy; peers under the same heading are packed/merged.",
    "Digest the UNIQUE body of each chunk — headings are breadcrumb only.",
    "",
    `## Source inventory: ${total} stored chunks. Full index retained in the corpus; headings below belong to this pack.`,
    ...[...new Set(selected.map(chunk => chunk.headingPath.join(" › ") || "(root)"))].map(heading => `- ${heading}`),
    "",
    mode === "stratified"
      ? `## Coverage SURVEY pass · ${span} of ${total} · samples from start→middle→end\nChoose capsule granularity from the source's actual concepts — never from a target count. Do not collapse the book into mega-skills.`
      : `## Coverage pass ${pass}/${Math.max(pass, totalPasses)} · chunks ${span} of ${total}` +
        (done ? " · COMPLETE" : ` · next chunkFrom=${nextIndex}`),
    done
      ? "The final source pack is present; completion still requires retained coverage receipts and semantic audit."
      : "Partial coverage: only the displayed source sections are evidence. The host advances the durable queue; preserve unresolved relationships for the next pack.",
    straddlesNext && openHeadingPath
      ? [
          "",
          `## OPEN AT BOUNDARY — section continues: ${openHeadingPath}`,
          "This pack ends mid-heading; the next sequential pass continues the same section.",
          "Do NOT finalize a capsule that needs the unfinished remainder — wait for the next chunk pack,",
          "then complete Cue/Grasp/Enact/Exact with the stitched context.",
        ].join("\n")
      : "",
    opts?.resumeHint ? `\n${opts.resumeHint}` : "",
    opts?.sliceHint
      ? `Cite the exact slice behind a card as ${opts.sliceHint}#chunk=<n> — the chunk number is printed above each section — ` +
        `so a later run can reopen that source text with evidence_open. The capsule must still stand alone if the source is deleted.`
      : "",
    opts?.carrySection ? `\n${opts.carrySection}` : "",
    "",
    "## CONTENT (this pass only)",
    ...contentLines,
  ];
  return parts.filter((l) => l !== "").join("\n");
}

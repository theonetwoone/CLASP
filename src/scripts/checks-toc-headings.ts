// Checks for the contents-block defect: a PDF table of contents is a RUN of rows,
// and a row that has no dot leaders used to become a heading — and, being first, the
// heading-path ancestor of every chunk in the document.
//
// Measured on the real document (tmp/pdfs/benchmark-audit/final.txt:21-31, and the
// same page in tmp/pdfs/CLASP_FINAL_ABSTRACTION.txt:22-32): the root breadcrumb of
// all 74 chunks was `10  Measuring reconstruction quality 20  References`, a contents
// row. Nothing here reads meaning: the fixtures carry the shape, and every check is a
// structural claim about it.
//
// prototype/run-toc-check.cjs runs this module; prototype/toc-revert.cjs disables the
// detection in the compiled chunk.js and requires these checks to go red.

/** The check callback shape, declared locally so this module has no dependency on
 *  any smoke module (smoke4 is owned by another writer). */
type TocCheckFn = (name: string, ok?: boolean, detail?: string) => void;

const ROW_01 = "01  Reframing the problem 11  An optimization objective";
const ROW_02 = "02  What human memory suggests 12  Practical size targets";
const ROW_03 = "03  The 4+2 reconstruction architecture 13  Evolution through use";
const ROW_04 = "04  Depth and breadth are different 14  Migration from earlier CLASP papers";
const ROW_05 = "05  Narrative and book memory 15  Canonical capsule schema";
const ROW_06 = "06  Skills, tasks, and abilities 16  Failure modes";
const ROW_07 = "07  Information, arguments, and formal knowledge 17  Implementation priorities";
const ROW_08 = "08  Capsule boundaries 18  Final principles";
const ROW_09 = "09  The editorial compiler 19  Conclusion";
const ROW_10 = "10  Measuring reconstruction quality 20  References";

/** A contents page plus a body whose own headings look like the contents rows — the
 *  shape of the real document, whose body has `10. Measuring reconstruction quality`
 *  as a section. The rows deliberately end in a TITLE (`20  References`), which is
 *  what a two-column contents page looks like once the extractor flattens it. Body
 *  sections are blank-line separated, the way a PDF text layer renders them. */
const FIXTURE = [
  "===== PAGE 1 =====",
  "CLASP",
  "FINAL ABSTRACTION",
  "Contents",
  "The paper moves from first principles to the canonical architecture.",
  "FOUNDATION & ARCHITECTURE VALIDATION & DELIVERY",
  ROW_01,
  ROW_02,
  ROW_03,
  ROW_04,
  ROW_05,
  ROW_06,
  ROW_07,
  ROW_08,
  ROW_09,
  ROW_10,
  "",
  "===== PAGE 2 =====",
  "",
  "Abstract",
  "",
  "This document re-derives the architecture from first principles rather than treating earlier notes as ground truth.",
  "",
  "1. Reframing the problem",
  "",
  "more body text for the section after the contents page, written as a sentence so the extractor cannot read it as a row.",
  "",
  "1.1 A reconstruction state, not a compressed source",
  "",
  "A capsule may promise one or more grades, and the grades are tested against a receiver class rather than read off a layer name.",
  "",
  "10. Measuring reconstruction quality",
  "",
  "10.1 Reconstruction grades",
  "",
  "Compression quality should be measured across separate losses, because one aggregate score can hide catastrophic weaknesses.",
  "",
  "References",
  "",
  "A reference list belongs to the document, and this line is prose rather than a contents row.",
  "",
].join("\n");

const FIXTURE_ROWS = [
  ROW_01, ROW_02, ROW_03, ROW_04, ROW_05,
  ROW_06, ROW_07, ROW_08, ROW_09, ROW_10,
];

/** A contents page whose rows carry dot leaders and tab-separated page columns —
 *  the shape the pre-existing single-line guard already knew about. The pattern was
 *  never the missing piece; the point is that it still works. */
const DOTTED_FIXTURE = [
  "Table of Contents",
  "Preface \txxv",
  "Chapter 1: The Essentials of Responsive Web Design \t3",
  "Defining responsive web design ...................................... 5",
  "Responsive web design in a nutshell • 5",
  "Our first responsive example ........................................ 9",
  "Enter media queries .................................................. 17",
  "Chapter 2: Writing HTML Markup \t25",
  "Getting the start of HTML pages right ............................... 27",
  "",
  "Chapter 1: The Essentials of Responsive Web Design",
  "",
  "The browser and device landscape is wider than any single device, which is the whole point of a responsive design.",
  "",
].join("\n");

/** A heading that ends in a page-like number, alone in the document. It must stay a
 *  heading: no eligible run exists, so no run-based verdict may condemn it. Measured
 *  against the real corpus — the guard already rejected `1 Introduction 5` before the
 *  run detector existed, and this line is accepted by the chunker, so it is the line
 *  whose survival the run rule actually has to earn. The body is long enough that the
 *  chunker must split it, which is what proves the heading addressed anything. */
const LONE_NUMBERED_HEADING = [
  "Chapter 4: Working with signals 12",
  "",
  ...Array.from(
    { length: 8 },
    (_, i) =>
      `Paragraph ${i + 1} of the only section in this document explains a mechanism in continuous ` +
      `prose so that the extractor is forced to wrap it across several physical lines, exactly as a ` +
      `PDF text layer does when the original column was narrow and the paragraph ran to the foot of ` +
      `the page, which is what makes this text long enough that the chunker has to split it here.`,
  ).flatMap((paragraph) => [paragraph, ""]),
].join("\n");

/** ALL-CAPS manual-style headings, the shape the corpus uses for section markers
 *  ("B0 - CUE / ACTIVATION" in the protocol reports). */
const CAPS_FIXTURE = [
  "FOUNDATION & ARCHITECTURE VALIDATION & DELIVERY",
  "",
  "Body of the manual-style section, written in continuous prose so the heading has something to address.",
  "",
  "VALIDATION & DELIVERY",
  "",
  "Body of the second manual-style section.",
  "",
].join("\n");
export async function runTocHeadingCheck(checkFn: TocCheckFn): Promise<void> {
  const { hybridStructureChunks, detectContentsBlocks, markContentsLines } = await import(
    "../core/media/chunk"
  );

  const chunks = hybridStructureChunks(FIXTURE);
  const lines = FIXTURE.split("\n");
  const paths = chunks.map((c) => c.headingPath);

  // 1. No chunk's heading path may contain a contents row.
  const polluted = chunks.filter((c) => c.headingPath.some((entry) => FIXTURE_ROWS.includes(entry)));
  checkFn(
    "no chunk heading path contains a contents row",
    polluted.length === 0,
    JSON.stringify(polluted.slice(0, 3).map((c) => c.headingPath)),
  );

  // 2. The body's own heading roots the path — the contents row is not the root and
  //    not an ancestor either. Anchored to the section's BODY, not to the heading
  //    text: a chunk's range starts at the previous line boundary, so the heading line
  //    itself can fall inside the preceding chunk's slice, and an assertion that
  //    looked for a heading-path entry alone would pass even with detection disabled.
  const bodyRoot = chunks.find((c) => c.text.includes("A capsule may promise one or more grades"));
  checkFn(
    "the body heading is the path root, not the contents row",
    !!bodyRoot &&
      bodyRoot.headingPath[0] === "1. Reframing the problem" &&
      bodyRoot.headingLevels[0] === 1 &&
      !bodyRoot.headingPath.some((entry) => FIXTURE_ROWS.includes(entry)),
    JSON.stringify(bodyRoot && { path: bodyRoot.headingPath, levels: bodyRoot.headingLevels }),
  );

  // 3. The block is ONE region. With detection disabled this fails: eight of the ten
  //    rows become headings, so the rows are spread over three chunks (the first under
  //    `03  The 4+2 …`, the last two under `10  Measuring …`), each chunk keeping the
  //    last row it saw as its address.
  const rowRegion = chunks.filter((c) => c.text.includes(ROW_01) || c.text.includes(ROW_05) || c.text.includes(ROW_10));
  checkFn(
    "all contents rows live in one chunk, not one region per row",
    rowRegion.length === 1 && rowRegion[0].headingPath.length === 0,
    JSON.stringify(chunks.map((c) => ({ path: c.headingPath, rows: FIXTURE_ROWS.filter((row) => c.text.includes(row)).length }))),
  );
  const bodyAfterBlock = chunks.find((c) => c.text.includes("more body text for the section after the contents page"));
  checkFn(
    "body content after the contents page is addressed by its own section",
    !!bodyAfterBlock &&
      bodyAfterBlock.headingPath[0] === "1. Reframing the problem" &&
      !bodyAfterBlock.headingPath.some((entry) => FIXTURE_ROWS.includes(entry)),
    JSON.stringify(bodyAfterBlock && { path: bodyAfterBlock.headingPath, text: bodyAfterBlock.text.slice(0, 60) }),
  );

  // 3. Content is not lost: every contents row is still in the output exactly once,
  //    and the whole block is one retrievable chunk with the source's own slice.
  const rowCounts = FIXTURE_ROWS.map((row) => chunks.filter((c) => c.text.includes(row)).length);
  checkFn(
    "every contents row survives in the output exactly once",
    rowCounts.every((n) => n === 1),
    JSON.stringify(FIXTURE_ROWS.map((row, i) => `${rowCounts[i]}x ${row.slice(0, 24)}`)),
  );

  const block = detectContentsBlocks(FIXTURE)[0];
  const navChunk = chunks.find((c) => c.text.includes(ROW_01));
  const rowEnd = FIXTURE.indexOf(ROW_10) + ROW_10.length;
  const blockEndsAtBody =
    !!navChunk &&
    navChunk.start === FIXTURE.indexOf(ROW_01) &&
    navChunk.end >= rowEnd &&
    navChunk.end < FIXTURE.indexOf("Abstract") &&
    FIXTURE_ROWS.every((row) => navChunk.text.includes(row)) &&
    navChunk.text.endsWith(ROW_10.trim()) &&
    !navChunk.text.includes("Abstract") &&
    !navChunk.text.includes("This document re-derives") &&
    navChunk.headingPath.length === 0;
  checkFn(
    "the contents block is one navigation chunk whose text is its exact source slice",
    !!block &&
      !!navChunk &&
      FIXTURE.slice(navChunk.start, navChunk.end).trim() === navChunk.text &&
      blockEndsAtBody,
    JSON.stringify(
      block
        ? {
            block,
            nav: navChunk && {
              index: navChunk.index,
              start: navChunk.start,
              end: navChunk.end,
              path: navChunk.headingPath,
              text: navChunk.text.slice(0, 60),
            },
            endsAtBody: blockEndsAtBody,
          }
        : null,
    ),
  );

  // 4. The detector's own reading of the block: rows are marked, and the block ends
  //    before the body starts.
  const marks = markContentsLines(FIXTURE);
  const rowLines = marks.filter((m) => m.drop).length;
  const markedInBlock = marks.filter((m) => m.inBlock).length;
  checkFn(
    "the contents run is detected with the measured rows and stops at the body",
    !!block &&
      block.rowLines === FIXTURE_ROWS.length &&
      rowLines >= FIXTURE_ROWS.length &&
      markedInBlock >= FIXTURE_ROWS.length &&
      !marks[lines.indexOf("Abstract")].inBlock &&
      !marks[lines.indexOf("10. Measuring reconstruction quality")].inBlock,
    JSON.stringify({ block, rowLines, markedInBlock }),
  );

  // 5. A legitimately numbered body heading still nests.
  const nested = chunks.find((c) => c.headingPath.includes("1.1 A reconstruction state, not a compressed source"));
  checkFn(
    "a numbered body subsection still nests under its parent",
    !!nested &&
      nested.headingPath.length === 2 &&
      nested.headingPath[0] === "1. Reframing the problem" &&
      nested.headingLevels[1] === 2,
    JSON.stringify(nested && { path: nested.headingPath, levels: nested.headingLevels }),
  );

  // 6. A heading that merely ends in a number is not swallowed. The failure mode
  //    this guards is content loss: if the run rule condemned the line, the body
  //    would lose its address entirely.
  const lone = hybridStructureChunks(LONE_NUMBERED_HEADING);
  const loneBody = lone.filter((c) => c.text.includes("Paragraph 1 of the only section"));
  const loneLater = lone.filter((c) => !c.text.includes("Paragraph 1 of the only section"));
  checkFn(
    "a heading that merely ends in a number is not swallowed",
    lone.length >= 2 &&
      lone.some((c) => c.headingPath.length === 1 && /^Chapter 4: Working with signals 12$/.test(c.headingPath[0])) &&
      loneBody.length === 1 &&
      loneBody[0].headingPath[0] === "Chapter 4: Working with signals 12" &&
      loneLater.length >= 1 &&
      loneLater.every((c) => c.headingPath[0] === "Chapter 4: Working with signals 12"),
    JSON.stringify(lone.map((c) => ({ path: c.headingPath, level: c.headingLevels, text: c.text.slice(0, 40) }))),
  );
  // 7. ALL-CAPS manual headings still level 1. The contents fixture's own column
  //    header sits directly on top of the block, so this uses the corpus shape of a
  //    manual section instead.
  const capsIdx = lines.indexOf("FOUNDATION & ARCHITECTURE VALIDATION & DELIVERY");
  const caps = hybridStructureChunks(CAPS_FIXTURE);
  const capsPaths = caps.map((c) => c.headingPath.join(" › "));
  checkFn(
    "an ALL-CAPS manual heading stays a level-1 heading outside the block",
    marks[capsIdx] !== undefined &&
      !marks[capsIdx].inBlock &&
      capsPaths.includes("FOUNDATION & ARCHITECTURE VALIDATION & DELIVERY") &&
      capsPaths.includes("VALIDATION & DELIVERY") &&
      caps.every((c) => {
        const at = c.headingPath.indexOf("FOUNDATION & ARCHITECTURE VALIDATION & DELIVERY");
        return at < 0 || c.headingLevels[at] === 1;
      }),
    JSON.stringify({ inBlock: marks[capsIdx] && marks[capsIdx].inBlock, caps: caps.map((c) => ({ path: c.headingPath, levels: c.headingLevels })) }),
  );

  // 8. A dotted-leader contents page keeps its rows out of every heading path.
  const dotted = hybridStructureChunks(DOTTED_FIXTURE);
  const dottedRows = DOTTED_FIXTURE.split("\n")
    .map((l) => l.trim())
    .filter((l) => /\.{3,}|•\s*\d|\t/.test(l));
  const dottedBad = dotted.filter((c) => c.headingPath.some((e) => dottedRows.includes(e)));
  const dottedBody = dotted.find((c) => c.text.includes("wider than any single device"));
  checkFn(
    "a dotted-leader contents page contributes no heading path entry",
    dottedRows.length >= 5 &&
      dottedBad.length === 0 &&
      !!dottedBody &&
      dottedBody.headingPath[0] === "Chapter 1: The Essentials of Responsive Web Design",
    JSON.stringify({ rows: dottedRows.length, bad: dottedBad.map((c) => c.headingPath) }),
  );

  // 9. The address invariant the chunker documents still holds everywhere.
  const brokenInvariant = chunks.filter(
    (c) =>
      c.headingLevels.length !== c.headingPath.length ||
      c.headingLevels.some((level, i) => i > 0 && level <= c.headingLevels[i - 1]),
  );
  checkFn(
    "heading levels stay parallel to the path and strictly increasing",
    chunks.length > 0 && brokenInvariant.length === 0,
    JSON.stringify(brokenInvariant.slice(0, 3).map((c) => ({ path: c.headingPath, levels: c.headingLevels }))),
  );

  // 10. Splitting is deterministic.
  const again = hybridStructureChunks(FIXTURE);
  checkFn(
    "chunking a contents page is deterministic",
    again.length === chunks.length &&
      again.every(
        (c, i) =>
          c.text === chunks[i].text &&
          c.start === chunks[i].start &&
          c.end === chunks[i].end &&
          c.headingPath.join("\u0000") === chunks[i].headingPath.join("\u0000"),
      ),
    `${again.length} vs ${chunks.length}`,
  );
}

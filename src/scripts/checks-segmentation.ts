/**
 * Segmentation honesty: a boundary is only moved by the judge, or by the size
 * ceiling saying out loud that it was a size cut.
 *
 * `src/core/memory/segment.ts` is the mechanical half of the capsule boundary
 * decision. Its failure modes are all quiet ones -- a unit that quietly merges
 * two topics, a judge failure that quietly disappears, a size cut that quietly
 * looks semantic, a coverage claim that quietly is not true -- so every check
 * here pins one of them to observable evidence:
 *
 *   * the judge decides (split when it says split, merge when it says merge, and
 *     its own reason text is what lands in `boundaryReason`);
 *   * with no judge nothing moves, and every unit says structure-only (the
 *     fixture below is deliberately ONE procedure split across two paragraphs,
 *     so any heuristic merger would fail this check);
 *   * a judge that throws or answers with a malformed shape is reported, its
 *     boundary is kept, and the run-level `judged` flag goes false;
 *   * coverage is compared, never assumed, and the uncovered ranges are named;
 *   * `inputHash` is the sha256 of the unit's own text, re-runs are byte-identical,
 *     and the ceiling splits at section boundaries only.
 *
 * The mechanical chunker from `src/core/media/chunk.ts` is exercised as the real
 * producer of `SourceSection`-shaped input, so an interface drift shows up here
 * rather than in an ingest run.
 */
import { createHash } from "crypto";

import { hybridStructureChunks } from "../core/media/chunk";
import type { BoundaryJudge, SourceSection } from "../core/memory/segment";
import {
  DEFAULT_MAX_UNIT_CHARS,
  STRUCTURE_ONLY_REASON,
  coverageGaps,
  segmentSource,
} from "../core/memory/segment";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

interface FixturePart {
  headingPath: string[];
  text: string;
}

interface ScriptedCall {
  left: string;
  right: string;
  leftHeading: string[];
  rightHeading: string[];
}

interface ScriptedAnswer {
  merge: boolean;
  reason: string;
}

/** Build a source and tiling sections around it: concatenated texts ARE the source. */
function tiled(parts: FixturePart[]): { source: string; sections: SourceSection[] } {
  const source = parts.map((part) => part.text).join("");
  const sections: SourceSection[] = [];
  let at = 0;
  for (const part of parts) {
    sections.push({
      headingPath: [...part.headingPath],
      start: at,
      end: at + part.text.length,
      text: part.text,
    });
    at += part.text.length;
  }
  return { source, sections };
}

/** A judge whose answers are scripted in advance; every call is recorded. */
function scriptedJudge(answers: ScriptedAnswer[], name = "scripted judge"): { judge: BoundaryJudge; calls: ScriptedCall[]; reason: string } {
  const calls: ScriptedCall[] = [];
  return {
    calls,
    reason: name,
    judge: {
      async decide(input) {
        calls.push({
          left: input.left,
          right: input.right,
          leftHeading: [...input.leftHeading],
          rightHeading: [...input.rightHeading],
        });
        const answer = answers[calls.length - 1];
        if (!answer) throw new Error(`${name} ran out of scripted answers at call ${calls.length}`);
        return { merge: answer.merge, reason: answer.reason };
      },
    },
  };
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Run something that must be refused, and return the message it was refused with. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Deterministic filler so a fixture section can be made taller than a ceiling. */
function filler(tag: string, minChars: number): string {
  const sentence = "Charge the cell for two hours before the first use. ";
  let text = `${tag}\n`;
  while (text.length < minChars) text += sentence;
  return `${text}\n\n`;
}

/**
 * Six sections of one handbook: an opener and two paragraphs of ONE procedure,
 * then a different procedure in two paragraphs, then a colophon. The judge's
 * script merges the first three, merges the paperwork paragraphs, and keeps the
 * two real topic changes apart -- so grouping, addresses and reason texts are all
 * assertable from the same run.
 */
const HANDBOOK: FixturePart[] = [
  { headingPath: ["Handbook"], text: "# Handbook\nThis handbook covers two unrelated procedures.\n\n" },
  {
    headingPath: ["Handbook", "Battery replacement"],
    text: "## Battery replacement\nRemove the tray, lift the old cell, fit the new one.\n\n",
  },
  {
    headingPath: ["Handbook", "Battery replacement"],
    text: "Insert the tray until it clicks, then charge the cell for two hours.\n\n",
  },
  { headingPath: ["Handbook", "Visa paperwork"], text: "## Visa paperwork\nFile form 12B, attach the photo, pay the fee.\n\n" },
  {
    headingPath: ["Handbook", "Visa paperwork"],
    text: "A rejection can be appealed within thirty days of the stamped date.\n\n",
  },
  { headingPath: ["Handbook", "Colophon"], text: "## Colophon\nSet in Charter, printed in Turin.\n" },
];

const HANDBOOK_ANSWERS: ScriptedAnswer[] = [
  { merge: true, reason: "the opener introduces the battery procedure: one activation contract" },
  { merge: true, reason: "same procedure, second paragraph: one success criterion" },
  { merge: false, reason: "battery replacement and visa paperwork are unrelated topics: two activation contracts" },
  { merge: true, reason: "same procedure, continuation paragraph" },
  { merge: false, reason: "the colophon is not part of the procedure" },
];

const MERGE_ALL = "one procedure: the steps share a single activation contract";

/**
 * Standalone segmentation checks.
 *
 * Caller supplies the assertion sink so this module never imports smoke4.
 */
export async function runSegmentationCheck(checkFn: CheckFn): Promise<void> {
  // Never a silent no-op sink: a caller that forgets the reporter still gets
  // every assertion printed instead of an all-green empty run.
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  // --- the judged run ------------------------------------------------------
  const { source, sections } = tiled(HANDBOOK);
  const script = scriptedJudge(HANDBOOK_ANSWERS);
  const judged = await segmentSource(source, sections, { judge: script.judge });

  check(
    "a multi-section fixture segments with exact coverage",
    judged.coverageExact === true &&
      judged.judged === true &&
      judged.units.length === 3 &&
      judged.units.map((unit) => unit.text).join("") === source,
    JSON.stringify({
      units: judged.units.length,
      judged: judged.judged,
      coverageExact: judged.coverageExact,
      spans: judged.units.map((unit) => [unit.start, unit.end]),
    }),
  );

  const battery = judged.units[0];
  const paperwork = judged.units[1];
  const colophon = judged.units[2];

  check(
    "a boundary the judge keeps splits the unit and carries the judge's own reason",
    judged.units.length === 3 &&
      paperwork?.start === sections[3].start &&
      paperwork?.end === sections[4].end &&
      paperwork?.text === source.slice(paperwork.start, paperwork.end) &&
      (paperwork?.boundaryReason ?? "").includes(`judge split: ${HANDBOOK_ANSWERS[2].reason}`) &&
      (colophon?.boundaryReason ?? "").includes(`judge split: ${HANDBOOK_ANSWERS[4].reason}`),
    JSON.stringify({
      spans: judged.units.map((unit) => [unit.start, unit.end]),
      paperworkReason: paperwork?.boundaryReason ?? "<no unit 2>",
    }),
  );

  check(
    "two paragraphs of one procedure do not split when the judge merges them",
    judged.units.length === 3 &&
      battery?.start === sections[0].start &&
      battery?.end === sections[2].end &&
      battery?.text === source.slice(battery.start, battery.end) &&
      same(battery?.sectionIndexes, [0, 1, 2]) &&
      (battery?.headingPath ?? []).join(" > ") === "Handbook",
    JSON.stringify({ span: [battery?.start, battery?.end], sectionIndexes: battery?.sectionIndexes, headingPath: battery?.headingPath }),
  );

  check(
    "a merge records the judge's own reason text and never a structure-only note",
    (battery?.boundaryReason ?? "").includes(`judge merge: ${HANDBOOK_ANSWERS[1].reason}`) &&
      judged.units.every((unit) => !unit.boundaryReason.includes(STRUCTURE_ONLY_REASON)),
    battery?.boundaryReason ?? "<no unit>",
  );

  check(
    "every unit carries a 16+ hex inputHash that is the sha256 of its own text",
    judged.units.length > 0 &&
      judged.units.every(
        (unit) =>
          /^[a-f0-9]{16,}$/.test(unit.inputHash) &&
          unit.inputHash === createHash("sha256").update(unit.text, "utf8").digest("hex"),
      ),
    JSON.stringify(judged.units.map((unit) => ({ hash: unit.inputHash.slice(0, 16), chars: unit.text.length }))),
  );

  const rerunScript = scriptedJudge(HANDBOOK_ANSWERS);
  const rerun = await segmentSource(source, sections, { judge: rerunScript.judge });
  check(
    "re-running the same source and sections is byte-identical",
    JSON.stringify(rerun.units) === JSON.stringify(judged.units) &&
      rerun.judged === judged.judged &&
      rerun.coverageExact === judged.coverageExact &&
      same(rerunScript.calls, script.calls),
    JSON.stringify({
      unitsEqual: JSON.stringify(rerun.units) === JSON.stringify(judged.units),
      judgeInputsEqual: same(rerunScript.calls, script.calls),
    }),
  );

  check(
    "every adjacent section pair is judged exactly once, in document order, with the section text and headings",
    script.calls.length === sections.length - 1 &&
      script.calls.every(
        (call, at) =>
          call.left === sections[at].text &&
          call.right === sections[at + 1].text &&
          same(call.leftHeading, sections[at].headingPath) &&
          same(call.rightHeading, sections[at + 1].headingPath),
      ),
    JSON.stringify({ calls: script.calls.length, expected: sections.length - 1 }),
  );

  // --- no judge: structure only, nothing guessed ---------------------------
  const structural = await segmentSource(source, sections);
  check(
    "with no judge the units are the structural sections and every reason says structure-only",
    structural.units.length === sections.length &&
      structural.judged === false &&
      structural.coverageExact === true &&
      structural.units.every(
        (unit, at) =>
          unit.text === sections[at].text &&
          unit.start === sections[at].start &&
          unit.end === sections[at].end &&
          unit.boundaryReason === STRUCTURE_ONLY_REASON &&
          same(unit.sectionIndexes, [at]) &&
          same(unit.headingPath, sections[at].headingPath),
      ),
    JSON.stringify({
      units: structural.units.length,
      sections: sections.length,
      reasons: [...new Set(structural.units.map((unit) => unit.boundaryReason))],
    }),
  );

  const solo = scriptedJudge(HANDBOOK_ANSWERS);
  const single = await segmentSource(
    sections[5].text,
    [{ ...sections[5], start: 0, end: sections[5].text.length, text: sections[5].text }],
    { judge: solo.judge },
  );
  check(
    "a single section is emitted without a judge call and judged stays false",
    solo.calls.length === 0 &&
      single.units.length === 1 &&
      single.judged === false &&
      single.units[0].text === sections[5].text &&
      single.coverageExact === true,
    JSON.stringify({ calls: solo.calls.length, units: single.units.length, judged: single.judged }),
  );

  // --- judge failures ------------------------------------------------------
  const boom = await segmentSource(source, sections, {
    judge: {
      async decide() {
        throw new Error("receiver timeout after 30s");
      },
    },
  });
  check(
    "a judge that throws keeps every byte and is reported",
    boom.judged === false &&
      boom.coverageExact === true &&
      boom.units.length === sections.length &&
      boom.units.every((unit, at) => unit.text === sections[at].text) &&
      boom.units[0]?.boundaryReason === "document start: no left boundary to judge" &&
      boom.units
        .slice(1)
        .every((unit, at) =>
          unit.boundaryReason.includes(
            `judge failed at sections ${at}->${at + 1}: receiver timeout after 30s; structural boundary kept`,
          ),
        ) &&
      boom.units.every((unit) => !unit.boundaryReason.includes("judge merge") && !unit.boundaryReason.includes("judge split")),
    JSON.stringify({ units: boom.units.length, judged: boom.judged, reason1: boom.units[1]?.boundaryReason }),
  );

  const malformed = await segmentSource(source, sections, {
    judge: {
      async decide() {
        return { merge: "yes", reason: 42 } as unknown as { merge: boolean; reason: string };
      },
    },
  });
  check(
    "a malformed judge answer is reported, not obeyed",
    malformed.judged === false &&
      malformed.coverageExact === true &&
      malformed.units.length === sections.length &&
      malformed.units.every((unit, at) => unit.text === sections[at].text) &&
      (malformed.units[1]?.boundaryReason ?? "").includes("judge failed at sections 0->1") &&
      (malformed.units[1]?.boundaryReason ?? "").includes("merge is string, expected boolean") &&
      (malformed.units[1]?.boundaryReason ?? "").includes("reason is number, expected string"),
    malformed.units[1]?.boundaryReason,
  );

  const blank = await segmentSource(source, sections, {
    judge: {
      async decide() {
        return { merge: true, reason: "   " };
      },
    },
  });
  check(
    "a merge answer with no reason text is rejected rather than recorded as an empty rationale",
    blank.judged === false &&
      blank.coverageExact === true &&
      blank.units.length === sections.length &&
      (blank.units[1]?.boundaryReason ?? "").includes("reason is empty (a merge must record why)") &&
      !(blank.units[1]?.boundaryReason ?? "").includes("judge merge:"),
    blank.units[1]?.boundaryReason,
  );

  // --- the size ceiling ----------------------------------------------------
  const tall = tiled([
    { headingPath: ["Manual", "Step one"], text: filler("Step one", 3000) },
    { headingPath: ["Manual", "Step one"], text: filler("Step one continued", 3000) },
    { headingPath: ["Manual", "Step two"], text: filler("Step two", 3000) },
    { headingPath: ["Manual", "Step two"], text: filler("Step two continued", 3000) },
  ]);
  const mergeAll = scriptedJudge([0, 1, 2].map(() => ({ merge: true, reason: MERGE_ALL })));
  const ceiling = await segmentSource(tall.source, tall.sections, { judge: mergeAll.judge, maxUnitChars: 8000 });
  const sectionBounds = new Set<number>();
  for (const section of tall.sections) {
    sectionBounds.add(section.start);
    sectionBounds.add(section.end);
  }
  check(
    "the size ceiling splits a merged run at a section boundary and says it was a size split",
    ceiling.units.length === 2 &&
      ceiling.coverageExact === true &&
      ceiling.units.every(
        (unit) =>
          unit.boundaryReason.includes("size split at section boundary") &&
          unit.boundaryReason.includes("not a semantic boundary") &&
          unit.text.length <= 8000 &&
          sectionBounds.has(unit.start) &&
          sectionBounds.has(unit.end) &&
          unit.text === tall.source.slice(unit.start, unit.end),
      ) &&
      ceiling.units[0].text === tall.source.slice(tall.sections[0].start, tall.sections[1].end) &&
      ceiling.units[1].text === tall.source.slice(tall.sections[2].start, tall.sections[3].end),
    JSON.stringify({ units: ceiling.units.length, spans: ceiling.units.map((unit) => [unit.start, unit.end, unit.text.length]) }),
  );

  check(
    "a size split of a judge-merged run records both the judge's merge and the mechanical split",
    ceiling.units.length === 2 &&
      (ceiling.units[0]?.boundaryReason ?? "").includes("document start: no left boundary to judge") &&
      (ceiling.units[0]?.boundaryReason ?? "").includes(`judge merge: ${MERGE_ALL}`) &&
      (ceiling.units[1]?.boundaryReason ?? "").includes(`judge merge: ${MERGE_ALL}`) &&
      (ceiling.units[1]?.boundaryReason ?? "").includes("size split at section boundary") &&
      same(ceiling.units[0]?.sectionIndexes, [0, 1]) &&
      same(ceiling.units[1]?.sectionIndexes, [2, 3]),
    JSON.stringify({
      unit0: ceiling.units[0]?.boundaryReason,
      unit1: ceiling.units[1]?.boundaryReason,
      indexes: ceiling.units.map((unit) => unit.sectionIndexes),
    }),
  );

  const soloTall = tiled([{ headingPath: ["Manual", "Appendix"], text: filler("Appendix", 9000) }]);
  const oversized = await segmentSource(soloTall.source, soloTall.sections);
  check(
    "a section larger than the ceiling is emitted intact and says it holds no internal section boundary",
    oversized.units.length === 1 &&
      oversized.units[0].text === soloTall.source &&
      oversized.units[0].text.length > DEFAULT_MAX_UNIT_CHARS &&
      oversized.units[0].boundaryReason.includes("no section boundary inside") &&
      oversized.units[0].boundaryReason.includes("emitted intact rather than cut mid-section") &&
      oversized.units[0].boundaryReason.includes(STRUCTURE_ONLY_REASON) &&
      oversized.coverageExact === true,
    JSON.stringify({ chars: oversized.units[0]?.text.length, reason: oversized.units[0]?.boundaryReason }),
  );

  // --- coverage is compared, never assumed ---------------------------------
  const gapText = "\n\n<<UNCOVERED>>\n\n";
  const gapSource = `Alpha body.\n${gapText}Beta body.\n`;
  const head = "Alpha body.\n".length;
  const gapSections: SourceSection[] = [
    { headingPath: ["Alpha"], start: 0, end: head, text: gapSource.slice(0, head) },
    {
      headingPath: ["Beta"],
      start: head + gapText.length,
      end: gapSource.length,
      text: gapSource.slice(head + gapText.length),
    },
  ];
  const gapped = await segmentSource(gapSource, gapSections);
  const gaps = coverageGaps(gapSource, gapped.units);
  check(
    "sections that do not tile the source report coverageExact false and name the uncovered range",
    gapped.coverageExact === false &&
      gaps.length === 1 &&
      gaps[0].start === head &&
      gaps[0].end === head + gapText.length &&
      gapSource.slice(gaps[0].start, gaps[0].end) === gapText &&
      gapped.units.map((unit) => unit.text).join("") === gapSource.slice(0, head) + gapSource.slice(head + gapText.length),
    JSON.stringify({ coverageExact: gapped.coverageExact, gaps, uncovered: gaps.map((gap) => gapSource.slice(gap.start, gap.end)) }),
  );

  const overlapSource = "First part ends with MARKER-Q7 then the second part continues.\n";
  const shared = "MARKER-Q7";
  const cut = overlapSource.indexOf(shared);
  const firstEnd = cut + shared.length + 6;
  const overlapSections: SourceSection[] = [
    { headingPath: ["First"], start: 0, end: firstEnd, text: overlapSource.slice(0, firstEnd) },
    { headingPath: ["Second"], start: cut, end: overlapSource.length, text: overlapSource.slice(cut) },
  ];
  const overlapped = await segmentSource(overlapSource, overlapSections);
  const joined = overlapped.units.map((unit) => unit.text).join("");
  check(
    "overlapping sections neither duplicate nor drop text",
    overlapped.units.length === 2 &&
      overlapped.coverageExact === true &&
      joined === overlapSource &&
      overlapped.units[1].start === firstEnd &&
      overlapped.units[1].boundaryReason.includes("overlap clipped") &&
      joined.split(shared).length - 1 === 1 &&
      same(overlapped.units.map((unit) => unit.sectionIndexes), [[0], [1]]),
    JSON.stringify({
      spans: overlapped.units.map((unit) => [unit.start, unit.end]),
      markerOccurrences: joined.split(shared).length - 1,
      coverageExact: overlapped.coverageExact,
    }),
  );

  const absorbSource = "Alpha body text that is long enough to hold a small section marker inside it.\n";
  const innerStart = absorbSource.indexOf("small section marker");
  const absorbSections: SourceSection[] = [
    { headingPath: ["Alpha"], start: 0, end: absorbSource.length, text: absorbSource },
    {
      headingPath: ["Alpha", "Note"],
      start: innerStart,
      end: innerStart + "small section marker".length,
      text: absorbSource.slice(innerStart, innerStart + "small section marker".length),
    },
  ];
  const absorbed = await segmentSource(absorbSource, absorbSections);
  check(
    "a section fully covered by an earlier one is accounted for without duplicating its text",
    absorbed.units.length === 1 &&
      absorbed.coverageExact === true &&
      absorbed.units[0].text === absorbSource &&
      same(absorbed.units[0].sectionIndexes, [0, 1]),
    JSON.stringify({ units: absorbed.units.length, sectionIndexes: absorbed.units[0]?.sectionIndexes }),
  );

  // --- input defects surface instead of being normalised -------------------
  const orderMessage = await refusal(() => segmentSource(overlapSource, [overlapSections[1], overlapSections[0]]));
  check(
    "out-of-order sections are refused rather than silently re-sorted",
    /out of document order/.test(orderMessage),
    orderMessage || "<no refusal>",
  );

  const textMessage = await refusal(() =>
    segmentSource("Real source text here.\n", [{ headingPath: ["X"], start: 0, end: 8, text: "Trimmed." }]),
  );
  check(
    "a section whose text disagrees with its source range is refused",
    /section 0 text is not source\.slice\(0, 8\)/.test(textMessage),
    textMessage || "<no refusal>",
  );

  // --- the real chunker as the producer of sections ------------------------
  const chunkSource = "# Alpha\nFirst body paragraph.\n\n## Detail\nSecond body paragraph.\n\n# Beta\nThird body paragraph.\n";
  const chunks = hybridStructureChunks(chunkSource);
  // This call is also the interface test: HybridChunk[] must be assignable to
  // SourceSection[] without an adapter.
  const viaChunks = await segmentSource(chunkSource, chunks);
  check(
    "the mechanical chunker's chunks satisfy SourceSection and segment on the source slice",
    chunks.length > 0 &&
      chunks.every(
        (chunk) =>
          typeof chunk.text === "string" &&
          chunk.text === chunkSource.slice(chunk.start, chunk.end) &&
          Array.isArray(chunk.headingPath),
      ) &&
      viaChunks.judged === false &&
      viaChunks.units.every(
        (unit) =>
          unit.text === chunkSource.slice(unit.start, unit.end) &&
          unit.boundaryReason === STRUCTURE_ONLY_REASON &&
          /^[a-f0-9]{64}$/.test(unit.inputHash),
      ),
    JSON.stringify({ chunks: chunks.length, units: viaChunks.units.length, coverageExact: viaChunks.coverageExact }),
  );

  const chunkGaps = coverageGaps(chunkSource, viaChunks.units);
  const rebuilt = [
    ...viaChunks.units.map((unit) => ({ start: unit.start, text: unit.text })),
    ...chunkGaps.map((gap) => ({ start: gap.start, text: chunkSource.slice(gap.start, gap.end) })),
  ]
    .sort((left, right) => left.start - right.start)
    .map((part) => part.text)
    .join("");
  check(
    "units plus the reported gaps reconstruct real chunker output byte-for-byte",
    rebuilt === chunkSource && viaChunks.coverageExact === (viaChunks.units.map((unit) => unit.text).join("") === chunkSource),
    JSON.stringify({
      coverageExact: viaChunks.coverageExact,
      gaps: chunkGaps.map((gap) => ({ start: gap.start, end: gap.end, text: chunkSource.slice(gap.start, gap.end) })),
    }),
  );

  // --- a unit that never existed -------------------------------------------
  const empty = await segmentSource("", []);
  check(
    "an empty source yields no units and makes no coverage claim it cannot keep",
    empty.units.length === 0 && empty.judged === false && empty.coverageExact === true,
    JSON.stringify(empty),
  );
}

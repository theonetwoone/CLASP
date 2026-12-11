// Boundary decisions for capsule segmentation.
//
// `src/core/media/chunk.ts` already cuts a source on its own structure and gives
// every chunk a correct heading path. What it cannot do is decide whether two
// adjacent structural units belong to ONE capsule (one B0 activation contract) or
// to two. That criterion is semantic, and this repo keeps semantic judgment
// model-owned: "Do not add keyword lists, brand bans, regex taste detectors, or
// ritual prompt checklists. Every plan here is a mechanical contract ... Semantic
// judgment stays model-owned" (docs/plans/README.md:28). A heuristic version of
// this file is named as a regression ("regex taste detector",
// docs/clasp-targeting-and-chunking-gap.md:268).
//
// So this module is the mechanical half of that decision and nothing more:
//
//   * Sections are the initial units. The module never invents a boundary and
//     never re-orders input.
//   * The ONLY thing that can move a boundary is an injected BoundaryJudge.
//     There is deliberately no default judge: with no judge every unit stays
//     structure-only and every `boundaryReason` says so.
//   * A judge answer that throws, or that does not have the declared shape, is
//     NOT obeyed and NOT hidden: the structural boundary is kept, the unit's
//     `boundaryReason` records the failure, and the run-level `judged` flag goes
//     false, so a caller can never mistake a fallback for a semantic decision.
//   * A unit over `maxUnitChars` is split at a SECTION boundary only -- never
//     inside a section -- and the split says it was a size split, not a semantic
//     one. The mechanical chunker owns intra-section cuts.
//   * Unit text is `source.slice(start, end)`: the bytes at the range, never a
//     re-joined copy (the same rule chunk.ts:246-250 follows).
//   * Coverage is reported, never assumed: `coverageExact` is the result of
//     comparing the concatenated unit texts with the source, and
//     `coverageGaps()` names the ranges no unit covers. Sections that do not
//     tile the source (for example `hybridStructureChunks()` output, whose ranges
//     deliberately exclude heading lines) yield `coverageExact: false` plus the
//     exact uncovered ranges instead of a plausible-looking claim.
//
// `boundaryReason` grammar (clauses joined with "; "):
//   "structure-only: no boundary judge"     no judge was injected
//   "document start: no left boundary to judge"
//   "judge merge: <the judge's own reason>" this unit swallowed the previous
//                                           section(s) because the judge said so
//   "judge split: <the judge's own reason>" the judge kept this boundary
//   "judge failed at sections <i>-><j>: ...; structural boundary kept"
//   "overlap clipped: ..."                  input sections overlapped; only the
//                                           uncovered tail of the later one is here
//   "size split at section boundary: ..."   the ceiling, not the judge, split here
//   "no section boundary inside: ..."       one section alone exceeds the ceiling
//
// Determinism: the same source, sections and judge answers produce byte-identical
// units and identical `inputHash` values. Decisions are asked once per adjacent
// section pair, in document order, sequentially -- there is no caching keyed on
// anything else and no state outside the call.

import { createHash } from "crypto";

import type { HybridChunk } from "../media/chunk";

/**
 * One structural section of a source: an exact character range plus the heading
 * path the chunker derived for it.
 *
 * This is the shape `hybridStructureChunks()` already produces (`HybridChunk`),
 * projected onto the fields a boundary decision needs -- not a parallel model.
 * The type assertion below turns that compatibility into a compile error rather
 * than a comment, and `prepareSections()` asserts the matching
 * text-is-the-slice contract at runtime.
 */
export interface SourceSection {
  headingPath: string[];
  /**
   * Parallel to headingPath (see HybridChunk). Accepted for compatibility so a
   * HybridChunk can be passed as-is; not re-emitted, because a unit's address is
   * its heading path and the levels are only needed to assert that invariant.
   */
  headingLevels?: number[];
  /** Inclusive start offset into `source`. */
  start: number;
  /** Exclusive end offset into `source`. */
  end: number;
  /** Must equal source.slice(start, end) -- checked, not trusted. */
  text: string;
}

/** Compile-time proof that the mechanical chunker's chunk already is a SourceSection. */
type AssertAssignable<A extends B, B> = A;
type HybridChunkIsSourceSection = AssertAssignable<HybridChunk, SourceSection>;

/** One capsule-sized unit of the source, with the provenance of its boundaries. */
export interface SegmentUnit {
  /** Exactly source.slice(start, end). */
  text: string;
  start: number;
  end: number;
  /** Address of the unit: the heading path of its FIRST section. */
  headingPath: string[];
  /** sha256 (hex) of `text` -- the value a receipt can use to skip recompute. */
  inputHash: string;
  /** Why this unit's boundaries are where they are (grammar above). */
  boundaryReason: string;
  /**
   * Indexes into the caller's `sections` array that compose this unit. Every
   * input section is accounted for in exactly one unit, even when it overlapped
   * an earlier one and contributed no text of its own.
   */
  sectionIndexes: number[];
}

/**
 * The model-owned seam. Injected, never constructed here: this module contains no
 * default, no fallback and no heuristic about subject matter.
 */
export interface BoundaryJudge {
  decide(input: {
    left: string;
    right: string;
    leftHeading: string[];
    rightHeading: string[];
  }): Promise<{ merge: boolean; reason: string }>;
}

export interface SegmentationOptions {
  judge?: BoundaryJudge;
  /**
   * Ceiling in characters, applied at section boundaries only. Default 8000.
   * A single section larger than it is emitted intact with an explicit reason,
   * because cutting inside a section is the mechanical chunker's job.
   */
  maxUnitChars?: number;
}

export interface SegmentationResult {
  units: SegmentUnit[];
  /**
   * True only when a judge was injected AND every adjacent section pair got a
   * well-formed answer. False means at least one boundary in `units` is
   * structural and the run is being told so.
   */
  judged: boolean;
  /** True only when concatenating `units[].text` in order reproduces `source`. */
  coverageExact: boolean;
}

export const DEFAULT_MAX_UNIT_CHARS = 8000;
/** The exact reason every unit carries when no judge was injected. */
export const STRUCTURE_ONLY_REASON = "structure-only: no boundary judge";

interface PreparedSection {
  /** Index into the caller's `sections`. */
  index: number;
  /** Effective start (after de-duplicating any overlap with earlier sections). */
  start: number;
  end: number;
  headingPath: string[];
  /** Set when an earlier section already owned the head of this one. */
  clip?: { declaredStart: number };
}

interface PairDecision {
  merge: boolean;
  /** The judge's own words, or the failure notice. */
  reason: string;
  judged: boolean;
}

interface Run {
  from: number;
  to: number;
}

interface Piece extends Run {
  /** This piece exists because a run exceeded maxUnitChars. */
  sizeSplit: boolean;
  /** This piece is still over the ceiling: one section, no boundary inside it. */
  oversized: boolean;
  /** Chars of the run that was split (the honest number, not this piece's). */
  runChars: number;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Deterministic, bounded rendering of a judge answer or a thrown value. */
function describe(value: unknown, limit = 160): string {
  let rendered: string;
  if (typeof value === "string") rendered = value;
  else {
    try {
      rendered = JSON.stringify(value) ?? String(value);
    } catch {
      rendered = String(value);
    }
  }
  const flat = rendered.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || "Error";
  if (typeof error === "string") return error;
  return describe(error);
}

/** Why a judge answer cannot be obeyed. Empty array means it is well formed. */
function answerFaults(answer: unknown): string[] {
  if (!answer || typeof answer !== "object") return [`answer is ${typeName(answer)}, expected {merge, reason}`];
  const shape = answer as { merge?: unknown; reason?: unknown };
  const faults: string[] = [];
  if (typeof shape.merge !== "boolean") faults.push(`merge is ${typeName(shape.merge)}, expected boolean`);
  if (typeof shape.reason !== "string") faults.push(`reason is ${typeName(shape.reason)}, expected string`);
  else if (!shape.reason.trim()) faults.push("reason is empty (a merge must record why)");
  return faults;
}

/**
 * Ranges are validated, never repaired: a section whose text is not the bytes at
 * its range, or whose order disagrees with the document, is a caller defect that
 * must surface instead of being silently normalised into something plausible.
 *
 * Overlaps, however, are de-duplicated mechanically: text already owned by an
 * earlier section is not emitted twice, and the later section keeps only its
 * uncovered tail. A section with nothing left (fully covered, or zero-length) is
 * recorded as absorbed so its index still lands on the unit that owns its bytes.
 */
function prepareSections(
  source: string,
  sections: SourceSection[],
): { parts: PreparedSection[]; absorbed: number[] } {
  const parts: PreparedSection[] = [];
  const absorbed: number[] = [];
  let covered = 0;
  let lastStart = -1;
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    if (!section || typeof section !== "object") {
      throw new Error(`section ${i} is missing; segmentation cannot treat a hole in the section list as a boundary`);
    }
    const { start, end } = section;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < 0) {
      throw new Error(`section ${i} has an invalid range [${String(start)}, ${String(end)}); ranges must be non-negative integers`);
    }
    if (end > source.length) {
      throw new Error(`section ${i} claims [${start}, ${end}) but the source is only ${source.length} chars`);
    }
    if (start < lastStart) {
      throw new Error(
        `sections are out of document order at section ${i}: it starts at ${start}, before section ${i - 1} started at ${lastStart}; segmentation does not silently re-sort input`,
      );
    }
    lastStart = start;
    if (!Array.isArray(section.headingPath) || section.headingPath.some((entry) => typeof entry !== "string")) {
      throw new Error(`section ${i} has no headingPath (string[]); a unit address cannot be invented`);
    }
    if (typeof section.text !== "string") {
      throw new Error(`section ${i} has no text`);
    }
    if (section.text !== source.slice(start, end)) {
      throw new Error(
        `section ${i} text is not source.slice(${start}, ${end}); pass the exact bytes at the range (the chunker's own rule) instead of a rewritten copy`,
      );
    }
    if (end <= start || end <= covered) {
      absorbed.push(i);
      continue;
    }
    const effectiveStart = Math.max(start, covered);
    parts.push({
      index: i,
      start: effectiveStart,
      end,
      headingPath: [...section.headingPath],
      ...(effectiveStart > start ? { clip: { declaredStart: start } } : {}),
    });
    covered = end;
  }
  return { parts, absorbed };
}

/** Give every absorbed section index the unit that already owns its position. */
function attributeAbsorbed(
  sections: SourceSection[],
  parts: PreparedSection[],
  absorbed: number[],
): Map<number, number[]> {
  const byPart = new Map<number, number[]>();
  if (!parts.length) return byPart;
  for (const index of absorbed) {
    const at = sections[index].start;
    let home = 0;
    for (let p = 0; p < parts.length; p += 1) {
      if (parts[p].start <= at) home = p;
      else break;
    }
    const list = byPart.get(home) ?? [];
    list.push(index);
    byPart.set(home, list);
  }
  return byPart;
}

/**
 * One decision per adjacent section pair, asked in document order. A judge
 * failure (throw, malformed shape, empty reason) keeps the structural boundary
 * and is recorded verbatim -- the pair is never silently merged, and never
 * silently dropped from the run's accounting.
 */
async function decidePairs(
  raw: string,
  parts: PreparedSection[],
  judge: BoundaryJudge | undefined,
): Promise<PairDecision[]> {
  const decisions: PairDecision[] = [];
  for (let at = 0; at + 1 < parts.length; at += 1) {
    const left = parts[at];
    const right = parts[at + 1];
    if (!judge) {
      decisions.push({ merge: false, reason: STRUCTURE_ONLY_REASON, judged: false });
      continue;
    }
    const label = `sections ${left.index}->${right.index}`;
    try {
      const answer = await judge.decide({
        left: raw.slice(left.start, left.end),
        right: raw.slice(right.start, right.end),
        leftHeading: [...left.headingPath],
        rightHeading: [...right.headingPath],
      });
      const faults = answerFaults(answer);
      if (faults.length) {
        decisions.push({
          merge: false,
          reason: `judge failed at ${label}: malformed answer (${faults.join("; ")}) [${describe(answer)}]; structural boundary kept`,
          judged: false,
        });
        continue;
      }
      const shaped = answer as { merge: boolean; reason: string };
      decisions.push({ merge: shaped.merge === true, reason: shaped.reason.trim(), judged: true });
    } catch (error) {
      decisions.push({
        merge: false,
        reason: `judge failed at ${label}: ${errorText(error)}; structural boundary kept`,
        judged: false,
      });
    }
  }
  return decisions;
}

/** Maximal contiguous runs of sections the judge agreed to merge. */
function mergeRuns(count: number, decisions: PairDecision[]): Run[] {
  const runs: Run[] = [];
  if (!count) return runs;
  let from = 0;
  for (let at = 0; at + 1 < count; at += 1) {
    if (!decisions[at].merge) {
      runs.push({ from, to: at });
      from = at + 1;
    }
  }
  runs.push({ from, to: count - 1 });
  return runs;
}

/**
 * Apply the ceiling inside one run, cutting only where the caller's own sections
 * already cut. A lone section over the ceiling stays whole and is reported.
 */
function splitRun(parts: PreparedSection[], run: Run, maxUnitChars: number): Piece[] {
  const runChars = parts[run.to].end - parts[run.from].start;
  if (runChars <= maxUnitChars) return [{ ...run, sizeSplit: false, oversized: false, runChars }];
  const pieces: Piece[] = [];
  let from = run.from;
  while (from <= run.to) {
    let to = from;
    while (to + 1 <= run.to && parts[to + 1].end - parts[from].start <= maxUnitChars) to += 1;
    const chars = parts[to].end - parts[from].start;
    pieces.push({ from, to, sizeSplit: true, oversized: chars > maxUnitChars, runChars });
    from = to + 1;
  }
  return pieces;
}

/**
 * Segment `source` into capsule-sized units.
 *
 * Boundaries are the caller's section boundaries, moved only by `opts.judge` and
 * by the size ceiling (which labels its cuts as size cuts). The result reports
 * whether the judge really decided every pair (`judged`) and whether the units
 * reproduce the source verbatim (`coverageExact`).
 */
export async function segmentSource(
  source: string,
  sections: SourceSection[],
  opts: SegmentationOptions = {},
): Promise<SegmentationResult> {
  const raw = typeof source === "string" ? source : String(source ?? "");
  const list = Array.isArray(sections) ? sections : [];
  const maxUnitChars = Math.max(1, Math.floor(opts.maxUnitChars ?? DEFAULT_MAX_UNIT_CHARS));
  const judge = opts.judge;

  const { parts, absorbed } = prepareSections(raw, list);
  const decisions = await decidePairs(raw, parts, judge);
  const absorbedByPart = attributeAbsorbed(list, parts, absorbed);

  const units: SegmentUnit[] = [];
  for (const run of mergeRuns(parts.length, decisions)) {
    for (const piece of splitRun(parts, run, maxUnitChars)) {
      const start = parts[piece.from].start;
      const end = parts[piece.to].end;
      const text = raw.slice(start, end);
      const reasons: string[] = [];

      // Left edge: the boundary that opens this unit.
      if (piece.from === 0) {
        reasons.push(judge ? "document start: no left boundary to judge" : STRUCTURE_ONLY_REASON);
      } else if (!judge) {
        reasons.push(STRUCTURE_ONLY_REASON);
      } else {
        const decision = decisions[piece.from - 1];
        reasons.push(
          decision.judged
            ? decision.merge
              ? `judge merge: ${decision.reason}`
              : `judge split: ${decision.reason}`
            : decision.reason,
        );
      }
      // Internal boundaries the judge merged away -- the merge's own rationale.
      for (let at = piece.from; at < piece.to; at += 1) {
        const decision = decisions[at];
        reasons.push(decision.judged ? `judge merge: ${decision.reason}` : decision.reason);
      }
      // Mechanical de-duplication notes for the sections inside this unit.
      for (let p = piece.from; p <= piece.to; p += 1) {
        const part = parts[p];
        if (!part.clip) continue;
        reasons.push(
          `overlap clipped: section ${part.index} declared [${part.clip.declaredStart}, ${part.end}) but chars before ${part.start} are already in an earlier unit; only its uncovered tail is included here`,
        );
      }
      if (piece.sizeSplit) {
        reasons.push(
          `size split at section boundary: the run is ${piece.runChars} chars, over maxUnitChars=${maxUnitChars}; mechanical split, not a semantic boundary`,
        );
      }
      if (piece.oversized) {
        reasons.push(
          `no section boundary inside: section ${parts[piece.from].index} alone is ${end - start} chars, over maxUnitChars=${maxUnitChars}; emitted intact rather than cut mid-section`,
        );
      }

      const sectionIndexes: number[] = [];
      for (let p = piece.from; p <= piece.to; p += 1) {
        sectionIndexes.push(parts[p].index, ...(absorbedByPart.get(p) ?? []));
      }
      sectionIndexes.sort((a, b) => a - b);

      units.push({
        text,
        start,
        end,
        headingPath: [...parts[piece.from].headingPath],
        inputHash: sha256Hex(text),
        boundaryReason: reasons.join("; "),
        sectionIndexes,
      });
    }
  }

  // No unit may carry text that is not the bytes at its own range; if that ever
  // fails the units are not returned at all.
  for (const unit of units) {
    if (unit.text !== raw.slice(unit.start, unit.end)) {
      throw new Error(
        `segmentation produced unit [${unit.start}, ${unit.end}) whose text is not the source slice; refusing to return it`,
      );
    }
    if (unit.text.length === 0) {
      throw new Error(`segmentation produced an empty unit at [${unit.start}, ${unit.end}); refusing to return it`);
    }
  }

  // The coverage claim IS this comparison -- not an assumption about the input.
  const coverageExact = units.map((unit) => unit.text).join("") === raw;

  return {
    units,
    judged: decisions.length > 0 && decisions.every((decision) => decision.judged),
    coverageExact,
  };
}

/**
 * The ranges of `source` that no unit covers, in document order. Evidence for the
 * `coverageExact: false` case: a caller sees exactly which bytes the sections it
 * supplied did not include (chunk.ts ranges, for example, exclude heading lines)
 * instead of a silently shortened corpus.
 */
export function coverageGaps(source: string, units: SegmentUnit[]): Array<{ start: number; end: number }> {
  const gaps: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const unit of units) {
    if (unit.start > cursor) gaps.push({ start: cursor, end: unit.start });
    cursor = Math.max(cursor, unit.end);
  }
  if (cursor < source.length) gaps.push({ start: cursor, end: source.length });
  return gaps;
}

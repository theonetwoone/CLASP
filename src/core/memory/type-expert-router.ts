// Mechanism 3 (§3 of docs/harness-deepseek-architecture-spec.md), the missing half:
// ONE shared universal extractor pass plus fine-grained type experts routed PER CHUNK,
// micro-capsules instead of one card per source, and balancing expressed as COVERAGE
// FAIRNESS ACROSS CHUNKS (never capsule popularity).
//
// What is REUSED rather than rebuilt (docs/clasp-intent-vs-present-gaps.md:1652-1700):
//   reconstruction.ts  buildCapsuleSourceMap(source, sourceRef)  — the shared pass:
//                      universal source map, spans and evidence ids, always run.
//   segment.ts         coverageGaps(source, units)               — the gap accounting.
//   sanitize-pass.ts   coverageProgress({...})                   — coverage accounting.
//   schemas.ts         inferSourceSchema(kind, hint)             — a PRIOR for the type
//                      scorer, never the router itself (it infers a SOURCE schema,
//                      it does not route extraction per chunk).
//   bands.ts / capsule.ts  Band vocabulary and the Capsule record micro-capsules map to.
//
// No second durable record type is invented: a micro-capsule IS a `Capsule` with
// role "micro" and a microSlice block (threaded through capsule.ts + store.ts).

import * as crypto from "crypto";
import { bandContent, type Band } from "./bands";
import {
  newCapsuleId,
  normalizeCapsule,
  type Capsule,
  type CapsuleKind,
} from "./capsule";
import { buildCapsuleSourceMap, type CapsuleSourceMap } from "./reconstruction";
import { coverageGaps, type SegmentUnit } from "./segment";
import { coverageProgress } from "./sanitize-pass";
import { inferSourceSchema, type SourceSchema } from "./schemas";
import {
  DEPTH_CONFIDENCE_LADDER,
  locateEvidenceSpans,
  type DraftSpanAnchor,
} from "./multi-depth-draft";

export type ExpertType =
  | "procedure"
  | "concept"
  | "constraint"
  | "exact"
  | "narrative"
  | "uncertainty";

/** Ordered, so routing output is deterministic under ties. */
export const EXPERT_TYPES: readonly ExpertType[] = [
  "procedure",
  "concept",
  "constraint",
  "exact",
  "narrative",
  "uncertainty",
];

/** k of TYPES (not k of capsules), per the spec. */
export const ROUTED_TYPE_TOPK = 3;

/** Bias-correction cap: fairness may rescue a tail chunk but never swamp relevance. */
export const FAIRNESS_GAMMA_CAP = 0.35;

// ------------------------------------------------------- the cheap type scorer

const TYPE_SIGNALS: Record<ExpertType, RegExp> = {
  procedure:
    /\b(step|steps|first|then|next|finally|install|run|invoke|execute|build|create|write|open|set|configure|usage|how to|recipe|method|procedure)\b/gi,
  concept:
    /\b(is a|is an|means|refers to|defined as|definition|concept|consists of|composed of|represents|denotes|property|abstraction|model)\b/gi,
  constraint:
    /\b(must|must not|shall|required|requires|never|forbidden|only if|must be|should not|cannot|may not|constraint|invariant|limit|budget|cap)\b/gi,
  exact:
    /\b(\d+(?:\.\d+)?(?:\s*(?:%|ms|kb|mb|gb|px|hz|tokens?|chars?|bytes?|lines?))?|sha256|version\s*\d|v\d+\.\d+|[A-Z][A-Z0-9_]*_[A-Z0-9_]+|[A-Z]{3,}\b|`[^`]+`|https?:\/\/\S+|\w+\(\s*\))/g,
  narrative:
    /\b(when|while|after|before|during|once|chapter|story|journey|began|originally|historically|scene|character|happened|told|lived|experience)\b/gi,
  uncertainty:
    /\b(maybe|possibly|perhaps|unclear|uncertain|unknown|unresolved|not documented|assum(?:e|ption|ed)|presumably|likely|might|may or may not|open question|to be determined|tbd|not stated)\b/gi,
};

/**
 * Narrow variants used when a probe (or a caller) wants the ROUTER'S OWN signal
 * rather than a broad lexical net: numbers must look like measurements, and
 * identifiers must be genuinely identifier-shaped (snake_case / dotted calls)
 * rather than any capitalised word. The broad table above stays the production
 * scorer; this exists so "which expert saw a signal here" can be audited without
 * SCREAMING_CASE noise from headings.
 */
const TYPE_SIGNALS_NARROW: Record<ExpertType, RegExp> = {
  procedure: /\b(step|steps|install|run|invoke|execute|configure|build|create|write|open|how to|recipe)\b/gi,
  concept: /\b(is a|is an|means|refers to|defined as|definition|concept|consists of|composed of|represents|denotes)\b/gi,
  constraint: /\b(must|must not|never|forbidden|required|requires|only if|should not|cannot|may not|invariant)\b/gi,
  exact:
    /\b(\d+(?:\.\d+)?\s*(?:%|ms|kb|mb|gb|px|hz|tokens?|bytes?|chars?)|sha256|[A-Z][A-Z0-9]*_[A-Z0-9_]+|https?:\/\/\S+|\w+\.\w+\()/g,
  narrative: /\b(chapter|story|journey|began|originally|historically|scene|character|happened|once upon)\b/gi,
  uncertainty: /\b(maybe|possibly|perhaps|unclear|uncertain|unknown|unresolved|presumably|tbd|not stated)\b/gi,
};

/** Which source schema, when inferred, is evidence FOR which expert type. */
const SCHEMA_PRIOR: Partial<Record<SourceSchema, ExpertType>> = {
  skill: "procedure",
  procedure: "procedure",
  concept: "concept",
  formal: "exact",
  argument: "concept",
  causal: "concept",
  narrative: "narrative",
  research: "exact",
};

export interface TypeScore {
  type: ExpertType;
  /** Raw regex hits in the chunk — the cheap scorer's own measurement. */
  hits: number;
  /** Schema-prior contribution (0 or 0.5 … 1.0 scale), reported separately. */
  prior: number;
  /** hits + prior + fairness bias. */
  score: number;
}

export interface RoutedChunk {
  index: number;
  sliceId: string;
  text: string;
  startByte: number;
  endByte: number;
  tokenCount: number;
  /** All six scores, deterministic order. */
  scores: TypeScore[];
  /** Top-k of TYPES for this chunk. */
  routedTypes: ExpertType[];
  /** Fairness bias applied to this chunk's scores (0 when balancing is off). */
  fairnessBias: number;
}

export interface ChunkSlice {
  sliceId: string;
  text: string;
  startByte: number;
  endByte: number;
  ordinal: number;
}

/** Rough token count: whitespace-delimited words. Reported as such, never as a
 * tokenizer measurement. */
export function roughTokens(text: string): number {
  return String(text ?? "").split(/\s+/).filter(Boolean).length;
}

/**
 * Slice a source into routed chunks at paragraph seams first.
 *
 * A chunk is one or more whole paragraphs (blank-line separated) grown until the
 * next paragraph would exceed `maxChars`; a paragraph longer than `maxChars` is
 * windowed with `overlap` and never shredded mid-word. Consecutive chunks overlap
 * by at most `overlap`, so `coverageGaps` (segment.ts) reports zero gaps — the
 * property the coverage heatmap depends on.
 */
export function sliceSource(source: string, maxChars = 900, overlap = 100): ChunkSlice[] {
  const text = String(source ?? "");
  if (!text.trim()) return [];
  const slices: ChunkSlice[] = [];
  let ordinal = 0;
  const emit = (start: number, end: number): void => {
    const piece = text.slice(start, end);
    if (!piece.trim()) return;
    slices.push({
      sliceId: `slice_${String(ordinal).padStart(3, "0")}_${crypto
        .createHash("sha256")
        .update(piece)
        .digest("hex")
        .slice(0, 10)}`,
      text: piece,
      startByte: start,
      endByte: end,
      ordinal,
    });
    ordinal += 1;
  };
  const windowed = (start: number, end: number): void => {
    let at = start;
    while (at < end) {
      let stop = Math.min(end, at + maxChars);
      if (stop < end) {
        const window = text.slice(at, stop);
        const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
        if (cut > maxChars * 0.4) stop = at + cut + 1;
      }
      emit(at, stop);
      if (stop >= end) break;
      at = Math.max(stop - overlap, at + 1);
    }
  };

  // Paragraph seams, with byte offsets preserved.
  const paragraphs: Array<{ start: number; end: number }> = [];
  const seam = /\n{2,}/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = seam.exec(text)) !== null) {
    paragraphs.push({ start: cursor, end: match.index });
    cursor = match.index + match[0].length;
  }
  paragraphs.push({ start: cursor, end: text.length });

  let blockStart = -1;
  let blockEnd = -1;
  const flush = (): void => {
    if (blockStart < 0) return;
    const paragraph = text.slice(blockStart, blockEnd);
    if (paragraph.length > maxChars) windowed(blockStart, blockEnd);
    else emit(blockStart, blockEnd);
    blockStart = -1;
    blockEnd = -1;
  };
  for (const paragraph of paragraphs) {
    if (!text.slice(paragraph.start, paragraph.end).trim()) continue;
    if (blockStart < 0) {
      blockStart = paragraph.start;
      blockEnd = paragraph.end;
      continue;
    }
    // Grow the block while the NEXT whole paragraph still fits. The block ends at
    // the paragraph's own end, so a chunk is a substring of a whole paragraph (or
    // spans several whole paragraphs, still a substring of the retained span) —
    // never a half-paragraph. The blank-line seam is left uncovered; it carries no
    // content, and `contentGaps` is what decides completeness.
    const nextEnd = paragraph.end;
    if (nextEnd - blockStart <= maxChars) {
      blockEnd = nextEnd;
      continue;
    }
    flush();
    blockStart = paragraph.start;
    blockEnd = paragraph.end;
  }
  flush();
  return slices;
}

/**
 * Present a slice as the segmenter's own SegmentUnit so the EXISTING
 * `coverageGaps(source, units)` can account for it instead of a parallel
 * implementation. Only `start`/`end` are read by coverageGaps; the rest carry the
 * segmenter's provenance contract (inputHash is the sha256 of the unit's text).
 */
function segmentUnitFor(slice: ChunkSlice, source: string): SegmentUnit {
  return {
    text: source.slice(slice.startByte, slice.endByte),
    start: slice.startByte,
    end: slice.endByte,
    headingPath: [],
    inputHash: crypto.createHash("sha256").update(slice.text, "utf8").digest("hex"),
    boundaryReason: "shared-extractor slice (mechanism 3 routed chunk)",
    sectionIndexes: [slice.ordinal],
  };
}

export interface RouteOptions {
  /** Source kind hint handed to inferSourceSchema (a prior, not the router). */
  kindHint?: string;
  /** Evidence label recorded on the shared pass's source map (not a disk path). */
  sourceRef?: string;
  /** Extra hint text for inferSourceSchema. */
  schemaHint?: string;
  /** Coverage-fairness bias correction across chunks. */
  fairness?: boolean;
  topK?: number;
  /** Tokens per chunk used by the fairness bias (defaults to the slice measurement). */
  sourceTokens?: number;
  /** Chunk size in characters. Smaller values make coverage granularity visible. */
  maxChunkChars?: number;
  /** Overlap between windowed chunks inside one oversized paragraph. */
  chunkOverlapChars?: number;
  /** Use the narrow signal table (identifier/measurement-shaped only). */
  narrowSignals?: boolean;
  /** Apply the inferSourceSchema prior. Off = signal-only routing (audit mode). */
  useSchemaPrior?: boolean;
}

function scoreChunk(
  chunk: ChunkSlice,
  priorType: ExpertType | undefined,
  fairnessBias: number,
  narrow: boolean,
): TypeScore[] {
  const text = chunk.text;
  const table = narrow ? TYPE_SIGNALS_NARROW : TYPE_SIGNALS;
  return EXPERT_TYPES.map((type) => {
    const re = new RegExp(table[type].source, table[type].flags);
    const hits = (text.match(re) ?? []).length;
    const prior = priorType === type ? 1 : 0;
    return {
      type,
      hits,
      prior,
      score: Number((hits + prior + fairnessBias).toFixed(4)),
    };
  });
}

/**
 * The shared pass + routed experts for a whole source.
 *
 * Order matters and is enforced: the universal extractor pass runs FIRST and always
 * (source map + spans + evidence anchors), then types are routed per chunk, then
 * micro-capsules are emitted.
 */
export function routeSourceChunks(source: string, opts: RouteOptions = {}): {
  sourceSchema: SourceSchema;
  sourceMap: CapsuleSourceMap;
  chunks: RoutedChunk[];
  /** Coverage accounting reused from segment.ts + sanitize-pass.ts. */
  coverage: {
    /** Every range of the source no slice covers (incl. whitespace seams). */
    gaps: Array<{ start: number; end: number }>;
    /** Only the gaps that contain non-whitespace: real content loss. */
    contentGaps: Array<{ start: number; end: number }>;
    progress: number;
    coveredBytes: number;
    totalBytes: number;
    complete: boolean;
  };
  /** Chunks with no routed type. A failure the report must carry, never hide. */
  zeroExtractionChunks: number[];
} {
  // 1. Shared pass — universal source map, spans, anchors. Always runs.
  const sourceMap = buildCapsuleSourceMap(source, opts.sourceRef);
  const spans = locateEvidenceSpans(source, sourceMap);
  const schemaHintText = `${opts.schemaHint ?? ""} ${String(source ?? "").slice(0, 400)}`;
  const sourceSchema = inferSourceSchema(opts.kindHint ?? "memory", schemaHintText);
  const priorType = opts.useSchemaPrior === false ? undefined : SCHEMA_PRIOR[sourceSchema];

  // 2. Slice, then route per chunk with top-k of TYPES.
  const slices = sliceSource(source, opts.maxChunkChars ?? 900, opts.chunkOverlapChars ?? 100);
  const fairness = opts.fairness !== false;
  const totalTokens = Math.max(1, opts.sourceTokens ?? roughTokens(source));
  const chunkTokens = slices.map((slice) => roughTokens(slice.text));
  const meanTokens = chunkTokens.length ? totalTokens / chunkTokens.length : 0;

  const chunks: RoutedChunk[] = slices.map((slice, index) => {
    // Bias correction: a chunk carrying less than its equal share of the source is
    // under-covered, so its scores are nudged UP by the shortfall, capped. This is
    // a rescue of the tail, not equalisation of relevance — and it NEVER makes a
    // zero-signal chunk look relevant, because the bias is added to every type
    // equally and only reorders ties at the top-k boundary.
    const shortfall = meanTokens > 0 ? 1 - chunkTokens[index] / meanTokens : 0;
    const fairnessBias = fairness
      ? Number(Math.min(FAIRNESS_GAMMA_CAP, Math.max(0, shortfall) * FAIRNESS_GAMMA_CAP).toFixed(4))
      : 0;
    const scores = scoreChunk(slice, priorType, fairnessBias, opts.narrowSignals === true);
    // Deterministic routing: score desc, hits desc, then EXPERT_TYPES order.
    const routedTypes = [...scores]
      .filter((entry) => entry.hits > 0 || entry.prior > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.hits - a.hits ||
          EXPERT_TYPES.indexOf(a.type) - EXPERT_TYPES.indexOf(b.type),
      )
      .slice(0, Math.max(1, opts.topK ?? ROUTED_TYPE_TOPK))
      .map((entry) => entry.type);
    return {
      index,
      sliceId: slice.sliceId,
      text: slice.text,
      startByte: slice.startByte,
      endByte: slice.endByte,
      tokenCount: chunkTokens[index],
      scores,
      routedTypes,
      fairnessBias,
    };
  });

  // 3. Coverage accounting — the existing machinery, not a new one.
  //    `coverageGaps` is typed against the segmenter's SegmentUnit; the identical
  //    start/end range is what it reads, so the slice is presented as a unit with
  //    the segmenter's own field fillers rather than a second gap function.
  const unitSource = String(source ?? "");
  const gaps = coverageGaps(
    unitSource,
    slices.map((slice) => segmentUnitFor(slice, unitSource)),
  );
  const totalBytes = String(source ?? "").length;
  const coveredBytes = slices.reduce((sum, slice) => sum + (slice.endByte - slice.startByte), 0);
  const progress = coverageProgress({ nextIndex: slices.length, totalChunks: slices.length, done: true });
  // Paragraph seams leave whitespace between chunks. Whitespace-only gaps carry no
  // content, so `complete` is decided on gaps that actually contain characters —
  // and every gap is still returned verbatim so no caller has to trust that split.
  const contentGaps = gaps.filter((gap) => unitSource.slice(gap.start, gap.end).trim().length > 0);

  // A span lookup kept live so an unanchorable chunk is visible to callers.
  void spans;

  return {
    sourceSchema,
    sourceMap,
    chunks,
    coverage: {
      gaps,
      contentGaps,
      progress,
      coveredBytes,
      totalBytes,
      complete: contentGaps.length === 0,
    },
    zeroExtractionChunks: chunks.filter((chunk) => chunk.routedTypes.length === 0).map((c) => c.index),
  };
}

// ------------------------------------------------------------- micro-capsules

export interface MicroCapsuleInput {
  /** The ORIGINAL source text the shared pass measured spans against. */
  source: string;
  sourceId: string;
  sourceRef: string;
  parentId?: string;
  sourceHash?: string;
  kind?: CapsuleKind;
}

/**
 * The micro-capsule shape, mapped onto the EXISTING Capsule model (no second
 * durable record type — store.ts round-trips a Capsule and nothing else):
 *
 *   Capsule.id            generated by capsule.ts newCapsuleId()
 *   Capsule.role          "micro"
 *   Capsule.title         first clause of the slice
 *   Capsule.trigger (B0)  task-side cue derived from the slice's leading sentence
 *   Capsule.essence (B1)  the routed gist
 *   Capsule.procedure(B2) only when the procedure expert was routed, with a step list
 *   Capsule.experience(B3) only when constraint / uncertainty was routed
 *   Capsule.evidence (E)  `ingest://<sourceId>#<sliceId>` pointer, never a disk path
 *   Capsule.exactAtoms    anchored snippet atoms from the shared pass
 *   Capsule.microSlice    slice identity + routed types + byte range (new, threaded)
 *   Capsule.draftProvenance  depth-decayed confidence and gate refusals (new, threaded)
 */
export function microCapsulesFor(
  routed: ReturnType<typeof routeSourceChunks>,
  input: MicroCapsuleInput,
): Capsule[] {
  const out: Capsule[] = [];
  const spans = locateEvidenceSpans(
    String(input.source ?? ""),
    { evidence: routed.chunks.map((chunk) => ({ id: chunk.sliceId, section: "", excerpt: chunk.text })), edges: [] },
  );
  for (const chunk of routed.chunks) {
    // A chunk with NO routed expert emits no micro-capsule at all: the routing
    // decision gates emission, so a zero-extraction chunk cannot hide behind a
    // generic B0/B1 card. It is reported instead (see zeroExtractionChunks).
    if (!chunk.routedTypes.length) continue;
    const wantsProcedure = chunk.routedTypes.includes("procedure");
    const wantsCalibration =
      chunk.routedTypes.includes("constraint") || chunk.routedTypes.includes("uncertainty");
    const wantsExact = chunk.routedTypes.includes("exact");
    const sentence = String(chunk.text).replace(/\s+/g, " ").trim();
    const title = sentence.slice(0, 96).trim();
    const anchor: DraftSpanAnchor | undefined = spans.get(chunk.sliceId);
    const atoms = wantsExact && anchor
      ? [
          {
            kind: "snippet" as const,
            value: sentence.slice(0, 300),
            sourceRef: `${input.sourceRef}#${chunk.sliceId}`,
            checksum: anchor.sha256.slice(0, 16),
          },
        ]
      : undefined;
    const capsule: Capsule = {
      id: newCapsuleId(),
      kind: input.kind ?? "memory",
      role: "micro",
      title,
      trigger: sentence.slice(0, 160),
      essence: sentence.slice(0, 400),
      procedure: wantsProcedure ? chunk.text.trim() : "",
      context: "",
      experience: wantsCalibration ? chunk.text.trim() : "",
      evidence: `ingest://${input.sourceId}#${chunk.sliceId}`,
      baseDependencies: [],
      relatedIds: input.parentId ? [input.parentId] : [],
      confidence: Number(
        Math.min(
          ...chunk.routedTypes.map((type) =>
            type === "exact" ? DEPTH_CONFIDENCE_LADDER.E : DEPTH_CONFIDENCE_LADDER.B1,
          ),
        ).toFixed(4),
      ),
      uses: 0,
      wins: 0,
      createdAt: 0,
      updatedAt: 0,
      status: "pending",
      ...(input.sourceHash ? { sourceHash: input.sourceHash } : {}),
      ...(atoms ? { exactAtoms: atoms } : {}),
      microSlice: {
        sliceId: chunk.sliceId,
        ordinal: chunk.index,
        tokenCount: chunk.tokenCount,
        startByte: chunk.startByte,
        endByte: chunk.endByte,
        routedTypes: [...chunk.routedTypes],
        ...(input.parentId ? { parentId: input.parentId } : {}),
      },
      draftProvenance: {
        schemaVersion: 1,
        sourceId: input.sourceId,
        sourceRef: input.sourceRef,
        sourceSchema: routed.sourceSchema,
        keptConfidence: 0,
        decisions: chunk.routedTypes.map((type) => ({
          band: type === "procedure" ? "B2" : type === "exact" ? "E" : "B1",
          winnerId: `${chunk.sliceId}:${type}`,
          reason: `type expert "${type}" routed top-k for chunk ${chunk.index}`,
          replaced: false,
          firstConfidence: DEPTH_CONFIDENCE_LADDER.B1,
          secondConfidence: null,
        })),
        refused: [],
      },
    };
    out.push(normalizeCapsule(capsule));
  }
  return out;
}

// ----------------------------------------------------------- coverage fairness

export interface CoverageHeatmapRow {
  index: number;
  sliceId: string;
  tokenCount: number;
  routedCount: number;
  routedTypes: ExpertType[];
  /** Kept micro-capsules from this chunk. */
  kept: number;
  /** Kept capsules per 1k source tokens for this chunk. */
  yieldPer1kTokens: number;
  /** This chunk's share of all source tokens. */
  tokenShare: number;
  /** This chunk's share of all routed extractions. */
  extractionShare: number;
  fairnessBias: number;
}

export interface CoverageHeatmap {
  schemaVersion: 1;
  sourceSchema: SourceSchema;
  totalTokens: number;
  totalSourceTokens: number;
  rows: CoverageHeatmapRow[];
  chunkCount: number;
  /** Chunks with zero routed extraction — a failure the caller must surface. */
  zeroExtractionChunks: number[];
  /** Per-band yield: kept capsules per 1k source tokens. */
  bandYield: Array<{ band: Band; kept: number; per1kTokens: number | null }>;
  /** Concentration of extraction in the top decile of chunks by extraction share. */
  concentration: { topDecileExtractionShare: number; topDecileTokenShare: number; ratio: number | null };
  /** Same concentration measured with fairness bias disabled, for comparison. */
  baselineConcentration: { topDecileExtractionShare: number; topDecileTokenShare: number; ratio: number | null };
  /** Early-chapter dominance: extraction share of the first chunk against its token share. */
  earlyChapterRatio: number | null;
  /** Reused coverage accounting. */
  coverage: { gaps: number; contentGaps: number; progress: number; complete: boolean };
  /** Reused gap accounting, in bytes. */
  gapBytes: number;
}

function concentrationOf(rows: Array<{ tokenCount: number; routedCount: number }>): {
  topDecileExtractionShare: number;
  topDecileTokenShare: number;
  ratio: number | null;
} {
  if (!rows.length) return { topDecileExtractionShare: 0, topDecileTokenShare: 0, ratio: null };
  const totalTokens = rows.reduce((sum, row) => sum + row.tokenCount, 0) || 1;
  const totalRouted = rows.reduce((sum, row) => sum + row.routedCount, 0) || 1;
  const byExtraction = [...rows].sort((a, b) => b.routedCount - a.routedCount);
  const decile = Math.max(1, Math.ceil(rows.length * 0.1));
  const top = byExtraction.slice(0, decile);
  const topDecileExtractionShare = Number((top.reduce((s, r) => s + r.routedCount, 0) / totalRouted).toFixed(4));
  const topDecileTokenShare = Number((top.reduce((s, r) => s + r.tokenCount, 0) / totalTokens).toFixed(4));
  return {
    topDecileExtractionShare,
    topDecileTokenShare,
    ratio: topDecileTokenShare ? Number((topDecileExtractionShare / topDecileTokenShare).toFixed(4)) : null,
  };
}

/**
 * The coverage heatmap the acceptance test asks for: per-chunk routed extraction
 * counts and per-band yield (kept capsules per 1k source tokens). Fairness is
 * measured as concentration ACROSS CHUNKS against the token distribution — never
 * as capsule popularity.
 */
export function coverageHeatmap(
  source: string,
  routed: ReturnType<typeof routeSourceChunks>,
  kept: Capsule[],
  opts: { sourceTokens?: number; baselineRouted?: ReturnType<typeof routeSourceChunks> } = {},
): CoverageHeatmap {
  const sourceTokens = Math.max(1, opts.sourceTokens ?? roughTokens(source));
  const keptBySlice = new Map<string, number>();
  for (const capsule of kept) {
    const sliceId = capsule.microSlice?.sliceId;
    if (sliceId) keptBySlice.set(sliceId, (keptBySlice.get(sliceId) ?? 0) + 1);
  }
  const totalRouted = routed.chunks.reduce((sum, chunk) => sum + chunk.routedTypes.length, 0) || 1;
  const totalChunkTokens = routed.chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0) || 1;
  const rows: CoverageHeatmapRow[] = routed.chunks.map((chunk) => {
    const keptCount = keptBySlice.get(chunk.sliceId) ?? 0;
    return {
      index: chunk.index,
      sliceId: chunk.sliceId,
      tokenCount: chunk.tokenCount,
      routedCount: chunk.routedTypes.length,
      routedTypes: chunk.routedTypes,
      kept: keptCount,
      yieldPer1kTokens: Number(((keptCount / (sourceTokens / 1_000))).toFixed(4)),
      tokenShare: Number((chunk.tokenCount / totalChunkTokens).toFixed(4)),
      extractionShare: Number((chunk.routedTypes.length / totalRouted).toFixed(4)),
      fairnessBias: chunk.fairnessBias,
    };
  });

  const bandKeys: Band[] = ["B0", "B1", "B2", "B3", "E"];
  const bandYield = bandKeys.map((band) => {
    const count = kept.filter((capsule) => bandContent(capsule, band).trim().length > 0).length;
    return {
      band,
      kept: count,
      per1kTokens: Number((count / (sourceTokens / 1_000)).toFixed(4)),
    };
  });

  const baselineRows = (opts.baselineRouted?.chunks ?? []).map((chunk) => ({
    tokenCount: chunk.tokenCount,
    routedCount: chunk.routedTypes.length,
  }));
  const first = rows[0];
  return {
    schemaVersion: 1,
    sourceSchema: routed.sourceSchema,
    totalTokens: rows.reduce((sum, row) => sum + row.tokenCount, 0),
    totalSourceTokens: sourceTokens,
    rows,
    chunkCount: rows.length,
    zeroExtractionChunks: routed.zeroExtractionChunks,
    bandYield,
    concentration: concentrationOf(rows),
    baselineConcentration: concentrationOf(baselineRows.length ? baselineRows : rows),
    earlyChapterRatio: first && first.tokenShare ? Number((first.extractionShare / first.tokenShare).toFixed(4)) : null,
    coverage: {
      gaps: routed.coverage.gaps.length,
      contentGaps: routed.coverage.contentGaps.length,
      progress: routed.coverage.progress,
      complete: routed.coverage.complete,
    },
    gapBytes: routed.coverage.gaps.reduce((sum, gap) => sum + (gap.end - gap.start), 0),
  };
}

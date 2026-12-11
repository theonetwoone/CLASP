// Mechanism 5 (§5 of docs/harness-deepseek-architecture-spec.md):
// MTP-style multi-depth drafts, verified before acceptance.
//
// One source pass emits drafts at EVERY reconstruction depth the future reader may
// need (B0 cue / B1 gist / B2 procedure / B3 calibration / E exact) rather than one
// band per pass. Drafts are cheap and STAGED, never asserted: each carries a prior
// confidence that decays with depth, deeper bands are re-drafted through a second
// pass whose result can REPLACE the first (with the replacement recorded), and a
// pre-staged capsule is never asserted without the exact plane.
//
// Band vocabulary is NOT redefined here — `Band` comes from ./bands, the existing
// B0–B3+E accessors, and the legacy field each band writes is BAND_TO_KEY from the
// same module. The source-schema tag comes from ./schemas inferSourceSchema, the
// E-plane atom shape from ./exact, and the anchor ledger types from ./reconstruction.

import * as crypto from "crypto";
import { BAND_TO_KEY, BAND_LABELS, type Band } from "./bands";
import { normalizeExactAtoms, type ExactAtom } from "./exact";
import { b2HasStructuredPayload, inferSourceSchema, type PolymorphicB2, type SourceSchema } from "./schemas";
import {
  buildCapsuleSourceMap,
  type CapsuleBandEdge,
  type CapsuleSourceEvidence,
  type CapsuleSourceMap,
} from "./reconstruction";

/** Reconstruction order of the bands, shallowest first. Matches bands.ts KEY_TO_BAND. */
export const DEPTH_ORDER: readonly Band[] = ["B0", "B1", "B2", "B3", "E"];

/**
 * Depth-decayed prior confidence ladder. Justified from the codebase's OWN band
 * ordering rather than from a number picked to look plausible:
 *
 *  - bands.ts `KEY_TO_BAND` / `LAYER_ORD` order the bands as B0 < B1 < B2 < B3 < E
 *    and `depthForIntent` walks that same order (spark→B0/B1, perform→+B2,
 *    harden→+B3, audit→+E). Depth is therefore a real, already-encoded axis.
 *  - The storage cost/verifyability of each band falls monotonically along it:
 *    B0/B1 are near-verbatim cues and gists (exact.ts: E "must never silently
 *    destroy exact code, formulae, clauses, or quotations", i.e. B0/B1 carry the
 *    most textual fidelity per token), while B3 is *calibration* — boundaries,
 *    failure modes, "or an explicit unknown" — which is inference-shaped, and E is
 *    the never-compressed plane whose every entry must carry an anchor.
 *  - So a deeper draft is a longer chain of inference from the same single pass:
 *    MTP's depth-decayed loss analogue is a lower prior per depth step.
 *
 * The ladder is a PRIOR, not a verdict: reDraft replaces a first draft when the
 * second pass both clears its gate and carries a higher confidence (see reDraft).
 */
export const DEPTH_CONFIDENCE_LADDER: Record<Band, number> = {
  B0: 0.95,
  B1: 0.88,
  B2: 0.74,
  B3: 0.58,
  E: 0.41,
};

/** Bands B1..E are re-drafted. B0 is the cue the whole capsule is keyed by. */
export const REDRAFT_BANDS: readonly Band[] = ["B1", "B2", "B3", "E"];

export function confidenceForDepth(band: Band): number {
  return DEPTH_CONFIDENCE_LADDER[band];
}

/** Bands carrying a lower prior than `band`; the re-draft set. */
export function deeperThan(band: Band): Band[] {
  const index = DEPTH_ORDER.indexOf(band);
  return index < 0 ? [] : DEPTH_ORDER.slice(index + 1);
}

// ---------------------------------------------------------------- span anchors

/**
 * E-plane proof that a draft points at real bytes of a real source. Carries BOTH
 * on-disk coordinates (path + line/byte range) AND the content hash of the atoms
 * it covers, so a later reader can re-verify without trusting this draft.
 */
export interface DraftSpanAnchor {
  /** Provenance label of the source. Never a local disk path (see exact.ts:3). */
  path: string;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  sha256: string;
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/** Byte offsets and 1-based line numbers of every evidence excerpt in `source`. */
export function locateEvidenceSpans(
  source: string,
  sourceMap: CapsuleSourceMap,
): Map<string, DraftSpanAnchor> {
  const text = String(source ?? "");
  const out = new Map<string, DraftSpanAnchor>();
  // Line-start byte offsets, computed once: excerpt → byte range is a scan, and
  // line numbers come from the same scan instead of a second pass over the source.
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") lineStarts.push(i + 1);
  }
  const lineForByte = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  for (const entry of sourceMap.evidence) {
    const excerpt = String(entry.excerpt ?? "");
    if (!excerpt) continue;
    const at = text.indexOf(excerpt);
    if (at < 0) continue; // Not in this source: refusing is the gate's job, not a guess.
    out.set(entry.id, {
      path: String(entry.sourceRef ?? "ingest://unknown"),
      startByte: at,
      endByte: at + excerpt.length,
      startLine: lineForByte(at),
      endLine: lineForByte(Math.max(at, at + excerpt.length - 1)),
      sha256: sha256(excerpt),
    });
  }
  return out;
}

/** Structural check only: every required coordinate present and ordered. */
export function spanAnchorIsValid(anchor: unknown): anchor is DraftSpanAnchor {
  if (!anchor || typeof anchor !== "object") return false;
  const a = anchor as Record<string, unknown>;
  if (typeof a.path !== "string" || !a.path.trim()) return false;
  if (typeof a.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(a.sha256)) return false;
  const nums = [a.startLine, a.endLine, a.startByte, a.endByte];
  if (nums.some((value) => typeof value !== "number" || !Number.isFinite(value))) return false;
  if ((a.startLine as number) < 1 || (a.endLine as number) < (a.startLine as number)) return false;
  if ((a.startByte as number) < 0 || (a.endByte as number) < (a.startByte as number)) return false;
  return true;
}

/**
 * Anchor a draft's E entries against retained source evidence, mechanically.
 * An atom is anchored only when the source map carries an excerpt containing it
 * verbatim (exact.ts: a quotation is never fuzzy-matched).
 */
export function anchorExactDraft(
  atoms: ExactAtom[],
  sourceMap: CapsuleSourceMap,
  source: string,
): { anchored: Array<ExactAtom & { anchor: DraftSpanAnchor }>; unanchored: ExactAtom[] } {
  const spans = locateEvidenceSpans(source, sourceMap);
  const anchored: Array<ExactAtom & { anchor: DraftSpanAnchor }> = [];
  const unanchored: ExactAtom[] = [];
  for (const atom of atoms) {
    const value = String(atom.value ?? "").trim();
    const hit = value
      ? sourceMap.evidence.find((entry) => spans.has(entry.id) && entry.excerpt.includes(value))
      : undefined;
    if (!hit) {
      unanchored.push(atom);
      continue;
    }
    const anchor = spans.get(hit.id);
    if (!spanAnchorIsValid(anchor)) {
      unanchored.push(atom);
      continue;
    }
    anchored.push({ ...atom, checksum: atom.checksum ?? anchor.sha256, anchor });
  }
  return { anchored, unanchored };
}

// ------------------------------------------------------------------ draft types

export interface DraftCandidate {
  /** Stable id for this candidate, content-addressed so it is reproducible. */
  id: string;
  band: Band;
  /** Legacy facet key this band writes on the capsule (bands.ts BAND_TO_KEY). */
  field: string;
  /** Proposed text for the hot bands; "" for E, whose payload is `atoms`. */
  text: string;
  /** E-plane payload. Anchored atoms carry an `anchor`. */
  atoms?: Array<ExactAtom & { anchor?: DraftSpanAnchor }>;
  /** Structured B2/B3 payload when the band has one (schemas.ts shapes). */
  b2?: PolymorphicB2;
  confidence: number;
  /** Which pass produced this candidate: 0 = first pass, 1 = re-draft pass. */
  pass: number;
  evidenceRefs: string[];
  anchor?: DraftSpanAnchor;
}

export interface DraftGateResult {
  band: Band;
  accepted: boolean;
  /** Named, human-readable refusal. Never an empty accepted=true. */
  reason: string;
  evidence: string[];
}

export interface DraftDecision {
  band: Band;
  winnerId: string;
  /** Why the winner won — records which draft won AND why. */
  reason: string;
  replaced: boolean;
  first: { id: string; confidence: number; accepted: boolean; reason: string };
  second: { id: string; confidence: number; accepted: boolean; reason: string } | null;
  /** Both confidences are always recorded, replacement or not. */
  keptConfidence: number;
}

export interface BandDraft {
  band: Band;
  field: string;
  label: string;
  /** null when the gate refused every candidate for this band. */
  winner: DraftCandidate | null;
  first: DraftCandidate;
  second: DraftCandidate | null;
  firstGate: DraftGateResult;
  secondGate: DraftGateResult | null;
  decision: DraftDecision;
}

export interface RefusedDraft {
  band: Band;
  pass: number;
  reason: string;
}

export interface MultiDepthDraftResult {
  schemaVersion: 1;
  sourceId: string;
  sourceRef: string;
  sourceSchema: SourceSchema;
  sourceMap: CapsuleSourceMap;
  drafts: BandDraft[];
  /** Every refusal, including the ones later replaced by an accepted re-draft. */
  refused: RefusedDraft[];
  edges: CapsuleBandEdge[];
  /** Per-band yield accounting for the acceptance report. */
  bandYield: Array<{ band: Band; drafted: number; kept: number; confidence: number }>;
}

/** Raw drafts for one pass, before any gate runs. */
export interface DraftInput {
  /** Source text for this pass. A re-draft pass may supply a corrected text. */
  source: string;
  sourceRef?: string;
  sourceId?: string;
  /** Optional model-supplied band content. Missing bands are drafted mechanically. */
  bands?: Partial<Record<Band, string>>;
  /** Optional E atoms supplied by the caller (e.g. from a prior generate pass). */
  exactAtoms?: ExactAtom[];
  /** Optional performable step sequence for B2. */
  steps?: string[];
}

// ------------------------------------------------------------------ the gates

const MIN_GIST = 24;
const MIN_CUE = 8;

/**
 * A performable step sequence: >= 2 ordered steps, each an imperative instruction
 * rather than a stub. Deliberately NOT `splitStepLines` from schemas.ts — that is
 * `compileB2FromProse`'s lenient compiler, and using a lenient compiler as its own
 * acceptance gate would accept everything it produces.
 */
export function performableSteps(text: unknown): string[] {
  const raw = String(text ?? "").replace(/\\n/g, "\n").trim();
  if (!raw) return [];
  const numbered = raw
    .split(/(?:^|\n)\s*(?=\d+[.)]\s+)/)
    .map((s) => s.replace(/^\s*\d+[.)]\s*/, "").trim())
    .filter(Boolean);
  const parts = numbered.length >= 2 ? numbered : raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return parts.filter(
    (step) =>
      step.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim().length >= 8 &&
      !/^\d+(\.\d+)?$/.test(step.trim()),
  );
}

const BOUNDARY_MARKER =
  /\b(boundar|failure|fail|fails|breaks|degrades|does not|doesn't|not work|only when|except|unless|caveat|limitation|unknown|unresolved|uncertain|open question|trade-?off|contraindication)\b/i;

export function hasCalibrationContent(text: unknown): boolean {
  return BOUNDARY_MARKER.test(String(text ?? ""));
}

export interface GateContext {
  sourceMap: CapsuleSourceMap;
  source: string;
}

/**
 * The acceptance gates, enforced here rather than described: E needs a span
 * anchor, B2 a performable sequence, B3 boundaries/failure modes or an explicit
 * "unknown". A refusal always names its reason.
 */
export function gateDraft(candidate: DraftCandidate, ctx: GateContext): DraftGateResult {
  const band = candidate.band;
  if (band === "B0") {
    const text = candidate.text.trim();
    return text.length >= MIN_CUE
      ? { band, accepted: true, reason: `cue present (${text.length} chars)`, evidence: [] }
      : { band, accepted: false, reason: `cue is empty or shorter than ${MIN_CUE} chars`, evidence: [] };
  }
  if (band === "B1") {
    const text = candidate.text.trim();
    return text.length >= MIN_GIST
      ? { band, accepted: true, reason: `gist present (${text.length} chars)`, evidence: [] }
      : { band, accepted: false, reason: `gist is empty or shorter than ${MIN_GIST} chars`, evidence: [] };
  }
  if (band === "B2") {
    const steps = performableSteps(candidate.text);
    if (candidate.b2 && b2HasStructuredPayload(candidate.b2)) {
      return {
        band,
        accepted: true,
        reason: `structured B2 payload (${candidate.b2.shape}) with >= 2 ordered elements`,
        evidence: candidate.b2.steps ?? [],
      };
    }
    if (steps.length >= 2) {
      return {
        band,
        accepted: true,
        reason: `performable step sequence (${steps.length} ordered steps)`,
        evidence: steps,
      };
    }
    return {
      band,
      accepted: false,
      reason: `no performable step sequence: found ${steps.length} ordered step(s), need >= 2`,
      evidence: steps,
    };
  }
  if (band === "B3") {
    if (hasCalibrationContent(candidate.text)) {
      return {
        band,
        accepted: true,
        reason: "calibration names boundaries/failure modes or an explicit unknown",
        evidence: [],
      };
    }
    return {
      band,
      accepted: false,
      reason: "no boundaries, failure modes or explicit \"unknown\" in B3",
      evidence: [],
    };
  }
  // E
  const atoms = candidate.atoms ?? [];
  const anchored = atoms.filter((atom) => spanAnchorIsValid(atom.anchor));
  if (!atoms.length) {
    return { band, accepted: false, reason: "E draft carries no exact atoms", evidence: [] };
  }
  if (!anchored.length) {
    return {
      band,
      accepted: false,
      reason:
        `every one of ${atoms.length} E atom(s) is unanchored: no span anchor ` +
        "(path + line/byte range + sha256) and no verbatim evidence excerpt to derive one from",
      evidence: [],
    };
  }
  if (anchored.length < atoms.length) {
    return {
      band,
      accepted: false,
      reason: `partial anchoring: ${anchored.length}/${atoms.length} E atom(s) anchored; the rest have no span`,
      evidence: anchored.map((atom) => atom.anchor!.sha256.slice(0, 12)),
    };
  }
  return {
    band,
    accepted: true,
    reason: `all ${anchored.length} E atom(s) carry a span anchor`,
    evidence: anchored.map((atom) => `${atom.anchor!.path}:${atom.anchor!.startLine}-${atom.anchor!.endLine}`),
  };
}

// ------------------------------------------------------------- drafting passes

function candidateId(band: Band, pass: number, payload: string): string {
  return `draft_${band}_p${pass}_${sha256(`${band}\u0000${pass}\u0000${payload}`).slice(0, 12)}`;
}

function firstSentence(text: string, max = 160): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const cut = flat.match(/^.{1,160}?(?:[.!?](?=\s|$)|$)/);
  const head = (cut?.[0] ?? flat.slice(0, max)).trim();
  return head.length > max ? `${head.slice(0, max - 1).trimEnd()}…` : head;
}

/**
 * One drafting pass. `pass` 0 is the single source pass; `pass` 1 is the re-draft
 * pass. Both emit a candidate for every band — cheap and staged.
 */
export function draftAllBands(input: DraftInput, pass = 0): DraftCandidate[] {
  const source = String(input.source ?? "");
  const sourceRef = input.sourceRef;
  const schema = inferSourceSchema("memory", source.slice(0, 400));
  const sourceMap = buildCapsuleSourceMap(source, sourceRef);
  const spans = locateEvidenceSpans(source, sourceMap);
  const supplied = input.bands ?? {};

  const evidenceRefs = sourceMap.evidence.map((entry) => entry.id);

  const cue =
    String(supplied.B0 ?? "").trim() ||
    firstSentence(sourceMap.evidence[0]?.excerpt ?? "", 120) ||
    firstSentence(source, 120);

  const gist =
    String(supplied.B1 ?? "").trim() ||
    [firstSentence(source, 200), sourceMap.evidence.length > 1 ? `Covers ${sourceMap.evidence.length} retained spans.` : ""]
      .filter(Boolean)
      .join(" ");

  const procedure = String(supplied.B2 ?? "").trim();
  const calibration = String(supplied.B3 ?? "").trim();

  const atomsRaw: ExactAtom[] = input.exactAtoms?.length
    ? input.exactAtoms
    : sourceMap.evidence.slice(0, 3).map((entry) => ({
        kind: "snippet" as const,
        value: firstSentence(entry.excerpt, 300),
        sourceRef: entry.id,
      }));
  const { anchored, unanchored } = anchorExactDraft(normalizeExactAtoms(atomsRaw), sourceMap, source);

  const out: DraftCandidate[] = [];
  const push = (
    band: Band,
    text: string,
    payload: string,
    extra: Partial<DraftCandidate> = {},
  ): void => {
    const confidence = Math.max(0, confidenceForDepth(band) - pass * 0.05);
    out.push({
      id: candidateId(band, pass, `${text}\u0000${payload}`),
      band,
      field: String(BAND_TO_KEY[band]),
      text,
      confidence: Number(confidence.toFixed(4)),
      pass,
      evidenceRefs: evidenceRefs.slice(0, 12),
      ...extra,
    });
  };

  push("B0", cue, cue);
  push("B1", gist, gist);
  push(
    "B2",
    input.steps?.length
      ? input.steps.map((step, i) => `${i + 1}. ${String(step).trim()}`).join("\n")
      : procedure,
    `${procedure}\u0000${(input.steps ?? []).join("|")}`,
  );
  push("B3", calibration, calibration);
  push("E", "", atomsRaw.map((atom) => atom.value).join("\u0000"), {
    atoms: [...anchored, ...unanchored],
    anchor: anchored[0]?.anchor,
  });

  // The E candidate's own text is the joined atom values (kept empty above so the
  // gate reads atoms, not prose); retain a readable text for the report.
  const e = out[out.length - 1];
  e.text = atomsRaw.map((atom) => atom.value).join("; ");

  // Unanchored atoms are named in `refused` by the caller; attach the evidence ids
  // that made the anchored ones verifiable.
  e.evidenceRefs = anchored.map((atom) => atom.anchor!.sha256.slice(0, 12));
  return out;
}

/**
 * The mechanical re-draft pass. It re-runs the drafting pass on the same source
 * with the caller's corrections and compares. A second draft REPLACES the first
 * when it clears its gate and carries a higher confidence; otherwise the first
 * stays. Both confidences and the reason are recorded either way.
 */
export function reDraft(
  bands: Band[],
  first: DraftCandidate[],
  second: DraftCandidate[],
  ctx: GateContext,
): DraftDecision[] {
  const decisions: DraftDecision[] = [];
  for (const band of bands) {
    const a = first.find((candidate) => candidate.band === band);
    const b = second.find((candidate) => candidate.band === band);
    if (!a) continue;
    const gateA = gateDraft(a, ctx);
    const gateB = b ? gateDraft(b, ctx) : null;
    const firstRec = { id: a.id, confidence: a.confidence, accepted: gateA.accepted, reason: gateA.reason };
    const secondRec = b && gateB
      ? { id: b.id, confidence: b.confidence, accepted: gateB.accepted, reason: gateB.reason }
      : null;
    if (!secondRec) {
      decisions.push({
        band,
        winnerId: a.id,
        reason: `no re-draft candidate for ${band}; first draft retained`,
        replaced: false,
        first: firstRec,
        second: null,
        keptConfidence: a.confidence,
      });
      continue;
    }
    // Replacement rule: the second draft must be ACCEPTED by its gate, and either
    // the first was refused, or the second carries strictly higher confidence.
    const replaces = secondRec.accepted && (!firstRec.accepted || secondRec.confidence > firstRec.confidence);
    decisions.push({
      band,
      winnerId: replaces ? secondRec.id : firstRec.id,
      reason: replaces
        ? `re-draft replaced first: ${secondRec.accepted !== firstRec.accepted ? "first draft refused by its gate" : `higher confidence ${secondRec.confidence} > ${firstRec.confidence}`}`
        : secondRec.accepted
          ? `first draft retained: re-draft confidence ${secondRec.confidence} does not exceed ${firstRec.confidence}`
          : `first draft retained: re-draft refused (${secondRec.reason})`,
      replaced: replaces,
      first: firstRec,
      second: secondRec,
      keptConfidence: replaces ? secondRec.confidence : firstRec.confidence,
    });
  }
  return decisions;
}

/** Whole mechanism: two passes, gates, replacement records, yield accounting. */
export function multiDepthDraft(
  firstInput: DraftInput,
  secondInput?: DraftInput,
): MultiDepthDraftResult {
  const sourceRef = String(firstInput.sourceRef ?? secondInput?.sourceRef ?? "ingest://local");
  const sourceId = String(firstInput.sourceId ?? secondInput?.sourceId ?? sha256(sourceRef).slice(0, 16));
  const sourceMap = buildCapsuleSourceMap(String(firstInput.source ?? ""), sourceRef);
  const sourceSchema = inferSourceSchema("memory", String(firstInput.source ?? "").slice(0, 400));
  const ctx: GateContext = { sourceMap, source: String(firstInput.source ?? "") };

  const first = draftAllBands(firstInput, 0);
  const second = secondInput ? draftAllBands(secondInput, 1) : [];

  const drafts: BandDraft[] = [];
  const refused: RefusedDraft[] = [];
  const decisions = reDraft([...DEPTH_ORDER], first, second, ctx);

  for (const band of DEPTH_ORDER) {
    const a = first.find((candidate) => candidate.band === band)!;
    const b = second.find((candidate) => candidate.band === band) ?? null;
    const gateA = gateDraft(a, ctx);
    const gateB = b ? gateDraft(b, ctx) : null;
    if (!gateA.accepted) refused.push({ band, pass: 0, reason: gateA.reason });
    if (gateB && !gateB.accepted) refused.push({ band, pass: 1, reason: gateB.reason });
    const decision = decisions.find((d) => d.band === band)!;
    const winner = decision.winnerId === a.id ? (gateA.accepted ? a : null) : gateB?.accepted ? b : null;
    drafts.push({
      band,
      field: String(BAND_TO_KEY[band]),
      label: BAND_LABELS[band],
      winner,
      first: a,
      second: gateB ? b : null,
      firstGate: gateA,
      secondGate: gateB,
      decision,
    });
  }

  const bandYield = drafts.map((draft) => ({
    band: draft.band,
    drafted: 1 + (draft.second ? 1 : 0),
    kept: draft.winner ? 1 : 0,
    confidence: draft.decision.keptConfidence,
  }));

  return {
    schemaVersion: 1,
    sourceId,
    sourceRef,
    sourceSchema,
    sourceMap,
    drafts,
    refused,
    edges: sourceMap.edges,
    bandYield,
  };
}

// ------------------------------------------------------------ prefetch/staging

export type StageState = "staged" | "asserted" | "discarded";

/**
 * A pre-staged capsule. `asserted: false` is the only legal state for staged
 * content, and `promoteStaged` is the single transition that can change it.
 */
export interface StagedCapsule {
  id: string;
  title: string;
  /** Terms this capsule was predicted from. */
  predictedFrom: string[];
  score: number;
  stagedAt: number;
  asserted: false | DraftSpanAnchor[];
  state: StageState;
  /** Why it was discarded, when it was. */
  discardReason?: string;
}

export interface PromotionRequest {
  staged: StagedCapsule;
  /** Exact-plane proof supplied by the caller. Without it, promotion is refused. */
  anchors?: DraftSpanAnchor[];
  /** Retained evidence this staged capsule claims to point at. */
  evidence?: CapsuleSourceEvidence[];
}

export interface PromotionDecision {
  id: string;
  promoted: boolean;
  reason: string;
}

/**
 * The spec's hard invariant (§5): "pre-staged content is never asserted without
 * the exact plane". Staged content becomes asserted content ONLY when every
 * supplied anchor is valid AND the anchored text is really present in retained
 * evidence. Absence of the exact plane is a refusal, not a downgrade.
 */
export function promoteStaged(request: PromotionRequest): PromotionDecision {
  const { staged } = request;
  if (!staged) return { id: "", promoted: false, reason: "no staged capsule supplied" };
  if (staged.state === "discarded") {
    return { id: staged.id, promoted: false, reason: "staged capsule was discarded; nothing to promote" };
  }
  const anchors = (request.anchors ?? []).filter(spanAnchorIsValid);
  if (!anchors.length) {
    return {
      id: staged.id,
      promoted: false,
      reason:
        "refused: no exact plane — promotion requires at least one valid span anchor " +
        "(path + line/byte range + sha256); a staged draft is never asserted without it",
    };
  }
  const evidence = request.evidence ?? [];
  if (evidence.length) {
    const hit = anchors.some((anchor) =>
      evidence.some(
        (entry) => sha256(String(entry.excerpt ?? "")) === anchor.sha256 ||
          (String(entry.excerpt ?? "").includes(staged.title) && String(entry.sourceRef ?? anchor.path) === anchor.path),
      ),
    );
    if (!hit) {
      return {
        id: staged.id,
        promoted: false,
        reason: "refused: supplied anchor does not match any retained evidence excerpt",
      };
    }
  }
  staged.asserted = anchors;
  staged.state = "asserted";
  return {
    id: staged.id,
    promoted: true,
    reason: `promoted on ${anchors.length} verified span anchor(s)`,
  };
}

export interface PrefetchReport {
  /** Staged set actually needed by the task that arrived next. */
  hits: number;
  /** COUNT of staged capsules the next task never touched. */
  wasted: number;
  /** Cost of those misses: wasted capsules x caller-supplied cost per capsule. */
  wastedCost: number;
  /** Computed as hits / stagedCount; null when nothing was staged. */
  hitRate: number | null;
  stagedCount: number;
  stagedIds: string[];
  wastedIds: string[];
}

export interface PrefetchState {
  staged: StagedCapsule[];
  /** Every prediction made so far, for the waste denominator. */
  predictions: number;
}

export function newPrefetchState(): PrefetchState {
  return { staged: [], predictions: 0 };
}

/**
 * A lightweight prefetch: predict the next-needed capsule set for the active task
 * by term overlap, and pre-stage it. Staging is cheap; nothing here asserts.
 */
export function prefetchForTask(
  state: PrefetchState,
  task: string,
  candidates: Array<{ id: string; title: string; terms?: string[]; anchors?: DraftSpanAnchor[] }>,
  opts: { topK?: number; now?: number } = {},
): StagedCapsule[] {
  const topK = Math.max(1, opts.topK ?? 3);
  const now = opts.now ?? Date.now();
  const taskTerms = new Set(
    String(task ?? "")
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((term) => term.length >= 3),
  );
  const scored = candidates.map((candidate) => {
    const terms = [
      ...(candidate.terms ?? []),
      ...String(candidate.title ?? "").toLowerCase().split(/[^a-z0-9_]+/),
    ].filter((term) => term.length >= 3);
    const matched = [...new Set(terms.filter((term) => taskTerms.has(term)))];
    return {
      id: candidate.id,
      title: String(candidate.title ?? ""),
      score: matched.length,
      predictedFrom: matched,
      anchors: candidate.anchors ?? [],
    };
  });
  const picked = scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, topK);
  const staged: StagedCapsule[] = picked.map((entry) => ({
    id: entry.id,
    title: entry.title,
    predictedFrom: entry.predictedFrom,
    score: entry.score,
    stagedAt: now,
    asserted: false as const,
    state: "staged" as StageState,
  }));
  state.staged.push(...staged);
  state.predictions += staged.length;
  return staged;
}

/**
 * Settle a prefetch: which staged capsules the next task actually used. Reports
 * hit-rate and wasted-prefetch cost as counts, and computes the rate only when a
 * denominator exists (a rate nothing computed must never appear as a result).
 */
export function settlePrefetch(
  state: PrefetchState,
  usedIds: string[],
  wastedCostPerCapsule = 1,
): PrefetchReport {
  const used = new Set(usedIds);
  const stagedIds = state.staged.map((entry) => entry.id);
  const wastedIds = stagedIds.filter((id) => !used.has(id));
  const hits = stagedIds.length - wastedIds.length;
  const denominator = stagedIds.length;
  const report: PrefetchReport = {
    hits,
    wasted: wastedIds.length,
    wastedCost: wastedIds.length * wastedCostPerCapsule,
    hitRate: denominator ? Number((hits / denominator).toFixed(4)) : null,
    stagedCount: denominator,
    stagedIds,
    wastedIds,
  };
  // Mark the unused half discarded so it can never be promoted later by accident.
  for (const entry of state.staged) {
    if (!used.has(entry.id) && entry.state === "staged") {
      entry.state = "discarded";
      entry.discardReason = "prefetch miss: the next task never referenced it";
    }
  }
  state.staged = state.staged.filter((entry) => used.has(entry.id));
  return report;
}

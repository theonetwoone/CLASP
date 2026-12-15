// Memory capsules — reconstructable distilled knowledge (bike / 1–5 page boil).
// Hot facets: Cue/Grasp/Enact/Calibration ≡ B0–B3. Cold: Exact (E). Archive (A)
// is off-capsule. JSON keeps legacy field names for migration
// (trigger↔Cue/B0, essence↔Grasp/B1, procedure↔Enact/B2, experience↔Calibration/B3,
// evidence↔Anchor). `context` is deprecated — folded into Grasp or Enact.

import { applyBandAliases } from "./bands";
import { normalizeClaimOrigins, type ClaimOrigin } from "./claim-integrity";
import { normalizeContract, ReconstructionContract } from "./contract";
import { ExactAtom, normalizeExactAtoms } from "./exact";
  import {
  flattenB2,
  flattenB3,
  inferSourceSchema,
  isCorruptEnactText,
  normalizeB2,
  normalizeB3,
  PolymorphicB2,
  PolymorphicB3,
  SourceSchema,
} from "./schemas";
import { CapsuleGraphLinks } from "./coalition";
import type { CapsuleBandEdge } from "./reconstruction";
import { SourceRelationSchema, type SourceRelation } from "../kernel/contracts";

import { CapsuleReconstructionReceiptSchema, type CapsuleReconstructionReceipt } from "./reconstruction-receipt";
export type { CapsuleReconstructionReceipt } from "./reconstruction-receipt";

/** Legacy depth indices (kept for wire/prereq thresholds). Prefer ServeIntent. */
export enum Layer {
  Trigger = 0, // Cue / B0
  Essence = 1, // Grasp / B1
  Procedure = 2, // Enact / B2
  Context = 3, // deprecated peer — fold away
  Experience = 4, // Calibration / B3 (legacy storage key)
  Evidence = 5, // Anchor pointers (E atoms separate)
}

export type CapsuleKind = "skill" | "memory" | "concept" | "experience" | "failure";

/** Permanence gate — only approved capsules steer runs by default. */
export type CapsuleStatus = "pending" | "approved" | "rejected";

/**
 * What slice of a capsule to serve (progressive distill, not D0–D5 theater).
 * spark = activation/orientation; perform = + reconstruction; harden = + calibration; audit = + E.
 * Archive (A) is never served here.
 */
export type ServeIntent = "spark" | "perform" | "harden" | "audit";

export type CapsuleRole = "spine" | "depth" | "claim" | "micro";

/**
 * Which multi-depth draft pass produced a capsule's bands, and how the re-draft
 * comparison resolved (mechanism 5, ./multi-depth-draft). Raw draft objects are
 * NOT the durable record — that stays Capsule — so only this summary is persisted.
 */
export interface CapsuleDraftProvenance {
  schemaVersion: 1;
  sourceId: string;
  sourceRef: string;
  sourceSchema: string;
  /** Depth-decayed prior the winning draft carried. */
  keptConfidence: number;
  /** Which draft won, why, and the confidence of BOTH candidates. */
  decisions: Array<{
    band: string;
    winnerId: string;
    reason: string;
    replaced: boolean;
    firstConfidence: number;
    secondConfidence: number | null;
  }>;
  /** Every gate refusal, including bands a re-draft later repaired. */
  refused: Array<{ band: string; pass: number; reason: string }>;
}

/** Per-slice identity of a micro-capsule, linked back to its parent source card. */
export interface CapsuleMicroSlice {
  sliceId: string;
  ordinal: number;
  tokenCount: number;
  startByte: number;
  endByte: number;
  /** Type experts routed for this slice, top-k of TYPES (mechanism 3). */
  routedTypes: string[];
  /** The parent (non-micro) capsule this slice belongs to, when one exists. */
  parentId?: string;
}

function normalizeDraftProvenance(raw: unknown): CapsuleDraftProvenance | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  const decisions = Array.isArray(item.decisions)
    ? item.decisions.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const decision = value as Record<string, unknown>;
        const band = String(decision.band ?? "").trim();
        const winnerId = String(decision.winnerId ?? "").trim();
        if (!band || !winnerId) return [];
        return [{
          band,
          winnerId,
          reason: String(decision.reason ?? ""),
          replaced: decision.replaced === true,
          firstConfidence: Number(decision.firstConfidence ?? 0),
          secondConfidence:
            typeof decision.secondConfidence === "number" ? decision.secondConfidence : null,
        }];
      })
    : [];
  const refused = Array.isArray(item.refused)
    ? item.refused.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const entry = value as Record<string, unknown>;
        const band = String(entry.band ?? "").trim();
        if (!band) return [];
        return [{ band, pass: Number(entry.pass ?? 0), reason: String(entry.reason ?? "") }];
      })
    : [];
  const keptConfidence = Number(item.keptConfidence);
  if (!decisions.length && !refused.length) return undefined;
  return {
    schemaVersion: 1,
    sourceId: String(item.sourceId ?? ""),
    sourceRef: String(item.sourceRef ?? ""),
    sourceSchema: String(item.sourceSchema ?? ""),
    keptConfidence: Number.isFinite(keptConfidence) ? keptConfidence : 0,
    decisions,
    refused,
  };
}

function normalizeMicroSlice(raw: unknown): CapsuleMicroSlice | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  const sliceId = String(item.sliceId ?? "").trim();
  if (!sliceId) return undefined;
  return {
    sliceId,
    ordinal: Number(item.ordinal ?? 0),
    tokenCount: Number(item.tokenCount ?? 0),
    startByte: Number(item.startByte ?? 0),
    endByte: Number(item.endByte ?? 0),
    routedTypes: Array.isArray(item.routedTypes)
      ? item.routedTypes.filter((value): value is string => typeof value === "string")
      : [],
    ...(typeof item.parentId === "string" && item.parentId ? { parentId: item.parentId } : {}),
  };
}

export interface Capsule {
  id: string;
  kind: CapsuleKind;
  title: string;
  /**
   * Always-served shared set. When true this capsule is served on every task
   * regardless of whether any trigger key matched, because it carries standing
   * context rather than a task-specific fact (invariants, house standard, the
   * active contract's own constraints).
   *
   * Explicit data, never inferred from a title or a keyword. Optional, and
   * absent means false — existing capsules keep exactly today's behaviour.
   * Serving is bounded by its own cap in the activation router, so this cannot
   * grow into an unbounded prompt.
   */
  alwaysServe?: boolean;
  /** Cue — when this fires. (B0) */
  trigger: string;
  /** Grasp — irreducible know-how (do / decide / avoid). (B1) */
  essence: string;
  /** Enact — how to do / show / teach. (B2) */
  procedure: string;
  /** @deprecated Fold into essence or procedure on write. */
  context: string;
  /** Calibration — boundaries, variants, failures/recovery, closure, epistemic state. (B3) */
  experience: string;
  /**
   * Exemplars — the worked instances a receiver can copy. The theory's sixth content field
   * (paper C4 names its absence as a criticism): a weak or novice receiver needs an explicit
   * example, where a strong one reconstructs from B0+B1 and never needs this text at all.
   *
   * OPTIONAL AND ADDITIVE. It is deliberately NOT a `Layer` ordinal and NOT in
   * `HOT_FACET_KEYS`: the numeric depth contract (0–5, `depthHint`, `maxLayerCap`, the
   * persistence order) is load-bearing across field.ts and receiver-calibration.ts, and a 7th
   * ordinal would silently break "never deeper than the intent". Exemplars are served by
   * receiver decision (`bandsForReceiver`), never by default — so a capsule without them
   * serializes and behaves exactly as before.
   */
  exemplars?: string;
  /** Local review metadata. Never included in the served knowledge planes. */
  claimOrigins?: ClaimOrigin[];
  /** Anchor (cold) — pointers only: path, URL, ingest hash — never the book. */
  evidence: string;
  baseDependencies: string[];
  relatedIds: string[];
  /**
   * Prior trust before lived uses/wins.
   * For fresh ingest drafts this tracks source-grounding / quality (high when Exact+calibration pass),
   * not “how much of the recipe is guesswork”. Uses/wins nudge it further after real runs.
   */
  confidence: number;
  uses: number;
  wins: number;
  createdAt: number;
  updatedAt: number;
  sourceHash?: string;
  /** Permanence. Missing on disk → treated as approved (legacy). */
  status?: CapsuleStatus;
  /** Shared hint for merging multi-element distill into one capsule. */
  capsuleHint?: string;
  /** Proposed shorter Cue after repeated wins (human may apply). */
  cueCompressCandidate?: string;
  /** Reconstruction contract — promised R0–R2 grades. */
  reconstructionContract?: ReconstructionContract;
  /** Exact atoms (E plane) — audit/formal only. */
  exactAtoms?: ExactAtom[];
  /** Polymorphic B2 schema payload (also flattened into procedure). */
  b2?: PolymorphicB2;
  /** Polymorphic B3 schema payload (also flattened into experience). */
  b3?: PolymorphicB3;
  /** Source-type compiler schema. */
  sourceSchema?: SourceSchema;
  /** Spine vs depth role (narrative/macro). */
  role?: CapsuleRole;
  sliceIdentity?: string;
  coversFamilies?: string[];
  /** Coalition graph beyond relatedIds. */
  graph?: CapsuleGraphLinks;
  /** Explicit cross-band relationships required for capsule-only reconstruction. */
  bandEdges?: CapsuleBandEdge[];
  /** Fresh receiver + separate semantic-judge proof; source/chat were absent from the receiver. */
  reconstructionReceipt?: CapsuleReconstructionReceipt;
  /** Revision lineage. The referenced approved row remains active until this revision is approved. */
  revisionOf?: string;
  revisionNumber?: number;
  /** Accepted/proposed cross-scope meaning links with provenance and hashes. */
  sourceRelations?: SourceRelation[];
  /**
   * Multi-depth draft provenance (mechanism 5): which pass produced the bands, the
   * depth-decayed confidence kept, which draft won and why, and every gate refusal.
   * Additive and optional — capsules without it behave exactly as before.
   *
   * WIRING: this field is only durable because it is threaded through the explicit
   * field list in normalizeCapsule below. Adding it to this interface alone would
   * be silently dropped on every load.
   */
  draftProvenance?: CapsuleDraftProvenance;
  /**
   * Micro-capsule slice identity (mechanism 3). A capsule with role "micro" is one
   * slice of a source, not the whole card; this ties it to the slice it came from.
   */
  microSlice?: CapsuleMicroSlice;
  /** Stored in the same atomic payload write as approval activation. */
  approvalReceipt?: { status: CapsuleStatus; at: number; previousRevisionId?: string };
  /** Skill: embodiment dependency (bike limit). */
  embodimentRequired?: boolean;
  /**
   * Training dataset eligibility after human approve of ingest-compiled capsules.
   * `approved_gold` = safe to export for future LoRA / fine-tune (GRASP §9.1 pipe).
   */
  trainingEligibility?: "none" | "candidate" | "approved_gold";
}

export const LAYER_KEYS = [
  "trigger",
  "essence",
  "procedure",
  "context",
  "experience",
  "evidence",
] as const;

export type LayerKey = (typeof LAYER_KEYS)[number];

/** Facet labels for UI / render (legacy keys underneath). */
export const FACET_LABELS: Record<LayerKey, string> = {
  trigger: "cue",
  essence: "grasp",
  procedure: "enact",
  context: "context(deprecated)",
  experience: "calibration",
  evidence: "anchor",
};

/** Hot facets used in default serve (Anchor excluded). */
export const HOT_FACET_KEYS: LayerKey[] = [
  "trigger",
  "essence",
  "procedure",
  "experience",
];

export function layerContent(capsule: Capsule, layer: Layer): string {
  return capsule[LAYER_KEYS[layer]] ?? "";
}

export function populatedLayers(capsule: Capsule): Layer[] {
  const out: Layer[] = [];
  for (let i = 0; i < LAYER_KEYS.length; i++) {
    const key = LAYER_KEYS[i];
    if (key === "context") continue; // never count deprecated peer
    if (layerContent(capsule, i as Layer).trim()) out.push(i as Layer);
  }
  return out;
}

export function newCapsuleId(): string {
  return `cap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function capsuleStatus(c: Capsule): CapsuleStatus {
  if (c.status === "pending" || c.status === "rejected" || c.status === "approved") {
    return c.status;
  }
  return "approved"; // legacy capsules without status
}

/**
 * Fold deprecated `context` into Grasp (short) or Enact (long), clear context.
 * Idempotent.
 */
export function foldDeprecatedContext(capsule: Capsule): Capsule {
  const ctx = String(capsule.context ?? "").trim();
  if (!ctx) return { ...capsule, context: "" };
  const out = { ...capsule, context: "" };
  if (ctx.length <= 160 && !out.essence.includes(ctx)) {
    out.essence = out.essence.trim()
      ? `${out.essence.trim()} · ${ctx}`
      : ctx;
  } else if (!out.procedure.includes(ctx)) {
    out.procedure = out.procedure.trim()
      ? `${out.procedure.trim()}\nWhen/constraints: ${ctx}`
      : `When/constraints: ${ctx}`;
  }
  return out;
}

/** Normalize a capsule loaded from disk or about to be stored. Dual-read B0–B3/E. */
export function normalizeCapsule(raw: Capsule | Record<string, unknown>): Capsule {
  const aliased = applyBandAliases({ ...(raw as Record<string, unknown>) });
  const b2 = normalizeB2(aliased.b2);
  const b3 = normalizeB3(aliased.b3);
  let procedure = String(aliased.procedure ?? "");
  let experience = String(aliased.experience ?? "");
  if (b2) {
    const flat = flattenB2(b2);
    // Prefer structured flatten when procedure is empty OR corrupted by [object Object].
    if (flat && (!procedure.trim() || isCorruptEnactText(procedure))) {
      procedure = flat;
    }
  }
  // If still corrupt, keep the sentinel text so quality/serve can reject visibly
  // (do not silently empty — empty skills look "healthy" to BoW retrieval).
  if (b3) {
    const flat = flattenB3(b3);
    if (flat && !experience.trim()) experience = flat;
  }
  const kind = (aliased.kind as CapsuleKind) || "memory";
  const exactAtoms = normalizeExactAtoms(aliased.exactAtoms);
  const sourceSchema =
    (aliased.sourceSchema as SourceSchema | undefined) ||
    // Legacy rows may lack this field. Never infer semantic structure from a
    // title; use the kind-safe default until a reconstruction-tested revision
    // supplies an explicit schema.
    inferSourceSchema(String(kind));
  const role =
    aliased.role === "spine" ||
    aliased.role === "depth" ||
    aliased.role === "claim" ||
    aliased.role === "micro"
      ? aliased.role
      : undefined;
  const graph =
    aliased.graph && typeof aliased.graph === "object"
      ? (aliased.graph as CapsuleGraphLinks)
      : undefined;
  const embodimentRequired =
    aliased.embodimentRequired === true || b2?.embodimentRequired === true;

  const folded = foldDeprecatedContext({
    id: String(aliased.id ?? ""),
    kind,
    title: String(aliased.title ?? ""),
    trigger: String(aliased.trigger ?? ""),
    essence: String(aliased.essence ?? ""),
    procedure,
    context: String(aliased.context ?? ""),
    experience,
    evidence: String(aliased.evidence ?? ""),
    // Threaded deliberately: this literal is the only enumerating site in the load path, so a
    // field omitted from it is dropped on every read and the feature looks implemented while
    // never firing. Kept `undefined` when absent so capsules without exemplars stay byte-identical.
    exemplars: String(aliased.exemplars ?? "").trim() ? String(aliased.exemplars) : undefined,
    baseDependencies: Array.isArray(aliased.baseDependencies)
      ? (aliased.baseDependencies as string[])
      : [],
    relatedIds: Array.isArray(aliased.relatedIds) ? (aliased.relatedIds as string[]) : [],
    confidence: typeof aliased.confidence === "number" ? aliased.confidence : 0.6,
    uses: typeof aliased.uses === "number" ? aliased.uses : 0,
    wins: typeof aliased.wins === "number" ? aliased.wins : 0,
    createdAt: typeof aliased.createdAt === "number" ? aliased.createdAt : Date.now(),
    updatedAt: typeof aliased.updatedAt === "number" ? aliased.updatedAt : Date.now(),
    claimOrigins: normalizeClaimOrigins(aliased.claimOrigins),
    sourceHash: typeof aliased.sourceHash === "string" ? aliased.sourceHash : undefined,
    // Must be threaded here: this literal is the only enumerating site in the
    // load path, so a flag omitted from it would be dropped on every read and
    // the feature would look implemented while never firing.
    alwaysServe: aliased.alwaysServe === true ? true : undefined,
    status: aliased.status as CapsuleStatus | undefined,
    capsuleHint: typeof aliased.capsuleHint === "string" ? aliased.capsuleHint : undefined,
    cueCompressCandidate:
      typeof aliased.cueCompressCandidate === "string"
        ? aliased.cueCompressCandidate
        : undefined,
    reconstructionContract: normalizeContract(aliased.reconstructionContract, kind),
    exactAtoms: exactAtoms.length ? exactAtoms : undefined,
    b2,
    b3,
    sourceSchema,
    role,
    sliceIdentity: typeof aliased.sliceIdentity === "string" ? aliased.sliceIdentity : undefined,
    coversFamilies: Array.isArray(aliased.coversFamilies) ? aliased.coversFamilies.filter((value): value is string => typeof value === "string") : undefined,
    graph,
    bandEdges: Array.isArray(aliased.bandEdges)
      ? (aliased.bandEdges as CapsuleBandEdge[])
      : undefined,
    reconstructionReceipt:
      CapsuleReconstructionReceiptSchema.safeParse(aliased.reconstructionReceipt).success
        ? CapsuleReconstructionReceiptSchema.parse(aliased.reconstructionReceipt) : undefined,
    revisionOf: typeof aliased.revisionOf === "string" ? aliased.revisionOf : undefined,
    revisionNumber: typeof aliased.revisionNumber === "number" ? aliased.revisionNumber : undefined,
    sourceRelations: Array.isArray(aliased.sourceRelations)
      ? aliased.sourceRelations.flatMap((value) => {
          const parsed = SourceRelationSchema.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        })
      : undefined,
    // Threaded deliberately: normalizeCapsule builds its result from this explicit
    // list, so a field missing here is dropped on load and the feature is dead.
    draftProvenance: normalizeDraftProvenance(aliased.draftProvenance),
    microSlice: normalizeMicroSlice(aliased.microSlice),
    approvalReceipt:
      aliased.approvalReceipt && typeof aliased.approvalReceipt === "object"
        ? {
            status: ((aliased.approvalReceipt as Record<string, unknown>).status === "pending" ||
              (aliased.approvalReceipt as Record<string, unknown>).status === "rejected")
              ? (aliased.approvalReceipt as Record<string, unknown>).status as CapsuleStatus
              : "approved",
            at: Number((aliased.approvalReceipt as Record<string, unknown>).at || Date.now()),
            ...((aliased.approvalReceipt as Record<string, unknown>).previousRevisionId
              ? { previousRevisionId: String((aliased.approvalReceipt as Record<string, unknown>).previousRevisionId) }
              : {}),
          }
        : undefined,
    embodimentRequired: embodimentRequired || undefined,
    trainingEligibility:
      aliased.trainingEligibility === "approved_gold" ||
      aliased.trainingEligibility === "candidate" ||
      aliased.trainingEligibility === "none"
        ? aliased.trainingEligibility
        : undefined,
  });
  if (!folded.status) {
    // Legacy rows: treat as approved so existing projects keep working.
    folded.status = "approved";
  }
  return folded;
}

/** Max layer index included for a serve intent (Anchor only on audit). */
export function maxLayerForIntent(intent: ServeIntent): Layer {
  switch (intent) {
    case "spark":
      return Layer.Essence;
    case "perform":
      return Layer.Procedure;
    case "harden":
      return Layer.Experience;
    case "audit":
      return Layer.Evidence;
    default:
      return Layer.Essence;
  }
}

/** Map model dose → default serve intent (auto-escalate). */
export function intentForDose(dose: "compact" | "standard" | "detailed"): ServeIntent {
  if (dose === "detailed") return "harden";
  if (dose === "compact") return "spark";
  return "perform";
}

const STOPWORDS = new Set([
  "the", "a", "an", "how", "do", "does", "i", "me", "my", "we", "you", "to",
  "of", "in", "on", "for", "and", "or", "is", "it", "this", "that", "with",
]);

/**
 * Tokens for matching, in ANY script.
 *
 * MEASURED coupling (surveyed 2026-09-28): the splitter was `[^a-z0-9_]+`, so a Danish, Greek,
 * Cyrillic, Arabic or CJK source tokenized to NOTHING — no capsule dedup, no term hits, no serve
 * ranking. The owner's requirement is that ingest and recall work "no matter the source, theme or
 * domain", and a non-Latin source silently losing every match is the sharpest violation of it.
 *
 * `\p{L}\p{N}` with the `u` flag keeps the ASCII path byte-identical (for ASCII text the token set is
 * the same: letters/digits/underscore, length ≥ 2, minus the same stopwords) while letting every other
 * script produce real tokens. Stopwords stay ASCII on purpose: they are English function words, and
 * dropping a Danish/Greek token because it looked like one would be a silent wrong.
 */
export function tokenize(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export function termHit(term: string, token: string): boolean {
  if (term === token) return true;
  if (term.length >= 4 && token.startsWith(term)) return true;
  if (token.length >= 4 && term.startsWith(token)) return true;
  // Typo tolerance for long tokens (bolognase ↔ bolognese).
  if (term.length >= 6 && token.length >= 6 && withinOneEdit(term, token)) return true;
  if (
    term.length >= 6 &&
    token.length >= 6 &&
    Math.abs(term.length - token.length) <= 2 &&
    term.slice(0, 6) === token.slice(0, 6)
  ) {
    return true;
  }
  return false;
}

/** True when a and b differ by at most one insert/delete/substitute. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diffs = 0;
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) diffs += 1;
      if (diffs > 1) return false;
    }
    return diffs === 1;
  }
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = 0;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
    } else {
      skipped += 1;
      j += 1;
      if (skipped > 1) return false;
    }
  }
  return true;
}

export function overlapFraction(queryTerms: string[], targetText: string): number {
  if (!queryTerms.length) return 0;
  const tokens = tokenize(targetText);
  if (!tokens.length) return 0;
  let hits = 0;
  for (const term of queryTerms) {
    if (tokens.some((tok) => termHit(term, tok))) hits += 1;
  }
  return hits / queryTerms.length;
}

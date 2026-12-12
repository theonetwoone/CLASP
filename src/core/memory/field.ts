// The memory FIELD — holographic serving by serve intent (spark/perform/harden/audit).
// Progressive distill: opening boil first; depth pages on escalate.
// E (exact atoms): cold by default — full plane on audit; skill snippet/formula/quote
// pins also attach on perform/harden when Enact is served (usable craft context).
// A (archive) never default-served. Breadth planner: D1×many or D3×one via coalition.

import { preferredServeIntentForContract } from "./contract";
import {
  Capsule,
  FACET_LABELS,
  Layer,
  ServeIntent,
  capsuleStatus,
  intentForDose,
  layerContent,
  maxLayerForIntent,
  overlapFraction,
  populatedLayers,
  tokenize,
} from "./capsule";
import { depthForIntent, DepthGrade, bandsForReceiver, bandToLayer, type ReceiverServePlan, type ReceiverSignals } from "./bands";
import { edgesFromCapsule, planBreadth } from "./coalition";
import type { ActivationBalanceMode, ActivationRoute, ActivationRouteReceipt } from "./activation";
import { renderActivationReceipt, routeCapsules } from "./activation";
import { renderExactAtoms, type ExactAtom } from "./exact";
import { applyPreferOrder } from "./field-rerank";
import { isCorruptEnactText, flattenB2, type PolymorphicB2 } from "./schemas";
import { MemoryBackend } from "./store";
import type { ThroughBand } from "../kernel/contracts";
import { bandEdgeCurrent } from "./capsule-planes";

function flattenB2Safe(b2: PolymorphicB2 | undefined): string {
  if (!b2) return "";
  try {
    return flattenB2(b2);
  } catch {
    return "";
  }
}

/** Substantive Exact pins — not path/checksum laziness. */
function substantiveExactAtoms(atoms: ExactAtom[] | undefined): ExactAtom[] {
  return (atoms || []).filter((a) =>
    a.kind === "snippet" ||
    a.kind === "quote" ||
    a.kind === "formula" ||
    a.kind === "threshold" ||
    a.kind === "citation" ||
    a.kind === "constant",
  );
}

/** Legacy screenshot placeholders contained only path/checksum anchors and a
 * generic clone recipe. Preserve them in storage for audit, but never let them
 * rank or arrive through a pulled relation as if vision had distilled pixels. */
export function isUndistilledAttachmentAnchor(capsule: Capsule): boolean {
  const title = String(capsule.title || "");
  const essence = String(capsule.essence || "");
  const procedure = String(capsule.procedure || "");
  const legacyIdentity =
    /media anchor \(path only/i.test(title) ||
    /path\/checksum anchor only/i.test(essence);
  const genericRecipe =
    /vision-read: sections, type hierarchy/i.test(procedure) &&
    /map geometry: dominant plane/i.test(procedure) &&
    /attention program: hero/i.test(procedure);
  return legacyIdentity && genericRecipe && substantiveExactAtoms(capsule.exactAtoms).length === 0;
}

/** When to attach Exact for this capsule at this peel depth. */
function capsuleWantsExact(
  capsule: Capsule,
  serveIntent: ServeIntent,
  depth: number,
  fieldIncludeExact: boolean,
): boolean {
  if (fieldIncludeExact && depth >= Layer.Evidence) return true;
  // Skill/concept enact peel: include reconstructable pins so craft is usable
  // without forcing full audit. Spark stays hot-only (Cue/Grasp).
  if (serveIntent === "spark") return false;
  if (depth < Layer.Procedure) return false;
  if (capsule.kind !== "skill" && capsule.kind !== "concept") return false;
  return substantiveExactAtoms(capsule.exactAtoms).length > 0;
}

export type ModelDose = "compact" | "standard" | "detailed";

export interface ServeOptions {
  tokenBudget: number;
  /** @deprecated Prefer serveIntent. Caps max layer if set. */
  depthHint?: number;
  modelDose?: ModelDose;
  /** Explicit intent; default from modelDose. */
  serveIntent?: ServeIntent;
  /** Canonical explicit band cap. Legacy numeric depth remains read-only compatibility. */
  throughBand?: ThroughBand;
  /**
   * Hard cap on rendered layer (e.g. from receiver_profile through_band).
   * Applied after intentCap — never deepens past the intent, only shallows.
   */
  maxLayerCap?: number;
  /** Include pending capsules (memory_read during a run). Default false. */
  includePending?: boolean;
  /** Include only pending kind=failure (post-deny scars). Caps at maxPendingFailures. */
  includePendingFailures?: boolean;
  /** Cap for includePendingFailures (default 3). */
  maxPendingFailures?: number;
  /** When set with includePendingFailures, only pending failures mentioning this runId. */
  pendingFailureRunId?: string;
  /**
   * Include approved kind=failure capsules (default false).
   * Post-deny scar peels pass includePendingFailures; set this to also pull approved scars.
   */
  includeFailures?: boolean;
  /** Drop these capsule ids before ranking (e.g. mem_rcap_* when research peel owns the twin). */
  excludeIds?: ReadonlySet<string> | string[];
  /** Include Exact (E) atoms — default true only when serveIntent === audit. */
  includeExact?: boolean;
  /** Never include Archive (A) here — use serveArchive explicitly. */
  /** Optional model re-rank order (ids). BoW order used when absent. */
  preferOrder?: string[];
  /**
   * SPARSE ACTIVATION GATE (memory/activation.ts). When supplied, only the
   * capsules this task's declared B0 keys activate are candidates; anti-trigger
   * matches are removed outright. Without it `serveField` keeps its ranked path
   * unchanged, so every existing caller is unaffected.
   */
  activation?: ServeActivationInput;
  /**
   * RECEIVER-RELATIVE DEPTH (bands.ts `bandsForReceiver`). When supplied, the receiver's
   * capability decides the serve plan: a weak/novice receiver is handed worked examples
   * (`exemplars`) and the full band depth, a strong one is served B0+B1 with examples
   * withheld. Omitted → today's automatic path, byte for byte, which is what keeps this
   * additive for every existing caller.
   */
  receiver?: ReceiverSignals;
  /**
   * THE WINDOW THIS SERVE IS PLANNED AGAINST, when the caller knows it. Supplying it makes the
   * activation cap a function of the window (one capsule per `ACTIVATION_TOKENS_PER_CAPSULE`)
   * instead of a constant; omitting it keeps the constant exactly as before, which is why every
   * existing caller is unaffected.
   */
  activationBudgetTokens?: number;
}

/** A gate decision the caller already made, or the inputs to make one. */
export type ServeActivationInput =
  | { route: ActivationRoute }
  | {
      route?: undefined;
      task: string;
      cap?: number;
      /**
       * Cap for the always-served shared set (spec §4a). Separate from `cap`:
       * the flagged set never consumes a relevance slot. Lower only, never past
       * `MAX_ALWAYS_SERVED_CAP`.
       */
      alwaysServedCap?: number;
      requestedBy?: ActivationRouteReceipt["requestedBy"];
      includePending?: boolean;
      /** Give up on sparse routing and serve ranked, saying so in the receipt. */
      fallbackReason?: string;
      /** Load-balancing term for the route this field makes (`tie-break` default). */
      balance?: ActivationBalanceMode;
      /**
       * Root whose bounded activation window the tie-break reads. Omitted → the
       * window is empty → balancing is the reported no-op `no-history`.
       */
      projectRoot?: string;
      /** Record the decision into that window after it is frozen (default true). */
      recordHistory?: boolean;
      /**
       * Capsules a caller's own retrieval lane selected semantically, with the score
       * it gave them (spec §1's embedding head, fed from outside). They enter the
       * route as a read head before the cap, so a paraphrase task that shares no
       * token with any declared cue can still be served the right capsule.
       */
      semanticAdmissions?: Array<{ id: string; score?: number; source?: string }>;
    };

/** Which path served this field. Stated, never implied. */
export interface ServedFieldActivation {
  mode: "sparse" | "ranked";
  activatedIds: string[];
  /**
   * Capsules that rode because a human flagged them `alwaysServe`, regardless of
   * key match (spec §4a). Disjoint from the relevance decision: these are not in
   * the `capApplied` comparison and are exempt from the salience floor for the
   * same reason the router admits them — relevance is not why they are here.
   */
  alwaysServedIds?: string[];
  excludedIds: string[];
  considered: number;
  /** Set when the gate could not decide and the ranked path served this field. */
  reason?: string;
  render: string;
  receipt: ActivationRouteReceipt;
}

/** Absolute salience floor — weak BoW hits (≈0.05) must not activate MEMORY peel. */
export const MIN_SERVE_SALIENCE = 0.18;

export interface ServedNode {
  id: string;
  title?: string;
  status?: string;
  /** Max layer index actually rendered. */
  depth: number;
  throughBand: ThroughBand;
  renderedBands: ThroughBand[];
  salience: number;
  pulled: boolean;
  serveIntent: ServeIntent;
  facets: string[];
  breadthMode?: "deep_one" | "broad_many";
}

export interface ServedField {
  text: string;
  served: ServedNode[];
  serveIntent: ServeIntent;
  /** Receiver depth plan actually used, when the caller named a receiver. */
  receiverPlan?: { bands: string[]; exemplars: boolean; reason: string };
  /**
   * Near-identical primary candidates removed before they could crowd the peel. */
  suppressed: TwinSuppression[];
  /**
   * Competing pairs among the capsules this serve ACTUALLY carried, from their own
   * declarations (same activation cue, or a recorded contradiction). `text` states the same
   * thing in the marker block; this is the machine-readable half.
   */
  competition?: { pairs: ServedCompetitionPair[]; omitted: number };
  /**
   * Sparse activation decision behind this field, when a gate was supplied.
   * Absent means no gate asked for this serve (the ranked path, stated by omission).
   */
  activation?: ServedFieldActivation;
}

export interface TwinSuppression {
  id: string;
  keptId: string;
  similarity: number;
  reason: "near-identical trigger/title";
}

const LAYER_COMPOUND = 0.15;
const WIN_COMPOUND = 0.25;
const USE_COMPOUND = 0.1;
const PHRASE_BONUS = 0.25;
const CHARS_PER_TOKEN = 4;
export const TWIN_SUPPRESSION_THRESHOLD = 0.8;

const DEPTH_TO_LAYER: Record<DepthGrade, Layer> = {
  D0: Layer.Trigger,
  D1: Layer.Essence,
  D2: Layer.Procedure,
  D3: Layer.Experience,
};

function layerForBand(band: ThroughBand): Layer {
  return band === "B0" ? Layer.Trigger : band === "B1" ? Layer.Essence : band === "B2" ? Layer.Procedure : band === "B3" ? Layer.Experience : Layer.Evidence;
}

function bandForLayer(layer: number): ThroughBand {
  if (layer <= Layer.Trigger) return "B0";
  if (layer <= Layer.Essence) return "B1";
  if (layer <= Layer.Procedure) return "B2";
  if (layer <= Layer.Experience) return "B3";
  return "E";
}

function bandsThrough(layer: number): ThroughBand[] {
  return (["B0", "B1", "B2", "B3", "E"] as ThroughBand[]).filter((band) => layerForBand(band) <= layer);
}

function depthGradeToLayer(d: DepthGrade, intentCap: Layer): Layer {
  return Math.min(DEPTH_TO_LAYER[d], intentCap) as Layer;
}

export function baseRelevance(capsule: Capsule, queryTerms: string[], query: string): number {
  if (!queryTerms.length) return 0;
  let base =
    (3 * overlapFraction(queryTerms, capsule.trigger) +
      2 * overlapFraction(queryTerms, capsule.title) +
      1 * overlapFraction(queryTerms, capsule.essence)) /
    6;
  const phrase = query.trim().toLowerCase();
  if (
    phrase.length >= 6 &&
    (capsule.trigger.toLowerCase().includes(phrase) ||
      capsule.title.toLowerCase().includes(phrase))
  ) {
    base += PHRASE_BONUS;
  }
  return Math.min(1, base);
}

/**
 * Cap on the lived-experience factor (wins x uses).
 *
 * Popularity used to be an unbounded multiplier on relevance, so a capsule that
 * is 4x less relevant to the query outranked the maximally relevant one (measured:
 * base 0.25 with a 6.27 boost reached 1.57 against base 1.00 with a 1.30 boost at
 * 1.30). Relevance answers "is this about the task"; a track record says the
 * capsule has been useful, which is a reason to prefer it when relevance is
 * comparable, not a reason to override it. Under a token budget an overridden
 * capsule is not merely ordered late - the relevant one may not be served at all.
 *
 * The structural term (populated layers) is deliberately NOT capped: depth is a
 * property of what was written, not of how often it was served. A capsule with no
 * track record is unaffected, so the previous scale is preserved for it.
 */
export const POPULARITY_BOOST_CAP = 2;

export function salience(capsule: Capsule, base: number): number {
  const wins = Math.max(0, Number(capsule.wins) || 0);
  const uses = Math.max(0, Number(capsule.uses) || 0);
  const lived =
    (1 + WIN_COMPOUND * Math.log2(1 + wins)) * (1 + USE_COMPOUND * Math.log2(1 + uses));
  return (
    base *
    (1 + LAYER_COMPOUND * populatedLayers(capsule).length) *
    Math.min(POPULARITY_BOOST_CAP, lived)
  );
}

/** Jaccard over the deliberately small B0-ish activation surface. */
export function capsuleTwinSimilarity(a: Capsule, b: Capsule): number {
  const left = new Set(tokenize(`${a.title} ${a.trigger}`));
  const right = new Set(tokenize(`${b.title} ${b.trigger}`));
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function suppressNearTwinCandidates<T extends { capsule: Capsule; sal: number }>(
  ranked: T[],
): { kept: T[]; suppressed: TwinSuppression[] } {
  // Lexical resemblance is candidate metadata, never authority to hide one
  // approved meaning. Complementary/conflicting capsules often share the same
  // activation language; semantic retrieval/judgment must see both.
  return { kept: ranked, suppressed: [] };
}

/**
 * THE COMPETITION MARKER (final-push §4b(iv), B24-B27).
 *
 * Removing the near-twin suppressor stopped the field from HIDING one of two
 * similar capsules, but it did not replace the silence with anything: the model
 * received two blocks that claim the same situation, or two that declare each
 * other contradicted, and nothing said so. Both remain served — neither is
 * overwritten — and the record now states which pairs compete and on what.
 *
 * Every pair here is DECLARED, never inferred from wording:
 *
 *   · `same-cue` — two served capsules carry the same normalised activation cue
 *     (their own `trigger` text). A cue is an activation contract, so two capsules
 *     declaring one contract compete for the same moment.
 *   · `declared-contradiction` — one capsule's own graph lists the other in
 *     `contradict`. That is a relation someone recorded, not a resemblance.
 */
export const MEMORY_COMPETITION_MARKER = "[CLASP_MEMORY_COMPETITION_V1";

/** Bounded so the marker can never grow into the serve it is describing. */
const MAX_COMPETITION_PAIRS = 6;

export interface ServedCompetitionPair {
  a: string;
  b: string;
  kind: "same-cue" | "declared-contradiction";
  detail: string;
}

/** The normal form of an activation cue: what "the same situation" means here. */
function normalizeCue(cue: string): string {
  return String(cue || "")
    .toLowerCase()
    .replace(/[\s.!?;:,]+/g, " ")
    .trim();
}

/**
 * Which of these capsules compete, from their own declarations. Pure: same capsules in,
 * same pairs out, ordered by id so two readers never disagree about the list.
 */
export function servedCompetitionPairs(
  capsules: readonly Capsule[],
  limit = MAX_COMPETITION_PAIRS,
): ServedCompetitionPair[] {
  const byId = new Map(capsules.map((capsule) => [capsule.id, capsule]));
  const pairs = new Map<string, ServedCompetitionPair>();
  const cueGroups = new Map<string, string[]>();
  for (const capsule of capsules) {
    const cue = normalizeCue(capsule.trigger);
    if (!cue) continue;
    cueGroups.set(cue, [...(cueGroups.get(cue) || []), capsule.id]);
  }
  for (const [cue, ids] of cueGroups) {
    const sorted = [...ids].sort();
    for (let left = 0; left < sorted.length; left += 1) {
      for (let right = left + 1; right < sorted.length; right += 1) {
        const key = `${sorted[left]}|${sorted[right]}|same-cue`;
        pairs.set(key, {
          a: sorted[left],
          b: sorted[right],
          kind: "same-cue",
          detail: `both declare the cue "${cue.slice(0, 120)}"`,
        });
      }
    }
  }
  for (const capsule of capsules) {
    for (const other of capsule.graph?.contradict || []) {
      const target = byId.get(String(other || "").trim());
      if (!target || target.id === capsule.id) continue;
      const [a, b] = [capsule.id, target.id].sort();
      const key = `${a}|${b}|declared-contradiction`;
      if (pairs.has(key)) continue;
      pairs.set(key, {
        a,
        b,
        kind: "declared-contradiction",
        detail: `${capsule.id} records ${target.id} as contradicted`,
      });
    }
  }
  return [...pairs.values()]
    .sort((left, right) => left.a.localeCompare(right.a) || left.b.localeCompare(right.b))
    .slice(0, Math.max(0, limit));
}

/** One pair, as the model reads it. The two sentences are fixed text, not per-pair prose. */
function competitionLine(pair: ServedCompetitionPair): string {
  return (
    `- ${pair.a} and ${pair.b} ${pair.kind === "same-cue" ? "share one activation cue" : "are recorded as contradictory"}: ${pair.detail}.` +
    " Both are served and neither overwrites the other; they are candidate meanings, not interchangeable ones."
  );
}

/**
 * The block for a given list, tail included. Rendered by ONE function so the budget reserved
 * before serving is the exact size of what will be written afterwards — a reserve computed from
 * a guess reddens this at the first pair, which is how the guess was caught.
 */
function renderCompetitionBlock(pairs: readonly ServedCompetitionPair[], unlisted: number): string {
  if (!pairs.length) return "";
  return [
    `${MEMORY_COMPETITION_MARKER} — served capsules that claim the same moment or contradict each other]`,
    ...pairs.map(competitionLine),
    ...(unlisted ? [`- ${unlisted} further competing pair(s) were not listed here (bounded marker).`] : []),
  ].join("\n");
}

/** How many chars the marker may hold, so a pair list can never crowd out the serve. */
function competitionReserve(candidates: readonly Capsule[]): number {
  const pairs = servedCompetitionPairs(candidates);
  if (!pairs.length) return 0;
  const listed = Math.min(pairs.length, MAX_COMPETITION_PAIRS);
  // + 2 for the blank line the block is separated with.
  return renderCompetitionBlock(pairs.slice(0, listed), pairs.length - listed).length + 2;
}

/**
 * High-recall lexical candidates for optional model selection/re-rank. The
 * deterministic floor is deliberately not applied here: it remains the
 * provider-off fallback in serveField, not the final semantic verdict.
 */
export function listFieldCandidates(
  store: MemoryBackend,
  query: string,
  limit = 12,
  opts?: { includePending?: boolean; includeFailures?: boolean },
): Array<{ id: string; title: string; trigger: string; essence: string; sal: number }> {
  const queryTerms = tokenize(query);
  const allowFailures = !!opts?.includeFailures;
  return store
    .all()
    .filter((c) => {
      if (isUndistilledAttachmentAnchor(c)) return false;
      const st = capsuleStatus(c);
      if (st === "rejected") return false;
      if (st === "pending") return !!opts?.includePending;
      if (c.kind === "failure" && !allowFailures) return false;
      return true;
    })
    .map((capsule) => {
      const base = baseRelevance(capsule, queryTerms, query);
      return {
        id: capsule.id,
        title: capsule.title,
        trigger: capsule.trigger,
        essence: capsule.essence,
        sal: salience(capsule, base),
        base,
      };
    })
    .filter((n) => n.base > 0)
    .sort((a, b) => b.sal - a.sal)
    .slice(0, Math.max(1, limit))
    .map(({ id, title, trigger, essence, sal }) => ({
      id,
      title,
      trigger,
      essence,
      sal,
    }));
}

/**
 * How deep to render one capsule into this prompt.
 *
 * Memory should behave like memory: something that has been used stays available
 * in full, while a capsule with no track record is served as a hint — cue, essence
 * and the procedure it would have you run — with its experience and evidence prose
 * left for `memory_open`. Nothing is lost: this caps what one prompt renders, the
 * requested depth is known, and one call widens it. The signal is the capsule's
 * own recorded track record (`wins`/`uses`), not age and not a keyword.
 */
const CONSOLIDATED_DEPTH = Layer.Procedure;

export function consolidatedDepth(capsule: Capsule, depth: number): number {
  const proven = (Number(capsule.wins) || 0) > 0 || (Number(capsule.uses) || 0) > 0;
  return proven ? depth : Math.min(depth, CONSOLIDATED_DEPTH);
}

function facetsRendered(capsule: Capsule, maxLayer: number, withExact: boolean, withExemplars?: boolean): string[] {
  const out: string[] = [];
  for (let layer = 0; layer <= maxLayer; layer++) {
    if (layer === Layer.Context) continue;
    // Evidence/Anchor pointers only when maxLayer includes Evidence (audit).
    if (layer === Layer.Evidence && maxLayer < Layer.Evidence) continue;
    const content = layerContent(capsule, layer as Layer).trim();
    if (content) {
      out.push(
        FACET_LABELS[
          layer === 0
            ? "trigger"
            : layer === 1
              ? "essence"
              : layer === 2
                ? "procedure"
                : layer === 4
                  ? "experience"
                  : "evidence"
        ],
      );
    }
  }
  if (withExact && capsule.exactAtoms?.length) out.push("exact");
  // Reported only when a receiver plan asked for examples AND the capsule carries them, so the
  // receipt names what was actually served rather than what was merely available.
  if (withExemplars && String(capsule.exemplars ?? "").trim()) out.push("exemplars");
  return out;
}

function renderCapsule(
  capsule: Capsule,
  maxLayer: number,
  intent: ServeIntent,
  note?: string,
  withExact?: boolean,
  /**
   * RECEIVER-REQUESTED exemplars (bands.ts `bandsForReceiver`). Additive: only a receiver plan
   * that asks for examples passes true, so every other caller renders exactly what it did before.
   * A capsule that has no `exemplars` field renders nothing here either way.
   */
  withExemplars?: boolean,
): string {
  const meta = [capsule.kind, capsule.id, intent];
  if (capsule.sourceSchema || capsule.role) {
    meta.push(`${capsule.sourceSchema || ""}${capsule.role ? `/${capsule.role}` : ""}`);
  }
  meta.push(capsuleStatus(capsule));
  if ((capsule.uses || 0) > 0) meta.push(`used ${capsule.uses}x`);
  if ((capsule.wins || 0) > 0) meta.push(`${capsule.wins} wins`);
  const header =
    `### ${capsule.title} [${meta.join(" · ")}]` + `${note ? ` (${note})` : ""}`;
  const lines = [header];
  for (let layer = 0; layer <= maxLayer; layer++) {
    if (layer === Layer.Context) continue;
    if (layer === Layer.Evidence && maxLayer < Layer.Evidence) continue;
    // Shape-aware Enact peel when polymorphic B2 is present.
    if (layer === Layer.Procedure && capsule.b2 && maxLayer >= Layer.Procedure) {
      const b2 = capsule.b2;
      lines.push(`- enact (${b2.shape}):`);
      if (b2.steps?.length) {
        for (const [i, s] of b2.steps.entries()) lines.push(`  ${i + 1}. ${s}`);
      } else if (b2.beats?.length) {
        for (const beat of b2.beats) lines.push(`  ${beat.name}: ${beat.what}`);
      } else if (b2.claims?.length) {
        for (const c of b2.claims) {
          lines.push(`  claim: ${c.claim}${c.warrant ? ` (warrant: ${c.warrant})` : ""}`);
        }
      } else if (b2.causalLinks?.length) {
        for (const c of b2.causalLinks) {
          lines.push(
            `  ${c.from} → ${c.to}${c.because ? ` because ${c.because}` : ""}`,
          );
        }
      } else if (b2.formalSteps?.length) {
        for (const [i, s] of b2.formalSteps.entries()) lines.push(`  ${i + 1}. ${s}`);
      } else if (b2.body?.trim()) {
        lines.push(`  ${b2.body.trim()}`);
      } else {
        const content = layerContent(capsule, Layer.Procedure).trim();
        if (content) lines.push(`  ${content}`);
      }
      continue;
    }
    const content = layerContent(capsule, layer as Layer).trim();
    if (!content) continue;
    const key =
      layer === 0
        ? "trigger"
        : layer === 1
          ? "essence"
          : layer === 2
            ? "procedure"
            : layer === 4
              ? "experience"
              : "evidence";
    lines.push(`- ${FACET_LABELS[key]}: ${content}`);
  }
  const contract = capsule.reconstructionContract;
  if (contract) {
    lines.push(
      `- reconstruction contract: receiver=${contract.receiver}; tasks=${contract.taskFamilies.join(",")}; grades=${contract.promisedGrades.join(",")}; risk=${contract.risk}`,
    );
  }
  if (capsule.reconstructionReceipt) {
    const receipt = capsule.reconstructionReceipt;
    const scope = receipt.demonstrations?.map(item => `${item.probe.claimedCapability} (${item.status}; ${item.execution})`).join("; ");
    lines.push(`- demonstrated scope: ${scope || "legacy assessment; no applied probe recorded"}`);
    lines.push(`- reconstruction use: reconstruct from the served bands and links; reopen a missing band/branch by capsule id and throughBand. Depth profiles are priors, not authority to deny missing knowledge. No external execution is proven by a tool-free probe.`);
  }
  for (const relation of capsule.sourceRelations || []) {
    if (relation.status !== "accepted") continue;
    lines.push(`- scoped relation: ${relation.from.scope}:${relation.from.id}#${relation.from.band || "capsule"} ${relation.relation} ${relation.to.scope}:${relation.to.id}#${relation.to.band || "capsule"}: ${relation.statement}`);
  }
  if (capsule.bandEdges?.length) {
    const servedBands = new Set(["B0", "B1"]);
    if (maxLayer >= Layer.Procedure) servedBands.add("B2");
    if (maxLayer >= Layer.Experience) servedBands.add("B3");
    if (withExact && maxLayer >= Layer.Evidence) servedBands.add("E");
    const visibleEdges = capsule.bandEdges
      .filter((edge) => servedBands.has(edge.from) && servedBands.has(edge.to));
    if (visibleEdges.length) {
      lines.push(
        `- band links: ${visibleEdges.map((edge) => `${edge.from} -${edge.relation}-> ${edge.to}: ${edge.statement}${bandEdgeCurrent(capsule, edge) ? "" : " [endpoint freshness unverified; reopen and reconfirm]"}`).join(" | ")}`,
      );
    }
  }
  if (withExact && capsule.exactAtoms?.length) {
    const pins =
      intent === "audit"
        ? capsule.exactAtoms
        : substantiveExactAtoms(capsule.exactAtoms);
    const exact = renderExactAtoms(pins);
    if (exact) lines.push(`- exact: ${exact.replace(/\n/g, " · ")}`);
  }
  // The exemplar field (paper C4), served only when the RECEIVER needs examples. One line stays
  // on one line; a worked instance with structure keeps its own lines, like a b2 step list.
  const exemplars = withExemplars ? String(capsule.exemplars ?? "").trim() : "";
  if (exemplars) {
    const exemplarLines = exemplars.split(/\r?\n/).filter((line) => line.trim());
    if (exemplarLines.length <= 1) {
      lines.push(`- exemplars: ${exemplarLines[0] ?? exemplars}`);
    } else {
      lines.push("- exemplars:");
      for (const line of exemplarLines) lines.push(`  ${line.trim()}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function serveField(store: MemoryBackend, query: string, opts: ServeOptions): ServedField {
  let serveIntent = opts.serveIntent ?? intentForDose(opts.modelDose ?? "standard");
  /**
   * RECEIVER-RELATIVE DEPTH. One decision, taken before anything renders: which bands this
   * receiver gets and whether it is handed worked examples. `undefined` means the caller did not
   * name a receiver, and the plan stays dormant — the automatic path below is then exactly the
   * one that ran before this existed.
   */
  const receiverPlan: ReceiverServePlan | undefined = opts.receiver
    ? bandsForReceiver({ ...opts.receiver, dose: opts.modelDose })
    : undefined;
  const empty: ServedField = {
    text: "",
    served: [],
    serveIntent,
    suppressed: [],
    ...(receiverPlan ? { receiverPlan: { bands: [...receiverPlan.bands], exemplars: receiverPlan.exemplars, reason: receiverPlan.reason } } : {}),
  };
  const includeExact =
    (opts.includeExact !== undefined ? opts.includeExact : serveIntent === "audit") &&
    (receiverPlan ? receiverPlan.bands.includes("E") : true);
  const allowFailures = !!(opts.includeFailures || opts.includePendingFailures);
  const exclude =
    opts.excludeIds instanceof Set
      ? opts.excludeIds
      : opts.excludeIds
        ? new Set(opts.excludeIds)
        : null;

  // --- sparse activation gate -------------------------------------------------
  // The gate decides WHO is a candidate (the capsule's own B0 contract) and the
  // ranked path below decides what each candidate renders. A route with no
  // activated ids is a real decision (nothing declared itself relevant), not a
  // failure: the caller sees mode and the receipt either way.
  const gateRoute: ActivationRoute | null = opts.activation
    ? "route" in opts.activation && opts.activation.route
      ? opts.activation.route
      : routeCapsules(store, opts.activation.task, {
          cap: opts.activation.cap,
          alwaysServedCap: opts.activation.alwaysServedCap,
          requestedBy: opts.activation.requestedBy,
          includePending: opts.activation.includePending,
          fallbackReason: opts.activation.fallbackReason,
          balance: opts.activation.balance,
          projectRoot: opts.activation.projectRoot,
          recordHistory: opts.activation.recordHistory,
          semanticAdmissions: opts.activation.semanticAdmissions,
          // The WINDOW this serve is planned against, when the caller named one: the cap follows
          // the window's sparsity, not the memory slice's — a slice-derived cap would strangle a
          // large window's memory block and a window-derived one cannot overfill a small window.
          tokenBudget: opts.activationBudgetTokens,
        })
    : null;
  /**
   * The always-served shared set, resolved from the route's own receipt rather
   * than recomputed: one decision, one place. A capsule in this set is served
   * because it was flagged, so it is admitted here even though its lexical
   * relevance to this task is, by construction, not why it exists.
   */
  const alwaysServedIds = gateRoute
    ? gateRoute.receipt.alwaysServed.served.map((entry) => entry.id)
    : [];
  const alwaysServedSet = new Set(alwaysServedIds);
  const gateActivated = gateRoute?.activatedIds ? new Set(gateRoute.activatedIds) : null;
  const gateMode: "sparse" | "ranked" =
    gateRoute && gateRoute.activatedIds ? "sparse" : "ranked";
  const excludedByGate =
    gateRoute && gateRoute.excludedIds.length ? new Set(gateRoute.excludedIds) : null;

  const memorySnapshot = store.all();
  const memoryById = new Map(memorySnapshot.map(capsule => [capsule.id, capsule]));
  const all = memorySnapshot
    .filter((c) => {
      if (isUndistilledAttachmentAnchor(c)) return false;
      if (exclude?.has(c.id)) return false;
      // A declared anti-trigger is an exclusion, not a lower score.
      if (excludedByGate?.has(c.id)) return false;
      if (gateActivated && !gateActivated.has(c.id)) return false;
      const st = capsuleStatus(c);
      if (st === "rejected") return false;
      if (st === "pending") {
        if (opts.includePending) return true;
        if (opts.includePendingFailures && c.kind === "failure") {
          if (opts.pendingFailureRunId) {
            const blob = `${c.experience || ""} ${c.evidence || ""} ${c.trigger || ""}`;
            if (!blob.includes(opts.pendingFailureRunId)) return false;
          }
          return true;
        }
        return false;
      }
      // Approved failures stay out of default MEMORY until a post-deny scar peel.
      if (c.kind === "failure" && !allowFailures) return false;
      return true;
    });
  const gate: ServedFieldActivation | undefined = gateRoute
    ? {
        mode: gateMode,
        activatedIds: gateRoute.activatedIds ? gateRoute.activatedIds.slice() : [],
        ...(alwaysServedIds.length ? { alwaysServedIds: alwaysServedIds.slice() } : {}),
        excludedIds: gateRoute.excludedIds.slice(),
        considered: gateRoute.receipt.considered,
        ...(gateRoute.receipt.fallbackReason ? { reason: gateRoute.receipt.fallbackReason } : {}),
        render: renderActivationReceipt(gateRoute.receipt),
        receipt: gateRoute.receipt,
      }
    : undefined;
  if (!all.length || opts.tokenBudget <= 0) {
    return gate ? { ...empty, activation: gate } : empty;
  }

  const queryTerms = tokenize(query);
  const preferredIds = opts.preferOrder !== undefined
    ? new Set(opts.preferOrder)
    : null;
  /**
   * THE SEMANTIC HEAD'S IDS ARE SELECTED, NOT MERELY ADMITTED.
   *
   * The route can put a capsule it would never have key-matched in front of the
   * cap; the ranked path below would then still drop it, because `baseRelevance`
   * measures token overlap and a paraphrase shares none — the exact failure the
   * head exists to fix. A capsule admitted with a caller-reported similarity has
   * been JUDGED relevant by evidence this path cannot compute, so it is treated
   * like a model-selected id: it clears the relevance floor, and the budget still
   * decides how much of it renders.
   */
  const semanticallyAdmitted = new Set(
    (opts.activation && !("route" in opts.activation)
      ? opts.activation.semanticAdmissions ?? []
      : []
    ).map((admission) => String(admission?.id || "").trim()).filter(Boolean),
  );
  const selectedIds = preferredIds
    ? new Set([...preferredIds, ...semanticallyAdmitted])
    : semanticallyAdmitted;

  const rankedPreview = all
    .map((capsule) => {
      let base = baseRelevance(capsule, queryTerms, query);
      const semanticallySelected = selectedIds.has(capsule.id) === true;
      /**
       * ALWAYS-SERVED (spec §4a): a flagged capsule is served on this task
       * whether or not its wording overlaps the task at all — that is the whole
       * point of the shared set. Lexical relevance is therefore not authority to
       * drop it, exactly as it is not authority over a model-selected id. It
       * still has to fit the token budget like everything else, so this exempts
       * it from the relevance FLOORS, not from the budget.
       */
      const alwaysServed = alwaysServedSet.has(capsule.id);
      if (semanticallySelected || alwaysServed) base = 1;
      return {
        capsule,
        base,
        sal: semanticallySelected || alwaysServed ? 1 : salience(capsule, base),
      };
    })
    .filter((n) => n.base > 0 || (allowFailures && n.capsule.kind === "failure"))
    .sort((a, b) => b.sal - a.sal);

  // Escalate peel for high-risk / audit contracts when dose allows (not compact).
  if (opts.modelDose !== "compact" && rankedPreview[0] && !opts.serveIntent) {
    const pref = preferredServeIntentForContract(
      rankedPreview[0].capsule.reconstructionContract,
    );
    const rank = (i: ServeIntent): number =>
      i === "spark" ? 0 : i === "perform" ? 1 : i === "harden" ? 2 : 3;
    if (pref && rank(pref) > rank(serveIntent)) {
      serveIntent = pref;
    }
  }

  // An explicit request for depth is honoured in full: consolidation only shapes the
  // AUTOMATIC serving path, where a hint is the useful default. Callers that ask
  // through a band ceiling, a depth hint or a detailed dose get what they asked for.
  const explicitDepthRequested =
    opts.throughBand !== undefined || opts.depthHint !== undefined || opts.modelDose === "detailed";
  let intentCap = maxLayerForIntent(serveIntent);
  if (opts.throughBand) intentCap = layerForBand(opts.throughBand);
  if (opts.depthHint !== undefined) {
    const legacyDepth = Math.max(0, Math.min(5, opts.depthHint));
    // Legacy ordinal 3 was the retired Context peer. Treat it as B3 so old
    // clients do not accidentally request a peel that renders no deeper band.
    const migratedDepth = legacyDepth === Layer.Context ? Layer.Experience : legacyDepth;
    if (!opts.throughBand) intentCap = migratedDepth as Layer;
  }
  // spark/perform/harden never pay Evidence layer even if depthHint asks.
  if (intentCap >= Layer.Evidence) serveIntent = "audit";
  // Receiver plan is the upper bound on band depth, not a lower bound: a strong
  // receiver is allowed to stop at B0+B1, while the automatic salience/intent path
  // still decides whether to serve less. Without a receiver, this block is inert.
  if (receiverPlan) {
    const receiverMax = Math.max(
      0,
      ...receiverPlan.bands.filter((band) => band !== "E").map((band) => bandToLayer(band as never)),
    );
    if (Number.isFinite(receiverMax)) {
      intentCap = Math.min(intentCap, receiverMax) as typeof intentCap;
    }
  }
  // Receiver peel profile: shallow through_band only (never deepen past intent).
  if (!opts.throughBand && opts.depthHint === undefined && opts.maxLayerCap !== undefined && Number.isFinite(opts.maxLayerCap)) {
    intentCap = Math.min(
      intentCap,
      Math.max(0, Math.min(5, Math.floor(opts.maxLayerCap))),
    ) as Layer;
    if (serveIntent !== "audit" && intentCap >= Layer.Evidence) {
      intentCap = Layer.Experience;
    }
  }
  const budgetChars = opts.tokenBudget * CHARS_PER_TOKEN;
  const intentDepth = depthForIntent(serveIntent);

  // Defined preferOrder (including []) means a model made the final semantic
  // selection. Undefined keeps the conservative deterministic salience floor.
  const modelSelected =
    opts.preferOrder !== undefined ? new Set(opts.preferOrder) : null;
  const rankedOrdered = applyPreferOrder(
    rankedPreview
      .map((n) => {
        let sal = n.sal;
        // Never serve corrupt B2 — treat as irrelevant.
        const stepsCorrupt = (n.capsule.b2?.steps || []).some((s) =>
          isCorruptEnactText(String(s ?? "")),
        );
        const enactCorrupt =
          isCorruptEnactText(n.capsule.procedure || "") || stepsCorrupt;
        // Skills whose Enact was wiped after corruption are also unsafe to serve.
        const enactMissingAfterCorrupt =
          n.capsule.kind === "skill" &&
          !String(n.capsule.procedure || "").trim() &&
          !!n.capsule.b2 &&
          !flattenB2Safe(n.capsule.b2);
        if (enactCorrupt || enactMissingAfterCorrupt) {
          sal = 0;
        }
        return { ...n, sal };
      })
      .filter((n) => {
        if (allowFailures && n.capsule.kind === "failure") return true;
        // Flagged always-served capsules were already given the top prior and
        // must clear the relevance floor the same way a model-selected id does.
        if (alwaysServedSet.has(n.capsule.id)) return n.sal > 0;
        // A capsule the caller's retrieval lane selected semantically clears the
        // floor for the same reason — and only for itself: a semantic head on a
        // route must not narrow what the lexical path was already going to serve.
        if (semanticallyAdmitted.has(n.capsule.id)) return n.sal > 0;
        return modelSelected
          ? modelSelected.has(n.capsule.id) && n.sal > 0
          : n.sal >= MIN_SERVE_SALIENCE;
      })
      .sort((a, b) => b.sal - a.sal),
    opts.preferOrder,
  );
  // Similar wording cannot establish semantic identity: two capsules may be
  // complementary, conflicting, specialized, or source-specific. Preserve the
  // retrieval/model-selected set and let accepted graph relations plus the
  // active model reason over it. The old suppressor remains exportable only for
  // archive diagnostics/migrations; it has no authority over live serving.
  const twinResult = suppressNearTwinCandidates(rankedOrdered);
  let ranked = twinResult.kept;
  if (!ranked.length) return empty;
  if (allowFailures) {
    ranked = [
      ...ranked.filter((node) => node.capsule.kind === "failure"),
      ...ranked.filter((node) => node.capsule.kind !== "failure"),
    ];
  }
  const maxSal = Math.max(0.0001, ...ranked.map((node) => node.sal));
  const maxPendingFail = Math.max(0, opts.maxPendingFailures ?? 3);
  let pendingFailServed = 0;
  /**
   * The marker is budgeted BEFORE anything renders, because a statement about the served set
   * can only be written if there is room for it once the served set exists. The reserve is
   * taken only when the candidate set actually contains a declared pair, and only up to a
   * bounded size, so an ordinary serve sees no change at all.
   */
  const competitionBudget = Math.min(
    competitionReserve(ranked.map((node) => node.capsule)),
    Math.floor(budgetChars / 4),
  );
  const serveBudgetChars = Math.max(0, budgetChars - competitionBudget);

  const served: ServedNode[] = [];
  const servedCapsuleList: Capsule[] = [];
  const servedIds = new Set<string>();
  let text = "";

  const tryAppend = (
    capsule: Capsule,
    depth: number,
    sal: number,
    pulled: boolean,
    note?: string,
    breadthMode?: "deep_one" | "broad_many",
  ): boolean => {
    /**
     * Already carried: a second render would double this capsule's tokens and let one meaning
     * look like two. Found by the competition fixture, where a recorded contradiction enqueued
     * a capsule the primary ranking then served itself.
     */
    if (servedIds.has(capsule.id)) return true;
    if (
      capsuleStatus(capsule) === "pending" &&
      capsule.kind === "failure" &&
      opts.includePendingFailures &&
      !opts.includePending
    ) {
      if (pendingFailServed >= maxPendingFail) return false;
      pendingFailServed += 1;
    }
    const withExact = capsuleWantsExact(capsule, serveIntent, depth, includeExact);
    const renderDepth = explicitDepthRequested ? depth : consolidatedDepth(capsule, depth);
    const consolidated = renderDepth < depth;
    const renderNote = consolidated
      ? [note, `consolidated to ${bandForLayer(renderDepth)} — deeper bands on request: memory_open ${capsule.id}`]
          .filter(Boolean)
          .join(" · ")
      : note;
    const render = renderCapsule(
      capsule,
      renderDepth,
      serveIntent,
      renderNote,
      withExact,
      receiverPlan?.exemplars === true,
    );
    if (text.length + render.length > serveBudgetChars) return false;
    text += render + "\n";
    served.push({
      id: capsule.id,
      title: capsule.title,
      status: capsuleStatus(capsule),
      depth: renderDepth,
      throughBand: bandForLayer(renderDepth),
      renderedBands: bandsThrough(renderDepth).filter((band) => band !== "E" || !!withExact),
      salience: Math.round(sal * 1000) / 1000,
      pulled,
      serveIntent,
      facets: facetsRendered(capsule, renderDepth, !!withExact, receiverPlan?.exemplars === true),
      breadthMode,
    });
    servedIds.add(capsule.id);
    servedCapsuleList.push(capsule);
    return true;
  };

  const pulledQueue: Array<{ id: string; depth: number; note: string }> = [];
  const enqueued = new Set<string>();

  const enqueueEdge = (id: string, depth: Layer, note: string): void => {
    if (
      enqueued.has(id) ||
      servedIds.has(id)
    ) {
      return;
    }
    enqueued.add(id);
    pulledQueue.push({ id, depth, note });
  };

  // Primary ranked capsules: salience scales depth (peripheral stay shallow).
  // Breadth planner only shapes neighbor fan-out (D1×many vs D3×one coalition).
  for (const node of ranked) {
    // Breadth planning is about THIS capsule relative to the batch it arrived with.
    const norm = node.sal / maxSal;
    const plan = planBreadth(node.capsule, norm, intentDepth);

    // Salience-scaled depth (preserves peripheral = Cue+Grasp only). A calibrated B0 cap
    // (maxLayerCap === Trigger) drops the floor to Cue-only; uncapped serving keeps Essence.
    const depthFloor =
      opts.maxLayerCap === Layer.Trigger ? Layer.Trigger : Layer.Essence;
    /**
     * DEPTH IS THE CAPSULE'S OWN RELEVANCE, NOT THE BATCH'S BEST (§4c).
     *
     * `floor(norm * intentCap)` graded every capsule against `maxSal`, so a weak batch made its
     * weaker members look like top hits and a strong batch made the SAME capsule shallower. Two
     * places used the batch-relative value for a depth decision — this floor and the `deep_one`
     * enact escalation below — and both now use the capsule's own salience, which is already an
     * absolute measure of its fit. `norm` keeps its job in the breadth plan and in nothing else.
     */
    const ownRelevance = Math.max(0, Math.min(1, Number(node.sal) || 0));
    let depth = Math.max(
      depthFloor,
      Math.min(intentCap, Math.floor(ownRelevance * intentCap)),
    );
    if (serveIntent === "spark") depth = Math.min(depth, Layer.Essence);
    if (serveIntent === "audit") depth = Layer.Evidence;
    if (opts.throughBand) depth = intentCap;
    // Narrative spines: keep primary shallow so micros can join (D1×many).
    if (!opts.throughBand && plan.mode === "broad_many" && node.capsule.role === "spine") {
      depth = Math.min(depth, Layer.Essence);
    }
    if (node.capsule.sourceSchema === "narrative" && node.capsule.role === "spine") {
      depth = Math.min(depth, Layer.Essence);
    }
    // deep_one top hit: ensure enact when intent allows AND this capsule's own relevance
    // warrants it — the best of a weak serve is not a strong match.
    if (plan.mode === "deep_one" && ownRelevance >= 0.85 && intentCap >= Layer.Procedure) {
      depth = Math.max(depth, Layer.Procedure);
    }

    if (!tryAppend(node.capsule, depth, node.sal, false, undefined, plan.mode)) {
      // Budget overflow retry at the floor — the B0 cap must survive it too.
      depth = depthFloor;
      if (!tryAppend(node.capsule, depth, node.sal, false, undefined, plan.mode)) break;
    }

    // Coalition expansion — only for strong hits; avoid loading entire books.
    if (norm < 0.35) continue;
    const edges = edgesFromCapsule(node.capsule);
    let neighborLeft = plan.neighborBudget;
    for (const edge of edges) {
      if (neighborLeft <= 0) break;
      if (edge.kind === "micro_children" && node.capsule.role !== "spine") continue;
      if (edge.kind === "micro_children" && plan.mode === "deep_one") continue;
      const nDepth = depthGradeToLayer(
        edge.kind === "prereq" ? "D2" : plan.neighborDepth,
        intentCap,
      );
      enqueueEdge(edge.to, nDepth, edge.kind);
      neighborLeft -= 1;
    }

    // Legacy prereq / related when graph empty.
    if (!edges.length) {
      for (const depId of node.capsule.baseDependencies) {
        if (neighborLeft <= 0) break;
        enqueueEdge(depId, Math.min(Layer.Procedure, intentCap), "prereq");
        neighborLeft -= 1;
      }
      if (depth >= Layer.Procedure) {
        for (const relId of node.capsule.relatedIds) {
          if (neighborLeft <= 0) break;
          enqueueEdge(relId, Math.min(Layer.Essence, intentCap), "related");
          neighborLeft -= 1;
        }
      }
    }
  }

  for (const item of pulledQueue) {
    const capsule = memoryById.get(item.id);
    if (!capsule) continue;
    if (isUndistilledAttachmentAnchor(capsule)) continue;
    const st = capsuleStatus(capsule);
    if (st === "rejected") continue;
    if (st === "pending" && !opts.includePending) continue;
    const sal = salience(capsule, baseRelevance(capsule, queryTerms, query));
    if (!tryAppend(capsule, item.depth, sal, true, item.note)) {
      if (!tryAppend(capsule, Layer.Essence, sal, true, item.note)) break;
    }
  }

  /**
   * The marker is written from what was SERVED, not from what was considered: a pair whose
   * other half never made the budget is not a competition the model is holding. Whatever the
   * bounded list leaves out is COUNTED and said, so a long list is truncated, never hidden.
   */
  const competitionPairs = servedCompetitionPairs(servedCapsuleList, Number.MAX_SAFE_INTEGER);
  let listedPairs: ServedCompetitionPair[] = [];
  let competitionBlock = "";
  if (competitionPairs.length) {
    for (let listed = Math.min(competitionPairs.length, MAX_COMPETITION_PAIRS); listed > 0; listed -= 1) {
      const candidate = renderCompetitionBlock(competitionPairs.slice(0, listed), competitionPairs.length - listed);
      if (candidate.length <= competitionBudget) {
        competitionBlock = candidate;
        listedPairs = competitionPairs.slice(0, listed);
        break;
      }
    }
  }
  if (competitionBlock) text += `\n${competitionBlock}\n`;

  return {
    text: text.trimEnd(),
    served,
    serveIntent,
    suppressed: twinResult.suppressed,
    ...(competitionPairs.length
      ? { competition: { pairs: listedPairs, omitted: competitionPairs.length - listedPairs.length } }
      : {}),
    ...(gate ? { activation: gate } : {}),
    ...(receiverPlan ? { receiverPlan: { bands: [...receiverPlan.bands], exemplars: receiverPlan.exemplars, reason: receiverPlan.reason } } : {}),
  };
}

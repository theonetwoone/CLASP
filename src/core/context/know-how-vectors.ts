/**
 * KNOW-HOW SELECTION LADDER — the same pack, chosen by BAND VECTORS instead of only by cue terms.
 *
 * WHY THIS EXISTS (the measured defect it answers)
 * ------------------------------------------------
 * `know-how-router.ts` borrows the memory plane's SHAPES — four bands, typed relations, receiver
 * tiers — but SELECTS entries with a deterministic LEXICAL scorer over each entry's declared
 * `cue.triggers`. Two consequences were measured on the shipped pack:
 *
 *   1. a paraphrase that uses NONE of an entry's declared cue terms scores 0 and the entry never
 *      fires — "pull this sprawling routine apart into smaller named pieces" means exactly what
 *      `knowhow.coding-craft.refactor-long-function` is for, and the lexical lane cannot see it;
 *   2. a task whose only signal is a file path can look like a cue hit — `src/report.ts` contains
 *      the declared cue `"report"` of the output-quality entry.
 *
 * The pack was always meant to be the neural-shaped layer: depth per band, cross-domain links, and
 * a top layer a strong receiver reads as one notch. What was missing was a way to reach an entry
 * by MEANING at the band the meaning lives in. This module adds that as a SECOND LANE beside the
 * lexical one and fuses the two — it does not replace the lexical lane and it cannot widen a bound.
 *
 * THE LADDER (in order, always one of the three)
 * ----------------------------------------------
 *   (i)   a healthy embedding provider resolves  → per-band vectors, fused with the lexical lane;
 *   (ii)  no provider / no task words / reverted → the lexical lane, with a RECEIPT saying which of
 *         those it was (`vectorLane: "lexical-fallback"`, `vectorFallbackReason`);
 *   (iii) a zero match returns a reason and costs 0 characters of prompt in BOTH lanes.
 *
 * FUSION IS RANK FUSION, for the reason `retrieval-service.ts` uses it: the two lanes' raw scores
 * are not comparable (lexical is a small integer count of declared terms, vector is a cosine), so
 * weighting them would let whichever lane happens to have the larger scale dominate. RRF over the
 * two rank lists is scale-free. An entry that only ONE lane can see still reaches the top layer,
 * because a missing rank is the penalty term rather than a zero.
 *
 * WHAT THE VECTOR LANE CANNOT DO (bounds are inherited, not re-derived)
 * --------------------------------------------------------------------
 * It chooses only among the pack's own entries and the result is composed by the SAME code path as
 * the lexical lane — `MAX_TOP_LAYER_ENTRIES`, `MAX_TOP_LAYER_CHARS`, `MAX_TOP_LAYER_CHARS_WITH_NOTE`
 * and the notch cap are applied after fusion, so a vector lane that "likes" ten entries still emits
 * four and names the rest `over_entry_cap` / `over_char_cap`. The entry's own declared non-triggers
 * (`cue.vetoes`) still veto in BOTH lanes: a lane that could override an entry's own "not when"
 * would be a wider admission, not a better match.
 *
 * WHERE THE VECTORS LIVE — AND WHERE THEY DO NOT
 * ----------------------------------------------
 * Entry vectors are cached IN PROCESS ONLY (a module-local Map keyed by provider fingerprint,
 * entry id, plane and content hash) and are never written to `.clasp/cache/memory-vectors.sqlite`,
 * to the capsule store, or to any memory plane. The pack is shipped and read-only; this increment
 * must not write into the user's mutable memory, so it does not. A cold process pays one document
 * embed per (entry, plane); a warm one pays ONE QUERY EMBED PER PLANE and reuses every entry
 * vector — the call count is asserted in `checks-know-how-selection.ts`, not assumed.
 *
 * THE PROVIDER IS RESOLVED LAZILY, ONCE PER PROCESS, INSIDE THIS MODULE
 * ---------------------------------------------------------------------
 * `managedEmbeddingProvider()` loads config and probes the integrations itself, so nothing has to
 * be threaded through the compiler or the loop. The resolution is memoised per process; the cost
 * of a resolution that returns NOTHING is measured and reported in the receipt
 * (`providerResolveMs`, `providerResolveCached`) because "no provider" is the common case on a
 * fresh install and a silent per-call retry would be a hidden tax on every routing decision.
 *
 * THE REVERT SWITCH IS READ INSIDE `routeKnowHowSelection`, ON EVERY CALL.
 * ---------------------------------------------------------------------
 * `CLASP_REVERT_KNOW_HOW_VECTORS=1` forces the lexical lane and makes the receipt say so. The read
 * is in the function body — not at module scope, not at a call site — for the reason recorded twice
 * in this repo's increment history: a switch consulted once at import time, or consulted only by a
 * caller that already decided not to call, cannot be falsified by a check.
 */

import {
  MAX_TOP_LAYER_CHARS,
  MAX_TOP_LAYER_CHARS_WITH_NOTE,
  MAX_TOP_LAYER_ENTRIES,
  indexKnowHowText,
  normalizeKnowHowText,
  pathLikeTokensIn,
  routeKnowHow,
  type RouteKnowHowOptions,
} from "../agent/know-how-router";
import {
  cueUnits,
  listKnowHowEntries,
  type KnowHowEntry,
  type KnowHowSkipReason,
  type KnowHowVectorFallbackReason,
  type KnowHowVectorLaneState,
  type KnowHowVectorReceipt,
} from "./know-how-pack";
import { cosineSimilarity } from "../search/capsule-embedding";
import type { EmbeddingProvider, VectorPlane } from "../search/hybrid";
import { managedEmbeddingProvider } from "../search/managed-embedding";
import { estimateTokens } from "../providers/types";

/** The switch. Read inside `routeKnowHowSelection`, on every call — never at module scope. */
export const KNOW_HOW_VECTORS_REVERT_ENV = "CLASP_REVERT_KNOW_HOW_VECTORS";

/**
 * The planes an entry is projected into. The four BANDS the pack declares (`TIER_BAND`) plus the
 * whole-entry `capsule` plane, which is the same plane `CAPSULE_VECTOR_PLANES` gives a capsule.
 *
 * `capsule` is a FLOOR, not a free ride: an entry's headline score is its best BAND similarity,
 * and a whole-body similarity can only raise it when the body as a whole (grasp + steps + anchors)
 * is closer than any single band. Whether that happens on a real provider is a measurement this
 * module does not claim — `checks-know-how-selection.ts` measures it on the deterministic double.
 */
export const KNOW_HOW_VECTOR_PLANES: readonly VectorPlane[] = ["capsule", "B0", "B1", "B2", "E"];

/**
 * Cosine floor for the vector lane — NOW A MINIMUM, NOT THE FLOOR ITSELF.
 *
 * MEASURED, and this constant was wrong as a policy: on the deterministic double a paraphrase scores
 * 0.139 against the refactor entry while every other entry scores at most 0.065, so 0.10 separates
 * there. On the REAL configured provider (`provider:gemini:gemini-embedding-2:768`, measured by the
 * Lead with `tmp/probe-vector-calibration2.cjs`) the same paraphrase scores **0.827** against the
 * right entry while unrelated asks score **0.569–0.637** — the same task on the same pack, one scale
 * apart. A constant cannot sit between both: 0.10 would admit every unrelated task on the real
 * provider, and 0.70 would admit nothing on the double.
 *
 * So the effective floor is CALIBRATED per provider fingerprint (see `calibrateFloor`): the lane
 * embeds a small shipped set of tasks that SHOULD match nothing (the noise side) and a small set
 * that SHOULD match named entries (the signal side), and puts the floor at the MIDPOINT between the
 * two measured sides — never below this constant. When the two sides do not separate the lane
 * refuses (`uncalibrated`) instead of picking a number. The calibration travels in the receipt
 * beside the scores it produced.
 */
export const KNOW_HOW_VECTOR_FLOOR = 0.1;

/**
 * THE CALIBRATION PROBES. Shipped, fixed, and unrelated to every entry of the pack on purpose: the
 * lane measures its own instrument with them instead of trusting a constant. One of them
 * (`List every file in this folder…`) is deliberately the HARD case — measured 0.622 against the
 * refactor entry on the real provider, the highest of the set — so the floor is set by the worst
 * noise the pack has actually been shown, not by the easiest.
 *
 * They cost ONE embed call for the whole set, once per fingerprint per process — a call the anchors
 * below ride for free.
 */
export const KNOW_HOW_VECTOR_CALIBRATION_PROBES: readonly string[] = [
  "List every file in this folder and say how many lines each one has.",
  "Say hello and tell me what you can do.",
  "Add a dark-mode toggle to the settings page.",
  "Summarise the quarterly revenue table as a chart.",
  "Book a table for four at a restaurant near the harbour on Friday.",
  "Plan a three-day walking route through the Cotswolds.",
  "Translate this paragraph into Norwegian.",
  "What is the weather in Oslo tomorrow?",
];

/**
 * THE CALIBRATION ANCHORS — the signal side of the same measurement.
 *
 * WHY A MARGIN ALONE WAS WRONG, MEASURED. The first version set `floor = noiseCeiling + 0.05`. On
 * the real provider that lands at 0.676 between a 0.626 ceiling and a 0.763 positive — correct. On
 * the deterministic double in `checks-know-how-selection.ts` the ceiling is inflated (its probe
 * sentences share function words with the entry texts and it is a bag-of-words instrument), so the
 * same margin put the floor ABOVE the paraphrase that is the lane's whole reason to exist: the lane
 * matched nothing on the one fixture it was built for. A margin is a scale-dependent guess.
 *
 * So the floor is a MEASURED SEPARATOR: `noiseCeiling + (signalFloor − noiseCeiling) / 2`, where
 * `signalFloor` is the lowest score a shipped anchor sentence reaches against the entry it is
 * supposed to mean. When the two sides do not separate — `signalFloor <= noiseCeiling` — the lane
 * REFUSES to run (`uncalibrated`) rather than picking a number. Both sides cost nothing extra: the
 * anchors ride the same single embed call as the probes.
 */
export const KNOW_HOW_VECTOR_CALIBRATION_ANCHORS: ReadonlyArray<{ task: string; expect: string }> = [
  {
    task: "This sprawling routine needs unpicking into smaller named pieces.",
    expect: "knowhow.coding-craft.refactor-long-function",
  },
  {
    task: "How do I know this passing test actually proves anything?",
    expect: "knowhow.honest-verification.green-test-boundary",
  },
  {
    task: "I need to find out why this keeps failing before I change anything.",
    expect: "knowhow.debugging-discipline.reproduce-then-isolate",
  },
];

/**
 * A task with fewer usable words than this is not routed by vectors at all: there is nothing to
 * embed that a cosine could beat the floor with, and refusing to embed it keeps "a blank task
 * costs 0" true for the vector lane as well as the lexical one.
 */
export const KNOW_HOW_VECTOR_MIN_TASK_TOKENS = 4;

/** The error kind a broken vector lane carries. Mirrors `SEMANTIC_LANE_ERROR_KIND`. */
export const KNOW_HOW_VECTOR_LANE_ERROR_KIND = "know-how-vector-lane-error";

/** The bounded set of reasons the ladder names lives on the pack's result shape (closed set). */

/**
 * Resolution receipt: the ONE per-process probe of `managedEmbeddingProvider`, and what it cost.
 * A resolution that returns nothing is still an attempt, and its timing is the number a caller
 * needs to know whether the fallback is cheap or a per-decision tax.
 */
export interface KnowHowProviderResolution {
  attempted: boolean;
  cached: boolean;
  providerId?: string;
  resolveMs: number;
  reason?: string;
}

interface CachedResolution {
  provider?: EmbeddingProvider;
  resolveMs: number;
  reason?: string;
}

let resolutionCache: CachedResolution | null = null;
let resolutionAttempts = 0;

interface ResolutionOutcome extends KnowHowProviderResolution {
  provider?: EmbeddingProvider;
}

/**
 * Resolve the managed embedding provider AT MOST ONCE PER PROCESS. The first call pays the config
 * load and the integration probe and records how long that took; every later call returns the same
 * decision with `cached: true`. A resolution that throws is a decision too — it is cached as
 * "no provider, here is why" rather than retried on every routing decision.
 */
function resolveWithProvider(): ResolutionOutcome {
  if (resolutionCache) {
    return {
      attempted: false,
      cached: true,
      resolveMs: resolutionCache.resolveMs,
      ...(resolutionCache.provider ? { provider: resolutionCache.provider } : {}),
      ...(resolutionCache.provider ? { providerId: resolutionCache.provider.id } : {}),
      ...(resolutionCache.reason ? { reason: resolutionCache.reason } : {}),
    };
  }
  resolutionAttempts += 1;
  const started = process.hrtime.bigint();
  try {
    const provider = managedEmbeddingProvider("know-how-router");
    const resolveMs = Number(process.hrtime.bigint() - started) / 1e6;
    const reason = provider
      ? provider.healthy
        ? undefined
        : `the resolved provider ${provider.id} reports itself unhealthy; lexical lane only`
      : "no embedding model is installed, configured or keyed for this process; lexical lane only";
    resolutionCache = { ...(provider ? { provider } : {}), resolveMs, ...(reason ? { reason } : {}) };
    return {
      attempted: true,
      cached: false,
      resolveMs,
      ...(provider ? { provider } : {}),
      ...(provider ? { providerId: provider.id } : {}),
      ...(reason ? { reason } : {}),
    };
  } catch (error) {
    const resolveMs = Number(process.hrtime.bigint() - started) / 1e6;
    const reason = `resolving an embedding provider threw: ${error instanceof Error ? error.message : String(error)}`;
    resolutionCache = { resolveMs, reason };
    return { attempted: true, cached: false, resolveMs, reason };
  }
}

/** The public form: the resolution's receipt, without the provider itself. */
export function resolveKnowHowEmbeddingProvider(): KnowHowProviderResolution {
  const { provider, ...receipt } = resolveWithProvider();
  return receipt;
}

/**
 * Test seam: forget the cached resolution so a check can measure the COLD cost again. Production
 * never calls this — the whole point of the memo is that production resolves once.
 */
export function resetKnowHowEmbeddingResolution(): void {
  resolutionCache = null;
  resolutionAttempts = 0;
}

/**
 * Test seam: PIN the memo to "no provider resolved" so the fallback lane can be checked on a
 * machine that HAS a provider. It writes the same cache a real resolution writes, so the code path
 * under test is the production one — the ladder still calls the resolver, still reads the memo, and
 * still reports the reason it was handed. Nothing here is read by production, and the resolve count
 * is left alone so the cost measurement stays honest.
 */
export function pinKnowHowEmbeddingResolutionAbsent(reason: string, resolveMs = 0): void {
  resolutionCache = { resolveMs, reason };
}

/** How many real resolutions this process performed (`0` until the first routing decision). */
export function knowHowEmbeddingResolutionCount(): number {
  return resolutionAttempts;
}

/**
 * IN-PROCESS vector cache. Never persisted: a `Map` in this module, keyed by
 * `fingerprint|entryId|plane|contentHash`, bounded so a pathological pack cannot grow it without
 * limit. There is deliberately no `MemoryVectorIndex.open()` here — see the header.
 */
const ENTRY_VECTOR_CACHE_MAX = 4096;
const entryVectors = new Map<string, number[]>();

/** Test seam: exact cache size, so a check can assert reuse rather than infer it. */
export function knowHowEntryVectorCacheSize(): number {
  return entryVectors.size;
}

export function clearKnowHowEntryVectorCache(): void {
  entryVectors.clear();
}

function cachePut(key: string, vector: number[]): void {
  if (entryVectors.size >= ENTRY_VECTOR_CACHE_MAX) {
    const oldest = entryVectors.keys().next();
    if (!oldest.done) entryVectors.delete(oldest.value);
  }
  entryVectors.set(key, vector);
}

/**
 * Content hash for one plane's text. A tiny FNV-1a is enough because the key also carries the
 * entry id, the plane and the provider fingerprint: a collision would have to happen inside one
 * entry's one band for one provider.
 */
function contentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * PROJECT ONE ENTRY INTO ONE PLANE — the pack's own equivalent of `capsulePlaneContent`.
 *
 * The pack has no `B3` and no separate `evidence` plane, so those return "". `exact` lines are
 * typed atoms and are rendered `[kind] value`, the same rendering `expandKnowHowEntry` uses, so a
 * vector is embedded from the text a reader would actually be served.
 */
export function knowHowPlaneText(entry: KnowHowEntry, plane: VectorPlane): string {
  switch (plane) {
    case "B0":
      return String(entry.notch || "").trim();
    case "B1":
      return String(entry.grasp || "").trim();
    case "B2":
      return (entry.enact || []).map((step) => String(step || "").trim()).filter(Boolean).join("\n").trim();
    case "E":
      return (entry.exact || [])
        .map((atom) => `[${atom.kind}] ${String(atom.value || "").trim()}`)
        .filter(Boolean)
        .join("\n")
        .trim();
    case "metadata":
      return [entry.title, entry.domain, entry.capsuleHint].filter(Boolean).join("\n").trim();
    case "capsule":
      // Whole entry, band-labelled — the same composition rule `capsulePlaneContent` uses.
      return ["B0", "B1", "B2", "E"]
        .map((band) => {
          const text = knowHowPlaneText(entry, band as VectorPlane);
          return text ? `${band}: ${text}` : "";
        })
        .filter(Boolean)
        .join("\n")
        .trim();
    default:
      return "";
  }
}

/** Per-band similarity for one entry, the plane that carried it, and whether it cleared the floor. */
export interface KnowHowEntryVectorScore {
  id: string;
  bandScores: Partial<Record<VectorPlane, number>>;
  bestBand: VectorPlane;
  bestSimilarity: number;
  clearedFloor: boolean;
}

export interface KnowHowVectorSelectionReceipt extends KnowHowVectorReceipt {
  /**
   * The floor in force for this decision: the CALIBRATED floor when the lane ran (with `floorBasis`
   * saying how it was measured), or — when the lane did not run — the MINIMUM floor a calibration
   * would have had to reach, with no `floorBasis`. It is never a number some entry was tested
   * against unless the lane actually ran, which the `lane` field states.
   */
  vectorFloor: number;
  /** Similarity of the best BAND per entry, every entry scored — the evidence, kept whole. */
  entryBands: Array<{ id: string; bestBand: VectorPlane; bestSimilarity: number; clearedFloor: boolean }>;
  /** Rank fusion: the constant and the two rank lists it folded. */
  fusion: "rrf-band-vectors-lexical";
  rrfK: number;
  vectorRank: string[];
  lexicalRank: string[];
  /** Vectors this decision compared: entry texts embedded this call plus vectors reused. */
  vectorsCompared: number;
  /** Prompt cost of the vector lane's INPUT, which is never injected — the query only. */
  queryChars: number;
}

export interface KnowHowSelectionResult {
  /** Exactly the router's own shape, built by the router's own composition path. */
  lines: string[];
  matched: string[];
  reason: string;
  chars: number;
  tokens: number;
  receipt: KnowHowSelectionReceipt;
}

/** The router's receipt, widened additively: every existing field keeps its meaning. */
export interface KnowHowSelectionReceipt {
  score: number;
  matched: string[];
  taskTerms: string[];
  workingSetTerms: string[];
  vetoes: string[];
  excluded: Array<{ id: string; reason: KnowHowSkipReason; detail?: string }>;
  /** NEW (additive): which lane ran, and the numbers behind it. */
  vector: KnowHowVectorSelectionReceipt;
}

export interface RouteKnowHowSelectionOptions extends RouteKnowHowOptions {
  /**
   * Test seam, exactly like `env`: production resolves the provider through
   * `managedEmbeddingProvider(...)` and passes nothing here. A supplied provider is used as-is
   * (still subject to `healthy` and to the revert switch).
   */
  vectorProvider?: EmbeddingProvider;
  /**
   * Force the ladder to re-resolve the managed provider for this call. Default false — the memo is
   * process-wide on purpose, and re-resolving per call is the defect this parameter exists to let
   * a check OBSERVE rather than assume.
   */
  forceProviderResolve?: boolean;
}

const RRF_K = 60;

/**
 * The task text the vector lane embeds: the normalised words with PATH-LIKE TOKENS REMOVED.
 *
 * This is the vector lane's half of the path discount the lexical lane applies with `pathBag`. A
 * filename is not a statement of intent in either lane, and removing it HERE (rather than scoring
 * it low) also stops path tokens from contributing character trigrams to a similarity.
 */
export function vectorQueryText(task: string): string {
  const normalized = normalizeKnowHowText(task);
  if (!normalized) return "";
  const pathTokens = new Set<string>();
  for (const raw of pathLikeTokensIn(task)) {
    for (const part of normalizeKnowHowText(raw).split(" ")) {
      if (part) pathTokens.add(part);
    }
    for (const part of normalizeKnowHowText(raw.split(/[\\/]/).pop() || raw).split(" ")) {
      if (part) pathTokens.add(part);
      const stem = part.replace(
        /\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|cs|cpp|h|json|ya?ml|toml|md|txt|html|css|scss|sql|sh|ps1|xml|ini|cfg|lock|env)$/i,
        "",
      );
      if (stem) pathTokens.add(stem);
    }
  }
  if (!pathTokens.size) return normalized;
  return normalized
    .split(" ")
    .filter((token) => !pathTokens.has(token))
    .join(" ")
    .trim();
}

/** Entries whose own declared non-trigger (or an empty task) already decided them. */
function probeExclusions(
  entry: KnowHowEntry,
  taskIndex: ReturnType<typeof indexKnowHowText>,
): string[] {
  const vetoes: string[] = [];
  let bare = 0;
  for (const unit of cueUnits(entry.cue.vetoes)) {
    // A phrase matches as a SEQUENCE (the router's own rule), never as a substring of a token.
    const hit = unit.phrase
      ? ` ${taskIndex.text} `.includes(` ${unit.text} `)
      : taskIndex.bag.has(unit.text);
    if (!hit) continue;
    vetoes.push(unit.text);
    if (unit.quoted || unit.phrase) bare += 99;
    else bare += 1;
  }
  if (bare >= 2) vetoes.push("__hard__");
  return vetoes;
}

/**
 * Score EVERY entry against the task, PER BAND, and report the numbers whether or not anything
 * clears the floor. Entry vectors come from the in-process cache, which `warmEntryVectors` has
 * already filled for this fingerprint; the caller's ONE query vector is compared against every
 * plane. `floor` is the CALIBRATED floor for this provider (see `calibrateFloor`), never a constant.
 */
async function scoreEntriesPerBand(opts: {
  entries: KnowHowEntry[];
  provider: EmbeddingProvider;
  fingerprint: string;
  counters: KnowHowVectorCounters;
  queryVectorFor: (plane: VectorPlane) => number[] | undefined;
  floor: number;
}): Promise<{ scores: KnowHowEntryVectorScore[] }> {
  const byId = new Map<string, KnowHowEntryVectorScore>();
  for (const entry of opts.entries) {
    byId.set(entry.id, { id: entry.id, bandScores: {}, bestBand: "B0", bestSimilarity: 0, clearedFloor: false });
  }
  for (const plane of KNOW_HOW_VECTOR_PLANES) {
    for (const entry of opts.entries) {
      const text = knowHowPlaneText(entry, plane);
      if (!text) continue;
      const key = `${opts.fingerprint}|${entry.id}|${plane}|${contentHash(text)}`;
      const cached = entryVectors.get(key);
      // A cached entry vector is REUSED, never re-embedded: this counter is the evidence.
      if (cached) {
        opts.counters.vectorsReused += 1;
        applySimilarity(byId, entry.id, plane, cached, opts.queryVectorFor(plane));
      }
    }
  }
  const scores = [...byId.values()];
  // The floor is applied to the entry's best BAND, not to any single plane in isolation.
  for (const score of scores) score.clearedFloor = score.bestSimilarity >= opts.floor;
  return { scores };
}

/**
 * EMBED EVERY MISSING ENTRY VECTOR ONCE — one call per plane for the whole pack, cached for the
 * rest of the process. Split out of the scoring loop so the CALIBRATION can run against the same
 * vectors before any query is embedded, which is what makes the floor a measurement of this
 * provider on this pack rather than a number chosen in advance.
 */
async function warmEntryVectors(opts: {
  entries: KnowHowEntry[];
  provider: EmbeddingProvider;
  fingerprint: string;
  counters: KnowHowVectorCounters;
}): Promise<void> {
  for (const plane of KNOW_HOW_VECTOR_PLANES) {
    const rows: Array<{ entry: KnowHowEntry; text: string; key: string }> = [];
    for (const entry of opts.entries) {
      const text = knowHowPlaneText(entry, plane);
      if (!text) continue;
      const key = `${opts.fingerprint}|${entry.id}|${plane}|${contentHash(text)}`;
      if (!entryVectors.get(key)) rows.push({ entry, text, key });
    }
    if (!rows.length) continue;
    opts.counters.documentCalls += 1;
    opts.counters.documentTexts += rows.length;
    const vectors = await opts.provider.embed(rows.map((row) => row.text), plane, "document");
    rows.forEach((row, index) => {
      const vector = vectors[index] || [];
      if (!vector.length) return;
      cachePut(row.key, vector);
      opts.counters.vectorsEmbedded += 1;
    });
  }
}

interface CalibratedFloor {
  floor: number;
  probeCeiling: number;
  anchorFloor: number;
  probes: number;
  anchors: number;
  fingerprint: string;
}

/** Per-fingerprint calibration memo. One probe embed per fingerprint per process. */
const calibratedFloors = new Map<string, CalibratedFloor>();

/**
 * Fingerprints whose instrument MEASURABLY does not separate, memoized separately from
 * `calibratedFloors` — MEASURED DEFECT, found by the check group: the refusal path returned before
 * any memo write, so a refused instrument re-embedded the whole 11-text calibration set on EVERY
 * routing decision, forever, for a lane that could never be admitted (1st refusal: 1 query call /
 * 11 texts; 2nd: another 1 / 11). A measured refusal is a property of the instrument, so it is
 * cached like one.
 *
 * An EMBED FAILURE is deliberately NOT cached here: that is a transient network condition, and the
 * next decision should try again rather than degrade the lane for the rest of the process.
 */
const uncalibratableFingerprints = new Set<string>();

/** Test seam: forget the calibration memo (the vector cache has its own clearer). */
export function clearKnowHowFloorCalibration(): void {
  calibratedFloors.clear();
  uncalibratableFingerprints.clear();
}

/** The calibrated floor the lane would use for this fingerprint, or undefined if it never ran. */
export function knowHowCalibratedFloor(fingerprint: string): CalibratedFloor | undefined {
  return calibratedFloors.get(fingerprint);
}

/**
 * THE INSTRUMENT MEASURES ITSELF. Embed the shipped probes AND anchors ONCE (one call, role
 * `query`, exactly like a task), take the probes' highest similarity against any entry of any plane
 * as the NOISE CEILING and the anchors' lowest similarity against the entry each is supposed to mean
 * as the SIGNAL FLOOR, and put the admission floor at the midpoint — never below
 * `KNOW_HOW_VECTOR_FLOOR`.
 *
 * MEASURED on the real provider (`provider:gemini:gemini-embedding-2:768`): noise ceiling 0.626,
 * signal floor 0.745, so the floor is 0.686; the paraphrase that motivated the lane scores 0.763 and
 * rides, and every unrelated ask stays out (they are the probes).
 *
 * MEASURED on the deterministic double in `checks-know-how-selection.ts`: the probe ceiling reaches
 * 0.154 against the anchor floor's 0.085 — the crude instrument does NOT separate, so the lane
 * refuses with `uncalibrated` and the group asserts that refusal by name. (The earlier doc here
 * claimed the double's ceiling sat far below 0.10 and the floor stayed the constant; that was
 * measurably false, and a fixed `+0.05` margin put the floor above the very paraphrase the lane
 * exists for. Both are corrected rather than softened.)
 *
 * A calibration that cannot embed returns `undefined` for THIS call and retries next time; a
 * calibration that measured non-separation returns `undefined` and is memoized, because asking the
 * same instrument the same question again cannot change its answer.
 */
async function calibrateFloor(opts: {
  entries: KnowHowEntry[];
  provider: EmbeddingProvider;
  fingerprint: string;
  counters: KnowHowVectorCounters;
}): Promise<CalibratedFloor | undefined> {
  const memo = calibratedFloors.get(opts.fingerprint);
  if (memo) return memo;
  // A MEASURED refusal is memoized too (see `uncalibratableFingerprints`): the instrument will not
  // start separating because a second decision asked it the same question.
  if (uncalibratableFingerprints.has(opts.fingerprint)) return undefined;
  const texts = [
    ...KNOW_HOW_VECTOR_CALIBRATION_PROBES,
    ...KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.map((anchor) => anchor.task),
  ];
  let calibrationVectors: number[][];
  try {
    opts.counters.queryCalls += 1;
    opts.counters.queryTexts += texts.length;
    calibrationVectors = await opts.provider.embed(texts, "B0", "query");
  } catch {
    return undefined;
  }
  /** The best similarity a vector reaches against ANY entry of ANY plane. */
  const bestAgainstAnyEntry = (vector: number[]): number => {
    let best = 0;
    for (const plane of KNOW_HOW_VECTOR_PLANES) {
      for (const entry of opts.entries) {
        const text = knowHowPlaneText(entry, plane);
        if (!text) continue;
        const cached = entryVectors.get(
          `${opts.fingerprint}|${entry.id}|${plane}|${contentHash(text)}`,
        );
        if (!cached) continue;
        const similarity = Math.max(0, cosineSimilarity(vector, cached));
        if (similarity > best) best = similarity;
      }
    }
    return best;
  };
  /** The best similarity a vector reaches against ONE named entry (any plane). */
  const bestAgainstEntry = (vector: number[], entryId: string): number => {
    let best = 0;
    for (const plane of KNOW_HOW_VECTOR_PLANES) {
      const entry = opts.entries.find((candidate) => candidate.id === entryId);
      if (!entry) continue;
      const text = knowHowPlaneText(entry, plane);
      if (!text) continue;
      const cached = entryVectors.get(
        `${opts.fingerprint}|${entry.id}|${plane}|${contentHash(text)}`,
      );
      if (!cached) continue;
      const similarity = Math.max(0, cosineSimilarity(vector, cached));
      if (similarity > best) best = similarity;
    }
    return best;
  };

  let ceiling = 0;
  let probes = 0;
  for (let index = 0; index < KNOW_HOW_VECTOR_CALIBRATION_PROBES.length; index += 1) {
    const vector = calibrationVectors[index];
    if (!vector?.length) continue;
    probes += 1;
    const best = bestAgainstAnyEntry(vector);
    if (best > ceiling) ceiling = best;
  }
  let signalFloor = Number.POSITIVE_INFINITY;
  let anchors = 0;
  for (let index = 0; index < KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.length; index += 1) {
    const anchor = KNOW_HOW_VECTOR_CALIBRATION_ANCHORS[index];
    const vector = calibrationVectors[KNOW_HOW_VECTOR_CALIBRATION_PROBES.length + index];
    if (!vector?.length) continue;
    const best = bestAgainstEntry(vector, anchor.expect);
    if (best <= 0) continue;
    anchors += 1;
    if (best < signalFloor) signalFloor = best;
  }
  if (!probes || !anchors || !Number.isFinite(signalFloor)) return undefined;
  /**
   * THE MEASURED SEPARATOR, and the refusal when there is none: an instrument that cannot put a
   * sentence it should know above the noise of sentences it should not is not usable for admission.
   * No constant margin is added — see `KNOW_HOW_VECTOR_CALIBRATION_ANCHORS` for the measurement that
   * removed it (a fixed +0.05 put the floor above the paraphrase on the deterministic double).
   */
  if (signalFloor <= ceiling) {
    uncalibratableFingerprints.add(opts.fingerprint);
    return undefined;
  }
  const floor = Math.max(KNOW_HOW_VECTOR_FLOOR, ceiling + (signalFloor - ceiling) / 2);
  const calibrated: CalibratedFloor = {
    floor,
    probeCeiling: ceiling,
    anchorFloor: signalFloor,
    probes,
    anchors,
    fingerprint: opts.fingerprint,
  };
  calibratedFloors.set(opts.fingerprint, calibrated);
  return calibrated;
}

function applySimilarity(
  byId: Map<string, KnowHowEntryVectorScore>,
  id: string,
  plane: VectorPlane,
  vector: number[],
  queryVector: number[] | undefined,
): void {
  const row = byId.get(id);
  if (!row || !queryVector) return;
  const similarity = Math.max(0, cosineSimilarity(queryVector, vector));
  row.bandScores[plane] = similarity;
  if (similarity > row.bestSimilarity) {
    row.bestSimilarity = similarity;
    row.bestBand = plane;
  }
}

/** The per-decision counters the receipt reports, and the check group asserts. */
export interface KnowHowVectorCounters {
  queryCalls: number;
  queryTexts: number;
  documentCalls: number;
  documentTexts: number;
  vectorsEmbedded: number;
  vectorsReused: number;
}

function emptyCounters(): KnowHowVectorCounters {
  return { queryCalls: 0, queryTexts: 0, documentCalls: 0, documentTexts: 0, vectorsEmbedded: 0, vectorsReused: 0 };
}

/**
 * THE LADDER. Same inputs as `routeKnowHow`, one added lane, same result shape.
 *
 * The lexical lane is the EXISTING router, called unchanged, so every bound, every skip reason and
 * the whole exclusion receipt keep the meaning they had. The vector lane can only reorder what the
 * two lanes together found; the composition below applies the pack's caps exactly once, after the
 * fusion.
 */
export async function routeKnowHowSelection(
  opts: RouteKnowHowSelectionOptions,
): Promise<KnowHowSelectionResult> {
  const env = opts.env ?? process.env;
  const maxEntries = Math.max(
    0,
    Math.min(MAX_TOP_LAYER_ENTRIES, Math.floor(Number(opts.maxEntries ?? MAX_TOP_LAYER_ENTRIES))),
  );
  const maxChars = Math.max(0, Math.floor(Number(opts.maxChars ?? MAX_TOP_LAYER_CHARS)));
  const counters = emptyCounters();
  const queryVectors = new Map<VectorPlane, number[]>();

  // THE SWITCH for the VECTOR LANE. In the body, on every call. It forces the lexical lane and the
  // receipt names it; the pre-existing `CLASP_REVERT_KNOW_HOW_ROUTER` switch still empties the
  // whole top layer at the lexical router, and this ladder inherits that because it calls it.
  const vectorsReverted = String(env[KNOW_HOW_VECTORS_REVERT_ENV] || "").trim() === "1";

  const lexical = routeKnowHow(opts);
  const entries = opts.entries ?? listKnowHowEntries({ projectRoot: opts.projectRoot });
  const lexicalRank = lexical.matched.slice();
  // Entries the lexical lane qualified but the cap left out, in the router's own order.
  const lexicalQualified = [
    ...lexical.matched,
    ...lexical.receipt.excluded.filter((row) => row.reason === "over_entry_cap").map((row) => row.id),
  ];

  const queryText = vectorQueryText(opts.task);
  const queryWords = queryText ? queryText.split(" ").filter(Boolean) : [];

  /**
   * Ranking by the vector lane needs BOTH a lane that can run and a task with words in it. The
   * decision is made without embedding anything, which is what makes the "no words" path free.
   */
  const resolution =
    vectorsReverted || opts.vectorProvider ? undefined : resolveWithProvider();
  const provider = vectorsReverted ? undefined : opts.vectorProvider ?? resolution?.provider;
  const providerHealthy = !!provider && provider.healthy === true;

  const laneSkipped = (): KnowHowVectorFallbackReason | undefined => {
    if (vectorsReverted) return "reverted-by-switch";
    if (queryWords.length < KNOW_HOW_VECTOR_MIN_TASK_TOKENS) return "task-has-no-words";
    if (!provider) return "no-provider";
    if (!providerHealthy) return "provider-unhealthy";
    return undefined;
  };
  let fallback = laneSkipped();

  let bandScores: KnowHowEntryVectorScore[] = [];
  let fingerprint = provider?.id || "";
  let laneError: string | undefined;
  let calibrated: CalibratedFloor | undefined;
  if (!fallback && provider && queryWords.length) {
    try {
      fingerprint = provider.fingerprint ? await provider.fingerprint() : provider.id;
      // ORDER MATTERS: entry vectors first (one call per plane, cached for the process), then the
      // instrument's own calibration against them, then the task.
      await warmEntryVectors({ entries, provider, fingerprint, counters });
      calibrated = await calibrateFloor({ entries, provider, fingerprint, counters });
      if (!calibrated) {
        fallback = "uncalibrated";
      } else {
        /**
         * ONE QUERY EMBED, REUSED FOR EVERY PLANE.
         *
         * The plane does not change the vector: `managed-embedding.ts` passes only `role` to the
         * Gemini path and only a `user` metadata label to OpenAI's. Embedding the same text five
         * times — once per plane — was five identical network calls per routing decision
         * (MEASURED by the pack's own owner: `5 query embeds`), and the band a match lands on is a
         * property of the ENTRY's per-plane vectors, which are embedded separately on purpose.
         */
        counters.queryCalls += 1;
        counters.queryTexts += 1;
        const [vector] = await provider.embed([queryText], "B0", "query");
        for (const plane of KNOW_HOW_VECTOR_PLANES) {
          if (vector?.length) queryVectors.set(plane, vector);
        }
        const scored = await scoreEntriesPerBand({
          entries,
          provider,
          fingerprint,
          counters,
          queryVectorFor: (plane: VectorPlane) => queryVectors.get(plane),
          floor: calibrated.floor,
        });
        bandScores = scored.scores;
      }
    } catch (error) {
      // LOUD degradation: the lane did not run, the reason travels, and the lexical result stands.
      laneError = error instanceof Error ? error.message : String(error);
      fallback = "provider-error";
      bandScores = [];
    }
  }

  const laneRan = !fallback;
  const taskIndex = indexKnowHowText(opts.task);

  // Rank list 1: the vector lane. Only entries that cleared the floor, best similarity first.
  const vectorRanked = bandScores
    .filter((row) => row.clearedFloor)
    .sort((left, right) => right.bestSimilarity - left.bestSimilarity || (left.id < right.id ? -1 : 1));
  const vectorRank = vectorRanked.map((row) => row.id);

  // Rank list 2: the lexical lane, as the router ordered it, plus what its cap left out.
  const lexicalOut = lexicalQualified.filter((id) => !lexicalRank.includes(id));
  const lexicalFusedRank = [...lexicalRank, ...lexicalOut];

  // RANK FUSION (RRF). Neither lane can dominate by scale; a lane that did not see an entry
  // contributes the penalty term instead of a zero, so a single-lane hit still rides.
  const fused = new Map<string, { id: string; rrf: number; vectorRank?: number; lexicalRank?: number }>();
  vectorRank.forEach((id, index) => {
    fused.set(id, { id, rrf: 1 / (RRF_K + index + 1), vectorRank: index + 1 });
  });
  lexicalFusedRank.forEach((id, index) => {
    const row = fused.get(id) || { id, rrf: 0 };
    row.rrf += 1 / (RRF_K + index + 1);
    row.lexicalRank = index + 1;
    fused.set(id, row);
  });

  const ordered = [...fused.values()].sort(
    (left, right) => right.rrf - left.rrf || (left.id < right.id ? -1 : 1),
  );

  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const scoreById = new Map(bandScores.map((row) => [row.id, row]));
  const excluded: Array<{ id: string; reason: KnowHowSkipReason; detail?: string }> = [
    ...lexical.receipt.excluded.map((row) => ({ ...row })),
  ];
  const excludedIds = new Set(excluded.map((row) => row.id));

  const lines: string[] = [];
  const matched: string[] = [];
  const overCap: Array<{ id: string; reason: KnowHowSkipReason }> = [];
  let chars = 0;
  const capNote = `- ${Math.max(0, ordered.length - maxEntries)} more matched and were left out (top layer is capped at ${maxEntries}); knowhow_open <id> expands any entry by id.`;
  const charBudget = () => (overCap.length ? Math.min(maxChars, MAX_TOP_LAYER_CHARS_WITH_NOTE) : maxChars);

  for (const row of ordered) {
    const entry = entryById.get(row.id);
    if (!entry) continue;
    // THE ENTRY'S OWN NON-TRIGGERS WIN IN BOTH LANES. A vector similarity is not a licence to
    // override the "not when" the pack declared for itself.
    const vetoes = probeExclusions(entry, taskIndex);
    const hardVeto = vetoes.includes("__hard__");
    if (hardVeto) {
      if (!excludedIds.has(entry.id)) {
        excluded.push({
          id: entry.id,
          reason: "vetoed_by_non_trigger",
          detail: `vector lane: non-trigger: ${vetoes.filter((item) => item !== "__hard__").join(", ")}`,
        });
        excludedIds.add(entry.id);
      }
      continue;
    }
    if (matched.length >= maxEntries) {
      overCap.push({ id: entry.id, reason: "over_entry_cap" });
      continue;
    }
    const line = `- ${entry.id} — ${entry.notch}`;
    if (chars + line.length + 1 > charBudget()) {
      overCap.push({ id: entry.id, reason: "over_char_cap" });
      continue;
    }
    lines.push(line);
    matched.push(entry.id);
    chars += line.length + 1;
  }

  // The losers, named. A candidate the vector lane scored but the fusion/cap did not serve is
  // reported with the lane's own number rather than dropped silently.
  for (const row of ordered) {
    if (matched.includes(row.id) || excludedIds.has(row.id)) continue;
    if (overCap.some((item) => item.id === row.id)) continue;
    const score = scoreById.get(row.id);
    const bands = score
      ? Object.entries(score.bandScores)
          .filter(([, value]) => Number(value) > 0)
          .map(([band, value]) => `${band} ${Number(value).toFixed(3)}`)
          .join(", ")
      : "";
    excluded.push({
      id: row.id,
      reason: "below_threshold",
      detail: laneRan
        ? `fused rank ${row.rrf.toFixed(5)} below the served cut at the ${maxEntries}-entry cap${bands ? `; per-band similarity ${bands}` : ""}`
        : `fused rank ${row.rrf.toFixed(5)} below the served cut at the ${maxEntries}-entry cap`,
    });
    excludedIds.add(row.id);
  }

  for (const row of overCap) {
    excluded.push({ id: row.id, reason: row.reason });
    excludedIds.add(row.id);
  }

  if (overCap.length) {
    const remaining = Math.max(0, ordered.length - matched.length);
    const finalNote = `- ${remaining} more matched and were left out (top layer is capped at ${maxEntries}); knowhow_open <id> expands any entry by id.`;
    if (chars + finalNote.length + 1 <= maxChars) {
      lines.push(finalNote);
      chars += finalNote.length + 1;
    }
  }

  const vectorReceipt: KnowHowVectorSelectionReceipt = {
    lane: laneRan ? "per-band-vectors" : "lexical-fallback",
    providerId: provider?.id ?? "(none resolved)",
    fingerprint,
    planes: [...KNOW_HOW_VECTOR_PLANES],
    queryCalls: counters.queryCalls,
    queryTexts: counters.queryTexts,
    documentCalls: counters.documentCalls,
    documentTexts: counters.documentTexts,
    vectorsEmbedded: counters.vectorsEmbedded,
    vectorsReused: counters.vectorsReused,
    ...(laneRan ? {} : { fallbackReason: fallback }),
    ...(laneError ? { laneError, laneErrorKind: KNOW_HOW_VECTOR_LANE_ERROR_KIND } : {}),
    ...(resolution
      ? {
          providerResolveMs: resolution.resolveMs,
          providerResolveCached: resolution.cached,
        }
      : {}),
    vectorFloor: calibrated?.floor ?? KNOW_HOW_VECTOR_FLOOR,
    ...(calibrated
      ? {
          floorBasis: {
            probeCeiling: calibrated.probeCeiling,
            anchorFloor: calibrated.anchorFloor,
            probes: calibrated.probes,
            anchors: calibrated.anchors,
            fingerprint: calibrated.fingerprint,
          },
        }
      : {}),
    entryBands: bandScores.map((row) => ({
      id: row.id,
      bestBand: row.bestBand,
      bestSimilarity: row.bestSimilarity,
      clearedFloor: row.clearedFloor,
    })),
    fusion: "rrf-band-vectors-lexical",
    rrfK: RRF_K,
    vectorRank,
    lexicalRank: lexicalFusedRank,
    vectorsCompared: counters.documentTexts + counters.vectorsReused,
    queryChars: queryText.length,
  };

  const taskTerms = lexical.receipt.taskTerms;
  const workingSetTerms = lexical.receipt.workingSetTerms;

  let reason: string;
  if (!matched.length) {
    const fired = lexical.receipt.taskTerms;
    const vetoed = excluded.filter((row) => row.reason === "vetoed_by_non_trigger");
    reason =
      `no know-how entry matched this task: ${fired.length ? `${fired.length} trigger term(s) occurred (${fired.slice(0, 12).join(", ")})` : "no declared trigger term occurred"}` +
      `; of ${entries.length} loaded entr${entries.length === 1 ? "y" : "ies"}, ${summarize(excluded) || "none were evaluated"}` +
      (vetoed.length
        ? ` — ${vetoed
            .map((row) => `${row.id} was excluded by its own non-trigger${row.detail ? ` (${row.detail.replace(/^.*non-trigger: /, "")})` : ""}`)
            .join("; ")}`
        : "") +
      `; ${laneSummary(vectorReceipt, laneRan, fallback)}` +
      ". The top layer stays out of the prompt rather than carrying a block with nothing in it.";
  } else {
    reason = `matched ${matched.length} of ${entries.length} loaded entry(ies) on ${taskTerms.slice(0, 12).join(", ") || "(no lexical term)"}`;
    if (workingSetTerms.length) reason += ` (plus working-set evidence: ${workingSetTerms.join(", ")})`;
    const fromVector = matched.filter((id) => !lexicalRank.includes(id));
    if (fromVector.length) reason += `; ${fromVector.length} reached the top layer only through the per-band vector lane (${fromVector.join(", ")})`;
    if (laneRan) {
      const top = matched
        .map((id) => {
          const score = scoreById.get(id);
          return score ? `${id} ${score.bestBand} ${score.bestSimilarity.toFixed(3)}` : "";
        })
        .filter(Boolean);
      if (top.length) reason += `; per-band similarity ${top.join(", ")}`;
    }
    const overEntry = overCap.filter((row) => row.reason === "over_entry_cap").length;
    const overChar = overCap.filter((row) => row.reason === "over_char_cap").length;
    if (overCap.length) reason += `; ${overCap.length} more matched but were left out by the cap (${overEntry} over_entry_cap, ${overChar} over_char_cap)`;
    const lexicalExcluded = excluded.filter((row) => row.reason !== "over_entry_cap" && row.reason !== "over_char_cap");
    if (lexicalExcluded.length) reason += `; ${summarize(lexicalExcluded)}`;
    reason += `; ${laneSummary(vectorReceipt, laneRan, fallback)}`;
  }

  const text = lines.join("\n");
  return {
    lines,
    matched,
    reason,
    chars: text.length,
    tokens: estimateTokens(text),
    receipt: {
      score: lexical.receipt.score,
      matched: matched.slice(),
      taskTerms,
      workingSetTerms,
      vetoes: lexical.receipt.vetoes,
      excluded,
      vector: vectorReceipt,
    },
  };
}

function summarize(rows: Array<{ reason: KnowHowSkipReason }>): string {
  const counts = new Map<KnowHowSkipReason, number>();
  for (const row of rows) counts.set(row.reason, (counts.get(row.reason) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([reason, count]) => `${count} ${reason}`)
    .join(", ");
}

/** One clause of honesty, in the `describeSemanticCoverage` style: the lane state and its numbers. */
function laneSummary(
  receipt: KnowHowVectorSelectionReceipt,
  laneRan: boolean,
  fallback?: KnowHowVectorFallbackReason,
): string {
  if (!laneRan) {
    return `vector lane did NOT run (${fallback}${receipt.laneError ? `: ${receipt.laneError}` : ""}); lexical lane only — ${receipt.providerId}`;
  }
  const bands = receipt.entryBands
    .slice()
    .sort((a, b) => b.bestSimilarity - a.bestSimilarity)
    .slice(0, 4)
    .map((row) => `${row.id.split(".").pop()} ${row.bestBand} ${row.bestSimilarity.toFixed(3)}`);
  return (
    `vector lane ran on ${receipt.providerId} (${receipt.planes.join("/")}; floor ${receipt.vectorFloor})` +
    `; ${receipt.queryCalls} query embed(s), ${receipt.documentCalls} entry embed call(s) for ${receipt.documentTexts} text(s), ${receipt.vectorsReused} vector(s) reused` +
    (bands.length ? `; top per-band similarity ${bands.join(", ")}` : "")
  );
}

/** Closed-set guard so a consumer can assert the lane vocabulary it renders. */
export function isKnowHowVectorLaneState(value: string): value is KnowHowVectorLaneState {
  return value === "per-band-vectors" || value === "lexical-fallback";
}

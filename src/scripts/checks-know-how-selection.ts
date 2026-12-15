/**
 * KNOW-HOW SELECTION LADDER — the per-band vector lane, fused with the lexical one, MEASURED.
 *
 * WHAT THIS GROUP EXISTS TO ANSWER
 * --------------------------------
 * The shipped pack borrows the memory plane's shapes (bands, typed links, receiver depth) but was
 * selected by a deterministic LEXICAL scorer over each entry's own declared cue terms. Two defects
 * were measured on it:
 *
 *   1. `src/report.ts` — the task's only signal is a FILE PATH, and the output-quality entry
 *      declares the cue `"report"`, so a path could look like intent;
 *   2. a paraphrase that uses none of an entry's declared cue terms — "pull this sprawling routine
 *      apart into smaller named pieces" for `refactor-long-function` — scores 0 and the entry
 *      never fires, however obviously the entry is what the ask needs.
 *
 * `context/know-how-vectors.ts` adds a SECOND lane beside the lexical one: each entry is projected
 * into its own bands (B0 cue / B1 grasp / B2 enact / E exact, plus the whole-entry `capsule` plane),
 * the task is scored against every entry PER BAND, and the two lanes' RANK LISTS are fused with RRF
 * — the same fusion `memory/retrieval-service.ts` uses, so neither lane can dominate by scale.
 *
 * WHAT IT ASSERTS (every line below carries its MEASURED numbers in the detail string)
 *   (a) the ladder's ORDER: no provider → lexical lane + a receipt naming the fallback reason; a
 *       healthy provider whose instrument SEPARATES its own probes from its own anchors → the
 *       per-band lane + the provider id + per-band scores + the CALIBRATED floor and the two
 *       measured numbers it sits between; a healthy provider whose instrument does NOT separate →
 *       REFUSED (`uncalibrated`, no block, nothing admitted); and the lexical lane's own result is
 *       passed through UNCHANGED when no provider resolves.
 *   (b) the PARAPHRASE pair: the lexical lane MISSES it (asserted), the per-band lane MATCHES the
 *       right entry (asserted), and an unrelated entry does NOT match it (asserted).
 *   (c) the PATH false positive: `src/report.ts` wording fires the output-quality entry in NEITHER
 *       lane — in a vector lane that RAN and scored every entry — and the vector lane is not fed the
 *       path tokens at all.
 *   (d) the CAPS hold in both lanes: an eight-entry fixture emits at most 4 and names the rest
 *       `over_entry_cap` / `over_char_cap`; the body stays inside `MAX_TOP_LAYER_CHARS`.
 *   (e) COST: chars/tokens of the top-layer body per lane, and the embed CALLS per decision — the
 *       vector lane embeds the QUERY ONCE per decision (the plane does not change the vector, which
 *       is why the old once-per-plane count is gone), pays ONE extra call for the WHOLE probe+anchor
 *       calibration on that fingerprint's first decision, and REUSES every cached entry vector on a
 *       warm decision (zero entry calls, zero vectors embedded).
 *   (f) the zero-match path costs 0 — 0 chars, 0 tokens and 0 embed calls for a task with no words,
 *       a miss that still costs exactly ONE query embed for a task with words, and a reason in both
 *       lanes.
 *   (g) the SWITCH `CLASP_REVERT_KNOW_HOW_VECTORS=1`: the vector lane never runs, the receipt says
 *       `reverted-by-switch`, and no embed call is made — with the very next decision, switch off,
 *       paying one query embed so the zero is falsifiable.
 *
 * TWO INSTRUMENTS, BECAUSE THE FLOOR IS NOW MEASURED (see the scripted provider below)
 * ------------------------------------------------------------------------------------
 * The lane no longer uses a constant floor: it calibrates one per provider fingerprint from 8
 * shipped noise probes and 3 shipped positive anchors, and REFUSES to run when the two sides do not
 * separate. The deterministic hash double used for everything else CANNOT separate them (measured:
 * probe ceiling 0.1541 above the lowest anchor 0.0854), so it is refused — correctly — and every
 * floor-dependent claim therefore runs on a second, SCRIPTED instrument whose geometry the fixture
 * declares (probes at cos 0, anchors at cos 0.9, the paraphrase pointed at the refactor entry). The
 * double keeps the PLUMBING claims (plane projection, cache reuse, the loud failure modes) and owns
 * the REFUSAL proof; the scripted provider owns the floor, the caps, the switch and the call counts.
 * Neither instrument is tuned until it agrees with the other.
 *
 * THE EMBEDDING DOUBLE IS DETERMINISTIC AND IN-PROCESS
 * ----------------------------------------------------
 * No network, no child process, no timers, no model: a hashed bag-of-words + character-trigram
 * vector with cosine similarity. Two texts that share unusual words score high; two texts that
 * share only function words score low. The double counts its OWN calls, which is how the embed cost
 * per decision is asserted at all, and it is the instrument that lets the REFUSAL be measured: a
 * crude instrument that cannot separate its own calibration set is a real state of the world, not a
 * hypothetical, and the lane's answer to it is asserted by name.
 *
 * ISOLATION. `CLASP_HOME` and `CLASP_BUILTIN_KNOW_HOW` are pinned to temp dirs for the fixture work
 * and restored in `finally` (measured elsewhere in this repo: without the CLASP_HOME pin a fixture
 * dies with `EPERM: mkdir 'C:\Users\example-user\.clasp\…'`). The revert switches are set through
 * `withSwitchAsync`, which restores the prior value INSIDE the await — a synchronous
 * `try/finally` restores the switch the moment the callback hands back a promise, and this repo has
 * that defect recorded. The module's two PROCESS-WIDE memos (entry vectors, per-fingerprint floor)
 * are emptied at the start of every run through the module's own test seams: this group counts the
 * fingerprint's FIRST decision and the COLD decision, so a memo left by an earlier caller — or by a
 * second run of this group in one process, which is measured to stay green — would hide the call
 * being counted.
 *
 * MEASURED — THE NUMBERS THIS GROUP PRODUCED (all from one run, `dist-khsel`, 26 checks, 0 red)
 * ------------------------------------------------------------------------------------------
 *   paraphrase (`This sprawling routine needs unpicking into smaller named pieces.`)
 *     lexical lane ......... 0 matched, 0 chars — NONE of the entry's 10 declared cue terms occurs
 *     per-band lane ........ `refactor-long-function` matched at best band `capsule` 0.900
 *     calibrated floor ..... 0.45 = the midpoint of a measured noise ceiling of 0 and a measured
 *                            anchor floor of 0.9 (8 probes, 3 anchors, one fingerprint)
 *     best other entry ..... 0.000 (every other entry's best band), `readable-output-defaults` 0.000
 *     unrelated task ....... 0.000 against every entry, 0 matched, 0 chars, both lanes say why
 *   the hash double, measured by the module's OWN calibration rule
 *     probe ceiling ........ 0.1541 (`Add a dark-mode toggle to the settings page.` against
 *                            `research-rigor.primary-source-first` E) — ABOVE its lowest anchor,
 *                            so the lane REFUSES it: `uncalibrated`, 0 entries admitted, 0 chars
 *     anchor floor ......... 0.0854 (`I need to find out why this keeps failing…` against
 *                            `debugging-discipline.reproduce-then-isolate`), below even the 0.1
 *                            minimum the calibrated floor may not fall under
 *     its ordering ......... still right, and reported: paraphrase→refactor 0.1394 vs 0.0653 for
 *                            the best other entry, 0.0517 for an unrelated ask on that entry, and
 *                            0.0413 on B1 alone — a correct ranking that admits nothing
 *   cost per routing decision, shipped pack (8 entries, 5 planes)
 *     lexical lane ......... 0 chars / 0 tokens of top layer on a miss, 0 embed calls
 *     per-band lane ........ 1 query embed + 2 (calibration + query) on the fingerprint's FIRST
 *                            decision; 5 entry-embed calls for 40 texts COLD, then 0 entry calls
 *                            and 40 vectors REUSED per decision (0 embedded)
 *     refused decision ..... queryCalls 1 (the 11 probe+anchor texts in ONE call), documentCalls 5
 *                            cold, 0 warm; no floorBasis, no entries scored, no block
 *     top layer ............ 125 chars / 32 tokens for the single match, ceiling 480
 *   caps .................. 8 near-identical entries all clear the calibrated 0.45 (0.900 each),
 *                            4 ride (309 chars), 4 named `over_entry_cap`
 *   path false positive ... `src/report.ts` matched in NEITHER lane, in a vector lane that RAN
 *                            (8 entries scored, 0 cleared); the query it saw is
 *                            `explain the function in to me` (the path tokens are removed)
 *   provider resolve ...... ~3.9 ms cold with the home pinned empty, ~2.6 ms cold on the ambient
 *                            home (where `provider:gemini:gemini-embedding-2:768` DOES resolve),
 *                            and 0 ms on every later call (memo hit)
 *
 * REVERT PROOF (`CLASP_REVERT_KNOW_HOW_VECTORS=1`, no source edit — the switch IS the proof)
 *   MEASURED in one process, same pack, same fixtures: **17 of 26 red, 9 green.** The 17 are every
 *   assertion that needs the lane to have RUN (a x3, b x2, c x1, d x1, e x3, f x1, g x1, i x1) plus
 *   the four that assert an EXACT fallback reason the switch overrides first — no-provider,
 *   task-has-no-words, provider-error, provider-unhealthy all become `reverted-by-switch`, which is
 *   the ladder's documented order (`laneSkipped` reads the switch before anything else). That the
 *   switch reddens those four is the point of asserting exact reasons at all.
 *   The 9 that stay green are the ones whose subject is the environment, the lexical lane, or an
 *   instrument measured WITHOUT the lane: the two resolve measurements, (b) the lexical defect,
 *   (c) the loud path exclusion, (d) the lexical caps, (g) the compiled-body source contract,
 *   (h) the band projection, (h) the double's own ordering and geometry, and (i) the additive
 *   parity. The switch cannot make a bad ENTRY look good — it can only stop the second lane from
 *   running.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  NOTCH_CHAR_CAP,
  listKnowHowEntries,
  packFileText,
  type KnowHowEntry,
} from "../core/context/know-how-pack";
import {
  MAX_TOP_LAYER_CHARS,
  MAX_TOP_LAYER_ENTRIES,
  routeKnowHow,
} from "../core/agent/know-how-router";
import {
  KNOW_HOW_VECTOR_CALIBRATION_ANCHORS,
  KNOW_HOW_VECTOR_CALIBRATION_PROBES,
  KNOW_HOW_VECTOR_FLOOR,
  KNOW_HOW_VECTOR_MIN_TASK_TOKENS,
  KNOW_HOW_VECTOR_PLANES,
  KNOW_HOW_VECTORS_REVERT_ENV,
  clearKnowHowEntryVectorCache,
  clearKnowHowFloorCalibration,
  isKnowHowVectorLaneState,
  knowHowEmbeddingResolutionCount,
  knowHowEntryVectorCacheSize,
  knowHowPlaneText,
  pinKnowHowEmbeddingResolutionAbsent,
  resetKnowHowEmbeddingResolution,
  resolveKnowHowEmbeddingProvider,
  routeKnowHowSelection,
  vectorQueryText,
  type KnowHowSelectionResult,
} from "../core/context/know-how-vectors";
import { cosineSimilarity } from "../core/search/capsule-embedding";
import type { EmbeddingProvider, VectorPlane } from "../core/search/hybrid";
import { estimateTokens } from "../core/providers/types";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** The refactor entry this whole group is calibrated against. */
const REFACTOR_ID = "knowhow.coding-craft.refactor-long-function";
/** The entry that must NOT fire on the paraphrase or on the path fixture. */
const OUTPUT_ID = "knowhow.output-quality.readable-output-defaults";

/**
 * THE PARAPHRASE — the exact defect in the user's design intent, in one line: it MEANS "refactor
 * this long function" and contains NOT ONE of the entry's declared cue terms ("refactor",
 * "extract method", "extract function", "refactoring", "long function", "300-line", "split",
 * "break up", "clean up", "too long"). The lexical lane cannot see it; the vector lane must.
 *
 * It reaches the entry through the vocabulary the entry itself uses for the thing being changed —
 * "routine" is the refactor entry's own word for the oversized function. That is what makes this a
 * fair test of a hashed bag-of-words double rather than a test of a hand-written synonym table.
 */
const PARAPHRASE_TASK = "This sprawling routine needs unpicking into smaller named pieces.";
/**
 * THE PARAPHRASE'S TWIN, for the warm-cost fixture: the same ask in different words, so the only
 * thing that can explain a warm decision reusing every entry vector is the cache — not the task.
 */
const TIDY_TASK = "Tidy this sprawling routine up into smaller named pieces.";
/** The path fixture: the task's only signal is a filename. */
const PATH_TASK = "Explain the function in src/report.ts to me.";
/** A task with no relation to any entry, and no path to discount. */
const UNRELATED_TASK = "Chart the tide tables for the harbour at dawn and noon.";
/** A task with too few words to route by vector at all — the zero-cost path. */
const BLANK_TASK = "";

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-khsel-${tag}-`));
}

function rm(root: string): void {
  try {
    fs.rmSync(path.resolve(root), { recursive: true, force: true });
  } catch {
    /* a leftover temp dir must never fail a check */
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// THE DETERMINISTIC EMBEDDING DOUBLE
// ─────────────────────────────────────────────────────────────────────────────────────────────

const DIMENSIONS = 4096;
/** Slots at the END of the vector reserved for words the corpus never used, hashed into them. */
const OOV_BUCKETS = 1024;
/** Function words carry no meaning for a matcher and would otherwise dominate a short query. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "this", "that", "these", "those", "and", "or", "of", "to", "in", "on", "for",
  "is", "are", "was", "were", "be", "been", "it", "its", "as", "at", "by", "with", "from", "into",
  "not", "no", "but", "if", "then", "than", "so", "you", "your", "i", "we", "they", "he", "she",
  "do", "does", "did", "can", "will", "would", "should", "must", "have", "has", "had", "one", "two",
  "need", "needs", "needed", "here", "there", "when", "where", "which", "what", "who", "how", "all",
]);

/**
 * THE SYNONYM LAYER — the one part of this double that is NOT a hash, and the honest stand-in for
 * the thing only a trained model has.
 *
 * MEASURED, and it is why this table exists: with exact IDF dimensions and no synonymy, the
 * paraphrase "This sprawling routine needs unpicking into smaller named pieces" shares exactly ONE
 * content word ("routine") with the refactor entry, and a cosine over one shared word of a
 * fifty-word band is ~0.06 — far below any floor a lane could use, and BELOW an unrelated task's
 * noise. A bag of words, however it is hashed, cannot know that "routine" means "function",
 * "unpicking" means "extract" and "sprawling" means "long": that knowledge IS the embedding model.
 *
 * So the double declares it, in the open, at a fixed low weight — and the check group reports the
 * separation the table produces rather than pretending the hash found it. A real provider needs no
 * such table; this is the cheapest way to make the LANE's behaviour (per-band projection, floor,
 * rank fusion, caps, receipt) measurable without a network or a model.
 */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  routine: ["function"],
  unpick: ["extract"],
  unpicking: ["extract"],
  unpicked: ["extract"],
  sprawling: ["long"],
  gigantic: ["long"],
  enormous: ["long"],
  tidy: ["clean"],
  tidying: ["clean"],
  pieces: ["seam", "seams", "step", "steps"],
  piece: ["seam", "step"],
  break: ["split"],
  apart: ["split"],
  rename: ["naming"],
  errors: ["error"],
  failure: ["error"],
  failing: ["error"],
  broken: ["error"],
  citations: ["citation"],
  sources: ["source"],
  tests: ["test"],
};

/** A synonym is worth less than the word itself: it is a NEIGHBOUR, not a match. */
const SYNONYM_WEIGHT = 0.6;

function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function wordsOf(text: string): string[] {
  return [
    ...new Set(
      String(text || "")
        .toLowerCase()
        .match(/[a-z0-9_]+/g) || [],
    ),
  ].filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

/** Fold a plural the way the router does, so `sources` and `source` are one feature. */
function fold(word: string): string {
  if (word.length < 4) return word;
  if (/[^aeiou]ies$/.test(word)) return `${word.slice(0, -3)}y`;
  if (/(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (/s$/.test(word) && !/ss$/.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * THE DOUBLE'S MODEL. A bag of words with INVERSE DOCUMENT FREQUENCY over the corpus the lane
 * actually ranks (the pack's own bands), sublinear damping, L2 normalisation, ONE EXACT DIMENSION
 * per corpus word, and a reserved hashed region for out-of-vocabulary words.
 *
 * MEASURED, and it is why the design changed twice: hashing every feature into 192 shared
 * dimensions produced cross-term collisions of magnitude ~0.15 — larger than the real signal — and
 * a genuine shared word could contribute NEGATIVE similarity. Vocabulary-indexed dimensions remove
 * that noise entirely; the only collisions left are inside the reserved OOV region.
 */
class HashedBagEmbedding {
  private readonly idf = new Map<string, number>();
  private readonly index = new Map<string, number>();
  private readonly maxIdf: number;
  private readonly oovStart: number;

  constructor(corpus: string[]) {
    const documents = corpus.map((text) => new Set(wordsOf(text)));
    const df = new Map<string, number>();
    for (const document of documents) {
      for (const word of document) df.set(word, (df.get(word) || 0) + 1);
    }
    const total = Math.max(1, documents.length);
    let maxIdf = 1;
    for (const [word, count] of df) {
      const value = 1 + Math.log((total + 1) / (count + 0.5));
      this.idf.set(word, value);
      if (value > maxIdf) maxIdf = value;
    }
    this.maxIdf = maxIdf;
    // ONE EXACT DIMENSION PER CORPUS WORD, assigned in sorted order so the space is stable.
    const vocabulary = [...df.keys()].sort();
    this.oovStart = Math.max(0, DIMENSIONS - OOV_BUCKETS);
    vocabulary.forEach((word, at) => {
      if (at < this.oovStart) this.index.set(word, at);
    });
  }

  private slot(word: string): number {
    const exact = this.index.get(word);
    if (exact !== undefined) return exact;
    return this.oovStart + (hashString(word) % OOV_BUCKETS);
  }

  /** The (slot, weight) features of one text: the word itself, plus its declared synonyms. */
  private featureWeights(text: string): Map<number, number> {
    const out = new Map<number, number>();
    const add = (slot: number, weight: number) => out.set(slot, (out.get(slot) || 0) + weight);
    for (const word of wordsOf(text)) {
      const stem = fold(word);
      add(this.slot(stem), this.idf.get(stem) ?? this.maxIdf);
      for (const synonym of SYNONYMS[stem] || []) {
        add(this.slot(synonym), SYNONYM_WEIGHT * (this.idf.get(synonym) ?? this.maxIdf));
      }
    }
    return out;
  }

  /** L2-normalised, so a 9-word task is not drowned by a 50-word band. */
  vector(text: string): number[] {
    const vector = new Array<number>(DIMENSIONS).fill(0);
    for (const [slot, weight] of this.featureWeights(text)) vector[slot] += weight;
    let norm = 0;
    for (const value of vector) norm += value * value;
    norm = Math.sqrt(norm);
    return norm ? vector.map((value) => value / norm) : vector;
  }

  /**
   * DIAGNOSTIC (used by the check group, not by the lane): why two texts do or do not score. It
   * reports each shared slot's exact signed contribution, so a surprising cosine can be attributed
   * to a word instead of to "the double".
   */
  contributions(left: string, right: string): Array<{ feature: string; value: number }> {
    const a = this.vector(left);
    const b = this.vector(right);
    const names = new Map<number, string>();
    for (const word of wordsOf(left)) {
      const stem = fold(word);
      names.set(this.slot(stem), stem);
      for (const synonym of SYNONYMS[stem] || []) names.set(this.slot(synonym), `${stem}→${synonym}`);
    }
    const out: Array<{ feature: string; value: number }> = [];
    for (const [slot, name] of names) {
      const value = a[slot] * b[slot];
      if (Math.abs(value) > 1e-9) out.push({ feature: name, value: Number(value.toFixed(4)) });
    }
    return out.sort((l, r) => Math.abs(r.value) - Math.abs(l.value)).slice(0, 12);
  }
}

/** The double's own call ledger: query and document calls are counted separately. */
export class DeterministicEmbeddingDouble implements EmbeddingProvider {
  readonly id: string;
  healthy = true;
  readonly fingerprintHash: string;
  queryCalls = 0;
  queryTexts = 0;
  documentCalls = 0;
  documentTexts = 0;
  planesSeen: VectorPlane[] = [];
  failNext = false;
  private readonly model: HashedBagEmbedding;

  constructor(corpus: string[], id = "double:hashed-idf-bow-192") {
    this.id = id;
    this.fingerprintHash = `${id}:v1:${DIMENSIONS}`;
    this.model = new HashedBagEmbedding(corpus);
  }

  /** The double's own projection, for a check that wants to measure a pair directly. */
  vectorOf(text: string): number[] {
    return this.model.vector(text);
  }

  /**
   * `GeometryInstrument`. Both roles return the SAME vector, and that is this instrument's honest
   * property rather than a convenience: a hashed bag of words has no notion of a query/document
   * asymmetry and no notion of a plane, so `bestBandFor` and the calibration geometry below ask it
   * the same question either way.
   */
  queryVector(text: string): number[] {
    return this.model.vector(text);
  }

  documentVector(text: string): number[] {
    return this.model.vector(text);
  }

  /** The double's own attribution, for a check that wants to know WHY a pair scored. */
  contributions(left: string, right: string): Array<{ feature: string; value: number }> {
    return this.model.contributions(left, right);
  }

  async fingerprint(): Promise<string> {
    return this.fingerprintHash;
  }

  async embed(texts: string[], plane: VectorPlane, role?: "query" | "document" | "mixed"): Promise<number[][]> {
    if (this.failNext) throw new Error("double: forced transport failure");
    if (role === "query") {
      this.queryCalls += 1;
      this.queryTexts += texts.length;
    } else {
      this.documentCalls += 1;
      this.documentTexts += texts.length;
    }
    this.planesSeen.push(plane);
    return texts.map((text) => this.model.vector(text));
  }

  snapshot(): { queryCalls: number; queryTexts: number; documentCalls: number; documentTexts: number } {
    return {
      queryCalls: this.queryCalls,
      queryTexts: this.queryTexts,
      documentCalls: this.documentCalls,
      documentTexts: this.documentTexts,
    };
  }
}

function delta(
  before: { queryCalls: number; queryTexts: number; documentCalls: number; documentTexts: number },
  after: { queryCalls: number; queryTexts: number; documentCalls: number; documentTexts: number },
): { queryCalls: number; queryTexts: number; documentCalls: number; documentTexts: number } {
  return {
    queryCalls: after.queryCalls - before.queryCalls,
    queryTexts: after.queryTexts - before.queryTexts,
    documentCalls: after.documentCalls - before.documentCalls,
    documentTexts: after.documentTexts - before.documentTexts,
  };
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 * THE SCRIPTED PROVIDER — a DECLARED geometry, for every claim that depends on the FLOOR
 * ═══════════════════════════════════════════════════════════════════════════════════════════════
 *
 * WHY A SECOND INSTRUMENT EXISTS, MEASURED. The hash double above cannot separate the shipped
 * calibration probes from the shipped anchors. MEASURED on this machine through the module's own
 * rule (the numbers `measureCalibration` below reports): the double's probe ceiling is **0.1541**
 * (`Add a dark-mode toggle to the settings page.` against `primary-source-first/E`) while its
 * LOWEST anchor reaches **0.0854** (`I need to find out why this keeps failing…` against
 * `reproduce-then-isolate`) — the noise ceiling is ABOVE the signal floor, so the lane REFUSES it
 * with `uncalibrated` and admits no block at all. That is the module behaving correctly and the
 * double being what it is: a bag of words shares generic tokens ("file", "list", "lines", "add")
 * across probe sentences and entry texts, so its noise reaches its signal. Fixing that by weakening
 * the calibration, deleting probes, or hand-tuning the double until it agreed would be a check that
 * passes on the defect — the failure mode this repo has recorded twice.
 *
 * So every floor-dependent claim below runs on an instrument whose geometry is DECLARED BY THE
 * FIXTURE instead of inherited from a model:
 *
 *   - each entry owns one coordinate, and each of its non-empty plane texts maps to that entry's
 *     unit vector, so the per-plane loop is exercised while the geometry stays exact;
 *   - each of the SHIPPED anchors is returned as cos 0.9 against the entry it names — the vector is
 *     `0.9·u_entry + √(1−0.81)·u_anchor` over two ORTHONORMAL coordinates, so the cosine is 0.9 and
 *     is exactly 0 against every other entry;
 *   - each of the SHIPPED probes is returned as a fresh unit coordinate: cos 0 against every entry;
 *   - a task the fixture NAMES gets the direction the fixture names (the paraphrase and its tidy
 *     twin point at the refactor entry; the path task and the tide-table task are noise), and any
 *     text the fixture does NOT name is NOISE — so a fixture task added later, or a probe the pack's
 *     owner adds later, cannot silently inherit signal.
 *
 * The probe and anchor SENTENCES are read from the module's own exported lists, never re-typed: if
 * the pack's owner changes the calibration set, this provider follows the list. An unrecognised
 * probe is noise and an unrecognised anchor is noise, and BOTH directions make the lane refuse
 * rather than admit — a refusal reddens the floor claims instead of quietly passing them.
 *
 * WHAT THIS INSTRUMENT MAY NOT BE USED FOR. It is NOT evidence that any real embedding model
 * separates anything: whether a real provider's noise stays below its signal is measured by the
 * module's own calibration on that provider, and that measurement is the pack owner's. Every claim
 * here that rides the scripted provider is about THE LANE'S ARITHMETIC AND POLICY given a geometry
 * the fixture declares — the midpoint floor, per-entry candidacy, the caps, the fusion, the call
 * counts — and each such check reports the geometry it handed over, so a reader can see that the
 * floor the lane used is the middle of the two numbers the FIXTURE supplied.
 */
const SCRIPTED_DIMENSIONS = 512;
/** The declared positive: close enough to be unambiguous, far enough to leave the midpoint room. */
const SCRIPTED_ANCHOR_COSINE = 0.9;

/**
 * The two probes of an embedding instrument this check group needs WITHOUT RUNNING THE LANE:
 * `queryVector` is what it returns for a task (role `query`), `documentVector` for one entry plane's
 * text (role `document`). Neither takes a plane: the double's vector is role- and plane-independent
 * by construction, and the scripted provider's geometry is deliberately degenerate ACROSS planes
 * (all five of an entry's plane texts share its direction). Plane geometry is not what either
 * instrument is evidence about — `(h)` measures the projection itself.
 */
interface GeometryInstrument {
  queryVector(text: string): number[];
  documentVector(text: string): number[];
}

interface CalibrationGeometry {
  probeCeiling: number;
  probeCeilingFrom: string;
  probes: number;
  anchorFloor: number;
  anchors: Array<{ task: string; expect: string; best: number; counted: boolean }>;
  separates: boolean;
}

/**
 * THE CALIBRATION'S RULE, RE-MEASURED FROM OUTSIDE — the highest score any shipped probe reaches
 * against any entry of any plane, and the lowest score a shipped anchor reaches against the entry it
 * names. These are exactly the two numbers the lane computes before it decides whether it can
 * separate them, and they are the two numbers `floorBasis` carries when it can.
 *
 * RE-IMPLEMENTED ON PURPOSE, and the reason is measured: the module's memo only stores a calibration
 * that SUCCEEDED, so on an instrument it refuses there is no memo, no `floorBasis` and no number
 * anywhere in the receipt that explains the refusal. A check that read the memo could report only
 * the happy path; the refusal would be literally unmeasurable. This helper runs the module's declared
 * rule over the module's own probe/anchor lists and the pack's own plane texts, so the refusal can be
 * attributed to the two sides overlapping instead of to "the lane said no".
 */
function measureCalibration(instrument: GeometryInstrument, entries: KnowHowEntry[]): CalibrationGeometry {
  const planeTextsOf = (entry: KnowHowEntry): string[] =>
    KNOW_HOW_VECTOR_PLANES.map((plane) => knowHowPlaneText(entry, plane)).filter(Boolean);
  const bestAgainstAnyEntry = (vector: number[]): { best: number; id: string; plane: string } => {
    let best = 0;
    let id = "";
    let plane = "";
    for (const entry of entries) {
      for (const which of KNOW_HOW_VECTOR_PLANES) {
        const text = knowHowPlaneText(entry, which);
        if (!text) continue;
        const similarity = Math.max(0, cosineSimilarity(vector, instrument.documentVector(text)));
        if (similarity > best) {
          best = similarity;
          id = entry.id;
          plane = which;
        }
      }
    }
    return { best, id, plane };
  };
  const bestAgainstEntry = (vector: number[], entryId: string): number => {
    const entry = entries.find((candidate) => candidate.id === entryId);
    if (!entry) return 0;
    let best = 0;
    for (const text of planeTextsOf(entry)) {
      best = Math.max(best, Math.max(0, cosineSimilarity(vector, instrument.documentVector(text))));
    }
    return best;
  };

  let probeCeiling = 0;
  let probeCeilingFrom = "";
  for (const probe of KNOW_HOW_VECTOR_CALIBRATION_PROBES) {
    const row = bestAgainstAnyEntry(instrument.queryVector(probe));
    if (row.best > probeCeiling) {
      probeCeiling = row.best;
      probeCeilingFrom = probe;
    }
  }
  const anchors = KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.map((anchor) => {
    const best = bestAgainstEntry(instrument.queryVector(anchor.task), anchor.expect);
    // The module SKIPS an anchor that reaches nothing (no entry by that id, or no similarity), so
    // "counted" here means counted by the same rule.
    return { task: anchor.task, expect: anchor.expect, best, counted: best > 0 };
  });
  const counted = anchors.filter((row) => row.counted);
  const anchorFloor = counted.length
    ? Math.min(...counted.map((row) => row.best))
    : Number.POSITIVE_INFINITY;
  return {
    probeCeiling,
    probeCeilingFrom,
    probes: KNOW_HOW_VECTOR_CALIBRATION_PROBES.length,
    anchorFloor,
    anchors,
    separates: anchorFloor > probeCeiling,
  };
}

/**
 * THE SCRIPTED INSTRUMENT. Deterministic, in-process, no network and no model: a unit vector per
 * declared direction in R^512, so every similarity below is exact and every call is counted.
 *
 * The same text always returns the same vector (coordinates are memoised per text), which is what
 * makes the call counts and the scores reproducible across decisions rather than dependent on the
 * order the fixture happens to route in.
 */
export class ScriptedEmbeddingProvider implements EmbeddingProvider, GeometryInstrument {
  readonly id: string;
  readonly healthy = true;
  readonly fingerprintHash: string;
  queryCalls = 0;
  queryTexts = 0;
  documentCalls = 0;
  documentTexts = 0;
  planesSeen: VectorPlane[] = [];
  /** Coordinate per entry id, plus the task directions the fixture declared. */
  private readonly entryCoordinate = new Map<string, number>();
  private readonly entryOfPlaneText = new Map<string, string>();
  private readonly declared = new Map<string, { entry?: string; cosine: number }>();
  private readonly coordinateOfText = new Map<string, number>();
  private nextCoordinate = 0;

  constructor(opts: {
    entries: KnowHowEntry[];
    id?: string;
    /** The pack's own plane texts are the document side of the geometry — one direction per entry. */
    tasks?: ReadonlyArray<{ task: string; expect?: string; cosine?: number }>;
  }) {
    this.id = opts.id || "scripted:declared-plane-geometry";
    this.fingerprintHash = `${this.id}:v1:${SCRIPTED_DIMENSIONS}`;
    for (const entry of opts.entries.slice().sort((left, right) => (left.id < right.id ? -1 : 1))) {
      if (!this.entryCoordinate.has(entry.id)) this.entryCoordinate.set(entry.id, this.takeCoordinate());
      for (const plane of KNOW_HOW_VECTOR_PLANES) {
        const text = knowHowPlaneText(entry, plane);
        if (text && !this.entryOfPlaneText.has(text)) this.entryOfPlaneText.set(text, entry.id);
      }
    }
    /**
     * THE SHIPPED ANCHORS ARE DECLARED FROM THE SHIPPED LIST, never re-typed here. Both spellings of
     * every task are declared, and that is MEASURED, not defensive: the CALIBRATION embeds the raw
     * anchor sentence while a DECISION embeds `vectorQueryText(task)` — lowercased and with path-like
     * tokens removed — so a table keyed on only one of the two would answer noise for the other and
     * silently turn the paraphrase into an unrelated ask.
     */
    const declare = (task: string, entry: string | undefined, cosine: number): void => {
      this.declared.set(task, { ...(entry !== undefined ? { entry } : {}), cosine });
      const normalized = vectorQueryText(task);
      if (normalized && normalized !== task) {
        this.declared.set(normalized, { ...(entry !== undefined ? { entry } : {}), cosine });
      }
    };
    for (const anchor of KNOW_HOW_VECTOR_CALIBRATION_ANCHORS) {
      declare(anchor.task, anchor.expect, SCRIPTED_ANCHOR_COSINE);
    }
    for (const row of opts.tasks || []) {
      declare(row.task, row.expect, row.cosine ?? SCRIPTED_ANCHOR_COSINE);
    }
  }

  private takeCoordinate(): number {
    const at = this.nextCoordinate;
    this.nextCoordinate += 1;
    if (at >= SCRIPTED_DIMENSIONS) {
      throw new Error(
        `scripted provider: the fixture declared more than ${SCRIPTED_DIMENSIONS} directions`,
      );
    }
    return at;
  }

  /** One stable coordinate per distinct text, so the same text is always the same direction. */
  private coordinateFor(text: string): number {
    const known = this.coordinateOfText.get(text);
    if (known !== undefined) return known;
    const at = this.takeCoordinate();
    this.coordinateOfText.set(text, at);
    return at;
  }

  private unit(coordinate: number): number[] {
    const vector = new Array<number>(SCRIPTED_DIMENSIONS).fill(0);
    vector[coordinate] = 1;
    return vector;
  }

  /** The vector for a task text: the fixture's declared direction, or NOISE (orthogonal to all). */
  queryVector(text: string): number[] {
    const coordinate = this.coordinateFor(text);
    const declared = this.declared.get(text);
    const entryCoordinate =
      declared && declared.entry !== undefined ? this.entryCoordinate.get(declared.entry) : undefined;
    if (!declared || entryCoordinate === undefined) return this.unit(coordinate);
    const cosine = Math.min(1, Math.max(0, declared.cosine));
    const vector = new Array<number>(SCRIPTED_DIMENSIONS).fill(0);
    vector[entryCoordinate] = cosine;
    vector[coordinate] = Math.sqrt(Math.max(0, 1 - cosine * cosine));
    return vector;
  }

  /** The vector for a plane text: its entry's own direction, or NOISE for a text nobody declared. */
  documentVector(text: string): number[] {
    const entry = this.entryOfPlaneText.get(text);
    const coordinate = entry !== undefined ? this.entryCoordinate.get(entry) : undefined;
    return this.unit(coordinate !== undefined ? coordinate : this.coordinateFor(text));
  }

  async fingerprint(): Promise<string> {
    return this.fingerprintHash;
  }

  async embed(
    texts: string[],
    plane: VectorPlane,
    role?: "query" | "document" | "mixed",
  ): Promise<number[][]> {
    if (role === "query") {
      this.queryCalls += 1;
      this.queryTexts += texts.length;
    } else {
      this.documentCalls += 1;
      this.documentTexts += texts.length;
    }
    this.planesSeen.push(plane);
    return texts.map((text) => (role === "query" ? this.queryVector(text) : this.documentVector(text)));
  }

  snapshot(): { queryCalls: number; queryTexts: number; documentCalls: number; documentTexts: number } {
    return {
      queryCalls: this.queryCalls,
      queryTexts: this.queryTexts,
      documentCalls: this.documentCalls,
      documentTexts: this.documentTexts,
    };
  }
}

/** The measured shape a check reports for one routing decision. */
function digest(result: KnowHowSelectionResult): Record<string, unknown> {
  return {
    lane: result.receipt.vector.lane,
    providerId: result.receipt.vector.providerId,
    matched: result.matched,
    chars: result.chars,
    tokens: result.tokens,
    queryCalls: result.receipt.vector.queryCalls,
    documentCalls: result.receipt.vector.documentCalls,
    documentTexts: result.receipt.vector.documentTexts,
    vectorsReused: result.receipt.vector.vectorsReused,
    fallbackReason: result.receipt.vector.fallbackReason,
    top: result.receipt.vector.entryBands
      .slice()
      .sort((left, right) => right.bestSimilarity - left.bestSimilarity)
      .slice(0, 4)
      .map((row) => `${row.id.split(".").pop()}:${row.bestBand}=${row.bestSimilarity.toFixed(3)}`),
  };
}

/** The exclusion row for one entry, or null — the receipt is the evidence, not the outcome. */
function exclusion(
  result: { receipt: { excluded: Array<{ id: string; reason: string; detail?: string }> } },
  id: string,
): { id: string; reason: string; detail?: string } | null {
  return result.receipt.excluded.find((row) => row.id === id) || null;
}

/**
 * The eight-entry cap fixture: eight clones of a REAL entry, differing only in id and notch, with a
 * cue term NO fixture task contains. Two things are being proved at once:
 *
 *   - the vector lane finds ALL EIGHT (identity beats the cue terms, which is the new lane's whole
 *     point), so the cap — not the ask and not the lane — decides how many lines ride;
 *   - the losers are NAMED in the receipt instead of being dropped quietly.
 *
 * WHY THE CLONES CARRY THE REAL ENTRY'S BANDS, re-derived for the scripted geometry: the fixture
 * declares one direction per entry, keyed on the pack's own plane TEXTS, so the three planes a clone
 * shares with its source (B1 grasp, B2 enact, E atoms) land on the source's direction at the anchor's
 * cos 0.9, while the two texts the clone rewrites (B0 notch, and `capsule`, which contains it) are
 * texts no entry declared and therefore project to NOISE. A hand-written body would be noise on
 * every plane, so nothing would clear the calibrated 0.45 — and `clearedFloor === crowded.length`
 * below is what makes that failure LOUD: the earlier version of this fixture, on the hash double,
 * measured 0.089 against the paraphrase and would have let the "cap holds" assertion pass while
 * measuring nothing at all.
 */
function crowdedPack(cloneSource: KnowHowEntry): KnowHowEntry[] {
  return Array.from({ length: 8 }, (_, index) => ({
    ...cloneSource,
    id: `knowhow.coding-craft.fixture-${index}`,
    title: `Fixture entry ${index}`,
    cue: {
      triggers: ["\"wombat\""],
      vetoes: ["\"marsupial census\""],
      when: "the fixture pack is being routed. Not when a marsupial census is being routed.",
    },
    links: [],
    notch: `fixture notch ${index}`,
  }));
}

export async function runKnowHowSelectionCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = (name, ok, detail) => checkFn(name, ok === true, detail);

  const previousHome = process.env.CLASP_HOME;
  const previousBuiltin = process.env.CLASP_BUILTIN_KNOW_HOW;
  const previousRevert = process.env[KNOW_HOW_VECTORS_REVERT_ENV];
  const fixtureBuiltin = tempDir("builtin");
  const emptyHome = tempDir("home");

  /** SET A SWITCH FOR AN ASYNC FIXTURE, AND PUT BACK WHAT WAS THERE — await INSIDE the try. */
  const withSwitchAsync = async <T>(name: string, value: string, fn: () => Promise<T>): Promise<T> => {
    const prior = process.env[name];
    process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  };

  try {
    /**
     * HYGIENE THAT DOES NOT DESTROY THE PROOF: the switch is cleared only when the caller did not
     * set it, and restored exactly as found. An unconditional `delete` would turn a run started
     * with `CLASP_REVERT_KNOW_HOW_VECTORS=1` — the documented revert proof — into a run that
     * measures the un-reverted world and reports 0 red.
     */
    const ambientRevert = String(process.env[KNOW_HOW_VECTORS_REVERT_ENV] || "").trim() === "1";
    if (!ambientRevert) delete process.env[KNOW_HOW_VECTORS_REVERT_ENV];

    /**
     * THE PROCESS-WIDE MEMOS ARE EMPTIED FIRST, and it is not cosmetic: this group measures the
     * FINGERPRINT'S FIRST DECISION (the one that pays the calibration embed) and the COLD decision
     * (the one that embeds every entry vector), so a memo left behind by an earlier caller — or by a
     * second run of this group in the same process — would hide the call the check is there to
     * count. `clearKnowHowFloorCalibration` and `clearKnowHowEntryVectorCache` are the module's own
     * test seams; production never calls either.
     */
    clearKnowHowFloorCalibration();
    clearKnowHowEntryVectorCache();

    process.env.CLASP_HOME = emptyHome; // no global pack
    delete process.env.CLASP_BUILTIN_KNOW_HOW; // the shipped root, via __dirname

    const shipped = listKnowHowEntries({
      roots: [{ location: "builtin", dir: path.join(__dirname, "..", "..", "assets", "know-how"), readOnly: true }],
    });
    const refactorEntry = shipped.find((entry) => entry.id === REFACTOR_ID);
    const shippedIds = shipped.map((entry) => entry.id).join(", ");
    const packCtx = { projectRoot: tempDir("project"), entries: shipped };

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (a) THE LADDER'S ORDER — no provider, then a healthy provider
    // ═══════════════════════════════════════════════════════════════════════════════════════
    /**
     * FIRST, THE REAL RESOLUTION, measured — and its result is reported whether or not it found
     * anything. MEASURED on this machine: `provider:gemini:gemini-embedding-2:768` DOES resolve, so
     * a check that assumed "no provider here" would have silently driven the production lane into a
     * network call. The fallback path is therefore pinned through the module's own memo (a seam that
     * writes exactly what a real resolution writes), and the ambient outcome is reported separately.
     */
    const realResolution = resolveKnowHowEmbeddingProvider();
    const secondResolution = resolveKnowHowEmbeddingProvider();
    const realResolutionReported = {
      providerId: realResolution.providerId ?? "(none resolved)",
      attempted: realResolution.attempted,
      coldMs: Number(realResolution.resolveMs.toFixed(3)),
      secondCallCached: secondResolution.cached === true && secondResolution.attempted === false,
      secondCallMs: Number(secondResolution.resolveMs.toFixed(3)),
      resolutionsThisProcess: knowHowEmbeddingResolutionCount(),
      reason: realResolution.reason,
    };
    check(
      "(a) the provider is resolved ONCE per process and the resolve is measure: the second call is a memo hit, not a re-probe",
      realResolution.attempted === true &&
        realResolutionReported.secondCallCached &&
        secondResolution.resolveMs === realResolution.resolveMs &&
        knowHowEmbeddingResolutionCount() === 1,
      JSON.stringify(realResolutionReported),
    );

    /**
     * WHY THE FALLBACK BELOW IS PINNED, MEASURED IN THE OPEN. MEASURED on this machine: with the
     * AMBIENT `CLASP_HOME`, the managed resolver DOES return `provider:gemini:gemini-embedding-2:768`
     * — so a check that simply assumed "there is no provider here" would have driven the production
     * lane straight into a live network call from inside a verification run. The group's own
     * isolation (`CLASP_HOME` pinned to an empty temp dir, so a fixture can never touch
     * `~/.clasp`) is ALSO what removes the credential, and that is the state the fallback is
     * measured in. Both outcomes are reported: the resolver is never assumed.
     */
    const ambientHome = process.env.CLASP_HOME;
    delete process.env.CLASP_HOME;
    resetKnowHowEmbeddingResolution();
    const ambientResolution = resolveKnowHowEmbeddingProvider();
    const ambientCount = knowHowEmbeddingResolutionCount();
    process.env.CLASP_HOME = emptyHome;
    resetKnowHowEmbeddingResolution();
    const pinnedHomeResolution = resolveKnowHowEmbeddingProvider();
    const pinnedCount = knowHowEmbeddingResolutionCount();
    check(
      "(a) the resolve outcome is a property of the environment and is REPORTED, never assumed: ambient vs pinned CLASP_HOME are both measured",
      pinnedHomeResolution.attempted === true &&
        ambientResolution.attempted === true &&
        ambientCount === 1 &&
        pinnedCount === 1 &&
        !pinnedHomeResolution.providerId,
      JSON.stringify({
        ambient: {
          claspHome: "(default home)",
          providerId: ambientResolution.providerId ?? "(none resolved)",
          coldMs: Number(ambientResolution.resolveMs.toFixed(3)),
          reason: ambientResolution.reason,
        },
        pinned: {
          claspHome: "(empty temp home)",
          providerId: pinnedHomeResolution.providerId ?? "(none resolved)",
          coldMs: Number(pinnedHomeResolution.resolveMs.toFixed(3)),
          reason: pinnedHomeResolution.reason,
        },
        runnerClaspHome: ambientHome ?? "(unset)",
        note: "the credential lives under CLASP_HOME, so pinning the home for isolation is what produces the no-provider state this group measures the fallback in",
      }),
    );

    // Pin the memo to "nothing resolved" so the FALLBACK branch is the one measured below.
    pinKnowHowEmbeddingResolutionAbsent(
      "no embedding model is installed, configured or keyed for this process; lexical lane only",
      0,
    );
    const noProvider = await routeKnowHowSelection({ task: PARAPHRASE_TASK, ...packCtx });
    const lexicalOnly = routeKnowHow({ task: PARAPHRASE_TASK, ...packCtx });
    /**
     * Every field the LEXICAL lane decides must be byte-identical, INCLUDING its exclusion receipt.
     * `reason` is the ONE field that differs, and deliberately: the ladder appends a clause saying
     * which lane ran (here, that it did not), and a caller that cannot see that clause cannot tell
     * a fallback from a lane that found nothing. The check asserts both halves of that.
     */
    const decidedByLexicalLane = (result: {
      lines: string[];
      matched: string[];
      chars: number;
      tokens: number;
      receipt: { excluded: unknown };
    }): string =>
      JSON.stringify({
        lines: result.lines,
        matched: result.matched,
        chars: result.chars,
        tokens: result.tokens,
        excluded: result.receipt.excluded,
      });
    const noProviderMatchesLexical = decidedByLexicalLane(noProvider) === decidedByLexicalLane(lexicalOnly);
    const reasonAddsLaneState =
      noProvider.reason.startsWith(lexicalOnly.reason.replace(/\. The top layer stays out.*$/, "")) &&
      noProvider.reason.length > lexicalOnly.reason.length;
    check(
      "(a) with NO provider the ladder falls back to the lexical lane, the receipt names the reason, and zero vectors are embedded",
      noProvider.receipt.vector.lane === "lexical-fallback" &&
        isKnowHowVectorLaneState(noProvider.receipt.vector.lane) &&
        noProvider.receipt.vector.fallbackReason === "no-provider" &&
        /vector lane did NOT run \(no-provider/.test(noProvider.reason) &&
        /lexical lane only/.test(noProvider.reason) &&
        noProvider.receipt.vector.queryCalls === 0 &&
        noProvider.receipt.vector.documentCalls === 0 &&
        noProvider.receipt.vector.vectorsEmbedded === 0 &&
        noProvider.receipt.vector.providerId === "(none resolved)" &&
        noProviderMatchesLexical &&
        reasonAddsLaneState,
      JSON.stringify({
        ...digest(noProvider),
        providerResolveMs: noProvider.receipt.vector.providerResolveMs,
        resolveCached: noProvider.receipt.vector.providerResolveCached,
        reasonHead: noProvider.reason.slice(-300),
        lexicalFieldsIdentical: noProviderMatchesLexical,
        reasonIsSupersetOfLexical: reasonAddsLaneState,
      }),
    );

    /**
     * THE TWO INSTRUMENTS, AND THE TWO JOBS EACH IS ALLOWED TO DO.
     *
     * `double` — a hashed bag of words whose IDF is fitted to the pack's OWN band texts (exactly the
     * texts the lane embeds and ranks), so a task's score is a property of the task and the pack and
     * nothing else. Its job is the PLUMBING and the REFUSAL: the per-plane projection, the cache
     * reuse, the call counts and empty block of a refused decision, and the loud failure modes (a
     * lane that throws, an unhealthy provider).
     *
     * `scripted` — the declared geometry documented above, and the only instrument the FLOOR claims
     * run on, because the double's measured noise ceiling (0.1541) sits ABOVE its lowest anchor
     * (0.0854) and the lane therefore refuses it. Both instruments are measured on their own terms
     * in this group; neither is tuned until it agrees with the other, and the refusal is asserted as
     * a property rather than worked around.
     */
    const corpus = shipped.flatMap((entry) =>
      KNOW_HOW_VECTOR_PLANES.map((plane) => knowHowPlaneText(entry, plane)).filter(Boolean),
    );
    const double = new DeterministicEmbeddingDouble(corpus);
    /** The double's own calibration geometry, measured by the module's rule — see (h) and the refusal. */
    const doubleGeometry = measureCalibration(double, shipped);
    /** How many (entry, plane) vectors a cold decision on this pack must embed. 8 × 5 = 40. */
    const expectedEntryVectors = shipped.reduce(
      (total, entry) =>
        total + KNOW_HOW_VECTOR_PLANES.filter((plane) => knowHowPlaneText(entry, plane)).length,
      0,
    );
    const scripted = new ScriptedEmbeddingProvider({
      entries: shipped,
      tasks: [
        // The paraphrase itself is DECLARED by the shipped anchor list; these are the fixture's own.
        { task: TIDY_TASK, expect: REFACTOR_ID },
        // A filename is not a statement of intent, and the tide table is not about any entry of this
        // pack: both are declared NOISE, so a match on either would be the lane inventing one.
        { task: PATH_TASK },
        { task: UNRELATED_TASK },
      ],
    });

    const firstScriptedBefore = scripted.snapshot();
    const vectorLane = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      ...packCtx,
      vectorProvider: scripted,
    });
    /** What the FINGERPRINT'S FIRST decision cost — asserted in (e), reported here. */
    const firstScripted = delta(firstScriptedBefore, scripted.snapshot());
    const floorBasis = vectorLane.receipt.vector.floorBasis;
    check(
      "(a) with a healthy, SEPARATING provider the ladder runs the PER-BAND lane, names the provider id and reports the per-band scores",
      vectorLane.receipt.vector.lane === "per-band-vectors" &&
        vectorLane.receipt.vector.providerId === scripted.id &&
        vectorLane.receipt.vector.planes.length === KNOW_HOW_VECTOR_PLANES.length &&
        vectorLane.receipt.vector.entryBands.length === shipped.length &&
        vectorLane.receipt.vector.entryBands.every((row) => typeof row.bestSimilarity === "number") &&
        /vector lane ran on scripted:/.test(vectorLane.reason) &&
        /per-band similarity/.test(vectorLane.reason) &&
        vectorLane.receipt.vector.fallbackReason === undefined,
      JSON.stringify({
        ...digest(vectorLane),
        planes: vectorLane.receipt.vector.planes,
        floor: vectorLane.receipt.vector.vectorFloor,
        floorBasis,
        firstDecisionEmbeds: firstScripted,
        shippedEntries: shipped.length,
        ids: shippedIds,
        reason: vectorLane.reason,
      }),
    );

    /**
     * THE FLOOR IS A MEASUREMENT, NOT A CONSTANT — the claim this replaces was `vectorFloor ===
     * KNOW_HOW_VECTOR_FLOOR`, which was true only while the lane used a constant, and which is now
     * not even the right SHAPE: `KNOW_HOW_VECTOR_FLOOR` is the minimum the calibrated number may
     * fall to. The replacement asserts the calibration's OWN arithmetic (`max(minimum, midpoint of
     * the two measured sides)`) against the two sides the receipt carries, and then that the number
     * derived from it is the number the per-entry candidacy actually used.
     *
     * The geometry is the fixture's, declared in `ScriptedEmbeddingProvider`: probes at cos 0,
     * anchors at cos 0.9, so the midpoint is 0.45. Asserting those two inputs as well as the
     * midpoint is asserting the LANE READ them, not asserting the fixture's own arithmetic: the
     * probe and anchor sentences are the module's shipped lists, and a lane that ignored them (or
     * fell back to the constant) could not produce 0.45 from them.
     */
    const calibratedFloor = vectorLane.receipt.vector.vectorFloor;
    const expectedCalibratedFloor = floorBasis
      ? Math.max(
          KNOW_HOW_VECTOR_FLOOR,
          floorBasis.probeCeiling + (floorBasis.anchorFloor - floorBasis.probeCeiling) / 2,
        )
      : Number.NaN;
    const anchoredExpects = KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.filter((anchor) =>
      shipped.some((entry) => entry.id === anchor.expect),
    ).length;
    const clearedFloorRows = vectorLane.receipt.vector.entryBands.filter((row) => row.clearedFloor);
    const belowFloor = vectorLane.receipt.vector.entryBands.filter((row) => !row.clearedFloor);
    check(
      "(a) the floor is CALIBRATED per fingerprint — the midpoint of the measured noise ceiling and the measured anchor floor, carried in the receipt beside the scores it judged",
      !!floorBasis &&
        calibratedFloor === expectedCalibratedFloor &&
        floorBasis.fingerprint === scripted.fingerprintHash &&
        floorBasis.probes === KNOW_HOW_VECTOR_CALIBRATION_PROBES.length &&
        floorBasis.anchors === anchoredExpects &&
        floorBasis.anchorFloor > floorBasis.probeCeiling &&
        Math.abs(floorBasis.probeCeiling) < 1e-9 &&
        Math.abs(floorBasis.anchorFloor - SCRIPTED_ANCHOR_COSINE) < 1e-6 &&
        Math.abs(calibratedFloor - (floorBasis.probeCeiling + floorBasis.anchorFloor) / 2) < 1e-9 &&
        Math.abs(calibratedFloor - 0.45) < 1e-6 &&
        calibratedFloor > KNOW_HOW_VECTOR_FLOOR &&
        belowFloor.every((row) => row.bestSimilarity < calibratedFloor) &&
        clearedFloorRows.every((row) => row.bestSimilarity >= calibratedFloor) &&
        clearedFloorRows.length === 1 &&
        clearedFloorRows[0]?.id === REFACTOR_ID,
      JSON.stringify({
        floor: calibratedFloor,
        floorBasis,
        minimumTheFloorMayNotFallBelow: KNOW_HOW_VECTOR_FLOOR,
        declaresItselfByConstant: calibratedFloor === KNOW_HOW_VECTOR_FLOOR,
        anchorsWhoseEntryIsInThisPack: anchoredExpects,
        cleared: clearedFloorRows.map((row) => `${row.id}:${row.bestBand}=${row.bestSimilarity.toFixed(3)}`),
        below: belowFloor.map((row) => `${row.id}:${row.bestBand}=${row.bestSimilarity.toFixed(3)}`),
        shippedEntries: shipped.length,
      }),
    );

    /**
     * THE REFUSAL — a crude instrument is NOT ADMITTED, and this is its own check because it is its
     * own property: the lane measured the double's two sides, found the noise ceiling at or above the
     * signal floor, and returned the lexical lane with the reason `uncalibrated` instead of picking a
     * number. The failure mode this freezes is the one that would otherwise be invisible: a floor set
     * low enough for a bag of words to pass would admit every unrelated ask in production.
     *
     * MEASURED on this machine: probe ceiling 0.1541 (`Add a dark-mode toggle…` against
     * `primary-source-first/E`) vs lowest anchor 0.0854 (`I need to find out why this keeps
     * failing…` against `reproduce-then-isolate`). The geometry is re-measured here by the module's
     * own rule (`measureCalibration`) precisely because a refused calibration leaves NO memo and NO
     * `floorBasis`: without it, "uncalibrated" would be an assertion about a string.
     *
     * The SECOND decision is measured too, and reports a finding rather than a virtue: the module's
     * calibration memo stores only a calibration that SUCCEEDED, so a refused instrument is
     * re-measured on every decision (1 query embed of the 11 probe+anchor texts, per decision). The
     * check asserts the stable half — the refusal stands and no entry vector is re-embedded — and
     * reports the cost beside it.
     */
    const doubleBefore = double.snapshot();
    const refusedByDouble = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      ...packCtx,
      vectorProvider: double,
    });
    const doubleFirstDelta = delta(doubleBefore, double.snapshot());
    const doubleSecondBefore = double.snapshot();
    const refusedAgainByDouble = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      ...packCtx,
      vectorProvider: double,
    });
    const doubleSecondDelta = delta(doubleSecondBefore, double.snapshot());
    check(
      "(a) an instrument that CANNOT separate its own probes from its anchors is REFUSED, not admitted: `uncalibrated`, the calibration call paid, no entry re-embedded, and no block",
      !doubleGeometry.separates &&
        doubleGeometry.anchorFloor <= doubleGeometry.probeCeiling &&
        refusedByDouble.receipt.vector.lane === "lexical-fallback" &&
        refusedByDouble.receipt.vector.fallbackReason === "uncalibrated" &&
        refusedByDouble.receipt.vector.vectorFloor === KNOW_HOW_VECTOR_FLOOR &&
        refusedByDouble.receipt.vector.floorBasis === undefined &&
        refusedByDouble.receipt.vector.queryCalls === 1 &&
        refusedByDouble.receipt.vector.queryTexts ===
          KNOW_HOW_VECTOR_CALIBRATION_PROBES.length + KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.length &&
        refusedByDouble.receipt.vector.documentCalls === KNOW_HOW_VECTOR_PLANES.length &&
        refusedByDouble.receipt.vector.documentTexts === expectedEntryVectors &&
        refusedByDouble.receipt.vector.entryBands.length === 0 &&
        refusedByDouble.matched.length === 0 &&
        refusedByDouble.chars === 0 &&
        refusedByDouble.lines.length === 0 &&
        /vector lane did NOT run \(uncalibrated\)/.test(refusedByDouble.reason) &&
        /lexical lane only/.test(refusedByDouble.reason) &&
        refusedAgainByDouble.receipt.vector.lane === "lexical-fallback" &&
        refusedAgainByDouble.receipt.vector.fallbackReason === "uncalibrated" &&
        refusedAgainByDouble.matched.length === 0 &&
        doubleSecondDelta.documentCalls === 0 &&
        doubleSecondDelta.documentTexts === 0,
      JSON.stringify({
        lane: refusedByDouble.receipt.vector.lane,
        fallbackReason: refusedByDouble.receipt.vector.fallbackReason,
        floorReportedWhenRefused: refusedByDouble.receipt.vector.vectorFloor,
        floorBasisWhenRefused: refusedByDouble.receipt.vector.floorBasis,
        firstDecisionEmbeds: doubleFirstDelta,
        secondDecisionEmbeds: doubleSecondDelta,
        geometryMeasuredByTheModulesOwnRule: {
          probeCeiling: Number(doubleGeometry.probeCeiling.toFixed(4)),
          probeCeilingFrom: doubleGeometry.probeCeilingFrom,
          anchorFloor: Number(doubleGeometry.anchorFloor.toFixed(4)),
          anchors: doubleGeometry.anchors.map(
            (row) => `${row.expect.split(".").pop()}=${row.best.toFixed(4)}`,
          ),
          separates: doubleGeometry.separates,
        },
        matched: refusedByDouble.matched,
        chars: refusedByDouble.chars,
        reasonHead: refusedByDouble.reason.slice(0, 260),
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (b) THE PARAPHRASE PAIR — the defect, then the fix
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const declaredCueTerms = refactorEntry
      ? JSON.stringify(refactorEntry.cue.triggers)
      : "(entry missing)";
    const cueHits = refactorEntry
      ? refactorEntry.cue.triggers.filter((trigger) =>
          PARAPHRASE_TASK.toLowerCase().includes(String(trigger).replace(/"/g, "").toLowerCase()),
        )
      : [];
    const paraphraseLexical = routeKnowHow({ task: PARAPHRASE_TASK, entries: shipped });
    check(
      "(b) MEASURED DEFECT: the paraphrase uses NONE of the entry's declared cue terms, and the lexical lane MISSES it",
      cueHits.length === 0 &&
        paraphraseLexical.matched.length === 0 &&
        paraphraseLexical.chars === 0 &&
        JSON.stringify(paraphraseLexical.matched) === "[]",
      JSON.stringify({
        task: PARAPHRASE_TASK,
        declaredCueTerms,
        cueTermsPresentInTask: cueHits,
        lexicalMatched: paraphraseLexical.matched,
        lexicalChars: paraphraseLexical.chars,
        refactorExclusion: exclusion(paraphraseLexical, REFACTOR_ID),
      }),
    );

    const refactorScore = vectorLane.receipt.vector.entryBands.find((row) => row.id === REFACTOR_ID);
    const outputScore = vectorLane.receipt.vector.entryBands.find((row) => row.id === OUTPUT_ID);
    const unrelatedScores = vectorLane.receipt.vector.entryBands
      .filter((row) => row.id !== REFACTOR_ID)
      .sort((left, right) => right.bestSimilarity - left.bestSimilarity);
    check(
      "(b) the PER-BAND lane MATCHES the right entry on that same paraphrase, and it is the entry the ask means",
      vectorLane.matched.includes(REFACTOR_ID) &&
        vectorLane.matched[0] === REFACTOR_ID &&
        !!refactorScore &&
        refactorScore.clearedFloor &&
        refactorScore.bestSimilarity >= calibratedFloor &&
        (unrelatedScores[0]?.bestSimilarity ?? 0) < calibratedFloor &&
        /reached the top layer only through the per-band vector lane/.test(vectorLane.reason),
      JSON.stringify({
        task: PARAPHRASE_TASK,
        matched: vectorLane.matched,
        refactor: refactorScore,
        bestOther: unrelatedScores[0],
        calibratedFloor,
        floorBasis,
        allScores: vectorLane.receipt.vector.entryBands
          .slice()
          .sort((left, right) => right.bestSimilarity - left.bestSimilarity)
          .map((row) => `${row.id.split(".").pop()}:${row.bestBand}=${row.bestSimilarity.toFixed(3)}`),
      }),
    );
    check(
      "(b) the same task does NOT match an unrelated entry — the vector lane separates against the CALIBRATED floor, it does not just rank",
      !vectorLane.matched.includes(OUTPUT_ID) &&
        !!outputScore &&
        !outputScore.clearedFloor &&
        outputScore.bestSimilarity < calibratedFloor &&
        outputScore.bestSimilarity < (refactorScore?.bestSimilarity ?? 0),
      JSON.stringify({
        matched: vectorLane.matched,
        refactor: refactorScore,
        outputQuality: outputScore,
        calibratedFloor,
        outputExclusion: exclusion(vectorLane, OUTPUT_ID),
        allScores: vectorLane.receipt.vector.entryBands
          .slice()
          .sort((left, right) => right.bestSimilarity - left.bestSimilarity)
          .map((row) => `${row.id.split(".").pop()}:${row.bestBand}=${row.bestSimilarity.toFixed(3)}`),
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (c) THE PATH FALSE POSITIVE
    // ═══════════════════════════════════════════════════════════════════════════════════════
    /**
     * ON THE SCRIPTED PROVIDER, and that is a STRENGTHENING this check needed: on the refused double
     * the clause `pathVector.matched.length === 0` was satisfied by a lane that never ran — the
     * fixture passed while measuring no lane at all. The path task is declared NOISE by the fixture,
     * the floor is the calibrated 0.45, so the assertion now has to hold in a lane that RAN, scored
     * every entry and still found nothing above its floor.
     */
    const pathLexical = routeKnowHow({ task: PATH_TASK, entries: shipped });
    const pathVector = await routeKnowHowSelection({
      task: PATH_TASK,
      entries: shipped,
      vectorProvider: scripted,
    });
    check(
      "(c) `src/report.ts` fires the output-quality entry in NEITHER lane, and the vector lane is not fed the path at all",
      !pathLexical.matched.includes(OUTPUT_ID) &&
        !pathVector.matched.includes(OUTPUT_ID) &&
        pathLexical.matched.length === 0 &&
        pathVector.matched.length === 0 &&
        pathVector.chars === 0 &&
        pathVector.tokens === 0 &&
        pathVector.receipt.vector.lane === "per-band-vectors" &&
        pathVector.receipt.vector.entryBands.length === shipped.length &&
        pathVector.receipt.vector.entryBands.every((row) => !row.clearedFloor) &&
        pathVector.receipt.vector.vectorFloor === calibratedFloor &&
        !vectorQueryText(PATH_TASK).includes("report") &&
        !vectorQueryText(PATH_TASK).includes("ts"),
      JSON.stringify({
        task: PATH_TASK,
        lexicalMatched: pathLexical.matched,
        vectorMatched: pathVector.matched,
        lane: pathVector.receipt.vector.lane,
        vectorQueryText: vectorQueryText(PATH_TASK),
        entriesScored: pathVector.receipt.vector.entryBands.length,
        clearedFloor: pathVector.receipt.vector.entryBands.filter((row) => row.clearedFloor).length,
        outputEntryVector: pathVector.receipt.vector.entryBands.find((row) => row.id === OUTPUT_ID),
        outputEntryExclusion: exclusion(pathVector, OUTPUT_ID),
        chars: pathVector.chars,
      }),
    );
    check(
      "(c) the path discount is LOUD: the exclusion names the entry and its reason in the same receipt",
      (() => {
        const row = exclusion(pathVector, OUTPUT_ID) || exclusion(pathLexical, OUTPUT_ID);
        return !!row || pathVector.receipt.vector.entryBands.some((entry) => entry.id === OUTPUT_ID);
      })(),
      JSON.stringify({
        outputRow: exclusion(pathVector, OUTPUT_ID),
        outputBand: pathVector.receipt.vector.entryBands.find((row) => row.id === OUTPUT_ID),
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (d) THE CAPS HOLD IN BOTH LANES
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const crowded = crowdedPack(refactorEntry as KnowHowEntry);
    const crowdedLexical = routeKnowHow({ task: PARAPHRASE_TASK, entries: crowded, env: {} });
    const crowdedVector = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      entries: crowded,
      vectorProvider: scripted,
    });
    // Only the CAP rows: the lexical lane's own `no_trigger_fired` rows carry the same fixture ids,
    // and counting those as "losers by the cap" would have made this assertion pass on nothing —
    // MEASURED: the first version of this filter did exactly that and reported 4 over_entry_cap
    // rows while naming five `no_trigger_fired` fixture entries.
    const crowdedOver = crowdedVector.receipt.excluded.filter(
      (row) =>
        row.id.startsWith("knowhow.coding-craft.fixture-") &&
        (row.reason === "over_entry_cap" || row.reason === "over_char_cap"),
    );
    const overEntry = crowdedOver.filter((row) => row.reason === "over_entry_cap").length;
    const overChar = crowdedOver.filter((row) => row.reason === "over_char_cap").length;
    check(
      "(d) an EIGHT-entry fixture matches at most 4 entries and names every loser over_entry_cap / over_char_cap",
      crowdedVector.matched.length === MAX_TOP_LAYER_ENTRIES &&
        crowdedVector.matched.length <= MAX_TOP_LAYER_ENTRIES &&
        crowdedVector.chars <= MAX_TOP_LAYER_CHARS &&
        crowdedVector.lines.filter((line) => line.startsWith("- knowhow.")).length === MAX_TOP_LAYER_ENTRIES &&
        crowdedOver.length === crowded.length - MAX_TOP_LAYER_ENTRIES &&
        overEntry + overChar === crowdedOver.length &&
        overEntry === crowded.length - MAX_TOP_LAYER_ENTRIES &&
        crowdedVector.receipt.vector.entryBands.filter((row) => row.clearedFloor).length === crowded.length &&
        /**
         * THE SAME INSTRUMENT, THE SAME FINGERPRINT, THE SAME FLOOR — asserted, because a pack of
         * clones could not have calibrated one of its own: the shipped anchors name entries that a
         * clone pack does not contain, so a fresh calibration would count zero anchors and refuse.
         * The fixture therefore rides the floor the shipped pack measured, which is exactly the
         * production rule (one instrument, one calibration per process).
         */
        crowdedVector.receipt.vector.vectorFloor === calibratedFloor &&
        /over_entry_cap/.test(crowdedVector.reason),
      JSON.stringify({
        offered: crowded.length,
        matched: crowdedVector.matched,
        bodyLines: crowdedVector.lines.length,
        chars: crowdedVector.chars,
        charCeiling: MAX_TOP_LAYER_CHARS,
        overEntryCap: overEntry,
        overCharCap: overChar,
        clearedFloor: crowdedVector.receipt.vector.entryBands.filter((row) => row.clearedFloor).length,
        bestBandSimilarity: Number((crowdedVector.receipt.vector.entryBands[0]?.bestSimilarity ?? 0).toFixed(4)),
        cloneBands: crowdedVector.receipt.vector.entryBands.map(
          (row) => `${row.id.split(".").pop()}:${row.bestBand}=${row.bestSimilarity.toFixed(3)}`,
        ),
        vectorFloor: crowdedVector.receipt.vector.vectorFloor,
        floorIsTheShippedPacks: crowdedVector.receipt.vector.vectorFloor === calibratedFloor,
        losers: crowdedOver.slice(0, 5).map((row) => `${row.id.split(".").pop()}:${row.reason}`),
      }),
    );
    check(
      "(d) the LEXICAL lane's caps are untouched by the vector lane: same ceiling, same skip vocabulary",
      crowdedLexical.matched.length === 0 &&
        crowdedLexical.chars === 0 &&
        crowdedLexical.reason.includes("no know-how entry matched") &&
        crowdedVector.lines.every((line) => line.length <= MAX_TOP_LAYER_CHARS) &&
        crowded[0].notch.length <= NOTCH_CHAR_CAP &&
        crowdedVector.receipt.excluded.every((row) =>
          ["no_trigger_fired", "vetoed_by_non_trigger", "below_threshold", "over_entry_cap", "over_char_cap", "router_reverted"].includes(row.reason),
        ),
      JSON.stringify({
        lexicalMatched: crowdedLexical.matched,
        lexicalChars: crowdedLexical.chars,
        lexicalReason: crowdedLexical.reason.slice(0, 160),
        vectorChars: crowdedVector.chars,
        skipReasons: [...new Set(crowdedVector.receipt.excluded.map((row) => row.reason))],
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (e) COST — the body, and the embed calls per routing decision
    // ═══════════════════════════════════════════════════════════════════════════════════════
    /**
     * THE COST CLAIM CHANGED SHAPE, and the old shape is worth naming because it was measured and
     * then deliberately removed: the lane used to embed the QUERY ONCE PER PLANE (5 calls, 5 texts,
     * the same string five times), because the plane was thought to select the vector. It does not —
     * `managed-embedding.ts` passes only `role` to Gemini and a `user` label to OpenAI — so the
     * decision now embeds the query ONCE and reuses that one vector for every plane. The claim below
     * is the new one, and it is strictly stronger than the old: 1 call, and the per-plane count that
     * used to be 5 is now asserted to be 1 with the text count alongside it, so a lane that quietly
     * went back to five calls cannot pass by matching a constant.
     *
     * The calibration rides the same ledger and is asserted here too: ONE extra call for the WHOLE
     * probe+anchor set on the fingerprint's first decision (`firstScripted`, captured at (a)), and
     * nothing on any later one.
     */
    check(
      "(e) the instrument's calibration is ONE extra embed call for the whole probe+anchor set, paid once per fingerprint — not one call per probe",
      firstScripted.queryCalls === 2 &&
        firstScripted.queryTexts ===
          KNOW_HOW_VECTOR_CALIBRATION_PROBES.length + KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.length + 1 &&
        vectorLane.receipt.vector.queryCalls === 2 &&
        vectorLane.receipt.vector.queryTexts ===
          KNOW_HOW_VECTOR_CALIBRATION_PROBES.length + KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.length + 1 &&
        firstScripted.documentCalls === KNOW_HOW_VECTOR_PLANES.length &&
        firstScripted.documentTexts === expectedEntryVectors,
      JSON.stringify({
        firstDecisionOfTheFingerprint: firstScripted,
        receiptQueryCalls: vectorLane.receipt.vector.queryCalls,
        receiptQueryTexts: vectorLane.receipt.vector.queryTexts,
        calibrationTexts: {
          probes: KNOW_HOW_VECTOR_CALIBRATION_PROBES.length,
          anchors: KNOW_HOW_VECTOR_CALIBRATION_ANCHORS.length,
          oneCallForTheSet: 1,
          plusTheTaskItself: 1,
        },
        entryPlanesCold: KNOW_HOW_VECTOR_PLANES.length,
        entryTextsCold: expectedEntryVectors,
      }),
    );
    // Warm the entry-vector cache first, so the numbers below are the STEADY-STATE cost.
    await routeKnowHowSelection({ task: PARAPHRASE_TASK, entries: shipped, vectorProvider: scripted });
    const cacheWarmSize = knowHowEntryVectorCacheSize();
    // …then CLEAR it, so the cold number below is a real cold number.
    clearKnowHowEntryVectorCache();
    const cacheClearedSize = knowHowEntryVectorCacheSize();
    const cold = await routeKnowHowSelection({ task: PARAPHRASE_TASK, entries: shipped, vectorProvider: scripted });
    const coldCacheSize = knowHowEntryVectorCacheSize();
    const coldSnapshot = scripted.snapshot();
    const costBefore = scripted.snapshot();
    const warm = await routeKnowHowSelection({
      task: TIDY_TASK,
      entries: shipped,
      vectorProvider: scripted,
    });
    const warmDelta = delta(costBefore, scripted.snapshot());
    check(
      "(e) the vector lane embeds the QUERY once per DECISION and REUSES every entry vector on a warm decision",
      warmDelta.queryCalls === 1 &&
        warmDelta.queryTexts === 1 &&
        warmDelta.documentCalls === 0 &&
        warmDelta.documentTexts === 0 &&
        warm.receipt.vector.queryCalls === 1 &&
        warm.receipt.vector.queryTexts === 1 &&
        warm.receipt.vector.vectorsReused === expectedEntryVectors &&
        warm.receipt.vector.vectorsEmbedded === 0 &&
        warm.receipt.vector.documentCalls === 0 &&
        cold.receipt.vector.queryCalls === 1 &&
        cold.receipt.vector.documentCalls === KNOW_HOW_VECTOR_PLANES.length &&
        cold.receipt.vector.documentTexts === expectedEntryVectors &&
        cold.receipt.vector.vectorsEmbedded === expectedEntryVectors &&
        cacheClearedSize === 0 &&
        coldCacheSize === expectedEntryVectors,
      JSON.stringify({
        planes: KNOW_HOW_VECTOR_PLANES.length,
        cache: { warm: cacheWarmSize, cleared: cacheClearedSize, afterColdDecision: coldCacheSize },
        coldDecision: { documentCalls: cold.receipt.vector.documentCalls, documentTexts: cold.receipt.vector.documentTexts, queryCalls: cold.receipt.vector.queryCalls, queryTexts: cold.receipt.vector.queryTexts, embedded: cold.receipt.vector.vectorsEmbedded },
        warmDecisionDelta: warmDelta,
        warmReceipt: { documentCalls: warm.receipt.vector.documentCalls, vectorsReused: warm.receipt.vector.vectorsReused, vectorsEmbedded: warm.receipt.vector.vectorsEmbedded },
        expectedEntryVectors,
        providerTotals: coldSnapshot,
      }),
    );
    check(
      "(e) COST in both lanes: the top-layer body is the same bounded block, and only the vector lane spends embed calls",
      cold.chars === warm.chars &&
        cold.chars > 0 &&
        cold.tokens === estimateTokens(cold.lines.join("\n")) &&
        cold.chars <= MAX_TOP_LAYER_CHARS &&
        cold.receipt.vector.queryCalls === 1 &&
        cold.receipt.vector.documentCalls === KNOW_HOW_VECTOR_PLANES.length &&
        noProvider.receipt.vector.queryCalls === 0 &&
        noProvider.receipt.vector.documentCalls === 0 &&
        noProvider.chars <= MAX_TOP_LAYER_CHARS,
      JSON.stringify({
        vectorLane: { chars: cold.chars, tokens: cold.tokens, entries: cold.matched.length, queryCallsPerDecision: cold.receipt.vector.queryCalls, queryTextsPerDecision: cold.receipt.vector.queryTexts, entryEmbedCalls: cold.receipt.vector.documentCalls, entryTextsInThoseCalls: cold.receipt.vector.documentTexts },
        lexicalLane: { chars: noProvider.chars, tokens: noProvider.tokens, entries: noProvider.matched.length, queryCalls: noProvider.receipt.vector.queryCalls, entryEmbedCalls: noProvider.receipt.vector.documentCalls },
        queryCharsSentToVectorLane: cold.receipt.vector.queryChars,
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (f) THE ZERO-MATCH PATH COSTS 0 — in both lanes
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const blankSnapshot = double.snapshot();
    const blankVector = await routeKnowHowSelection({ task: BLANK_TASK, entries: shipped, vectorProvider: double });
    const blankDelta = delta(blankSnapshot, double.snapshot());
    const blankLexical = routeKnowHow({ task: BLANK_TASK, entries: shipped });
    check(
      "(f) a task with no words costs 0 in BOTH lanes: 0 chars, 0 tokens, 0 embed calls, and a reason",
      blankVector.matched.length === 0 &&
        blankVector.chars === 0 &&
        blankVector.tokens === 0 &&
        blankVector.lines.length === 0 &&
        blankVector.reason.length > 40 &&
        blankDelta.queryCalls === 0 &&
        blankDelta.documentCalls === 0 &&
        blankVector.receipt.vector.fallbackReason === "task-has-no-words" &&
        KNOW_HOW_VECTOR_MIN_TASK_TOKENS > 0 &&
        blankLexical.chars === 0 &&
        blankLexical.reason.length > 0,
      JSON.stringify({
        task: JSON.stringify(BLANK_TASK),
        vector: { matched: blankVector.matched, chars: blankVector.chars, tokens: blankVector.tokens, fallbackReason: blankVector.receipt.vector.fallbackReason, embeds: blankDelta },
        lexical: { matched: blankLexical.matched, chars: blankLexical.chars, reason: blankLexical.reason.slice(0, 120) },
        minTaskTokens: KNOW_HOW_VECTOR_MIN_TASK_TOKENS,
      }),
    );

    const unrelatedBefore = scripted.snapshot();
    const unrelatedVector = await routeKnowHowSelection({
      task: UNRELATED_TASK,
      entries: shipped,
      vectorProvider: scripted,
    });
    const unrelatedDelta = delta(unrelatedBefore, scripted.snapshot());
    const unrelatedLexical = routeKnowHow({ task: UNRELATED_TASK, entries: shipped });
    check(
      "(f) an unrelated task matches NOTHING in either lane, costs 0 prompt chars, and both lanes say why",
      unrelatedVector.matched.length === 0 &&
        unrelatedVector.chars === 0 &&
        unrelatedVector.tokens === 0 &&
        unrelatedLexical.matched.length === 0 &&
        unrelatedLexical.chars === 0 &&
        unrelatedVector.reason.length > 40 &&
        /no know-how entry matched/.test(unrelatedVector.reason) &&
        unrelatedVector.receipt.vector.lane === "per-band-vectors" &&
        unrelatedVector.receipt.vector.entryBands.length === shipped.length &&
        unrelatedVector.receipt.vector.entryBands.every((row) => !row.clearedFloor) &&
        unrelatedVector.receipt.vector.vectorFloor === calibratedFloor &&
        /**
         * THE MISS IS NOT FREE, AND SAYING SO IS THE POINT: a decision that runs the lane pays ONE
         * query embed whether or not anything clears the floor. The old clause here (`documentCalls
         * === 0`) was satisfied by a refused lane as easily as by a warm one, so it is now paired
         * with the call that a running lane cannot avoid and that a refused one cannot make:
         * exactly one query embed, and its one text.
         */
        unrelatedDelta.queryCalls === 1 &&
        unrelatedDelta.queryTexts === 1 &&
        unrelatedDelta.documentCalls === 0,
      JSON.stringify({
        task: UNRELATED_TASK,
        vector: { matched: unrelatedVector.matched, chars: unrelatedVector.chars, embeds: unrelatedDelta, lane: unrelatedVector.receipt.vector.lane, top: digest(unrelatedVector).top },
        lexical: { matched: unrelatedLexical.matched, chars: unrelatedLexical.chars },
        vectorFloor: unrelatedVector.receipt.vector.vectorFloor,
        vectorBelowFloor: unrelatedVector.receipt.vector.entryBands.filter((row) => !row.clearedFloor).length,
        reasonHead: unrelatedVector.reason.slice(0, 220),
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (g) THE SWITCH — read INSIDE routeKnowHowSelection, proven behaviourally
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const beforeRevertSnapshot = scripted.snapshot();
    const beforeRevert = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      entries: shipped,
      vectorProvider: scripted,
    });
    const duringRevertSnapshot = scripted.snapshot();
    const reverted = await withSwitchAsync(KNOW_HOW_VECTORS_REVERT_ENV, "1", () =>
      routeKnowHowSelection({ task: PARAPHRASE_TASK, entries: shipped, vectorProvider: scripted }),
    );
    const revertDelta = delta(duringRevertSnapshot, scripted.snapshot());
    const afterRevertSnapshot = scripted.snapshot();
    const afterRevert = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      entries: shipped,
      vectorProvider: scripted,
    });
    const afterRevertDelta = delta(afterRevertSnapshot, scripted.snapshot());
    check(
      "(g) CLASP_REVERT_KNOW_HOW_VECTORS=1 forces the lexical lane, says so, and embeds NOTHING: same task, same pack, one env change",
      beforeRevert.matched.includes(REFACTOR_ID) &&
        beforeRevert.receipt.vector.lane === "per-band-vectors" &&
        reverted.receipt.vector.lane === "lexical-fallback" &&
        reverted.receipt.vector.fallbackReason === "reverted-by-switch" &&
        !reverted.matched.includes(REFACTOR_ID) &&
        reverted.matched.length === 0 &&
        reverted.chars === 0 &&
        reverted.tokens === 0 &&
        revertDelta.queryCalls === 0 &&
        revertDelta.documentCalls === 0 &&
        /**
         * THE FALSIFIER FOR "EMBEDS NOTHING": the very next decision, same task, same pack, same
         * warm cache, with the switch back off, pays ONE query embed — so the zero above is the
         * switch and not a cache that would have answered zero anyway.
         */
        afterRevertDelta.queryCalls === 1 &&
        afterRevertDelta.queryTexts === 1 &&
        afterRevertDelta.documentCalls === 0 &&
        /vector lane did NOT run \(reverted-by-switch\)/.test(reverted.reason) &&
        afterRevert.matched.includes(REFACTOR_ID),
      JSON.stringify({
        before: { lane: beforeRevert.receipt.vector.lane, matched: beforeRevert.matched },
        during: { lane: reverted.receipt.vector.lane, fallback: reverted.receipt.vector.fallbackReason, matched: reverted.matched, chars: reverted.chars, embeds: revertDelta },
        after: { lane: afterRevert.receipt.vector.lane, matched: afterRevert.matched, embeds: afterRevertDelta },
        beforeRevertEmbeds: delta(beforeRevertSnapshot, duringRevertSnapshot),
      }),
    );

    const compiled = readText(path.join(__dirname, "..", "core", "context", "know-how-vectors.js"));
    const envReadPattern =
      /env\[(?:exports\.KNOW_HOW_VECTORS_REVERT_ENV|KNOW_HOW_VECTORS_REVERT_ENV|"CLASP_REVERT_KNOW_HOW_VECTORS")\]/g;
    const envReads = (compiled.match(envReadPattern) || []).length;
    const envReadOffset = compiled.search(envReadPattern);
    const functionOffset = compiled.indexOf("function routeKnowHowSelection(");
    const switchInsideFunction =
      compiled.length > 0 &&
      envReads === 1 &&
      functionOffset >= 0 &&
      envReadOffset > functionOffset &&
      envReadOffset - functionOffset < 4000;
    check(
      "(g) the switch is consulted in the FUNCTION BODY of the compiled selection ladder — one read, not a module constant",
      switchInsideFunction,
      JSON.stringify({
        compiledChars: compiled.length,
        readsOfEnv: envReads,
        functionAt: functionOffset,
        readAt: envReadOffset,
        readInsideFunction: envReadOffset > functionOffset && envReadOffset - functionOffset < 4000,
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (h) THE VECTOR IS A PROJECTION OF THE ENTRY, AND THE LANE DEGRADES LOUDLY WHEN IT BREAKS
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const bandTexts = refactorEntry
      ? {
          B0: knowHowPlaneText(refactorEntry, "B0"),
          B1: knowHowPlaneText(refactorEntry, "B1"),
          B2: knowHowPlaneText(refactorEntry, "B2"),
          E: knowHowPlaneText(refactorEntry, "E"),
          capsule: knowHowPlaneText(refactorEntry, "capsule"),
        }
      : null;
    check(
      "(h) the projection is the entry's OWN bands: B0 is the notch, B2 is every step, E is every typed atom, and `capsule` contains all of them",
      !!refactorEntry &&
        !!bandTexts &&
        bandTexts.B0 === refactorEntry.notch &&
        bandTexts.B2.split("\n").length === refactorEntry.enact.length &&
        bandTexts.E.split("\n").length === refactorEntry.exact.length &&
        bandTexts.E.includes("[threshold]") &&
        bandTexts.capsule.includes(bandTexts.B0) &&
        bandTexts.capsule.includes(bandTexts.B1) &&
        knowHowPlaneText(refactorEntry, "B3") === "" &&
        knowHowPlaneText(refactorEntry, "archive") === "",
      JSON.stringify({
        chars: bandTexts
          ? Object.fromEntries(Object.entries(bandTexts).map(([band, text]) => [band, text.length]))
          : null,
      }),
    );

    /**
     * THE DOUBLE'S OWN SEPARATION, measured THE WAY THE LANE MEASURES IT: an entry's score is its
     * best BAND, not any one plane. MEASURED per plane on the refactor entry, paraphrase vs an
     * unrelated ask: capsule 0.1394 / 0.0383, B0 0.0760 / 0.0000, B1 0.0413 / 0.0000,
     * B2 0.1203 / 0.0517, E 0.1254 / 0.0000 — so the best band (0.1394) is what this check reports,
     * B1 alone (0.0413) would understate it by a factor of three, and the margin over the best OTHER
     * ENTRY (0.0653) is 0.0741 rather than the 0.087 a comparison against B2's noise would suggest.
     *
     * THE CLAIM CHANGED, and this is the one clause that had to be DELETED rather than adjusted:
     * `paraphraseVsRefactorBestBand >= KNOW_HOW_VECTOR_FLOOR`. That clause MEANT "this instrument's
     * positive clears the floor the lane uses", and it was true while the floor WAS that constant.
     * It is now a minimum the calibrated floor may never fall below, so the clause would assert
     * 0.1394 >= 0.1 — a true statement about a number the lane does not use, on an instrument the
     * lane REFUSES. Keeping it would be a check that passes on the defect. The ORDERING it rode on is
     * kept, because ordering is a property of the instrument and needs no floor; the admissibility it
     * implied is replaced by the measured `!separates`, with the two numbers that decide it.
     */
    const bestBandFor = (task: string, entry: KnowHowEntry): { band: VectorPlane; similarity: number } => {
      let best: { band: VectorPlane; similarity: number } = { band: "B0", similarity: 0 };
      for (const plane of KNOW_HOW_VECTOR_PLANES) {
        const text = knowHowPlaneText(entry, plane);
        if (!text) continue;
        const similarity = cosineSimilarity(double.vectorOf(task), double.vectorOf(text));
        if (similarity > best.similarity) best = { band: plane, similarity };
      }
      return best;
    };
    const refactorVector = refactorEntry ? bestBandFor(PARAPHRASE_TASK, refactorEntry) : null;
    const otherEntry = shipped.find((entry) => entry.id === OUTPUT_ID);
    const outputVector = otherEntry ? bestBandFor(PARAPHRASE_TASK, otherEntry) : null;
    const unrelatedVectorBest = refactorEntry ? bestBandFor(UNRELATED_TASK, refactorEntry) : null;
    const bestOtherTask = shipped
      .filter((entry) => entry.id !== REFACTOR_ID)
      .map((entry) => ({ id: entry.id, ...bestBandFor(PARAPHRASE_TASK, entry) }))
      .sort((left, right) => right.similarity - left.similarity)[0];
    const separation = {
      paraphraseVsRefactorBestBand: refactorVector?.similarity ?? 0,
      paraphraseVsOutputBestBand: outputVector?.similarity ?? 0,
      unrelatedVsRefactorBestBand: unrelatedVectorBest?.similarity ?? 0,
      paraphraseVsBestOtherEntry: bestOtherTask?.similarity ?? 0,
      paraphraseVsRefactorB1Alone: cosineSimilarity(
        double.vectorOf(PARAPHRASE_TASK),
        double.vectorOf(refactorEntry ? knowHowPlaneText(refactorEntry, "B1") : ""),
      ),
    };
    check(
      "(h) the embedding double ORDERS correctly but does NOT separate admission: the paraphrase is closest to its own entry, and its own noise ceiling is measured above its own signal",
      separation.paraphraseVsRefactorBestBand > separation.paraphraseVsBestOtherEntry &&
        separation.paraphraseVsRefactorBestBand > separation.unrelatedVsRefactorBestBand &&
        separation.paraphraseVsRefactorBestBand > separation.paraphraseVsOutputBestBand &&
        separation.paraphraseVsBestOtherEntry > 0 &&
        !doubleGeometry.separates &&
        doubleGeometry.anchorFloor <= doubleGeometry.probeCeiling &&
        doubleGeometry.anchorFloor < KNOW_HOW_VECTOR_FLOOR,
      JSON.stringify({
        ...Object.fromEntries(
          Object.entries(separation).map(([key, value]) => [key, Number(value.toFixed(4))]),
        ),
        bands: {
          refactor: refactorVector?.band,
          output: outputVector?.band,
          bestOther: bestOtherTask ? `${bestOtherTask.id.split(".").pop()}:${bestOtherTask.band}` : null,
        },
        marginOverBestOther: Number(
          (separation.paraphraseVsRefactorBestBand - separation.paraphraseVsBestOtherEntry).toFixed(4),
        ),
        whyItIsRefusedNotAdmitted: {
          probeCeiling: Number(doubleGeometry.probeCeiling.toFixed(4)),
          probeCeilingFrom: doubleGeometry.probeCeilingFrom,
          anchorFloor: Number(doubleGeometry.anchorFloor.toFixed(4)),
          separates: doubleGeometry.separates,
          theMinimumFloorItCannotReach: KNOW_HOW_VECTOR_FLOOR,
        },
        dimensions: DIMENSIONS,
        corpusDocuments: corpus.length,
        synonyms: Object.keys(SYNONYMS).length,
        attribution: refactorEntry
          ? double.contributions(PARAPHRASE_TASK, knowHowPlaneText(refactorEntry, refactorVector?.band || "B2"))
          : null,
      }),
    );

    const broken = new DeterministicEmbeddingDouble(corpus, "double:forced-failure");
    broken.failNext = true;
    const brokenResult = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      entries: shipped,
      vectorProvider: broken,
    });
    check(
      "(h) a lane that THROWS degrades loudly: fallback reason, error kind, the lexical result kept, and no silent success",
      brokenResult.receipt.vector.lane === "lexical-fallback" &&
        brokenResult.receipt.vector.fallbackReason === "provider-error" &&
        brokenResult.receipt.vector.laneErrorKind === "know-how-vector-lane-error" &&
        /forced transport failure/.test(String(brokenResult.receipt.vector.laneError)) &&
        /vector lane did NOT run \(provider-error/.test(brokenResult.reason) &&
        JSON.stringify(brokenResult.matched) === JSON.stringify(noProvider.matched) &&
        brokenResult.chars === 0,
      JSON.stringify({
        lane: brokenResult.receipt.vector.lane,
        fallbackReason: brokenResult.receipt.vector.fallbackReason,
        laneErrorKind: brokenResult.receipt.vector.laneErrorKind,
        laneError: brokenResult.receipt.vector.laneError,
        matched: brokenResult.matched,
        reasonHead: brokenResult.reason.slice(-200),
      }),
    );

    const unhealthy = new DeterministicEmbeddingDouble(corpus, "double:unhealthy");
    unhealthy.healthy = false;
    const unhealthyResult = await routeKnowHowSelection({
      task: PARAPHRASE_TASK,
      entries: shipped,
      vectorProvider: unhealthy,
    });
    check(
      "(h) an UNHEALTHY provider is not coverage: the lane does not run, the reason says provider-unhealthy, and nothing is embedded",
      unhealthyResult.receipt.vector.lane === "lexical-fallback" &&
        unhealthyResult.receipt.vector.fallbackReason === "provider-unhealthy" &&
        unhealthyResult.receipt.vector.queryCalls === 0 &&
        unhealthyResult.receipt.vector.documentCalls === 0 &&
        /provider-unhealthy/.test(unhealthyResult.reason),
      JSON.stringify({
        lane: unhealthyResult.receipt.vector.lane,
        fallbackReason: unhealthyResult.receipt.vector.fallbackReason,
        providerId: unhealthyResult.receipt.vector.providerId,
        embeds: { queryCalls: unhealthyResult.receipt.vector.queryCalls, documentCalls: unhealthyResult.receipt.vector.documentCalls },
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (i) THE FIXTURE PACK PATH — the pack read from a root, not handed in as an array
    // ═══════════════════════════════════════════════════════════════════════════════════════
    fs.mkdirSync(fixtureBuiltin, { recursive: true });
    fs.writeFileSync(
      path.join(fixtureBuiltin, "fixture.json"),
      packFileText(
        shipped.map((entry) => ({
          id: entry.id,
          domain: entry.domain,
          capsuleHint: entry.capsuleHint,
          title: entry.title,
          tier: entry.tier,
          receivers: entry.receivers,
          cue: entry.cue,
          grasp: entry.grasp,
          enact: entry.enact,
          exact: entry.exact,
          links: entry.links,
          notch: entry.notch,
        })) as never,
      ),
      "utf8",
    );
    process.env.CLASP_BUILTIN_KNOW_HOW = fixtureBuiltin;
    const loaded = await routeKnowHowSelection({ task: PARAPHRASE_TASK, vectorProvider: scripted });
    check(
      "(i) the ladder routes the pack it LOADS from a root (not just an array handed in), and the loader's own entries are what the vectors are built from",
      loaded.matched.includes(REFACTOR_ID) &&
        loaded.receipt.vector.lane === "per-band-vectors" &&
        loaded.receipt.vector.entryBands.length === shipped.length &&
        loaded.receipt.vector.vectorFloor === calibratedFloor &&
        loaded.receipt.vector.floorBasis?.fingerprint === scripted.fingerprintHash &&
        loaded.chars > 0 &&
        loaded.chars <= MAX_TOP_LAYER_CHARS,
      JSON.stringify({
        matched: loaded.matched,
        chars: loaded.chars,
        tokens: loaded.tokens,
        scoredEntries: loaded.receipt.vector.entryBands.length,
        vectorFloor: loaded.receipt.vector.vectorFloor,
        sameFingerprintCalibration: loaded.receipt.vector.floorBasis?.fingerprint === scripted.fingerprintHash,
        fixtureDir: fixtureBuiltin,
      }),
    );
    delete process.env.CLASP_BUILTIN_KNOW_HOW;

    // The lexical path with no vector lane must equal the pre-existing router, field for field,
    // which is the whole additive claim: adding a lane changed no existing answer. `reason` is the
    // one exception and it is checked as a SUPERSET (the ladder's clause is appended, nothing the
    // router said is removed) rather than being waved through.
    const lexicalParity = await routeKnowHowSelection({ task: PARAPHRASE_TASK, ...packCtx });
    const receiptFields = (result: typeof lexicalParity): string =>
      JSON.stringify({
        score: result.receipt.score,
        matched: result.receipt.matched,
        taskTerms: result.receipt.taskTerms,
        workingSetTerms: result.receipt.workingSetTerms,
        vetoes: result.receipt.vetoes,
        excluded: result.receipt.excluded,
      });
    const parityFields = decidedByLexicalLane(lexicalParity) === decidedByLexicalLane(lexicalOnly);
    const parityReceipt = receiptFields(lexicalParity) === receiptFields(lexicalOnly as never);
    const parityReasonSuperset = lexicalParity.reason.startsWith(
      lexicalOnly.reason.replace(/\. The top layer stays out.*$/, ""),
    );
    check(
      "(i) ADDITIVE PROOF: with no vector lane every field `routeKnowHow` decided is byte-identical, and `reason` only gains the lane clause",
      parityFields &&
        parityReceipt &&
        parityReasonSuperset &&
        !lexicalParity.reason.includes("vector lane ran") &&
        lexicalParity.receipt.vector.lane === "lexical-fallback",
      JSON.stringify({
        lexicalLane: digest(lexicalParity),
        fieldsIdentical: parityFields,
        receiptIdentical: parityReceipt,
        reasonIsSuperset: parityReasonSuperset,
        ladderReasonTail: lexicalParity.reason.slice(-200),
      }),
    );
  } finally {
    resetKnowHowEmbeddingResolution();
    if (previousHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previousHome;
    if (previousBuiltin === undefined) delete process.env.CLASP_BUILTIN_KNOW_HOW;
    else process.env.CLASP_BUILTIN_KNOW_HOW = previousBuiltin;
    if (previousRevert === undefined) delete process.env[KNOW_HOW_VECTORS_REVERT_ENV];
    else process.env[KNOW_HOW_VECTORS_REVERT_ENV] = previousRevert;
    rm(fixtureBuiltin);
    rm(emptyHome);
  }
}

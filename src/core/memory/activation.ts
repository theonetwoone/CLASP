/**
 * Sparse activation routing over capsules — the harness-level form of a
 * mixture-of-experts gate (DeepSeek-V3/R1 activate a few experts per token;
 * CLASP should activate a few capsules per task).
 *
 * WHAT IS SPARSE HERE
 * -------------------
 * Serving used to rank the whole approved store by lexical/semantic score and
 * then let the token budget cut the tail. That is dense: every approved capsule
 * is a candidate for every task, and what a task receives is decided by a score
 * threshold and a budget, not by the knowledge's own activation contract.
 *
 * The three parts of the gate:
 *   1. TRIGGER KEYS — canonical keys derived from a capsule's OWN declared B0
 *      activation contract (`trigger` = cue, its declared scope clause, and its
 *      declared exclusions). Normalised with the same tokenizer the memory lane
 *      already uses (`tokenize` in `capsule.ts`), deduplicated, and bounded per
 *      capsule. No topic keyword table exists anywhere in this file: a key is
 *      only ever a token (or a two-token phrase) that the capsule itself wrote.
 *   2. ACTIVATION INDEX — key → capsule ids over APPROVED capsules only, rebuilt
 *      incrementally and cached in memory, with its cost reported (build time,
 *      keys, heap bytes per capsule, store revision).
 *   3. routeCapsules(task) — one deterministic decision plus a receipt: the
 *      matched keys, the activated capsules and which keys each matched, every
 *      candidate that did NOT activate with the reason why, the cap applied and
 *      how many candidates were considered.
 *
 * ANTI-TRIGGERS ARE EXCLUSIONS (the negative-expert analogue). A capsule whose
 * declared exclusion matches the task must be excluded and REPORTED as excluded,
 * never silently dropped and never merely outranked.
 *
 * THE CAP IS THE SPARSITY. `DEFAULT_ACTIVATION_CAP` capsules ride in one prompt;
 * everything above it stays reachable through `memory_map` / `memory_open`,
 * because activation decides what is SERVED, never what EXISTS or what is
 * readable by id. Nothing in this module mutates a capsule, approves, promotes,
 * embeds, or calls a model: the path is pure lexical matching over declared
 * keys, so it is cheap and bit-for-bit reproducible.
 *
 * LOAD BALANCING (the auxiliary loss analogue) — `opts.balance`
 * -------------------------------------------------------------
 * A hard cap over a purely lexical router starves experts: a capsule whose cue is
 * lexically similar to a busier one loses every time. DeepSeek answers that with
 * an AUXILIARY, LOSS-FREE balancing term — it shapes which experts fill the cap
 * without replacing the routing signal. This module does the same, with two hard
 * floor rules that make it impossible for the term to become the routing signal:
 *
 *   1. FLOOR — key evidence. Balancing may NEVER displace a candidate whose key
 *      evidence is strictly stronger (`activationHits`, then matched-key
 *      specificity). Only candidates that are EQUAL on both may be reordered, and
 *      a capsule whose keys did not match at all is not a candidate in the first
 *      place, so balancing can never fill a cap slot with a keyless capsule.
 *   2. REPORT — a balanced choice is never presented as a relevance choice. When
 *      the tie-break decides a served position the receipt records
 *      `balance.tieBreakDecided: true` plus the displacing/displaced pair, and the
 *      rendered line says the ordering was a load-balancing choice, not key
 *      evidence.
 *
 * The counters it reads live in `memory/exposure.ts`'s bounded activation window
 * (`.clasp/cache/capsule-activation-balance.json`), which is a DIFFERENT store
 * from `capsule-exposure.json`: exposure counts "was placed in a prompt" and is
 * never read back by a serve, while this one counts "was eligible to route vs was
 * activated" and is read back here on purpose. With no window at all the term is
 * a documented no-op (`balance.state === "no-history"`), never a guess, and
 * balancing is written into that window after the decision is frozen, so one
 * `routeCapsules` call is a pure function of the counters it read at entry.
 *
 * REASONS ARE CLOSED-SET so a receipt can be diffed: if a candidate is not
 * activated it is because of one of the reasons in `ActivationSkipReason`.
 */

import { createHash } from "node:crypto";
import {
  Capsule,
  capsuleStatus,
  termHit,
  tokenize,
  type CapsuleStatus,
} from "./capsule";
import {
  BALANCE_STARVATION_MIN_ELIGIBLE,
  BALANCE_STARVATION_RATIO,
  readActivationLedger,
  recordActivationOutcome,
  renderActivationBalance,
  type ActivationLedger,
} from "./exposure";
import type { MemoryBackend } from "./store";

/**
 * Hard activation cap (sparsity), in capsules per activation decision.
 *
 * Justification is arithmetic, not taste. A capsule activated at the serving
 * depth of a non-audit intent renders its cue + grasp (+ enact for
 * skill/concept): measured on this store at 176–700 chars, ~350 typical
 * (750 chars at harden with B3, 1 900+ at audit). The MEMORY block's budget is
 * `memoryTokenBudget` in `context/compiler.ts`: min(1500, window/16) tokens,
 * floor 400 — 2 400 chars at a 32k window, 1 600 chars at a 16k window. Four
 * capsules at ~350–450 chars plus the header and the coalition pulls that ride
 * along fit that budget and leave room for the rest of the prompt; five already
 * push a small window over and make the budget the real gate again, which is
 * the dense behaviour this module exists to replace.
 *
 * It is deliberately a constant, not a config dial: an activation cap that can
 * be widened invisibly is not a cap. Callers may lower it per call
 * (`opts.cap`), never raise it past `MAX_ACTIVATION_CAP`.
 */
export const DEFAULT_ACTIVATION_CAP = 4;

/** Upper bound a caller may request. Beyond this the serve is no longer sparse. */
export const MAX_ACTIVATION_CAP = 8;

/**
 * ALWAYS-SERVED SHARED SET — the shared expert (DeepSeek spec §4a).
 *
 * A capsule with an explicit `alwaysServe: true` is served on EVERY task,
 * whether or not any of its declared B0 keys matched, because it carries
 * standing context instead of a task fact: invariants, the house STANDARD, the
 * active task contract's own constraints. DeepSeekMoE keeps one shared expert
 * permanently active next to the routed ones for exactly this reason.
 *
 * THE CAP IS MANDATORY AND SEPARATE. An unbounded always-served set is a dense
 * serve wearing a router's clothes: with enough flagged rows the prompt is the
 * whole store again. So the set rides under its own cap — never the relevance
 * `DEFAULT_ACTIVATION_CAP`, which it must not consume — and a row over the cap
 * is REPORTED as over it rather than silently dropped.
 *
 * It is deliberately a constant, not a config dial, for the same reason the
 * relevance cap is: a cap that can be widened invisibly is not a cap.
 */
export const DEFAULT_ALWAYS_SERVED_CAP = 2;

/** Upper bound a caller may request for the always-served set. */
export const MAX_ALWAYS_SERVED_CAP = 4;

/** Bounded keys per capsule (keeps the index small; the capsule's own contract wins the first slots). */
export const MAX_KEYS_PER_CAPSULE = 24;

/** Keys shorter than this are not activation evidence (2-char tokens hit almost any task). */
export const MIN_KEY_CHARS = 3;

/**
 * How the auxiliary load-balancing term behaves on a route.
 *
 *  - `tie-break` (default) — least-activated-first among candidates whose key
 *    evidence is EXACTLY equal, plus starvation reporting. A capsule with
 *    strictly stronger evidence is never displaced, and a capsule whose keys did
 *    not match is never activated.
 *  - `off` — the term is not applied. The receipt still carries the state and the
 *    window numbers (`balance.state === "off"`), so "balancing did not run" is
 *    visible rather than implied by silence.
 *
 * There is deliberately no `force`/`explore` mode: a router that may promote a
 * weaker key match to fill a cap slot is no longer routing on the capsule's own
 * declaration, and this file will not grow that switch.
 */
export type ActivationBalanceMode = "tie-break" | "off";

/**
 * How many times a candidate must have been ELIGIBLE (its own keys matched the
 * task) before "never activated" is starvation rather than one unlucky task.
 * The thresholds themselves live in `exposure.ts` next to the window they judge,
 * and are re-exported here so a caller reads them from the routing module.
 */
export { BALANCE_STARVATION_MIN_ELIGIBLE, BALANCE_STARVATION_RATIO };

/** Starved candidates the receipt lists (bounded; the window itself is bounded). */
export const MAX_STARVATION_REPORTED = 16;

/**
 * The tie-break's scale, in activation events.
 *
 * The term compares `activationScore` = `activated / (activated + horizon)`
 * instead of raw activation counts. That is not decoration: with raw counts a
 * capsule that is served once can immediately become "the more activated one" and
 * the tied pair flips on every call — the same counters would not produce the same
 * order twice, and the term would oscillate instead of exploring. A bounded
 * saturating score gives the preference inertia (in this store, 13 activations
 * against a clean capsule still loses, so a starved capsule stays preferred for
 * many routes after it finally activates), while still ordering two candidates
 * that differ materially in load. The horizon is a constant, not a dial.
 */
export const BALANCE_ACTIVATION_HORIZON = 64;

/**
 * The tie-break's comparison value: bounded, monotone in `activated`, and
 * INTEGER-SCALED so the comparison is exact arithmetic with no float edge cases.
 */
export function activationScore(counters: ActivationCounterView): number {
  const activated = Math.max(0, Math.floor(Number(counters.activated) || 0));
  return Math.round((activated / (activated + BALANCE_ACTIVATION_HORIZON)) * 1_000_000_000);
}

/** A capsule's routing history as the tie-break reads it: counts, nothing else. */
export interface ActivationCounterView {
  eligible: number;
  activated: number;
  /** Eligibility counter at its last activation ("matches since it was let through" = eligible - this). */
  lastActivatedEligible: number;
}

export interface ActivationStarvationEntry {
  id: string;
  /** Routing decisions in the window where this capsule's keys matched the task. */
  eligible: number;
  /** Of those, how many the cap activated. */
  activated: number;
  /** `eligible >= BALANCE_STARVATION_MIN_ELIGIBLE && activated < eligible * BALANCE_STARVATION_RATIO`. */
  starved: boolean;
  /** Activation keys that matched the task on THIS route. */
  keyHits: number;
  /** Evidence strength on this route (matched activating keys, then specificity). */
  evidence: number;
  specificity: number;
  /** Why it did not activate on this route, when it matched keys and still lost. */
  excludedReason?: ActivationSkipReason;
  /**
   * Prose for a losing route the closed reason set cannot express (e.g. it is
   * starving but activated this time, so it is carrying history rather than
   * losing to it). Never a substitute for `excludedReason`.
   */
  excludedNote?: string;
}

export interface ActivationBalanceReceipt {
  mode: ActivationBalanceMode;
  /**
   *  - `no-history` — the window is empty: balancing is a documented NO-OP (it
   *    never guesses a preference from nothing);
   *  - `off` — not applied on this route;
   *  - `no-ties` — applied, but no two candidates were equal on key evidence, so
   *    the term could not move anything;
   *  - `applied` — at least one tie was considered (and possibly decided).
   */
  state: "no-history" | "off" | "no-ties" | "applied";
  reason: string;
  /** Routing decisions in the window at the time this route read it. */
  windowSize: number;
  /** Candidates in this route whose own keys matched (the counters' denominator). */
  eligibleObserved: number;
  activatedObserved: number;
  /** Eligible candidates that were carrying history this route read. */
  withHistory: number;
  /** Candidates equal on key evidence (count > 1 means the tie-break could decide). */
  tiedCandidates: number;
  /** Window-cumulative tie observations (before this route's own write). */
  tieObservations: number;
  /** Window-cumulative times the term actually decided a served position. */
  tieDecisions: number;
  tieBreakApplied: boolean;
  /** True when the term ordered a SERVED position differently than key evidence alone would. */
  tieBreakDecided: boolean;
  /** The less-activated candidate that took the slot. */
  displacing?: string;
  /** The candidate that lost the tied slot (same key evidence, more activations). */
  displaced?: string;
  /** Rule 1 held: balancing did not displace strictly stronger key evidence. */
  floorRuleApplied: boolean;
  /** Set when the floor rule is the reason nothing was reordered. */
  floorRuleReason?: string;
  /** Candidates that matched keys and twice-or-more failed to activate. */
  starving: ActivationStarvationEntry[];
  /** Starvation is reported for the receipt's candidates; true when at least one is starving. */
  starvationReported: boolean;
}

/**
 * Framing words that survive `tokenize` but carry no activation meaning.
 *
 * This is deliberately NOT a topic list: nothing here names a domain. These are
 * the words an activation contract uses to TALK ABOUT itself ("while…", "when…",
 * "need to…", "the …"), which would otherwise make every capsule's cue look
 * similar to every task. A word is only dropped because it is sentence
 * scaffolding, never because of what it is about.
 */
const CONTRACT_FRAMING_WORDS = new Set([
  "when", "whenever", "while", "whilst", "where", "wherever",
  "need", "needs", "needed", "needing",
  "want", "wants", "wanted",
  "must", "should", "shall", "may", "might",
  "use", "uses", "used", "using", "user", "users",
  "also", "then", "than", "such", "same", "other", "others",
  "into", "onto", "from", "over", "under", "after", "before", "during", "between",
  "its", "their", "there", "here", "these", "those", "them", "they",
  "has", "have", "had", "was", "were", "are", "been", "being",
  "does", "did", "doing", "done", "can", "cannot", "only", "very", "just",
  "not", "never", "without", "unless", "except", "avoid", "excluding", "exclude",
  "instead", "rather", "scope", "context", "applies", "applicable", "relevant",
]);

/** Cache entries kept in memory (one per store revision seen). */
const MAX_CACHED_INDEXES = 8;

/**
 * The longest declared phrase key the derivation admits, in tokens.
 *
 * Spec §1: Engram reads short n-gram keys up to four tokens
 * (`engram_max_ngram_size` 4). This router derived single tokens and two-token
 * phrases only, so a capsule could not declare a key longer than a bigram — the
 * gap the alignment record measured twice. Longer keys are strictly better
 * evidence when they exist: the sort below ranks by key length, so a four-token
 * phrase the capsule wrote outranks the single words inside it.
 *
 * The grounding rule is unchanged and is what keeps this from inventing a phrase:
 * a key is admitted only when the capsule's own clause text literally contains it.
 */
const MAX_PHRASE_TOKENS = 4;
/** Two-token phrases declared inside one clause ("widget alignment"). */
const KEEP_BIGRAMS = true;

// ---------------------------------------------------------------------------
// Declared B0 contract: clauses, polarity, keys
// ---------------------------------------------------------------------------

/** Which declared B0 field a key came from. Never a topic table. */
export type TriggerKeyOrigin = "cue" | "scope" | "exclusion";

export type TriggerKeyPolarity = "activating" | "excluding";

export interface TriggerKey {
  /** Normalised key, exactly as indexed. */
  key: string;
  polarity: TriggerKeyPolarity;
  origin: TriggerKeyOrigin;
  /** Position of the key in the capsule's own B0 text (stable tie-break). */
  order: number;
}

export interface CapsuleTriggerKeys {
  id: string;
  /** Keys, bounded and deduplicated. */
  keys: TriggerKey[];
  /** Activating keys only. */
  activationKeys: string[];
  /** Declared exclusions (anti-triggers) only. */
  exclusionKeys: string[];
  /** Declared cue tokens seen (diagnostic; the raw material of `cue` keys). */
  cueTokenCount: number;
  /** Declared scope tokens seen. */
  scopeTokenCount: number;
  /** Declared exclusion tokens seen. */
  exclusionTokenCount: number;
  /** True when the capsule declared no usable key at all. */
  unroutable: boolean;
  /** Set when the contract is too large for `MAX_KEYS_PER_CAPSULE`. */
  truncated?: { declared: number; kept: number };
}

/**
 * Exclusion markers, matched against the WHOLE clause. A clause is read as an
 * exclusion when the capsule's own cue/scope text marks it as one — this is the
 * capsule's declaration, not a classifier and not a list of topics.
 */
const EXCLUSION_CLAUSE_PATTERNS: RegExp[] = [
  /\bnot\s+(?:for|when|about|applicable|relevant|intended|used|used\s+for|the)\b/,
  /\bdo(?:es)?\s+not\b/,
  /\bdon'?t\b/,
  /\bnever\b/,
  /\bavoid\b/,
  /\bexclud(?:e|es|ed|ing)\b/,
  /\bexcept\b/,
  /\bunless\b/,
  /\brather\s+than\b/,
  /\binstead\s+of\b/,
  /\bonly\s+if\s+not\b/,
  /\bno\s+longer\b/,
  /\bwithout\b/,
  /\banti[-\s]?trigger\b/,
];

/** Scope markers: the capsule declaring WHERE/WHICH it applies. */
const SCOPE_CLAUSE_PATTERNS: RegExp[] = [
  /\bscope\s*[:=]/,
  /\bapplies\s+(?:to|when|only)\b/,
  /\bonly\s+(?:when|for|in|on|if|applies)\b/,
  /\bwithin\b/,
  /\bcontext\s*[:=]/,
];

interface DeclaredClause {
  text: string;
  origin: TriggerKeyOrigin;
  polarity: TriggerKeyPolarity;
}

/** Split a declared B0 text into clauses: punctuation and coordinating markers. */
function splitClauses(text: string): string[] {
  return String(text ?? "")
    .split(/[;|•·\n\r]+|\s+[—–-]\s+|\s+(?:but|however|yet|whereas|while)\s+/i)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/**
 * The B0 activation contract as the capsule declared it.
 *
 * `trigger` is the canonical Cue (B0). Its clauses are split into the part that
 * says WHEN THIS FIRES (`cue`), the part that declares where it applies
 * (`scope`), and the part that says when it must NOT fire (`exclusion` — the
 * anti-trigger). A clause is only ever exclusion/scope because the capsule's own
 * words say so.
 */
export function declaredActivationContract(capsule: Capsule): DeclaredClause[] {
  const clauses = splitClauses(capsule.trigger);
  const out: DeclaredClause[] = [];
  for (const clause of clauses) {
    const isExclusion = EXCLUSION_CLAUSE_PATTERNS.some((rx) => rx.test(clause));
    if (isExclusion) {
      out.push({ text: clause, origin: "exclusion", polarity: "excluding" });
      continue;
    }
    const isScope = SCOPE_CLAUSE_PATTERNS.some((rx) => rx.test(clause));
    out.push({
      text: clause,
      origin: isScope ? "scope" : "cue",
      polarity: "activating",
    });
  }
  return out;
}

/**
 * THE B0 ACTIVATION RECORD — everything that decides WHEN a capsule fires, separated from the
 * payload that decides WHAT it says.
 *
 * Theory (Storage & Trigger §3 directive 2): *"Separate B0 activation records from B1-B3 payload
 * storage so triggers can evolve independently"*, because B0 is "small and independently editable
 * — the whole payload must not become the trigger index". Criticism C1 is the same complaint from
 * the other side: "layers conflate content with access policy".
 *
 * This is a DERIVED view, not a second store: `activationRecordFor` is pure, so there is no
 * migration and no second source of truth to drift. What it buys is that the routing decision can
 * now be taken from B0 alone — `indexCapsules` in `routeCapsules` and `buildIndex` consume records,
 * never capsules — which is what makes "a cue is editable without touching payload bytes"
 * testable rather than asserted.
 *
 * `payloadRefusal` is the one deliberately non-B0 field: an approved-but-unsafe PAYLOAD (a legacy
 * media anchor, corrupt Enact text) must not enter the index even when its cue is perfectly good.
 * It never routes; it only vetoes. Keeping that distinction explicit is the point of naming it.
 */
export interface ActivationRecord {
  /** Identity. */
  id: string;
  /** Fallback alias when a cue declares nothing routable — B0 recall, never the payload. */
  capsuleHint: string;
  /** The cue verbatim — the record's own text, and the denominator of the activation score. */
  cueText: string;
  /** The cue's classified clauses — the derivation input, carried so it is computed once. */
  clauses: DeclaredClause[];
  /** Non-empty cue clauses only. */
  cueKeys: string[];
  /** Declared anti-triggers ("never for this"), same clause grammar as the cue. */
  antiKeys: string[];
  /** Keys derived once from the cue. */
  derived: CapsuleTriggerKeys;
  /**
   * The symbol read head grounds an admission on the capsule's own declared trigger/essence/title.
   * That surface is built where the decision is taken (`symbolSurfaceFor`), never carried here:
   * a payload field is not a B0 field, and this record must provably carry no payload value. The
   * probe asserts exactly that, and names the symbol head as the one payload-reading exception.
   */
  symbolSurface?: never;
  /** Explicit data only — the same membership rule `alwaysServeCandidates` applies. */
  alwaysServe: boolean;
  status: CapsuleStatus;
  kind: string;
  /** Deep-payload veto. Never a routing input. */
  payloadRefusal: string | null;
  /** One hop of the graph read head. */
  relatedIds: string[];
  baseDependencies: string[];
}

/**
 * Derive the B0 activation record for one capsule.
 *
 * Pure and total: a legacy row missing any B0 field yields an empty-but-typed record, which is the
 * behaviour the index already had when it read the capsule directly. The record carries no payload
 * field except `payloadRefusal` — see the interface note for why that one is deliberate.
 */
export function activationRecordFor(capsule: Capsule): ActivationRecord {
  const raw = capsule as unknown as Record<string, unknown>;
  const str = (value: unknown): string => (typeof value === "string" ? value : "");
  const list = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((entry) => String(entry || "")).filter(Boolean) : [];
  const essence = str((raw as { essence?: string }).essence);
  const procedure = str((raw as { procedure?: string }).procedure);
  const record: ActivationRecord = {
    id: String(capsule.id ?? ""),
    capsuleHint: str(raw.capsuleHint).trim(),
    cueText: str(capsule.trigger),
    clauses: declaredActivationContract(capsule),
    cueKeys: [],
    antiKeys: [],
    derived: {
      id: String(capsule.id ?? ""),
      keys: [],
      activationKeys: [],
      exclusionKeys: [],
      cueTokenCount: 0,
      scopeTokenCount: 0,
      exclusionTokenCount: 0,
      unroutable: true,
    },
    // The symbol read head's grounding surface is built at the decision site
    // (`symbolSurfaceFor`), NOT carried here: a payload field is not a B0 field, and the record
    // must provably carry no payload value. Keeping that exception visible at the one head that
    // needs it is better than hiding it in the record.
    alwaysServe: capsule.alwaysServe === true,
    status: capsuleStatus(capsule),
    kind: str(capsule.kind),
    payloadRefusal: payloadSafetyRefusal({ title: str(capsule.title), essence, procedure }),
    relatedIds: list(capsule.relatedIds),
    baseDependencies: list(capsule.baseDependencies),
  };
  record.derived = deriveTriggerKeys(record);
  record.antiKeys = record.derived.exclusionKeys.slice();
  record.cueKeys = record.derived.activationKeys.slice();
  return record;
}

/**
 * Canonical trigger keys for ONE record, derived mechanically from its own declared B0 fields.
 * Deterministic: same record in, same keys in the same order out.
 */
function deriveTriggerKeys(record: ActivationRecord): CapsuleTriggerKeys {
  const clauses = record.clauses;
  const byKey = new Map<string, TriggerKey>();
  let order = 0;
  let cueTokenCount = 0;
  let scopeTokenCount = 0;
  let exclusionTokenCount = 0;

  const add = (raw: string, origin: TriggerKeyOrigin, polarity: TriggerKeyPolarity): void => {
    const key = String(raw ?? "").trim().toLowerCase();
    if (!key) return;
    if (key.length < MIN_KEY_CHARS && !/^[0-9]+$/.test(key)) return;
    // Framing words are not activation evidence: a contract token is dropped only
    // for being sentence scaffolding, never for what it is about.
    if (key.split(" ").every((token) => CONTRACT_FRAMING_WORDS.has(token))) return;
    if (CONTRACT_FRAMING_WORDS.has(key)) return;
    if (byKey.has(key)) return;
    byKey.set(key, { key, polarity, origin, order });
    order += 1;
  };

  for (const clause of clauses) {
    const tokens = tokenize(clause.text);
    // A phrase key is only admitted when the capsule's own clause actually
    // contains it: tokenization drops stopwords, so "seating a widget" must not
    // become the key "seating widget".
    const clauseText = clause.text.toLowerCase().replace(/[^a-z0-9]+/g, " ");
    if (clause.origin === "exclusion") exclusionTokenCount += tokens.length;
    else if (clause.origin === "scope") scopeTokenCount += tokens.length;
    else cueTokenCount += tokens.length;

    for (const token of tokens) {
      // A bare number rarely activates anything on its own; a token that carries
      // a digit plus letters ("b2", "sha256") is specific and stays.
      if (/^[0-9]+$/.test(token)) continue;
      add(token, clause.origin, clause.polarity);
    }
    if (KEEP_BIGRAMS && tokens.length >= 2) {
      // Adjacent CUE tokens only, and every phrase must exist in the capsule's own
      // clause text. Joining across a dropped framing word would invent a phrase
      // the capsule never wrote ("widget seat" out of "widget in the seat"), and a
      // key must be the capsule's own declaration — so a run that contains a
      // framing token, a bare number or a one-character token is skipped rather
      // than re-formed around the gap.
      const longest = Math.min(MAX_PHRASE_TOKENS, tokens.length);
      for (let size = 2; size <= longest; size += 1) {
        for (let i = 0; i + size <= tokens.length; i += 1) {
          const span = tokens.slice(i, i + size);
          if (span.some((token) => /^[0-9]+$/.test(token) || token.length < 2)) continue;
          if (span.some((token) => CONTRACT_FRAMING_WORDS.has(token))) continue;
          const phrase = span.join(" ");
          if (!clauseText.includes(phrase)) continue;
          add(phrase, clause.origin, clause.polarity);
        }
      }
    }
  }

  const declared = [...byKey.values()];
  // Bound: longest keys are the most specific, then alphabetical, then the
  // capsule's own textual order. Exclusion keys are never dropped while an
  // activating key is kept — an anti-trigger that cannot fire is a silent
  // promise, so exclusions take the first slots.
  const rank = (entry: TriggerKey): number[] => [
    entry.polarity === "excluding" ? 0 : 1,
    -entry.key.length,
  ];
  const ranked = [...declared].sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    return a.key.localeCompare(b.key) || a.order - b.order;
  });
  const truncationNeeded = ranked.length > MAX_KEYS_PER_CAPSULE;
  const kept = truncationNeeded ? ranked.slice(0, MAX_KEYS_PER_CAPSULE) : ranked;
  const keys = [...kept].sort((a, b) => a.order - b.order);

  const activationKeys = keys.filter((entry) => entry.polarity === "activating").map((entry) => entry.key);
  const exclusionKeys = keys.filter((entry) => entry.polarity === "excluding").map((entry) => entry.key);
  return {
    id: record.id,
    keys,
    activationKeys,
    exclusionKeys,
    cueTokenCount,
    scopeTokenCount,
    exclusionTokenCount,
    unroutable: activationKeys.length === 0 && exclusionKeys.length === 0,
    ...(truncationNeeded ? { truncated: { declared: declared.length, kept: keys.length } } : {}),
  };
}

/**
 * Canonical trigger keys for one capsule. The capsule's cue is read ONCE to build its B0 record,
 * and the keys are derived from that record — so the exported behaviour is unchanged while the
 * routing decision itself has a B0-only source.
 */
export function triggerKeysFor(capsule: Capsule): CapsuleTriggerKeys {
  return activationRecordFor(capsule).derived;
}

// ---------------------------------------------------------------------------
// Activation index
// ---------------------------------------------------------------------------

export interface ActivationIndexCost {
  /** Wall-clock ms for the build that produced this index. */
  buildMs: number;
  /** Distinct keys in the index. */
  keys: number;
  /** Approved capsules indexed. */
  capsules: number;
  /** Key → capsule postings. */
  postings: number;
  /** Bytes of the key table + postings, measured with Buffer.byteLength of the serialised index. */
  indexBytes: number;
  /** indexBytes / capsules — what one capsule costs the index. */
  bytesPerCapsule: number;
  /** `fresh` = built for this store revision, `reused` = served from the cache. */
  source: "fresh" | "reused";
}

export interface ActivationIndex {
  /** FNV-1a over the indexed (id, status, updatedAt, trigger, title) tuples. */
  revision: string;
  builtAt: number;
  /** key → capsule ids, insertion-ordered by the capsule scan. */
  postings: Map<string, string[]>;
  /** capsule id → its bounded keys. */
  byCapsule: Map<string, TriggerKey[]>;
  /** capsule id → exclusion keys (anti-triggers). */
  exclusionsByCapsule: Map<string, string[]>;
  /** Approved capsule ids in scan order (the candidate universe). */
  capsules: string[];
  /** Approved capsules whose B0 declared no usable key. */
  unroutable: string[];
  /** Approved capsules skipped entirely (undistilled anchors, corrupt Enact). */
  skipped: Array<{ id: string; reason: string }>;
  cost: ActivationIndexCost;
}

/** Scope the index to the actual declarations. Imports, fixtures and parallel
 * project/global stores can share ids and timestamps. Payload contributes only
 * its veto bit, never its body. A usage update alone does not change the gate. */
export function storeRevision(capsules: Capsule[]): string {
  const identities = capsules.map(c => JSON.stringify([
    c.id, capsuleStatus(c), c.trigger, c.capsuleHint, c.kind, c.alwaysServe === true,
    c.relatedIds, c.baseDependencies, payloadSafetyRefusal(c),
  ])).sort();
  return createHash("sha256").update(identities.join("\n")).digest("hex") + ":" + identities.length;
}

// The index is cached across turns. Keep parsed records with its posting table,
// not in receipts or on disk. A caller-supplied index may lack this sidecar.
const recordsForPostings = new WeakMap<ActivationIndex["postings"],Map<string, ActivationRecord>>();

interface CachedIndex {
  revision: string;
  index: ActivationIndex;
}

const indexCache = new Map<string, CachedIndex>();

/** Test/diagnostic escape hatch: drop the in-memory activation index cache. */
export function clearActivationIndexCache(): void {
  indexCache.clear();
}

function measureIndex(index: Omit<ActivationIndex, "cost">): number {
  // Serialised size is the honest "what does this cost to hold" number: the key
  // table plus the postings plus the per-capsule key lists.
  let bytes = 0;
  for (const [key, ids] of index.postings) {
    bytes += Buffer.byteLength(key, "utf8") + 8;
    for (const id of ids) bytes += Buffer.byteLength(id, "utf8") + 8;
  }
  for (const [, keys] of index.byCapsule) {
    for (const entry of keys) bytes += Buffer.byteLength(entry.key, "utf8") + 24;
  }
  return bytes;
}

/**
 * A capsule whose PAYLOAD makes it unsafe to serve at all, whatever its cue says.
 *
 * These are the two approved-but-unsafe shapes serving already refuses: legacy media anchors that
 * carry no distilled knowledge, and capsules whose Enact text was corrupted (a skill whose recipe
 * is unreadable must not activate). Factored out of the index build so the B0 record can carry the
 * same verdict — it is the record's one non-B0 field, and it only ever vetoes.
 */
export function payloadSafetyRefusal(fields: {
  title: string;
  essence: string;
  procedure: string;
}): string | null {
  const title = String(fields.title || "");
  const essence = String(fields.essence || "");
  const procedure = String(fields.procedure || "");
  const legacyIdentity =
    /media anchor \(path only/i.test(title) || /path\/checksum anchor only/i.test(essence);
  const genericRecipe =
    /vision-read: sections, type hierarchy/i.test(procedure) &&
    /map geometry: dominant plane/i.test(procedure) &&
    /attention program: hero/i.test(procedure);
  if (legacyIdentity && genericRecipe) return "undistilled attachment anchor";
  if (/\[object Object\]/.test(procedure)) return "corrupt Enact text";
  return null;
}

/** The index build reads the B0 records, and the payload veto, and nothing else. */
function indexRefusal(record: ActivationRecord): string | null {
  return record.payloadRefusal;
}

function buildIndex(all: Capsule[], opts: { includePending?: boolean }, revision: string): ActivationIndex {
  const startedAt = Date.now();
  const records = new Map<string, ActivationRecord>();
  const postings = new Map<string, string[]>();
  const byCapsule = new Map<string, TriggerKey[]>();
  const exclusionsByCapsule = new Map<string, string[]>();
  const capsules: string[] = [];
  const unroutable: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const capsule of all) {
    /**
     * THE B0 SPLIT, at the one place it matters most: everything below is decided from the
     * activation record. The capsule is no longer the index's input — only its source.
     */
    const record = activationRecordFor(capsule);
    records.set(record.id, record);
    const status = record.status;
    if (status !== "approved" && !(opts.includePending && status === "pending")) {
      skipped.push({ id: record.id, reason: status === "pending" ? "not approved" : "rejected" });
      continue;
    }
    const refusal = indexRefusal(record);
    if (refusal) {
      skipped.push({ id: record.id, reason: refusal });
      continue;
    }
    const derived = record.derived;
    capsules.push(record.id);
    byCapsule.set(record.id, derived.keys);
    if (derived.exclusionKeys.length) exclusionsByCapsule.set(record.id, derived.exclusionKeys);
    if (derived.unroutable) {
      unroutable.push(record.id);
      continue;
    }
    for (const entry of derived.keys) {
      const ids = postings.get(entry.key);
      if (ids) {
        if (!ids.includes(record.id)) ids.push(record.id);
      } else {
        postings.set(entry.key, [record.id]);
      }
    }
  }

  const partial: Omit<ActivationIndex, "cost"> = {
    revision,
    builtAt: Date.now(),
    postings,
    byCapsule,
    exclusionsByCapsule,
    capsules,
    unroutable,
    skipped,
  };
  recordsForPostings.set(postings, records);
  const indexBytes = measureIndex(partial);
  const buildMs = Date.now() - startedAt;
  return {
    ...partial,
    cost: {
      buildMs,
      keys: postings.size,
      capsules: capsules.length,
      postings: [...postings.values()].reduce((sum, ids) => sum + ids.length, 0),
      indexBytes,
      bytesPerCapsule: capsules.length ? Math.round((indexBytes / capsules.length) * 10) / 10 : 0,
      source: "fresh",
    },
  };
}

export interface ActivationIndexOptions {
  /** Include pending capsules as candidates (default false: only approved steer runs). */
  includePending?: boolean;
  /** Force a rebuild instead of reusing the cached index for this revision. */
  forceRebuild?: boolean;
}

/**
 * The activation index for a store.
 *
 * Cached per store identity + revision and reused while nothing about the
 * approved set changed, so a run pays the build once and later serves reuse it.
 * The cache never changes a decision: a reused index is the same index the
 * build produced for that revision (checked by `revision`).
 */
export function activationIndexFor(store: MemoryBackend, opts: ActivationIndexOptions = {}, snapshot?: Capsule[]): ActivationIndex {
  const root = typeof (store as { root?: unknown }).root === "string" ? String((store as { root?: string }).root) : "anonymous-store";
  const scopeTag = opts.includePending ? "with-pending" : "approved-only";
  const cacheKey = `${root}\u0003${scopeTag}`;
  const all = snapshot ?? store.all();
  const revision = storeRevision(all);
  const cached = indexCache.get(cacheKey);
  if (cached && cached.revision === revision && !opts.forceRebuild) {
    return { ...cached.index, cost: { ...cached.index.cost, source: "reused" } };
  }
  const index = buildIndex(all, { includePending: opts.includePending }, revision);
  indexCache.set(cacheKey, { revision: index.revision, index });
  if (indexCache.size > MAX_CACHED_INDEXES) {
    const oldest = [...indexCache.keys()][0];
    if (oldest && oldest !== cacheKey) indexCache.delete(oldest);
  }
  return index;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export interface ActivationKeyHit {
  key: string;
  polarity: TriggerKeyPolarity;
  origin: TriggerKeyOrigin;
  /** The task token that hit the key (equal, stem-linked, or one-edit apart). */
  taskToken: string;
}

export type ActivationSkipReason =
  | "no key matched"
  | "below activation cap"
  | "excluded by anti-trigger"
  | "not approved"
  | "no keys declared"
  /**
   * Added by the load-balancing term: the candidate matched keys and lost its
   * cap slot to a candidate with EQUAL key evidence but fewer activations in the
   * window. Distinct from `below activation cap` on purpose — a reader must be
   * able to tell a pure relevance cut from a balancing cut.
   */
  | "displaced by balance tie-break"
  /**
   * Added by the always-served shared set: the capsule is flagged
   * `alwaysServe` but the flagged set was already full at its own cap, so this
   * one did not ride. Distinct from every relevance reason and from every
   * starvation reason on purpose — nothing about relevance decided this.
   */
  | "over always-served cap"
  /**
   * Added by the always-served shared set: the capsule is flagged `alwaysServe`
   * but its own declared exclusion (anti-trigger) matched the task. An explicit
   * "never for this" outranks a standing "always" — a flagged capsule must not
   * become a rule that cannot be switched off — and the skip is reported rather
   * than silent.
   */
  | "always-served but declared exclusion matched";

/**
 * The closed-set reason the always-served set is served under.
 *
 * Deliberately NOT any relevance reason: a capsule served under this string was
 * served because a human flagged it, not because anything matched the task. It
 * is its own value so a receipt can never present an always-served ride as a
 * relevance decision. The line is rendered verbatim into the receipt.
 */
export const ALWAYS_SERVED_REASON = "always-served";

// ---------------------------------------------------------------------------
// Always-served shared set (DeepSeekMoE's shared expert, spec §4a)
// ---------------------------------------------------------------------------

/** One flagged capsule that rode in the prompt without matching a key. */
export interface AlwaysServedEntry {
  id: string;
  title?: string;
  /** The capsule's own declared keys that DID happen to match (diagnostic only). */
  matchedKeys: string[];
  /** True when the capsule declared no usable key at all — an invariant, not an oversight. */
  unroutable: boolean;
}

export interface AlwaysServedReceipt {
  /** `data` = explicit `alwaysServe: true`; `none` = no capsule in the store is flagged. */
  source: "data" | "none";
  /** Always the closed-set reason above. */
  reason: typeof ALWAYS_SERVED_REASON;
  /** The cap in force for this route. */
  capApplied: number;
  /** Flagged, approved, non-refused candidates the route considered. */
  flagged: number;
  /** The flagged capsules that rode in the prompt, in deterministic id order. */
  served: AlwaysServedEntry[];
  /** Flagged capsules NOT served, each with the closed-set reason it did not ride. */
  notServed: Array<{ id: string; reason: ActivationSkipReason }>;
  /** Plain-language statement of the set, true even when it is empty. */
  note: string;
}

/** Capsules the store flags for the always-served set, in deterministic id order. */
export function alwaysServeCandidates(capsules: Capsule[]): Capsule[] {
  return capsules
    .filter((capsule) => capsule.alwaysServe === true)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export interface ActivationCandidateReceipt {
  id: string;
  title?: string;
  /** Keys of this capsule that matched the task (activation + exclusion). */
  matchedKeys: ActivationKeyHit[];
  /** How many activation keys matched. */
  activationHits: number;
  /** How many declared exclusion keys matched (an anti-trigger fired). */
  exclusionHits: number;
  /** Deterministic rank within the candidate list (matched hits, then specificity, then id). */
  rank: number;
  /** Short lexical overlap with the declared cue, for the receipt only. */
  score: number;
  /** Matched-key specificity (sum of the three longest matched keys) — ordering only. */
  specificity?: number;
  /**
   * Which read heads admitted this capsule. {@link ActivationReadHead} names them:
   * a capsule can be admitted by the declared-key head, by a symbol both the task
   * and the capsule name, by a declared relation from an already-activated
   * capsule, or by any combination. The heads combine BEFORE the cap, and the
   * receipt keeps their agreement visible instead of collapsing it into one score.
   */
  admittedBy?: ActivationReadHead[];
  /**
   * The declared evidence a non-lexical head used, stated as facts a reader can
   * re-derive: `symbols` are the names both the task and this capsule declare,
   * `via` are the already-matched capsules whose declared relation admitted it,
   * `semanticScore` is the similarity the CALLER's retrieval lane reported.
   */
  headEvidence?: { symbols?: string[]; via?: string[]; semanticScore?: number; semanticSource?: string };
}

/**
 * The read heads that may put a capsule in front of the cap (spec §1: "several
 * read heads (lexical, embedding, symbol, graph) whose scores combine before
 * top-k").
 *
 * `lexical` is the declared-key head this router has always had. `symbol` and
 * `graph` are additional evidence about the SAME capsule's own declared text —
 * they can widen recall, never invent relevance, because each one requires a
 * token or a relation that the capsule (or an already-matched capsule) actually
 * declares.
 *
 * `semantic` is FED BY THE CALLER and is the one head this module cannot compute:
 * a retrieval service that already ranked ids by embedding similarity hands them
 * in through {@link RouteCapsulesOptions.semanticAdmissions}. That is what keeps
 * this module free of model calls and embeddings (a check pins that) while the
 * truly semantic ids — the ones a paraphrase task shares no token with — still
 * reach the cap. The head is named here so the receipt can say which head
 * admitted a capsule, not to claim this file computed a similarity.
 */
export type ActivationReadHead = "lexical" | "symbol" | "graph" | "semantic";

/** Structural tokens worth keying on: identifiers, paths, dotted and dashed APIs. */
const SYMBOL_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*(?:[.\-_/][A-Za-z0-9_$]+)+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9_$]*|\b[A-Z][A-Z0-9_]{2,}\b/g;

/**
 * Symbol tokens in the task text, canonicalised by lowercasing.
 *
 * Only shapes that are unambiguous structure are taken: anything with a
 * separator (`a.b`, `a/b`, `a-b`), camelCase, or a SHOUTY constant. Plain words
 * are NOT symbols — they are what the declared-key head already handles, and
 * treating them as symbols would make this head a second, weaker lexical match.
 */
export function taskSymbolsFor(task: string, limit = 24): string[] {
  const text = String(task || "");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(SYMBOL_PATTERN)) {
    const raw = match[0];
    // A trailing separator is punctuation, not part of the name.
    const trimmed = raw.replace(/[.\-_/]+$/, "");
    if (trimmed.length < 3) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The capsule's own declared text a symbol must appear in to ground an admission.
 *
 * Built at the decision site rather than carried in the B0 record, because it is the ONE place a
 * payload field (essence) is legitimately read for routing: the symbol head may only admit a
 * capsule when the task's symbol appears in the capsule's own declared trigger/essence/title. The
 * record therefore stays provably payload-free, and this exception is visible here instead of
 * hidden inside it. It reads no B2/B3/E text, so "declared" still means declared.
 */
function symbolSurfaceFor(capsule: Capsule): string {
  return [capsule.trigger, capsule.essence, capsule.title]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

export interface ActivationExcludedReceipt extends ActivationCandidateReceipt {
  reason: ActivationSkipReason;
}

export interface ActivationDecision {
  /** Capsules activated, best first. */
  activated: ActivationCandidateReceipt[];
  /** Candidates that did not activate, each with its reason. */
  blocked: ActivationExcludedReceipt[];
}

export interface ActivationRouteReceipt {
  schemaVersion: 1;
  /** `sparse` = an activation decision narrowed the candidate set. */
  mode: "sparse" | "ranked";
  /** What asked for the decision. */
  requestedBy: "compiler" | "memory_read" | "caller";
  /** Bounded preview for diffing. Matching uses the full ordered task. */
  taskTokens: string[];
  /** Task tokens that hit at least one indexed key. */
  matchedKeys: string[];
  /**
   * Capsules that activated, best first — the expert selection.
   *
   * `servedFor` states WHY each one is here: `key-match` means the capsule's own
   * declared B0 keys matched the task (a relevance decision), `always-served`
   * means a human flagged it and it rode regardless (NOT a relevance decision).
   * The flagged set is listed first and does not consume `capApplied` slots.
   */
  activated: Array<{
    id: string;
    keys: string[];
    servedFor: "key-match" | typeof ALWAYS_SERVED_REASON;
    /** Read heads that admitted this capsule, when more than the lexical head ran. */
    admittedBy?: ActivationReadHead[];
    /**
     * The evidence the admitting head used. `symbols`/`via` are evidence the capsule
     * or a donor declares; `semanticScore`/`semanticSource` are the caller's own
     * ranking, carried through so a reader can see the head was fed rather than
     * computed here.
     */
    headEvidence?: { symbols?: string[]; via?: string[]; semanticScore?: number; semanticSource?: string };
  }>;
  /**
   * The always-served shared set (spec §4a): which flagged capsules rode in the
   * prompt WITHOUT matching a key, under which cap, and — when the set is empty —
   * that it is empty and why. Always present on a sparse route so "no capsule is
   * flagged" is stated rather than left to be read out of an absence.
   */
  alwaysServed: AlwaysServedReceipt;
  /** Candidates that did not activate, each with the reason and the keys it did match. */
  excluded: Array<{ id: string; reason: ActivationSkipReason; matchedKeys: string[] }>;
  capApplied: number;
  /** The always-served set's own cap — never counted against `capApplied`. */
  alwaysServedCapApplied: number;
  /** Every candidate the decision considered (activated + blocked). */
  considered: number;
  /**
   * The read heads (spec §1) and what each contributed to the served set. Present
   * on every sparse route, including a lexical-only one: a reader must be able to
   * tell "the symbol and graph heads found nothing" from "they never ran".
   */
  readHeads?: {
    counts: Record<ActivationReadHead, number>;
    /** Candidates each head admitted, served or not — a head losing the cap still worked. */
    admittedCandidates?: Record<ActivationReadHead, number>;
    /** Structural names found in the task text (bounded). */
    symbolsInTask: string[];
    note: string;
  };
  /** Approved capsules in the index. */
  indexCapsules: number;
  /** Approved capsules whose B0 declared no usable key. */
  unroutable: string[];
  /** Approved capsules excluded before routing (undistilled anchor, corrupt Enact). */
  skipped: Array<{ id: string; reason: string }>;
  /** Set when the gate could not make a sparse decision and serving stayed ranked. */
  fallbackReason?: string;
  index: ActivationIndexCost;
  /**
   * The auxiliary load-balancing term: its state, the counters it read, whether
   * it decided the order, whether the floor rule held, and which candidates are
   * starving. Absent only when no route was taken at all.
   */
  balance: ActivationBalanceReceipt;
  /**
   * Cap vs budget, stated: what the window could hold, what the caller asked for, what was
   * applied. A reader can then tell "the cap is the sparsity" from "the budget is".
   */
  capBudget?: {
    budgetTokens: number;
    perCapsuleTokens: number;
    derived: number;
    requested?: number;
    applied: number;
  };
}

export interface ActivationRoute {
  /** Ids to serve, in activation order; null when no sparse decision was made. */
  activatedIds: string[] | null;
  /** Ids that must not be served whatever else happens. */
  excludedIds: string[];
  receipt: ActivationRouteReceipt;
}

export interface RouteCapsulesOptions {
  /** Capsules per activation decision. Lower only; never past `MAX_ACTIVATION_CAP`. */
  cap?: number;
  /**
   * Capsules in the always-served set (spec §4a). Lower only; never past
   * `MAX_ALWAYS_SERVED_CAP`. This cap is SEPARATE from `cap`: the always-served
   * set never consumes a relevance slot, and the relevance cap never truncates
   * the shared set. Defaults to `DEFAULT_ALWAYS_SERVED_CAP`.
   */
  alwaysServedCap?: number;
  /** What is asking (receipt only). */
  requestedBy?: ActivationRouteReceipt["requestedBy"];
  /** Include pending candidates (default false). */
  includePending?: boolean;
  /** Pre-built index (the compiler builds once and routes once, so normally omitted). */
  index?: ActivationIndex;
  /**
   * Candidate ids the caller already decided can be served (pending-failure peels,
   * an explicit id list). When set, only these are routed; everything else is
   * reported `not approved` so the receipt still totals the store.
   */
  restrictTo?: ReadonlySet<string> | string[];
  /** Give up on sparse routing and stay on the ranked path with this reason. */
  fallbackReason?: string;
  /**
   * The auxiliary load-balancing term (default `tie-break`). `off` is stated in
   * the receipt; the route itself is then the pre-balancing route exactly.
   */
  balance?: ActivationBalanceMode;
  /**
   * Root whose `.clasp/cache/capsule-activation-balance.json` window is the
   * counters this route reads. Omitted → the window is empty → balancing is the
   * reported no-op `no-history` (never a guess).
   */
  projectRoot?: string;
  /**
   * Record this decision into the window (default true when `projectRoot` is
   * set). Recording happens AFTER the decision is frozen, so the call is a pure
   * function of the counters it read at entry; `recordHistory: false` leaves the
   * window untouched.
   */
  recordHistory?: boolean;
  /**
   * Capsules a caller's own retrieval lane selected semantically, with the score it
   * gave them. This module cannot compute a similarity and does not try: the ids
   * arrive already ranked, and this head only decides whether they get in front of
   * the cap. A paraphrase task shares no token with any declared cue, so without
   * this the only head that could have served the right capsule finds nothing.
   *
   * An id the index does not hold is ignored exactly as the graph head ignores one
   * (the route cannot serve what the index refused), and a declared anti-trigger
   * still wins over this head like every other.
   */
  semanticAdmissions?: Array<{ id: string; score?: number; source?: string }>;
  /**
   * The serve budget this route is deciding under, in tokens. When given, the activation cap is
   * derived from it ({@link capForBudget}) instead of defaulting to a constant, and `opts.cap`
   * may only lower the result. Omitted -> the constant, exactly as before.
   */
  tokenBudget?: number;
}

function boundedCap(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_ACTIVATION_CAP;
  return Math.max(1, Math.min(MAX_ACTIVATION_CAP, Math.floor(requested)));
}

/**
 * THE CAP THE WINDOW CAN HOLD (§4c).
 *
 * `DEFAULT_ACTIVATION_CAP` was a constant, so a 4,096-token window and a 262,144-token window
 * both asked four capsules to fit: the same sparsity in a window that could hold forty. The
 * number is now a function of the window — one activated capsule per this many tokens — and the
 * budget can only LOWER the default, never raise it: how sparse a serve should be is a product
 * decision, while "this window cannot hold that many" is a measurement, and `MAX_ACTIVATION_CAP`
 * remains what an explicit caller may ask for.
 */
export const ACTIVATION_TOKENS_PER_CAPSULE = 4_096;

export function capForBudget(tokenBudget?: number): number {
  if (tokenBudget === undefined || !Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    return DEFAULT_ACTIVATION_CAP;
  }
  return Math.max(1, Math.min(MAX_ACTIVATION_CAP, Math.floor(tokenBudget / ACTIVATION_TOKENS_PER_CAPSULE)));
}

function boundedAlwaysServedCap(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_ALWAYS_SERVED_CAP;
  return Math.max(1, Math.min(MAX_ALWAYS_SERVED_CAP, Math.floor(requested)));
}

/** The routing history the window holds for one capsule (zeroed when unobserved). */
export function activationCounterFor(
  ledger: ActivationLedger,
  id: string,
): ActivationCounterView {
  const entry = ledger.capsules[id];
  return entry
    ? { eligible: entry.eligible, activated: entry.activated, lastActivatedEligible: entry.lastActivatedEligible }
    : { eligible: 0, activated: 0, lastActivatedEligible: 0 };
}

/** A candidate's routing history, and whether that history says it is starving. */
export interface ActivationBalanceCandidate {
  id: string;
  counters: ActivationCounterView;
  evidence: number;
  specificity: number;
  starved: boolean;
}

export function activationBalanceCandidate(
  ledger: ActivationLedger,
  entry: Pick<ActivationCandidateReceipt, "id" | "activationHits" | "specificity">,
): ActivationBalanceCandidate {
  const counters = activationCounterFor(ledger, entry.id);
  const specificity = entry.specificity ?? 0;
  // STARVING = it kept matching keys and kept losing the cap SINCE it was last let
  // through. A capsule that just won a slot is being used, however lopsided its
  // lifetime counts look; one that has matched repeatedly and never got a slot is
  // exactly the expert a load-balancing term exists to notice.
  const eligibleSinceActivated = Math.max(0, counters.eligible - counters.lastActivatedEligible);
  return {
    id: entry.id,
    counters,
    evidence: entry.activationHits,
    specificity,
    starved: eligibleSinceActivated >= BALANCE_STARVATION_MIN_ELIGIBLE,
  };
}

export interface ActivationBalanceDecision<T> {
  /** The ranked list after the term (the same list, in the same order, when it changed nothing). */
  ranked: T[];
  /** Ids whose position the tie-break moved, most significant first. */
  displaced: string[];
  /** Candidates inside an equal-evidence group (the term's only reach). */
  tiedCandidates: number;
  /** True when the term changed WHICH candidates the cap admits. */
  tieDecided: boolean;
  /** Index of the first cap-boundary position the counters decided (-1 when none). */
  decidedAt: number;
  /** The candidate counters put in that position. */
  displacing?: string;
  /** The candidate with equal key evidence that counters pushed out of it. */
  displacedBy?: string;
}

/**
 * The load-balancing term, applied to an already key-evidence-ranked list.
 *
 * WHAT IT MAY DO
 *  - Reorder candidates that are EQUAL on key evidence: same number of matched
 *    activating keys AND same matched-key specificity. Among those, the lower
 *    routing load goes first (a starved candidate wins the tie), then the
 *    incoming (id) order — so the term is total, bounded and deterministic.
 *  - Report which positions it decided, so a balanced choice is never presented
 *    as a pure relevance choice. `tieDecided` is true only when the exchange fell
 *    ACROSS the cap boundary — i.e. when it changed which capsules the cap admits.
 *    An exchange between two candidates that both fit reordered nothing that is
 *    served, and claiming it "decided" would overstate the term.
 *
 * WHAT IT MAY NOT DO (the floor rules)
 *  - It cannot move a candidate past one with strictly stronger key evidence: the
 *    list is split into strength classes and only the members of one class are
 *    ever reordered. A weaker match keeps its place no matter how starved it is.
 *  - It cannot introduce a candidate: every entry here already matched at least
 *    one declared activation key (`activationHits > 0`), so a keyless capsule is
 *    structurally impossible to activate through balancing.
 *  - It cannot run on nothing: with an empty window it returns the list
 *    unchanged and the caller reports `no-history`.
 *
 * `cap` is needed only for that honesty check: the list handed in is the router's
 * rank order, and the cap admits its first `cap` entries, so a swap changes the
 * served set exactly when it crosses that boundary.
 */
export function decideBalance<
  T extends Pick<ActivationCandidateReceipt, "id" | "activationHits" | "specificity">,
>(
  ranked: T[],
  ledger: ActivationLedger,
  mode: ActivationBalanceMode,
  cap = DEFAULT_ACTIVATION_CAP,
): ActivationBalanceDecision<T> {
  const boundary = Math.max(0, Math.floor(Number.isFinite(cap) ? cap : DEFAULT_ACTIVATION_CAP));
  const counters = new Map(ranked.map((entry) => [entry.id, activationCounterFor(ledger, entry.id)]));
  const empty: ActivationBalanceDecision<T> = {
    ranked,
    displaced: [],
    tiedCandidates: 0,
    tieDecided: false,
    decidedAt: -1,
  };
  if (mode === "off") return empty;
  // No counter history at all → NOTHING to balance on. This is the documented
  // no-op: the term never guesses a preference, and the receipt says `no-history`.
  if (ledger.window <= 0 && Object.keys(ledger.capsules).length === 0) return empty;

  const zeroCounters: ActivationCounterView = { eligible: 0, activated: 0, lastActivatedEligible: 0 };
  const strengthOf = (entry: T): number => (entry.activationHits || 0) * 1_000_000 + (entry.specificity ?? 0);
  /** Balancer-only comparator: lower activation load first; equal keeps the incoming order. */
  const preferred = (a: T, b: T): number =>
    activationScore(counters.get(a.id) ?? zeroCounters) -
    activationScore(counters.get(b.id) ?? zeroCounters);

  const out: T[] = [];
  let tiedCandidates = 0;
  let decidedAt = -1;
  let displacing: string | undefined;
  let displacedBy: string | undefined;
  for (let start = 0; start < ranked.length; ) {
    let end = start + 1;
    while (end < ranked.length && strengthOf(ranked[end]) === strengthOf(ranked[start])) end += 1;
    const tied = ranked.slice(start, end);
    if (tied.length > 1) {
      tiedCandidates += tied.length;
      // Stable sort: within equal activation counts the incoming (id) order is kept.
      const reordered = tied
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => preferred(a.entry, b.entry) || a.index - b.index)
        .map((row) => row.entry);
      for (let i = 0; i < reordered.length; i += 1) {
        const was = tied[i];
        const now = reordered[i];
        if (was.id === now.id) continue;
        // A decision about the SERVED set, not merely about display order: the
        // exchange has to cross the cap boundary, or the same capsules are served
        // either way and nothing was decided.
        const landed = start + reordered.indexOf(was);
        const crossesCap = start + i < boundary !== landed < boundary;
        const from = activationScore(counters.get(was.id) ?? zeroCounters);
        const to = activationScore(counters.get(now.id) ?? zeroCounters);
        if (decidedAt < 0 && to < from && crossesCap) {
          decidedAt = start + i;
          displacing = now.id;
          displacedBy = was.id;
        }
      }
      out.push(...reordered);
    } else {
      out.push(...tied);
    }
    start = end;
  }

  /** Ids whose position in the list changed (display order, not necessarily served). */
  const displaced: string[] = [];
  for (let position = 0; position < out.length; position += 1) {
    const before = ranked[position];
    const after = out[position];
    if (before && after && before.id !== after.id) displaced.push(after.id);
  }
  const balanceOutcome: ActivationBalanceDecision<T> = {
    ranked: out,
    displaced,
    tiedCandidates,
    tieDecided: decidedAt >= 0,
    decidedAt,
    ...(displacing ? { displacing } : {}),
    ...(displacedBy ? { displacedBy } : {}),
  };
  // FLOOR RULE, PART TWO. If no exchange crossed the cap boundary, the term
  // changed nothing about which capsules ride in the prompt — so the order stays
  // the pure key-evidence order. The term prefers the starved capsule at the cap
  // edge; it does not silently re-rank relevance when the outcome is identical.
  if (!balanceOutcome.tieDecided) {
    return { ...balanceOutcome, ranked: [...ranked], displaced: [] };
  }
  return balanceOutcome;
}

/**
 * The balance block for a route that never made a sparse decision.
 *
 * It is a NO-OP and says so: a ranked fallback has no activation counters to
 * balance, and the receipt must not look as if balancing ran on candidates it
 * never weighed.
 */
export function noOpBalanceReceipt(
  state: "off" | "no-history",
  reason: string,
  mode: ActivationBalanceMode = "tie-break",
): ActivationBalanceReceipt {
  return {
    mode,
    state,
    reason,
    windowSize: 0,
    eligibleObserved: 0,
    activatedObserved: 0,
    withHistory: 0,
    tiedCandidates: 0,
    tieObservations: 0,
    tieDecisions: 0,
    tieBreakApplied: false,
    tieBreakDecided: false,
    floorRuleApplied: true,
    starving: [],
    starvationReported: false,
  };
}

/** Equal key evidence: same matched activating keys, then same specificity. */
function sameEvidence(
  a: Pick<ActivationCandidateReceipt, "activationHits" | "specificity">,
  b: Pick<ActivationCandidateReceipt, "activationHits" | "specificity">,
): boolean {
  return (a.activationHits || 0) === (b.activationHits || 0) && (a.specificity ?? 0) === (b.specificity ?? 0);
}

/** Deduped, bounded task tokens — the gate's input, also useful in a receipt. */
export function taskTokensFor(task: string, limit = 64): string[] {
  const tokens = tokenize(task);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= limit) break;
  }
  return out;
}

/** True when a task token hits a declared key (equal, stem-linked, or one edit apart). */
/**
 * Does a declared key hit this task?
 *
 * A single-token key keeps the tolerant matcher it always had (`termHit`: prefix
 * and one-edit tolerance for long words). A PHRASE key must be hit IN FULL: every
 * one of its tokens, in order, consecutive in the task.
 *
 * That second rule is the correctness condition for phrase keys, not a refinement.
 * `termHit("widget alignment", "widget")` is true — a multi-word key is longer than
 * four characters and the task token is its prefix — so before this rule a phrase
 * key fired on ONE of its own words. With keys up to four tokens (spec §1's
 * `engram_max_ngram_size`) that made longer keys EASIER to hit than shorter ones,
 * inverting the point of a phrase: measured in the capsule-activation group, the
 * four-token keys matched a task containing none of the phrases.
 */
export function declaredKeyHits(key: string, taskToken: string): boolean {
  if (key.includes(" ")) return false;
  return termHit(key, taskToken);
}

/** True when a phrase key's tokens all appear in order and consecutively in the task's tokens. */
export function phraseKeyHit(
  key: string,
  taskTokens: string[],
  match: (key: string, token: string) => boolean = termHit,
): boolean {
  if (!key.includes(" ")) return false;
  const wanted = key.split(" ").filter(Boolean);
  if (wanted.length < 2) return false;
  for (let start = 0; start + wanted.length <= taskTokens.length; start += 1) {
    let all = true;
    for (let offset = 0; offset < wanted.length; offset += 1) {
      if (!match(wanted[offset], taskTokens[start + offset])) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}

/** Keep the ordered source for phrases. The 64-token receipt is a preview, not
 * a decision boundary. In particular late exclusions apply to every read head.
 * A prefix match shares its first three characters. Two long words within one
 * edit share at least one ordered pair among the first three. Index those pairs
 * to avoid scanning an entire long task for every B0 declaration. */
export function taskKeyMatcher(task: string) {
  const tokens = tokenize(task);
  const positions = new Map<string, number[]>();
  const buckets = new Map<string, Set<string>>();
  const keysFor = (word: string) => {
    if (word.length < 6) return [word.slice(0, 3)];
    const a = word[0], b = word[1], c = word[2];
    return [word.slice(0, 3), ":" + a + b, ":" + a + c, ":" + b + c];
  };
  tokens.forEach((word, i) => {
    const seen = positions.get(word);
    if (seen) { seen.push(i); return; }
    positions.set(word, [i]);
    for (const key of keysFor(word)) {
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, bucket = new Set());
      bucket.add(word);
    }
  });
  const matches = new Map<string, string | undefined>();
  const match = (key: string): string | undefined => {
    if (matches.has(key)) return matches.get(key);
    const wanted = key.split(" ");
    const head = wanted[0];
    let best = Infinity;
    for (const prefix of keysFor(head)) {
      for (const word of buckets.get(prefix) || []) {
        const offsets = positions.get(word)!;
        if (offsets[0] >= best || !declaredKeyHits(head, word)) continue;
        if (wanted.length === 1) { best = offsets[0]; continue; }
        for (const start of offsets) {
          if (start >= best || start + wanted.length > tokens.length) break;
          if (wanted.every((part, i) => !i || declaredKeyHits(part, tokens[start + i]))) {
            best = start;
            break;
          }
        }
      }
    }
    const result = best === Infinity ? undefined : wanted.length > 1 ? key : tokens[best];
    matches.set(key, result);
    return result;
  };
  return { match, preview: Array.from(positions.keys()).slice(0, 64) };
}

/**
 * Route a task over the activation index.
 *
 * Deterministic: same task + same store revision → identical receipt. No model
 * call, no embedding, no randomness (the only orderings are matched-hit count,
 * specificity, and id).
 */
export function routeCapsules(
  store: MemoryBackend,
  task: string,
  opts: RouteCapsulesOptions = {},
): ActivationRoute {
  const derivedCap = capForBudget(opts.tokenBudget);
  const capApplied = opts.tokenBudget === undefined
    ? boundedCap(opts.cap)
    : Math.min(boundedCap(opts.cap), derivedCap, DEFAULT_ACTIVATION_CAP);
  const capBudget = opts.tokenBudget === undefined
    ? undefined
    : {
        budgetTokens: Math.floor(opts.tokenBudget),
        perCapsuleTokens: ACTIVATION_TOKENS_PER_CAPSULE,
        derived: derivedCap,
        ...(opts.cap !== undefined ? { requested: boundedCap(opts.cap) } : {}),
        applied: capApplied,
      };
  const alwaysServedCapApplied = boundedAlwaysServedCap(opts.alwaysServedCap);
  const requestedBy = opts.requestedBy ?? "caller";
  const memorySnapshot = store.all();
  const index = opts.index ?? activationIndexFor(store, { includePending: opts.includePending }, memorySnapshot);
  const { match: taskHit, preview: taskTokens } = taskKeyMatcher(task);
  const restrict =
    opts.restrictTo === undefined
      ? null
      : opts.restrictTo instanceof Set
        ? opts.restrictTo
        : new Set(opts.restrictTo);
  /**
   * THE B0 SPLIT, decision side. Every routing input below comes from an activation record; the
   * capsules themselves are consulted only for the receipt's title. A cue edit therefore changes
   * this decision without any payload byte being read, which is what the acceptance check pins.
   */
  const recordsById = (!opts.index && recordsForPostings.get(index.postings)) ||
    new Map(memorySnapshot.map((capsule) => [capsule.id, activationRecordFor(capsule)]));
  /** Receipts name the capsule a human recognises. A title is not a routing input. */
  const capsulesById = new Map(memorySnapshot.map((capsule) => [capsule.id, capsule]));
  const titleFor = (id: string): string => String(capsulesById.get(id)?.title ?? "");
  /**
   * Can a sparse decision be made at all? Only when the index holds at least one
   * declared key. With no keys there is nothing to route on, and the receipt
   * says `ranked` + why instead of claiming a sparse decision it never made.
   */
  const canRoute = index.postings.size > 0;

  /**
   * THE ALWAYS-SERVED SHARED SET (spec §4a) — decided BEFORE key routing and
   * independently of it.
   *
   * Membership is explicit data only (`capsule.alwaysServe === true`): no title,
   * keyword, kind or topic rule may ever add a capsule here, because "this is
   * standing context" is a human judgement about the knowledge, not a property
   * lexical shape can carry. Two exclusions are inherited rather than reinvented:
   * only approved (or explicitly included pending) capsules ride, and a capsule
   * the index refused outright (undistilled anchor, corrupt Enact) never rides —
   * "always" is not authority to serve what serving already refuses.
   *
   * A declared anti-trigger still wins over "always": an explicit "never for
   * this" that a flagged capsule wrote itself must remain switchable off, and
   * the skip is reported with its own reason instead of being silent.
   */
  const flaggedAlwaysServed = alwaysServeCandidates(memorySnapshot);
  const alwaysEligible: ActivationRecord[] = [];
  const alwaysNotServed: Array<{ id: string; reason: ActivationSkipReason }> = [];
  const alwaysRefusalById = new Map(index.skipped.map((entry) => [entry.id, entry.reason] as const));
  for (const capsule of flaggedAlwaysServed) {
    const record = recordsById.get(capsule.id);
    if (!record) continue;
    const status = record.status;
    if (status === "rejected" || (status === "pending" && !opts.includePending)) {
      alwaysNotServed.push({ id: record.id, reason: "not approved" });
      continue;
    }
    if (alwaysRefusalById.has(record.id)) {
      alwaysNotServed.push({ id: record.id, reason: "not approved" });
      continue;
    }
    if (restrict && !restrict.has(record.id)) {
      alwaysNotServed.push({ id: record.id, reason: "not approved" });
      continue;
    }
    alwaysEligible.push(record);
  }
  /**
   * Anti-triggers are evaluated with the SAME matcher the relevance path uses
   * (`triggerKeysFor` + `taskKeyMatcher`), so "excluded" means exactly what it means
   * everywhere else in this file.
   */
  const alwaysExcluded = new Set<string>();
  for (const record of alwaysEligible) {
    const exclusionKeys = record.derived.exclusionKeys;
    const fired = exclusionKeys.some((key) =>
      taskHit(key) !== undefined,
    );
    if (!fired) continue;
    alwaysExcluded.add(record.id);
    alwaysNotServed.push({
      id: record.id,
      reason: "always-served but declared exclusion matched",
    });
  }
  const alwaysOrdered = alwaysEligible.filter((record) => !alwaysExcluded.has(record.id));
  const alwaysServedRecords = alwaysOrdered.slice(0, alwaysServedCapApplied);
  for (const record of alwaysOrdered.slice(alwaysServedCapApplied)) {
    alwaysNotServed.push({ id: record.id, reason: "over always-served cap" });
  }
  const alwaysServedEntries: AlwaysServedEntry[] = alwaysServedRecords.map((record) => {
    const derived = record.derived;
    const matched = derived.keys
      .filter((entry) => entry.polarity === "activating")
      .map((entry) => entry.key)
      .filter((key) => taskHit(key) !== undefined);
    return {
      id: record.id,
      title: titleFor(record.id),
      matchedKeys: matched.slice(0, 8),
      unroutable: derived.unroutable,
    };
  });
  /**
   * The set is reported whether or not it is empty. Silence here would be the
   * dishonest option: a reader could not tell "nothing is flagged" from "the
   * feature is not wired", which is exactly the failure mode this receipt exists
   * to prevent.
   */
  const alwaysServedNote = !flaggedAlwaysServed.length
    ? `the always-served shared set is EMPTY: no capsule in this store carries the explicit alwaysServe flag, so every served capsule on this route was served for relevance`
    : !alwaysServedEntries.length
      ? `${flaggedAlwaysServed.length} capsule(s) carry the explicit alwaysServe flag, but NONE rode on this route: ${alwaysNotServed.map((entry) => `${entry.id} (${entry.reason})`).join(", ")}`
      : `${alwaysServedEntries.length} capsule(s) rode in the always-served shared set under its own cap ${alwaysServedCapApplied} (never counted against the relevance cap ${capApplied}) — reason "${ALWAYS_SERVED_REASON}", not relevance: ${alwaysServedEntries.map((entry) => entry.id).join(", ")}` +
        (alwaysNotServed.length
          ? ` · flagged but not served: ${alwaysNotServed.map((entry) => `${entry.id} (${entry.reason})`).join(", ")}`
          : "");
  const alwaysServed: AlwaysServedReceipt = {
    source: flaggedAlwaysServed.length ? "data" : "none",
    reason: ALWAYS_SERVED_REASON,
    capApplied: alwaysServedCapApplied,
    flagged: flaggedAlwaysServed.length,
    served: alwaysServedEntries,
    notServed: alwaysNotServed,
    note: alwaysServedNote,
  };

  const base = {
    schemaVersion: 1 as const,
    requestedBy,
    taskTokens,
    capApplied,
    alwaysServedCapApplied,
    ...(capBudget ? { capBudget } : {}),
    indexCapsules: index.capsules.length,
    unroutable: index.unroutable.slice(),
    skipped: index.skipped.slice(),
    index: { ...index.cost },
  };

  // Explicit, non-silent degradation: the caller knows activation cannot decide
  // (unusable store, explicit ranked request) and says so in the receipt.
  if (opts.fallbackReason) {
    const candidates = index.capsules
      .map((id) => capsulesById.get(id))
      .filter((capsule): capsule is Capsule => !!capsule);
    return {
      activatedIds: null,
      excludedIds: [],
      receipt: {
        ...base,
        mode: "ranked",
        matchedKeys: [],
        activated: [],
        // No sparse decision was made, so the shared set is not served by this
        // path; the block still says what the store flags and that this route did
        // not serve it, rather than reporting an empty set as if nothing existed.
        alwaysServed: {
          source: alwaysServed.source,
          reason: alwaysServed.reason,
          capApplied: alwaysServed.capApplied,
          flagged: alwaysServed.flagged,
          served: [],
          notServed: alwaysServed.notServed,
          note:
            `no sparse decision was made (${opts.fallbackReason}), so the always-served shared set was not applied on this route` +
            (alwaysServed.flagged
              ? ` — the store flags ${flaggedAlwaysServed.map((capsule) => capsule.id).join(", ")} and the ranked path served this field instead; reason "${ALWAYS_SERVED_REASON}" therefore appears nowhere in this receipt`
              : " — and no capsule in this store carries the explicit alwaysServe flag"),
        },
        excluded: candidates.map((capsule, position) => ({
          id: capsule.id,
          title: capsule.title,
          matchedKeys: [],
          activationHits: 0,
          exclusionHits: 0,
          rank: position + 1,
          score: 0,
          reason: "no key matched" as ActivationSkipReason,
        })),
        considered: candidates.length,
        fallbackReason: opts.fallbackReason,
        // No sparse decision was made, so nothing was balanced: the block is a
        // stated no-op rather than an absence a reader has to interpret.
        balance: noOpBalanceReceipt(
          "off",
          `no sparse decision was made (${opts.fallbackReason}) — balancing never ran on these candidates`,
          opts.balance ?? "tie-break",
        ),
      },
    };
  }

  const matched: ActivationCandidateReceipt[] = [];
  const noKeyMatched: ActivationExcludedReceipt[] = [];
  const excludedByAntiTrigger: ActivationExcludedReceipt[] = [];
  const ineligible: ActivationExcludedReceipt[] = [];
  const matchedKeySet = new Set<string>();

  for (const id of index.capsules) {
    const record = recordsById.get(id);
    if (!record) continue;
    if (restrict && !restrict.has(id)) {
      ineligible.push({
        id,
        title: titleFor(id),
        matchedKeys: [],
        activationHits: 0,
        exclusionHits: 0,
        rank: 0,
        score: 0,
        reason: "not approved",
      });
      continue;
    }
    const keys = index.byCapsule.get(id) ?? [];
    // An unroutable capsule gets exactly one reported reason ("no keys declared"),
    // not a second one from the matching loop below.
    if (!keys.length) continue;
    const hits: ActivationKeyHit[] = [];
    for (const entry of keys) {
      // A phrase key is tested against the whole task (all its tokens, in order);
      // a single-token key keeps the per-token tolerant match. The receipt records
      // the token that hit for a single key and the phrase itself for a phrase, so
      // `matchedKeys` never claims a phrase matched on one of its words.
      const taskToken = taskHit(entry.key);
      if (taskToken === undefined) continue;
      hits.push({ key: entry.key, polarity: entry.polarity, origin: entry.origin, taskToken });
      if (entry.polarity === "activating") matchedKeySet.add(entry.key);
    }
    const activationHits = hits.filter((hit) => hit.polarity === "activating").length;
    const exclusionHits = hits.filter((hit) => hit.polarity === "excluding").length;
    const specificity = hits
      .map((hit) => hit.key.length)
      .sort((a, b) => b - a)
      .slice(0, 3)
      .reduce((sum, length) => sum + length, 0);
    const cueTokens = tokenize(record.cueText);
    const score = cueTokens.length
      ? Math.round((activationHits / cueTokens.length) * 1000) / 1000
      : 0;
    // Rank: most declared keys matched, then the most specific matches, then id.
    // No track record, no recency, no embedding: the task must not be able to
    // reorder the store by anything except the capsule's own contract.
    const receipt: ActivationCandidateReceipt = {
      id,
      title: titleFor(id),
      matchedKeys: hits,
      activationHits,
      exclusionHits,
      rank: 0,
      score,
      specificity,
    };
    if (exclusionHits > 0) {
      excludedByAntiTrigger.push({ ...receipt, reason: "excluded by anti-trigger" });
      continue;
    }
    if (activationHits > 0) matched.push({ ...receipt, admittedBy: ["lexical"] });
    // A candidate that matched nothing is a REPORTED outcome, not an omission:
    // "considered" must be able to account for every approved capsule.
    else noKeyMatched.push({ ...receipt, reason: "no key matched" });
  }

  /**
   * THE REMAINING READ HEADS (spec §1), merged BEFORE the cap so they widen the
   * candidate set rather than reordering a decision already made.
   *
   * Both heads are grounded in declared data, which is what keeps "several read
   * heads" from becoming "more ways to serve something irrelevant":
   *
   *  - SYMBOL: a task token that is structurally a NAME (`a.b`, `a/b`, `a-b`,
   *    camelCase, SHOUTY) may admit a capsule only when that same name appears in
   *    the capsule's own declared trigger/essence/title. The task naming a symbol
   *    the capsule also names is evidence about that capsule's own text.
   *  - GRAPH: a capsule already admitted here may declare a relation to another
   *    capsule (`relatedIds` / `baseDependencies`). That edge admits the target —
   *    but only from a donor that this same route matched, and only for a target
   *    the index actually holds. One hop, no traversal: the spec's "graph" read is
   *    a relation lookup, and an untraversed chain would be invention.
   *
   * A capsule the index refused outright never enters here (it is not in
   * `index.capsules`), and a declared anti-trigger still wins over both heads, so
   * "never for this" remains switchable off no matter who proposed the capsule.
   */
  const taskSymbols = taskSymbolsFor(task);
  const headAdmissions = new Map<
    string,
    { heads: Set<ActivationReadHead>; symbols: string[]; via: string[]; semantic?: { score?: number; source?: string } }
  >();
  const admitBy = (id: string, head: ActivationReadHead, detail: string): void => {
    const existing = headAdmissions.get(id) ?? { heads: new Set<ActivationReadHead>(), symbols: [], via: [] };
    existing.heads.add(head);
    if (head === "symbol" && !existing.symbols.includes(detail) && existing.symbols.length < 8) {
      existing.symbols.push(detail);
    }
    if (head === "graph" && !existing.via.includes(detail) && existing.via.length < 8) {
      existing.via.push(detail);
    }
    headAdmissions.set(id, existing);
  };

  if (taskSymbols.length) {
    for (const id of index.capsules) {
      const record = recordsById.get(id);
      if (!record) continue;
      if (restrict && !restrict.has(id)) continue;
      const surface = symbolSurfaceFor(capsulesById.get(id) as Capsule);
      if (!surface) continue;
      const hits = taskSymbols.filter((symbol) => surface.includes(symbol));
      if (!hits.length) continue;
      admitBy(id, "symbol", hits[0]);
      for (const symbol of hits.slice(1)) admitBy(id, "symbol", symbol);
    }
  }

  const indexIds = new Set(index.capsules);
  /**
   * THE SEMANTIC HEAD — the only one whose evidence comes from outside this module.
   *
   * The ids and their scores are the caller's: a retrieval lane that already ranked
   * the store by similarity hands them in, and this head's whole job is to put them
   * in front of the cap for a task that shares no token with any declared cue. The
   * guards are the same ones the other heads answer to, so this is not a bypass:
   * `restrictTo` still bounds the candidates, the index must actually hold the id,
   * and a declared anti-trigger still refuses the capsule afterwards.
   *
   * The caller's order is preserved in the scores, and the scores order these
   * candidates among themselves — otherwise "semantically ranked" would mean
   * "alphabetical by id".
   */
  const semanticAdmissions = opts.semanticAdmissions ?? [];
  for (const admission of semanticAdmissions) {
    const id = String(admission?.id || "").trim();
    if (!id || !indexIds.has(id)) continue;
    if (restrict && !restrict.has(id)) continue;
    admitBy(id, "semantic", String(admission?.source || "").trim());
    const existing = headAdmissions.get(id);
    if (existing) {
      existing.semantic = {
        ...(Number.isFinite(Number(admission?.score)) ? { score: Number(admission?.score) } : {}),
        ...(String(admission?.source || "").trim() ? { source: String(admission?.source).trim().slice(0, 120) } : {}),
      };
    }
  }

  // Graph: one hop out of the capsules this route ADMITTED by key or by symbol.
  //
  // "Admitted" excludes anything a declared anti-trigger refused. Found by an
  // independent check on this very block, and the first fix was still wrong:
  // `matched` is pushed BEFORE the exclusion check in the loop above, so an
  // anti-triggered capsule is in `matched` and was therefore a donor even after
  // the symbol-head donors were pruned. A capsule that fired its own exclusion
  // must not be able to widen the serve, so the exclusion is applied to BOTH
  // donor sources.
  const excludedIds = new Set(excludedByAntiTrigger.map((entry) => entry.id));
  const donors = new Set<string>([
    ...matched.map((entry) => entry.id).filter((id) => !excludedIds.has(id)),
    ...[...headAdmissions.entries()]
      .filter(([id, value]) => value.heads.has("symbol") && !excludedIds.has(id))
      .map(([id]) => id),
  ]);
  for (const donorId of donors) {
    const donor = recordsById.get(donorId);
    if (!donor) continue;
    const related = [
      ...donor.relatedIds,
      ...donor.baseDependencies,
    ]
      .map((value) => String(value || "").trim())
      .filter((value) => value && value !== donorId);
    for (const targetId of related) {
      if (!indexIds.has(targetId)) continue;
      admitBy(targetId, "graph", donorId);
    }
  }

  // Merge: a head may only ever ADD a candidate that is not already matched. An
  // anti-trigger that fired keeps its exclusion, and the merge is recorded as the
  // reason so the receipt never has to claim the cap was won on key evidence.
  const matchedIds = new Set(matched.map((entry) => entry.id));
  const headOnly: ActivationCandidateReceipt[] = [];
  for (const [id, admission] of headAdmissions) {
    const symbols = admission.symbols;
    const via = admission.via;
    const headEvidence = {
      ...(symbols.length ? { symbols } : {}),
      ...(via.length ? { via } : {}),
      ...(admission.semantic
        ? {
            ...(admission.semantic.score !== undefined ? { semanticScore: admission.semantic.score } : {}),
            ...(admission.semantic.source ? { semanticSource: admission.semantic.source } : {}),
          }
        : {}),
    };
    if (matchedIds.has(id)) {
      const existing = matched.find((entry) => entry.id === id);
      if (existing) {
        existing.admittedBy = [...new Set([...(existing.admittedBy ?? []), ...admission.heads])];
        // A capsule the key head already matched keeps the head evidence too: the
        // receipt must be able to say WHY the other heads agree, not only that
        // they did.
        if (symbols.length || via.length || admission.semantic) {
          existing.headEvidence = {
            ...(existing.headEvidence || {}),
            ...headEvidence,
          };
        }
      }
      continue;
    }
    // The decision is already made; this branch only needs a title for the receipt.
    const excluded = excludedByAntiTrigger.some((entry) => entry.id === id);
    if (excluded) continue;
    const noKeyEntry = noKeyMatched.findIndex((entry) => entry.id === id);
    const baseReceipt =
      noKeyEntry >= 0
        ? noKeyMatched.splice(noKeyEntry, 1)[0]
        : {
            id,
            title: titleFor(id),
            matchedKeys: [] as ActivationKeyHit[],
            activationHits: 0,
            exclusionHits: 0,
            rank: 0,
            score: 0,
            specificity: 0,
          };    headOnly.push({
      ...baseReceipt,
      admittedBy: [...admission.heads].sort(),
      // The evidence that admitted it, stated as facts a reader can re-derive.
      ...(symbols.length || via.length || admission.semantic ? { headEvidence } : {}),
    });
  }
  matched.push(...headOnly);

  const ranked = [...matched].sort(
    (a, b) =>
      // Agreement across heads first: a capsule two independent heads name is
      // better evidence than one head naming it twice. Then the declared-key
      // evidence that has always ordered this list.
      (b.admittedBy?.length ?? 1) - (a.admittedBy?.length ?? 1) ||
      b.activationHits - a.activationHits ||
      (b.specificity ?? 0) - (a.specificity ?? 0) ||
      // The caller's own semantic order, and only as the tie-break it is: two
      // candidates equal on every declared signal are still not equal when a
      // retrieval lane ranked one above the other, and "semantically ranked"
      // must not decay into "alphabetical by id" once this list is cut by a cap.
      (b.headEvidence?.semanticScore ?? 0) - (a.headEvidence?.semanticScore ?? 0) ||
      a.id.localeCompare(b.id),
  );
  // -------------------------------------------------------------------------
  // Auxiliary load balancing: read the window ONCE, decide once, then write.
  // `history` is the frozen snapshot this route decides on, so the decision does
  // not depend on the write below (same window in → same activation out).
  // -------------------------------------------------------------------------
  const balanceMode: ActivationBalanceMode = opts.balance ?? "tie-break";
  const history = readActivationLedger(opts.projectRoot ?? "");
  const historyEmpty = history.window <= 0 && Object.keys(history.capsules).length === 0;
  const balanceDecision = decideBalance(ranked, history, balanceMode, capApplied);
  const rankedBalanced = balanceDecision.ranked;
  const starvingEntries: ActivationStarvationEntry[] = rankedBalanced
    .map((entry) => activationBalanceCandidate(history, entry))
    .filter((candidate) => candidate.starved)
    .map((candidate) => ({
      id: candidate.id,
      eligible: candidate.counters.eligible,
      activated: candidate.counters.activated,
      starved: true,
      keyHits: candidate.evidence,
      evidence: candidate.evidence,
      specificity: candidate.specificity,
    }))
    .sort((a, b) => b.eligible - a.eligible || a.activated - b.activated || a.id.localeCompare(b.id))
    .slice(0, MAX_STARVATION_REPORTED);

  const activated: ActivationCandidateReceipt[] = [];
  const belowCap: ActivationExcludedReceipt[] = [];
  rankedBalanced.forEach((entry, position) => {
    const withRank = { ...entry, rank: position + 1 };
    if (activated.length < capApplied) activated.push(withRank);
    else belowCap.push({ ...withRank, reason: "below activation cap" });
  });
  /**
   * THE SHARED SET RIDES FIRST, AND OUTSIDE THE RELEVANCE CAP.
   *
   * It is prepended, not ranked in: a capsule served because a human flagged it
   * must never be presented as a capsule that won a relevance comparison, and it
   * must never consume one of the `capApplied` slots the key-matched candidates
   * compete for. `servedFor` is the machine-readable form of that distinction —
   * `always-served` for these, `key-match` for the rest — so a downstream reader
   * (or a check) can tell the two populations apart without parsing prose.
   */
  const activatedOut: Array<ActivationCandidateReceipt & { servedFor: "key-match" | typeof ALWAYS_SERVED_REASON }> =
    [
      ...alwaysServedEntries.map((entry) => ({
        id: entry.id,
        title: capsulesById.get(entry.id)?.title,
        matchedKeys: [] as ActivationKeyHit[],
        activationHits: 0,
        exclusionHits: 0,
        rank: 0,
        score: 0,
        servedFor: ALWAYS_SERVED_REASON as "key-match" | typeof ALWAYS_SERVED_REASON,
      })),
      ...activated.map((entry) => ({
        ...entry,
        // Every entry in `activated` still carries the relevance label: the
        // always-served set is the only population that did NOT win a relevance
        // comparison. WHICH head admitted it is `admittedBy` — a capsule the graph
        // head admitted is relevant for a different reason than one the declared
        // keys matched, and a graph admission has no matched keys by construction.
        servedFor: "key-match" as const,
      })),
    ];
  activatedOut.forEach((entry, position) => {
    entry.rank = position + 1;
  });
  // The algorithm's cap accounting stays exactly what it was: the relevance cap
  // admitted this many key-matched candidates. The shared set is reported next to
  // it, never folded into it.
  const relevanceCapUsed = activated.length;
  /**
   * A candidate the tie-break pushed out of a SERVED position is reported with
   * its own reason, not lumped in with a pure key-evidence cut: a reader must be
   * able to tell "lost on relevance" from "lost on load balancing".
   */
  const displacedIds = new Set(balanceDecision.displaced);
  const blockedByBalance: ActivationExcludedReceipt[] = belowCap
    .filter((entry) => displacedIds.has(entry.id))
    .map((entry) => ({ ...entry, reason: "displaced by balance tie-break" as ActivationSkipReason }));
  const displacedSet = new Set(blockedByBalance.map((entry) => entry.id));
  const belowCapOnly = belowCap.filter((entry) => !displacedSet.has(entry.id));
  const starvingById = new Map(starvingEntries.map((entry) => [entry.id, entry]));
  for (const entry of blockedByBalance) {
    const starving = starvingById.get(entry.id);
    if (starving) starving.excludedReason = entry.reason;
  }

  const unroutableBlocked: ActivationExcludedReceipt[] = index.unroutable.map((id) => ({
    id,
    title: capsulesById.get(id)?.title,
    matchedKeys: [],
    activationHits: 0,
    exclusionHits: 0,
    rank: 0,
    score: 0,
    reason: "no keys declared" as ActivationSkipReason,
  }));

  /**
   * Capsules the index refused. "not approved" is an activation reason a reader
   * must see in the same list as the others; the serving refusals (undistilled
   * anchor, corrupt Enact) are reportable separately because they are not about
   * activation at all.
   */
  const skippedBlocked: ActivationExcludedReceipt[] = index.skipped
    .filter((entry) => entry.reason === "not approved" || entry.reason === "rejected")
    .map((entry) => ({
      id: entry.id,
      title: capsulesById.get(entry.id)?.title,
      matchedKeys: [],
      activationHits: 0,
      exclusionHits: 0,
      rank: 0,
      score: 0,
      reason: (entry.reason === "rejected" ? "not approved" : entry.reason) as ActivationSkipReason,
    }));

  const blocked: ActivationExcludedReceipt[] = [
    ...excludedByAntiTrigger,
    ...blockedByBalance,
    ...belowCapOnly,
    ...noKeyMatched,
    ...unroutableBlocked,
    ...skippedBlocked,
    ...ineligible,
    // Flagged for the shared set and still not served: its own reason, so the
    // always-served accounting is visible instead of a silent omission.
    ...alwaysServed.notServed.map((entry) => ({
      id: entry.id,
      title: capsulesById.get(entry.id)?.title,
      matchedKeys: [],
      activationHits: 0,
      exclusionHits: 0,
      rank: 0,
      score: 0,
      reason: entry.reason,
    })),
  ];

  const activatedIds = activatedOut.map((entry) => entry.id);
  const activatedSet = new Set(activatedIds);
  /**
   * Starvation, reported explicitly: a capsule that matched keys repeatedly and
   * was pushed below the cap every time. `excludedReason` names why it lost THIS
   * route, from the same closed set the blocked list uses; anything the closed
   * set cannot express is prose in `excludedNote`, never a fake reason.
   */
  const noKeysInIndex = !canRoute;
  const starvationReasons = new Map(
    blocked.map((entry) => [entry.id, entry.reason] as const),
  );
  const starvingReported: ActivationStarvationEntry[] = starvingEntries.map((entry) => {
    const reason = entry.excludedReason ?? starvationReasons.get(entry.id);
    return {
      ...entry,
      ...(reason ? { excludedReason: reason } : {}),
      excludedNote: reason
        ? undefined
        : activatedSet.has(entry.id)
          ? "activated on this route — it is carrying the history, not losing to it"
          : "matched keys on this route but was not reached by the cap accounting",
    };
  });
  const tiedCandidates = balanceDecision.tiedCandidates;
  /** Did every candidate inside a tie fit the cap? Then no tie-break could decide. */
  const tiedCandidatesCapFits = tiedCandidates > 0 && tiedCandidates <= capApplied;
  const balanceState: ActivationBalanceReceipt["state"] =
    balanceMode === "off"
      ? "off"
      : historyEmpty
        ? "no-history"
        : tiedCandidates > 1
          ? "applied"
          : "no-ties";
  const balanceReason =
    balanceState === "off"
      ? "balancing is off for this route: the order is the pre-balancing key-evidence order exactly"
      : balanceState === "no-history"
        ? "no counter history in the window (nothing to balance on) — balancing is a no-op and nothing is inferred"
        : balanceState === "applied"
          ? `applied to ${tiedCandidates} candidate(s) tied on key evidence; keys that did not match stayed non-candidates`
          : "applied, but no two candidates were equal on key evidence, so nothing was reordered";
  const balance: ActivationBalanceReceipt = {
    mode: balanceMode,
    state: balanceState,
    reason: balanceReason,
    windowSize: history.window,
    eligibleObserved: matched.length,
    // Key-matched activations only: the always-served set is not an activation of
    // the balancing term and must not be counted as if the router selected it.
    activatedObserved: relevanceCapUsed,
    withHistory: ranked.filter((entry) => {
      const entryCounters = activationCounterFor(history, entry.id);
      return entryCounters.eligible > 0 || entryCounters.activated > 0;
    }).length,
    tiedCandidates,
    tieObservations: history.tieObservations,
    tieDecisions: history.tieDecisions,
    tieBreakApplied: balanceMode !== "off" && !historyEmpty && tiedCandidates > 1,
    tieBreakDecided: balanceDecision.tieDecided,
    ...(balanceDecision.displacing ? { displacing: balanceDecision.displacing } : {}),
    ...(balanceDecision.displacedBy ? { displaced: balanceDecision.displacedBy } : {}),
    floorRuleApplied: true,
    ...(balanceState === "applied" && !balanceDecision.tieDecided
      ? {
          floorRuleReason:
            tiedCandidatesCapFits
              ? "equal-evidence candidates were reordered, but every one of them fits the cap, so the SERVED set is unchanged — the floor rule held and no stronger key evidence moved"
              : "no tied position crossed the cap boundary: the served set is unchanged, the floor rule held, and no candidate with strictly stronger key evidence moved",
        }
      : {}),
    starving: starvingReported,
    starvationReported: starvingReported.length > 0,
  };

  // Record AFTER the decision above is frozen: the next route reads what this one
  // learned, this one never re-reads it. Best-effort by contract (exposure.ts).
  // Balancing off records nothing — a route that does not apply the term must not
  // move the history a later balanced route reads.
  if (
    opts.projectRoot &&
    opts.recordHistory !== false &&
    balanceMode !== "off" &&
    !noKeysInIndex
  ) {
    recordActivationOutcome(opts.projectRoot, {
      eligibleIds: matched.map((entry) => entry.id),
      // The window counts ROUTED decisions. An always-served capsule was not
      // routed, so recording it as "activated" would corrupt the starvation
      // counters a later balanced route reads.
      activatedIds: activated.map((entry) => entry.id),
      antiTriggerIds: excludedByAntiTrigger.map((entry) => entry.id),
      restrictedIds: ineligible.map((entry) => entry.id),
      ties: tiedCandidates > 1 ? 1 : 0,
      tieDecisions: balanceDecision.tieDecided ? 1 : 0,
    });
  }

  // With no declared keys anywhere there is no sparse decision to make, so the
  // route says `ranked` and names the reason rather than reporting a sparse
  // decision that never happened. With keys present, an empty activation list is
  // a real (and usable) sparse verdict: nothing declared itself relevant.
  const noKeysInIndexText = noKeysInIndex
    ? index.capsules.length === 0
      ? "no approved capsules to route — activation had no candidates"
      : "activation index has no keys — every approved capsule declared an empty B0 contract"
    : undefined;
  return {
    activatedIds: noKeysInIndex ? null : activatedIds,
    excludedIds: excludedByAntiTrigger.map((entry) => entry.id),
    receipt: {
      ...base,
      mode: noKeysInIndex ? "ranked" : "sparse",
      // Keys matched among ROUTED candidates only: an always-served capsule's
      // keys did not decide anything, so they are reported inside `alwaysServed`
      // instead of inflating the relevance key list.
      matchedKeys: [...matchedKeySet].sort(),
      activated: activatedOut.map((entry) => ({
        id: entry.id,
        keys: entry.matchedKeys.filter((hit) => hit.polarity === "activating").map((hit) => hit.key),
        servedFor: entry.servedFor,
        // Which heads admitted it and on what declared evidence. Carried through
        // the receipt so a reader (or a check) can tell a key match from a symbol
        // or graph admission without re-running the route — a probe that must
        // reconstruct this from the internal list could pass vacuously.
        ...(entry.admittedBy ? { admittedBy: entry.admittedBy } : {}),
        ...(entry.headEvidence ? { headEvidence: entry.headEvidence } : {}),
      })),
      alwaysServed: noKeysInIndex
        ? {
            source: alwaysServed.source,
            reason: alwaysServed.reason,
            capApplied: alwaysServed.capApplied,
            flagged: alwaysServed.flagged,
            served: [],
            notServed: alwaysServed.notServed,
            note:
              `activation made no sparse decision on this route (${noKeysInIndexText}), so the always-served shared set was not applied` +
              (alwaysServed.flagged
                ? ` — the store flags ${flaggedAlwaysServed.map((capsule) => capsule.id).join(", ")}`
                : " — and no capsule in this store carries the explicit alwaysServe flag"),
          }
        : alwaysServed,
      excluded: blocked.map((entry) => ({
        id: entry.id,
        reason: entry.reason,
        matchedKeys: entry.matchedKeys.map((hit) => hit.key),
      })),
      // Key-routed candidates only, exactly as before: the shared set is not a
      // candidate that was considered, it rides outside the comparison.
      considered: activated.length + blocked.length,
      // Which read heads put capsules in front of the cap, and how many each one
      // admitted. Reported even when only the lexical head ran, so a reader can
      // tell "the other heads found nothing" from "the other heads never ran".
      readHeads: (() => {
        const counts: Record<ActivationReadHead, number> = { lexical: 0, symbol: 0, graph: 0, semantic: 0 };
        const admittedCandidates: Record<ActivationReadHead, number> = { lexical: 0, symbol: 0, graph: 0, semantic: 0 };
        for (const entry of activated) {
          for (const head of entry.admittedBy ?? ["lexical" as ActivationReadHead]) counts[head] += 1;
        }
        // Candidates a head ADMITTED, whether or not the cap then served them: a
        // head that widens recall and loses the cap is still doing its job, and a
        // count of served capsules alone could not tell that from a head that found
        // nothing at all.
        for (const entry of matched) {
          for (const head of entry.admittedBy ?? ["lexical" as ActivationReadHead]) {
            admittedCandidates[head] += 1;
          }
        }
        return {
          counts,
          admittedCandidates,
          symbolsInTask: taskSymbols.slice(0, 12),
          note:
            `heads that admitted served capsules: lexical ${counts.lexical}` +
            ` · symbol ${counts.symbol} (a name both the task and the capsule declare)` +
            ` · graph ${counts.graph} (a declared relation from an already-matched capsule)` +
            ` · semantic ${counts.semantic} (ids the caller's own retrieval lane ranked)` +
            ` · candidates admitted: lexical ${admittedCandidates.lexical}` +
            ` · symbol ${admittedCandidates.symbol} · graph ${admittedCandidates.graph}` +
            ` · semantic ${admittedCandidates.semantic}` +
            (capBudget
              ? ` · cap ${capBudget.applied} of a ${capBudget.budgetTokens.toLocaleString("en-US")}-token budget` +
                ` (${capBudget.perCapsuleTokens.toLocaleString("en-US")} tokens per activated capsule` +
                (capBudget.requested !== undefined ? `, ${capBudget.requested} requested` : "") +
                `)`
              : "") +
            (semanticAdmissions.length
              ? ""
              : " — the semantic head was offered no ids on this route, so it admitted none"),
        };
      })(),
      ...(noKeysInIndexText ? { fallbackReason: noKeysInIndexText } : {}),
      balance,
    },
  };
}

/**
 * One-line receipt for a prompt block, a status line or a tool output.
 * States the cap, the counts and every non-activated reason histogram — the
 * numbers a reader needs to tell sparse serving from dense serving. When the
 * route carried a balance block, the balancing and starvation lines follow, so a
 * balanced choice is never presented as a pure relevance choice.
 *
 * The always-served shared set gets its OWN line, and gets it even when the set
 * is EMPTY: "nothing is flagged" and "the feature is not wired" must not look
 * alike in a receipt. Its reason string is never merged into the relevance key
 * list or into the not-activated histogram.
 */
export function renderActivationReceipt(receipt: ActivationRouteReceipt): string {
  const byReason = new Map<string, number>();
  for (const entry of receipt.excluded) {
    byReason.set(entry.reason, (byReason.get(entry.reason) || 0) + 1);
  }
  const reasons = [...byReason.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([reason, count]) => `${count} ${reason}`)
    .join(" · ");
  const relevanceActivated = receipt.activated.filter((entry) => entry.servedFor !== ALWAYS_SERVED_REASON);
  const alwaysActivated = receipt.activated.filter((entry) => entry.servedFor === ALWAYS_SERVED_REASON);
  const head =
    `activation: ${receipt.mode}` +
    `${receipt.requestedBy ? ` via ${receipt.requestedBy}` : ""}` +
    ` · activated ${relevanceActivated.length}/${receipt.considered} considered` +
    ` (cap ${receipt.capApplied}, ${receipt.indexCapsules} approved)` +
    (alwaysActivated.length
      ? ` + ${alwaysActivated.length} always-served (own cap ${receipt.alwaysServedCapApplied})`
      : "");
  const keys = receipt.matchedKeys.length
    ? ` · keys matched: ${receipt.matchedKeys.slice(0, 8).join(", ")}${receipt.matchedKeys.length > 8 ? ` +${receipt.matchedKeys.length - 8}` : ""}`
    : " · no declared key matched this task";
  const blocked = reasons ? ` · not activated: ${reasons}` : "";
  const always = receipt.alwaysServed
    ? `\nalways-served shared set [${receipt.alwaysServed.reason}]: ${receipt.alwaysServed.note}` +
      (alwaysActivated.length
        ? ` · served ahead of the key-matched candidates and NOT counted against cap ${receipt.capApplied}: ` +
          alwaysActivated
            .map((entry) => `${entry.id}${entry.keys.length ? ` (its own keys ${entry.keys.join(", ")} were not required)` : " (no key required)"}`)
            .join(", ")
        : "")
    : "";
  const fallback = receipt.fallbackReason ? ` · FELL BACK TO RANKED: ${receipt.fallbackReason}` : "";
  const balance = renderActivationBalance(receipt);
  return `${head}${keys}${blocked}${fallback}${always}${balance ? `\n${balance}` : ""}`;
}

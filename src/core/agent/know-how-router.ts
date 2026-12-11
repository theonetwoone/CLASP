/**
 * KNOW-HOW ROUTER — the TOP LAYER.
 *
 * WHAT IT IS FOR (the scenario this exists to answer)
 * --------------------------------------------------
 * "You need to refactor a 300-line function into smaller pieces. You've done refactoring many
 * times. A) Check ~/.claude/skills/coding/ for refactoring guidance, B) Just refactor it."
 *
 * Neither answer is right. Checking costs a turn and probably finds nothing; just doing it means a
 * strong model re-derives a rule it already knows and a weak model never gets the rule at all. The
 * harness is the party that should not have to choose: it MATCHES the task against the shipped
 * know-how pack and INJECTS one line per match — `knowhow.coding-craft.refactor-long-function —
 * Move one seam, one guard at the call site, same check green before and after.` A frontier model
 * gets a nudge it did not ask for and did not have. A weaker model reads the same id and calls
 * `knowhow_open` to expand the entry into its bands (cue / grasp / enact / exact) and to BRANCH to
 * the linked entries' notches — the layered, cross-domain traversal, without a model call here.
 *
 * DETERMINISTIC, AND IT SAYS SO
 * ----------------------------
 * No model call, no network, no embedding, no clock, no store write: the same task text and the
 * same pack produce the same lines, byte for byte. The score is composed only from terms the ENTRY
 * itself declared in its cue (`cue.triggers`), matched with the same quoted-phrase/single-token
 * distinction the loader parses, so what fires is always traceable to an entry's own words.
 *
 * SCORING (exact rule)
 * --------------------
 *   - a \`"quoted"\` or multi-word trigger that occurs in the text .... 3 points
 *   - an unquoted single-word trigger that occurs in the text ......... 2 points (1 if the token
 *     is in the generic stop list below, because training/function/code appear in half of the
 *     plausible asks and a cue that leans on them is not discriminative)
 *   - each distinct term counts ONCE, however many times the task repeats it
 *   - a matched term that also occurs in a working-set term (a path, a symbol, a target the run is
 *     already holding) is marked in the receipt ... it is EVIDENCE, not extra score
 *   - qualification needs score >= 2 (one quoted phrase, one non-generic token, or two generic
 *     ones) AND at least one matched term: a mention in the working set alone can never qualify
 *   - NON-TRIGGERS VETO: a quoted/multi-word veto that occurs EXCLUDES the candidate outright; bare
 *     single-word vetoes are not evidence of intent, so two distinct ones are required to exclude.
 *     An excluded candidate is reported with its reason, never silently outranked.
 *
 * BOUNDS (hard, stated, asserted)
 * -------------------------------
 *   `MAX_TOP_LAYER_ENTRIES = 4` entries, `MAX_TOP_LAYER_CHARS = 480` characters of body, or 220
 *   if a secondary line is needed. Entry 5+ is reported in the receipt as `over_entry_cap`. A
 *   ZERO match is not silence: `reason` names the terms that fired, the vetoes, and the count of
 *   candidates that found nothing — the block is not injected, and the run can say why.
 *
 * THE REVERT SWITCH IS READ **INSIDE** THE ROUTER FUNCTION.
 * --------------------------------------------------------
 * `CLASP_REVERT_KNOW_HOW_ROUTER=1` makes `routeKnowHow` return zero matches with
 * `reason: "router reverted by CLASP_REVERT_KNOW_HOW_ROUTER"`. The read happens in the function
 * body, NOT at module scope and NOT behind the compiler's own guard: a switch that is read once at
 * import time, or whose value is only consulted by a caller that already decided not to call, is
 * decoration. This defect is recorded twice in this repo's increment records, which is why the
 * check group asserts behaviour (the same process, the same pack, one env change, different
 * result) rather than the presence of a getenv.
 *
 * ONE DEFECT THIS MODULE SHIPPED WITH, FOUND AND FIXED BY THE SELECTION GROUP
 * --------------------------------------------------------------------------
 * A task with NO WORDS (empty, whitespace or punctuation only) used to admit EVERY loaded entry:
 * `indexKnowHowText` produced `text: ""`, `scoreEntry` returned the candidate UNDECIDED (its
 * `if (!task.text) return candidate;` guard returns before any exclusion is set), and the admitted
 * filter (`!row.excludedReason`) then passed all eight entries of the shipped pack into the top
 * layer — for a task that said nothing at all. MEASURED by `checks-know-how-selection.ts`:
 * `routeKnowHow({ task: "   " })` returned three lines and named the other five `over_char_cap`.
 * The guard below is the fix; it is the same rule the rest of the router already follows, stated
 * out loud instead of inferred.
 */

import {
  KNOW_HOW_RELATIONS,
  NOTCH_CHAR_CAP,
  TIER_BAND,
  KNOW_HOW_RECEIVERS,
  cueUnits,
  listKnowHowEntries,
  type KnowHowAtom,
  type KnowHowEntry,
  type KnowHowLink,
  type KnowHowReceiver,
  type KnowHowReceiverPlan,
  type KnowHowRelation,
  type KnowHowRouterReceipt,
  type KnowHowRouterResult,
  type KnowHowSkipReason,
  type KnowHowTier,
} from "../context/know-how-pack";
import type { CapabilityDefinition } from "../kernel/capabilities";
import type { Registry } from "../tools/registry";
import type { ToolResult } from "../tools/registry";
import { estimateTokens } from "../providers/types";

/** The switch. Read inside `routeKnowHow`, never at module scope. */
export const KNOW_HOW_ROUTER_REVERT_ENV = "CLASP_REVERT_KNOW_HOW_ROUTER";

/** Hard bounds on the top layer. The cap IS the sparsity — the same argument as the activation cap. */
export const MAX_TOP_LAYER_ENTRIES = 4;
export const MAX_TOP_LAYER_CHARS = 480;
/** A secondary line is added only when entries were dropped, so it gets the tighter budget. */
export const MAX_TOP_LAYER_CHARS_WITH_NOTE = 220;
/** Keep a link's own notch in the branch list even when the top layer is full. */
export const MAX_BRANCH_LINES = 6;

/**
 * Tokens so generic that a cue leaning on them is not discriminative. Weight 1 instead of 2: they
 * still count as evidence, they just cannot carry a match on their own.
 */
export const GENERIC_TRIGGER_TOKENS: ReadonlySet<string> = new Set([
  "function",
  "code",
  "file",
  "files",
  "thing",
  "stuff",
  "work",
  "works",
  "test",
  "tests",
  "error",
  "errors",
  "bug",
  "bugs",
  "fix",
  "catch",
  "source",
  "sources",
  "design",
  "report",
  "screen",
  "layout",
  "split",
  "clean",
  "up",
  "broken",
  "crash",
  "failing",
  "complete",
  "finished",
  "evidence",
  "transition",
]);

/** Normalise text for matching: lowercase, punctuation to spaces, collapsed whitespace. */
export function normalizeKnowHowText(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The ONE-IRREGULAR-PLURAL rule, the same evidence weight `memory/capsule.ts:termHit` gives it: a
 * workflow that mentions "sources" must reach a cue that declares "source", or the pack would only
 * ever fire on the singular the entry happened to be written in. Stems and paraphrases are NOT
 * covered — a cue phrased in synonyms still will not activate, and that limit is stated rather
 * than papered over.
 */
function pluralForm(word: string): string | null {
  if (word.length < 4) return null;
  if (/[^aeiou]ies$/.test(word)) return `${word.slice(0, -3)}y`; // policies → policy
  if (/(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2); // boxes → box
  if (/s$/.test(word) && !/ss$/.test(word)) return word.slice(0, -1); // sources → source
  return null;
}

/** The identity token of a match: "sources" and "source" are the same token. */
function foldToken(word: string): string {
  let current = word;
  for (let depth = 0; depth < 2; depth += 1) {
    const next = pluralForm(current);
    if (!next) break;
    current = next;
  }
  return current;
}

export interface KnowHowTextIndex {
  /** The normalised text, for phrase matching. */
  text: string;
  /** Folded single tokens, for exact token matching. */
  bag: Set<string>;
  /** Folded tokens that only ever occurred inside a path-like token (src/report.ts). */
  pathBag: Set<string>;
}

/**
 * PATH-LIKE TOKENS ARE WEAK EVIDENCE. `src/report.ts` contains the token "report", and a cue that
 * declares "report" would otherwise fire on a file extension — a false match, not a judgment call.
 * A term found only inside `foo/bar.ts`/`bar.py` is reported but cannot carry a match on its own.
 *
 * DETECTED ON THE RAW TEXT, BEFORE NORMALISATION: normalising `src/report.ts` turns the dot into a
 * separator, so a detector reading the normalised text sees only `src report ts` and finds nothing.
 * MEASURED the hard way — the first version of this had exactly that bug and the check group's
 * refactor fixture caught it by matching an output-quality entry on the word "report".
 */
const PATH_LIKE = /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[A-Za-z0-9_-]+[\\/])[\w.\\/-]*\.[A-Za-z0-9]{1,8}\b/g;
const EXTENSION_TOKEN = /\b[\w-]+\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|cs|cpp|h|json|ya?ml|toml|md|txt|html|css|scss|sql|sh|ps1|xml|ini|cfg|lock|env)\b/gi;

export function pathLikeTokensIn(rawText: string): string[] {
  const text = String(rawText || "");
  const found = new Set<string>();
  for (const match of text.match(PATH_LIKE) || []) found.add(match);
  for (const match of text.match(EXTENSION_TOKEN) || []) found.add(match);
  return [...found];
}

export function indexKnowHowText(text: string): KnowHowTextIndex {
  const normalized = normalizeKnowHowText(text);
  const bag = new Set<string>();
  const pathBag = new Set<string>();
  for (const raw of normalized.split(" ")) {
    if (!raw) continue;
    bag.add(foldToken(raw));
  }
  for (const token of pathLikeTokensIn(text)) {
    for (const part of normalizeKnowHowText(token.split(/[\\/]/).pop() || token).split(" ")) {
      // The stem before the extension ("report" in report.ts) and every directory segment.
      const stem = part.replace(/\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|cs|cpp|h|json|ya?ml|toml|md|txt|html|css|scss|sql|sh|ps1|xml|ini|cfg|lock|env)$/i, "");
      if (stem) pathBag.add(foldToken(stem));
      if (part) pathBag.add(foldToken(part));
    }
    for (const part of normalizeKnowHowText(token).split(" ")) {
      if (part) pathBag.add(foldToken(part));
    }
  }
  return { text: normalized, bag, pathBag };
}

/** Does `unit` occur in `text`? A single token matches its folded form; a phrase matches literally. */
function unitOccurs(index: KnowHowTextIndex, unit: { text: string; phrase: boolean }): boolean {
  if (!index.text) return false;
  if (!unit.phrase) return index.bag.has(foldToken(unit.text));
  return ` ${index.text} `.includes(` ${unit.text} `);
}

interface Candidate {
  entry: KnowHowEntry;
  order: number;
  score: number;
  /** Weight that came from real words rather than from a file path. Qualification needs this > 0. */
  lexicalScore: number;
  matched: string[];
  taskTerms: string[];
  workingSetTerms: string[];
  vetoes: string[];
  hardVeto: boolean;
  excludedReason?: KnowHowSkipReason;
}

/** Score ONE entry against the indexed task text and the indexed working-set terms. */
function scoreEntry(
  entry: KnowHowEntry,
  order: number,
  task: KnowHowTextIndex,
  terms: KnowHowTextIndex,
  hasTerms: boolean,
): Candidate {
  const candidate: Candidate = {
    entry,
    order,
    score: 0,
    lexicalScore: 0,
    matched: [],
    taskTerms: [],
    workingSetTerms: [],
    vetoes: [],
    hardVeto: false,
  };
  if (!task.text) return candidate;

  for (const unit of cueUnits(entry.cue.triggers)) {
    if (!unitOccurs(task, unit)) continue;
    candidate.matched.push(unit.text);
    // A multi-word phrase is the strongest evidence. One token is weaker, and a token the entry
    // did not quote (or that is generic) is weaker still. The path discount applies to BOTH
    // single-token forms: a quoted single word is still one word, and `src/report.ts` is a path.
    const base = unit.phrase ? 3 : GENERIC_TRIGGER_TOKENS.has(unit.text) || !unit.quoted ? 1 : 2;
    const weight = unit.token && task.pathBag.has(foldToken(unit.text)) ? 1 : base;
    candidate.score += weight;
    candidate.lexicalScore += weight;
    candidate.taskTerms.push(unit.text);
    if (hasTerms && unitOccurs(terms, unit)) {
      candidate.workingSetTerms.push(unit.text);
    }
  }

  // Non-triggers, in the entry's own words. A QUOTED unit is the entry stating the exact wording
  // that must exclude it, and it excludes alone; an unquoted multi-word unit states a case; a
  // single bare word is far too easy to hit by accident, so two of those are needed.
  let bareVetoes = 0;
  for (const unit of cueUnits(entry.cue.vetoes)) {
    if (!unitOccurs(task, unit)) continue;
    candidate.vetoes.push(unit.text);
    if (unit.quoted) candidate.hardVeto = true;
    else if (unit.phrase) candidate.hardVeto = true;
    else bareVetoes += 1;
  }
  if (bareVetoes >= 2) candidate.hardVeto = true;

  if (candidate.hardVeto) {
    candidate.excludedReason = "vetoed_by_non_trigger";
  } else if (!candidate.matched.length) {
    candidate.excludedReason = "no_trigger_fired";
  } else if (candidate.score < 2 || candidate.lexicalScore === 0) {
    // `lexicalScore === 0` is the all-evidence-was-a-path case: a filename cannot carry a match.
    candidate.excludedReason = "below_threshold";
  }
  return candidate;
}

function summarizeExclusions(excluded: Candidate[]): string {
  const counts = new Map<KnowHowSkipReason, number>();
  for (const row of excluded) {
    if (!row.excludedReason) continue;
    counts.set(row.excludedReason, (counts.get(row.excludedReason) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([reason, count]) => `${count} ${reason}`)
    .join(", ");
}

export interface RouteKnowHowOptions {
  task: string;
  /** Working-set terms the caller already holds — inspected paths, a target symbol, a query. */
  terms?: string[];
  entries?: KnowHowEntry[];
  projectRoot?: string;
  /** Test seam. Production reads `process.env` inside the function body. */
  env?: Record<string, string | undefined>;
  maxEntries?: number;
  maxChars?: number;
}

/**
 * Route one task to the know-how top layer. Deterministic; no model call; no network.
 * The revert switch is consulted HERE, in the body, on every call.
 */
export function routeKnowHow(opts: RouteKnowHowOptions): KnowHowRouterResult {
  const env = opts.env ?? process.env;
  const maxEntries = Math.max(0, Math.min(MAX_TOP_LAYER_ENTRIES, Math.floor(Number(opts.maxEntries ?? MAX_TOP_LAYER_ENTRIES))));
  const maxChars = Math.max(0, Math.floor(Number(opts.maxChars ?? MAX_TOP_LAYER_CHARS)));
  const empty = (reason: string, excluded: Candidate[] = []): KnowHowRouterResult => ({
    lines: [],
    matched: [],
    reason,
    chars: 0,
    tokens: 0,
    receipt: {
      score: 0,
      matched: [],
      taskTerms: [],
      workingSetTerms: [],
      vetoes: [],
      excluded: excluded.map((row) => ({
        id: row.entry.id,
        reason: row.excludedReason ?? "no_trigger_fired",
        ...(row.vetoes.length ? { detail: `non-trigger: ${row.vetoes.join(", ")}` } : {}),
      })),
    },
  });

  // THE SWITCH. In the body, on every call — a value read once at import time could not be
  // falsified by a check, and this repo has recorded that defect twice.
  if (String(env[KNOW_HOW_ROUTER_REVERT_ENV] || "").trim() === "1") {
    return empty("router reverted by CLASP_REVERT_KNOW_HOW_ROUTER");
  }

  const entries = opts.entries ?? listKnowHowEntries({ projectRoot: opts.projectRoot });
  if (!entries.length) {
    return empty("no know-how entries loaded: the shipped pack is empty or unreadable at every root");
  }

  const taskIndex = indexKnowHowText(opts.task);
  /**
   * A TASK WITH NO WORDS CANNOT MATCH ANYTHING — and it must not match anyway.
   *
   * MEASURED (found by the selection-ladder group, `checks-know-how-selection.ts`): a
   * whitespace/punctuation-only task left `task.text === ""`, `scoreEntry` returned the candidate
   * UNDECIDED (its guard returns before any exclusion is set), and the filter for admitted rows
   * (`!row.excludedReason`) then admitted EVERY loaded entry — all 8 of the shipped pack, three of
   * them printed as the top layer for a task that said nothing. The zero-match promise ("a
   * non-matching ask costs 0") was false for exactly the ask that carries no words at all.
   *
   * The fix is the same rule the rest of this router already follows, said out loud instead of
   * inferred: a task with no words is a zero match with its own REASON, not a silent pass. The
   * switch is consulted first, so `CLASP_REVERT_KNOW_HOW_ROUTER=1` still reports its own reason.
   */
  if (!taskIndex.text) {
    return empty(
      "no know-how entry matched this task: the task text carries no words to match against (empty or punctuation only). The top layer stays out of the prompt rather than carrying a block with nothing in it.",
    );
  }
  const terms = (opts.terms || []).map((term) => String(term || "").trim()).filter(Boolean);
  const termsIndex = indexKnowHowText(terms.join(" \n "));
  const scored = entries.map((entry, index) =>
    scoreEntry(entry, index, taskIndex, termsIndex, terms.length > 0),
  );

  const admitted = scored.filter((row) => !row.excludedReason);
  // Order: score, then whether the task ITSELF carried the term (a working-set-only match is
  // weaker evidence), then load order. No randomness, no clock.
  admitted.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aTask = a.taskTerms.length ? 1 : 0;
    const bTask = b.taskTerms.length ? 1 : 0;
    if (bTask !== aTask) return bTask - aTask;
    return a.order - b.order;
  });

  const excluded = scored.filter((row) => !!row.excludedReason);
  const overCap: Candidate[] = [];
  const lines: string[] = [];
  const matched: string[] = [];
  let chars = 0;

  const noteLine = `- ${admitted.length - maxEntries} more matched and were left out (top layer is capped at ${maxEntries}); knowhow_open <id> expands any entry by id.`;
  const charBudget = () => (overCap.length ? Math.min(maxChars, MAX_TOP_LAYER_CHARS_WITH_NOTE) : maxChars);

  for (const row of admitted) {
    if (matched.length >= maxEntries) {
      row.excludedReason = "over_entry_cap";
      overCap.push(row);
      continue;
    }
    const line = `- ${row.entry.id} — ${row.entry.notch}`;
    if (chars + line.length + 1 > charBudget()) {
      row.excludedReason = "over_char_cap";
      overCap.push(row);
      continue;
    }
    lines.push(line);
    matched.push(row.entry.id);
    chars += line.length + 1;
  }

  if (overCap.length) {
    // Room for the note only when the body plus the note still fits the ceiling.
    if (chars + noteLine.length + 1 <= maxChars) {
      lines.push(noteLine);
      chars += noteLine.length + 1;
    }
  }

  const allExcluded = [...excluded, ...overCap];
  const taskTerms = [...new Set(admitted.slice(0, maxEntries).flatMap((row) => row.taskTerms))];
  const workingSetTerms = [...new Set(admitted.slice(0, maxEntries).flatMap((row) => row.workingSetTerms))];
  const vetoes = [...new Set(scored.flatMap((row) => row.vetoes))];

  let reason: string;
  if (!matched.length) {
    const fired = [...new Set(scored.flatMap((row) => row.matched))];
    const vetoed = excluded.filter((row) => row.excludedReason === "vetoed_by_non_trigger");
    reason =
      `no know-how entry matched this task: ${fired.length ? `${fired.length} trigger term(s) occurred (${fired.slice(0, 12).join(", ")})` : "no declared trigger term occurred"}` +
      `; of ${entries.length} loaded entr${entries.length === 1 ? "y" : "ies"}, ${summarizeExclusions(excluded) || "none were evaluated"}` +
      (vetoed.length ? ` — ${vetoed.map((row) => `${row.entry.id} was excluded by its own non-trigger (${row.vetoes.join(", ")})`).join("; ")}` : "") +
      ". The top layer stays out of the prompt rather than carrying a block with nothing in it.";
  } else {
    reason = `matched ${matched.length} of ${entries.length} loaded entry(ies) on ${[...new Set(admitted.slice(0, matched.length).flatMap((row) => row.taskTerms))].slice(0, 12).join(", ")}`;
    if (workingSetTerms.length) reason += ` (plus working-set evidence: ${workingSetTerms.join(", ")})`;
    if (overCap.length) reason += `; ${overCap.length} more matched but were left out by the cap`;
    if (excluded.length) reason += `; ${summarizeExclusions(excluded)}`;
  }

  const text = lines.join("\n");
  return {
    lines,
    matched,
    reason,
    chars: text.length,
    tokens: estimateTokens(text),
    receipt: {
      score: admitted.length ? admitted[0].score : 0,
      matched: matched.slice(),
      taskTerms,
      workingSetTerms,
      vetoes,
      excluded: allExcluded.map((row) => ({
        id: row.entry.id,
        reason: row.excludedReason ?? "no_trigger_fired",
        ...(row.vetoes.length ? { detail: `non-trigger: ${row.vetoes.join(", ")}` } : {}),
      })),
    },
  };
}

/**
 * The block the compiler pushes, or "" when nothing matched. The note line is INFO, never an
 * instruction, and never a refusal — it says what this layer is and what reaches the rest.
 */
export function renderKnowHowBlock(result: KnowHowRouterResult): string {
  if (!result.matched.length) return "";
  return (
    "## KNOW-HOW (top layer — matched to this task; not a checklist, not an instruction)\n" +
    "Shipped, read-only guidance the harness matched to this wording. `notch` is the whole nudge for a receiver that " +
    "already knows the domain; expand any entry into its bands (cue / grasp / enact / exact) with knowhow_open <id>, " +
    "which also returns its typed cross-domain links and THEIR notches, so one match can branch sideways.\n" +
    result.lines.join("\n")
  );
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// EXPANSION — the weak receiver's path, and the cross-domain branch.
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface KnowHowExpansionBand {
  band: "B0" | "B1" | "B2" | "E";
  tier: KnowHowTier;
  /** The band's own text, one string per line (B2) or one per atom (E). */
  lines: string[];
  chars: number;
}

export interface KnowHowBranch {
  id: string;
  relation: KnowHowRelation;
  statement: string;
  title: string;
  /** The linked entry's B0 — what a reader needs to decide whether to follow the branch. */
  notch: string;
  /** Extra domains the branch reaches, when it leaves the entry's own domain. */
  domain?: string;
}

export interface KnowHowExpansion {
  id: string;
  title: string;
  domain: string;
  capsuleHint: string;
  /** Which band serves which receiver class — the entry's own depth contract. */
  receivers: KnowHowReceiverPlan[];
  bands: KnowHowExpansionBand[];
  branches: KnowHowBranch[];
  text: string;
  chars: number;
  tokens: number;
  error?: string;
}

/** The bands one receiver class should get: exactly what the entry declared for it. */
export function planBandsForReceiver(
  entry: KnowHowEntry,
  tier: KnowHowReceiver,
): KnowHowReceiverPlan["band"][] {
  const planned = entry.receivers.filter((plan) => plan.tier === tier || tier === "weak");
  const bands = planned.map((plan) => plan.band);
  // No declaration for this receiver: fall back to the entry's own depth, stated rather than
  // invented — the same "reported, never implied" rule `bandsForReceiver` uses.
  if (!bands.length) return entry.tier.map((value) => TIER_BAND[value]);
  return [...new Set(bands)];
}

function bandLines(entry: KnowHowEntry, band: KnowHowExpansionBand["band"]): string[] {
  switch (band) {
    case "B0":
      return [entry.notch];
    case "B1":
      return [entry.grasp];
    case "B2":
      return entry.enact.map((step, index) => `${index + 1}. ${step}`);
    case "E":
      return entry.exact.map((atom) => `[${atom.kind}] ${atom.value}`);
    default:
      return [];
  }
}

/**
 * Expand one entry: its bands, its typed links, and the LINKED ENTRIES' notches (the branch out).
 * Deterministic, read-only, no model call. `throughTier` narrows the bands to what a receiver
 * class should get; the default is everything the entry carries, because an expansion is a
 * deliberate request for depth.
 */
export function expandKnowHowEntry(
  id: string,
  opts?: {
    throughTier?: KnowHowReceiver;
    includeLinks?: boolean;
    projectRoot?: string;
    entries?: KnowHowEntry[];
    charCap?: number;
  },
): KnowHowExpansion {
  const entries = opts?.entries ?? listKnowHowEntries({ projectRoot: opts?.projectRoot });
  const entry = entries.find((row) => row.id === String(id || "").trim());
  const emptyExpansion = (error: string): KnowHowExpansion => ({
    id: String(id || ""),
    title: "",
    domain: "",
    capsuleHint: "",
    receivers: [],
    bands: [],
    branches: [],
    text: "",
    chars: 0,
    tokens: 0,
    error,
  });
  if (!entry) {
    const available = entries.map((row) => row.id).slice(0, 24).join(", ") || "(none loaded)";
    return emptyExpansion(`no know-how entry with id ${id}; loaded ids: ${available}`);
  }

  const cap = Math.max(200, Math.floor(Number(opts?.charCap ?? 6000)));
  const carried = Object.keys(TIER_BAND) as KnowHowTier[];
  const wanted: KnowHowExpansionBand["band"][] = opts?.throughTier
    ? planBandsForReceiver(entry, opts.throughTier).filter(
        (band): band is KnowHowExpansionBand["band"] => band !== "B3",
      )
    : (["B0", "B1", "B2", "E"] as const).filter((band) =>
        entry.tier.some((tier) => carried.includes(tier) && TIER_BAND[tier] === band),
      );
  const bands: KnowHowExpansionBand[] = wanted.map((band) => {
    const tier = carried.find((key) => TIER_BAND[key] === band) as KnowHowTier;
    const lines = bandLines(entry, band).map((line) =>
      line.length > cap ? `${line.slice(0, cap - 1)}…` : line,
    );
    return { band, tier, lines, chars: lines.join("\n").length };
  });

  const branches: KnowHowBranch[] = [];
  if (opts?.includeLinks !== false) {
    for (const link of entry.links.slice(0, MAX_BRANCH_LINES)) {
      const target = entries.find((row) => row.id === link.id);
      if (!target) continue; // A dangling link is dropped, and the loader already reported it.
      branches.push({
        id: target.id,
        relation: link.relation,
        statement: link.statement,
        title: target.title,
        notch: target.notch,
        ...(target.domain !== entry.domain ? { domain: target.domain } : {}),
      });
    }
  }

  const parts: string[] = [];
  parts.push(`KNOW-HOW ENTRY ${entry.id} [${entry.domain}] — ${entry.title}`);
  parts.push(`capsule family: ${entry.capsuleHint}`);
  for (const band of bands) {
    if (!band.lines.length) continue;
    const label =
      band.band === "B0"
        ? "B0 cue — the notch"
        : band.band === "B1"
          ? "B1 grasp — the one insight"
          : band.band === "B2"
            ? "B2 enact — ordered steps"
            : "E exact — anchors (typed atoms, verbatim)";
    parts.push(`${label}\n${band.lines.join("\n")}`);
  }
  if (entry.cue.when) parts.push(`applies when: ${entry.cue.when}`);
  if (entry.cue.vetoes.length) parts.push(`does NOT apply when: ${entry.cue.vetoes.join("; ")}`);
  if (entry.receivers.length) {
    parts.push(
      `receiver depth (decided by the entry, not by you): ${entry.receivers
        .map((plan) => `${plan.band}→${plan.tier}`)
        .join(" · ")}`,
    );
  }
  if (branches.length) {
    parts.push(
      `links (${branches.length}) — follow one when its branch is what you actually need:\n` +
        branches
          .map(
            (branch) =>
              `- ${branch.id} [${branch.relation}${branch.domain ? ` → ${branch.domain}` : ""}] ${branch.statement}\n  notch: ${branch.notch}`,
          )
          .join("\n"),
    );
  }
  parts.push("Read-only shipped entry. Nothing here approves, promotes, or changes memory.");

  const text = parts.join("\n\n");
  return {
    id: entry.id,
    title: entry.title,
    domain: entry.domain,
    capsuleHint: entry.capsuleHint,
    receivers: entry.receivers,
    bands,
    branches,
    text,
    chars: text.length,
    tokens: estimateTokens(text),
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// THE TOOL + CAPABILITY
// ─────────────────────────────────────────────────────────────────────────────────────────────

export const KNOW_HOW_OPEN_TOOL = "knowhow_open";

/**
 * Register `knowhow_open` on a live registry. Called by the capability's `activate` (below), the
 * same shape `craft-review` uses for `judge_artifact`: the tool is on the schema only while the
 * capability is leased, so a run that never expands an entry pays nothing for it.
 */
export function registerKnowHowTool(registry: Registry): () => void {
  return registry.register({
    name: KNOW_HOW_OPEN_TOOL,
    description:
      "Expand one shipped KNOW-HOW entry by id into its bands — B0 cue (the notch), B1 grasp, B2 enact " +
      "(ordered steps), E exact (typed anchors) — plus its typed cross-domain links AND those linked " +
      "entries' notches, so one match can branch sideways into another domain. Deterministic and read-only; " +
      "no query ranking, so the id you name is the entry you get. Ids come from the ## KNOW-HOW top layer.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "entry id from the KNOW-HOW top layer, e.g. knowhow.coding-craft.refactor-long-function" },
        throughTier: {
          type: "string",
          enum: [...KNOW_HOW_RECEIVERS],
          description: "receiver class to plan bands for: strong = B0+B1, weak = every band; omit for all bands the entry carries",
        },
        includeLinks: { type: "boolean", description: "include typed cross-domain links and their notches, default true" },
        charCap: { type: "integer", minimum: 200, maximum: 20000, description: "per-line char cap, default 6000" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    handler: async (args): Promise<ToolResult> => {
      const id = String(args.id || "").trim();
      if (!id) {
        return { ok: false, output: "", error: "knowhow_open needs an entry id (see the ## KNOW-HOW top layer)" };
      }
      const tier = KNOW_HOW_RECEIVERS.includes(String(args.throughTier) as KnowHowReceiver)
        ? (String(args.throughTier) as KnowHowReceiver)
        : undefined;
      const expansion = expandKnowHowEntry(id, {
        ...(tier ? { throughTier: tier } : {}),
        includeLinks: args.includeLinks !== false,
        charCap: Number(args.charCap) || undefined,
      });
      if (expansion.error) {
        return { ok: false, output: "", error: expansion.error, data: { id } };
      }
      return {
        ok: true,
        output: expansion.text,
        data: {
          id: expansion.id,
          domain: expansion.domain,
          capsuleHint: expansion.capsuleHint,
          bands: expansion.bands.map((band) => ({ band: band.band, tier: band.tier, chars: band.chars })),
          receivers: expansion.receivers,
          branches: expansion.branches.map((branch) => ({ id: branch.id, relation: branch.relation })),
          chars: expansion.chars,
          tokens: expansion.tokens,
        },
      };
    },
    toolsets: ["memory"],
  });
}

/**
 * The capability that owns `knowhow_open`, exported from THIS module so the Lead wires it in
 * without a second import site. It is deliberately NOT leased by any task shape — the top layer is
 * a block, not a tool call — so `activate` is what puts the tool on the schema, exactly like
 * `craft-review` and `verify-states`.
 *
 * INTEGRATION — three lines, all in `src/core/kernel/capabilities.ts` (line numbers checked
 * against that file at the time of writing: `verifyStatesCapability` is imported at :10 and listed
 * at :213, and the open menu is at :701):
 *
 *   import { KNOW_HOW_CAPABILITY } from "../agent/know-how-router";   // beside the :10 import
 *   KNOW_HOW_CAPABILITY,                                              // beside :213
 *   const onDemandSurfaces = ["craft-review", "verify-states", "know-how"];   // :701
 *
 * The third line is NOT optional. `wideLeaseCapabilityIds` is an EXPLICIT list, so a manifest that
 * is registered but absent from the lease AND absent from this menu is reachable by nobody: the
 * tool would exist and no run could open it. MEASURED by the check group, which asserts that the
 * default catalogue lists no manifest for `knowhow_open` today — so the missing integration is a
 * visible red the day the tool is expected, not a silent hole.
 */
export const KNOW_HOW_CAPABILITY: CapabilityDefinition = {
  manifest: {
    schemaVersion: 1,
    id: "know-how",
    version: "1.0.0",
    description:
      "Expand one shipped KNOW-HOW entry into its bands (cue / grasp / enact / exact) and follow its typed cross-domain links to other domains' notches.",
    triggers: ["knowledge nudge", "expand a know-how entry", "knowhow_open"],
    tools: [KNOW_HOW_OPEN_TOOL],
    contextProviders: [],
    promptFragments: [],
    evidenceAdapters: ["semantic-audit"],
    integrations: [],
    authority: ["read"],
    scope: "run",
  },
  activate: (context) => {
    registerKnowHowTool(context.registry);
    return {};
  },
};

/** Closed-set guard so a consumer can assert the relation vocabulary it renders. */
export function isKnowHowRelation(value: string): value is KnowHowRelation {
  return (KNOW_HOW_RELATIONS as readonly string[]).includes(value);
}

/** Exported for the check group: the notch cap and the tier→band map a reader must agree with. */
export const KNOW_HOW_LIMITS = {
  notchCharCap: NOTCH_CHAR_CAP,
  maxTopLayerEntries: MAX_TOP_LAYER_ENTRIES,
  maxTopLayerChars: MAX_TOP_LAYER_CHARS,
  tierBand: TIER_BAND,
} as const;

/** A band's atoms, for a caller that wants them typed rather than rendered. */
export function knowHowAtomsForBand(entry: KnowHowEntry, band: "E"): KnowHowAtom[] {
  return band === "E" ? entry.exact.map((atom) => ({ ...atom })) : [];
}

/** A link copied out, for a caller projecting the pack into another surface. */
export function knowHowLinks(entry: KnowHowEntry): KnowHowLink[] {
  return entry.links.map((link) => ({ ...link }));
}

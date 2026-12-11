/**
 * Durable capsule exposure ledger — P0 telemetry for capsule usage — plus the
 * activation-balance window (the routing counter store, added with the MoE
 * load-balancing term).
 *
 * The DeepSeek-architecture mapping (docs/harness-deepseek-architecture-spec.md §4)
 * needs serve counts and starvation before any serving bias can be calibrated:
 * "P0 — telemetry only: serve counts, starvation, coverage heatmaps. No behavior
 * change." This module is that store and nothing else.
 *
 * Invariants:
 *  - The EXPOSURE ledger never influences ranking, ordering, or selection.
 *    Nothing reads it back inside a retrieval path. `capsule-exposure.json` is
 *    still written by the serve path and still read by nobody in a serve.
 *  - It never approves, rejects, promotes or demotes a capsule.
 *  - It is derived data: deleting .clasp/cache/capsule-exposure.json loses only
 *    history, never knowledge.
 *  - Every write is best-effort; a read never depends on it.
 *
 * THE ACTIVATION WINDOW, AND WHY IT IS A SECOND FILE AND NOT A FIELD
 * ------------------------------------------------------------------
 * Routing needs a different measurement than serving does, and conflating them
 * would make the exposure rule above untrue:
 *
 *   - `capsule-exposure.json` counts a capsule as *placed in a prompt*. It is
 *     written after the serve and is never read back, on purpose.
 *   - `capsule-activation-balance.json` counts a capsule as *eligible to route*
 *     (its own declared keys matched the task) versus *activated* (it survived
 *     the cap). It is written by the router and IS read back — by the router, for
 *     the tie-break and starvation terms only.
 *
 * Putting the routing counters into the exposure ledger would make "nothing reads
 * exposure back" false, and it would conflate "was served" (a budget outcome)
 * with "competed for a cap slot" (a routing outcome). So the window reuses this
 * module's cache directory, its bounded-counter discipline and its best-effort
 * write shape, and owns its own file. Deletion loses only routing history: with
 * no window anywhere the balance term is an explicit, reported no-op (see
 * `renderActivationBalance` and `ActivationBalanceReceipt.state`).
 *
 * `recordCapsuleExposure` deliberately does not touch the activation ledger, so
 * the existing "exposure must never affect a serve" check keeps passing even
 * when the router is balancing.
 */

import * as fs from "fs";
import * as path from "path";

export const EXPOSURE_SCHEMA_VERSION = 1 as const;
/** Bound the ledger so a large store cannot grow the file without limit. */
const MAX_TRACKED_CAPSULES = 4000;

export interface CapsuleExposureEntry {
  served: number;
  lastServedAt: number;
  /** Serve-intent histogram (spark / perform / harden / audit / ...). */
  intents: Record<string, number>;
}

export interface CapsuleExposureLedger {
  schemaVersion: typeof EXPOSURE_SCHEMA_VERSION;
  updatedAt: number;
  /** Number of serve() calls observed. */
  retrievals: number;
  /** Approved-capsule count seen at the last serve — the starvation denominator. */
  lastEligible: number;
  capsules: Record<string, CapsuleExposureEntry>;
}

export function exposurePath(projectRoot: string): string {
  return path.join(projectRoot, ".clasp", "cache", "capsule-exposure.json");
}

export function emptyExposureLedger(): CapsuleExposureLedger {
  return { schemaVersion: EXPOSURE_SCHEMA_VERSION, updatedAt: 0, retrievals: 0, lastEligible: 0, capsules: {} };
}

function normalizeEntry(raw: unknown): CapsuleExposureEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const intents: Record<string, number> = {};
  if (value.intents && typeof value.intents === "object") {
    for (const [key, count] of Object.entries(value.intents as Record<string, unknown>)) {
      const n = Number(count);
      if (Number.isFinite(n) && n > 0) intents[key] = n;
    }
  }
  return {
    served: Math.max(0, Number(value.served) || 0),
    lastServedAt: Math.max(0, Number(value.lastServedAt) || 0),
    intents,
  };
}

/** Read the ledger. Always returns a usable object; never throws. */
export function readCapsuleExposure(projectRoot: string): CapsuleExposureLedger {
  if (!projectRoot) return emptyExposureLedger();
  try {
    const file = exposurePath(projectRoot);
    if (!fs.existsSync(file)) return emptyExposureLedger();
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (Number(raw.schemaVersion) !== EXPOSURE_SCHEMA_VERSION) return emptyExposureLedger();
    const capsules: Record<string, CapsuleExposureEntry> = {};
    const rows = (raw.capsules && typeof raw.capsules === "object" ? raw.capsules : {}) as Record<string, unknown>;
    for (const [id, entry] of Object.entries(rows)) {
      const normalized = normalizeEntry(entry);
      if (id && normalized) capsules[id] = normalized;
    }
    return {
      schemaVersion: EXPOSURE_SCHEMA_VERSION,
      updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
      retrievals: Math.max(0, Number(raw.retrievals) || 0),
      lastEligible: Math.max(0, Number(raw.lastEligible) || 0),
      capsules,
    };
  } catch {
    return emptyExposureLedger();
  }
}

/**
 * Record one serve. `eligible` is the approved-capsule count in the served
 * store at that moment; `servedIds` are the capsule ids actually placed in the
 * prompt. Counting exposure — not relevance, not approval, not quality.
 */
/**
 * ATOMIC REPLACEMENT FOR THE COUNTER STORES (§4c).
 *
 * Both ledgers here are rewritten whole, and `writeFileSync` truncates first: a process that dies
 * between the truncate and the last byte leaves a partial JSON file, which the reader then treats
 * as an unreadable window — the counters that decide load balancing disappear because a write was
 * interrupted, and nothing says so. Writing beside the target and renaming makes the visible file
 * either the old complete record or the new one, never a fragment; the temp name is per-process so
 * two writers cannot collide on it.
 */
function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the rename failure is the report; a leftover temp file is not worth masking it */
    }
    throw error;
  }
}

export function recordCapsuleExposure(projectRoot: string, opts: {
  eligible: number;
  servedIds: string[];
  intent: string;
  at?: number;
}): void {
  if (!projectRoot) return;
  try {
    const ledger = readCapsuleExposure(projectRoot);
    const at = Number.isFinite(opts.at) ? Number(opts.at) : Date.now();
    const intent = String(opts.intent || "unknown").slice(0, 32);
    ledger.retrievals += 1;
    ledger.updatedAt = at;
    ledger.lastEligible = Math.max(0, Math.floor(Number(opts.eligible) || 0));
    for (const id of new Set(opts.servedIds.map(String).filter(Boolean))) {
      const entry = ledger.capsules[id] || { served: 0, lastServedAt: 0, intents: {} };
      entry.served += 1;
      entry.lastServedAt = at;
      entry.intents[intent] = (entry.intents[intent] || 0) + 1;
      ledger.capsules[id] = entry;
    }
    const ids = Object.keys(ledger.capsules);
    if (ids.length > MAX_TRACKED_CAPSULES) {
      ids.sort((a, b) => ledger.capsules[a].lastServedAt - ledger.capsules[b].lastServedAt);
      for (const id of ids.slice(0, ids.length - MAX_TRACKED_CAPSULES)) delete ledger.capsules[id];
    }
    const dir = path.dirname(exposurePath(projectRoot));
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(exposurePath(projectRoot), ledger);
  } catch {
    // Exposure telemetry is evidence, never a hard dependency of a read.
  }
}

// ---------------------------------------------------------------------------
// Activation window — the routing counter store (eligibility vs activation)
// ---------------------------------------------------------------------------

export const ACTIVATION_BALANCE_SCHEMA_VERSION = 1 as const;

/**
 * Bounded window of routing events. Each entry halves (rounding up, so a
 * non-zero count never decays to zero and a capsule that HAS competed is never
 * forgotten) when the window fills, which makes the counters an exponential
 * forgetting window over roughly the last `ACTIVATION_WINDOW_SIZE` decisions
 * instead of an unbounded lifetime total.
 */
export const ACTIVATION_WINDOW_SIZE = 1024;
/** Slots kept, so a large store cannot grow this file without limit. */
export const MAX_ACTIVATION_SLOTS = 4000;

export interface ActivationRestrictionCounts {
  /** Times excluded by a declared anti-trigger. */
  antiTrigger: number;
  /** Times excluded because a caller restricted the candidate set. */
  restricted: number;
}

export interface ActivationLedgerEntry {
  /** Routing decisions in the current window in which this capsule's keys matched the task. */
  eligible: number;
  /** Of those, how many the cap actually activated. */
  activated: number;
  /**
   * Eligibility counter at the moment of its last activation: "eligible N times
   * since it was last let through". Starvation is judged on this, not on the raw
   * ratio — a capsule that just won a slot is being used, however lopsided its
   * lifetime counts look, and one that keeps matching and keeps losing is not.
   */
  lastActivatedEligible: number;
  /** Times it was explicitly the caller's restriction, not the cap, that removed it. */
  restricted: number;
  /** Times a declared exclusion fired for it. */
  antiTrigger: number;
  /** Epoch ms of the last routing event that considered this capsule. */
  lastAt: number;
}

export interface ActivationLedger {
  schemaVersion: typeof ACTIVATION_BALANCE_SCHEMA_VERSION;
  updatedAt: number;
  /** Routing decisions recorded in the current window. */
  window: number;
  /** Cumulative count of `recordActivationOutcome` calls (evidence, never a weight). */
  events: number;
  /** Times the gate found two candidates with equal key evidence (`tiedCandidates > 1`). */
  tieObservations: number;
  /** Times the less-activated tie-break actually changed the served order. */
  tieDecisions: number;
  capsules: Record<string, ActivationLedgerEntry>;
}

export function activationBalancePath(projectRoot: string): string {
  return path.join(projectRoot, ".clasp", "cache", "capsule-activation-balance.json");
}

export function emptyActivationLedger(): ActivationLedger {
  return {
    schemaVersion: ACTIVATION_BALANCE_SCHEMA_VERSION,
    updatedAt: 0,
    window: 0,
    events: 0,
    tieObservations: 0,
    tieDecisions: 0,
    capsules: {},
  };
}

function normalizeActivationEntry(raw: unknown): ActivationLedgerEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const entry: ActivationLedgerEntry = {
    eligible: Math.max(0, Math.floor(Number(value.eligible) || 0)),
    activated: Math.max(0, Math.floor(Number(value.activated) || 0)),
    lastActivatedEligible: Math.max(0, Math.floor(Number(value.lastActivatedEligible) || 0)),
    restricted: Math.max(0, Math.floor(Number(value.restricted) || 0)),
    antiTrigger: Math.max(0, Math.floor(Number(value.antiTrigger) || 0)),
    lastAt: Math.max(0, Number(value.lastAt) || 0),
  };
  if (
    !entry.eligible &&
    !entry.activated &&
    !entry.lastActivatedEligible &&
    !entry.restricted &&
    !entry.antiTrigger &&
    !entry.lastAt
  ) {
    return null;
  }
  return entry;
}

/**
 * Read the activation window. Always returns a usable object; never throws.
 * A missing or unusable file is an EMPTY WINDOW, never a guess: the caller
 * (`routeCapsules`) is required to report that balancing is a no-op rather than
 * infer a preference from nothing.
 */
export function readActivationLedger(projectRoot: string): ActivationLedger {
  if (!projectRoot) return emptyActivationLedger();
  try {
    const file = activationBalancePath(projectRoot);
    if (!fs.existsSync(file)) return emptyActivationLedger();
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (Number(raw.schemaVersion) !== ACTIVATION_BALANCE_SCHEMA_VERSION) return emptyActivationLedger();
    const capsules: Record<string, ActivationLedgerEntry> = {};
    const rows = (raw.capsules && typeof raw.capsules === "object" ? raw.capsules : {}) as Record<string, unknown>;
    for (const [id, entry] of Object.entries(rows)) {
      const normalized = normalizeActivationEntry(entry);
      if (id && normalized) capsules[id] = normalized;
    }
    return {
      schemaVersion: ACTIVATION_BALANCE_SCHEMA_VERSION,
      updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
      window: Math.max(0, Math.floor(Number(raw.window) || 0)),
      events: Math.max(0, Math.floor(Number(raw.events) || 0)),
      tieObservations: Math.max(0, Math.floor(Number(raw.tieObservations) || 0)),
      tieDecisions: Math.max(0, Math.floor(Number(raw.tieDecisions) || 0)),
      capsules,
    };
  } catch {
    return emptyActivationLedger();
  }
}

/** Halve a counter, rounding UP: a capsule that competed is never decayed to zero. */
function halveCount(value: number): number {
  return value > 0 ? Math.ceil(value / 2) : 0;
}

function writeActivationLedger(projectRoot: string, ledger: ActivationLedger, at: number): void {
  ledger.updatedAt = at;
  const ids = Object.keys(ledger.capsules);
  if (ids.length > MAX_ACTIVATION_SLOTS) {
    ids.sort((a, b) => ledger.capsules[a].lastAt - ledger.capsules[b].lastAt || a.localeCompare(b));
    for (const id of ids.slice(0, ids.length - MAX_ACTIVATION_SLOTS)) delete ledger.capsules[id];
  }
  const dir = path.dirname(activationBalancePath(projectRoot));
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(activationBalancePath(projectRoot), ledger);
}

export interface ActivationOutcomeInput {
  /** Capsule ids whose own declared keys matched the task (the gate's eligible set). */
  eligibleIds: string[];
  /** Capsules the cap activated. A subset of `eligibleIds`. */
  activatedIds: string[];
  /** Capsules removed because a declared exclusion fired. */
  antiTriggerIds?: string[];
  /** Capsules removed because the caller restricted the candidate set. */
  restrictedIds?: string[];
  /** Times the gate observed two candidates with equal key evidence. */
  ties?: number;
  /** Times the tie-break actually decided a served position. */
  tieDecisions?: number;
  /** Timestamp (deterministic in tests). Defaults to now. */
  at?: number;
}

/**
 * Record one routing decision. Called by the router AFTER the decision is
 * frozen, with the ids it decided on; `rampCapsules` never reads a counter it has
 * already written in the same call, so one route() call is a pure function of the
 * window it read at entry.
 *
 * Eligibility means the capsule's own declared keys matched the task — not that
 * it was served, and not how relevant it was. `activated` means it survived the
 * cap. Every write is best-effort: a read never depends on it.
 */
export function recordActivationOutcome(projectRoot: string, opts: ActivationOutcomeInput): void {
  if (!projectRoot) return;
  try {
    const at = Number.isFinite(opts.at) ? Number(opts.at) : Date.now();
    const ledger = readActivationLedger(projectRoot);
    // Eligibility FIRST and unconditionally: a capsule that matched keys is
    // recorded even when the cap never let it through. That is the whole point of
    // the window — "always eligible, never activated" has to be visible, so the
    // entry is created here rather than by the activation loop below.
    for (const id of new Set(
      [
        ...(opts.eligibleIds || []),
        ...(opts.activatedIds || []),
        ...(opts.antiTriggerIds || []),
        ...(opts.restrictedIds || []),
      ]
        .map(String)
        .filter(Boolean),
    )) {
      if (!ledger.capsules[id]) {
        ledger.capsules[id] = { eligible: 0, activated: 0, lastActivatedEligible: 0, restricted: 0, antiTrigger: 0, lastAt: 0 };
      }
    }
    for (const id of new Set((opts.eligibleIds || []).map(String).filter(Boolean))) {
      const entry = ledger.capsules[id];
      entry.eligible += 1;
      entry.lastAt = at;
    }
    for (const id of new Set((opts.activatedIds || []).map(String).filter(Boolean))) {
      const entry = ledger.capsules[id];
      entry.activated += 1;
      // The capsule was let through on THIS event, so its starvation clock resets.
      entry.lastActivatedEligible = entry.eligible;
      entry.lastAt = at;
    }
    for (const id of new Set((opts.antiTriggerIds || []).map(String).filter(Boolean))) {
      const entry = ledger.capsules[id];
      if (!entry) continue;
      entry.antiTrigger += 1;
      entry.lastAt = at;
    }
    for (const id of new Set((opts.restrictedIds || []).map(String).filter(Boolean))) {
      const entry = ledger.capsules[id];
      if (!entry) continue;
      entry.restricted += 1;
      entry.lastAt = at;
    }
    ledger.events += 1;
    ledger.window = Math.max(0, ledger.window) + 1;
    ledger.tieObservations += Math.max(0, Math.floor(Number(opts.ties) || 0));
    ledger.tieDecisions += Math.max(0, Math.floor(Number(opts.tieDecisions) || 0));
    // Window full: halve every counter (proportional integer decay) and start the
    // window over. Counts stay comparable across the decay, ratios stay exact-ish,
    // and a starved capsule stays starved.
    if (ledger.window >= ACTIVATION_WINDOW_SIZE) {
      for (const [id, entry] of Object.entries(ledger.capsules)) {
        entry.eligible = halveCount(entry.eligible);
        entry.activated = halveCount(entry.activated);
        entry.lastActivatedEligible = Math.min(halveCount(entry.lastActivatedEligible), entry.eligible);
        entry.restricted = halveCount(entry.restricted);
        entry.antiTrigger = halveCount(entry.antiTrigger);
        if (!entry.eligible && !entry.activated && !entry.restricted && !entry.antiTrigger) delete ledger.capsules[id];
      }
      ledger.window = halveCount(ledger.window);
      ledger.tieObservations = halveCount(ledger.tieObservations);
      ledger.tieDecisions = halveCount(ledger.tieDecisions);
    }
    writeActivationLedger(projectRoot, ledger, at);
  } catch {
    // Routing history is evidence, never a hard dependency of a route.
  }
}

/**
 * The routing receipt as this module can see it.
 *
 * Structurally typed on purpose: `memory/activation.ts` imports this module, so
 * importing its types back would be a cycle. Extra fields on the object are
 * ignored, which keeps the two files independent.
 */
export interface ActivationBalanceView {
  mode?: string;
  state?: string;
  reason?: string;
  windowSize?: number;
  eligibleObserved?: number;
  activatedObserved?: number;
  tieObservations?: number;
  tieDecisions?: number;
  /** `false` is the load-bearing case: a balanced choice was presented as a pure relevance choice. */
  tieBreakDecided?: boolean;
  floorRuleApplied?: boolean;
  displacing?: string;
  displaced?: string;
  starving?: Array<{
    id: string;
    eligible: number;
    activated: number;
    starved: boolean;
    keyHits?: number;
    excludedReason?: string;
    excludedNote?: string;
  }>;
}

function hasBalanceView(value: unknown): value is ActivationBalanceView {
  return !!value && typeof value === "object" && typeof (value as { state?: unknown }).state === "string";
}

/**
 * The balance/window lines for a routing receipt render. Returns "" when the
 * receipt carries no balance block, so the render of a receipt produced with
 * balancing off is byte-identical to the render before this feature existed.
 */
export function renderActivationBalance(
  receipt: { balance?: ActivationBalanceView },
  starvingLimit = 8,
): string {
  const balance = receipt?.balance;
  if (!hasBalanceView(balance)) return "";
  const lines: string[] = [];
  const history =
    `balance history: window ${Number(balance.windowSize) || 0} event(s) · ` +
    `${Number(balance.eligibleObserved) || 0} eligible · ${Number(balance.activatedObserved) || 0} activated · ` +
    `${Number(balance.tieObservations) || 0} tie(s) observed · ${Number(balance.tieDecisions) || 0} decided by the tie-break`;
  if (balance.state === "no-history") {
    lines.push(`${history} · balance ${balance.mode ?? "tie-break"}: NO COUNTER HISTORY — balancing is a no-op (nothing is inferred from an empty window)`);
  } else if (balance.state === "off") {
    lines.push(`${history} · balance off: the tie-break and starvation terms are not applied to this route`);
  } else if (balance.state === "no-ties" && !(balance.starving || []).length) {
    lines.push(`${history} · balance ${balance.mode ?? "tie-break"}: applied, no candidate tied on key evidence`);
  } else {
    const floor = balance.floorRuleApplied ? " · floor rule: no stronger key evidence was displaced" : "";
    lines.push(`${history}${floor}`);
  }
  const starving = (balance.starving || []).filter((entry) => entry.starved).slice(0, Math.max(1, starvingLimit));
  if (starving.length) {
    lines.push(
      `starvation: ${starving.length} capsule(s) kept matching keys and were pushed below the cap every time — ` +
        starving
          .map(
            (entry) =>
              `${entry.id}: eligible ${entry.eligible} · activated ${entry.activated} · keys matched now ${entry.keyHits ?? 0} · ` +
              `excluded: ${entry.excludedReason || entry.excludedNote || "not reached by the cap"}`,
          )
          .join(" | "),
    );
  }
  if (balance.tieBreakDecided) {
    lines.push(
      `balance tie-break DECIDED the order, not key evidence: ${balance.displacing ?? "?"} matched the same keys as ` +
        `${balance.displaced ?? "?"} but is less activated — a load-balancing choice, not a relevance choice`,
    );
  } else if ((balance.starving || []).some((entry) => entry.starved)) {
    lines.push("balance tie-break did NOT decide any activated position here: every activation is a key-evidence choice");
  }
  return lines.join("\n");
}

export interface ActivationBalanceRow {
  id: string;
  /** Routing decisions in the window where this capsule's own keys matched the task. */
  eligible: number;
  /** Of those, how many the cap activated. */
  activated: number;
  /** Matches since it was last activated (0 when it activated on the last event). */
  eligibleSinceActivated: number;
  /**
   * `eligibleSinceActivated >= BALANCE_STARVATION_MIN_ELIGIBLE`: it has kept
   * matching keys and kept losing the cap since it was last served.
   */
  starved: boolean;
  lastAt: number;
}

export interface ActivationBalanceSummary {
  /** Routing decisions recorded in the window. */
  window: number;
  /** Cumulative recorded decisions (evidence; not a weight). */
  events: number;
  updatedAt: number;
  tieObservations: number;
  tieDecisions: number;
  eligibleObserved: number;
  activatedObserved: number;
  /** Starved capsules, best first (most eligible matches, then least activated). */
  starving: ActivationBalanceRow[];
  /** Every capsule with routing history, most eligible first. */
  rows: ActivationBalanceRow[];
}

/** Minimum eligible appearances before "always below the cap" is starvation, not one unlucky task. */
export const BALANCE_STARVATION_MIN_ELIGIBLE = 3;
/**
 * Superseded by `lastActivatedEligible` (kept exported for callers that only have
 * counts): the ratio view of starvation. The window itself judges starvation by
 * "matches since it was last activated", which is what "pushed below the cap every
 * time" actually means.
 */
export const BALANCE_STARVATION_RATIO = 1 / 3;

/** Read-only projection of the routing window for `memory_usage` and checks. */
export function activationBalanceSummary(projectRoot: string, topN = 25): ActivationBalanceSummary {
  const ledger = readActivationLedger(projectRoot);
  const rows: ActivationBalanceRow[] = Object.entries(ledger.capsules).map(([id, entry]) => {
    const since = Math.max(0, entry.eligible - entry.lastActivatedEligible);
    return {
      id,
      eligible: entry.eligible,
      activated: entry.activated,
      eligibleSinceActivated: since,
      starved: since >= BALANCE_STARVATION_MIN_ELIGIBLE,
      lastAt: entry.lastAt,
    };
  });
  const starving = rows
    .filter((row) => row.starved)
    .sort((a, b) => b.eligibleSinceActivated - a.eligibleSinceActivated || a.activated - b.activated || a.id.localeCompare(b.id))
    .slice(0, Math.max(1, Math.min(200, Math.floor(topN) || 25)));
  return {
    window: ledger.window,
    events: ledger.events,
    updatedAt: ledger.updatedAt,
    tieObservations: ledger.tieObservations,
    tieDecisions: ledger.tieDecisions,
    eligibleObserved: rows.reduce((sum, row) => sum + row.eligible, 0),
    activatedObserved: rows.reduce((sum, row) => sum + row.activated, 0),
    starving,
    rows: rows
      .sort((a, b) => b.eligible - a.eligible || a.activated - b.activated || a.id.localeCompare(b.id))
      .slice(0, Math.max(1, Math.min(4000, Math.floor(topN) || 25))),
  };
}

export interface CapsuleStarvationReport {
  retrievals: number;
  updatedAt: number;
  /** Approved capsules considered (from the caller's store snapshot). */
  eligible: number;
  /** Approved capsules never observed served. */
  starved: string[];
  /** Capsules with the most serves, best first. */
  mostServed: Array<{ id: string; served: number; lastServedAt: number; intents: Record<string, number> }>;
  /** Approved capsules with at least one serve. */
  everServed: number;
  limitation: string;
  /**
   * The ROUTING view: how often each capsule's own keys matched (eligible) versus
   * how often the cap activated it. This is the counter store the load-balancing
   * term reads back; `starved` above is the serve-count view and is unrelated.
   */
  activation: ActivationBalanceSummary;
}

/** Cheap read-only projection for the operator/model. No capsule is touched. */
export function capsuleStarvationReport(projectRoot: string, approvedIds: string[], topN = 25): CapsuleStarvationReport {
  const ledger = readCapsuleExposure(projectRoot);
  const ids = [...new Set(approvedIds.map(String).filter(Boolean))];
  const starved = ids.filter((id) => !ledger.capsules[id]?.served);
  const mostServed = ids
    .map((id) => ({ id, ...ledger.capsules[id] }))
    .filter((row): row is { id: string; served: number; lastServedAt: number; intents: Record<string, number> } => !!row.served && row.served > 0)
    .sort((a, b) => b.served - a.served || b.lastServedAt - a.lastServedAt)
    .slice(0, Math.max(1, Math.min(100, Math.floor(topN) || 25)));
  return {
    retrievals: ledger.retrievals,
    updatedAt: ledger.updatedAt,
    eligible: ids.length,
    starved: starved.slice(0, Math.max(1, Math.min(200, Math.floor(topN) || 25))),
    mostServed,
    everServed: ids.length - starved.length,
    limitation:
      "Exposure counts how often a capsule was placed in a prompt. It is not relevance, quality, truth or approval, " +
      "and it cannot show a capsule that was ranked but suppressed by the token budget.",
    activation: activationBalanceSummary(projectRoot, topN),
  };
}

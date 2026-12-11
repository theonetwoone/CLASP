// The progress-reflection payload, assembled in one place.
//
// Why this is a module and not an inline array: a reflection packet decides what
// the run's record does next, and rounds were lost to triggers/packets that
// LOOKED present and were never actually sent. A separate builder can be driven
// by a deterministic probe with a synthetic working set, so the packet's content
// is provable without spending a live session on it.

import * as fs from "fs";
import * as path from "path";

import type { ReasoningConfig, RunWorkingSet } from "../kernel/contracts";
import { renderRunWorkingSet } from "./working-set";
import { sufficiencyEvidenceBar, type SufficiencyBarKind } from "./sufficiency";

/** The fan-out trigger's own opening words, shared by the site that sets it. */
export const FANOUT_TRIGGER_PREFIX = "this context is now holding ";

export interface ReflectionAttempt {
  /** The reasoning level this attempt is asked with. */
  level: ReasoningConfig["level"];
  /** `cheap` = no thinking; `strong` = the run's configured level, optionally escalated. */
  label: "cheap" | "strong" | "strong (escalated)";
}

/**
 * How a progress-reflection packet is asked: CHEAP FIRST, strong only if the cheap attempt fails.
 *
 * MEASURED (`nordfix - Kopi`, 2026-09-23, `run_muef9g5g_u049qm`): the lane asked with the run's
 * configured thinking first and fell back to "without thinking" on a parse failure. 29 reflection events
 * produced 41 model calls, and 11 of the first attempts stopped at exactly the 16 384-token output cap —
 * the reasoning consumed the whole allowance and no JSON was emitted, so the run paid a ~75 s cold call
 * for nothing before the retry that worked (28 of 29 events ended on a no-thinking call). The owner felt
 * it as *"very slow suddenly and its not like it uses exessive resources"* — correctly, because the time
 * goes into provider round-trips, not local work. Asking cheap first removes those wasted calls and
 * leaves the strong attempt as the fallback it was always meant to be.
 */
export function reflectionAttemptPlan(
  configured: ReasoningConfig | undefined,
  opts?: {
    /**
     * Ask the STRONG attempt first. Used when the sufficiency ledger says the cheap lane has
     * already failed to close a named question — the escalation the ledger authorises, which
     * is a different order of the same two attempts, never a third call.
     */
    escalate?: boolean;
  },
): ReflectionAttempt[] {
  const level = String(configured?.level || "off") as ReasoningConfig["level"];
  if (level === "off") return [{ level: "off", label: "cheap" }];
  if (opts?.escalate) {
    return [
      { level, label: "strong (escalated)" },
      { level: "off", label: "cheap" },
    ];
  }
  return [
    { level: "off", label: "cheap" },
    { level, label: "strong" },
  ];
}

export interface AnalyzePackage {
  goal: string;
  role: "analyze";
  scope: string[];
}

/** Decision fields the packet legitimately reads. Nothing else is passed in. */
export interface ReflectionDecisionFacts {
  criterionId?: string;
  target?: string;
  expectedEvidence?: string;
  rationale?: string;
}

export interface ReflectionPayloadInput {
  trigger: string;
  workingSet: RunWorkingSet;
  /** Already-bounded authoritative task text. */
  taskText: string;
  /** Already-rendered task contract for the packet, or "unavailable". */
  contractText: string;
  /** Bounded recent evidence, or empty. */
  evidence: string;
  /** Extra sections that must sit after the working set (e.g. attachments). */
  extraSections?: string[];
  /** Present when this host can actually serve delegate_tasks. */
  delegationAvailable: boolean;
  /** Package cap delegate_tasks enforces. */
  maxPackages: number;
  /** Shared partitioner, so the packet and the host-execute path cannot drift. */
  buildPackages: (
    inspected: string[],
    target: string,
    decision: ReflectionDecisionFacts,
  ) => AnalyzePackage[];
}

export function inspectedUnitPaths(workingSet: RunWorkingSet): string[] {
  return [
    ...new Set(
      workingSet.inspected
        .map((item) => String(item.path || "").replace(/\\/g, "/").trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * WHICH INSPECTED ENTRIES CAN ACTUALLY BE DELEGATED AS UNITS.
 *
 * `noteInspected` records a web_search / search_files / semantic_search QUERY as an inspected entry
 * (there is no path or URL for those calls), and the working set therefore holds sentences like
 * "best portfolio websites 2025 one continuous scroll-driven 3D system case study breakdown" next to
 * real units like `src/lib/site-content.ts`.
 *
 * MEASURED (`run_mul2q5db_lahoba`, 2026-09-28): the fan-out partitioned those sentences into packages
 * whose acceptance bar is "one result per unit … quoting the text you actually observed". A child
 * handed a search string must go and research the open web to quote anything, so every package ran
 * 40-60k tokens per turn and died on its allowance — 11 packages, 1.44M child tokens, ZERO verified
 * results, ~25 of the run's 39 minutes.
 *
 * A unit a child can read is a path or a URL. Sentences are questions, not units.
 */
export function delegatableUnitPaths(paths: string[]): string[] {
  return paths.filter((value) => {
    const unit = String(value || "").trim();
    if (!unit) return false;
    if (unit.length > 240) return false;
    // A query is prose: whitespace is what separates it from every path and URL in a workspace.
    return !/\s/.test(unit);
  });
}

/**
 * A unit a CHILD can be given: a file on disk or an http(s) URL — never a directory.
 *
 * MEASURED (`run_mumb00z1_wl8m9a`, 2026-09-29): the package whose only local unit was the directory
 * `src` died on its allowance in six of that run's seven batches (123-178k spent) while packages of
 * concrete files finished at 72-156k. A directory has no bounded answer to the per-unit bar ("quote
 * the text you actually observed"), so the child explores until its budget is gone — and because that
 * one package failed, every batch returned ok:false. Directories belong to the parent's own reading.
 */
export function isDelegatableFileUnit(root: string, unit: string): boolean {
  const value = String(unit || "").trim();
  if (!value) return false;
  if (/^https?:\/\//i.test(value)) return true;
  try {
    return fs.statSync(path.resolve(root, value)).isFile();
  } catch {
    return false;
  }
}

/**
 * A DELEGATED PACKAGE'S OWN CLOSING QUESTION.
 *
 * A package cannot change state, so "no state-changing action" says nothing about
 * whether it is stuck. What it CAN do is stop observing with its deliverable
 * unfinished, which is exactly what the live children did: measured
 * (run_mubbjdki_w1p8m2_pkg2) three units observed, then the package widened into
 * tests/test.js, src/words.js and package.json and stopped on budget having produced no
 * per-unit result and never calling finish. This trigger is fired at the same moment the
 * state-change question would have been, so a package still gets its periodic review —
 * asked about the bar it actually has.
 */
export const DELEGATED_CLOSE_TRIGGER_PREFIX = "delegated package: ";

export function isFanoutTrigger(trigger: string): boolean {
  return String(trigger || "").startsWith(FANOUT_TRIGGER_PREFIX);
}

/**
 * THE FAN-OUT TRIGGER SPEAKS ONCE PER SHAPE, NOT ONCE PER OBSERVATION.
 *
 * The trigger's own sentence is a fact about a SET of units — "this context is now holding N
 * independent inspected units". When nothing has been added since it last spoke, the next
 * observation produces the identical sentence: the same units, the same per-unit results (usually
 * zero), the same partition. Asking it again buys a second review packet at the context's full
 * size in exchange for a statement the run already holds.
 *
 * MEASURED (`latest result semi failed run/newest/.clasp/runs/run_mupe9lwo_pie3eh/ledger.jsonl`,
 * 13 progress reflections of 36 calls — one row per call, since the ledger writes two
 * `model.requested` rows per agent turn): the fan-out branch is 6 of those 13 calls and
 * **126,246 of 1,281,668 prompt tokens = 9.85%** of the run, against M5's ≤5% target for ALL
 * reflection. Three of the six asked at the same unit count (the reviewed rows seq 223, 243, 260
 * all read "14 independent inspected units") after the record had already answered each of them
 * with the same decision on the same file; the shape had not moved, so neither had the question.
 *
 * What the guard does NOT buy: the ledger's counters show the count metronome's predicate held at
 * all six ask moments, so a suppressed ask becomes a sentence swap in the same iteration rather
 * than a removed call. This removes redundant ASKS, not cost — program §16 has the arithmetic.
 *
 * `growBy` is the same order as the threshold that admits the question at all
 * (`MULTI_UNIT_FANOUT_PATHS`, whose own note measures 12): a couple of further reads inside units
 * the record already holds is not a new shape, and re-asking there is the metronome the M5 target
 * exists to remove. What the guard withholds is the QUESTION, not the review: the count metronome
 * and the anti-thrash branches are separate and are not guarded by this, so a run that holds its
 * units and does nothing is still reviewed — by the weaker sentence, which is the right sentence
 * for a stall whose shape has not moved.
 *
 * Returns `null` when the question should not be asked, and the trigger sentence when it should.
 */
export function fanoutTriggerFor(input: {
  /** The live, possibly-capped `workingSet.inspected` length — what the sentence reports. */
  inspectedCount: number;
  /** The threshold that admits the question at all. */
  minUnits: number;
  /**
   * The same monotone measure as `totalInspected`, recorded when the last fan-out reflection was
   * asked; 0 when none was. The growth guard compares LIKE WITH LIKE: the difference of two
   * monotone counts, never a live length against a recorded one.
   */
  lastReflectedInspected: number;
  /** How many further units make it a different shape. */
  growBy: number;
  /**
   * A MONOTONE count of every unit ever inspected this run. Required whenever the caller's
   * `inspectedCount` comes from a capped collection.
   *
   * `workingSet.inspected` is capped (`slice(-128)`), so its LENGTH saturates: past the cap the same
   * value 128 describes a set that has been wholly replaced. The first version of this guard
   * recorded that LENGTH at the ask site and compared it against the live LENGTH, which made growth
   * invisible once both readings were pinned at the cap — an adversarial review found the arithmetic
   * (`{count: 128, last: 117}` returning null, with 128 the maximum reachable count) and the fix is
   * to remove the mixed coordinate system rather than special-case it: the recorded value and the
   * compared value are now both readings of THIS counter, which never saturates.
   *
   * When absent, `inspectedCount` is treated as monotone (the uncapped case).
   */
  totalInspected?: number;
}): string | null {
  const count = Math.max(0, Math.floor(Number(input.inspectedCount) || 0));
  if (count < Math.max(1, Math.floor(Number(input.minUnits) || 1))) return null;
  // THE REVERT PROOF'S OWN EXIT. `CLASP_REVERT_FANOUT_GUARD=1` makes the growth guard inert, which
  // is this increment's revert: the checks that describe the guard go red and the ones that
  // describe the threshold and the read arming stay green (see checks-fanout-reflection.ts). It
  // exists so the proof is reproducible by anyone rather than a diff that was edited by hand.
  if (process.env.CLASP_REVERT_FANOUT_GUARD === "1") {
    return `${FANOUT_TRIGGER_PREFIX}${count} independent inspected units without a state-changing action`;
  }
  const step = Math.max(1, Math.floor(Number(input.growBy) || 1));
  const last = Math.max(0, Math.floor(Number(input.lastReflectedInspected) || 0));
  if (last > 0) {
    const monotone = input.totalInspected === undefined ? count : Math.max(0, Math.floor(Number(input.totalInspected) || 0));
    if (monotone - last < step) return null;
  }
  return `${FANOUT_TRIGGER_PREFIX}${count} independent inspected units without a state-changing action`;
}

/**
 * Whether the fan-out condition holds — the branch condition, and what the branch SET.
 *
 * Two different callers need the same answer for two different reasons, and separating them was
 * the only way to keep the second honest:
 *  * the branch needs to know whether to ask the question at all;
 *  * the anti-thrash branches ABOVE it need to know whether the fan-out is the sentence that will
 *    answer this moment. The packet supplies the fan-out shape for a repeated-equivalent-evidence
 *    trigger just as it does for the fan-out trigger's own (`fanoutShapeText` is keyed on
 *    `isFanoutTrigger`, and the repeated-evidence branch fires only when the observation was
 *    NOT novel), so when this is true, setting the weaker sentence instead is strictly less
 *    information for the same packet — which is the defect `run_muavczl2_4zfhzp` measured when
 *    "three observational calls" overwrote "this context is now holding 12".
 *
 * `eligible` is the GROWTH guard: `active` says the shape is here, `eligible` says it is worth
 * asking again. The caller uses `eligible` for the branch itself, and `active` for the two things
 * that are a property of the shape rather than of the cadence: choosing this sentence over the
 * weaker repeated-evidence one, and the once-per-run mid-task capsule re-read.
 */
export function fanoutQuestion(input: {
  inspectedCount: number;
  readObservations: number;
  minUnits: number;
  lastReflectedInspected: number;
  growBy: number;
  totalInspected?: number;
}): { active: boolean; eligible: boolean; trigger: string | null } {
  const count = Math.max(0, Math.floor(Number(input.inspectedCount) || 0));
  const minUnits = Math.max(1, Math.floor(Number(input.minUnits) || 1));
  const readObservations = Math.max(0, Math.floor(Number(input.readObservations) || 0));
  // The units must have been READ at some point, not merely listed: without this the question fires
  // on a directory listing alone, before any content is in the window. `readObservations` is a
  // run-global counter, so this is a guard against the listing-only shape rather than a per-unit
  // provenance claim — a run that reads once and then names 12 more paths through list_files or a
  // search query can still reach the threshold, and `delegatableUnitPaths`/`fanoutShapeText` keep
  // the prose queries out of what the packet actually advertises.
  const active = readObservations > 0 && count >= minUnits;
  if (!active) return { active: false, eligible: false, trigger: null };
  const trigger = fanoutTriggerFor({ ...input, inspectedCount: count, minUnits });
  return { active: true, eligible: trigger !== null, trigger };
}

export function isDelegatedCloseTrigger(trigger: string): boolean {
  return String(trigger || "").startsWith(DELEGATED_CLOSE_TRIGGER_PREFIX);
}

/**
 * WHICH OF THE HELD UNITS HAVE NO PER-UNIT RESULT — computed once, for both the packet and the
 * ledger writer.
 *
 * This arithmetic already existed inside `fanoutShapeText`, and the fan-out WRITER needs the same
 * numbers to name a gap in the sufficiency ledger. Two copies of it would drift, and the drift
 * would be silent in the worst way: the packet would tell the record "0 per-unit results" while
 * the ledger recorded a different count, or the writer would open a question the packet had just
 * said was answered. So it lives here, and both call it.
 *
 * "Per-unit result" has a precise meaning and it is NOT "the unit was read": measured
 * (run_mu8unjgr_pwlzci) a run read all 12 units in full, told the record so, and finished with
 * zero results — the deliverable is one result per unit, and reading is not the deliverable. A
 * unit counts as answered only when a recorded FINDING references it.
 */
export function unitCoverage(workingSet: RunWorkingSet): {
  /** Readable units (see delegatableUnitPaths) — the ones a package or a reader can be pointed at. */
  units: string[];
  /** Those with no finding referencing them, in the order the working set holds them. */
  unanswered: string[];
  /** How many units a finding references. */
  answered: number;
} {
  const units = delegatableUnitPaths(inspectedUnitPaths(workingSet));
  const unitSet = new Set(units.map((unit) => unit.toLowerCase()));
  const unitFindings = (workingSet.findings || []).filter((finding) =>
    (finding.evidenceRefs || []).some((ref) =>
      [...unitSet].some((unit) => String(ref).toLowerCase().includes(unit)),
    ),
  );
  const answeredUnits = new Set<string>();
  for (const unit of units) {
    const lower = unit.toLowerCase();
    if (
      unitFindings.some((finding) =>
        (finding.evidenceRefs || []).some((ref) => String(ref).toLowerCase().includes(lower)),
      )
    ) {
      answeredUnits.add(unit);
    }
  }
  return {
    units,
    unanswered: units.filter((unit) => !answeredUnits.has(unit)),
    answered: answeredUnits.size,
  };
}

/**
 * The fan-out shape (and the package's closing arithmetic), as facts the record can
 * decide from.
 *
 * Returns an empty string for every trigger that is neither the fan-out one nor a
 * delegated package's closing one, so the packet is unchanged on all other routes. It
 * states facts and no preference: how many independent units this context holds, their
 * names, and how many of them any recorded finding references (zero is the honest and
 * usual case — a read produces evidence, not a per-unit finding).
 */
export function fanoutShapeText(input: ReflectionPayloadInput): string {
  const fanout = isFanoutTrigger(input.trigger);
  const delegatedClose = isDelegatedCloseTrigger(input.trigger);
  if (!fanout && !delegatedClose) return "";
  const coverage = unitCoverage(input.workingSet);
  // Only READABLE units are advertised: a search query is not a package's bar (see
  // delegatableUnitPaths for the measured cost of getting this wrong).
  const units = coverage.units;
  if (!units.length) return "";
  const named = units.slice(-24);
  const unitFindings = (input.workingSet.findings || []).filter((finding) =>
    (finding.evidenceRefs || []).some((ref) =>
      units.some((unit) => String(ref).toLowerCase().includes(unit.toLowerCase())),
    ),
  );
  const packageCount = Math.min(input.maxPackages, units.length);
  const partition = input.delegationAvailable
    ? input
        .buildPackages(units.slice(-96), "these units", {
          criterionId: input.workingSet.activeCriterionId,
          rationale: "",
        })
        .map((pkg) => `[${pkg.scope.join(", ")}]`)
        .join(" ")
    : "";
  const tail = delegatedClose
    ? [
        `units still without a per-unit result: ${Math.max(0, units.length - unitFindings.length)}`,
        "This package's acceptance bar is one result per unit with its own observed evidence. If every unit above already has its own result, finish now. If one is missing, produce it this turn rather than widening the investigation: units outside this package are other packages' work.",
      ]
    : [
        `delegate_tasks would send ${packageCount} analyze package(s) over these units` +
          (partition ? `, for example: ${partition}.` : ", but delegation is unavailable in this host."),
      ];
  return [
    `units held in this context: ${units.length}`,
    `unit paths: ${named.join(", ")}${units.length > named.length ? ` … (+${units.length - named.length} more)` : ""}`,
    `per-unit results recorded so far: ${unitFindings.length}`,
    unitFindings.length
      ? "findings that reference a unit are the per-unit results this run has produced."
      : "No finding in the record yet references any of these units: reading a unit is evidence, and this record holds no per-unit result for any of them. A single result spanning all units is not a per-unit result.",
    ...tail,
  ].join("\n");
}

/**
 * THE FAN-OUT LEDGER WRITER — a criterion that holds units with no per-unit result.
 *
 * WHY THIS EXISTS (program §3a's second writer, and §10.5 item 2)
 *
 * The sufficiency ledger had exactly one production writer: the reflection's own `missing-fact`
 * decision. That made the ledger's coverage depend on the record CHOOSING to say what it was
 * missing — and the recorded evidence is that it usually does not. In
 * `run_mupe9lwo_pie3eh` the fan-out trigger fired six times over a context holding 14-19 units,
 * every one of those reflections chose `edit` on one file, and the ledger recorded **zero**
 * `sufficiency.*` rows for the whole run. The packet's own arithmetic already knew the gap ("per-unit
 * results recorded so far: 0"); nothing carried it into run state, so the finish gate could not see
 * it and the ending was not `under-informed` about it.
 *
 * WHAT MAKES THIS ENTRY HONEST, and why it does NOT refuse a finish
 *
 * The program's constraint (§3 rule 1) is that a detector which can only refuse, without naming the
 * action that would satisfy it, is cost without information — so this writer names the action in the
 * entry's text (`acquisition`). It deliberately does NOT set `closingTool`, which is the field that
 * makes an entry BLOCKING (`sufficiencyFinishDenial`), because the additive spec this work sits
 * under is explicit: never change finish-refusal semantics, and where the choice is "make the
 * harness enforce this" or "give the model the information", choose the information. So the entry is
 * recorded, rendered into the run's own working block, and carried in the ledger — and the model
 * decides whether to act on it.
 *
 * It equally does NOT name `read_file` at an unanswered unit. Reading a unit is not the bar —
 * measured (run_mu8unjgr_pwlzci) a run read every unit in full and had nothing to show for it — so
 * an entry closed by a read would be stamped `closedBy` an observation that does not bear on the
 * question, which is the disease phase 3b was written to cure.
 *
 * When NOT to write:
 *   · inside a delegated package — `delegate_tasks` is denied to children
 *     (engine-session DELEGATED_ALWAYS_DENY), so naming it there would be advice the host cannot serve;
 *   · when the host cannot delegate (`delegationAvailable` false) — same reason;
 *   · when every held unit already has a per-unit result — there is no gap to record.
 *
 * It is asked with `FanoutSufficiencyInput` below. Its last two fields are D6's; BOTH ARE OPTIONAL
 * and absent means exactly today's behaviour, so an existing caller compiles and behaves unchanged.
 */
export interface FanoutSufficiencyInput {
  workingSet: RunWorkingSet;
  /** Whether this host can actually serve delegate_tasks right now. */
  delegationAvailable: boolean;
  /** Absent for a parent run; set for a delegated package. */
  delegatedRole?: string;
  /**
   * D6 — THE CRITERION'S KIND, WHEN THE CALLER KNOWS IT. OPTIONAL, AND ABSENT IS TODAY'S BAR.
   *
   * The first version of this writer had one bar for every criterion — "one result per unit, each
   * quoting the evidence observed in that unit" — and made the QUESTION's count the size of
   * everything the run had read. MEASURED (`run_mupvh8g8_7b4ep8`): all 14 `sufficiency.opened`
   * events asked that one question with the count rising monotonically (12 → 13 → … → 29), every
   * one non-blocking and recording `acquisition:"delegate_tasks"`, which the host then refused five
   * times while all nine packages recorded `run.completed`. So reading a file created a debt, the
   * denominator grew with every inspection, completed packages still read as unverified, and the
   * build-shaped deliverable (C1: "redesign the site, update the live code") was never reached.
   *
   * A criterion's KIND decides what its evidence IS: a build/change deliverable is answered by a
   * changed artifact plus the project's own check, a constraint by the observation that would
   * violate it, a verification by an exit code or a rendered state, and an ANALYSIS deliverable by
   * the per-unit bar exactly as before. Nothing here reads prose and nothing scores anything: the
   * kind is a closed enum the caller takes from the contract it already holds
   * (`task-controller.ts`'s `TaskCriterionKind`, plus `workspaceDelivery` for the two
   * `deliverable` shapes), and the default is the bar this writer always used.
   */
  criterionKind?: SufficiencyBarKind;
  /**
   * D6 — UNITS A CHILD ALREADY RETURNED A RESULT FOR: the scope of an accepted package, or of one
   * that COMPLETED and was not verified (see `resolveSufficiencyForDelegatedChild`, which stamps
   * that case `blocked` with its reason). An earlier iteration in the measured run bought the same
   * groups again and again; a unit already returned is not re-asked, so the question cannot
   * re-open larger than the work that is actually left. OPTIONAL, and absent is today's
   * arithmetic.
   */
  coveredUnits?: string[];
}

/**
 * One comparison normal form for a unit, the same one the ledger resolves locations with: a unit
 * is a project-relative path or a URL, and `delegate.ts` already slash-normalizes every scope item.
 */
function normalizeUnitPath(value: string): string {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase();
}

/**
 * Returns the entry input for `openSufficiencyQuestion`, or null. The caller opens it, because
 * opening appends to the run's working set and that is the loop's to do.
 */
export function fanoutSufficiencyGap(input: FanoutSufficiencyInput): {
  question: string;
  target?: string;
  expectedEvidence: string;
  /** The action a reader would take. ADVISORY — see the note on this writer. */
  acquisition: string;
  unanswered: number;
  units: number;
  /** D6 — WHICH units are still unanswered, so a child's coverage can be resolved against them. */
  unansweredUnits: string[];
} | null {
  if (input.delegatedRole) return null;
  if (!input.delegationAvailable) return null;
  // THE REVERT PROOF'S OWN EXIT for all three 3a writers — see the loop's call sites.
  if (process.env.CLASP_REVERT_SUFFICIENCY_WRITERS === "1") return null;
  const coverage = unitCoverage(input.workingSet);
  if (!coverage.units.length) return null;
  const criterion = String(input.workingSet.activeCriterionId || "").trim();
  /**
   * THE REVERT PROOF'S OWN EXIT for D6, read HERE rather than at the call site for the reason
   * `coveredUnitsFromChildHandles` states: a switch a check cannot reach is not a proof.
   * `CLASP_REVERT_SUFFICIENCY_KIND=1` restores the pre-D6 world exactly — the single audit-shaped
   * bar, the count-shaped question, and the arithmetic that ignores a child's coverage.
   */
  const reverting = process.env.CLASP_REVERT_SUFFICIENCY_KIND === "1";
  const covered = new Set((reverting ? [] : input.coveredUnits || []).map(normalizeUnitPath));
  const unanswered = reverting
    ? coverage.unanswered
    : coverage.unanswered.filter((unit) => !covered.has(normalizeUnitPath(unit)));
  if (!unanswered.length) return null;
  const kind = reverting ? undefined : input.criterionKind;
  const count = unanswered.length;
  const facts = { unanswered: count, units: coverage.units.length, unansweredUnits: unanswered };
  /**
   * A BUILD OR CHANGE. The question is the one the bar actually answers, and it carries NO COUNT —
   * which is what makes it the same question every round: `openSufficiencyQuestion` refreshes an
   * identical open question instead of appending a larger one, so the ledger cannot grow a
   * denominator while the run reads. The acquisition it records is the project's own check, not
   * `delegate_tasks`: buying more unit reports is the loop this bar exists to end.
   */
  if (kind === "deliverable-build") {
    return {
      question:
        (criterion ? `for ${criterion}: ` : "") +
        "has the deliverable changed in the workspace, and has the project's own check been run against it? " +
        "reading units is not a delivery",
      ...(criterion ? { target: criterion } : {}),
      expectedEvidence: sufficiencyEvidenceBar(kind),
      acquisition: "run_command",
      ...facts,
    };
  }
  if (kind === "constraint" || kind === "verification") {
    return {
      question:
        (criterion ? `for ${criterion}: ` : "") +
        (kind === "constraint"
          ? "is the constraint violated? the observation that would violate it is the evidence, not a per-unit report"
          : "which command's exit code, or which rendered state, proves this criterion? a per-unit report is not verification"),
      ...(criterion ? { target: criterion } : {}),
      expectedEvidence: sufficiencyEvidenceBar(kind),
      acquisition: "delegate_tasks",
      ...facts,
    };
  }
  // TODAY'S BAR, UNCHANGED: an analysis deliverable (and `preserve`, and every caller that names
  // no kind) is answered per unit, and the count is what is left after a child's coverage.
  return {
    question:
      `${count} unit(s) in this context have no per-unit result` +
      `${criterion ? ` for ${criterion}` : ""}; reading a unit is not a result`,
    ...(criterion ? { target: criterion } : {}),
    expectedEvidence: sufficiencyEvidenceBar(kind),
    acquisition: "delegate_tasks",
    ...facts,
  };
}

/** The exact user message a progress reflection is asked with. */
export function reflectionUserContent(input: ReflectionPayloadInput): string {
  const shape = fanoutShapeText(input);
  return [
    `TRIGGER: ${input.trigger}`,
    ...(shape ? [`FAN-OUT SHAPE:\n${shape}`] : []),
    `USER TASK:\n${input.taskText}`,
    `TASK CONTRACT:\n${input.contractText}`,
    `CURRENT WORKING SET:\n${renderRunWorkingSet(input.workingSet)}`,
    ...(input.extraSections || []),
    `RECENT EVIDENCE:\n${input.evidence || "none"}`,
  ].join("\n\n");
}

/**
 * THE BOUNDED CONTINUATION OF A FINISH THAT LEAVES A REQUIRED CRITERION UNMET.
 *
 * WHY THIS MODULE EXISTS
 *
 * MEASURED — the live user run `run_muranob0_q2rz6x`, child `…_b1_pkg1`, 2026-10-02T18:28:38Z.
 * The package read four units, asked to finish, and its own completion audit answered "not yet":
 * C1 was unmet ("no loader/source reads show @react-three/fiber, three, gsap, lenis … actually
 * used in the project"). `finish.ts` refused that call and told it what was missing — correctly —
 * and then `loop.ts`'s `terminal()` accepted the SAME finish as a terminal `incomplete`
 * (loop.ts `if (!completion.accepted || gateBlock)`, the branch that builds "Required user criteria
 * remain: …"). The run ended there, **holding 148,658 of its 240,000-token allowance unspent**
 * (91,342 spent). Its sibling had finished and been verified (113,481), and because one package in
 * the batch stopped `incomplete`, `delegate_tasks` voided the whole batch. The parent re-bought it
 * 34 seconds later: 344,117 parent tokens, 309,290 more child tokens, for one usable receipt.
 *
 * The gap is exactly one turn wide. The child was told what was missing and was never given the
 * turn in which to act on it: the refusal and the terminal are the same call.
 *
 * WHAT THIS DOES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * It REFUSES the finish once more — no new terminal reason, no new gate family — when ALL FOUR of
 * these hold, and the model's own words are then the same words every other refusal in this repo
 * uses:
 *
 *   1. the finish is NOT `blocked` (a blocked finish makes no success claim, exactly as the
 *      host-verification gate reads it);
 *   2. a REQUIRED user criterion is unmet (the kernel's own `assessCompletion().remaining`, so
 *      "required" means what the completion authority already means by it — not a re-derivation);
 *   3. the run still holds a meaningfully large remaining allowance (see the arithmetic below);
 *   4. this run has not already spent its continuation ceiling.
 *
 * IT IS A REFUSAL, SO IT NEEDS THE STRONGEST ARGUMENT IN THIS REPO'S VOCABULARY, and it is the
 * same argument `assessHostVerificationGate` makes (`delivery-gate.ts`): bounded per-run ceilings,
 * a stated reason, and a terminal outcome when the ceiling is reached. It is deliberately a
 * continuation of that existing refusal family rather than a new one:
 *
 *   · PER-RUN CEILING, not a fixed count of tokens. `UNMET_CRITERION_CONTINUATION_DENY_CEILING`
 *     consecutive refusals against the SAME unmet criteria, plus `…_TOTAL_DENY_CEILING` for the
 *     whole run — the same two-number shape `HOST_VERIFICATION_DENY_CEILING` /
 *     `HOST_VERIFICATION_TOTAL_DENY_CEILING` use. The streak resets when the unmet set CHANGES
 *     (new information, not a repeat) or when the finish is accepted.
 *   · WORST CASE, IN TURNS: refusals + 1. A run refused twice still makes ONE more model turn to
 *     act on the refusal and then ends under the existing rules — `finish.ts`'s
 *     `repeatedFingerprintCount >= 2` checkpoint converts a third identical failure into a
 *     terminal `blocked` finish. So the ceiling adds at most 3 turns (2 refusals + the checkpoint
 *     turn) and can never become "burned 149k then gave up again" indefinitely.
 *   · WORST CASE, IN TOKENS: bounded by the run's OWN remaining allowance, which the check states
 *     in the model's own message (`… allowance left`). It cannot spend what the run does not have,
 *     and the loop's existing `tokenBudgetRefusal` still owns the last word on every turn.
 *   · ALLOWANCE FLOOR: it never fires unless the run can still pay for another turn, measured with
 *     the LOOP's own predicate (`tokenBudgetRefusal`, exported from `loop.ts`) rather than a
 *     re-spelled inequality — the §37 lesson that cost a delegated reserve 10,671 tokens. The
 *     prompt it tests is `MIN_TURN_PROMPT_TOKENS`, the floor the loop's own allowance recovery
 *     compacts down to (`Math.max(4_096, remaining * 0.6)` in loop.ts), so "affordable" means the
 *     same thing here as it does there. `CLASP_REVERT_CHILD_CONCLUSION_RESERVE=1` takes the floor
 *     to zero with the reserve it is derived from, so a run with no cap is not silently refused.
 *
 * When the ceiling is reached, the allowance is no longer comfortable, or the criterion is not
 * required, this module returns no denial and the run ends EXACTLY as it does today.
 *
 * `CLASP_REVERT_UNMET_CRITERION_CONTINUATION=1` is read INSIDE `assessUnmetCriterionContinuation`
 * and `continuationCanAffordAnotherTurn` (the production functions), never at a call site, and
 * restores today's behaviour exactly: no refusal, no extra turn.
 */

import { tokenBudgetRefusal } from "./loop";

/**
 * THE CLOSING TURN A RUN NEEDS AFTER ITS WORK IS DONE.
 *
 * Moved here from `main/engine-session.ts` (which now imports and re-exports it, so every existing
 * reader is unchanged) because the same number is now read by two rules: the allowance a delegated
 * package is granted, and the floor below which this continuation may not refuse a finish. One
 * constant, two readers — a second copy is how the two would drift.
 *
 * MEASURED on the two runs in `latest result semi failed run/newest`: **10 of 11 children stopped on
 * `budget`, every one of them ONE TURN SHORT of reporting what it had found.** Their own completion
 * rows carry the arithmetic (spent + projected next prompt vs the 180,000 allowance):
 *
 *   run_mupe9lwo_pie3eh  b1_pkg1  144,489 + 38,077 = 182,566   (over by   2,566)
 *                        b1_pkg2  164,502 + 40,453 = 204,955   (over by  24,955)
 *                        b1_pkg3  152,147 + 36,852 = 188,999   (over by   8,999)
 *                        b1_pkg4  147,393 + 32,769 = 180,162   (over by     162)
 *                        b2_pkg1  156,155 + 36,784 = 192,939   (over by  12,939)
 *                        b2_pkg3  174,949 + 24,401 = 199,350   (over by  19,350)
 *   run_mupstn5s_tfsj4p  b1_pkg1  150,983 + 67,726 = 218,709   (over by  38,709)
 *                        b1_pkg2  166,610 + 27,840 = 194,450   (over by  14,450)
 *                        b1_pkg3  157,086 + 35,220 = 192,306   (over by  12,306)
 *                        b1_pkg4  153,102 + 42,436 = 195,538   (over by  15,538)
 *
 * THE LOOP'S OWN PREDICATE ADDS MORE THAN THE PROMPT: `tokenBudgetRefusal` also charges
 * `promptUncertaintyReserve(prompt)` and a 512-token floor, so the REAL overshoot for the worst child
 * is 150,983 + 67,726 + max(1,024, ceil(67,726 × 0.15)) + 512 = **229,380**, i.e. **49,380 over** —
 * not the 38,709 the prompt alone suggests. A reserve sized from the prompt-only figure is 10,671
 * short and would have refused the very child it was sized for; that is why this constant is 60,000
 * and why the check calls the loop's exported predicate instead of restating the inequality.
 *
 * `CLASP_REVERT_CHILD_CONCLUSION_RESERVE=1` restores the pre-fix arithmetic (reserve 0) inside
 * `delegateChildBudget`, where the checks drive it, and takes this module's floor to zero with it.
 */
export const DELEGATE_CHILD_CONCLUSION_RESERVE = 60_000;

/**
 * THE FLOOR BELOW WHICH THE CONTINUATION NEVER FIRES.
 *
 * Derived, not chosen: it is TWICE the closing reserve this repo already measured. One closing turn
 * is what the reserve buys; a continuation that is worth refusing for has to buy that turn AND the
 * work that made the refusal worth it — otherwise the refusal spends the run's last comfortable
 * turn to learn nothing, which is strictly worse than ending. Expressed as a factor of the reserve
 * rather than as `120_000`, so reverting the reserve removes the floor with it and the number can
 * never be read as a second, independent constant.
 */
export const UNMET_CRITERION_CONTINUATION_ALLOWANCE_FACTOR = 2;

/**
 * The prompt size the affordability test assumes, in tokens.
 *
 * This is the loop's own allowance-recovery floor — `Math.max(4_096, remaining * 0.6)` in the
 * `tokenBudgetRefusal` branch — i.e. "a turn this run can still compact itself down to". It is a
 * FLOOR and not a prediction: a larger real prompt is still the loop's decision to make, and the
 * loop refuses it on its own terms if it does not fit.
 */
export const MIN_TURN_PROMPT_TOKENS = 4_096;

/** Consecutive refusals against the SAME unmet criteria. Same shape as the host-verification deny. */
export const UNMET_CRITERION_CONTINUATION_DENY_CEILING = 2;
/** Total refusals for the whole run, across different unmet sets. */
export const UNMET_CRITERION_CONTINUATION_TOTAL_DENY_CEILING = 3;

/** The revert switch for this module's ONE behaviour. Read inside the production functions. */
export const REVERT_UNMET_CRITERION_CONTINUATION_ENV = "CLASP_REVERT_UNMET_CRITERION_CONTINUATION";

function unmetCriterionContinuationReverted(): boolean {
  return process.env[REVERT_UNMET_CRITERION_CONTINUATION_ENV] === "1";
}

/** Per-run accounting, owned by the caller (`registerFinishTool`), pure here. */
export interface UnmetCriterionContinuationState {
  /** Consecutive refusals for the SAME unmet criteria fingerprint. */
  streak: number;
  /** Total refusals this run, across fingerprints. */
  total: number;
  /** Fingerprint of the last refused unmet set. */
  fingerprint: string;
}

export function newUnmetCriterionContinuationState(): UnmetCriterionContinuationState {
  return { streak: 0, total: 0, fingerprint: "" };
}

/**
 * Fingerprint the unmet set from the criteria the completion authority itself reported: their ids
 * and statuses, in order. Rationale text is deliberately EXCLUDED — the auditor rewords its
 * rationale every turn, and a fingerprint that changes with the prose would reset the streak on
 * every repeat, which is the unbounded loop this ceiling exists to prevent.
 */
export function unmetCriteriaFingerprint(
  unmet: ReadonlyArray<{ id: string; status: string }>,
): string {
  return unmet
    .map((item) => `${String(item.id || "")}:${String(item.status || "")}`)
    .sort()
    .join("|");
}

/**
 * Whether another turn is affordable at all, using the LOOP's own inequality.
 *
 * `remainingTokens < 0` is the loop's own "uncapped" signal (`taskRemainingTokens`), and an uncapped
 * run is never refused: there is no allowance arithmetic to be comfortable about, and inventing one
 * would be the hardcoded constant this rule must not have.
 */
export function continuationCanAffordAnotherTurn(input: {
  /** `taskRemainingTokens()` — the loop's own remaining-allowance notion; -1/undefined = uncapped. */
  remainingTokens: number | undefined;
  /** Tokens this run has already spent (prompt + completion). */
  spentTokens: number;
  /** The run's cap, when it has one (0 = uncapped). */
  maxRunTokens: number;
}): boolean {
  if (unmetCriterionContinuationReverted()) return false;
  const remaining = Number(input.remainingTokens);
  if (!Number.isFinite(remaining) || remaining < 0) return false;
  const reserve = process.env.CLASP_REVERT_CHILD_CONCLUSION_RESERVE === "1"
    ? 0
    : DELEGATE_CHILD_CONCLUSION_RESERVE;
  const floor = reserve * UNMET_CRITERION_CONTINUATION_ALLOWANCE_FACTOR;
  if (remaining < floor) return false;
  const maxRunTokens = Math.max(0, Math.floor(Number(input.maxRunTokens) || 0));
  if (!(maxRunTokens > 0)) return false;
  const spent = Math.max(0, Math.floor(Number(input.spentTokens) || 0));
  // The LOOP's predicate, not a copy of it: can this run still send one more turn at the floor
  // prompt size the loop's own recovery compacts to?
  return !tokenBudgetRefusal(spent, MIN_TURN_PROMPT_TOKENS, maxRunTokens);
}

export interface UnmetCriterionContinuationAssessment {
  /** Corrective refusal: return this to the model and do NOT accept the finish. */
  denial?: string;
  /** True when the refusal ceiling is what stopped it (diagnostics only; never a new terminal). */
  exhausted: boolean;
  /** What the caller should record after this call (the caller owns the counters). */
  state: UnmetCriterionContinuationState;
}

/**
 * The refusal itself. Pure: the caller owns the state object and the allowance callbacks, so the
 * ceilings and the arithmetic are measurable from a check without a live run.
 */
export function assessUnmetCriterionContinuation(input: {
  /** The model asked to end the run as blocked — nothing to gate (host-verification gate's rule). */
  blocked: boolean;
  /** `completion.remaining` — the required user criteria the completion authority reports unmet. */
  unmet: ReadonlyArray<{ id: string; status: string; rationale: string }>;
  /** The completion authority's own next-action advice, when it has one. */
  nextAction?: string;
  /** The loop's own remaining-allowance notion. */
  remainingTokens: number | undefined;
  spentTokens: number;
  maxRunTokens: number;
  state: UnmetCriterionContinuationState;
  ceiling?: number;
  totalCeiling?: number;
}): UnmetCriterionContinuationAssessment {
  const state = { ...input.state };
  if (unmetCriterionContinuationReverted()) return { exhausted: false, state };
  // A blocked finish makes no success claim: the model has already said it cannot proceed, and
  // refusing that would be the refusal this increment is most explicitly NOT allowed to add.
  if (input.blocked) return { exhausted: false, state };
  if (!input.unmet.length) return { exhausted: false, state };

  const ceiling = Math.max(1, Math.floor(input.ceiling ?? UNMET_CRITERION_CONTINUATION_DENY_CEILING));
  const totalCeiling = Math.max(
    ceiling,
    Math.floor(input.totalCeiling ?? UNMET_CRITERION_CONTINUATION_TOTAL_DENY_CEILING),
  );
  const fingerprint = unmetCriteriaFingerprint(input.unmet);
  const streak = fingerprint === state.fingerprint ? state.streak + 1 : 1;

  // Both ceilings are read BEFORE the allowance so an exhausted run records `exhausted` honestly
  // rather than being reported as merely unaffordable. The comparison is `>` and not `>=`: the
  // ceiling is the number of REFUSALS this rule may still hand out, so `DENY_CEILING = 2` means two
  // refusals and then today's ending on the third ask — the same reading
  // `assessHostVerificationGate` gives its own `streak >= ceiling` (there the streak counts FAILED
  // VERIFICATIONS, one of which is consumed by the check itself, not refusals handed to the model).
  if (streak > ceiling || state.total >= totalCeiling) {
    return { exhausted: true, state: { ...state, streak, fingerprint } };
  }
  if (!continuationCanAffordAnotherTurn({
    remainingTokens: input.remainingTokens,
    spentTokens: input.spentTokens,
    maxRunTokens: input.maxRunTokens,
  })) {
    return { exhausted: false, state: { ...state, streak, fingerprint } };
  }

  const nextState: UnmetCriterionContinuationState = {
    streak,
    total: state.total + 1,
    fingerprint,
  };
  const named = input.unmet
    .map((item) => `${item.id} (${item.status}): ${String(item.rationale || "").replace(/\s+/g, " ").trim().slice(0, 400)}`)
    .join(" | ");
  const remaining = Math.max(0, Math.floor(Number(input.remainingTokens) || 0));
  // `toLocaleString` follows the host locale, so the message is built with it and the checks assert
  // against the same rendering rather than a hardcoded separator.
  const denial =
    `finish not accepted yet: this run still owes ${input.unmet.length} REQUIRED ` +
    `${input.unmet.length === 1 ? "criterion" : "criteria"} — ${named}. ` +
    `You have ${remaining.toLocaleString()} tokens of this run's allowance left, which is enough for another turn: ` +
    `either take it now (for example read the files the criterion names) and finish on what you find, ` +
    `or call finish again with \`blocked: true\` and say plainly why the criterion cannot be met from here. ` +
    `Refusing again is bounded: this is refusal ${nextState.streak} of ` +
    `${ceiling} for this unmet criteria set (${nextState.total} of ${totalCeiling} this run), ` +
    `and the ceiling ends the run under the existing rules.` +
    (input.nextAction ? ` Next useful action: ${input.nextAction}` : "");
  return { denial, exhausted: false, state: nextState };
}

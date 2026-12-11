// Iteration budget: N normal iterations plus exactly one grace call after
// exhaustion, during which the model is told to wrap up. Then the loop ends.

export type BudgetSlot = "ok" | "grace" | "done";

export class IterationBudget {
  private used = 0;
  private graceUsed = false;

  constructor(readonly maxIterations: number = 60) {}

  /** Consume one iteration slot. */
  next(): BudgetSlot {
    if (this.used < this.maxIterations) {
      this.used += 1;
      return "ok";
    }
    if (!this.graceUsed) {
      this.graceUsed = true;
      return "grace";
    }
    return "done";
  }

  get iterationsUsed(): number {
    return this.used;
  }
}

/** Soft ceiling shown in UI when NO CAP is off; 0 = unlimited cumulative tokens. */
export const RUN_TOKEN_BUDGET_MAX = 5_000_000;
export const RUN_TOKEN_BUDGET_MIN = 10_000;

/**
 * Normalize a run-level cumulative token budget.
 * 0 / unset = no cap (only steps / finish / cancel stop the run).
 * Capped at 5M when set — use 0 for true unlimited.
 */
export function normalizeMaxRunTokens(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(RUN_TOKEN_BUDGET_MIN, Math.min(RUN_TOKEN_BUDGET_MAX, n));
}

/**
 * THE STEP CEILING, AND WHY IT IS NOT A COST CONTROL.
 *
 * MEASURED (owner's report, 2026-10-03): *"i belive the step count of 500 is a bit low for longer
 * running tasks that spawn many subagents and each subagent budget seems to just make it stop and look
 * like whatever it did was lost."*
 *
 * The number was a three-way coincidence — `screens.js`, `engine-session.ts` and the MCP tool schema
 * each clamped to 500 independently, none deriving it from anything. What makes raising it safe is that
 * a step cap does NOT bound spending the way a token cap does:
 *
 *  · a run that finishes stops at `finish`, and a run that stalls is stopped by the stall/repetition
 *    detectors — neither reads this number, so a short task is unaffected by it;
 *  · the real spend control is `maxRunTokens` (0 = uncapped, else up to RUN_TOKEN_BUDGET_MAX),
 *    enforced independently of steps;
 *  · the only runs a higher ceiling changes are the LONG ones that were being truncated mid-work —
 *    which is exactly the population this is for. It cannot make a quick task run longer.
 *
 * So the ceiling guards against a genuinely unbounded loop rather than acting as a budget, and it is
 * overridable for a task that needs more (`CLASP_MAX_STEPS`) instead of being a number chosen in
 * advance and applied to every task alike.
 */
export const RUN_STEP_MIN = 5;
export const RUN_STEP_MAX_DEFAULT = 2_000;

/** The effective step ceiling: `CLASP_MAX_STEPS` when set to a positive integer, else the default. */
export function runStepCeiling(): number {
  const raw = Number(process.env.CLASP_MAX_STEPS);
  if (Number.isFinite(raw) && raw >= RUN_STEP_MIN) return Math.floor(raw);
  return RUN_STEP_MAX_DEFAULT;
}

/** Clamp a requested step/iteration count into the supported range. */
export function clampRunSteps(requested: unknown, fallback: number): number {
  const n = Number(requested);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(RUN_STEP_MIN, Math.min(runStepCeiling(), Math.floor(n)));
}

/**
 * A CHILD'S WALL-CLOCK ALLOWANCE, DERIVED FROM ITS TOKEN BUDGET.
 *
 * MEASURED (live children run_mubc0alw_7ibtms_pkg1..pkg5, 180k each): every package was
 * aborted by the fixed 180-second child timeout having spent only 45k-114k of its
 * allowance — 25-63% of it — and the child's own ledger reads "cancelled by user" while the
 * parent's result reads "work package exceeded the 180-second child timeout". Three earlier
 * rounds raised the child TOKEN budget (8k -> 60k -> 180k) to make packages close; this is
 * the limit that was actually binding, so no budget raise could have worked.
 *
 * So the allowance is derived from the budget at the SLOWER of the two measured rates
 * (~250-630 tokens/second), floored so a small package still gets one useful pass, and
 * capped so a runaway package cannot hold a batch open indefinitely.
 */
export const DELEGATE_CHILD_TOKENS_PER_SECOND = 250;
export const DELEGATE_CHILD_WALL_CLOCK_FLOOR_MS = 180_000;
export const DELEGATE_CHILD_WALL_CLOCK_CEILING_MS = 900_000;

export function delegateChildWallClockMs(budgetTokens: number): number {
  const budget = Math.max(0, Math.floor(Number(budgetTokens) || 0));
  const derived = Math.round((budget / DELEGATE_CHILD_TOKENS_PER_SECOND) * 1000);
  const wanted = derived > 0 ? derived : DELEGATE_CHILD_WALL_CLOCK_FLOOR_MS;
  return Math.max(
    DELEGATE_CHILD_WALL_CLOCK_FLOOR_MS,
    Math.min(DELEGATE_CHILD_WALL_CLOCK_CEILING_MS, wanted),
  );
}

export function formatRunTokenBudget(n: number): string {  if (!n || n <= 0) return "no cap";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M tokens`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(0)}k tokens`;
  }
  return `${n} tokens`;
}

/**
 * The block a RESUMED goal serves — and the precedence it has to state.
 *
 * WHY THIS IS ITS OWN MODULE. The checkpoint used to be assembled inline in `loop.ts`, and what it
 * said was: goal id, status, remaining criterion IDs, next actions, retained evidence, and "Continue
 * from these durable facts only." Every one of those is true, and together they framed the run as a
 * continuation of the previous attempt's repair agenda.
 *
 * MEASURED (`nordfix - Kopi`, 2026-09-23, `run_muef9g5g_u049qm`, a goal resumed with the same
 * full-redesign brief the user had sent before): the run's first thought was *"This is a resumed goal.
 * Prior run produced a homepage with a dot-lattice hero (HeroField.tsx) and there were issues
 * reported: [the previous attempt's complaints] … that's ST1. And ST2 asks for actual research."* Its
 * plan was those two carried items — fix the header, run research — and it spent its opening budget on
 * the previous attempt's defects, not on the brief it had just been handed. The user's verdict, and
 * the reason this module exists: *"its still like it doesnt respect a full redesign request."*
 *
 * So the block states, before the carried criteria:
 *   · the goal's own objective, so "the goal" is a deliverable and not a list of open IDs;
 *   · THIS run's ask, as the authority, to be delivered in full;
 *   · the goal record as where EARLIER asks left off — conditions to satisfy IN ADDITION TO this ask,
 *     never instead of it and never as the plan;
 *   · prior work on disk as evidence of what exists, not the brief (the same precedence the
 *     session-mode block states, because a resumed goal is exactly where it was missing).
 *
 * Pure and total: the loop calls it mid-run, so it never throws and never reads the workspace.
 */
export interface GoalResumeEvidenceEntry {
  id?: string;
  tool: string;
  ok: boolean;
  detail: string;
}

export interface GoalResumeContext {
  goalId: string;
  /** Goal record status on resume (`paused`, `active`, …). */
  status: string;
  /** The goal's own objective — the durable statement of what the goal IS. */
  objective?: string;
  /** Criterion ids the goal record still lists as open. */
  remainingCriteria: string[];
  nextActions: string[];
  /** The ask this run was started with. */
  currentAsk: string;
  /** Retained evidence refs, as the goal record holds them. */
  evidenceIds: string[];
  /** Bounded retained evidence bodies (the caller caps the number it passes). */
  retainedEvidence: GoalResumeEvidenceEntry[];
  /**
   * What this goal has already spent, across every run of it. Absent (or zero runs) on
   * a first run, in which case nothing is rendered — a resumed goal is the only place
   * where "what this has cost so far" is a fact worth stating.
   */
  spend?: {
    runs: number;
    prompt: number;
    completion: number;
    usd?: number;
    unpriced: boolean;
  };
}

/** One-line, bounded head of a long ask. */
function head(text: string, chars: number): string {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > chars ? `${flat.slice(0, chars)}…` : flat;
}

export function renderGoalResumeBlock(context: GoalResumeContext): string {
  const lines = [
    "## ACTIVE GOAL CHECKPOINT",
    `Goal id: ${String(context.goalId || "")}`,
    ...(context.objective
      ? [`Goal objective (what this goal is): ${head(context.objective, 280)}`]
      : []),
    `Status on resume: ${String(context.status || "unknown")}`,
    `Remaining criteria: ${context.remainingCriteria.join(", ") || "none"}`,
    "Next actions:",
    ...(context.nextActions.length
      ? context.nextActions.map((item) => `- ${item}`)
      : ["- choose the next unsatisfied required criterion"]),
    `Evidence references retained: ${context.evidenceIds.filter(Boolean).join(", ") || "none"}`,
    ...(context.spend && context.spend.runs > 0
      ? [
          // What this goal has already cost. Stated because a goal spans runs and its
          // per-run token cap does not: without this, a resumed goal spends blind.
          `Spend so far on this goal: ${context.spend.runs} run(s), ` +
            `${Math.round(context.spend.prompt).toLocaleString()} prompt + ` +
            `${Math.round(context.spend.completion).toLocaleString()} completion tokens` +
            (context.spend.unpriced
              ? " · cost unpriced (at least one run had no published price)"
              : typeof context.spend.usd === "number"
                ? ` · estimated $${context.spend.usd.toFixed(4)}`
                : "") +
            ". Budget the remaining work against what is already spent.",
        ]
      : []),
    "Retained evidence bodies:",
    ...(context.retainedEvidence.length
      ? context.retainedEvidence.map((entry) =>
          `- ${entry.id || "evidence"} ${entry.tool} ${entry.ok ? "ok" : "failed"}: ${entry.detail.slice(0, 900)}`,
        )
      : ["- none; bare legacy evidence IDs are not proof and must not be treated as observed facts"]),
    /**
     * THE PRECEDENCE. Without it the checkpoint reads as "the work is the carried criteria", which is
     * how a full redesign brief became a list of repairs on the previous attempt's implementation.
     */
    `THIS RUN'S ASK IS THE AUTHORITY: "${head(context.currentAsk, 280)}" — deliver what it names, in full.`,
    "The goal record above is where EARLIER asks in this goal left off. Its remaining criteria and retained evidence are conditions to satisfy IN ADDITION TO this run's ask — never instead of it, and never as the plan. A carried criterion must not become the objective, and satisfying it must not narrow the ask.",
    "The workspace already contains what those earlier runs produced (including uncommitted changes). That is evidence of what exists, not the brief: implement the direction THIS ask gives, and reuse prior work only where it genuinely serves that direction. State in one line whether you are extending that work or replacing it.",
    "Use only these durable facts from the earlier runs; do not search or import unrelated session history.",
  ];
  return lines.join("\n");
}

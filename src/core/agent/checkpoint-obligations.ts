/**
 * THE CHECKPOINT'S OWN OBLIGATION GATE — what a run may NOT walk away from.
 *
 * WHY THIS EXISTS
 *
 * `finish` is the most heavily gated act in the tree: `delivery-gate`, `finish.ts`, `sufficiency` and
 * the visual-artifact half between them carry dozens of refusals that send a run back to work. A
 * CHECKPOINT carried none. A run whose progress record chose `checkpoint` ended immediately, whatever
 * it still owed.
 *
 * MEASURED, the run this module was written from (`run_mus608uu_ilkoj9`, the NORDFIX redesign,
 * 2026-10-03, 13.5 minutes, 36 model calls, 2.24 M billed prompt tokens):
 *
 *   · the terminal event was `incomplete` / "Resumable model-owned checkpoint: … search is
 *     unavailable … the honest next move is a checkpoint naming that barrier";
 *   · the SAME receipt carries `researchCandidates: {listed: 4, opened: 3, unopened: 1}` —
 *     `https://www.thecreativeindependent.com`, listed by `research_brief`, never opened, and
 *     openable by `fetch_url` with no search engine at all;
 *   · the run's own craft review then reported `pass: false` with six tells, the first of them
 *     "No rendered screenshot, video, or live-state evidence is supplied for the redesigned
 *     NORDFIX.dk" — while nine of that run's own screenshots were on disk.
 *
 * The model was not lying about its barrier; search WAS down. It was simply never told that the
 * barrier did not cover everything it still owed. `finish` would have told it. A checkpoint did not.
 *
 * WHAT THIS GATE IS, AND WHAT IT DELIBERATELY IS NOT
 *
 * It refuses a checkpoint ONLY on facts the host measures for itself, from state the run built:
 *
 *   1. a candidate this run was SHOWN and never opened (the candidate ledger's own `unopened` list);
 *   2. a question this run's own sufficiency ledger holds OPEN and that names a closing action.
 *
 * It never reads the checkpoint's prose for a barrier it cannot verify. A run whose only remaining
 * work is genuinely blocked may still checkpoint — after the refusal, which costs one turn and names
 * exactly what was skipped. The refusal is BOUNDED by the caller, and the switch below restores the
 * pre-change behaviour (accept the checkpoint, refuse nothing) inside the function the check drives.
 *
 * `CLASP_REVERT_CHECKPOINT_OBLIGATIONS=1` → every checkpoint is accepted, as before.
 */

export interface CheckpointObligationInput {
  /** Candidates this run was shown and never opened, with the reason each is unopened. */
  unopenedCandidates: Array<{ url: string; reason?: string; surface?: string }>;
  /** Open sufficiency questions, with the tool that would close them when one is named. */
  openQuestions: Array<{ id: string; question: string; closingTool?: string; blocking?: boolean }>;
  /** How many of those questions are BLOCKING (`sufficiency.blocking`). */
  blockingQuestions: number;
}

export interface CheckpointObligation {
  /** Empty when no host-measured work remains — the checkpoint is then accepted unchanged. */
  refusal: string;
  /** The obligations the refusal names, for the ledger row that records a refused checkpoint. */
  named: {
    unopenedCandidates: string[];
    openQuestions: string[];
    blockingQuestions: number;
  };
  /** True when this module refused (so a caller can record the refusal without re-deriving it). */
  refused: boolean;
}

const NO_OBLIGATION: CheckpointObligation = {
  refusal: "",
  named: { unopenedCandidates: [], openQuestions: [], blockingQuestions: 0 },
  refused: false,
};

/** Cap the names carried into one refusal, so the message stays a next action and not a dump. */
const NAME_CAP = 6;

export function checkpointObligations(input: CheckpointObligationInput): CheckpointObligation {
  if (process.env.CLASP_REVERT_CHECKPOINT_OBLIGATIONS === "1") return NO_OBLIGATION;

  const unopened = (input.unopenedCandidates || [])
    .map((entry) => String(entry?.url || "").trim())
    .filter(Boolean);
  /**
   * A question is an obligation only when it NAMES a closing action. The tree already draws that line
   * (`sufficiencyFinishDenial` refuses only entries that name an acquisition, and the candidate gap
   * entry deliberately names none because "open one of these four" has four right answers) — the same
   * line is drawn here, from the same field.
   */
  const openWithAction = (input.openQuestions || []).filter(
    (entry) => !!String(entry?.closingTool || "").trim(),
  );

  if (!unopened.length && !openWithAction.length) return NO_OBLIGATION;

  const named = {
    unopenedCandidates: unopened.slice(0, NAME_CAP),
    openQuestions: openWithAction.slice(0, NAME_CAP).map((entry) => entry.question),
    blockingQuestions: input.blockingQuestions || 0,
  };

  const lines: string[] = [
    "finish not accepted yet: this run's own record chose a checkpoint while measurable work it " +
      "still owes this ask remains. A checkpoint is for a real barrier (authority, provider, " +
      "external state, budget) — and a barrier only covers the work it actually blocks.",
  ];
  if (unopened.length) {
    lines.push(
      `Candidates this run was SHOWN and never opened (${unopened.length}): ${named.unopenedCandidates.join(", ")}. ` +
        "Open one with browse_page or fetch_url, or say in the checkpoint rationale why THIS url " +
        "cannot be opened — a search engine being unavailable does not block a url the run already has.",
    );
  }
  if (openWithAction.length) {
    lines.push(
      `This run's own sufficiency ledger still holds ${openWithAction.length} unanswered question(s)` +
        `${named.blockingQuestions ? `, ${named.blockingQuestions} of them blocking` : ""}: ` +
        named.openQuestions.map((question) => JSON.stringify(question)).join("; ") +
        `. Close the smallest one with the tool it names, or narrow it honestly.`,
    );
  }
  lines.push("Then checkpoint again — the refusal is recorded, and the second one is accepted.");

  return { refusal: lines.join("\n"), named, refused: true };
}

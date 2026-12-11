// Skill-from-result capture — reverse-engineer a shown result into SKILL.md
// + pending skill capsule. Distinct from Memory education ingest.

export const SKILL_CAPTURE_MARKER = "CAPTURE FROM RESULT";

export function isSkillCaptureAsk(task: string): boolean {
  const t = String(task || "");
  if (/CAPTURE\s+FROM\s+RESULT/i.test(t)) return true;
  if (/SKILL\s+CAPTURE/i.test(t) && /reproduce|reverse-?engineer/i.test(t)) return true;
  return false;
}

export function skillCaptureConstraint(): string {
  return [
    "## SKILL CAPTURE (from result — not textbook ingest)",
    "The user showed a RESULT to reverse-engineer into a reusable procedure.",
    "Required outcomes (choose tools as the evidence demands):",
    "- Ground the procedure in the observed source; research only unresolved external gaps.",
    "- If the result is visible, reproduce it and collect criterion-linked render or browser action/state evidence with inspect_artifact/browse_page.",
    "- skill_save an executable SKILL.md with a cue-friendly description and enactable steps.",
    "- Store a pending kind=skill capsule whose Cue/Grasp/Enact can reconstruct the skill.",
    "- Finish only after skill_save succeeds. Capsules stay pending until human Memory approval.",
    "Do NOT finish with only a summary of what you saw. Do NOT skip skill_save.",
  ].join("\n");
}

/** Corrective when finish is attempted without skill_save on a capture run. */
export const SKILL_CAPTURE_REQUIRED_MESSAGE =
  "finish not accepted yet: this is a SKILL CAPTURE FROM RESULT run. " +
  "Call skill_save with a reproducible procedure, store a pending kind=skill capsule " +
  "(memory_write or memory_propose), then finish again. " +
  "If UI was involved, include current render and any required browser action/state evidence in verified.";

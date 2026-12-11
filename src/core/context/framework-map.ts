// Compact orientation to the CLASP runtime. This is a directory to the
// invariant core and progressively disclosed capabilities, not a phase machine.

/** Stable ## CLASP FRAMEWORK block (prompt-cache friendly). */
export function renderFrameworkMap(): string {
  return [
    "## CLASP FRAMEWORK",
    "The user request and current task contract are authoritative. Tool schemas present in this turn are the only callable tools.",
    "This block states invariants, not a sequence: read the gap you can actually close and choose the next action yourself. A criterion's position in a list is not a priority order.",
    "",
    "How to succeed: Ask playbooks (Open UI / showcase, ingest, analysis) still choose tools from the live schema.",
    "Efficiency (do / don't): inspect only enough live state to act; do not crawl the workspace or repeat unchanged evidence.",
    "Memory, skills, and MCP use the live schema (memory_read / skill_load / skill_save / mcp_list). If those tools are absent this turn, that family is not available. Skills ship with the harness, so the ## SKILLS index is normally populated: an empty one means no skill root was readable this turn, not that none exist.",
    "",
    "What must hold, in whatever order the task needs:",
    "- Every claimed outcome rests on evidence produced this run, never on a plan, a prior run, or an intention.",
    "- Advance whichever required criterion you can actually close next; if none can be closed, say which fact is missing.",
    "- Batch independent reads; keep dependent actions sequential so a state change is observed before the call that relies on it.",
    "- Use stable evidence references instead of reacquiring unchanged output or overlapping file ranges.",
    "- Failed/refused actions are evidence: change the hypothesis or report the blocker rather than repeat activity.",
    "- If repeated acquisition does not enable action, state the exact missing fact or choose edit, verification, finish, or checkpoint. Equivalent evidence is not progress.",
    "- A simple task may need one step and no todo. Planning size follows actual dependencies and risk, never a fixed scope count.",
    "- If a tool is not in this turn's schema, it is not available. Do not look for a hidden catalogue.",
    "- Preserve provider-native reasoning/media/tool relationships and opaque metadata; never invent a reasoning summary the provider did not return.",
    "- Do not crawl workspaces, preload old sessions, force a domain workflow, or claim beyond observed evidence.",
    "",
    "Stop only when required user criteria are evidenced, the user stops, or a real blocker/budget creates a resumable checkpoint.",
  ].join("\n");
}

/** Stub when no capsules were ranked into the prompt. */
export function renderMemoryStub(opts?: { approvedCapsuleCount?: number }): string {
  const approved = Math.max(0, opts?.approvedCapsuleCount ?? 0);
  const storeLine =
    approved > 0
      ? `Store has ${approved} approved capsule(s) — none ranked for this task.`
      : "No approved capsules ranked for this task in the prompt.";
  return [
    "## MEMORY",
    storeLine,
    // "None ranked" is a statement about this task's wording, not about the store:
    // measured on a store of 120 approved capsules, the prompt said "none ranked"
    // and named only memory_read, so a model with no idea what it holds had to
    // guess a query. The index tool is the answer to that, and it is named here.
    approved > 0
      ? "Ranking reflects this task's wording, not what the store holds: memory_map lists every approved capsule and memory_open <id> opens one — look before concluding memory has nothing."
      : "Nothing is stored yet, so there is nothing to look up.",
    "Pull memory only when prior project knowledge or reusable technique can close a real gap.",
    "Memory physics: spark, perform, harden, audit. Exact/Archive (E/A) stay cold until opened.",
    approved > 0
      ? "When memory can close a real gap, use memory_map/memory_open to find it and memory_read with serveIntent (spark|perform|harden|audit) to recall it, if those tools are on this turn's schema; escalate only as far as needed (E/A stay cold)."
      : "When memory can close a real gap, use memory_read with serveIntent (spark|perform|harden|audit) if that tool is on this turn's schema; escalate only as far as needed (E/A stay cold).",
    "For an explicit memory change, use the memory write/proposal tools listed this turn. New knowledge stays pending until human approval.",
  ].join("\n");
}

/** Stub when no skills are installed. */
export function renderSkillsStub(): string {
  return [
    "## SKILLS",
    "No saved skills yet — empty index, not unused. skill_save writes a reusable procedure (project .clasp/skills, or global:true → ~/.clasp/skills). That write asks the user to approve, then the name+description appear here on later runs.",
    "skill_load opens a matching index row. skill_import brings in an existing SKILL.md. If those tools are not on this turn's schema, skills are not available.",
  ].join("\n");
}

/** Stub when research capsules exist but none ranked for this task. */
export function renderResearchMemoryStub(opts?: { approvedCapsuleCount?: number }): string {
  const approved = Math.max(0, opts?.approvedCapsuleCount ?? 0);
  const storeLine =
    approved > 0
      ? `Store has ${approved} approved research capsule(s) — none ranked for this task.`
      : "No approved research capsules ranked for this task.";
  return [
    "## RESEARCH MEMORY",
    storeLine,
    "Pull research memory only when prior external evidence can close a real gap.",
    "When external evidence can close a real gap, use the research tools listed this turn. If they are absent, research is not available for this run.",
    "Reusable findings written through the research capability remain pending until human approval.",
  ].join("\n");
}

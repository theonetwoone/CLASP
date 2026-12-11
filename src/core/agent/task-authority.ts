// Structural task-authority signals shared by intent routing and the task
// contract. These functions only distinguish "show/explain" from feedback
// that asks CLASP to continue correcting a living result. They never choose a
// tool, implementation, domain workflow, or semantic acceptance verdict.

const MUTATION_VERB =
  /\b(?:make|build|create|write|edit|implement|repair|fix|refactor|update|change|modify|add|remove|replace|migrate|upgrade|polish|redesign|rename)\b/i;

/** The user is explicitly asking for analysis rather than an artifact change. */
export function taskExplicitlyRequestsReadOnlyAnalysis(task: string): boolean {
  const text = String(task || "").trim();
  if (!text || MUTATION_VERB.test(text)) return false;
  if (/\b(?:do not|don't|dont|without)\b.{0,80}\b(?:edit|change|modify|fix|write|touch|mutate)\b/i.test(text)) {
    return true;
  }
  return /^(?:please\s+)?(?:explain|analy[sz]e|diagnose|investigate|inspect|review|tell\s+me|why\b|what(?:'s|\s+is)\b|how\s+does\b)/i.test(
    text,
  );
}

/** A task-relative report says the current result and expected result differ. */
export function taskReportsOutcomeMismatch(task: string): boolean {
  const text = String(task || "").trim();
  if (!text) return false;
  const mismatch =
    /\b(?:but|however|wrong|broken|issue|problem|mismatch|different|incorrect|fails?|failed|missing|stuck|doesn['’]?t|does\s+not|isn['’]?t|is\s+not|won['’]?t|will\s+not|still)\b/i.test(text);
  const livingOutcome =
    /\b(?:artifact|app|application|behavior|build|code|control|element|feature|file|interaction|map|model|output|page|preview|project|render|result|screen|site|tool|ui|view|workflow)\b/i.test(text);
  return mismatch && livingOutcome;
}

/** Explicit presentation command, allowed to remain preview-only. */
export function taskStartsWithPreviewCommand(task: string): boolean {
  return /^\s*(?:please\s+)?(?:open|show|view|launch|preview)\b/i.test(String(task || ""));
}

/**
 * A bare correction/steering statement in a coding workspace normally means
 * continue the living artifact. Preserve an explicit diagnostic-only request.
 */
export function taskRequiresWorkspaceCorrection(task: string): boolean {
  const text = String(task || "");
  return (
    MUTATION_VERB.test(text) ||
    (taskReportsOutcomeMismatch(text) &&
      !taskStartsWithPreviewCommand(text) &&
      !taskExplicitlyRequestsReadOnlyAnalysis(text))
  );
}

/** Visible/document artifact relevance controls capability activation and
 * evidence transport only. It never decides whether the artifact is good. */
export function taskHasVisibleOutcome(task: string): boolean {
  return /\b(?:animation|appearance|canvas|css|diagram|document|element|glass|html|image|layout|motion|page|pdf|preview|render|screen|screenshot|site|slide|svg|ui|video|visual|webgl|website)\b/i.test(
    String(task || ""),
  );
}

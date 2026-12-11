// Vision Q&A — attached-image asks like "what do you see" must answer from
// the image, not wander into list_files/read_file on the project.

/** True when the ask is about understanding attached image(s), not editing the repo. */
export function isVisionQaAsk(task: string): boolean {
  const t = String(task || "").toLowerCase().trim();
  if (!t) return true; // image-only task → treat as vision Q&A / infer-from-image
  if (
    /\b(fix|debug|implement|refactor|rewrite|build|create|edit|patch|commit|test|deploy)\b/.test(t)
  ) {
    // Still vision-qa if they only ask to describe/see an attached shot of a bug — but
    // "fix this" with an attachment is NOT vision-qa-only.
    if (!/\b(what do you see|describe|look like|in (the|this) (image|photo|pic|screenshot))\b/.test(t)) {
      return false;
    }
  }
  return (
    /\bwhat do you see\b/.test(t) ||
    /\bwhat('s| is) (in|on) (the|this|my) (image|photo|picture|pic|screenshot|attachment)\b/.test(t) ||
    /\bdescribe (the|this|my) (image|photo|picture|pic|screenshot|attachment)\b/.test(t) ||
    /\b(look at|analyze|inspect) (the|this|my) (image|photo|picture|pic|screenshot|attachment)\b/.test(t) ||
    /\bwho\/what is (this|that)\b/.test(t) ||
    /\btell me (about )?what you see\b/.test(t) ||
    /\bvisual(ly)? (describe|breakdown|analysis)\b/.test(t)
  );
}

export function visionQaConstraint(): string {
  return [
    "## VISION Q&A (ATTACHED IMAGE)",
    "The user asked about the ATTACHED IMAGE(S). The pixels are already in this message.",
    "Answer from the image evidence. Unrelated workspace exploration and mutation are unavailable for this task shape.",
    "Use finish with noWorkspaceChange=true once the answer is ready.",
    "finish.summary = the full user-facing answer (detailed description / direct reply to the ask).",
    "Do NOT put meta text in summary (e.g. 'answered the question', 'analyzed the image', 'terminated the run').",
    "finish.verified may briefly note 'answered from attached image' — keep the real content in summary.",
  ].join("\n");
}

const PROJECT_WANDER_TOOLS = new Set([
  "list_files",
  "read_file",
  "search_files",
  "open_preview",
  "project_info",
  "git_status",
  "git_diff",
  "git_log",
  "write_file",
  "edit_file",
  "run_command",
  "run_tests",
  "verify_ui",
]);

export function isVisionQaForbiddenTool(name: string): boolean {
  return PROJECT_WANDER_TOOLS.has(String(name || "").toLowerCase());
}

export function visionQaToolBlockMessage(tool: string): string {
  return (
    `Vision Q&A: tool "${tool}" is blocked for this ask. ` +
    "The attached image is already visible — call finish now with noWorkspaceChange=true " +
    "and put the full visual answer in summary (not a meta one-liner)."
  );
}

/** Thin meta summaries that must not be accepted as the user-facing answer. */
export function isMetaFinishSummary(summary: string): boolean {
  const s = String(summary || "").trim();
  if (!s) return true;
  if (s.length > 320) return false;
  if (/\n/.test(s) && s.length > 160) return false;
  return (
    /\b(answered the user|analyzed the attached|properly terminated|completed the run|using the finish tool|provided a detailed|visual breakdown|inspected the user'?s attached|inspected project root|confirmed index\.html exists|ready for preview|with proper finish)\b/i.test(
      s,
    ) ||
    /^(done|ok|finished|complete)\.?$/i.test(s) ||
    // Arithmetic meta without the actual number/result in the line
    (/\banswered\b.+\b(as|with)\b/i.test(s) &&
      /\b(finish|tool|correctly|properly|accurately)\b/i.test(s))
  );
}

// Detect "open/show/preview this page" asks so the loop can bias hard toward
// open_preview instead of ritual inspect + verify_ui.

import {
  taskReportsOutcomeMismatch,
  taskStartsWithPreviewCommand,
} from "./task-authority";

/** True when the user wants an existing artifact opened/shown, not edited. */
export function isPreviewOnlyAsk(task: string): boolean {
  const t = String(task || "").toLowerCase().trim();
  if (!t) return false;

  // "preview" is often a noun inside a bug report ("correct in the preview
  // render but wrong on the element"). Treat it as preview-only only when it
  // is an actual request to show/open something.
  const wantsSee =
    /\b(open|show|view|launch)\b/.test(t) ||
    /\bpreview\s+(?:the|this|my|our|index\b|[\w./\\-]+\.html?\b)/.test(t) ||
    /\bso i can see\b/.test(t) ||
    /\brun\b.{0,40}\b(html|index|page|site)\b/.test(t) ||
    /\b(html|index\.html|page)\b.{0,40}\b(open|show|see|preview|run)\b/.test(t);

  if (!wantsSee) return false;

  if (taskReportsOutcomeMismatch(t) && !taskStartsWithPreviewCommand(t)) {
    return false;
  }

  // Heavy edit/debug verbs without a show/preview intent → not preview-only.
  const editHeavy =
    /\b(fix|debug|implement|refactor|rewrite|redesign|build me|create|add feature|change the)\b/.test(t);
  if (editHeavy && !/\b(open|show|preview|so i can see)\b/.test(t)) return false;

  return (
    /\b(html|htm|index\.html|page|site|browser|preview)\b/.test(t) ||
    /\bso i can see\b/.test(t) ||
    /\.html?\b/.test(t)
  );
}

/** Best-effort path from the ask; defaults to index.html. */
export function previewPathFromAsk(task: string): string {
  const m = String(task || "").match(/\b([\w./\\-]+\.html?)\b/i);
  if (m?.[1]) return m[1].replace(/\\/g, "/");
  if (/\bindex\b/i.test(task) && !/\.html?/i.test(task)) return "index.html";
  return "index.html";
}

export function previewOnlyConstraint(path: string): string {
  return [
    "## PREVIEW-ONLY ASK",
    `The user wants to SEE an existing file — not inspect it and not rewrite it.`,
    `Use open_preview with path "${path}". Unrelated reads, verification, and mutation do not help this criterion and are unavailable for this task shape.`,
    "After the preview opens, finish with noWorkspaceChange=true. If it fails, report that actual failure instead of starting a different workflow.",
    "finish.summary = short confirmation that the preview is open (e.g. 'Opened index.html in preview').",
  ].join("\n");
}

const PREVIEW_FORBIDDEN = new Set([
  "list_files",
  "read_file",
  "search_files",
  "verify_ui",
  "write_file",
  "edit_file",
  "project_info",
]);

export function isPreviewForbiddenTool(name: string): boolean {
  return PREVIEW_FORBIDDEN.has(String(name || "").toLowerCase());
}

export function previewToolBlockMessage(tool: string): string {
  return (
    `Preview-only ask: tool "${tool}" is blocked. ` +
    "Call finish with noWorkspaceChange=true — open_preview already handled showing the page " +
    "(or retry open_preview once if it failed)."
  );
}

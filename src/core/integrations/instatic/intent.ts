/** Heuristic: multi-page CMS / visual site vs single HTML landing. */
export function isInstaticSiteAsk(task: string): boolean {
  const t = String(task || "").toLowerCase().trim();
  if (!t) return false;
  if (/\b(instatic|cms|content\s*management|visual\s*editor|self-?hosted\s*(cms|site))\b/.test(t)) {
    return true;
  }
  if (
    /\b(multi-?page|blog|portfolio\s+site|marketing\s+site|company\s+site)\b/.test(t) &&
    /\b(build|make|create|site|website|cms)\b/.test(t)
  ) {
    return true;
  }
  return false;
}

/** Injected when Instatic is enabled in SETUP. */
export function instaticConstraint(): string {
  return [
    "## INSTATIC (optional CMS target — enabled in SETUP)",
    "You can deliver TWO ways:",
    "1) Plain HTML/CSS in the project root (inspect_artifact) — best for single-file clones / quick landings.",
    "2) Instatic CMS from the CLASP-managed integration store — useful only when the user requests an editable CMS.",
    "Open the CMS capability and choose the next useful tool from its current state; no fixed tool sequence is required.",
    "Prefer clean semantic HTML either way — Instatic Super Import can absorb static dumps.",
    "Do not force Instatic for a one-file screenshot clone unless the user asked for a CMS.",
  ].join("\n");
}

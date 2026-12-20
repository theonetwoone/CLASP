// Minimum craft rules when no baseline / EXPECTATIONS is configured.
// Keep this POSITIVE and short — naming forbidden brands teaches the next template.

/** Served when baselineDir is unset — anti-template floor, not a quality bar. */
export function renderCraftFloorBlock(baselineDir: string | undefined): string {
  if (baselineDir && String(baselineDir).trim()) return "";
  return [
    "## CRAFT FLOOR (no baseline configured)",
    "Design tasks remain allowed without SETUP. Judge quality from the user's purpose, constraints and intended experience.",
    "Use the project's own content, identity and working conventions where they apply. Preserve what works when improving a specific part.",
    "Check the actual result under relevant viewing and interaction conditions. Correct problems that obscure the intended experience.",
  ].join("\n");
}

// Minimum craft rules when no baseline / EXPECTATIONS is configured.
// Keep this POSITIVE and short — naming forbidden brands teaches the next template.

/** Served when baselineDir is unset — anti-template floor, not a quality bar. */
export function renderCraftFloorBlock(baselineDir: string | undefined): string {
  if (baselineDir && String(baselineDir).trim()) return "";
  return [
    "## CRAFT FLOOR (no baseline configured)",
    "No expectations corpus is set — you do NOT have a quality bar to sample.",
    "finish still rejects hollow UI theater. Set a baseline in SETUP for a real bar.",
    "",
    "Deliver the USER'S ask — invent subject/name/copy from that ask, not a recycled mock product.",
    "If they asked to improve an existing page: keep their purpose; change structure,",
    "type, and composition so it is visibly different — not a rename or accent swap.",
    "",
    "Avoid hollow demo chrome (fake metrics walls, invented ops jargon, utility-CDN collage)",
    "unless that IS the ask. Prefer custom CSS and real interaction.",
    "Open UI / impress / improve-design asks remain allowed without SETUP. This floor is visible but weak: use judgment now, and configure a portable STANDARD when you need a calibrated bar.",
  ].join("\n");
}

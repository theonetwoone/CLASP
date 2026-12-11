// Research judgment — bias the model to gather evidence when it lacks it.
// Not a fixed research phase: no mandatory tool order, no N-step ritual.
// Stance is a soft preference the model applies with its own judgment.

import type { ModelDose } from "../memory/field";
import {
  buildDesignResearchPlan,
  formatDesignResearchPlanForPrompt,
} from "../research/design-research-brain";

export type ResearchStance = "auto" | "eager" | "deep" | "off";

export function normalizeResearchStance(raw: unknown): ResearchStance {
  const s = String(raw ?? "auto").trim().toLowerCase();
  if (s === "eager" || s === "deep" || s === "off" || s === "auto") return s;
  return "auto";
}

/** Extract http(s) URLs the user already named in the ask. */
export function extractTaskUrls(task: string, limit = 6): string[] {
  const found = String(task || "").match(/https?:\/\/[^\s<>"'`)\]]+/gi) || [];
  const out: string[] = [];
  for (const raw of found) {
    const cleaned = raw.replace(/[.,;:!?]+$/g, "");
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Optional ## RESEARCH JUDGMENT block. Empty when stance is off.
 * Eager biases toward more probing; auto is criterion-based. Source choice and
 * sufficiency remain model-owned rather than being inferred from task keywords.
 */
export function renderResearchBlock(
  stance: ResearchStance,
  opts?: {
    gate?: "gated" | "ungated";
    task?: string;
    attachmentCount?: number;
    effort?: ModelDose;
  },
): string {
  if (stance === "off") return "";

  const task = opts?.task ?? "";
  const userUrls = extractTaskUrls(task);

  const gate = opts?.gate === "gated" ? "gated" : "ungated";
  const gateLines =
    gate === "gated"
      ? [
          "",
          "Research gate: GATED — web_search freely, then research_source_propose meaningful URLs.",
          "Deep fetch (fetch_url / research_brief / browse) only for approved hosts.",
          "After evidence: research_capsule_write → human approve → served in RESEARCH MEMORY.",
        ]
      : [
          "",
          "Research gate: UNGATED — web_search, research_brief, and browse_page may deep-fetch freely (subject to fetch allowlist if set).",
          "Store lasting findings with research_capsule_write (pending until approve).",
          "Prefer primary docs; use research_query before re-fetching known topics.",
        ];

  const eagerExtra =
    stance === "deep"
      ? [
          "",
          `Stance: DEEP — use deep_research with ${opts?.effort ?? "standard"} effort when the contract needs broad or contested external evidence.`,
          "Preserve contradictions, uncertainty, and unresolved gaps.",
        ]
      : stance === "eager"
      ? [
          "",
          "Stance: EAGER — prefer an evidence action when an external fact, current state, or source-grounded technique could change the result.",
          "Choose source count and depth from the criterion and uncertainty; there is no fixed page quota.",
        ]
      : [
          "",
          "Stance: AUTO — research when you lack evidence; skip when context + recent tools already close the gap.",
          "If the user says research/look up/search the web: treat as EAGER for this ask.",
          "Use supplied sources and attachments before expanding to unrelated material.",
        ];

  // User-named URLs beat unrelated lane catalogs.
  const userUrlPolicy = userUrls.length
    ? [
        "",
        "### User-supplied references (inspect first)",
        "The ask already names URL(s). Treat these as primary references before open-web or catalog lanes:",
        ...userUrls.map((u) => `- ${u}`),
        "fetch_url / research_brief / browse_page on these first; expand only if they fail or leave a real gap.",
      ].join("\n")
    : "";

  /**
   * THE DESIGN RESEARCH BRAIN WAS ORPHANED — THIS IS ITS LIVE CALL SITE.
   *
   * `design-research-brain.ts` builds a plan for look/craft asks and renders the depth bar this
   * harness actually needs ("Candidates are a LIVE list, not the first page of results: rank what you
   * have against THIS ask, open the best 2–4 of them with browse_page in the FULL browser …", plus "a
   * text-only read of a page is not evidence of its design"). MEASURED: nothing in `src/` called that
   * render — only the smoke suite — so the bar never reached a run. The failed NORDFIX run is the
   * outcome: it read the Awwwards index hit and settled, and no candidate site was ever opened.
   *
   * Only the DESIGN plan is served here, and only for the ask shape it recognizes. The primary-source
   * catalog brain stays unserved on purpose: its catalog-first ordering and its gallery-index seed
   * URLs would pull a run back toward the index pages this change exists to demote.
   */
  const designPlan = buildDesignResearchPlan(task, { attachmentCount: opts?.attachmentCount });
  const brainBlocks = [formatDesignResearchPlanForPrompt(designPlan)].filter(Boolean);

  return [
    "## RESEARCH JUDGMENT",
    "Use research tools from the live schema. If they are absent this turn, research is not available for this run.",
    "No fixed research phase. Escalate only when evidence is still thin.",
    "Act with tools when you lack evidence — do not invent craft, APIs, or root causes from vibes.",
    "Never claim you researched unless you called deep_research / web_search / research_brief / browse_page / fetch_url.",
    "Anchor queries to the user's stated ask. Specific overrides generic.",
    "",
    "### Evidence ladder (choose the smallest useful level)",
    "Use evidence already in hand, then project/memory search, then web discovery, source reading, or a live browser only when the active criterion needs it.",
    "Search results are candidates, not evidence. Judge relevance before opening sources; judge sufficiency from the claims the criterion actually requires.",
    "An INDEX, gallery or round-up page is a DISCOVERY SURFACE: it names candidates, it is not evidence about any of them. Open the candidates it names before you extract type, palette, grid, motion or interaction — the reading of the wall of previews is not the research.",
    "When direct fetch is blocked, empty, or a client-rendered shell, use browse_page rather than declaring the source unavailable.",
    "Screenshots establish appearance only. Use browser action/state evidence for interaction claims.",
    "",
    "Tools: deep_research · web_search · research_brief · research_walk · fetch_url · browse_page · research_source_* · research_capsule_write · research_query.",
    "Prefer primary/authoritative sources when the claim has one. Multiple sources are useful for contested or comparative claims, not a universal quota.",
    userUrlPolicy,
    ...brainBlocks,
    ...gateLines,
    "",
    "Skip extra research when current evidence already supports the criterion.",
    ...eagerExtra,
  ].join("\n");
}

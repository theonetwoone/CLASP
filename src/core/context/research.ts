// Research judgment — bias the model to gather evidence when it lacks it.
// Not a fixed research phase: no mandatory tool order, no N-step ritual.
// Stance is a soft preference the model applies with its own judgment.

import type { ModelDose } from "../memory/field";
import {
  buildDesignResearchPlan,
  formatDesignResearchPlanForPrompt,
} from "../research/design-research-brain";
import {
  effectiveResearchStance,
  researchBreadthFloor,
  type ResearchTaskNeed,
} from "../research/research-intent";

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

// Align the served guidance with the requested survey breadth.
function researchBreadthSection(floor: number): string {
  const n = Math.max(2, Math.floor(floor));
  return [
    "",
    "## RESEARCH BREADTH",
    `This ask explicitly invited research, so the bar is a SURVEY, not one settling source. Open at least ${n} of the candidate sites this run is shown (the discovery step names them).`,
    `- Use browse_page mode=both for each one (rendered view + page state); a SERP hit, a gallery index or a round-up is a route, never one of the ${n}.`,
    "- One source is a starting point, not a survey.",
    "- For each source, record one concrete relationship you are TAKING: source domain → observed relationship (composition, type, motion or media) → how it is adapted to THIS brief. Raw CSS/DOM facts recorded after the concept is chosen are not transfer.",
    `- Do not start composing until ${n} sources are observed, or until you state in run_notes why fewer are unavailable (blocked, empty shell, paywall).`,
    "- The finish assessment must name the source domain(s) you took something from and what you adapted.",
  ].join("\n");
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
    /** Contract judgment about research need; a "required" look ask sets a two-source floor. */
    taskResearchNeed?: ResearchTaskNeed;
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

  const designPlan = buildDesignResearchPlan(task, { attachmentCount: opts?.attachmentCount });
  // Resolve the effective research stance against the task and explicit policy.
  const effectiveStance = effectiveResearchStance(stance, {
    task,
    taskResearchNeed: opts?.taskResearchNeed,
  });
  // Breadth applies to the design/look asks this plan recognizes: 3 for an explicit invitation,
  // 2 when the contract says research is required, 0 for every ordinary ask (research-intent.ts).
  const breadthFloor = researchBreadthFloor({
    task,
    openUi: designPlan.active,
    taskResearchNeed: opts?.taskResearchNeed,
  });

  const eagerExtra =
    effectiveStance === "deep"
      ? [
          "",
          `Stance: DEEP — use deep_research with ${opts?.effort ?? "standard"} effort when the contract needs broad or contested external evidence.`,
          "Preserve contradictions, uncertainty, and unresolved gaps.",
        ]
      : effectiveStance === "eager"
      ? [
          "",
          "Stance: EAGER — prefer an evidence action when an external fact, current state, or source-grounded technique could change the result.",
          breadthFloor > 0
            ? "The ask itself invited research; the breadth floor under ## RESEARCH BREADTH below is part of the ask — one good source does not close it."
            : "Choose source count and depth from the criterion and uncertainty; there is no fixed page quota.",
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
  const brainBlocks = [
    formatDesignResearchPlanForPrompt(designPlan, {
      breadthAware: breadthFloor > 0,
      breadthFloor,
    }),
  ].filter(Boolean);
  const breadthBlock = breadthFloor > 0 ? researchBreadthSection(breadthFloor) : "";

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
    ...(breadthBlock ? [breadthBlock] : []),
    ...gateLines,
    "",
    // The generic stop line is REPLACED for a breadth ask rather than left standing against the
    // floor: "skip extra research when current evidence already supports the criterion" is precisely
    // the sentence the measured run followed after one source (see researchBreadthSection).
    breadthFloor > 0
      ? "The breadth floor under ## RESEARCH BREADTH is the stopping rule for this run: stop once those sources are observed (or the gap is stated), not after the first useful page."
      : "Skip extra research when current evidence already supports the criterion.",
    ...eagerExtra,
  ].join("\n");
}

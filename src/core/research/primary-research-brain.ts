/**
 * Primary-research brain — catalog-first, then expand outside when unrelated.
 * Soft routing by ask subject (lanes), not brand bans. Model still judges fit.
 */

import {
  PrimaryResearchLane,
  PRIMARY_RESEARCH_CATALOG,
  allPrimaryCatalogHosts,
  getPrimaryDomains,
  getPrimaryRoutes,
  getPrimarySeedUrls,
  matchPrimaryDomain,
  normalizePrimaryHost,
} from "./primary-sources";

export interface PrimaryResearchPlan {
  active: boolean;
  intentSummary: string;
  lanes: PrimaryResearchLane[];
  preferredDomains: string[];
  seedUrls: string[];
  suggestedQueries: string[];
  /** True when look/award galleries are appropriate for this ask. */
  lookCatalogOk: boolean;
}

/** Look / award asks — design-look lane is OK. */
const LOOK_ASK_RE =
  /\b(awwwards|siteinspire|godly|land-?book|dribbble|behance|award[- ]?winning|inspiration|mood\s*board|look\s*and\s*feel|visual\s*reference|gallery\s*tour|impressive\s+(design|site|ui|look)|best\s+(website|landing|ui)\s+design)\b/i;

function uniqueLimited(values: string[], limit: number): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].slice(0, limit);
}

function inferLanes(task: string): {
  lanes: PrimaryResearchLane[];
  lookCatalogOk: boolean;
} {
  const raw = String(task || "").toLowerCase();
  if (!raw.trim()) return { lanes: [], lookCatalogOk: false };
  // Drop filenames so "tisat.html" does not count as HTML platform research.
  const t = raw.replace(/\b[\w.-]+\.(html?|css|js|tsx?|jsx|vue|svelte)\b/gi, " ");
  const lookCatalogOk = LOOK_ASK_RE.test(task);

  const lanes = new Set<PrimaryResearchLane>();

  if (
    /\b(tide|tidal|marine|hydrograph|currents?|ocean|weather\s*api|forecast|open-?meteo|noaa)\b/.test(
      t,
    )
  ) {
    lanes.add("geo-marine-weather");
  }
  if (
    /\b(chart|charts|graph|graphs|sparkline|plot|plots|series|dataviz|data\s*viz|visuali[sz]ation|d3|chart\.?js)\b/.test(
      t,
    )
  ) {
    lanes.add("charts-data-viz");
  }
  if (
    /\b(rest\s*api|openapi|swagger|http\s*(header|status)|endpoint|fetch\s*\(|cors)\b/.test(
      t,
    )
  ) {
    lanes.add("apis-http");
  }
  if (
    /\b(css|html|dom|semantic|aria\b|flexbox|grid\s*layout|web\s*api|mdn)\b/.test(t)
  ) {
    lanes.add("web-platform");
  }
  if (
    /\b(animation|animated|motion|microinteraction|parallax|scroll\s*reveal|gsap|lottie)\b/.test(
      t,
    )
  ) {
    lanes.add("motion-interaction");
  }
  if (
    /\b(a11y|accessibility|wcag|contrast|keyboard\s*nav|screen\s*reader)\b/.test(t)
  ) {
    lanes.add("accessibility");
  }
  if (/\b(typography|typeface|font\s*pair|palette|color\s*system)\b/.test(t)) {
    lanes.add("typography-color");
  }
  if (
    /\b(nav(bar)?|onboarding|checkout|pricing|form\s*design|component\s*pattern|empty\s*state)\b/.test(
      t,
    )
  ) {
    lanes.add("frontend-patterns");
  }

  // Open UI / impress without subject lane → patterns first; look only if ask wants it.
  if (
    /\b(landing|website|web\s*page|frontend|ui\s*craft|showcase|impress|portfolio)\b/.test(
      t,
    )
  ) {
    if (lookCatalogOk) lanes.add("design-look");
    else if (!lanes.size) lanes.add("frontend-patterns");
  }

  if (lookCatalogOk) lanes.add("design-look");

  // Never lead with award galleries when subject lanes exist (tide chart ≠ Awwwards).
  if (lanes.has("design-look") && lanes.size > 1 && !lookCatalogOk) {
    lanes.delete("design-look");
  }

  return { lanes: [...lanes], lookCatalogOk };
}

/**
 * Build catalog-first plan for any ask that has a matching primary lane.
 * Inactive when no lane matches (model uses open web / in-repo judgment).
 */
export function buildPrimaryResearchPlan(task: string): PrimaryResearchPlan {
  const { lanes, lookCatalogOk } = inferLanes(task);
  if (!lanes.length) {
    return {
      active: false,
      intentSummary: "no primary catalog lane for this ask",
      lanes: [],
      preferredDomains: [],
      seedUrls: [],
      suggestedQueries: [],
      lookCatalogOk: false,
    };
  }

  // Prefer subject lanes before design-look in domain order.
  const ordered = [
    ...lanes.filter((l) => l !== "design-look"),
    ...(lanes.includes("design-look") ? (["design-look"] as PrimaryResearchLane[]) : []),
  ];
  const preferredDomains = getPrimaryDomains(ordered, 10);
  const seedUrls = getPrimarySeedUrls(ordered, 6);
  const routes = getPrimaryRoutes(ordered);

  const topic = String(task || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const suggestedQueries: string[] = [];
  // Catalog-first site queries (top 2 domains), then open expansion query.
  for (const d of preferredDomains.slice(0, 2)) {
    const short = topic
      .replace(/\b(build|make|create|please|impressive|designs?)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
    if (short) suggestedQueries.push(`site:${d} ${short}`);
  }
  if (topic) suggestedQueries.push(topic);

  const intentSummary = routes.map((r) => r.label).join(" · ");

  return {
    active: true,
    intentSummary,
    lanes: ordered,
    preferredDomains,
    seedUrls,
    suggestedQueries: uniqueLimited(suggestedQueries, 4),
    lookCatalogOk,
  };
}

export function formatPrimaryResearchPlanForPrompt(plan: PrimaryResearchPlan): string {
  if (!plan.active) return "";
  const lines = [
    "",
    "### Primary sources catalog (look here first)",
    `Lanes: ${plan.intentSummary}`,
    "Catalog-first: deep-read high-quality sources in these lanes BEFORE open-web listicles.",
    "If catalog hits are empty, thin, or unrelated to THIS ask — then expand outside the catalog.",
    "Do not raid award galleries when the ask is data/API/subject craft (e.g. tide chart ≠ Awwwards).",
  ];
  if (plan.preferredDomains.length) {
    lines.push(`Preferred hosts (soft): ${plan.preferredDomains.slice(0, 8).join(", ")}`);
  }
  if (plan.seedUrls.length) {
    lines.push("Seed URLs if SERP fails or you need a primary immediately:");
    for (const u of plan.seedUrls.slice(0, 4)) lines.push(`- ${u}`);
  }
  if (plan.suggestedQueries.length) {
    lines.push("Catalog-first search ideas (then expand if unrelated):");
    for (const q of plan.suggestedQueries) lines.push(`- ${q}`);
  }
  lines.push(
    "Depth: research_brief over the distinct primary pages the claim actually needs — not a single " +
      "seed URL when the claim spans several, and never a page count for its own sake. " +
      "Then research_capsule_write techniques.",
  );
  if (plan.lookCatalogOk) {
    lines.push(
      "Look catalog OK for this ask — still judge relatedness; one intentional browse shot if pixels matter.",
    );
  }
  return lines.join("\n");
}

export type PrimarySourceFit = "preferred" | "acceptable" | "plain" | "unrelated";

export function assessPrimarySourceFit(
  urlOrHost: string,
  preferredDomains: string[],
): { fit: PrimarySourceFit; host: string | null; matched?: string } {
  const host = normalizePrimaryHost(urlOrHost);
  if (!host) return { fit: "unrelated", host: null };

  const preferred = preferredDomains.length
    ? preferredDomains
    : allPrimaryCatalogHosts();
  const matched = matchPrimaryDomain(urlOrHost, preferred);
  if (matched) return { fit: "preferred", host, matched };

  const any = matchPrimaryDomain(urlOrHost, allPrimaryCatalogHosts());
  if (any) return { fit: "acceptable", host, matched: any };

  if (
    /\b(medium\.com|dev\.to|hashnode|blogspot\.|wordpress\.com|quora\.com|pinterest\.|reddit\.com)\b/.test(
      host,
    )
  ) {
    return { fit: "plain", host };
  }
  return { fit: "plain", host };
}

export interface RankedPrimaryHit {
  title: string;
  url: string;
  snippet: string;
  fit: PrimarySourceFit;
}

/** Float catalog hosts when a primary plan is active (subject-first quality). */
export function rankPrimarySearchHits(
  hits: Array<{ title: string; url: string; snippet: string }>,
  preferredDomains: string[],
  opts?: { reRankToCatalog?: boolean },
): RankedPrimaryHit[] {
  const ranked = hits.map((h) => {
    const { fit } = assessPrimarySourceFit(h.url, preferredDomains);
    return { ...h, fit };
  });
  if (!opts?.reRankToCatalog) return ranked;
  const order: Record<PrimarySourceFit, number> = {
    preferred: 0,
    acceptable: 1,
    plain: 2,
    unrelated: 3,
  };
  ranked.sort((a, b) => order[a.fit] - order[b.fit]);
  return ranked;
}

/** Expose bucket labels for tests / debug. */
export function primaryLaneLabel(lane: PrimaryResearchLane): string {
  return PRIMARY_RESEARCH_CATALOG[lane]?.label || lane;
}

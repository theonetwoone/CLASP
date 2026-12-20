/**
 * Primary-research brain — catalog-first, then expand outside when unrelated.
 * Soft routing by ask subject (lanes), not brand bans. Model still judges fit.
 */

import { hasLocalSourceLimit } from "./research-intent";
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
  /** True when look/award galleries are appropriate for this ask. */
  lookCatalogOk: boolean;
}

/** The source catalog is a lookup surface for explicit choices. Never
 * derive search intent, a public query, or a visual theme from private prose. */
export function buildPrimaryResearchPlan(
  task: string,
  selected: readonly PrimaryResearchLane[] = [],
): PrimaryResearchPlan {
  const lanes = task.trim() && !hasLocalSourceLimit(task)
    ? [...new Set(selected.filter(name => Object.hasOwn(PRIMARY_RESEARCH_CATALOG, name)))] : [];
  const lookCatalogOk = lanes.includes("design-look");
  if (!lanes.length) {
    return {
      active: false,
      intentSummary: "no primary catalog lane for this ask",
      lanes: [],
      preferredDomains: [],
      seedUrls: [],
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

  const intentSummary = routes.map((r) => r.label).join(" · ");

  return {
    active: true,
    intentSummary,
    lanes: ordered,
    preferredDomains,
    seedUrls,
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
  ];
  if (plan.preferredDomains.length) {
    lines.push(`Preferred hosts (soft): ${plan.preferredDomains.slice(0, 8).join(", ")}`);
  }
  if (plan.seedUrls.length) {
    lines.push("Seed URLs if SERP fails or you need a primary immediately:");
    for (const u of plan.seedUrls.slice(0, 4)) lines.push(`- ${u}`);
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

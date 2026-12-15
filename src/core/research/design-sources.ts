import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Curated frontend / app-design research routing (from clasp-ide Variated
 * research-sources, itself distilled from deep-research-report.md).
 * Galleries for style-first, pattern libs for UI problems, design systems for
 * implementation fidelity, niche libs for verticals.
 */

export type DesignResearchCategory =
  | "gallery"
  | "patterns"
  | "design-systems"
  | "typography"
  | "color"
  | "motion"
  | "accessibility"
  | "ecommerce"
  | "dashboards"
  | "forms";

export interface DesignResearchRoute {
  category: DesignResearchCategory;
  label: string;
  reason: string;
  domains: string[];
  whenToUse: string[];
  bestFor: string[];
}

interface DesignSourceBucket {
  label: string;
  reason: string;
  domains: string[];
  whenToUse: string[];
  bestFor: string[];
}

export const DESIGN_RESEARCH_CATALOG: Record<DesignResearchCategory, DesignSourceBucket> = {
  gallery: {
    label: "Design Galleries & Awards",
    reason: "Style language, visual tone, and standout craft references.",
    domains: [
      "godly.website",
      "bestwebsite.gallery",
      "awwwards.com",
      "cssdesignawards.com",
      "siteinspire.com",
      "land-book.com",
      "onepagelove.com",
    ],
    whenToUse: [
      "Style-first or aesthetic-first briefs",
      "Need strong visual references before components",
    ],
    bestFor: ["overall visual direction", "hero mood", "art direction"],
  },
  patterns: {
    label: "UI Pattern Libraries & Flows",
    reason: "UI problems, page types, and interaction patterns.",
    domains: [
      "mobbin.com",
      "pageflows.com",
      "ui-patterns.com",
      "uipatterns.io",
      "refero.design",
      "unsection.com",
      "navbar.gallery",
    ],
    whenToUse: [
      "Pattern-first or flow-first briefs",
      "Onboarding, checkout, nav, pricing, dashboard, components",
    ],
    bestFor: ["flows", "components", "page types", "interaction patterns"],
  },
  "design-systems": {
    label: "Design Systems",
    reason: "Implementation-adjacent component behavior and system patterns.",
    domains: [
      "m3.material.io",
      "fluent2.microsoft.design",
      "primer.style",
      "atlassian.design",
      "spectrum.adobe.com",
      "designsystem.dk",
    ],
    whenToUse: [
      "App-like, dashboard-heavy, or system-oriented work",
      "Need reliable component/layout behavior over pure aesthetic",
    ],
    bestFor: ["component behavior", "layout systems", "tokens", "product UI"],
  },
  typography: {
    label: "Typography References",
    reason: "Font pairing, editorial tone, type personality.",
    domains: ["fonts.google.com", "typewolf.com", "fontsinuse.com", "fonts.adobe.com"],
    whenToUse: [
      "Editorial, luxury, Swiss, magazine, or strong brand tone",
      "Need concrete font names and pairings",
    ],
    bestFor: ["font pairings", "brand tone", "editorial direction"],
  },
  color: {
    label: "Color Systems & Palette Tools",
    reason: "Palette, contrast, token-ready color scales.",
    domains: ["color.adobe.com", "coolors.co", "radix-ui.com", "m3.material.io"],
    whenToUse: [
      "Color/palette/gradient mentioned",
      "Need accessible or systematic color choices",
    ],
    bestFor: ["palette direction", "color systems", "contrast-aware scales"],
  },
  motion: {
    label: "Motion & Interaction References",
    reason: "Motion language and interaction craft.",
    domains: ["tympanus.net", "gsap.com", "lottiefiles.com", "web.dev"],
    whenToUse: [
      "Animation, scroll effects, hover, microinteractions",
      "Need how-it-moves references, not just static visuals",
    ],
    bestFor: ["microinteractions", "scroll behavior", "hover effects"],
  },
  accessibility: {
    label: "Accessibility Guidance",
    reason: "A11y, contrast, keyboard, reduced motion — standards-backed.",
    domains: [
      "w3.org",
      "webaim.org",
      "a11yproject.com",
      "developer.mozilla.org",
      "designsystem.dk",
    ],
    whenToUse: [
      "Accessibility, contrast, keyboard, reduced motion, public-sector quality",
    ],
    bestFor: ["contrast", "focus behavior", "reduced motion", "semantic a11y"],
  },
  ecommerce: {
    label: "Niche E-commerce Libraries",
    reason: "Storefront, PDP, cart, checkout references.",
    domains: [
      "baymard.com",
      "ecomm.design",
      "commercecream.com",
      "hashbuilds.com",
      "awwwards.com",
    ],
    whenToUse: ["Store / e-commerce related", "Product discovery, cart, checkout"],
    bestFor: ["product grids", "checkout", "commerce UX"],
  },
  dashboards: {
    label: "Dashboard & SaaS References",
    reason: "Data-dense surfaces, admin layouts, workspace patterns.",
    domains: ["saasframe.io", "refero.design", "mobbin.com", "muz.li", "figma.com"],
    whenToUse: [
      "Dashboard / admin / analytics / app workspace",
      "Panel density, navigation, widget layout",
    ],
    bestFor: ["analytics UI", "admin layouts", "workspace navigation"],
  },
  forms: {
    label: "Forms & Conversion Flows",
    reason: "Forms, auth, onboarding, checkout, validation.",
    domains: [
      "formdesignpatterns.com",
      "pageflows.com",
      "ui-patterns.com",
      "muz.li",
      "webaim.org",
    ],
    whenToUse: ["Forms, signup, login, onboarding, survey, checkout"],
    bestFor: ["auth flows", "onboarding", "validation patterns"],
  },
};

/** Extra reputable craft hosts not in a single bucket (still prefer over SEO junk). */
export const DESIGN_RESEARCH_EXTRA_HOSTS = [
  "dribbble.com",
  "behance.net",
  "css-tricks.com",
  "smashingmagazine.com",
  "developer.mozilla.org",
  "web.dev",
  "figma.com",
  "framer.com",
];

interface VenueHint { host: string; primary: boolean; kinds: string[]; terms: string[] }
let cachedVenues: VenueHint[] | undefined;

/** Reuse the bundled Design DNA metadata. A match suggests a host, never a
 * permission, a network request or an observation of that venue. */
function venueHints(): VenueHint[] {
  if (cachedVenues) return cachedVenues;
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const roots = [
    process.env.CLASP_DESIGN_DNA_TOOLS,
    resources && path.join(resources, "design-dna"),
    path.resolve(__dirname, "../../../scripts/design-dna"),
  ];
  for (const root of roots) {
    if (!root) continue;
    try {
      const { venues } = JSON.parse(fs.readFileSync(path.join(root, "venues.json"), "utf8"));
      if (!Array.isArray(venues)) continue;
      const hints: VenueHint[] = [];
      for (const item of venues) {
        if (!Array.isArray(item?.kinds) || !Array.isArray(item?.best_for) || !Array.isArray(item?.listings)) continue;
        const hosts = new Set<string>();
        for (const listing of item.listings) {
          if (typeof listing !== "string" || !/^https:\/\//i.test(listing)) continue;
          const host = normalizeResearchHost(listing);
          if (host && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) hosts.add(host);
        }
        const primary = hosts.values().next().value;
        for (const host of hosts) hints.push({ host, primary: host === primary, kinds: item.kinds,
          terms: item.best_for.filter((t: unknown) => typeof t === "string") });
      }
      if (hints.length) return cachedVenues = hints;
    } catch { /* Older or minimal builds still have the in-code curated catalog. */ }
  }
  return cachedVenues = [];
}

const venueKinds: Partial<Record<DesignResearchCategory, string[]>> = {
  gallery: ["website"], patterns: ["app"], dashboards: ["app"], forms: ["app"],
  typography: ["typeface"], motion: ["motion", "technique"], ecommerce: ["website", "app"],
  "design-systems": ["brand"], accessibility: ["technique"],
};

function normalizedTerms(value: string): string {
  return " " + value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
}

function domainsFor(category: DesignResearchCategory, brief: string): string[] {
  const defaults = DESIGN_RESEARCH_CATALOG[category]?.domains || [];
  if (!brief) return defaults;
  const text = normalizedTerms(brief);
  const kinds = category === "patterns" && /\b(?:portfolio|landing page|website|homepage)\b/.test(text)
    ? ["website", "app"] : venueKinds[category] || [];
  const related = venueHints().flatMap(venue => {
    if (!venue.kinds.some(kind => kinds.includes(kind))) return [];
    const matches = venue.terms.filter(term => text.includes(normalizedTerms(term))).length;
    // A named venue outranks an incidental keyword overlap.
    const named = text.includes(normalizedTerms(venue.host.split(".")[0]));
    if (!venue.primary && !named) return [];
    return matches || named ? [{ host: venue.host, score: matches + (named ? 20 : 0) }] : [];
  }).sort((a, b) => b.score - a.score);
  return [...new Set([...related.map(item => item.host), ...defaults])];
}

/** Interleave categories so that a full gallery bucket cannot consume the
 * entire prompt budget before product, motion or accessibility sources. */
export function getDesignResearchDomains(
  categories: DesignResearchCategory[],
  limit = 8,
  brief = "",
): string[] {
  const buckets = [...new Set(categories)].map(category => domainsFor(category, brief));
  const selected = new Set<string>();
  while (selected.size < limit) {
    const before = selected.size;
    for (const bucket of buckets) {
      const next = bucket.find(host => !selected.has(host));
      if (next) selected.add(next);
      if (selected.size >= limit) break;
    }
    if (before === selected.size) break;
  }
  return [...selected];
}

export function getDesignResearchRoutes(
  categories: DesignResearchCategory[],
  brief = "",
): DesignResearchRoute[] {
  return categories
    .map((category) => {
      const bucket = DESIGN_RESEARCH_CATALOG[category];
      if (!bucket) return null;
      return {
        category,
        label: bucket.label,
        reason: bucket.reason,
        domains: [...domainsFor(category, brief)],
        whenToUse: [...bucket.whenToUse],
        bestFor: [...bucket.bestFor],
      };
    })
    .filter((d): d is DesignResearchRoute => !!d);
}

export function normalizeResearchHost(value: string): string | null {
  const input = String(value || "").trim();
  if (!input) return null;
  try {
    const candidate = /^https?:\/\//i.test(input) ? input : `https://${input}`;
    return new URL(candidate).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return (
      input
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .split("/")[0]
        .trim() || null
    );
  }
}

export function matchDesignResearchDomain(
  value: string,
  approvedDomains: string[],
): string | null {
  const host = normalizeResearchHost(value);
  if (!host) return null;
  for (const approved of approvedDomains) {
    const normalized = normalizeResearchHost(approved);
    if (!normalized) continue;
    if (host === normalized || host.endsWith(`.${normalized}`)) {
      return normalized;
    }
  }
  return null;
}

/** All curated + extra design hosts (for scoring). */
export function allCuratedDesignHosts(): string[] {
  const cats = Object.keys(DESIGN_RESEARCH_CATALOG) as DesignResearchCategory[];
  return [
    ...new Set([
      ...cats.flatMap((c) => DESIGN_RESEARCH_CATALOG[c].domains),
      ...DESIGN_RESEARCH_EXTRA_HOSTS,
      ...venueHints().map(venue => venue.host),
    ]),
  ];
}

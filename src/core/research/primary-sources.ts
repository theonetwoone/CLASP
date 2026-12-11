/**
 * High-quality primary sources by research lane.
 * Catalog-first: look here before open-web SERP noise; expand outside when
 * catalog hits are empty or unrelated to the ask.
 */

export type PrimaryResearchLane =
  | "web-platform"
  | "charts-data-viz"
  | "geo-marine-weather"
  | "apis-http"
  | "frontend-patterns"
  | "design-look"
  | "motion-interaction"
  | "accessibility"
  | "typography-color";

export interface PrimarySourceBucket {
  label: string;
  reason: string;
  domains: string[];
  /** Concrete URLs worth deep-reading when SERP is thin. */
  seedUrls: string[];
  whenToUse: string[];
  bestFor: string[];
}

export const PRIMARY_RESEARCH_CATALOG: Record<
  PrimaryResearchLane,
  PrimarySourceBucket
> = {
  "web-platform": {
    label: "Web platform & CSS",
    reason: "Authoritative HTML/CSS/JS behavior — not blog listicles.",
    domains: [
      "developer.mozilla.org",
      "web.dev",
      "w3.org",
      "html.spec.whatwg.org",
      "css-tricks.com",
    ],
    seedUrls: [
      "https://developer.mozilla.org/en-US/docs/Web",
      "https://web.dev/learn/",
    ],
    whenToUse: ["browser APIs", "CSS layout", "semantics", "performance"],
    bestFor: ["correctness", "platform truth"],
  },
  "charts-data-viz": {
    label: "Charts & data visualization",
    reason: "Primary viz docs and technique refs for charts/series.",
    domains: [
      "d3js.org",
      "observablehq.com",
      "www.chartjs.org",
      "apexcharts.com",
      "plotly.com",
      "datavizcatalogue.com",
    ],
    seedUrls: [
      "https://d3js.org/",
      "https://www.chartjs.org/docs/latest/",
      "https://datavizcatalogue.com/",
    ],
    whenToUse: ["charts", "graphs", "series", "plot", "tide strip", "sparkline"],
    bestFor: ["chart craft", "encoding", "interaction"],
  },
  "geo-marine-weather": {
    label: "Geo / marine / weather data",
    reason: "Official marine, tide, and weather data sources.",
    domains: [
      "open-meteo.com",
      "api.open-meteo.com",
      "worldtides.info",
      "tidesandcurrents.noaa.gov",
      "oceanservice.noaa.gov",
      "www.spc.noaa.gov",
      "marine.copernicus.eu",
      "openweathermap.org",
    ],
    seedUrls: [
      "https://open-meteo.com/en/docs/marine-weather-api",
      "https://tidesandcurrents.noaa.gov/",
      "https://www.worldtides.info/apidocs",
    ],
    whenToUse: ["tide", "tidal", "marine", "weather", "forecast", "currents"],
    bestFor: ["live data", "hydrography", "API truth"],
  },
  "apis-http": {
    label: "HTTP / API design",
    reason: "Specs and primary API docs before random tutorials.",
    domains: [
      "developer.mozilla.org",
      "swagger.io",
      "openapi.tools",
      "jsonapi.org",
      "restfulapi.net",
    ],
    seedUrls: [
      "https://developer.mozilla.org/en-US/docs/Web/HTTP",
      "https://swagger.io/specification/",
    ],
    whenToUse: ["REST", "HTTP", "OpenAPI", "fetch", "endpoints"],
    bestFor: ["API contracts", "status codes", "auth patterns"],
  },
  "frontend-patterns": {
    label: "UI patterns (not award galleries)",
    reason: "Flows and components — prefer over mood-board galleries for product UI.",
    domains: [
      "mobbin.com",
      "pageflows.com",
      "ui-patterns.com",
      "refero.design",
      "lawsofux.com",
      "baymard.com",
    ],
    seedUrls: [
      "https://lawsofux.com/",
      "https://ui-patterns.com/",
    ],
    whenToUse: ["nav", "forms", "onboarding", "product UI", "components"],
    bestFor: ["interaction patterns", "page types"],
  },
  "design-look": {
    label: "Look / award galleries",
    reason: "Only when the ask is style/look/inspiration — not every open UI.",
    domains: [
      "godly.website",
      "bestwebsite.gallery",
      "siteinspire.com",
      "land-book.com",
      "onepagelove.com",
      "awwwards.com",
    ],
    seedUrls: [
      "https://godly.website/",
      "https://www.siteinspire.com/",
    ],
    whenToUse: ["look", "inspiration", "award", "showcase mood"],
    bestFor: ["art direction", "hero mood"],
  },
  "motion-interaction": {
    label: "Motion & interaction",
    reason: "How motion works — demos and platform guidance.",
    domains: ["tympanus.net", "gsap.com", "web.dev", "lottiefiles.com"],
    seedUrls: [
      "https://web.dev/articles/animations",
      "https://tympanus.net/codrops/",
    ],
    whenToUse: ["animation", "motion", "scroll", "microinteraction"],
    bestFor: ["timing", "easing", "scroll craft"],
  },
  accessibility: {
    label: "Accessibility",
    reason: "Standards-backed a11y — not SEO listicles.",
    domains: [
      "w3.org",
      "webaim.org",
      "a11yproject.com",
      "developer.mozilla.org",
    ],
    seedUrls: [
      "https://www.w3.org/WAI/WCAG21/quickref/",
      "https://webaim.org/resources/contrastchecker/",
    ],
    whenToUse: ["a11y", "contrast", "keyboard", "WCAG"],
    bestFor: ["contrast", "focus", "semantics"],
  },
  "typography-color": {
    label: "Type & color systems",
    reason: "Concrete type/color systems for craft.",
    domains: [
      "typewolf.com",
      "fontsinuse.com",
      "fonts.google.com",
      "radix-ui.com",
      "m3.material.io",
    ],
    seedUrls: [
      "https://www.typewolf.com/",
      "https://www.fontsinuse.com/",
    ],
    whenToUse: ["typography", "font", "palette", "color system"],
    bestFor: ["pairings", "scales"],
  },
};

export function getPrimaryDomains(
  lanes: PrimaryResearchLane[],
  limit = 10,
): string[] {
  const ordered = lanes.flatMap((l) => PRIMARY_RESEARCH_CATALOG[l]?.domains || []);
  return [...new Set(ordered)].slice(0, limit);
}

export function getPrimarySeedUrls(
  lanes: PrimaryResearchLane[],
  limit = 6,
): string[] {
  const ordered = lanes.flatMap((l) => PRIMARY_RESEARCH_CATALOG[l]?.seedUrls || []);
  return [...new Set(ordered)].slice(0, limit);
}

export function getPrimaryRoutes(lanes: PrimaryResearchLane[]): Array<{
  lane: PrimaryResearchLane;
  label: string;
  reason: string;
  domains: string[];
  seedUrls: string[];
}> {
  return lanes
    .map((lane) => {
      const b = PRIMARY_RESEARCH_CATALOG[lane];
      if (!b) return null;
      return {
        lane,
        label: b.label,
        reason: b.reason,
        domains: [...b.domains],
        seedUrls: [...b.seedUrls],
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
}

export function normalizePrimaryHost(value: string): string | null {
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

export function matchPrimaryDomain(
  value: string,
  approvedDomains: string[],
): string | null {
  const host = normalizePrimaryHost(value);
  if (!host) return null;
  for (const approved of approvedDomains) {
    const normalized = normalizePrimaryHost(approved);
    if (!normalized) continue;
    if (host === normalized || host.endsWith(`.${normalized}`)) {
      return normalized;
    }
  }
  return null;
}

export function allPrimaryCatalogHosts(): string[] {
  const lanes = Object.keys(PRIMARY_RESEARCH_CATALOG) as PrimaryResearchLane[];
  return [...new Set(lanes.flatMap((l) => PRIMARY_RESEARCH_CATALOG[l].domains))];
}

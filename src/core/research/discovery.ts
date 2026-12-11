/**
 * DISCOVERY SURFACES — a page that lists candidate sites is not evidence about any design.
 *
 * WHY THIS EXISTS. MEASURED (`run_mukzppg6_9pfm66`, 2026-09-28, the NORDFIX redesign ask): the run
 * called `web_search "awwwards site of the day creative developer portfolio …"`, got ten hits whose
 * FIRST hit was the gallery index `https://www.awwwards.com/websites/developer/`, and settled there.
 * The gallery index is a wall of preview cards; the run's own evidence holds its listing text and one
 * unrelated listicle, and NO candidate site was ever opened. The owner's report: *"just looked at
 * instead of finding the best candidates and really looking into matching the requested design to
 * research more in depth the design language from the inspiration"*.
 *
 * The prompt already asked for the right thing — `design-research-brain.ts` says "open the best 2–4
 * of them with browse_page in the FULL browser … and if a later hit fits better, say so and replace
 * the weaker candidate" — and the model did not comply, because nothing downstream could tell a
 * listing from a source. This module makes that distinction MECHANICAL:
 *
 *   · `listing`   — an index/aggregator/listicle that points at other sites (gallery category page,
 *                   "18 interactive portfolio examples", a directory). Its own previews and blurbs
 *                   are DISCOVERY, never an observation of a design.
 *   · `reference` — a page about ONE thing: a candidate site's own page, or a gallery's single-site
 *                   case page. This is what design language may be quoted from.
 *   · `unknown`   — neither shape (thin page, few links, little prose): never treated as either.
 *
 * The classification is structural — link hygiene, link count, prose volume, URL shape — so it holds
 * for any theme, language or domain. It never scores relevance: which candidates matter stays the
 * model's judgment, and extraction never invents a URL.
 */

import {
  GALLERY_SOURCES,
  LISTING_PATH_RE,
  SINGLE_SITE_PATH_RE,
  externalSiteLinks,
  hostFamily,
  isNonSiteHost,
  type GalleryCandidate,
} from "./gallery-candidates";

export type ResearchSourceKind = "listing" | "reference" | "unknown";

export interface ResearchPageLink {
  href?: string;
  label?: string;
  sameOrigin?: boolean;
}

export interface ResearchSourceClassification {
  kind: ResearchSourceKind;
  /** One mechanical line naming the measurement, for the tool result and the run ledger. */
  reason: string;
  /** Candidate site URLs this page points at — only ever populated for a listing. */
  candidates: GalleryCandidate[];
  /** The measured gallery id when this host is one of `GALLERY_SOURCES`. */
  galleryId?: string;
  /**
   * A TWO-HOP listing: the page points at its OWN detail pages rather than straight out.
   *
   * MEASURED (2026-10-07): `godly.website/portfolio` redirects to `recent.design` — 44 anchors and
   * **0 external hosts**. The candidate link lives one level deeper, on the detail page. Without
   * this the notice told the model to "search for specific sites", sending it away from the answer
   * that was already on the page it was holding.
   */
  detailLinks?: ResearchPageLink[];
  /**
   * NOTHING TO FOLLOW: the page named no external candidate and no detail entry.
   *
   * MEASURED (2026-10-07): mobbin (295 `<img>`, 3 external hosts), 60fps (110), fontsinuse (178),
   * reelfolio (72) — image-led venues; and thefwa (200 OK but **0 anchors**), refero (4 KB shell),
   * land-book 403, codrops 403, siteinspire 429 — JS-only or bot-blocked venues. In both cases a
   * link crawl is the wrong instrument: the route is a screenshot read with `image-dna`, or a
   * hand-open. Saying so beats telling the model to go searching somewhere else.
   */
  nothingToFollow?: boolean;
}

/** How many distinct external site hosts make a page an index rather than an article. */
export const LISTING_MIN_EXTERNAL_SITES = 8;
/** …and the prose ceiling that separates "wall of cards" from "written page with links in it". */
export const LISTING_MAX_PROSE_CHARS = 1_500;
/** A "best of / examples" round-up is a listing from fewer links onward. */
export const LISTICLE_MIN_EXTERNAL_SITES = 5;
export const LISTICLE_MAX_PROSE_PER_LINK = 200;
export const LISTICLE_TITLE_RE =
  /\b(best|top\s*\d*|examples?|inspiration|ideas|round-?up|collection|showcase|gallery|directory|list\s+of)\b/i;

const GALLERY_BY_HOST = new Map<string, string>(
  GALLERY_SOURCES.flatMap((source) => {
    try {
      const host = new URL(source.url).hostname.replace(/^www\./i, "").toLowerCase();
      return [[host, source.id] as [string, string]];
    } catch {
      return [];
    }
  }),
);

/**
 * Galleries recognised for CLASSIFICATION only — they are not fetched as front-page sources.
 *
 * MEASURED (`run_muy78nkb_9i2fw6`, 2026-10-07): a redesign run spent its whole research step inside
 * galleries — 73 URL mentions across awwwards 21, bestwebsite.gallery 17, benhowdle.im 16,
 * siteinspire 13, godly.website 3 — and never opened a single candidate design. Only awwwards was in
 * `GALLERY_SOURCES`, so the other four classified as `reference`; that made `referenceReads` non-empty
 * and the listing-only refusal in delivery-gate.ts could not fire even once it became reachable.
 *
 * A gallery is a gallery by nature, not by whether this harness can fetch it, so membership here is a
 * domain fact. Keeping it separate from `GALLERY_SOURCES` means the finder does not start trying to
 * fetch sites that are JS-only, bot-blocked or account-gated.
 */
const CLASSIFICATION_ONLY_GALLERY_HOSTS: ReadonlyArray<readonly [string, string]> = [
  // Seen in the run above.
  ["siteinspire.com", "siteinspire"],
  ["godly.website", "godly"],
  ["recent.design", "recent-design"],
  ["bestwebsite.gallery", "bestwebsite-gallery"],
  ["benhowdle.im", "benhowdle-gallery"],
  // Curated/award/directory venues from the candidate-discovery catalog, all of which list other
  // people's sites rather than being a design in their own right.
  ["land-book.com", "land-book"],
  ["refero.design", "refero"],
  ["mobbin.com", "mobbin"],
  ["60fps.design", "60fps"],
  ["inspora.design", "inspora"],
  ["reelfolio.io", "reelfolio"],
  ["cssdesignawards.com", "cssdesignawards"],
  ["thefwa.com", "thefwa"],
  ["darkmodedesign.com", "darkmodedesign"],
  ["footer.design", "footer-design"],
  ["brutalistwebsites.com", "brutalist-websites"],
  ["brandguidelines.net", "brandguidelines"],
];

const CLASSIFICATION_ONLY_BY_HOST = new Map<string, string>(CLASSIFICATION_ONLY_GALLERY_HOSTS);

/** Which measured gallery this URL belongs to, if any (domain family, so subdomains count). */
export function galleryIdForUrl(url: string): string | undefined {
  let host = "";
  try {
    host = new URL(String(url || "")).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return undefined;
  }
  if (!host) return undefined;
  const family = hostFamily(host);
  const direct = GALLERY_BY_HOST.get(host) ?? CLASSIFICATION_ONLY_BY_HOST.get(host);
  if (direct) return direct;
  for (const [knownHost, id] of GALLERY_BY_HOST) {
    if (hostFamily(knownHost) === family) return id;
  }
  for (const [knownHost, id] of CLASSIFICATION_ONLY_BY_HOST) {
    if (hostFamily(knownHost) === family) return id;
  }
  return undefined;
}

function proseChars(text: string): number {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

/**
 * Classify one ALREADY-READ page. `links` is the page's own anchor list (browse_page supplies it as
 * its observed `actions` with `sameOrigin`), so nothing here needs another fetch.
 */
/**
 * Path shapes a two-hop gallery uses for one entry: `/sites/<slug>`, `/i/<slug>`, `/work/<slug>`.
 * Deliberately shape-based, so it holds for any gallery. Grounded in what the model itself tried
 * (MEASURED `run_muy8ozaq_rim23q`: `grep="awwwards.com/sites/"` and `grep="recent.design/i/"`).
 */
const DETAIL_PATH_RE =
  /\/(?:sites?|i|item|items|p|post|posts|work|works|project|projects|case|cases|case-studies|design|designs|app|apps|shot|shots|inspiration|example|examples)\/[^/]+/i;

/**
 * The page's own detail links, when it points at itself rather than outward.
 *
 * A two-hop gallery (godly, inspora, recent.design) names no external host on its index: every link
 * is to its own entry page, and the candidate lives one level deeper. Returning those lets the
 * notice tell the model where to go instead of telling it to leave.
 */
export function internalDetailLinks(
  links: ResearchPageLink[],
  pageUrl: string,
  limit = 8,
): ResearchPageLink[] {
  let origin = "";
  let pagePath = "";
  try {
    const parsed = new URL(String(pageUrl || ""));
    origin = parsed.origin;
    pagePath = parsed.pathname;
  } catch {
    return [];
  }
  if (!origin) return [];
  const out: ResearchPageLink[] = [];
  const seen = new Set<string>();
  for (const link of links || []) {
    const href = String(link?.href || "");
    if (!href) continue;
    let abs: URL;
    try {
      abs = new URL(href, pageUrl);
    } catch {
      continue;
    }
    if (abs.origin !== origin) continue;
    if (abs.pathname === pagePath) continue;
    if (!DETAIL_PATH_RE.test(abs.pathname)) continue;
    // Two segments or more: `/sites/x` is an entry, `/about` is chrome.
    if (abs.pathname.split("/").filter(Boolean).length < 2) continue;
    if (seen.has(abs.pathname)) continue;
    seen.add(abs.pathname);
    out.push({ href: abs.href, label: String(link?.label || "").slice(0, 80), sameOrigin: true });
    if (out.length >= limit) break;
  }
  return out;
}

export function classifyResearchSource(input: {
  url: string;
  title?: string;
  text?: string;
  links?: ResearchPageLink[];
}): ResearchSourceClassification {
  let pathname = "";
  try {
    pathname = new URL(String(input.url || "")).pathname;
  } catch {
    pathname = "";
  }
  const galleryId = galleryIdForUrl(input.url);
  const candidates = externalSiteLinks(input.links || [], input.url, 12);
  const detailLinks = internalDetailLinks(input.links || [], input.url);
  const nothingToFollow = candidates.length === 0 && detailLinks.length === 0;
  const prose = proseChars(input.text || "");
  const title = String(input.title || "");

  if (galleryId) {
    // A gallery's single-site case page is about ONE site; its index paths are the listing.
    if (SINGLE_SITE_PATH_RE.test(pathname) && !/\/websites\//i.test(pathname)) {
      return {
        kind: "reference",
        reason: `${galleryId}: single-site case page (${pathname})`,
        candidates: [],
        galleryId,
      };
    }
    return {
      kind: "listing",
      reason:
        `${galleryId}: gallery index/collection (${pathname || "/"}) — lists ${candidates.length} site(s)` +
        (detailLinks.length ? `, ${detailLinks.length} of its own entry page(s)` : ""),
      candidates,
      galleryId,
      detailLinks,
      nothingToFollow,
    };
  }

  if (LISTING_PATH_RE.test(pathname) && candidates.length >= LISTICLE_MIN_EXTERNAL_SITES) {
    return {
      kind: "listing",
      reason: `index path (${pathname}) pointing at ${candidates.length} external site(s)`,
      candidates,
    };
  }
  if (candidates.length >= LISTING_MIN_EXTERNAL_SITES && prose <= LISTING_MAX_PROSE_CHARS) {
    return {
      kind: "listing",
      reason:
        `${candidates.length} external site links with only ${prose} chars of prose — ` +
        "an index, not an article about one thing",
      candidates,
    };
  }
  if (
    candidates.length >= LISTICLE_MIN_EXTERNAL_SITES &&
    LISTICLE_TITLE_RE.test(title) &&
    prose / Math.max(1, candidates.length) <= LISTICLE_MAX_PROSE_PER_LINK
  ) {
    return {
      kind: "listing",
      reason:
        `round-up title (${JSON.stringify(title.slice(0, 60))}) over ${candidates.length} external sites ` +
        `with ${Math.round(prose / candidates.length)} chars of prose each`,
      candidates,
    };
  }
  if (prose >= LISTING_MAX_PROSE_CHARS) {
    return {
      kind: "reference",
      reason: `${prose} chars of prose and ${candidates.length} external site link(s) — a page about its own subject`,
      candidates: [],
    };
  }
  return {
    kind: "unknown",
    reason: `${prose} chars of prose, ${candidates.length} external site link(s) — neither an index nor a full page`,
    candidates: [],
  };
}

/**
 * The same distinction for a SERP hit, where only the URL, title and snippet are known (no fetch).
 * Deliberately conservative: it can only ever mark a hit as a LISTING (a discovery surface), never
 * as a reference, because a snippet is not a page.
 */
export function classifySearchHit(hit: {
  url: string;
  title?: string;
  snippet?: string;
}): ResearchSourceClassification {
  const galleryId = galleryIdForUrl(hit.url);
  let pathname = "";
  try {
    pathname = new URL(String(hit.url || "")).pathname;
  } catch {
    pathname = "";
  }
  if (galleryId) {
    if (SINGLE_SITE_PATH_RE.test(pathname) && !/\/websites\//i.test(pathname)) {
      return {
        kind: "reference",
        reason: `${galleryId}: single-site case page`,
        candidates: [],
        galleryId,
      };
    }
    return {
      kind: "listing",
      reason: `${galleryId}: gallery index — mine it for candidate sites, do not quote it`,
      candidates: [],
      galleryId,
    };
  }
  if (LISTING_PATH_RE.test(pathname) && LISTICLE_TITLE_RE.test(String(hit.title || ""))) {
    return {
      kind: "listing",
      reason: `index path (${pathname}) under a round-up title — a discovery surface`,
      candidates: [],
    };
  }
  if (LISTICLE_TITLE_RE.test(String(hit.title || "")) && /\b(\d+\s|best|top)\b/i.test(String(hit.title || ""))) {
    return {
      kind: "listing",
      reason: `round-up title — a discovery surface, not a source about one site`,
      candidates: [],
    };
  }
  return { kind: "unknown", reason: "SERP hit: shape unknown until read", candidates: [] };
}

/** `[listing]` / `[single-site page]` label for a hit line, or "" when the shape is unknown. */
export function researchKindLabel(classification: ResearchSourceClassification): string {
  if (classification.kind === "listing") return " [LISTING — discovery, not evidence]";
  if (classification.kind === "reference") return " [single-site page]";
  return "";
}

export interface DiscoverySurfaceInput {
  url: string;
  classification: ResearchSourceClassification;
  /** The ask this page was read for, when the caller knows it (echoed, never matched on). */
  question?: string;
}

/**
 * The block served to the model the moment a listing is read. It states what the page IS, what it is
 * not, the candidates it points at, and the depth bar for the next reads — at the exact turn the
 * temptation to treat the wall of previews as research exists.
 */
export function discoverySurfaceNotice(input: DiscoverySurfaceInput): string {
  const { classification } = input;
  const candidates = classification.candidates.slice(0, 10);
  const ranked = candidates
    .map((candidate, index) => `${index + 1}. ${candidate.title} — ${candidate.url}`)
    .join("\n");
  return [
    "## DISCOVERY SURFACE — NOT EVIDENCE",
    `${input.url} is an index: ${classification.reason}.`,
    "Its preview images, blurbs and rankings are discovery only. Nothing about a design — type, scale, " +
      "palette, grid, motion, interaction — can be observed here, and quoting this page as a reference " +
      "is refused at finish.",
    ...(candidates.length
      ? [
          `Candidates this page points at (${candidates.length}):`,
          ranked,
          "BEFORE any design decision: open 2–4 of the candidates that best fit this ask (browse_page " +
            "mode=both when the behaviour is the point) and for EACH one state — what it does that is " +
            "worth stealing as a principle; its type scale; its palette/contrast; its layout/grid; how " +
            "motion behaves (what triggers it, how long it takes); and one verbatim quote from that " +
            "page. A candidate you did not open is not a finding.",
          "If a candidate turns out to be wrong for this ask, say so and replace it with a better one " +
            "from the list instead of keeping the first picks.",
        ]
      : classification.detailLinks && classification.detailLinks.length
        ? [
            "This gallery names no site directly — it is a TWO-HOP index: its candidates live on its own " +
              "entry pages, one level deeper.",
            `Entry pages this page points at (${classification.detailLinks.length}):`,
            classification.detailLinks
              .map((link, index) => `${index + 1}. ${link.label || link.href} — ${link.href}`)
              .join("\n"),
            "Open 2–4 of those entry pages with browse_page. EACH one carries the outbound link to the " +
              "actual site; open that too, and only then report type scale, palette/contrast, layout/grid, " +
              "motion behaviour and one verbatim quote. Stopping at the entry page is the same failure as " +
              "stopping at the index — a preview is not an observation.",
          ]
        : [
            "This page has NOTHING TO FOLLOW: it names no external candidate and no entry page of its own. " +
              "It is either image-led or rendered client-side, and neither a link crawl nor a plain fetch " +
              "can read it.",
            "Two honest routes. (1) Take it visually: `browse_page mode=shot`, then read the shot with " +
              "`image-dna.cjs <shot.png>` — it measures palette by role, margins/columns/gutters, section " +
              "rhythm, line ladder and contrast, and writes an annotated overlay to check the boxes against. " +
              "(2) Hand-open the venue in a browser and copy the candidates out. If neither is available, " +
              "say the venue could not be read — never treat the page's silence as a finding.",
          ]),
  ].join("\n");
}

/** True when a URL is a platform/social/CDN host rather than a live site (never a candidate). */
export function isPlatformHost(url: string): boolean {
  try {
    return isNonSiteHost(new URL(String(url || "")).hostname);
  } catch {
    return true;
  }
}
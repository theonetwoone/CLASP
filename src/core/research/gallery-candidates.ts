// Convert a gallery listing into candidate pages that can be examined directly.
export interface GalleryCandidate {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface GallerySource {
  id: string;
  label: string;
  url: string;
}

/** Front pages measured to return specific live sites without a search engine. */
export const GALLERY_SOURCES: GallerySource[] = [
  { id: "awwwards-sotd", label: "Awwwards — Sites of the Day", url: "https://www.awwwards.com/websites/sites_of_the_day/" },
  { id: "awwwards-portfolio", label: "Awwwards — Portfolio collection", url: "https://www.awwwards.com/websites/portfolio/" },
  { id: "httpster", label: "Httpster", url: "https://httpster.net/" },
  { id: "minimal-gallery", label: "Minimal Gallery", url: "https://minimal.gallery/" },
  { id: "onepagelove", label: "One Page Love", url: "https://onepagelove.com/" },
];

/** Hosts that appear on gallery pages but are never the design reference being pointed at. */
const NON_SITE_HOSTS =
  /^(?:www\.)?(?:google|googleusercontent|gstatic|apple|adobe|microsoft|facebook|fb\.com|instagram|twitter|x|pinterest|youtube|youtu|linkedin|tiktok|discord|reddit|medium|substack|bsky\.app|threads|whatsapp|telegram|github|gitlab|npmjs|vercel|vercel\.link|netlify|cloudflare|sentry|shopify|typekit|fonts|fontawesome|unsplash|pexels|shutterstock|creativecommons|w3\.org|schema\.org|amazon|awin1|shareasale|impact|partner|go\.microsoft|bing|duckduckgo|mozilla|wikipedia)\b/i;

/** True when a host can never BE the reference (platform, social, CDN, shop, ad network). */
export function isNonSiteHost(host: string): boolean {
  return NON_SITE_HOSTS.test(String(host || "").replace(/^www\./i, "").toLowerCase());
}

/** An asset URL (css/js/font/image/media/feed) is never a candidate site. */
export function isAssetHref(href: string): boolean {
  return /\.(css|js|mjs|png|jpe?g|svg|webp|avif|gif|ico|woff2?|ttf|mp4|webm|pdf|xml|rss)(\?|#|$)/i.test(
    String(href || ""),
  );
}

/**
 * HOW FAR PAST AN OPENING `<a …>` THE ANCHOR'S OWN LABEL MAY BE READ.
 *
 * MEASURED, and the reason this constant exists at all (2026-10-04, this machine, live pages):
 * Awwwards' "visit site" control — the ONLY external link on a Sites-of-the-Day or Portfolio card —
 * is an anchor whose body is an inline SVG icon:
 *
 *   <a
 *       class="figure-rollover__bt"
 *       href="https://edolus.com/"
 *       target="_blank"
 *       rel="noopener nofollow"
 *       data-controller="visit-count" …>
 *       <svg width="14" height="14" viewBox="0 0 14 14">…</svg>
 *   </a>
 *
 * The closing `</a>` sits **652 characters** past the href. The extractor used to read the whole
 * anchor with `(<a … href="…">([\s\S]{0,240}?)<\/a>)`, so that anchor never matched, the 43 links that
 * did match were all platform/social hosts (facebook, instagram, tiktok, youtube) and were correctly
 * rejected, and `fetchGalleryCandidates` reported `awwwards-sotd: no external site links on the page`
 * — for a 610 964-byte page holding 32 real candidate sites. Both Awwwards sources, which are the
 * first two the retry chain ever tries, returned ZERO while Httpster returned twelve.
 *
 * So the label window is generous, and a label that cannot be read inside it is not guessed: the
 * anchor still yields its href, titled by its host. The href is the candidate; the title is a label.
 */
const ANCHOR_LABEL_WINDOW = 2_400;

// Track explicit card boundaries. Do not rank paid placements as editorial picks.
const GALLERY_TAG_RE = /<(a|\/?article)(?=[\s>])/gi;
function promoted(attrs: string): boolean {
  const fields = /(?:^|\s)(rel|class|data-e)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of attrs.matchAll(fields)) {
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (match[1].toLowerCase() === "rel" ? /(?:^|\s)sponsored(?:\s|$)/i.test(value) :
        /(?:^|\s|--|__)(?:sponsored|advertisement|click_affiliate)(?:$|\s|--|__)/i.test(value)) return true;
  }
  return false;
}

/**
 * `href` in any of the three spellings an HTML attribute may take (double, single, unquoted).
 * The double-quoted form is what every measured SERP/gallery uses; the others cost nothing and a
 * page that switches to them must not go silently blind the way the 240-char cap made it blind.
 */
const HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * WHERE AN OPENING `<a …>` REALLY ENDS — and it is not the first `>` after it.
 *
 * MEASURED on the same live Awwwards markup as the window above: the "visit site" anchor carries
 *
 *   data-action="click->visit-count#count"
 *
 * so a `[^>]*` attribute reader stops INSIDE the tag at the `>` of `->`, and everything it then reads
 * as the anchor's label is really the rest of its own attributes. The candidate URL survived (the href
 * precedes that attribute) and every title came out as `visit-count#count" >` — a label the page never
 * wrote, on a candidate that was fine. Quote-aware scanning is the whole fix: a `>` inside quotes ends
 * nothing.
 */
function anchorTagBounds(text: string, openIndex: number): { attrs: string; end: number } {
  let quote = "";
  for (let index = openIndex + 2; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return { attrs: text.slice(openIndex + 2, index), end: index + 1 };
  }
  return { attrs: text.slice(openIndex + 2), end: text.length };
}

/** The href inside an opening tag's attribute text, or "" when it has none. */
function hrefInTagAttributes(attributes: string): string {
  const match = HREF_ATTR_RE.exec(String(attributes || ""));
  if (!match) return "";
  return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

/** `host.tld` — the domain family, so `conference.awwwards.com` is still Awwwards. */
export function hostFamily(host: string): string {
  return String(host || "").replace(/^www\./i, "").toLowerCase().split(".").slice(-2).join(".");
}

/** Directory/index paths a gallery or a "best of" list lives under. */
export const LISTING_PATH_RE =
  /(?:^|\/)(?:websites|collections?|directory|inspiration|showcase|gallery|galleries|awards|nominees|sites|browse|category|categories|portfolio|examples?|best|top|lists?)(?:\/|$)/i;

/** A page about ONE site on a gallery host (`/sites/<slug>`), not the gallery's index. */
export const SINGLE_SITE_PATH_RE = /\/(?:sites?|projects?|cases?)\/[^/]/i;

/**
 * Cloudflare-protected decorative links and mailto/relative hrefs are not candidates either.
 * A candidate must be an absolute http(s) URL on a host that is not the gallery itself.
 */
export function extractGalleryCandidates(
  html: string,
  source: GallerySource,
  limit = 12,
): GalleryCandidate[] {
  const out: GalleryCandidate[] = [];
  const seen = new Set<string>();
  let selfHost = "";
  let selfFamily = "";
  try {
    selfHost = new URL(source.url).hostname.replace(/^www\./i, "").toLowerCase();
    // The gallery's own domain family: `conference.awwwards.com` is still Awwwards, not a candidate.
    selfFamily = hostFamily(selfHost);
  } catch {
    selfHost = "";
    selfFamily = "";
  }
  /** Anchor text that says nothing about the site (a "Visit" button) is replaced by the host. */
  const genericTitle = /^(visit|view|see\s+site|see\s+it|live\s+site|check\s+it\s+out|explore|open|website|site|link|more|read\s+more|preview|details?)$/i;
  /**
   * `CLASP_REVERT_GALLERY_ANCHOR_WINDOW=1` restores the pre-fix reader — one whole-anchor regex with a
   * 240-character body bound — which is the arm the check drives to show Awwwards yielding nothing.
   */
  const legacy = process.env.CLASP_REVERT_GALLERY_ANCHOR_WINDOW === "1";
  const legacyRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]{0,240}?)<\/a>/gi;
  const text = String(html || "");
  const anchors: Array<{ href: string; body: string }> = [];
  if (legacy) {
    let match: RegExpExecArray | null;
    while ((match = legacyRe.exec(text)) !== null) anchors.push({ href: match[1], body: match[2] });
  } else {
    let match: RegExpExecArray | null;
    const cards: Array<{ paid: boolean; title?: string }> = [];
    GALLERY_TAG_RE.lastIndex = 0;
    while ((match = GALLERY_TAG_RE.exec(text)) !== null) {
      const bounds = anchorTagBounds(text, match.index);
      GALLERY_TAG_RE.lastIndex = bounds.end;
      const tag = match[1].toLowerCase();
      if (tag === "/article") { cards.pop(); continue; }
      const card = cards.at(-1);
      if (tag === "article") {
        cards.push({ paid: !!card?.paid || promoted(bounds.attrs) });
        continue;
      }
      if (card?.paid || promoted(bounds.attrs)) continue;
      const href = hrefInTagAttributes(bounds.attrs);
      if (!href) continue;
      const bodyStart = bounds.end;
      const closeAt = text.indexOf("</a>", bodyStart);
      /**
       * A label read only when the anchor's OWN closing tag is inside the window: a `</a>` further
       * away means the markup is not the shape this reader understands, and inventing a label from
       * whatever lies between would put words on a candidate that the page never gave it.
       */
      const body =
        closeAt !== -1 && closeAt - bodyStart <= ANCHOR_LABEL_WINDOW
          ? text.slice(bodyStart, closeAt)
          : "";
      // Some hubs place the project title on an internal detail link next
      // to an external "Visit". Only borrow a title inside its own card.
      if (card && /^\/(?!\/)/.test(href) && /\bclass\s*=\s*["'][^"']*\b[\w-]*(?:__|-)title\b/i.test(bounds.attrs)) {
        card.title = body;
      }
      const caption = body.replace(/<[^>]+>/g, " ").trim();
      anchors.push({ href, body: card?.title && (!caption || genericTitle.test(caption)) ? card.title : body });
    }
  }
  for (const anchor of anchors) {
    const rawHref = anchor.href;
    const href = rawHref.startsWith("//") ? `https:${rawHref}` : rawHref;
    if (!/^https?:\/\//i.test(href)) continue;
    if (isAssetHref(href)) continue;
    let parsed: URL;
    try {
      parsed = new URL(href);
    } catch {
      continue;
    }
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (!host || host === selfHost) continue;
    if (selfFamily && (host === selfFamily || host.endsWith(`.${selfFamily}`))) continue;
    if (isNonSiteHost(host)) continue;
    if (seen.has(host)) continue;
    const label = String(anchor.body)
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&#0?39;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/\s+/g, " ")
      .trim();
    const title = label && !genericTitle.test(label) && label.length >= 3 ? label.slice(0, 80) : host;
    seen.add(host);
    out.push({
      title,
      url: `https://${host}${parsed.pathname === "/" ? "" : parsed.pathname}`,
      snippet: `${source.label} — live site to open and study`,
      source: source.id,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export interface GalleryFetchResult {
  candidates: GalleryCandidate[];
  /** One line per source that failed, so a miss is never silent. */
  errors: string[];
  rawBytes: number;
}

/**
 * Fetch the gallery front pages and return their candidates. Sources are tried in order; a failure on
 * one never hides the others, and the caller receives the errors when nothing came back.
 */
export async function fetchGalleryCandidates(opts?: {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  limit?: number;
  sources?: GallerySource[];
  /** Rank within a hub before round robin. Keep the unranked feed order for direct readers. */
  orderWithinSource?: (items: GalleryCandidate[]) => GalleryCandidate[];
  userAgent?: string;
}): Promise<GalleryFetchResult> {
  const doFetch = opts?.fetchImpl ?? fetch;
  const limit = Math.max(1, Math.min(24, opts?.limit ?? 12));
  const sources = opts?.sources ?? GALLERY_SOURCES;
  const candidates: GalleryCandidate[] = [];
  const errors: string[] = [];
  let rawBytes = 0;
  const seenHosts = new Set<string>();

  // A fast or dense feed must not monopolize every candidate. Bound parallel
  // fetches and retain the curated order independently of response timing.
  const pools: GalleryCandidate[][] = sources.map(() => []);
  const read = async (source: GallerySource, index: number) => {
    if (opts?.signal?.aborted) return;
    try {
      const res = await doFetch(source.url, {
        method: "GET",
        redirect: "follow",
        signal: opts?.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(9000)]) : AbortSignal.timeout(9000),
        headers: {
          "user-agent": opts?.userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
        },
      });
      if (!res.ok) {
        errors.push(`${source.id}: HTTP ${res.status}`);
        await res.body?.cancel().catch(() => undefined);
        return;
      }
      const html = await res.text();
      rawBytes += Buffer.byteLength(html, "utf8");
      const found = extractGalleryCandidates(html, source, opts?.orderWithinSource ? 24 : limit);
      if (!found.length) {
        errors.push(`${source.id}: no external site links on the page`);
        return;
      }
      pools[index] = opts?.orderWithinSource?.(found) ?? found;
    } catch (err) {
      errors.push(`${source.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  for (let i=0; i<sources.length && !opts?.signal?.aborted; i+=3) {
    await Promise.all(sources.slice(i,i+3).map((source,j) => read(source,i+j)));
  }
  for (let rank=0; rank<limit && candidates.length<limit; rank++) {
    for (const pool of pools) {
        const candidate = pool[rank];
        if (!candidate) continue;
        const host = (() => {
          try {
            return new URL(candidate.url).hostname.replace(/^www\./i, "").toLowerCase();
          } catch {
            return "";
          }
        })();
        if (!host || seenHosts.has(host)) continue;
        seenHosts.add(host);
        candidates.push(candidate);
    }
  }

  return { candidates: candidates.slice(0, limit), errors, rawBytes };
}

/**
 * Candidates from a page ALREADY captured by the run (browse_page's own link list), using the
 * same hygiene as the gallery fetch: absolute http(s), not an asset, a different host than the
 * page, not the page's own domain family, and never a platform/social/CDN host. Extraction never
 * invents a URL — the page's own anchors are the only source.
 */
export function externalSiteLinks(
  links: Array<{ href?: string; label?: string; sameOrigin?: boolean }>,
  pageUrl: string,
  limit = 12,
): GalleryCandidate[] {
  const out: GalleryCandidate[] = [];
  const seen = new Set<string>();
  let selfHost = "";
  let selfFamily = "";
  try {
    selfHost = new URL(pageUrl).hostname.replace(/^www\./i, "").toLowerCase();
    selfFamily = hostFamily(selfHost);
  } catch {
    selfHost = "";
    selfFamily = "";
  }
  const genericTitle = /^(visit|view|see\s+site|see\s+it|live\s+site|check\s+it\s+out|explore|open|website|site|link|more|read\s+more|preview|details?)$/i;
  for (const link of links || []) {
    const href = String(link?.href || "").trim();
    if (!/^https?:\/\//i.test(href)) continue;
    if (isAssetHref(href)) continue;
    if (link?.sameOrigin === true) continue;
    let parsed: URL;
    try {
      parsed = new URL(href);
    } catch {
      continue;
    }
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (!host || host === selfHost) continue;
    if (selfFamily && (host === selfFamily || host.endsWith(`.${selfFamily}`))) continue;
    if (isNonSiteHost(host)) continue;
    if (seen.has(host)) continue;
    seen.add(host);
    const label = String(link?.label || "").replace(/\s+/g, " ").trim();
    out.push({
      title: label && !genericTitle.test(label) && label.length >= 3 ? label.slice(0, 80) : host,
      url: `https://${host}${parsed.pathname === "/" ? "" : parsed.pathname}`,
      snippet: "live site to open and study",
      source: "page-links",
    });
    if (out.length >= limit) break;
  }
  return out;
}

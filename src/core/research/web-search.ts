// Web search — prefer local Electron Chromium SERP (real browser, no API key),
// then bare HTML fetch DDG → Bing RSS → Bing HTML. Fail visibly when empty/blocked; never invent
// URLs. On total failure for an explicit visual lookup, fall back to gallery front pages that list
// specific live sites. When everything fails, tell the model to pick ask-relevant primary URLs.
//
// Every hit is tagged with its SURFACE after this change (see ./discovery): an index/gallery/round-up
// page is a DISCOVERY SURFACE, and a run that reads only those has not seen a design. For a
// look/inspiration ask the result also carries REAL candidate sites mined from the measured gallery
// front pages, so the model can open a candidate instead of settling on the index — the failure this
// tagging exists for (`run_example_75b74c`: hit #1 was `awwwards.com/websites/developer/`).

import { createHash } from "crypto";
import { rankDesignSearchHits } from "./design-research-brain";
import { hasVisualScopeLimit } from "./research-intent";
import { allCuratedDesignHosts, normalizeResearchHost } from "./design-sources";
import { classifySearchHit, discoveryUrl, galleryIdForUrl, type ResearchSourceKind } from "./discovery";
import { GALLERY_SOURCES, fetchGalleryCandidates, type GalleryCandidate } from "./gallery-candidates";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  /** `listing` = a discovery surface (index/gallery/round-up), never evidence about one design. */
  sourceKind?: ResearchSourceKind;
  /** Provenance of an outlink. The candidate itself has not yet been inspected. */
  galleryHost?: string;
  galleryUrl?: string;
  fit?: import("./design-research-brain").DesignSourceFit;
}

function galleryHit(candidate: GalleryCandidate): SearchHit {
  const galleryUrl = GALLERY_SOURCES.find(source => source.id === candidate.source)?.url;
  return {
    title: `${candidate.title} — open this candidate`,
    url: candidate.url,
    snippet: candidate.snippet,
    sourceKind: "reference",
    galleryUrl,
    galleryHost: galleryUrl ? normalizeResearchHost(galleryUrl) || undefined : undefined,
  };
}

export type WebSearchProvider =
  | "chromium"
  | "duckduckgo"
  | "bing"
  | "bing-rss"
  | "gallery";

export interface BrowserSearchPage {
  engine: "duckduckgo" | "bing";
  html: string;
  finalUrl?: string;
  title?: string;
}

/** Host-injected Chromium SERP (Electron) — no paid API. */
export type WebSearchBrowserFn = ((opts: {
  query: string;
  engine: "duckduckgo" | "bing";
}) => Promise<BrowserSearchPage>) & {
  readGallery?: (url: string, signal?: AbortSignal) => Promise<Response>;
};

export interface WebSearchResult {
  /** A successful search can still have inaccessible gallery feeds. */
  galleryIssues?: string[];
  hits: SearchHit[];
  error?: string;
  rawBytes?: number;
  /** Which backend produced hits (or last tried). */
  provider?: WebSearchProvider;
  /** Curated next-step URLs when search fully fails. */
  seedUrls?: string[];
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36";

/**
 * A result set that shares nothing with the query AND points at junk hosts is not a result set.
 *
 * MEASURED (2026-09-23): Bing's RSS endpoint answered a design query
 * (`codrops case study scroll-driven animation portfolio hero`) with an adult result set — every hit a
 * tube site, none sharing a single distinctive term with the query. Handing that to the model as
 * "candidates" is worse than returning nothing.
 *
 * The rule is deliberately narrow — no query-term overlap AND a junk host in the set — because the blunt
 * version (reject any set with zero overlap) also throws away valid SERPs whose titles never repeat the
 * query's words. A denylist does not generalise; it names the measureand.
 */
const JUNK_HOST_PATTERN =
  /\b(porn|pornhub|xvideos|xnxx|xhamster|redtube|youporn|brazzers|onlyfans|escort|xxx|adult|casino|betting|slots?|viagra|cialis)\b/i;

function isJunkResultSet(
  hits: Array<{ title?: string; url?: string; snippet?: string }>,
  query: string,
): boolean {
  const queryTerms = [
    ...new Set(
      String(query || "")
        .toLowerCase()
        .match(/[a-z0-9]{4,}/g) || [],
    ),
  ].filter((term) => term.length >= 4);
  if (queryTerms.length < 2) return false; // too few distinctive terms to judge
  const overlaps = hits.some((hit) => {
    const hay = `${hit.title || ""} ${hit.snippet || ""} ${hit.url || ""}`.toLowerCase();
    return queryTerms.some((term) => hay.includes(term));
  });
  if (overlaps) return false;
  return hits.some((hit) => JUNK_HOST_PATTERN.test(`${hit.url || ""} ${hit.title || ""}`));
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeDuckUrl(href: string): string {
  try {
    if (href.includes("uddg=")) {
      const q = new URL(href, "https://duckduckgo.com").searchParams.get("uddg");
      if (q) return q;
    }
    if (/^https?:\/\//i.test(href)) return href;
  } catch {
    /* fall through */
  }
  return href;
}

// A successful HTTP status can still contain a no-results page. Inspect the result structure when
// extracting links.
function unescapeHrefEntities(href: string): string {
  return String(href || "")
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'");
}

function decodeBingWrappedUrl(href: string): string | null {
  /**
   * `CLASP_REVERT_BING_ENTITY_UNESCAPE=1` restores the pre-fix reader (no normalisation), which is the
   * arm `checks-web-search.ts` drives to show the escaped page yields nothing.
   */
  const raw =
    process.env.CLASP_REVERT_BING_ENTITY_UNESCAPE === "1"
      ? String(href || "").trim()
      : unescapeHrefEntities(String(href || "").trim());
  if (!raw) return null;
  /**
   * Only `bing.com/ck/a` (and the `sfb` action suffix) is a redirect wrapper. A path that already
   * IS a destination — however it is spelled, absolute or protocol-relative — is returned as-is by
   * `isHttpUrl` rather than being handed to a decoder.
   */
  if (!/(?:^|[/.])bing\.com\/ck\/a\?/i.test(raw)) return null;
  /**
   * MEASURED: real Bing hrefs escape the separator as the LITERAL FOUR CHARACTERS `\u0026`, not as a
   * `&`, so a capture that stops only at `&` swallows `\u0026ntb=1` into the payload and the decode
   * then fails on a link that is perfectly good. The payload therefore ends at `&`, `\`, `"`, `'`,
   * whitespace or `<` — and the round-trip check below decides whether what was captured is really
   * base64url of a URL.
   */
  const m =
    /[?&]u=(a1[^&\\"'\s<>]*)/i.exec(raw) ||
    /[?&]u=([^&\\"'\s<>]+)/i.exec(raw);
  if (!m) return null;
  const payload = m[1];
  if (!/^a1/i.test(payload)) return null;
  const encoded = payload.slice(2);
  if (!encoded) return null;
  let padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4 !== 0) padded += "=";
  /**
   * VALIDATE, then verify the round trip. Node's base64 decoder is LENIENT: it drops whatever it
   * cannot read instead of failing, so `a1abc` (4 chars — already a multiple of 4, so no padding is
   * added) decodes to three garbage bytes rather than to nothing. MEASURED while writing
   * `checks-web-search.ts`: without these two guards a corrupt wrapper emitted
   * `https://www.kommunalforum.de/entgeltabbelle_tv_v.php\u000b…` — a mangled URL that still LOOKS
   * like a candidate. A wrapper's payload must be exactly base64url of an http(s) URL or it is skipped.
   */
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded) || padded.length % 4 !== 0) return null;
  try {
    const bytes = Buffer.from(padded, "base64");
    const decoded = bytes.toString("utf8").trim();
    if (!/^https?:\/\//i.test(decoded)) return null;
    // Round trip: a lenient decode that lost or invented bytes is not this payload.
    const reencoded = bytes.toString("base64").replace(/=+$/, "");
    if (reencoded !== padded.replace(/=+$/, "")) return null;
    return decoded;
  } catch {
    /* A corrupt payload is not a URL. Fall through and let the caller skip the result. */
  }
  return null;
}

/**
 * The real destination of a SERP link, or `""` when it is not one.
 *
 * A failed decode returns `""` (skip the result) and never the wrapper itself: emitting
 * `https://www.bing.com/ck/a?…` as a "candidate" would offer the model a redirect with no content.
 */
function resolveBingResultUrl(href: string): string {
  const raw = String(href || "").trim();
  if (!raw) return "";
  /**
   * THE REVERT PROOF'S OWN EXIT. `CLASP_REVERT_BING_CK_UNWRAP=1` restores the pre-fix reader exactly:
   * no base64 wrapper is decoded, and any captured href is taken VERBATIM — which is what the old
   * "any href" pattern did. A wrapped result then resolves to its `bing.com/ck/a…` URL (chrome, and
   * dropped), and a relative `/tv-v/…` href would have been emitted as a "candidate". Measured, not
   * assumed — `checks-web-search.ts` asserts both halves.
   */
  if (process.env.CLASP_REVERT_BING_CK_UNWRAP === "1") return raw;
  /**
   * The wrapper test and the destination pass run on the NORMALISED href, for the reason the
   * normaliser's own note measures: a live SERP writes the wrapper's separators as `&amp;`, and
   * `bing.com/ck/a?` is still the wrapper after that escape is undone. The revert arm above stays
   * verbatim — it is the pre-fix reader, spelled exactly as it was.
   */
  const unescaped =
    process.env.CLASP_REVERT_BING_ENTITY_UNESCAPE === "1" ? raw : unescapeHrefEntities(raw);
  // A corrupt-but-recognisable wrapper must be skipped, not passed through.
  if (/(?:^|[/.])bing\.com\/ck\/a\?/i.test(unescaped)) return decodeBingWrappedUrl(unescaped) || "";
  if (/^https?:\/\//i.test(unescaped) || unescaped.startsWith("//")) return unescaped;
  return "";
}

/** Chrome to drop even when a result block links at it (see `parseBingHtml`): bing.com/msn.com
 *  wrappers around the SERP itself, plus `microsoft.com` product/nav pages. MEASURED in the same
 *  200 KB SERP: `go.microsoft.com/fwlink/?linkid=…` and `support.microsoft.com/…` appear as ordinary
 *  `b_algo` entries for many queries, and both are navigation, not a candidate to read. */
const BING_NAV_HOST =
  /(?:^|\.)(?:bing\.com|microsoft\.com|msn\.com|live\.com|office\.com)$/i;

function isBingNavUrl(url: string): boolean {
  try {
    return BING_NAV_HOST.test(new URL(url).hostname);
  } catch {
    return true; // unparseable is not a candidate either
  }
}

/** Absolute http(s) only — protocol-relative hrefs are made explicit so nothing else reads them. */
function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Extract href/title/snippet blocks from DDG HTML (html.duckduckgo.com). */
export function parseDuckDuckGoHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  // Prefer whole result cards so snippet siblings are reliable.
  const cardRe =
    /<div[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\bresult\b|<\/body>|$)/gi;
  let card: RegExpExecArray | null;
  let usedCards = false;
  while ((card = cardRe.exec(html)) !== null) {
    const chunk = card[1];
    const link =
      /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(
        chunk,
      );
    if (!link) continue;
    usedCards = true;
    const url = decodeDuckUrl(link[1].trim());
    const title = stripTags(link[2]).trim();
    if (!url || !/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    const snipMatch =
      /<(?:a|td|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div)>/i.exec(
        chunk,
      ) ||
      /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</i.exec(chunk);
    let snippet = stripTags(snipMatch?.[1] || "").trim();
    if (!snippet) {
      // Adjacent text after the title link inside the card.
      snippet = stripTags(chunk.replace(link[0], ""))
        .replace(title, "")
        .trim()
        .slice(0, 400);
    }
    seen.add(url);
    hits.push({ title, url, snippet: snippet.slice(0, 400) });
    if (hits.length >= 20) break;
  }

  if (!usedCards || !hits.length) {
    const re =
      /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,800}?)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const url = decodeDuckUrl(m[1].trim());
      const title = stripTags(m[2]).trim();
      if (!url || !/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
      const tail = m[3] || "";
      const snipMatch =
        /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\//i.exec(tail);
      let snippet = stripTags(snipMatch?.[1] || "").trim();
      if (!snippet) snippet = stripTags(tail).slice(0, 400);
      seen.add(url);
      hits.push({ title, url, snippet: snippet.slice(0, 400) });
      if (hits.length >= 20) break;
    }
  }

  // Fallback: uddg= redirect links — try to pull nearby text as snippet.
  if (!hits.length) {
    const uddg =
      /uddg=([^&"]+)[^>]*>?([\s\S]{0,200}?)(?:<\/a>|$)/gi;
    let u: RegExpExecArray | null;
    while ((u = uddg.exec(html)) !== null) {
      let url = "";
      try {
        url = decodeURIComponent(u[1]);
      } catch {
        continue;
      }
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      const snippet = stripTags(u[2] || "").slice(0, 400);
      hits.push({ title: url, url, snippet });
      if (hits.length >= 10) break;
    }
  }
  return hits;
}

/**
 * Parse Bing HTML SERP for organic results.
 * Targets classic <li class="b_algo"> blocks with h2 > a, and unwraps `bing.com/ck/a…&u=a1<base64url>`
 * redirect links to the real destination (see `decodeBingWrappedUrl`). A wrapper whose payload does
 * not decode to an http(s) URL is SKIPPED — never emitted raw.
 */
export function parseBingHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const blockRe =
    /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(html)) !== null) {
    const chunk = block[1];
    /**
     * Plain first, wrapped second. The wrapped pattern is a fallback rather than the first choice so
     * a block that carries BOTH (Bing does, in the same `h2`) still resolves through the plain href.
     */
    const link =
      /<h2[^>]*>\s*<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(
        chunk,
      ) ||
      /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*h="ID=SERP[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(
        chunk,
      ) ||
      /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk) ||
      /<a[^>]*href="([^"]+)"[^>]*h="ID=SERP[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(
        chunk,
      ) ||
      /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    if (!link) continue;
    const url = resolveBingResultUrl(link[1]);
    const title = stripTags(link[2]).trim();
    if (!url || !isHttpUrl(url) || !title || seen.has(url)) continue;
    if (isBingNavUrl(url)) continue;
    const snip =
      /<(?:p|div)[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(
        chunk,
      ) ||
      /<(?:p|div)[^>]*class="[^"]*\bb_algoSlug\b[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(
        chunk,
      ) ||
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(chunk);
    let snippet = stripTags(snip?.[1] || "").slice(0, 400);
    if (!snippet) {
      snippet = stripTags(chunk.replace(link[0], ""))
        .replace(title, "")
        .trim()
        .slice(0, 400);
    }
    seen.add(url);
    hits.push({ title, url, snippet });
    if (hits.length >= 20) break;
  }
  if (!hits.length) {
    /**
     * Degenerate markup: no `b_algo` block survived, but a result anchor may. `cite` is no longer
     * required — the measured SERP dropped it while keeping `<h2><a href="…/ck/a…">`, and requiring a
     * sibling `<cite>` is what turned that page into zero hits.
     */
    const anchorRe = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let a: RegExpExecArray | null;
    while ((a = anchorRe.exec(html)) !== null) {
      const url = resolveBingResultUrl(a[1]);
      const title = stripTags(a[2]).trim();
      if (!url || !isHttpUrl(url) || !title || seen.has(url) || isBingNavUrl(url)) continue;
      seen.add(url);
      const after = html.slice(a.index + a[0].length, a.index + a[0].length + 400);
      const snip = /<(?:p|div)[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(after);
      hits.push({
        title,
        url,
        snippet: stripTags(snip?.[1] || "").slice(0, 400),
      });
      if (hits.length >= 10) break;
    }
  }
  return hits;
}

/** True when hits exist but none carry a usable snippet. */
export function hitsLackSnippets(hits: SearchHit[]): boolean {
  if (!hits.length) return false;
  return hits.every((h) => !String(h.snippet || "").trim());
}

/**
 * Last-resort: pull short text near each hit URL from raw HTML.
 * Does not invent claims — only nearby SERP chrome text.
 */
export function enrichSnippetsFromHtml(
  html: string,
  hits: SearchHit[],
): SearchHit[] {
  if (!hits.length || !html) return hits;
  return hits.map((h) => {
    if (String(h.snippet || "").trim()) return h;
    const esc = h.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `${esc}[^<]{0,80}[\\s\\S]{0,120}?<[^>]+>([\\s\\S]{20,280}?)<`,
      "i",
    );
    const m = re.exec(html);
    const snippet = stripTags(m?.[1] || "").slice(0, 400);
    return snippet ? { ...h, snippet } : h;
  });
}

function finalizeHits(
  html: string,
  rawHits: SearchHit[],
  max: number,
  provider: WebSearchProvider,
  query?: string,
): WebSearchResult {
  let hits = enrichSnippetsFromHtml(html, rawHits).slice(0, max);
  if (!hits.length) {
    return {
      hits: [],
      error: "no search hits parsed — query may be empty of results or HTML shape changed",
      provider,
      rawBytes: Buffer.byteLength(html, "utf8"),
    };
  }
  if (query && isJunkResultSet(hits, query)) {
    return {
      hits: [],
      error:
        "result set shares nothing with the query and points at junk hosts — refused rather than offered as candidates",
      provider,
      rawBytes: Buffer.byteLength(html, "utf8"),
    };
  }
  if (hitsLackSnippets(hits)) {
    return {
      hits: [],
      error:
        "search returned titles but no snippets — SERP HTML unusable; " +
        "retry with a different query or call research_brief with known URLs",
      provider,
      rawBytes: Buffer.byteLength(html, "utf8"),
    };
  }
  /**
   * TAG EVERY HIT BY SURFACE, and let an index stop crowding out the sources it indexes.
   *
   * MEASURED (`run_example_75b74c`): the design query's FIRST hit was the gallery index
   * `https://www.awwwards.com/websites/developer/`, the run read the hit list as its
   * "Awwwards research" and no candidate site was opened. The SERP order is the search
   * engine's opinion, not this run's relevance judgment: specific pages keep their order and
   * discovery surfaces move below them, still present and now labelled for what they are.
   */
  const tagged = hits.map((hit) => ({ ...hit, sourceKind: classifySearchHit(hit).kind }));
  const ordered = [
    ...tagged.filter((hit) => hit.sourceKind !== "listing"),
    ...tagged.filter((hit) => hit.sourceKind === "listing"),
  ];
  return {
    hits: ordered,
    provider,
    rawBytes: Buffer.byteLength(html, "utf8"),
  };
}

/**
 * MEASURED parity gap, fixed here: `isCaptchaOrBlocked` recognised only the OLD captcha vocabulary
 * (`anomaly|captcha|bot detection` for DDG, `captcha|challenge|bot.?detect|unusual traffic` for Bing),
 * while the pages actually served to this machine say "Verify you are human" and "Are you a robot?".
 * A Chromium-loaded DDG bot page therefore fell through to `no search hits parsed — … HTML shape
 * changed`: the same conflation (a bot page read as a parser bug) the Bing classifier was fixed for,
 * on the other engine's path.
 *
 * `CLASP_REVERT_DDG_BOT_VOCAB=1` restores the pre-fix vocabulary for the DDG branch only, read inside
 * this function so `checks-web-search.ts` can falsify it — and so it does NOT weaken the separate Bing
 * branch, which has its own switch.
 */
const BOT_CHECK_TEXT =
  /anomaly|captcha|bot.?detect|unusual traffic|verify you are human|are you a robot|one last step|prove you.{0,20}human/i;

function isCaptchaOrBlocked(html: string, kind: "ddg" | "bing"): boolean {
  if (kind === "ddg") {
    return (
      (/anomaly|captcha|bot detection/i.test(html) ||
        (process.env.CLASP_REVERT_DDG_BOT_VOCAB !== "1" && BOT_CHECK_TEXT.test(html))) &&
      !/result__a/i.test(html)
    );
  }
  return (
    (/captcha|challenge|bot.?detect|unusual traffic/i.test(html) && !/\bb_algo\b/i.test(html)) || false
  );
}

/** Empty hits have several DIFFERENT causes, and each one is reported as what it is. */
export type BingSerpOutcome = "results" | "no-results" | "interstitial" | "shape-changed";

function bingSerpText(html: string): string {
  return stripTags(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " "),
  );
}

/**
 * NAME THE FACT. Bing answering HTTP 200 with a page that says it has no results for the query is
 * NOT the same event as Bing changing its markup, and the product run's log carried neither: both
 * arrived as `no search hits parsed — query may be empty of results or HTML shape changed`, a single
 * string that leaves the operator unable to tell "the query has no results" from "the parser broke".
 *
 * MEASURED (2026-09-23, this machine): adding `&mkt=en-US&setlang=en&cc=US` to a query that DID return
 * (junk) results made Bing answer `There are no results for …` — so the LOCALE variant is a distinct
 * outcome, not a better one, and a page-level "no results" verdict must never be dressed up as a
 * parser failure. `CLASP_REVERT_BING_NO_RESULTS=1` restores the conflated pre-fix classification;
 * `CLASP_REVERT_BING_INTERSTITIAL=1` restores the pre-fix single captcha/bot verdict.
 */
export function classifyBingSerp(html: string, hits: SearchHit[]): BingSerpOutcome {
  if (hits.length > 0) return "results";
  const text = bingSerpText(html);
  if (
    process.env.CLASP_REVERT_BING_NO_RESULTS !== "1" &&
    /there are no results for|no results found for|did not match any documents|check your spelling or try different keywords/i.test(
      text,
    )
  ) {
    return "no-results";
  }
  if (process.env.CLASP_REVERT_BING_INTERSTITIAL !== "1") {
    if (/verify you are human|are you a robot|unusual traffic|one last step|prove you.{0,20}human/i.test(text)) {
      return "interstitial";
    }
  }
  if (isCaptchaOrBlocked(html, "bing")) return "interstitial";
  return "shape-changed";
}

/**
 * One message per outcome — never one message for three facts.
 *
 * "no results for this query" is a STATEMENT ABOUT THE QUERY and must not steer the run to fix a
 * parser that is working; "parsed 0 results from N bytes" is a statement about THIS CODE and must
 * carry the byte count, because that is the measurement that distinguishes a shape change from an
 * empty page. `CLASP_REVERT_BING_SHAPE_BYTES=1` restores the pre-fix wording (no byte count).
 */
export function bingSerpOutcomeError(
  outcome: BingSerpOutcome,
  rawBytes: number,
  hits: SearchHit[],
): string {
  switch (outcome) {
    case "no-results":
      return (
        "Bing returned its own no-results page for this query — the query has no results on this " +
        "engine; this is NOT a parser failure. Rephrase the query or use another engine."
      );
    case "interstitial":
      return "Bing blocked the search with an interstitial (bot check) instead of results.";
    case "shape-changed":
      return process.env.CLASP_REVERT_BING_SHAPE_BYTES === "1"
        ? "no search hits parsed — query may be empty of results or HTML shape changed"
        : `Bing parsed 0 results from ${rawBytes} bytes — the SERP markup shape changed ` +
            `(an empty-results page and a bot page are reported separately)`;
    default: {
      const n = hits.length;
      return `Bing returned ${n} result${n === 1 ? "" : "s"}.`;
    }
  }
}

/**
 * Seed URLs when search backends all fail.
 * Empty by default — model must pick ask-relevant primary URLs (no gallery pack).
 */
export function designSeedUrls(limit = 4): string[] {
  void limit;
  return [];
}

/**
 * Bing's RSS representation of the same index — the STABLE search backend.
 *
 * MEASURED (2026-09-23, this machine, owner's query "awwwards site of the day interactive portfolio
 * case study"): `html.duckduckgo.com` answered **HTTP 202 with a 14 KB bot page** (three endpoints
 * tried), `bing.com/search` answered **HTTP 200 with 120 KB that `parseBingHtml` reads as ZERO hits**
 * (the SERP markup no longer matches), and Bing's `format=rss` answered **HTTP 200 text/xml with 10
 * parsed items** — titles, links and descriptions. XML cannot drift the way SERP markup does, so this
 * path is what makes "find real pages to visit" work at all.
 *
 * The LOCALE is part of the fix, not a nicety: the same endpoint without `setlang=en&cc=US` returned
 * unrelated danish-locale results for an English query (Pinkbike and YouTube TV help for an Awwwards
 * query). Bing picks the market from the request, so the market is pinned.
 */
export const BING_RSS_LOCALE = { setlang: "en", cc: "US" } as const;

export function bingRssUrl(query: string, count = 20): string {
  return (
    "https://www.bing.com/search?" +
    new URLSearchParams({
      q: query,
      format: "rss",
      setlang: BING_RSS_LOCALE.setlang,
      cc: BING_RSS_LOCALE.cc,
      count: String(count),
    }).toString()
  );
}

/** Decode the XML entities Bing escapes into RSS titles/descriptions, and drop CDATA wrappers. */
function decodeXmlText(value: string): string {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_all, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_all, code) => String.fromCodePoint(parseInt(code, 16)));
}

/** RSS items from Bing's `format=rss` response. Never invents a URL: only `<link>` values are used. */
export function parseBingRss(xml: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let item: RegExpExecArray | null;
  while ((item = itemRe.exec(xml)) !== null) {
    const chunk = item[1];
    const title = stripTags(
      decodeXmlText((/<title>([\s\S]*?)<\/title>/i.exec(chunk) || [])[1] || ""),
    );
    const url = decodeXmlText((/<link>([\s\S]*?)<\/link>/i.exec(chunk) || [])[1] || "").trim();
    const snippet = stripTags(
      decodeXmlText((/<description>([\s\S]*?)<\/description>/i.exec(chunk) || [])[1] || ""),
    ).slice(0, 400);
    if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    hits.push({ title, url, snippet });
    if (hits.length >= 20) break;
  }
  return hits;
}

/** Live search via Bing RSS (stable XML, no API key). */
export async function webSearchBingRss(
  query: string,
  opts?: { maxResults?: number; signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<WebSearchResult> {
  const q = query.trim();
  if (!q) return { hits: [], error: "query is empty", provider: "bing-rss" };
  const max = Math.max(1, Math.min(15, opts?.maxResults ?? 8));
  const doFetch = opts?.fetchImpl ?? fetch;
  try {
    const res = await doFetch(bingRssUrl(q), {
      method: "GET",
      redirect: "follow",
      signal: opts?.signal ?? AbortSignal.timeout(15_000),
      headers: {
        "user-agent": UA,
        accept: "application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) {
      return { hits: [], error: `Bing RSS HTTP ${res.status}`, provider: "bing-rss" };
    }
    const xml = await res.text();
    if (!/<rss[\s>]/i.test(xml) || !/<item>/i.test(xml)) {
      return {
        hits: [],
        error: "Bing RSS returned no RSS feed (HTML or an interstitial instead)",
        rawBytes: Buffer.byteLength(xml, "utf8"),
        provider: "bing-rss",
      };
    }
    const finalized = finalizeHits(xml, parseBingRss(xml), max, "bing-rss", q);
    return { ...finalized, rawBytes: Buffer.byteLength(xml, "utf8") };
  } catch (err) {
    return {
      hits: [],
      error: `Bing RSS search failed: ${err instanceof Error ? err.message : String(err)}`,
      provider: "bing-rss",
    };
  }
}

/**
 * Live search via DuckDuckGo HTML endpoint.
 * Returns empty hits with a clear error string when blocked/unavailable.
 */
export async function webSearchDuckDuckGo(
  query: string,
  opts?: { maxResults?: number; signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<WebSearchResult> {
  const q = query.trim();
  if (!q) return { hits: [], error: "query is empty", provider: "duckduckgo" };
  const max = Math.max(1, Math.min(15, opts?.maxResults ?? 8));
  const url =
    "https://html.duckduckgo.com/html/?" +
    new URLSearchParams({ q }).toString();
  const doFetch = opts?.fetchImpl ?? fetch;
  try {
    const res = await doFetch(url, {
      method: "GET",
      redirect: "follow",
      signal: opts?.signal ?? AbortSignal.timeout(15_000),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) {
      return {
        hits: [],
        error: `DuckDuckGo HTTP ${res.status}`,
        provider: "duckduckgo",
      };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) {
      return {
        hits: [],
        error: "search response too large",
        provider: "duckduckgo",
      };
    }
    const html = buf.toString("utf8");
    if (isCaptchaOrBlocked(html, "ddg")) {
      return {
        hits: [],
        error:
          "DuckDuckGo blocked the search (captcha/bot). Try again later or use fetch_url with a known URL.",
        rawBytes: buf.length,
        provider: "duckduckgo",
      };
    }
    return finalizeHits(html, parseDuckDuckGoHtml(html), max, "duckduckgo", q);
  } catch (err) {
    return {
      hits: [],
      error: `web_search failed: ${err instanceof Error ? err.message : String(err)}`,
      provider: "duckduckgo",
    };
  }
}

/**
 * Live search via Bing HTML SERP (no API key).
 */
export async function webSearchBingHtml(
  query: string,
  opts?: { maxResults?: number; signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<WebSearchResult> {
  const q = query.trim();
  if (!q) return { hits: [], error: "query is empty", provider: "bing" };
  const max = Math.max(1, Math.min(15, opts?.maxResults ?? 8));
  const url =
    "https://www.bing.com/search?" +
    new URLSearchParams({ q, setLang: "en", cc: BING_RSS_LOCALE.cc }).toString();
  const doFetch = opts?.fetchImpl ?? fetch;
  try {
    const res = await doFetch(url, {
      method: "GET",
      redirect: "follow",
      signal: opts?.signal ?? AbortSignal.timeout(15_000),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) {
      return { hits: [], error: `Bing HTTP ${res.status}`, provider: "bing" };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) {
      return { hits: [], error: "search response too large", provider: "bing" };
    }
    const html = buf.toString("utf8");
    /**
     * Parse FIRST, classify second: a page that yields results is a result page whatever else it
     * says, and a page that yields none is classified into the one fact it actually is — Bing's own
     * empty-results page, a bot interstitial, or a markup change. The pre-fix order (block check
     * before parse) could not tell those apart.
     */
    const parsed = parseBingHtml(html);
    const outcome = classifyBingSerp(html, parsed);
    if (outcome !== "results") {
      return {
        hits: [],
        error: bingSerpOutcomeError(outcome, buf.length, parsed),
        rawBytes: buf.length,
        provider: "bing",
      };
    }
    return finalizeHits(html, parsed, max, "bing", q);
  } catch (err) {
    return {
      hits: [],
      error: `Bing search failed: ${err instanceof Error ? err.message : String(err)}`,
      provider: "bing",
    };
  }
}

function shouldFallback(prev: WebSearchResult): boolean {
  if (prev.hits.length > 0) return false;
  const err = String(prev.error || "").toLowerCase();
  return (
    /captcha|bot|blocked|http\s*[45]\d\d|no search hits|no snippets|unusable|failed|empty|too large|unavailable|chromium/.test(
      err,
    ) || !prev.error
  );
}

/**
 * Search via host Chromium (Electron). Real browser TLS fingerprint — preferred
 * over bare fetch which often hits CAPTCHA.
 */
export async function webSearchViaBrowser(
  query: string,
  browserSearch: WebSearchBrowserFn,
  opts?: { maxResults?: number },
): Promise<WebSearchResult> {
  const q = query.trim();
  if (!q) return { hits: [], error: "query is empty", provider: "chromium" };
  const max = Math.max(1, Math.min(15, opts?.maxResults ?? 8));
  const errors: string[] = [];

  for (const engine of ["duckduckgo", "bing"] as const) {
    try {
      const page = await browserSearch({ query: q, engine });
      const html = String(page.html || "");
      if (!html.trim()) {
        errors.push(`${engine}: empty HTML`);
        continue;
      }
      /**
       * The SAME classification the bare-fetch path uses, so a Chromium-loaded Bing page that
       * honestly says "no results" is not reported as a markup change. The engine's own outcome is
       * pushed and the loop CONTINUES: one engine's empty page never ends the attempt at another.
       */
      if (engine === "bing") {
        const parsed = parseBingHtml(html);
        const outcome = classifyBingSerp(html, parsed);
        if (outcome !== "results") {
          errors.push(
            `${engine}: ${bingSerpOutcomeError(outcome, Buffer.byteLength(html, "utf8"), parsed)}`,
          );
          continue;
        }
        const finalized = finalizeHits(html, parsed, max, "chromium", q);
        if (finalized.hits.length) return finalized;
        errors.push(`${engine}: ${finalized.error || "no hits parsed from Chromium SERP"}`);
        continue;
      }
      if (isCaptchaOrBlocked(html, "ddg")) {
        errors.push(`${engine}: captcha/bot in Chromium SERP`);
        continue;
      }
      const ddgParsed = parseDuckDuckGoHtml(html);
      /**
       * The same three facts the Bing channel reports, for the other engine: a DDG page that says it
       * has no results for the query is not a markup change. MEASURED — `html.duckduckgo.com` is
       * unreachable from this machine now, so this half is written from the page's own vocabulary and
       * covered offline by `checks-web-search.ts` rather than by a live request.
       */
      if (!ddgParsed.length && /no results|did not match any documents/i.test(html)) {
        errors.push(`${engine}: returned its own no-results page for this query (not a parser failure)`);
        continue;
      }
      const finalized = finalizeHits(html, ddgParsed, max, "chromium", q);
      if (finalized.hits.length) return finalized;
      errors.push(
        `${engine}: ${finalized.error || "no hits parsed from Chromium SERP"}`,
      );
    } catch (err) {
      errors.push(
        `${engine}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    hits: [],
    provider: "chromium",
    error:
      errors.length > 0
        ? `Chromium search failed: ${errors.join("; ")}`
        : "Chromium search returned no hits",
  };
}

/**
 * Orchestrated search (no API keys):
 * 1) Local Electron Chromium SERP when wired (preferred — resists CAPTCHA)
 * 2) DuckDuckGo HTML fetch → Bing HTML fetch
 * 3) Curated seed URLs on total failure
 */
export async function webSearch(
  query: string,
  opts?: {
    maxResults?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    /** Electron (or test) Chromium SERP — preferred when present. */
    browserSearch?: WebSearchBrowserFn;
    /** Override seed URL builder (tests). */
    seedUrls?: string[];
    /** Used only for ranking. Never sent to a search engine. */
    designTask?: string;
    /** Explicit intent, independent of the model's search terms or language. */
    visualReferences?: boolean;
    /** Local tie-breaker for otherwise equivalent gallery leads. Never sent to a provider. */
    discoveryRun?: string;
    /** Restrict side reads of gallery pages. Empty explicitly disables them. */
    galleryHosts?: string[];
  },
): Promise<WebSearchResult> {
  const q = query.trim();
  if (!q) return { hits: [], error: "query is empty" };

  const notes: string[] = [];
  let rawBytes = 0;
  const max = Math.max(1, Math.min(15, opts?.maxResults ?? 8));
  const scoped = /(?:^|\s)(?:-?site:|https?:\/\/)/i.test(q);
  const constraints = [...q.matchAll(/(?:^|\s)(-?)site:([^\s]+)/gi)].map(match =>
    ({ exclude: !!match[1], domain: normalizeResearchHost(match[2]) })).filter(item => item.domain);
  // Only an explicit tool selection authorizes extra venue reads. Text and
  // quoted examples in the brief can never turn an ordinary search into one.
  const brief = opts?.designTask?.trim() || "";
  const requested = opts?.visualReferences === true && !scoped && !hasVisualScopeLimit(brief);
  const preferred = requested ? allCuratedDesignHosts() : [];
  // The model's query can contain a guess about taste or subject matter.
  // Keep the original brief local and preserve a separate sample of projects
  // whose order does not depend on either text's vocabulary.
  const galleryBrief = requested ? brief : "";
  const salt = opts?.discoveryRun && opts.discoveryRun + "\n" + q.toLowerCase() + "\n";
  const sample = <T extends { url: string }>(items: T[], scope = ""): T[] => salt ? items.map(item => ({
    item, key: createHash("sha256").update(salt + scope + item.url).digest("hex"),
  })).sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(row => row.item) : items;
  const rankGallery = <T extends SearchHit>(items: T[], slots: number): T[] => {
    const tied = sample(items);
    const requestedOrder = rankDesignSearchHits(tied, preferred, { reRankToCatalog: true, query: q });
    if (!galleryBrief || items.length < 2) return requestedOrder;
    const taskOrder = rankDesignSearchHits(tied, preferred, {
      reRankToCatalog: true, query: galleryBrief,
    });
    // Keep an agreed first choice first. If the two disagree, give each a
    // voice and vary presentation order by run when the shortlist permits.
    const choices = new Set([taskOrder[0].url, requestedOrder[0].url]);
    const heads = [taskOrder[0]];
    if (choices.size > 1) heads.push(requestedOrder[0]);
    const venues = new Set(heads.map(h => h.galleryHost));
    const unseen = tied.filter(h => !choices.has(h.url));
    const alternative = unseen.find(h => h.galleryHost && !venues.has(h.galleryHost)) || unseen[0];
    if (alternative) {
      heads.push(requestedOrder.find(h => h.url === alternative.url)!);
      choices.add(alternative.url);
    }
    const first = slots >= heads.length && taskOrder[0].url !== requestedOrder[0].url
      ? sample(heads, "presentation\n") : heads;
    return [...first, ...requestedOrder.filter(h => !choices.has(h.url))];
  };
  const sources = requested
    ? GALLERY_SOURCES.filter(source => !opts?.galleryHosts || opts.galleryHosts.includes(new URL(source.url).hostname))
    : [];
  // Equal-score projects used to be the first cards on every hub for every brief.
  // Vary those ties by run and query, preserving the same shortlist on repeat calls.
  // Sort each hub independently so one dense source cannot displace the others.
  const orderWithinSource = (items: GalleryCandidate[]) => {
    // A curated hub can feature another directory. Check before ranking,
    // otherwise the catalog preference promotes the directory over projects.
    const projects = items.filter(item => discoveryUrl(item.url) && !galleryIdForUrl(item.url) &&
      classifySearchHit(item).kind !== "listing");
    return rankGallery(projects, 3);
  };
  const rank = (hits: SearchHit[]): SearchHit[] => {
    if (constraints.length) {
      const includes = constraints.filter(item => !item.exclude);
      return hits.filter(hit => {
        const host = normalizeResearchHost(hit.url);
        const matches = (entry: typeof constraints[number]) => host === entry.domain || !!host?.endsWith("." + entry.domain);
        return !!host && (!includes.length || includes.some(matches)) && !constraints.some(item => item.exclude && matches(item));
      }).slice(0, max);
    }
    if (scoped || !preferred.length) return hits.slice(0, max);
    return rankDesignSearchHits(hits, preferred, { reRankToCatalog: true, query: q }).slice(0, max);
  };
  // Rank over the available page before applying the caller's result limit.
  // The provider still receives exactly the query the model issued.
  const searchOpts = preferred.length && !scoped ? { ...opts, maxResults: 15 } : opts;

  let galleryIssues: string[] | undefined;
  const readGallery = async () => {
    const browser = opts?.browserSearch?.readGallery;
    // Explicit fetch adapters (including restricted transports) retain priority.
    // The browser receives only the filtered public feed URL, never the task or query.
    const transport: typeof fetch | undefined = opts?.fetchImpl ?? (requested && browser
      ? (url, init) => browser(String(url), init?.signal ?? undefined)
      : undefined);
    const gallery = await fetchGalleryCandidates({
      fetchImpl: transport, signal: opts?.signal, limit: galleryBrief ? Math.max(10, sources.length * 3) : 10,
      sources, orderWithinSource,
    });
    // Preserve partial coverage on both the SERP and gallery-only return paths.
    // Only host-owned labels and statuses belong in the live progress display.
    if (gallery.errors.length) galleryIssues = sources.flatMap(source => {
      const error = gallery.errors.find(item => item.startsWith(source.id + ": "));
      if (!error) return [];
      const status = error.match(/: (HTTP \d{3}|no (?:external site|eligible project) links on the page)$/)?.[1];
      return [source.label + " (" + (status || "unavailable") + ")"];
    });
    return gallery;
  };

  // Fill missing candidate slots from the same measured gallery sources. Keep
  // the venue on each lead so a later browser observation can trace its origin.
  const withGalleryCandidates = async (result: WebSearchResult): Promise<WebSearchResult> => {
    const base = { ...result, hits: rank(result.hits) };
    if (!sources.length) return base;
    const gallery = await readGallery();
    rawBytes += gallery.rawBytes;
    if (gallery.errors.length) notes.push(`Gallery candidates: ${gallery.errors.join("; ")}`);
    if (!gallery.candidates.length) return { ...base, rawBytes, galleryIssues };
    const hostOf = (url: string): string => {
      try {
        return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
      } catch {
        return "";
      }
    };
    const already = new Set(result.hits.map((hit) => hostOf(hit.url)).filter(Boolean));
    const known = new Map(result.hits.map(hit => [hit.url.replace(/\/$/, ""), hit]));
    const extra: SearchHit[] = [];
    for (const candidate of gallery.candidates) {
      const host = hostOf(candidate.url);
      const existing = known.get(candidate.url.replace(/\/$/, ""));
      if (existing) {
        const { galleryHost, galleryUrl } = galleryHit(candidate);
        Object.assign(existing, { galleryHost, galleryUrl });
        continue;
      }
      if (!host || already.has(host)) continue;
      already.add(host);
      extra.push(galleryHit(candidate));
    }
    const pool = [...result.hits, ...extra];
    const hits = rank(pool);
    // Reserve room for the original public query even when the hubs are full.
    const slots = Math.min(4, Math.ceil(max / 2));
    const selected: SearchHit[] = rankGallery(pool.filter(hit => hit.galleryHost), slots).slice(0, slots);
    const knownUrls = new Set(selected.map(hit => hit.url));
    for (const hit of [...base.hits, ...hits]) {
      if (selected.length >= max) break;
      if (knownUrls.has(hit.url)) continue;
      knownUrls.add(hit.url);
      selected.push(hit);
    }
    return { ...result, hits: selected, rawBytes, galleryIssues };
  };

  if (opts?.browserSearch) {
    const chrome = await webSearchViaBrowser(q, opts.browserSearch, searchOpts);
    rawBytes += chrome.rawBytes || 0;
    if (chrome.hits.length > 0) return withGalleryCandidates(chrome);
    /**
     * The Chromium path already names BOTH of its engines per engine (`Chromium search failed:
     * duckduckgo: engine unreachable … ; bing: …`), so its error is recorded as ONE note that keeps
     * both outcomes rather than being re-labelled and folded into a single engine's line.
     */
    if (chrome.error) notes.push(`Chromium: ${chrome.error.replace(/^Chromium search failed:\s*/i, "")}`);
  }

  const ddg = await webSearchDuckDuckGo(q, searchOpts);
  rawBytes += ddg.rawBytes || 0;
  if (ddg.hits.length > 0) return withGalleryCandidates(ddg);
  if (ddg.error) notes.push(`DuckDuckGo: ${ddg.error}`);

  if (shouldFallback(ddg) || opts?.browserSearch) {
    /**
     * RSS BEFORE the SERP HTML: it is the same index in a representation that cannot drift. MEASURED
     * 2026-09-23 on this machine — DDG blocked, Bing HTML unparsed (0 hits from 120 KB), Bing RSS 10
     * items. The HTML attempt stays as the last resort for a future markup change.
     */
    const rss = await webSearchBingRss(q, searchOpts);
    rawBytes += rss.rawBytes || 0;
    if (rss.hits.length > 0) {
      return withGalleryCandidates({ ...rss, error: undefined });
    }
    if (rss.error) notes.push(`Bing RSS: ${rss.error}`);

    const bing = await webSearchBingHtml(q, searchOpts);
    rawBytes += bing.rawBytes || 0;
    if (bing.hits.length > 0) {
      return withGalleryCandidates({ ...bing, error: undefined });
    }
    if (bing.error) notes.push(`Bing: ${bing.error}`);
  }

  // For visual research, gallery front pages can provide discovery links when ordinary search is
  // unavailable.
  if (sources.length) {
    const gallery = await readGallery();
    rawBytes += gallery.rawBytes;
    if (gallery.candidates.length) {
      return {
        hits: galleryBrief ? rankGallery(gallery.candidates.map(galleryHit), max).slice(0, max)
          : rank(gallery.candidates.map(galleryHit)),
        provider: "gallery",
        galleryIssues,
        rawBytes,
      };
    }
    if (gallery.errors.length) notes.push(`Gallery candidates: ${gallery.errors.join("; ")}`);
  }

  const seeds = opts?.seedUrls ?? designSeedUrls(4);
  /**
   * THE FINAL ERROR NAMES EVERY ENGINE'S OUTCOME, so a single line can no longer say "web_search is
   * broken" when the truth is four different facts (`Chromium search failed: duckduckgo:
   * ERR_CONNECTION_TIMED_OUT …; bing: no search hits parsed`). `notes` is built by the per-engine note
   * builder above and already carries one entry per attempt; this only guarantees that the summary is
   * not silently replaced by the generic sentence when notes exist, and names the engine count.
   *
   * `CLASP_REVERT_WEB_SEARCH_CHAIN_SUMMARY=1` restores the pre-fix summary (the generic sentence when
   * the chain recorded nothing), which is the check's revert proof for the "chain consults the others
   * and its error names them" assertion.
   */
  const chainSummary =
    process.env.CLASP_REVERT_WEB_SEARCH_CHAIN_SUMMARY === "1"
      ? ["all search backends failed"]
      : notes.length
        ? [`all search backends failed (${notes.length} engine outcome${notes.length === 1 ? "" : "s"} recorded):`, ...notes]
        : ["all search backends failed"];
  return {
    hits: [],
    error: [
      ...chainSummary,
      "Do NOT invent URLs.",
      seeds.length
        ? "Next: research_brief or fetch_url with a known URL, e.g.:"
        : "Next: pick ask-relevant primary source URLs yourself, then research_brief / fetch_url.",
      ...seeds.map((u) => `  - ${u}`),
    ].join("\n"),
    provider: notes.some((n) => /chromium/i.test(n)) ? "chromium" : "bing",
    seedUrls: seeds,
    galleryIssues,
    rawBytes,
  };
}

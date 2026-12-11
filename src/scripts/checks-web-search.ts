/**
 * WEB SEARCH — BING HTML RESULTS, AND THE THREE FACTS AN EMPTY SERP CAN MEAN.
 *
 * WHY THIS EXISTS
 *
 * A real product run reported `web_search` broken on EVERY engine at once:
 *
 *   Chromium search failed: duckduckgo: ERR_CONNECTION_TIMED_OUT (-118) loading
 *     'https://html.duckduckgo.com/html/?q=…'; bing: no search hits parsed — query may be empty of
 *     results or HTML shape changed
 *   DuckDuckGo: web_search failed: fetch failed
 *   Bing RSS: Bing RSS returned no RSS feed (HTML or an interstitial instead)
 *   Bing RSS: result set shares nothing with the query and points at junk hosts — refused …
 *
 * From this machine `html.duckduckgo.com` and `lite.duckduckgo.com` are unreachable, `mojeek.com`
 * serves a JS captcha, `search.brave.com` answers HTTP 429, `marginalia-search.com` serves a bot
 * check, and Bing RSS returns an unrelated (junk) feed the relevance guard correctly refuses.
 * **Bing HTML answers HTTP 200 with real result markup** — and every result link in it is a redirect
 * wrapper:
 *
 *   ## [Entgelttabelle TV-V 2026-2027 – Gehalt Stadtwerke](https://www.bing.com/ck/a?!&&p=b769…&u=a1aHR0cHM6Ly93d3cua29tbXVuYWxmb3J1bS5kZS9lbnRnZWx0YWJiZWxsZV90dl92LnBocA&ntb=1)
 *
 * `u=a1<BASE64URL>` carries the real URL. `parseBingHtml` looked for a plain `href="http…"`, so a
 * productive 200 KB SERP was reported as `no search hits parsed` — one string standing for three
 * different facts (empty results, bot interstitial, markup change).
 *
 * WHAT THIS ASSERTS (offline, no network, no fixtures on disk — the HTML is inline below)
 *
 *   (a) the wrapped links yield the DECODED real URLs, with their real titles and snippets;
 *   (b) a wrapper whose base64 payload is corrupt is SKIPPED — never emitted raw, never as a
 *       `bing.com/ck/a…` "candidate";
 *   (c) navigation/footer links are dropped and duplicate destinations collapse to one hit;
 *   (d) Bing's own "There are no results for …" page is reported as NO RESULTS FOR THIS QUERY, and a
 *       bot interstitial as an interstitial — neither as "HTML shape changed";
 *   (e) the chain still consults the other engines after a Bing page with no results, and its final
 *       error names each engine's outcome. (e) is CHAIN BEHAVIOUR, driven through `webSearch` itself
 *       with a stubbed `fetchImpl` plus a stub `browserSearch` — not a restatement of the ordering.
 *   (f) a result href whose separators are HTML-escaped (`&amp;u=a1…` — what the LIVE page writes
 *       today, measured 2026-10-04) decodes to its destination. Without it, a page Bing answers with
 *       ten results reads as `shape-changed`: ten `b_algo` blocks found, zero hits emitted.
 *   (g) the gallery fallback — the last-resort candidate source for a look/inspiration ask — reads a
 *       "visit site" anchor whose label is a ~650-character inline SVG and whose own attribute value
 *       contains a `>`. Without it both Awwwards sources report "no external site links on the page"
 *       for a 610 KB page holding 32 real candidate sites.
 *
 * REVERT PROOFS — every switch is read INSIDE the production function it restores, so each one
 * reddens its own assertion and leaves the others green. Each is asserted twice: once with the switch
 * OFF (the fix holds) and once with it ON (the pre-fix value is what the fix replaced).
 *
 *   CLASP_REVERT_BING_CK_UNWRAP=1            → (a),(b),(c) red  (decodeBingWrappedUrl)
 *   CLASP_REVERT_BING_NO_RESULTS=1           → (d) red          (classifyBingSerp)
 *   CLASP_REVERT_BING_INTERSTITIAL=1         → (d) red          (classifyBingSerp)
 *   CLASP_REVERT_BING_SHAPE_BYTES=1          → (d) red          (bingSerpOutcomeError)
 *   CLASP_REVERT_WEB_SEARCH_CHAIN_SUMMARY=1  → (e) red          (webSearch's summary builder)
 *   CLASP_REVERT_BING_ENTITY_UNESCAPE=1      → (f) red          (decodeBingWrappedUrl/resolveBingResultUrl)
 *   CLASP_REVERT_GALLERY_ANCHOR_WINDOW=1     → (g) red          (extractGalleryCandidates)
 *
 * NOTE on the shapes this group measures with the switch ON: the pre-fix reader emitted NOTHING from a
 * wrapped-link fixture (it saw only `bing.com` hrefs and dropped them as chrome), so the reverted
 * value asserted below is the EMPTY result — measured here, not assumed.
 */

import fs from "fs";
import path from "path";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/**
 * A SEPARATOR: real Bing markup escapes `&` as `\u0026`, so the fixture carries `\u0026` LITERALLY
 * (`String.raw`) exactly as the measured page did. A plain template literal would turn it into `&`
 * and stop exercising the shape that was measured.
 */
const AMP = String.raw`\u0026`;

const REAL_RESULT_ONE = "https://www.kommunalforum.de/entgelttabelle_tv_v.php";
const REAL_RESULT_TWO = "https://www.kommunalforum.de/entgelttabelle_tv_v.php?jahr=2026-2027";
/** microsoft.com is real SERP chrome — MEASURED as ordinary `b_algo` entries for many queries. */
const MICROSOFT_CHROME = "https://microsoft.com/windows/tips";

/**
 * The payloads are DERIVED from the destinations rather than transcribed. A hand-copied base64 blob is
 * exactly the kind of fixture that silently stops testing the fix: MEASURED while writing this group —
 * one mistyped character in the blob still decoded to a URL that LOOKED right
 * (`…/entgeltabbelle_tv_v.php`) and the parser emitted nothing, which read as a parser bug for a while.
 */
const b64url = (url: string): string =>
  Buffer.from(url, "utf8").toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const REAL_RESULT_ONE_B64 = b64url(REAL_RESULT_ONE);
const REAL_RESULT_TWO_B64 = b64url(REAL_RESULT_TWO);
const MICROSOFT_CHROME_B64 = b64url(MICROSOFT_CHROME);
/** `abc` is not a multiple of 4 base64 chars: `Buffer.from(…, "base64")` yields no bytes at all, so
 *  the payload never decodes to an http(s) URL and the result must be skipped. */
const CORRUPT_PAYLOAD = "abc";
const CORRUPT_TITLE = "Entgelttabelle TV-V 2026 kaputte Weiterleitung";

/** The saved SERP: two real wrapped results (one of them twice), plus a microsoft.com chrome entry. */
const BING_RESULTS_FIXTURE = `<!doctype html><html><head><title>Entgelttabelle TV-V 2026-2027 Stadtwerke - Search</title></head>
<body><form id="sb_form" action="/search"><input name="q" value="Entgelttabelle TV-V 2026-2027 Stadtwerke"></form>
<ol id="b_results">
  <li class="b_algo" data-id="i1">
    <h2><a href="https://www.bing.com/ck/a?!${AMP}${AMP}p=b7690e1c&u=a1${REAL_RESULT_ONE_B64}${AMP}ntb=1" h="ID=SERP,5100.1">Entgelttabelle TV-V 2026-2027 – Gehalt Stadtwerke</a></h2>
    <div class="b_caption"><p class="b_lineclamp2">Entgelttabelle TV-V 2026-2027 für Stadtwerke: Entgeltgruppen, Stufen und Zulagen der Versorgungsbetriebe.</p></div>
  </li>
  <li class="b_algo" data-id="i2">
    <h2><a href="https://www.bing.com/ck/a?!${AMP}${AMP}p=aa11bb22&u=a1${REAL_RESULT_TWO_B64}${AMP}ntb=1" h="ID=SERP,5101.1">TV-V Entgelttabelle 2026 mit Jahressonderzahlung</a></h2>
    <div class="b_caption"><p class="b_algoSlug">Die Tabelle für 2026 mit Jahressonderzahlung je Entgeltgruppe.</p></div>
  </li>
  <li class="b_algo" data-id="i1b">
    <h2><a href="https://www.bing.com/ck/a?!${AMP}${AMP}p=b7690e1c&u=a1${REAL_RESULT_ONE_B64}${AMP}ntb=1" h="ID=SERP,5102.1">Entgelttabelle TV-V 2026-2027 – Gehalt Stadtwerke</a></h2>
    <div class="b_caption"><p class="b_lineclamp2">Entgelttabelle TV-V 2026-2027 für Stadtwerke: Entgeltgruppen, Stufen und Zulagen der Versorgungsbetriebe.</p></div>
  </li>
  <li class="b_algo" data-id="i3">
    <h2><a href="https://www.bing.com/ck/a?!${AMP}${AMP}p=cc33dd44&u=a1${MICROSOFT_CHROME_B64}${AMP}ntb=1" h="ID=SERP,5103.1">Windows-Tipps – Microsoft Support</a></h2>
    <div class="b_caption"><p>Hilfe und Tipps zu Windows.</p></div>
  </li>
  <li class="b_algo" data-id="i4">
    <h2><a href="https://www.bing.com/ck/a?!${AMP}${AMP}p=ee55ff66&u=a1${CORRUPT_PAYLOAD}${AMP}ntb=1">${CORRUPT_TITLE}</a></h2>
    <div class="b_caption"><p>Ein Treffer, dessen Ziel sich nicht auflösen lässt.</p></div>
  </li>
  <li class="b_algo" data-id="i5">
    <h2><a href="https://www.bing.com/aclick?ld=e8xyz&u=a1${REAL_RESULT_TWO_B64}&v=1">Entgelttabelle 2026 als Anzeige</a></h2>
    <div class="b_caption"><p>Gesponserter Treffer ohne auflösbares Ziel.</p></div>
  </li>
  <li class="b_algo" data-id="i6">
    <h2><a href="/tv-v/2026/entgelttabelle">TV-V Entgelttabelle 2026 (relative Weiterleitung)</a></h2>
    <div class="b_caption"><p>Ein Treffer, dessen href keine absolute URL ist.</p></div>
  </li>
</ol>
<div id="b_context"><a href="/search?q=TV-V+Entgelt+2026">Weitere Ergebnisse</a></div>
<div id="b_footer"><a href="https://www.bing.com/search?q=Entgelttabelle">Bing Suche</a>
<a href="https://go.microsoft.com/fwlink/?linkid=2139052">Datenschutz und Cookies</a></div>
</body></html>`;

/**
 * The measured alternate outcome: with `&mkt=en-US&setlang=en&cc=US` added, a query that DID return
 * (junk) results made Bing answer this page instead — SERP chrome, ZERO `b_algo` blocks, and Bing's
 * own statement that the query has no results.
 */
const BING_NO_RESULTS_FIXTURE = `<!doctype html><html><head><title>Entgelttabelle TV-V 2026-2027 Stadtwerke - Search</title></head>
<body><form id="sb_form" action="/search"><input name="q"></form>
<ol id="b_results"><li class="b_no"><p>There are no results for <strong>Entgelttabelle TV-V 2026-2027 Stadtwerke</strong>.</p>
<p>Check your spelling or try different keywords.</p></li></ol>
<div id="b_footer"><a href="https://www.bing.com/search?q=Entgelttabelle">Bing Suche</a></div>
</body></html>`;

const BING_INTERSTITIAL_FIXTURE = `<!doctype html><html><head><title>Just a moment…</title></head>
<body><div class="challenge"><h1>Verify you are human</h1>
<p>Please complete the check to continue to your search.</p></div></body></html>`;

/**
 * A SECOND interstitial shape, and the one that isolates the fix: "are you a robot" is a bot-check
 * statement WITHOUT any of the captcha words the pre-fix detector looked for, so this fixture is
 * classified `interstitial` after the fix and `shape-changed` before it. (The first fixture is
 * classified `interstitial` by BOTH readers — it carries the word "challenge" — which is why the
 * revert proof below uses this one.)
 */
const BING_ROBOT_CHECK_FIXTURE = `<html><body><div class="b_content"><h1>Are you a robot?</h1>
<p>One last step before you continue.</p></div></body></html>`;

/** A SERP with no recognisable statement at all — the only case that IS a shape change. */
const BING_CHROME_ONLY_FIXTURE = `<html><body><ol id="b_results"><li class="b_algo"><div class="b_caption"><p>nur chrome</p></div></li></ol></body></html>`;

/** Plain markup: the shape that STILL must parse, so the fix is additive rather than a replacement. */
const BING_PLAIN_FIXTURE = `<ol id="b_results"><li class="b_algo"><h2><a href="https://craft.example/gallery">Craft Gallery</a></h2><div class="b_caption"><p>Beautiful UI patterns.</p></div></li></ol>`;

/** One DDG result card — the engine the chain MUST still consult after Bing has nothing. */
const DDG_FIXTURE = `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=${encodeURIComponent("https://docs.example/tv-v")}">TV-V Entgelttabelle Stadtwerke Dokumentation</a><a class="result__snippet">Die Entgelttabelle TV-V für Stadtwerke, Entgeltgruppen und Stufen.</a></div>`;

/** Bing's RSS representation — the backend that carries the run when every SERP channel is down. */
const BING_RSS_FIXTURE = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Entgelttabelle TV-V 2026-2027 Stadtwerke - Bing</title>
<item><title>Entgelttabelle TV-V 2026-2027 – Gehalt Stadtwerke</title>
<link>${REAL_RESULT_ONE}</link>
<description>Entgelttabelle TV-V 2026-2027 für Stadtwerke: Entgeltgruppen, Stufen und Zulagen.</description></item>
</channel></rss>`;

const QUERY = "Entgelttabelle TV-V 2026-2027 Stadtwerke";

/**
 * THE SAME SERP, ESCAPED THE WAY THE LIVE PAGE ESCAPES IT.
 *
 * MEASURED (2026-10-04, this machine, one HTTP 200 SERP): the live Bing page writes the wrapper's
 * separators as `&amp;` — `ck/a?!&amp;&amp;p=…&amp;u=a1…&amp;ntb=1` — where the fixture above (from a
 * page that used the literal `\u0026`) has no entity at all. Both spellings are the same link, and the
 * pre-fix decoder read only the second one: `parseBingHtml` matched all ten `b_algo` blocks, resolved
 * all ten `h2 > a` links, and emitted ZERO hits, because every href was then dropped as an undecodable
 * wrapper. The product symptom was "Bing returned its own no-results page … this is NOT a parser
 * failure" for a query Bing answers with ten results.
 */
const AMP_ESCAPED = "&amp;";
const BING_ENTITY_ESCAPED_FIXTURE = `<!doctype html><html><head><title>Entgelttabelle TV-V 2026-2027 Stadtwerke - Search</title></head>
<body><ol id="b_results">
  <li class="b_algo" data-id iid=SERP.5323>
    <h2 class=""><a target="_blank" href="https://www.bing.com/ck/a?!${AMP_ESCAPED}${AMP_ESCAPED}p=b7690e1c${AMP_ESCAPED}ptn=3${AMP_ESCAPED}ver=2${AMP_ESCAPED}u=a1${REAL_RESULT_ONE_B64}${AMP_ESCAPED}ntb=1" h="ID=SERP,5154.1">Entgelttabelle TV-V 2026-2027 – Gehalt Stadtwerke</a></h2>
    <div class="b_caption"><p class="b_lineclamp2">Entgelttabelle TV-V 2026-2027 für Stadtwerke: Entgeltgruppen, Stufen und Zulagen der Versorgungsbetriebe.</p></div>
  </li>
  <li class="b_algo" data-id iid=SERP.5324>
    <h2 class=""><a target="_blank" href="https://www.bing.com/ck/a?!${AMP_ESCAPED}${AMP_ESCAPED}p=aa11bb22${AMP_ESCAPED}u=a1${REAL_RESULT_TWO_B64}${AMP_ESCAPED}ntb=1" h="ID=SERP,5155.1">TV-V Entgelttabelle 2026 mit Jahressonderzahlung</a></h2>
    <div class="b_caption"><p class="b_algoSlug">Die Tabelle für 2026 mit Jahressonderzahlung je Entgeltgruppe.</p></div>
  </li>
</ol></body></html>`;

/**
 * THE AWWWARDS "VISIT SITE" ANCHOR, IN THE SHAPE THAT WAS MEASURED — and the reason the gallery
 * fallback returned nothing.
 *
 * Three properties, each of which the old reader got wrong, and all three are in this fixture because
 * all three are in the live page:
 *
 *   1. the opening tag spans several lines and its attributes contain a `>` INSIDE a quoted value
 *      (`data-action="click->visit-count#count"`), so a `[^>]*` attribute reader stops mid-tag;
 *   2. the closing `</a>` sits ~650 characters past the href, behind an inline SVG, where the old
 *      `{0,240}` body bound could not reach;
 *   3. the only short anchors on the page are platform/social hosts, which the hygiene rules correctly
 *      drop — so the extractor reported "no external site links on the page" for a page holding 32.
 */
const AWWWARDS_FIXTURE = `<div class="figure-rollover__right"><div class="figure-rollover__bts">
        <a
            class="figure-rollover__bt"
            href="https://edolus.com/"
            target="_blank"
            rel="noopener nofollow"
            data-controller="visit-count" data-visit-count-identifier-value="edolus" data-visit-count-type-value="submission"
            data-action="click->visit-count#count"
        >
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M10.8101 1.96222L0.726954 12.0453L1.66171 12.98L11.7449 2.89705L10.8101 1.96222Z" fill="currentColor"/><path d="M2.35547 4.23389H3.60156L5.4248 8.74463H5.4668L7.29 4.23389H8.53613L6.02051 10.5H4.87109L2.35547 4.23389Z" fill="currentColor"/><use xlink:href="https://www.awwwards.com/assets/redesign/images/sprite-icons.svg?v=3#external-link"></use></svg>
        </a>
        <a
            class="figure-rollover__bt"
            href="https://tengilemalamala.com/"
            target="_blank"
            rel="noopener nofollow"
            data-controller="visit-count" data-visit-count-identifier-value="tengile-malamala-collection"
            data-action="click->visit-count#count"
        >
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M10.8101 1.96222L0.726954 12.0453L1.66171 12.98L11.7449 2.89705L10.8101 1.96222Z" fill="currentColor"/><path d="M2.35547 4.23389H3.60156L5.4248 8.74463H5.4668L7.29 4.23389H8.53613L6.02051 10.5H4.87109L2.35547 4.23389Z" fill="currentColor"/><use xlink:href="https://www.awwwards.com/assets/redesign/images/sprite-icons.svg?v=3#external-link"></use></svg>
        </a>
</div></div>
<div class="footer"><a href="https://www.facebook.com/awwwards" target="_blank">Facebook</a>
<a href="https://www.instagram.com/awwwards" target="_blank">Instagram</a>
<a href="https://conference.awwwards.com/" target="_blank">Conference</a>
<a href="/sites/edolus">EDOLUS</a>
<a href="https://www.awwwards.com/assets/redesign/images/sprite-icons.svg?v=3#hamburger">icon</a>
<a href="mailto:hello@awwwards.com">Mail</a></div>`;

export async function runWebSearchCheck(checkFn: CheckFn): Promise<void> {
  const { parseBingHtml, classifyBingSerp, bingSerpOutcomeError, webSearch } = await import(
    "../core/research/web-search"
  );
  const { extractGalleryCandidates, GALLERY_SOURCES } = await import("../core/research/gallery-candidates");

  /** Run `fn` with one revert switch set; the environment is restored even if `fn` throws. */
  const withSwitch = async <T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const before = process.env[name];
    process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  };
  const reverted = <T>(name: string, fn: () => Promise<T>): Promise<T> => withSwitch(name, "1", fn);
  const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

  /**
   * FIXTURE PREFLIGHT. If a payload here were mistyped, every (a)/(b)/(c) assertion below would fail
   * for a reason that is not the parser, and the group would be lying about what it measures. So the
   * fixture verifies ITSELF first: each derived payload must decode back to its destination.
   */
  checkFn(
    "(0) the fixture's own base64url payloads decode back to their destinations (fixture preflight)",
    [
      [REAL_RESULT_ONE_B64, REAL_RESULT_ONE],
      [REAL_RESULT_TWO_B64, REAL_RESULT_TWO],
      [MICROSOFT_CHROME_B64, MICROSOFT_CHROME],
    ].every(
      ([payload, url]) =>
        Buffer.from(String(payload).replace(/-/g, "+").replace(/_/g, "/") + "==", "base64").toString("utf8") === url,
    ) && /a1[\w-]{20,}/.test(BING_RESULTS_FIXTURE),
    JSON.stringify({ one: REAL_RESULT_ONE_B64, two: REAL_RESULT_TWO_B64 }),
  );

  // ── (a) the DECODED real URLs, titles and snippets ──────────────────────────────────────────
  const hits = parseBingHtml(BING_RESULTS_FIXTURE);
  const byUrl = new Map(hits.map((hit) => [hit.url, hit]));
  const revertedHits = await reverted("CLASP_REVERT_BING_CK_UNWRAP", async () => parseBingHtml(BING_RESULTS_FIXTURE));
  checkFn(
    "(a) a wrapped `ck/a?…&u=a1<base64url>` link yields the DECODED url, its title and its snippet",
    hits.length === 2 &&
      byUrl.has(REAL_RESULT_ONE) &&
      byUrl.has(REAL_RESULT_TWO) &&
      /Entgelttabelle TV-V 2026-2027/.test(byUrl.get(REAL_RESULT_ONE)?.title || "") &&
      /Entgeltgruppen, Stufen und Zulagen/.test(byUrl.get(REAL_RESULT_ONE)?.snippet || "") &&
      /Jahressonderzahlung/.test(byUrl.get(REAL_RESULT_TWO)?.snippet || "") &&
      // The snippet must come from the adjacent description, not from the wrapper's own chrome.
      hits.every((hit) => hit.snippet.length > 20 && !/ck\/a|ntb=/i.test(hit.snippet)) &&
      // Nothing may carry the wrapper or its tracking parameters.
      hits.every((hit) => !/bing\.com|ck\/a|[?&]u=/i.test(hit.url)),
    JSON.stringify(hits),
  );
  checkFn(
    "(a) the DECODER is what produced them — reverted, the same fixture yields nothing at all",
    revertedHits.length === 0,
    JSON.stringify(revertedHits),
  );  checkFn(
    "(a) plain-markup SERPs still parse unchanged (additive, not a replacement)",
    (() => {
      const plain = parseBingHtml(BING_PLAIN_FIXTURE);
      return (
        plain.length === 1 &&
        plain[0].url === "https://craft.example/gallery" &&
        plain[0].title === "Craft Gallery" &&
        plain[0].snippet === "Beautiful UI patterns."
      );
    })(),
    JSON.stringify(parseBingHtml(BING_PLAIN_FIXTURE)),
  );

  // ── (b) a corrupt payload is SKIPPED, never emitted raw ─────────────────────────────────────
  checkFn(
    "(b) a wrapper whose base64 is corrupt is SKIPPED — no hit, and never the wrapper itself",
    !hits.some((hit) => hit.title === CORRUPT_TITLE) &&
      !hits.some((hit) => new RegExp(CORRUPT_PAYLOAD, "i").test(hit.url)) &&
      !hits.some((hit) => /bing\.com|ck\/a|aclick/i.test(hit.url)) &&
      hits.every((hit) => /^https?:\/\//i.test(hit.url)) &&
      hits.length === 2,
    JSON.stringify({ urls: hits.map((hit) => hit.url) }),
  );
  checkFn(
    "(b) the decoder is the ONLY thing that can read a payload — a WRAPPER-SHAPED href without one is skipped, never used as a plain link",
    // Two shapes prove the implementation choice rather than restating its outcome:
    //   i5 `bing.com/aclick?…` — an ad wrapper this code deliberately does not read; and
    //   i6 `/tv-v/2026/…` — a RELATIVE href, which the pre-fix "any href" pattern accepted verbatim.
    // Neither may become a hit, so the plain paths still require `https?://` and the wrapper paths
    // require a decodable payload.
    !hits.some((hit) => /Anzeige/.test(hit.title)) &&
      !hits.some((hit) => /relative Weiterleitung/.test(hit.title)) &&
      hits.every((hit) => /^https?:\/\//i.test(hit.url)) &&
      !JSON.stringify(hits).includes("ck/a?!") &&
      !JSON.stringify(hits).includes(CORRUPT_PAYLOAD),
    JSON.stringify({ hits, fixtureHasUnreadableWrapper: /aclick\?/.test(BING_RESULTS_FIXTURE) }),
  );

  // ── (c) navigation/footer dropped, duplicates collapsed ─────────────────────────────────────
  checkFn(
    "(c) microsoft.com chrome inside a result block is dropped (it is not a candidate to read)",
    !hits.some((hit) => /microsoft\.com/i.test(hit.url)) && !hits.some((hit) => /Windows-Tipps/.test(hit.title)),
    JSON.stringify(hits.map((hit) => hit.title)),
  );
  checkFn(
    "(c) two blocks wrapping the SAME destination collapse to one hit",
    hits.filter((hit) => hit.url === REAL_RESULT_ONE).length === 1 && new Set(hits.map((hit) => hit.url)).size === hits.length,
    JSON.stringify(hits.map((hit) => hit.url)),
  );
  checkFn(
    "(c) reverted, the wrapped results are dropped as bing.com chrome — the navigation rule alone cannot find them",
    revertedHits.length === 0 &&
      !revertedHits.some((hit) => /microsoft\.com/i.test(hit.url)),
    JSON.stringify(revertedHits.map((hit) => hit.url)),
  );

  // ── (d) three facts, three messages ─────────────────────────────────────────────────────────
  const noResultsHits = parseBingHtml(BING_NO_RESULTS_FIXTURE);
  const noResultsOutcome = classifyBingSerp(BING_NO_RESULTS_FIXTURE, noResultsHits);
  const noResultsError = bingSerpOutcomeError(noResultsOutcome, bytes(BING_NO_RESULTS_FIXTURE), noResultsHits);
  const revertedNoResults = await reverted("CLASP_REVERT_BING_NO_RESULTS", async () =>
    classifyBingSerp(BING_NO_RESULTS_FIXTURE, parseBingHtml(BING_NO_RESULTS_FIXTURE)),
  );
  checkFn(
    "(d) Bing's own empty-results page is reported as NO RESULTS FOR THIS QUERY, not as a shape change",
    noResultsHits.length === 0 &&
      noResultsOutcome === "no-results" &&
      /no-results page for this query/i.test(noResultsError) &&
      /NOT a parser failure/i.test(noResultsError) &&
      !/shape changed/i.test(noResultsError),
    JSON.stringify({ outcome: noResultsOutcome, error: noResultsError, reverted: revertedNoResults }),
  );
  checkFn(
    "(d) reverted, that page is NOT no-results — the two facts used to be one string",
    revertedNoResults !== "no-results",
    JSON.stringify({ reverted: revertedNoResults }),
  );
  const interstitialOutcome = classifyBingSerp(BING_INTERSTITIAL_FIXTURE, parseBingHtml(BING_INTERSTITIAL_FIXTURE));
  checkFn(
    "(d) a bot interstitial is its own outcome, with its own message and no empty-results wording",
    interstitialOutcome === "interstitial" &&
      /interstitial \(bot check\)/i.test(bingSerpOutcomeError(interstitialOutcome, bytes(BING_INTERSTITIAL_FIXTURE), [])) &&
      !/no-results page for this query/i.test(bingSerpOutcomeError(interstitialOutcome, bytes(BING_INTERSTITIAL_FIXTURE), [])),
    JSON.stringify({ outcome: interstitialOutcome }),
  );
  const robotOutcome = classifyBingSerp(BING_ROBOT_CHECK_FIXTURE, parseBingHtml(BING_ROBOT_CHECK_FIXTURE));
  const revertedRobotOutcome = await reverted("CLASP_REVERT_BING_INTERSTITIAL", async () =>
    classifyBingSerp(BING_ROBOT_CHECK_FIXTURE, parseBingHtml(BING_ROBOT_CHECK_FIXTURE)),
  );
  checkFn(
    "(d) a bot check that avoids the old captcha words is still an interstitial — and reverted it reverts to `shape-changed`",
    // The revert proof: this page carries "are you a robot" / "one last step" and NONE of
    // `captcha|challenge|bot.?detect|unusual traffic`, so the pre-fix classifier called it a markup
    // change. Measured, not assumed.
    robotOutcome === "interstitial" && revertedRobotOutcome === "shape-changed",
    JSON.stringify({ outcome: robotOutcome, reverted: revertedRobotOutcome }),
  );
  const shapeOutcome = classifyBingSerp(BING_CHROME_ONLY_FIXTURE, parseBingHtml(BING_CHROME_ONLY_FIXTURE));
  const shapeError = bingSerpOutcomeError(shapeOutcome, bytes(BING_CHROME_ONLY_FIXTURE), []);
  const revertedShapeError = await reverted("CLASP_REVERT_BING_SHAPE_BYTES", async () =>
    bingSerpOutcomeError("shape-changed", bytes(BING_CHROME_ONLY_FIXTURE), []),
  );
  checkFn(
    "(d) a real shape change says PARSED 0 RESULTS FROM N BYTES — the measurement that separates it from an empty page",
    shapeOutcome === "shape-changed" &&
      shapeError.includes(String(bytes(BING_CHROME_ONLY_FIXTURE))) &&
      /parsed 0 results from \d+ bytes/i.test(shapeError) &&
      !/no-results page/i.test(shapeError),
    JSON.stringify({ outcome: shapeOutcome, error: shapeError }),
  );
  checkFn(
    "(d) reverted, the shape-change message loses the byte count — the pre-fix wording",
    !/bytes/.test(revertedShapeError) && /HTML shape changed/i.test(revertedShapeError),
    JSON.stringify({ reverted: revertedShapeError }),
  );

  // ── (e) the chain consults the other engines, and its error NAMES each outcome ──────────────
  //
  // CHAIN BEHAVIOUR, driven through `webSearch`: a stubbed `fetchImpl` (Bing HTML → the no-results
  // page, Bing RSS → a feed, DDG → a real card or an unreachable engine) and a stub `browserSearch`
  // (Chromium's Bing → the same no-results page). No network is touched.
  const consulted: string[] = [];
  const ddgWins = await webSearch(QUERY, {
    fetchImpl: (async (url: string | URL) => {
      const target = String(url);
      consulted.push(target);
      if (/duckduckgo/i.test(target)) {
        return new Response(DDG_FIXTURE, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (/format=rss/i.test(target)) {
        return new Response(BING_RSS_FIXTURE, { status: 200, headers: { "content-type": "application/xml" } });
      }
      return new Response(BING_NO_RESULTS_FIXTURE, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch,
    maxResults: 5,
    seedUrls: [REAL_RESULT_ONE],
    browserSearch: async (opts: { query: string; engine: "duckduckgo" | "bing" }) => {
      consulted.push(`chromium:${opts.engine}`);
      return { engine: opts.engine, html: BING_NO_RESULTS_FIXTURE };
    },
  });
  checkFn(
    "(e) the chain keeps going past a Bing page with no results and returns the OTHER engine's hits",
    // Both Chromium engines answered "no results"; DDG's stub is what answers, and its decoded
    // destination reaches the caller.
    ddgWins.hits.length === 1 &&
      ddgWins.hits[0].url === "https://docs.example/tv-v" &&
      ddgWins.provider === "duckduckgo" &&
      consulted.some((entry) => entry.startsWith("chromium:duckduckgo")) &&
      consulted.some((entry) => entry.startsWith("chromium:bing")),
    JSON.stringify({ provider: ddgWins.provider, hits: ddgWins.hits, consulted }),
  );

  // The same chain with DDG unreachable as well: the fallback engines must still be consulted, in
  // order, and the RSS representation — the one Bing surface that cannot drift — is the one that saves
  // the run. This is the fall-through half of (e).
  const consultedFallback: string[] = [];
  const rssWins = await webSearch(QUERY, {
    fetchImpl: (async (url: string | URL) => {
      const target = String(url);
      consultedFallback.push(target);
      if (/duckduckgo/i.test(target)) throw new Error("fetch failed");
      if (/format=rss/i.test(target)) {
        return new Response(BING_RSS_FIXTURE, { status: 200, headers: { "content-type": "application/xml" } });
      }
      return new Response(BING_NO_RESULTS_FIXTURE, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch,
    maxResults: 5,
    seedUrls: [REAL_RESULT_ONE],
  });
  checkFn(
    "(e) with DDG unreachable too, the chain falls through to Bing RSS and returns its items",
    rssWins.hits.length === 1 &&
      rssWins.hits[0].url === "https://www.kommunalforum.de/entgelttabelle_tv_v.php" &&
      rssWins.provider === "bing-rss" &&
      consultedFallback.some((entry) => /format=rss/i.test(entry)),
    JSON.stringify({ provider: rssWins.provider, hits: rssWins.hits, consultedFallback }),
  );

  // Nothing answers except empty pages: every attempt must be named in the final error. The bare DDG
  // fetch is unreachable, Chromium's DDG engine answers a page it cannot parse, and Bing answers its
  // own empty-results page on BOTH of its channels — the product log's shape, engine by engine.
  const consultedAll: string[] = [];
  const everyEngineEmpty = await webSearch(QUERY, {
    fetchImpl: (async (url: string | URL) => {
      const target = String(url);
      consultedAll.push(target);
      if (/duckduckgo/i.test(target)) throw new Error("fetch failed");
      if (/format=rss/i.test(target)) {
        return new Response("<rss version='2.0'><channel><title>bing</title></channel></rss>", {
          status: 200,
          headers: { "content-type": "application/xml" },
        });
      }
      return new Response(BING_NO_RESULTS_FIXTURE, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch,
    seedUrls: [REAL_RESULT_ONE],
    browserSearch: async (opts: { query: string; engine: "duckduckgo" | "bing" }) => {
      consultedAll.push(`chromium:${opts.engine}`);
      return {
        engine: opts.engine,
        // The DDG engine gets the interstitial (its own bot page), Bing gets the empty-results page.
        html: opts.engine === "bing" ? BING_NO_RESULTS_FIXTURE : BING_INTERSTITIAL_FIXTURE,
      };
    },
  });
  /**
   * The error is normalised to `\n` before it is asserted on: a fixture written with CRLF line endings
   * puts `\r\n` in the message, and JavaScript's multiline `^` does NOT match after `\r\n` — MEASURED
   * here, where a `^Bing: …` predicate read as "engine not named" purely because of the carriage
   * return. Normalising is the check's business, not the product's.
   *
   * The predicates below deliberately anchor on ASCII substrings (`no-results page for this query`,
   * `interstitial (bot check)`) rather than on the full messages: those messages contain an em dash,
   * and a literal non-ASCII character in a predicate is one encoding round trip away from silently
   * never matching. Engine labels are matched by LINE prefix.
   */
  const emptyError = String(everyEngineEmpty.error || "").replace(/\r\n?/g, "\n");
  const errorLines = emptyError.split("\n");
  const lineOf = (prefix: string): string => errorLines.find((line) => line.startsWith(prefix)) || "";
  const chromiumLine = lineOf("Chromium: ");
  checkFn(
    "(e) total failure NAMES each engine's outcome — Chromium's two engines, DuckDuckGo, Bing RSS and Bing",
    everyEngineEmpty.hits.length === 0 &&
      chromiumLine.includes("duckduckgo:") &&
      chromiumLine.includes("captcha/bot") &&
      chromiumLine.includes("bing:") &&
      chromiumLine.includes("no-results page for this query") &&
      lineOf("DuckDuckGo: ").includes("fetch failed") &&
      lineOf("Bing RSS: ").length > 0 &&
      lineOf("Bing: ").includes("no-results page for this query") &&
      /engine outcome/i.test(errorLines[0] || "") &&
      consultedAll.length >= 4,
    JSON.stringify({
      consultedAll,
      error: emptyError.slice(0, 800),
      // Named so a red says WHICH engine outcome was missing, not just that one was.
      missing: [
        ["chromium-ddg-interstitial", chromiumLine.includes("duckduckgo:") && chromiumLine.includes("captcha/bot")],
        ["chromium-bing-no-results", chromiumLine.includes("bing:") && chromiumLine.includes("no-results page for this query")],
        ["ddg", lineOf("DuckDuckGo: ").includes("fetch failed")],
        ["bing-rss", lineOf("Bing RSS: ").length > 0],
        ["bing-no-results", lineOf("Bing: ").includes("no-results page for this query")],
        ["summary", /engine outcome/i.test(errorLines[0] || "")],
      ]
        .filter(([, ok]) => !ok)
        .map(([name]) => name),
    }),
  );

  /**
   * CHROMIUM DDG PARITY. The measured product log had Chromium's DDG engine fail with
   * `ERR_CONNECTION_TIMED_OUT`, but a Chromium-loaded DDG BOT PAGE has the same vocabulary problem the
   * Bing classifier was fixed for: `isCaptchaOrBlocked` only knew the old captcha words, so "Verify you
   * are human" was reported as a parse failure. The switch is read inside that function.
   */
  const ddgBot = await webSearch(QUERY, {
    fetchImpl: (async () => {
      throw new Error("fetch must not run: Chromium answered first");
    }) as unknown as typeof fetch,
    browserSearch: async (opts: { query: string; engine: "duckduckgo" | "bing" }) => ({
      engine: opts.engine,
      html: BING_INTERSTITIAL_FIXTURE,
    }),
  });
  const ddgBotError = String(ddgBot.error || "").replace(/\r\n?/g, "\n");
  const revertedDdgBotError = await reverted("CLASP_REVERT_DDG_BOT_VOCAB", async () =>
    String(
      (
        await webSearch(QUERY, {
          fetchImpl: (async () => {
            throw new Error("fetch must not run: Chromium answered first");
          }) as unknown as typeof fetch,
          browserSearch: async (opts: { query: string; engine: "duckduckgo" | "bing" }) => ({
            engine: opts.engine,
            html: BING_INTERSTITIAL_FIXTURE,
          }),
        })
      ).error || "",
    ).replace(/\r\n?/g, "\n"),
  );
  checkFn(
    "(e) a Chromium DDG bot page is called an interstitial, not `HTML shape changed` — and reverted it is not",
    ddgBot.hits.length === 0 &&
      ddgBotError.includes("duckduckgo: captcha/bot in Chromium SERP") &&
      !revertedDdgBotError.includes("captcha/bot") &&
      revertedDdgBotError.includes("no search hits parsed"),
    JSON.stringify({
      fixedLine: ddgBotError.split("\n").find((line) => line.startsWith("Chromium: ")) || "",
      revertedLine: revertedDdgBotError.split("\n").find((line) => line.startsWith("Chromium: ")) || "",
    }),
  );

  const revertedSummary = await reverted("CLASP_REVERT_WEB_SEARCH_CHAIN_SUMMARY", async () => {
    const bare = await webSearch(QUERY, {
      fetchImpl: (async () =>
        new Response(BING_NO_RESULTS_FIXTURE, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
    });
    return String(bare.error || "").replace(/\r\n?/g, "\n");
  });
  checkFn(
    "(e) the reverted summary is the pre-fix single sentence — no engine outcome survives it",
    revertedSummary.split("\n")[0] === "all search backends failed" &&
      /Do NOT invent URLs/.test(revertedSummary) &&
      // The fixed summary is a different first line, so this assertion distinguishes the two worlds.
      emptyError.split("\n")[0] !== "all search backends failed" &&
      /engine outcome/i.test(emptyError.split("\n")[0]),
    JSON.stringify({ revertedFirstLine: revertedSummary.split("\n")[0], fixedFirstLine: emptyError.split("\n")[0] }),
  );

  // ── (f) the LIVE escape shape: `&amp;` separators inside a wrapped result href ───────────────
  const escapedHits = parseBingHtml(BING_ENTITY_ESCAPED_FIXTURE);
  const escapedReverted = await reverted("CLASP_REVERT_BING_ENTITY_UNESCAPE", async () =>
    parseBingHtml(BING_ENTITY_ESCAPED_FIXTURE),
  );
  checkFn(
    "(f) a result href whose separators are HTML-escaped (`&amp;u=a1…`, the shape the live SERP uses) still decodes to its destination",
    escapedHits.length === 2 &&
      new Set(escapedHits.map((hit) => hit.url)).size === 2 &&
      escapedHits.some((hit) => hit.url === REAL_RESULT_ONE) &&
      escapedHits.some((hit) => hit.url === REAL_RESULT_TWO) &&
      escapedHits.every((hit) => !/bing\.com|&amp;|ck\/a/i.test(hit.url)),
    JSON.stringify({
      hits: escapedHits.map((hit) => hit.url),
      outcome: classifyBingSerp(BING_ENTITY_ESCAPED_FIXTURE, escapedHits),
    }),
  );
  checkFn(
    "(f) the entity normalisation is what produced them — reverted, the same page yields NOTHING (the measured product failure)",
    escapedReverted.length === 0 &&
      classifyBingSerp(BING_ENTITY_ESCAPED_FIXTURE, escapedReverted) === "shape-changed" &&
      // The fixture really does carry the escaped spelling, and really does carry the blocks a
      // parser would have to be blind to miss: without both, (f) above would pass for the wrong reason.
      /&amp;u=a1/.test(BING_ENTITY_ESCAPED_FIXTURE) &&
      (BING_ENTITY_ESCAPED_FIXTURE.match(/class="b_algo"/g) || []).length === 2,
    JSON.stringify({ reverted: escapedReverted.length, outcome: classifyBingSerp(BING_ENTITY_ESCAPED_FIXTURE, escapedReverted) }),
  );

  // ── (g) the gallery fallback's anchor shape — the last-resort candidate source ───────────────
  const awwwards = GALLERY_SOURCES[0];
  /**
   * FIXTURE PREFLIGHT, the same doctrine as (0): if the candidate anchors were merely short-bodied,
   * this group would pass while measuring nothing — the old `{0,240}` bound would find them too, and
   * the revert arm below would be green for the wrong reason. MEASURED on the live page: the closing
   * `</a>` sits 652 characters past the href. So the fixture proves its own shape first.
   */
  const labelGaps = ["https://edolus.com/", "https://tengilemalamala.com/"].map((href) => {
    const at = AWWWARDS_FIXTURE.indexOf(`href="${href}"`);
    const close = AWWWARDS_FIXTURE.indexOf("</a>", at);
    return close - at;
  });
  checkFn(
    "(g) the fixture's own candidate anchors are body-long, like the measured page (fixture preflight)",
    labelGaps.length === 2 && labelGaps.every((gap) => gap > 400),
    JSON.stringify({ labelGaps }),
  );
  const galleryHits = extractGalleryCandidates(AWWWARDS_FIXTURE, awwwards, 12);
  const galleryReverted = await reverted("CLASP_REVERT_GALLERY_ANCHOR_WINDOW", async () =>
    extractGalleryCandidates(AWWWARDS_FIXTURE, awwwards, 12),
  );
  checkFn(
    "(g) a gallery 'visit site' anchor is found even when its label is a ~650-char inline SVG and its own attribute value contains `>`",
    galleryHits.length === 2 &&
      galleryHits[0].url === "https://edolus.com" &&
      galleryHits[1].url === "https://tengilemalamala.com" &&
      // A label that cannot be read is NOT invented: the host stands in for it.
      galleryHits.every((candidate) => candidate.title === new URL(candidate.url).hostname) &&
      // And the hygiene rules still hold on the same page.
      !galleryHits.some((candidate) => /facebook|instagram|conference\.awwwards|mailto/i.test(candidate.url)),
    JSON.stringify(galleryHits),
  );
  checkFn(
    "(g) the label window is what found them — reverted, the same page reports 'no external site links' (the measured product failure)",
    galleryReverted.length === 0,
    JSON.stringify({ reverted: galleryReverted.length, fixed: galleryHits.length }),
  );

  // ── (e) source contract: the Electron SERP loader names its own failure ─────────────────────
  //
  // `src/main/web-search-browser.ts` cannot be imported here — it pulls in `electron`, which is only
  // present in the packaged app — so this half is a SOURCE CONTRACT, stated as such rather than
  // dressed up as a behaviour test. It fails if the engine label, the failure kind, or the revert
  // switch goes away; the switch is read INSIDE `browserNavigationFailure`, which the app drives.
  let browserSource = "";
  try {
    // `__dirname`-relative, like `runNoRigidSteeringCheck` in smoke4: the group must read the same
    // source whether it is run from the repo root or from `prototype/run-single-group.cjs`.
    browserSource = fs.readFileSync(path.join(__dirname, "../../src/main/web-search-browser.ts"), "utf8");
  } catch {
    browserSource = "";
  }
  const navFnAt = browserSource.indexOf("function browserNavigationFailure(");
  const navFn = navFnAt < 0 ? "" : browserSource.slice(navFnAt, navFnAt + 900);
  checkFn(
    "(e) a failed Chromium navigation names the engine and the failure KIND (source contract — electron is not loadable here)",
    navFnAt > 0 &&
      /engine unreachable/.test(navFn) &&
      /browserNavigationFailure\(engine, loadUrl, error\)/.test(browserSource) &&
      // And it carries NO revert switch: this module imports Electron at module scope, so a check can
      // never load it and a switch here would redden nothing (the §22 lesson). The assertion is that
      // nobody re-adds one hoping it proves something.
      !/CLASP_REVERT_BROWSER_NAV_REASON/.test(navFn),
    JSON.stringify({ navFnAt, chars: browserSource.length, hasKind: /engine unreachable/.test(navFn) }),
  );
}

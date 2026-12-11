/**
 * VENUE CAPABILITY PROBE — what can each research venue actually give us?
 *
 * Reachability (200 vs 403) says whether we can open a venue. It does not say what the venue is
 * USEFUL for: a page of outbound links yields candidates, a page with inline CSS and custom
 * properties yields design tokens, a page of <pre> blocks yields snippets, and a page of <img>
 * yields visual references. Those are different products needing different handling.
 *
 * This probe measures, per venue, what is on the page and what could be extracted from it, so the
 * catalog can record a capability instead of a hope. It writes JSON; it never guesses.
 *
 *   node scripts/design-dna/venue-capability.cjs [--out=<file>]
 */
const fs = require("fs");
const path = require("path");

const HERE = __dirname;
const ROOT = path.resolve(HERE, "..", "..");
const arg = (name, fallback = "") => {
  const hit = process.argv.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const CATALOG = JSON.parse(fs.readFileSync(path.join(HERE, "venues.json"), "utf8"));
const OUT = arg("out", path.join(ROOT, "research", "design-dna", "venue-capability.json"));
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const count = (text, re) => (text.match(re) || []).length;

/** Hosts that appear on every page and are never the thing being pointed at. */
const NON_SITE =
  /^(?:www\.)?(?:google|googleusercontent|gstatic|apple|adobe|microsoft|facebook|fb\.com|instagram|twitter|x|pinterest|youtube|youtu|linkedin|tiktok|discord|reddit|medium|substack|bsky\.app|threads|whatsapp|telegram|github|gitlab|npmjs|vercel|netlify|cloudflare|sentry|shopify|typekit|fonts|fontawesome|unsplash|pexels|shutterstock|creativecommons|w3\.org|schema\.org|amazon|bing|duckduckgo|mozilla|wikipedia|recaptcha|doubleclick|hotjar|segment|intercom|hubspot|mailchimp|cookiebot|onetrust|usercentrics)\b/i;

const ASSET = /\.(css|js|mjs|png|jpe?g|svg|webp|avif|gif|ico|woff2?|ttf|mp4|webm|pdf|xml|rss)(\?|#|$)/i;

async function measure(url) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: AbortSignal.timeout(25_000),
    });
    const html = await res.text();
    const anchors = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)].map((m) => m[1]);
    let host = "";
    try {
      host = new URL(res.url || url).hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      /* ignore */
    }
    const external = new Set();
    for (const href of anchors) {
      if (!/^https?:\/\//i.test(href)) continue;
      try {
        const h = new URL(href).hostname.replace(/^www\./i, "").toLowerCase();
        if (h === host || NON_SITE.test(h) || ASSET.test(href)) continue;
        external.add(h);
      } catch {
        /* ignore */
      }
    }
    const inlineStyle = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].reduce(
      (n, m) => n + m[1].length,
      0,
    );
    const titleMatch = /<title[^>]*>([\s\S]{0,120}?)<\/title>/i.exec(html);
    return {
      ok: true,
      status: res.status,
      finalUrl: res.url || url,
      bytes: html.length,
      title: ((titleMatch && titleMatch[1]) || "").trim(),
      anchors: anchors.length,
      externalHosts: external.size,
      externalSample: [...external].slice(0, 5),
      inlineStyleBytes: inlineStyle,
      stylesheetLinks: count(html, /<link\b[^>]*rel=["']?stylesheet/gi),
      preBlocks: count(html, /<pre\b/gi),
      codeBlocks: count(html, /<code\b/gi),
      images: count(html, /<img\b/gi),
      videos: count(html, /<(?:video|source)\b/gi),
      customProps: count(html, /--[a-z0-9-]+\s*:/gi),
      jsonLd: count(html, /application\/ld\+json/gi),
      apiHints: count(html, /\/api\/|\.json(?=["'?\s])/gi),
    };
  } catch (err) {
    const cause = err && err.cause ? err.cause : err;
    return { ok: false, error: (cause && cause.code) || (cause && cause.message) || String(err) };
  }
}

/** Which products this venue can actually yield, from the measured signals. */
function products(m) {
  if (!m.ok) return ["unreachable"];
  const out = [];
  if (m.externalHosts >= 8) out.push("candidates");
  else if (m.externalHosts > 0) out.push("candidates(few)");
  if (m.inlineStyleBytes > 2000 || m.customProps >= 10 || m.stylesheetLinks > 0) out.push("css");
  if (m.preBlocks > 0 || m.codeBlocks >= 5) out.push("snippets");
  if (m.images >= 20) out.push("visual");
  if (m.jsonLd > 0) out.push("structured-data");
  if (m.anchors < 5) out.push("js-shell(nothing to read)");
  return out;
}

(async () => {
  const results = [];
  for (const venue of CATALOG.venues) {
    const url = (venue.listings && venue.listings[0]) || "";
    if (!url) {
      results.push({ id: venue.id, name: venue.name, kind: venue.kind, ok: false, error: "no listing url", products: [] });
      console.log(venue.id.padEnd(22) + " FAIL no listing url");
      continue;
    }
    const m = await measure(url);
    const row = Object.assign(
      { id: venue.id, name: venue.name, kind: venue.kind, declared: venue.evidenceClass, url },
      m,
      { products: products(m) },
    );
    results.push(row);
    if (m.ok) {
      const head =
        m.status + " " + Math.round(m.bytes / 1024) + "KB anchors=" + m.anchors +
        " ext=" + m.externalHosts + " css=" + m.inlineStyleBytes +
        " pre=" + m.preBlocks + " code=" + m.codeBlocks + " img=" + m.images +
        " => " + (row.products.join(", ") || "nothing");
      console.log(venue.id.padEnd(22) + " " + head);
    } else {
      console.log(venue.id.padEnd(22) + " FAIL " + m.error);
    }
  }

  const summary = {
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    note:
      "What each venue can GIVE, measured from its own bytes. candidates = the page points at other " +
      "sites (a discovery surface); css = inline styles or custom properties are readable; " +
      "snippets = <pre>/<code> blocks exist; visual = image-led. Reachability alone does not say this.",
    venues: results,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(summary, null, 2), "utf8");
  console.log("\nwrote " + OUT + " (" + results.length + " venues)");
})();

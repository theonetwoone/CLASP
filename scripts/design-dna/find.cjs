/**
 * FIND — candidate discovery for ANY design ask.
 *
 * Turns a free-text ask into selection constraints, picks the venues those constraints belong to,
 * harvests candidates from their listing pages, scores each candidate against the ask, and resolves
 * the shortlist to the real site URLs. Read-only and in-memory: nothing bulky is stored.
 *
 * A gallery listing is a LEAD (CLASP evidence class `aggregator`), never evidence of a design. This
 * tool's whole job is to produce a ranked, explained shortlist for a human or model to open and
 * measure — it never claims a candidate looks like anything.
 *
 * Usage:
 *   node scripts/design-dna/find.cjs --ask="cinematic WebGL product story, dark, sound design" \
 *        [--tags=webgl,gsap] [--venues=awwwards,webgpu-showcase] [--limit=12] [--pages=2] [--no-resolve]
 *
 * Output: research/design-dna/candidates/<ask-slug>.{json,md}
 */
const fs = require("fs");
const path = require("path");

const { TOOLS, PROJECT, OUTROOT, inProject } = require("./_paths.cjs");

const ROOT = PROJECT;
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const hasFlag = (n) => process.argv.includes(`--${n}`);
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* --------------------------------------------------------------- ask → kind */

/**
 * What KIND of thing is being asked for? A finder hard-wired to "website" silently answers the wrong
 * question for a 3D-asset, typeface or dataset ask — and a finder hard-wired to one gallery answers
 * every website ask from one pool. Kind is inferred from the ask and can be forced with --kind=.
 */
const KIND_MAP = [
  { kind: "asset-3d", words: ["3d model", "3d models", "glb", "gltf", "usdz", "fbx", "mesh", "low-poly", "lowpoly", "game-ready", "game ready", "asset pack", "3d asset", "3d assets"] },
  { kind: "texture", words: ["texture", "textures", "hdri", "hdris", "pbr", "material pack", "tiling", "environment map"] },
  { kind: "typeface", words: ["font", "fonts", "typeface", "type family", "typeface pairing", "variable font", "type system"] },
  { kind: "audio", words: ["sfx", "sound effect", "sound effects", "music track", "ambience", "ambient sound", "audio"] },
  { kind: "video", words: ["footage", "b-roll", "broll", "video clip", "stock video", "video loop"] },
  { kind: "photo", words: ["photo", "photos", "photography", "stock photo", "image library"] },
  { kind: "icon", words: ["icon", "icons", "icon set", "pictogram", "symbol set"] },
  { kind: "data", words: ["dataset", "datasets", "csv", "statistics", "data source", "open data", "time series"] },
  { kind: "academic", words: ["paper", "papers", "study", "studies", "research paper", "benchmark", "literature", "preprint", "peer-reviewed"] },
  { kind: "product", words: ["furniture", "chair", "lamp", "product design", "industrial design", "hardware", "appliance"] },
  // Brand, app and motion asks used to fall through to "website" and get answered from web
  // galleries. They are placed BEFORE website so a brand-identity ask is not answered with
  // landing-page galleries, and `motion` sits after it so a site ask that merely mentions an
  // animation still routes to site venues.
  { kind: "brand", words: ["brand", "branding", "brand identity", "brand guidelines", "brand guide", "brand system", "rebrand", "visual identity", "identity system", "logo", "logotype", "style guide", "styleguide", "wordmark"] },
  { kind: "app", words: ["app ui", "app design", "app screen", "app screens", "app flow", "app flows", "app dev", "app development", "app", "apps", "mobile ui", "mobile app", "ios app", "android app", "application ui", "native app", "onboarding flow", "dashboard", "checkout flow", "paywall"] },
  { kind: "technique", words: ["how to", "tutorial", "technique", "mechanism", "shader code", "codepen", "implementation", "source code"] },
  { kind: "website", words: ["website", "site", "web design", "landing page", "homepage", "portfolio", "web experience", "webgl site", "e-commerce", "ecommerce"] },
  { kind: "motion", words: ["motion", "animation", "animated", "micro-interaction", "micro interaction", "transition", "easing", "scroll animation", "60fps", "movement"] },
];

function inferKinds(ask, forced) {
  if (forced) return forced.split(",").map((s) => s.trim()).filter(Boolean);
  const text = String(ask || "").toLowerCase();
  const kinds = KIND_MAP.filter((k) => k.words.some((w) => text.includes(w))).map((k) => k.kind);
  // "3d" alone is ambiguous (a WebGL site is not a model library): it is NOT treated as asset-3d.
  if (!kinds.length) return ["website"];
  return Array.from(new Set(kinds));
}

/* ----------------------------------------------------------- ask → constraints */

const CONSTRAINT_MAP = [
  { id: "webgl-3d", words: ["webgl", "3d", "shader", "glsl", "three", "threejs", "gpu", "r3f", "model"], tags: ["webgl", "three-js", "glsl", "3d"], why: "the ask names real-time 3D or shaders" },
  { id: "cinematic", words: ["cinematic", "immersive", "film", "filmic", "trailer", "atmospheric", "epic"], tags: ["storytelling", "animation", "3d", "video"], why: "the ask wants a film-like, atmospheric experience" },
  { id: "sound", words: ["sound", "audio", "music", "sonic"], tags: ["sound", "music"], why: "the ask includes sound design" },
  { id: "video-led", words: ["video", "footage", "reel", "showreel"], tags: ["video"], why: "the ask is carried by video" },
  { id: "minimal", words: ["minimal", "quiet", "calm", "whitespace", "white space", "restrained", "sparse", "clean"], tags: ["minimal", "swiss-style"], why: "the ask wants restraint" },
  { id: "editorial", words: ["editorial", "magazine", "print", "journal", "longform", "long-form", "essay", "publishing"], tags: ["typography", "editorial", "culture"], why: "the ask is editorial in form" },
  { id: "typography", words: ["type", "typography", "font", "typeface", "lettering", "specimen"], tags: ["typography"], why: "the ask is type-led" },
  { id: "brutalist", words: ["brutalist", "brutalism", "raw", "harsh", "anti-design", "loud", "aggressive"], tags: ["brutalism"], why: "the ask wants a raw, confrontational surface" },
  { id: "luxury", words: ["luxury", "premium", "elegant", "high-end", "refined", "couture"], tags: ["fashion", "photography", "minimal"], why: "the ask wants a premium register" },
  { id: "playful", words: ["playful", "fun", "colorful", "colourful", "bold", "joyful", "quirky"], tags: ["animation", "interaction-design"], why: "the ask is playful" },
  { id: "corporate", words: ["corporate", "finance", "financial", "bank", "b2b", "enterprise", "institutional", "legal", "insurance", "capital"], tags: ["technology", "corporate", "minimal"], why: "the ask is a conservative institution" },
  { id: "saas-product", words: ["saas", "product", "startup", "platform", "dashboard", "app"], tags: ["technology", "e-commerce"], why: "the ask is a product/software site" },
  { id: "commerce", words: ["ecommerce", "e-commerce", "shop", "store", "retail", "commerce", "checkout"], tags: ["e-commerce", "fashion"], why: "the ask is commerce" },
  { id: "architecture", words: ["architecture", "architect", "practice", "interior", "furniture", "design studio", "atelier"], tags: ["architecture", "design"], why: "the ask is an architecture/design practice" },
  { id: "portfolio", words: ["portfolio", "personal site", "showcase", "cv", "resume"], tags: ["portfolio"], why: "the ask is a portfolio" },
  { id: "agency", words: ["agency", "studio", "collective"], tags: ["agency", "design"], why: "the ask is a studio/agency" },
  { id: "dark", words: ["dark", "black", "night", "noir"], tags: ["dark-mode"], why: "the ask is dark-based" },
  { id: "motion-scroll", words: ["scroll", "parallax", "horizontal", "pinned", "sticky", "scrollytelling"], tags: ["scroll-animation", "horizontal-scroll", "parallax"], why: "the ask is scroll-driven" },
  { id: "cursor", words: ["cursor", "pointer"], tags: ["custom-cursor"], why: "the ask includes a custom cursor" },
  { id: "transition", words: ["transition", "page transition", "route"], tags: ["page-transition"], why: "the ask includes page transitions" },
  { id: "campaign", words: ["campaign", "launch", "activation", "promo", "experience"], tags: ["storytelling", "interaction-design"], why: "the ask is a campaign/experience" },
  { id: "culture", words: ["museum", "gallery", "culture", "art", "exhibition", "festival", "theatre", "theater"], tags: ["culture", "art"], why: "the ask is cultural" },
  { id: "hospitality", words: ["hotel", "restaurant", "travel", "resort", "hospitality", "food"], tags: ["travel", "food-drink"], why: "the ask is hospitality/travel" },
  { id: "sport", words: ["sport", "athletic", "football", "running", "fitness"], tags: ["sports"], why: "the ask is sports" },
  { id: "ai-tech", words: ["ai", "artificial intelligence", "infrastructure", "compute", "data", "cyber", "security"], tags: ["artificial-intelligence", "technology"], why: "the ask is AI/infrastructure" },
  { id: "sound-off", words: ["no webgl", "no 3d", "text-only", "lightweight", "fast", "accessible"], tags: ["minimal", "typography"], why: "the ask constrains weight (borrow the restraint, not the spectacle)" },
];

/**
 * EXCLUSIONS — an ask states what it does NOT want as often as what it does, and a naive keyword
 * match turns "no webgl" into a positive webgl constraint. Polarity is part of the constraint.
 */
const EXCLUSION_MAP = [
  { words: ["no webgl", "without webgl", "webgl-free", "no shader", "no 3d", "without 3d", "no three"], tags: ["webgl", "three-js", "glsl", "3d"], why: "the ask excludes real-time 3D" },
  { words: ["no video", "without video", "no footage"], tags: ["video"], why: "the ask excludes video" },
  { words: ["no sound", "without sound", "no audio", "muted", "silent"], tags: ["sound", "music"], why: "the ask excludes audio" },
  { words: ["no animation", "without animation", "static", "no motion"], tags: ["animation", "scroll-animation", "micro-interactions"], why: "the ask excludes motion" },
  { words: ["lightweight", "fast", "performant", "accessible", "text-only", "plain html", "no javascript"], tags: ["webgl", "three-js", "glsl", "3d", "video"], why: "the ask constrains page weight" },
];

function deriveExclusions(ask) {
  const text = String(ask || "").toLowerCase();
  return EXCLUSION_MAP.filter((e) => e.words.some((w) => text.includes(w))).map((e) => ({ tags: e.tags, why: e.why, matchedWords: e.words.filter((w) => text.includes(w)) }));
}

/** Word-boundary match: "restrained" must not satisfy "ai", "3d" must not satisfy "3ds". */
function mentions(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(text);
}

function deriveConstraints(ask, extraTags, exclusions) {
  const text = String(ask || "").toLowerCase();
  const banned = new Set(exclusions.flatMap((e) => e.tags));
  const out = [];
  for (const c of CONSTRAINT_MAP) {
    const hit = c.words.filter((w) => mentions(text, w));
    if (!hit.length) continue;
    const tags = c.tags.filter((t) => !banned.has(t));
    if (!tags.length) continue; // every tag this constraint would add is excluded by the ask
    out.push({ id: c.id, tags, why: c.why, matchedWords: hit, source: "ask" });
  }
  for (const t of extraTags) out.push({ id: `explicit:${t}`, tags: [t.toLowerCase()], why: "passed with --tags", matchedWords: [t], source: "flag" });
  if (!out.length) {
    out.push({ id: "open", tags: ["minimal", "typography", "animation"], why: "no constraint words recognised — falling back to broadly transferable craft tags; refine the ask for a sharper shortlist", matchedWords: [], source: "fallback" });
  }
  return out;
}

/* -------------------------------------------------------------- venue harvest */

/**
 * Venue selection. Two rules keep this from collapsing into one domain:
 *  1. Only venues that serve the inferred kind(s) are eligible.
 *  2. When nothing scores, fall back by DIVERSITY — the best venue from each distinct venue type —
 *     instead of a fixed shortlist that would make every ask return the same pool.
 */
function pickVenues(venues, constraints, only, kinds) {
  if (only.length) return venues.filter((v) => only.includes(v.id));
  // The FIRST inferred kind is the artifact type (a model, a font, a site). Secondary kinds are the
  // subject (furniture, finance). A press venue writing ABOUT furniture is not a source of models, so
  // the artifact kind leads: venues must serve it, with the subject kind only used to score.
  const artifactKind = kinds[0];
  const eligible = venues.filter((v) => (v.kinds || ["website"]).includes(artifactKind));
  const pool = eligible.length ? eligible : venues.filter((v) => (v.kinds || ["website"]).some((k) => kinds.includes(k)));
  const wanted = new Set(constraints.flatMap((c) => c.tags));
  const scored = pool
    .map((v) => {
      const overlap = (v.best_for || []).filter((f) => wanted.has(f) || [...wanted].some((w) => f.includes(w) || w.includes(f)));
      return { v, score: overlap.length };
    })
    .sort((a, b) => b.score - a.score);

  const chosen = [];
  const seen = new Set();
  // One per venue type first: this is the anti-lock guard.
  for (const s of scored) {
    if (chosen.length >= 4) break;
    if (seen.has(s.v.kind)) continue;
    seen.add(s.v.kind);
    chosen.push(s.v);
  }
  // Then fill by relevance, still capped overall.
  for (const s of scored) {
    if (chosen.length >= 6) break;
    if (chosen.includes(s.v)) continue;
    chosen.push(s.v);
  }
  return chosen.length ? chosen : pool.slice(0, 4);
}

async function getText(url) {
  const res = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" }, redirect: "follow" });
  return { status: res.status, text: await res.text(), finalUrl: res.url };
}

const unescapeHtml = (s) =>
  String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/**
 * Awwwards listing pages carry a full per-card JSON payload in
 * `data-collectable-model-value` (HTML-escaped): slug, title, createdAt and the gallery's own
 * technology/subject tags. That is the machine-readable candidate index — no DOM scraping needed.
 */
function parseAwwwardsListing(html, venueUrl, inheritedTag) {
  const cards = [];
  const seen = new Set();
  for (const m of html.matchAll(/data-collectable-model-value="([^"]+)"/g)) {
    let model;
    try {
      model = JSON.parse(unescapeHtml(m[1]));
    } catch {
      continue;
    }
    const slug = model.slug || model.collectableIdentifier;
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const tags = Array.isArray(model.tags) ? model.tags.map(String) : [];
    if (inheritedTag && !tags.some((t) => t.toLowerCase() === inheritedTag)) tags.push(inheritedTag);
    cards.push({
      slug,
      title: String(model.title || model.collectableTitle || slug),
      createdAt: model.createdAt ? model.createdAt * 1000 : 0,
      tags,
      tagInherited: !!inheritedTag,
      galleryUrl: `https://www.awwwards.com/sites/${slug}`,
      foundAt: venueUrl,
    });
  }
  if (!cards.length) {
    // Fallback: slug links only (the payload attribute can change between gallery revisions).
    for (const m of html.matchAll(/href="\/sites\/([a-z0-9-]+)"/g)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      cards.push({
        slug: m[1],
        title: m[1].replace(/-/g, " "),
        createdAt: 0,
        tags: inheritedTag ? [inheritedTag] : [],
        tagInherited: !!inheritedTag,
        galleryUrl: `https://www.awwwards.com/sites/${m[1]}`,
        foundAt: venueUrl,
      });
    }
  }
  return cards;
}

/** Generic listing adapter: candidate SITES linked from a directory/curated venue (host-level dedupe). */
function parseGenericListing(html, venueUrl) {
  const host = (() => {
    try {
      return new URL(venueUrl).host;
    } catch {
      return "";
    }
  })();
  const out = [];
  const seen = new Set();
  const skip = /(awwwards|twitter|x\.com|instagram|facebook|linkedin|youtube|github|patreon|behance|dribbble|tiktok|cdn|fonts\.|googletagmanager|google-analytics|mailchimp|squarespace|shopify\.com\/[^/]*$)/i;
  for (const m of html.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    let u;
    try {
      u = new URL(m[1]);
    } catch {
      continue;
    }
    if (u.host === host || skip.test(u.host)) continue;
    if (seen.has(u.host)) continue; // one candidate per site, not per deep link
    const label = unescapeHtml(String(m[2]).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
    seen.add(u.host);
    out.push({
      slug: u.host.replace(/^www\./, ""),
      title: label.slice(0, 80) || u.host,
      url: `https://${u.host}/`,
      createdAt: 0,
      tags: [],
      galleryUrl: venueUrl,
      foundAt: venueUrl,
      external: true,
    });
  }
  return out.slice(0, 120);
}

/**
 * Internal-listing adapter: for asset/type/dataset libraries the candidate IS a page on the same
 * host (a model, a font family, a texture), not an outbound link. Taking only external anchors would
 * make every library venue look empty.
 */
function parseInternalListing(html, venueUrl) {
  let base;
  try {
    base = new URL(venueUrl);
  } catch {
    return [];
  }
  const depth = base.pathname.replace(/\/$/, "").split("/").filter(Boolean).length;
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/<a[^>]+href="(\/[^"#?]*)"[^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
    let u;
    try {
      u = new URL(m[1], venueUrl);
    } catch {
      continue;
    }
    if (u.host !== base.host) continue;
    const segs = u.pathname.replace(/\/$/, "").split("/").filter(Boolean);
    if (segs.length <= depth) continue; // a listing/among-siblings link, not a detail page
    if (/(^page$|^tag$|^search$|^login$|^signup$|^cart$|^about$|^contact$|^faq$|^terms$|^privacy$|^blog$|^api$)/i.test(segs[segs.length - 1])) continue;
    const key = u.pathname;
    if (seen.has(key)) continue;
    // Card labels are often an image only — fall back to alt text, then to the slug. Requiring text
    // silently discarded every image-card library (measured: Quaternius returned 0 candidates).
    const text = unescapeHtml(String(m[2]).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
    const alt = unescapeHtml((String(m[2]).match(/alt="([^"]+)"/) || [])[1] || "");
    const label = text || alt || segs[segs.length - 1].replace(/[-_]/g, " ").replace(/\.html?$/, "");
    if (label.length < 3) continue;
    seen.add(key);
    out.push({ slug: u.host.replace(/^www\./, "") + key, title: label.slice(0, 80), url: u.href, createdAt: 0, tags: [], galleryUrl: u.href, foundAt: venueUrl, external: true, internal: true });
  }
  return out.slice(0, 120);
}

/**
 * Venues whose candidates live on their OWN host (a model, a font family, a texture, a paper) rather
 * than being an outbound link. Everything else is treated as a gallery/directory of external sites.
 * Overridable per venue with `candidateMode` in venues.json.
 */
const INTERNAL_MODE_VENUES = new Set([
  "polyhaven", "ambientcg", "quaternius", "kenney", "sketchfab-cc0", "google-fonts", "fontshare",
  "open-foundries", "future-fonts", "freesound", "pixabay-media", "unsplash-pexels", "iconify",
  "ourworldindata", "arxiv", "fontsinuse",
]);

/** A listing is a lead; a shortlist drawn from ONE venue is a narrow sample, so say so out loud. */
function diversify(ranked, limit) {
  const cap = Math.max(2, Math.ceil(limit * 0.6));
  const perVenue = {};
  const picked = [];
  const overflow = [];
  for (const c of ranked) {
    const v = c.venue || "?";
    perVenue[v] = perVenue[v] || 0;
    if (perVenue[v] < cap) {
      perVenue[v] += 1;
      picked.push(c);
    } else {
      overflow.push(c);
    }
    if (picked.length >= limit) break;
  }
  for (const c of overflow) {
    if (picked.length >= limit) break;
    picked.push(c);
  }
  const mix = {};
  for (const c of picked) mix[c.venue] = (mix[c.venue] || 0) + 1;
  const hosts = new Set(picked.map((c) => (c.siteUrl ? (() => { try { return new URL(c.siteUrl).host; } catch { return c.siteUrl; } })() : c.slug.split("/")[0])));
  const dominant = Object.entries(mix).sort((a, b) => b[1] - a[1])[0];
  const warning = dominant && picked.length > 3 && dominant[1] / picked.length > 0.6
    ? `${Math.round((dominant[1] / picked.length) * 100)}% of the shortlist comes from one venue (${dominant[0]}) — treat the ranking as a sample of that pool, not of the field`
    : "";
  return { picked, mix, distinctHosts: hosts.size, warning };
}

async function harvestVenue(venue, constraints, pages, askWords) {
  const tagCandidates = [];
  for (const c of constraints) for (const t of c.tags) if (!tagCandidates.includes(t)) tagCandidates.push(t);
  // {url, tag}: a candidate found ON a tag page inherits that tag — the listing URL is the signal
  // even when a card carries no tags of its own.
  const targets = [];
  for (const listing of venue.listings || []) targets.push({ url: listing, tag: "" });
  if (venue.tagUrl) for (const t of tagCandidates.slice(0, 5)) targets.push({ url: venue.tagUrl.replace("{tag}", t), tag: t });
  // Free-text search on the venue, so an ask the tag vocabulary does not cover still gets searched.
  if (venue.searchUrl) for (const w of (askWords || []).slice(0, 3)) targets.push({ url: venue.searchUrl.replace("{q}", encodeURIComponent(w)), tag: w });

  const results = [];
  const notes = [];
  for (const target of targets.slice(0, 12)) {
    for (let p = 1; p <= Math.max(1, pages); p += 1) {
      const url = p === 1 ? target.url : `${target.url.replace(/\/$/, "")}/page/${p}/`;
      let status = 0;
      let text = "";
      try {
        const r = await getText(url);
        status = r.status;
        text = r.text;
      } catch (e) {
        if (p === 1) notes.push(`${url} → ${e.message}`);
        break;
      }
      if (status >= 400) {
        if (p === 1) notes.push(`${url} → HTTP ${status}${status === 429 ? " (rate-limited: this venue needs pacing or a browser)" : status === 403 ? " (bot-blocked: needs a browser)" : ""}`);
        break;
      }
      const adapter =
        venue.id === "awwwards"
          ? parseAwwwardsListing
          : venue.candidateMode === "internal" || INTERNAL_MODE_VENUES.has(venue.id)
            ? parseInternalListing
            : parseGenericListing;
      const cards = adapter === parseAwwwardsListing ? adapter(text, url, target.tag) : adapter(text, url);
      if (!cards.length) {
        if (p === 1) notes.push(`${url} → 0 candidates (${venue.render === "js" ? "client-rendered listing: a plain fetch sees nothing" : "no candidate links in the HTML"})`);
        break;
      }
      // stop paging when a page adds nothing new
      const before = results.length;
      const known = new Set(results.map((c) => c.slug));
      for (const c of cards) if (!known.has(c.slug)) results.push(c);
      await sleep(500);
      if (results.length === before) break;
    }
    if (results.length > 240) break;
  }
  return { venue: venue.id, candidates: results, notes };
}

/* -------------------------------------------------------------------- scoring */

function scoreCandidate(cand, constraints, venue, exclusions) {
  const tags = (cand.tags || []).map((t) => t.toLowerCase());
  const reasons = [];
  const conflicts = [];
  // Base: being catalogued in a taste-curated venue is a weak positive, never a claim about design.
  let score = 0.5;
  for (const c of constraints) {
    const hits = c.tags.filter((t) => tags.some((ct) => ct === t || ct.includes(t) || t.includes(ct)));
    if (hits.length) {
      score += hits.length * 3;
      reasons.push(`tags ${hits.join("+")} match "${c.id}" (${c.why})`);
    }
  }
  for (const e of exclusions || []) {
    const hits = e.tags.filter((t) => tags.some((ct) => ct === t || ct.includes(t) || t.includes(ct)));
    if (hits.length) {
      score -= hits.length * 4;
      conflicts.push(`carries ${hits.join("+")} — the ask says ${e.why.replace(/^the ask /, "")}`);
    }
  }
  if (cand.createdAt) {
    const years = (Date.now() - cand.createdAt) / (365.25 * 24 * 3600 * 1000);
    const recency = Math.max(0, 6 - years * 1.5);
    score += recency;
    if (recency > 4.5) reasons.push("awarded within the last year");
  }
  if (venue.id === "awwwards" && /site of the day/i.test(cand.award || "")) {
    score += 1.5;
    reasons.push("Site of the Day");
  }
  if (cand.tagInherited) reasons.push("found on a tag listing matching the ask (tag inherited from the URL, not measured from the site)");
  if (cand.tags && cand.tags.length) reasons.push(`gallery tags: ${cand.tags.join(", ")}`);
  return { score: Math.round(score * 100) / 100, reasons, conflicts };
}

/** Resolve a gallery candidate to the real site URL + award line (one extra read, capped). */
async function resolveCandidate(cand) {
  if (cand.external) return cand;
  try {
    const { text } = await getText(cand.galleryUrl);
    // The awarded site is linked from the page heading and from the toolbar "visit" button. A first
    // "external target=_blank" match is usually the gallery's own social share link — never take it.
    const heading = (text.match(/<h1[^>]*>\s*<a[^>]+href="(https?:\/\/[^"]+)"/i) || [])[1];
    const toolbar = (text.match(/class="[^"]*toolbar-bts__item[^"]*"[^>]*href="(https?:\/\/[^"]+)"/i) || [])[1] ||
      (text.match(/href="(https?:\/\/[^"]+)"[^>]*class="[^"]*toolbar-bts__item/i) || [])[1];
    const social = /(facebook|twitter|x\.com|linkedin|instagram|pinterest|reddit|whatsapp|mailto|awwwards\.com)/i;
    const candidates = Array.from(text.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*target="_blank"[^>]*>/gi), (m) => m[1]).filter((u) => !social.test(u));
    const award = (text.match(/Site of the Day\s*-\s*[^<]{4,40}|Honorable Mention[^<]{0,30}|Developer Award[^<]{0,30}/) || [])[0] || "";
    const desc = (text.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
    cand.siteUrl = heading || toolbar || candidates[0] || "";
    cand.award = award.trim();
    cand.description = unescapeHtml(desc).trim().slice(0, 220);
  } catch {}
  return cand;
}

/* ----------------------------------------------------------------------- main */

async function main() {
  const ask = arg("ask", "") || "";
  const extraTags = (arg("tags", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const onlyVenues = (arg("venues", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const limit = Math.max(3, Math.min(40, parseInt(arg("limit", "12"), 10) || 12));
  const pages = Math.max(1, Math.min(4, parseInt(arg("pages", "2"), 10) || 2));

  const catalog = JSON.parse(fs.readFileSync(path.join(TOOLS, "venues.json"), "utf8"));
  const kinds = inferKinds(ask, arg("kind", ""));
  const exclusions = deriveExclusions(ask);
  const constraints = deriveConstraints(ask, extraTags, exclusions);
  const venues = pickVenues(catalog.venues, constraints, onlyVenues, kinds);
  const STOP = new Set(["with", "that", "this", "from", "into", "like", "feel", "feels", "want", "need", "make", "made", "very", "some", "more", "less", "site", "website", "page", "design", "look", "looks", "should", "without", "using", "than", "then", "them", "they", "have", "will", "your", "you're", "it's"]);
  const askWords = Array.from(
    new Set(
      String(ask)
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 3 && !STOP.has(w)),
    ),
  ).slice(0, 6);

  console.log(`ASK: ${ask || "(none)"}`);
  console.log(`KIND: ${kinds.join(", ")}`);
  console.log(`CONSTRAINTS: ${constraints.map((c) => `${c.id}→[${c.tags.join(",")}]`).join("  ")}`);
  if (exclusions.length) console.log(`EXCLUSIONS: ${exclusions.map((e) => `${e.tags.join("/")} (${e.why})`).join("; ")}`);
  console.log(`VENUES: ${venues.map((v) => `${v.id}[${v.kind}]`).join(", ")}\n`);

  const pool = new Map();
  const venueNotes = [];
  for (const venue of venues) {
    const { candidates, notes } = await harvestVenue(venue, constraints, pages, askWords);
    venueNotes.push({ venue: venue.id, found: candidates.length, notes });
    console.log(`  ${venue.id.padEnd(18)} ${String(candidates.length).padStart(4)} candidates${notes.length ? "  (" + notes[0] + ")" : ""}`);
    for (const c of candidates) {
      const existing = pool.get(c.slug);
      if (existing) {
        existing.sources.push(venue.id);
        existing.tags = Array.from(new Set([...(existing.tags || []), ...(c.tags || [])]));
        continue;
      }
      pool.set(c.slug, { ...c, sources: [venue.id], venue: venue.id });
    }
  }

  const scored = Array.from(pool.values())
    .map((c) => {
      const venue = venues.find((v) => v.id === c.venue) || venues[0];
      const s = scoreCandidate(c, constraints, venue, exclusions);
      return { ...c, ...s };
    })
    .sort((a, b) => b.score - a.score);

  // Diversity guard: a shortlist that is 90% one gallery is a sample of that gallery, not of the
  // field. Cap each venue's share and disclose the mix.
  const { picked: shortlist, mix, distinctHosts, warning } = diversify(scored.filter((c) => c.score > 0), limit);
  if (!hasFlag("no-resolve")) {
    for (const c of shortlist) {
      await resolveCandidate(c);
      await sleep(350);
    }
  }

  const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "ask";
  const outDir = path.join(OUTROOT, "candidates");
  fs.mkdirSync(outDir, { recursive: true });
  const fileBase = slugify(ask || extraTags.join("-") || "open-ask");

  const report = {
    ask,
    askedAt: new Date().toISOString(),
    kinds,
    constraints,
    exclusions,
    venuesConsulted: venueNotes,
    candidatesSeen: scored.length,
    venueMix: mix,
    distinctHosts,
    diversityWarning: warning,
    shortlist: shortlist.map((c) => ({
      rank: shortlist.indexOf(c) + 1,
      title: c.title,
      slug: c.slug,
      siteUrl: c.siteUrl || "",
      galleryUrl: c.galleryUrl,
      award: c.award || "",
      description: c.description || "",
      tags: c.tags || [],
      createdAt: c.createdAt ? new Date(c.createdAt).toISOString().slice(0, 10) : "",
      foundAt: c.sources.join(", "),
      score: c.score,
      why: c.reasons,
      conflicts: c.conflicts || [],
    })),
    rejectedSample: scored.slice(limit, limit + 8).map((c) => ({ title: c.title, tags: c.tags || [], score: c.score })),
  };
  fs.writeFileSync(path.join(outDir, `${fileBase}.json`), JSON.stringify(report, null, 2), "utf8");

  const md = [
    `# Candidates for: ${ask || "(open ask)"}`,
    "",
    `Subject kind: **${kinds.join(", ")}** — venues were chosen for that kind, not for a house default.`,
    "",
    `Constraints read from the ask: ${constraints.map((c) => `**${c.id}** (${c.why})`).join("; ")}`,
    exclusions.length ? `Excluded by the ask: ${exclusions.map((e) => `**${e.tags.join("/")}** (${e.why})`).join("; ")}` : "",
    "",
    `Venues consulted: ${venueNotes.map((v) => `${v.venue} (${v.found})`).join(", ")}`,
    `Shortlist spread: ${Object.entries(mix).map(([k, n]) => `${k} ${n}`).join(", ")} across ${distinctHosts} distinct hosts.`,
    warning ? `**Diversity warning:** ${warning}` : "No single venue dominates this shortlist.",
    "",
    "A listing is a lead, not evidence: open the candidate before judging it. A tag says a gallery filed it there; it says nothing measured about the design.",
    "",
    "| # | Candidate | Site | Award | Gallery tags | Found at | Why it matched | Conflicts |",
    "|---|---|---|---|---|---|---|---|",
    ...report.shortlist.map(
      (c) => `| ${c.rank} | ${c.title} | ${c.siteUrl || "_(unresolved)_"} | ${c.award} | ${c.tags.join(", ")} | ${c.foundAt} | ${c.why.filter((w) => w.includes("match")).join("; ")} | ${c.conflicts.join("; ")} |`,
    ),
    "",
    "## Venue notes (what could not be searched)",
    ...venueNotes.flatMap((v) => (v.notes.length ? v.notes.map((n) => `- ${v.venue}: ${n}`) : [`- ${v.venue}: ok`])),
  ].filter((l) => l !== "").join("\n");
  fs.writeFileSync(path.join(outDir, `${fileBase}.md`), md, "utf8");

  console.log(`\nshortlist (${shortlist.length} of ${scored.length} seen; ${Object.entries(mix).map(([k, n]) => `${k}:${n}`).join(" ")}; ${distinctHosts} hosts) → ${path.relative(ROOT, path.join(outDir, fileBase + ".md"))}`);
  if (warning) console.log(`  ! ${warning}`);
  for (const c of report.shortlist.slice(0, limit)) {
    console.log(`  ${String(c.rank).padStart(2)}. ${c.title.slice(0, 40).padEnd(42)} ${(c.siteUrl || c.galleryUrl).slice(0, 44).padEnd(46)} [${c.venue || c.foundAt}] ${c.conflicts.length ? "CONFLICT " + c.conflicts[0].slice(0, 40) : ""}`);
  }
}

main().catch((e) => {
  console.error("find failed:", e.message);
  process.exit(1);
});

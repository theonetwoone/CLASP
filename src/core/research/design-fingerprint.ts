// Compare structure and effects across deliveries to distinguish new compositions from superficial
// restyling.

export interface DesignFingerprint {
  /** `<title>` text (empty when the page has none). */
  title: string;
  /** Visible h1–h3 text, in document order (bounded — identifies copy, never stores the body). */
  headings: string[];
  /**
   * Ordered structural markers in page order, from a fixed vocabulary:
   * nav/topbar, hero, bento/feature-grid, marquee/ticker, lens/gallery, cta, footer,
   * testimonials, stats, pricing, faq, form, timeline/process, archive, article, sidebar,
   * table/index, video/watch.
   */
  sections: string[];
  /**
   * Effect/motion kit found anywhere in the document (markup or CSS/JS):
   * custom-cursor, grain, marquee, scroll-reveal, parallax, glass, webgl/canvas, magnetic, tilt,
   * lens, video-hero, split-text, smooth-scroll, horizontal-scroll, glow, clip-path, stagger,
   * page-transition.
   */
  effects: string[];
  /** Non-generic font families named by CSS or font links, in first-seen order. */
  fonts: string[];
  /** Background/theme evidence: a light page, a dark page, or a page that uses both. */
  palette: "light" | "dark" | "mixed";
  /** Human-readable one-liners for the prompt block ("section order: …", "effect kit: …"). */
  landmarks: string[];
}

export interface FingerprintComparison {
  /** 0..1 structural similarity. See RESKIN_SIMILARITY_THRESHOLD for the calibration. */
  score: number;
  sharedSections: string[];
  sharedEffects: string[];
  sharedFonts: string[];
  sharedHeadings: string[];
}

/** The four "what repeated" lists, as the refusal text names them. */
export type FingerprintSharedShapes = Pick<
  FingerprintComparison,
  "sharedSections" | "sharedEffects" | "sharedFonts" | "sharedHeadings"
>;

// The combined score can miss a repeated layout when typography and colors change. Evaluate
// architecture separately.
export const RESKIN_SIMILARITY_THRESHOLD = 0.6;

// ---------------------------------------------------------------------------------------------
// Section grammar
// ---------------------------------------------------------------------------------------------

interface SectionMarker {
  /** Stable vocabulary label, written into the fingerprint and the prompt/refusal text. */
  label: string;
  /** Non-global: the first match's position decides where the section starts. */
  re: RegExp;
}

/**
 * Ordered marker vocabulary. The ORDER here is only a tie-breaker for two markers matching at the
 * same character; the page's own marker positions decide `sections` order.
 */
const SECTION_MARKERS: SectionMarker[] = [
  {
    label: "nav/topbar",
    re: /<(?:nav|header)\b|\b(?:navbar|nav-bar|topbar|top-bar|site-header)\b/i,
  },
  { label: "hero", re: /\bhero\b|\bsplash\b|\babove-the-fold\b/i },
  {
    label: "bento/feature-grid",
    re: /\bbento\b|\bfeature[-_]?grid\b|\bfeatures?\b|\bgrid[-_]?cards?\b|\bcard[-_]?grid\b|\btiles?\b/i,
  },
  { label: "marquee/ticker", re: /\bmarquee\b|\bticker\b|\blogo[-_]?strip\b|\binfinite[-_]?scroll\b/i },
  {
    label: "lens/gallery",
    re: /\blens\b|\bgallery\b|\blightbox\b|\blookbook\b|\bportfolio\b/i,
  },
  {
    label: "cta",
    re: /\bcta\b|\bcall[-_ ]?to[-_ ]?action\b|\bget[-_ ]?started\b|\bnewsletter\b/i,
  },
  { label: "footer", re: /<footer\b|\bfooter\b/i },
  {
    label: "testimonials",
    re: /\btestimonials?\b|\bsocial[-_]?proof\b|\btestimony\b/i,
  },
  { label: "stats", re: /\bstats?\b|\bmetrics?\b|\bcounters?\b/i },
  { label: "pricing", re: /\bpricing\b|\bplans?\b|\btiers?\b/i },
  { label: "faq", re: /\bfaq\b|\baccordion\b/i },
  { label: "form", re: /<form\b|\bcontact[-_]?form\b|\bnewsletter[-_]?form\b/i },
  {
    label: "timeline/process",
    re: /\btimeline\b|\bhow[-_]?it[-_]?works\b|\bstepper\b|\bprocess[-_]?steps?\b/i,
  },
  {
    label: "archive",
    re: /\barchive\b|\beditorial\b|\bjournal\b|\bcatalog(?:ue)?\b|\bcollection\b/i,
  },
  { label: "article", re: /<article\b|\b(?:articles?|essays?|posts?|entries)\b/i },
  { label: "sidebar", re: /<aside\b|\bsidebar\b/i },
  { label: "table/index", re: /<table\b|\brole=["']table["']|\bdata-index\b/i },
  { label: "video/watch", re: /<video\b|\bfilm\b|\bscreening\b/i },
];

/** Strip the parts of a document that are not the page skeleton before ordering sections. */
function structureOf(html: string): string {
  return String(html || "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

function sectionsOf(html: string): string[] {
  const structure = structureOf(html);
  const hits: Array<{ label: string; index: number; order: number }> = [];
  SECTION_MARKERS.forEach((marker, order) => {
    const index = structure.search(marker.re);
    if (index >= 0) hits.push({ label: marker.label, index, order });
  });
  hits.sort((a, b) => (a.index === b.index ? a.order - b.order : a.index - b.index));
  return hits.slice(0, 14).map((hit) => hit.label);
}

// ---------------------------------------------------------------------------------------------
// Effect kit
// ---------------------------------------------------------------------------------------------

interface EffectMarker {
  label: string;
  re: RegExp;
}

/** The effect vocabulary one page can be "the same kit" on. Any document match counts. */
const EFFECT_MARKERS: EffectMarker[] = [
  {
    label: "custom-cursor",
    re: /\bcustom[-_]?cursor\b|\bcursor[-_]?(?:dot|ring|blob|follower|glow)\b|\bmix-blend-mode\s*:\s*difference\b/i,
  },
  { label: "grain", re: /\bgrain\b|\bnoise\b|feTurbulence|film[-_]?grain/i },
  { label: "marquee", re: /@keyframes\s+(?:marquee|ticker)\b|\bmarquee\b|\bticker\b/i },
  {
    label: "scroll-reveal",
    re: /IntersectionObserver|\bdata-(?:aos|reveal|scroll)\b|\bscroll[-_]?reveal(?:ed)?\b|\.reveal\b/i,
  },
  { label: "parallax", re: /\bparallax\b|\bdata-parallax\b/i },
  { label: "glass", re: /backdrop-filter|-webkit-backdrop-filter|\bglass(?:morphism)?\b/i },
  { label: "webgl/canvas", re: /<canvas\b|\bWebGL\b|\bTHREE\.|\bgl[-_]?sl\b|\bshaders?\b/i },
  { label: "magnetic", re: /\bmagnetic\b|\bdata-magnetic\b/i },
  { label: "tilt", re: /\bdata-tilt\b|\btilt[-_]?(?:card|effect)\b|rotateX\(\s*[\d.]+deg\s*\)[^}]{0,80}rotateY/i },
  { label: "lens", re: /\blens\b|\bmagnif(?:y|ier)\b/i },
  { label: "video-hero", re: /<video\b/i },
  { label: "split-text", re: /\bSplitText\b|\bsplit[-_]?text\b|SplitChars|\.split\(\s*["']{2}\s*\)/i },
  { label: "smooth-scroll", re: /\bLenis\b|\blocomotive\b|\bscroll-behavior\s*:\s*smooth\b/i },
  { label: "horizontal-scroll", re: /\bhorizontal[-_]?scroll\b|scroll[-_]?snap\s*:\s*x/i },
  { label: "glow", re: /\bglow(?:ing)?\b|\bfilter\s*:\s*(?:blur|drop-shadow)\(/i },
  { label: "clip-path", re: /clip-path/i },
  { label: "stagger", re: /\bstagger(?:ed)?\b|\bgsap\b/i },
  { label: "page-transition", re: /\bbarba\b|\bswup\b|view-transition-name/i },
];

function effectsOf(html: string): string[] {
  return EFFECT_MARKERS.filter((marker) => marker.re.test(html)).map((marker) => marker.label);
}

// ---------------------------------------------------------------------------------------------
// Type and palette
// ---------------------------------------------------------------------------------------------

/** Families that carry no fingerprint: browser defaults, system stacks and icon fonts. */
const GENERIC_FONTS = new Set([
  "sans-serif",
  "serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "ui-rounded",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "math",
  "emoji",
  "-apple-system",
  "blinkmacsystemfont",
  "arial",
  "helvetica",
  "helvetica neue",
  "times",
  "times new roman",
  "courier",
  "courier new",
  "verdana",
  "tahoma",
  "georgia",
  "segoe ui",
  "trebuchet ms",
  "palatino",
  "book antiqua",
  "simsun",
  "sans",
  "serifs",
]);

const FONT_ICON_RE = /(?:^|[-_ ])icons?\b|font\s*awesome|material\s+(?:symbols|icons)|lucide|feather\b/i;

function cleanFont(raw: string): string {
  return String(raw || "")
    .replace(/["'`]/g, "")
    .replace(/\\/g, "")
    .replace(/\s+/g, " ")
    .replace(/!important/gi, "")
    .trim();
}

function isFingerprintFont(family: string): boolean {
  if (!family || family.length > 48) return false;
  if (!/^[A-Za-z][A-Za-z0-9 ._-]*$/.test(family)) return false;
  if (GENERIC_FONTS.has(family.toLowerCase())) return false;
  if (FONT_ICON_RE.test(family)) return false;
  return true;
}

function pushFont(out: string[], seen: Set<string>, raw: string): void {
  for (const part of cleanFont(raw).split(",")) {
    const family = part.trim();
    if (!isFingerprintFont(family)) continue;
    const key = family.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(family);
    if (out.length >= 8) return;
  }
}

function fontsOf(html: string): string[] {
  const fonts: string[] = [];
  const seen = new Set<string>();
  // CSS declarations: font-family and the common --font-* custom properties.
  const cssRe = /(?:font-family\s*:\s*([^;}]+))|(?:--font(?:-[a-z0-9-]+)?\s*:\s*([^;}]+))/gi;
  for (const match of html.matchAll(cssRe)) {
    pushFont(fonts, seen, match[1] || match[2] || "");
    if (fonts.length >= 8) return fonts;
  }
  // Google Fonts links: family=Name+With+Spaces[:axis...], possibly several per URL.
  for (const match of html.matchAll(/fonts\.googleapis\.com\/css2?\?([^"'>]+)/gi)) {
    for (const chunk of match[1].split("&")) {
      const family = chunk.match(/^family=([^:&]+)/i);
      if (!family) continue;
      const decoded = family[1].replace(/\+/g, " ").replace(/%20/gi, " ");
      pushFont(fonts, seen, decoded);
    }
    if (fonts.length >= 8) return fonts;
  }
  return fonts;
}

function luminanceOfColor(raw: string): number | null {
  const value = String(raw || "");
  const hex = value.match(/#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b/i)?.[0];
  if (hex) {
    const digits = hex.slice(1);
    // A translucent wash (glass card, overlay) is not a page surface — it sits ON the surface.
    if (digits.length === 4 || digits.length === 8) {
      const alphaHex = digits.length === 4 ? digits[3] + digits[3] : digits.slice(6, 8);
      if (parseInt(alphaHex, 16) / 255 < 0.5) return null;
    }
    const full =
      digits.length === 3 || digits.length === 4
        ? digits.slice(0, 3).split("").map((char) => char + char).join("")
        : digits.slice(0, 6);
    if (!/^[0-9a-f]{6}$/i.test(full)) return null;
    const channel = (offset: number): number => {
      const part = parseInt(full.slice(offset, offset + 2), 16) / 255;
      return part <= 0.03928 ? part / 12.92 : Math.pow((part + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  }
  const rgb = value.match(
    /rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i,
  );
  if (rgb) {
    const alphaRaw = rgb[4];
    if (alphaRaw !== undefined) {
      const alpha = alphaRaw.endsWith("%") ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
      if (Number.isFinite(alpha) && alpha < 0.5) return null;
    }
    const channel = (rawChannel: string): number => {
      const part = Math.min(255, Math.max(0, parseFloat(rawChannel))) / 255;
      return part <= 0.03928 ? part / 12.92 : Math.pow((part + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(rgb[1]) + 0.7152 * channel(rgb[2]) + 0.0722 * channel(rgb[3]);
  }
  return null;
}

/** Background-like color evidence: body/page surfaces, not every border or text color. */
const BACKGROUND_COLOR_RE =
  /(?:background(?:-color)?|--(?:bg|background|surface|paper|canvas|body|page)[\w-]*)\s*[:=]\s*["']?\s*(#[0-9a-f]{3,8}\b|rgba?\([^)]{3,60}\))/gi;

function paletteOf(html: string): "light" | "dark" | "mixed" {
  let light = 0;
  let dark = 0;
  const add = (color: string): void => {
    const luminance = luminanceOfColor(color);
    if (luminance === null) return;
    if (luminance >= 0.5) light += 1;
    else dark += 1;
  };
  for (const match of html.matchAll(BACKGROUND_COLOR_RE)) add(match[1]);
  for (const tag of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/name=["']theme-color["']/i.test(tag[0])) continue;
    const content = tag[0].match(/content=["'](#[0-9a-f]{3,8})["']/i)?.[1];
    if (content) add(content);
  }
  if (light || dark) {
    if (light && dark) {
      const ratio = Math.max(light, dark) / Math.min(light, dark);
      // A page with a dark shell and a few light cards is still dark; declare mixed only when the
      // two surfaces genuinely share the page.
      if (ratio < 3) return "mixed";
      return light > dark ? "light" : "dark";
    }
    return light ? "light" : "dark";
  }
  // No sampled surface: fall back to an explicit declaration.
  const scheme = html.match(/color-scheme\s*:\s*([a-z\s]+)/i)?.[1] || "";
  const hasDark = /dark/i.test(scheme) || /\bdata-theme=["']dark["']/i.test(html) || /<body[^>]*class=["'][^"']*\bdark\b/i.test(html);
  const hasLight = /light/i.test(scheme) || /\bdata-theme=["']light["']/i.test(html);
  if (hasDark && hasLight) return "mixed";
  if (hasDark) return "dark";
  return "light";
}

// ---------------------------------------------------------------------------------------------
// Text extraction
// ---------------------------------------------------------------------------------------------

function decodeEntities(text: string): string {
  return String(text || "").replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (entity) => {
    const name = entity.slice(1, -1).toLowerCase();
    switch (name) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return " ";
      default: {
        const code = name.startsWith("#x") ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return " ";
        try {
          return String.fromCodePoint(code);
        } catch {
          return " ";
        }
      }
    }
  });
}

function cleanText(raw: string): string {
  return decodeEntities(String(raw || "").replace(/<[^>]*>/g, " "))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(value: string, limit: number): string {
  const text = String(value || "");
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function titleOf(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (match) {
    const title = cleanText(match[1]);
    if (title) return clip(title, 120);
  }
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return h1 ? clip(cleanText(h1[1]), 120) : "";
}

function headingsOf(html: string): string[] {
  const headings: string[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = clip(cleanText(match[2]), 120);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    headings.push(text);
    if (headings.length >= 10) break;
  }
  return headings;
}

function landmarksOf(fingerprint: Omit<DesignFingerprint, "landmarks">): string[] {
  const landmarks: string[] = [];
  if (fingerprint.title) landmarks.push(`title "${fingerprint.title}"`);
  if (fingerprint.headings.length) {
    landmarks.push(`opening heading "${clip(fingerprint.headings[0], 90)}"`);
  }
  if (fingerprint.sections.length) {
    landmarks.push(`section order: ${fingerprint.sections.join(" → ")}`);
  }
  if (fingerprint.effects.length) landmarks.push(`effect kit: ${fingerprint.effects.join(", ")}`);
  if (fingerprint.fonts.length) landmarks.push(`type: ${fingerprint.fonts.join(", ")}`);
  landmarks.push(`palette: ${fingerprint.palette}`);
  return landmarks;
}

// ---------------------------------------------------------------------------------------------
// Public analysis
// ---------------------------------------------------------------------------------------------

/** Analyse one HTML document into its structural fingerprint. Pure; safe on empty input. */
export function analyzeHtmlFingerprint(html: string): DesignFingerprint {
  const source = String(html || "");
  const base = {
    title: source.trim() ? titleOf(source) : "",
    headings: source.trim() ? headingsOf(source) : [],
    sections: source.trim() ? sectionsOf(source) : [],
    effects: source.trim() ? effectsOf(source) : [],
    fonts: source.trim() ? fontsOf(source) : [],
    palette: paletteOf(source),
  };
  return { ...base, landmarks: landmarksOf(base) };
}

function jaccard(a: string[], b: string[]): number {
  const left = new Set(a.map((value) => value.toLowerCase()));
  const right = new Set(b.map((value) => value.toLowerCase()));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const value of left) if (right.has(value)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function sharedValues(a: string[], b: string[]): string[] {
  const right = new Set(b.map((value) => value.toLowerCase()));
  const shared: string[] = [];
  const seen = new Set<string>();
  for (const value of a) {
    const key = value.toLowerCase();
    if (!right.has(key) || seen.has(key)) continue;
    seen.add(key);
    shared.push(value);
  }
  return shared;
}

/** Longest common subsequence ratio over the ordered section labels: order is part of the shape. */
function orderedOverlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      table[i][j] =
        a[i - 1].toLowerCase() === b[j - 1].toLowerCase()
          ? table[i - 1][j - 1] + 1
          : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  return table[a.length][b.length] / Math.max(a.length, b.length);
}

const HEADING_STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "your",
  "our",
  "you",
  "are",
  "was",
  "were",
  "into",
  "about",
  "have",
  "has",
  "will",
  "can",
  "all",
  "not",
  "new",
]);

function headingTokens(heading: string): string[] {
  return String(heading || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !HEADING_STOP.has(token));
}

function sharedHeadings(a: string[], b: string[]): string[] {
  if (!a.length || !b.length) return [];
  const rightTokens = new Set(b.flatMap(headingTokens));
  const shared: string[] = [];
  for (const heading of a) {
    const tokens = headingTokens(heading);
    if (tokens.length && tokens.some((token) => rightTokens.has(token))) {
      shared.push(clip(heading, 90));
    }
    if (shared.length >= 4) break;
  }
  return shared;
}

/**
 * Compare two fingerprints 0..1. Section grammar (0.42) + effect kit (0.30) dominate — a reskin
 * keeps those while it changes palette, type and copy; section ORDER adds 0.10 so the same parts
 * in a genuinely different sequence are not treated as the same page. Fonts 0.10, palette 0.05,
 * headings 0.03. `shared*` lists name exactly what repeated, for the refusal text.
 */
export function compareFingerprints(
  a: DesignFingerprint,
  b: DesignFingerprint,
): FingerprintComparison {
  const sectionScore = jaccard(a.sections, b.sections);
  const effectScore = jaccard(a.effects, b.effects);
  const fontScore = jaccard(a.fonts, b.fonts);
  const orderScore = orderedOverlap(a.sections, b.sections);
  const paletteScore =
    a.palette === b.palette ? 1 : a.palette === "mixed" || b.palette === "mixed" ? 0.5 : 0;
  const sharedHeadingList = sharedHeadings(a.headings, b.headings);
  const headingScore = sharedHeadingList.length / Math.max(1, Math.min(a.headings.length, b.headings.length));
  // Structure, ordering and motion can be identical even when the visual palette changes.
  const architectureScore = (0.42 * sectionScore + 0.3 * effectScore + 0.1 * orderScore) / 0.82;
  const overallScore =
    0.42 * sectionScore +
    0.3 * effectScore +
    0.1 * orderScore +
    0.1 * fontScore +
    0.05 * paletteScore +
    0.03 * headingScore;
  const score = 0.75 * architectureScore + 0.25 * overallScore;
  return {
    score: Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000,
    sharedSections: sharedValues(a.sections, b.sections),
    sharedEffects: sharedValues(a.effects, b.effects),
    sharedFonts: sharedValues(a.fonts, b.fonts),
    sharedHeadings: sharedHeadingList,
  };
}

/**
 * Re-hydrate a fingerprint that travelled through `DeliveryEvidence.priorDeliveryFingerprint`
 * (typed `unknown` on purpose — the field is evidence, not a class instance). Returns null when the
 * value is not a usable fingerprint, which keeps the gate inert rather than comparing garbage.
 */
export function fingerprintFromEvidence(value: unknown): DesignFingerprint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const strings = (candidate: unknown): string[] =>
    Array.isArray(candidate)
      ? candidate
          .filter((item): item is string => typeof item === "string")
          .map((item) => clip(cleanText(item), 140))
          .filter(Boolean)
      : [];
  const title = typeof raw.title === "string" ? clip(cleanText(raw.title), 120) : "";
  const headings = strings(raw.headings);
  const sections = strings(raw.sections);
  const effects = strings(raw.effects);
  const fonts = strings(raw.fonts);
  const landmarks = strings(raw.landmarks);
  const palette: DesignFingerprint["palette"] =
    raw.palette === "dark" || raw.palette === "mixed" || raw.palette === "light"
      ? raw.palette
      : "light";
  if (!title && !headings.length && !sections.length && !effects.length && !fonts.length && !landmarks.length) {
    return null;
  }
  return {
    title,
    headings,
    sections,
    effects,
    fonts,
    palette,
    landmarks: landmarks.length ? landmarks : landmarksOf({ title, headings, sections, effects, fonts, palette }),
  };
}

// ---------------------------------------------------------------------------------------------
// Prompt / refusal text
// ---------------------------------------------------------------------------------------------

export interface PriorDeliveryBlockInput {
  /** Workspace-relative path of the prior delivery. Named, never served as source. */
  path: string;
  /** Size of the prior page in bytes, so the host can say a page exists without handing it over. */
  bytes: number;
  /** Structural summary of that page. */
  fingerprint: DesignFingerprint;
}

function formatBytes(bytes: number): string {
  const value = Math.max(0, Math.round(Number(bytes) || 0));
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Describe the prior delivery as comparison evidence without giving the model a layout to copy.
export function renderPriorDeliveryBlock(input: PriorDeliveryBlockInput): string {
  const fingerprint = input.fingerprint;
  const path = String(input.path || "(prior delivery)");
  const lines = [
    "## PRIOR DELIVERY — NOT A TEMPLATE (fresh build ask)",
    `The previous run's delivery is on disk at ${path} (~${formatBytes(input.bytes)} bytes). It is the artifact the user is asking you to replace, NOT a starting point for this run. Its source is deliberately not served; the fingerprint below is shown only so you do NOT repeat it.`,
    "Do NOT edit that file, do NOT extend it, and do NOT copy from it.",
    "Do NOT reuse its page architecture, section order, effect kit, type or copy. A different palette on the same skeleton is a reskin, and a reskin is not a new delivery.",
    "A new artifact must choose a DIFFERENT page architecture for this brief — a different form and section grammar for what this brief is about, not the same landing-page shell with new tokens.",
    "Before you write, name in one line what this page is structurally (its form, not its mood) and at least two deliberate departures from the prior delivery below.",
    "What the prior delivery is (fingerprint only — things to AVOID, not a menu or an ingredient kit):",
    // Do not enumerate the prior section order and effect names as a recipe: the owner's repeated
    // 'impressive' runs reproduced those motifs across models. Title/headings/type/palette keep
    // the delivery identifiable; structure and effects are left deliberately unlisted and are
    // compared by the reskin gate at finish.
    ...fingerprint.landmarks
      .filter((landmark) => !/^(?:section order|effect kit):/i.test(landmark))
      .map((landmark) => `- ${landmark}`),
    "- plus a conventional showcase section order and effect kit, deliberately NOT listed here as a recipe — the reskin gate compares structure at finish. Do not reconstruct or swap those motifs; choose a different page form for this brief.",
    "If your plan repeats this shape, change the plan before writing. Build a page this brief needs, not a fresh coat on the last one.",
  ];
  return lines.join("\n");
}

export interface ReskinRefusalInput {
  /** Measured structural similarity 0..1 (compareFingerprints(a, b).score). */
  score: number;
  /** What the new delivery and the prior delivery share, named. */
  shared: FingerprintSharedShapes;
  /** Workspace-relative path of the prior delivery (the page that must not be reskinned). */
  priorPath: string;
}

function shaplist(values: string[], empty: string): string {
  return values.length ? values.join(", ") : empty;
}

/**
 * The finish refusal text for a fresh-build delivery that repeats the prior page's structure.
 * Names the shared shapes and demands a restructured page — a different architecture plus at least
 * two deliberate departures — instead of another skin.
 */
export function renderReskinRefusal(input: ReskinRefusalInput): string {
  const score = Math.min(1, Math.max(0, Number(input.score) || 0));
  const shared = input.shared;
  const priorPath = String(input.priorPath || "(the prior delivery)");
  return [
    `finish not accepted yet: this delivery is a reskin of the previous page, not the new artifact the user asked for (structural similarity ${Math.round(score * 100)}% against the ${Math.round(RESKIN_SIMILARITY_THRESHOLD * 100)}% bar).`,
    `Shared with the prior delivery (${priorPath}):`,
    `- page architecture / section order: ${shaplist(shared.sharedSections, "(no shared section markers)")}`,
    `- effect kit: ${shaplist(shared.sharedEffects, "(no shared effects)")}`,
    `- type: ${shaplist(shared.sharedFonts, "(no shared families)")}`,
    `- headings / copy: ${shaplist(shared.sharedHeadings, "(no shared headings)")}`,
    "The user asked for a new SEPARATE site and explicitly not another version of the page already on disk. Rebuilding the same skeleton with new colors, copy or a new filename does not satisfy that ask.",
    "Restructure the page: choose a DIFFERENT page architecture for this brief, and make at least two DELIBERATE departures from the prior delivery — name each departure (what changes, and why the new form serves this brief).",
    "Do not start from the prior page's section list and do not edit the prior page. Then verify_ui and finish with an assessment that names the new architecture and the departures.",
  ].join("\n");
}

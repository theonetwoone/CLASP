// Check portable quality criteria and flag style leakage. A reusable baseline describes outcomes
// and contextual trade-offs.

export type StyleLeakKind =
  | "legacy-framing"
  | "legacy-section"
  | "complexity-mandate"
  | "graded-level"
  | "color-literal"
  | "dimension-literal"
  | "css-value"
  | "css-custom-property"
  | "css-recipe"
  | "font-name"
  | "library-or-brand"
  | "file-path"
  | "code-identifier";

export interface StyleLeak {
  kind: StyleLeakKind;
  /** Matched text, whitespace-collapsed and bounded for prompt display. */
  match: string;
  /** 1-based line in the scanned text. */
  line: number;
  /** One-line repair guidance used by the repair prompt. */
  hint: string;
}

export type StandardQualityCode =
  | "too_short"
  | "style_leak"
  | "inventory"
  | "feature_checklist"
  | "recipe_locks"
  | "missing_sections"
  | "thin_bar";

export interface StandardQualityResult {
  ok: boolean;
  code?: StandardQualityCode;
  reason?: string;
  fileRefs?: number;
  featureHits?: number;
  recipeHits?: number;
  leakHits?: number;
  leaks?: StyleLeak[];
  missingSections?: string[];
}

/** The five style-agnostic floor sections every distilled STANDARD must carry. */
export const STANDARD_REQUIRED_SECTIONS = [
  "### Outcome bar",
  "### Craft principles",
  "### Verification & honesty",
  "### Anti-patterns",
  "### Range & non-repetition",
] as const;

/** The one H1 title a distilled standard starts with. */
export const STANDARD_TITLE = "# Portable QUALITY Standard";

const MAX_LEAKS = 80;

/** Count bullets that look like "do it like File.tsx / App folder" inventory. */
export function countFileInventoryRefs(content: string): number {
  const text = String(content ?? "");
  const patterns = [
    /`[^`]+\.(tsx?|jsx?|css|vue|svelte)`/gi,
    /\b[\w.-]+\.(tsx?|jsx?)\b/gi,
    /\b(NanoBanana|Brutalizer|AdminPage|SVGCanvas|AuthContext|SmartIPFS)\w*\b/g,
    /\bas seen in\b/gi,
    /\bacross pages like\b/gi,
    /\b(manage-subscription|generate-image)\/index\.ts\b/gi,
  ];
  let n = 0;
  for (const re of patterns) {
    const m = text.match(re);
    if (m) n += m.length;
  }
  return n;
}

/**
 * Product capability nouns — feature shopping list smell.
 *
 * The old counter also treated every bullet starting with an imperative verb
 * ("Implement/Expose/Keep/Prevent/...") as a feature hit. That was tuned when
 * STANDARDs described what to build; a portable QUALITY bar legitimately says
 * "Keep the primary flow usable" or "Prevent silent failures", and 8 such
 * bullets would have been rejected as a feature list. Verb bullets now count
 * only when they carry no quality/verification vocabulary (a capability list
 * says "Expose cancellation tokens", not "Prevent error states from silently
 * failing").
 */
export function countFeatureChecklistHits(content: string): number {
  const text = String(content ?? "");
  const patterns = [
    /\b(token cost|unit margins?|3x markup|AbortSignal|payment.?intent|subscription health|feature flags?|token top-?ups?)\b/gi,
    /\b(multi-tab|admin(istrative)? (console|panel|architecture)|order fulfillment|product entitlements?)\b/gi,
    /\b(WebGL managers?|post-processing parameters?|halftone screen|duotone mapping)\b/gi,
  ];
  let n = 0;
  for (const re of patterns) {
    const m = text.match(re);
    if (m) n += m.length;
  }
  const qualityWords =
    /\b(?:accessib\w*|keyboard|focus|contrast|responsive|error|errors|empty|loading|honest\w*|verif\w*|test\w*|check\w*|measure\w*|performance?|hierarchy|typography|motion|interaction|state|states|user|brief|outcome|limit|limits|failure|failures|secur\w*|validat\w*|fallback|fallbacks|readab\w*|legib\w*|content)\b/i;
  const verbBullets = (text.match(/^\s*[-*]\s+(?:Implement|Expose|Track|Architect|Maintain|Drive|Wrap|Construct|Render|Bundle|Manage|Synchronize|Standardize|Prevent|Scale|Decompose|Keep|Guard)\b.*$/gim) || [])
    .filter((line) => !qualityWords.test(line));
  return n + verbBullets.length;
}

/** Concrete API/CSS recipe locks that belong in code, not a quality bar. */
export function countRecipeLocks(content: string): number {
  const text = String(content ?? "");
  const patterns = [
    /data-[a-z0-9-]+=\s*["'][^"']+["']/gi,
    /box-shadow:\s*[^;\n]+/gi,
    /text-transform:\s*uppercase/gi,
    /--[a-z0-9-]{2,}\b/gi,
    /@font-face\b/gi,
    /\bminimum\s+\d+x\s+markup\b/gi,
  ];
  let n = 0;
  for (const re of patterns) {
    const m = text.match(re);
    if (m) n += m.length;
  }
  return n;
}

// ---------------------------------------------------------------------------
// heading shape
// ---------------------------------------------------------------------------

const REQUIRED_HEADING_PATTERNS: ReadonlyArray<{ heading: string; re: RegExp }> = [
  { heading: "### Outcome bar", re: /^#{1,3}\s*(?:The\s+)?Outcomes?\s+bar\b/im },
  {
    heading: "### Craft principles",
    re: /^#{1,3}\s*Craft\s*(?:&|and|&amp;)?\s*principles\b/im,
  },
  {
    heading: "### Verification & honesty",
    re: /^#{1,3}\s*Verification\s*(?:&|and|&amp;|\+)\s*honesty\b/im,
  },
  { heading: "### Anti-patterns", re: /^#{1,3}\s*Anti[- ]?patterns?\b/im },
  {
    heading: "### Range & non-repetition",
    re: /^#{1,3}\s*Range\s*(?:&|and|&amp;|\+)\s*non[- ]?repetition\b/im,
  },
];

const HEADING_CANONICAL: Array<{ re: RegExp; to: string }> = [
  { re: /^#{1,4}\s*(?:The\s+)?Outcomes?\s+bar\b[^\n]*$/gim, to: "### Outcome bar" },
  {
    re: /^#{1,4}\s*Craft\s*(?:&|and|&amp;)?\s*(?:quality\s+)?principles\b[^\n]*$/gim,
    to: "### Craft principles",
  },
  {
    re: /^#{1,4}\s*Verification\s*(?:&|and|&amp;|\+)\s*honesty\b[^\n]*$/gim,
    to: "### Verification & honesty",
  },
  { re: /^#{1,4}\s*Anti[- ]?patterns?\b[^\n]*$/gim, to: "### Anti-patterns" },
  {
    re: /^#{1,4}\s*Range\s*(?:&|and|&amp;|\+)\s*(?:non[- ]?repetition|originality)\b[^\n]*$/gim,
    to: "### Range & non-repetition",
  },
];

/** Rewrite common heading variants to the canonical ### forms the gate expects. */
export function normalizeStandardSectionHeadings(content: string): string {
  let out = String(content ?? "").replace(/\r\n/g, "\n");
  for (const { re, to } of HEADING_CANONICAL) {
    out = out.replace(re, to);
  }
  return out;
}

/** Force the single H1 to the portable-QUALITY title (never "Quality & Complexity"). */
export function normalizeStandardTitle(content: string): string {
  const text = String(content ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!text) return "";
  if (/^#\s+[^\n]+/.test(text)) {
    return text.replace(/^#\s+[^\n]+/, STANDARD_TITLE);
  }
  return `${STANDARD_TITLE}\n\n${text}`;
}

/** Required sections missing from a standard (canonical `### Heading` names). */
export function missingStandardSections(content: string): string[] {
  const text = normalizeStandardSectionHeadings(String(content ?? ""));
  return REQUIRED_HEADING_PATTERNS.filter(({ re }) => !re.test(text)).map(({ heading }) => heading);
}

/** True when all five style-agnostic floor sections are present. */
export function hasRequiredBarSections(content: string): boolean {
  return missingStandardSections(content).length === 0;
}

/**
 * The bar itself, without the provenance footer, lived-lessons section or
 * merge wrapper notes. Used by the merge safety gate and leak tests: a saved
 * standard legitimately carries provenance/lived lessons that should not be
 * judged as portable-bar requirements.
 */
export function standardBarBody(content: string): string {
  let text = String(content ?? "").replace(/\r\n/g, "\n");
  // Strip provenance footers anywhere (a previously merged file can carry one
  // between "Latest distill" and "Prior bar"), and the lived-lessons section.
  text = text.replace(/\n+---\n+_Source:[^\n]*_\s*/gi, "\n");
  // Any other trailing italic footer (e.g. a saved draft's "---\n_Draft — …_") is a host
  // annotation, not bar content: its text mentions file names and would otherwise be
  // flagged as a style leak when a draft is re-scanned.
  text = text.replace(/\n+---\n+_[^\n]*_\s*$/i, "\n");
  text = text.replace(/\n###\s+Lived lessons\b[\s\S]*?(?=\n###\s+|$)/g, "");
  return text.trim();
}

// ---------------------------------------------------------------------------
// deterministic style-leak scanner
// ---------------------------------------------------------------------------

const CRAFT_VOCAB = new Set(
  [
    "TypeScript",
    "JavaScript",
    "WebGL",
    "WebGL2",
    "WebGPU",
    "WebAudio",
    "WebAnimations",
    "WebSocket",
    "WebRTC",
    "WebAssembly",
    "WebAuthn",
    "WebComponents",
    "WebVitals",
    "WebP",
    "WebM",
    "WebVTT",
    "IndexedDB",
    "ServiceWorker",
    "LocalStorage",
    "SessionStorage",
    "ShadowDOM",
    "CustomElements",
    "DevTools",
    "OpenGraph",
    "OpenType",
    "OpenID",
    "OpenIDConnect",
    "OAuth",
    "OAuth2",
    "TrueType",
    "PostScript",
    "PowerShell",
    "MacOS",
    "NoSQL",
    "SaaS",
    "PaaS",
    "IaaS",
    "B2B",
    "B2C",
    "D2C",
  ].map((word) => word.toLowerCase()),
);

const BRAND_PREFIXES =
  /^(?:React|Vue|Svelte|Angular|Next|Nuxt|Astro|Tailwind|Bootstrap|Framer|GSAP|Lenis|Sonner|Three|D3|Lucide|Radix|Shadcn|Zustand|Redux|Jotai|MobX|Supabase|Firebase|Postgres|MySQL|SQLite|MongoDB|Redis|Prisma|Drizzle|GraphQL|Stripe|Vercel|Netlify|Cloudflare|Web3|IPFS|Solana|Ethereum|OpenAI|Gemini|Anthropic|Claude|ChatGPT|GPT|Midjourney|Figma|WordPress|WooCommerce|Shopify|Webflow|Squarespace|Playwright|Cypress|Jest|Vitest|Vite|Webpack|Node|Google)/;

const HINT = {
  legacyFraming: "frame the bar as a portable QUALITY standard; complexity is not the goal",
  legacySection:
    "replace legacy domain/style/system sections with the five outcome-based headings",
  complexity:
    "more complexity/density is not better; state the outcome that fits the brief",
  gradedLevel: "drop numeric level rankings; state the outcome and how to verify it",
  color: "name the role/contrast/hierarchy outcome, not a concrete color value",
  dimension: "state the intended effect as an outcome, not a concrete size value",
  cssValue: "describe motion feel and purpose, not an easing curve or duration literal",
  customProp: "design tokens/properties are implementation; name the invariant they serve",
  cssRecipe: "describe the craft criterion, not a CSS declaration or API recipe",
  font: "describe the typeface's role and qualities, not a font name",
  brand:
    "library/framework/brand/stack names are choices for this brief, not bar requirements",
  filePath: "no project/file paths — state the outcome and how to verify it",
  identifier: "no component/hook/API identifiers — state the behavior instead",
} as const;

/**
 * Negation guard for mandate-shaped patterns: "more complexity is not better"
 * and "do not set a complexity floor" are anti-lock-in statements, not leaks.
 */
function negatedNear(text: string, index: number, length: number): boolean {
  const before = text.slice(Math.max(0, index - 60), index);
  const after = text.slice(index + length, index + length + 40);
  const neg =
    /\b(?:not|never|no|avoid|avoiding|without|don'?t|do\s+not|doesn'?t|isn'?t|aren'?t|rather\s+than|instead\s+of|refuse|reject|against|stop|less|fewer)\b/i;
  return neg.test(before) || neg.test(after);
}

/** React-the-framework vs "React" the imperative verb ("react to input"). */
function reactIsVerb(text: string, index: number, length: number): boolean {
  const after = text.slice(index + length, index + length + 24);
  return /^[ \t]+(?:to|with|on|against|quickly|fast|promptly|immediately|gracefully|appropriately|without|when|as|by)\b/i.test(
    after,
  );
}

const FILE_EXT_ALT =
  "tsx?|jsx?|mjs|cjs|css|scss|sass|less|vue|svelte|html?|json|mdx?|py|rb|rs|go|php|sql|ya?ml|toml|sh|bash|bat|ps1|svg|png|jpe?g|webp|gif|pdf|txt|lock|map";

const SOURCE_DIR_ALT =
  "src|components|pages|styles|hooks|routes|utils|node_modules|\\.clasp|lib|dist|coverage|vendor";

const MULTIWORD_FONTS =
  "(?:Space Grotesk|Playfair Display|DM Sans|DM Serif(?: Display| Text)?|IBM Plex(?: Sans| Serif| Mono)?|JetBrains Mono|Fira (?:Code|Sans|Mono)|Source (?:Sans|Serif|Code)(?: Pro| 3| 4)?|SF Pro|SF Mono|Segoe UI|Times New Roman|Libre Baskerville|EB Garamond|Cormorant Garamond|Instrument (?:Serif|Sans)|Cabinet Grotesk|Clash Display|General Sans|Plus Jakarta Sans|Work Sans|Bricolage Grotesque|Archivo (?:Black|Narrow)|Barlow (?:Condensed|Semi Condensed)|Crimson (?:Text|Pro)|Roboto (?:Mono|Slab|Condensed)|Helvetica Neue|Courier New|Gill Sans)";

const SINGLEWORD_FONTS =
  "(?:Inter|Georgia|Arial|Helvetica|Verdana|Tahoma|Calibri|Cambria|Consolas|Menlo|Monaco|Futura|Optima|Palatino|Garamond|Baskerville|Didot|Bodoni|Lato|Roboto|Poppins|Montserrat|Raleway|Oswald|Merriweather|Newsreader|Fraunces|Recoleta|Canela|Satoshi|Syne|Manrope|Sora|Urbanist|Outfit)";

const FONT_CONTEXT =
  "font|fonts|typeface|type\\s+face|display\\s+face|body\\s+face|set\\s+in|typeset\\s+in|typeset\\s+with|paired\\s+with|pair(?:ed)?\\s+to";

function looksLikeFontName(value: string): boolean {
  const v = value.trim();
  if (!v || v.length < 2 || v.length > 40) return false;
  if (!/^[A-Z][A-Za-z0-9]*(?:[ -][A-Z0-9][A-Za-z0-9]*)*$/.test(v)) return false;
  return !/^(?:CSS|HTML|TypeScript|JavaScript|ARIA|WCAG|AA|AAA|UI|UX|SVG|JSON|PNG|JPEG|WebP)$/.test(
    v,
  );
}

const BRAND_RULES: ReadonlyArray<{ re: RegExp }> = [
  // frameworks, runtimes, UI/motion libraries
  { re: /\bReact(?:\.js|JS|DOM| Native)?\b/ },
  { re: /\bVue(?:\.js|JS)?\b/ },
  { re: /\bSvelte(?:Kit|\.js|JS)?\b/ },
  { re: /\bAngularJS\b|\bAngular\s+(?:CLI|framework|app|application|project|component|components)\b/ },
  { re: /\bNext(?:\.js|JS)\b/i },
  { re: /\bNuxt(?:\.js|JS)?\b/i },
  { re: /\bAstro(?:\.js|JS)?\b/ },
  { re: /\bNode(?:\.js|JS)\b/i },
  { re: /\bjQuery\b/i },
  { re: /\bTailwind(?:CSS|\s+CSS)?\b/i },
  { re: /\bBootstrap(?:\s+(?:CSS|grid|classes?|framework|\d+)|\.js)\b/ },
  { re: /\bGSAP\b/i },
  { re: /\bFramer(?:\s+Motion)?\b/i },
  { re: /\bLenis\b/i },
  { re: /\bSonner\b/i },
  { re: /\bThree(?:\.js|JS)\b/i },
  { re: /\bD3(?:\.js)?\b/ },
  { re: /\bChart\.js\b/i },
  { re: /\banime\.js\b/i },
  { re: /\bLottie\b/i },
  { re: /\bLucide\b/i },
  { re: /\bRadix(?:\s+UI)?\b/i },
  { re: /\bshadcn(?:\/ui)?\b/i },
  { re: /\bdaisyUI\b/i },
  { re: /\b(?:Material\s+UI|MUI)\b/ },
  { re: /\bChakra(?:\s+UI)?\b/ },
  { re: /\bZustand\b/i },
  { re: /\bRedux\b/i },
  { re: /\bJotai\b/i },
  { re: /\bMobX\b/i },
  { re: /\b(?:React\s+Query|TanStack(?:\s+Query)?)\b/i },
  { re: /\bAxios\b/i },
  { re: /\bZod\b/ },
  // data / backend / cloud brands
  { re: /\bSupabase\b/i },
  { re: /\bFirebase\b/i },
  { re: /\b(?:PostgreSQL|Postgres)\b/i },
  { re: /\bMySQL\b/i },
  { re: /\bSQLite\b/i },
  { re: /\bMongoDB\b/i },
  { re: /\bRedis\b/i },
  { re: /\bPrisma\b/i },
  { re: /\bDrizzle\b/ },
  { re: /\bGraphQL\b/i },
  { re: /\bStripe\b/ },
  { re: /\bVercel\b/i },
  { re: /\bNetlify\b/i },
  { re: /\bCloudflare\b/i },
  { re: /\b(?:AWS|Amazon\s+Web\s+Services)\b/ },
  // web3 / AI / site-builder / test-tool products seen in the old corpus
  { re: /\bweb\s?3\b/i },
  { re: /\bIPFS\b/i },
  { re: /\bSolana\b/i },
  { re: /\bEthereum\b/i },
  { re: /\bNFTs?\b/i },
  { re: /\bdApps?\b/i },
  { re: /\bOpenAI\b/i },
  { re: /\bGemini\b/ },
  { re: /\bAnthropic\b/i },
  { re: /\bClaude\b/ },
  { re: /\b(?:ChatGPT|GPT(?:-\d(?:\.\d+)?)?)\b/ },
  { re: /\bMidjourney\b/i },
  { re: /\bFigma\b/ },
  { re: /\bWordPress\b/i },
  { re: /\bWooCommerce\b/i },
  { re: /\bShopify\b/i },
  { re: /\bWix\b/ },
  { re: /\bWebflow\b/i },
  { re: /\bSquarespace\b/i },
  { re: /\b(?:npm|pnpm|npx)\b/i },
  { re: /\bGoogle\s+Fonts\b/i },
  { re: /\bPlaywright\b/i },
  { re: /\bCypress\b/i },
  { re: /\bJest\b/ },
  { re: /\bVitest\b/i },
  { re: /\bVite\b/ },
  { re: /\bWebpack\b/i },
];

interface ScanRule {
  kind: StyleLeakKind;
  re: RegExp;
  hint: string;
  skip?: (match: RegExpMatchArray, text: string) => boolean;
}

const SCAN_RULES: ScanRule[] = [
  {
    kind: "legacy-framing",
    re: /\b(?:portable\s+)?quality\s*(?:&|and|\+)\s*complexity\b/gi,
    hint: HINT.legacyFraming,
    skip: (m, text) => negatedNear(text, m.index ?? 0, m[0].length),
  },
  {
    kind: "legacy-section",
    re: /^#{1,4}\s*(?:Domains\s*(?:&|and|&amp;)\s*scale|Style\s+families|Systems\s*(?:&|and|&amp;)\s*methods|Cross[- ]cutting\s+craft|Imagery\s*(?:&|and|&amp;)\s*composition|Documents\s*(?:&|and|&amp;)\s*research(?:\s+quality)?)\b[^\n]*$/gim,
    hint: HINT.legacySection,
  },
  {
    kind: "complexity-mandate",
    re: new RegExp(
      [
        "\\b(?:more|higher|greater|maximum|maximal|max)\\s+(?:complexity|density)\\b",
        "\\b(?:complexity|density)\\s+(?:floor|minimum|target|mandate|requirement)\\b",
        "\\b(?:prefer|favor|favour|chase|chasing|maximize|maximise|maximizing|maximising|reward|rewards|rank|ranks)\\s+(?:more\\s+|higher\\s+|maximum\\s+)?(?:complexity|density)\\b",
        "\\b(?:complexity|density)\\s+(?:is|as)\\s+(?:the\\s+|a\\s+)?(?:goal|target|bar|metric|ranking|king)\\b",
        "\\b(?:complexity|density)\\s+(?:must|should)\\s+(?:be\\s+)?(?:high|high\\s+enough|maximi[sz]ed|deep|layered|increased)\\b",
      ].join("|"),
      "gi",
    ),
    hint: HINT.complexity,
    skip: (m, text) => negatedNear(text, m.index ?? 0, m[0].length),
  },
  {
    kind: "graded-level",
    re: /\bLevels?\s+[1-5](?:\s*[–—-]\s*[1-5])?\b/g,
    hint: HINT.gradedLevel,
  },
  {
    kind: "color-literal",
    re: /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g,
    hint: HINT.color,
  },
  {
    kind: "color-literal",
    re: /\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color-mix|color|device-cmyk)\s*\([^()\n]{0,80}\)/gi,
    hint: HINT.color,
  },
  {
    kind: "dimension-literal",
    re: /\b\d+(?:\.\d+)?\s*(?:px|rem|em|vh|vw|vmin|vmax|pt)\b/gi,
    hint: HINT.dimension,
  },
  {
    kind: "css-value",
    re: /\b(?:cubic-bezier|steps|linear)\s*\(/gi,
    hint: HINT.cssValue,
  },
  {
    kind: "css-value",
    re: /\bease-(?:in-out|in|out)\b/gi,
    hint: HINT.cssValue,
  },
  {
    kind: "css-value",
    re: /\b(?:animation|transition|duration|delay|easing|timing|tween|fade|slide|reveal|hover|motion)\b[^.;\n]{0,40}?\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?|milliseconds?)\b/gi,
    hint: HINT.cssValue,
  },
  {
    kind: "css-custom-property",
    re: /--[a-z][a-z0-9-]*\s*:/gi,
    hint: HINT.customProp,
  },
  {
    kind: "css-custom-property",
    re: /var\(\s*--[a-z0-9-]+\s*\)/gi,
    hint: HINT.customProp,
  },
  {
    kind: "font-name",
    re: /\bfont-family\s*:[^;\n`]+/gi,
    hint: HINT.font,
  },
  {
    kind: "font-name",
    re: /\b@font-face\b/gi,
    hint: HINT.font,
  },
  {
    kind: "font-name",
    re: new RegExp("\\b" + MULTIWORD_FONTS + "\\b", "gi"),
    hint: HINT.font,
  },
  {
    kind: "font-name",
    re: new RegExp(
      "[\"“'‘]\\s*(?:" + SINGLEWORD_FONTS + "|" + MULTIWORD_FONTS + ")\\s*[\"”'’]",
      "gi",
    ),
    hint: HINT.font,
  },
  {
    kind: "font-name",
    re: new RegExp(
      "\\b(?:" + FONT_CONTEXT + ")\\b[^.\\n]{0,40}?\\b" + SINGLEWORD_FONTS + "\\b",
      "gi",
    ),
    hint: HINT.font,
  },
  {
    kind: "font-name",
    re: new RegExp(
      "\\b(?:" + FONT_CONTEXT + ")\\b[^.\\n]{0,40}?[\"“'‘]([^\"”'’\\n]{2,40})[\"”'’]",
      "gi",
    ),
    hint: HINT.font,
    // Unknown single-word quoted labels ("font picks that look 'Safe'") are not
    // font names; a quoted multi-word Title Case name next to "font"/"set in" is.
    skip: (m) => !looksLikeFontName(m[1] || "") || !/\s/.test(String(m[1] || "").trim()),
  },
  {
    kind: "css-recipe",
    re: /(?:^|[ \t;{(`"'])(?:box-shadow|text-shadow|font-size|font-weight|line-height|letter-spacing|text-transform|grid-template-columns|grid-template-rows|backdrop-filter|border-radius|mix-blend-mode|clip-path|text-decoration)\s*:\s*[^;\n`]{0,120}/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /(?:^|[ \t;{(`"'])(?:transition|animation)(?:-[a-z-]+)?\s*:\s*(?=[^;\n`]*\b\d+(?:\.\d+)?\s*(?:ms|s)\b|[^;\n`]*\b(?:cubic-bezier|steps|ease|linear)\b)[^;\n`]{0,120}/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /(?:^|[ \t;{(`"'])(?:opacity\s*:\s*[\d.]+|overflow\s*:\s*(?:hidden|auto|scroll|clip|visible)\b)[^;\n`]{0,40}/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /\b(?:width|height|min-width|max-width|min-height|max-height|gap|padding|margin)\s*:\s*(?:[\d.]+\s*(?:px|rem|em|vh|vw|%|ch|fr|pt)|auto\b|fit-content|calc\(|clamp\(|minmax\()[^;\n`]*/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /\b(?:minmax|clamp|calc)\s*\(/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /\b(?:linear-gradient|radial-gradient|conic-gradient)\s*\(/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /@(?:keyframes)\b/gi,
    hint: HINT.cssRecipe,
  },
  {
    kind: "css-recipe",
    re: /\bdata-[a-z0-9-]+\s*=\s*["'][^"']+["']/gi,
    hint: HINT.cssRecipe,
  },
  ...BRAND_RULES.map((rule) => ({
    kind: "library-or-brand" as const,
    // Brand patterns are written without /g; matchAll requires a global regex.
    re: new RegExp(
      rule.re.source,
      rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`,
    ),
    hint: HINT.brand,
    skip:
      rule.re.source === "\\bReact(?:\\.js|JS|DOM| Native)?\\b"
        ? (m: RegExpMatchArray, text: string) =>
            m[0] === "React" && reactIsVerb(text, m.index ?? 0, m[0].length)
        : undefined,
  })),
  {
    kind: "file-path",
    re: /(?:^|[ \t(`"'])(?:[A-Za-z]:\\|~\/|\.{1,2}\/)[^\s`"'<>|]+/g,
    hint: HINT.filePath,
  },
  {
    kind: "file-path",
    re: new RegExp(
      "(?:^|[ \\t(`\"'])(?:[\\w.-]+\\/)+[\\w.-]+\\.(?:" + FILE_EXT_ALT + ")\\b",
      "gi",
    ),
    hint: HINT.filePath,
  },
  {
    kind: "file-path",
    re: new RegExp(
      "(?:^|[ \\t(`\"'])(?:" + SOURCE_DIR_ALT + ")\\/[\\w./-]+",
      "g",
    ),
    hint: HINT.filePath,
  },
  {
    kind: "file-path",
    re: new RegExp("(?<![\\w./\\\\-])[\\w.-]+\\.(?:" + FILE_EXT_ALT + ")\\b", "gi"),
    hint: HINT.filePath,
  },
  {
    kind: "code-identifier",
    re: /\b[A-Z][A-Za-z0-9]*(?:[a-z][A-Z]|[A-Z][a-z])[A-Za-z0-9]*\b/g,
    hint: HINT.identifier,
    skip: (m) => {
      const v = m[0];
      return CRAFT_VOCAB.has(v.toLowerCase()) || BRAND_PREFIXES.test(v);
    },
  },
  {
    kind: "code-identifier",
    re: /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g,
    hint: HINT.identifier,
  },
  {
    kind: "code-identifier",
    re: /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g,
    hint: HINT.identifier,
  },
  {
    kind: "code-identifier",
    re: /\b__[a-z][a-z0-9_]*__\b/g,
    hint: HINT.identifier,
  },
  {
    kind: "code-identifier",
    re: /\b(?:useState|useEffect|useMemo|useCallback|useContext|useReducer|useRef|useId|useLayoutEffect|useTransition|useDeferredValue|useSyncExternalStore|useImperativeHandle|useInsertionEffect|useOptimistic|useActionState|useFormStatus)\b/g,
    hint: HINT.identifier,
  },
];

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  const end = Math.min(index, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Deterministic scan for obvious corpus/style leakage in a standard:
 * concrete color/size/timing values, CSS recipes/tokens, font names, library/
 * framework/brand/stack names, file paths, code identifiers, numeric level
 * rankings, legacy framing/sections and complexity mandates. Returns [] for a
 * clean, outcome-based quality bar. Craft vocabulary (HTML, CSS, TypeScript,
 * accessibility, responsive, animation, grid, ...) is not flagged.
 */
export function standardStyleLeaks(content: string): StyleLeak[] {
  const text = String(content ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const leaks: StyleLeak[] = [];
  const seen = new Set<string>();
  for (const rule of SCAN_RULES) {
    if (leaks.length >= MAX_LEAKS) break;
    const matches = text.matchAll(rule.re);
    for (const m of matches) {
      if (leaks.length >= MAX_LEAKS) break;
      const raw = String(m[0] ?? "");
      if (!raw.trim()) continue;
      if (rule.skip && rule.skip(m, text)) continue;
      const match = raw
        .replace(/\s+/g, " ")
        .replace(/^[ \t(`"']+/, "")
        .trim()
        .slice(0, 80);
      if (!match) continue;
      const key = match.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      leaks.push({
        kind: rule.kind,
        match,
        line: lineNumberAt(text, m.index ?? 0),
        hint: rule.hint,
      });
    }
  }
  return leaks;
}

/** Compact one-line leak list for a judge reason / progress line. */
export function styleLeakSummary(leaks: StyleLeak[], max = 6): string {
  if (!leaks.length) return "";
  const shown = leaks
    .slice(0, max)
    .map((leak) => `${leak.kind} "${leak.match}"`)
    .join("; ");
  return leaks.length > max ? `${shown}; +${leaks.length - max} more` : shown;
}

/** Detailed leak bullets for the bounded repair prompt. */
export function formatStyleLeaks(leaks: StyleLeak[], max = 24): string {
  if (!leaks.length) return "";
  const lines = leaks
    .slice(0, max)
    .map(
      (leak) =>
        `- [${leak.kind}] line ${leak.line}: "${leak.match}" — ${leak.hint}`,
    );
  if (leaks.length > max) lines.push(`- …and ${leaks.length - max} more findings`);
  return lines.join("\n");
}

/** The one-line reason used wherever a leaky standard is refused. */
export function styleLeakReason(leaks: StyleLeak[]): string {
  return (
    `style-lock leaks (${leaks.length}): ${styleLeakSummary(leaks)}. ` +
    "A portable QUALITY bar states outcomes and how to verify them; remove concrete " +
    "colors/sizes/easing/timings/tokens, font names, library/framework/brand/stack names, " +
    "file paths, code identifiers, numeric level rankings and legacy style/domain sections."
  );
}

/** Measurable, verifiable outcome/craft vocabulary (not slogans). */
export function hasMeasurableBarSignals(content: string): boolean {
  const t = String(content ?? "");
  // Dimension = something craft/outcome-shaped is named (at least two distinct
  // dimensions: "be original" alone is not a bar). Demand = it is stated as a
  // criterion to meet or check. "Check things" alone has demand but no
  // dimension; "be polished" has neither.
  const dimension =
    /\b(?:outcome|observable|verif\w*|measur\w*|accessib\w*|responsive|performan\w*|hierarch\w*|contrast|fit(?:s|ting)?|brief|error|empty|loading|honest\w*|maintainab\w*|secur\w*|original\w*|keyboard|focus|readab\w*|legib\w*|purpose|craft|depth|motion|interaction|content|state|typograph\w*|composition|usability|usable|consisten\w*|clarity|layout|visual)\b/gi;
  const dims = new Set(
    (t.match(dimension) || []).map((word) => word.toLowerCase()),
  );
  if (dims.size < 2) return false;
  const demand =
    /\b(?:must|should|never|not|every|each|when|before|after|shows?|reports?|verif\w*|tests?|checks?|measures?|measured|observable|demonstrat\w*|deliver\w*|avoid|require[sd]?|reject\w*|fails?|failure|honest\w*|serve[sd]?|accessible|usable|consistent)\b/i;
  return demand.test(t);
}

/**
 * A good STANDARD is a portable QUALITY bar: style-agnostic outcome/craft
 * criteria a fresh instance can apply and verify. A bad one leaks the corpus's
 * styles/stacks/fonts/tokens/identifiers or is a feature/file inventory, a
 * recipe lock, or slogan-only.
 */
export function assessStandardQuality(
  content: string,
  _opts?: {
    domains?: string[];
    imageFiles?: number;
    pdfFiles?: number;
    hasResearch?: boolean;
    files?: number;
  },
): StandardQualityResult {
  const text = normalizeStandardSectionHeadings(String(content ?? "").trim());
  if (text.length < 40) {
    return {
      ok: false,
      code: "too_short",
      reason: "standard too short — need a portable QUALITY bar a fresh instance can apply and verify",
    };
  }
  const leaks = standardStyleLeaks(text);
  const fileRefs = countFileInventoryRefs(text);
  const featureHits = countFeatureChecklistHits(text);
  const recipeHits = countRecipeLocks(text);
  const bullets = Math.max(1, (text.match(/^\s*[-*]\s+/gm) || []).length);
  const missingSections = missingStandardSections(text);

  if (leaks.length > 0) {
    return {
      ok: false,
      code: "style_leak",
      leakHits: leaks.length,
      leaks,
      missingSections,
      fileRefs,
      featureHits,
      recipeHits,
      reason: styleLeakReason(leaks),
    };
  }

  // Feature / capability shopping list (legacy inventory fixture).
  if (featureHits >= 8 || (featureHits >= 5 && featureHits / bullets >= 0.4)) {
    return {
      ok: false,
      code: "feature_checklist",
      leakHits: 0,
      leaks: [],
      missingSections,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard reads as a product FEATURE checklist (Implement/Expose/Architect capabilities, " +
        "billing quotas, admin consoles, WebGL manager APIs). Rewrite as a quality BAR: observable " +
        "outcomes, transferable craft criteria, verification, anti-patterns and range — not systems to rebuild.",
    };
  }

  // Recipe locks dominating the doc (CSS APIs, markup ratios, token names as mandates).
  if (recipeHits >= 8 || (recipeHits >= 5 && recipeHits / bullets >= 0.4)) {
    return {
      ok: false,
      code: "recipe_locks",
      leakHits: 0,
      leaks: [],
      missingSections,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard locks concrete CSS/API recipes (data-* contracts, hex box-shadows, --token maps, " +
        "markup ratios). State outcome criteria and anti-patterns instead of mandatory implementation APIs.",
    };
  }

  // File/app inventory without the portable outcome shape.
  if (fileRefs >= 6 || (fileRefs >= 3 && fileRefs / bullets >= 0.35)) {
    return {
      ok: false,
      code: "inventory",
      leakHits: 0,
      leaks: [],
      missingSections,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard reads as a baseline file/app inventory (names concrete files or products). " +
        "Rewrite as a portable QUALITY bar: outcomes, craft criteria, verification and anti-patterns.",
    };
  }

  if (text.length >= 60 && missingSections.length > 0) {
    return {
      ok: false,
      code: "missing_sections",
      leakHits: 0,
      leaks: [],
      missingSections,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        `standard is missing required outcome-based section(s): ${missingSections.join(", ")}. ` +
        `A portable QUALITY bar needs ${STANDARD_REQUIRED_SECTIONS.join(", ")} so a fresh instance ` +
        "can apply and verify it without reopening the corpus.",
    };
  }

  // Slogan-only bars: measurable/verifiable criteria are absent or too thin.
  // Judge the section bodies, not the headings: "### Outcome bar" / "###
  // Verification & honesty" alone must not satisfy the dimension check.
  const bodyText = text.replace(/^#{1,3}\s+[^\n]*$/gm, "");
  if (
    text.length >= 60 &&
    (!hasMeasurableBarSignals(bodyText) || (bullets < 3 && !/\n\s*\n[^\n#-]/.test(bodyText)))
  ) {
    return {
      ok: false,
      code: "thin_bar",
      leakHits: 0,
      leaks: [],
      missingSections,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard does not state measurable, verifiable OUTCOME/craft criteria (or has almost no " +
        "concrete bullets). A fresh instance must know what good looks like and how to verify it " +
        "from this text alone — not 'be polished' slogans.",
    };
  }

  return {
    ok: true,
    leakHits: 0,
    leaks: [],
    missingSections,
    fileRefs,
    featureHits,
    recipeHits,
  };
}

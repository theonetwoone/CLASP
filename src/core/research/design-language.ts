/**
 * DESIGN LANGUAGE HANDOVER — turning opened sources into the context a build can actually use.
 *
 * WHY THIS EXISTS (the owner's report, 2026-09-29): *"still not impressive results seems less inpired by
 * what it finds and still not super good sources it lands on as candidate design inpiration it really need
 * to be able to both deply understand the task but also the sources and the acutal research task to
 * handover and build the correct context!"*
 *
 * MEASURED (`run_mumg7s2o_asxw79`): the run opened 11 pages and the served design research was a plan of
 * search ideas; the design facts it found lived only as prose in the model's own turns. Nothing took the
 * fonts, type sizes, colour values, grid and motion timings OUT of the sources and put them in front of
 * the build as facts with attribution — and nothing checked that the delivered CSS carries any of them.
 * The built site invented its own "acid brutalist" palette while the sources it read had measurable,
 * different design languages.
 *
 * WHAT THIS MODULE DOES:
 *   · EXTRACTS measured facts from what a read produced — font families, font sizes (including `clamp`),
 *     role-attributed colour values, grid/container definitions, transition durations and easings, named
 *     techniques, and one verbatim quote. Measurements, not impressions.
 *   · KEEPS ATTRIBUTION. Every fact carries the URL and the evidence class it came from, and aggregators
 *     are recorded as leads (they point at a source; they are not a design language to copy).
 *   · RENDERS THE HANDOVER: a compact `## DESIGN LANGUAGE (measured)` block naming, per source, what that
 *     source actually does — plus the COMMITMENTS the build must realise (type, colour, grid, motion).
 *   · CHECKS THE DELIVERY against those commitments, because a handover nobody verifies is a suggestion.
 *
 * HONEST BOUNDARY: this reads the text of a page a research tool fetched (or the model's own per-candidate
 * report of it). It is not a computed-style probe of the live DOM; when the page's CSS is not in the
 * fetched text, the facts come from the report and are labelled as report-derived rather than measured.
 */

import { classifyEvidenceSource, type EvidenceClass } from "./satisfaction";
import * as fs from "fs";
import * as path from "path";
import { builtinSkillsDir } from "../context/skills";

export interface DesignFacts {
  url: string;
  domain: string;
  class: EvidenceClass;
  title?: string;
  /** Font families named by the source's own CSS or type description. */
  fonts: string[];
  /** Font sizes / fluid type expressions. */
  sizes: string[];
  /** Colour values, with the role they were declared for. */
  colors: string[];
  /** Grid, container and spacing definitions. */
  layout: string[];
  /** Transition/animation durations and easings. */
  motion: string[];
  /** Interaction behaviours named by the source. */
  interaction: string[];
  /**
   * ADVANCED TECHNIQUES AND EFFECTS as MECHANISMS, with their parameters — the part of a design that
   * transfers across domains and themes: a scroll-driven reveal with its threshold and easing, a pinned
   * section, a marquee loop, blend/filter/clip treatments, a WebGL canvas, the libraries carrying them.
   * A mechanism is reusable on any subject; a look is not.
   */
  effects: string[];
  /** Techniques the source teaches (prose-level, kept verbatim so they can be judged). */
  techniques: string[];
  /** One verbatim quote from the source, when the read contained one. */
  quote?: string;
  /** How the facts were obtained, so a reader knows what is measured and what is reported. */
  basis: "page-css" | "reported-read";
}

export interface DesignLanguageRecord {
  sources: DesignFacts[];
  /** The facts the build is required to realise, attributed to where each came from. */
  commitments: {
    fonts: string[];
    colors: string[];
    motion: string[];
    layout: string[];
    /** Transferable mechanisms the build should actually use, at least one per committed effect. */
    effects: string[];
  };
}

const GENERIC_FAMILIES = new Set([
  "sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif",
  "ui-serif", "ui-monospace", "inherit", "initial", "unset", "revert", "arial", "helvetica",
  "times", "times new roman", "courier", "courier new", "verdana", "tahoma", "georgia",
]);

const TECHNIQUE_WORDS = [
  "type scale", "typographic", "palette", "contrast", "grid", "layout", "motion", "transition",
  "scroll", "cursor", "hover", "reveal", "parallax", "morph", "mask", "clip-path", "blend",
  "webgl", "shader", "canvas", "marquee", "sticky",
];

const LIBRARY_RE = /\b(?:gsap|lenis|locomotive|three\.?js|framer(?:-motion)?|motion\.?one|barba|rive|rive\.js|anime\.?js|swiper|splide|curtains\.?js|ogl|pixi)\b/gi;

function uniq(values: Array<string | undefined>, limit: number): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (!text || out.some((existing) => existing.toLowerCase() === text.toLowerCase())) continue;
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Extract the design facts a read actually contains. Deterministic and conservative: it only reports what
 * the text states, so an empty list is a real answer ("this source taught nothing measurable").
 */
export function extractDesignFacts(
  url: string,
  input: { title?: string; text: string; class?: EvidenceClass; subjectDomains?: string[] },
): DesignFacts {
  const raw = String(input.text || "");
  const classified = classifyEvidenceSource(url, {
    title: input.title,
    text: raw,
    ...(input.subjectDomains ? { subjectDomains: input.subjectDomains } : {}),
  });
  const value = (re: RegExp, group = 1): string[] =>
    uniq(
      Array.from(raw.matchAll(re), (match) => match[group]),
      10,
    );

  const families = value(/font-family\s*:\s*([^;}\n]+)/gi)
    .flatMap((decl) => decl.split(",").map((part) => part.replace(/["']/g, "").trim()))
    .filter((name) => name && !GENERIC_FAMILIES.has(name.toLowerCase()) && name.length <= 40);
  const googleFonts = value(/fonts\.googleapis\.com\/css2?\?[^"'\s>]*family=([^&:"'\s>]+)/gi).map((name) =>
    name.replace(/\+/g, " "),
  );
  const cssVars = value(/--font[\w-]*\s*:\s*([^;}\n]+)/gi);
  const fonts = uniq([...families, ...googleFonts, ...cssVars], 6);

  const sizes = uniq(
    [
      ...value(/font-size\s*:\s*([^;}\n]+)/gi),
      ...value(/clamp\([^)\n]{4,60}\)/gi, 0),
      ...value(/(?:text|display|heading)[\w-]*\s*:\s*(clamp\([^)]*\))/gi),
    ],
    8,
  );

  const colors = uniq(
    [
      ...value(/(?:background(?:-color)?|color|fill|stroke|border(?:-color)?|--[\w-]*(?:color|accent|ink|bg)[\w-]*)\s*:\s*(#[0-9a-fA-F]{3,8})/gi),
      ...value(/(?:background(?:-color)?|color)\s*:\s*(rgba?\([^)]*\)|hsla?\([^)]*\))/gi),
    ],
    8,
  );

  const layout = uniq(
    [
      ...value(/grid-template-columns\s*:\s*([^;}\n]+)/gi),
      ...value(/(?:--?(?:container|max-width|gutter|grid|columns?)[\w-]*)\s*:\s*([^;}\n]+)/gi),
      ...value(/max-width\s*:\s*([^;}\n]+)/gi),
    ],
    8,
  );

  const durations = value(/(?:\d+(?:\.\d+)?)(?:ms|s)\b/gi);
  const easings = value(/cubic-bezier\([^)]*\)|(?:ease(?:-in|-out|-in-out)?|linear)\b/gi);
  const motion = uniq(
    [
      ...value(/(?:transition|animation)(?:-duration|-timing-function)?\s*:\s*([^;}\n]+)/gi),
      ...(durations.length && easings.length ? [`${durations.slice(0, 2).join("/")} ${easings[0]}`] : []),
    ].filter(Boolean) as string[],
    8,
  );

  const interaction = uniq(
    [
      ...Array.from(raw.matchAll(/\bcursor\s*:\s*(none|url\([^)]*\))/gi), (m) => `custom cursor (cursor: ${m[1]})`),
      ...Array.from(raw.matchAll(/\b(custom cursor|magnetic \w+|marquee|hover (?:reveal|state|effect)|scroll[- ]?(?:trigger|linked|driven)|parallax|proximity \w*|drag(?:gable)?|morph(?:ing)?)\b/gi), (m) => m[1]),
      ...Array.from(raw.matchAll(LIBRARY_RE), (m) => `${m[0]} animation library`),
    ],
    6,
  );

  const techniques = uniq(
    raw
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => sentence.length >= 40 && sentence.length <= 260)
      .filter((sentence) => TECHNIQUE_WORDS.some((word) => sentence.toLowerCase().includes(word)))
      .map((sentence) => sentence.trim()),
    4,
  );

  const quote =
    Array.from(raw.matchAll(/["“]([^"”]{60,240})["”]/g), (m) => m[1].trim()).sort((a, b) => b.length - a.length)[0] ||
    undefined;

  const sawCss = /font-family\s*:|grid-template-columns\s*:|transition\s*:|#[0-9a-fA-F]{6}\b/.test(raw);
  /**
   * EFFECTS: every probed mechanism, phrased as a transferable technique so it can be applied on another
   * subject. `animation: marquee 18s linear infinite` is a mechanism; "the site felt alive" is not.
   */
  const effects = uniq(
    [
      ...value(/library\s*:\s*([^;\n]+)/gi).map((name) => `library carrying the motion: ${name}`),
      ...value(/animation\s*:\s*([^;\n]+)/gi).map((decl) => `declared animation loop: ${decl}`),
      ...value(/position\s*:\s*(sticky)/gi).map(() => "pinned/sticky section while the page scrolls"),
      ...value(/scroll-behavior\s*:\s*([^;\n]+)/gi).map((value2) => `scroll behaviour: ${value2}`),
      ...value(/scroll-snap-type\s*:\s*([^;\n]+)/gi).map((value2) => `scroll snapping: ${value2}`),
      ...value(/mix-blend-mode\s*:\s*([^;\n]+)/gi).map((value2) => `blend treatment: mix-blend-mode ${value2}`),
      ...value(/backdrop-filter\s*:\s*([^;\n]+)/gi).map((value2) => `backdrop filter: ${value2}`),
      ...value(/filter\s*:\s*([^;\n]+)/gi).map((value2) => `filter treatment: ${value2}`),
      ...value(/clip-path\s*:\s*([^;\n]+)/gi).map((value2) => `clip-path reveal/shape: ${value2}`),
      ...value(/mask-image\s*:\s*([^;\n]+)/gi).map((value2) => `mask treatment: ${value2}`),
      ...value(/transform\s*:\s*([^;\n]+)/gi).map((value2) => `transform on an element: ${value2}`),
      ...value(/scroll-trigger-count\s*:\s*([^;\n]+)/gi).map((count) => `scroll-triggered animations registered: ${count}`),
      ...value(/canvas-context\s*:\s*([^;\n]+)/gi).map((kind) => `${kind} canvas rendering`),
      ...value(/canvas-elements\s*:\s*([^;\n]+)/gi).map((count) => `${count} canvas element(s) on the page`),
      ...interaction,
    ],
    10,
  );
  return {
    url,
    domain: classified.domain,
    class: input.class ?? classified.class,
    ...(input.title ? { title: input.title } : {}),
    fonts,
    sizes,
    colors,
    layout,
    motion,
    interaction,
    effects,
    techniques,
    ...(quote ? { quote } : {}),
    basis: sawCss ? "page-css" : "reported-read",
  };
}

/**
 * The commitments: what the build must realise, taken from the sources that can actually teach a design
 * (primary/secondary), never from a listing and never from a source that taught nothing.
 */
export function designCommitments(sources: DesignFacts[]): DesignLanguageRecord["commitments"] {
  const usable = sources.filter(
    (source) => source.class === "primary" || source.class === "secondary",
  );
  return {
    fonts: uniq(usable.flatMap((source) => source.fonts), 5),
    colors: uniq(usable.flatMap((source) => source.colors), 6),
    motion: uniq(usable.flatMap((source) => source.motion), 4),
    layout: uniq(usable.flatMap((source) => source.layout), 4),
    // Effects are the transferable half: a mechanism measured on a portfolio applies to a shop, a docs
    // site or a dashboard, because it is a behaviour rather than a look.
    effects: uniq(usable.flatMap((source) => source.effects), 6),
  };
}

export function buildDesignLanguageRecord(sources: DesignFacts[]): DesignLanguageRecord {
  return { sources, commitments: designCommitments(sources) };
}

/** How many commitment facts exist at all — the honest size of the handover. */
export function commitmentCount(record: DesignLanguageRecord): number {
  const { fonts, colors, motion, layout, effects } = record.commitments;
  return fonts.length + colors.length + motion.length + layout.length + effects.length;
}

/**
 * Where the design-DNA tools live in THIS install, or "" when they are absent.
 *
 * MEASURED (`run_muttp8od_ays8xf`, a real rebuild of a client site, 2026-10): the handover below was
 * served with measured facts from seven browsed award-level references, and the delivery carried the
 * SURFACE only — the reference's fonts, palette, container width and one easing — while its
 * mechanisms (a 38s ticker, `scroll-snap: x mandatory`, sticky, blend modes) never appeared, and the
 * run shipped a WebGL hero that threw `Cannot read properties of undefined` at runtime. Two causes,
 * both structural: the model never loaded the method skill (`skill_load` = 0 calls), and the tools the
 * skill names lived in the CLASP repo — a path that does not exist inside the project being edited.
 * So the method and an absolute, install-resolved tools path are served WITH the facts.
 */
function designDnaToolsDir(): string {
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    process.env.CLASP_DESIGN_DNA_TOOLS,
    path.join(builtinSkillsDir(), "..", "..", "scripts", "design-dna"),
    resources ? path.join(resources, "design-dna") : "",
  ].filter((value): value is string => !!value);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return path.resolve(candidate);
    } catch {
      /* an unreadable candidate is simply not the one */
    }
  }
  return "";
}

/** The method line appended to a served handover: what to load, and which tools exist here. */
export function designDnaMethodLine(): string {
  const tools = designDnaToolsDir();
  const head =
    "METHOD (what transfers): the facts above are the SOURCE's surface. Load the skill " +
    "`look-and-feel-transfer` (skill_load) for the mechanism protocol — literal values not adjectives, " +
    "mechanisms not looks, and `[UNOBSERVED]` named rather than filled in. `candidate-discovery` finds " +
    "sources for an ask of your own.";
  if (!tools) {
    return `${head} (Design-DNA tools were not found in this install; the protocol still applies.)`;
  }
  return (
    `${head} Tools ship with CLASP at ${tools} — run them with node from the project you are editing, ` +
    "and keep their output inside it: `read.cjs --urls=<source>` measures a page's shipped bytes, " +
    "`image-dna.cjs <shot.png>` measures a screenshot and `--compare=<reference.png>` checks your build " +
    "against the reference, `pipeline.cjs --ask=\"…\"` goes from an ask to a candidate shortlist plus " +
    "evidence. Pass `--out=.clasp/design-dna/<what>` so results land in THIS project, never in the app."
  );
}

/**
 * The served handover. Short, per-source, and it ends with the obligation and the rule for what to do when
 * a commitment cannot be met — so the build cannot quietly ignore the research and invent instead.
 */
export function renderDesignLanguageBlock(record: DesignLanguageRecord, opts?: { maxSources?: number }): string {
  const sources = record.sources.filter((source) => source.class === "primary" || source.class === "secondary");
  if (!sources.length) return "";
  const maxSources = opts?.maxSources ?? 5;
  const lines = [
    "## DESIGN LANGUAGE (measured from sources this run opened)",
    "These are facts taken from the sources, with the source named. Build FROM them: a chosen type scale, " +
      "palette, grid and motion, not an impression of them.",
  ];
  for (const source of sources.slice(0, maxSources)) {
    const parts: string[] = [];
    if (source.fonts.length) parts.push(`type: ${source.fonts.join(", ")}`);
    if (source.sizes.length) parts.push(`sizes: ${source.sizes.slice(0, 3).join(", ")}`);
    if (source.colors.length) parts.push(`colour: ${source.colors.join(", ")}`);
    if (source.layout.length) parts.push(`layout: ${source.layout.slice(0, 2).join(" | ")}`);
    if (source.motion.length) parts.push(`motion: ${source.motion.slice(0, 2).join(" | ")}`);
    if (source.interaction.length) parts.push(`interaction: ${source.interaction.slice(0, 3).join(", ")}`);
    lines.push(
      `- [${source.class}] ${source.domain}${source.title ? ` — ${source.title.slice(0, 80)}` : ""} (${source.basis})`,
    );
    if (parts.length) lines.push(`  ${parts.join(" · ")}`);
    if (source.effects.length) lines.push(`  effects/techniques: ${source.effects.slice(0, 4).join(" | ")}`);
    for (const technique of source.techniques.slice(0, 2)) lines.push(`  teaches: ${technique}`);
    if (source.quote) lines.push(`  verbatim: "${source.quote.slice(0, 200)}"`);
    if (!parts.length && !source.techniques.length) {
      lines.push("  taught nothing measurable — this read is a lead, not a design language");
    }
  }
  const { fonts, colors, motion, layout, effects } = record.commitments;
  const commitments: string[] = [];
  if (fonts.length) commitments.push(`type: choose and use one of ${fonts.join(", ")}`);
  if (colors.length) commitments.push(`colour: your palette must be traceable to ${colors.slice(0, 4).join(", ")} or to the project's own existing palette`);
  if (layout.length) commitments.push(`layout: use a stated grid/container (${layout.slice(0, 2).join(" | ")})`);
  if (motion.length) commitments.push(`motion: state the timings/easings you use (${motion.slice(0, 2).join(" | ")})`);
  if (effects.length) {
    commitments.push(
      `effects: USE at least two of these mechanisms, adapted to THIS subject (they are behaviours, not looks, ` +
        `so they carry across domains and themes): ${effects.slice(0, 4).join(" | ")}`,
    );
  }
  if (commitments.length) {
    lines.push(
      "COMMITMENTS (name them in your summary and put the values in the CSS):",
      ...commitments.map((commitment) => `- ${commitment}`),
      "If a commitment cannot be met, say which one and why in the delivery summary. Silent substitution " +
        "is what makes a build look uninspired by its own research.",
    );
  }
  // Served last so it is the final instruction the build reads before it starts writing.
  lines.push(designDnaMethodLine());
  lines.push(designAmbitionLine());
  return lines.join("\n");
}

/**
 * THE AMBITION REQUIREMENT — every served handover ends with it.
 *
 * MEASURED (`run_mutuwyvy_k9iiyy`, a real rebuild, 2026-10): the delivery was CRAFT-CORRECT and still
 * unimpressive. It had a dot-matrix canvas derived from the brand mark, DPR capped at 2, an
 * off-screen pause and a reduced-motion static frame — and it read as a genre default: acid green,
 * monospace, terminal console, ambient particle field. That combination would sit on any developer
 * or ops brand unchanged. The research facts were used; the IDEA was not derived.
 *
 * So the handover does not only carry facts and a method — it carries an obligation that the DESIGN be
 * specific: one compositional risk, one signature that could only belong to this subject, one real
 * interaction, and a named thing the design REFUSES to be. The delete-the-name test is the check.
 */
export function designAmbitionLine(): string {
  return (
    "AMBITION (the difference between competent and impressive, and the part research does not supply): " +
    "name ONE compositional risk — asymmetry, one oversized element, extreme negative space, a diagram as " +
    "the hero, one colour doing all the work — and take it. Name ONE signature that could only belong to " +
    "THIS subject (a real readout, a domain-correct unit, a computed value), not an ambient effect that " +
    "would sit equally on another brand. Name ONE real interaction the artifact needs, that changes what is " +
    "shown. Then write down what this design REFUSES to be — the genre default it could have fallen into " +
    "(for a technical brand that is usually: dark canvas, acid accent, monospace terminal, particle field). " +
    "Passing that default is not a style choice; it is the difference between a page about this subject and " +
    "a page about its category. Finally: DELETE THE NAME from the result — if the design could still belong " +
    "to another company unchanged, the subject was not used and the work is interchangeable, however clean " +
    "the code is."
  );
}

/**
 * Did the delivery realise the handover? Deterministic: the committed values must appear in the delivered
 * stylesheet/markup. A design language that exists only in the transcript is not a design.
 */
export function assessDesignLanguageFidelity(input: {
  record: DesignLanguageRecord;
  /** Delivered UI file contents, path → text. */
  files: Record<string, string>;
}): { ok: boolean; missing: string[]; matched: string[] } {
  const { fonts, colors, motion, layout } = input.record.commitments;
  const haystack = Object.values(input.files || {}).join("\n").toLowerCase();
  if (!haystack.trim()) return { ok: true, missing: [], matched: [] };
  // Whitespace-insensitive: the same declaration may be written `repeat(12, minmax(0, 1fr))` in the
  // source and `repeat(12,minmax(0,1fr))` in the delivery. Formatting is not a design difference.
  const flat = haystack.replace(/\s+/g, "");
  const has = (value: string): boolean => flat.includes(String(value).toLowerCase().replace(/\s+/g, ""));
  const matched: string[] = [];
  const missing: string[] = [];
  const check = (values: string[], label: string, matches: (value: string) => boolean): void => {
    if (!values.length) return;
    const hits = values.filter(matches);
    if (hits.length) matched.push(`${label}: ${hits.slice(0, 3).join(", ")}`);
    else missing.push(`${label}: none of ${values.slice(0, 4).join(", ")} appears in the delivery`);
  };
  check(fonts, "type", (font) => has(font));
  check(colors, "colour", (color) => has(color));
  check(motion, "motion", (value) => {
    const duration = /(\d+(?:\.\d+)?)(ms|s)\b/.exec(value);
    const easing = /cubic-bezier\([^)]*\)/.exec(value);
    return (!duration || has(duration[0])) && (!easing || has(easing[0]));
  });
  check(layout, "layout", (value) => has(value.slice(0, 40)));

  /**
   * EFFECTS — the axis that decides whether a page is distinctive, and the one this check used to skip.
   *
   * MEASURED (owner report on a real redesign, 2026-10): the delivery carried the sources' type,
   * palette, a grid and a duration — and read as "the easiest and blandest white design" — and it
   * PASSED, because fonts/colour/motion/layout were all present. The served handover asks for at least
   * two committed MECHANISMS; nothing verified that any of them was built. Values are the surface a
   * template can also carry; behaviour is what a source actually taught.
   *
   * Each effect phrase is matched against the implementation signatures that MUST exist for that family
   * of behaviour to be real in a delivered file. Deliberately generous per family, strict about families:
   * it is asking "did you build a mechanism at all", not "did you copy theirs".
   */
  const EFFECT_SIGNATURES: Array<[RegExp, RegExp]> = [
    [/scroll|scrub|pin|sticky|parallax/i, /position:\s*sticky|scrolltrigger|scroll-timeline|intersectionobserver|translate3d\(0,\s*-?\d|--progress|--scroll|scroll-snap/i],
    [/marquee|ticker|loop|infinite/i, /@keyframes|animation:\s*[^;]*infinite|marquee/i],
    [/reveal|mask|split|stagger|masked/i, /clip-path|overflow:\s*hidden|translate3d|stagger|splittext|line-mask/i],
    [/cursor|pointer|magnet/i, /pointermove|mousemove|cursor:\s*none|requestanimationframe/i],
    [/blend|filter|clip|duotone|grain|noise|halftone|grade|shader|webgl|canvas|3d/i, /mix-blend-mode|filter:|backdrop-filter|clip-path|<canvas|gl_fragcolor|getcontext\(['"]webgl|shadermaterial/i],
    [/video|media|film|footage/i, /<video|playsinline|poster=|preload=/i],
    [/transition|route|page|loader|preload|curtain/i, /@keyframes|transition:|view-transition|clip-path/i],
    [/sound|audio|haptic/i, /<audio|howler|audiocontext|createoscillator/i],
  ];
  const effects = input.record.commitments.effects || [];
  if (effects.length) {
    const realised = effects.filter((effect) => {
      const family = EFFECT_SIGNATURES.find(([phrase]) => phrase.test(effect));
      // An effect phrase with no known family cannot be verified; it is reported, never silently passed.
      return family ? family[1].test(haystack) || family[1].test(flat) : false;
    });
    if (realised.length) matched.push(`effects: ${realised.slice(0, 3).join(", ")}`);
    const required = Math.min(2, effects.length);
    if (realised.length < required) {
      missing.push(
        `effects: the sources taught ${effects.length} mechanism(s) (${effects.slice(0, 4).join(" | ")}) and the ` +
          `delivery implements ${realised.length} of the ${required} required. The committed values appear, so this ` +
          `page carries the source's surface without its behaviour — which is what a bland page with the right ` +
          `fonts looks like. Build at least ${required} of the mechanisms, or state in the summary which one you ` +
          `refused and why (a refusal is allowed; silence is not).`,
      );
    }
  }
  return { ok: missing.length === 0, missing, matched };
}

// Reject STANDARDs that inventory baseline apps/files or list product features
 // instead of stating an abstract quality + complexity bar for original work.

export interface StandardQualityResult {
  ok: boolean;
  reason?: string;
  fileRefs?: number;
  featureHits?: number;
  recipeHits?: number;
}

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

/** Imperative product/capability verbs — feature shopping list smell. */
export function countFeatureChecklistHits(content: string): number {
  const text = String(content ?? "");
  const patterns = [
    /^\s*[-*]\s+(Implement|Expose|Track|Architect|Maintain|Drive|Wrap|Construct|Render|Bundle|Manage|Synchronize|Standardize|Prevent|Scale|Decompose|Keep|Guard)\b/gim,
    /\b(token cost|unit margins?|3x markup|AbortSignal|payment.?intent|subscription health|feature flags?|token top-?ups?)\b/gi,
    /\b(multi-tab|admin(istrative)? (console|panel|architecture)|order fulfillment|product entitlements?)\b/gi,
    /\b(WebGL managers?|post-processing parameters?|halftone screen|duotone mapping)\b/gi,
  ];
  let n = 0;
  for (const re of patterns) {
    const m = text.match(re);
    if (m) n += m.length;
  }
  return n;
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

export function hasStyleConditionalSignals(content: string): boolean {
  return (
    /\b(when the ask|style famil|for (?:HUD|editorial|dashboard|instrument|thermal|quiet)|conditional bar|cross-style|cross.?cutting craft)\b/i.test(
      content,
    ) ||
    /###\s*(Style families|Cross-cutting|Anti-patterns)/i.test(content)
  );
}

export function hasCraftBarSignals(content: string): boolean {
  return /(complex|densit|interact|motion|anti-?pattern|craft|depth|accessib|perform|original|not clone|quality bar|type\/layout|honesty)/i.test(
    content,
  );
}

/** Concrete complexity/quality levels a fresh instance can apply without the corpus. */
export function hasComplexityLevelSignals(content: string): boolean {
  return (
    /\b(complexit|information densit|interaction depth|motion seriousness|edge cases?|empty.?states?|error.?states?|loading.?states?|multi-?step|layered|state machine|responsive|accessib|perf(?:ormance)?|craft depth|density)\b/i.test(
      content,
    ) &&
    /\b(quality|bar|depth|serious|honest|discipline|measurable|enough|must|require)\b/i.test(
      content,
    )
  );
}

/** Loose heading match — models often write "## Domains and scale" or drop ###. */
const DOMAIN_HEADING = {
  domains: /#{1,3}\s*Domains\s*(?:&|and|&amp;)\s*scale\b/i,
  systems: /#{1,3}\s*Systems\s*(?:&|and|&amp;)\s*methods\b/i,
  imagery: /#{1,3}\s*Imagery\s*(?:&|and|&amp;)\s*composition\b/i,
  documents: /#{1,3}\s*Documents\s*(?:&|and|&amp;)\s*research(?:\s+quality)?\b/i,
  style: /#{1,3}\s*Style\s+families\b/i,
  craft: /#{1,3}\s*Cross[- ]cutting\s+craft\b/i,
  anti: /#{1,3}\s*Anti[- ]patterns?\b/i,
} as const;

const HEADING_CANONICAL: Array<{ re: RegExp; to: string }> = [
  { re: /^#{1,3}\s*Domains\s*(?:&|and|&amp;)\s*scale\s*$/gim, to: "### Domains & scale" },
  { re: /^#{1,3}\s*Style\s+families\s*$/gim, to: "### Style families" },
  { re: /^#{1,3}\s*Systems\s*(?:&|and|&amp;)\s*methods\s*$/gim, to: "### Systems & methods" },
  { re: /^#{1,3}\s*Imagery\s*(?:&|and|&amp;)\s*composition\s*$/gim, to: "### Imagery & composition" },
  {
    re: /^#{1,3}\s*Documents\s*(?:&|and|&amp;)\s*research(?:\s+quality)?\s*$/gim,
    to: "### Documents & research quality",
  },
  { re: /^#{1,3}\s*Cross[- ]cutting\s+craft\s*$/gim, to: "### Cross-cutting craft" },
  { re: /^#{1,3}\s*Anti[- ]patterns?\s*$/gim, to: "### Anti-patterns" },
];

/** Rewrite common heading variants to the canonical ### forms the gate expects. */
export function normalizeStandardSectionHeadings(content: string): string {
  let out = String(content ?? "");
  for (const { re, to } of HEADING_CANONICAL) {
    out = out.replace(re, to);
  }
  return out;
}

export function hasRequiredBarSections(content: string): boolean {
  const t = String(content ?? "");
  // Prefer expanded multi-domain shape; still accept legacy 3-section bars for small corpora.
  return DOMAIN_HEADING.style.test(t) && DOMAIN_HEADING.craft.test(t) && DOMAIN_HEADING.anti.test(t);
}

export function hasExpandedDomainSections(
  content: string,
  opts?: {
    domains?: string[];
    imageFiles?: number;
    pdfFiles?: number;
    hasResearch?: boolean;
    files?: number;
  },
): { ok: boolean; missing: string[] } {
  const t = String(content ?? "");
  const missing: string[] = [];
  const files = opts?.files ?? 0;
  if (files >= 40 && !DOMAIN_HEADING.domains.test(t)) missing.push("Domains & scale");
  if (files >= 40 && !DOMAIN_HEADING.systems.test(t)) missing.push("Systems & methods");
  const domains = opts?.domains || [];
  if (
    (domains.includes("imagery") || (opts?.imageFiles ?? 0) >= 20) &&
    !DOMAIN_HEADING.imagery.test(t)
  ) {
    missing.push("Imagery & composition");
  }
  if (
    (domains.includes("documents") || (opts?.pdfFiles ?? 0) >= 1 || opts?.hasResearch) &&
    !DOMAIN_HEADING.documents.test(t)
  ) {
    missing.push("Documents & research quality");
  }
  return { ok: missing.length === 0, missing };
}

/**
 * A good STANDARD names craft/complexity dimensions, often style-conditional.
 * A bad one inventories files OR product capabilities / API recipes.
 * It must also be portable: a fresh instance can meet the user's expected
 * quality AND complexity from this text alone (no baseline reopen required).
 */
export function assessStandardQuality(
  content: string,
  opts?: {
    domains?: string[];
    imageFiles?: number;
    pdfFiles?: number;
    hasResearch?: boolean;
    files?: number;
  },
): StandardQualityResult {
  const text = normalizeStandardSectionHeadings(String(content ?? "").trim());
  if (text.length < 40) {
    return { ok: false, reason: "standard too short — need a measurable quality/complexity bar" };
  }
  const fileRefs = countFileInventoryRefs(text);
  const featureHits = countFeatureChecklistHits(text);
  const recipeHits = countRecipeLocks(text);
  const bullets = (text.match(/^\s*[-*]\s+/gm) || []).length || 1;

  // Many file refs relative to bullets → inventory dump.
  if (fileRefs >= 6 || (fileRefs >= 3 && fileRefs / bullets >= 0.35)) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard reads as a baseline file/app inventory (names concrete .tsx/.ts paths or products). " +
        "Rewrite as an abstract QUALITY + COMPLEXITY bar: craft density, interaction depth, " +
        "type/layout discipline, motion seriousness, anti-patterns — no 'as seen in FooPage.tsx', " +
        "no mandatory font/stack clones from samples.",
    };
  }

  // Feature / capability shopping list (the d:\test poison shape).
  if (featureHits >= 8 || (featureHits >= 5 && featureHits / bullets >= 0.4)) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard reads as a product FEATURE checklist (Implement/Expose/Architect capabilities, " +
        "billing quotas, admin consoles, WebGL manager APIs). Rewrite as a craft BAR: style-family " +
        "conditional depth, cross-cutting density/motion/honesty, anti-patterns — not systems to rebuild.",
    };
  }

  // Recipe locks dominating the doc (CSS APIs, markup ratios, token names as mandates).
  if (recipeHits >= 8 || (recipeHits >= 5 && !hasStyleConditionalSignals(text))) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard locks concrete CSS/API recipes (data-* contracts, hex box-shadows, --token maps, " +
        "markup ratios). State quality LEVELS and anti-patterns instead of mandatory implementation APIs.",
    };
  }

  const craft = hasCraftBarSignals(text);
  if (!craft && (fileRefs >= 2 || featureHits >= 3)) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard lacks quality/complexity dimensions — distill the BAR, not a shopping list of baseline files or features",
    };
  }

  // Large docs that are all features and no style-conditional craft.
  if (bullets >= 12 && featureHits >= 4 && !hasStyleConditionalSignals(text) && !craft) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard is a monoculture feature dump — add ### Style families (conditional bars) and " +
        "### Cross-cutting craft / ### Anti-patterns; remove product capability lists.",
    };
  }

  // Portable bar for a fresh instance: slogans / missing sections fail.
  if (text.length >= 120 && !hasRequiredBarSections(text) && !hasStyleConditionalSignals(text)) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard is not portable for a fresh instance — require ### Style families, " +
        "### Cross-cutting craft, and ### Anti-patterns so quality/complexity expectations " +
        "are explicit without reopening the baseline.",
    };
  }

  if (text.length >= 80 && (!craft || !hasComplexityLevelSignals(text))) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        "standard does not explain measurable QUALITY and COMPLEXITY levels " +
        "(density, interaction depth, motion seriousness, state/error honesty). " +
        "A fresh instance must know the bar from this text alone — not 'be polished' slogans.",
    };
  }

  // Multi-domain corpora must not collapse into CSS-only bars.
  const domainCheck = hasExpandedDomainSections(text, opts);
  if ((opts?.files ?? 0) >= 80 && !domainCheck.ok) {
    return {
      ok: false,
      fileRefs,
      featureHits,
      recipeHits,
      reason:
        `standard misses domain sections for this corpus: ${domainCheck.missing.join(", ")}. ` +
        "Cover Domains & scale, Systems & methods, and Imagery/Documents when those domains " +
        "exist — do not distill only UI/CSS tips from a multi-domain benchmark.",
    };
  }

  return { ok: true, fileRefs, featureHits, recipeHits };
}

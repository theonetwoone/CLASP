/**
 * Design-research brain — ask-anchored routing for frontend/app-design asks.
 * Criterion-first: model picks sources. Catalog hosts are soft hints only when
 * the ask is look/award/gallery-shaped. Backend/debug/plain Q&A stay off.
 */

import { isOpenUiAsk } from "../agent/delivery-gate";
import {
  isAttachmentComposeAsk,
  isCloneFromReferenceAsk,
} from "../agent/attachment-compose-intent";
import {
  DesignResearchCategory,
  DesignResearchRoute,
  allCuratedDesignHosts,
  getDesignResearchDomains,
  getDesignResearchRoutes,
  matchDesignResearchDomain,
  normalizeResearchHost,
} from "./design-sources";

const STYLE_KEYWORDS = [
  "brutalism",
  "brutalist",
  "minimal",
  "minimalist",
  "editorial",
  "magazine",
  "glassmorphism",
  "neumorphism",
  "retro",
  "vintage",
  "cyberpunk",
  "futuristic",
  "swiss",
  "bauhaus",
  "playful",
  "luxury",
  "premium",
  "organic",
  "scandinavian",
  "dark mode",
  "high-contrast",
  "maximalist",
  "impressive",
  "stunning",
  "aesthetic",
  "aesthetics",
  "beautiful",
  "elegant",
  "cinematic",
  "polished",
];

const PATTERN_KEYWORDS = [
  "hero",
  "navigation",
  "navbar",
  "pricing",
  "checkout",
  "onboarding",
  "dashboard",
  "analytics",
  "sidebar",
  "data table",
  "forms",
  "form",
  "gallery",
  "portfolio",
  "cards",
  "bento",
  "timeline",
  "faq",
  "empty state",
];

const MOTION_KEYWORDS = [
  "animation",
  "animated",
  "motion",
  "microinteraction",
  "micro-interaction",
  "hover",
  "parallax",
  "scroll",
  "reveal",
  "stagger",
];

const ACCESSIBILITY_KEYWORDS = [
  "accessible",
  "accessibility",
  "contrast",
  "wcag",
  "keyboard",
  "screen reader",
  "reduced motion",
  "aria",
];

/** Asks that are clearly NOT design-research — stay in-repo / API docs. */
const NON_DESIGN_RE =
  /\b(stack\s*trace|segfault|panic|nullpointer|typescript\s*error|compile\s*error|eslint|pytest|jest\s*fail|sql\s*query|migration|docker\s*compose|kubernetes|ci\/cd|github\s*actions|npm\s*install|package\.json|api\s*endpoint|rest\s*api|graphql|database\s*schema|prisma|redis|kafka|auth\s*token|jwt|oauth\s*bug|cors\s*error|fix\s*(the\s+)?(bug|crash|error|regression))\b/i;

const DESIGN_NEED_RE =
  /\b(landing\s*page|website|web\s*page|webgl|frontend|ui\s*(design|craft|kit)?|app\s*ui|dashboard|saas\s*(ui|dashboard)?|portfolio|ecommerce|e-commerce|storefront|design\s*system|typography|palette|glassmorphism|brutalist|hero\s*section|microinteraction|awwwards|showcase|impress|impressive|visually|aesthetics?|stunning|beautiful|elegant|polished|look\s*and\s*feel|make\s*it\s*pop|wow\s*factor)\b/i;

/** Look / award / mood-board asks — soft gallery catalog is useful. */
const GALLERY_LOOK_RE =
  /\b(awwwards|siteinspire|godly|land-?book|dribbble|behance|award|inspiration|mood\s*board|look\s*and\s*feel|visual\s*reference|gallery\s*tour|impressive|stunning|beautiful|aesthetic|themes?\s+and\s+concepts?|design\s+inspiration|inspo)\b/i;

export interface DesignResearchPlan {
  active: boolean;
  intentSummary: string;
  designType: string;
  /** Why the deliverable was classified this way (so a wrong steer is visible, not silently obeyed). */
  designTypeReason?: string;
  /** Categories the ask explicitly RULES OUT — a requirement, and never a research target. */
  excludedCategories?: string[];
  categories: DesignResearchCategory[];
  routeDetails: DesignResearchRoute[];
  preferredDomains: string[];
  suggestedQueries: string[];
  styleKeywords: string[];
  patternKeywords: string[];
  motionKeywords: string[];
  accessibilityKeywords: string[];
}

function extractMatches(text: string, candidates: string[]): string[] {
  return [...new Set(candidates.filter((c) => text.includes(c)))];
}

function uniqueLimited(values: string[], limit: number): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].slice(0, limit);
}

/**
 * A clone-from-provided-source ask, decided by PROXIMITY rather than by the document as a whole.
 *
 * WHY (MEASURED, `run_mul2q5db_lahoba`, 2026-09-28): the gate used to be two document-wide searches —
 * a clone-ish verb ANYWHERE and a source noun ANYWHERE. The owner's 9.4KB redesign brief contains
 * "…rather than trying to reproduce desktop cursor behaviour" and "…left-column-text / right-column-
 * image layout", so it was classified as a clone-from-screenshot ask and the ENTIRE design research
 * plan was switched off for exactly the long, real brief it was written for. The served research
 * block in that run carries no design brain section: the bar ("open the best 2–4 candidates … a
 * text-only read of a page is not evidence of its design") never reached the run.
 *
 * A real clone ask puts the two in one clause — "recreate this screenshot", "clone the attached
 * page". A verb in one section and an unrelated noun in another is not that ask.
 */
const CLONE_VERB_RE = /\b(clone|recreate|reproduce|remake|replicate|mirror)\b/gi;
const CLONE_SOURCE_RE = /\b(attach(?:ment|ed)?s?|screenshot|image|photo|reference|comp)\b/i;

export function cloneFromProvidedSource(task: string, window = 140): boolean {
  const t = String(task ?? "");
  if (!t) return false;
  for (const match of t.matchAll(CLONE_VERB_RE)) {
    const at = match.index ?? 0;
    const nearby = t.slice(Math.max(0, at - window), Math.min(t.length, at + match[0].length + window));
    if (CLONE_SOURCE_RE.test(nearby)) return true;
  }
  return false;
}

/**
 * Brain gate: true when frontend/app-design research criteria apply —
 * not for backend bugs, plain Q&A, or attach/clone asks (attachments are GT).
 */
export function needsFrontendDesignResearch(
  task: string,
  opts?: { attachmentCount?: number },
): boolean {
  const t = String(task ?? "").trim();
  if (!t) return false;
  if (NON_DESIGN_RE.test(t)) return false;
  const n = Math.max(0, opts?.attachmentCount ?? 0);
  // Attachments / clone-from-shot are the visual source — no gallery mood board.
  if (n > 0 && (isCloneFromReferenceAsk(t, n) || isAttachmentComposeAsk(t, n))) {
    return false;
  }
  if (cloneFromProvidedSource(t)) {
    return false;
  }
  if (isOpenUiAsk(t)) return true;
  if (DESIGN_NEED_RE.test(t)) return true;
  return false;
}

/**
 * WHAT THE ASK IS *NOT* — and why this exists.
 *
 * MEASURED (`run_mumg7s2o_asxw79`, 2026-09-29): the NORDFIX brief says *"The goal is not to make NordFix
 * look like a traditional IT company, agency, SaaS product or futuristic technology brand."* The design
 * brain read the word "saas" and classified the whole ask as `dashboard`, so the served plan read
 * "Intent: dashboard craft research" and shipped dashboard/design-system categories — for a portfolio and
 * business website. A negation in a brief is a REQUIREMENT; treating a ruled-out category as the target
 * aims the research at the wrong subject before a single source is opened.
 */
const NEGATION_RE = /\b(?:not|no|never|avoid|avoiding|without|isn't|aren't|don't|doesn't|rather than|instead of|unlike|far from|anything but)\b/i;
/**
 * Only exclusions that name a CATEGORY matter here. A brief is full of ordinary negations ("no
 * unnecessary friction"); what must never become a research target is a ruled-out deliverable shape.
 */
const CATEGORY_TERM_RE =
  /\b(?:dashboard|admin|analytics|saas|e-?commerce|shop|store|checkout|cart|form|signup|login|onboarding|app\s*ui|mobile\s*app|landing|marketing|agency|corporate|it\s+company|startup|infographic|mood\s*board)\b/i;

/** The ask with every negated span blanked out, so excluded categories cannot classify it. */
export function stripNegatedCategories(text: string): { text: string; excluded: string[] } {
  const raw = String(text || "");
  const excluded: string[] = [];
  let out = "";
  for (const sentence of raw.split(/(?<=[.!?;])\s+/)) {
    const negation = NEGATION_RE.exec(sentence);
    if (!negation || negation.index === undefined) {
      out += `${sentence} `;
      continue;
    }
    // Everything after the negation particle is ruled OUT, up to the next contrast or the clause end:
    // "not a SaaS product or futuristic brand" excludes both nouns.
    const tail = sentence.slice(negation.index);
    const cut = tail.search(/\b(?:but|however|yet|instead)\b/i);
    const excludedSpan = cut > 0 ? tail.slice(0, cut) : tail;
    if (CATEGORY_TERM_RE.test(excludedSpan)) excluded.push(excludedSpan.replace(/\s+/g, " ").trim());
    out += `${sentence.slice(0, negation.index)} ${sentence.slice(negation.index + excludedSpan.length)} `;
  }
  return { text: out.replace(/\s+/g, " "), excluded: excluded.slice(0, 6) };
}

function inferDesignType(text: string): { designType: string; reason: string; excluded: string[] } {
  const { text: positive, excluded } = stripNegatedCategories(text);
  const kind = (designType: string, reason: string) => ({ designType, reason, excluded });
  // A SITE is a site: portfolio and business pages are multi-page marketing deliverables, and calling
  // them "dashboard" sends the entire research plan into app-UI categories.
  if (/\b(portfolio|personal\s+site)\b/.test(positive)) return kind("portfolio", "ask names a portfolio");
  if (/\b(website|web\s+site|homepage|home\s+page|business\s+site|marketing\s+site)\b/.test(positive)) {
    return kind("landing-page", "ask names a website/page deliverable");
  }
  if (/\b(dashboard|admin|analytics)\b/.test(positive)) return kind("dashboard", "ask names a dashboard/admin surface");
  if (/\b(e-?commerce|shop|store|checkout|cart)\b/.test(positive)) return kind("e-commerce", "ask names a shop/checkout");
  if (/\b(form|signup|login|onboarding)\b/.test(positive)) return kind("form", "ask names a form/onboarding flow");
  if (/\b(app\s*ui|mobile\s*app|product\s+ui)\b/.test(positive)) return kind("app-ui", "ask names an app UI");
  if (/\bsaas\b/.test(positive)) return kind("app-ui", "ask names a SaaS product surface");
  if (
    STYLE_KEYWORDS.some((k) => positive.includes(k)) &&
    !PATTERN_KEYWORDS.some((k) => positive.includes(k))
  ) {
    return kind("style-first", "ask is style-led");
  }
  return kind("ui-craft", "no explicit deliverable shape; general craft research");
}

function wantsGalleryCatalog(text: string, styleKeywords: string[]): boolean {
  if (GALLERY_LOOK_RE.test(text)) return true;
  if (/\b(impress(?:ive)?|showcase|best\s+(website|landing|ui))\b/i.test(text) && styleKeywords.length > 0) {
    return true;
  }
  return false;
}

export function buildDesignResearchPlan(
  task: string,
  opts?: { attachmentCount?: number },
): DesignResearchPlan {
  const active = needsFrontendDesignResearch(task, opts);
  if (!active) {
    return {
      active: false,
      intentSummary: "not a frontend/app-design research ask",
      designType: "n/a",
      categories: [],
      routeDetails: [],
      preferredDomains: [],
      suggestedQueries: [],
      styleKeywords: [],
      patternKeywords: [],
      motionKeywords: [],
      accessibilityKeywords: [],
    };
  }

  const text = task.toLowerCase();
  const styleKeywords = extractMatches(text, STYLE_KEYWORDS);
  const patternKeywords = extractMatches(text, PATTERN_KEYWORDS);
  const motionKeywords = extractMatches(text, MOTION_KEYWORDS);
  const accessibilityKeywords = extractMatches(text, ACCESSIBILITY_KEYWORDS);
  const inferred = inferDesignType(text);
  const designType = inferred.designType;
  const styleOnly = designType === "style-first";

  const categories = new Set<DesignResearchCategory>();
  // Every CATEGORY trigger reads the NEUTRALISED ask: a word the brief ruled out must not open a
  // research category (the measured failure was "not a SaaS product" opening dashboards/design-systems).
  const positiveText = stripNegatedCategories(text).text;
  // Gallery catalog only when look/award/inspiration-shaped — not every open UI ask.
  if (wantsGalleryCatalog(text, styleKeywords)) {
    categories.add("gallery");
  }
  if (patternKeywords.length > 0) categories.add("patterns");
  if (
    styleKeywords.length > 0 ||
    positiveText.includes("font") ||
    positiveText.includes("typography")
  ) {
    categories.add("typography");
  }
  if (
    positiveText.includes("color") ||
    positiveText.includes("palette") ||
    positiveText.includes("gradient") ||
    /#[0-9a-f]{3,8}\b/.test(text)
  ) {
    categories.add("color");
  }
  if (motionKeywords.length > 0 || /\b(webgl|three\.?js|shader)\b/.test(positiveText)) {
    categories.add("motion");
  }
  if (accessibilityKeywords.length > 0) categories.add("accessibility");

  if (
    designType === "dashboard" ||
    designType === "app-ui" ||
    positiveText.includes("admin") ||
    positiveText.includes("saas")
  ) {
    categories.add("dashboards");
    categories.add("design-systems");
  }
  if (designType === "e-commerce" || positiveText.includes("checkout")) {
    categories.add("ecommerce");
    categories.add("forms");
  }
  if (
    designType === "form" ||
    positiveText.includes("signup") ||
    positiveText.includes("login")
  ) {
    categories.add("forms");
    categories.add("accessibility");
  }
  if (!styleOnly && patternKeywords.length === 0 && !categories.has("gallery")) {
    categories.add("patterns");
  }

  const categoryList = [...categories];
  const routeDetails = getDesignResearchRoutes(categoryList);
  const preferredDomains = categories.has("gallery")
    ? getDesignResearchDomains(categoryList, 8)
    : getDesignResearchDomains(
        categoryList.filter((c) => c !== "gallery"),
        8,
      );

  // Ask-anchored query suggestions (no site: host ritual unless gallery active).
  const topicTerms = uniqueLimited(
    [
      ...styleKeywords.slice(0, 2),
      ...patternKeywords.slice(0, 2),
      ...motionKeywords.slice(0, 2),
      designType === "style-first" ? "web design" : designType.replace(/-/g, " "),
    ],
    5,
  );
  const suggestedQueries: string[] = [];
  if (topicTerms.length) {
    suggestedQueries.push(topicTerms.join(" "));
  }
  if (categories.has("gallery") && preferredDomains[0] && topicTerms.length) {
    suggestedQueries.push(`site:${preferredDomains[0]} ${topicTerms.join(" ")}`.trim());
  }
  if (categories.has("typography") && styleKeywords.length) {
    suggestedQueries.push(
      uniqueLimited([...styleKeywords.slice(0, 2), "typography", "type system"], 4).join(" "),
    );
  }
  if (categories.has("motion") && motionKeywords.length) {
    suggestedQueries.push(
      uniqueLimited([...motionKeywords.slice(0, 2), "css", "interaction"], 4).join(" "),
    );
  }

  const intentParts = [
    `${designType} craft research`,
    styleKeywords.length ? `style: ${styleKeywords.slice(0, 2).join(", ")}` : "",
    patternKeywords.length
      ? `patterns: ${patternKeywords.slice(0, 2).join(", ")}`
      : "",
    motionKeywords.length ? `motion: ${motionKeywords.slice(0, 2).join(", ")}` : "",
  ].filter(Boolean);

  return {
    active: true,
    intentSummary: intentParts.join(" | "),
    designType,
    designTypeReason: inferred.reason,
    excludedCategories: inferred.excluded,
    categories: categoryList,
    routeDetails,
    preferredDomains,
    suggestedQueries: uniqueLimited(suggestedQueries, 4),
    styleKeywords,
    patternKeywords,
    motionKeywords,
    accessibilityKeywords,
  };
}

export function formatDesignResearchPlanForPrompt(plan: DesignResearchPlan): string {
  if (!plan.active) return "";
  const lines = [
    "",
    "### Frontend / app-design research brain (active for this ask)",
    `Intent: ${plan.intentSummary}${plan.designTypeReason ? ` — ${plan.designTypeReason}` : ""}`,
    "Criterion-first: deep-read primary sources that teach the named subject/technique",
    "(docs, specs, technique writeups, demos). You choose URLs that serve THIS ask.",
    "Do not replace the ask with a generic gallery mood board or an unrelated look you prefer.",
    "Extract TECHNIQUES for craft; invent an ORIGINAL subject for open UI",
    "(do not republish another brand wholesale).",
  ];
  // The ask's own exclusions are requirements. They are stated so the plan cannot quietly research the
  // thing the brief ruled out (the measured failure: "not a SaaS product" became "dashboard research").
  if (plan.excludedCategories?.length) {
    lines.push(
      "RULED OUT by the ask (treat as a requirement, not a target): " +
        plan.excludedCategories.map((span) => `"${span.slice(0, 140)}"`).join("; "),
    );
  }
  if (plan.suggestedQueries.length) {
    lines.push("Ask-anchored search ideas (edit freely):");
    for (const q of plan.suggestedQueries) lines.push(`- ${q}`);
  }
  // Soft catalog hint only when gallery category is active.
  if (plan.categories.includes("gallery") && plan.preferredDomains.length) {
    lines.push(
      `Optional look-inspiration hosts (soft): ${plan.preferredDomains.slice(0, 5).join(", ")}`,
    );
  }
  lines.push(
    "Deep-read the primary sources the criterion actually needs (search → brief/browse); one source " +
      "is enough when it settles the claim, and a page count is never the bar.",
    "After useful hits: research_source_propose when gated, then research_brief / browse_page / research_capsule_write.",
    /**
     * The owner asked for exactly this loop (2026-09-23): research should be able to "look closer and
     * navigate the best candidates with the full browser" and "reassess the candidates if it finds some
     * others were better". A first SERP is not a candidate set, and a text extract of a page's chrome is
     * not seeing a design — so the loop is stated here rather than left to taste. Its live run had also
     * settled for an MDN browser-support page as its "reference", which is why the last rule names that
     * substitution instead of assuming it away.
     */
    "Candidates are a LIVE list, not the first page of results: rank what you have against THIS ask, open the best 2–4 of them with browse_page in the FULL browser (screenshots on, plus scroll/hover interactions when the behaviour is the point), and if a later hit fits better, say so and replace the weaker candidate instead of keeping the first ones.",
    "When the ask is about how something looks, a text-only read of a page is not evidence of its design: report what you actually saw (screenshot or interaction) and name the specific element or behaviour you are taking from it.",
    "A browser-support or API reference (MDN, caniuse, spec pages) is a TECHNIQUE source, never inspiration. If one is useful, say which technique it supports — do not present it as the look you are going for, and do not let it stand in for candidates you have not found.",
  );
  return lines.join("\n");
}

export type DesignSourceFit = "preferred" | "acceptable" | "plain" | "unrelated";

/** Soft fitness tag — non-catalog technique hosts are plain, not unrelated. */
export function assessDesignSourceFit(
  urlOrHost: string,
  preferredDomains: string[],
): { fit: DesignSourceFit; host: string | null; matched?: string } {
  const host = normalizeResearchHost(urlOrHost);
  if (!host) return { fit: "unrelated", host: null };

  const preferred = preferredDomains.length
    ? preferredDomains
    : allCuratedDesignHosts();
  const matched = matchDesignResearchDomain(urlOrHost, preferred);
  if (matched) return { fit: "preferred", host, matched };

  const anyCurated = matchDesignResearchDomain(urlOrHost, allCuratedDesignHosts());
  if (anyCurated) return { fit: "acceptable", host, matched: anyCurated };

  // Official web platform / CSS docs are acceptable even outside the short list.
  if (
    /\b(developer\.mozilla\.org|web\.dev|w3\.org|css-tricks\.com|smashingmagazine\.com)\b/.test(
      host,
    )
  ) {
    return { fit: "acceptable", host, matched: host };
  }

  // Soft demote of common listicle hosts — still readable if the model chooses them.
  if (
    /\b(medium\.com|dev\.to|hashnode|blogspot\.|wordpress\.com|quora\.com|pinterest\.|reddit\.com)\b/.test(
      host,
    )
  ) {
    return { fit: "plain", host };
  }

  // Technique blogs, GitHub demos, etc. — ask-anchored plain sources (not unrelated).
  return { fit: "plain", host };
}

export interface RankedSearchHit {
  title: string;
  url: string;
  snippet: string;
  fit: DesignSourceFit;
}

export interface RankDesignSearchHitsOpts {
  /** When true (gallery category active), float catalog hosts; otherwise keep SERP order. */
  reRankToCatalog?: boolean;
}

/** Tag hits; re-rank toward catalog only when gallery look-research is active. */
export function rankDesignSearchHits(
  hits: Array<{ title: string; url: string; snippet: string }>,
  preferredDomains: string[],
  opts?: RankDesignSearchHitsOpts,
): RankedSearchHit[] {
  const ranked = hits.map((h) => {
    const { fit } = assessDesignSourceFit(h.url, preferredDomains);
    return { ...h, fit };
  });
  if (!opts?.reRankToCatalog) return ranked;
  const order: Record<DesignSourceFit, number> = {
    preferred: 0,
    acceptable: 1,
    plain: 2,
    unrelated: 3,
  };
  ranked.sort((a, b) => order[a.fit] - order[b.fit]);
  return ranked;
}

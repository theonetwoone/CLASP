/** Select visual evidence from the task contract. Search intent is supplied separately by the tool. */
import { isAttachmentComposeAsk, isCloneFromReferenceAsk, referenceRole } from "../agent/attachment-compose-intent";
import { hasLocalSourceLimit, hasResearchCap, type VisualResearchNeed } from "./research-intent";
import {
  type DesignResearchCategory, allCuratedDesignHosts, getDesignResearchDomains,
  matchDesignResearchDomain, normalizeResearchHost,
} from "./design-sources";

export interface DesignResearchOptions {
  attachmentCount?: number;
  taskVisualNeed?: VisualResearchNeed;
  /** A known UI artifact can merit inspection even without a visual judgment. */
  uiOutcome?: boolean;
  /** Optional explicit selection from the source catalog. Never inferred from text. */
  sourceCategories?: readonly DesignResearchCategory[];
}

export interface DesignResearchPlan {
  active: boolean;
  visualNeed: VisualResearchNeed;
  categories: DesignResearchCategory[];
  preferredDomains: string[];
}

/**
 * A clone-from-provided-source ask, decided by PROXIMITY rather than by the document as a whole.
 *
 * WHY (MEASURED, `run_example_a14b02`, 2026-09-28): the gate used to be two document-wide searches —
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
    if (CLONE_SOURCE_RE.test(nearby) && referenceRole(nearby,1)==="clone") return true;
  }
  return false;
}

/** A negative scope can limit discovery. A descriptive adjective never authorizes it. */
export function needsFrontendDesignResearch(task: string, opts: DesignResearchOptions = {}): boolean {
  const t = String(task ?? "").trim();
  if (!t || opts.taskVisualNeed === "locked" || hasLocalSourceLimit(t) || hasResearchCap(t)) return false;
  const n = Math.max(0, opts.attachmentCount ?? 0);
  if (n && (isCloneFromReferenceAsk(t, n) || isAttachmentComposeAsk(t, n))) return false;
  if (cloneFromProvidedSource(t)) return false;
  return opts.taskVisualNeed === "explore" || opts.uiOutcome === true || !!opts.sourceCategories?.length;
}

// Exclusions only affect local ranking. Never turn a negative example into
// a query, an inferred category or a repeated style cue in the prompt.
const NEGATION_RE = /\b(?:not|no|never|avoid|avoiding|without|isn't|aren't|don't|doesn't|rather than|instead of|unlike|far from|anything but)\b/i;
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
    excluded.push(excludedSpan.replace(/\s+/g, " ").trim());
    out += `${sentence.slice(0, negation.index)} ${sentence.slice(negation.index + excludedSpan.length)} `;
  }
  return { text: out.replace(/\s+/g, " "), excluded: excluded.slice(0, 6) };
}

export function buildDesignResearchPlan(task: string, opts: DesignResearchOptions = {}): DesignResearchPlan {
  const active = needsFrontendDesignResearch(task, opts);
  const categories = active ? [...new Set(opts.sourceCategories)] : [];
  return {
    active, visualNeed: opts.taskVisualNeed ?? "unknown", categories,
    preferredDomains: getDesignResearchDomains(categories),
  };
}

// Coordinate the plan with requested breadth so guidance for ordinary tasks does not contradict a
// broader survey.
export function formatDesignResearchPlanForPrompt(
  plan: DesignResearchPlan,
  opts?: { breadthAware?: boolean; breadthFloor?: number; explore?: boolean },
): string {
  if (!plan.active) return "";
  const lines = [
    "",
    "### Frontend / app-design research brain (active for this ask)",
    ...((opts?.explore ?? plan.visualNeed === "explore") ? [
      "Criterion-first. If the brief leaves the direction open and time and permissions allow, gather visual evidence before committing to a subject, structure, assets or effects.",
      "Use web_search with visualReferences=true and a public query about the experience or technique sought. Follow vetted leads to the actual projects with browse_page mode=both. Compare contrasting approaches when the first one feels interchangeable.",
      "Trace what creates the impression. Relate prominent forms and empty space to the content and media. For a changing state, observe what triggers it, what moves relative to what, and how it settles. Check relevant rendering details against the page before inferring its implementation.",
      "Let that evidence change a decision. If the same design would still work with unrelated content swapped in, reconsider what the audience actually does or cares about. Derive structure from that. A requested technique can serve any subject.",
    ] : [
      "Criterion-first. Start with the project's own materials and any references the user supplied. Resolve a specific gap with relevant primary sources when permitted.",
    ]),
    "Keep the user's subject, identity, source limits and requested fidelity. Separate observed facts from hypotheses. Use the quality bar to judge the result, never to choose its form.",
  ];
  lines.push(
    opts?.breadthAware
      ? "The ask itself invited research, so breadth is part of the ask: one source is a starting " +
          `point, not a survey. Open at least ${Math.max(2, opts.breadthFloor ?? 3)} of the candidate ` +
          "sites it names with browse_page mode=both, and record one transferable relationship per " +
          "source before composing."
      : "Deep-read the primary sources the criterion actually needs (search → brief/browse); one source " +
          "is enough when it settles the claim, and a page count is never the bar.",
    "After useful hits: research_source_propose when gated, then research_brief / browse_page / research_capsule_write.",
    // Use observed details to inform the next visit or implementation decision.
    "Compare candidates against this brief. Open the strongest relevant examples with browse_page and replace weak leads if better ones emerge. Inspect rendered details when appearance matters and test interactions when behaviour matters. Stop once the evidence resolves the design question.",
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
  /** Opt in only for relevant visual research. */
  reRankToCatalog?: boolean;
  query?: string;
}

/** Preserve explicit off-catalog references. Prefer sources answering the
 * question, then curated venues, then a different host over a repeated hit. */
export function rankDesignSearchHits<T extends { title: string; url: string; snippet: string; sourceKind?: string; galleryHost?: string }>(
  hits: T[],
  preferredDomains: string[],
  opts?: RankDesignSearchHitsOpts,
): Array<T & RankedSearchHit> {
  const ranked = hits.map((h) => {
    const { fit } = assessDesignSourceFit(h.url, preferredDomains);
    return { ...h, fit };
  });
  if (!opts?.reRankToCatalog) return ranked;
  const query = stripNegatedCategories(opts.query || "").text.toLowerCase();
  const terms = [...new Set(query.match(/[\p{L}\p{N}]{3,}/gu) || [])]
    .filter(term => !/^(?:the|with|for|and|design|inspiration|examples|best|website|sites|page|web|site)$/.test(term)).slice(0, 20);
  const scores = ranked.map(hit => {
    const text = new Set((hit.title + " " + hit.snippet).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
    const overlap = terms.filter(term => text.has(term)).length;
    const preference = hit.fit === "preferred" || hit.galleryHost ? 2 : hit.fit === "acceptable" ? 1 : 0;
    return { hit, host: normalizeResearchHost(hit.url), score: overlap * 3 + preference };
  });
  scores.sort((a, b) => Number(a.hit.sourceKind === "listing") - Number(b.hit.sourceKind === "listing") || b.score - a.score);
  const seen = new Set<string>();
  const prioritized = scores.map(row => {
    const repeated = !!row.host && seen.has(row.host);
    if (row.host) seen.add(row.host);
    return { ...row, score: row.score - (repeated ? 2 : 0) };
  });
  prioritized.sort((a, b) => Number(a.hit.sourceKind === "listing") - Number(b.hit.sourceKind === "listing") || b.score - a.score);
  return prioritized.map(row => row.hit);
}

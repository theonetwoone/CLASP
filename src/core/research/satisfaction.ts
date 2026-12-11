/**
 * RESEARCH SATISFACTION — the declared bar a research run has to clear, and the reasons it did not.
 *
 * WHY THIS EXISTS (the owner's requirement, verbatim): *"make sure that our research skills are without
 * a doubt top tier and always good at various amounts of research needed for the research to always be
 * meaningful in regards to the ask and never just done based on poor first sources it should keep going
 * until any llm feels confident that the research either compiled the capsule they were looking for or
 * the information needed to solve the task in the high satisfaction level we are looking for."*
 *
 * WHAT WAS THERE BEFORE (measured audit, 2026-09-29): `enforceDeepResearchSufficiency` required the
 * synthesis model to SAY sufficient, plus a non-empty answer, plus ONE supported/contested claim with
 * ONE fetched URL, plus no self-named next queries, plus an adversarial claim audit with no remaining
 * gaps. Every one of those is structural — and the floor was one claim with one URL. A single weak but
 * long page cleared all of them end to end: the brief was ok, discovery classified it "reference", the
 * claim validator accepted its URL, and the only remaining judge was another call to the same model
 * family reading the same packet. Nothing counted sources, domains, independence or class, and the
 * follow-up pass ran only if that same synthesis volunteered a next query.
 *
 * WHAT THIS MODULE ADDS:
 *   · DECLARED NEEDS, proportional to the ask. The planner's decision criteria become needs (with a
 *     deterministic derivation when the model declares none), and every criterion must be covered by a
 *     need. A small ask declares one need; a comparison declares one per thing being compared.
 *   · EVIDENCE CLASS per source — primary / secondary / aggregator / unusable — decided mechanically
 *     from the URL, title and text, with the reason recorded. An AGGREGATOR NEVER CLOSES A NEED: a
 *     gallery, round-up, listicle or directory can be a lead, never the evidence.
 *   · CORROBORATION AND INDEPENDENCE. A need is closed by at least `minIndependentSources` sources on
 *     DIFFERENT registrable domains whose text is not a syndicated copy of another source's, and at
 *     least one audited-supported claim must cite them. One source — however good — closes nothing that
 *     says two.
 *   · GAP-DIRECTED KEEP-GOING. `nextRoundQueries` turns each unmet need into the query that would close
 *     it, so the loop keeps searching on its own evidence instead of hoping the model volunteers a query.
 *   · AN HONEST STOP. When the bar is not met, the report says which needs are open, what is missing for
 *     each, and why iteration stopped (`stopReason`) — never a bare "done".
 *
 * HONEST BOUNDARY: semantics stay model-owned. This module never decides whether a source is trustworthy
 * prose or whether a claim is true — the module before it sends a fresh adversarial auditor for that.
 * What is enforced here is provenance: how many, how independent, what class, and what remains open.
 */

import { LISTICLE_TITLE_RE, galleryIdForUrl } from "./discovery";

export type EvidenceClass = "primary" | "secondary" | "aggregator" | "unusable";

export type ResearchStopReason =
  | "satisfied"
  | "unmet-needs"
  | "no-progress"
  | "round-cap"
  | "no-queries"
  | "no-evidence";

export interface ResearchSource {
  url: string;
  /** Registrable domain — the unit of independence. */
  domain: string;
  class: EvidenceClass;
  /** One mechanical line naming why this class was chosen. */
  reason: string;
  /** Usable text characters behind this source (the brief's own extract). */
  chars: number;
  title?: string;
  /** The need whose query produced this source, when the caller knows it. */
  needId?: string;
  /** Which round fetched it (1 = first pass). */
  round?: number;
  /** Normalised 5-gram fingerprint, for syndicated-copy detection. */
  fingerprint: string[];
}

export interface ResearchNeed {
  id: string;
  /** The searchable question that closes this need. */
  question: string;
  /** The planner's decision criterion this need answers, when it came from one. */
  criterion?: string;
  requirePrimary: boolean;
  minIndependentSources: number;
  /** Domains the caller declares to be the subject of the research (primary by declaration). */
  subjectDomains: string[];
}

export interface NeedStatus {
  id: string;
  question: string;
  criterion?: string;
  requirePrimary: boolean;
  minIndependentSources: number;
  met: boolean;
  /** The sources that closed (or were considered for) this need, in class order of usefulness. */
  sources: Array<{ url: string; domain: string; class: EvidenceClass }>;
  /** Everything still missing, in plain language, one line each. */
  missing: string[];
  /** Audited-supported claims citing this need's sources. */
  claims: string[];
}

export interface SatisfactionReport {
  needs: NeedStatus[];
  met: number;
  total: number;
  metFraction: number;
  /** The needs that are still open, in declaration order. */
  unmet: NeedStatus[];
  /** Sources considered, after de-duplication by URL. */
  sourcesConsidered: number;
  /**
   * Raw page reads across every brief, including a follow-up round that re-fetched a URL already held.
   * Reported next to `sourcesConsidered` so "we fetched 9 pages" can never be confused with "9 sources".
   */
  briefPagesRead?: number;
  /** Sources that were fetched but can never close a need (aggregator / unusable), with the URL. */
  cannotClose: Array<{ url: string; class: EvidenceClass; reason: string }>;
  /** Independent sources available across the whole run. */
  independentCount: number;
  /** The queries that would close the open needs — what a further round should actually search. */
  nextQueries: string[];
  sufficient: boolean;
  stopReason: ResearchStopReason;
  rounds: number;
}

/** Below this, a page is a stub/stub-shell, not evidence, whatever its class. */
export const MIN_USABLE_EVIDENCE_CHARS = 200;
/**
 * Two sources whose text overlaps this much are one source published twice. Set high on purpose: pages
 * legitimately share vocabulary, headings and quoted passages, and calling two real sources "syndicated"
 * would let a run claim it corroborated when it did not.
 */
export const SYNDICATED_TEXT_SIMILARITY = 0.8;
/** Hard ceiling on declared needs: a wide ask is planned in waves, not in one packet. */
export const MAX_RESEARCH_NEEDS = 6;
/** Default corroboration floor: one source is a claim, two are evidence. */
export const DEFAULT_MIN_INDEPENDENT_SOURCES = 2;

const TWO_LEVEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp",
  "com.br", "com.mx", "com.tr", "co.in", "com.cn", "com.hk", "co.za", "com.sg",
]);

/** The host's registrable domain. A documented heuristic (no public-suffix list dependency). */
export function registrableDomain(hostOrUrl: string): string {
  let host = String(hostOrUrl || "").trim().toLowerCase();
  try {
    if (/^https?:\/\//i.test(host)) host = new URL(host).hostname;
  } catch {
    host = host.replace(/^https?:\/\//i, "").split("/")[0];
  }
  host = host.replace(/^www\./, "").replace(/:\d+$/, "");
  if (!host) return "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  return TWO_LEVEL_SUFFIXES.has(lastTwo) ? parts.slice(-3).join(".") : lastTwo;
}

const PRIMARY_PATH_RE =
  /\/(?:docs?|documentation|reference|spec|specs|rfc|standard|standards|releases?|changelog|security|legal|pricing|plans|terms|api|manual|guide|handbook|investors?|ir|datasets?|data)\b/i;
/**
 * Authoritative hosts. Two-level public suffixes are matched explicitly (`statistics.gov.uk`,
 * `mit.edu.au`), because `\.gov$` alone misses every national statistics office outside the US.
 */
const PRIMARY_HOST_RE =
  new RegExp(
    "^(?:docs|developer|developers|api|support|help|learn|reference|spec|standards)\\." +
      "|\\.(?:gov|edu|mil|int)$" +
      "|\\.(?:gov|edu|ac|mil)\\.[a-z]{2}$" +
      "|^(?:arxiv\\.org|doi\\.org|nist\\.gov|w3\\.org|ietf\\.org|iso\\.org|who\\.int|imf\\.org|worldbank\\.org|europa\\.eu|sec\\.gov)$",
    "i",
  );
/** Repos that are curated lists, not the project's own source. */
const AGGREGATOR_HOST_RE =
  /^(?:www\.)?(?:pinterest\.[a-z.]+|g2\.com|capterra\.com|trustradius\.com|producthunt\.com|slant\.co|alternativeto\.net|getapp\.com|softwareadvice\.com|quora\.com|medium\.com|dev\.to|hashnode\.dev|dribbble\.com|behance\.net)$/i;
/**
 * A selection/comparison TITLE makes a page a lead, not a source: a round-up exists to list options.
 * Deliberately narrow — "best practices for caching" is an article, "best widgets 2026" and "top 10
 * tools" are round-ups, and treating every "best …" as an aggregator would throw away real writing.
 */
const AGGREGATOR_TITLE_RE =
  /(?:\b(?:round-?up|comparison|alternatives?|buyer'?s?\s+guide|ultimate\s+guide|list\s+of|directory|curated|awesome)\b|\btop\s*\d+\b|\bbest[\s-]+[\w\s-]{2,40}\b(?:19|20)\d{2}\b|\bbest\s+[\w-]+\s+(?:tools?|apps?|software|websites?|services|platforms?|libraries|frameworks)\b)/i;

function textOf(value: unknown, max = 20_000): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function fingerprint(text: string, shingles = 96): string[] {
  const body = textOf(text, 60_000);
  // Skip the opening of a long page: nav, cookie banners and menus are boilerplate that every page on a
  // site shares, and fingerprinting them would make two pages of the SAME site look like one document
  // while making two different sites look identical.
  const content = body.length > 2_000 ? body.slice(800) : body;
  const words = content
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < 5) return [];
  const out = new Set<string>();
  for (let i = 0; i + 5 <= words.length && out.size < shingles; i += 1) {
    let hash = 0x811c9dc5;
    for (const word of words.slice(i, i + 5)) {
      for (let c = 0; c < word.length; c += 1) {
        hash ^= word.charCodeAt(c);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      hash ^= 32;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    out.add(hash.toString(16));
  }
  return [...out];
}

/** External link count in raw text — the discovery listing rule, applied to text we already have. */
function externalLinkCount(text: string, ownHost: string): number {
  const hosts = new Set<string>();
  for (const match of String(text || "").matchAll(/https?:\/\/([^\s/)"'<>]+)/gi)) {
    const host = String(match[1] || "").replace(/^www\./i, "").toLowerCase();
    if (host && host !== ownHost) hosts.add(host);
  }
  return hosts.size;
}

/**
 * Classify ONE fetched source. Deterministic, and every branch records the reason it took, so a
 * receipt can be argued with instead of trusted. Semantics (is this page any good?) stay with the
 * adversarial claim audit; this is provenance class.
 */
export function classifyEvidenceSource(
  url: string,
  input: { title?: string; text?: string; subjectDomains?: string[] } = {},
): { class: EvidenceClass; reason: string; domain: string; chars: number; fingerprint: string[] } {
  const raw = String(url || "").trim();
  const domain = registrableDomain(raw);
  const text = textOf(input.text);
  const title = textOf(input.title, 300);
  const chars = text.length;
  const print = fingerprint(text);

  if (!raw || !/^https?:\/\//i.test(raw)) {
    return { class: "unusable", reason: "not an http(s) source URL", domain, chars, fingerprint: print };
  }
  if (chars > 0 && chars < MIN_USABLE_EVIDENCE_CHARS) {
    return {
      class: "unusable",
      reason: `only ${chars} usable chars (< ${MIN_USABLE_EVIDENCE_CHARS}): a stub, not evidence`,
      domain,
      chars,
      fingerprint: print,
    };
  }
  const declared = (input.subjectDomains || []).map((value) => registrableDomain(value)).filter(Boolean);
  if (domain && declared.includes(domain)) {
    return {
      class: "primary",
      reason: `on a domain the caller declared as the subject of this research (${domain})`,
      domain,
      chars,
      fingerprint: print,
    };
  }
  // Aggregator before primary: a curated "awesome-" repo lives on a primary-looking host.
  const gallery = galleryIdForUrl(raw);
  if (gallery || AGGREGATOR_HOST_RE.test(domainAlign(domain)) || AGGREGATOR_TITLE_RE.test(`${title} ${raw}`)) {
    return {
      class: "aggregator",
      reason: gallery
        ? `measured gallery/round-up host (${gallery})`
        : AGGREGATOR_HOST_RE.test(domainAlign(domain))
          ? `known aggregation host (${domain})`
          : "title/URL is a list, round-up or comparison shape",
      domain,
      chars,
      fingerprint: print,
    };
  }
  if (LISTICLE_TITLE_RE.test(title) && externalLinkCount(text, domain) >= 5) {
    return {
      class: "aggregator",
      reason: `round-up title with ${externalLinkCount(text, domain)} external sites linked`,
      domain,
      chars,
      fingerprint: print,
    };
  }
  let path = "";
  try {
    path = new URL(raw).pathname;
  } catch {
    path = "";
  }
  const host = domainAlign(domain);
  if (PRIMARY_HOST_RE.test(host) || PRIMARY_PATH_RE.test(path) || /\/blob\/|\/releases\/?$|\/tree\//i.test(path)) {
    return {
      class: "primary",
      reason: PRIMARY_HOST_RE.test(host)
        ? `authoritative host for this kind of fact (${host})`
        : `primary-source path (${path || "/"})`,
      domain,
      chars,
      fingerprint: print,
    };
  }
  if (externalLinkCount(text, domain) >= 8 && text.replace(/https?:\/\/\S+/g, " ").length <= 1_500) {
    return { class: "aggregator", reason: "wall of external links with little prose", domain, chars, fingerprint: print };
  }
  return {
    class: "secondary",
    reason: "written page that is not the subject's own source and is not a list",
    domain,
    chars,
    fingerprint: print,
  };
}

function domainAlign(domain: string): string {
  return String(domain || "").toLowerCase();
}

/** Jaccard overlap of two source fingerprints. */
export function textSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const left = new Set(a);
  const right = new Set(b);
  let shared = 0;
  for (const value of left) if (right.has(value)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * Are two sources independent? Different registrable domains, and not one text published twice. Two
 * domains carrying a syndicated copy corroborate nothing, and neither does one host with two pages.
 */
export function areIndependent(a: ResearchSource, b: ResearchSource): boolean {
  if (!a.domain || !b.domain) return false;
  if (a.domain === b.domain) return false;
  return textSimilarity(a.fingerprint, b.fingerprint) < SYNDICATED_TEXT_SIMILARITY;
}

/** Greedy independence selection: keep each source that adds an independent voice, in input order. */
export function independentSources(sources: ResearchSource[]): ResearchSource[] {
  const kept: ResearchSource[] = [];
  for (const source of sources) {
    if (source.class === "aggregator" || source.class === "unusable") continue;
    if (kept.some((existing) => !areIndependent(existing, source))) continue;
    kept.push(source);
  }
  return kept;
}

/**
 * Needs proportional to the ask: every decision criterion the planner named must be covered by a need,
 * and every planned question gets a need even when no criterion names it. Deterministic, so a weak
 * local model that declares nothing still gets a real bar instead of one anonymous query.
 */
export function deriveNeeds(input: {
  questions: Array<{ query: string; purpose?: string }>;
  criteria: string[];
  declared?: Array<Partial<ResearchNeed> & { question?: string }>;
  effort: "compact" | "standard" | "detailed";
}): { needs: ResearchNeed[]; derivation: string[] } {
  const derivation: string[] = [];
  const defaults = { requirePrimary: false, minIndependentSources: DEFAULT_MIN_INDEPENDENT_SOURCES, subjectDomains: [] as string[] };
  const needs: ResearchNeed[] = [];
  const seen = new Set<string>();
  const push = (need: ResearchNeed, why: string): void => {
    const key = need.question.toLowerCase().replace(/\s+/g, " ").trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    needs.push(need);
    derivation.push(why);
  };
  for (const [index, declared] of (input.declared || []).entries()) {
    const question = String(declared?.question || "").trim().slice(0, 700);
    if (!question) continue;
    const min = Number(declared?.minIndependentSources);
    push(
      {
        id: String(declared?.id || `need-${needs.length + 1}`).slice(0, 40) || `need-${needs.length + 1}`,
        question,
        ...(declared?.criterion ? { criterion: String(declared.criterion).slice(0, 300) } : {}),
        requirePrimary: declared?.requirePrimary === true,
        minIndependentSources: Number.isFinite(min) ? Math.max(1, Math.min(4, Math.floor(min))) : defaults.minIndependentSources,
        subjectDomains: Array.isArray(declared?.subjectDomains)
          ? declared.subjectDomains.map((domain) => registrableDomain(String(domain))).filter(Boolean).slice(0, 4)
          : [],
      },
      `model-declared need ${index + 1}`,
    );
  }
  // Every criterion the planner itself named must be answerable: an uncovered criterion is a need.
  for (const criterion of input.criteria) {
    const text = String(criterion || "").trim();
    if (!text) continue;
    const covered = needs.some(
      (need) => sameNeed(text, need.criterion || "") || sameNeed(text, need.question),
    );
    if (!covered) {
      push(
        {
          id: `need-${needs.length + 1}`,
          question: text.slice(0, 700),
          criterion: text.slice(0, 300),
          ...defaults,
        },
        "derived from a decision criterion no need covered",
      );
    }
  }
  for (const question of input.questions) {
    const query = String(question?.query || "").trim();
    if (!query) continue;
    // A planned question that asks the same thing as a declared need is that need — not a second one.
    // Without this, a declared need plus its own source question produced two needs for one subject and
    // the run could never be satisfied while researching the same thing twice.
    const covered = needs.some((need) => sameNeed(query, need.question) || sameNeed(query, need.criterion || ""));
    if (!covered) {
      push(
        {
          id: `need-${needs.length + 1}`,
          question: query.slice(0, 700),
          ...(question?.purpose ? { criterion: String(question.purpose).slice(0, 300) } : {}),
          ...defaults,
        },
        "derived from a planned research question",
      );
    }
  }
  // A wide ask still plans in waves: cap the packet, never silently drop the criteria coverage check.
  return { needs: needs.slice(0, MAX_RESEARCH_NEEDS), derivation };
}

/**
 * THE BAR. Score every need against the sources actually fetched and the claims actually audited.
 *
 * A source can only close a need when it is primary or secondary (an aggregator is a lead), when its
 * text is usable, and when at least one audited-supported claim cites it.
 */
export function scoreSatisfaction(input: {
  needs: ResearchNeed[];
  sources: ResearchSource[];
  /** Audited claims (post claim-audit status), used to require that a need was ANSWERED, not just read. */
  claims?: Array<{ claim: string; status: string; evidenceUrls: string[] }>;
  stopReason?: ResearchStopReason;
  rounds?: number;
  /**
   * Require an audited-supported claim citing the need's sources. Default true: reading two pages is not
   * answering the question. Callers that score before synthesis (mid-round diagnostics) set it false.
   */
  requireClaim?: boolean;
}): SatisfactionReport {
  const requireClaim = input.requireClaim !== false;
  const byUrl = new Map<string, ResearchSource>();
  for (const source of input.sources) {
    const key = canonical(source.url);
    if (!byUrl.has(key)) byUrl.set(key, source);
  }
  const sources = [...byUrl.values()];
  const claims = (input.claims || []).filter((claim) => claim.status === "supported" || claim.status === "contested");
  const statuses: NeedStatus[] = input.needs.map((need) => {
    const own = sources.filter((source) => source.needId === need.id);
    const usable = own.filter((source) => source.class === "primary" || source.class === "secondary");
    const independent = independentSources(usable);
    const primaries = independent.filter((source) => source.class === "primary");
    const citingClaims = claims.filter(
      (claim) => claim.evidenceUrls.some((url) => own.some((source) => canonical(source.url) === canonical(url))),
    );
    const missing: string[] = [];
    if (!own.length) missing.push("no source was fetched for this need");
    if (own.length && !usable.length) {
      missing.push(
        `every source for this need is an aggregator or unusable (${own.map((source) => `${source.class}:${source.domain || source.url}`).slice(0, 3).join(", ")}) — a listing is a lead, not evidence`,
      );
    }
    if (usable.length && independent.length < need.minIndependentSources) {
      missing.push(
        `${independent.length} independent source(s) on distinct domains (${independent.map((source) => source.domain).join(", ") || "none"}), needs ${need.minIndependentSources}`,
      );
    }
    if (need.requirePrimary && !primaries.length) {
      missing.push("no primary source (the subject's own documentation, spec, release, dataset or filing)");
    }
    if (requireClaim && usable.length >= need.minIndependentSources && !citingClaims.length) {
      missing.push("no audited-supported claim cites any of this need's sources yet");
    }
    return {
      id: need.id,
      question: need.question,
      ...(need.criterion ? { criterion: need.criterion } : {}),
      requirePrimary: need.requirePrimary,
      minIndependentSources: need.minIndependentSources,
      met: missing.length === 0,
      sources: own.map((source) => ({ url: source.url, domain: source.domain, class: source.class })),
      missing,
      claims: citingClaims.map((claim) => claim.claim).slice(0, 8),
    };
  });
  const unmet = statuses.filter((need) => !need.met);
  const independent = independentSources(sources);
  const report: SatisfactionReport = {
    needs: statuses,
    met: statuses.length - unmet.length,
    total: statuses.length,
    metFraction: statuses.length ? (statuses.length - unmet.length) / statuses.length : 0,
    unmet,
    sourcesConsidered: sources.length,
    cannotClose: sources
      .filter((source) => source.class === "aggregator" || source.class === "unusable")
      .map((source) => ({ url: source.url, class: source.class, reason: source.reason })),
    independentCount: independent.length,
    nextQueries: [],
    sufficient: statuses.length > 0 && unmet.length === 0,
    stopReason: input.stopReason ?? (unmet.length === 0 ? "satisfied" : "unmet-needs"),
    rounds: input.rounds ?? 1,
  };
  report.nextQueries = report.sufficient ? [] : nextRoundQueries(report);
  return report;
}

function canonical(url: string): string {
  try {
    const parsed = new URL(String(url));
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return String(url || "").trim().replace(/\/$/, "");
  }
}

/**
 * The queries that would close what is still open. This is what makes "keep going" mechanical: the
 * loop does not need the synthesis model to volunteer a follow-up, because an open need names its own.
 */
export function nextRoundQueries(report: SatisfactionReport, cap = 4): string[] {
  const queries: string[] = [];
  const push = (value: string): void => {
    const text = String(value || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!text || queries.some((query) => query.toLowerCase() === text.toLowerCase())) return;
    queries.push(text);
  };
  for (const need of report.unmet) {
    const needsPrimary = need.missing.some((line) => /no primary source/i.test(line));
    const aggregatorOnly = need.missing.some((line) => /aggregator or unusable/i.test(line));
    const thin = need.missing.some((line) => /independent source\(s\) on distinct domains/i.test(line));
    if (aggregatorOnly) push(`${need.question} primary source documentation`);
    else if (needsPrimary) push(`${need.question} official specification OR release notes`);
    else if (thin) push(`${need.question} independent report OR analysis`);
    else push(need.question);
    if (queries.length >= cap) break;
  }
  return queries.slice(0, cap);
}

/**
 * Meaningful terms for need matching, lightly stemmed so "supports"/"supporting" and "limits"/"limit"
 * are the same term. Without this, a planner's question and the need it was planned from look unrelated
 * and the same subject is researched twice under two needs.
 */
function needTerms(text: string): string[] {
  return [
    ...new Set(
      String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((word) => word.length >= 4)
        .map((word) =>
          word.length >= 6 && /(?:ing|ed|es|s)$/.test(word) ? word.replace(/(?:ing|ed|es|s)$/, "") : word,
        ),
    ),
  ];
}

/** Are two need texts the same subject? Exact/substring first, then a stemmed overlap. */
function sameNeed(left: string, right: string): boolean {
  const a = String(left || "").trim().toLowerCase();
  const b = String(right || "").trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  // Two questions about different numbers are different needs ("tier 1 pricing" vs "tier 2 pricing").
  const numbersA: string[] = a.match(/\d+(?:\.\d+)?/g) ?? [];
  const numbersB: string[] = b.match(/\d+(?:\.\d+)?/g) ?? [];
  if (numbersA.length && numbersB.length && !numbersA.some((value) => numbersB.includes(value))) return false;
  const terms = new Set(needTerms(a));
  const other = new Set(needTerms(b));
  if (!terms.size || !other.size) return false;
  let shared = 0;
  for (const term of terms) if (other.has(term)) shared += 1;
  const score = shared / (terms.size + other.size - shared);
  // Two shared subject words is corroboration. A single shared word is never enough on its own — that is
  // how "question 0" and "question 1" became one need and a nine-part ask collapsed to a single packet.
  return shared >= 2 && score >= 0.2;
}

/**
 * Which declared need does this fetched query belong to?
 *
 * A planner's search question rarely repeats its need's wording, so an exact match is not enough: the
 * overlap fallback keeps a brief's sources attributed to the need they were searched for, and a single
 * declared need takes whatever the run fetched (there is only one thing being researched).
 */
export function matchNeedForQuery<T extends { id: string; question: string }>(
  query: string,
  needs: T[],
): T | undefined {
  const text = String(query || "").trim();
  if (!text) return undefined;
  const exact = needs.find(
    (need) =>
      need.question.toLowerCase() === text.toLowerCase() ||
      need.question.toLowerCase().includes(text.toLowerCase().slice(0, 40)),
  );
  if (exact) return exact;
  const matched = needs.find((need) => sameNeed(text, need.question));
  return matched ?? (needs.length === 1 ? needs[0] : undefined);
}

/**
 * Read the sources out of a research brief's own fetched-evidence section.
 *
 * The brief's block shape is `### <title> / Source: <url> / Extract: <via> / Snippet: …` followed by the
 * page text, so the class is decided on what was actually fetched and how much of it there is — not on a
 * search hit, and not on a model's claim about the page.
 */
export function sourcesFromBriefText(
  briefText: string,
  opts: { needId?: string; round?: number; subjectDomains?: string[] } = {},
): ResearchSource[] {
  const section = String(briefText || "").split(/## Fetched evidence[^\n]*/i)[1]?.split(/## Gaps/i)[0] || "";
  if (!section.trim()) return [];
  const out: ResearchSource[] = [];
  for (const block of section.split(/\n(?=###\s)/)) {
    const url = /^\s*Source:\s*(\S+)\s*$/im.exec(block)?.[1] || "";
    if (!url) continue;
    const title = /^###\s*(.+)$/m.exec(block)?.[1]?.trim() || "";
    const body = block
      .split("\n")
      .filter((line) => !/^\s*(?:###|Source:|Extract:|Snippet:)/i.test(line))
      .join("\n")
      .trim();
    const classified = classifyEvidenceSource(url, { title, text: body, subjectDomains: opts.subjectDomains });
    out.push({
      url,
      domain: classified.domain,
      class: classified.class,
      reason: classified.reason,
      chars: classified.chars,
      ...(title ? { title } : {}),
      ...(opts.needId ? { needId: opts.needId } : {}),
      ...(opts.round ? { round: opts.round } : {}),
      fingerprint: classified.fingerprint,
    });
  }
  return out;
}

/** The receipt: what is closed, what is open, why iteration stopped, and what to search next. */
export function renderSatisfactionReceipt(report: SatisfactionReport): string {
  const lines = [
    `## RESEARCH SATISFACTION (${report.met}/${report.total} needs closed${report.sufficient ? "" : " — NOT satisfied"})`,
  ];
  for (const need of report.needs) {
    const sources = need.sources.length
      ? need.sources.map((source) => `${source.class}:${source.domain || source.url}`).join(", ")
      : "none";
    lines.push(`- [${need.met ? "closed" : "OPEN"}] ${need.id}: ${need.question}`);
    lines.push(`  sources: ${sources}`);
    if (!need.met) for (const missing of need.missing) lines.push(`  missing: ${missing}`);
    if (need.met && need.claims.length) lines.push(`  answered by: ${need.claims[0].slice(0, 200)}`);
  }
  if (report.cannotClose.length) {
    lines.push(
      `Aggregators/leads that could not close anything (${report.cannotClose.length}): ` +
        report.cannotClose.slice(0, 4).map((item) => `${item.class}:${item.url}`).join(", ") +
        " — each is a pointer to the real source, not the source.",
    );
  }
  const stopText: Record<ResearchStopReason, string> = {
    satisfied: "every declared need is closed by independent evidence",
    "unmet-needs": "the bar is not met and iteration could not close the remaining needs",
    "no-progress": "a further round fetched no new source — more of the same search would repeat it",
    "round-cap": "the round cap for this effort was reached with needs still open",
    "no-queries": "no gap-directed query remained for the open needs",
    "no-evidence": "no usable source evidence was fetched at all",
  };
  lines.push(`Stop: ${report.stopReason} after ${report.rounds} round(s) — ${stopText[report.stopReason]}.`);
  const next = nextRoundQueries(report);
  if (next.length) lines.push(`Next queries that would close the open needs: ${next.map((query) => `"${query}"`).join(", ")}.`);
  if (!report.sufficient) {
    lines.push(
      "Do not present an open need as answered: either run these queries, compile the capsule with the " +
        "missing facets marked unknown, or state the gap as a limitation of the deliverable.",
    );
  }
  return lines.join("\n");
}

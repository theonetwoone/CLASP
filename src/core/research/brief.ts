// Assemble a structured research brief from search hits + fetched pages.
// No invented claims: failed fetches become explicit gaps.

import { fetchUrlText } from "../tools/fetch";
import { SearchHit, webSearch, WebSearchResult } from "./web-search";

export interface ResearchBriefOpts {
  question: string;
  /** Optional seed URLs to fetch in addition to / instead of search. */
  urls?: string[];
  maxHits?: number;
  maxPages?: number;
  allowlist?: string[];
  /** Inject search for tests. */
  searchFn?: (
    query: string,
    opts?: { maxResults?: number },
  ) => Promise<WebSearchResult>;
  /** Inject fetch for tests. */
  fetchFn?: typeof fetchUrlText;
  /** Prefer Chromium SERP when wired (same as web_search). */
  browserSearch?: import("./web-search").WebSearchBrowserFn;
  /**
   * When bare HTTP fetch is empty/thin (SPA shell), use Chromium-rendered text.
   * Wired from Electron browsePage in the research_brief tool handler.
   */
  browseTextFn?: (url: string) => Promise<{ text: string; title?: string } | null>;
  /**
   * Catalog / ask-relevant URLs to merge when seeds are thin.
   * Used for catalog-first depth (do not stop at one seed URL).
   */
  extraSeedUrls?: string[];
  /**
   * When true (default if maxPages≥2), expand single/few seed URLs via search
   * so briefs reach multiple primaries instead of one-page theater.
   */
  expandThinSeeds?: boolean;
}

/** True when fetched body is too thin to count as real page evidence. */
export function isThinFetchedPageText(text: string): boolean {
  const t = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length < 80) return true;
  const head = t.slice(0, 240);
  if (
    /\b(enable javascript|please enable js|just a moment|checking your browser|access denied|attention required|verify you are human)\b/i.test(
      head,
    )
  ) {
    return true;
  }
  // Extremely repetitive SPA chrome with almost no words.
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length < 12) return true;
  return false;
}

/**
 * Pick the failure that best explains why no evidence page survived.
 * Informational expansion notes must never mask the actual fetch/browser
 * failure. This is structural error routing, not semantic research judgment.
 */
export function selectResearchFailure(gaps: string[]): string {
  const ranked = gaps.map((gap, index) => {
    const text = String(gap || "").trim();
    let score = 0;
    if (/Chromium browse (?:failed|also thin\/empty)/i.test(text)) score = 120;
    else if (/\b(?:HTTP\s+[45]\d\d|fetch failed|access denied|blocked|timeout)\b/i.test(text)) score = 110;
    else if (/\b(?:too thin|thin\/empty|no usable page text|empty body)\b/i.test(text)) score = 100;
    else if (/^https?:\/\//i.test(text)) score = 90;
    else if (/\b(?:search|fetch|browse).*(?:failed|error)\b/i.test(text)) score = 80;
    if (/\b(?:Expanded \d+ seed|Prefixed catalog|used Chromium-rendered text instead)\b/i.test(text)) {
      score -= 80;
    }
    return { text, score, index };
  });
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked.find((row) => row.text)?.text ||
    "research_brief could not fetch any pages — refuse to invent answers";
}

export interface ResearchBriefResult {
  ok: boolean;
  brief: string;
  hits: SearchHit[];
  pagesFetched: number;
  /** URLs that yielded usable page evidence (HTTP or Chromium). */
  fetchedUrls: string[];
  gaps: string[];
  error?: string;
}

const PAGE_CHARS = 6_000;
const RESEARCH_FETCH_CHARS = 240_000;

const FOCUS_STOP_WORDS = new Set([
  "about", "after", "again", "against", "also", "among", "because",
  "before", "being", "between", "could", "does", "from", "have",
  "into", "itself", "more", "most", "other", "should", "some", "such",
  "than", "that", "their", "then", "there", "these", "they", "this",
  "those", "through", "under", "using", "very", "what", "when", "where",
  "which", "while", "with", "would", "your", "source", "sources",
  "documentation", "current", "claim", "claims", "verify", "whether",
]);

function focusTerms(question: string): string[] {
  const raw = String(question || "");
  const explicit = Array.from(
    raw.matchAll(/`([^`]{2,80})`|["“]([^"”]{2,80})["”]/g),
    (match) => String(match[1] || match[2] || "").trim().toLowerCase(),
  );
  const words = (raw.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || [])
    .flatMap((word) => {
      const splitCamel = word.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
      return [word, ...splitCamel.split(/[._\s-]+/)];
    })
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 4 && !FOCUS_STOP_WORDS.has(word));
  return [...new Set([...explicit, ...words])].slice(0, 36);
}

/**
 * Retain question-relevant windows from long primary sources. This is a
 * high-recall locator only: it never decides what the located text means.
 * When no query term occurs, preserve both ends instead of silently assuming
 * that the beginning of the page is representative.
 */
export function selectQuestionFocusedEvidence(
  sourceText: string,
  question: string,
  maxChars = PAGE_CHARS,
): string {
  const source = String(sourceText || "").trim();
  const cap = Math.max(400, Math.floor(maxChars));
  if (source.length <= cap) return source;

  const lower = source.toLowerCase();
  const terms = focusTerms(question).filter((term) => lower.includes(term));
  if (!terms.length) {
    const half = Math.floor((cap - 80) / 2);
    return [
      source.slice(0, half),
      "\n\n[... middle omitted: no exact question-term match ...]\n\n",
      source.slice(-half),
    ].join("").slice(0, cap);
  }

  const windowChars = Math.min(1_500, Math.max(900, Math.floor(cap / 4)));
  const candidates: Array<{
    start: number;
    end: number;
    terms: Set<string>;
    score: number;
  }> = [];
  for (const anchor of terms) {
    let at = lower.indexOf(anchor);
    let occurrences = 0;
    while (at >= 0 && occurrences < 12) {
      const start = Math.max(0, at - Math.floor(windowChars / 2));
      const end = Math.min(source.length, start + windowChars);
      const sample = lower.slice(start, end);
      const covered = new Set(terms.filter((term) => sample.includes(term)));
      const exactBonus = anchor.includes(".") || anchor.includes("-") ? 3 : 1;
      candidates.push({
        start,
        end,
        terms: covered,
        score: covered.size * 10 + exactBonus + Math.min(anchor.length, 24) / 24,
      });
      occurrences += 1;
      at = lower.indexOf(anchor, at + Math.max(1, anchor.length));
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  const selected: typeof candidates = [];
  const covered = new Set<string>();
  const maxWindows = Math.max(1, Math.floor((cap - 200) / (windowChars + 48)));
  while (selected.length < maxWindows) {
    let best: (typeof candidates)[number] | undefined;
    let bestGain = -1;
    for (const candidate of candidates) {
      if (selected.some((item) => candidate.start < item.end && candidate.end > item.start)) {
        continue;
      }
      const newTerms = [...candidate.terms].filter((term) => !covered.has(term)).length;
      const gain = newTerms * 100 + candidate.score;
      if (gain > bestGain) {
        best = candidate;
        bestGain = gain;
      }
    }
    if (!best) break;
    selected.push(best);
    for (const term of best.terms) covered.add(term);
  }

  selected.sort((a, b) => a.start - b.start);
  const excerpts = selected.map((item, index) => {
    const names = [...item.terms].slice(0, 8).join(", ");
    return [
      `[Focused excerpt ${index + 1}; matched: ${names}]`,
      source.slice(item.start, item.end).trim(),
    ].join("\n");
  });
  return excerpts.join("\n\n[... unrelated source text omitted ...]\n\n").slice(0, cap);
}

export async function buildResearchBrief(
  opts: ResearchBriefOpts,
): Promise<ResearchBriefResult> {
  const question = opts.question.trim();
  if (!question) {
    return {
      ok: false,
      brief: "",
      hits: [],
      pagesFetched: 0,
      fetchedUrls: [],
      gaps: [],
      error: "question is empty",
    };
  }
  const searchFn =
    opts.searchFn ??
    ((q: string, o?: { maxResults?: number }) =>
      webSearch(q, { maxResults: o?.maxResults, browserSearch: opts.browserSearch }));
  const fetchFn = opts.fetchFn ?? fetchUrlText;
  const allowlist = opts.allowlist ?? [];
  const gaps: string[] = [];
  let hits: SearchHit[] = [];

  const seedUrls = (opts.urls ?? [])
    .map((u) => String(u).trim())
    .filter((u) => /^https?:\/\//i.test(u));
  const extraSeeds = (opts.extraSeedUrls ?? [])
    .map((u) => String(u).trim())
    .filter((u) => /^https?:\/\//i.test(u));

  const maxPages = Math.max(1, Math.min(8, opts.maxPages ?? 3));
  const expandThin =
    opts.expandThinSeeds !== false && maxPages >= 2;

  const mergeUnique = (list: SearchHit[], more: SearchHit[]): SearchHit[] => {
    const seen = new Set(list.map((h) => h.url.replace(/\/$/, "").toLowerCase()));
    const out = [...list];
    for (const h of more) {
      const key = h.url.replace(/\/$/, "").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
    return out;
  };

  if (!seedUrls.length) {
    const searched = await searchFn(question, { maxResults: opts.maxHits ?? 6 });
    if (searched.error && !searched.hits.length && !extraSeeds.length) {
      return {
        ok: false,
        brief: "",
        hits: [],
        pagesFetched: 0,
        fetchedUrls: [],
        gaps: [searched.error],
        error: searched.error,
      };
    }
    hits = searched.hits;
    if (searched.error) gaps.push(searched.error);
    if (extraSeeds.length) {
      hits = mergeUnique(
        extraSeeds.map((url) => ({
          title: url,
          url,
          snippet: "(catalog seed)",
        })),
        hits,
      );
      gaps.push("Prefixed catalog seed URLs (catalog-first).");
    }
  } else {
    hits = seedUrls.map((url) => ({ title: url, url, snippet: "(seed URL)" }));
    // Depth: one seed + maxPages≥2 → merge catalog extras + search so we do not
    // ship one-page theater when the model only passed a single URL.
    if (expandThin && seedUrls.length < maxPages) {
      if (extraSeeds.length) {
        hits = mergeUnique(
          hits,
          extraSeeds.map((url) => ({
            title: url,
            url,
            snippet: "(catalog seed)",
          })),
        );
      }
      if (hits.length < maxPages) {
        const searched = await searchFn(question, {
          maxResults: opts.maxHits ?? 6,
        });
        if (searched.hits.length) {
          hits = mergeUnique(hits, searched.hits);
          gaps.push(
            `Expanded ${seedUrls.length} seed URL(s) via search to reach multi-page depth.`,
          );
        } else if (searched.error) {
          gaps.push(`Seed expand search: ${searched.error}`);
        }
      }
    }
  }

  const toFetch = hits.slice(0, maxPages);
  const pageBlocks: string[] = [];
  const fetchedUrls: string[] = [];
  let pagesFetched = 0;

  for (const hit of toFetch) {
    let text = "";
    let via = "http";
    const res = await fetchFn(hit.url, allowlist, {
      maxChars: RESEARCH_FETCH_CHARS,
    });
    if (res.ok) {
      const body = String(res.output || "");
      // Strip the fetch_url header line if present.
      const nl = body.indexOf("\n");
      text = nl >= 0 ? body.slice(nl + 1) : body;
    } else {
      gaps.push(`${hit.url}: ${res.error || "fetch failed"}`);
    }

    if ((!res.ok || isThinFetchedPageText(text)) && opts.browseTextFn) {
      try {
        const browsed = await opts.browseTextFn(hit.url);
        const bText = String(browsed?.text || "").trim();
        if (bText && !isThinFetchedPageText(bText)) {
          text = bText;
          via = "chromium";
          if (!res.ok) {
            // Chromium recovered a failed HTTP fetch — drop that gap.
            const drop = `${hit.url}: `;
            const idx = gaps.findIndex((g) => g.startsWith(drop));
            if (idx >= 0) gaps.splice(idx, 1);
          } else {
            gaps.push(
              `${hit.url}: HTTP body was thin - used Chromium-rendered text instead`,
            );
          }
        } else if (!res.ok) {
          gaps.push(
            `${hit.url}: Chromium browse also thin/empty — no usable page text`,
          );
        }
      } catch (err) {
        gaps.push(
          `${hit.url}: Chromium browse failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    if (!text.trim() || isThinFetchedPageText(text)) {
      if (res.ok && via === "http") {
        gaps.push(
          `${hit.url}: fetched body too thin for evidence` +
            (opts.browseTextFn
              ? " (Chromium also thin or unavailable)"
              : " — call browse_page for JS-rendered sites"),
        );
      }
      continue;
    }

    text = selectQuestionFocusedEvidence(text, question, PAGE_CHARS);

    pagesFetched += 1;
    fetchedUrls.push(hit.url);
    pageBlocks.push(
      [
        `### ${hit.title}`,
        `Source: ${hit.url}`,
        `Extract: ${via}`,
        hit.snippet ? `Snippet: ${hit.snippet}` : "",
        "",
        text,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if (!pagesFetched && !pageBlocks.length) {
    const err = selectResearchFailure(gaps);
    return {
      ok: false,
      brief: "",
      hits,
      pagesFetched: 0,
      fetchedUrls: [],
      gaps,
      error: err,
    };
  }

  const brief = [
    `# RESEARCH BRIEF`,
    `Question: ${question}`,
    `Hits considered: ${hits.length} · Pages fetched: ${pagesFetched}`,
    "",
    "## Search hits",
    ...(hits.length
      ? hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet || "(no snippet)"}`)
      : ["(none)"]),
    "",
    "## Fetched evidence (do not invent beyond this)",
    ...pageBlocks,
    "",
    "## Gaps",
    ...(gaps.length ? gaps.map((g) => `- ${g}`) : ["- (none reported)"]),
    "",
    "Use grounded claims from Fetched evidence (facts, product/info, craft cues). Cite Source URLs.",
    "Live-site text is valid research — quote/summarize what the page actually says. If evidence is thin, say so and browse_page.",
  ].join("\n");

  return { ok: true, brief, hits, pagesFetched, fetchedUrls, gaps };
}

/**
 * Pull short prose lines from fetched evidence as technique nudge bullets
 * (length-based — not brand/taste keyword lists).
 */
export function extractTechniqueNudgeBullets(
  brief: string,
  limit = 5,
): string[] {
  const section =
    brief.split(/## Fetched evidence[^\n]*/i)[1]?.split(/## Gaps/i)[0] || "";
  const lines = section
    .split(/\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length >= 36 &&
        l.length <= 220 &&
        !/^#{1,3}\s/.test(l) &&
        !/^Source:/i.test(l) &&
        !/^Snippet:/i.test(l) &&
        !/^\(empty/i.test(l),
    );
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const key = l.toLowerCase().slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l.slice(0, 200));
    if (out.length >= limit) break;
  }
  return out;
}

/** Footer appended to a successful research_brief tool result. */
export function researchBriefCapsuleFooter(
  brief: string,
  opts?: {
    visualAsk?: boolean;
    fetchedUrls?: string[];
    gaps?: string[];
  },
): string {
  const bullets = extractTechniqueNudgeBullets(brief, 5);
  const lines = [
    "",
    "## CAPSULE NEXT (required before invent/write on open UI)",
    "Extract TECHNIQUES (rules, motion, layout, type, interaction) — not title lists or brand names.",
    "If evidence is thin: browse_page mode=text on primary URLs (JS sites need Chromium);",
    "add mode=shot+focus only when visual craft is the gap — then research_capsule_write.",
    "Call research_capsule_write for lasting Exact cards from what you actually read.",
  ];
  if (bullets.length) {
    lines.push("Candidate technique lines from evidence (rewrite into Cue/Grasp/Enact):");
    for (const b of bullets) lines.push(`- ${b}`);
  } else {
    lines.push(
      "Extract the independently useful techniques actually supported by fetched evidence; use no target count.",
    );
  }
  const urls = (opts?.fetchedUrls || []).filter(Boolean).slice(0, 3);
  const thinGaps = (opts?.gaps || []).some((g) => /thin|empty|fail|spa/i.test(g));
  if (opts?.visualAsk) {
    lines.push("");
    lines.push("## VISUAL DIRECTED NEXT (this ask needs craft eyes)");
    lines.push(
      "Text fetch located pages — it does not settle composition. Pick ONE best related URL from the brief",
    );
    lines.push(
      "(drop unrelated). Call browse_page with mode=shot (or both) and a tight focus if useful.",
    );
    lines.push(
      "Vision will inspect the shot: related to THIS ask? hierarchy / type / color / motion techniques to transfer.",
    );
    lines.push("Then research_capsule_write — do not invent from SERP titles alone.");
    if (urls[0]) lines.push(`Candidate URL: ${urls[0]}`);
    if (thinGaps) {
      lines.push(
        "(Brief noted thin/failed extracts — prefer browse_page mode=both on that URL before writing UI.)",
      );
    }
  } else if (thinGaps && urls[0]) {
    lines.push("");
    lines.push(
      `## ESCALATE TEXT: evidence thin — browse_page mode=text on ${urls[0]} before inventing.`,
    );
  }
  return lines.join("\n");
}

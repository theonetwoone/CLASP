// Compare requested survey breadth with opened sources. Candidate listings alone do not count as
// visits.

import type { DeliveryEvidence, DeliveryGateResult } from "./delivery-gate";
import { researchBreadthFloor } from "../research/research-intent";
import { registrableDomain } from "../research/satisfaction";

/** Two refusals already taught the bar; a third would only burn the run. */
export const RESEARCH_BREADTH_MAX_REFUSALS = 2;

/** The candidate pool is already bounded at record time; this is a defensive ceiling for the gate. */
const MAX_LISTED_CANDIDATES = 16;

/**
 * Search engines are routes, not sources. A browse of a SERP/engine page is not an observation of a
 * candidate site even when the browser tool labels it a `reference`.
 */
const SEARCH_ENGINE_DOMAINS = new Set([
  "google.com",
  "google.co.uk",
  "google.de",
  "google.dk",
  "bing.com",
  "duckduckgo.com",
  "search.brave.com",
  "brave.com",
  "yandex.com",
  "baidu.com",
  "ecosia.org",
  "startpage.com",
  "search.yahoo.com",
  "yahoo.com",
]);

function isSearchEngine(domain: string): boolean {
  if (!domain) return true;
  if (SEARCH_ENGINE_DOMAINS.has(domain)) return true;
  return /\b(?:google|bing|duckduckgo|search\.brave|yandex|baidu)\b/.test(domain);
}

/**
 * Distinct registrable domains the run was SHOWN, in first-seen order, with the URL that named each
 * one (so the refusal can point at the candidate rather than just demand "more research").
 */
function listedCandidateDomains(ev: DeliveryEvidence): Map<string, string> {
  const listed = new Map<string, string>();
  for (const candidate of (ev.discoveryCandidates ?? []).slice(-MAX_LISTED_CANDIDATES)) {
    const url = String(candidate || "").trim();
    if (!url) continue;
    const domain = registrableDomain(url);
    if (!domain || isSearchEngine(domain)) continue;
    if (!listed.has(domain)) listed.set(domain, url);
  }
  return listed;
}

/**
 * Distinct registrable domains this run actually OPENED as evidence: a page about one site, classed
 * primary/secondary, or a browser `reference` read whose class was never recorded (browse_page
 * records the page kind, not an evidence class). Listing/aggregator/unusable reads and search-engine
 * pages never count — an index is a route to a candidate, not the candidate.
 */
function openedSourceDomains(ev: DeliveryEvidence): Set<string> {
  const opened = new Set<string>();
  for (const source of ev.researchSources ?? []) {
    if (!source) continue;
    const domain = registrableDomain(String(source.domain || source.url || ""));
    if (!domain || isSearchEngine(domain)) continue;
    const classedEvidence = source.class === "primary" || source.class === "secondary";
    const unclassifiedReference = source.class === undefined && source.kind === "reference";
    if (classedEvidence || unclassifiedReference) opened.add(domain);
  }
  return opened;
}

/**
 * THE FINISH CHECK. Deny when the ask's breadth floor is unmet against the candidates the run was
 * shown. Inert when:
 *   · the ask set no floor (ordinary ask; `researchBreadthFloor` is 0), or
 *   · fewer candidates were shown than the floor (never demand opening sites the run was not shown), or
 *   · enough sources were opened (floor met — the runs may have opened user-named URLs too), or
 *   · the run's stance is "off" (the user forbade research; the tools were blocked), or
 *   · the revert switch is set, or the refusal budget is spent.
 */
export function assessResearchBreadthGate(ev: DeliveryEvidence): DeliveryGateResult {
  if (process.env.CLASP_REVERT_RESEARCH_BREADTH === "1") return { ok: true };
  // "off" is the user's own instruction to not research (tools are blocked under it); demanding a
  // survey the run was forbidden to do would be a contradiction, not a bar.
  if (ev.researchStance === "off") return { ok: true };

  const floor = researchBreadthFloor({
    task: ev.taskText || "",
    openUi: ev.openUiAsk === true,
    taskResearchNeed: ev.taskResearchNeed,
  });
  if (floor <= 0) return { ok: true };
  if ((ev.researchBreadthAttempts ?? 0) >= RESEARCH_BREADTH_MAX_REFUSALS) return { ok: true };

  const listed = listedCandidateDomains(ev);
  if (listed.size < floor) return { ok: true };
  const opened = openedSourceDomains(ev);
  if (opened.size >= floor) return { ok: true };

  const unopened = [...listed.entries()].filter(([domain]) => !opened.has(domain));
  const openedList = [...opened].slice(0, 6).join(", ") || "none";
  const named = unopened
    .slice(0, 8)
    .map(([domain, url]) => `- ${domain} (${url})`)
    .join("\n");
  return {
    ok: false,
    code: "research-breadth",
    message:
      "finish not accepted yet: the breadth bar for this ask is " +
      `${floor} candidate site(s), but the run opened ${opened.size} of the ${listed.size} ` +
      `candidate site(s) it was shown (opened: ${openedList}). One source is a starting point, not a survey.\n` +
      "Open at least these unopened candidates with browse_page mode=both (rendered view + page " +
      "state — a SERP hit or gallery index is a route, not an observation):\n" +
      named +
      "\nFor each source, record in run_notes ONE concrete relationship you are taking (composition, " +
      "type, motion or media) and how it is adapted to this brief. If a candidate cannot be opened, " +
      "say which one and why in the assessment instead of counting it. Do not compose from a single " +
      "page and do not present a listing as research.",
  };
}

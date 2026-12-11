/**
 * THE CANDIDATE LEDGER — a candidate that was LISTED and never OPENED is a fact, not a silence.
 *
 * WHY THIS EXISTS.
 *
 * The run's research accounting was BOOLEAN and per-tool. `noteExternalResearch` (`delivery-gate.ts`)
 * records `externalResearchDone`, `deepExternalResearchDone`, `researchWalkCompleted` and counts of
 * each tool's calls; `noteResearchSource` records WHAT KIND of page was read (listing / reference /
 * unknown) and keeps the candidate URLS a listing named. Nothing anywhere in `src/core` recorded the
 * difference between a candidate that was named and a candidate that was OPENED — grep for
 * `never opened|unopened|snippet-only` and the tree has no such notion.
 *
 * The measurement that makes that a gap rather than a nicety: a run can take eight candidates from one
 * search, open two, and finish while its receipt implies the search WAS the research. The prompt
 * already says the right thing (`context/research.ts`: "Search results are candidates, not evidence …
 * an INDEX, gallery or round-up page is a DISCOVERY SURFACE") and `discovery.ts` already classifies
 * the surface mechanically. What was missing is only the BOOKKEEPING: which listed candidates left the
 * run unseen.
 *
 * WHAT THIS MODULE IS. Pure, deterministic, no clock, no network, no filesystem, no model call:
 *
 *   (a) `listCandidatesFromToolResult` reads candidate URLs out of a discovery-shaped tool result —
 *       the REAL shapes the tools return, not an invented one (see `ListedCandidate` below);
 *   (b) `normalizeCandidateUrl` reduces every URL to one comparison form;
 *   (c) `collectOpenedUrls` reads the URLs of the tools a run actually OPENED;
 *   (d) `candidateLedger` matches (b) against (c) and returns `{listed, opened, unopened, bySurface}`,
 *       where every unopened entry KEEPS the reason it is unopened.
 *
 * WHAT IT IS NOT. A gate. It adds no refusal, changes no `finish`/`delivery-gate` semantic and scores
 * nothing: the loop records one ledger row and, when something was listed and never opened, one
 * non-blocking working-set entry. The model decides what to do with it. This is the additive doctrine
 * of `.plans/CLASP_FINAL_PUSH_PROGRAM_2026-09-30.md` §40 — where the choice is "make the harness
 * enforce this" or "give the model the information", choose the information.
 *
 * THE REVERT PROOF'S OWN EXIT is read HERE, inside `candidateLedger` — never at a call site. A switch a
 * check cannot reach is not a proof (the same rule `sufficiencyEvidenceBar` records for its own
 * switch): `CLASP_REVERT_RESEARCH_CANDIDATES=1` restores the pre-increment world, in which nothing is
 * listed and therefore nothing can be counted as never opened.
 */

/** One URL that some discovery-shaped result LISTED, with where it came from and why it is unopened. */
export interface ListedCandidate {
  /** The URL exactly as the tool listed it (never rewritten — normalization is only for comparison). */
  url: string;
  /** The title/label the surface gave it, when it gave one. */
  title?: string;
  /** The tool whose result listed it. */
  surface: string;
  /**
   * Why an entry that is never opened is unopened. Stated per SHAPE at listing time, because that is
   * the only moment the shape is known:
   *   · `discovery-only` — it came off a LISTING page's own external link list: the page named it and
   *                        the run read the index instead of what it points at. (The measured
   *                        `run_mukzppg6_9pfm66` shape.)
   *   · `snippet-only`   — it came off a search result set: a title, a URL and a snippet were held,
   *                        and no page was ever read.
   */
  unopenedReason: "discovery-only" | "snippet-only";
}

/** One URL the run actually opened, and the tool that opened it. */
export interface OpenedUrl {
  url: string;
  tool: string;
}

/** The shape of one observed tool call + result. The loop passes exactly what it already holds. */
export interface ToolObservation {
  tool: string;
  /** The call's own arguments (`call.arguments`), the only place a requested URL is recorded. */
  args?: Record<string, unknown> | undefined;
  /** `toolResult.data` — the tool's own machine-readable result. */
  data?: unknown;
  /** `toolResult.ok`. A failed call opened nothing, so it contributes no opened URL. */
  ok?: boolean;
}

/** One candidate the ledger knows about, with its open state. */
export interface CandidateState extends ListedCandidate {
  /** One URL is one row however many times it was listed (the normalization rule below). */
  timesListed: number;
  opened: boolean;
  /** The tool that opened it, when one did. */
  openedBy?: string;
  /**
   * Why it is unopened. Present ONLY on an unopened entry — the reason is not restated for a candidate
   * that was opened, so the two lists cannot be confused by a reader.
   */
  reason?: ListedCandidate["unopenedReason"];
}

export interface CandidateLedgerView {
  /** Distinct candidates the run was shown, in first-listed order. */
  listed: CandidateState[];
  opened: CandidateState[];
  unopened: CandidateState[];
  /** Counts per listing surface — how many candidates each surface contributed. */
  bySurface: Record<string, number>;
}

/** `Record<string, unknown>` view of an unknown value, so nothing here throws on a malformed result. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * THE NORMALIZATION RULE — one comparison form for every candidate and every opened URL.
 *
 *   1. only `http:` / `https:` URLs take part; anything else (a local path, a `file:` URL, a
 *      `mailto:`) is not an external candidate and is dropped rather than counted as unopened;
 *   2. the host is lowercased and a leading `www.` is dropped, so `WWW.Acme.example` and
 *      `acme.example` are one candidate;
 *   3. the fragment is dropped — `#pricing` names a position in a document, not a second document, and
 *      counting it twice would invent an unopened candidate out of a jump link;
 *   4. tracking/attribution query parameters are dropped (`utm_*`, `fbclid`, `gclid`, `msclkid`,
 *      `mc_cid`, `mc_eid`, `igshid`, `ref`, `ref_src`, `source`, `campaign`) while every other
 *      parameter is KEPT and sorted, because `?jahr=2026` and `?jahr=2025` are different pages
 *      (MEASURED shape: `checks-web-search.ts`'s two real Bing results differ by exactly that);
 *   5. one trailing slash on the path is dropped, and an empty path becomes `/`, so
 *      `https://acme.example` and `https://acme.example/` are one candidate;
 *   6. the default port for the scheme is dropped;
 *   7. the SCHEME ITSELF is dropped, so a candidate listed as `https://acme.example/x` and opened as
 *      `http://acme.example/x` is one candidate. This is deliberate and it is the one rule here that is
 *      not about equivalence of the URL string: a listing that says `https` and a read that went over
 *      `http` (or a redirect up to `https`) are the SAME DOCUMENT, and treating them as two would
 *      report every such candidate as never opened — a false accusation, which is worse than an
 *      over-count. `http`/`https` are the only schemes that reach this point at all (rule 1), so
 *      nothing is lost by not distinguishing them.
 *
 * The returned form is `host + path + sorted query` with no trailing slash, or `""` when the input is
 * not a comparable http(s) URL.
 */
export function normalizeCandidateUrl(raw: string): string {
  const input = String(raw || "").trim();
  if (!input) return "";
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return "";
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") return "";
  const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
  if (!host) return "";
  const port = parsed.port && !isDefaultPort(protocol, parsed.port) ? `:${parsed.port}` : "";
  const path = parsed.pathname.replace(/\/+$/, "");
  const params = [...parsed.searchParams.entries()]
    .filter(([key]) => !isTrackingParam(key))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = params.length
    ? `?${params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}`
    : "";
  return `${host}${port}${path}${query}`;
}

function isDefaultPort(protocol: string, port: string): boolean {
  return (protocol === "http:" && port === "80") || (protocol === "https:" && port === "443");
}

/**
 * Parameters that identify WHERE A CLICK CAME FROM, never WHICH DOCUMENT was requested. Kept as an
 * explicit list rather than a `utm_*` prefix alone, so the rule a check asserts is the rule the code
 * runs: an unknown parameter is KEPT, because dropping one the server actually varies on would make
 * two different pages look like one candidate and under-count what was never opened.
 */
const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "utm_name",
  "utm_reader",
  "gclid",
  "fbclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "ref",
  "ref_src",
  "referrer",
  "source",
  "campaign",
  "_ga",
  "_gl",
]);

function isTrackingParam(key: string): boolean {
  const name = String(key || "").toLowerCase();
  return TRACKING_PARAMS.has(name) || name.startsWith("utm_");
}

/**
 * THE LISTING SURFACES — the two fields in this tree that carry URLs a run was SHOWN, i.e. candidates
 * it could open next. Deliberately exhaustive rather than prefix-matched: `fetchedUrls` and `pages` are
 * the OPPOSITE statement (what was opened), so they are read by `collectOpenedUrls` and never here.
 * The map value is the reason an entry from that surface is unopened until it is opened.
 */
const LISTING_SURFACES: Record<string, ListedCandidate["unopenedReason"]> = {
  // `browse_page`/`research_page` on a listing: the page's OWN external link list.
  discoveryCandidates: "discovery-only",
  // `web_search`: title + URL + snippet. A search hit is a candidate, never evidence.
  hits: "snippet-only",
};

/**
 * READ THE CANDIDATE URLS OUT OF ONE TOOL RESULT — the real shapes, discovered by reading the tools:
 *
 *   · `web_search` (`core/tools/research.ts:337`) returns `data.hits: SearchHit[]`, each
 *     `{ title, url, snippet, sourceKind }` (`research/web-search.ts:25`). The gallery fallback pushes
 *     real mined candidate sites into that same array as `sourceKind: "reference"` hits titled
 *     "… — open this candidate" (`web-search.ts:967`), so they are candidates here too.
 *   · `browse_page` / `research_page` (`core/tools/browse.ts:440`) return
 *     `data.discoveryCandidates: string[]` — the candidate sites a LISTING page points at, already
 *     filtered by `externalSiteLinks` (never assets, never platform hosts, never the page's own
 *     domain family).
 *
 * A field that is absent or the wrong shape contributes NOTHING — the parser never invents a URL, so
 * "no candidates were listed" and "the shape changed" both read as zero here rather than as a
 * fabricated row. A non-http(s) entry is dropped for the same reason: a local path is not a candidate
 * that could have been opened.
 */
export function listCandidatesFromToolResult(observation: ToolObservation): ListedCandidate[] {
  const tool = String(observation?.tool || "").trim();
  if (!tool) return [];
  const data = asRecord(observation?.data);
  if (!data) return [];
  const out: ListedCandidate[] = [];
  const push = (rawUrl: unknown, title: unknown, reason: ListedCandidate["unopenedReason"]): void => {
    const url = asString(rawUrl);
    if (!/^https?:\/\//i.test(url)) return;
    out.push({
      url,
      ...(asString(title) ? { title: asString(title) } : {}),
      surface: tool,
      unopenedReason: reason,
    });
  };

  if (Array.isArray(data.hits)) {
    for (const hit of data.hits) {
      const row = asRecord(hit);
      if (!row) continue;
      push(row.url, row.title, LISTING_SURFACES.hits);
    }
  }
  if (Array.isArray(data.discoveryCandidates)) {
    for (const candidate of data.discoveryCandidates) {
      push(candidate, "", LISTING_SURFACES.discoveryCandidates);
    }
  }
  return out;
}

/**
 * READ THE URLS THE RUN ACTUALLY OPENED — one entry per (tool, url), from the tools whose whole job is
 * to open a source:
 *
 *   · `fetch_url` — the request URL lives in the CALL's `args.url` (its result data carries
 *     `{status, bytes, truncated}` only, `core/tools/fetch.ts:156`), and its managed-browser fallback
 *     reports `data.finalUrl`.
 *   · `browse_page` / `research_page` — `data.finalUrl || data.url` (`browse.ts:415`), so a redirect is
 *     the page that was really opened and the requested URL counts too.
 *   · `inspect_artifact` — `data.finalUrl` when it was given a URL (`verify_ui.ts:270`), with an http(s)
 *     `args.url`/`args.path` as the request URL.
 *   · `verify_states` — `data.target` (`verify-states.ts:802`) and an http(s) `args.url`; a local path is
 *     dropped rather than counted, because a project HTML file is not an external source.
 *   · `deep_research` / `research_brief` — every URL in `data.fetchedUrls`.
 *   · `research_walk` — every page in `data.pages`.
 *
 * A tool that reports an ARRAY of pages is read as array-shaped; everything else is read from the
 * single-URL fields. Nothing here trusts a tool NAME for a field it does not actually carry — and the
 * two CALL-ARGUMENT fields are held to the http(s) rule above, since only a URL argument names a source
 * the run could have opened.
 */
export function collectOpenedUrls(observation: ToolObservation): OpenedUrl[] {
  const tool = String(observation?.tool || "").trim();
  if (!tool) return [];
  const args = asRecord(observation?.args) || {};
  const data = asRecord(observation?.data);
  const out: OpenedUrl[] = [];
  const seen = new Set<string>();
  const record = (url: string): void => {
    const key = normalizeCandidateUrl(url) || url;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url, tool });
  };
  /** A reported URL — from a result field, where the writer already decided it is a URL. */
  const push = (rawUrl: unknown): void => {
    const url = asString(rawUrl);
    if (url) record(url);
  };
  /**
   * A CALL ARGUMENT, which is not necessarily a URL: `inspect_artifact` and `verify_states` take a
   * project-relative HTML path for a local artifact, and a path is not an opened source. Only an
   * http(s) argument counts, or every local inspection would report the artifact as an opened page.
   */
  const pushArg = (rawUrl: unknown): void => {
    const url = asString(rawUrl);
    if (/^https?:\/\//i.test(url)) record(url);
  };
  // An array-reporting read names the pages it actually fetched: those are open by definition, and the
  // match in `candidateLedger` is what decides whether one of them was also a listed candidate.
  const fetched = data && Array.isArray(data.fetchedUrls) ? data.fetchedUrls : undefined;
  if (fetched) for (const url of fetched) push(url);
  const pages = data && Array.isArray(data.pages) ? data.pages : undefined;
  if (pages) {
    for (const page of pages) {
      const row = asRecord(page);
      if (row) push(row.url);
    }
  }
  if (tool === "verify_states" || tool === "inspect_artifact") {
    if (data) push(data.finalUrl);
    push(data ? asString(data.target) : "");
    if (tool === "inspect_artifact" && data) push(data.url);
    pushArg(args.url);
    if (tool === "inspect_artifact") pushArg(args.path);
  } else if (tool === "browse_page" || tool === "research_page") {
    if (data) push(data.finalUrl || data.url);
    pushArg(args.url);
  } else if (tool === "fetch_url") {
    if (data) push(data.finalUrl);
    pushArg(args.url);
  }
  return out;
}

/**
 * A candidate counts as OPENED when its normalized form matches the normalized form of any URL the run
 * opened. Nothing fuzzier is used: a host-only or prefix match would mark a candidate opened because a
 * DIFFERENT page on the same site was read, which is the opposite of what this ledger is for (a
 * gallery index and a candidate on the same host are still two different reads).
 */
export function candidateLedger(input: {
  listed: readonly ListedCandidate[];
  opened: readonly OpenedUrl[];
}): CandidateLedgerView {
  /**
   * THE REVERT PROOF'S OWN EXIT, read in the production function the checks drive: with the switch on,
   * nothing is "listed", so no candidate can be counted as never opened and the loop records no row.
   * This is the pre-increment world exactly — the accounting was boolean and the difference between a
   * named candidate and an opened one did not exist.
   */
  if (process.env.CLASP_REVERT_RESEARCH_CANDIDATES === "1") {
    return { listed: [], opened: [], unopened: [], bySurface: {} };
  }

  const openedByKey = new Map<string, string>();
  for (const entry of input.opened || []) {
    const key = normalizeCandidateUrl(entry.url);
    if (!key) continue;
    if (!openedByKey.has(key)) openedByKey.set(key, entry.tool || "unknown");
  }

  const listed: CandidateState[] = [];
  const seen = new Map<string, CandidateState>();
  for (const entry of input.listed || []) {
    const key = normalizeCandidateUrl(entry.url);
    if (!key) continue;
    const existing = seen.get(key);
    if (existing) {
      existing.timesListed += 1;
      /**
       * A second surface that lists the same URL is the SAME candidate, so it is not counted twice —
       * `listed`, `opened` and `unopened` are about CANDIDATES and `bySurface` is built from the surface
       * that FIRST listed each one. MEASURED while writing the check group: the first version counted the
       * duplicate per listing, so the same URL appeared in both the `web_search` and the `browse_page`
       * column and read as two candidates when the run had been shown one.
       */
      continue;
    }
    const openedBy = openedByKey.get(key);
    const state: CandidateState = {
      url: entry.url,
      ...(entry.title ? { title: entry.title } : {}),
      surface: entry.surface,
      unopenedReason: entry.unopenedReason,
      timesListed: 1,
      opened: !!openedBy,
      ...(openedBy ? { openedBy } : { reason: entry.unopenedReason }),
    };
    seen.set(key, state);
    listed.push(state);
  }

  const bySurface: Record<string, number> = {};
  for (const entry of listed) {
    bySurface[entry.surface] = (bySurface[entry.surface] || 0) + 1;
  }
  return {
    listed,
    opened: listed.filter((entry) => entry.opened),
    unopened: listed.filter((entry) => !entry.opened),
    bySurface,
  };
}

/** The one-line receipt form. `""` when nothing was listed — an honest absence, never a zero claim. */
export function formatCandidateSummary(view: CandidateLedgerView, maxNamed = 4): string {
  if (!view.listed.length) return "";
  const names = view.unopened.slice(0, maxNamed).map((entry) => entry.url);
  const more = view.unopened.length - names.length;
  return (
    `${view.listed.length} candidate(s) listed, ${view.opened.length} opened, ` +
    `${view.unopened.length} never opened` +
    (names.length ? `: ${names.join(", ")}${more > 0 ? ` (+${more} more)` : ""}` : "")
  );
}

/** The question the run's own working set carries when something was listed and never opened. */
export function candidateGapQuestion(view: CandidateLedgerView, maxNamed = 5): string {
  const names = view.unopened.slice(0, maxNamed).map((entry) => entry.url);
  const more = view.unopened.length - names.length;
  return (
    `${view.unopened.length} of ${view.listed.length} candidate(s) this run was shown were never opened` +
    (names.length ? `: ${names.join(", ")}${more > 0 ? ` (+${more} more)` : ""}` : "") +
    " — a listing or a snippet is discovery, not an observation of the source"
  );
}

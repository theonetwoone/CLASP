/**
 * THE CANDIDATE LEDGER — candidates LISTED versus candidates OPENED.
 *
 * WHY THIS GROUP EXISTS (the user's own complaint, in the words of the wave it belongs to)
 *
 * *"the research candidates and results were not the quality I was looking for … it needs to get a feel
 * of the actual full sources and interactions"*. MEASURED by reading the tree: the only research
 * accounting was BOOLEAN and per-tool (`noteExternalResearch`: `externalResearchDone`,
 * `deepExternalResearchDone`, `researchWalkCompleted`, per-tool counts) and `grep` for
 * `never opened|unopened|snippet-only` returned NOTHING anywhere in `src/core`. So a run can take eight
 * candidates from one search, open two, and finish while its receipt implies the search was the
 * research — the shape `run_example_75b74c` was measured in.
 *
 * WHAT THIS MEASURES
 *
 *   (a) the parsers, against the REAL shapes (`SearchHit[]` from `web_search`, `discoveryCandidates[]`
 *       from a listing read) — and against a shape that is not one, which must read as nothing;
 *   (b) the normalization rule: the SAME URL with a fragment or a tracking parameter is one candidate,
 *       while a different query VALUE is a different page;
 *   (c) opened-vs-unopened against a fixture, including the reason each unopened entry keeps;
 *   (d) the terminus row from a REAL `runAgent` (fixed `runId`, ledger read from disk) — and the
 *       fixture is LIVE, so a mock that stops carrying the shapes fails here instead of passing;
 *   (e) the working-set entry being NON-BLOCKING: nothing this increment adds can refuse a finish;
 *   (f) the honest ABSENCE: a run that was shown nothing records no row at all (not a row of zeroes);
 *   (g) `CLASP_REVERT_RESEARCH_CANDIDATES=1` restores the pre-increment world exactly.
 *
 * The revert proof is read INSIDE `candidateLedger` (never at a call site), so the switch is reachable
 * from here — and the fixture that sets it RESTORES the prior value, with the async half awaiting inside
 * the `try`, because both halves of that mistake were measured in this tree (see `withSwitch` /
 * `withSwitchAsync` in `checks-delegation.ts`).
 */

import fs from "fs";
import os from "os";
import path from "path";

import { runAgent } from "../core/agent/loop";
import { registerFinishTool } from "../core/agent/finish";
import { viewSufficiency, sufficiencyFinishDenial } from "../core/agent/sufficiency";
import { loadConfig } from "../core/config";
import { Emitter } from "../core/events";
import { MockProvider } from "../core/providers/mock";
import type { SufficiencyEntry } from "../core/kernel/contracts";
import { CapsuleStore } from "../core/memory/store";
import { compileContext } from "../core/context/compiler";
import { Registry } from "../core/tools/registry";
import { registerFsTools } from "../core/tools/fs";
import {
  candidateGapQuestion,
  candidateLedger,
  collectOpenedUrls,
  formatCandidateSummary,
  listCandidatesFromToolResult,
  normalizeCandidateUrl,
} from "../core/research/candidate-ledger";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** True when a named tool has already produced a result in this conversation. */
function seenTool(messages: Array<{ role?: string; name?: string }>, name: string): boolean {
  return messages.some((message) => message.role === "tool" && message.name === name);
}

const RUN_BOUND_MS = 90_000;

/** A run that never settles is a hang; fail it instead of hanging the check. */
async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not terminate within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A fixture SERP in the shape `web_search` really returns: `data.hits: SearchHit[]`, each
 * `{ title, url, snippet, sourceKind }` (`research/web-search.ts:25`), with the gallery fallback's own
 * "open this candidate" hits carrying `sourceKind: "reference"` (`web-search.ts:967`).
 *
 * SIX hits, SIX distinct candidates: the third and sixth are the SAME page `nordfix.example/` listed
 * twice with different tracking (http vs https, `utm_medium` + `fbclid`, a `#pricing` fragment), which is
 * the pair the normalization rule has to collapse.
 */
const SEARCH_HITS = [
  {
    title: "Awwwards — Websites of the Day",
    url: "https://www.awwwards.com/websites/sites_of_the_day/?utm_source=serp&utm_campaign=q1#top",
    snippet: "The best websites of the day, ranked by the jury.",
    sourceKind: "listing",
  },
  {
    title: "Httpster — open this candidate",
    url: "https://httpster.example/showcase",
    snippet: "live site to open and study",
    sourceKind: "reference",
  },
  {
    title: "NordFix — industrial controls",
    url: "https://nordfix.example/",
    snippet: "NordFix builds industrial control systems.",
    sourceKind: "reference",
  },
  {
    title: "Minimal Gallery — open this candidate",
    url: "https://minimal-gallery.example/collection/",
    snippet: "live site to open and study",
    sourceKind: "reference",
  },
  {
    title: "Signal & Noise — open this candidate",
    url: "https://signal-noise.example/work",
    snippet: "live site to open and study",
    sourceKind: "reference",
  },
  {
    title: "A SECOND hit for the same NordFix page, tracked differently",
    url: "http://WWW.nordfix.example/?utm_medium=email&fbclid=abc123#pricing",
    snippet: "The same page, listed again with different tracking.",
    sourceKind: "reference",
  },
].map((hit) => ({ ...hit }));

/** A listing-shaped `browse_page` result: its own external link list, already filtered by the tool. */
const DISCOVERY_CANDIDATES = [
  "https://studio-aurora.example/work",
  "https://atlas-and-ember.example/",
  "https://field-notes.example/index.html",
];

const TRACKED_FRAGMENT = normalizeCandidateUrl("https://www.awwwards.com/websites/sites_of_the_day/?utm_source=serp&utm_campaign=q1#top");
const PLAIN_FRAGMENT = normalizeCandidateUrl("https://awwwards.com/websites/sites_of_the_day/");

export async function runResearchCandidatesCheck(checkFn: CheckFn): Promise<void> {
  /**
   * THE GLOBAL PLANE NEEDS ITS OWN HOME, and this is a MEASURED trap rather than a precaution: a
   * fixture that reaches the global plane without redirecting `CLASP_HOME` fails with
   * `EPERM: mkdir 'C:\Users\…\.clasp\…'` — and the redirect must be RESTORED, or every group after
   * this one measures a temp directory that no longer exists. The try/finally wraps the whole group and
   * every `await` inside it, because a restore that runs before the run does is not a restore.
   */
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-candidates-home-"));
  const priorHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(homeRoot, ".clasp-home");
  try {
    await runResearchCandidatesCheckBody(checkFn);
  } finally {
    if (priorHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = priorHome;
    fs.rmSync(homeRoot, { recursive: true, force: true });
  }
}

async function runResearchCandidatesCheckBody(checkFn: CheckFn): Promise<void> {
  /**
   * SET A SWITCH FOR A FIXTURE, AND PUT BACK WHAT WAS THERE.
   *
   * Restoring the PRIOR value (including "it was not set") is not cosmetic: an outer environment
   * setting for a whole-group revert run is silently deleted by the `delete process.env.<switch>`
   * pattern, and every later assertion then measures the un-reverted world. The async twin exists
   * because `try { return fn(); } finally { restore }` restores the switch the instant the callback
   * hands back a promise — both halves were measured in `checks-delegation.ts` before they were fixed.
   */
  const withSwitch = <T>(name: string, value: string, fn: () => T): T => {
    const prior = process.env[name];
    process.env[name] = value;
    try {
      return fn();
    } finally {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  };
  const withSwitchAsync = async <T>(name: string, value: string, fn: () => Promise<T>): Promise<T> => {
    const prior = process.env[name];
    process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  };

  // ── (a) THE PARSERS, AGAINST THE REAL SHAPES ────────────────────────────────────────────────────
  const searchObserved = { tool: "web_search", ok: true, data: { query: "nordfix reference", hits: SEARCH_HITS } };
  const fromSearch = listCandidatesFromToolResult(searchObserved);
  checkFn(
    "(a) the real web_search data shape yields its hits, titles and the snippet-only reason",
    fromSearch.length === 6 &&
      fromSearch[0].url === SEARCH_HITS[0].url &&
      fromSearch[0].title === SEARCH_HITS[0].title &&
      fromSearch.every((entry) => entry.surface === "web_search" && entry.unopenedReason === "snippet-only"),
    JSON.stringify(fromSearch.map((entry) => ({ url: entry.url, reason: entry.unopenedReason }))),
  );
  checkFn(
    "(a) the search parser keeps the gallery fallback's own mined candidates, which arrive in the same array",
    fromSearch.some((entry) => entry.url === "https://httpster.example/showcase" && String(entry.title || "").includes("open this candidate")),
    JSON.stringify(fromSearch.map((entry) => entry.title)),
  );

  const listingObserved = {
    tool: "browse_page",
    ok: true,
    data: {
      url: "https://www.awwwards.com/websites/developer/",
      finalUrl: "https://www.awwwards.com/websites/developer/",
      researchSource: { kind: "listing", reason: "awwwards-portfolio: gallery index/collection (/websites/developer/)" },
      discoveryCandidates: DISCOVERY_CANDIDATES,
    },
  };
  const fromListing = listCandidatesFromToolResult(listingObserved);
  checkFn(
    "(a) a listing page's own discoveryCandidates are candidates, with the discovery-only reason",
    fromListing.length === 3 &&
      fromListing.every((entry) => entry.surface === "browse_page" && entry.unopenedReason === "discovery-only") &&
      fromListing[2].url === "https://field-notes.example/index.html",
    JSON.stringify(fromListing.map((entry) => ({ url: entry.url, reason: entry.unopenedReason }))),
  );

  /**
   * A shape that is NOT a candidate surface must contribute NOTHING. This is the parser's honesty
   * clause: `fetchedUrls` and `pages` are the OPPOSITE statement (what was opened), and prose is not a
   * URL list, so neither may be read as "listed and unopened" by shape-guessing.
   */
  const notASurface = [
    { tool: "research_brief", ok: true, data: { fetchedUrls: ["https://nordfix.example/docs"], pagesFetched: 1 } },
    { tool: "read_file", ok: true, data: { path: "notes.md", text: "see https://nordfix.example/docs for the spec" } },
    { tool: "web_search", ok: true, data: { hits: "not an array" } },
    { tool: "web_search", ok: true, data: null },
    { tool: "browse_page", ok: true, data: { discoveryCandidates: ["not-a-url", "./relative.html", "file:///C:/x.html"] } },
  ];
  const nothingListed = notASurface.flatMap((observation) => listCandidatesFromToolResult(observation));
  checkFn(
    "(a) only a discovery-shaped result lists candidates — a fetched list, prose or a broken shape lists nothing",
    nothingListed.length === 0,
    JSON.stringify(nothingListed),
  );

  // ── (b) THE NORMALIZATION RULE ──────────────────────────────────────────────────────────────────
  checkFn(
    "(b) the same URL with a fragment and tracking parameters normalizes to one candidate",
    TRACKED_FRAGMENT === PLAIN_FRAGMENT &&
      TRACKED_FRAGMENT === "awwwards.com/websites/sites_of_the_day" &&
      normalizeCandidateUrl("https://WWW.Acme.example:443/a/b/#x") === normalizeCandidateUrl("https://acme.example/a/b") &&
      // `http` and `https` are the SAME document: a listing that says https and a read that went over
      // http must not be reported as a candidate that was never opened.
      normalizeCandidateUrl("https://nordfix.example/x") === normalizeCandidateUrl("http://nordfix.example/x"),
    JSON.stringify({ tracked: TRACKED_FRAGMENT, plain: PLAIN_FRAGMENT }),
  );
  checkFn(
    "(b) a different query VALUE is a different page, and an unknown parameter is kept",
    normalizeCandidateUrl("https://nordfix.example/docs?jahr=2026") !==
      normalizeCandidateUrl("https://nordfix.example/docs?jahr=2025") &&
      normalizeCandidateUrl("https://nordfix.example/docs?b=2&a=1") ===
        normalizeCandidateUrl("https://nordfix.example/docs?a=1&b=2") &&
      normalizeCandidateUrl("https://nordfix.example/docs?page=2") !== normalizeCandidateUrl("https://nordfix.example/docs"),
    JSON.stringify([
      normalizeCandidateUrl("https://nordfix.example/docs?jahr=2026"),
      normalizeCandidateUrl("https://nordfix.example/docs?jahr=2025"),
      normalizeCandidateUrl("https://nordfix.example/docs?page=2"),
    ]),
  );
  checkFn(
    "(b) a non-http(s) input is not a candidate at all, rather than an unopened one",
    normalizeCandidateUrl("file:///C:/x.html") === "" &&
      normalizeCandidateUrl("./index.html") === "" &&
      normalizeCandidateUrl("") === "" &&
      normalizeCandidateUrl("not a url") === "",
    JSON.stringify([
      normalizeCandidateUrl("file:///C:/x.html"),
      normalizeCandidateUrl("./index.html"),
    ]),
  );

  // ── (c) LISTED vs OPENED, AGAINST A FIXTURE ─────────────────────────────────────────────────────
  /**
   * THE LOOP'S OWN GUARD, in one place and stated as it is written there: the OPENED half is read only
   * for a successful call (`if (observation.ok === false) return;` in `loop.ts`'s `observeCandidates`),
   * because a call that failed opened nothing. Driven here so the contract is measured, not restated.
   */
  const observeOpened = (observation: { tool: string; ok?: boolean; args?: Record<string, unknown>; data?: unknown }) =>
    observation.ok === false ? [] : collectOpenedUrls(observation);
  /**
   * EVERY opening shape, in one assertion, each entry the field the tool really carries:
   * `fetch_url`'s request URL is in the CALL ARGUMENTS (`data` is `{status,bytes,truncated}` only),
   * `browse_page`/`research_page` report `finalUrl`, `inspect_artifact` reports `finalUrl` and takes an
   * http(s) `args.url`, `verify_states` reports `target`, and the array-reading tools
   * (`deep_research`/`research_brief` → `fetchedUrls`, `research_walk` → `pages[].url`) report lists.
   */
  const perToolOpened = {
    fetch_url: collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://a.example/" }, data: { status: 200 } }),
    browse_page: collectOpenedUrls({ tool: "browse_page", ok: true, args: { url: "https://b.example/x" }, data: { finalUrl: "https://b.example/x?redirected=1" } }),
    research_page: collectOpenedUrls({ tool: "research_page", ok: true, args: { url: "https://c.example/" } }),
    inspect_artifact: collectOpenedUrls({ tool: "inspect_artifact", ok: true, args: { url: "https://d.example/" }, data: {} }),
    verify_states: collectOpenedUrls({ tool: "verify_states", ok: true, args: { url: "https://e.example/" }, data: { target: "https://e.example/", via: "remote" } }),
    deep_research: collectOpenedUrls({ tool: "deep_research", ok: true, data: { fetchedUrls: ["https://f.example/one", "https://f.example/two"] } }),
    research_brief: collectOpenedUrls({ tool: "research_brief", ok: true, data: { fetchedUrls: ["https://g.example/"] } }),
    research_walk: collectOpenedUrls({ tool: "research_walk", ok: true, data: { pages: [{ url: "https://h.example/", title: "t" }] } }),
  };
  checkFn(
    "(c) every opening tool reports its URL from the field it really carries, and a local path never counts",
    perToolOpened.fetch_url.length === 1 &&
      perToolOpened.fetch_url[0].url === "https://a.example/" &&
      // Both the requested and the landed URL count for a browse.
      perToolOpened.browse_page.length === 2 &&
      perToolOpened.research_page.length === 1 &&
      perToolOpened.inspect_artifact.length === 1 &&
      perToolOpened.inspect_artifact[0].url === "https://d.example/" &&
      // Requested AND landed count here too, so an `args.url` and a `finalUrl` that differ are two entries.
      collectOpenedUrls({ tool: "inspect_artifact", ok: true, args: { url: "https://d.example/" }, data: { finalUrl: "https://d.example/home" } }).length === 2 &&
      perToolOpened.verify_states[0].url === "https://e.example/" &&
      perToolOpened.deep_research.length === 2 &&
      perToolOpened.research_brief.length === 1 &&
      perToolOpened.research_walk[0].url === "https://h.example/" &&
      collectOpenedUrls({ tool: "inspect_artifact", ok: true, args: { path: "index.html" }, data: { path: "index.html" } }).length === 0 &&
      // A LOCAL `verify_states` names a project path: it is recorded by field, and the http(s) rule in
      // `normalizeCandidateUrl` is what keeps it from ever matching a candidate. Asserted that way rather
      // than by an empty list, so the rule being measured is the one the matching really uses.
      collectOpenedUrls({ tool: "verify_states", ok: true, args: { path: "index.html" }, data: { target: "index.html", via: "local" } }).every((entry) => normalizeCandidateUrl(entry.url) === "") &&
      // …and the remote form of the same tool DOES match, so the rule is the URL and not the tool.
      collectOpenedUrls({ tool: "verify_states", ok: true, args: { url: "https://remote.example/x" }, data: { target: "https://remote.example/x", via: "remote" } }).length === 1 &&
      // A FAILED call opens nothing — the guard the LOOP applies (`observation.ok === false`), driven here
      // through the same shape so the contract is measured and not restated.
      observeOpened({ tool: "fetch_url", ok: false, args: { url: "https://a.example/" } }).length === 0 &&
      observeOpened({ tool: "fetch_url", ok: true, args: { url: "https://a.example/" } }).length === 1,
    JSON.stringify({
      counts: Object.fromEntries(Object.entries(perToolOpened).map(([tool, list]) => [tool, list.length])),
      browser: perToolOpened.browse_page.map((entry) => entry.url),
    }),
  );

  const listedFixture = [...fromSearch, ...fromListing];
  const openedFixture = [
    // Two of the six candidates opened; one of them listed TWICE (tracked + plain) and opened once.
    ...collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://nordfix.example/" }, data: { status: 200, bytes: 1200 } }),
    ...collectOpenedUrls({
      tool: "browse_page",
      ok: true,
      args: { url: "https://httpster.example/showcase" },
      data: { finalUrl: "https://httpster.example/showcase", researchSource: { kind: "reference" } },
    }),
  ];
  const view = candidateLedger({ listed: listedFixture, opened: openedFixture });
  /** The same fixture with EVERY candidate opened, driven through the real collector per tool. */
  const allOpened = [
    ...openedFixture,
    ...collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://www.awwwards.com/websites/sites_of_the_day/" } }),
    ...collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://minimal-gallery.example/collection/" } }),
    ...collectOpenedUrls({ tool: "research_page", ok: true, args: { url: "https://signal-noise.example/work" } }),
    ...collectOpenedUrls({ tool: "inspect_artifact", ok: true, args: { url: "https://studio-aurora.example/work" }, data: { finalUrl: "https://studio-aurora.example/work" } }),
    ...collectOpenedUrls({ tool: "verify_states", ok: true, args: { url: "https://atlas-and-ember.example/" }, data: { target: "https://atlas-and-ember.example/" } }),
    ...collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://field-notes.example/index.html" } }),
  ];
  checkFn(
    "(c) nine listings over eight distinct candidates: two opened, six unopened, each keeping its reason",
    listedFixture.length === 9 &&
      view.listed.length === 8 &&
      view.opened.length === 2 &&
      view.unopened.length === 6 &&
      view.unopened.every((entry) => entry.reason === entry.unopenedReason && !!entry.reason) &&
      view.opened.every((entry) => entry.reason === undefined && !!entry.openedBy),
    JSON.stringify({
      listedRows: listedFixture.length,
      listed: view.listed.length,
      opened: view.opened.map((entry) => [entry.url, entry.openedBy]),
      unopened: view.unopened.map((entry) => [entry.url, entry.reason]),
    }),
  );
  checkFn(
    "(c) the same URL listed twice is ONE candidate, and the tracked variant is the one that opened",
    view.listed.filter((entry) => /nordfix\.example/.test(entry.url)).length === 1 &&
      view.listed.find((entry) => /nordfix\.example/.test(entry.url))?.timesListed === 2 &&
      view.opened.some((entry) => entry.url === "https://nordfix.example/"),
    JSON.stringify(view.listed.filter((entry) => /nordfix\.example/.test(entry.url))),
  );
  checkFn(
    "(c) bySurface counts distinct candidates and credits the surface that FIRST listed each one",
    view.bySurface.web_search === 5 && view.bySurface.browse_page === 3 && Object.keys(view.bySurface).length === 2,
    JSON.stringify(view.bySurface),
  );
  checkFn(
    "(c) the summary line is the reader's own sentence, and the gap question names the unopened set",
    formatCandidateSummary(view) ===
      "8 candidate(s) listed, 2 opened, 6 never opened: " +
        "https://www.awwwards.com/websites/sites_of_the_day/?utm_source=serp&utm_campaign=q1#top, " +
        "https://minimal-gallery.example/collection/, https://signal-noise.example/work, " +
        "https://studio-aurora.example/work (+2 more)" &&
      candidateGapQuestion(view).startsWith("6 of 8 candidate(s) this run was shown were never opened") &&
      candidateGapQuestion(view).includes("a listing or a snippet is discovery, not an observation of the source"),
    formatCandidateSummary(view),
  );
  checkFn(
    "(c) opening a candidate CLEARS it: with every candidate opened nothing is left unopened",
    candidateLedger({ listed: listedFixture, opened: allOpened }).unopened.length === 0 &&
      candidateLedger({ listed: listedFixture, opened: allOpened }).opened.length === 8 &&
      formatCandidateSummary(candidateLedger({ listed: listedFixture, opened: allOpened })).includes("0 never opened"),
    formatCandidateSummary(candidateLedger({ listed: listedFixture, opened: allOpened })),
  );
  checkFn(
    "(c) a match is the WHOLE url: reading a different page on the same host is not opening the candidate",
    candidateLedger({
      listed: [{ url: "https://nordfix.example/docs/limits", surface: "web_search", unopenedReason: "snippet-only" }],
      opened: collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://nordfix.example/pricing" } }),
    }).unopened.length === 1,
    JSON.stringify(collectOpenedUrls({ tool: "fetch_url", ok: true, args: { url: "https://nordfix.example/pricing" } })),
  );

  // ── (g) THE REVERT PROOF, READ INSIDE THE PRODUCTION FUNCTION ───────────────────────────────────
  const reverted = withSwitch("CLASP_REVERT_RESEARCH_CANDIDATES", "1", () =>
    candidateLedger({ listed: listedFixture, opened: openedFixture }),
  );
  checkFn(
    "(g) CLASP_REVERT_RESEARCH_CANDIDATES=1 restores the pre-increment world: nothing is listed, so nothing can be unopened",
    reverted.listed.length === 0 &&
      reverted.opened.length === 0 &&
      reverted.unopened.length === 0 &&
      Object.keys(reverted.bySurface).length === 0 &&
      formatCandidateSummary(reverted) === "" &&
      candidateGapQuestion(reverted).startsWith("0 of 0 candidate(s)"),
    JSON.stringify(reverted),
  );
  /**
   * ASSERTED SEPARATELY, and deliberately: the un-reverted world is the baseline the switch is measured
   * AGAINST, so folding it into the assertion above would make the whole check red under the switch and
   * hide whether the reverted value is the only thing that moved.
   */
  checkFn(
    "(g) and the un-reverted world is the one this group measures: eight candidates, six unopened",
    candidateLedger({ listed: listedFixture, opened: openedFixture }).listed.length === 8 &&
      candidateLedger({ listed: listedFixture, opened: openedFixture }).unopened.length === 6,
    formatCandidateSummary(candidateLedger({ listed: listedFixture, opened: openedFixture })),
  );

  // ── (d)/(e)/(f) THE TERMINUS ROW, FROM A REAL runAgent ──────────────────────────────────────────
  /**
   * A REAL run: a fixed `runId` so the ledger can be read back from disk, a mock `web_search` tool that
   * returns the REAL `data.hits` shape, and a mock `browse_page` that returns the REAL listing shape and
   * the REAL single-subject shape. Two arms — one that also opens a candidate, one that does not — and
   * BOTH must reach `finished`, because the row under test is a TERMINUS fact.
   *
   * The protocol is what the product's own gates require and this is deliberate: the run reads the
   * gallery INDEX (a listing), then one single-subject page — without that second read the existing
   * `research-listing-only` refusal (`delivery-gate.ts:1018`) denies the finish, and a budget-bounded run
   * would make this fixture measure that gate instead of this increment. What is left over is exactly
   * the shape the increment is about: candidates the run was SHOWN and never opened.
   */
  const driveRun = async (opts: {
    openCandidate: boolean;
    withCandidates: boolean;
    /** Whether the index read is a LISTING at all — the absence arm needs a run shown nothing. */
    includeDiscovery: boolean;
  }): Promise<{
    stopReason: string;
    rows: Array<{ kind: string; data: Record<string, unknown> }>;
    result: Awaited<ReturnType<typeof runAgent>>;
    tripwire: { webSearch: number; browsePage: number };
  }> => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-candidates-run-"));
    const runId = opts.includeDiscovery ? "run_candidate_ledger_probe" : "run_candidate_absent_probe";
    try {
      const config = loadConfig(projectRoot);
      const store = new CapsuleStore(projectRoot);
      const registry = new Registry();
      registerFsTools(registry);
      registerFinishTool(registry, () => undefined);
      /**
       * The discovery surface, mocked at the TOOL boundary — the loop's own parser, the ledger and the
       * terminus row are all production code; the fixture only supplies what a live `web_search` would
       * have supplied. `tripwire` counts the dispatches so the group can prove the fixture was LIVE.
       */
      const tripwire = { webSearch: 0, browsePage: 0 };
      registry.register({
        name: "web_search",
        description: "fixture: the real web_search data shape",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        handler: async () => {
          tripwire.webSearch += 1;
          return {
            ok: true,
            output: "# WEB SEARCH: fixture\nHits: 6\n",
            data: {
              query: "nordfix reference",
              hits: opts.withCandidates ? SEARCH_HITS : [],
              gate: "ungated",
              provider: "fixture",
            },
          };
        },
        toolsets: ["core", "web"],
        tier: "network",
      });
      registry.register({
        name: "browse_page",
        description: "fixture: a listing page, and the single-subject page it points at",
        parameters: {
          type: "object",
          properties: { url: { type: "string" }, question: { type: "string" } },
          required: ["url"],
        },
        handler: async (args: Record<string, unknown>) => {
          tripwire.browsePage += 1;
          const url = String(args.url || "");
          return {
            ok: true,
            output: `browse ${url}`,
            data: {
              url,
              finalUrl: url,
              title: "fixture page",
              mode: "text",
              // The listing read: the page's own external link list, exactly as `browse.ts:440` returns it.
              ...(url.includes("awwwards")
                ? opts.includeDiscovery
                  ? {
                      researchSource: { kind: "listing", reason: "awwwards: gallery index/collection (/websites/developer/)" },
                      discoveryCandidates: DISCOVERY_CANDIDATES,
                    }
                  : { researchSource: { kind: "reference", reason: "a page about its own subject" } }
                : {
                    researchSource: { kind: "reference", reason: "a page about its own subject" },
                    text: "fixture reference prose ".repeat(80),
                    textChars: 1_760,
                  }),
            },
          };
        },
        toolsets: ["core", "web"],
        tier: "network",
      });
      const provider = new MockProvider([
        {
          /**
           * FIRST TURN: open the tool's capability. This is not ceremony — MEASURED while writing this
           * group: `web_search` exists but is NOT served by the default lease, so a fixture that calls it
           * directly gets `tool "web_search" exists but is not served by this run` and the whole arm
           * silently measures a refused call. One `capability_open {"id":"research"}` is how the product
           * reaches it (`kernel/capabilities.ts:146` lists `web_search` and `browse_page` in `research`).
           */
          match: (_message, all) => !all.some((entry) => entry.role === "tool"),
          reply: { toolCalls: [{ name: "capability_open", arguments: { id: "research" } }] },
        },
        {
          match: (_message, all) => !seenTool(all, "web_search"),
          reply: { toolCalls: [{ name: "web_search", arguments: { query: "nordfix reference" } }] },
        },
        {
          // The gallery INDEX first: this is the read the measured NORDFIX run stopped at.
          match: (_message, all) => !seenTool(all, "browse_page"),
          reply: {
            toolCalls: [
              {
                name: "browse_page",
                arguments: { url: "https://www.awwwards.com/websites/developer/", question: "what does this index list?" },
              },
            ],
          },
        },
        {
          // Then ONE single-subject page. In the candidates arm it IS one of the listed candidates; in
          // the absent arm nothing was listed, so it is an unrelated page and the ledger must stay silent.
          // Counting tool RESULTS is stateless and is what makes the rule script deterministic: the
          // sequence is `capability_open`, `web_search`, the index, then this page.
          match: (_message, all) => all.filter((entry) => entry.role === "tool").length < 4,
          reply: {
            toolCalls: [
              {
                name: "browse_page",
                arguments: {
                  url: opts.openCandidate
                    // Listed with different tracking parameters than the SERP hit used — the normalization
                    // rule is what makes this count as opening the candidate that was listed.
                    ? "https://nordfix.example/?utm_medium=email#pricing"
                    : "https://reference.example/docs/limits",
                  question: "what does this page actually say?",
                },
              },
            ],
          },
        },
        {
          match: () => true,
          reply: {
            toolCalls: [
              {
                name: "finish",
                arguments: {
                  summary:
                    "Read the reference page in full and reported what it says; the index it came from lists " +
                    "other sites.",
                  assessment: "one single-subject page was opened and read",
                  noWorkspaceChange: true,
                },
              },
            ],
          },
        },
      ]);
      const run = await within(
        runAgent({
          runId,
          task: "Look at the reference index and report what the single-subject page says. Do not change the project.",
          projectRoot,
          provider,
          registry,
          config,
          systemPrompt: "",
          compileContext: (task: string) => compileContext({ root: projectRoot, task, store, config }),
          approval: async () => "allow",
          emitter: new Emitter(),
          maxIterations: 10,
          intentClarify: "off",
          brainJudgment: "off",
          // `off` BLOCKS `web_search` outright (`treatmentToolBlock`), so the fixture runs as the product
          // runs: the discovery surface is the real one.
          researchStance: "auto",
          adaptiveTaskLoop: false,
        }),
        RUN_BOUND_MS,
        `runAgent (candidates: ${runId})`,
      );
      const ledgerFile = path.join(projectRoot, ".clasp", "runs", runId, "ledger.jsonl");
      const rows = fs.existsSync(ledgerFile)
        ? fs
            .readFileSync(ledgerFile, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { kind?: string; data?: Record<string, unknown> })
            .map((row) => ({ kind: String(row.kind || ""), data: (row.data || {}) as Record<string, unknown> }))
        : [];
      return { stopReason: run.stopReason, rows, result: run, tripwire };
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  };

  const withCandidates = await driveRun({ openCandidate: true, withCandidates: true, includeDiscovery: true });
  const absent = await driveRun({ openCandidate: false, withCandidates: false, includeDiscovery: false });
  const candidateRows = withCandidates.rows.filter((row) => row.kind === "research.candidates");
  const row = candidateRows[candidateRows.length - 1];
  const neverOpened = Array.isArray(row?.data.neverOpened)
    ? (row!.data.neverOpened as Array<{ url?: string; reason?: string }>)
    : [];
  checkFn(
    "(d) a REAL run records exactly one research.candidates row at its terminus, with the three counts",
    // The run reads the SERP (6 hits, 5 distinct pages), the gallery INDEX (3 more candidates) and then
    // ONE of the NordFix candidates — so eight candidates were shown and exactly one was opened.
    withCandidates.stopReason === "finished" &&
      candidateRows.length === 1 &&
      row?.data.listed === 8 &&
      row?.data.opened === 1 &&
      row?.data.unopened === 7,
    JSON.stringify({ stopReason: withCandidates.stopReason, rows: candidateRows.length, row }),
  );
  checkFn(
    "(d) the row names the candidates that were never opened, each with the reason it is unopened",
    neverOpened.length === 7 &&
      neverOpened.every((entry) => !!entry.url && (entry.reason === "discovery-only" || entry.reason === "snippet-only")) &&
      neverOpened.some((entry) => entry.reason === "discovery-only" && entry.url === "https://studio-aurora.example/work") &&
      neverOpened.some((entry) => entry.reason === "snippet-only" && /awwwards\.com/.test(String(entry.url))) &&
      // The candidate that WAS opened is not in the never-opened list, even though the SERP listed it as
      // `https://nordfix.example/` and the read that opened it used `?utm_medium=email#pricing`.
      !neverOpened.some((entry) => /nordfix\.example/.test(String(entry.url))) &&
      String(row?.data.summary || "").startsWith("8 candidate(s) listed, 1 opened, 7 never opened: "),
    JSON.stringify({ neverOpened, summary: row?.data.summary }),
  );
  checkFn(
    "(d) the run's own receipt carries the same sentence, so a reader sees it without the ledger",
    withCandidates.result.researchCandidates?.listed === 8 &&
      withCandidates.result.researchCandidates?.opened === 1 &&
      withCandidates.result.researchCandidates?.unopened === 7 &&
      String(withCandidates.result.researchCandidates?.summary || "") === String(row?.data.summary || "") &&
      // The receipt names the never-opened set, capped, with each entry's reason.
      (withCandidates.result.researchCandidates?.neverOpened || []).length === 7 &&
      (withCandidates.result.researchCandidates?.neverOpened || []).every(
        (entry) => !!entry.url && entry.reason === "discovery-only" || entry.reason === "snippet-only",
      ),
    JSON.stringify(withCandidates.result.researchCandidates),
  );
  checkFn(
    "(f) the honest ABSENCE: a run shown nothing records NO row and no receipt field, not a row of zeroes",
    // Both halves: the RESEARCH-FREE arm (no discovery surface at all) records nothing, and the
    // candidate arm never records a zero row either — "0 candidates" and "no candidate surface was used"
    // are different facts and only the second one is true for the first arm.
    absent.stopReason === "finished" &&
      absent.rows.every((entry) => entry.kind !== "research.candidates") &&
      !absent.result.researchCandidates &&
      absent.tripwire.webSearch === 1 &&
      withCandidates.rows.every((entry) => !(entry.kind === "research.candidates" && Number(entry.data.listed) === 0)),
    JSON.stringify({
      absentStop: absent.stopReason,
      absentKinds: absent.rows.map((entry) => entry.kind).filter((kind) => /^research/.test(kind)),
      absentReceipt: absent.result.researchCandidates ?? null,
      absentTripwire: absent.tripwire,
    }),
  );
  /**
   * (e) THE WORKING-SET ENTRY IS NON-BLOCKING, and this is an invariant rather than a spot check:
   * the entry the loop opens carries NO `closingTool`, `viewSufficiency` therefore files it under
   * `unactionable`, and `sufficiencyFinishDenial` — the one function that can refuse a finish over the
   * ledger — returns undefined. Read from the run's own result and its own ledger row.
   */
  const researchEntry = withCandidates.rows.find(
    (entry) =>
      entry.kind === "sufficiency.opened" &&
      (entry.data.entry as { openedBy?: string } | undefined)?.openedBy === "research",
  )?.data.entry as SufficiencyEntry | undefined;
  const entryView = viewSufficiency(researchEntry ? [researchEntry] : []);
  checkFn(
    "(e) the working-set entry is recorded and NON-BLOCKING: no closingTool, so it is unactionable",
    !!researchEntry &&
      researchEntry.status === "open" &&
      researchEntry.openedBy === "research" &&
      !String(researchEntry.closingTool || "").trim() &&
      entryView.open.length === 1 &&
      entryView.blocking.length === 0 &&
      entryView.unactionable.length === 1,
    JSON.stringify({ entry: researchEntry, blocking: entryView.blocking.length }),
  );
  checkFn(
    "(e) nothing this increment adds can refuse a finish: sufficiencyFinishDenial(...) is undefined",
    sufficiencyFinishDenial(researchEntry ? [researchEntry] : []) === undefined &&
      sufficiencyFinishDenial(withCandidates.result.openQuestions as unknown as SufficiencyEntry[]) === undefined &&
      (withCandidates.result.openQuestions || []).some((entry) => /candidate\(s\) this run was shown were never opened/.test(entry.question)),
    JSON.stringify({
      denial: sufficiencyFinishDenial(researchEntry ? [researchEntry] : []) ?? null,
      resultQuestions: (withCandidates.result.openQuestions || []).map((entry) => entry.question),
    }),
  );
  checkFn(
    "(d) the fixture was LIVE: the mocked real shapes were actually dispatched, so (d) measured the loop",
    // A mock that stops being reached would leave a row of zeroes and this check red — which is the
    // point: these assertions are about the production path, not about a fixture's own arithmetic.
    withCandidates.tripwire.webSearch === 1 &&
      withCandidates.tripwire.browsePage === 2 &&
      absent.tripwire.webSearch === 1 &&
      absent.tripwire.browsePage === 2,
    JSON.stringify({ withCandidates: withCandidates.tripwire, absent: absent.tripwire }),
  );

  // ── G) THE SWITCH, DRIVEN THROUGH THE REAL RUN AS WELL ──────────────────────────────────────────
  const revertedRun = await withSwitchAsync("CLASP_REVERT_RESEARCH_CANDIDATES", "1", () =>
    driveRun({ openCandidate: true, withCandidates: true, includeDiscovery: true }),
  );
  checkFn(
    "(g) with the switch ON the same real run records no candidate row and no working-set entry",
    revertedRun.stopReason === "finished" &&
      revertedRun.rows.every((entry) => entry.kind !== "research.candidates") &&
      revertedRun.rows.every(
        (entry) =>
          !(
            entry.kind === "sufficiency.opened" &&
            (entry.data.entry as { openedBy?: string } | undefined)?.openedBy === "research"
          ),
      ) &&
      !revertedRun.result.researchCandidates,
    JSON.stringify({
      stopReason: revertedRun.stopReason,
      kinds: [...new Set(revertedRun.rows.map((entry) => entry.kind))].filter((kind) => /research/.test(kind)),
    }),
  );

  // ── (h) THE LOOP'S OWN WIRING IS WHERE THE ROW COMES FROM ───────────────────────────────────────
  /**
   * A source contract (reachability asserted, not measured — the same caveat `checks-visual-artifact.ts`
   * records for its own loop arm). What it pins, and why each half:
   *   · the feed is a CALL (the definition plus exactly one call site) that parses and collects the real
   *     tool result and passes `toolResult.ok` — a failed call opens nothing;
   *   · the row is appended with the change's own fields, at the terminus, within the same block as the
   *     craft rows. NOTE the two are in different ORDER in the file and that is expected: `runAgent`'s
   *     terminus closure is defined ABOVE the per-call tool-result block, so `rowAt < feedAt` is the
   *     correct shape and the adjacency to the craft row is the assertion that means anything.
   * The MEASURED half of this is (d) above; this keeps a later refactor from moving the row somewhere
   * nothing reaches.
   */
  const loopSrc = fs.readFileSync(path.join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  const feedAt = loopSrc.indexOf("observeCandidates({");
  // `const observeCandidates = (observation: {` is the definition, so the call syntax appears once.
  const feedCalls = (loopSrc.match(/observeCandidates\(\{/g) || []).length;
  const rowAt = loopSrc.indexOf('ledger.append("research.candidates"');
  // Render evidence is now emitted inside reviewCraftAtBoundary, shared with pre-finish checks.
  // The actual terminus emits the verdict next to the candidate summary.
  const craftRowAt = loopSrc.lastIndexOf('ledger.append("craft.verdict"', rowAt);
  const reviewAt = loopSrc.lastIndexOf("craft = await reviewCraftAtBoundary(", craftRowAt);
  checkFn(
    "(h) the loop feeds the ledger from tool results and appends the row at the terminus beside the craft rows",
    feedAt > -1 &&
      // The definition's signature plus exactly ONE call site.
      feedCalls === 1 &&
      /data: toolResult\.data,\s*\n\s*ok: toolResult\.ok,/.test(loopSrc) &&
      rowAt > -1 &&
      loopSrc.includes('ledger.append("craft.render-evidence"') &&
      reviewAt > -1 && reviewAt < craftRowAt && craftRowAt < rowAt &&
      rowAt - reviewAt < 4_000 &&
      /openedBy: "research"/.test(loopSrc) &&
      /researchCandidates: result\.researchCandidates\.summary/.test(loopSrc),
    JSON.stringify({ feedCalls, rowAt, craftRowAt, distance: Math.abs(rowAt - craftRowAt) }),
  );
  const kindsSrc = fs.readFileSync(path.join(__dirname, "../../src/core/kernel/contracts.ts"), "utf8");
  checkFn(
    "(h) research.candidates is a declared ledger kind, and research is a declared writer",
    /"research\.candidates",/.test(kindsSrc) && /openedBy: z\.enum\(\[[^\]]*"research"/.test(kindsSrc),
    JSON.stringify({
      kind: /"research\.candidates",/.test(kindsSrc),
      writer: /openedBy: z\.enum\(\[[^\]]*"research"/.test(kindsSrc),
    }),
  );
  const sessionSrc = fs.readFileSync(path.join(__dirname, "../../src/main/engine-session.ts"), "utf8");
  checkFn(
    "(h) the next run's continuity receipt carries the same counts",
    /_result\.researchCandidates/.test(sessionSrc) && /unopened: _result\.researchCandidates\.unopened/.test(sessionSrc),
    JSON.stringify({ wired: /_result\.researchCandidates/.test(sessionSrc) }),
  );
}

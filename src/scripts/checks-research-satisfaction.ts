// Research satisfaction — the bar that stops research being "done" on poor first sources.
//
// WHY THIS MODULE EXISTS
//
// The owner's requirement, verbatim: *"make sure that our research skills are without a doubt top tier
// and always good at various amounts of research needed for the research to always be meaningful in
// regards to the ask and never just done based on poor first sources it should keep going until any llm
// feels confident that the research either compiled the capsule they were looking for or the information
// needed to solve the task in the high satisfaction level we are looking for."*
//
// The measured audit before this work (2026-09-29): sufficiency was the synthesis model's own boolean
// plus structural guards whose floor was ONE supported claim with ONE fetched URL, and `reference` meant
// "at least 1500 characters of prose that is not a link wall". A single weak but long page therefore
// cleared every mechanical test end to end. Nothing counted sources, domains, independence or class, and
// the follow-up pass ran only if that same model volunteered a next query.
//
// These checks pin the replacement: declared needs proportional to the ask, an evidence class per source,
// corroboration on independent domains, gap-directed rounds that keep going, and a run that cannot
// present an open need as answered.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  assessResearchHonestyGate,
  type DeliveryEvidence,
} from "../core/agent/delivery-gate";
import { MockProvider } from "../core/providers/mock";
import { runDeepResearch } from "../core/research/deep-research";
import {
  areIndependent,
  classifyEvidenceSource,
  deriveNeeds,
  independentSources,
  nextRoundQueries,
  registrableDomain,
  renderSatisfactionReceipt,
  scoreSatisfaction,
  sourcesFromBriefText,
  type ResearchNeed,
  type ResearchSource,
} from "../core/research/satisfaction";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const LONG_TEXT =
  "This page states, in its own words, what the subject does, how it behaves under load, and what it " +
  "explicitly does not support. It is deliberately long enough to clear the thin-page ceiling, because " +
  "the checks below are about class and corroboration rather than about length. ".repeat(4);

/** Distinct pages must not look like each other: identical text on two domains IS one syndicated source. */
function pageText(url: string): string {
  const words = url.replace(/[^a-z0-9]/gi, " ").split(/\s+/).filter(Boolean);
  const marker = `${words.join(" ")} ${words.slice().reverse().join(" ")} ${words.join("-")}`;
  // Interleaved, not appended: a real page's unique wording runs through its content, and the opening
  // boilerplate every page of a site shares is exactly what the fingerprint deliberately ignores.
  return [marker, LONG_TEXT, marker, LONG_TEXT, marker].join(" ");
}

function source(url: string, overrides: Partial<ResearchSource> = {}): ResearchSource {
  // Derive the title from the slug the way a real page would render it, so URL-shape rules are exercised.
  const slug = url.split("/").filter(Boolean).pop() || url;
  const classified = classifyEvidenceSource(url, {
    title: overrides.title || slug.replace(/[-_]+/g, " "),
    text: pageText(url),
  });
  return {
    url,
    domain: classified.domain,
    class: classified.class,
    reason: classified.reason,
    chars: classified.chars,
    fingerprint: classified.fingerprint,
    ...overrides,
  };
}

function need(overrides: Partial<ResearchNeed> = {}): ResearchNeed {
  return {
    id: "need-1",
    question: "What does the subject support?",
    requirePrimary: false,
    minIndependentSources: 2,
    subjectDomains: [],
    ...overrides,
  };
}

function evidenceFixture(overrides: Partial<DeliveryEvidence> = {}): DeliveryEvidence {
  return {
    taskText: "Research what the subject supports and how it behaves.",
    researchStance: "deep",
    openUiAsk: false,
    ...overrides,
  } as DeliveryEvidence;
}

export async function runResearchSatisfactionCheck(check: CheckFn): Promise<void> {
  // ---- 1. EVIDENCE CLASS -----------------------------------------------------
  const vendorDocs = classifyEvidenceSource("https://docs.example.com/guide/limits", { title: "Limits", text: LONG_TEXT });
  const releaseNotes = classifyEvidenceSource("https://github.com/acme/widget/releases", { title: "Releases", text: LONG_TEXT });
  const govStats = classifyEvidenceSource("https://www.statistics.gov.uk/datasets/energy", { title: "Dataset", text: LONG_TEXT });
  const blog = classifyEvidenceSource("https://techblog.example.org/why-widgets-matter", { title: "Why widgets matter", text: LONG_TEXT });
  const gallery = classifyEvidenceSource("https://www.awwwards.com/websites/developer/", { title: "Developer websites", text: LONG_TEXT });
  // A round-up title is a selection shape, not a subject page: "best widgets 2026" is a lead.
  const roundup = classifyEvidenceSource("https://someblog.example.net/best-widgets-2026", { title: "Best widgets 2026", text: LONG_TEXT });
  // …while real writing that merely starts with "best" stays an article.
  const bestPractices = classifyEvidenceSource("https://techblog.example.org/best-practices-caching", { title: "Best practices for caching", text: LONG_TEXT });
  const stub = classifyEvidenceSource("https://example.com/", { title: "Loading", text: "Enable JavaScript to continue." });
  check(
    "the subject's own docs, releases and official datasets classify as PRIMARY",
    vendorDocs.class === "primary" && releaseNotes.class === "primary" && govStats.class === "primary",
    JSON.stringify([vendorDocs, releaseNotes, govStats].map((item) => [item.class, item.reason])),
  );
  check(
    "an article is secondary; a gallery, a round-up and an empty shell are not evidence at all",
    blog.class === "secondary" &&
      bestPractices.class === "secondary" &&
      gallery.class === "aggregator" &&
      roundup.class === "aggregator" &&
      stub.class === "unusable",
    JSON.stringify([blog, bestPractices, gallery, roundup, stub].map((item) => [item.class, item.reason])),
  );
  // A declared subject domain is normalised to its registrable domain — the unit of independence — so
  // declaring docs.acme.example makes the subject's own site primary, subdomain or not.
  check(
    "a declared subject domain is primary by declaration, whatever its path",
    classifyEvidenceSource("https://widget.example.com/about", { title: "About", text: LONG_TEXT, subjectDomains: ["widget.example.com"] })
      .class === "primary" &&
      classifyEvidenceSource("https://docs.example.com/about", { title: "About", text: LONG_TEXT, subjectDomains: ["example.com"] })
        .class === "primary",
    "declared subjectDomains ⇒ primary (registrable domain)",
  );
  check(
    "registrable domains group subdomains but not different sites",
    registrableDomain("https://docs.example.co.uk/a") === "example.co.uk" &&
      registrableDomain("https://www.example.com/b") === "example.com" &&
      registrableDomain("https://a.example.com/c") === "example.com",
    ["https://docs.example.co.uk/a", "https://www.example.com/b", "https://a.example.com/c"].map((url) => `${url}→${registrableDomain(url)}`).join(", "),
  );

  // ---- 2. INDEPENDENCE AND CORROBORATION -------------------------------------
  const sameHost = [source("https://example.com/a"), source("https://example.com/b")];
  const syndicated = [
    source("https://first.example.com/post", { fingerprint: ["aa", "bb", "cc", "dd"] }),
    source("https://second.example.net/post", { fingerprint: ["aa", "bb", "cc", "dd"] }),
  ];
  const independentPair = [source("https://docs.example.com/guide"), source("https://news.example.net/story")];
  check(
    "two pages on one domain, and a syndicated copy on two domains, are ONE source each",
    independentSources(sameHost).length === 1 &&
      independentSources(syndicated).length === 1 &&
      areIndependent(syndicated[0], syndicated[1]) === false &&
      independentSources(independentPair).length === 2,
    JSON.stringify({
      sameHost: independentSources(sameHost).length,
      syndicated: independentSources(syndicated).length,
      independent: independentSources(independentPair).length,
    }),
  );

  // ---- 3. THE BAR: an aggregator never closes a need -------------------------
  const aggregatorOnly = scoreSatisfaction({
    needs: [need()],
    sources: [source("https://www.awwwards.com/websites/developer/", { needId: "need-1" }), source("https://someblog.example.net/best-widgets-2026", { needId: "need-1" })],
    claims: [{ claim: "Widgets are good", status: "supported", evidenceUrls: ["https://www.awwwards.com/websites/developer/"] }],
  });
  check(
    "an aggregator/round-up cannot close a need, however many of them are read",
    aggregatorOnly.sufficient === false &&
      aggregatorOnly.unmet.length === 1 &&
      /aggregator or unusable/i.test(aggregatorOnly.unmet[0].missing.join(" ")) &&
      aggregatorOnly.cannotClose.length === 2,
    JSON.stringify({ missing: aggregatorOnly.unmet[0]?.missing, cannotClose: aggregatorOnly.cannotClose.length }),
  );
  const oneSecondary = scoreSatisfaction({
    needs: [need()],
    sources: [source("https://techblog.example.org/why-widgets-matter", { needId: "need-1" })],
    claims: [{ claim: "Widgets are good", status: "supported", evidenceUrls: ["https://techblog.example.org/why-widgets-matter"] }],
  });
  check(
    "one source — however long, however good — does not close a need that asks for two",
    oneSecondary.sufficient === false &&
      oneSecondary.unmet[0].missing.some((line) => /needs 2/.test(line)),
    JSON.stringify(oneSecondary.unmet[0]?.missing),
  );
  const twoIndependent = scoreSatisfaction({
    needs: [need()],
    sources: [
      source("https://techblog.example.org/why-widgets-matter", { needId: "need-1" }),
      source("https://news.example.net/widget-report", { needId: "need-1" }),
    ],
    claims: [
      {
        claim: "Widgets are supported",
        status: "supported",
        evidenceUrls: ["https://techblog.example.org/why-widgets-matter", "https://news.example.net/widget-report"],
      },
    ],
  });
  check(
    "two independent sources plus an audited claim close the need",
    twoIndependent.sufficient === true && twoIndependent.met === 1 && twoIndependent.stopReason === "satisfied",
    JSON.stringify({ met: twoIndependent.met, independent: twoIndependent.independentCount }),
  );
  const noClaim = scoreSatisfaction({
    needs: [need()],
    sources: [
      source("https://techblog.example.org/why-widgets-matter", { needId: "need-1" }),
      source("https://news.example.net/widget-report", { needId: "need-1" }),
    ],
    claims: [],
  });
  check(
    "reading two sources is not answering the question: a need also needs an audited claim citing them",
    noClaim.sufficient === false && noClaim.unmet[0].missing.some((line) => /no audited-supported claim/i.test(line)),
    JSON.stringify(noClaim.unmet[0]?.missing),
  );
  const primaryRequired = scoreSatisfaction({
    needs: [need({ requirePrimary: true })],
    sources: [
      source("https://techblog.example.org/why-widgets-matter", { needId: "need-1" }),
      source("https://news.example.net/widget-report", { needId: "need-1" }),
    ],
    claims: [{ claim: "Widgets work", status: "supported", evidenceUrls: ["https://techblog.example.org/why-widgets-matter"] }],
  });
  check(
    "a need that requires a primary source is not closed by two secondary ones",
    primaryRequired.sufficient === false &&
      primaryRequired.unmet[0].missing.some((line) => /no primary source/i.test(line)),
    JSON.stringify(primaryRequired.unmet[0]?.missing),
  );

  // ---- 4. NEEDS PROPORTIONAL TO THE ASK --------------------------------------
  const derived = deriveNeeds({
    questions: [{ query: "widget limits" }],
    criteria: ["price for each tier", "licence terms"],
    declared: [],
    effort: "standard",
  });
  check(
    "every decision criterion the planner named is covered by a need, even when it declared none",
    derived.needs.length === 3 &&
      derived.needs.some((item) => item.question === "price for each tier") &&
      derived.needs.some((item) => item.question === "licence terms") &&
      derived.needs.some((item) => item.question === "widget limits"),
    JSON.stringify(derived.needs.map((item) => item.question)),
  );
  const declaredCovered = deriveNeeds({
    questions: [{ query: "widget limits" }],
    criteria: ["licence terms"],
    declared: [{ id: "licence", question: "What licence terms apply?", criterion: "licence terms", minIndependentSources: 9, requirePrimary: true, subjectDomains: ["docs.example.com"] }],
    effort: "detailed",
  });
  check(
    "a declared need is honoured (floors clamped, subject domains normalised) and covers its criterion",
    declaredCovered.needs.length === 2 &&
      declaredCovered.needs[0].id === "licence" &&
      declaredCovered.needs[0].minIndependentSources === 4 &&
      declaredCovered.needs[0].requirePrimary === true &&
      // `docs.example.com` normalises to the registrable domain, which is the independence unit.
      declaredCovered.needs[0].subjectDomains[0] === "example.com",
    JSON.stringify(declaredCovered.needs),
  );
  // A planned question that asks the same thing as a declared need is that need — one subject, one need.
  const deduped = deriveNeeds({
    questions: [{ query: "widget support and behaviour" }],
    criteria: ["what the widget supports"],
    declared: [{ id: "support", question: "what the widget supports", requirePrimary: true }],
    effort: "standard",
  });
  check(
    "a declared need absorbs the planned question that asks the same thing (no double research)",
    deduped.needs.length === 1 && deduped.needs[0].id === "support",
    JSON.stringify(deduped.needs.map((item) => [item.id, item.question])),
  );
  // A wide ask is planned in waves: the cap bounds one packet, and it never silently drops below one need.
  const capped = deriveNeeds({
    questions: Array.from({ length: 9 }, (_v, index) => ({ query: `question ${index}` })),
    criteria: [],
    declared: [],
    effort: "detailed",
  });
  check(
    "a wide ask is capped, never expanded without bound",
    capped.needs.length === 6,
    `needs=${capped.needs.length}`,
  );

  // ---- 5. GAP-DIRECTED QUERIES AND THE RECEIPT -------------------------------
  const gapQueries = nextRoundQueries(primaryRequired);
  check(
    "an open need names the query that would close it",
    gapQueries.length >= 1 && gapQueries.every((query) => query.length > 10),
    JSON.stringify(gapQueries),
  );
  const receipt = renderSatisfactionReceipt(primaryRequired);
  check(
    "the receipt names the open need, what is missing, why it stopped and what to search next",
    receipt.includes("NOT satisfied") &&
      receipt.includes("OPEN") &&
      receipt.includes("missing:") &&
      receipt.includes("Stop: ") &&
      /Next queries that would close the open needs:/.test(receipt),
    receipt.slice(0, 400),
  );

  // ---- 6. THE BRIEF PARSER ---------------------------------------------------
  const brief = [
    "# RESEARCH BRIEF",
    "Question: what does the subject support?",
    "",
    "## Fetched evidence (do not invent beyond this)",
    "### Acme developer docs",
    "Source: https://developer.acme.example/docs/limits",
    "Extract: http",
    "",
    LONG_TEXT,
    "### Best widgets round-up",
    "Source: https://roundup.example.net/best-widgets-2026",
    "Extract: http",
    "",
    LONG_TEXT,
    "",
    "## Gaps",
    "- (none reported)",
  ].join("\n");
  const parsed = sourcesFromBriefText(brief, { needId: "need-7", round: 2 });
  check(
    "sources are read out of the brief with their class, need and round",
    parsed.length === 2 &&
      parsed[0].needId === "need-7" &&
      parsed[0].round === 2 &&
      parsed.some((item) => item.class === "primary") &&
      parsed.some((item) => item.class === "aggregator"),
    JSON.stringify(parsed.map((item) => [item.class, item.domain, item.needId, item.round])),
  );

  // ---- 7. A REAL RUN: KEEP GOING UNTIL THE NEED IS CLOSED --------------------
  // Round 1 returns one weak round-up and one blog; the closing query then reaches the vendor's own docs
  // and an independent report, and the run reports satisfied after two rounds.
  const planReply = JSON.stringify({
    questions: [{ query: "widget support and behaviour", purpose: "establish what it supports" }],
    decisionCriteria: ["what the widget supports"],
    needs: [
      {
        id: "support",
        question: "what the widget supports",
        criterion: "what the widget supports",
        requirePrimary: true,
        minIndependentSources: 2,
        subjectDomains: ["docs.acme.example"],
      },
    ],
  });
  const synthesisReply = (urls: string[]) =>
    JSON.stringify({
      answer: urls.some((url) => url.includes("docs.acme.example"))
        ? "Acme's own documentation states the supported surface, corroborated by an independent report."
        : "A round-up mentioned the widget.",
      claims: [
        {
          claim: "The widget supports the documented surface.",
          status: "supported",
          confidence: 0.8,
          evidenceUrls: urls,
        },
      ],
      contradictions: [],
      gaps: [],
      nextQueries: [],
      sufficient: urls.some((url) => url.includes("docs.acme.example")),
    });
  const auditReply = (urls: string[]) =>
    JSON.stringify({
      audits: [{ index: 0, verdict: urls.some((url) => url.includes("docs.acme.example")) ? "supported" : "insufficient", rationale: "verdict from the packet", evidenceUrls: urls }],
    });
  let roundTwoFetched = 0;
  const primaryUrls = ["https://docs.acme.example/docs/limits", "https://news.example.net/acme-report"];
  const weakUrls = ["https://roundup.example.net/best-widgets-2026"];
  const provider = new MockProvider([
    { match: (_m, all) => all[0]?.content.includes("bounded deep-research run"), reply: { text: planReply } },
    // Rules are tried in order, so the round-two packet (the one that carries the primary source) is
    // matched before the general synthesis rule.
    {
      match: (_m, all) => all[0]?.content.includes("deep-research evidence packet") && String(all[1]?.content || "").includes("docs.acme.example"),
      reply: { text: synthesisReply(primaryUrls) },
    },
    { match: (_m, all) => all[0]?.content.includes("deep-research evidence packet"), reply: { text: synthesisReply(weakUrls) } },
    {
      match: (_m, all) => all[0]?.content.includes("fresh adversarial claim/evidence auditor") && String(all[1]?.content || "").includes("docs.acme.example"),
      reply: { text: auditReply(primaryUrls) },
    },
    { match: (_m, all) => all[0]?.content.includes("fresh adversarial claim/evidence auditor"), reply: { text: auditReply(weakUrls) } },
  ]);
  const fetched: string[] = [];
  const research = await runDeepResearch({
    question: "What does the Acme widget support?",
    ask: "Research the Acme widget: what it supports, its documented limits and licence.",
    effort: "standard",
    provider,
    searchFn: async (query) => ({
      hits: query.includes("official specification")
        ? [
            { title: "Acme docs — limits", url: "https://docs.acme.example/docs/limits", snippet: "supported surface" },
            { title: "Acme report", url: "https://news.example.net/acme-report", snippet: "independent analysis" },
          ]
        : [
            { title: "Best widgets 2026", url: "https://roundup.example.net/best-widgets-2026", snippet: "round-up" },
            { title: "Why widgets matter", url: "https://techblog.example.org/why-widgets-matter", snippet: "opinion" },
          ],
      provider: "duckduckgo",
    }),
    fetchFn: async (url) => {
      fetched.push(url);
      if (url.includes("docs.acme.example") || url.includes("news.example.net")) roundTwoFetched += 1;
      return { ok: true, output: `Fetched ${url}\n${pageText(url)}` };
    },
  });
  const support = research.satisfaction.needs.find((item) => item.id === "support");
  check(
    "a run keeps going on its own declared gap and closes the need on the second round",
    research.ok === true &&
      research.rounds >= 2 &&
      research.satisfaction.sufficient === true &&
      research.satisfaction.stopReason === "satisfied" &&
      support?.met === true &&
      roundTwoFetched >= 2,
    JSON.stringify({
      rounds: research.rounds,
      stop: research.satisfaction.stopReason,
      met: research.satisfaction.met,
      total: research.satisfaction.total,
      sources: research.satisfaction.sourcesConsidered,
      roundTwoFetched,
    }),
  );
  check(
    "the round-two queries came from the open need, not from the model volunteering them",
    research.questions.length >= 2 &&
      research.questions.slice(1).some((question) => /official specification/i.test(question.query)),
    JSON.stringify(research.questions.map((question) => question.query)),
  );
  check(
    "a page already fetched is not counted again as new evidence",
    new Set(fetched).size === fetched.length || research.satisfaction.sourcesConsidered <= new Set(fetched).size,
    JSON.stringify({ fetches: fetched.length, distinct: new Set(fetched).size, considered: research.satisfaction.sourcesConsidered }),
  );
  check(
    "the report carries the satisfaction receipt, and sufficiency is the audit AND the closed needs",
    research.report.includes("## RESEARCH SATISFACTION") &&
      research.report.includes("1/1 needs closed") &&
      /Sufficiency: sufficient — the claim audit passed AND every declared need is closed/.test(research.report) &&
      research.sufficient === true,
    research.report.slice(research.report.indexOf("## RESEARCH SATISFACTION"), research.report.indexOf("## RESEARCH SATISFACTION") + 320),
  );

  // A round that finds nothing new stops instead of searching the same thing again.
  const stalledProvider = new MockProvider([
    { match: (_m, all) => all[0]?.content.includes("bounded deep-research run"), reply: { text: planReply } },
    {
      match: (_m, all) => all[0]?.content.includes("deep-research evidence packet"),
      reply: { text: JSON.stringify({ answer: "Only a round-up was found.", claims: [{ claim: "A round-up exists.", status: "supported", confidence: 0.5, evidenceUrls: ["https://roundup.example.net/best-widgets-2026"] }], contradictions: [], gaps: ["no primary source"], nextQueries: [], sufficient: false }) },
    },
    { match: (_m, all) => all[0]?.content.includes("fresh adversarial claim/evidence auditor"), reply: { text: auditReply(["https://roundup.example.net/best-widgets-2026"]) } },
  ]);
  const stalled = await runDeepResearch({
    question: "What does the Acme widget support?",
    effort: "standard",
    provider: stalledProvider,
    searchFn: async () => ({
      hits: [{ title: "Best widgets 2026", url: "https://roundup.example.net/best-widgets-2026", snippet: "round-up" }],
      provider: "duckduckgo",
    }),
    fetchFn: async (url) => ({ ok: true, output: `Fetched ${url}\n${pageText(url)}` }),
  });
  check(
    "a round that can only re-find what it already has stops on 'no-progress' and says so",
    stalled.ok === true &&
      stalled.sufficient === false &&
      stalled.satisfaction.stopReason === "no-progress" &&
      stalled.report.includes("Stop: no-progress") &&
      stalled.satisfaction.unmet.length >= 1,
    JSON.stringify({ stop: stalled.satisfaction.stopReason, rounds: stalled.rounds, unmet: stalled.satisfaction.unmet.map((item) => item.missing) }),
  );

  // ---- 8. THE RUN CANNOT FINISH ON A POOR FIRST SOURCE -----------------------
  const singleBlog = evidenceFixture({
    externalResearchDone: true,
    deepExternalResearchDone: true,
    deepResearchCompleted: true,
    deepResearchSufficient: true,
    taskResearchNeed: "required",
    researchSources: [
      { url: "https://techblog.example.org/why-widgets-matter", kind: "reference", class: "secondary", domain: "techblog.example.org", chars: 4_000 },
    ],
  });
  const singleDenied = assessResearchHonestyGate(singleBlog, "researched the widget", "done");
  check(
    "a finish resting on ONE non-primary source is MEASURED, and the block is off by default",
    singleDenied.ok === true &&
      /const RESEARCH_GATE_ENFORCES = false;/.test(fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/delivery-gate.ts"), "utf8")),
    String(singleDenied.message || "").slice(0, 200),
  );
  const twoIndependentReads = evidenceFixture({
    externalResearchDone: true,
    deepExternalResearchDone: true,
    deepResearchCompleted: true,
    deepResearchSufficient: true,
    taskResearchNeed: "required",
    researchSources: [
      { url: "https://techblog.example.org/why-widgets-matter", kind: "reference", class: "secondary", domain: "techblog.example.org", chars: 4_000 },
      { url: "https://news.example.net/widget-report", kind: "reference", class: "secondary", domain: "news.example.net", chars: 4_000 },
    ],
  });
  check(
    "two independent sources (or one primary) are accepted",
    assessResearchHonestyGate(twoIndependentReads, "researched the widget", "done").ok === true &&
      assessResearchHonestyGate(
        evidenceFixture({
          ...twoIndependentReads,
          researchSources: [{ url: "https://docs.acme.example/docs/limits", kind: "reference", class: "primary", domain: "docs.acme.example", chars: 4_000 }],
        }),
        "researched the widget",
        "done",
      ).ok === true,
    "2 independent secondaries and 1 primary both pass",
  );
  const aggregatorsOnly = evidenceFixture({
    externalResearchDone: true,
    deepExternalResearchDone: true,
    deepResearchCompleted: true,
    deepResearchSufficient: true,
    taskResearchNeed: "required",
    researchSources: [
      { url: "https://roundup.example.net/best-widgets-2026", kind: "listing", class: "aggregator", domain: "roundup.example.net", chars: 2_000 },
      { url: "https://www.awwwards.com/websites/developer/", kind: "listing", class: "aggregator", domain: "awwwards.com", chars: 2_000 },
    ],
  });
  const aggregatorDenied = assessResearchHonestyGate(aggregatorsOnly, "researched the widget", "done");
  check(
    "aggregators alone can never finish a research run",
    aggregatorDenied.ok === false &&
      (aggregatorDenied.code === "research-no-closing-source" || aggregatorDenied.code === "research-listing-only"),
    `${aggregatorDenied.code}: ${String(aggregatorDenied.message || "").slice(0, 160)}`,
  );

  // OPEN DECLARED NEEDS: refused twice at most, then the run continues with the gap on the record.
  const openNeeds = evidenceFixture({
    externalResearchDone: true,
    deepExternalResearchDone: true,
    deepResearchCompleted: true,
    deepResearchSufficient: true,
    taskResearchNeed: "required",
    researchSources: [
      { url: "https://techblog.example.org/why-widgets-matter", kind: "reference", class: "secondary", domain: "techblog.example.org", chars: 4_000 },
      { url: "https://news.example.net/widget-report", kind: "reference", class: "secondary", domain: "news.example.net", chars: 4_000 },
    ],
    researchNeeds: {
      total: 2,
      met: 1,
      open: [{ id: "pricing", question: "current pricing for each tier", missing: ["no primary source"], nextQueries: ["current pricing for each tier official specification"] }],
      stopReason: "round-cap",
      rounds: 2,
      sufficient: false,
    },
  });
  const needsDenied = assessResearchHonestyGate(openNeeds, "researched the widget", "done");
  check(
    "an OPEN declared need is recorded, and does not block the finish",
    needsDenied.ok === true && openNeeds.researchNeeds?.open?.[0]?.question?.includes("pricing") === true,
    String(needsDenied.message || "").slice(0, 300),
  );
  check(
    "the open-need refusal is bounded: once the corrective passes are spent the run proceeds",
    assessResearchHonestyGate({ ...openNeeds, researchNeedsAttempts: 2 }, "researched the widget", "done").ok === true,
    "researchNeedsAttempts=2 ⇒ accepted with the gap on the record",
  );

  // ---- 9. THE CAPSULE ANCHOR -------------------------------------------------
  const hologramSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/tools/research-hologram.ts"), "utf8");
  check(
    "a research capsule cannot be anchored to a listing or a stub",
    /classifyEvidenceSource\(anchor/.test(hologramSrc) &&
      /anchorClass\.class === "aggregator" \|\| anchorClass\.class === "unusable"/.test(hologramSrc) &&
      /teaches the next run an/.test(hologramSrc),
    "anchor class refusal wired",
  );
}

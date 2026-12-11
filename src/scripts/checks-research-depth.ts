// Research-depth checks — the researcher must reach CANDIDATE SITES, and an index is never evidence.
//
// WHY THIS MODULE EXISTS
//
// MEASURED (`run_mukzppg6_9pfm66`, 2026-09-28, the NORDFIX redesign ask): the run searched
// "awwwards site of the day creative developer portfolio …" and its FIRST hit was the gallery index
// `https://www.awwwards.com/websites/developer/`. The run treated that hit list as its design
// reference research; no candidate site was ever opened, so no design language was ever observed.
// The owner's report: *"just looked at instead of finding the best candidates and really looking into
// matching the requested design to research more in depth the design language from the inspiration"*.
//
// Two structural causes were found by survey and are checked here:
//   1. the design/primary research brains were ORPHANED — `formatDesignResearchPlanForPrompt` had no
//      production call site, so the bar ("open the best 2–4 candidates …") never reached a run;
//   2. nothing could tell an index from a source, so no tool result, brief or finish gate could act
//      on it (`classifyResearchSource` in `../core/research/discovery` is that missing decision).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  assessResearchHonestyGate,
  noteExternalResearch,
  noteResearchSource,
  type DeliveryEvidence,
} from "../core/agent/delivery-gate";
import { renderResearchBlock } from "../core/context/research";
import {
  classifyResearchSource,
  classifySearchHit,
  discoverySurfaceNotice,
} from "../core/research/discovery";
import {
  buildDesignResearchPlan,
  cloneFromProvidedSource,
  formatDesignResearchPlanForPrompt,
  needsFrontendDesignResearch,
} from "../core/research/design-research-brain";
import {
  FANOUT_TRIGGER_PREFIX,
  delegatableUnitPaths,
  fanoutShapeText,
} from "../core/agent/reflection-payload";
import { createRunWorkingSet } from "../core/agent/working-set";
import { webSearch } from "../core/research/web-search";
import { isDiscoverySurfaceSource } from "../core/tools/ingest";
import { registerBrowseTools } from "../core/tools/browse";
import { Registry } from "../core/tools/registry";
import { appendSessionEvent, continuationTaskContext, sessionModeNotice } from "../core/sessions";
import type { EngineEvent } from "../core/events";
import { tokenize } from "../core/memory/capsule";
import { tokenizeResearchQuery } from "../core/research/hologram";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const RUN_BOUND_MS = 60_000;

async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not terminate within ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function tempRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-research-depth-${tag}-`));
}

function cleanup(root: string): void {
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) return;
  if (!path.basename(resolved).startsWith("clasp-research-depth-")) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

/** The recorded SERP's own URLs (`run_mukzppg6_9pfm66` evidence E29/E30). */
const RECORDED_INDEX = "https://www.awwwards.com/websites/developer/";
const RECORDED_CASE = "https://www.awwwards.com/sites/portfolio-creative-developer";
const RECORDED_LISTICLE = "https://reallygooddesigns.com/interactive-portfolio-examples/";

/** A gallery index as browse_page sees it: many external live sites, almost no prose. */
function galleryIndexLinks(count = 10): Array<{ href: string; label: string; sameOrigin: boolean }> {
  const links = [
    { href: RECORDED_INDEX, label: "Developer", sameOrigin: true },
    { href: "https://www.awwwards.com/websites/portfolio/", label: "Portfolio", sameOrigin: true },
  ];
  for (let i = 0; i < count; i += 1) {
    links.push({
      href: `https://candidate-${i}.example/`,
      label: `Studio ${i}`,
      sameOrigin: false,
    });
  }
  return links;
}

export async function runResearchDepthCheck(check: CheckFn): Promise<void> {
  // ---- 1. AN INDEX IS A DISCOVERY SURFACE ------------------------------------
  const indexClassification = classifyResearchSource({
    url: RECORDED_INDEX,
    title: "Developer - Awwwards",
    text: "Developer on Awwwards, the awards that recognize the best web designers.",
    links: galleryIndexLinks(),
  });
  check(
    "the recorded gallery index classifies as a listing with its candidates extracted",
    indexClassification.kind === "listing" &&
      indexClassification.candidates.length >= 8 &&
      indexClassification.candidates.every(
        (candidate) => !/awwwards\.com/i.test(candidate.url) && !/github|twitter|x\.com/i.test(candidate.url),
      ),
    `${indexClassification.kind}: ${indexClassification.reason} · ${indexClassification.candidates.length} candidate(s)`,
  );

  const caseClassification = classifyResearchSource({
    url: RECORDED_CASE,
    title: "Portfolio creative developer - Awwwards Nominee",
    text: "Creative developer portfolio to showcase my projects, passion and skills. ".repeat(40),
    links: [],
  });
  check(
    "a gallery's single-site case page is a reference, not a listing",
    caseClassification.kind === "reference",
    `${caseClassification.kind}: ${caseClassification.reason}`,
  );

  const docsClassification = classifyResearchSource({
    url: "https://developer.mozilla.org/en-US/docs/Web/CSS/grid",
    title: "CSS grid layout - MDN",
    text: "CSS Grid Layout excels at dividing a page into major regions. ".repeat(60),
    links: [
      { href: "https://developer.mozilla.org/en-US/docs/Web/CSS/grid-template-columns", label: "grid-template-columns", sameOrigin: true },
      { href: "https://developer.mozilla.org/en-US/docs/Web/CSS/gap", label: "gap", sameOrigin: true },
      { href: "https://developer.mozilla.org/en-US/docs/Web/CSS/Grids", label: "Grids", sameOrigin: true },
    ],
  });
  check(
    "a documentation page is not mistaken for a listing",
    docsClassification.kind === "reference",
    `${docsClassification.kind}: ${docsClassification.reason}`,
  );

  const roundUp = classifyResearchSource({
    url: RECORDED_LISTICLE,
    title: "18 Interactive Portfolio Examples That Engage On Another Level",
    text: "A short paragraph about each site. ".repeat(20),
    links: [1, 2, 3, 4, 5, 6].map((n) => ({
      href: `https://portfolio-${n}.example/`,
      label: `Portfolio ${n}`,
      sameOrigin: false,
    })),
  });
  check(
    "a round-up article over external sites is a listing",
    roundUp.kind === "listing" && roundUp.candidates.length === 6,
    `${roundUp.kind}: ${roundUp.reason}`,
  );

  const hitKinds = {
    index: classifySearchHit({ url: RECORDED_INDEX, title: "Developer - Awwwards" }).kind,
    case: classifySearchHit({ url: RECORDED_CASE, title: "Portfolio creative developer - Awwwards Nominee" }).kind,
    roundUp: classifySearchHit({
      url: RECORDED_LISTICLE,
      title: "18 Interactive Portfolio Examples That Engage On Another Level",
    }).kind,
  };
  check(
    "the recorded SERP hits are labelled by surface without fetching them",
    hitKinds.index === "listing" && hitKinds.case === "reference" && hitKinds.roundUp === "listing",
    JSON.stringify(hitKinds),
  );

  const notice = discoverySurfaceNotice({
    url: RECORDED_INDEX,
    classification: indexClassification,
  });
  check(
    "the discovery notice hands over candidates and the per-candidate depth bar",
    notice.includes("## DISCOVERY SURFACE") &&
      notice.includes("NOT EVIDENCE") &&
      notice.includes("candidate-0.example") &&
      /type scale/i.test(notice) &&
      /palette/i.test(notice) &&
      /verbatim quote/i.test(notice) &&
      /motion/i.test(notice),
    notice.split("\n").slice(0, 2).join(" | "),
  );

  // ---- 2. browse_page ANNOUNCES IT IN THE TOOL RESULT -----------------------
  const browseRoot = tempRoot("browse");
  try {
    const registry = new Registry();
    registerBrowseTools(registry, {});
    const browsed = await within(
      registry.dispatch(
        "browse_page",
        { url: RECORDED_INDEX, question: "design references for a portfolio" },
        {
          root: browseRoot,
          runId: "run_research_depth_browse",
          approval: async () => "allow",
          checkpoints: undefined as never,
          browsePage: async () => ({
            url: RECORDED_INDEX,
            finalUrl: RECORDED_INDEX,
            title: "Developer - Awwwards",
            outline: "Developer",
            tags: "div > a",
            text: "Developer on Awwwards, the awards that recognize the best web designers.",
            actions: galleryIndexLinks(),
            shots: [],
          }),
        } as never,
      ),
      RUN_BOUND_MS,
      "browse_page dispatch",
    );
    const data = (browsed.data || {}) as {
      researchSource?: { kind?: string };
      discoveryCandidates?: string[];
    };
    check(
      "browse_page marks a listing, lists its candidates and serves the depth bar",
      browsed.ok === true &&
        data.researchSource?.kind === "listing" &&
        (data.discoveryCandidates || []).length >= 8 &&
        String(browsed.output).includes("## DISCOVERY SURFACE"),
      `${data.researchSource?.kind} · ${(data.discoveryCandidates || []).length} candidate(s)`,
    );
  } finally {
    cleanup(browseRoot);
  }

  // ---- 3. web_search LABELS HITS AND MINES REAL CANDIDATES ------------------
  const galleryQuery = "awwwards site of the day creative developer portfolio reference";
  // Bing's RSS is a shape the parsers read deterministically, so this exercises the post-backend
  // tagging rather than a particular SERP's markup (the recorded run used DuckDuckGo HTML).
  const rssXml = `<rss><channel>
    <item><title>Developer - Awwwards</title><link>${RECORDED_INDEX}</link><description>Developer on Awwwards, the awards that recognize the best web designers.</description></item>
    <item><title>Portfolio creative developer - Awwwards Nominee</title><link>${RECORDED_CASE}</link><description>Creative developer portfolio to showcase my projects and skills.</description></item>
  </channel></rss>`;
  const galleryHtml = `<html><body>
    <a href="https://studio-one.example/">Studio One</a>
    <a href="https://studio-two.example/">Studio Two</a>
    <a href="https://www.instagram.com/awwwards/">Instagram</a>
    <a href="/websites/sites_of_the_day/">Sites of the day</a>
  </body></html>`;
  const searched = await within(
    webSearch(galleryQuery, {
      maxResults: 8,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input);
        let body = "<html><body>no results</body></html>";
        if (/awwwards\.com/i.test(url)) body = galleryHtml;
        else if (/format=rss/i.test(url)) body = rssXml;
        return {
          ok: true,
          status: 200,
          text: async () => body,
          headers: new Map(),
        } as unknown as Response;
      }) as unknown as typeof fetch,
    }),
    RUN_BOUND_MS,
    "webSearch",
  );
  const firstCandidates = searched.hits.filter((hit) => /open this candidate/i.test(hit.title));
  const listingHits = searched.hits.filter((hit) => hit.sourceKind === "listing");
  check(
    "a look-ask search returns real candidate sites mined from the measured galleries",
    firstCandidates.length >= 2 &&
      firstCandidates.every((hit) => hit.sourceKind === "reference") &&
      /studio-one\.example/.test(firstCandidates.map((h) => h.url).join(" ")),
    searched.hits.map((hit) => `${hit.sourceKind}:${hit.url}`).join(" | ").slice(0, 400),
  );
  check(
    "candidate sites come before the index that listed them",
    searched.hits.length > 1 &&
      searched.hits.findIndex((hit) => /open this candidate/i.test(hit.title)) === 0,
    searched.hits.map((hit) => hit.url).join(" | ").slice(0, 300),
  );
  check(
    "the recorded Awwwards index is tagged as a listing hit",
    listingHits.some((hit) => /awwwards\.com\/websites\//.test(hit.url)),
    listingHits.map((hit) => hit.url).join(", ") || "none tagged",
  );

  // ---- 4. THE FINISH GATE REFUSES INDEX-ONLY RESEARCH ----------------------
  const listingOnly: DeliveryEvidence = {
    taskText: "Research impressive portfolio designs and redesign this site in that language.",
    baselineReads: [],
    uiWrites: [],
    reviewedAfterWrite: false,
    expectationsServed: false,
    standardServed: false,
    openUiAsk: true,
    researchStance: "eager",
    taskResearchNeed: "required",
  };
  noteExternalResearch(listingOnly, "browse_page");
  noteResearchSource(listingOnly, {
    url: RECORDED_INDEX,
    kind: "listing",
    candidates: ["https://studio-one.example/", "https://studio-two.example/"],
  });
  const refused = assessResearchHonestyGate(listingOnly, "researched references", "done");
  check(
    "a run whose only external read is an index is refused, naming the candidates to open",
    refused.ok === false &&
      /DISCOVERY SURFACE/i.test(refused.message || "") &&
      /studio-one\.example/.test(refused.message || "") &&
      /type scale/i.test(refused.message || ""),
    String(refused.message || "").slice(0, 280),
  );

  const withReference: DeliveryEvidence = { ...listingOnly };
  noteResearchSource(withReference, { url: "https://studio-one.example/", kind: "reference" });
  const allowed = assessResearchHonestyGate(withReference, "researched references", "done");
  check(
    "opening one candidate site clears the index-only refusal",
    allowed.ok === true,
    String(allowed.message || "ok").slice(0, 200),
  );

  // ---- 5. THE RESEARCH BRAINS ARE SERVED (no longer orphaned) ---------------
  const designAsk = "redesign this portfolio site with awwwards-level interaction and brutalist typography";
  const designBlock = renderResearchBlock("eager", { task: designAsk, effort: "standard" });
  check(
    "the design research brain reaches the served context",
    designBlock.includes("Frontend / app-design research brain") &&
      /open the best 2–4/i.test(designBlock) &&
      /a text-only read of a page is not evidence of its design/i.test(designBlock),
    designBlock.slice(designBlock.indexOf("### Frontend"), designBlock.indexOf("### Frontend") + 220),
  );
  check(
    "the served research block states the index-is-not-evidence rule",
    /DISCOVERY SURFACE/i.test(designBlock) && /not evidence about any of them/i.test(designBlock),
    designBlock.split("\n").find((line) => /DISCOVERY SURFACE/.test(line)) || "(missing)",
  );
  check(
    "a plain answer ask is not served a design research plan",
    !renderResearchBlock("auto", { task: "Explain how the config loader resolves paths." }).includes(
      "Frontend / app-design research brain",
    ),
    buildDesignResearchPlan("Explain how the config loader resolves paths.").active ? "plan unexpectedly active" : "inactive",
  );

  // ---- 6. AN INGEST OF A LISTING IS NOT PLANNED AS A DOCS TREE --------------
  check(
    "a listing URL is not treated as a documentation root by ingest",
    isDiscoverySurfaceSource({
      url: RECORDED_INDEX,
      title: "Developer - Awwwards",
      text: "Developer on Awwwards, the awards that recognize the best web designers.",
      links: galleryIndexLinks().map((link) => link.href),
    }) === true &&
      isDiscoverySurfaceSource({
        url: "https://docs.example.com/guide/getting-started",
        title: "Getting started",
        text: "Install the package and configure the client. ".repeat(80),
        links: [
          "https://docs.example.com/guide/install",
          "https://docs.example.com/guide/config",
          "https://docs.example.com/api/reference",
        ],
      }) === false,
    "listing=true, docs=false expected",
  );

  // ---- 7. CONTINUATION RECALL IS OFFERED ONLY WITH A REAL RECALLABLE RUN ----
  const recallRoot = tempRoot("recall");
  try {
    const fresh = sessionModeNotice(recallRoot, "a brand new ask", { hostMode: "new" });
    check(
      "a fresh session states that no earlier run was carried in",
      fresh.mode === "new" && fresh.text === "",
      `${fresh.mode} / text=${JSON.stringify(fresh.text.slice(0, 60))}`,
    );
    appendSessionEvent(recallRoot, "run_recall_prior", {
      type: "run",
      timestamp: Date.now() - 60_000,
      data: { task: "Research the site and redesign it as a brutalist portfolio." },
    } as unknown as EngineEvent);
    appendSessionEvent(recallRoot, "run_recall_prior", {
      type: "result",
      timestamp: Date.now() - 30_000,
      data: {
        stopReason: "incomplete",
        summary: "Resumable checkpoint: research grounding is complete.",
        taskAudit: { status: "unverified", rationale: "run ended incomplete before a clean completion audit" },
      },
    } as unknown as EngineEvent);
    const continued = sessionModeNotice(recallRoot, "it still looks wrong", {
      hostMode: "continue",
      hostPriorRunId: "run_recall_prior",
    });
    check(
      "a continuation names the run it carries and its audit status",
      continued.mode === "continue" &&
        /## SESSION MODE/.test(continued.text) &&
        continued.text.includes("run_recall_prior") &&
        /audit: unverified/.test(continued.text),
      continued.text.split("\n").slice(0, 3).join(" | "),
    );
    const chain = continuationTaskContext(recallRoot, "it still looks wrong");
    check(
      "an unverified prior run is a pointer, never trusted state",
      !!chain &&
        chain.priorTasks.length === 1 &&
        chain.priorTasks[0].auditStatus === "unverified" &&
        chain.verifiedState === undefined,
      JSON.stringify({ prior: chain?.priorTasks, verified: chain?.verifiedState }),
    );
    appendSessionEvent(recallRoot, "run_recall_verified", {
      type: "run",
      timestamp: Date.now() - 5_000,
      data: { task: "Research the site and redesign it as a brutalist portfolio." },
    } as unknown as EngineEvent);
    appendSessionEvent(recallRoot, "run_recall_verified", {
      type: "result",
      timestamp: Date.now() - 1_000,
      data: {
        stopReason: "finished",
        summary: "Delivered the redesign and verified it in the browser.",
        taskAudit: {
          status: "verified",
          rationale: "audited against the user ask",
          evidence: [
            { ok: true, tool: "verify_ui", detail: "rendered hero at 1440px" },
          ],
        },
      },
    } as unknown as EngineEvent);
    const sealed = continuationTaskContext(recallRoot, "it still looks wrong");
    check(
      "a verified prior run becomes trusted prior state with its evidence",
      sealed?.verifiedState?.runId === "run_recall_verified" &&
        (sealed?.verifiedState?.evidence || []).some((item) => /rendered hero/.test(item)),
      JSON.stringify(sealed?.verifiedState),
    );
  } finally {
    cleanup(recallRoot);
  }

  // ---- 8. THE RECALL TOGGLE IS WIRED END TO END ----------------------------
  // The engine honours `allowHistoryImport`; these two lines are what let a UI run ask for it.
  // Before them the desktop UI never sent the flag, so continuation blocks were unreachable from
  // the app even though the engine could serve them.
  const rendererRoot = path.resolve(__dirname, "../../src/renderer");
  const screensSrc = fs.readFileSync(path.join(rendererRoot, "screens.js"), "utf8");
  const appSrc = fs.readFileSync(path.join(rendererRoot, "app.js"), "utf8");
  check(
    "the RUN screen carries a RECALL toggle defaulted from the host session mode",
    /id: "runRecallPrior"/.test(screensSrc) &&
      /applyRecallState\(state\)/.test(screensSrc) &&
      /state\?\.sessionMode === "continue"/.test(screensSrc) &&
      /hydratedFromSession === true/.test(screensSrc),
    "runRecallPrior + applyRecallState + continue/hydrated defaults",
  );
  check(
    "a UI run forwards allowHistoryImport to the engine",
    /allowHistoryImport: !!recallInput\.checked/.test(screensSrc) &&
      /allowHistoryImport: opts\.allowHistoryImport === true/.test(appSrc),
    "screens.js start opts + app.js runTask payload",
  );

  // ---- 9. RECALL AND INGEST WORK IN ANY SCRIPT ------------------------------
  // The owner's bar: ingest and recall must hold "no matter the source, theme or domain". A
  // non-Latin source used to tokenize to nothing, which silently removed it from dedup and serving.
  const asciiTokens = tokenize("The BOLOGNESE recipe works");
  check(
    "the ASCII token path is unchanged",
    asciiTokens.includes("bolognese") &&
      asciiTokens.includes("recipe") &&
      !asciiTokens.includes("the"),
    JSON.stringify(asciiTokens),
  );
  check(
    "non-Latin sources produce real tokens instead of none",
    tokenize("Rød grød med fløde").includes("grød") &&
      tokenize("北欧 设计 系统").includes("设计") &&
      tokenize("Σχεδίαση συστήματος").includes("συστήματος"),
    JSON.stringify([
      tokenize("Rød grød med fløde"),
      tokenize("北欧 设计 系统"),
      tokenize("Σχεδίαση συστήματος"),
    ]),
  );
  check(
    "the research store can rank a non-Latin query",
    tokenizeResearchQuery("Σχεδίαση συστήματος").includes("συστήματος") &&
      tokenizeResearchQuery("北欧设计系统").length >= 1 &&
      tokenizeResearchQuery("awwwards brutalist portfolio").includes("awwwards"),
    JSON.stringify([
      tokenizeResearchQuery("Σχεδίαση συστήματος"),
      tokenizeResearchQuery("北欧设计系统"),
      tokenizeResearchQuery("awwwards brutalist portfolio"),
    ]),
  );

  // ---- 10. THE DESIGN BRAIN ACTIVATES FOR A REAL LONG BRIEF -----------------
  // MEASURED (`run_mul2q5db_lahoba`): the served research block carried NO design-brain section for
  // the owner's 9.4KB redesign brief, because the clone-from-attachment guard searched the whole
  // document for a clone verb AND a source noun — "…trying to reproduce desktop cursor behaviour" +
  // "left-column-text / right-column-image layout" satisfied both. The bar never reached the run.
  const recordedBrief = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../latest result semi failed run/.clasp/runs/run_mul2q5db_lahoba/input/original.txt",
    ),
    "utf8",
  );
  check(
    "a real long design brief activates the design research brain",
    needsFrontendDesignResearch(recordedBrief, { attachmentCount: 0 }) === true &&
      buildDesignResearchPlan(recordedBrief).active === true &&
      formatDesignResearchPlanForPrompt(buildDesignResearchPlan(recordedBrief)).includes(
        "open the best 2–4",
      ),
    `active=${buildDesignResearchPlan(recordedBrief).active} categories=${JSON.stringify(buildDesignResearchPlan(recordedBrief).categories)}`,
  );
  check(
    "cluster words elsewhere in a brief do not switch the design brain off",
    cloneFromProvidedSource(recordedBrief) === false &&
      cloneFromProvidedSource("recreate this screenshot as a landing page") === true &&
      cloneFromProvidedSource("clone the attached design") === true &&
      needsFrontendDesignResearch("recreate this screenshot as a landing page", { attachmentCount: 1 }) ===
        false,
    JSON.stringify({
      brief: cloneFromProvidedSource(recordedBrief),
      screenshot: cloneFromProvidedSource("recreate this screenshot as a landing page"),
    }),
  );

  // ---- 11. ONLY READABLE UNITS BECOME PACKAGES ------------------------------
  // MEASURED (`run_mul2q5db_lahoba`): search QUERIES were partitioned into packages whose bar is one
  // quoted result per unit, so children researched the open web instead of reading units — 11
  // packages, 1.44M child tokens, zero verified results.
  const recordedQuery =
    "best portfolio websites 2025 one continuous scroll-driven 3D system case study breakdown";
  const mixedUnits = [
    "src",
    "src/lib/site-content.ts",
    "https://nordfix.dk",
    recordedQuery,
    "Awwwards site of the year portfolio 2025 interactive WebGL studios",
  ];
  const kept = delegatableUnitPaths(mixedUnits);
  check(
    "search queries are not delegatable units, paths and URLs are",
    kept.includes("src") &&
      kept.includes("src/lib/site-content.ts") &&
      kept.includes("https://nordfix.dk") &&
      !kept.some((unit) => /\s/.test(unit)) &&
      kept.length === 3,
    JSON.stringify(kept),
  );
  const workingSet = createRunWorkingSet({ runId: "run_unit_filter" });
  for (const unit of mixedUnits) {
    workingSet.inspected.push({ path: unit, ranges: [], sha256: "" });
  }
  const shape = fanoutShapeText({
    trigger: `${FANOUT_TRIGGER_PREFIX}5 independent inspected units without a state-changing action`,
    workingSet,
    taskText: "",
    contractText: "",
    evidence: "",
    delegationAvailable: true,
    maxPackages: 5,
    buildPackages: (units, target) =>
      units.map((unit) => ({ goal: `Analyze ${unit} for ${target}`, role: "analyze" as const, scope: [unit] })),
  });
  check(
    "the fan-out packet advertises only readable units",
    shape.includes("src/lib/site-content.ts") &&
      !shape.includes("scroll-driven") &&
      /units held in this context: 3/.test(shape),
    shape.split("\n").slice(0, 4).join(" | ").slice(0, 240),
  );

  // ── 5c. RESEARCH ECONOMICS (D4) ───────────────────────────────────────────────────────────────
  //
  // Two halves. (1) The first-write gate must open after ONE grounding act, because every existing
  // flag records grounding that SUCCEEDED and an empty store cannot succeed. (2) The research arc
  // budget must be a function of the deliverable kind rather than a constant with a comment
  // claiming it is one.
  const { noteTaskGrounding, openUiResearchArcBudget, requiresOpenUiGrounding, OPEN_UI_GROUNDING_REQUIRED_MESSAGE } =
    await import("../core/agent/delivery-gate");

  /** The minimum DeliveryEvidence the grounding helpers read. */
  const groundingEvidence = (over: Record<string, unknown> = {}) => ({
    baselineReads: [],
    uiWrites: [],
    reviewedAfterWrite: false,
    expectationsServed: false,
    standardServed: false,
    ...over,
  });

  const emptyStore = groundingEvidence() as never as Parameters<typeof noteTaskGrounding>[0];
  noteTaskGrounding(emptyStore, "memory_read", { memoryHits: 0 });  check(
    "(5c) an EMPTY memory_read is a completed grounding act, without claiming it was a successful one",
    // This is the defect: the store was asked and had nothing, which is an answer. Before this the
    // attempt marked nothing at all, so the first write stayed refused for a reason the run could
    // not cure in the memory lane.
    emptyStore.groundingArcCompleted === true &&
      emptyStore.taskGroundingDone !== true &&
      emptyStore.capsuleGroundingDone !== true,
    JSON.stringify({
      arc: emptyStore.groundingArcCompleted,
      grounded: emptyStore.taskGroundingDone,
      capsule: emptyStore.capsuleGroundingDone,
    }),
  );

  const withHits = groundingEvidence() as never as Parameters<typeof noteTaskGrounding>[0];
  noteTaskGrounding(withHits, "memory_read", { memoryHits: 3 });
  const noGrounding = groundingEvidence() as never as Parameters<typeof noteTaskGrounding>[0];
  check(
    "(5c) a HIT still grounds, and a run that never grounded at all is still not grounded",
    // The gate must keep refusing the write it exists for: zero grounding acts means zero progress.
    withHits.groundingArcCompleted === true &&
      withHits.taskGroundingDone === true &&
      withHits.capsuleGroundingDone === true &&
      noGrounding.groundingArcCompleted !== true &&
      noGrounding.taskGroundingDone !== true &&
      // The refusal the gate emits still states its own bar, so the change is consistent with the
      // message the model is given rather than a hidden relaxation.
      /One grounding act is enough/.test(OPEN_UI_GROUNDING_REQUIRED_MESSAGE),
    JSON.stringify({ hits: { arc: withHits.groundingArcCompleted, grounded: withHits.taskGroundingDone }, none: noGrounding }),
  );
  check(
    "(5c) research requirement still applies to a fresh-build UI ask — the gate itself is unchanged",
    requiresOpenUiGrounding(groundingEvidence({ openUiAsk: true, freshBuildAsk: true }) as never) === true &&
      // …and still stands down where it always did.
      requiresOpenUiGrounding(groundingEvidence({ openUiAsk: true, taskResearchNeed: "not_needed" }) as never) === false &&
      requiresOpenUiGrounding(groundingEvidence({ openUiAsk: false }) as never) === false,
    JSON.stringify({
      fresh: requiresOpenUiGrounding(groundingEvidence({ openUiAsk: true, freshBuildAsk: true }) as never),
      notNeeded: requiresOpenUiGrounding(groundingEvidence({ openUiAsk: true, taskResearchNeed: "not_needed" }) as never),
    }),
  );

  // The budget as a function of the deliverable kind, in BOTH directions.
  const budgetOf = (over: Record<string, unknown>) =>
    openUiResearchArcBudget(groundingEvidence(over) as never);
  check(
    "(5c) the arc budget follows the deliverable kind instead of being a constant",
    // Most: the user asked for depth, or the run decided primary sources are needed, or a paired
    // render has to be proven.
    budgetOf({ taskResearchNeed: "required" }) === 3 &&
      budgetOf({ researchStance: "deep" }) === 3 &&
      budgetOf({ visualComparisonRequired: true }) === 3 &&
      // Fewest: a small revision of a page that already exists — the technique map is partly on
      // disk, and the second arc was thrash.
      budgetOf({ revisionAsk: true, freshBuildAsk: false }) === 1 &&
      // The ordinary single-surface build keeps its two arcs.
      budgetOf({ freshBuildAsk: true }) === 2 &&
      // The dead branch is gone: `eager` used to return the same 2 as the fallthrough, so the
      // budget never actually varied with the stance.
      budgetOf({ researchStance: "eager" }) === 2 &&
      budgetOf({ researchStance: "auto" }) === 2,
    JSON.stringify({
      required: budgetOf({ taskResearchNeed: "required" }),
      deep: budgetOf({ researchStance: "deep" }),
      paired: budgetOf({ visualComparisonRequired: true }),
      revision: budgetOf({ revisionAsk: true, freshBuildAsk: false }),
      fresh: budgetOf({ freshBuildAsk: true }),
      eager: budgetOf({ researchStance: "eager" }),
    }),
  );

  /**
   * THE BREADTH THE RUN WAS SHOWN, added to the depth the deliverable needs.
   *
   * MEASURED (owner's run `run_mus2zgiw_kjzeyo`, the NORDFIX redesign): a gallery named the candidate
   * sites, and the search lane was refused from the third arc on — so the run could not open the
   * candidates it had just been told about, let alone compare them. The owner's ask, verbatim:
   * "we dont limit ourselfs to only a few pages if they dont yield any good results".
   */
  const shown = (urls: string[], opened: string[] = []) =>
    budgetOf({
      freshBuildAsk: true,
      discoveryCandidates: urls,
      researchSources: opened.map((url) => ({
        url,
        kind: "reference" as const,
        domain: url,
      })),
    });
  const gallery = [
    "https://art.yale.edu/",
    "https://flowfest.co.uk/",
    "https://brutalweb.com/",
    "https://recent.design/",
  ];
  check(
    "(5c-b) the arc budget adds the candidates the run was shown and has not opened",
    // Four candidate sites named, none opened → 2 (fresh build) + 4 = 6.
    shown(gallery) === 6 &&
      // One already opened → 2 + 3.
      shown(gallery, ["https://art.yale.edu/"]) === 5 &&
      // Every shown candidate opened → the depth budget alone, unchanged.
      shown(gallery, gallery) === 2 &&
      // No discovery at all → the depth budget alone, exactly as before this change.
      budgetOf({ freshBuildAsk: true }) === 2,
    JSON.stringify({
      none: shown(gallery),
      oneOpened: shown(gallery, ["https://art.yale.edu/"]),
      allOpened: shown(gallery, gallery),
      undiscovered: budgetOf({ freshBuildAsk: true }),
    }),
  );
  check(
    "(5c-b) the breadth term is bounded by the candidate pool, and dedupes by registrable domain",
    // A subpage of an already-opened site is not a new candidate.
    shown(["https://art.yale.edu/about", "https://flowfest.co.uk/"]) === 4 &&
      // Repeated hosts collapse to one.
      shown(["https://a.com/", "https://a.com/x", "https://a.com/y"]) === 3 &&
      // The term is bounded, so a listing that names a hundred sites cannot open an unbounded loop.
      shown(Array.from({ length: 40 }, (_v, i) => `https://site-${i}.example/`)) === 10,
    JSON.stringify({
      subpage: shown(["https://art.yale.edu/about", "https://flowfest.co.uk/"]),
      repeats: shown(["https://a.com/", "https://a.com/x", "https://a.com/y"]),
      wide: shown(Array.from({ length: 40 }, (_v, i) => `https://site-${i}.example/`)),
    }),
  );
}

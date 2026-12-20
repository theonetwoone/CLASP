// Offline coverage for invitations, explicit policy limits, candidate visits and traceable design
// decisions.

import { renderResearchBlock } from "../core/context/research";
import {
  effectiveResearchStance,
  isUnlimitedResearchInvitation,
  researchBreadthFloor,
  type ResearchBreadthInput,
} from "../core/research/research-intent";
import {
  buildDesignResearchPlan,
  formatDesignResearchPlanForPrompt,
} from "../core/research/design-research-brain";
import { assessResearchBreadthGate } from "../core/agent/research-breadth";
import {
  assessDesignDirectionGate,
  renderDesignDirectionBlock,
} from "../core/agent/design-direction";
import type { DeliveryEvidence } from "../core/agent/delivery-gate";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** Synthetic invitation covering informal spelling and unrestricted research. */
const SURVEY_ASK =
  "Could you create an original new seperate site for a different exhibition? You are welcome to research as much as necessary before starting.";

/** Four independent candidate domains for the simulated survey. */
const SHOWN_SITES = [
  "https://beamroom.com/",
  "https://makingsoftware.com/",
  "https://premotio.com/",
  "https://francoisbach.com/",
];

function evidence(over: Partial<DeliveryEvidence> = {}): DeliveryEvidence {
  return {
    baselineReads: [],
    uiWrites: [],
    reviewedAfterWrite: false,
    expectationsServed: false,
    standardServed: false,
    ...over,
  };
}

type DesignSource = NonNullable<DeliveryEvidence["designLanguage"]>["sources"][number];

function designSource(domain: string, cls: DesignSource["class"] = "secondary"): DesignSource {
  return {
    url: `https://${domain}/`,
    domain,
    class: cls,
    fonts: ["Suisse Intl"],
    sizes: ["clamp(3rem, 8vw, 7rem)"],
    colors: ["#f4efe6"],
    layout: ["12-col grid"],
    motion: ["scroll-linked fade"],
    interaction: ["index hover"],
    effects: ["grain"],
    techniques: [],
    basis: "page-css",
  };
}

function designRecord(domains: string[]): NonNullable<DeliveryEvidence["designLanguage"]> {
  return {
    sources: domains.map((domain) => designSource(domain)),
    commitments: { fonts: ["Suisse Intl"], colors: ["#f4efe6"], motion: [], layout: [], effects: [] },
  };
}

function withEnv<T>(name: string, value: string, fn: () => T): T {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

export async function runResearchBreadthCheck(check: CheckFn): Promise<void> {
  // ---- 1. INVITATION DETECTION -------------------------------------------------
  const positives: Array<[string, string]> = [
    ["the survey prompt", SURVEY_ASK],
    ["do full research", "do full research on contemporary editorial layout systems"],
    ["please do some actual research", "please do some actual research before choosing a direction"],
    ["feel free to browse as much as you need", "please feel free to browse as much as you need before choosing a direction"],
    ["research thoroughly", "research thoroughly before you pick a layout"],
    ["deep dive", "take a deep dive into contemporary editorial sites"],
    ["research as much as you need", "research as much as you need before deciding"],
    ["as much research as you like", "do as much research as you like"],
    ["don't limit yourself", "don't limit yourself — research as much as you want before choosing"],
    ["keep researching", "don't stop researching until you find the best candidate sites"],
  ];
  const negatives: Array<[string, string]> = [
    ["no need to research", "no need to research, just build the page"],
    ["don't browse the web", "don't browse the web, the brief is enough"],
    ["use only local files", "use only local files and the served memory"],
    ["research is not needed", "research is not needed for this one"],
    ["thin-only cap", "Use served memory if available; only perform external research if the context is too thin."],
    ["research only if needed", "research only if needed before building"],
    ["without research", "write the copy without research"],
    ["ordinary build ask", "make a clean pricing page for the product"],
  ];
  const missedPositives = positives.filter(([, task]) => !isUnlimitedResearchInvitation(task)).map(([label]) => label);
  const falsePositives = negatives.filter(([, task]) => isUnlimitedResearchInvitation(task)).map(([label]) => label);
  check(
    "invitation: the survey prompt and explicit deep-research wording are invitations",
    missedPositives.length === 0,
    missedPositives.length ? `missed: ${missedPositives.join(", ")}` : `${positives.length}/${positives.length} positives`,
  );
  check(
    "invitation: capped / thin-only / ordinary asks are NOT invitations",
    falsePositives.length === 0,
    falsePositives.length ? `false positives: ${falsePositives.join(", ")}` : `${negatives.length}/${negatives.length} negatives`,
  );

  // ---- 2. STANCE ESCALATION ----------------------------------------------------
  const escalated = effectiveResearchStance("auto", { task: SURVEY_ASK });
  const requiredStance = effectiveResearchStance("auto", {
    task: "make a new marketing site for a coffee roaster",
    taskResearchNeed: "required",
  });
  const untouchedAuto = effectiveResearchStance("auto", { task: "make a clean pricing page" });
  const staysOff = effectiveResearchStance("off", { task: SURVEY_ASK, taskResearchNeed: "required" });
  const staysDeep = effectiveResearchStance("deep", { task: SURVEY_ASK });
  const staysEager = effectiveResearchStance("eager", { task: "make a clean pricing page" });
  check(
    "stance: auto becomes eager when the ask invites research or the contract requires it",
    escalated === "eager" && requiredStance === "eager" && untouchedAuto === "auto",
    JSON.stringify({ invitation: escalated, required: requiredStance, plain: untouchedAuto }),
  );
  check(
    "stance: off stays off, deep stays deep, eager stays eager",
    staysOff === "off" && staysDeep === "deep" && staysEager === "eager",
    JSON.stringify({ off: staysOff, deep: staysDeep, eager: staysEager }),
  );

  // ---- 3. BREADTH FLOOR --------------------------------------------------------
  const floorOf = (input: Partial<ResearchBreadthInput> & { task: string }): number =>
    researchBreadthFloor({ openUi: true, ...input });
  const invitedFloor = floorOf({ task: SURVEY_ASK });
  const requiredFloor = floorOf({ task: "make a new marketing site for a coffee roaster", taskResearchNeed: "required" });
  const nonDesignFloor = researchBreadthFloor({ task: SURVEY_ASK, openUi: false });
  const ordinaryFloor = floorOf({ task: "make a clean pricing page for the product" });
  const cappedFloor = floorOf({ task: "no need to research, just build the page" });
  const notNeededFloor = floorOf({ task: SURVEY_ASK, taskResearchNeed: "not_needed" });
  check(
    "floor: 3 for an invited open-UI ask, 2 for a contract-required one, 0 otherwise",
    invitedFloor === 3 &&
      requiredFloor === 2 &&
      nonDesignFloor === 0 &&
      ordinaryFloor === 0 &&
      cappedFloor === 0 &&
      notNeededFloor === 0,
    JSON.stringify({ invitedFloor, requiredFloor, nonDesignFloor, ordinaryFloor, cappedFloor, notNeededFloor }),
  );

  // ---- 4. SERVED CONTEXT: STANCE + RESEARCH BREADTH + NO CONTRADICTION ----------
  const invitedBlock = renderResearchBlock("auto", { task: SURVEY_ASK, taskResearchNeed: "unknown", taskVisualNeed:"explore" });
  check(
    "served context: an invited ask gets EAGER, not the run-bar AUTO",
    /Stance: EAGER/.test(invitedBlock) && !/Stance: AUTO/.test(invitedBlock),
    invitedBlock.split("\n").find((line) => /^Stance:/.test(line)) || "(no stance line)",
  );
  check(
    "served context: the invited ask gets a RESEARCH BREADTH floor of 3 with browse_page mode=both",
    invitedBlock.includes("## RESEARCH BREADTH") &&
      /Open at least 3 of the candidate sites/.test(invitedBlock) &&
      /browse_page mode=both/.test(invitedBlock) &&
      /One source is a starting point, not a survey/.test(invitedBlock) &&
      /one concrete relationship/.test(invitedBlock) &&
      /Do not start composing until 3 sources/.test(invitedBlock),
    invitedBlock.slice(invitedBlock.indexOf("## RESEARCH BREADTH"), invitedBlock.indexOf("## RESEARCH BREADTH") + 240),
  );
  check(
    "served context: the breadth mode drops the one-source contradiction",
    !/one source is enough/i.test(invitedBlock) &&
      !/Skip extra research when current evidence already supports the criterion/.test(invitedBlock) &&
      /breadth floor under ## RESEARCH BREADTH is the stopping rule/.test(invitedBlock),
    /one source is enough/i.test(invitedBlock)
      ? "contradiction still present"
      : "no one-source line; stopping rule replaced",
  );
  const requiredBlock = renderResearchBlock("auto", {
    taskVisualNeed:"explore",
    task: "make a new marketing site for a coffee roaster",
    taskResearchNeed: "required",
  });
  check(
    "served context: a contract-required look ask gets floor 2 and EAGER",
    /Stance: EAGER/.test(requiredBlock) &&
      requiredBlock.includes("## RESEARCH BREADTH") &&
      /Open at least 2 of the candidate sites/.test(requiredBlock),
    requiredBlock.split("\n").find((line) => /Open at least/.test(line)) || "(missing breadth line)",
  );
  const ordinaryBlock = renderResearchBlock("eager", {
    task: "redesign this portfolio site with awwwards-level interaction and a strong guided flow",
    taskVisualNeed:"explore",
  });
  check(
    "served context: an ordinary design ask keeps the existing one-source text (no breadth section)",
    ordinaryBlock.includes("one source is enough when it settles the claim") &&
      !ordinaryBlock.includes("## RESEARCH BREADTH") &&
      !/Open at least \d of the candidate sites/.test(ordinaryBlock),
    ordinaryBlock.split("\n").find((line) => /one source is enough/.test(line)) || "(missing legacy line)",
  );
  const plainBlock = renderResearchBlock("auto", { task: "Explain how the config loader resolves paths." });
  check(
    "served context: a plain answer ask keeps AUTO and gets no breadth section",
    /Stance: AUTO/.test(plainBlock) && !plainBlock.includes("## RESEARCH BREADTH"),
    plainBlock.split("\n").find((line) => /^Stance:/.test(line)) || "(no stance line)",
  );
  check(
    "served context: off stays empty even for an invited ask",
    renderResearchBlock("off", { task: SURVEY_ASK }) === "",
    JSON.stringify(renderResearchBlock("off", { task: SURVEY_ASK }).slice(0, 40)),
  );

  // ---- 5. DESIGN BRAIN LINE IS BREADTH-AWARE -----------------------------------
  const invitedPlan = buildDesignResearchPlan(SURVEY_ASK, {taskVisualNeed:"explore"});
  const awarePlan = formatDesignResearchPlanForPrompt(invitedPlan, { breadthAware: true, breadthFloor: 3 });
  const legacyPlan = formatDesignResearchPlanForPrompt(invitedPlan);
  check(
    "design brain: the breadth-aware plan does not say one source is enough",
    invitedPlan.active === true &&
      /Open at least 3 of the candidate sites/.test(awarePlan) &&
      !/one source is enough/i.test(awarePlan) &&
      /one source is enough when it settles the claim/.test(legacyPlan),
    `active=${invitedPlan.active} aware=${/Open at least 3/.test(awarePlan)} legacy=${/one source is enough/.test(legacyPlan)}`,
  );

  // ---- 6. FINISH GATE: RESEARCH BREADTH ----------------------------------------
  const denyBreadth = evidence({
    taskText: SURVEY_ASK,
    openUiAsk: true,
    taskResearchNeed: "unknown",
    discoveryCandidates: SHOWN_SITES,
    researchSources: [{ url: "https://beamroom.com/", kind: "reference" }],
  });
  const denied = assessResearchBreadthGate(denyBreadth);
  check(
    "breadth gate: 1 opened of 4 shown is refused, naming the unopened candidates",
    denied.ok === false &&
      denied.code === "research-breadth" &&
      /makingsoftware\.com/.test(denied.message || "") &&
      /premotio\.com/.test(denied.message || "") &&
      /francoisbach\.com/.test(denied.message || "") &&
      /browse_page mode=both/.test(denied.message || "") &&
      /one concrete relationship/i.test(denied.message || ""),
    String(denied.message || "").slice(0, 300),
  );

  const threeOpened = evidence({
    taskText: SURVEY_ASK,
    openUiAsk: true,
    taskResearchNeed: "unknown",
    discoveryCandidates: SHOWN_SITES,
    researchSources: [
      { url: "https://beamroom.com/", kind: "reference" },
      { url: "https://makingsoftware.com/", kind: "reference" },
      { url: "https://premotio.com/", kind: "reference", class: "secondary", domain: "premotio.com" },
    ],
  });
  const threeOpenedGate = assessResearchBreadthGate(threeOpened);
  check(
    "breadth gate: 3 opened sources satisfy the floor of 3",
    threeOpenedGate.ok === true,
    String(threeOpenedGate.message || "ok").slice(0, 160),
  );

  const nonDesign = evidence({
    taskText: "fix the null pointer in src/core/loader.ts",
    openUiAsk: false,
    discoveryCandidates: SHOWN_SITES,
    researchSources: [{ url: "https://beamroom.com/", kind: "reference" }],
  });
  check(
    "breadth gate: inert for non-design asks",
    assessResearchBreadthGate(nonDesign).ok === true,
    "non-design allowed",
  );
  check(
    "breadth gate: inert when the run's stance is off (the user forbade research)",
    assessResearchBreadthGate(evidence({ ...denyBreadth, researchStance: "off" })).ok === true,
    "stance off → inert",
  );

  const listingOnly = evidence({
    taskText: SURVEY_ASK,
    openUiAsk: true,
    discoveryCandidates: SHOWN_SITES,
    researchSources: [
      { url: "https://awwwards.com/websites/editorial/", kind: "listing", class: "aggregator", domain: "awwwards.com" },
      { url: "https://www.google.com/search?q=editorial+layout", kind: "reference", domain: "google.com" },
    ],
  });
  const listingGate = assessResearchBreadthGate(listingOnly);
  check(
    "breadth gate: a listing and a search-engine page are not opened sources",
    listingGate.ok === false && /opened 0 of the 4/.test(listingGate.message || ""),
    String(listingGate.message || "").slice(0, 220),
  );

  const tooFewShown = evidence({
    taskText: SURVEY_ASK,
    openUiAsk: true,
    discoveryCandidates: SHOWN_SITES.slice(0, 2),
    researchSources: [{ url: "https://beamroom.com/", kind: "reference" }],
  });
  check(
    "breadth gate: never demands more sites than the run was shown",
    assessResearchBreadthGate(tooFewShown).ok === true,
    "listed 2 < floor 3 → inert",
  );

  const boundedFirst = assessResearchBreadthGate({ ...denyBreadth, researchBreadthAttempts: 1 });
  const boundedSecond = assessResearchBreadthGate({ ...denyBreadth, researchBreadthAttempts: 2 });
  check(
    "breadth gate: bounded at 2 refusals",
    boundedFirst.ok === false && boundedSecond.ok === true,
    JSON.stringify({ attempt1: boundedFirst.ok, attempt2: boundedSecond.ok }),
  );
  check(
    "breadth gate: env revert CLASP_REVERT_RESEARCH_BREADTH=1 disables it",
    withEnv("CLASP_REVERT_RESEARCH_BREADTH", "1", () => assessResearchBreadthGate(denyBreadth).ok === true),
    "reverted allowed",
  );

  // ---- 7. DESIGN DIRECTION: BLOCK + FINISH GATE --------------------------------
  const directionBlock = renderDesignDirectionBlock();
  check(
    "direction block links source observations to decisions and checks the implementation without supplying a design",
    directionBlock.includes("## DESIGN DIRECTION") &&
      /CONCEPT/.test(directionBlock) && /TRANSFER/.test(directionBlock) &&
      /observed relationship/.test(directionBlock) && /source domain/.test(directionBlock) &&
      /run_notes/.test(directionBlock) && /mismatch/.test(directionBlock) &&
      !/beamroom|ticker|marquee|bento|two deliberate|offset index|dark stage/i.test(directionBlock),
    directionBlock.slice(0, 180),
  );
  check(
    "direction block asks for attribution and also allows rejecting a reference",
    /finish assessment must name the source domain/.test(directionBlock) &&
      /set aside/.test(directionBlock),
    directionBlock.split("\n").slice(-2).join(" | ").slice(0, 220),
  );

  const designEv = evidence({
    taskText: SURVEY_ASK,
    openUiAsk: true,
    designLanguage: designRecord(["beamroom.com", "premotio.com"]),
    researchSources: [
      { url: "https://beamroom.com/", kind: "reference", class: "secondary", domain: "beamroom.com" },
      { url: "https://premotio.com/", kind: "reference", class: "secondary", domain: "premotio.com" },
    ],
  });
  const directionDenied = assessDesignDirectionGate(
    designEv,
    "Built a light editorial atlas with warm paper, ink type and a specimen rail.",
    "Wrote carta.html and verified it in the browser.",
  );
  check(
    "direction gate: an assessment naming none of the opened sources is refused, naming them",
    directionDenied.ok === false &&
      directionDenied.code === "design-direction" &&
      /beamroom\.com/.test(directionDenied.message || "") &&
      /premotio\.com/.test(directionDenied.message || "") &&
      /which observation informed which decision/i.test(directionDenied.message || ""),
    String(directionDenied.message || "").slice(0, 280),
  );
  check(
    "direction gate: naming an opened source domain allows the finish",
    assessDesignDirectionGate(
      designEv,
      "Beamroom's split header grid became our left-margin index at 1440px; its palette was rejected.",
      "Wrote carta.html and verified it.",
    ).ok === true &&
      assessDesignDirectionGate(
        designEv,
        "The page adapts the offset index column seen during research.",
        "Transfer from BEAMROOM.COM and premotio.com documented in run_notes.",
      ).ok === true,
    "beamroom named (brand) / BEAMROOM.COM named (case-insensitive)",
  );
  check(
    "direction gate: inert without a design observation (no designLanguage sources)",
    assessDesignDirectionGate(
      evidence({ taskText: SURVEY_ASK, openUiAsk: true }),
      "Built a page.",
      "Delivered.",
    ).ok === true &&
      assessDesignDirectionGate(
        evidence({ taskText: SURVEY_ASK, openUiAsk: true, designLanguage: designRecord([]) }),
        "Built a page.",
        "Delivered.",
      ).ok === true,
    "no design sources → inert",
  );
  check(
    "direction gate: inert for a non-open-UI ask, and inert when only aggregator sources exist",
    assessDesignDirectionGate(
      evidence({ taskText: "fix the build", openUiAsk: false, designLanguage: designRecord(["beamroom.com"]) }),
      "Built a page.",
      "Delivered.",
    ).ok === true &&
      assessDesignDirectionGate(
        evidence({
          taskText: SURVEY_ASK,
          openUiAsk: true,
          designLanguage: {
            sources: [designSource("awwwards.com", "aggregator")],
            commitments: { fonts: [], colors: [], motion: [], layout: [], effects: [] },
          },
        }),
        "Built a page.",
        "Delivered.",
      ).ok === true,
    "non-open-UI + aggregator-only → inert",
  );
  check(
    "direction gate: inert when the run's stance is off",
    assessDesignDirectionGate(
      { ...designEv, researchStance: "off" },
      "Built a light editorial atlas.",
      "Delivered.",
    ).ok === true,
    "stance off → inert",
  );
  const directionBounded1 = assessDesignDirectionGate(
    { ...designEv, directionAttempts: 1 },
    "Built a light editorial atlas.",
    "Delivered.",
  );
  const directionBounded2 = assessDesignDirectionGate(
    { ...designEv, directionAttempts: 2 },
    "Built a light editorial atlas.",
    "Delivered.",
  );
  check(
    "direction gate: bounded at 2 refusals",
    directionBounded1.ok === false && directionBounded2.ok === true,
    JSON.stringify({ attempt1: directionBounded1.ok, attempt2: directionBounded2.ok }),
  );
  check(
    "direction gate: env revert CLASP_REVERT_DESIGN_DIRECTION=1 disables it",
    withEnv(
      "CLASP_REVERT_DESIGN_DIRECTION",
      "1",
      () => assessDesignDirectionGate(designEv, "Built a light editorial atlas.", "Delivered.").ok === true,
    ),
    "reverted allowed",
  );
}

/** Direct run (`node dist/scripts/checks-research-breadth.js`) — the same arms, exit 1 on failure. */
if (require.main === module) {
  const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
  runResearchBreadthCheck((name, ok, detail) => {
    results.push({ name, ok, detail });
  })
    .then(() => {
      let failed = 0;
      for (const result of results) {
        console.log(`${result.ok ? "  ok  " : "  FAIL"} ${result.name}${result.detail ? ` :: ${result.detail}` : ""}`);
        if (!result.ok) failed += 1;
      }
      console.log(`research-breadth: ${results.length - failed}/${results.length} passed`);
      if (failed) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}

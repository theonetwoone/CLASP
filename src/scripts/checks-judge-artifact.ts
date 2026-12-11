/**
 * D1 + D2 — THE CRAFT QUESTION, CALLABLE WHILE WORKING, WITH THE PIXELS THE RUN ALREADY HAS.
 *
 * WHY THIS EXISTS
 *
 * MEASURED (`run_mupvh8g8_7b4ep8`, ledger seq 757 of 766): the craft verdict fired ONCE, after 62
 * iterations and 8.04M tokens — after the budget was spent — and reported "No render evidence
 * supplied (no screenshots, video, or browser state) — the entire request is judged only on source
 * files" while `wide.png`/`narrow.png` had been written 22 seconds earlier and eight
 * `verify-vision/vision_*.jpg` files existed. The strongest quality signal in the system was both
 * unreachable while working and blind to pixels.
 *
 * WHAT THIS ASSERTS
 *
 *   (a) `judge_artifact` is REACHABLE through the `craft-review` capability and is NOT always
 *       served: it is absent from the default lease, absent from the wide lease, present in the
 *       `capability_open` menu by id, and on the live schema only after the lease is taken.
 *   (b) it never throws, and returns `{ok:false, error}` for bad input — both under the registry's
 *       own schema rejection and under a well-formed call with nothing to judge.
 *   (c) D2's honest pair: a fixture WITH screenshots present produces a verdict that does not report
 *       "no render evidence supplied" AND the pixels actually reached the judge; the same fixture
 *       WITHOUT them reports the absence.
 *   (d) D1's generic-vs-specific pair: a deliberately generic artifact returns non-empty `tells`; a
 *       specific one returns fewer, measured both through the tool and through the shipped scorers.
 *   (e) the tool result is read by NOTHING that can refuse a finish — asserted as a source contract
 *       over `finish.ts`, `delivery-gate.ts` and `loop.ts`.
 *
 * The revert switch is a MUTATION PROBE over the built copy, not an env flag:
 * `node prototype/judge-artifact-revert.cjs` patches `dist/`, requires this group to go RED, and
 * restores byte-for-byte.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { ChatMessage, ChatResult, Provider, ProviderCapabilities, StreamEvent, ToolSpec } from "../core/providers/types";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/**
 * THE GENERIC ARTIFACT. Every marker here is one the SHIPPED scorers already name — this fixture
 * invents no vocabulary of its own: Tailwind CDN + Inter + Lucide + GSAP is the "classic CDN
 * collage" `genericShowcaseScore` scores, and the `SYNAPSE // KERNEL` chrome with a version badge
 * and a telemetry/metrics readout is `fakeInstrumentTheaterScore`'s structural shape.
 */
const GENERIC_ARTIFACT = `<!doctype html>
<html><head><meta charset="utf-8"><title>SYNAPSE // KERNEL v2.4.0-pro</title>
<link rel="stylesheet" href="https://cdn.tailwindcss.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;700&display=swap" rel="stylesheet">
<script src="https://unpkg.com/lucide@latest"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.2/gsap.min.js"></script>
</head>
<body class="bg-[#030712] text-white" style="backdrop-filter: blur(12px)">
  <header class="glass-panel from-purple-500 to-indigo-600">
    <span data-lucide="cpu"></span> AUTONOMOUS FRONTEND // NEURAL RUNTIME
    <span class="badge">v2.4.0-PRO</span>
  </header>
  <section id="telemetry">
    <h2>TELEMETRY</h2>
    <div>latency <span id="lat">42</span>ms</div>
    <div>throughput <span id="thr">128</span> ops/s</div>
    <div>swarm nodes <span id="sw">16</span></div>
  </section>
  <canvas id="particles"></canvas>
  <footer>A-GRADE CRAFT · QUANTUM-SPATIAL CORE</footer>
</body></html>
`;

/**
 * THE SPECIFIC ARTIFACT. One real subject, real content, no CDN collage, no instrument theater:
 * the composition is a tide table for one named station with the numbers the page is actually
 * about. It reuses no framework, loads nothing externally, and asserts nothing it does not show.
 */
const SPECIFIC_ARTIFACT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Tide table — Whitby harbour, 2026-10-01</title>
<style>
  :root { --ink:#1b2732; --paper:#f3efe6; --rule:#c4b9a3; }
  body { margin:0; background:var(--paper); color:var(--ink); font-family:Georgia,serif; }
  table { border-collapse:collapse; width:min(46rem,92vw); margin:4rem auto; }
  th,td { border-bottom:1px solid var(--rule); padding:.55rem .7rem; text-align:left; }
  td.num { font-variant-numeric:tabular-nums; }
</style></head>
<body>
  <table>
    <caption>Whitby harbour — predicted heights, 1 October 2026 (GMT)</caption>
    <thead><tr><th>Time</th><th>Height (m)</th><th>State</th></tr></thead>
    <tbody>
      <tr><td>03:12</td><td class="num">5.41</td><td>high</td></tr>
      <tr><td>09:27</td><td class="num">0.83</td><td>low</td></tr>
      <tr><td>15:38</td><td class="num">5.62</td><td>high</td></tr>
      <tr><td>21:54</td><td class="num">0.71</td><td>low</td></tr>
    </tbody>
  </table>
  <p style="width:min(46rem,92vw);margin:0 auto 4rem">
    Heights are metres above chart datum. The 15:38 high water is the spring peak of this cycle.
  </p>
</body></html>
`;

/** 1×1 PNG — a real, readable image file, which is all "pixels were captured" requires. */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

const BLINDNESS = /\bno\s+(?:render|visual|pixel)\s+evidence\b|\bjudged?\s+only\s+on\s+source\s+files\b/i;

interface ScriptedCall {
  messages: ChatMessage[];
  attachments: number;
}

/**
 * A vision-capable provider that answers the judge and RECORDS how many image attachments it was
 * handed. The attachment count is the measurement that makes D2's proof about pixels rather than
 * about prose: the provider cannot report "no render evidence supplied" without contradicting its
 * own input, and this double checks that the input really carried them.
 */
function scriptedJudge(behavior: "honest" | "blind"): Provider & { calls: ScriptedCall[] } {
  const calls: ScriptedCall[] = [];
  const provider = {
    name: "scripted-judge",
    capabilities: (): ProviderCapabilities => ({
      streaming: false,
      nativeTools: true,
      vision: true,
      contextWindow: 128_000,
      maxOutputTokens: 8_000,
      reasoning: "none",
      samplingWhileThinking: true,
    }),
    estimateTokens: (text: string) => Math.ceil(String(text || "").length / 4),
    chat: async (messages: ChatMessage[], _tools: ToolSpec[]): Promise<ChatResult> => {
      const attachments = messages.reduce(
        (sum, message) => sum + (Array.isArray(message.attachments) ? message.attachments.length : 0),
        0,
      );
      calls.push({ messages, attachments });
      const text =
        behavior === "blind"
          ? JSON.stringify({
              genericInstead: "No render evidence supplied (no screenshots, video, or browser state) — judged only on source files.",
              specificDecisions: [],
              tells: ["the entire request is judged only on source files, which prove structure, not pixels"],
              uncheckedClaims: [{ claim: "the page looks right", why: "no render evidence supplied" }],
            })
          : JSON.stringify({
              genericInstead:
                "A generic template would have produced a centred card with a gradient headline and three icon features.",
              specificDecisions: ["a tide table for one named station, ordered by time with tabular figures"],
              tells: [],
              uncheckedClaims: [{ claim: "the tide times are correct", why: "no source for the predictions was supplied; only the rendered table was read" }],
            });
      return { text, toolCalls: [], usage: { prompt: 10, completion: 10 } };
    },
    streamChat: async function* (): AsyncIterable<StreamEvent> {
      yield { type: "result", result: { text: "", toolCalls: [], usage: { prompt: 0, completion: 0 } } };
    },
  };
  return Object.assign(provider, { calls }) as Provider & { calls: ScriptedCall[] };
}

/** Write one run's worth of render evidence (or none) under a temp root. */
function writeRun(root: string, runId: string, opts: { shots: boolean; before?: boolean; vision?: boolean }): void {
  const shotsDir = path.join(root, ".clasp", "shots", runId);
  const runDir = path.join(root, ".clasp", "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  if (opts.shots) {
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(shotsDir, "wide.png"), PNG_1X1);
    fs.writeFileSync(path.join(shotsDir, "narrow.png"), PNG_1X1);
    if (opts.before) {
      fs.mkdirSync(path.join(shotsDir, "before", "index.html"), { recursive: true });
      fs.writeFileSync(path.join(shotsDir, "before", "index.html", "wide.png"), PNG_1X1);
      fs.writeFileSync(path.join(shotsDir, "before", "index.html", "narrow.png"), PNG_1X1);
    }
  }
  if (opts.vision) {
    fs.mkdirSync(path.join(runDir, "verify-vision"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "verify-vision", "vision_8ad36879f4_512.jpg"), PNG_1X1);
  }
}

export async function runJudgeArtifactCheck(checkFn: CheckFn): Promise<void> {
  const { Registry } = await import("../core/tools/registry");
  const { RegistryRunComposition, createDefaultCapabilityCatalog, defaultLeaseCapabilityIds, deferredCapabilityIds, wideLeaseCapabilityIds } = await import("../core/kernel/capabilities");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { judgeArtifact, mechanicalCraftTells, judgeArtifactToolDefinition, CRAFT_DISTINCTIVENESS_QUESTION, EVIDENCE_COVERAGE_RULE } = await import("../core/tools/judge-artifact");
  const { resolveRenderEvidenceRefs } = await import("../core/agent/render-evidence-refs");
  const { genericShowcaseScore } = await import("../core/agent/delivery-gate");

  const roots: string[] = [];
  const makeRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-d1d2-"));
    roots.push(root);
    return root;
  };

  const ctxFor = (root: string, runId: string) =>
    ({
      root,
      runId,
      approval: async () => "allow",
      checkpoints: new CheckpointStore(root),
    }) as unknown as import("../core/tools/registry").ToolContext;

  const LEASE_POLICY = {
    ingestIsolated: false,
    planMode: false,
    skipWorkspace: false,
    evolveMode: false,
    nanoBanana: false,
    falMedia: false,
    desktop: false,
    hasMcp: false,
    hasCms: false,
  };

  try {
    // ---------------------------------------------------------------- (a) reachable, not served
    const catalog = createDefaultCapabilityCatalog();
    const manifest = catalog.get("craft-review");
    const wideIds = wideLeaseCapabilityIds(LEASE_POLICY);
    const defaultIds = defaultLeaseCapabilityIds(LEASE_POLICY);
    const deferred = deferredCapabilityIds(LEASE_POLICY);
    const leaseTools = defaultIds.flatMap((id) => catalog.get(id)?.tools || []);
    checkFn(
      "(a) judge_artifact is listed by exactly one NEW manifest, craft-review",
      !!manifest && manifest.tools.includes("judge_artifact") &&
        catalog.list().filter((entry) => (entry.tools || []).includes("judge_artifact")).length === 1,
      JSON.stringify({ manifest: manifest?.id || null, version: manifest?.version || null, lists: catalog.list().filter((entry) => (entry.tools || []).includes("judge_artifact")).map((entry) => entry.id) }),
    );
    checkFn(
      "(a) it is NOT always served: absent from the default lease, absent from the wide lease, absent from every leased manifest's tools",
      !defaultIds.includes("craft-review") &&
        !wideIds.includes("craft-review") &&
        defaultIds.filter((id) => id === "craft-review").length === 0 &&
        !leaseTools.includes("judge_artifact"),
      JSON.stringify({ defaultLease: defaultIds.length, wideLease: wideIds.length, servesJudgeArtifact: leaseTools.includes("judge_artifact") }),
    );
    checkFn(
      "(a) it IS reachable: advertised by id in the capability_open menu",
      deferred.includes("craft-review"),
      JSON.stringify({ deferred: deferred.filter((id) => /craft/.test(id)) }),
    );

    const activationRoot = makeRoot();
    const activationRegistry = new Registry();
    const composition = new RegistryRunComposition(activationRegistry, catalog, undefined, activationRoot);
    activationRegistry.beginScopedExposure();
    const beforeLease = activationRegistry.exposedNames().includes("judge_artifact");
    const lease = composition.activate("craft-review", { allowMissing: true });
    const afterLease = activationRegistry.exposedNames().includes("judge_artifact");
    const servedNames = (await activationRegistry.availableSpecs()).map((spec) => spec.name);
    lease.release();
    const afterRelease = activationRegistry.exposedNames().includes("judge_artifact");
    checkFn(
      "(a) end to end: the lease puts judge_artifact on the live schema, and releasing it takes the tool away again",
      !beforeLease && afterLease && servedNames.includes("judge_artifact") && !afterRelease,
      JSON.stringify({ beforeLease, afterLease, served: servedNames.includes("judge_artifact"), afterRelease }),
    );

    // ------------------------------------------------------------ (b) never throws, honest refusal
    const modelProvider = scriptedJudge("honest");
    const badRoot = makeRoot();
    const badRegistry = new Registry();
    const badComposition = new RegistryRunComposition(badRegistry, createDefaultCapabilityCatalog(), undefined, badRoot);
    badComposition.activate("craft-review", { allowMissing: true });
    const badCtx = ctxFor(badRoot, "run_bad_input");
    const badCalls: Array<{ label: string; result: { ok: boolean; error?: string } }> = [];
    const illegalArguments: Array<[string, Record<string, unknown>]> = [
      ["files is a string, not an array", { files: "index.html" }],
      ["criteria is an object, not an array", { criteria: { a: 1 } }],
      ["artifact is a number", { artifact: 42 }],
      ["unknown property", { artefacts: "index.html" }],
    ];
    for (const [label, args] of illegalArguments) {
      const result = await badRegistry.dispatch("judge_artifact", args, badCtx);
      badCalls.push({ label, result });
    }
    checkFn(
      "(b) bad input is refused by the schema with ok:false and an error, and never throws",
      badCalls.every((entry) => entry.result.ok === false && !!entry.result.error) &&
        badCalls.every((entry) => /invalid arguments for judge_artifact/.test(String(entry.result.error))),
      JSON.stringify(badCalls.map((entry) => ({ label: entry.label, ok: entry.result.ok, error: String(entry.result.error).slice(0, 90) }))),
    );
    const nothing = await badRegistry.dispatch("judge_artifact", {}, badCtx);
    checkFn(
      "(b) a well-formed call with nothing to judge returns ok:false with the reason, not an empty success",
      nothing.ok === false && /nothing to judge/i.test(String(nothing.error)),
      String(nothing.error || "").slice(0, 220),
    );
    let threw = "";
    try {
      const hostile = judgeArtifactToolDefinition({ getProvider: () => modelProvider });
      await hostile.handler({ artifact: {}, files: [null, undefined, 7], criteria: [{}] } as unknown as Record<string, unknown>, badCtx);
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    checkFn("(b) the handler itself never throws on hostile argument shapes", threw === "", threw.slice(0, 200));

    // ------------------------------------------------------------------ (d) generic vs specific
    const scoresRoot = makeRoot();
    const genericSources = new Map([["index.html", GENERIC_ARTIFACT]]);
    const specificSources = new Map([["index.html", SPECIFIC_ARTIFACT]]);
    const genericMechanical = mechanicalCraftTells(genericSources);
    const specificMechanical = mechanicalCraftTells(specificSources);
    checkFn(
      "(d) the shipped scorers separate the fixtures before any judge is involved",
      genericShowcaseScore(GENERIC_ARTIFACT).score >= 5 &&
        genericShowcaseScore(SPECIFIC_ARTIFACT).score < 5 &&
        genericMechanical.tells.length > specificMechanical.tells.length,
      JSON.stringify({ generic: genericShowcaseScore(GENERIC_ARTIFACT).score, specific: genericShowcaseScore(SPECIFIC_ARTIFACT).score, genericTells: genericMechanical.tells.length, specificTells: specificMechanical.tells.length }),
    );

    const genericRun = "run_generic";
    const specificRun = "run_specific";
    writeRun(scoresRoot, genericRun, { shots: true, before: true, vision: true });
    writeRun(scoresRoot, specificRun, { shots: true, before: true, vision: true });
    fs.writeFileSync(path.join(scoresRoot, "generic.html"), GENERIC_ARTIFACT);
    fs.writeFileSync(path.join(scoresRoot, "specific.html"), SPECIFIC_ARTIFACT);

    const genericVerdict = await judgeArtifact({
      artifact: "generic.html",
      criteria: ["an impressive, specific hero that only this work could have produced"],
      root: scoresRoot,
      runId: genericRun,
      provider: scriptedJudge("honest"),
      mode: "auto",
    });
    const specificVerdict = await judgeArtifact({
      artifact: "specific.html",
      criteria: ["a readable tide table for Whitby harbour with the four predicted heights"],
      root: scoresRoot,
      runId: specificRun,
      provider: scriptedJudge("honest"),
      mode: "auto",
    });
    const genericTells = genericVerdict.verdict?.tells || [];
    const specificTells = specificVerdict.verdict?.tells || [];
    checkFn(
      "(d) the tool returns NON-EMPTY tells for a deliberately generic artifact",
      genericVerdict.ok === true && genericTells.length > 0,
      JSON.stringify({ tells: genericTells.length, first: genericTells.slice(0, 3) }),
    );
    checkFn(
      "(d) the same tool returns FEWER tells for a specific one",
      specificVerdict.ok === true && specificTells.length < genericTells.length,
      JSON.stringify({ generic: genericTells.length, specific: specificTells.length, specificTells: specificTells.slice(0, 3) }),
    );
    checkFn(
      "(d) the craft question is asked verbatim, and the mechanical verdict is traced to the scorer that produced it",
      /What would be lost if this delivery were replaced by a generic template\?/.test(String(genericVerdict.verdict?.question || "")) &&
        (genericVerdict.verdict?.mechanical.genericShowcase || 0) >= 5 &&
        !!genericVerdict.verdict?.existingGateAdvice,
      JSON.stringify({ question: String(genericVerdict.verdict?.question || "").slice(0, 60), mechanical: genericVerdict.verdict?.mechanical }),
    );

    // ------------------------------------------------------------- (c) the pixel-blindness pair
    const pixelProvider = scriptedJudge("honest");
    const withPixels = await judgeArtifact({
      artifact: "specific.html",
      criteria: ["the rendered page reads as a real tide table, not a template"],
      root: scoresRoot,
      runId: genericRun,
      provider: pixelProvider,
      mode: "auto",
    });
    const withPixelsProse = `${withPixels.verdict?.genericInstead || ""} ${(withPixels.verdict?.uncheckedClaims || []).map((entry) => entry.why).join(" ")}`;
    checkFn(
      "(c) WITH screenshots present the verdict does not report 'no render evidence supplied', and the pixels reached the judge",
      withPixels.ok === true &&
        withPixels.verdict?.renderEvidence.supplied === true &&
        withPixels.verdict?.renderEvidence.refs.length > 0 &&
        pixelProvider.calls.some((call) => call.attachments > 0) &&
        !BLINDNESS.test(withPixelsProse),
      JSON.stringify({ supplied: withPixels.verdict?.renderEvidence.supplied, refs: withPixels.verdict?.renderEvidence.refs.length, attachments: pixelProvider.calls.map((call) => call.attachments), prose: withPixelsProse.slice(0, 120) }),
    );
    checkFn(
      "(c) the pixels are attached as real image parts with decodable bytes, so 'the judge saw the render' is a measured fact",
      pixelProvider.calls.some((call) =>
        call.messages.some((message) =>
          (message.attachments || []).some((attachment) => {
            try {
              return Buffer.from(attachment.data, "base64").subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
            } catch {
              return false;
            }
          }),
        ),
      ),
      JSON.stringify({ calls: pixelProvider.calls.length, withImages: pixelProvider.calls.filter((call) => call.attachments > 0).length }),
    );

    const bareRoot = makeRoot();
    const bareRun = "run_no_pixels";
    writeRun(bareRoot, bareRun, { shots: false });
    fs.writeFileSync(path.join(bareRoot, "specific.html"), SPECIFIC_ARTIFACT);
    const bareProvider = scriptedJudge("blind");
    const withoutPixels = await judgeArtifact({
      artifact: "specific.html",
      criteria: ["the rendered page reads as a real tide table, not a template"],
      root: bareRoot,
      runId: bareRun,
      provider: bareProvider,
      mode: "auto",
    });
    const bareEvidence = resolveRenderEvidenceRefs(bareRoot, bareRun);
    checkFn(
      "(c) the honest other half: WITHOUT them the absence IS reported, with the directories that were checked named",
      withoutPixels.ok === true &&
        withoutPixels.verdict?.renderEvidence.supplied === false &&
        bareEvidence.refs.length === 0 &&
        bareEvidence.gaps.length > 0 &&
        withoutPixels.verdict?.uncheckedClaims.some((entry) => /unproven from source alone/.test(entry.why)) === true &&
        bareProvider.calls.every((call) => call.attachments === 0),
      JSON.stringify({ supplied: withoutPixels.verdict?.renderEvidence.supplied, gaps: bareEvidence.gaps.map((gap) => gap.reason.slice(0, 80)), unchecked: (withoutPixels.verdict?.uncheckedClaims || []).length }),
    );
    const judgeSystemText = `${CRAFT_DISTINCTIVENESS_QUESTION}\n${EVIDENCE_COVERAGE_RULE}`;
    checkFn(
      "(c) D2's own sentence is carried by the tool: it states which criteria it could NOT check and what evidence is required",
      (withPixels.verdict?.uncheckedClaims || []).every((entry) => entry.claim.length > 0 && entry.why.length > 0) &&
        /Judge only what the evidence covers/.test(
          String(judgeArtifactToolDefinition({}).description || "") + judgeSystemText,
        ) &&
        EVIDENCE_COVERAGE_RULE ===
          "Judge only what the evidence covers. State explicitly which criteria you could NOT check and " +
            "what evidence would be required. A visual criterion judged from source alone is unproven; " +
            "say so rather than assuming it." &&
        CRAFT_DISTINCTIVENESS_QUESTION ===
          "What would be lost if this delivery were replaced by a generic template? Name the specific " +
            "decisions, constraints or observations that only this work has; if there are none, say so plainly.",
      JSON.stringify({ unchecked: withPixels.verdict?.uncheckedClaims?.slice(0, 2) }),
    );
    checkFn(
      "(c) the before/after audit is reachable: a pre-edit ref plus a current ref are supplied to the live craft layer",
      withPixels.verdict?.renderEvidence.refs.some((ref) => ref.label === "before") === true &&
        withPixels.verdict?.renderEvidence.refs.some((ref) => ref.label === "current") === true,
      JSON.stringify(withPixels.verdict?.renderEvidence.refs.map((ref) => `${ref.label}/${ref.viewport}:${ref.source}`)),
    );

    // ------------------------------------- (e) nothing that can refuse a finish reads the result
    /**
     * The contract is over the code that RUNS, so it is read from the built module beside this
     * check group (`dist/…`), not from `src/`: the emitted JavaScript is what a refusal path would
     * have to reference for the tool result to be reachable from it.
     */
    const builtRoot = path.join(__dirname, "..");
    const refusalFiles = ["core/agent/finish.js", "core/agent/delivery-gate.js", "core/agent/loop.js"];
    const offenders: Array<{ file: string; hits: string[] }> = [];
    for (const rel of refusalFiles) {
      const body = fs.readFileSync(path.join(builtRoot, rel), "utf8");
      const hits = body
        .split(/\r?\n/)
        .map((line, index) => ({ line, index: index + 1 }))
        .filter((entry) => /judge_artifact|judge-artifact|craft-review/i.test(entry.line))
        .map((entry) => `${rel}:${entry.index}: ${entry.line.trim().slice(0, 120)}`);
      if (hits.length) offenders.push({ file: rel, hits });
    }
    checkFn(
      "(e) no refusal path reads the tool: the built finish.js, delivery-gate.js and loop.js contain no reference to judge_artifact, judge-artifact or craft-review",
      offenders.length === 0,
      JSON.stringify(offenders),
    );
    const judgeSource = fs.readFileSync(path.join(builtRoot, "core/tools/judge-artifact.js"), "utf8");
    // The compiled call is `(0, craft_judge_1.applyCraftTasteGate)(…)`, so the assertion counts the
    // gate's NAME in the running module rather than a source-shaped call expression.
    const gateUses = (judgeSource.match(/applyCraftTasteGate/g) || []).length;
    checkFn(
      "(e) the advice-only contract is in the running code: the existing gate is READ (never exported as a decision), and the tool text itself says it cannot block or approve",
      /existingGateAdvice/.test(judgeSource) &&
        gateUses === 2 &&
        /Nothing here can block or approve your work/.test(String(judgeArtifactToolDefinition({}).description || "")) &&
        /advice, not a verdict/i.test(String(judgeArtifactToolDefinition({}).description || "")),
      JSON.stringify({
        applyCraftTasteGateMentions: gateUses,
        descriptionChars: String(judgeArtifactToolDefinition({}).description || "").length,
      }),
    );
  } finally {
    for (const root of roots) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a temp root that will not delete is not a check result */ }
    }
  }
}

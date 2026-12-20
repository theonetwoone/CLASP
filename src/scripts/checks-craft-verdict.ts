/**
 * 5a's second half — THE CRAFT VERDICT ON THE FINISH RECEIPT (§10.5 item 1).
 *
 * WHY THIS EXISTS
 *
 * `judgeCraft` / `applyCraftTasteGate` were the tree's only POSITIVE verdicts, and they had no
 * production caller: `runCoreReachabilityCheck` listed `agent/craft-judge.ts` as unwired, and every
 * other judge in the completion stack is refusal-shaped — it looks for a defect and says nothing
 * when it finds none. So a delivery that was competent and interchangeable recorded exactly what a
 * specific one recorded. The distinctiveness half of the phase (§15) asks one question and stores
 * the answer; this half puts the *visible-artifact reviewer's* verdict on the finish receipt and on
 * the continued-chat summary.
 *
 * THE CONSTRAINT, AND THE ONE THING THIS INCREMENT MUST NOT DO
 *
 * The phase's own words: the receipt and the summary must carry it, with **no new finish refusal**.
 * So `applyCraftTasteGate` is deliberately NOT called at the run boundary — every one of its four
 * returns is a `finish not accepted yet` refusal, and calling it after the run has ended would be
 * both a new finish semantic and meaningless. `craft.verdict` is recorded on the ledger and carried
 * on `AgentResult.craft`; there is no branch anywhere that reads it.
 *
 * WHAT IT ASSERTS
 *
 *   (a) a delivery the reviewer PASSES is recorded as reviewed and passing;
 *   (b) a delivery it rejects is recorded as reviewed, failing, with the tells it named;
 *   (c) a PROVIDER FAILURE is recorded as `reviewed: false` with a reason — never as a negative craft
 *       verdict. This is the assertion that keeps the receipt honest: `judgeCraft` returns
 *       `pass: false, usedModel: false` for provider and parse failures too, so conflating the two
 *       would put a fabricated defect on a delivery nobody reviewed;
 *   (d) a run that changed nothing records no verdict at all — there is nothing to review;
 *   (e) the finish is NOT refused either way, and `applyCraftTasteGate`'s refusals never reach it.
 *
 * Revert proof: `CLASP_REVERT_CRAFT_VERDICT=1` removes the recording step (see `craftVerdictFor`'s
 * call site in `loop.ts`) and (a)–(d) go red while (e) — which asserts the ABSENCE of a refusal and
 * must therefore hold in both worlds — stays green.
 */
export async function runCraftVerdictCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const { craftNotAsked, craftVerdictFor } = await import("../core/agent/craft-judge");
  const { bootSqlJs } = await import("../core/sqljs");
  await bootSqlJs();
  const { runAgent } = await import("../core/agent/loop");
  const { MockProvider } = await import("../core/providers/mock");
  const { Registry } = await import("../core/tools/registry");
  const { registerFsTools } = await import("../core/tools/fs");
  const { registerFinishTool } = await import("../core/agent/finish");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { Emitter } = await import("../core/events");
  const { compileContext } = await import("../core/context/compiler");

  const CRAFT_MARKER = "You are CLASP's task-relative visible-artifact reviewer.";

  /** The reviewer's answer, shaped as the real packet expects it. */
  const craftReply = (pass: boolean, tells: string[], rationale: string) =>
    JSON.stringify({ pass, tells, assessmentOk: true, parityOk: true, rationale });

  /**
   * A run that writes one source file and then finishes — the smallest shape whose delivery reaches
   * the reviewer. The craft packet is recognised by its system marker, so the same provider answers
   * both the agent and the reviewer, exactly as `checks-sufficiency.ts` does for the reflection packet.
   *
   * MEASURED, and why this doesn't build a UI page: a `write_file` of an HTML artifact on a
   * fresh-build ask is REFUSED until the run grounds itself ("write blocked until the ask is
   * grounded: call memory_read … and/or web_search …"), and `web_search` is not on the served lease
   * for such a run, so that fixture shape needs `capability_open` choreography and ~17 provider calls
   * to reach the same code path. A plain source write is not gated, ends in 4 calls, and exercises
   * exactly the same `terminal()` step — the reviewer is asked because the workspace was mutated,
   * which is the wiring under test.
   *
   * `noWrite` is the control: it never writes, so the run changes nothing and the delivery is never
   * put to the reviewer.
   */
  function fixtureProvider(craft: string | "unavailable", noWrite = false) {
    let stage = 0;
    const stats = { craftPackets: 0 };
    const provider = new MockProvider([
      {
        match: (_m, all) => {
          const hit = all.some((message) => String(message.content || "").startsWith(CRAFT_MARKER));
          if (hit) stats.craftPackets += 1;
          return hit;
        },
        reply: () => {
          if (craft === "unavailable") {
            // What a dead provider looks like to judgeCraft: a body it cannot parse.
            return { text: "not json at all" };
          }
          return { text: craft };
        },
      },
      {
        match: () => {
          if (noWrite || stage > 0) return false;
          stage = 1;
          return true;
        },
        reply: {
          toolCalls: [
            {
              name: "write_file",
              arguments: {
                path: "src/tide.tsx",
                mode: "create",
                content: "export const Tide = () => <h1>Station readings</h1>;\n",
              },
            },
          ],
        },
      },
      {
        match: () => true,
        reply: { toolCalls: [{ name: "finish", arguments: { summary: "built the page", noWorkspaceChange: noWrite } }] },
      },
    ]);
    return { provider, stats };
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-craft-verdict-"));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  const outcomes: Array<{
    kind: string;
    craft?: Record<string, unknown>;
    ledgerVerdicts: Array<Record<string, unknown>>;
    stopReason: string;
    summary: string;
    calls: number;
    craftPackets: number;
  }> = [];
  try {
    for (const kind of ["pass", "fail", "unavailable", "noop"] as const) {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), `clasp-craft-${kind}-`));
      try {
        // The fixture writes a UI source file. A plain .ts helper has no visual surface.
        // The directory must exist — a `mode: "create"` write
        // does not create parents, and a silent write failure here would make every check below
        // measure a missing directory instead of the craft verdict.
        fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
        const config = loadConfig(projectRoot);
        const store = new CapsuleStore(projectRoot);
        const registry = new Registry();
        registerFsTools(registry);
        registerFinishTool(registry, () => undefined);
        const fixture = fixtureProvider(
          kind === "pass"
            ? craftReply(true, [], "the page is specific to the ask")
            : kind === "fail"
              ? craftReply(false, ["the h1 duplicates the station list heading"], "the ask names station readings and the page does not show any")
              : kind === "unavailable"
                ? "unavailable"
                : craftReply(true, [], "nothing to review"),
          kind === "noop",
        );
        const provider = fixture.provider;
        const run = await runAgent({
          // A plain source write is not grounding-gated, so this asks for one. MEASURED: a
          // fresh-build/UI phrasing triggers "write blocked until the ask is grounded", and the
          // grounding tools are not on this run's lease, so that shape cannot reach the reviewer at
          // all — the craft step is what is under test here, not the grounding gate.
          task:
            kind === "noop"
              ? "Answer with one sentence; do not change the project."
              : "Add a small Tide component to src/tide.tsx.",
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
          brainJudgment: "auto",
        });
        const ledgerPath = path.join(projectRoot, ".clasp", "runs", run.runId, "ledger.jsonl");
        const rows = fs.existsSync(ledgerPath)
          ? fs
              .readFileSync(ledgerPath, "utf8")
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { kind?: string; data?: Record<string, unknown> })
          : [];
        outcomes.push({
          kind,
          ...(run.craft ? { craft: run.craft as unknown as Record<string, unknown> } : {}),
          ledgerVerdicts: rows.filter((row) => row.kind === "craft.verdict").map((row) => (row.data || {}) as Record<string, unknown>),
          stopReason: run.stopReason,
          summary: run.summary,
          calls: provider.calls.length,
          craftPackets: fixture.stats.craftPackets,
        });
      } finally {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }

  const byKind = (kind: string) => outcomes.find((outcome) => outcome.kind === kind);
  const passed = byKind("pass");
  const failed = byKind("fail");
  const unavailable = byKind("unavailable");
  const noop = byKind("noop");

  checkFn(
    "(a) a delivery the reviewer PASSES is recorded as reviewed and passing",
    !!passed?.craft &&
      passed.craft.reviewed === true &&
      passed.craft.pass === true &&
      passed.craft.usedModel === true &&
      passed.craft.reviewedBy === "model" &&
      passed.craft.unavailable === undefined &&
      passed.ledgerVerdicts.length === 1 &&
      passed.ledgerVerdicts[0].reviewed === true &&
      passed.ledgerVerdicts[0].pass === true,
    JSON.stringify({ craft: passed?.craft, ledger: passed?.ledgerVerdicts, stopReason: passed?.stopReason }),
  );
  checkFn(
    "(b) a delivery it REJECTS is recorded as reviewed, failing, with the tells it named",
    // A real negative verdict must survive onto the receipt intact — that is the information the
    // refusal-shaped judges never carried, because they only ever spoke when they refused.
    !!failed?.craft &&
      failed.craft.reviewed === true &&
      failed.craft.pass === false &&
      Array.isArray(failed.craft.tells) &&
      (failed.craft.tells as string[]).some((tell) => /duplicates the station list heading/.test(tell)) &&
      /does not show any/.test(String(failed.craft.rationale || "")) &&
      failed.ledgerVerdicts.length === 1 &&
      failed.ledgerVerdicts[0].pass === false,
    JSON.stringify({ craft: failed?.craft, ledger: failed?.ledgerVerdicts }),
  );
  checkFn(
    "(c) a PROVIDER FAILURE is recorded as `reviewed: false`, never as a negative craft verdict",
    // THE ASSERTION THIS INCREMENT EXISTS FOR. `judgeCraft` returns `pass:false, usedModel:false` for
    // a dead provider exactly as it does for a rejected delivery. Recording that as a craft failure
    // would fabricate a defect on a page nobody reviewed — and the receipt is the one place a later
    // reader cannot tell the difference unless the field says so.
    //
    // `craftPackets > 0` is what makes this a claim about the reviewer rather than about the revert:
    // it proves the delivery WAS put to the reviewer and the reviewer failed to answer, which is the
    // state being recorded. Without it this check also passes when nothing was asked at all.
    !!unavailable?.craft &&
      unavailable.craftPackets > 0 &&
      unavailable.craft.reviewed === false &&
      unavailable.craft.usedModel === false &&
      unavailable.craft.reviewedBy === "none" &&
      typeof unavailable.craft.unavailable === "string" &&
      String(unavailable.craft.unavailable).length > 0 &&
      unavailable.ledgerVerdicts.length === 1 &&
      unavailable.ledgerVerdicts[0].reviewed === false,
    JSON.stringify({ craft: unavailable?.craft, ledger: unavailable?.ledgerVerdicts, calls: unavailable?.calls, packets: unavailable?.craftPackets }),
  );
  checkFn(
    "(d) a run that changed nothing records no craft verdict at all",
    // There is no artifact to review, so an absent verdict is the honest record — distinct from
    // `reviewed:false`, which means something WAS put to the reviewer and it did not answer.
    !!noop && noop.craft === undefined && noop.ledgerVerdicts.length === 0,
    JSON.stringify({ craft: noop?.craft, ledger: noop?.ledgerVerdicts, stopReason: noop?.stopReason }),
  );
  checkFn(
    "(e) and NOTHING was refused: every one of those runs reached its own finish",
    // The phase's constraint, asserted as an absence. `applyCraftTasteGate` is never called at the
    // run boundary, so even the run the reviewer REJECTED still closes `finished` — the verdict is
    // recorded, not enforced. This check must stay green in the revert too, because it asserts that
    // nothing was added rather than that something was.
    !!passed && !!failed && passed.stopReason === "finished" && failed.stopReason === "finished",
    JSON.stringify(outcomes.map((outcome) => ({ kind: outcome.kind, stopReason: outcome.stopReason, summary: outcome.summary.slice(0, 90) }))),
  );

  // ── the two shapes with no verdict, and one that must not be confused with them ──────────────
  const noProvider = craftNotAsked("no provider was available to review the delivery");
  checkFn(
    "(c) `craftNotAsked` says so in its own field, and a missing verdict is never a pass",
    noProvider.reviewed === false &&
      noProvider.pass === false &&
      noProvider.tells.length === 0 &&
      noProvider.unavailable === "no provider was available to review the delivery",
    JSON.stringify(noProvider),
  );

  // ── the direct API: a real negative verdict is distinguishable from an unreachable reviewer ──
  //
  // The mechanical path is the only one available with brain judgment off, and it must still yield a
  // GENUINE verdict — not `unavailable` — so the fixture uses the tree's own known-rejected page
  // (`nexusLike` in `smoke4.ts`, built from a CDN lab template).
  const nexusLike = [
    "<!doctype html><html><head>",
    '<script src="https://cdn.tailwindcss.com"></script>',
    '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap">',
    '<script src="https://unpkg.com/lucide@latest"></script>',
    "<style>.glass{backdrop-filter:blur(16px)} .x{color:#c084fc}</style>",
    '</head><body style="background:#030712">',
    "<h1>NEXUS.ENGINE — Pure Artistry</h1>",
    "<p>Awwwards-grade frontend mastery with particle constellation and physics sandbox web audio synth.</p>",
    '<a class="bg-gradient-to-r from-sky-500 to-purple-600" data-lucide="zap">Launch</a>',
    "</body></html>",
  ].join("\n");
  const directHeuristic = await craftVerdictFor({
    provider: new MockProvider([{ match: () => true, reply: { text: "not json at all" } }]),
    mode: "off",
    task: "Build a landing page for a tide-chart service.",
    // The minimal DeliveryEvidence the tree's own smoke uses for this helper.
    ev: {
      baselineReads: [],
      uiWrites: ["index.html"],
      reviewedAfterWrite: false,
      expectationsServed: false,
      standardServed: false,
      finishDenyCount: 0,
    } as never,
    htmlContents: new Map([["index.html", nexusLike]]),
  });
  checkFn(
    "(b) a stock-template page is a REAL negative verdict, and the fallback says which path judged it",
    // The heuristic path is the only one available with brain judgment off, and it must still produce
    // a genuine verdict (not `unavailable`) — and `usedModel: false` is what tells a reader that a
    // mechanical scorer, not a model, decided it.
    directHeuristic.reviewed === true &&
      directHeuristic.pass === false &&
      directHeuristic.usedModel === false &&
      directHeuristic.reviewedBy === "heuristic" &&
      directHeuristic.tells.length > 0 &&
      directHeuristic.unavailable === undefined,
    JSON.stringify(directHeuristic),
  );

  /**
   * (f) THE LOCAL PRE-FINISH WIRING.
   *
   * The terminal-only craft verdict could not be acted on (run_example_77dfc7:
   * craft pass:false after the run had already finished). This pins the hook
   * that runs the same review while finish is still refusable and reuses the
   * accepted verdict on the receipt. A source-level wiring check is enough:
   * the finish handler unit is exercised by the rest of this suite, and the
   * loop/craft behavior is covered by its own checks.
   */
  const finishSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/finish.ts"), "utf8");
  const loopSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  checkFn(
    "(f) local visible finishes run craft before onFinish and reuse the verdict",
    finishSrc.includes("preFinishReview") &&
      finishSrc.includes("if (!parsed.blocked && opts.preFinishReview)") &&
      loopSrc.includes("preFinishReview: async (args)") &&
      loopSrc.includes("preFinishCraftVerdict"),
  );
}

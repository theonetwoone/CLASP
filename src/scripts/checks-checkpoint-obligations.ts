/**
 * THE CHECKPOINT'S OBLIGATION GATE — what a run may not walk away from.
 *
 * WHY THIS EXISTS
 *
 * MEASURED (`run_mus608uu_ilkoj9`, the NORDFIX redesign, 2026-10-03; 13.5 minutes, 36 model calls,
 * 2.24 M billed prompt tokens, three files changed): the run ended `incomplete` — "Resumable
 * model-owned checkpoint: … search is unavailable, so the synthesis must be composed from the four
 * accepted reference units already in this context" — and the SAME receipt recorded
 * `researchCandidates: {listed: 4, opened: 3, unopened: 1}`, the unopened one being
 * `https://www.thecreativeindependent.com`, listed by `research_brief` and openable by `fetch_url`
 * with no search engine at all. Its craft review then failed with six tells, the first of them
 * "No rendered screenshot, video, or live-state evidence is supplied for the redesigned NORDFIX.dk".
 *
 * `finish` carries dozens of refusals that send a run back to work. A CHECKPOINT carried none, so a
 * run that could not pass the finish gate could always walk away through the checkpoint door.
 *
 * WHAT THIS ASSERTS (pure unit checks — no provider, no run, no network)
 *
 *   (a) a checkpoint with an UNOPENED candidate this run was shown is REFUSED, and the refusal names
 *       the url and says a search outage does not block a url the run already holds;
 *   (b) it is refused AGAIN while a sufficiency question with a NAMED closing tool is open — a
 *       question with no closing action is not an obligation (the tree's own line);
 *   (c) a checkpoint with neither is ACCEPTED, unchanged and silent: a genuine barrier still ends a
 *       run, which is the property the refusal must never cost;
 *   (d) the revert switch restores the pre-change world exactly (every checkpoint accepted), so the
 *       check above has a falsifiable arm;
 *   (e) the LOOP half is a source contract: the gate runs at the checkpoint branch, its refusal
 *       CONTINUES the run rather than ending it, the host's own budget guard is exempt, and the
 *       refusal is bounded by a constant rather than looping.
 *
 * `CLASP_REVERT_CHECKPOINT_OBLIGATIONS=1` → (a),(b) red, (c) stays green.
 */

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

export async function runCheckpointObligationsCheck(checkFn: CheckFn): Promise<void> {
  const fs = await import("fs");
  const path = await import("path");
  const { checkpointObligations } = await import("../core/agent/checkpoint-obligations");

  /** Run `fn` with one revert switch set; the environment is restored even if `fn` throws. */
  const withSwitch = async <T>(name: string, value: string | undefined, fn: () => Promise<T> | T): Promise<T> => {
    const before = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  };
  const reverted = <T>(fn: () => Promise<T> | T): Promise<T> =>
    withSwitch("CLASP_REVERT_CHECKPOINT_OBLIGATIONS", "1", fn);

  const UNOPENED = "https://www.thecreativeindependent.com";
  const QUESTION = {
    id: "q1",
    question: "What is NordFix's real service voice?",
    closingTool: "read_file",
  };

  // ── (a) an unopened candidate the run was SHOWN is owed work ────────────────────────────────
  const withCandidate = checkpointObligations({
    unopenedCandidates: [{ url: UNOPENED, reason: "snippet-only", surface: "research_brief" }],
    openQuestions: [],
    blockingQuestions: 0,
  });
  checkFn(
    "(a) a checkpoint is refused while a candidate this run was shown was never opened — and the url is named",
    withCandidate.refused &&
      withCandidate.refusal.includes(UNOPENED) &&
      // The measured excuse must be answered in the refusal itself: "search is down" is not a reason
      // to skip a url the run already holds.
      /search engine being unavailable does not block a url/i.test(withCandidate.refusal) &&
      withCandidate.named.unopenedCandidates.length === 1,
    JSON.stringify({ named: withCandidate.named, refusal: withCandidate.refusal.slice(0, 400) }),
  );

  // ── (b) an open question WITH a closing action is owed work; one without is not ─────────────
  const withQuestion = checkpointObligations({
    unopenedCandidates: [],
    openQuestions: [QUESTION, { id: "q2", question: "Would a gallery be better?" }],
    blockingQuestions: 1,
  });
  checkFn(
    "(b) an open question is owed work only when it names a CLOSING TOOL — the tree's own line, drawn identically here",
    withQuestion.refused &&
      withQuestion.named.openQuestions.length === 1 &&
      withQuestion.named.openQuestions[0] === QUESTION.question &&
      withQuestion.named.blockingQuestions === 1 &&
      // The question with no closing action is not an obligation: "open one of these four" has four
      // right answers, and the run is the one holding the ask.
      !withQuestion.refusal.includes("gallery be better"),
    JSON.stringify({ named: withQuestion.named }),
  );

  // ── (c) a genuine barrier still ends the run, silently ──────────────────────────────────────
  const clear = checkpointObligations({
    unopenedCandidates: [],
    openQuestions: [{ id: "q3", question: "unanswerable without authority" }],
    blockingQuestions: 0,
  });
  checkFn(
    "(c) with nothing host-measurable owed the checkpoint is ACCEPTED unchanged — a real barrier still ends the run",
    !clear.refused && clear.refusal === "" && clear.named.unopenedCandidates.length === 0,
    JSON.stringify(clear),
  );

  // ── (d) the revert arm ─────────────────────────────────────────────────────────────────────
  const revertedCandidate = await reverted(() =>
    checkpointObligations({
      unopenedCandidates: [{ url: UNOPENED, reason: "snippet-only", surface: "research_brief" }],
      openQuestions: [QUESTION],
      blockingQuestions: 1,
    }),
  );
  checkFn(
    "(d) the switch restores the pre-change world exactly: every checkpoint accepted, nothing refused",
    !revertedCandidate.refused && revertedCandidate.refusal === "",
    JSON.stringify({ refused: revertedCandidate.refused }),
  );

  // ── (e) the loop half: placed, bounded, and non-terminal ───────────────────────────────────
  let loopSrc = "";
  try {
    loopSrc = fs.readFileSync(path.join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  } catch {
    loopSrc = "";
  }
  const decisionAt = loopSrc.indexOf('if (decision?.decision === "checkpoint")');
  const gateAt = loopSrc.indexOf("checkpointObligations({");
  const limitAt = loopSrc.indexOf("const CHECKPOINT_REFUSAL_LIMIT = ");
  // The branch is ~3.5 KB of doc comment plus the gate; the window only has to cover it, and a
  // mismatch reddens rather than passing vacuously.
  const branch = decisionAt < 0 ? "" : loopSrc.slice(decisionAt, decisionAt + 6_000);
  const continueAt = branch.indexOf("continue;");
  const terminalAt = branch.indexOf("return terminal(");
  checkFn(
    "(e) the gate runs at the checkpoint branch, refuses into a CONTINUE (never a terminal), and the host's budget guard is exempt",
    decisionAt > 0 &&
      gateAt > decisionAt &&
      /reflectionCheckpointWasBudgetGuard/.test(branch) &&
      // The refusal must CONTINUE the run, and land before the terminal call in the same branch.
      /checkpointRefusals \+= 1;/.test(branch) &&
      continueAt > 0 &&
      terminalAt > continueAt &&
      limitAt > 0 &&
      /checkpointRefusals < CHECKPOINT_REFUSAL_LIMIT/.test(branch),
    JSON.stringify({ decisionAt, gateAt, limitAt, continueAt, terminalAt }),
  );
  checkFn(
    "(e) a refused checkpoint is recorded on the ledger and the model is told, so the refusal is never silent",
    /ledger\.append\("action\.injected", \{[\s\S]{0,400}action: "checkpoint"/.test(loopSrc) &&
      /injectHostInstruction\(\s*"host\.checkpoint-owed-work"/.test(loopSrc) &&
      /checkpoint refused \(/.test(loopSrc),
    JSON.stringify({
      ledgerRow: /action: "checkpoint"/.test(loopSrc),
      instruction: /host\.checkpoint-owed-work/.test(loopSrc),
    }),
  );

  // ── (f) THE LOOP, DRIVEN: the refusal really continues the run ──────────────────────────────
  /**
   * (a)–(e) prove the function and the wiring. This drives the REAL `runAgent` — the same fixture
   * shape `checks-research-candidates.ts` uses (mocked `web_search`/`browse_page` at the tool
   * boundary, everything else production code) — with the PROGRESS REFLECTION scripted to choose
   * `checkpoint` while a listed candidate was never opened. It is the exact decision the measured
   * `run_mus608uu_ilkoj9` made, on the exact receipt (`1 candidate never opened`).
   *
   * Two arms, one fixture:
   *   · gate ON  — one refusal on the ledger, naming the candidate, and the run goes on to FINISH;
   *   · gate OFF — the same run ends `incomplete` at that same checkpoint with zero refusals.
   *
   * The pair is the whole claim: the gate does not merely record a refusal, it converts a run that
   * walked away into one that kept working.
   */
  const driveCheckpoint = async (
    revertedArm: boolean,
  ): Promise<{
    stopReason: string;
    refusals: number;
    refusalLimit: number | undefined;
    named: string[];
    modelCalls: number;
    summary: string;
  }> => {
    const os = await import("os");
    const { runAgent } = await import("../core/agent/loop");
    const { MockProvider } = await import("../core/providers/mock");
    const { Registry } = await import("../core/tools/registry");
    const { registerFsTools } = await import("../core/tools/fs");
    const { registerFinishTool } = await import("../core/agent/finish");
    const { loadConfig } = await import("../core/config");
    const { CapsuleStore } = await import("../core/memory/store");
    const { Emitter } = await import("../core/events");
    const { compileContext } = await import("../core/context/compiler");
    const REFLECTION_MARKER = "You maintain CLASP's public evidence-backed working record";
    const SEARCH_HITS = [
      { title: "NordFix reference index", url: "https://www.awwwards.com/websites/developer/", snippet: "an index of sites" },
      { title: "The Creative Independent", url: "https://www.thecreativeindependent.com", snippet: "interviews and craft essays" },
    ];
    const DISCOVERY_CANDIDATES = [
      { url: "https://nordfix.example/", title: "NordFix", why: "listed" },
      { url: "https://other.example/", title: "Other", why: "listed" },
    ];
    const seenTool = (all: Array<{ role?: string; name?: string }>, name: string): boolean =>
      all.some((entry) => entry.role === "tool" && entry.name === name);

    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-checkpoint-driven-"));
    const runId = revertedArm ? "run_checkpoint_reverted" : "run_checkpoint_gated";
    try {
      const config = loadConfig(projectRoot);
      const store = new CapsuleStore(projectRoot);
      const registry = new Registry();
      registerFsTools(registry);
      registerFinishTool(registry, () => undefined);
      registry.register({
        name: "web_search",
        description: "fixture: the real web_search data shape",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        handler: async () => ({
          ok: true,
          output: "# WEB SEARCH\nHits: 2\n",
          data: { query: "nordfix reference", hits: SEARCH_HITS, provider: "fixture" },
        }),
        toolsets: ["core", "web"],
        tier: "network",
      });
      registry.register({
        name: "browse_page",
        description: "fixture: a listing page, and the single-subject page it points at",
        parameters: { type: "object", properties: { url: { type: "string" }, question: { type: "string" } }, required: ["url"] },
        handler: async (args: Record<string, unknown>) => {
          const url = String(args.url || "");
          return {
            ok: true,
            output: `browse ${url}`,
            data: {
              url,
              finalUrl: url,
              title: "fixture page",
              mode: "text",
              ...(url.includes("awwwards")
                ? {
                    researchSource: { kind: "listing", reason: "awwwards: gallery index/collection (/websites/developer/)" },
                    discoveryCandidates: DISCOVERY_CANDIDATES,
                  }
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
          match: (_message: { role?: string }, all: Array<{ role?: string; content?: string }>) =>
            all.some(
              (entry) =>
                entry.role === "system" && String(entry.content || "").includes(REFLECTION_MARKER),
            ),
          reply: {
            text: JSON.stringify({
              decision: "checkpoint",
              rationale: "scripted check: a barrier is claimed while a candidate this run was shown is unopened",
              nextCheckpoint: "open the candidate, then reassess",
              decidedAt: new Date().toISOString(),
            }),
          },
        },
        {
          match: (_message: unknown, all: Array<{ role?: string }>) => !all.some((e) => e.role === "tool"),
          reply: { toolCalls: [{ name: "capability_open", arguments: { id: "research" } }] },
        },
        {
          match: (_message: unknown, all: Array<{ role?: string; name?: string }>) => !seenTool(all, "web_search"),
          reply: { toolCalls: [{ name: "web_search", arguments: { query: "nordfix reference" } }] },
        },
        {
          match: (_message: unknown, all: Array<{ role?: string; name?: string }>) => !seenTool(all, "browse_page"),
          reply: {
            toolCalls: [
              { name: "browse_page", arguments: { url: "https://www.awwwards.com/websites/developer/", question: "what does this index list?" } },
            ],
          },
        },
        {
          match: (_message: unknown, all: Array<{ role?: string }>) => all.filter((e) => e.role === "tool").length < 4,
          reply: {
            toolCalls: [
              { name: "browse_page", arguments: { url: "https://reference.example/docs/limits", question: "what does this page actually say?" } },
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
                  summary: "Read the reference page in full and reported what it says; the index it came from lists other sites.",
                  assessment: "one single-subject page was opened and read",
                  noWorkspaceChange: true,
                },
              },
            ],
          },
        },
      ]);
      const run = await runAgent({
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
        researchStance: "auto",
        // The reflection needs a task contract (`loop.ts`: `if (!taskContract …)`), so the adaptive
        // loop stays at the product's own default.
        adaptiveTaskLoop: true,
      });
      const ledgerFile = path.join(projectRoot, ".clasp", "runs", runId, "ledger.jsonl");
      const rows: Array<{ kind?: string; data?: Record<string, unknown> }> = fs.existsSync(ledgerFile)
        ? fs
            .readFileSync(ledgerFile, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              try {
                return JSON.parse(line) as { kind?: string; data?: Record<string, unknown> };
              } catch {
                return {};
              }
            })
        : [];
      const refusals = rows.filter(
        (row) => row.kind === "action.injected" && row.data?.action === "checkpoint" && row.data?.executed === false,
      );
      const first = refusals[0]?.data as { refusalLimit?: number; unopenedCandidates?: string[] } | undefined;
      return {
        stopReason: run.stopReason,
        refusals: refusals.length,
        refusalLimit: first?.refusalLimit,
        named: Array.isArray(first?.unopenedCandidates) ? first!.unopenedCandidates! : [],
        modelCalls: provider.calls.length,
        summary: String(run.summary || "").slice(0, 200),
      };
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  };

  const gated = await withSwitch("CLASP_REVERT_CHECKPOINT_OBLIGATIONS", undefined, () =>
    driveCheckpoint(false),
  );
  const revertedArm = await reverted(() => driveCheckpoint(true));
  checkFn(
    "(f) a REAL run whose record chooses checkpoint with a candidate unopened is REFUSED — and it goes on to finish",
    gated.stopReason === "finished" &&
      gated.refusals === 1 &&
      gated.refusalLimit === 2 &&
      gated.named.includes("https://www.thecreativeindependent.com"),
    JSON.stringify(gated),
  );
  checkFn(
    "(f) reverted, the SAME run ends `incomplete` at that same checkpoint with zero refusals — the measured pre-change behaviour",
    revertedArm.stopReason === "incomplete" &&
      revertedArm.refusals === 0 &&
      /Resumable model-owned checkpoint/.test(revertedArm.summary),
    JSON.stringify(revertedArm),
  );
}

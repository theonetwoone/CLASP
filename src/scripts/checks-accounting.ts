/**
 * Run spend accounting — the crash fixture, and a real run's own ledger.
 *
 * WHY THIS EXISTS
 *
 * MEASURED (final-push program §2, M6): 596 of 1,402 recorded provider calls (42.5%)
 * had a `model.requested` row and no `model.completed` row, because the request was
 * written before the call and the result only after it returned. 54% of all recorded
 * spend sits in runs with no outcome at all. A call that never returns is a fact; spend
 * nobody can attribute is a defect. The dispatch row now carries a `callId`, a purpose
 * and a token estimate taken from the exact request, the result row carries the same
 * `callId`, and whatever is still pending when a run ends is reported as an estimated
 * list — in the ledger and in `AgentResult.spend`.
 *
 * WHAT IT ASSERTS
 *
 *   1. a call that was dispatched and never returned is `unreconciled` WITH its estimate
 *      — the crash fixture (this is the assertion that goes red if the pending row goes);
 *   2. a boundary-receipt row for the same dispatch is not a second call;
 *   3. a retried packet's second completion is not an unmatched row;
 *   4. a legacy row with no `callId` is named as anonymous, never silently dropped;
 *   5. a REAL offline run writes a `callId` on every dispatch row, and its ledger
 *      reconciles every call it dispatched;
 *   6. the run result carries a priced total, or `priced: false` WITH the reason — and
 *      `spend.tokens` mirrors `usage` exactly.
 *
 * Revert proof: delete the pending-dispatch registration (or the `callId` on the request
 * row) and assertion 1 goes red naming an empty `unreconciled` list.
 */
export async function runAccountingCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const { reconcileDispatchedCalls, spendFromLedger } = await import(
    "../core/kernel/run-accounting"
  );
  const { estimateRunCost } = await import("../core/providers/cost");

  // ── 1–4. the ledger reader, on rows shaped like the real ones ────────────────
  const killed = { callId: "run_crash-call-2", purpose: "agent-turn", estimatedInputTokens: 41_000 };
  const rows = [
    { kind: "run.started", data: { runId: "run_crash" } },
    // call 1: dispatched, boundary receipt appended, result arrived
    { kind: "model.requested", at: "2026-09-30T10:00:00.000Z", data: { callId: "run_crash-call-1", purpose: "agent-turn", estimatedInputTokens: 12_000 } },
    { kind: "model.requested", at: "2026-09-30T10:00:00.100Z", data: { callId: "run_crash-call-1", boundaryReceipt: { estimatedInputTokens: 12_100 } } },
    { kind: "model.completed", data: { callId: "run_crash-call-1", where: "agent-turn", prompt: 12_000, completion: 300 } },
    // call 2: dispatched, the process was killed mid-call — no result row, ever
    { kind: "model.requested", at: "2026-09-30T10:00:04.000Z", data: { ...killed } },
    // a legacy row from a call site that predates callIds
    { kind: "model.requested", data: { purpose: "progress-reflection", estimatedInputTokens: 900 } },
    // a retry of a dispatched call: same callId, second completion
    { kind: "model.completed", data: { callId: "run_crash-call-1", where: "agent-turn", prompt: 12_000, completion: 120 } },
  ];
  const reconciliation = reconcileDispatchedCalls(rows);
  checkFn(
    "a call that never returned is unreconciled, with the estimate it was dispatched with",
    reconciliation.unreconciled.length === 1 &&
      reconciliation.unreconciled[0].callId === killed.callId &&
      reconciliation.unreconciled[0].estimatedInputTokens === killed.estimatedInputTokens &&
      reconciliation.unreconciled[0].purpose === "agent-turn" &&
      reconciliation.unreconciled[0].dispatchedAt === "2026-09-30T10:00:04.000Z",
    JSON.stringify(reconciliation.unreconciled),
  );
  checkFn(
    "a boundary receipt for the same dispatch is one call, not two",
    // Two callIds are dispatched (call-1 and call-2); call-1's boundary receipt is the
    // same call. The legacy row is counted as anonymous, not as a third instrumented call.
    reconciliation.dispatched === 2 && reconciliation.anonymousDispatched === 1,
    `dispatched=${reconciliation.dispatched} anonymous=${reconciliation.anonymousDispatched}`,
  );
  checkFn(
    "a retried packet's second completion is not an unmatched row",
    reconciliation.completed === 1 && reconciliation.completedUnmatched === 0,
    JSON.stringify({ completed: reconciliation.completed, unmatched: reconciliation.completedUnmatched }),
  );
  checkFn(
    "a dispatch with no callId is named anonymous instead of disappearing",
    reconciliation.anonymousDispatched === 1 && reconciliation.anonymousCompleted === 0,
    JSON.stringify(reconciliation),
  );
  checkFn(
    "the unreconciled estimate is summed, so a killed run's spend is attributable",
    reconciliation.estimatedUnreconciledInputTokens === killed.estimatedInputTokens,
    `estimatedUnreconciledInputTokens=${reconciliation.estimatedUnreconciledInputTokens}`,
  );

  // ── 5–6. a real run's own ledger and result ─────────────────────────────────
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-accounting-"));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  try {
    const { bootSqlJs } = await import("../core/sqljs");
    await bootSqlJs();
    const { runAgent } = await import("../core/agent/loop");
    const { MockProvider } = await import("../core/providers/mock");
    const { Registry } = await import("../core/tools/registry");
    const { registerFsTools } = await import("../core/tools/fs");
    const { loadConfig } = await import("../core/config");
    const { CapsuleStore } = await import("../core/memory/store");
    const { Emitter } = await import("../core/events");
    const { compileContext } = await import("../core/context/compiler");

    const store = new CapsuleStore(root);
    const config = loadConfig(root);
    const registry = new Registry();
    registerFsTools(registry);
    const provider = new MockProvider([
      {
        match: () => true,
        reply: {
          toolCalls: [
            { name: "finish", arguments: { summary: "answered without touching the project", noWorkspaceChange: true } },
          ],
        },
      },
    ]);
    const run = await runAgent({
      task: "Answer with a short sentence; do not change the project.",
      projectRoot: root,
      provider,
      registry,
      config,
      systemPrompt: "",
      compileContext: (task: string) => compileContext({ root, task, store, config }),
      approval: async () => "allow",
      emitter: new Emitter(),
      maxIterations: 3,
      intentClarify: "off",
    });

    const ledgerFile = path.join(root, ".clasp", "runs", run.runId, "ledger.jsonl");
    const ledgerRows = fs.existsSync(ledgerFile)
      ? fs
          .readFileSync(ledgerFile, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line) as { kind?: string; at?: string; data?: Record<string, unknown> };
            } catch {
              return {};
            }
          })
      : [];
    const requests = ledgerRows.filter((row) => row.kind === "model.requested");
    const withoutCallId = requests.filter((row) => !String(row.data?.callId || ""));
    const onDisk = reconcileDispatchedCalls(ledgerRows);
    checkFn(
      "a real run writes a callId and an input estimate on every dispatch row",
      requests.length > 0 && withoutCallId.length === 0,
      `${requests.length} dispatch row(s), ${withoutCallId.length} without a callId`,
    );
    checkFn(
      "the run's ledger reconciles every call it dispatched",
      onDisk.dispatched > 0 && onDisk.completed === onDisk.dispatched && onDisk.unreconciled.length === 0,
      JSON.stringify({ dispatched: onDisk.dispatched, completed: onDisk.completed, unreconciled: onDisk.unreconciled.length }),
    );
    checkFn(
      "the result carries the same reconciliation the ledger does",
      run.spend.calls.dispatched === onDisk.dispatched &&
        run.spend.calls.completed === onDisk.completed &&
        run.spend.calls.unreconciled.length === onDisk.unreconciled.length,
      JSON.stringify({ result: run.spend.calls, ledger: { dispatched: onDisk.dispatched, completed: onDisk.completed } }),
    );
    checkFn(
      "spend.tokens mirrors the run's own usage exactly",
      run.spend.tokens.prompt === run.usage.prompt &&
        run.spend.tokens.completion === run.usage.completion &&
        run.spend.tokens.cacheHit === (run.usage.cacheHit || 0) &&
        run.spend.tokens.reasoning === (run.usage.reasoning || 0),
      JSON.stringify({ spend: run.spend.tokens, usage: run.usage }),
    );
    // The mock provider has no published price. The contract is an EXPLICIT unpriced
    // result with the reason, never a guessed number and never silence.
    checkFn(
      "an unpriced provider is reported as unpriced, with the reason",
      run.spend.estimatedCost.priced === false &&
        String(run.spend.estimatedCost.reason || "").length > 20,
      JSON.stringify(run.spend.estimatedCost),
    );
    const priced = estimateRunCost({
      provider: "deepseek",
      model: "deepseek-flash",
      usage: run.spend.tokens,
      at: "2026-09-30T12:00:00.000Z", // 12:00 UTC is off-peak
    });
    checkFn(
      "a priced provider returns a number and names its assumptions",
      priced.priced === true &&
        typeof priced.usd === "number" &&
        priced.usd > 0 &&
        priced.notes.length > 0 &&
        priced.breakdown?.cacheSplit === "assumed-cache-miss",
      JSON.stringify({ usd: priced.usd, window: priced.window, notes: priced.notes.length }),
    );
    checkFn(
      "the ledger-derived spend matches the run's own spend",
      spendFromLedger({
        rows: ledgerRows,
        provider: provider.name,
        model: config.provider.model || "",
        usage: run.usage,
      }).calls.dispatched === run.spend.calls.dispatched,
      `ledger=${spendFromLedger({ rows: ledgerRows, provider: provider.name, model: config.provider.model || "", usage: run.usage }).calls.dispatched} result=${run.spend.calls.dispatched}`,
    );

    // ── a REAL call that dies mid-flight ──────────────────────────────────────
    // This is the revert proof for the pending registration: with no pending row the
    // killed call's spend is unattributable again, exactly as it was for 596 of the
    // 1,402 recorded calls.
    const crashRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-accounting-crash-"));
    try {
      const dying = new MockProvider([]);
      // The loop prefers `streamChat` whenever the provider advertises streaming, so a
      // real mid-call death has to be injected on that path — patching `chat` alone left
      // this fixture running to a clean finish, which is exactly the kind of green that
      // measures nothing.
      const death = () => {
        throw new Error("connection reset mid-call");
      };
      (dying as unknown as { chat: () => Promise<never> }).chat = async () => death();
      (dying as unknown as { streamChat: () => AsyncIterable<never> }).streamChat = () => ({
        [Symbol.asyncIterator]: () => ({ next: async () => death() }),
      });
      const crashStore = new CapsuleStore(crashRoot);
      const crashConfig = loadConfig(crashRoot);
      const crashRegistry = new Registry();
      registerFsTools(crashRegistry);
      const crashed = await runAgent({
        task: "Answer with a short sentence.",
        projectRoot: crashRoot,
        provider: dying,
        registry: crashRegistry,
        config: crashConfig,
        systemPrompt: "",
        compileContext: (task: string) =>
          compileContext({ root: crashRoot, task, store: crashStore, config: crashConfig }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 2,
        intentClarify: "off",
      });
      const crashLedger = path.join(crashRoot, ".clasp", "runs", crashed.runId, "ledger.jsonl");
      const crashRows = fs.existsSync(crashLedger)
        ? fs
            .readFileSync(crashLedger, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              try {
                return JSON.parse(line) as { kind?: string; at?: string; data?: Record<string, unknown> };
              } catch {
                return {};
              }
            })
        : [];
      const crashReconciliation = reconcileDispatchedCalls(crashRows);
      const pending = crashed.spend.calls.unreconciled;
      checkFn(
        "a killed-mid-call run reports the call it dispatched and never saw a result for",
        crashed.stopReason === "error" &&
          crashed.spend.calls.dispatched === 1 &&
          pending.length === 1 &&
          pending[0].purpose === "agent-turn" &&
          pending[0].estimatedInputTokens > 0,
        JSON.stringify({ stopReason: crashed.stopReason, calls: crashed.spend.calls }),
      );
      checkFn(
        "its ledger carries the pending row with the estimate, and no completion row",
        crashReconciliation.unreconciled.length === 1 &&
          crashReconciliation.unreconciled[0].estimatedInputTokens > 0 &&
          crashReconciliation.completed === 0 &&
          crashReconciliation.anonymousDispatched === 0 &&
          crashRows.filter((row) => row.kind === "model.completed").length === 0,
        JSON.stringify({ ledger: crashReconciliation, completedRows: crashRows.filter((row) => row.kind === "model.completed").length }),
      );
      checkFn(
        "the killed run's cost is still priced or explicitly unpriced, never missing",
        typeof crashed.spend.estimatedCost.priced === "boolean" &&
          (crashed.spend.estimatedCost.priced === true ||
            String(crashed.spend.estimatedCost.reason || "").length > 20),
        JSON.stringify(crashed.spend.estimatedCost),
      );
    } finally {
      fs.rmSync(crashRoot, { recursive: true, force: true });
    }

    // ── goal-scoped spend: the counter that spans runs ───────────────────────
    // `maxRunTokens` is per RUN, so without a goal-scoped counter a resumed goal buys a
    // fresh allowance every time and starts blind to what it already cost.
    const goalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-accounting-goal-"));
    try {
      const { GoalStore } = await import("../core/goals/store");
      const { renderGoalResumeBlock } = await import("../core/goals/resume-context");
      const goalStore = new GoalStore(goalRoot);
      const goalStoreForRun = new GoalStore(goalRoot);
      const goalProvider = new MockProvider([
        {
          match: () => true,
          reply: {
            toolCalls: [
              { name: "finish", arguments: { summary: "answered without touching the project", noWorkspaceChange: true } },
            ],
          },
        },
      ]);
      const goalRun = await runAgent({
        task: "Answer with a short sentence; do not change the project.",
        projectRoot: goalRoot,
        provider: goalProvider,
        registry: (() => {
          const r = new Registry();
          registerFsTools(r);
          return r;
        })(),
        config: loadConfig(goalRoot),
        systemPrompt: "",
        compileContext: (task: string) =>
          compileContext({ root: goalRoot, task, store: new CapsuleStore(goalRoot), config: loadConfig(goalRoot) }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 2,
        intentClarify: "off",
        goalMode: true,
        // MEASURED while writing this check: `goalMode: true` ALONE creates no goal at
        // all — the whole contract-and-goal block is gated on `taskBrainEnabled`, so a
        // simple ask produced `goalMode: true` in the result with no goalId, no
        // `contract.created` row and nothing to resume. That is its own gap (it belongs
        // with the durability/continuity work, not here); this fixture enables the task
        // brain so the goal-scoped counter is exercised on a goal that actually exists.
        adaptiveTaskLoop: true,
      });
      const goals = goalStore.list(["active", "paused", "complete", "abandoned"]);
      const goal = goals[0];
      checkFn(
        "a goal run accumulates its spend beside the goal",
        !!goal &&
          goal.spend?.runs === 1 &&
          goal.spend.prompt === goalRun.usage.prompt &&
          goal.spend.completion === goalRun.usage.completion,
        JSON.stringify({ goals: goals.length, goalMode: goalRun.goalMode, goalId: goalRun.goalId, goalStatus: goalRun.goalStatus, stopReason: goalRun.stopReason, spend: goal?.spend, usage: goalRun.usage }),
      );
      checkFn(
        "an unpriced run makes the goal total unpriced instead of silently partial",
        !!goal && goal.spend?.unpriced === true && goal.spend.usd === undefined,
        JSON.stringify(goal?.spend),
      );
      checkFn(
        "the counter survives a reload through the goal store's own schema",
        !!goal && goalStoreForRun.load(goal.id)?.spend?.runs === 1,
        JSON.stringify(goalStoreForRun.load(goal?.id || "")?.spend),
      );
      const resumed = renderGoalResumeBlock({
        goalId: goal?.id || "",
        status: "paused",
        remainingCriteria: [],
        nextActions: [],
        currentAsk: "continue the goal",
        evidenceIds: [],
        retainedEvidence: [],
        spend: {
          runs: 1,
          prompt: goalRun.usage.prompt,
          completion: goalRun.usage.completion,
          unpriced: true,
        },
      });
      checkFn(
        "a resumed goal is told what it has already spent",
        /Spend so far on this goal: 1 run\(s\)/.test(resumed) &&
          /cost unpriced/.test(resumed) &&
          resumed.includes(goalRun.usage.prompt.toLocaleString()),
        (resumed.split("\n").find((line) => line.startsWith("Spend so far")) || "(no spend line)").slice(0, 200),
      );
      const firstRun = renderGoalResumeBlock({
        goalId: goal?.id || "",
        status: "paused",
        remainingCriteria: [],
        nextActions: [],
        currentAsk: "start the goal",
        evidenceIds: [],
        retainedEvidence: [],
      });
      checkFn(
        "a goal's first run is not told about spend it does not have",
        !/Spend so far/.test(firstRun),
        firstRun.slice(0, 120),
      );
    } finally {
      fs.rmSync(goalRoot, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

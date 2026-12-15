/**
 * Phase 7 — DURABILITY AND CONTINUITY.
 *
 * WHY THIS EXISTS
 *
 * Goal Mode's promise is that the work is a durable unit: a goal record exists, it survives the
 * process, a later session can resume it, and a run that dies leaves a terminal state behind rather
 * than an orphan. The phase opened on a MEASURED gap, already recorded at `checks-accounting.ts:328`:
 * **`goalMode: true` alone created no goal at all.** The store was opened, and the only
 * `goalStore.create` call sat inside `if (taskBrainEnabled)`, so a simple ask with Goal Mode on
 * produced `goalMode: true` in the result with no `goalId`, no `contract.created` row and nothing a
 * later session could resume.
 *
 * WHAT THIS ASSERTS (7a)
 *
 *   (a) `goalMode: true` with the adaptive task brain OFF records exactly one goal, the result
 *       carries its id, the row survives a reload through the goal store's own schema, and the goal
 *       is closed `paused` **with a reason** — nothing graded its criteria, so calling it complete
 *       would be an unverified claim;
 *   (b) the run still FINISHES: a goal row is durability, not a new gate;
 *   (c) a run without `goalMode` records no goal at all (the switch means what it says);
 *   (d) the brain path is unchanged — one goal, and `complete` when its criteria were satisfied.
 *
 * The revert switch `CLASP_REVERT_GOAL_MODE_RECORD=1` lives inside the creation block, so (a)
 * reddens and the rest do not.
 */

import fs from "fs";
import os from "os";
import path from "path";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

export async function runContinuityCheck(checkFn: CheckFn): Promise<void> {
  const { runAgent } = await import("../core/agent/loop");
  const { Registry } = await import("../core/tools/registry");
  const { registerFsTools } = await import("../core/tools/fs");
  const { MockProvider } = await import("../core/providers/mock");
  const { Emitter } = await import("../core/events");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { compileContext } = await import("../core/context/compiler");
  const { GoalStore } = await import("../core/goals/store");
  const { RunLedger } = await import("../core/kernel/run-ledger");

  const roots: string[] = [];
  const makeRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-7a-"));
    roots.push(root);
    return root;
  };

  /**
   * The goal store writes under `claspHome()` (`~/.clasp/goals/<project>`), which is OUTSIDE the
   * workspace and read-only under this harness's sandbox — MEASURED: the first version of this group
   * died with `EPERM: mkdir 'C:\Users\example-user\.clasp\goals\…'`. `CLASP_HOME` exists precisely so tests
   * stay hermetic (`paths.ts`), so the whole group runs against a temporary home and the real one is
   * restored afterwards.
   */
  const realHome = process.env.CLASP_HOME;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-7a-home-"));
  process.env.CLASP_HOME = tempHome;

  /** A run that answers without touching the project and finishes immediately. */
  const answerRun = async (root: string, opts: { goalMode?: boolean; adaptiveTaskLoop?: boolean }) => {
    const provider = new MockProvider([
      {
        match: () => true,
        reply: {
          toolCalls: [
            {
              name: "finish",
              arguments: { summary: "Answered in one sentence without touching the project.", noWorkspaceChange: true },
            },
          ],
        },
      },
    ]);
    const registry = new Registry();
    registerFsTools(registry);
    const config = loadConfig(root);
    return runAgent({
      task: "Answer with a short sentence; do not change the project.",
      projectRoot: root,
      provider,
      registry,
      config,
      systemPrompt: "",
      compileContext: (task: string) => compileContext({ root, task, store: new CapsuleStore(root), config }),
      approval: async () => "allow",
      emitter: new Emitter(),
      maxIterations: 2,
      intentClarify: "off",
      ...(opts.goalMode ? { goalMode: true as const } : {}),
      ...(opts.adaptiveTaskLoop ? { adaptiveTaskLoop: true as const } : {}),
    });
  };

  try {
    // ── (a)/(b) Goal Mode without the task brain ────────────────────────────────────────────────
    const plainRoot = makeRoot();
    const plain = await answerRun(plainRoot, { goalMode: true });
    const plainStore = new GoalStore(plainRoot);
    const plainGoals = plainStore.list(["active", "paused", "complete", "abandoned"]);
    const recorded = plain.goalId ? plainStore.load(plain.goalId) : null;
    checkFn(
      "7a: goal Mode records a goal even with the task brain off — a resume handle, not a silent no-op",
      plain.goalMode === true &&
        !!plain.goalId &&
        plainGoals.length === 1 &&
        plainGoals[0]?.id === plain.goalId &&
        // It must survive a fresh read through the store's own schema, or it is not durable.
        !!recorded &&
        recorded.id === plain.goalId &&
        recorded.projectRoot === path.resolve(plainRoot) &&
        recorded.contract.objective.length > 0 &&
        recorded.status === "paused" &&
        plain.goalStatus === "paused",
      JSON.stringify({
        goalMode: plain.goalMode,
        goalId: plain.goalId,
        goalStatus: plain.goalStatus,
        goals: plainGoals.length,
        loaded: !!recorded,
        objective: recorded?.contract.objective?.slice(0, 80),
      }),
    );
    checkFn(
      "7a: a paused goal says WHY, and the run itself still finished",
      // The reason is what makes `paused` honest: nothing graded the criteria.
      !!recorded &&
        recorded.nextActions.some((action) => /never graded|task brain off/i.test(action)) &&
        plain.stopReason === "finished",
      JSON.stringify({ nextActions: recorded?.nextActions?.slice(0, 2), stopReason: plain.stopReason }),
    );

    // ── (c) the switch means what it says ───────────────────────────────────────────────────────
    const offRoot = makeRoot();
    const off = await answerRun(offRoot, {});
    const offGoals = new GoalStore(offRoot).list(["active", "paused", "complete", "abandoned"]);
    checkFn(
      "7a: without goal Mode nothing is recorded — the flag is what creates the goal",
      off.goalMode !== true && offGoals.length === 0,
      JSON.stringify({ goalMode: off.goalMode, goals: offGoals.length }),
    );

    // ── (d) the brain path is unchanged ─────────────────────────────────────────────────────────
    const brainRoot = makeRoot();
    const brain = await answerRun(brainRoot, { goalMode: true, adaptiveTaskLoop: true });
    const brainGoals = new GoalStore(brainRoot).list(["active", "paused", "complete", "abandoned"]);
    checkFn(
      "7a: with the task brain ON the goal still records once, and a graded run can reach complete",
      brain.goalMode === true &&
        !!brain.goalId &&
        brainGoals.length === 1 &&
        brainGoals[0]?.id === brain.goalId &&
        ["complete", "paused"].includes(String(brain.goalStatus)),
      JSON.stringify({
        goalId: brain.goalId,
        goalStatus: brain.goalStatus,
        goals: brainGoals.length,
        stopReason: brain.stopReason,
      }),
    );
    // ── (e)/(f) 7b — the delegation coverage map outlives the session ───────────────────────────
    //
    // `delegatedCoverage` is per-process: it stops ONE run buying the same unit group twice, and it
    // did that job. A resumed run started with an empty map, so every unit a previous session's
    // children had already returned was re-dispatched and re-bought — the phase-7 target's "must not
    // re-dispatch a covered unit". The handles are already durable and carry `units`.
    const priorRoot = makeRoot();
    const { registerChildHandle, coveredUnitsFromChildHandles } = await import("../core/agent/depth-handle");
    const priorParent = "run_prior_session";
    const acceptedView = {
      schemaVersion: 1 as const,
      handle: `child:${priorParent}_b1_pkg1`,
      runId: `${priorParent}_b1_pkg1`,
      parentRunId: priorParent,
      role: "analyze" as const,
      goal: "Map the tide-chart fixture",
      units: ["src/chart.ts", "src/legend.ts"],
      stopReason: "finished",
      accepted: true,
      blocked: false,
      B0: "when mapping the fixture",
      B1: "read before writing",
      B2: "1. read\n2. report",
      B3: "• one scar",
      exact: [],
      evidenceRefs: [],
      openQuestions: [],
      bodyDir: `.clasp/runs/${priorParent}_b1_pkg1/bodies`,
      writtenBy: "host" as const,
      writtenAt: "2026-10-01T10:00:00.000Z",
    };
    const deadView = {
      ...acceptedView,
      handle: `child:${priorParent}_b1_pkg2`,
      runId: `${priorParent}_b1_pkg2`,
      units: ["src/never-returned.ts"],
      accepted: false,
      blocked: true,
      stopReason: "error",
    };
    registerChildHandle(priorRoot, acceptedView);
    registerChildHandle(priorRoot, deadView);
    const seeded = coveredUnitsFromChildHandles(priorRoot, [priorParent]);
    checkFn(
      "7b: a prior session's ACCEPTED packages seed the units they already returned",
      seeded.length === 2 &&
        seeded.some((entry) => entry.unit === "src/chart.ts" && entry.runId === acceptedView.runId) &&
        seeded.some((entry) => entry.unit === "src/legend.ts"),
      JSON.stringify({ seeded }),
    );
    checkFn(
      "7b: a package that DIED seeds nothing — coverage must never suppress work nobody returned",
      // The map is written from accepted results alone; a handle exists for a failed child too, and
      // seeding from it would refuse a legitimate re-dispatch.
      !seeded.some((entry) => entry.unit === "src/never-returned.ts") &&
        coveredUnitsFromChildHandles(priorRoot, ["run_that_never_existed"]).length === 0,
      JSON.stringify({ units: seeded.map((entry) => entry.unit), unknownRun: coveredUnitsFromChildHandles(priorRoot, ["run_nope"]).length }),
    );

    // ── (h)/(i) 7c — what a RESUMED goal run is actually told ───────────────────────────────────
    //
    // The goal record persists bounded evidence bodies precisely so a resume can be meaningful
    // (`GoalRecordSchema.evidence`: "Bounded evidence bodies needed to make evidenceRefs meaningful
    // after a resume"). The resume block has a `Retained evidence bodies:` section — but its call
    // site fed it from THIS run's `taskEvidence`, which at compile time is what this run has observed
    // (nothing). So a resumed session was told the objective, the remaining criteria and the spend,
    // and NOT what the previous session had already established.
    const priorMarker = "notes.txt holds the tide-chart palette decision: deep teal, no gradients";
    const sessionRoot = makeRoot();
    fs.writeFileSync(path.join(sessionRoot, "notes.txt"), `${priorMarker}\n`, "utf8");

    const firstProvider = new MockProvider([
      {
        match: (message: { role?: string; name?: string }) => message.role === "user",
        reply: { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
      },
      {
        match: (message: { role?: string; name?: string }) => message.role === "tool" && message.name === "read_file",
        reply: {
          toolCalls: [
            {
              name: "finish",
              arguments: {
                summary: "Read the palette decision and recorded it.",
                verified: "read_file confirmed notes.txt",
                noWorkspaceChange: true,
              },
            },
          ],
        },
      },
    ]);
    const firstRegistry = new Registry();
    registerFsTools(firstRegistry);
    const firstConfig = loadConfig(sessionRoot);
    const firstSession = await runAgent({
      task: "Read notes.txt and record the palette decision.",
      projectRoot: sessionRoot,
      provider: firstProvider,
      registry: firstRegistry,
      config: firstConfig,
      systemPrompt: "",
      compileContext: (task: string) => compileContext({ root: sessionRoot, task, store: new CapsuleStore(sessionRoot), config: firstConfig }),
      approval: async () => "allow",
      emitter: new Emitter(),
      maxIterations: 4,
      intentClarify: "off",
      goalMode: true,
      adaptiveTaskLoop: true,
    });
    const sessionStore = new GoalStore(sessionRoot);
    const sessionGoal = firstSession.goalId ? sessionStore.load(firstSession.goalId) : null;
    checkFn(
      "7c: a goal persists bounded evidence bodies, so a resume has something to be told",
      !!sessionGoal &&
        (sessionGoal.evidence || []).some((entry) => String(entry.detail || "").includes("tide-chart palette decision")),
      JSON.stringify({
        goalId: firstSession.goalId,
        stopReason: firstSession.stopReason,
        evidence: (sessionGoal?.evidence || []).length,
        detail: String(sessionGoal?.evidence?.[0]?.detail || "").slice(0, 90),
        refs: (sessionGoal?.evidenceRefs || []).length,
      }),
    );

    // Session 2 resumes the same goal and captures every message the provider is handed.
    const captured: Array<Array<{ role?: string; content?: string }>> = [];
    const resumeProvider = {
      name: "openai",
      capabilities: () => ({ streaming: false, nativeTools: true, vision: false }),
      estimateTokens: (text: string) => Math.ceil(text.length / 4),
      chat: async (messages: Array<{ role?: string; content?: string }>) => {
        captured.push(messages);
        return {
          text: "",
          toolCalls: [
            {
              name: "finish",
              arguments: { summary: "Continued from the recorded palette decision.", noWorkspaceChange: true },
            },
          ],
          usage: { prompt: 1, completion: 1 },
        };
      },
    };
    const resumeRegistry = new Registry();
    registerFsTools(resumeRegistry);
    const resumeConfig = loadConfig(sessionRoot);
    const secondSession = await runAgent({
      task: "Continue the tide-chart goal using what the previous session established.",
      projectRoot: sessionRoot,
      provider: resumeProvider as never,
      registry: resumeRegistry,
      config: resumeConfig,
      systemPrompt: "",
      compileContext: (task: string) =>
        compileContext({ root: sessionRoot, task, store: new CapsuleStore(sessionRoot), config: resumeConfig }),
      approval: async () => "allow",
      emitter: new Emitter(),
      maxIterations: 2,
      intentClarify: "off",
      goalMode: true,
      goalId: firstSession.goalId,
      adaptiveTaskLoop: true,
    });
    const systemMessages = captured.map((messages) => String(messages[0]?.content || ""));
    const resumeBlock = systemMessages.find((content) => content.includes("ACTIVE GOAL CHECKPOINT")) || "";
    checkFn(
      "7c: the resumed run is TOLD what the previous session established — the goal's own evidence, in the block",
      // This is the precondition of "re-execute zero satisfied units": a run that is not told what was
      // already observed has no way to avoid re-acquiring it. The block must carry the EVIDENCE BODY,
      // not a bare id — the render's own fallback line says a bare legacy id is not proof.
      resumeBlock.includes("notes.txt holds the tide-chart palette decision") ||
        /Retained evidence bodies:[\s\S]{0,400}notes\.txt/.test(resumeBlock),
      JSON.stringify({
        resumed: secondSession.goalId === firstSession.goalId,
        blockChars: resumeBlock.length,
        hasMarker: resumeBlock.includes("notes.txt holds the tide-chart palette decision"),
        stopReason: secondSession.stopReason,
        retainedSection: resumeBlock.slice(resumeBlock.indexOf("Retained evidence bodies:"), resumeBlock.indexOf("Retained evidence bodies:") + 160),
      }),
    );

    // The rehydration above is why the 7c checks exist: `taskEvidence` is seeded from
    // `activeGoal.evidence` (loop.ts:2480) BEFORE the resume block is rendered, so the previous
    // session's bodies reach the run. MEASURED while writing this — the first version of the fixture
    // asserted a defect that was not there, and the measurement is what corrected it.
    void resumeBlock;

    // ── (j) 7d — a run that DIES must not leave its goal behind as `active` ──────────────────────
    //
    // The terminal goal block runs at the end of the normal flow. A run that never reaches it leaves
    // the goal it just created sitting `active` — an orphan record that claims work is in progress
    // when nothing is, and that a later session resumes believing a live run owns it.
    const crashRoot = makeRoot();
    const crashProvider = {
      name: "openai",
      capabilities: () => ({ streaming: false, nativeTools: true, vision: false }),
      estimateTokens: (text: string) => Math.ceil(text.length / 4),
      chat: async () => {
        throw new Error("fixture: provider transport died mid-run");
      },
    };
    const crashRegistry = new Registry();
    registerFsTools(crashRegistry);
    const crashConfig = loadConfig(crashRoot);
    let crashError = "";
    let crashStopReason = "";
    try {
      const crashRun = await runAgent({
        task: "Start the tide-chart goal; the provider will die.",
        projectRoot: crashRoot,
        provider: crashProvider as never,
        registry: crashRegistry,
        config: crashConfig,
        systemPrompt: "",
        compileContext: (task: string) =>
          compileContext({ root: crashRoot, task, store: new CapsuleStore(crashRoot), config: crashConfig }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 2,
        intentClarify: "off",
        goalMode: true,
        adaptiveTaskLoop: true,
      });
      crashStopReason = String(crashRun.stopReason || "");
    } catch (error) {
      crashError = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
    }
    const crashGoals = new GoalStore(crashRoot).list(["active", "paused", "complete", "abandoned"]);
    const crashGoal = crashGoals[0];
    checkFn(
      "7d: a run that dies does not leave an `active` goal orphan — and the pause SAYS WHY",
      // MEASURED before the fix: the status was already `paused`, but `nextActions` was EMPTY, so a
      // crashed run's goal was indistinguishable from one a deliberate stop left behind. The reason is
      // the durable part — it is what a later session reads to decide whether to resume.
      crashGoals.length === 1 &&
        crashGoal?.status === "paused" &&
        crashGoal.nextActions.some((action) => /stopReason=error/.test(action) && /resume/i.test(action)),
      JSON.stringify({
        thrown: crashError,
        stopReason: crashStopReason,
        status: crashGoal?.status,
        nextActions: crashGoal?.nextActions?.slice(0, 2),
      }),
    );

    // ── (k) 7e — a resumed run is not blind, and a re-acquisition is COUNTED ────────────────────
    //
    // The acceptance's literal first half is "must re-execute ZERO satisfied units". Before this, the
    // run's own `workingSet.inspected` started empty for every run, so a second read of a path an
    // earlier session had already acquired merged silently into the carried entry and looked exactly
    // like new work — the property was unmeasurable, not merely unmet.
    const carryGoal = sessionGoal;
    checkFn(
      "7e: the goal records the paths it inspected, so a later session can be told what was acquired",
      !!carryGoal &&
        (carryGoal.inspected || []).some((entry) => entry.path === "notes.txt") &&
        (carryGoal.inspected || []).some((entry) => /^[a-f0-9]{64}$/i.test(String(entry.sha256 || ""))),
      JSON.stringify({ goalId: firstSession.goalId, inspected: (carryGoal?.inspected || []).slice(0, 3) }),
    );

    const carryRoot = makeRoot();
    fs.writeFileSync(path.join(carryRoot, "notes.txt"), "the palette decision: deep teal, no gradients\n", "utf8");
    const setupRegistry = new Registry();
    registerFsTools(setupRegistry);
    const setupConfig = loadConfig(carryRoot);
    const setupProvider = new MockProvider([
      {
        match: (message: { role?: string; name?: string }) => message.role === "user",
        reply: { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
      },
      {
        match: (message: { role?: string; name?: string }) => message.role === "tool" && message.name === "read_file",
        reply: {
          toolCalls: [
            { name: "finish", arguments: { summary: "Read and recorded.", verified: "read_file confirmed notes.txt" } },
          ],
        },
      },
    ]);
    const setupRun = await runAgent({
      task: "Read notes.txt and record the palette decision.",
      projectRoot: carryRoot,
      provider: setupProvider,
      registry: setupRegistry,
      config: setupConfig,
      systemPrompt: "",
      compileContext: (task: string) =>
        compileContext({ root: carryRoot, task, store: new CapsuleStore(carryRoot), config: setupConfig }),
      approval: async () => "allow",
      emitter: new Emitter(),
      maxIterations: 4,
      intentClarify: "off",
      goalMode: true,
      adaptiveTaskLoop: true,
    });
    const carryGoalRecord = setupRun.goalId ? new GoalStore(carryRoot).load(setupRun.goalId) : null;

    // Session 2 re-reads the SAME path. With the carry, that read must be recorded as a re-acquisition.
    const carryEvents: Array<{ type?: string; data?: Record<string, unknown> }> = [];
    const carryEmitter = new Emitter();
    carryEmitter.on((event) => carryEvents.push(event as { type?: string; data?: Record<string, unknown> }));
    const reReadProvider = new MockProvider([
      {
        match: (message: { role?: string; name?: string }) => message.role === "user",
        reply: { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
      },
      {
        match: (message: { role?: string; name?: string }) => message.role === "tool" && message.name === "read_file",
        reply: {
          toolCalls: [
            {
              name: "finish",
              arguments: { summary: "Re-read the same file.", verified: "read_file confirmed notes.txt" },
            },
          ],
        },
      },
    ]);
    const reReadRegistry = new Registry();
    registerFsTools(reReadRegistry);
    const reReadConfig = loadConfig(carryRoot);
    const reReadRun = await runAgent({
      task: "Continue the goal. The previous session already read notes.txt.",
      projectRoot: carryRoot,
      provider: reReadProvider,
      registry: reReadRegistry,
      config: reReadConfig,
      systemPrompt: "",
      compileContext: (task: string) =>
        compileContext({ root: carryRoot, task, store: new CapsuleStore(carryRoot), config: reReadConfig }),
      approval: async () => "allow",
      emitter: carryEmitter,
      maxIterations: 4,
      intentClarify: "off",
      goalMode: true,
      goalId: setupRun.goalId,
      adaptiveTaskLoop: true,
    });
    // `LedgerRead` is a union: a repair-required read has no `events`, and that is a state, not a crash.
    const events: Array<{ kind?: string; data?: Record<string, unknown> }> = (() => {
      if (!reReadRun.runId) return [];
      try {
        const read = RunLedger.forRun(carryRoot, reReadRun.runId).read();
        return "events" in read ? (read.events as Array<{ kind?: string; data?: Record<string, unknown> }>) : [];
      } catch {
        return [];
      }
    })();
    const carriedRow = events.find(
      (event) => event.kind === "working_set.updated" && /carried .* inspected path/.test(String(event.data?.reason || "")),
    );
    const carriedPaths = ((carriedRow?.data?.workingSet as { inspected?: Array<{ path?: string }> } | undefined)?.inspected || []).map(
      (item) => item.path,
    );
    const reacquiredRow = events.find((event) => event.data?.kind === "inspected-already-known");
    checkFn(
      "7e: a resumed run starts from what the goal already inspected instead of an empty working set",
      !!carryGoalRecord &&
        (carryGoalRecord.inspected || []).some((entry) => entry.path === "notes.txt") &&
        !!carriedRow &&
        carriedPaths.includes("notes.txt"),
      JSON.stringify({
        resumedGoal: reReadRun.goalId === setupRun.goalId,
        carriedRow: !!carriedRow,
        carriedPaths,
      }),
    );
    checkFn(
      "7e: re-reading a carried path is RECORDED as a re-acquisition — the acceptance is now measurable",
      reacquiredRow?.data?.path === "notes.txt" &&
        Number(reacquiredRow?.data?.reacquisitions) >= 1 &&
        reacquiredRow?.data?.carriedFromGoal === setupRun.goalId,
      JSON.stringify({
        reacquired: reacquiredRow?.data,
        rows: events.filter((event) => event.data?.kind === "inspected-already-known").length,
      }),
    );

    // ── 7b source contract ──────────────────────────────────────────────────────────────────────
    // The session must actually USE the seed. Driving a live session to a delegate_tasks batch needs
    // the whole host, so this half is a source contract — stated as such, exactly like the handoff
    // wirings in phase 6.
    let sessionSource = "";
    try {
      sessionSource = fs.readFileSync(path.join(process.cwd(), "src", "main", "engine-session.ts"), "utf8");
    } catch {
      sessionSource = "";
    }
    const seedCallAt = sessionSource.indexOf("coveredUnitsFromChildHandles(root, [...seedParents])");
    const seedWindow = seedCallAt < 0 ? "" : sessionSource.slice(Math.max(0, seedCallAt - 1_600), seedCallAt + 400);
    checkFn(
      "7b: the session seeds its coverage map from the runs it continues — goal checkpoints and the continued run",
      // `continuedFromRunId` is the session's own memory of what it follows; a goal's checkpoints are
      // the durable record. Both, or a resumed session still forgets.
      seedCallAt > 0 &&
        /priorRunContinuityRunId/.test(seedWindow) &&
        /new GoalStore\(root\)\.load\(opts\.goalId\)/.test(seedWindow) &&
        /delegatedCoverage\.set\(entry\.unit/.test(sessionSource.slice(seedCallAt, seedCallAt + 400)) &&
        // The seed is inert without a switch at the call site: the revert proof lives inside
        // `coveredUnitsFromChildHandles`, where the checks above can falsify it.
        !/CLASP_REVERT_DELEGATION_COVERAGE_SEED/.test(seedWindow),
      JSON.stringify({
        seedCallAt,
        windowChars: seedWindow.length,
        usesContinuity: /priorRunContinuityRunId/.test(seedWindow),
        usesGoalCheckpoints: /new GoalStore\(root\)\.load\(opts\.goalId\)/.test(seedWindow),
      }),
    );
    // ── (n)/(o) 7f — the checkpoint journal survives a restart, and the sequence with it ────────
    //
    // MEASURED defects: `seq` was an in-memory counter starting at 0 per instance, so a restarted
    // process (or a new session on the same run) numbered its first snapshot `0001__…` AGAIN — the same
    // checkpoint filename — and `copyFileSync` overwrote the earlier snapshot, so a rollback after a
    // restart restored the wrong bytes while looking like it had worked. And the journal was
    // truncate-written, so an interrupted write left partial JSON that `readJournal` swallowed as `[]`,
    // losing EVERY entry rather than the interrupted one.
    const ckptRoot = makeRoot();
    const { CheckpointStore } = await import("../core/tools/checkpoints");
    const ckptRun = "run_7f";
    const ckptDir = path.join(ckptRoot, ".clasp", "checkpoints", ckptRun);
    fs.mkdirSync(ckptRoot, { recursive: true });
    fs.writeFileSync(path.join(ckptRoot, "notes.txt"), "version one\n", "utf8");
    const firstStore = new CheckpointStore(ckptRoot);
    const firstEntry = firstStore.snapshot(ckptRun, path.join(ckptRoot, "notes.txt"));
    const firstCheckpointPath = String(firstEntry.checkpoint || "");
    const firstCheckpointBytes = fs.readFileSync(firstCheckpointPath, "utf8");
    fs.writeFileSync(path.join(ckptRoot, "notes.txt"), "version two\n", "utf8");

    // A NEW instance — a restarted process, or a resumed session.
    const secondStore = new CheckpointStore(ckptRoot);
    const secondEntry = secondStore.snapshot(ckptRun, path.join(ckptRoot, "notes.txt"));
    const journalAfterRestart = JSON.parse(
      fs.readFileSync(path.join(ckptDir, "journal.json"), "utf8"),
    ) as Array<{ seq: number; checkpoint: string | null }>;
    checkFn(
      "7f: a restarted store CONTINUES the checkpoint sequence instead of reusing 0001",
      secondEntry.seq === firstEntry.seq + 1 &&
        secondEntry.checkpoint !== firstEntry.checkpoint &&
        // The earlier snapshot still holds what it held: this is the rollback target a restart used to
        // overwrite silently.
        fs.existsSync(firstCheckpointPath) &&
        fs.readFileSync(firstCheckpointPath, "utf8") === firstCheckpointBytes &&
        firstCheckpointBytes.includes("version one"),
      JSON.stringify({
        firstSeq: firstEntry.seq,
        secondSeq: secondEntry.seq,
        firstCheckpoint: path.basename(firstCheckpointPath),
        secondCheckpoint: path.basename(String(secondEntry.checkpoint || "")),
        firstBytes: firstCheckpointBytes.trim(),
        journalSeqs: journalAfterRestart.map((entry) => entry.seq),
      }),
    );

    // The journal must survive an interrupted write: block its own temp path and require the previous
    // COMPLETE list to still parse with every entry present.
    const beforeJournal = fs.readFileSync(path.join(ckptDir, "journal.json"), "utf8");
    const blockedJournalTemp = path.join(ckptDir, `journal.json.${process.pid}.tmp`);
    fs.mkdirSync(blockedJournalTemp, { recursive: true });
    let journalWriteThrew = false;
    try {
      new CheckpointStore(ckptRoot).snapshot(ckptRun, path.join(ckptRoot, "notes.txt"));
    } catch {
      journalWriteThrew = true;
    }
    const afterJournal = fs.readFileSync(path.join(ckptDir, "journal.json"), "utf8");
    fs.rmSync(blockedJournalTemp, { recursive: true, force: true });
    const parsedAfter = JSON.parse(afterJournal) as Array<{ seq: number }>;
    // The store must work again once the blockage is gone. Counted, not numbered: the sequence's own
    // continuity is check (n)'s business, so each 7f switch reddens its own check and nothing else.
    const recovered = new CheckpointStore(ckptRoot).snapshot(ckptRun, path.join(ckptRoot, "notes.txt"));
    const recoveredJournal = JSON.parse(
      fs.readFileSync(path.join(ckptDir, "journal.json"), "utf8"),
    ) as Array<{ seq: number }>;
    checkFn(
      "7f: an interrupted journal write leaves the previous COMPLETE journal, not a partial file",
      journalWriteThrew &&
        afterJournal === beforeJournal &&
        parsedAfter.length === journalAfterRestart.length &&
        recoveredJournal.length === parsedAfter.length + 1 &&
        recoveredJournal.some((entry) => entry.seq === recovered.seq),
      JSON.stringify({
        threw: journalWriteThrew,
        unchanged: afterJournal === beforeJournal,
        entries: parsedAfter.length,
        expectedEntries: journalAfterRestart.length,
        recoveredEntries: recoveredJournal.length,
      }),
    );
    // ── (p)/(q) 7g — Goal Mode is reachable from OUTSIDE the app (MCP) ──────────────────────────
    //
    // `engine-host.ts` has honoured `goalMode`/`goalId` in run params all along, but the MCP bridge's
    // `clasp_run_task` schema did not declare them — and zod strips undeclared keys, so an MCP caller
    // could not set them at all. The schema file's own principle: "a flag the caller cannot pass here
    // is a flag nobody can set from outside the app".
    const { RUN_TASK_INPUT_SCHEMA } = await import("../main/mcp-server");
    const schemaShape = RUN_TASK_INPUT_SCHEMA as unknown as Record<
      string,
      { safeParse: (value: unknown) => { success: boolean; data?: unknown }; describe?: unknown }
    >;
    const parsed = schemaShape.task && schemaShape.goalMode && schemaShape.goalId
      ? (await import("zod")).z.object(schemaShape as never).safeParse({
          task: "Continue the tide-chart goal.",
          readOnly: false,
          goalMode: true,
          goalId: "goal_7g",
        })
      : null;
    const parsedData = (parsed?.data || {}) as Record<string, unknown>;
    checkFn(
      "7g: clasp_run_task ACCEPTS goalMode and goalId — an undeclared flag is one no caller can set",
      parsed?.success === true &&
        parsedData.goalMode === true &&
        parsedData.goalId === "goal_7g" &&
        typeof schemaShape.goalMode?.describe === "function",
      JSON.stringify({ success: parsed?.success, goalMode: parsedData.goalMode, goalId: parsedData.goalId }),
    );
    // The MCP handler must actually hand them to the session; a declared field that is dropped on the
    // way through is the same defect one layer down. This half is a source contract (labelled as such):
    // driving an MCP client needs a transport this sandbox denies.
    let hostSource = "";
    try {
      hostSource = fs.readFileSync(path.join(process.cwd(), "src", "main", "engine-host.ts"), "utf8");
    } catch {
      hostSource = "";
    }
    const handlerAt = hostSource.indexOf("runTask: (task, opts) => {");
    const handlerWindow = handlerAt < 0 ? "" : hostSource.slice(handlerAt, handlerAt + 500);
    checkFn(
      "7g: the MCP run handler forwards them into the session, and the session reads them",
      handlerAt > 0 &&
        /\.\.\.runOpts/.test(handlerWindow) &&
        /s\.runTask\(task, \[\], \{/.test(handlerWindow) &&
        // The session's run options carry both fields, which is what the loop then reads.
        /goalMode\?: boolean;/.test(fs.readFileSync(path.join(process.cwd(), "src", "main", "engine-session.ts"), "utf8")),
      JSON.stringify({
        handlerAt,
        spreadsRunOpts: /\.\.\.runOpts/.test(handlerWindow),
        callsSession: /s\.runTask\(task, \[\], \{/.test(handlerWindow),
      }),
    );
  } finally {
    for (const root of roots) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // A fixture directory that cannot be removed must not fail the group.
      }
    }
    try {
      fs.rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // Same: the temporary home is disposable.
    }
    if (realHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = realHome;
  }
}

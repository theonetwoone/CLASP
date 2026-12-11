/**
 * The sufficiency ledger — what a run knows it does not yet know, as a run state.
 *
 * WHY THIS EXISTS
 *
 * `missing-fact` was already an expressible reflection decision and collapsed into the working
 * set's `nextAction` text, so a run that knew exactly what it was missing recorded it as prose
 * nothing read: the finish gates could not see it, and a run could close `incomplete` while its
 * own record named the fact it never acquired. The auditor's only word for "unsupported by
 * information" was `unverified` — the same word for "not checked" and "no evidence exists".
 *
 * WHAT IT ASSERTS (the phase's own acceptance list)
 *
 *   (a) a reflection that names a missing fact opens a ledger entry AND results in the named
 *       acquisition being stated to the model on the next turn;
 *   (b) an open entry denies finish, naming the question and the tool that closes it;
 *   (c) the recorded acquisition closes the entry and the SAME finish is then accepted;
 *   (d) no entry is closed by a tool call that did not run — a fabricated tool, a failed
 *       result or an empty evidence id closes nothing.
 *
 * Revert proof: drop the ledger read from the finish path (`sufficiencyFinishDenial` in
 * `loop.ts`) and (b) goes red; drop the `closeSufficiencyQuestions` call in
 * `recordTaskEvidence` and (c) goes red.
 */
export async function runSufficiencyCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const { closeSufficiencyQuestions, openSufficiencyQuestion, renderSufficiencyBlock, sufficiencyFinishDenial, viewSufficiency } =
    await import("../core/agent/sufficiency");
  const { createRunWorkingSet } = await import("../core/agent/working-set");

  // ── (d) the reader cannot be satisfied by a claim ───────────────────────────
  const opened = openSufficiencyQuestion([], {
    question: "what port does the managed llama server listen on?",
    target: "config",
    expectedEvidence: "the configured port",
    closingTool: "read_file",
    openedBy: "reflection",
    at: "2026-09-30T10:00:00.000Z",
  });
  const entries = opened.entries;
  checkFn(
    "a named missing fact becomes an entry with its acquisition",
    opened.opened === true &&
      entries.length === 1 &&
      entries[0].id === "q1" &&
      entries[0].status === "open" &&
      entries[0].closingTool === "read_file" &&
      viewSufficiency(entries).blocking.length === 1,
    JSON.stringify(entries),
  );
  const sameQuestionAgain = openSufficiencyQuestion(entries, {
    question: "what port does the managed llama server listen on?",
    closingTool: "read_file",
    openedBy: "reflection",
  });
  checkFn(
    "the same open question is refreshed, not duplicated",
    sameQuestionAgain.opened === false && sameQuestionAgain.entries.length === 1,
    JSON.stringify(sameQuestionAgain.entries),
  );
  const noEvidenceId = closeSufficiencyQuestions(entries, { tool: "read_file", evidenceId: "", ok: true });
  const failedResult = closeSufficiencyQuestions(entries, { tool: "read_file", evidenceId: "E1", ok: false });
  const wrongTool = closeSufficiencyQuestions(entries, { tool: "web_search", evidenceId: "E1", ok: true });
  checkFn(
    "no entry is closed by a call that did not run: no evidence id, a failed result, or a different tool close nothing",
    noEvidenceId.closed.length === 0 &&
      failedResult.closed.length === 0 &&
      wrongTool.closed.length === 0 &&
      viewSufficiency(wrongTool.entries).blocking.length === 1,
    JSON.stringify({ noEvidenceId: noEvidenceId.closed, failed: failedResult.closed, wrongTool: wrongTool.closed }),
  );
  const settled = closeSufficiencyQuestions(entries, {
    tool: "read_file",
    evidenceId: "E7",
    ok: true,
    at: "2026-09-30T10:05:00.000Z",
  });
  checkFn(
    "recorded evidence closes it, stamped with the evidence id that did",
    settled.closed.length === 1 &&
      settled.entries[0].status === "closed" &&
      settled.entries[0].closedBy === "E7" &&
      sufficiencyFinishDenial(settled.entries) === undefined,
    JSON.stringify(settled.entries),
  );
  const unactionable = openSufficiencyQuestion([], {
    question: "which of the two readings is authoritative?",
    openedBy: "reflection",
  });
  checkFn(
    "an entry with no named acquisition is recorded and rendered, and never refuses a finish",
    viewSufficiency(unactionable.entries).unactionable.length === 1 &&
      sufficiencyFinishDenial(unactionable.entries) === undefined &&
      /no acquisition is named for this/.test(renderSufficiencyBlock(unactionable.entries)),
    JSON.stringify(unactionable.entries),
  );
  const located = openSufficiencyQuestion([], {
    question: "what port does the managed llama server listen on?",
    closingTool: "read_file",
    acquisitionSpec: "read_file src/config/llama.json to get the port",
    openedBy: "reflection",
  });
  const readElsewhere = closeSufficiencyQuestions(located.entries, {
    tool: "read_file",
    evidenceId: "E2",
    ok: true,
    locator: "src/other.ts",
  });
  const readNowhere = closeSufficiencyQuestions(located.entries, {
    tool: "read_file",
    evidenceId: "E3",
    ok: true,
  });
  const readTheNamedFile = closeSufficiencyQuestions(located.entries, {
    tool: "read_file",
    evidenceId: "E4",
    ok: true,
    locator: "./src/config/llama.json",
  });
  checkFn(
    "an entry that named a location is closed only by evidence from that location — and by nothing at all when the location is unknown",
    located.entry?.acquisitionLocator === "src/config/llama.json" &&
      readElsewhere.closed.length === 0 &&
      readNowhere.closed.length === 0 &&
      readTheNamedFile.closed.length === 1,
    JSON.stringify({
      locator: located.entry?.acquisitionLocator,
      elsewhere: readElsewhere.closed.length,
      nowhere: readNowhere.closed.length,
      named: readTheNamedFile.closed.length,
    }),
  );
  const unlocated = openSufficiencyQuestion([], {
    question: "which reading of the two is the shipped one?",
    closingTool: "read_file",
    acquisitionSpec: "read the manifest again to see which one ships",
    openedBy: "reflection",
  });
  const unlocatedClosed = closeSufficiencyQuestions(unlocated.entries, {
    tool: "read_file",
    evidenceId: "E5",
    ok: true,
    locator: "package.json",
  });
  checkFn(
    "wording that names no location records none, and the entry keeps the weaker tool-level close it had before",
    unlocated.entry?.acquisitionLocator === undefined &&
      unlocatedClosed.closed.length === 1 &&
      /close it with read_file and the recorded result/.test(renderSufficiencyBlock(unlocated.entries)),
    JSON.stringify({ locator: unlocated.entry?.acquisitionLocator, closed: unlocatedClosed.closed.length }),
  );
  const locatedRender = renderSufficiencyBlock(located.entries);
  checkFn(
    "the run's own prompt names the location it would have to read, not just the tool",
    /close it with read_file of src\/config\/llama\.json/.test(locatedRender) &&
      /close with read_file of src\/config\/llama\.json/.test(sufficiencyFinishDenial(located.entries) || ""),
    JSON.stringify({ rendered: locatedRender.split("\n")[1] || "", denial: (sufficiencyFinishDenial(located.entries) || "").slice(0, 200) }),
  );
  const workingSetProbe = createRunWorkingSet({ runId: "run_sufficiency_probe" });
  workingSetProbe.openQuestions = entries;
  checkFn(
    "the ledger round-trips through the working-set schema",
    workingSetProbe.openQuestions.length === 1 && workingSetProbe.openQuestions[0].closingTool === "read_file",
    JSON.stringify(workingSetProbe.openQuestions),
  );

  // ── (a)(b)(c) a real run, driven through a real reflection ─────────────────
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

  const REFLECTION_MARKER = "You maintain CLASP's public evidence-backed working record";
  const MISSING_FACT = "the managed llama server's configured port is not in the evidence";

  /**
   * The mock walks: three distinct reads (the novelty trigger the reflection fires on), the
   * reflection itself answering `missing-fact` with a target that NAMES the acquisition, then
   * either the acquisition itself or a finish — decided by `acquireFirst`.
   */
  function fixtureProvider(mode: "noAcquire" | "acquire" | "stall") {
    const readStep = (index: number) => ({
      match: (_m: unknown, all: Array<{ role?: string; name?: string }>) =>
        all.filter((message) => message.role === "tool" && message.name === "read_file").length === index,
      reply: { toolCalls: [{ name: "read_file", arguments: { path: `src/file-${index}.ts` } }] },
    });
    const reflectionSeen = (all: Array<{ content?: unknown }>) =>
      all.some((message) => String(message.content || "").startsWith(REFLECTION_MARKER));
    const questionOnRecord = (all: Array<{ content?: unknown }>) =>
      all.some((message) => String(message.content || "").includes(MISSING_FACT));    const readsSoFar = (all: Array<{ role?: string; name?: string }>) =>
      all.filter((message) => message.role === "tool" && message.name === "read_file").length;
    // The reflection packet carries only its own prompt, not the run's conversation, so
    // "have I already said this?" cannot be read off the message list — it needs a counter.
    let reflectionsAnswered = 0;
    return new MockProvider([
      {
        // The reflection packet's SYSTEM message carries the marker; `m` is the packet's
        // last message (its user content), so the whole list has to be inspected.
        //
        // It answers `missing-fact` ONCE. A second identical answer would re-open the question
        // on every reflection and the run could never finish — a property of this mock, not of
        // the ledger (a closed question asked again IS a new entry, by design).
        match: (_m, all) => {
          if (!reflectionSeen(all)) return false;
          reflectionsAnswered += 1;
          return reflectionsAnswered === 1;
        },
        reply: {
          text: JSON.stringify({
            criterionId: "C1",
            decision: "missing-fact",
            target: `read_file src/config/llama.json to get the port`,
            missingFact: MISSING_FACT,
            rationale: "the port was never observed in this run's evidence",
            expectedEvidence: "the configured port",
            evidenceRefs: [],
            findings: [],
          }),
        },
      },
      {
        // Every later reflection: the acquisition is on the record, so the gap is closed.
        match: (_m, all) => reflectionSeen(all),
        reply: {
          text: JSON.stringify({
            criterionId: "C1",
            decision: "finish",
            rationale: "the named acquisition is on the record",
            evidenceRefs: [],
            findings: [],
          }),
        },
      },
      // Three DISTINCT novel reads: the trigger the reflection fires on.
      readStep(0),
      readStep(1),
      readStep(2),
      ...(mode === "stall"
        ? [
            // The stall: keep making NOVEL observations that cannot close the question (its
            // named acquisition is read_file of the config path, not these).
            {
              match: (_m: unknown, all: Array<{ content?: unknown; role?: string; name?: string }>) =>
                questionOnRecord(all) && readsSoFar(all) === 3,
              reply: { toolCalls: [{ name: "read_file", arguments: { path: "src/file-3.ts" } }] },
            },
            {
              match: (_m: unknown, all: Array<{ content?: unknown; role?: string; name?: string }>) =>
                questionOnRecord(all) && readsSoFar(all) === 4,
              reply: { toolCalls: [{ name: "read_file", arguments: { path: "src/file-4.ts" } }] },
            },
            {
              // A THIRD observation after the escalation: without the once-per-question guard the
              // stall counter reaches 3 and escalates a second time, which is the difference this
              // fixture has to be able to see.
              match: (_m: unknown, all: Array<{ content?: unknown; role?: string; name?: string }>) =>
                questionOnRecord(all) && readsSoFar(all) === 5,
              reply: { toolCalls: [{ name: "read_file", arguments: { path: "src/file-5.ts" } }] },
            },
          ]
        : []),
      {
        match: (_m, all) => questionOnRecord(all) && mode === "acquire" && readsSoFar(all) === 3,
        reply: { toolCalls: [{ name: "read_file", arguments: { path: "src/config/llama.json" } }] },
      },
      {
        match: (_m, all) => questionOnRecord(all) && mode === "noAcquire" && readsSoFar(all) === 3,
        reply: { toolCalls: [{ name: "finish", arguments: { summary: "answered", noWorkspaceChange: true } }] },
      },
      {
        match: (_m, all) => readsSoFar(all) >= (mode === "stall" ? 6 : 4),
        reply: { toolCalls: [{ name: "finish", arguments: { summary: "answered", noWorkspaceChange: true } }] },
      },
      { match: () => true, reply: { toolCalls: [{ name: "finish", arguments: { summary: "answered", noWorkspaceChange: true } }] } },
    ]);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-sufficiency-"));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  const outcomes: Array<{
    mode: "noAcquire" | "acquire" | "stall";
    stopReason: string;
    summary: string;
    opened: Array<Record<string, unknown>>;
    closed: Array<Record<string, unknown>>;
    escalations: Array<Record<string, unknown>>;
    triggers: string[];
    resultQuestions: Array<{ id?: string; question?: string }>;
    instruction: string;
    promptCarriedQuestion: boolean;
    callCount: number;
    ledgerKinds: string[];
    purposes: string[];
    reflections: Array<{ trigger: string; requestedReasoning: string; attempts: string[] }>;
    reflectionPacketSeen: boolean;
    finishDenial: string;
    tail: string[];
  }> = [];
  try {
    for (const mode of ["noAcquire", "acquire", "stall"] as const) {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-sufficiency-run-"));
      try {
        fs.mkdirSync(path.join(projectRoot, "src", "config"), { recursive: true });
        for (let index = 0; index < 6; index += 1) {
          fs.writeFileSync(path.join(projectRoot, "src", `file-${index}.ts`), `export const v${index} = ${index};\n`);
        }
        fs.writeFileSync(path.join(projectRoot, "src", "config", "llama.json"), JSON.stringify({ port: 8080 }));
        const config = loadConfig(projectRoot);
        const store = new CapsuleStore(projectRoot);
        const registry = new Registry();
        registerFsTools(registry);
        registerFinishTool(registry, () => undefined);
        const provider = fixtureProvider(mode);
        const emitter = new Emitter();
        const runEvents: string[] = [];
        emitter.on((event) => {
          const text = String((event.data as { message?: string; error?: string })?.message || (event.data as { error?: string })?.error || "");
          if (text) runEvents.push(`${event.type}: ${text.replace(/\s+/g, " ").slice(0, 160)}`);
        });
        const run = await runAgent({
          task: "Answer with a short sentence; do not change the project.",
          projectRoot,
          provider,
          registry,
          config,
          systemPrompt: "",
          compileContext: (task: string) => compileContext({ root: projectRoot, task, store, config }),
          approval: async () => "allow",
          emitter,
          // The stall episode stages six observations and the reflections between them; the cap is
          // room for the episode, not a behaviour under measurement (a cap-bounded ending would
          // make the honest-ending check read the wrong thing).
          maxIterations: 16,
          intentClarify: "off",
          // Progress reflection is criterion-oriented and is skipped outright without a task
          // contract, and the contract comes from the adaptive task brain. Without this the
          // fixture runs, reads three files, and finishes — measuring nothing.
          adaptiveTaskLoop: true,
        });
        const ledger = path.join(projectRoot, ".clasp", "runs", run.runId, "ledger.jsonl");
        const rows = fs.existsSync(ledger)
          ? fs
              .readFileSync(ledger, "utf8")
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { kind?: string; data?: Record<string, unknown> })
          : [];
        const opened = rows
          .filter((row) => row.kind === "sufficiency.opened")
          .map((row) => (row.data?.entry || {}) as Record<string, unknown>);
        const closed = rows
          .filter((row) => row.kind === "sufficiency.closed")
          .flatMap((row) => ((row.data?.closed || []) as Array<Record<string, unknown>>));
        const escalations = rows
          .filter((row) => row.kind === "sufficiency.escalated")
          .map((row) => (row.data || {}) as Record<string, unknown>);
        const triggers = rows
          .filter((row) => row.kind === "model.requested" && row.data?.purpose === "progress-reflection")
          .map((row) => String((row.data?.trigger as string) || ""));
        const conversation = provider.calls.map((messages) =>
          messages.map((message) => String(message.content || "")).join("\n"),
        );
        outcomes.push({
          mode,
          stopReason: run.stopReason,
          summary: run.summary,
          opened,
          closed,
          escalations,
          triggers,
          resultQuestions: (run.openQuestions || []).map((entry) => ({ id: entry.id, question: entry.question })),
          instruction: conversation.find((text) => /Its named acquisition is/.test(text)) || "",
          promptCarriedQuestion: conversation.some((text) => text.includes(MISSING_FACT)),
          callCount: provider.calls.length,
          ledgerKinds: [...new Set(rows.map((row) => String(row.kind || "")))],
          purposes: rows
            .filter((row) => row.kind === "model.requested")
            .map((row) => String(row.data?.purpose || "-")),
          reflections: rows
            .filter((row) => row.kind === "model.requested" && row.data?.purpose === "progress-reflection")
            .map((row) => ({
              trigger: String(row.data?.trigger || ""),
              requestedReasoning: String(row.data?.requestedReasoning || ""),
              attempts: ((row.data?.reflectionAttempts || []) as unknown[]).map((level) => String(level)),
            })),
          reflectionPacketSeen: conversation.some((text) => text.startsWith("You maintain CLASP's public evidence-backed working record")),
          finishDenial: (conversation.join("\n").match(/finish not accepted yet[^\n]{0,240}/) || [""])[0],
          tail: runEvents.slice(-6),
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

  const withoutAcquisition = outcomes.find((outcome) => outcome.mode === "noAcquire");
  const withAcquisition = outcomes.find((outcome) => outcome.mode === "acquire");
  const stalled = outcomes.find((outcome) => outcome.mode === "stall");
  checkFn(
    "(a) the reflection's missing fact becomes an entry naming read_file as its acquisition",
    !!withoutAcquisition &&
      withoutAcquisition.opened.length === 1 &&
      withoutAcquisition.opened[0].closingTool === "read_file" &&
      withoutAcquisition.opened[0].status === "open" &&
      withoutAcquisition.opened[0].question === MISSING_FACT,
    JSON.stringify(withoutAcquisition?.opened) +
      ` · calls=${withoutAcquisition?.callCount} kinds=${(withoutAcquisition?.ledgerKinds || []).length}`,
  );
  checkFn(
    "(a) the named acquisition is stated to the model, and the question rides the run's own record",
    /Its named acquisition is read_file/.test(withoutAcquisition?.instruction || "") &&
      // The working-set block the model reads carries the open question, so a run cannot be
      // unaware of what its own ledger says it is missing.
      withAcquisition?.promptCarriedQuestion === true,
    JSON.stringify({
      instruction: (withoutAcquisition?.instruction || "").match(/Its named acquisition is[^.]*\./)?.[0] || "(none)",
      promptCarriedQuestion: withAcquisition?.promptCarriedQuestion,
    }),
  );
  checkFn(
    "(b) an open question denies finish, naming the question and the tool that closes it",
    withoutAcquisition?.stopReason === "under-informed" &&
      withoutAcquisition.summary.includes("open question") &&
      withoutAcquisition.summary.includes(MISSING_FACT) &&
      withoutAcquisition.summary.includes("read_file"),
    JSON.stringify({ stopReason: withoutAcquisition?.stopReason, summary: (withoutAcquisition?.summary || "").slice(0, 220) }),
  );
  // Typed as `string` on purpose: this is the ending the delivery layer reads, and the check is
  // that it is the specific `under-informed` verdict rather than the generic `incomplete` failure.
  const withoutAcquisitionEnding: string = withoutAcquisition?.stopReason || "";
  checkFn(
    "(b/3b-ii) the ending is `under-informed`, not `incomplete` — the delivery met its criteria, the run knows what it lacks",
    withoutAcquisitionEnding !== "incomplete" &&
      withoutAcquisitionEnding === "under-informed" &&
      (withoutAcquisition?.resultQuestions || []).some(
        (entry) => entry.question === MISSING_FACT && entry.id === "q1",
      ),
    JSON.stringify({ stopReason: withoutAcquisition?.stopReason, resultQuestions: withoutAcquisition?.resultQuestions }),
  );
  checkFn(
    "(c) the recorded acquisition closes the entry — with the evidence id that did it — and the same finish is accepted",
    withAcquisition?.closed.length === 1 &&
      String(withAcquisition.closed[0].closedBy || "") !== "" &&
      withAcquisition.stopReason === "finished",
    JSON.stringify({
      closed: withAcquisition?.closed,
      stopReason: withAcquisition?.stopReason,
      summary: (withAcquisition?.summary || "").slice(0, 160),
      calls: withAcquisition?.callCount,
      finishDenial: (withAcquisition?.finishDenial || "").slice(0, 240),
      tail: withAcquisition?.tail || [],
    }),
  );

  // ── 3b: the ledger drives reflection, and one escalation per question ───────
  checkFn(
    "(3b-i) a question the cheap lane cannot close escalates exactly once",
    stalled?.escalations.length === 1 &&
      stalled.escalations[0].questionId === "q1" &&
      Number(stalled.escalations[0].stalledObservations) >= 2 &&
      String(stalled.escalations[0].closingTool || "") === "read_file",
    JSON.stringify({
      escalations: stalled?.escalations,
      calls: stalled?.callCount,
      kinds: stalled?.ledgerKinds,
      purposes: stalled?.purposes,
      reflections: stalled?.reflections,
      promptCarriedQuestion: stalled?.promptCarriedQuestion,
    }),
  );
  checkFn(
    "(3b-i) the escalation reorders the SAME two attempts strong-first — never a third call",
    (() => {
      const rows = stalled?.reflections || [];
      const cheapFirst = rows.find((row) => /three observational calls/.test(row.trigger))?.attempts || [];
      const escalatedFirst = rows.find((row) => /open question q1/.test(row.trigger))?.attempts || [];
      return (
        cheapFirst[0] === "off" &&
        escalatedFirst[0] !== "off" &&
        escalatedFirst[0] === cheapFirst[1] &&
        escalatedFirst.length === 2 &&
        escalatedFirst.length === cheapFirst.length
      );
    })(),
    JSON.stringify(stalled?.reflections),
  );
  checkFn(
    "(3b-iii) once the run can name its own stall, the count metronome stands down",
    (stalled?.triggers || []).filter((trigger) => /three observational calls/.test(trigger)).length === 1 &&
      (stalled?.triggers || []).filter((trigger) => /open question q1/.test(trigger)).length === 1,
    JSON.stringify((stalled?.triggers || []).map((trigger) => trigger.slice(0, 90))),
  );
  checkFn(
    "(3b-iii) the reflection trigger names the open question instead of counting observations",
    (stalled?.triggers || []).some((trigger) => /open question q1 has not been closed by \d+ novel observations/.test(trigger)),
    JSON.stringify({ triggers: (stalled?.triggers || []).map((trigger) => trigger.slice(0, 110)) }),
  );
  checkFn(
    "an escalated run still ends honestly: `under-informed`, with the question named",
    stalled?.stopReason === "under-informed" &&
      (stalled.resultQuestions || []).some((entry) => entry.question === MISSING_FACT),
    JSON.stringify({ stopReason: stalled?.stopReason, questions: stalled?.resultQuestions }),
  );
}

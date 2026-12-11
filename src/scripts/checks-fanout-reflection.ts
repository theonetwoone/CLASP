/**
 * The fan-out reflection trigger — what it costs, and when it may ask again.
 *
 * WHY THIS EXISTS
 *
 * M5 measures the prompt-token share of progress reflection against a ≤5% target, and the
 * recorded corpus names the branch that spends it. Measured on the live evidence run
 * (`latest result semi failed run/newest/.clasp/runs/run_mupe9lwo_pie3eh/ledger.jsonl`,
 * 13 progress reflections of **36 calls** — the ledger writes two `model.requested` rows per
 * agent turn, so counting rows gives 59 and halves every share):
 *
 *   | branch                                    | calls | prompt tokens | share of 1,281,668 |
 *   |-------------------------------------------|-------|---------------|--------------------|
 *   | fan-out ("holding N independent units")    |   6   |   126,246     |   9.85%            |
 *   | count metronome                            |   6   |    66,837     |   5.21%            |
 *   | failed verification                        |   1   |    10,635     |   0.83%            |
 *   | M5 (all reflection)                        |  13   |   203,718     |  15.89%            |
 *
 * The fan-out branch alone is nearly double the target for the whole metric — and THREE of its six
 * calls asked at the same unit count. What the guard buys is fewer redundant ASKS, not fewer tokens:
 * the metronome's predicate held at all six ask moments in that run, so a suppressed ask is a
 * sentence swap in the same iteration (program §16).
 *
 * WHAT IT ASSERTS
 *
 *   (a) the trigger fires at the threshold on the SUM of read units, not on one batch;
 *   (b) it is a question about the SET — one ask per distinct shape, re-asked only once the
 *       context holds `growBy` further units, and never below the threshold;
 *   (c) it is armed by READS: a unit count reached without any read observation does not ask;
 *   (d) a real run that holds a fan-out shape asks it once and is NOT silenced — the count
 *       metronome and the anti-thrash triggers are separate branches and still fire.
 *
 * Revert proof: make `fanoutTriggerFor` ignore `lastReflectedInspected` (the growth guard) and
 * (b) and (d) go red, while (a) and (c) — which describe the threshold and the read arming, not
 * the guard — stay green.
 */
export async function runFanoutReflectionCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const { FANOUT_TRIGGER_PREFIX, fanoutQuestion, fanoutTriggerFor, isFanoutTrigger } =
    await import("../core/agent/reflection-payload");

  const MIN = 12;
  const GROW = 12;
  const ask = (inspectedCount: number, lastReflectedInspected: number, readObservations = 1) =>
    fanoutQuestion({ inspectedCount, readObservations, minUnits: MIN, lastReflectedInspected, growBy: GROW });

  // ── (a) the threshold is on the SUM the context holds ──────────────────────
  checkFn(
    "(a) the fan-out question is asked on the sum of read units, not on one batch",
    fanoutTriggerFor({ inspectedCount: MIN - 1, minUnits: MIN, lastReflectedInspected: 0, growBy: GROW }) === null &&
      fanoutTriggerFor({ inspectedCount: MIN, minUnits: MIN, lastReflectedInspected: 0, growBy: GROW }) ===
        `${FANOUT_TRIGGER_PREFIX}${MIN} independent inspected units without a state-changing action` &&
      isFanoutTrigger(
        fanoutTriggerFor({ inspectedCount: MIN, minUnits: MIN, lastReflectedInspected: 0, growBy: GROW }) as string,
      ),
    JSON.stringify({
      below: fanoutTriggerFor({ inspectedCount: MIN - 1, minUnits: MIN, lastReflectedInspected: 0, growBy: GROW }),
      at: fanoutTriggerFor({ inspectedCount: MIN, minUnits: MIN, lastReflectedInspected: 0, growBy: GROW }),
    }),
  );

  // ── (b) it is a question about a SET ───────────────────────────────────────
  // The two calls the measured run actually repeated verbatim: 14 units, then 14 again.
  const firstAsk = ask(14, 0);
  const sameShape = ask(14, 14);
  const oneMore = ask(15, 14);
  const grown = ask(14 + GROW, 14);
  checkFn(
    "(b) the same shape is not re-asked: the identical unit count produces no second question",
    firstAsk.trigger !== null && sameShape.active === true && sameShape.eligible === false && sameShape.trigger === null,
    JSON.stringify({ firstAsk, sameShape }),
  );
  checkFn(
    "(b) growth is the ONLY thing that re-arms it, and it must reach the step",
    oneMore.eligible === false && oneMore.trigger === null &&
      grown.eligible === true && grown.trigger === `${FANOUT_TRIGGER_PREFIX}${14 + GROW} independent inspected units without a state-changing action`,
    JSON.stringify({ oneMore, grown }),
  );
  checkFn(
    "(b) below the threshold the growth guard is irrelevant: there is nothing to ask",
    ask(MIN - 1, 0).active === false && ask(MIN - 1, 0).eligible === false && ask(MIN - 1, 0).trigger === null &&
      // A last-asked count ABOVE the threshold does not suppress a smaller one by accident:
      // the guard compares against the threshold first, and a run cannot shrink its own set.
      ask(MIN, 0).eligible === true,
    JSON.stringify({ below: ask(MIN - 1, 0), at: ask(MIN, 0) }),
  );

  // ── (c) reads arm it; a count reached without reading does not ─────────────
  checkFn(
    "(c) units that were LISTED and never read do not arm the question",
    ask(20, 0, 0).active === false && ask(20, 0, 0).eligible === false && ask(20, 0, 0).trigger === null &&
      ask(20, 0, 1).eligible === true,
    JSON.stringify({ unread: ask(20, 0, 0), read: ask(20, 0, 1) }),
  );

  // ── (f) the working set is CAPPED, and the guard must survive that ─────────
  //
  // `loop.ts` does `workingSet.inspected = workingSet.inspected.slice(-128)`, so past the cap the
  // length saturates and describes a set that is being wholly replaced. The first version of the
  // guard compared a recorded LENGTH against the live LENGTH, which latched it off: a reflection
  // consumed at 117+ units could never be followed by another (128 is the maximum), and the
  // metronome — which carries no FAN-OUT SHAPE — was the only review left. The fixture in (d) uses
  // 28 units and cannot reach this, so it is asserted here where 128 is reachable in one call.
  const capAsk = (inspectedCount: number, last: number, totalInspected: number) =>
    fanoutQuestion({ inspectedCount, readObservations: 1, minUnits: MIN, lastReflectedInspected: last, growBy: GROW, totalInspected });
  checkFn(
    "(f) the guard's two numbers live in the SAME coordinate system, which is what the cap broke",
    // The defect was not "the cap makes counts small" — it was that a recorded LENGTH (saturating at
    // 128) was compared against a live LENGTH (also saturating), so growth became invisible. The fix
    // removes the possibility rather than special-casing it: `lastReflectedInspected` now records the
    // same monotone measure the guard compares against, and because `loop.ts` records
    // `Math.max(previous, totalInspectedPaths)`, a recorded value can only be a `totalInspected` that
    // the comparator will meet again. `{last: 129, total: 128}` is therefore UNREACHABLE — it is the
    // old, mixed-coordinate input — and the assertion that matters is that the comparator is a plain
    // monotone difference: equal values do not fire, a step of growth does, and the live length plays
    // no part in the decision while the cap holds it fixed at 128.
    capAsk(128, 128, 128).eligible === false && capAsk(128, 128, 128).trigger === null &&
      capAsk(128, 128, 128 + GROW - 1).eligible === false &&
      capAsk(128, 128, 128 + GROW).eligible === true &&
      capAsk(128, 128, 128 + GROW * 3).eligible === true &&
      // The sentence still reports the LIVE length, so at the cap it keeps reading 128 while the set
      // underneath it turns over — which is exactly the state the old guard could never leave.
      capAsk(128, 128, 128 + GROW).trigger === `${FANOUT_TRIGGER_PREFIX}128 independent inspected units without a state-changing action`,
    JSON.stringify({ equal: capAsk(128, 128, 128), notYet: capAsk(128, 128, 139), atStep: capAsk(128, 128, 140) }),
  );
  checkFn(
    "(f) below the cap the monotone count is inert; at the cap it is the only thing that moves",
    // An independent review called the previous version of this check near-tautological, and it was:
    // it compared two shipped functions' booleans, so it could only fail if the delegation broke. The
    // property that actually matters is WHERE the new parameter becomes load-bearing. Below the cap
    // `totalInspected === inspectedCount` at every observation a reflection can be set from, so the
    // threshold and growth behaviour must be bit-identical with and without it — that is what makes
    // the cap fix additive rather than a behaviour change.
    ["14,0", "15,14", "16,0", "26,14", "27,14", "12,0"].every((pair) => {
      const [count, last] = pair.split(",").map(Number);
      const withTotal = fanoutTriggerFor({ inspectedCount: count, minUnits: MIN, lastReflectedInspected: last, growBy: GROW, totalInspected: count });
      const without = fanoutTriggerFor({ inspectedCount: count, minUnits: MIN, lastReflectedInspected: last, growBy: GROW });
      return withTotal === without;
    }) &&
      // At the cap the live length cannot move, and the decision must follow the counter instead: the
      // sentence keeps reporting 128 while eligibility turns over. Without the parameter the same
      // input is indistinguishable from "no growth", which is the defect this asserts against.
      capAsk(128, 128, 128).eligible === false &&
      capAsk(128, 128, 128 + GROW).eligible === true &&
      fanoutTriggerFor({ inspectedCount: 128, minUnits: MIN, lastReflectedInspected: 128, growBy: GROW }) === null,
    JSON.stringify({
      belowCap: ["14,0", "15,14", "16,0", "26,14", "27,14", "12,0"].map((pair) => {
        const [count, last] = pair.split(",").map(Number);
        return {
          pair,
          withTotal: fanoutTriggerFor({ inspectedCount: count, minUnits: MIN, lastReflectedInspected: last, growBy: GROW, totalInspected: count }),
          without: fanoutTriggerFor({ inspectedCount: count, minUnits: MIN, lastReflectedInspected: last, growBy: GROW }),
        };
      }),
    }),
  );

  // ── (g) 3a's fan-out LEDGER WRITER: the gap the packet computes but never recorded ──────
  const { fanoutSufficiencyGap, unitCoverage } = await import("../core/agent/reflection-payload");
  const { createRunWorkingSet } = await import("../core/agent/working-set");
  const { openSufficiencyQuestion, closeSufficiencyQuestions, viewSufficiency, renderSufficiencyBlock, sufficiencyFinishDenial } =
    await import("../core/agent/sufficiency");

  /** A working set holding `count` readable units and the findings the run has recorded. */
  const held = (count: number, findings: Array<{ statement: string; evidenceRefs: string[] }> = [], criterion?: string) => {
    const workingSet = createRunWorkingSet({ runId: "run_writer_probe", ...(criterion ? { activeCriterionId: criterion } : {}) });
    for (let index = 0; index < count; index += 1) workingSet.inspected.push({ path: `src/unit-${index}.ts`, ranges: [], sha256: "" });
    workingSet.findings = findings;
    return workingSet;
  };
  const gapOf = (workingSet: ReturnType<typeof held>, opts?: { delegationAvailable?: boolean; delegatedRole?: string }) =>
    fanoutSufficiencyGap({
      workingSet,
      delegationAvailable: opts?.delegationAvailable ?? true,
      ...(opts?.delegatedRole ? { delegatedRole: opts.delegatedRole } : {}),
    });

  const bare = held(16, [], "C1");
  const bareGap = gapOf(bare);
  checkFn(
    "(g) a criterion holding units with NO per-unit result becomes a ledger entry naming the action",
    // This is the gap the packet already prints ("per-unit results recorded so far: 0") and the one
    // the measured run fired six fan-out packets over while recording zero sufficiency rows. The
    // action is named in the entry — §3 rule 1 forbids a detector that can only refuse.
    bareGap !== null &&
      bareGap.acquisition === "delegate_tasks" &&
      bareGap.unanswered === 16 &&
      bareGap.units === 16 &&
      bareGap.target === "C1" &&
      /no per-unit result/.test(bareGap.question) &&
      /reading a unit is not a result/.test(bareGap.question),
    JSON.stringify(bareGap),
  );
  checkFn(
    "(g) and it is RECORDED AND RENDERED, never blocking — a new finish refusal is forbidden",
    // THE PROPERTY THAT MATTERS MOST HERE, and the one this increment originally got wrong: the
    // entry must not set `closingTool`, because that field is what makes an entry block a finish
    // (`sufficiencyFinishDenial`). The additive spec is explicit — never change finish-refusal
    // semantics; where the choice is "make the harness enforce this" or "give the model the
    // information", choose the information. So this asserts all three at once: the entry exists,
    // it is unactionable (hence never a refusal), and it IS rendered into the run's own block.
    (() => {
      if (!bareGap) return false;
      const opened = openSufficiencyQuestion([], {
        question: bareGap.question,
        ...(bareGap.target ? { target: bareGap.target } : {}),
        expectedEvidence: bareGap.expectedEvidence,
        openedBy: "fanout",
      });
      const entry = opened.entry;
      const view = viewSufficiency(opened.entries);
      const rendered = renderSufficiencyBlock(opened.entries);
      return (
        opened.opened === true &&
        entry?.openedBy === "fanout" &&
        entry?.closingTool === undefined &&
        entry?.acquisitionLocator === undefined &&
        view.unactionable.length === 1 &&
        view.blocking.length === 0 &&
        sufficiencyFinishDenial(opened.entries) === undefined &&
        /no per-unit result/.test(rendered) &&
        /no acquisition is named for this/.test(rendered)
      );
    })(),
    JSON.stringify({
      gap: bareGap,
      entry: (() => {
        if (!bareGap) return null;
        const opened = openSufficiencyQuestion([], { question: bareGap.question, openedBy: "fanout" });
        return { entry: opened.entry, denial: sufficiencyFinishDenial(opened.entries) ?? null };
      })(),
    }),
  );
  checkFn(
    "(g) the writer stays silent where the acquisition it names could not be served, or there is no gap",
    // Four refusals, each with its own reason: inside a package delegate_tasks is denied to children;
    // an unavailable host cannot serve it; every unit already carries a result; and a context with no
    // READABLE unit is not a fan-out shape at all (a search query is not a unit).
    gapOf(bare) !== null &&
      gapOf(bare, { delegatedRole: "analyze" }) === null &&
      gapOf(bare, { delegationAvailable: false }) === null &&
      gapOf(held(16, [{ statement: "one shared result for all sixteen units", evidenceRefs: [] }], "C1")) !== null &&
      gapOf(held(16, Array.from({ length: 16 }, (_v, index) => ({ statement: `unit ${index}`, evidenceRefs: [`src/unit-${index}.ts`] })), "C1")) === null &&
      gapOf(held(0), {}) === null,
    JSON.stringify({
      wrote: gapOf(bare) !== null,
      inPackage: gapOf(bare, { delegatedRole: "analyze" }),
      noDelegation: gapOf(bare, { delegationAvailable: false }),
      allAnswered: gapOf(held(16, Array.from({ length: 16 }, (_v, index) => ({ statement: `unit ${index}`, evidenceRefs: [`src/unit-${index}.ts`] })), "C1")),
      noUnits: gapOf(held(0)),
    }),
  );
  checkFn(
    "(g) a shared result spanning every unit is NOT a per-unit result — the ledger's own bar",
    // The packet already states this ("A single result spanning all units is not a per-unit result"),
    // so the writer must agree with it. One finding referencing no unit leaves all 16 unanswered;
    // one finding per unit leaves none. `unitCoverage` is the single computation both use, which is
    // why it lives beside the packet rather than inside either caller.
    (() => {
      const shared = unitCoverage(held(4, [{ statement: "all four units render the same", evidenceRefs: ["src/"] }]));
      const perUnit = unitCoverage(
        held(4, [
          { statement: "unit 0", evidenceRefs: ["src/unit-0.ts"] },
          { statement: "unit 1", evidenceRefs: ["src/unit-1.ts"] },
          { statement: "unit 2", evidenceRefs: ["src/unit-2.ts"] },
          { statement: "unit 3", evidenceRefs: ["src/unit-3.ts"] },
        ]),
      );
      const partial = unitCoverage(
        held(4, [{ statement: "unit 1", evidenceRefs: ["src/unit-1.ts"] }]),
      );
      return (
        shared.units.length === 4 && shared.answered === 0 && shared.unanswered.length === 4 &&
        perUnit.answered === 4 && perUnit.unanswered.length === 0 &&
        partial.answered === 1 && partial.unanswered.length === 3 &&
        // And the writer follows the same arithmetic: 3 unanswered is a gap of 3.
        gapOf(held(4, [{ statement: "unit 1", evidenceRefs: ["src/unit-1.ts"] }]))?.unanswered === 3
      );
    })(),
    JSON.stringify({
      shared: unitCoverage(held(4, [{ statement: "shared", evidenceRefs: ["src/"] }])),
      partial: unitCoverage(held(4, [{ statement: "unit 1", evidenceRefs: ["src/unit-1.ts"] }])),
    }),
  );

  // ── (i) 3a's COMPILER WRITER: memory starved, and a half squeezed — the two are NOT the same ──
  //
  // The program's own words are "by the compiler when memory is starved or a half was squeezed", and
  // the design turns on the difference between them: a starved store is a gap `memory_read` can
  // answer (including by answering that the store holds nothing relevant), while a squeezed window is
  // not something acquisition can fix — so one is actionable and one must never refuse a finish.
  const { compilerSufficiencyGap } = await import("../core/agent/sufficiency");
  const starved = compilerSufficiencyGap({
    memoryActivation: { mode: "sparse", indexCapsules: 12, activated: [], blockedByReason: { "below-cap": 3, "weak-key": 1 } },
  });
  const squeezed = compilerSufficiencyGap({ squeezed: "micro" });
  const quiet: Array<ReturnType<typeof compilerSufficiencyGap>> = [
    // A store with nothing in it is not starvation: there is no prior knowledge to want.
    compilerSufficiencyGap({ memoryActivation: { mode: "sparse", indexCapsules: 0, activated: [], blockedByReason: { "below-cap": 3 } } }),
    // A capsule DID activate, so the memory question is answered for this compile.
    compilerSufficiencyGap({ memoryActivation: { mode: "sparse", indexCapsules: 12, activated: [{ id: "cap-1" }], blockedByReason: { "below-cap": 3 } } }),
    // Nothing matched keys: the store has no candidate for this wording, which is not the starving
    // case (that is a candidate which kept matching keys and kept losing to the cap).
    compilerSufficiencyGap({ memoryActivation: { mode: "sparse", indexCapsules: 12, activated: [], blockedByReason: {} } }),
    // The ranked path is not sparse activation; its own receipt already says what it served.
    compilerSufficiencyGap({ memoryActivation: { mode: "ranked", indexCapsules: 12, activated: [], blockedByReason: { "below-cap": 3 } } }),
    compilerSufficiencyGap({}),
  ];
  checkFn(
    "(i) a starved store is recorded with the action that would answer it, without blocking a finish",
    starved !== null &&
      starved.signal === "memory-starved" &&
      starved.acquisition === "memory_read" &&
      /4 candidate\(s\)/.test(starved.question),
    JSON.stringify({ starved, quietCount: quiet.filter(Boolean).length }),
  );
  checkFn(
    "(i) and it too is recorded, rendered and NON-blocking — a local store with nothing is not the run's fault",
    // The second half of the same correction: the memory entry names its action (`memory_read`) but
    // must not set `closingTool`. Blocking a finish because a LOCAL store has nothing for this task
    // would refuse work the run cannot cause or cure, and it is a new finish-refusal semantic, which
    // the additive spec forbids.
    (() => {
      if (!starved) return false;
      const opened = openSufficiencyQuestion([], {
        question: starved.question,
        expectedEvidence: starved.expectedEvidence,
        openedBy: "compiler",
      });
      const view = viewSufficiency(opened.entries);
      const rendered = renderSufficiencyBlock(opened.entries);
      return (
        opened.entry?.openedBy === "compiler" &&
        opened.entry?.closingTool === undefined &&
        view.unactionable.length === 1 &&
        view.blocking.length === 0 &&
        sufficiencyFinishDenial(opened.entries) === undefined &&
        /no approved capsule activated/.test(rendered)
      );
    })(),
    JSON.stringify({
      entry: (() => {
        if (!starved) return null;
        const opened = openSufficiencyQuestion([], { question: starved.question, openedBy: "compiler" });
        return { entry: opened.entry, denial: sufficiencyFinishDenial(opened.entries) ?? null };
      })(),
    }),
  );
  checkFn(
    "(i) a SQUEEZED window is recorded with no action to name, and never refuses a finish either",
    // More acquisition is what makes context pressure worse, and no tool called from inside this run
    // widens the window: the remedy is structural (narrow the ask, resume under a larger window) and
    // belongs to the user. So there is no action to name, and the entry is rendered rather than
    // enforced.
    squeezed !== null &&
      squeezed.signal === "half-squeezed" &&
      squeezed.acquisition === undefined &&
      (() => {
        const opened = openSufficiencyQuestion([], {
          question: squeezed.question,
          expectedEvidence: squeezed.expectedEvidence,
          openedBy: "compiler",
        });
        const view = viewSufficiency(opened.entries);
        return (
          opened.entry?.openedBy === "compiler" &&
          view.unactionable.length === 1 &&
          view.blocking.length === 0 &&
          sufficiencyFinishDenial(opened.entries) === undefined &&
          // It is still RENDERED: the run reads that its window is too small rather than nothing.
          /could not reach its floor/.test(renderSufficiencyBlock(opened.entries))
        );
      })(),
    JSON.stringify({ squeezed }),
  );
  checkFn(
    "(i) the writer stays silent when there is no gap — five inputs, each refused for its own reason",
    quiet.every((value) => value === null),
    JSON.stringify({ nulls: quiet.length, strays: quiet.filter(Boolean) }),
  );

  // ── (j) a writer entry is RETRACTED when its condition clears, and never shortened otherwise ──
  //
  // Found by an adversarial audit of this very increment: an entry with no `closingTool` cannot be
  // closed by `closeSufficiencyQuestions` (that path needs a named acquisition to have produced
  // evidence), and `renderSufficiencyBlock` renders every OPEN entry into the working set on EVERY
  // turn. So without a retraction an unactionable entry is a permanent per-turn token cost — measured
  // at ~109 tokens for the fan-out entry alone. Retracting it when the writer's own predicate goes
  // false is the other half of writing it.
  const { resolveSufficiencyGaps } = await import("../core/agent/sufficiency");
  const retired = resolveSufficiencyGaps(
    openSufficiencyQuestion([], {
      question: "16 unit(s) in this context have no per-unit result for C1",
      openedBy: "fanout",
    }).entries,
    { openedBy: "fanout", reason: "the units this entry named now carry per-unit results" },
  );
  const stillOpen = resolveSufficiencyGaps(
    openSufficiencyQuestion([], {
      question: "what port does the managed llama server listen on?",
      closingTool: "read_file",
      acquisitionSpec: "read_file src/config/llama.json",
      openedBy: "reflection",
    }).entries,
    { openedBy: "fanout", reason: "the units this entry named now carry per-unit results" },
  );
  const wrongWriter = resolveSufficiencyGaps(
    openSufficiencyQuestion([], { question: "no approved capsule activated for this task", openedBy: "compiler" }).entries,
    { openedBy: "fanout", reason: "the units this entry named now carry per-unit results" },
  );
  checkFn(
    "(j) a writer's entry is retired when its condition clears, so it stops being served every turn",
    retired.resolved.length === 1 &&
      retired.entries[0].status === "closed" &&
      /^resolved: /.test(String(retired.entries[0].closedBy || "")) &&
      renderSufficiencyBlock(retired.entries) === "",
    JSON.stringify({ resolved: retired.resolved.map((entry) => ({ id: entry.id, closedBy: entry.closedBy })) }),
  );
  checkFn(
    "(j) and it can NEVER shorten an evidence-closable entry, or one another writer opened",
    // The ledger's central guarantee is that `closedBy` is the observation that bore on the question.
    // An entry with a `closingTool` is closed by evidence and by nothing else, and a writer may only
    // retract its OWN entries — so the reflection's open question above stays open, and the
    // compiler's entry is untouched by the fan-out writer's retraction.
    stillOpen.resolved.length === 0 &&
      stillOpen.entries[0].status === "open" &&
      wrongWriter.resolved.length === 0 &&
      wrongWriter.entries[0].status === "open" &&
      viewSufficiency(stillOpen.entries).blocking.length === 1,
    JSON.stringify({
      stillOpen: stillOpen.entries[0]?.status,
      wrongWriter: wrongWriter.entries[0]?.status,
    }),
  );

  // ── (d) a real run: asked once, and not silenced ───────────────────────────
  const { bootSqlJs } = await import("../core/sqljs");
  await bootSqlJs();
  const { runAgent, FANOUT_UNIT_GROWTH_STEP } = await import("../core/agent/loop");
  const { MockProvider } = await import("../core/providers/mock");
  const { Registry } = await import("../core/tools/registry");
  const { registerFsTools } = await import("../core/tools/fs");
  const { registerFinishTool } = await import("../core/agent/finish");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { Emitter } = await import("../core/events");
  const { compileContext } = await import("../core/context/compiler");

  const REFLECTION_MARKER = "You maintain CLASP's public evidence-backed working record";
  /**
   * 40 units, not 28, because the fixture has to CROSS the re-arm threshold.
   *
   * An independent review of the first version of this fixture found that it ended at 27 units while
   * the first ask was recorded at 16 — so the threshold that re-arms the question (16 + 12 = 28) was
   * never reached, and the check proved suppression below the threshold only, never that the question
   * comes back when it should. The metronome consumes a reflection every three observations, so the
   * run advances 16 → 18 → 21 → 24 → 27 before the re-arm, and 40 units leaves room to read past 28
   * and collect the second ask.
   */
  const UNIT_COUNT = 40;
  /** The first batch crosses the threshold in ONE call, which is the shape (a) describes. */
  const FIRST_BATCH = 16;

  const units = Array.from({ length: UNIT_COUNT }, (_value, index) => `src/unit-${index}.ts`);
  /** 16 + the step = 28: the first unit count at which the question may be asked a second time. */
  const REARM_AT = FIRST_BATCH + FANOUT_UNIT_GROWTH_STEP;

  /**
   * A run that reads its units and then KEEPS READING without ever changing state — the shape
   * the measured run had (13 reflections, zero sufficiency rows, six of them fan-out).
   *
   * Every read here is a unit the context did not hold before, so the count metronome's
   * equivalent-evidence branch can never fire for the wrong reason. The reads are placed by TURN
   * COUNT, not by parsing tool output: the recorded batch results do not quote their own paths, so
   * a fixture that read them back would re-read one unit forever (measured while building this:
   * `read_files repeated with identical arguments 3 times`, and the run settled on 16 units).
   */
  function fixtureProvider() {
    /** Agent turns only — reflection packets are answered by the first rule and never count. */
    let agentTurns = 0;
    const nextTurn = () => {
      agentTurns += 1;
      return agentTurns;
    };
    const reflectionSeen = (all: Array<{ content?: unknown }>) =>
      all.some((message) => String(message.content || "").startsWith(REFLECTION_MARKER));
    return new MockProvider([
      {
        // The reflection packet answers as the recorded one did: an edit it then does not make.
        match: (_m, all) => reflectionSeen(all),
        reply: {
          text: JSON.stringify({
            criterionId: "C1",
            decision: "edit",
            target: units[0],
            rationale: "the recorded gap is in the units this context holds",
            expectedEvidence: "an edited unit",
            evidenceRefs: [],
            findings: [],
          }),
        },
      },
      {
        // ONE call that crosses the threshold, which is the shape (a) describes.
        match: () => nextTurn() === 1,
        reply: {
          toolCalls: [{ name: "read_files", arguments: { files: units.slice(0, FIRST_BATCH).map((unit) => ({ path: unit })) } }],
        },
      },
      {
        // Then one NEW unit per turn, so the working set keeps growing while no state-changing
        // action ever lands and the fan-out shape is held from the first batch to the finish.
        match: () => agentTurns <= UNIT_COUNT - FIRST_BATCH,
        reply: (_m, all) => {
          const index = Math.min(
            UNIT_COUNT - 1,
            FIRST_BATCH + (all.filter((message) => message.role === "tool" && message.name === "read_files").length - 1),
          );
          return { toolCalls: [{ name: "read_files", arguments: { files: [{ path: units[index] }] } }] };
        },
      },
      {
        match: () => true,
        reply: { toolCalls: [{ name: "finish", arguments: { summary: "units read", noWorkspaceChange: true } }] },
      },
    ]);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-fanout-"));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  let outcome: {
    triggers: string[];
    stopReason: string;
    summary: string;
    callCount: number;
    inspected: number;
    reflectionCalls: number;
  } | null = null;
  try {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-fanout-run-"));
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      for (const unit of units) {
        fs.writeFileSync(path.join(projectRoot, unit), `export const value = "${unit}";\n`);
      }
      const config = loadConfig(projectRoot);
      const store = new CapsuleStore(projectRoot);
      const registry = new Registry();
      registerFsTools(registry);
      registerFinishTool(registry, () => undefined);
      const provider = fixtureProvider();
      const emitter = new Emitter();
      const run = await runAgent({
        task: "Read every unit under src and report what each one declares.",
        projectRoot,
        provider,
        registry,
        config,
        systemPrompt: "",
        compileContext: (task: string) => compileContext({ root: projectRoot, task, store, config }),
        approval: async () => "allow",
        emitter,
        // Room for the reads, the reflections between them and the finish; a cap-bounded ending
        // would make the "not silenced" check read the wrong thing.
        maxIterations: 40,
        intentClarify: "off",
        // Progress reflection is criterion-oriented and is skipped outright without a task
        // contract, which comes from the adaptive task brain.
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
      const triggers = rows
        .filter((row) => row.kind === "model.requested" && row.data?.purpose === "progress-reflection")
        .map((row) => String((row.data?.trigger as string) || ""));
      const inspected = rows.reduce((largest, row) => {
        const set = row.kind === "working_set.updated" ? (row.data?.workingSet as { inspected?: unknown[] }) : undefined;
        return Math.max(largest, Array.isArray(set?.inspected) ? set.inspected.length : 0);
      }, 0);
      outcome = {
        triggers,
        stopReason: run.stopReason,
        summary: run.summary,
        callCount: provider.calls.length,
        inspected,
        reflectionCalls: triggers.length,
      };
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ── (d) a real run: asked once per shape, asked AGAIN at the next shape ───────────────────
  const fanoutTriggers = (outcome?.triggers || []).filter((trigger) => isFanoutTrigger(trigger));
  checkFn(
    "(d) a run that keeps reading is asked the fan-out question once, then not again until the set grows",
    // THE PROPERTY THE FIRST VERSION OF THIS FIXTURE DID NOT REACH: it ended at 27 units while the
    // ask was recorded at 16, so the re-arm threshold (16 + 12 = 28) was never crossed and this
    // check proved suppression only. An independent review caught that. With 40 units the run must
    // produce exactly TWO asks — the first at the batch that crossed the threshold, the second at
    // the first count that is a full step past it — and nothing in between.
    !!outcome &&
      outcome.inspected >= REARM_AT &&
      fanoutTriggers.length === 2 &&
      fanoutTriggers[0] === `${FANOUT_TRIGGER_PREFIX}${FIRST_BATCH} independent inspected units without a state-changing action` &&
      fanoutTriggers[1] === `${FANOUT_TRIGGER_PREFIX}${REARM_AT} independent inspected units without a state-changing action`,
    JSON.stringify({
      inspected: outcome?.inspected,
      rearmAt: REARM_AT,
      fanout: fanoutTriggers,
      reflections: outcome?.reflectionCalls,
    }),
  );
  checkFn(
    "(d) the run is NOT silenced: it still reaches its own finish after the guard",
    // `stopReason === "finished"` is the loop's own terminal for an ACCEPTED finish (loop.ts
    // returns it directly when the finish call succeeds), so it is the ending itself and not a
    // proxy for it: the registered tool's `onFinish` callback is never reached on this path.
    !!outcome && outcome.stopReason === "finished" && outcome.summary === "units read",
    JSON.stringify({ stopReason: outcome?.stopReason, summary: outcome?.summary, calls: outcome?.callCount }),
  );
  checkFn(
    "(d) the count metronome still carries the run: the fan-out guard did not silence the record",
    // WHAT THIS REPLACES, and why: the first version of this assertion was
    // `outcome.reflectionCalls >= fanoutTriggers.length`, which is TAUTOLOGICAL — `reflectionCalls`
    // is `triggers.length` and `fanoutTriggers` is a filter of the same array, so it can only fail
    // if the fixture never ran. Worse, its NAME claimed a property the fixture's own numbers
    // contradict (guarded 11 reflections against 12 unguarded), and the code comment and §16 both
    // cited it as the assertion that killed the earlier metronome guard. It proved nothing.
    //
    // The property that IS true and DOES distinguish the designs: the run keeps being reviewed, and
    // the record's own count of the reflections it produced is positive and matches the ledger
    // triggers one-for-one. A guard that silenced the record — the failure mode this increment was
    // rejected for — shows up as a reflection count below the number of trigger rows, or as a run
    // that ends without a finish.
    !!outcome &&
      outcome.reflectionCalls > 0 &&
      outcome.reflectionCalls === outcome.triggers.length &&
      outcome.stopReason === "finished",
    JSON.stringify({
      reflections: outcome?.reflectionCalls,
      triggerRows: outcome?.triggers.length,
      fanout: fanoutTriggers.length,
      metronome: (outcome?.triggers || []).filter((trigger) => /three observational calls/.test(trigger)).length,
      stopReason: outcome?.stopReason,
    }),
  );

  // ── (h) the same gap, through a REAL run: the writer is wired, and the finish gate sees it ──
  //
  // The (g) checks drive the writer and the ledger directly. This one asks the question they cannot:
  // does the LOOP actually open the entry, and does the run's own finish gate then see it? The
  // fixture is the (d) shape — read the units, never record a per-unit finding — with delegation
  // available, which is the one condition that arms the writer. It ends by trying to finish, so the
  // ending itself reports whether the gap reached the gate.
  const { registerDelegateTools } = await import("../core/tools/delegate");
  const integration: {
    openedRows: Array<Record<string, unknown>>;
    openQuestions: Array<{ id?: string; closingTool?: string; openedBy?: string }>;
    stopReason: string;
    summary: string;
  } = await (async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-fanout-writer-"));
    const prevHomeInner = process.env.CLASP_HOME;
    process.env.CLASP_HOME = path.join(root, ".clasp-home-writer");
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      const names = Array.from({ length: 18 }, (_v, index) => `src/unit-${index}.ts`);
      for (const name of names) fs.writeFileSync(path.join(projectRoot, name), `export const value = "${name}";\n`);
      const config = loadConfig(projectRoot);
      const store = new CapsuleStore(projectRoot);
      const registry = new Registry();
      registerFsTools(registry);
      registerFinishTool(registry, () => undefined);
      registerDelegateTools(registry);
      let turn = 0;
      const provider = new MockProvider([
        {
          // Nothing here produces a per-unit finding: the run reads and then tries to finish.
          match: () => true,
          reply: () => {
            turn += 1;
            if (turn === 1) {
              return { toolCalls: [{ name: "read_files", arguments: { files: names.slice(0, 16).map((path) => ({ path })) } }] };
            }
            return { toolCalls: [{ name: "finish", arguments: { summary: "read the units", noWorkspaceChange: true } }] };
          },
        },
      ]);
      const run = await runAgent({
        task: "Read every unit under src and report what each one declares.",
        projectRoot,
        provider,
        registry,
        config,
        systemPrompt: "",
        compileContext: (task: string) => compileContext({ root: projectRoot, task, store, config }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 12,
        intentClarify: "off",
        adaptiveTaskLoop: true,
        // THE ARMING CONDITION: the host can serve delegate_tasks, which is the acquisition the
        // writer names. Without it the writer stays silent by design (asserted in (g)).
        delegateTasks: async () => [],
      });
      const ledgerPath = path.join(projectRoot, ".clasp", "runs", run.runId, "ledger.jsonl");
      const rows = fs.existsSync(ledgerPath)
        ? fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { kind?: string; data?: Record<string, unknown> })
        : [];
      return {
        openedRows: rows.filter((row) => row.kind === "sufficiency.opened").map((row) => (row.data || {}) as Record<string, unknown>),
        openQuestions: (run.openQuestions || []).map((entry) => ({ id: entry.id, closingTool: entry.closingTool })),
        stopReason: run.stopReason,
        summary: run.summary,
      };
    } finally {
      if (prevHomeInner === undefined) delete process.env.CLASP_HOME;
      else process.env.CLASP_HOME = prevHomeInner;
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  })();
  const writerRow = integration.openedRows.find((row) => String(row.openedBy || "") === "fanout");
  checkFn(
    "(h) a real run records the gap as a `sufficiency.opened` row with `openedBy: fanout`",
    !!writerRow &&
      (writerRow.entry as { closingTool?: string } | undefined)?.closingTool === undefined &&
      Number(writerRow.unanswered) === 16 &&
      Number(writerRow.units) === 16 &&
      writerRow.blocking === false,
    JSON.stringify({ opened: integration.openedRows, stopReason: integration.stopReason }),
  );
  checkFn(
    "(h) and the run is NOT refused a finish over it — the gap is recorded, the model still decides",
    // THE ADDITIVITY ASSERTION, and the one this increment originally failed. The first version set
    // `closingTool`, which routed the entry through `sufficiencyFinishDenial` and flipped a run that
    // had previously closed `finished` to `under-informed`. That is a new finish-refusal semantic,
    // which the additive spec forbids ("choose the tool", "standards are shown, not enforced"). So the
    // run must still reach its own finish, with the gap in its ledger and in its working block.
    integration.stopReason === "finished" &&
      integration.openQuestions.length > 0,
    JSON.stringify({ stopReason: integration.stopReason, openQuestions: integration.openQuestions, summary: integration.summary.slice(0, 200) }),
  );
}

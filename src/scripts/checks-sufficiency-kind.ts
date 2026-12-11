/**
 * D6 — THE SUFFICIENCY BAR IS A FUNCTION OF THE CRITERION'S KIND, NOT OF WHAT WAS READ.
 *
 * WHY THIS EXISTS
 *
 * The fan-out ledger writer had ONE bar for every criterion — "one result per unit, each quoting
 * the evidence observed in that unit" — and made its question's count the size of everything the
 * run had read. MEASURED (`run_mupvh8g8_7b4ep8`): all 14 `sufficiency.opened` events asked that one
 * question with the count rising monotonically (12 → 13 → … → 21 → 29), every one `openedBy:"fanout"`,
 * `blocking:false`, `acquisition:"delegate_tasks"` — and `delegate_tasks` was refused five times
 * while all nine packages recorded `run.completed`. So reading a file created a debt, the denominator
 * grew with every inspection, a completed package still read as unverified, and the build-shaped
 * deliverable (C1 — "redesign the site, update the live code") was never reached.
 *
 * WHAT IT ASSERTS
 *
 *   (a) a BUILD-shaped criterion's entry carries the directive's replacement wording, and an ANALYSIS
 *       criterion's entry keeps today's per-unit bar — both read off the real builder
 *       (`fanoutSufficiencyGap`), not off a copy of its table;
 *   (b) a `constraint` and a `verification` criterion each get their own bar, distinct from each
 *       other and from both deliverable bars;
 *   (c) a COMPLETED-BUT-UNVERIFIED child resolves the need for the units it covered — driven through
 *       the real `resolveSufficiencyForDelegatedChild` with a fixture child result: full coverage
 *       closes the entry (or stamps it `blocked` with the reason), partial coverage leaves it open
 *       for exactly the uncovered units, and the count never rises;
 *   (d) the count cannot rise monotonically across rounds for a build-shaped brief: the builder run
 *       twice over a growing inspected set (12 then 29 units) produces the SAME question, so the
 *       ledger refreshes one entry instead of appending a larger one;
 *   (e) nothing here can refuse a finish — every entry this file builds has no `closingTool`, is
 *       unactionable to `viewSufficiency`, and leaves `sufficiencyFinishDenial` undefined.
 *
 * REVERT PROOF. `CLASP_REVERT_SUFFICIENCY_KIND=1`, read INSIDE `fanoutSufficiencyGap`,
 * `sufficiencyEvidenceBar` and `resolveSufficiencyForDelegatedChild` (never at a call site — a switch
 * a check cannot reach is not a proof), restores the pre-D6 world: one audit-shaped bar, the
 * count-shaped question, and a child that resolves nothing. (a), (b), (c) and (d) go red; (e) stays
 * green, because "no entry may refuse a finish" is a property of BOTH worlds and is exactly the
 * property this change was not allowed to touch.
 */
export async function runSufficiencyKindCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const { fanoutSufficiencyGap, unitCoverage } = await import("../core/agent/reflection-payload");
  const { createRunWorkingSet } = await import("../core/agent/working-set");
  const {
    openSufficiencyQuestion,
    renderSufficiencyBlock,
    resolveSufficiencyForDelegatedChild,
    sufficiencyFinishDenial,
    viewSufficiency,
  } = await import("../core/agent/sufficiency");

  /**
   * The directive's own replacement wording for a build-shaped criterion, TYPED OUT HERE
   * (`CLASP_FIX_DIRECTIVE.md` §D6, its two printed lines joined by one space because this is one
   * ledger string). The check must prove the string that reaches the ledger, not a constant both
   * sides import.
   */
  const DIRECTIVE_BUILD_BAR =
    "the deliverable changed in the workspace and the project's own check was run against it; " +
    "per-unit results are required only for units the criterion names explicitly";
  /** The bar every criterion got before D6 — what an analysis deliverable must still get. */
  const TODAYS_PER_UNIT_BAR = "one result per unit, each quoting the evidence observed in that unit";
  const DIRECTIVE_CONSTRAINT_BAR =
    "the constraint was not violated, with the specific observation that would violate it";
  const DIRECTIVE_VERIFICATION_BAR =
    "a command's exit code, or the rendered state it was run against";

  /** A working set holding `count` readable units, with the findings the run has recorded. */
  const held = (
    count: number,
    criterion?: string,
    findings: Array<{ statement: string; evidenceRefs: string[] }> = [],
  ) => {
    const workingSet = createRunWorkingSet({
      runId: "run_sufficiency_kind_probe",
      ...(criterion ? { activeCriterionId: criterion } : {}),
    });
    for (let index = 0; index < count; index += 1) {
      workingSet.inspected.push({ path: `src/unit-${index}.ts`, ranges: [], sha256: "" });
    }
    workingSet.findings = findings;
    return workingSet;
  };
  /** The real builder, with the optional kind/coverage inputs this increment added. */
  const gapOf = (
    workingSet: ReturnType<typeof held>,
    opts: { criterionKind?: Parameters<typeof fanoutSufficiencyGap>[0]["criterionKind"]; coveredUnits?: string[] } = {},
  ) =>
    fanoutSufficiencyGap({
      workingSet,
      delegationAvailable: true,
      ...(opts.criterionKind ? { criterionKind: opts.criterionKind } : {}),
      ...(opts.coveredUnits ? { coveredUnits: opts.coveredUnits } : {}),
    });
  /** Open a real ledger entry from a real builder output (the loop's own call, minus the loop). */
  const openFrom = (gap: NonNullable<ReturnType<typeof gapOf>>, entries: Parameters<typeof openSufficiencyQuestion>[0] = []) =>
    openSufficiencyQuestion(entries, {
      question: gap.question,
      ...(gap.target ? { target: gap.target } : {}),
      expectedEvidence: gap.expectedEvidence,
      openedBy: "fanout",
    });

  // ── (a) the builder's bar follows the criterion's KIND ─────────────────────
  const buildGap = gapOf(held(14, "C1"), { criterionKind: "deliverable-build" });
  const analysisGap = gapOf(held(14, "C1"), { criterionKind: "deliverable-analysis" });
  const unspecifiedGap = gapOf(held(14, "C1"));
  checkFn(
    "(a) a BUILD-shaped criterion carries the directive's wording, measured on the real builder",
    buildGap !== null &&
      buildGap.expectedEvidence === DIRECTIVE_BUILD_BAR &&
      buildGap.target === "C1" &&
      buildGap.unanswered === 14 &&
      buildGap.units === 14 &&
      buildGap.unansweredUnits.length === 14 &&
      // The acquisition it records is the project's own check, not the delegation the measured run
      // refused five times.
      buildGap.acquisition === "run_command",
    JSON.stringify(buildGap),
  );
  checkFn(
    "(a) an ANALYSIS criterion keeps today's per-unit bar — named explicitly, and by default",
    analysisGap !== null &&
      analysisGap.expectedEvidence === TODAYS_PER_UNIT_BAR &&
      unspecifiedGap !== null &&
      unspecifiedGap.expectedEvidence === TODAYS_PER_UNIT_BAR &&
      // ...and it keeps the question that bar is asked with: the count is the unanswered set.
      unspecifiedGap.question === "14 unit(s) in this context have no per-unit result for C1; reading a unit is not a result" &&
      analysisGap.question === unspecifiedGap.question,
    JSON.stringify({ named: analysisGap, dflt: unspecifiedGap }),
  );
  checkFn(
    "(a) the build-shaped question is not the audit-shaped one: no unit count is in it at all",
    // This is what makes (d) possible: an identical question refreshes an entry, while a question
    // whose count moved appends a new one. The build bar asks about the deliverable, so there is no
    // count for the run's reading to inflate.
    buildGap !== null &&
      !/\d+ unit\(s\)/.test(buildGap.question) &&
      /has the deliverable changed in the workspace/.test(buildGap.question) &&
      /for C1:/.test(buildGap.question) &&
      buildGap.question !== unspecifiedGap?.question,
    JSON.stringify({ build: buildGap?.question, analysis: unspecifiedGap?.question }),
  );

  // ── (b) constraint and verification each get their own bar ─────────────────
  const constraintGap = gapOf(held(14, "C2"), { criterionKind: "constraint" });
  const verificationGap = gapOf(held(14, "C3"), { criterionKind: "verification" });
  const preserveGap = gapOf(held(14, "C4"), { criterionKind: "preserve" });
  const bars = [
    buildGap?.expectedEvidence,
    analysisGap?.expectedEvidence,
    constraintGap?.expectedEvidence,
    verificationGap?.expectedEvidence,
  ];
  checkFn(
    "(b) a constraint and a verification criterion each get their own bar",
    constraintGap?.expectedEvidence === DIRECTIVE_CONSTRAINT_BAR &&
      verificationGap?.expectedEvidence === DIRECTIVE_VERIFICATION_BAR &&
      constraintGap.question !== verificationGap.question &&
      // Four kinds, four distinct bars, none of them a score or a threshold.
      new Set(bars).size === 4 &&
      // `preserve` is not in D6's table: it keeps the bar it had rather than being guessed at.
      preserveGap?.expectedEvidence === TODAYS_PER_UNIT_BAR,
    JSON.stringify({ bars, constraint: constraintGap?.question, verification: verificationGap?.question }),
  );

  // ── (c) a completed-but-unverified child resolves the need for ITS units ───
  const childWorkingSet = held(6, "C1");
  const childGap = gapOf(childWorkingSet);
  if (!childGap) throw new Error("the fixture working set produced no gap — the check cannot run");
  const coveredUnits = childGap.unansweredUnits.slice(0, 4);
  const uncoveredUnits = childGap.unansweredUnits.slice(4);
  const opened = openFrom(childGap);
  const partial = resolveSufficiencyForDelegatedChild(opened.entries, {
    units: childGap.unansweredUnits,
    child: {
      units: coveredUnits,
      accepted: false,
      handle: "child:run_fixture_b1_pkg1",
      reason: "stopped on its allowance before the last two units",
    },
  });
  // The builder's own next pass, told what the child covered: the count must MEET the narrowed
  // entry (not exceed it), so the question is refreshed rather than re-opened larger.
  const afterChildGap = gapOf(childWorkingSet, { coveredUnits });
  const afterChild = afterChildGap ? openFrom(afterChildGap, partial.entries) : undefined;
  checkFn(
    "(c) a completed-but-unverified child leaves the need open for EXACTLY the units it did not cover",
    opened.entries.length === 1 &&
      partial.resolved.length === 0 &&
      partial.blocked === false &&
      partial.covered.length === 4 &&
      partial.remaining.length === 2 &&
      partial.narrowed.length === 1 &&
      partial.entries[0].status === "open" &&
      // The count is rewritten DOWN to 2 — the pre-D6 behaviour was to re-open at 6 and grow.
      partial.entries[0].question === "2 unit(s) in this context have no per-unit result for C1; reading a unit is not a result" &&
      // And the real builder agrees with the narrowed entry: same text, so the ledger refreshes.
      afterChildGap?.question === partial.entries[0].question &&
      afterChild?.opened === false &&
      afterChild?.entries.length === 1,
    JSON.stringify({
      remaining: partial.remaining,
      uncovered: uncoveredUnits,
      question: partial.entries[0].question,
      builderQuestion: afterChildGap?.question,
      openedAgain: afterChild?.opened,
      entries: afterChild?.entries.length,
    }),
  );
  const allSix = resolveSufficiencyForDelegatedChild(opened.entries, {
    units: childGap.unansweredUnits,
    child: {
      units: childGap.unansweredUnits,
      accepted: false,
      handle: "child:run_fixture_b1_pkg2",
      reason: "the package completed and no audit verified it",
    },
  });
  const acceptedSix = resolveSufficiencyForDelegatedChild(opened.entries, {
    units: childGap.unansweredUnits,
    child: { units: childGap.unansweredUnits, accepted: true, handle: "child:run_fixture_b1_pkg3" },
  });
  checkFn(
    "(c) full coverage closes the need: `resolved` when the child was accepted, `blocked` with the reason when it completed unverified",
    allSix.resolved.length === 1 &&
      allSix.blocked === true &&
      allSix.remaining.length === 0 &&
      allSix.entries[0].status === "closed" &&
      /^blocked: child:run_fixture_b1_pkg2 completed unverified over every unit this entry named — the package completed and no audit verified it$/.test(
        String(allSix.entries[0].closedBy || ""),
      ) &&
      acceptedSix.resolved.length === 1 &&
      acceptedSix.blocked === false &&
      /^resolved: child:run_fixture_b1_pkg3 returned a result for every unit this entry named$/.test(
        String(acceptedSix.entries[0].closedBy || ""),
      ) &&
      // Neither outcome can hold the run: the entry is closed, not re-opened, and either way it has
      // no `closingTool` — a child's verdict is information, never a new finish refusal.
      allSix.entries[0].closingTool === undefined &&
      acceptedSix.entries[0].closingTool === undefined &&
      viewSufficiency(allSix.entries).open.length === 0 &&
      sufficiencyFinishDenial(allSix.entries) === undefined,
    JSON.stringify({ blocked: allSix.entries[0], accepted: acceptedSix.entries[0] }),
  );
  const elsewhere = resolveSufficiencyForDelegatedChild(opened.entries, {
    units: childGap.unansweredUnits,
    child: { units: ["src/somewhere-else.ts"], accepted: true, handle: "child:run_fixture_b1_pkg4" },
  });
  checkFn(
    "(c) a child that covered none of THIS need's units resolves nothing",
    elsewhere.covered.length === 0 &&
      elsewhere.resolved.length === 0 &&
      elsewhere.narrowed.length === 0 &&
      elsewhere.entries.length === 1 &&
      elsewhere.entries[0].question === opened.entries[0].question,
    JSON.stringify({ covered: elsewhere.covered, entries: elsewhere.entries }),
  );

  // ── (d) no monotone rise for a build-shaped brief ──────────────────────────
  // The measured shape, replayed: 12 units read, then 29 — the same criterion, the same run, a
  // growing inspected set. Pre-D6 this produced q1 "12 unit(s) …" then q2 "29 unit(s) …".
  const firstPass = gapOf(held(12, "C1"), { criterionKind: "deliverable-build" });
  const secondPass = gapOf(held(29, "C1"), { criterionKind: "deliverable-build" });
  if (!firstPass || !secondPass) throw new Error("the count-rise fixture produced no gap");
  const firstEntry = openFrom(firstPass);
  const secondEntry = openFrom(secondPass, firstEntry.entries);
  checkFn(
    "(d) a growing inspected set does not open a larger question of the same shape (build-shaped brief)",
    secondPass.question === firstPass.question &&
      secondEntry.opened === false &&
      secondEntry.entries.length === 1 &&
      secondEntry.entries.filter((entry) => entry.status === "open").length === 1 &&
      secondPass.unanswered === 29 &&
      // The ledger still SEES all 29 unanswered units; the bar simply does not bill for them.
      secondPass.expectedEvidence === DIRECTIVE_BUILD_BAR,
    JSON.stringify({
      pass1: { question: firstPass.question, unanswered: firstPass.unanswered },
      pass2: { question: secondPass.question, unanswered: secondPass.unanswered },
      opened: secondEntry.opened,
      entries: secondEntry.entries.length,
      openEntries: secondEntry.entries.filter((entry) => entry.status === "open").length,
    }),
  );

  // ── (e) nothing here can refuse a finish ───────────────────────────────────
  const everyKind = [buildGap, analysisGap, constraintGap, verificationGap, unspecifiedGap];
  const refusalProof = everyKind.map((gap) => {
    if (!gap) return { kind: "missing", blocking: -1, denial: "no gap" };
    const ledger = openFrom(gap);
    const view = viewSufficiency(ledger.entries);
    const rendered = renderSufficiencyBlock(ledger.entries);
    return {
      question: gap.question,
      closingTool: ledger.entry?.closingTool ?? null,
      acquisitionLocator: ledger.entry?.acquisitionLocator ?? null,
      blocking: view.blocking.length,
      unactionable: view.unactionable.length,
      denial: sufficiencyFinishDenial(ledger.entries) ?? null,
      renderedNoAcquisition: /no acquisition is named for this/.test(rendered),
      renderedQuestion: rendered.includes(gap.question),
    };
  });
  checkFn(
    "(e) no entry this bar produces can refuse a finish: no closingTool, nothing blocking, and it is still rendered",
    refusalProof.every(
      (row) =>
        row.closingTool === null &&
        row.acquisitionLocator === null &&
        row.blocking === 0 &&
        row.unactionable === 1 &&
        row.denial === null &&
        row.renderedNoAcquisition === true &&
        row.renderedQuestion === true,
    ),
    JSON.stringify(refusalProof.map((row) => ({ blocking: row.blocking, denial: row.denial, q: row.question }))),
  );
  checkFn(
    "(e) the child-resolved entries are equally incapable of refusing, blocked or resolved",
    [allSix, acceptedSix, partial].every(
      (outcome) =>
        outcome.entries.every((entry) => entry.closingTool === undefined) &&
        viewSufficiency(outcome.entries).blocking.length === 0 &&
        sufficiencyFinishDenial(outcome.entries) === undefined,
    ),
    JSON.stringify({
      blocked: viewSufficiency(allSix.entries).blocking.length,
      accepted: viewSufficiency(acceptedSix.entries).blocking.length,
      partial: viewSufficiency(partial.entries).blocking.length,
    }),
  );

  // ── the coverage arithmetic the whole file rests on ────────────────────────
  checkFn(
    "the fixture's own coverage arithmetic is the real one (6 units, none answered)",
    (() => {
      const coverage = unitCoverage(childWorkingSet);
      return (
        coverage.units.length === 6 &&
        coverage.answered === 0 &&
        coverage.unanswered.length === 6 &&
        childGap.units === 6 &&
        // A finding that references a unit turns the question off — the writer's own gate, unchanged.
        gapOf(
          held(6, "C1", [
            { statement: "unit 0", evidenceRefs: ["src/unit-0.ts"] },
            { statement: "unit 1", evidenceRefs: ["src/unit-1.ts"] },
            { statement: "unit 2", evidenceRefs: ["src/unit-2.ts"] },
            { statement: "unit 3", evidenceRefs: ["src/unit-3.ts"] },
            { statement: "unit 4", evidenceRefs: ["src/unit-4.ts"] },
            { statement: "unit 5", evidenceRefs: ["src/unit-5.ts"] },
          ]),
        ) === null
      );
    })(),
    JSON.stringify(unitCoverage(childWorkingSet)),
  );

  // ── (f) THE WIRING: a contract criterion becomes a kind, and the kind becomes a bar ──────────
  /**
   * (a)-(e) prove the builder OBEYS a kind. They cannot prove anything ever names one: the loop is
   * the only caller that holds a contract, and `sufficiencyKindForCriterion` is the translation it
   * uses. Driven directly here, then END TO END through the real builder, so a classifier that
   * returned a kind the builder ignored would still go red.
   */
  const { sufficiencyKindForCriterion } = await import("../core/agent/sufficiency");
  const kindTable = [
    { kind: "deliverable" as const, delivery: "required" as const, expect: "deliverable-build" },
    { kind: "deliverable" as const, delivery: "unknown" as const, expect: "deliverable-analysis" },
    { kind: "deliverable" as const, delivery: "not_needed" as const, expect: "deliverable-analysis" },
    { kind: "deliverable" as const, delivery: undefined, expect: "deliverable-analysis" },
    { kind: "constraint" as const, delivery: "required" as const, expect: "constraint" },
    { kind: "verification" as const, delivery: "required" as const, expect: "verification" },
    { kind: "preserve" as const, delivery: "required" as const, expect: "preserve" },
    { kind: undefined, delivery: "required" as const, expect: undefined },
  ];
  const kindRows = kindTable.map((row) => ({
    ...row,
    got: sufficiencyKindForCriterion(row.kind, row.delivery),
    // The bar the REAL builder gives that kind, so the table cannot drift from the builder.
    bar: gapOf(held(9, "C1"), row.kind ? { criterionKind: sufficiencyKindForCriterion(row.kind, row.delivery) } : {})
      ?.expectedEvidence,
  }));
  checkFn(
    "(f) a contract criterion's kind maps to D6's bar, and the real builder serves that bar",
    kindRows.every((row) => row.got === row.expect) &&
      kindRows[0].bar === DIRECTIVE_BUILD_BAR &&
      kindRows.slice(1, 4).every((row) => row.bar === TODAYS_PER_UNIT_BAR) &&
      kindRows[4].bar === DIRECTIVE_CONSTRAINT_BAR &&
      kindRows[5].bar === DIRECTIVE_VERIFICATION_BAR &&
      kindRows[6].bar === TODAYS_PER_UNIT_BAR &&
      kindRows[7].bar === TODAYS_PER_UNIT_BAR,
    JSON.stringify(kindRows.map((row) => ({ kind: row.kind, delivery: row.delivery, got: row.got }))),
  );
  checkFn(
    "(f) only a REQUIRED workspace change is a build: the same deliverable criterion without it keeps the per-unit bar",
    sufficiencyKindForCriterion("deliverable", "required") === "deliverable-build" &&
      sufficiencyKindForCriterion("deliverable", "unknown") === "deliverable-analysis" &&
      gapOf(held(9, "C1"), { criterionKind: "deliverable-build" })?.question !==
        gapOf(held(9, "C1"), { criterionKind: "deliverable-analysis" })?.question,
    JSON.stringify({
      required: sufficiencyKindForCriterion("deliverable", "required"),
      unknown: sufficiencyKindForCriterion("deliverable", "unknown"),
    }),
  );
  /**
   * (f2) THE OBSERVED FACTS SETTLE A CONTRACT THAT SAYS `unknown` — MEASURED DEFECT, this round.
   *
   * `run_mur69b4c_a1i2z0` (2026-10-02) was a live-site redesign on the FALLBACK contract
   * (`usedModel: false`, `workspaceDelivery: "unknown"`). The first version of this classifier sent
   * `unknown` to the per-unit bar, so the run was accounted PER FILE READ and its ledger filled with
   * nine rising-debt entries — "10 unit(s) … reading a unit is not a result" climbing to **18** —
   * while the edits it actually made went unjudged. `workspaceMutated` (this loop's own flag) and
   * `artifactTargets` (the contract's own named files) are facts, so they decide it; an explicit
   * `not_needed` still wins over both, because that one is an answer rather than a silence.
   */
  const observedCases = [
    { label: "unknown + workspace already mutated", args: ["deliverable", "unknown", { workspaceMutated: true }], expect: "deliverable-build" },
    { label: "unknown + contract names an artifact", args: ["deliverable", "unknown", { artifactTargets: 2 }], expect: "deliverable-build" },
    { label: "unknown + nothing observed yet", args: ["deliverable", "unknown", { workspaceMutated: false, artifactTargets: 0 }], expect: "deliverable-analysis" },
    { label: "not_needed stays analysis even when mutated", args: ["deliverable", "not_needed", { workspaceMutated: true }], expect: "deliverable-analysis" },
    { label: "required is unchanged by the observed facts", args: ["deliverable", "required", { workspaceMutated: false }], expect: "deliverable-build" },
  ] as const;
  const observedRows = observedCases.map((row) => ({
    label: row.label,
    got: sufficiencyKindForCriterion(
      row.args[0] as "deliverable",
      row.args[1] as "unknown",
      row.args[2] as { workspaceMutated?: boolean; artifactTargets?: number },
    ),
    expect: row.expect,
    // The bar the REAL builder serves for that kind, so the table cannot drift from the builder.
    bar: gapOf(held(9, "C1"), { criterionKind: row.expect as "deliverable-build" })?.expectedEvidence,
  }));
  checkFn(
    "(f2) a contract that says `unknown` is settled by what the run has SHOWN, and the builder serves that bar",
    observedRows.every((row) => row.got === row.expect) &&
      observedRows[0].bar === DIRECTIVE_BUILD_BAR &&
      observedRows[1].bar === DIRECTIVE_BUILD_BAR &&
      observedRows[2].bar === TODAYS_PER_UNIT_BAR &&
      observedRows[3].bar === TODAYS_PER_UNIT_BAR,
    JSON.stringify(observedRows.map((row) => ({ [row.label]: row.got }))),
  );

  // ── (g) THE WIRING, AT THE LOOP: both readers of the kind and of a child's coverage ─────────
  /**
   * TEXT CANNOT SEE REACHABILITY — this is a source contract and is recorded as one. What it CAN
   * guard positionally: the delegate branch is where the resolver is called, the acceptance
   * predicate is the imported one rather than a re-spelling, and the fan-out call site passes BOTH
   * optional inputs. `run_mupvh8g8_7b4ep8` is the reason each of those is a separate assertion.
   */
  const fs = await import("fs");
  const path = await import("path");
  const loopSrc = fs.readFileSync(path.join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  const fanoutCall = /fanoutSufficiencyGap\(\{[\s\S]{0,400}?criterionKind: fanoutKind[\s\S]{0,200}?coveredUnits: \[\.\.\.delegatedReturnedUnits\]/.exec(
    loopSrc,
  );
  checkFn(
    "(g) the fan-out writer is called with the criterion's kind, the observed facts, AND the units a batch already returned",
    !!fanoutCall &&
      /const fanoutKind = sufficiencyKindForCriterion\(\s*fanoutCriterion\?\.kind,\s*taskContract\?\.workspaceDelivery,\s*\{\s*workspaceMutated,\s*artifactTargets: taskContract\?\.artifactTargets\?\.length \?\? 0,\s*\},?\s*\)/.test(
        loopSrc,
      ),
    `call=${!!fanoutCall}`,
  );
  const delegateBranch = loopSrc.indexOf("if (delegatedMutation) {");
  /**
   * THE COVERAGE IS NOW ONE CLOSURE WITH TWO GATES. This check is positional, so it reads the new
   * shape rather than the old one — without weakening what it asserts: the ACCEPTANCE predicate is
   * still the imported `delegatedResultAccepted`, the units are still the batch's own `scope`, the
   * need is still `coverageNow.unanswered`, the resolver is still called from the delegate branch,
   * and that call still precedes the write_file/edit_file branch. What is new is that the closure
   * has a SECOND call site for the measured shape (`delegatedMutation` is false whenever the batch
   * answered `ok:false`, which is exactly the partial batch `run_muranob0_q2rz6x` bought): the check
   * below pins that one too, since a closure with one caller cannot resolve what the other needs.
   */
  const coverageImpl = loopSrc.indexOf("const resolveDelegatedBatchCoverage = (): void => {");
  const resolveInBranch = loopSrc.indexOf("resolveDelegatedBatchCoverage();", delegateBranch);
  const writeBranch = loopSrc.indexOf('if (call.name === "write_file" || call.name === "edit_file")');
  checkFn(
    "(g) a returned delegate batch RESOLVES the open need inside the delegate branch, before the next branch",
    delegateBranch > -1 &&
      coverageImpl > -1 &&
      coverageImpl < delegateBranch &&
      resolveInBranch > delegateBranch &&
      writeBranch > resolveInBranch &&
      /const rejected = batchResults\.filter\(\(result\) => !delegatedResultAccepted\(result\)\)/.test(loopSrc) &&
      /units: coverageNow\.unanswered/.test(loopSrc) &&
      /resolveSufficiencyForDelegatedBatch\(workingSet\.openQuestions/.test(loopSrc) &&
      /for \(const unit of scopeUnitsOf\(batchArgs\[index\]\)\) \{[\s\S]{0,200}?delegatedReturnedUnits\.add\(unit\)/.test(loopSrc),
    JSON.stringify({ delegateBranch, coverageImpl, resolveInBranch, writeBranch }),
  );
  const nonMutatingGate = /if \(\s*call\.name === "delegate_tasks" &&\s*\(\(toolResult\.data as \{ packages\?: DelegatedTaskResult\[\] \} \| undefined\)\?\.packages \|\| \[\]\)\.length > 0\s*\) \{\s*resolveDelegatedBatchCoverage\(\);\s*\}/.exec(
    loopSrc,
  );
  checkFn(
    "(g) a batch that returned packages but did NOT move the workspace resolves its coverage too, before the next branch",
    !!nonMutatingGate &&
      nonMutatingGate.index > resolveInBranch &&
      writeBranch > nonMutatingGate.index,
    `gate=${!!nonMutatingGate}`,
  );
  checkFn(
    "(g) the resolved/narrowed outcomes are ledger kinds the event union accepts, openedBy the fanout writer",
    /ledger\.append\("sufficiency\.closed", \{[\s\S]{0,300}?openedBy: "fanout"/.test(loopSrc) &&
      /ledger\.append\("sufficiency\.narrowed", \{[\s\S]{0,300}?openedBy: "fanout"/.test(loopSrc) &&
      (await import("../core/kernel/contracts")).RUN_EVENT_KINDS.includes("sufficiency.narrowed" as never),
    `kinds include narrowed`,
  );
}

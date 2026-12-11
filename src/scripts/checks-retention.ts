/** Run-history retention checks. Reverting the policy guards
 *  (prototype/retention-revert.cjs) must turn these red. */
export async function runRetentionCheck(
  checkFn: (name: string, ok?: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const {
    pruneRunHistory,
    renderRetentionReport,
    runIdsReferencedByGoals,
    retentionProtect,
  } = await import("../core/workspace/retention");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-retention-"));
  const runsRoot = path.join(root, ".clasp", "runs");
  const day = 24 * 60 * 60 * 1000;
  /** age in days → run id, so the fixture is readable and deterministic.
   *  run-10/run-11/run-13 are the newest three; run-12 sits outside the newest three
   *  but inside the age floor (its own test); run-04 is the protected one. */
  const fixture: Array<[string, number]> = [
    ["run-00", 60], ["run-01", 55], ["run-02", 50], ["run-03", 45], ["run-04", 35],
    ["run-05", 35], ["run-06", 20], ["run-07", 18], ["run-08", 16], ["run-09", 15],
    ["run-10", 2], ["run-11", 1], ["run-12", 13], ["run-13", 5],
  ];
  for (const [runId, ageDays] of fixture) {
    const dir = path.join(runsRoot, runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "ledger.jsonl"), `{"event":"run.started","runId":"${runId}"}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x".repeat(64), "utf8");
    const when = new Date(Date.now() - ageDays * day);
    fs.utimesSync(dir, when, when);
    fs.utimesSync(path.join(dir, "ledger.jsonl"), when, when);
  }
  // A directory that is not a run directory must never be touched.
  const foreign = path.join(runsRoot, "scratch-notes");
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, "keep.txt"), "not a run\n", "utf8");
  // A stray directory that only contains an `evidence/` folder is still not a run.
  const strayEvidence = path.join(runsRoot, "legibility");
  fs.mkdirSync(path.join(strayEvidence, "evidence"), { recursive: true });
  const strayFile = path.join(strayEvidence, "evidence", "note.txt");
  fs.writeFileSync(strayFile, "stray\n", "utf8");
  // The REAL run layout: `.clasp/runs/run_<id>/task-contract.json` with no ledger file.
  const realLayout = path.join(runsRoot, "run_abc123_xyz789");
  fs.mkdirSync(realLayout, { recursive: true });
  fs.writeFileSync(path.join(realLayout, "task-contract.json"), '{"objective":"old"}\n', "utf8");
  const oldWhen = new Date(Date.now() - 40 * day);
  fs.utimesSync(realLayout, oldWhen, oldWhen);
  fs.utimesSync(path.join(realLayout, "task-contract.json"), oldWhen, oldWhen);

  try {
    const dry = pruneRunHistory(root, { keepRuns: 3, keepDays: 14, dryRun: true, protect: (id) => id === "run-04" });
    checkFn(
      "dry run reports what would go and deletes nothing",
      dry.dryRun === true &&
        dry.removed.length === 10 &&
        !dry.removed.includes("run-04") &&
        fs.existsSync(path.join(runsRoot, "run-00")),
      `removed=${dry.removed.length} protected=${dry.removed.includes("run-04")}`,
    );
    checkFn(
      "the newest-N floor keeps the newest three regardless of age",
      !dry.removed.includes("run-13") && !dry.removed.includes("run-11") && !dry.removed.includes("run-10"),
      `removed=${dry.removed.join(",")}`,
    );
    checkFn(
      "the age floor keeps a run that is outside the newest-N",
      !dry.removed.includes("run-12") && dry.removed.includes("run-08"),
      `run-12(13d) removed=${dry.removed.includes("run-12")} · run-08(16d) removed=${dry.removed.includes("run-08")}`,
    );
    checkFn(
      "a protected run is kept and the reason is reported",
      dry.skipped.some((entry) => entry.runId === "run-04" && entry.reason === "protected"),
      JSON.stringify(dry.skipped),
    );
    checkFn(
      "a directory that is not a run is never considered",
      dry.skipped.some((entry) => entry.runId === "scratch-notes") && fs.existsSync(foreign),
      JSON.stringify(dry.skipped.filter((entry) => entry.runId === "scratch-notes")),
    );
    checkFn(
      "the real run layout (run_<id>/task-contract.json) is recognised, without a ledger file",
      dry.removed.includes("run_abc123_xyz789"),
      `removed=${dry.removed.includes("run_abc123_xyz789")} scanned=${dry.scanned}`,
    );
    checkFn(
      "a stray directory holding only evidence/ is not treated as a run",
      !dry.removed.includes("legibility") &&
        dry.skipped.some((entry) => entry.runId === "legibility") &&
        fs.existsSync(strayFile),
      JSON.stringify(dry.skipped.filter((entry) => entry.runId === "legibility")),
    );

    // ---- the durability graph: a live goal's evidence outlives the newest-N floor ----
    // Evidence lives INSIDE run directories, so a run a live goal still points at is
    // load-bearing: `loop.ts` requires a valid checksum to reopen an `evidence://` ref
    // and `core-kernel.ts` fails a criterion whose refs are gone. Retention's comment
    // claimed goal references were kept while the caller protected only the current run.
    // This drives the REAL GoalStore (CLASP_HOME pointed at a temp dir) so the store's
    // own record shape is part of what is proved, not just the predicate.
    const goalRun = "run-02"; // 50 days old: outside the newest three AND the age floor
    const goalWhen = new Date(Date.now() - 50 * day);
    const goalEvidenceDir = path.join(runsRoot, goalRun, "evidence");
    fs.mkdirSync(goalEvidenceDir, { recursive: true });
    const goalEvidenceFile = path.join(goalEvidenceDir, "E1.json");
    fs.writeFileSync(goalEvidenceFile, JSON.stringify({ id: "E1", body: "the proof" }), "utf8");
    // Writing evidence just bumped this run's mtime into the age floor; put it back, or
    // the fixture would silently stop testing an out-of-floor run at all.
    fs.utimesSync(goalEvidenceFile, goalWhen, goalWhen);
    fs.utimesSync(goalEvidenceDir, goalWhen, goalWhen);
    fs.utimesSync(path.join(runsRoot, goalRun), goalWhen, goalWhen);

    const prevClaspHome = process.env.CLASP_HOME;
    const goalsHome = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-retention-goals-"));
    process.env.CLASP_HOME = goalsHome;
    let referencedRuns: string[] = [];
    let goalProtectedPass: Awaited<ReturnType<typeof pruneRunHistory>> | null = null;
    try {
      const { GoalStore } = await import("../core/goals/store");
      const store = new GoalStore(root);
      const goal = store.create(
        {
          version: 1,
          objective: "keep the proof that lives inside an old run",
          deliverables: [],
          constraints: [],
          exclusions: [],
          sourceReferences: [],
          artifactTargets: [],
          criteria: [
            {
              id: "C1",
              statement: "the old run's evidence is still resolvable",
              origin: "user",
              required: true,
              acceptableEvidence: ["tool"],
              status: "unsatisfied",
              rationale: "",
              evidenceRefs: [`evidence://${goalRun}/E1`],
            },
          ],
          noDeliverable: false,
        },
        "goal_retention_fixture",
      );
      store.checkpoint(
        goal.id,
        { status: "paused", evidenceRefs: [`evidence://${goalRun}/E1`] },
        "evidence://run-01/checkpoint-2",
      );
      referencedRuns = runIdsReferencedByGoals(store.list());
      checkFn(
        "a live goal's evidence:// refs name every run that must survive pruning",
        referencedRuns.includes(goalRun) && referencedRuns.includes("run-01"),
        JSON.stringify(referencedRuns),
      );
      // The predicate the session's own retention pass uses, tested as itself — so the
      // wiring is covered by behaviour, not by a comment claiming it is wired.
      const protect = retentionProtect({
        currentRunId: "run-11",
        activeRunId: "run-10",
        goals: store.list(),
      });
      checkFn(
        "the session's protect predicate keeps the current run, the active run and goal runs",
        protect("run-11") && protect("run-10") && protect(goalRun) && protect("run-01"),
        JSON.stringify({ current: protect("run-11"), active: protect("run-10"), goal: protect(goalRun) }),
      );
      checkFn(
        "the session's protect predicate does not widen to unrelated old runs",
        !protect("run-00") && !protect("run-07") && !protect("scratch-notes"),
        JSON.stringify({ run00: protect("run-00"), run07: protect("run-07") }),
      );
      goalProtectedPass = pruneRunHistory(root, {
        keepRuns: 3,
        keepDays: 14,
        dryRun: true,
        protect,
      });
    } finally {
      if (prevClaspHome === undefined) delete process.env.CLASP_HOME;
      else process.env.CLASP_HOME = prevClaspHome;
      fs.rmSync(goalsHome, { recursive: true, force: true });
    }
    checkFn(
      "a run a paused goal still references is skipped as protected, by name",
      !!goalProtectedPass &&
        goalProtectedPass.skipped.some(
          (entry) => entry.runId === goalRun && entry.reason === "protected",
        ) &&
        goalProtectedPass.protected.includes(goalRun) &&
        !goalProtectedPass.removed.includes(goalRun),
      JSON.stringify({ protected: goalProtectedPass?.protected ?? [] }),
    );
    checkFn(
      "the referenced evidence is still resolvable after the pass",
      fs.existsSync(goalEvidenceFile),
      goalEvidenceFile,
    );
    checkFn(
      "the retention line names what was protected instead of only counting it",
      !!goalProtectedPass &&
        /protected \(/.test(renderRetentionReport(goalProtectedPass)) &&
        renderRetentionReport(goalProtectedPass).includes(goalRun),
      goalProtectedPass ? renderRetentionReport(goalProtectedPass) : "",
    );

    const real = pruneRunHistory(root, { keepRuns: 3, keepDays: 14, protect: (id) => id === "run-04" });
    checkFn(
      "a real run removes exactly the reported set",
      real.removed.length === 10 &&
        real.freedBytes > 0 &&
        fs.existsSync(path.join(runsRoot, "run-04")) &&
        fs.existsSync(path.join(runsRoot, "run-12")) &&
        fs.existsSync(path.join(runsRoot, "run-11")) &&
        !fs.existsSync(path.join(runsRoot, "run-00")),
      `removed=${real.removed.length} freed=${real.freedBytes} kept=${real.kept}`,
    );
    checkFn(
      "the report names what happened in one line",
      /removed 10 run\(s\)/.test(renderRetentionReport(real)) && /kept/.test(renderRetentionReport(real)),
      renderRetentionReport(real),
    );

    const again = pruneRunHistory(root, { keepRuns: 3, keepDays: 14, protect: (id) => id === "run-04" });
    checkFn(
      "pruning is idempotent — a second pass removes nothing",
      again.removed.length === 0 && again.freedBytes === 0,
      `removed=${again.removed.length}`,
    );

    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-retention-empty-"));
    const none = pruneRunHistory(fresh, { keepRuns: 3, keepDays: 14 });
    checkFn(
      "a project with no run history is not an error",
      none.scanned === 0 && none.removed.length === 0 && /nothing to prune/.test(renderRetentionReport(none)),
      renderRetentionReport(none),
    );
    fs.rmSync(fresh, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

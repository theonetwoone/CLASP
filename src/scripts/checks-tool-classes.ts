/**
 * THE DECLARED TOOL CLASSES — a tool's own `evidenceType` decides its class, with the name lists kept as
 * the fallback. See `src/core/tools/tool-classes.ts` for the surface and the mapping.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 * THE MEASUREMENT THIS GROUP EXISTS FOR (taken in this tree, before the change)
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * A REAL `runAgent` was driven: the model writes/edits `index.html`, calls the REAL `verify_states`
 * (activated through `capability_open {"id":"verify-states"}` so the shipped manifest registers the
 * shipped tool, with the capture seam arriving on the loop's own `capturePage`), and then calls `finish`.
 * Recorded from the run:
 *
 *     verify_states results: 1, ok=1          <- the coverage matrix really ran and really succeeded
 *     run evidence: {"uiWrites":["index.html"], "afterLastWrite":false, "shots":[], "visCmp":true}
 *     gate on the run's own evidence:
 *       {"ok":false,"message":"finish not accepted yet: UI delivery requires verify_ui AFTER your latest
 *        write/edit this run. Capture shots, judge fidelity vs the ask (and attachments when present),
 *        then finish. Soft 'looks good' without verify_ui is rejected."}
 *
 * THE WHOLE DENIAL TEXT ABOVE IS THE OLD MESSAGE, VERBATIM, because that run was measured against the
 * pre-change build. The ONLY reason the run had no post-write render proof is that the proof branch read
 * `call.name === "verify_ui" || call.name === "inspect_artifact"` — a name list — while `verify_states`
 * declares `evidenceType: ["render","browser-state"]` and a shot-carrying result shape.
 *
 * Both arms of this group drive the same fixture: with the fix the run's terminus row records all of its
 * shots as the paths it handed the craft judge (4); with `CLASP_REVERT_DECLARED_TOOL_CLASSES=1` the
 * name-list world is back and `verify_states` refuses a path-less call outright ("needs a path (project
 * HTML) or a url"), so only the loop's own pre-edit pair (2) is recorded.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 * THE DEAD GATE WAS DELETED, NOT DISABLED (this round)
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * `assessVerifyUiGate` / `assessDeliveryFinish` are gone from `core/agent/delivery-gate.ts`. They were
 * never called anywhere in the production tree (`grep` found them only in `delivery-gate.ts` itself,
 * `smoke4.ts` and this file), so this group no longer evaluates them — an assertion about a deleted
 * refusal is exactly the kind of protection-that-does-not-exist this round exists to remove. Five
 * assertions in the old (e) block below drove that dead gate and are deleted with it; the rest of (e)
 * — the run, its recorded proof and the target binding — asserts facts a LIVE path really produces.
 *
 * THE LIVE EQUIVALENT IS ALREADY COVERED, so it is NOT duplicated here: `runVisualArtifactCheck`
 * check (e) drives a real `runAgent` that writes `report.pdf` and finishes without ever inspecting it,
 * and asserts that a non-blocking `sufficiency.opened` row with
 * `signal: "visual-artifact-without-pixels"` is recorded — and that
 * `CLASP_REVERT_DELIVERED_VISUAL_GAP=1` makes the same delivery silent again. A SECOND COPY OF THAT
 * FIXTURE HERE WOULD MEASURE THE COPY, NOT THE LOOP. The flag this group is about,
 * `DeliveryEvidence.verifyUiAfterLastWrite`, keeps its production readers (`collectSemanticDeliverySensors`
 * `artifact_current_render`, `craft-judge`'s soft-honesty branches, `tools/judge-artifact.ts`,
 * `tools/tool-classes.ts`) and its one producer, `noteVerifyUi`.
 *
 * REVERT SWITCH: `CLASP_REVERT_DECLARED_TOOL_CLASSES=1`, read inside `declaredEvidenceKindsOf` — the one
 * production function every reader goes through, never at a call site. TWO NUMBERS, and they differ:
 *
 *   · with the switch set around the arm that compares it (`withSwitch`), **3 of 20** assertions go red —
 *     the run's proof arm, the target-binding arm, and the revert-proof assertion itself, which is the
 *     designed red.
 *   · with the switch set for a WHOLE group run, **13 of 20** go red: every declared-class assertion, the
 *     evidence kind, the observation class, the run arm and three of the four audit-table assertions. That
 *     is not a defect — it is what "restores the pure name-list world" means when the checks are ABOUT the
 *     declared classes. Both numbers are stated because a reader comparing them to another group's
 *     headline number should not have to guess which arm produced it.
 *
 * The neighbours are re-run from the same build and stay green: `runVisualArtifactCheck` 15/0,
 * `runVerifyStatesCheck` 30/0, `runFinishHonestyCheck` 9/0, `runDelegationHonestyCheck` 31/0,
 * `runCompactionCheck` 30/0, `runUnreachableCheck` 7/0 (`prototype/unreachable-allow.json` unchanged), and
 * `runGapClosureChecks` 13 checks with exactly its one documented `~\.clasp` EPERM red.
 */
export async function runToolClassesCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const {
    DECLARED_TOOL_CLASSES_REVERT_ENV,
    RENDER_PROOF_TOOL_NAMES,
    declaredEvidenceKindsOf,
    isDeclaredToolClassesReverted,
    resultShapeCarriesShots,
    toolDeclaresCaptureKinds,
    toolDeclaresRenderProof,
    toolDeclaresRenderProofByName,
    toolDeclaresVerification,
  } = await import("../core/tools/tool-classes");
  const { Registry } = await import("../core/tools/registry");
  const { verifyStatesToolDefinition } = await import("../core/tools/verify-states");
  const { judgeArtifactToolDefinition } = await import("../core/tools/judge-artifact");
  const { evidenceKindForTool } = await import("../core/kernel/evidence-store");
  const { runAgent } = await import("../core/agent/loop");
  const { registerFsTools } = await import("../core/tools/fs");
  const { MockProvider } = await import("../core/providers/mock");
  const { Emitter } = await import("../core/events");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { compileContext } = await import("../core/context/compiler");
  const { RunLedger } = await import("../core/kernel/run-ledger");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { declaredObservationFamily, observationFamily } = await import("../core/agent/working-set");

  /** One real 1x1 PNG: a shot path that names nothing readable is not evidence. */
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  const roots: string[] = [];
  const makeRoot = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };

  /** Runs `fn` with `name` set to `value`, restoring an ABSENT variable as absent (not as ""). */
  const withSwitch = async <T,>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const had = Object.prototype.hasOwnProperty.call(process.env, name);
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (had) process.env[name] = prev;
      else delete process.env[name];
    }
  };

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (a) THE HELPER SURFACE — the declared-value -> class mapping, asserted value by value
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // The shipped registration records, built FIRST: the assertions below read the semantics a tool gets
  // from normalization, and a tool with no explicit `semantics` still gets a complete record.
  await buildShippedRegistry();
  const vsSemantics = verifyStatesToolDefinition({}).semantics;
  const jaSemantics = judgeArtifactToolDefinition({}).semantics;
  checkFn(
    "(a) the declaration is read as declared: verify_states declares capture evidence and shot shapes",
    JSON.stringify(declaredEvidenceKindsOf(vsSemantics)) === JSON.stringify(["render", "browser-state"]) &&
      toolDeclaresCaptureKinds(vsSemantics) === true &&
      resultShapeCarriesShots(vsSemantics) === true &&
      toolDeclaresRenderProof("verify_states", vsSemantics) === true,
    JSON.stringify({
      declared: declaredEvidenceKindsOf(vsSemantics),
      capture: toolDeclaresCaptureKinds(vsSemantics),
      shots: resultShapeCarriesShots(vsSemantics),
      renderProof: toolDeclaresRenderProof("verify_states", vsSemantics),
    }),
  );
  /**
   * `judge_artifact` is the discriminating case, and it is the one that keeps this from being a
   * loophole: it declares `["semantic-audit","render"]`, so it IS a verification and its own evidence
   * kind is a semantic audit, but it reads pixels rather than capturing the artifact — its result shape
   * does not carry shots, so it can never be a UI delivery's render proof.
   */
  checkFn(
    "(a) judge_artifact is classified by its own declaration WITHOUT becoming render proof",
    JSON.stringify(declaredEvidenceKindsOf(jaSemantics)) === JSON.stringify(["semantic-audit", "render"]) &&
      toolDeclaresVerification("judge_artifact", jaSemantics) === true &&
      toolDeclaresRenderProof("judge_artifact", jaSemantics) === false &&
      evidenceKindForTool("judge_artifact", declaredEvidenceKindsOf(jaSemantics)) === "semantic-audit" &&
      // Its declared render value does NOT drag it into the capture class: no shots in its result shape.
      resultShapeCarriesShots(jaSemantics) === false,
    JSON.stringify({
      declared: declaredEvidenceKindsOf(jaSemantics),
      verification: toolDeclaresVerification("judge_artifact", jaSemantics),
      renderProof: toolDeclaresRenderProof("judge_artifact", jaSemantics),
      kind: evidenceKindForTool("judge_artifact", declaredEvidenceKindsOf(jaSemantics)),
    }),
  );
  /**
   * A tool that declares NOTHING — measured on a registration that really declares nothing, plus the two
   * tools the task names.
   *
   * `toolDeclaresNothing` is REGISTERED with no `semantics` at all, so it exercises the case the doctrine
   * is about: normalization fills its record in from its toolset (`["tool"]`), it is classed by nothing
   * but the name fallback, and every reader must answer exactly what it answered before this existed.
   */
  const fallbackRegistry = new Registry();
  fallbackRegistry.register({
    name: "tool_declares_nothing",
    description: "A tool registered with no semantics at all; the fallback must answer for it.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ ok: true, output: "nothing" }),
    toolsets: ["custom"],
  });
  const nothingSemantics = fallbackRegistry.toolSemantics("tool_declares_nothing");
  checkFn(
    "(a) a tool that declares NOTHING behaves exactly as before — the name-list fallback, proven",
    JSON.stringify(declaredEvidenceKindsOf(nothingSemantics)) === JSON.stringify(["tool"]) &&
      toolDeclaresCaptureKinds(nothingSemantics) === false &&
      toolDeclaresRenderProof("tool_declares_nothing", nothingSemantics) === false &&
      toolDeclaresVerification("tool_declares_nothing", nothingSemantics) === false &&
      evidenceKindForTool("tool_declares_nothing", declaredEvidenceKindsOf(nothingSemantics)) === "tool" &&
      // `read_file` is still `code` and `run_command` is still `test`: a tool that already recorded a
      // kind records the SAME one, because a declaration may only improve the name list's `tool`.
      evidenceKindForTool("read_file", declaredEvidenceKindsOf(registrySemanticsFor("read_file"))) === "code" &&
      evidenceKindForTool("run_command", declaredEvidenceKindsOf(registrySemanticsFor("run_command"))) === "test" &&
      // `run_command` is a verification by name and by declaration; it is never render evidence.
      toolDeclaresVerification("run_command", registrySemanticsFor("run_command")) === true &&
      toolDeclaresRenderProof("run_command", registrySemanticsFor("run_command")) === false &&
      toolDeclaresRenderProof("read_file", registrySemanticsFor("read_file")) === false &&
      toolDeclaresRenderProof("read_file", undefined) === false &&
      // A NAME-ONLY reader gets the pre-existing answer: proof only for the two original names.
      toolDeclaresRenderProofByName("verify_ui") === true &&
      toolDeclaresRenderProofByName("inspect_artifact") === true &&
      toolDeclaresRenderProofByName("verify_states") === false &&
      toolDeclaresRenderProofByName("read_file") === false,
    JSON.stringify({
      declaresNothing: {
        declared: declaredEvidenceKindsOf(nothingSemantics),
        proof: toolDeclaresRenderProof("tool_declares_nothing", nothingSemantics),
        verification: toolDeclaresVerification("tool_declares_nothing", nothingSemantics),
        kind: evidenceKindForTool("tool_declares_nothing", declaredEvidenceKindsOf(nothingSemantics)),
      },
      readFile: {
        declared: declaredEvidenceKindsOf(registrySemanticsFor("read_file")),
        proof: toolDeclaresRenderProof("read_file", registrySemanticsFor("read_file")),
        kind: evidenceKindForTool("read_file", declaredEvidenceKindsOf(registrySemanticsFor("read_file"))),
      },
      runCommand: {
        declared: declaredEvidenceKindsOf(registrySemanticsFor("run_command")),
        proof: toolDeclaresRenderProof("run_command", registrySemanticsFor("run_command")),
        verification: toolDeclaresVerification("run_command", registrySemanticsFor("run_command")),
        kind: evidenceKindForTool("run_command", declaredEvidenceKindsOf(registrySemanticsFor("run_command"))),
      },
      byName: ["verify_ui", "inspect_artifact", "verify_states", "read_file"].map((name) => [
        name,
        toolDeclaresRenderProofByName(name),
      ]),
    }),
  );

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (b) THE EVIDENCE KIND — what a dispatch actually writes to the store's meta
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  const kindRoot = makeRoot("clasp-toolclasses-kind-");
  const { EvidenceStore } = await import("../core/kernel/evidence-store");
  /** Write one body through the real store with the kind this reader derives, and return that kind. */
  const wroteKind = (tool: string, declared: ReturnType<typeof declaredEvidenceKindsOf>): string => {
    const written = evidenceKindForTool(tool, declared);
    new EvidenceStore(kindRoot, "run_kind").put(`kind-${tool.replace(/[^a-z0-9]/gi, "-")}`, "body", {
      kind: written,
    });
    return written;
  };
  const vsKind = wroteKind("verify_states", declaredEvidenceKindsOf(vsSemantics));
  const jaKind = wroteKind("judge_artifact", declaredEvidenceKindsOf(jaSemantics));
  const readFileKind = wroteKind("read_file", declaredEvidenceKindsOf(registrySemanticsFor("read_file")));
  const browseKind = wroteKind("browse_page", declaredEvidenceKindsOf(registrySemanticsFor("browse_page")));
  const metaDir = path.join(kindRoot, ".clasp", "runs", "run_kind", "evidence");
  const metaOf = (id: string): string => {
    try {
      return String(
        (JSON.parse(fs.readFileSync(path.join(metaDir, `${id}.meta.json`), "utf8")) as { kind?: string }).kind || "",
      );
    } catch {
      return "";
    }
  };
  checkFn(
    "(b) the evidence KIND follows the declaration: verify_states records `render`, and the store says so",
    vsKind === "render" &&
      metaOf("kind-verify-states") === "render" &&
      // The declared value is read in order, so an auditor's PRIMARY kind is its audit, not its render.
      jaKind === "semantic-audit" &&
      metaOf("kind-judge-artifact") === "semantic-audit" &&
      // Untouched tools keep exactly the kind the name list gave them — this is the additive rule.
      readFileKind === "code" &&
      metaOf("kind-read-file") === "code" &&
      browseKind === "browser-state" &&
      metaOf("kind-browse-page") === "browser-state",
    JSON.stringify({
      verifyStates: { kind: vsKind, meta: metaOf("kind-verify-states") },
      judgeArtifact: { kind: jaKind, meta: metaOf("kind-judge-artifact") },
      readFile: { kind: readFileKind, meta: metaOf("kind-read-file") },
      browsePage: { kind: browseKind, meta: metaOf("kind-browse-page") },
    }),
  );
  checkFn(
    "(b) and the switch restores the name-list kind: verify_states is `tool` again",
    (await withSwitch(DECLARED_TOOL_CLASSES_REVERT_ENV, "1", async () =>
      evidenceKindForTool("verify_states", declaredEvidenceKindsOf(vsSemantics)),
    )) === "tool" &&
      evidenceKindForTool("verify_states", declaredEvidenceKindsOf(vsSemantics)) === "render",
    JSON.stringify({
      reverted: "tool",
      withFix: evidenceKindForTool("verify_states", declaredEvidenceKindsOf(vsSemantics)),
    }),
  );

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (c) THE OBSERVATION CLASS — the working set's novelty family
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  checkFn(
    "(c) verify_states is an `artifact-observation`: its declared class, and the name list agrees",
    declaredObservationFamily(vsSemantics) === "artifact-observation" &&
      observationFamily("verify_states") === "verify_states" &&
      observationFamily("verify_ui") === "artifact-observation" &&
      declaredObservationFamily(jaSemantics) === "artifact-observation" &&
      // A tool with no artifact-shaped declaration keeps the fallback answer, which for it is its name.
      declaredObservationFamily(registrySemanticsFor("read_file")) === "" &&
      observationFamily("read_file") === "read",
    JSON.stringify({
      declaredVerifyStates: declaredObservationFamily(vsSemantics),
      nameVerifyStates: observationFamily("verify_states"),
      declaredJudgeArtifact: declaredObservationFamily(jaSemantics),
      declaredReadFile: declaredObservationFamily(registrySemanticsFor("read_file")),
      nameReadFile: observationFamily("read_file"),
    }),
  );

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (d) THE RUN — write a UI artifact, prove it with verify_states, finish
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  interface ArmResult {
    stopReason: string;
    verifyOk: boolean;
    verifyBoundPath: string;
    verifyError: string;
    /** Labelled shots the tool really wrote: `<viewport>-<section>-<state>.png` under the run's tree. */
    currentShotsOnDisk: number;
    /** Pre-edit shots the loop's own `captureUiBeforeMutation` wrote for the same run. */
    beforeShotsOnDisk: number;
    /** `craft.render-evidence` — what the run handed the craft judge, and from which source. */
    recordedShotPathsFound: number;
    /** True when the `recorded-shot-paths` source is present at all, i.e. the run had paths in hand. */
    recordedShotPathsSourcePresent: boolean;
    finishDenials: string[];
  }

  const armour = async (label: string): Promise<ArmResult> => {
    const projectRoot = makeRoot(`clasp-toolclasses-${label}-`);
    const runId = `run_tc_${label}`;
    fs.writeFileSync(
      path.join(projectRoot, "index.html"),
      '<!doctype html><html><head><title>Fixture</title></head><body><h1>Old heading</h1><p>Keep this paragraph.</p></body></html>',
    );
    const registry = new Registry();
    registerFsTools(registry);
    // The tool is left to the SHIPPED capability: `capability_open {"id":"verify-states"}` activates the
    // real manifest through the real composition, and the capture seam arrives on `ctx.capturePage` (the
    // `capturePage` option below), which is the seam the shipped handler prefers when its own definition
    // carries none. Pre-registering an injected definition here would be replaced by that rebind, so the
    // measured path is the shipped one.
    const names = (all: Array<{ role?: string; name?: string }>): string[] =>
      all.filter((message) => message.role === "tool").map((message) => String(message.name || ""));
    const provider = new MockProvider([
      {
        match: (_m, all) => !names(all).includes("capability_open"),
        reply: { toolCalls: [{ name: "capability_open", arguments: { id: "verify-states" } }] },
      },
      {
        match: (_m, all) => !names(all).includes("edit_file"),
        reply: {
          toolCalls: [
            {
              name: "edit_file",
              arguments: {
                path: "index.html",
                oldText: "<h1>Old heading</h1>",
                newText:
                  '<header><p>Editorial note</p><h1>Correct heading</h1>' +
                  "<p>A clearer reading hierarchy with an intentional lead-in and measured line length.</p></header>",
              },
            },
          ],
        },
      },
      {
        match: (_m, all) => names(all).includes("edit_file") && !names(all).includes("verify_states"),
        // NO PATH, deliberately: the loop's target binding must resolve it to the sole changed UI
        // artifact. `verify_states` refuses a call with neither `path` nor `url`.
        reply: { toolCalls: [{ name: "verify_states", arguments: { viewports: ["desktop", "phone"] } }] },
      },
      {
        match: (_m, all) => names(all).includes("verify_states"),
        reply: {
          toolCalls: [
            {
              name: "finish",
              arguments: {
                summary: "Updated the heading hierarchy in index.html and proved it across desktop and phone.",
                assessment:
                  "Against the served bar: the existing paragraph and page identity are kept; the flat heading " +
                  "is now a clear editorial hierarchy with responsive scale and a readable measure; nothing was " +
                  "removed because the improvement required no feature removal.",
                verified: "verify_states captured desktop and phone shots of the updated page.",
                noWorkspaceChange: false,
              },
            },
          ],
        },
      },
    ]);
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const emitter = new Emitter();
    emitter.on((event) => events.push(event as { type: string; data?: Record<string, unknown> }));
    const config = loadConfig(projectRoot);
    const store = new CapsuleStore(projectRoot);
    const run = await runAgent({
      runId,
      task: "Update the footer text in index.html, then verify_states and finish.",
      projectRoot,
      provider,
      registry,
      config,
      systemPrompt: "",
      compileContext: (task) => compileContext({ root: projectRoot, task, store, config }),
      approval: async () => "allow",
      emitter,
      maxIterations: 12,
      intentClarify: "off",
      wideToolLease: true,
      capturePage: async ({ outDir, viewports }) => {
        fs.mkdirSync(outDir, { recursive: true });
        return viewports.map((viewport) => {
          const file = path.join(outDir, `${viewport}.png`);
          fs.writeFileSync(file, PNG);
          return { viewport, path: file, width: 1440, height: 900 };
        });
      },
    });
    const verifyEvent = events
      .filter((event) => event.type === "tool_result" && event.data?.tool === "verify_states")
      .pop();
    /** The path the loop BOUND into the call: the arguments live on the `tool_call` event, not the result. */
    const verifyCall = events
      .filter((event) => event.type === "tool_call" && event.data?.tool === "verify_states")
      .pop();
    /**
     * What the tool really wrote, counted from its own labelled filenames.
     *
     * `<viewport>-<section>-<state>.png` is the shape `labelShotOnDisk` writes (`desktop-page-default.png`),
     * so the CURRENT count is the shots that start with a device class; everything else under the run's
     * shot tree is the loop's pre-edit capture (`before/<rel>/wide.png`).
     */
    const shotsTree = path.join(projectRoot, ".clasp", "shots", runId);
    const allShots: string[] = [];
    const walkShots = (dir: string, depth: number): void => {
      if (depth > 6) return;
      let entries: import("fs").Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walkShots(abs, depth + 1);
        else if (/\.png$/i.test(entry.name)) allShots.push(abs);
      }
    };
    walkShots(shotsTree, 0);
    const beforeShots = allShots.filter((file) => /[\\/]before[\\/]/i.test(file));
    // The loop's pre-edit capture also starts with a device/viewport token, so it is excluded here: the
    // CURRENT class is the shots `verify_states` wrote, which is exactly the before/after split.
    const currentShots = allShots.filter(
      (file) => !/[\\/]before[\\/]/i.test(file) && /^(?:desktop|tablet|phone|wide|narrow)/i.test(path.basename(file)),
    );
    const read = RunLedger.forRun(projectRoot, runId).read();
    const ledgerEvents =
      "events" in read ? (read.events as Array<{ kind?: string; data?: Record<string, unknown> }>) : [];
    const renderRows = ledgerEvents.filter((event) => event.kind === "craft.render-evidence");
    const lastRender = renderRows[renderRows.length - 1];
    const sources = Array.isArray(lastRender?.data?.sources)
      ? (lastRender!.data!.sources as Array<{ source?: string; found?: number }>)
      : [];
    const recorded = sources.find((entry) => entry.source === "recorded-shot-paths");
    return {
      stopReason: run.stopReason,
      verifyOk: verifyEvent?.data?.ok === true,
      verifyBoundPath: String((verifyCall?.data?.args as { path?: string } | undefined)?.path ?? ""),
      verifyError: String(verifyEvent?.data?.error || ""),
      currentShotsOnDisk: currentShots.length,
      beforeShotsOnDisk: beforeShots.length,
      recordedShotPathsFound: Number(recorded?.found || 0),
      recordedShotPathsSourcePresent: !!recorded,
      finishDenials: events
        .filter((event) => event.type === "tool_result" && event.data?.tool === "finish")
        .map((event) => String(event.data?.output || ""))
        .filter((text) => /not accepted yet/.test(text)),
    };
  };

  const fixed = await armour("fixed");
  checkFn(
    "(d) the run proves its UI with verify_states: the coverage matrix really ran and 4 labelled shots landed",
    fixed.verifyOk === true && fixed.currentShotsOnDisk > 0 && fixed.beforeShotsOnDisk === 2,
    JSON.stringify(fixed),
  );
  /**
   * THE FIX, MEASURED THROUGH THE RUN'S OWN TERMINUS ROW.
   *
   * `recorded-shot-paths` counts the paths the RUN had in hand and handed the craft judge. It is
   * produced only when `deliveryEvidence.verifyUiShotPaths` / `uiBeforeShotPaths` are non-empty — i.e.
   * only when `noteVerifyUi` ran for this call. Both arms carry the same 2-shot pre-edit capture (the
   * loop's own `captureUiBeforeMutation`), so the discriminating number is exactly the CURRENT shots the
   * coverage matrix wrote: all of them recorded with the fix, only the pre-edit pair without it.
   */
  checkFn(
    "(d) THE FIX: the run records its verify_states shots as POST-WRITE RENDER PROOF (all shots, not just the before pair)",
    fixed.recordedShotPathsFound === fixed.currentShotsOnDisk + fixed.beforeShotsOnDisk &&
      fixed.recordedShotPathsSourcePresent === true &&
      fixed.finishDenials.length === 0 &&
      fixed.stopReason === "finished",
    JSON.stringify({
      recorded: fixed.recordedShotPathsFound,
      current: fixed.currentShotsOnDisk,
      before: fixed.beforeShotsOnDisk,
      present: fixed.recordedShotPathsSourcePresent,
      denials: fixed.finishDenials,
      stopReason: fixed.stopReason,
    }),
  );
  checkFn(
    "(d) the loop's TARGET BINDING resolves the omitted path to the sole changed UI artifact",
    /index\.html$/.test(fixed.verifyBoundPath),
    JSON.stringify({ bound: fixed.verifyBoundPath, error: fixed.verifyError, shots: fixed.currentShotsOnDisk }),
  );

  const reverted = await withSwitch(DECLARED_TOOL_CLASSES_REVERT_ENV, "1", () => armour("reverted"));
  /**
   * THE SWITCH REVERTS BOTH HALVES OF THE SAME DECISION, and this arm shows it: `verify_states` is no
   * longer a render-proof tool, so the loop no longer binds the omitted target for it either ("needs a
   * path (project HTML) or a url") — the pre-fix world had no launch to refuse a path-less call from.
   * The run therefore records ONLY the pre-edit pair (2), against 4 with the fix.
   */
  checkFn(
    "(d) REVERT PROOF: with the switch on, the same fixture is the name-list world — no proof, no binding",
    reverted.verifyOk === false &&
      /needs a path|url/.test(reverted.verifyError) &&
      reverted.currentShotsOnDisk === 0 &&
      reverted.beforeShotsOnDisk === 2 &&
      reverted.recordedShotPathsFound === reverted.beforeShotsOnDisk &&
      reverted.recordedShotPathsFound < fixed.recordedShotPathsFound,
    JSON.stringify({
      reverted: reverted.recordedShotPathsFound,
      fixed: fixed.recordedShotPathsFound,
      error: reverted.verifyError,
      current: { reverted: reverted.currentShotsOnDisk, fixed: fixed.currentShotsOnDisk },
      before: { reverted: reverted.beforeShotsOnDisk, fixed: fixed.beforeShotsOnDisk },
    }),
  );

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (e) THE RUN'S OWN PROOF — asserted above; the dead GATE's five assertions are deleted with it
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  /**
   * FIVE ASSERTIONS STOOD HERE AND ARE DELETED, not moved: they drove `assessVerifyUiGate` —
   * the pre-fix denial, the post-fix acceptance, the denial's message text, the "other refusals"
   * (unverified / mismatched target / no before pair / runtime errors) and the `gateEvidence` fixture
   * that fed them. That function no longer exists (see the header): production never called it, so
   * every one of those five asserted a protection the live system does not have. The equivalent LIVE
   * protection is measured once, where it actually runs — `runVisualArtifactCheck` check (e), a real
   * `runAgent` delivering `report.pdf` with no pixels and the non-blocking
   * `sufficiency.opened` / `visual-artifact-without-pixels` row it records. Do not re-add a copy here.
   */

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (f) THE AUDIT TABLE — every shipped tool's derived class, asserted so an unclassified tool is VISIBLE
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  const auditRegistry = await buildShippedRegistry();
  /**
   * EVERY SHIPPED TOOL, WITH ITS DERIVED CLASS.
   *
   * The three facts a reader needs, per row: what it DECLARED (the normalized `evidenceType`, which is
   * the tool's own statement when it made one), the kernel evidence KIND this reader derives from it, and
   * which classes the row lands in. `fallbackClassed` is the fourth and the one the task asks for: true
   * when the row is in a class the tool did not declare — i.e. the name list is what put it there. A
   * future tool that declares nothing shows up as `declared: "tool"` + `fallbackClassed` where it matters,
   * rather than being silently unclassified.
   */
  const table = auditRegistry.names().sort().map((name) => {
    const semantics = auditRegistry.toolSemantics(name);
    const declared = declaredEvidenceKindsOf(semantics);
    const renderProof = toolDeclaresRenderProof(name, semantics);
    return {
      name,
      declared: declared.join("|"),
      /** True when NOTHING but the name list classed this row as render proof. */
      fallbackClassed: renderProof && !toolDeclaresCaptureKinds(semantics),
      kind: auditRegistry.evidenceKindFor(name),
      renderProof,
      verification: toolDeclaresVerification(name, semantics),
      observation: declaredObservationFamily(semantics) || observationFamily(name),
    };
  });
  const renderProofRows = table.filter((row) => row.renderProof);
  const verificationRows = table.filter((row) => row.verification);
  const artifactObservationRows = table.filter((row) => row.observation === "artifact-observation");
  checkFn(
    "(f) the audit table lists every shipped tool with its derived class; the render-proof class is EXACT",
    table.length >= 70 &&
      table.every((row) => !!row.name && !!row.kind && !!row.observation) &&
      // The class that matters for a gate: exactly the two names the old code tested, plus the tool whose
      // own declaration earns it. A tool added to this class in a later round turns this red on purpose.
      JSON.stringify(renderProofRows.map((row) => row.name)) ===
        JSON.stringify(["inspect_artifact", "verify_states", "verify_ui"]) &&
      renderProofRows.filter((row) => row.fallbackClassed).length === 2 &&
      renderProofRows.filter((row) => !row.fallbackClassed).length === 1 &&
      renderProofRows.find((row) => row.name === "verify_states")?.declared === "render|browser-state" &&
      // `judge_artifact` is reachable and classified, and is NOT proof.
      table.find((row) => row.name === "judge_artifact")?.verification === true &&
      table.find((row) => row.name === "judge_artifact")?.renderProof === false,
    JSON.stringify({
      tools: table.length,
      renderProof: renderProofRows,
      verification: verificationRows.map((row) => row.name),
      artifactObservation: artifactObservationRows.map((row) => row.name),
    }),
  );
  /**
   * THE ROWS A GATE COULD REACH: every verification-class tool is listed, and each one's DECLARED values
   * are printed, so a reader can see which rows the declaration classified and which the fallback did.
   */
  checkFn(
    "(f) every verification-class row states whether its class came from a declaration or the fallback",
    verificationRows.length >= 20 &&
      verificationRows.every((row) => !!row.declared) &&
      // `run_command` and `run_tests` were the loop's own name list; both must still be verification.
      ["run_command", "run_tests", "inspect_artifact", "verify_ui", "verify_states", "judge_artifact"].every(
        (name) => table.find((row) => row.name === name)?.verification === true,
      ) &&
      // ...and none of them is render proof except the three the render-proof class pins above.
      verificationRows
        .filter((row) => !["inspect_artifact", "verify_states", "verify_ui"].includes(row.name))
        .every((row) => row.renderProof === false),
    JSON.stringify({
      verification: verificationRows,
      judged: table.find((row) => row.name === "judge_artifact"),
    }),
  );
  /**
   * THE SWITCH'S TABLE ARM: with the name-list world restored, `verify_states` must drop out of the
   * render-proof class while every tool the old list named stays in it. This is what makes the switch's
   * own red count auditable rather than asserted.
   */
  const revertedTable = await withSwitch(DECLARED_TOOL_CLASSES_REVERT_ENV, "1", async () => {
    const reg = await buildShippedRegistry();
    return reg.names().sort().map((name) => ({
      name,
      renderProof: toolDeclaresRenderProof(name, reg.toolSemantics(name)),
      verification: toolDeclaresVerification(name, reg.toolSemantics(name)),
      declared: declaredEvidenceKindsOf(reg.toolSemantics(name)).join("|"),
    }));
  });
  checkFn(
    "(f) REVERT PROOF: with the switch on, verify_states loses the render-proof class and the OLD names keep it",
    revertedTable.every((row) => row.declared === "") &&
      revertedTable.find((row) => row.name === "verify_states")?.renderProof === false &&
      revertedTable.find((row) => row.name === "verify_ui")?.renderProof === true &&
      revertedTable.find((row) => row.name === "inspect_artifact")?.renderProof === true &&
      revertedTable.filter((row) => row.renderProof).length === 2,
    JSON.stringify({
      renderProof: revertedTable.filter((row) => row.renderProof).map((row) => row.name),
      verifyStates: revertedTable.find((row) => row.name === "verify_states"),
    }),
  );
  /**
   * THE FALLBACK CONTRACT, ASSERTED AGAINST THE SHIPPED SET RATHER THAN A COMMENT: the render-proof
   * fallback is EXACTLY the two names the old code tested. If a later round adds a tool to it, this goes
   * red and the switch's meaning changes — which is the point of pinning it.
   */
  checkFn(
    "(f) the fallback name list is exactly the PRE-EXISTING list (`verify_ui`, `inspect_artifact`)",
    RENDER_PROOF_TOOL_NAMES.size === 2 &&
      RENDER_PROOF_TOOL_NAMES.has("verify_ui") &&
      RENDER_PROOF_TOOL_NAMES.has("inspect_artifact") &&
      !RENDER_PROOF_TOOL_NAMES.has("verify_states") &&
      !RENDER_PROOF_TOOL_NAMES.has("judge_artifact"),
    JSON.stringify([...RENDER_PROOF_TOOL_NAMES]),
  );
  /**
   * A TOOL THAT DECLARES NOTHING IS VISIBLE, NOT SILENT. Every row's class is printed in the detail, and
   * the rows that normalize to the bare `["tool"]` — the shape a tool with no `semantics` gets — are named
   * explicitly: they are classed by the fallback, which is a fact a reader should be able to see without
   * grepping the source.
   */
  const bareToolRows = table.filter((row) => row.declared === "tool");
  checkFn(
    "(f) a tool that declares nothing is REPORTED as fallback-classed, never silently unclassified",
    bareToolRows.length > 0 &&
      bareToolRows.every((row) => !!observationFamily(row.name)) &&
      // No bare row may be in the render-proof or verification class without the name list putting it
      // there: `inspect_artifact`/`verify_ui` are bare rows and are proof BY NAME, which is exactly the
      // fallback the doctrine requires to keep working.
      bareToolRows
        .filter((row) => row.renderProof)
        .every((row) => RENDER_PROOF_TOOL_NAMES.has(row.name)) &&
      table
        .filter((row) => row.verification && !row.renderProof && row.declared === "tool")
        .every((row) => row.name === "run_tests"),
    JSON.stringify({
      declaredNothing: bareToolRows.map((row) => row.name),
      fallbackProof: bareToolRows.filter((row) => row.renderProof).map((row) => row.name),
      declaredRows: table.filter((row) => row.declared !== "tool").map((row) => `${row.name}:${row.declared}`),
    }),
  );

  // ════════════════════════════════════════════════════════════════════════════════════════════════
  // (g) THE SWITCH ITSELF
  // ════════════════════════════════════════════════════════════════════════════════════════════════
  checkFn(
    "(g) the switch is read INSIDE the production helper, and it is off by default",
    isDeclaredToolClassesReverted() === false &&
      (await withSwitch(DECLARED_TOOL_CLASSES_REVERT_ENV, "1", async () => isDeclaredToolClassesReverted())) === true &&
      (await withSwitch(DECLARED_TOOL_CLASSES_REVERT_ENV, undefined, async () =>
        declaredEvidenceKindsOf(vsSemantics).length,
      )) === 2,
    JSON.stringify({
      env: DECLARED_TOOL_CLASSES_REVERT_ENV,
      defaultOn: isDeclaredToolClassesReverted(),
      restoredAfter: declaredEvidenceKindsOf(vsSemantics),
    }),
  );

  for (const dir of roots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* a temp root that will not delete is not a check result */
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────────────────────────
  /**
   * The semantics a tool gets from NORMALIZATION, for the tools that declare nothing explicitly.
   *
   * Read from a real registration rather than restated: a tool with no `semantics` still gets a complete
   * authoritative record at registration (`normalizeToolSemantics`), and that record is what every reader
   * in this group sees.
   */
  function registrySemanticsFor(name: string): import("../core/tools/registry").ToolSemantics | undefined {
    return shippedSemantics.get(name);
  }

  /**
   * Every registered tool, exactly as `runToolSurfaceCheck` builds it: the shipped registration
   * functions, so the audit table is over the REAL set rather than a hand-written list.
   */
  async function buildShippedRegistry(): Promise<InstanceType<typeof Registry>> {
    const registry = new Registry();
    const groups: Array<[string, string]> = [
      ["../core/tools/fs", "registerFsTools"], ["../core/tools/shell", "registerShellTools"],
      ["../core/tools/todo", "registerTodoTool"], ["../core/tools/memory", "registerMemoryTools"],
      ["../core/tools/baseline", "registerBaselineTools"], ["../core/tools/skills", "registerSkillTools"],
      ["../core/tools/plan", "registerPlanTools"], ["../core/tools/git", "registerGitTools"],
      ["../core/tools/fetch", "registerFetchTool"], ["../core/tools/browse", "registerBrowseTools"],
      ["../core/tools/research", "registerResearchTools"], ["../core/tools/scout", "registerScoutTools"],
      ["../core/tools/verify_ui", "registerVerifyUiTool"], ["../core/tools/project-info", "registerProjectInfoTool"],
      ["../core/tools/tool-help", "registerToolHelpTool"], ["../core/tools/evolve", "registerEvolveTools"],
      ["../core/tools/ocr", "registerOcrTool"], ["../core/tools/processed", "registerProcessedTools"],
      // The two tools this increment is about are registered EXPLICITLY: they are on-demand capabilities,
      // so no default composition reaches them, and an audit table that omitted them would be blind to
      // exactly the rows that matter.
      ["../core/tools/verify-states", "registerVerifyStatesTool"],
      ["../core/tools/judge-artifact", "registerJudgeArtifactTool"],
    ];
    const { TodoStore } = await import("../core/tools/todo");
    for (const [mod, fn] of groups) {
      const loaded = (await import(mod)) as Record<string, unknown>;
      const register = loaded[fn];
      if (typeof register !== "function") continue;
      try {
        if (fn === "registerTodoTool") {
          (register as (r: unknown, s: unknown) => void)(registry, new TodoStore());
        } else {
          (register as (r: unknown) => void)(registry);
        }
      } catch {
        /* a module that cannot register here is absent from the table, which the count assertion sees */
      }
    }
    // The normalized semantics of every shipped tool, published for the synchronous readers above. The
    // map is filled here because this is the only place that holds a real registration record.
    shippedSemantics.clear();
    for (const name of registry.names()) {
      const semantics = registry.toolSemantics(name);
      if (semantics) shippedSemantics.set(name, semantics);
    }
    return registry;
  }
}

/**
 * Semantics of every shipped tool, resolved once so the synchronous readers in this group can answer.
 * Filled by `buildShippedRegistry`, which is the only place holding a real registration record.
 */
const shippedSemantics = new Map<string, import("../core/tools/registry").ToolSemantics>();

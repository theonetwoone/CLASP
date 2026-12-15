/**
 * 5b — PIXELS FOR EVERY VISIBLE ARTIFACT (P0-9).
 *
 * WHY THIS EXISTS
 *
 * `completionAuditVisionMessages` (task-controller.ts) attaches vision pixels from evidence whose
 * `source` is "visual" and whose `artifactRefs` carry an `image` ref — and the only producer of
 * those refs was the screenshot branch in `loop.ts`, which fires for HTML renders (`verify_ui`,
 * `browse_page` with shots, `inspect_artifact` of a URL). A run that delivered a **PDF** or an
 * **image** therefore produced a visible artifact and no pixel evidence at all: the auditor was
 * never shown the thing the user would look at, and nothing in the run recorded that absence.
 *
 * WHAT IT ASSERTS
 *
 *   (a) the visual-surface predicate is extension-only and does not claim surfaces it cannot reason
 *       about (a `.ts` or `.md` delivery is not a picture);
 *   (b) a delivered IMAGE becomes a vision ref, and a delivered PDF does too once a rasterizer is
 *       available — measured through the real `completionAuditVisionMessages`;
 *   (c) when NO rasterizer can produce pixels, the outcome is a RECORDED ABSENCE with a reason, not
 *       an empty success — and that absence reaches the sufficiency ledger as an entry;
 *   (d) the ledger entry does NOT block a finish (the additive constraint, as in §17/§19).
 *
 * Revert proof: `CLASP_REVERT_VISUAL_ARTIFACTS=1` removes the recording step and (b) and (c) go red
 * while (a) — which describes the predicate alone — stays green.
 *
 * MEASURED IN THIS ENVIRONMENT, and why case (c) is the production path here rather than a
 * hypothetical: this build's ffmpeg has **no pdf demuxer** (`ffmpeg -demuxers` lists image2 and not
 * pdf; every PDF fails with "Invalid data found when processing input"), and Node cannot spawn a
 * child with piped stdio in this sandbox at all (the harness's own `deniedChildSpawn` lane). So the
 * default rasterizer legitimately returns a reason for a PDF, and it returns one for a PNG here too.
 * The checks therefore inject a rasterizer for the deliverable cases and assert the real default's
 * refusal separately — that is the honest split, and it is stated rather than hidden.
 */
export async function runVisualArtifactCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const { hasVisualSurface, isRasterImage, visualArtifactRefs, rasterizeArtifact } =
    await import("../core/agent/visual-artifact-refs");

  // ── (a) the predicate: extension only, and never a surface it cannot reason about ────────────
  checkFn(
    "(a) a visual surface is decided by extension alone, and an unknown format is not claimed",
    hasVisualSurface("out/report.pdf") === true &&
      hasVisualSurface("public/hero.png") === true &&
      hasVisualSurface("assets/logo.JPG") === true &&
      hasVisualSurface("docs/plan.svg") === true &&
      hasVisualSurface("site/index.html") === true &&
      // Not pictures: a source file, prose, and an extension-less name are not visual surfaces.
      hasVisualSurface("src/tide.ts") === false &&
      hasVisualSurface("NOTES.md") === false &&
      hasVisualSurface("Makefile") === false &&
      // A PDF is visual but is NOT itself a raster, so it must be rendered before vision sees it.
      isRasterImage("out/report.pdf") === false &&
      isRasterImage("public/hero.png") === true,
    JSON.stringify({
      pdf: hasVisualSurface("out/report.pdf"),
      png: hasVisualSurface("public/hero.png"),
      ts: hasVisualSurface("src/tide.ts"),
      md: hasVisualSurface("NOTES.md"),
      pdfIsRaster: isRasterImage("out/report.pdf"),
    }),
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-visual-5b-"));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  try {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-visual-proj-"));
    try {
      fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
      const pdfPath = path.join(projectRoot, "report.pdf");
      fs.writeFileSync(pdfPath, "%PDF-1.4\n% a delivered document\n%%EOF\n");
      const pngPath = path.join(projectRoot, "hero.png");
      fs.writeFileSync(
        pngPath,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const outDir = path.join(projectRoot, ".clasp", "shots", "run_visual", "artifact-visual");
      const builtIn = path.join(root, "raster.png");
      fs.writeFileSync(
        builtIn,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );

      // A rasterizer that CAN produce pixels — the deliverable path.
      const working = async () => ({ imagePath: builtIn });
      // A rasterizer that cannot, with a reason — the honest-absence path.
      const refusing = async () => ({ reason: "no rasterizer is available for .pdf in this build" });

      const pdfRefs = await visualArtifactRefs(pdfPath, outDir, working);
      const pngRefs = await visualArtifactRefs(pngPath, outDir, working);
      const pdfGap = await visualArtifactRefs(pdfPath, outDir, refusing);
      const textRefs = await visualArtifactRefs(path.join(projectRoot, "src", "tide.ts"), outDir, working);

      checkFn(
        "(b) a delivered PDF and a delivered image BOTH become vision refs",
        // The revert removes the recording step, so these must REPORT the absence rather than throw:
        // a revert proof that crashes the group cannot say WHICH checks it reddened.
        Array.isArray(pdfRefs.refs) &&
          Array.isArray(pngRefs.refs) &&
          pdfRefs.refs.length === 1 &&
          pdfRefs.refs[0].kind === "image" &&
          pdfRefs.refs[0].label === "current" &&
          pdfRefs.refs[0].path === builtIn &&
          pdfRefs.gap === undefined &&
          pngRefs.refs.length === 1 &&
          pngRefs.refs[0].path === builtIn &&
          pngRefs.gap === undefined &&
          // A non-visual delivery produces neither refs nor a gap — it is simply not a picture.
          textRefs.refs.length === 0 &&
          textRefs.gap === undefined,
        JSON.stringify({ pdf: pdfRefs, png: pngRefs, text: textRefs }),
      );
      checkFn(
        "(c) an unrenderable visible artifact is a RECORDED ABSENCE carrying the rasterizer's own reason",
        // Never an empty success: the refs are empty AND the gap names the artifact and why. The
        // reason is the one the rasterizer gave, not a re-derived guess.
        pdfGap.refs.length === 0 &&
          !!pdfGap.gap &&
          pdfGap.gap.path === pdfPath &&
          pdfGap.gap.reason === "no rasterizer is available for .pdf in this build",
        JSON.stringify(pdfGap),
      );

      // ── the DEFAULT rasterizer's refusal, which is the production path for a PDF here ─────────
      const defaultPdf = await rasterizeArtifact(pdfPath, outDir);
      checkFn(
        "(c) the default rasterizer refuses a PDF WITH its reason rather than returning a fake path",
        "reason" in defaultPdf &&
          defaultPdf.reason.length > 0 &&
          /demuxer|not on disk|unavailable|prepared for vision/.test(defaultPdf.reason),
        JSON.stringify(defaultPdf),
      );

      // ── (b) the acceptance, measured through the REAL completionAuditVisionMessages ───────────
      const { completionAuditVisionMessages } = await import("../core/agent/task-controller");
      const visionProvider = {
        name: "mock",
        capabilities: () => ({ vision: true }),
      };
      const evidenceFor = (refs: Array<{ kind: "image"; path: string; label: "current" }>) => [
        {
          id: "E1",
          tool: "inspect_artifact",
          ok: true,
          detail: "report.pdf - RENDER EVIDENCE",
          source: "visual" as const,
          ...(refs.length ? { artifactRefs: refs } : {}),
        },
      ];
      const pdfMessages = await completionAuditVisionMessages({
        provider: visionProvider as never,
        evidence: evidenceFor(pdfRefs.refs) as never,
      });
      const pngMessages = await completionAuditVisionMessages({
        provider: visionProvider as never,
        evidence: evidenceFor(pngRefs.refs) as never,
      });
      const gapMessages = await completionAuditVisionMessages({
        provider: visionProvider as never,
        evidence: evidenceFor([]) as never,
      });
      checkFn(
        "(b) completionAuditVisionMessages returns non-empty for BOTH a PDF and an image — the acceptance",
        pdfMessages.length > 0 &&
          pngMessages.length > 0 &&
          pdfMessages.some((message) => (message.attachments || []).length > 0) &&
          pngMessages.some((message) => (message.attachments || []).length > 0) &&
          // And with the absence recorded instead of pixels, the auditor gets NOTHING to look at —
          // which is exactly why the absence has to be written down somewhere it is read.
          gapMessages.length === 0,
        JSON.stringify({
          pdfMessages: pdfMessages.length,
          pngMessages: pngMessages.length,
          gapMessages: gapMessages.length,
          attachments: pdfMessages.map((message) => (message.attachments || []).length),
        }),
      );

      // ── (c)/(d) the absence reaches the ledger as a non-blocking entry ───────────────────────
      const { openSufficiencyQuestion, sufficiencyFinishDenial, renderSufficiencyBlock } =
        await import("../core/agent/sufficiency");
      const opened = openSufficiencyQuestion([], {
        question:
          `the delivered artifact ${String(pdfGap.gap?.path || pdfPath).replace(/\\/g, "/")} has a visible surface and no pixel evidence — ` +
          "it was never looked at",
        expectedEvidence: "a render or image of the artifact, inspected, or a statement that none could be produced",
        openedBy: "fanout",
      });
      checkFn(
        "(d) the recorded absence is an open question that REFUSES NOTHING — the additive constraint",
        opened.opened === true &&
          opened.entry?.openedBy === "fanout" &&
          opened.entry?.closingTool === undefined &&
          sufficiencyFinishDenial(opened.entries) === undefined &&
          /visible surface and no pixel evidence/.test(renderSufficiencyBlock(opened.entries)) &&
          /never looked at/.test(renderSufficiencyBlock(opened.entries)),
        JSON.stringify({ entry: opened.entry, denial: sufficiencyFinishDenial(opened.entries) ?? null }),
      );
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }

  /**
   * ── (e) THE DELIVERY PATH, DRIVEN THROUGH THE LOOP ─────────────────────────────────────────────
   *
   * MEASURED by an end-to-end probe (`tmp/findings-e2e.md`): every check above measures the MODULE, and
   * the loop's own selection of "which tool result carries an artifact" admitted only
   * `inspect_artifact|verify_ui|browse_page`. So a run that WROTE a PDF and finished — the ordinary
   * delivery — produced **zero** rows: the absence this phase exists to record was silent on the one
   * path that produces the artifact in the first place. The check above could not see it because it
   * never drives the loop; this one does.
   *
   * Two arms, same fixture: with the fix, writing report.pdf and finishing records the gap; with
   * `CLASP_REVERT_DELIVERED_VISUAL_GAP=1` (read inside the loop's selection) it does not.
   */
  const { runAgent } = await import("../core/agent/loop");
  const { Registry } = await import("../core/tools/registry");
  const { registerFsTools } = await import("../core/tools/fs");
  const { MockProvider } = await import("../core/providers/mock");
  const { Emitter } = await import("../core/events");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { compileContext } = await import("../core/context/compiler");
  const { RunLedger } = await import("../core/kernel/run-ledger");

  const deliveredGap = async (): Promise<{ rows: number; artifacts: string[]; runId: string }> => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-5b-deliver-"));
    try {
      const config = loadConfig(projectRoot);
      const store = new CapsuleStore(projectRoot);
      const registry = new Registry();
      registerFsTools(registry);
      const provider = new MockProvider([
        {
          match: (message: { role?: string }) => message.role === "user",
          reply: {
            toolCalls: [
              {
                name: "write_file",
                arguments: {
                  path: "report.pdf",
                  mode: "create",
                  content: "%PDF-1.4\n% a delivered document\n%%EOF\n",
                },
              },
            ],
          },
        },
        {
          match: (message: { role?: string; name?: string }) =>
            message.role === "tool" && message.name === "write_file",
          reply: {
            toolCalls: [
              {
                name: "finish",
                arguments: {
                  summary: "Delivered report.pdf.",
                  verified: "the deliverable is on disk at report.pdf",
                  noWorkspaceChange: false,
                },
              },
            ],
          },
        },
      ]);
      const run = await runAgent({
        task: "Deliver the work: create report.pdf in the project root as this run's artifact.",
        projectRoot,
        provider,
        registry,
        config,
        systemPrompt: "",
        compileContext: (task: string) => compileContext({ root: projectRoot, task, store, config }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 8,
        intentClarify: "off",
      });
      const read = RunLedger.forRun(projectRoot, run.runId).read();
      const events = "events" in read ? (read.events as Array<{ kind?: string; data?: Record<string, unknown> }>) : [];
      const gaps = events.filter(
        (event) =>
          event.kind === "sufficiency.opened" && event.data?.signal === "visual-artifact-without-pixels",
      );
      return {
        rows: gaps.length,
        artifacts: gaps.map((gap) => String(gap.data?.artifact || "")),
        runId: run.runId,
      };
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  };

  const delivered = await deliveredGap();
  checkFn(
    "(e) a PDF WRITTEN and finished without ever being inspected records its absence — the delivery path, not just the inspect path",
    delivered.rows >= 1 && delivered.artifacts.some((artifact) => /report\.pdf$/.test(artifact)),
    JSON.stringify(delivered),
  );
  process.env.CLASP_REVERT_DELIVERED_VISUAL_GAP = "1";
  const revertedDelivery = await deliveredGap();
  delete process.env.CLASP_REVERT_DELIVERED_VISUAL_GAP;
  checkFn(
    "(e) and that is the fix: with it reverted the same delivery is silent again",
    revertedDelivery.rows === 0,
    JSON.stringify({ reverted: revertedDelivery, withFix: delivered }),
  );

  // ── (f) D2's TERMINUS — the pixels a run HAS are the pixels the craft reviewer is given ──────
  /**
   * MEASURED (`run_example_748eca`): `wide.png`/`narrow.png` written at 18:48:03, eight
   * `verify-vision/vision_*.jpg` already on disk, `inspect_artifact` succeeded four times — and the
   * craft verdict 22 seconds later still reported "No render evidence supplied … judged only on
   * source files". These four assertions are that sentence's obituary: the module that resolves the
   * pixels, the honest pair when only one side exists, the measured absence when there are none,
   * and the loop passing the resolved paths to `craftVerdictFor` on a COPY of the evidence object.
   */
  const { renderEvidenceForJudge, reportsRenderBlindness } = await import(
    "../core/agent/render-evidence-refs"
  );
  const shotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-terminus-render-"));
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-terminus-empty-"));
  try {
    const runId = "run_terminus_render_probe";
    const shotsDir = path.join(shotRoot, ".clasp", "shots", runId);
    fs.mkdirSync(path.join(shotsDir, "before"), { recursive: true });
    // A 1x1 PNG: the resolver's business is existence and size, not decoding.
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d494844520000000100000001080600000" +
        "01f15c4890000000a49444154789c6300010000050001" +
        "0d0a2db40000000049454e44ae426082",
      "hex",
    );
    for (const name of ["desktop.png", "tablet.png", "phone.png"]) {
      fs.writeFileSync(path.join(shotsDir, name), png);
    }
    fs.writeFileSync(path.join(shotsDir, "before", "wide.png"), png);

    const supplied = renderEvidenceForJudge({ root: shotRoot, runId });
    checkFn(
      "(f) a run whose shots exist on disk hands the craft judge real paths, with the viewports named",
      supplied.supplied &&
        supplied.paths.length === 3 &&
        supplied.resolution.refs.some((ref) => ref.viewport === "tablet") &&
        supplied.resolution.sources.find((entry) => entry.source === "shots")?.found === 3 &&
        !reportsRenderBlindness(supplied.note),
      JSON.stringify({ paths: supplied.paths.map((p) => path.basename(p)), note: supplied.note }),
    );
    checkFn(
      "(f) a before/after claim needs BOTH sides, and the pre-edit capture is labelled before",
      supplied.paired &&
        supplied.beforePaths.length === 1 &&
        path.basename(supplied.beforePaths[0]) === "wide.png" &&
        supplied.resolution.refs.filter((ref) => ref.label === "before").length === 1,
      JSON.stringify({ before: supplied.beforePaths.map((p) => path.basename(p)), paired: supplied.paired }),
    );
    const absent = renderEvidenceForJudge({ root: emptyRoot, runId });
    checkFn(
      "(f) with no pixels the resolution names the directories it measured instead of guessing",
      !absent.supplied &&
        !absent.paired &&
        absent.paths.length === 0 &&
        absent.resolution.gaps.some((gap) => /no render evidence exists/.test(gap.reason)),
      JSON.stringify({ note: absent.note, gaps: absent.resolution.gaps.length }),
    );
    process.env.CLASP_REVERT_TERMINUS_RENDER_EVIDENCE = "1";
    const withheld = renderEvidenceForJudge({ root: shotRoot, runId });
    delete process.env.CLASP_REVERT_TERMINUS_RENDER_EVIDENCE;
    checkFn(
      "(f) and the switch withholds exactly that: the pixels still exist, the judge is given none",
      !withheld.supplied &&
        withheld.paths.length === 0 &&
        withheld.resolution.refs.length >= 4 &&
        /withheld by CLASP_REVERT_TERMINUS_RENDER_EVIDENCE/.test(withheld.note),
      JSON.stringify({ refs: withheld.resolution.refs.length, note: withheld.note }),
    );
    /**
     * The loop half is a SOURCE CONTRACT (reachability asserted, not measured — the same caveat
     * `checks-compaction.ts` records for its own wiring checks): the resolve call must precede the
     * verdict call, and the judge must receive the copy, never the run's own evidence object.
     */
    const loopSrc = fs.readFileSync(path.join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
    // The earlier, cheap mode-off verdict is independent of the terminal review.
    // Assert the handoff within the actual review function, including the copy and both panels.
    const boundaryStart = loopSrc.indexOf("const reviewCraftAtBoundary =");
    const boundaryEnd = loopSrc.indexOf("\n  };", boundaryStart);
    const boundary = boundaryStart >= 0 && boundaryEnd > boundaryStart ? loopSrc.slice(boundaryStart, boundaryEnd) : "";
    const resolveAt = boundary.indexOf("const judgeRenderEvidence = renderEvidenceForJudge({");
    const receiptAt = boundary.indexOf('ledger.append("craft.render-evidence"');
    const copyAt = boundary.indexOf("const judgeEvidence:");
    const verdictAt = boundary.indexOf("craftVerdictFor({");
    const copy = boundary.slice(copyAt, verdictAt);
    const verdict = boundary.slice(verdictAt);
    checkFn(
      "(f) the loop resolves the render evidence BEFORE the verdict asks, and passes it on a copy",
      resolveAt > -1 &&
        resolveAt < receiptAt && receiptAt < copyAt && copyAt < verdictAt &&
        /judgeRenderEvidence\.supplied\s*\?\s*\{\s*\.\.\.input\.ev,/.test(copy) &&
        /verifyUiShotPaths:\s*judgeRenderEvidence\.paths/.test(copy) &&
        /judgeRenderEvidence\.paired[\s\S]+uiBeforeShotPaths:\s*judgeRenderEvidence\.beforePaths/.test(copy) &&
        /ev:\s*judgeEvidence\b/.test(verdict) &&
        !/ev:\s*judgeRenderEvidence\.resolution/.test(verdict),
      JSON.stringify({ boundaryStart, boundaryEnd, resolveAt, receiptAt, copyAt, verdictAt }),
    );
    /**
     * (f2) A RUN'S OWN `browse_page` CAPTURES ARE PIXELS TOO — and somebody else's page is NOT.
     *
     * MEASURED (`run_example_7c0b7c`, 2026-10-03): nine `browse_page` screenshots of the run's own
     * delivery at `http://localhost:4323/` were written to `.clasp/runs/<runId>/browse/<ts>/wide.png`
     * and stored as `kind: "browser-state"` bodies that NAMED those paths in their own text. The craft
     * verdict at the terminus reported `supplied: false` and told the model "No rendered screenshot,
     * video, or live-state evidence is supplied for the redesigned NORDFIX.dk". Nine real frames of the
     * delivery, invisible to the strongest quality signal in the tree.
     *
     * The fixture is that run's shape, both halves of it: a LOCAL capture (offered as current-state
     * render evidence) and an EXTERNAL one (counted, refused, and said so — a reference page is
     * evidence about somebody else's design, and offering it as this run's own render would fabricate
     * proof).
     */
    const browseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-terminus-browse-"));
    try {
      const browseRun = "run_terminus_browse_probe";
      const evidenceDir = path.join(browseRoot, ".clasp", "runs", browseRun, "evidence");
      const localShot = path.join(browseRoot, ".clasp", "runs", browseRun, "browse", "1791018275010", "wide.png");
      const externalShot = path.join(browseRoot, ".clasp", "runs", browseRun, "browse", "1791018993817", "wide.png");
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.mkdirSync(path.dirname(localShot), { recursive: true });
      fs.mkdirSync(path.dirname(externalShot), { recursive: true });
      fs.writeFileSync(localShot, png);
      fs.writeFileSync(externalShot, png);
      const browseBody = (target: string, shot: string, intent: string): string =>
        [
          "# BROWSE PAGE",
          `Intent: ${intent}`,
          "Mode: both (screenshots=yes)",
          `Requested: ${target}`,
          `Target: ${target}`,
          `Final: ${target}`,
          "Title: NordFix | Problemløser",
          "## SHOTS",
          `- wide: ${shot} (1264×735) — above the fold only`,
        ].join("\n");
      fs.writeFileSync(
        path.join(evidenceDir, "browse_page-local0000000000000000.txt"),
        browseBody("http://localhost:4323/", localShot, "is the hero legible in ten seconds"),
      );
      fs.writeFileSync(
        path.join(evidenceDir, "browse_page-local0000000000000000.meta.json"),
        JSON.stringify({ sha256: "x", kind: "browser-state" }),
      );
      fs.writeFileSync(
        path.join(evidenceDir, "browse_page-external000000000000.txt"),
        browseBody("https://www.awwwards.com/websites/portfolio/", externalShot, "how do these portfolios feel"),
      );
      fs.writeFileSync(
        path.join(evidenceDir, "browse_page-external000000000000.meta.json"),
        JSON.stringify({ sha256: "x", kind: "browser-state" }),
      );
      const browseJudge = renderEvidenceForJudge({ root: browseRoot, runId: browseRun });
      checkFn(
        "(f2) a browse capture of the run's OWN page is offered to the craft judge as current render evidence",
        browseJudge.supplied &&
          browseJudge.paths.includes(localShot) &&
          browseJudge.resolution.sources.find((entry) => entry.source === "browse-capture")?.found === 1 &&
          !reportsRenderBlindness(browseJudge.note),
        JSON.stringify({ paths: browseJudge.paths.length, note: browseJudge.note }),
      );
      checkFn(
        "(f2) a browse capture of an EXTERNAL page is never offered as this run's render, and the absence is stated",
        !browseJudge.paths.includes(externalShot) &&
          browseJudge.resolution.gaps.some(
            (gap) => gap.source === "browse-capture" && /EXTERNAL pages/.test(gap.reason),
          ) &&
          browseJudge.resolution.refs.every((ref) => ref.path !== externalShot),
        JSON.stringify({ gaps: browseJudge.resolution.gaps.map((gap) => gap.source) }),
      );
      process.env.CLASP_REVERT_BROWSE_CAPTURE_EVIDENCE = "1";
      const browseReverted = renderEvidenceForJudge({ root: browseRoot, runId: browseRun });
      delete process.env.CLASP_REVERT_BROWSE_CAPTURE_EVIDENCE;
      checkFn(
        "(f2) and the switch is what offers them: reverted, the same on-disk captures supply nothing (the measured failure)",
        !browseReverted.supplied &&
          browseReverted.paths.length === 0 &&
          /no render evidence exists/.test(
            browseReverted.resolution.gaps.find((gap) => gap.source === "run")?.reason || "",
          ),
        JSON.stringify({ supplied: browseReverted.supplied, note: browseReverted.note.slice(0, 160) }),
      );
    } finally {
      fs.rmSync(browseRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(shotRoot, { recursive: true, force: true });
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }

  // ── (g) REACHABILITY, MEASURED: a real run's own pixels reach the ledger row ────────────────
  /**
   * (f) proves the module and the source contract. This drives the LOOP with a fixed `runId` (which
   * `runAgent` accepts) so `.clasp/shots/<runId>/` can be seeded before the run and the terminus row
   * can be read afterwards. Two arms, one fixture: with pixels the row is `supplied:true` and names
   * three device classes; without them it is `supplied:false` and names the directories it measured.
   *
   * That is the difference between "the code calls the resolver" and "a run that has pixels records
   * that its judge was given them" — the exact pair `run_example_748eca` failed.
   */
  const terminusRun = async (
    withPixels: boolean,
  ): Promise<{ rows: number; supplied: boolean | null; current: string[]; note: string }> => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-terminus-driven-"));
    const runId = "run_terminus_render_driven";
    try {
      if (withPixels) {
        const dir = path.join(projectRoot, ".clasp", "shots", runId);
        fs.mkdirSync(dir, { recursive: true });
        const png = Buffer.from(
          "89504e470d0a1a0a0000000d494844520000000100000001080600000" +
            "01f15c4890000000a49444154789c6300010000050001" +
            "0d0a2db40000000049454e44ae426082",
          "hex",
        );
        for (const name of ["desktop.png", "tablet.png", "phone.png"]) {
          fs.writeFileSync(path.join(dir, name), png);
        }
      }
      const config = loadConfig(projectRoot);
      const store = new CapsuleStore(projectRoot);
      const registry = new Registry();
      registerFsTools(registry);
      const provider = new MockProvider([
        {
          match: (message: { role?: string }) => message.role === "user",
          reply: {
            toolCalls: [
              {
                name: "write_file",
                arguments: {
                  path: "report.pdf",
                  mode: "create",
                  content: "%PDF-1.4\n% a delivered document\n%%EOF\n",
                },
              },
            ],
          },
        },
        {
          match: (message: { role?: string; name?: string }) =>
            message.role === "tool" && message.name === "write_file",
          reply: {
            toolCalls: [
              {
                name: "finish",
                arguments: {
                  summary: "Delivered report.pdf.",
                  verified: "the deliverable is on disk at report.pdf",
                  noWorkspaceChange: false,
                },
              },
            ],
          },
        },
      ]);
      await runAgent({
        runId,
        task: "Deliver the work: create report.pdf in the project root as this run's artifact.",
        projectRoot,
        provider,
        registry,
        config,
        systemPrompt: "",
        compileContext: (task: string) => compileContext({ root: projectRoot, task, store, config }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 8,
        intentClarify: "off",
      });
      const read = RunLedger.forRun(projectRoot, runId).read();
      const events = "events" in read ? (read.events as Array<{ kind?: string; data?: Record<string, unknown> }>) : [];
      const rows = events.filter((event) => event.kind === "craft.render-evidence");
      const last = rows[rows.length - 1];
      return {
        rows: rows.length,
        supplied: last ? last.data?.supplied === true : null,
        current: Array.isArray(last?.data?.current) ? (last!.data!.current as string[]) : [],
        note: String(last?.data?.note || ""),
      };
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  };
  const withPixels = await terminusRun(true);
  const withoutPixels = await terminusRun(false);
  checkFn(
    "(g) a REAL run records what its craft judge was given — three device classes, named in the row",
    withPixels.rows === 1 &&
      withPixels.supplied === true &&
      withPixels.current.length === 3 &&
      withPixels.current.filter((p) => /desktop|tablet|phone/.test(path.basename(p))).length === 3 &&
      !reportsRenderBlindness(withPixels.note),
    JSON.stringify(withPixels),
  );
  checkFn(
    "(g) and the same run with no pixels records the absence as a measurement, not as silence",
    withoutPixels.rows === 1 &&
      withoutPixels.supplied === false &&
      withoutPixels.current.length === 0 &&
      /no render evidence exists/.test(withoutPixels.note),
    JSON.stringify(withoutPixels),
  );
}

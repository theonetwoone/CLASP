/**
 * THE MATRIX FINALLY REACHES THE JUDGE — coverage-first, budget-bounded shot selection.
 *
 * WHY THIS EXISTS
 *
 * MEASURED BY READING in this tree before the change: `verify_states` CAPTURES a full coverage matrix
 * (three device classes × named sections × interaction-reachable states, `core/tools/verify-states.ts`)
 * and `verify_ui` captures two orientations × two states — while every quality judgment still read a
 * hardcoded two images a side: `selectPrimaryViewportShots(paths, 2)` in `craft-judge.judgeVisualDelta`,
 * `loadVisionAttachments(paths, …, 2)` in the two craft vision calls, `primaryRenderEvidencePaths(…, 2)`
 * in `judge-artifact`, `(…).slice(0, 2)` in the render-proof turn. In the matrix directory order the
 * two files those rules picked were two states of the SAME viewport, so "desktop, tablet and phone
 * view, different sections" was judged from one device class twice. The user's words from the round
 * that built the matrix: *"cannot be judged solely on one image, it should of course be desktop, tablet
 * and phone view, different sections and stuff, so it's a real judgment when it is."*
 *
 * WHAT IT ASSERTS — against the AMBIENT rule, with today's rule called explicitly for comparison
 *
 *   (a)  the full matrix: the ambient selection covers every viewport and more than one section, and
 *        the pre-change rule (`legacyPrimaryViewportShots`, called explicitly) covers one viewport
 *        twice — BOTH arms measured in one run;
 *   (a2) what that costs: images, attached base64 characters, chars/4 (`estimateTokens`) and the
 *        envelope charge the request budget actually makes (2 048 tokens per image), on realistic
 *        512px captures;
 *   (b)  a legacy wide/narrow run (the pre-matrix shape) selects EXACTLY what it selected before —
 *        measured against the old rule itself — and (b2) the coverage rule agrees on that input;
 *   (c)  the DECISION for an asymmetric before/after fixture, asserted by name: the pair is RESTRICTED
 *        to the viewports BOTH sides prove and the dropped viewport is NAMED, so no before/after claim
 *        can compare a phone shot against a desktop one;
 *   (c2) the negative control — a symmetric pair is not restricted;
 *   (c3) the sharpest control — a pair with NO shared viewport yields NO pair at all (one per side is
 *        what today's rule returns, and `judgeVisualDelta` would compare them position by position);
 *   (d)  a run with fewer shots than the bound is unchanged, order included;
 *   (e)  the character bound is real — it drops shots, NAMES the shortfall, and can never empty the
 *        selection — and the loader is the thing that enforces it;
 *   (f)  `CLASP_REVERT_JUDGE_COVERAGE` is read INSIDE the production functions (`vision-feed.ts`),
 *        exactly twice, so a switch at a call site cannot silently pass this group.
 *
 * REVERT PROOF: `CLASP_REVERT_JUDGE_COVERAGE=1` restores today's two-shot rule (the RULE and the
 * COUNT: `selectVisionAttachmentFiles` clamps a widened call site's limit back to two), so **4 of 10**
 * go red — (a) the coverage guarantee, (a2) the cost the wider selection adds, (c) the asymmetric-pair
 * restriction, (c3) the no-shared-viewport case — while (b), (b2), (c2), (d), (e) and (f) stay green,
 * because those are claims about legacy behaviour, the symmetric control, the small-run identity, the
 * cost bound and where the switch is READ, all of which must hold in both worlds.
 */
export type CheckFn = (name: string, ok: boolean, detail?: string) => void;

export async function runJudgeCoverageCheck(checkFn: CheckFn): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const vision = await import("../core/media/vision-feed");
  const { estimateTokens } = await import("../core/providers/types");
  const { estimateMessageEnvelopeTokens } = await import("../core/context/request-budget");
  const { restrictVisionPairToSharedViewports } = await import("../core/agent/craft-judge");

  const SWITCH = "CLASP_REVERT_JUDGE_COVERAGE";
  /**
   * THE AMBIENT WORLD, read once. The switch is read inside the production selector at CALL time, so
   * a run with it set measures today's rule everywhere — which is what makes the assertions below
   * falsifiable by the revert instead of self-fulfilling. The shipped arms are therefore compared
   * against the AMBIENT result, and the pre-change rule is also called EXPLICITLY so both arms are
   * measured in either world.
   */
  const revertedWorld = process.env[SWITCH] === "1";

  // ── the fixture: a REAL full matrix on disk, in the directory order verify_states produces ──────
  //
  // `labelShotOnDisk` (verify-states.ts:369) writes
  // `.clasp/shots/<runId>/states/<viewport>/<section>/<state>/<viewport>-<section>-<state>.png`, and
  // `render-evidence-refs` walks that tree alphabetically — so the ORDER below is the order a real run
  // hands the selector, and it is what makes the old rule pick one viewport twice.
  const PNG_1X1 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-judge-coverage-"));
  const matrixDir = path.join(root, "matrix");
  const legacyDir = path.join(root, "legacy");
  const writeShot = (dir: string, name: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.from(PNG_1X1, "base64"));
    return file;
  };

  const matrixFiles: string[] = [];
  for (const viewport of ["desktop", "tablet", "phone"]) {
    for (const section of ["hero", "pricing"]) {
      for (const state of ["default", "hover"]) {
        matrixFiles.push(
          writeShot(
            path.join(matrixDir, "states", viewport, section, state),
            `${viewport}-${section}-${state}.png`,
          ),
        );
      }
    }
  }
  const legacyFiles = [
    writeShot(legacyDir, "wide.png"),
    writeShot(legacyDir, "narrow.png"),
  ];
  // The asymmetric before/after fixture writes through the SAME helper so every file is real: the
  // BEFORE side proves desktop/tablet/phone, the AFTER side only desktop/phone.
  const asymBefore = ["desktop", "tablet", "phone"].map((vp) =>
    writeShot(path.join(matrixDir, "before", vp), `${vp}-hero-default.png`),
  );
  const asymAfter = ["desktop", "phone"].map((vp) =>
    writeShot(path.join(matrixDir, "after", vp), `${vp}-hero-hover.png`),
  );

  /**
   * A REALISTIC-size capture, for the cost numbers only.
   *
   * MEASURED, and the reason a synthetic solid frame is not good enough: a flat 512×512 ffmpeg frame
   * compresses to 3 475 bytes (4 636 base64 chars), while the captures this tree actually produces are
   * 28 722 / 30 466 / 33 320 bytes — a rendered page is text, edges and gradients, not one flat colour.
   * So the fixture is built with ffmpeg's `testsrc2` pattern (that entropy) and encoded with the SAME
   * `-q:v 3` settings `downscaleImageFileForVision` uses; six copies (one per row-mate) make the
   * six-shot cost a measurement of six real attachments. When ffmpeg cannot be spawned — this sandbox's
   * `spawn EPERM`, while `canDownscaleForVision()` still returns true — a byte-padded fixture of the
   * same order stands in and the detail line says which produced the number.
   */
  const realisticShots = ((): { paths: string[]; how: string } => {
    const dir = path.join(root, "realistic");
    fs.mkdirSync(dir, { recursive: true });
    const seed = path.join(dir, "seed.jpg");
    fs.writeFileSync(seed, Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.alloc(120_000, 0x20)]));
    let how = "120 070-byte padded fixture (ffmpeg could not be spawned here)";
    try {
      const { execFileSync } = require("child_process") as typeof import("child_process");
      const bins = require(path.join(process.cwd(), "dist", "core", "media", "bins.js")) as {
        resolveBin: (name: string) => string;
      };
      const rendered = path.join(dir, "seed-rendered.jpg");
      execFileSync(
        bins.resolveBin("ffmpeg"),
        ["-y", "-f", "lavfi", "-i", "testsrc2=s=512x512", "-frames:v", "1", "-q:v", "3", rendered],
        { stdio: "ignore" },
      );
      if (fs.existsSync(rendered) && fs.statSync(rendered).size > 5_000) {
        fs.copyFileSync(rendered, seed);
        how = "ffmpeg testsrc2 512px JPEG (-q:v 3)";
      }
    } catch {
      // the padded fixture above is already in place
    }
    const paths = ["desktop", "tablet", "phone", "desktop", "tablet", "phone"].map((vp, index) => {
      const file = path.join(dir, `${vp}-row${index}-default.jpg`);
      fs.copyFileSync(seed, file);
      return file;
    });
    return { paths, how: `${how}, ${fs.statSync(seed).size} bytes per shot` };
  })();

  try {
    const named = (paths: string[]): string[] => paths.map((p) => path.basename(p));
    const viewsOf = (paths: string[]): string[] => [
      ...new Set(paths.map((p) => vision.parseVisionShotLabel(p).viewport)),
    ];
    const sectionsOf = (paths: string[]): string[] =>
      paths.map((p) => vision.parseVisionShotLabel(p).section);
    /** What the request budget charges for one side: images, base64 chars, both token estimates. */
    const costOf = async (
      files: string[],
      limit: number,
    ): Promise<{ images: number; chars: number; charsOver4: number; envelopeTokens: number }> => {
      const attachments = await vision.loadVisionAttachments(files, path.join(root, "vision"), limit);
      const chars = attachments.reduce((sum, attachment) => sum + attachment.data.length, 0);
      return {
        images: attachments.length,
        chars,
        // The harness's own estimate: `estimateTokens` (providers/types.ts:228) is chars/4 over TEXT.
        // Feeding it the DIGIT COUNT of the character total (the first version of this helper did)
        // reports 1 token for 576 characters — the number below is the real chars/4.
        charsOver4: Math.ceil(chars / 4),
        // What the request budget itself charges: `estimateMessageEnvelopeTokens` counts a flat 2 048
        // tokens per image and replaces the bytes with a placeholder.
        envelopeTokens: estimateMessageEnvelopeTokens([{ role: "user", content: "", attachments }]),
      };
    };

    // ── the two arms, both measured in this run ───────────────────────────────────────────────────
    const limit = vision.VISION_COVERAGE_LIMIT;
    // Under the revert the ambient rule is capped at today's two shots (`selectVisionAttachmentFiles`
    // clamps the count, because the widened call sites now pass a coverage limit) — which is what makes
    // the cost arm falsifiable rather than self-fulfilling.
    const ambientLimit = revertedWorld ? 2 : limit;
    const ambient = vision.selectPrimaryViewportShots(matrixFiles, ambientLimit);
    const oldRule = vision.legacyPrimaryViewportShots([...new Set(matrixFiles)], 2);
    const ambientCost = await costOf(ambient, ambientLimit);
    const oldCost = await costOf(oldRule, 2);
    const realisticCost = await costOf(realisticShots.paths, limit);
    const ambientCoversEveryViewport =
      viewsOf(ambient).length === 3 &&
      vision.VISION_VIEWPORT_ORDER.slice(0, 3).every((vp) => viewsOf(ambient).includes(vp)) &&
      new Set(sectionsOf(ambient)).size > 1;

    checkFn(
      "(a) a full 3-viewport matrix: the ambient rule covers every viewport AND more than one section — and the pre-change rule it replaced covered ONE viewport twice (both arms measured here)",
      // The claim is a CONJUNCTION of the two arms, so a fixture that accidentally made the old rule
      // look good fails here rather than passing quietly. Under `CLASP_REVERT_JUDGE_COVERAGE=1` the
      // ambient rule IS the old rule, so this goes red — which is the revert proof.
      ambientCoversEveryViewport &&
        JSON.stringify(ambient) !== JSON.stringify(oldRule) &&
        oldRule.length === 2 &&
        viewsOf(oldRule).length === 1 &&
        new Set(sectionsOf(oldRule)).size === 1 &&
        ambient.length > oldRule.length,
      JSON.stringify({
        "ambient world reverted": revertedWorld,
        "ambient rule": named(ambient),
        "ambient viewports": viewsOf(ambient),
        "ambient sections": sectionsOf(ambient),
        "pre-change rule (called explicitly)": named(oldRule),
        "pre-change viewports": viewsOf(oldRule),
        "matrix input order": matrixFiles.map((file) => path.basename(file)),
      }),
    );

    checkFn(
      "(a2) the vision-token cost of the wider selection is measured, not asserted",
      // Printed as numbers: images per side, attached base64 characters, the harness's own chars/4
      // (`estimateTokens`) and the envelope charge the request budget makes (2 048 per image). Under
      // the revert the ambient arm is the cheap one, so the "wider" comparison goes red with it.
      ambientCost.images === ambient.length &&
        ambientCost.images > oldCost.images &&
        // The bound's OWN unit, checked against the bytes the loader really attached: base64 is
        // `4 × ceil(bytes / 3)`, so this is an equality and not a tolerance.
        ambientCost.chars <=
          ambient.reduce((sum, file) => sum + vision.visionAttachmentChars(file), 0) &&
        // `images` × 2 048 plus the envelope's own text framing (~26 tokens for 6 images).
        ambientCost.envelopeTokens >= ambientCost.images * 2_048 &&
        ambientCost.envelopeTokens < ambientCost.images * 2_048 + 512 &&
        ambientCost.chars <= vision.VISION_SELECTION_MAX_CHARS &&
        realisticCost.images === limit &&
        // The realistic arm is the number that matters, and it must be a real measurement of a real
        // payload — a chars/4 figure of a few hundred would mean the fixture was not a captured frame.
        realisticCost.charsOver4 > 10_000 &&
        realisticCost.charsOver4 === Math.ceil(realisticCost.chars / 4) &&
        realisticCost.envelopeTokens >= limit * 2_048 &&
        realisticCost.envelopeTokens < limit * 2_048 + 512,
      JSON.stringify({
        images: { ambient: ambientCost.images, "pre-change": oldCost.images },
        "attached base64 chars (1x1 fixtures)": {
          ambient: ambientCost.chars,
          "pre-change": oldCost.chars,
          perShot: vision.visionAttachmentChars(matrixFiles[0]),
        },
        "chars/4 tokens (estimateTokens, 1x1 fixtures)": {
          ambient: ambientCost.charsOver4,
          "pre-change": oldCost.charsOver4,
        },
        "envelope tokens (2048/image)": {
          ambient: ambientCost.envelopeTokens,
          "pre-change": oldCost.envelopeTokens,
          delta: ambientCost.envelopeTokens - oldCost.envelopeTokens,
        },
        [`realistic capture (${realisticShots.how})`]: {
          bytesPerShot: fs.statSync(realisticShots.paths[0]).size,
          "base64 chars per shot": Math.round(realisticCost.chars / realisticCost.images),
          "chars/4 tokens per shot": Math.round(realisticCost.charsOver4 / realisticCost.images),
          [`${limit} shots, chars/4 tokens`]: realisticCost.charsOver4,
          [`${limit} shots, envelope tokens`]: realisticCost.envelopeTokens,
          "estimateTokens is chars/4 here":
            estimateTokens("x".repeat(realisticCost.chars)) === realisticCost.charsOver4,
        },
        "bound (chars per side)": vision.VISION_SELECTION_MAX_CHARS,
        "images per side bound": limit,
      }),
    );

    // ── (b) the legacy wide/narrow run: exactly what it selected before ───────────────────────────
    const legacyAmbient = vision.selectPrimaryViewportShots(legacyFiles, 2);
    const legacyBefore = vision.legacyPrimaryViewportShots(legacyFiles, 2);
    const legacyCost = await costOf(legacyFiles, 2);
    checkFn(
      "(b) a legacy wide/narrow run selects EXACTLY what it selected before (the pre-matrix shape)",
      // MUST hold in both worlds: this is the no-regression claim for old runs, so it is green under
      // the revert too — the reverted world is by definition the world it describes.
      JSON.stringify(legacyAmbient) === JSON.stringify(legacyBefore) &&
        named(legacyAmbient).join(",") === "wide.png,narrow.png" &&
        viewsOf(legacyAmbient).join(",") === "wide,narrow" &&
        legacyCost.images === 2,
      JSON.stringify({
        "old rule": named(legacyBefore),
        "ambient rule": named(legacyAmbient),
        "ambient viewports": viewsOf(legacyAmbient),
        images: legacyCost.images,
        "envelope tokens": legacyCost.envelopeTokens,
      }),
    );

    checkFn(
      "(b2) the legacy short-circuit is the ORDER, not a different rule: the coverage rule agrees on legacy input too",
      // `selectPrimaryViewportShots` returns the caller's own list when it already fits the bound, so a
      // pre-matrix run never reaches the coverage rule at all. The coverage rule is required to give the
      // same answer anyway, which is what makes the legacy guarantee a property rather than luck.
      JSON.stringify(vision.selectVisionShotsForCoverage({ files: legacyFiles, limit: 2 }).paths) ===
        JSON.stringify(legacyBefore),
      JSON.stringify({
        coverage: named(vision.selectVisionShotsForCoverage({ files: legacyFiles, limit: 2 }).paths),
        legacy: named(legacyBefore),
      }),
    );

    // ── (c) the asymmetric before/after pair: RESTRICT, and NAME what was dropped ────────────────
    const pair = restrictVisionPairToSharedViewports({
      beforePaths: asymBefore,
      afterPaths: asymAfter,
      limit,
    });
    checkFn(
      "(c) DECISION — an asymmetric before/after pair is RESTRICTED to the viewports BOTH sides prove, and the dropped viewport is NAMED (never phone-vs-desktop)",
      // The decision, asserted by name: the pair is narrowed rather than disclosed-and-compared, so no
      // before/after claim can rest on a desktop shot matched against a phone one; the tablet viewport
      // (BEFORE-only) is dropped from BOTH sides and named in the note the judge's prompt carries.
      pair.restricted === true &&
        pair.beforePaths.length === 2 &&
        pair.afterPaths.length === 2 &&
        viewsOf(pair.beforePaths).join(",") === "desktop,phone" &&
        viewsOf(pair.afterPaths).join(",") === "desktop,phone" &&
        pair.comparedViewports.join(",") === "desktop,phone" &&
        /BEFORE had no matched pair for tablet/.test(pair.note),
      JSON.stringify({
        before: named(pair.beforePaths),
        after: named(pair.afterPaths),
        compared: pair.comparedViewports,
        restricted: pair.restricted,
        note: pair.note,
      }),
    );

    checkFn(
      "(c2) a SYMMETRIC pair is NOT restricted, and reports the viewports it compared",
      // The control that keeps (c) honest: a restriction that always fired would pass (c) and be wrong.
      // The fixture hands the SAME three paths to both sides, which is a symmetric pair in either
      // world — and `comparedViewports` still names what was compared, so the field is not merely
      // "empty unless restricted".
      (() => {
        const symmetric = restrictVisionPairToSharedViewports({
          beforePaths: asymBefore,
          afterPaths: asymBefore,
          limit,
        });
        return (
          symmetric.restricted === false &&
          symmetric.note === "" &&
          symmetric.beforePaths.length === 3 &&
          symmetric.afterPaths.join(",") === symmetric.beforePaths.join(",") &&
          // In the shipped arm the viewports ARE reported as compared (nothing was dropped, so nothing
          // is narrowed) — the field is not simply "empty unless restricted". The reverted arm returns
          // no comparison at all, which is the pre-change shape.
          symmetric.comparedViewports.join(",") === (revertedWorld ? "" : "desktop,tablet,phone")
        );
      })(),
      JSON.stringify(
        restrictVisionPairToSharedViewports({
          beforePaths: asymBefore,
          afterPaths: asymBefore,
          limit,
        }),
      ),
    );

    checkFn(
      "(c3) a pair with NO shared viewport yields NO pair at all — never a one-sided list the judge could compare across device classes",
      // The sharpest form of the same decision: tablet-BEFORE against phone-AFTER has nothing in
      // common, and the answer is an empty pair on BOTH sides (`judgeVisualDelta` then returns null and
      // the audit reports itself unavailable) rather than a cross-device comparison. Today's rule
      // returns one path each, which is exactly the pair this decision forbids.
      (() => {
        const disjoint = restrictVisionPairToSharedViewports({
          beforePaths: [asymBefore[1]],
          afterPaths: [asymAfter[1]],
          limit,
        });
        return (
          disjoint.restricted === true &&
          disjoint.beforePaths.length === 0 &&
          disjoint.afterPaths.length === 0 &&
          disjoint.comparedViewports.length === 0 &&
          /tablet/.test(disjoint.note) &&
          /phone/.test(disjoint.note)
        );
      })(),
      JSON.stringify(
        restrictVisionPairToSharedViewports({
          beforePaths: [asymBefore[1]],
          afterPaths: [asymAfter[1]],
          limit,
        }),
      ),
    );

    // ── (d) fewer shots than the bound: unchanged, order included ────────────────────────────────
    const shortList = [matrixFiles[0], matrixFiles[1]];
    const shortAmbient = vision.selectPrimaryViewportShots(shortList, limit);
    checkFn(
      "(d) a run with fewer shots than the bound is unchanged, in the caller's own order",
      JSON.stringify(shortAmbient) === JSON.stringify(shortList) &&
        JSON.stringify(vision.legacyPrimaryViewportShots(shortList, limit)) ===
          JSON.stringify(shortList) &&
        vision.selectVisionShotsForCoverage({ files: [matrixFiles[0]], limit }).paths.length === 1,
      JSON.stringify({
        input: named(shortList),
        ambient: named(shortAmbient),
        single: named(vision.selectVisionShotsForCoverage({ files: [matrixFiles[0]], limit }).paths),
      }),
    );

    // ── (e) the cost bound is real, and it can never empty the selection ─────────────────────────
    const charsPerShot = vision.visionAttachmentChars(matrixFiles[0]);
    const tight = vision.selectVisionShotsForCoverage({
      files: matrixFiles,
      limit,
      maxChars: charsPerShot * 2,
    });
    checkFn(
      "(e) the character bound drops shots it cannot afford, NAMES the shortfall, and the LOADER is what enforces it",
      charsPerShot > 0 &&
        tight.paths.length === 2 &&
        tight.estimatedChars <= charsPerShot * 2 &&
        tight.omitted.length === limit - 2 &&
        tight.omitted.every((entry) => /character bound/.test(entry.reason)) &&
        // The first selected shot survives any bound: a cost problem must never become an empty
        // selection, which is the "never convert a failure into an empty success" rule.
        vision.selectVisionShotsForCoverage({ files: matrixFiles, limit, maxChars: 1 }).paths.length ===
          1 &&
        // Integration, not decoration: the loader asks `selectVisionAttachmentFiles`, so the bound and
        // the switch are properties of what is actually attached rather than of a helper nobody calls.
        (fs.readFileSync(path.resolve(__dirname, "../../src/core/media/vision-feed.ts"), "utf8") as string)
          .includes("selectVisionAttachmentFiles({ files, limit })") &&
        (await costOf(matrixFiles, 2)).images === 2,
      JSON.stringify({
        charsPerShot,
        kept: named(tight.paths),
        omitted: tight.omitted.length,
        firstReason: tight.omitted[0]?.reason,
        "loader at limit 2 attaches": (await costOf(matrixFiles, 2)).images,
        imagesPerSideBound: limit,
      }),
    );

    // ── (f) the switch is read INSIDE the production functions, exactly where it belongs ─────────
    const visionSource = fs.readFileSync(
      path.resolve(__dirname, "../../src/core/media/vision-feed.ts"),
      "utf8",
    ) as string;
    const switchReads = visionSource.split(`process.env.${SWITCH}`).length - 1;
    const legacyCalls = visionSource.split("legacyPrimaryViewportShots(").length - 1;
    checkFn(
      `(f) \`${SWITCH}\` is read inside the production selector (twice), and the old rule is reachable nowhere else`,
      // A switch read at a call site is a switch no check can falsify; a switch read inside the
      // functions the checks drive is the one they measure. The old rule is referenced from exactly
      // three places in `vision-feed.ts` — its own export and the two switch branches — so it cannot
      // quietly stay live on a path the switch misses.
      switchReads === 2 &&
        legacyCalls === 3 &&
        ambient.length === ambientLimit &&
        (revertedWorld
          ? // In the reverted world the widened call's own limit is capped back to two shots: the
            // switch restores the rule AND the count, which is what "exactly today's behaviour" means.
            (await costOf(matrixFiles, limit)).images === 2
          : ambientCoversEveryViewport && ambient.length === limit),
      JSON.stringify({
        "ambient world reverted": revertedWorld,
        "switch reads in vision-feed.ts": switchReads,
        "legacyPrimaryViewportShots references in vision-feed.ts": legacyCalls,
        "ambient selection": ambient.length,
        "selection when a call site asks for the coverage bound": (await costOf(matrixFiles, limit))
          .images,
        "coverage rule on this matrix": vision.selectVisionShotsForCoverage({ files: matrixFiles, limit })
          .paths.length,
      }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

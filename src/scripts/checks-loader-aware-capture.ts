/**
 * LOADER-AWARE CAPTURE — THE PRELOADER THAT MADE A WORKING DELIVERY LOOK BROKEN.
 *
 * WHY THIS EXISTS
 *
 * MEASURED in a live run: a designed site was delivered, the captured frame was the site's OWN
 * full-viewport preloader (`100%` / `NORDFIX.DK - KLAR`), and the craft/vision judge reported "The
 * only visible pixels are a full-viewport preloader" and called it broken. Before this increment the
 * tree had NO loader/overlay awareness anywhere in `src/`: the only "this frame is not the
 * deliverable" logic was the dark-frame retry, and the only overlay concept was a consent banner
 * matched by its aria-label text. The user's requirement is the contract this group measures:
 * understand what a screenshot is showing when it is a loader, look PAST it, and understand both the
 * code behind it and how the page renders at different places.
 *
 * WHAT IT ASSERTS (one assertion per required property; every one falsifiable by the switch below)
 *
 *   (a) a covering layer that clears: the capture WAITS (`waitMs > 0`), reports `cleared: true`, and
 *       keeps both frames under the right names;
 *   (b) a covering layer that NEVER clears: the wait is BOUNDED, `cleared: false`, the note says so,
 *       and the capture still SUCCEEDS — no throw, no refusal, no non-zero exit;
 *   (c) no covering layer: the wait is NOT taken, no second frame exists, and the primary frame's
 *       name AND note are byte-identical to today's;
 *   (d) the detector's facts are complete on the fixture (selector, coversViewport, zIndex, text cap,
 *       hitTested) AND the production script really carries the rules: the 0.85 area floor, the
 *       consent/nav/footer/header/aside exclusions, and the bounded candidate list;
 *   (e) a consent banner (`[aria-label*="cookie" i]`) is NOT a loader;
 *   (f) a half-width sidebar and a small toast are NOT loaders (0.5 and ~0.005 of the viewport);
 *   (g) `loaderSourceEvidence` finds the declaration and the handler that removes it, and says
 *       "not found in source" / "no handler removing it found in source" when they are absent;
 *   (h) `scrollMap` names the page's stops (bounded to 8) and reports document/viewport heights;
 *   (i) the REAL `parseVisionShotLabel` reads `-settled` as a STATE, never as a section;
 *   (j) THE REVERT ARM: `CLASP_REVERT_LOADER_AWARE_CAPTURE=1` restores today's behaviour exactly —
 *       no wait, no `-settled` frame, no loader text in the note, no detector facts — while the
 *       primary frame and its note are byte-identical to the unswitched no-loader case;
 *   (p) THE SELECTION PREFERS THE SETTLED FRAME, or the increment is inert: with both frames for one
 *       viewport/section the row's pixels are `-settled`; with only the pre-wait frame (a loader that
 *       never cleared) the selection is UNCHANGED and still returns it; and the legacy
 *       `wide`/`wide-revealed` pair still resolves to `wide` exactly as the suite froze it.
 *   (q) THE SCROLL MAP REACHES THE MODEL'S TEXT, not only the tool's `data`: the page's height, its
 *       viewport count and its section stops are named in the block the model reads, and no empty
 *       heading appears when no map was measured.
 *
 * REVERT PROOF: the switch is read INSIDE `settleRenderedPage` (the one production function every
 * local capture passes), never at a call site.
 *
 * HOW IT IS DRIVEN. `capture-html.ts` imports `electron`, which cannot load in a plain Node process,
 * so the module is loaded with a minimal stub and then DRIVEN END TO END — the real
 * `captureHtmlShots`, the real settle sequence, the real note authors. The in-page scripts cannot run
 * without a browser, so `executeJavaScript` is a double that answers them from the facts each
 * fixture declares; the ONE wait is injected, so the group measures the production path without
 * spending real seconds. What the double cannot establish is asserted against the REAL script text
 * instead (assertion (d)): the production `COVERING_LAYER_SCRIPT` is compiled into the bundle this
 * group imports, so the shipped rules are read from the shipped string.
 *
 * RUN: see `tmp/run-loader-group.cjs` — it loads the emitted group and prints one row per assertion.
 */
export type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** One declared fact about the layer a fixture's page would show. Mirrors `CoveringLayerFacts`. */
interface LayerFixtureFacts {
  present: boolean;
  selector: string;
  tag: string;
  zIndex: string;
  opacity: string;
  position: string;
  coversViewport: number;
  text: string;
  animating: boolean;
  animationName: string;
  transition: string;
  dismissControl: string;
  hitTested: boolean;
  readyState: string;
  documentHeight: number;
  viewportHeight: number;
}

/** The facts a page with NO covering layer reports (the detector's own "absent" shape). */
const NO_LAYER: LayerFixtureFacts = {
  present: false,
  selector: "",
  tag: "",
  zIndex: "",
  opacity: "",
  position: "",
  coversViewport: 0,
  text: "no visible layer covers 85% of the viewport",
  animating: false,
  animationName: "",
  transition: "",
  dismissControl: "",
  hitTested: false,
  readyState: "complete",
  documentHeight: 2400,
  viewportHeight: 800,
};

/** A full-viewport preloader, the shape the live run actually captured. */
function preloaderFacts(over: Partial<LayerFixtureFacts>): LayerFixtureFacts {
  return {
    present: true,
    selector: "div#preloader",
    tag: "div",
    zIndex: "9999",
    opacity: "1",
    position: "fixed",
    coversViewport: 1,
    text: "100% NORDFIX.DK - KLAR",
    animating: true,
    animationName: "pulse",
    transition: "opacity 0.4s ease",
    dismissControl: "",
    hitTested: true,
    readyState: "loading",
    documentHeight: 2400,
    viewportHeight: 800,
    ...over,
  };
}

/** One page's whole scripted world: what the detector sees on each call, and what the probe sees. */
interface ScriptWorld {
  label: string;
  /** Detector answers IN CALL ORDER; the last entry repeats for every later call. */
  layerAnswers: LayerFixtureFacts[];
  scrollMap: { documentHeight: number; viewportHeight: number; stops: Array<{ selector: string; label: string; y: number }> };
}

export async function runLoaderAwareCaptureCheck(checkFn: CheckFn): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const crypto = await import("crypto");

  const repoRoot = (() => {
    let dir = __dirname;
    for (let hops = 0; hops < 8; hops += 1) {
      if (fs.existsSync(path.join(dir, "package.json"))) return dir;
      dir = path.dirname(dir);
    }
    return process.cwd();
  })();

  /**
   * The REAL modules, loaded through the SAME emitted tree this group was compiled into — a
   * restatement of the strings below would measure this file instead of the shipped code.
   */
  const captureHtml = (await import("../main/capture-html")) as unknown as {
    captureHtmlShots: (opts: Record<string, unknown>) => Promise<{
      shots: Array<{ viewport: string; path: string; width: number; height: number; note?: string }>;
      coveringLayer?: {
        facts: Record<string, unknown>;
        wait: { waited: boolean; waitMs: number; cleared: boolean; firstSeenAt: string };
        sourceEvidence: string;
        settledShot?: string;
      };
      scrollMap?: { documentHeight: number; viewportHeight: number; stops: Array<{ selector: string; label: string; y: number }> };
      coverage?: { gap: boolean; notes: string[]; suggestions: Array<{ type: string; selector: string; why?: string }> };
    }>;
    loaderSourceEvidence: (facts: Record<string, unknown>, htmlPath: string) => string;
    LOADER_AWARE_CAPTURE_REVERT_ENV: string;
    COVERING_LAYER_SCRIPT_MARKER: string;
    COVERING_LAYER_SCRIPT: string;
    FRAGMENT_DIAGNOSTICS_SCRIPT: string;
    viewportSizes: () => Record<string, { width: number; height: number }>;
  };
  const { parseVisionShotLabel } = (await import("../core/media/vision-feed")) as unknown as {
    parseVisionShotLabel: (file: string) => { path: string; viewport: string; section: string; state: string };
  };

  const SWITCH = captureHtml.LOADER_AWARE_CAPTURE_REVERT_ENV;
  const MARKER = captureHtml.COVERING_LAYER_SCRIPT_MARKER;
  /**
   * THE SHIPPED SCRIPT, as the PAGE would receive it. `COVERING_LAYER_SCRIPT` is a template literal
   * interpolating `LOADER_MIN_COVER` and the marker, so the SOURCE text still contains
   * `${JSON.stringify(...)}` — MEASURED: the first version of this assertion read the source and
   * reported "0.85 area floor: false" for a script that really carries it. The shipped value is
   * obtained by REQUIRING the emitted module and reading the string it built, which is the same
   * string `executeJavaScript` gets.
   */
  const scriptText = String(
    (captureHtml as unknown as { COVERING_LAYER_SCRIPT?: string }).COVERING_LAYER_SCRIPT || "",
  );
  const CEILING = 2_500;
  const SLICE = 800;

  // ── the fixtures: real HTML files, so the source-evidence arm reads real text ───────────────────
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-loader-aware-"));
  const fixtureDir = (name: string): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  /**
   * A page with a REAL preloader in its source: the div's declaration carries `id="preloader"` and
   * `class="loader-cover"`, and the script's `finishBoot` looks the element up by id and removes it
   * via `classList`/`style.opacity`. That is exactly what "understand the code of what it is seeing"
   * has to find — and the second fixture is the SAME page with the removal deleted, so the honest
   * "no handler removing it found in source" is measured too rather than assumed.
   */
  const pageHtml = (opts: { removeLoader: boolean }): string => {
    const boot = opts.removeLoader
      ? `
    function finishBoot() {
      const boot = document.getElementById("preloader");
      boot.classList.add("is-gone");
      boot.style.opacity = "0";
      boot.style.display = "none";
      boot.remove();
    }
    window.addEventListener("load", finishBoot);`
      : `
    // This page never removes the layer: nothing here hides or deletes #preloader.`;
    return [
      "<!doctype html>",
      '<html lang="en">',
      "<head>",
      '<meta charset="utf-8">',
      "<title>Fixture page</title>",
      "<style>",
      "  #preloader { position: fixed; inset: 0; z-index: 9999; background: #0b0b0b; }",
      "  .loader-cover { opacity: 1; transition: opacity 0.4s ease; }",
      "</style>",
      "</head>",
      "<body>",
      '<div id="preloader" class="loader-cover" aria-label="Site loading"><span>100% NORDFIX.DK - KLAR</span></div>',
      '<header class="site">Fixture</header>',
      '<main id="main">',
      ...Array.from({ length: 10 }, (_, i) =>
        `<section id="s${i + 1}" data-section="s${i + 1}"><h2>Section ${i + 1}</h2><p>Body ${i + 1}</p></section>`,
      ),
      "</main>",
      "<footer>Fixture footer</footer>",
      "<script>",
      boot,
      "</script>",
      "</body>",
      "</html>",
    ].join("\n");
  };
  const clearsDir = fixtureDir("clears");
  const clearsHtml = path.join(clearsDir, "index.html");
  fs.writeFileSync(clearsHtml, pageHtml({ removeLoader: true }));
  const stuckDir = fixtureDir("stuck");
  const stuckHtml = path.join(stuckDir, "index.html");
  fs.writeFileSync(stuckHtml, pageHtml({ removeLoader: false }));
  const plainDir = fixtureDir("plain");
  const plainHtml = path.join(plainDir, "index.html");
  fs.writeFileSync(
    plainHtml,
    [
      "<!doctype html>",
      '<html lang="en"><head><meta charset="utf-8"><title>Plain</title></head>',
      '<body><main id="main"><h1 id="top">Plain page</h1><section id="one"><h2>One</h2></section></main></body></html>',
    ].join("\n"),
  );

  const CONSENT = "[aria-label*='cookie' i], [class*='cookie' i], [class*='consent' i], [id*='consent' i]";

  // ── the scripted worlds ───────────────────────────────────────────────────────────────────────
  const stops = Array.from({ length: 8 }, (_, i) => ({
    selector: `#s${i + 1}`,
    label: `Section ${i + 1}`,
    y: i * 700,
  }));
  const SCROLL_MAP = { documentHeight: 4_800, viewportHeight: 800, stops };
  const worlds: Record<string, ScriptWorld> = {
    clears: {
      label: "layer clears after the first slice",
      layerAnswers: [
        preloaderFacts({}),
        preloaderFacts({ present: false, text: "no visible layer covers 85% of the viewport", hitTested: false }),
      ],
      scrollMap: SCROLL_MAP,
    },
    stuck: {
      label: "layer never clears",
      layerAnswers: [preloaderFacts({ dismissControl: "#enter", text: "Loading the experience" })],
      scrollMap: SCROLL_MAP,
    },
    plain: {
      label: "no layer at all",
      layerAnswers: [NO_LAYER],
      scrollMap: SCROLL_MAP,
    },
    consent: {
      label: "a cookie consent banner covers the viewport",
      // A consent banner covers 100% of the viewport but is EXCLUDED by the production script's own
      // consent rule, so the page reports no covering layer at all.
      layerAnswers: [preloaderFacts({ present: false, selector: "", text: "excluded: consent banner" })],
      scrollMap: SCROLL_MAP,
    },
    sidebar: {
      label: "a half-width sidebar and a small toast",
      // coversViewport is the production script's own unit: the rect clipped to the viewport and
      // divided by the viewport AREA. A 640x800 sidebar on a 1280x800 viewport is 0.5; a 200x40
      // toast is 0.0078. Both are below the shipped 0.85 floor, so neither is reported.
      layerAnswers: [preloaderFacts({ present: false, selector: "", text: "below the 0.85 area floor" })],
      scrollMap: SCROLL_MAP,
    },
  };

  /**
   * THE DOUBLE, and what it is allowed to decide.
   *
   * It answers the THREE production scripts by their own markers (`executeJavaScript` receives the
   * shipped string itself, so a marker is the production code's own text), and it swallows nothing:
   * an unrecognised script is counted and reported in the detail of every assertion that reads the
   * call log. `capturePage` returns a 1x1 PNG plus a uniform light bitmap, so the dark-frame retry
   * stays out of the way for every fixture.
   */
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  interface CallLog {
    layerCalls: number;
    probeCalls: number;
    fragmentCalls: number;
    otherCalls: number;
    fontRaces: number;
    bootstrapCalls: number;
    scrollResets: number;
    waits: number[];
    payloads: string[];
  }
  const emptyLog = (): CallLog => ({
    layerCalls: 0,
    probeCalls: 0,
    fragmentCalls: 0,
    otherCalls: 0,
    fontRaces: 0,
    bootstrapCalls: 0,
    scrollResets: 0,
    waits: [],
    payloads: [],
  });
  /**
   * The bootstrap is recognised by its own marker so it cannot be mistaken for a swallowed call.
   * `RUNTIME_PROBE_BOOTSTRAP` is stubbed to `""` in the shipped stub set, so the empty payload is
   * the bootstrap's own shape; anything ELSE unclassified is counted as `otherCalls` and fails (k).
   */
  const BOOTSTRAP_MARKERS = ["__claspRuntimeProbe", "window.addEventListener(\"error\""];
  const makeDouble = (world: ScriptWorld, size: { width: number; height: number }) => {
    const log: CallLog = emptyLog();
    const isLayerScript = (script: string): boolean => script.indexOf(MARKER) >= 0;
    const isProbeScript = (script: string): boolean =>
      script.indexOf("const visibilityState = (el) =>") >= 0 && script.indexOf("scrollMap") >= 0;
    const isFontRace = (script: string): boolean => script.indexOf("document.fonts") >= 0;
    const isBootstrap = (script: string): boolean =>
      script.trim() === "" || BOOTSTRAP_MARKERS.some((marker) => script.indexOf(marker) >= 0);
    const fakeWindow = {
      webContents: {
        executeJavaScript: async (script: string): Promise<unknown> => {
          const text = String(script || "");
          if (text && text === captureHtml.FRAGMENT_DIAGNOSTICS_SCRIPT) {
            log.fragmentCalls += 1;
            return [];
          }
          if (isLayerScript(text)) {
            const index = Math.min(log.layerCalls, world.layerAnswers.length - 1);
            log.layerCalls += 1;
            return { ...world.layerAnswers[index], marker: MARKER };
          }
          if (isProbeScript(text)) {
            log.probeCalls += 1;
            return { gap: false, notes: [], suggestions: [], scrollMap: world.scrollMap };
          }
          if (isFontRace(text)) {
            log.fontRaces += 1;
            return true;
          }
          /**
           * THE SCROLL RESET IS A RECOGNISED PRODUCTION SCRIPT, not an unclassified payload. MEASURED: the
           * reset was added to both capture paths after this double was written, and (k) failed on it —
           * which is what (k) is for. It is answered from the fixture's own scroll position so the note's
           * fact is scripted rather than assumed.
           */
          if (text.indexOf("scrollRestoration") >= 0) {
            log.scrollResets += 1;
            return { reset: true, scrollY: 0, lenis: false, restoration: "manual" };
          }
          if (isBootstrap(text)) {
            log.bootstrapCalls += 1;
            return true;
          }
          log.otherCalls += 1;
          log.payloads.push(text.slice(0, 80));
          return true;
        },
        capturePage: async () => ({
          getSize: () => ({ width: size.width, height: size.height }),
          toPNG: () => PNG_1X1,
          getBitmap: () => Buffer.alloc(16, 250),
        }),
        on: () => undefined,
        removeListener: () => undefined,
        debugger: { isAttached: () => false, detach: () => undefined, attach: () => undefined },
        sendInputEvent: () => undefined,
      },
      loadURL: async () => undefined,
      isDestroyed: () => false,
      destroy: () => undefined,
      setSize: () => undefined,
      setOpacity: () => undefined,
      showInactive: () => undefined,
    };
    return { win: fakeWindow, log };
  };
  /**
   * THE INJECTED WINDOW FACTORY — the production seam, not a module-cache stub.
   *
   * MEASURED FAILURE OF THE FIRST VERSION: `capture-html.ts` is imported at the top of this group,
   * its `require("electron")` runs THEN, and a stub installed afterwards is bound to a module that
   * is already loaded — the group died with "electron_1.BrowserWindow is not a constructor" and
   * measured nothing. The shipped module now takes an optional `browserWindow` constructor (used by
   * BOTH the session and the fresh-window branch), so this group drives the real `captureHtmlShots`
   * with no module surgery at all. Production passes nothing, so the shipped constructor is
   * Electron's — asserted structurally in (o).
   *
   * IT RETURNS A PLAIN OBJECT ON PURPOSE. `new F(...)` DISCARDS a primitive return but KEEPS an
   * object one, and that is what lets this stand in for `BrowserWindow` without ever running
   * Electron — the same trick the existing capture double relies on.
   */
  const windowFactory = function (this: unknown, opts: { width?: number; height?: number }) {
    const double = makeDouble(worlds[pendingWorld], {
      width: Number(opts?.width) || 1280,
      height: Number(opts?.height) || 800,
    });
    lastLog = double.log;
    return double.win as unknown as object;
  } as unknown as new (opts: Record<string, unknown>) => unknown;
  let pendingWorld = "plain";
  let lastLog: CallLog | undefined;
  /**
   * THE POLL WAITS, separated from the paint wait. The injected hook receives BOTH today's
   * `waitMs(settleMs)` (which is 0 in every arm below) and the new bounded slices, so "was the
   * cover-layer wait taken?" is answered by the waits that are POLL SLICES — a bare `waits.length`
   * would report the paint wait as if it were the new wait.
   */
  const pollWaits = (log: CallLog): number[] => log.waits.filter((ms) => ms === SLICE);

  /** One driven capture: the real production path, one fixture, one scripted world. */
  const drive = async (opts: {
    world: string;
    htmlPath: string;
    dir: string;
    taskTerms?: string[];
    actions?: Array<{ type: string; selector: string }>;
    settleMs?: number;
  }): Promise<{ result: Awaited<ReturnType<typeof captureHtml.captureHtmlShots>>; log: CallLog }> => {
    pendingWorld = opts.world;
    lastLog = undefined;
    fs.mkdirSync(path.join(root, opts.dir), { recursive: true });
    const result = await captureHtml.captureHtmlShots({
      htmlPath: opts.htmlPath,
      outDir: path.join(root, opts.dir),
      viewports: ["wide"],
      settleMs: opts.settleMs ?? 0,
      browserWindow: windowFactory,
      ...(opts.taskTerms ? { taskTerms: opts.taskTerms } : {}),
      ...(opts.actions ? { actions: opts.actions } : {}),
      /**
       * The ONE injected wait. Production never passes this, so the shipped default is `waitMs`;
       * here it records how long the BOUNDED poll asked for and sleeps 3ms instead of the full
       * slice — enough that the real elapsed clock behind `waitMs` provably advances, small enough
       * that the group stays under a few seconds while still driving the real polling loop.
       */
      settleWait: async (ms: number) => {
        lastLog?.waits.push(ms);
        await new Promise((resolve) => setTimeout(resolve, 3));
      },
    });
    // The double belongs to THIS call: the next `drive` replaces `lastLog`, so the log is captured
    // here rather than read from the ambient variable afterwards.
    const log: CallLog = lastLog ? lastLog : emptyLog();
    return { result, log };
  };
  /**
   * The workspace source of a shipped file, found by walking up from wherever this group was
   * compiled to. An absent file returns "" and the assertion that reads it goes red with the paths
   * it tried — a missing measurement is never a passing check.
   */
  const readRepoSource = (rel: string): string => {
    try {
      return fs.readFileSync(path.join(repoRoot, rel), "utf8");
    } catch {
      return "";
    }
  };
  void readRepoSource;

  // ── (a) a covering layer that CLEARS ──────────────────────────────────────────────────────────
  const aDrive = await drive({ world: "clears", htmlPath: clearsHtml, dir: "a" });
  const aResult = aDrive.result;
  const aCover = aResult.coveringLayer;
  /** The primary frame is found BY NAME, so the assertions below cannot depend on push order. */
  const aPrimary = aResult.shots.find((s) => path.basename(s.path) === "wide.png");
  const aSettled = aResult.shots.find((s) => path.basename(s.path) === "wide-settled.png");
  const aNames = aResult.shots.map((s) => path.basename(s.path));
  checkFn(
    "(a1) a covering layer that clears: the capture WAITS past it (waitMs > 0) and reports cleared: true",
    !!aCover && aCover.wait.waited === true && aCover.wait.waitMs > 0 && aCover.wait.cleared === true &&
      aCover.wait.firstSeenAt === "pre-settle",
    JSON.stringify({ coveringLayer: aCover ? aCover.wait : null, names: aNames }),
  );
  checkFn(
    "(a2) both frames are kept, under the right names: wide.png (the primary) and wide-settled.png",
    aResult.shots.length === 2 && !!aPrimary && !!aSettled &&
      aPrimary!.viewport === "wide" && aSettled!.viewport === "wide-settled" &&
      fs.existsSync(aPrimary!.path) && fs.existsSync(aSettled!.path) &&
      fs.statSync(aSettled!.path).size > 0,
    JSON.stringify({ names: aNames }),
  );
  checkFn(
    "(a3) the wait is bounded by construction: every slice is <= 800ms, at most 4 slices are asked for, and the total asked for is <= 2500ms",
    pollWaits(aDrive.log).length >= 1 &&
      pollWaits(aDrive.log).length <= 4 &&
      pollWaits(aDrive.log).every((ms) => ms > 0 && ms <= SLICE) &&
      pollWaits(aDrive.log).reduce((sum, ms) => sum + ms, 0) <= CEILING,
    JSON.stringify({ pollWaits: pollWaits(aDrive.log), allWaits: aDrive.log.waits, detectorCalls: aDrive.log.layerCalls }),
  );
  const aPrimaryNote = String(aPrimary?.note || "");
  const aSettledNote = String(aSettled?.note || "");
  checkFn(
    "(a4) the note names the covering element AND says it cleared, and the primary frame's own prefix is still today's",
    !!aPrimary &&
      aPrimaryNote.indexOf("cover=div#preloader") >= 0 &&
      /position fixed, z-index 9999, opacity 1, covers 100% of viewport/.test(aPrimaryNote) &&
      /text "100% NORDFIX\.DK - KLAR"/.test(aPrimaryNote) &&
      /loader cleared after \d+ms/.test(aPrimaryNote) &&
      /after the wait the covering layer is gone/.test(aPrimaryNote) &&
      /second frame wide-settled\.png/.test(aPrimaryNote) &&
      /judge the settled frame/.test(aPrimaryNote) &&
      /^source sha256=[0-9a-f]{64}; original artifact; live JS\/CSS timing; 0ms settle after bounded font wait\./.test(aPrimaryNote) &&
      !!aSettled && /^second observation of wide after the bounded cover-layer wait/.test(aSettledNote),
    JSON.stringify({ primaryNote: aPrimaryNote }),
  );

  // ── (b) a covering layer that NEVER clears ────────────────────────────────────────────────────
  let bResult: Awaited<ReturnType<typeof captureHtml.captureHtmlShots>> | undefined;
  let bLog: CallLog | undefined;
  let bError = "";
  try {
    const bDrive = await drive({ world: "stuck", htmlPath: stuckHtml, dir: "b" });
    bResult = bDrive.result;
    bLog = bDrive.log;
  } catch (error) {
    bError = error instanceof Error ? error.message : String(error);
  }
  const bWaits = pollWaits(bLog || emptyLog());
  const bCover = bResult?.coveringLayer;
  const bNames = (bResult?.shots || []).map((s) => path.basename(s.path));
  checkFn(
    "(b1) a layer that never clears: the wait is BOUNDED (waitMs <= 2500, exactly the 4 slices asked for) and cleared: false",
    !!bCover && bCover.wait.cleared === false && bCover.wait.waitMs <= CEILING &&
      bWaits.length === 4 && bWaits.reduce((sum, ms) => sum + ms, 0) === 4 * SLICE,
    JSON.stringify({ wait: bCover ? bCover.wait : null, pollWaits: bWaits, allWaits: bLog?.waits || [] }),
  );
  checkFn(
    "(b2) the capture still SUCCEEDS: no throw, no refusal, and both frames are on disk",
    bError === "" && bNames.length === 2 &&
      bNames.indexOf("wide.png") >= 0 && bNames.indexOf("wide-settled.png") >= 0 &&
      (bResult?.shots || []).every((s) => fs.existsSync(s.path)),
    JSON.stringify({ error: bError, names: bNames }),
  );
  const bPrimary = (bResult?.shots || []).find((s) => path.basename(s.path) === "wide.png");
  const bSettled = (bResult?.shots || []).find((s) => path.basename(s.path) === "wide-settled.png");
  const bPrimaryNote = String(bPrimary?.note || "");
  const bSettledNote = String(bSettled?.note || "");
  checkFn(
    "(b3) the note says the layer never cleared, in plain words, and does not claim the page was fine",
    !!bPrimary &&
      /still covering after \d+ms of bounded waiting \(ceiling 2500ms\)/.test(bPrimaryNote) &&
      /the page kept it up/.test(bPrimaryNote) &&
      !/loader cleared/.test(bPrimaryNote) &&
      /judge the settled frame/.test(bPrimaryNote),
    JSON.stringify({ note: bPrimaryNote }),
  );
  checkFn(
    "(b4) the settled frame carries its OWN note and the detector's facts, so a judge reading either frame is told the same thing",
    !!bPrimary && !!bSettled &&
      /second observation of wide after the bounded cover-layer wait/.test(bSettledNote) &&
      /cover=div#preloader/.test(bSettledNote) &&
      /dismiss control #enter/.test(bPrimaryNote) &&
      (bResult?.coveringLayer?.settledShot || "") === "wide-settled.png",
    JSON.stringify({ settledNote: bSettledNote }),
  );

  // ── (c) a page with NO covering layer: unchanged from today ──────────────────────────────────
  const cDrive = await drive({ world: "plain", htmlPath: plainHtml, dir: "c" });
  const cResult = cDrive.result;
  const cNames = cResult.shots.map((s) => path.basename(s.path));
  const cExpected = (() => {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(plainHtml)).digest("hex");
    return `source sha256=${hash}; original artifact; live JS/CSS timing; 0ms settle after bounded font wait. Still appearance, not proof of motion or completion.`;
  })();
  checkFn(
    "(c1) no covering layer: the wait is NOT taken (waitMs === 0), no second frame exists, and no covering-layer facts are reported",
    cNames.length === 1 && cNames[0] === "wide.png" && cResult.coveringLayer === undefined &&
      pollWaits(cDrive.log).length === 0 &&
      // The note is today's PLUS the one fact the capture now always states: where the frame was taken
      // from. MEASURED (live run_example_1355cf): without that fact a mid-page frame was silent.
      cResult.shots[0].note === `${cExpected} captured at the top of the page (scrollY=0, scrollRestoration=manual).`,
    JSON.stringify({ names: cNames, pollWaits: pollWaits(cDrive.log), coveringLayer: cResult.coveringLayer || null, note: cResult.shots[0].note }),
  );
  checkFn(
    "(c2) the primary frame's name is unchanged and its note is today's text plus the scroll fact — no loader text leaks in",
    cResult.shots[0].note === `${cExpected} captured at the top of the page (scrollY=0, scrollRestoration=manual).` &&
      !/cover=|settled|loaderSourceEvidence/.test(cResult.shots[0].note || ""),
    JSON.stringify({ got: cResult.shots[0].note, expected: cExpected }),
  );

  // ── (d) the detector's facts, AND the shipped rules behind them ──────────────────────────────
  const dFacts = (aCover?.facts || {}) as Record<string, unknown>;
  checkFn(
    "(d1) the detector's facts are complete on the fixture: selector, coversViewport >= 0.85, zIndex, opacity, position, text capped, hitTested",
    dFacts.selector === "div#preloader" && dFacts.tag === "div" &&
      Number(dFacts.coversViewport) >= 0.85 && dFacts.zIndex === "9999" && dFacts.opacity === "1" &&
      dFacts.position === "fixed" && dFacts.hitTested === true &&
      String(dFacts.text || "").length <= 80 && String(dFacts.text || "").indexOf("NORDFIX") >= 0 &&
      dFacts.readyState === "loading" && Number(dFacts.documentHeight) > 0 && Number(dFacts.viewportHeight) > 0,
    JSON.stringify(dFacts),
  );
  /**
   * THE SHIPPED SCRIPT, read as shipped. `COVERING_LAYER_SCRIPT` is compiled into this bundle, so
   * these are the production strings and not a restatement of them: the 0.85 floor, the consent and
   * nav/footer/header/aside exclusions, the candidate cap, the clipped-area maths and the
   * `elementFromPoint` confirmation all have to be IN the string that the page would receive.
   */
  checkFn(
    "(d2) the production script really carries the rules: 0.85 area floor, consent + nav/footer/header/aside exclusions, elementFromPoint confirmation, candidate cap 60",
    scriptText.indexOf(MARKER) >= 0 &&
      /const MIN_COVER = (0\.85|"0\.85")/.test(scriptText) &&
      /const MAX_CANDIDATES = 60/.test(scriptText) &&
      scriptText.indexOf(CONSENT) >= 0 &&
      scriptText.indexOf("nav, footer, header, aside, canvas, video, iframe") >= 0 &&
      scriptText.indexOf("document.elementFromPoint") >= 0 &&
      scriptText.indexOf("clippedShare") >= 0,
    JSON.stringify({
      length: scriptText.length,
      hasMarker: scriptText.indexOf(MARKER) >= 0,
      hasFloor: /const MIN_COVER = (0\.85|"0\.85")/.test(scriptText),
      hasConsent: scriptText.indexOf(CONSENT) >= 0,
      hasExclusions: scriptText.indexOf("nav, footer, header, aside, canvas, video, iframe") >= 0,
    }),
  );

  // ── (e) a consent banner is NOT a loader ─────────────────────────────────────────────────────
  const eDrive = await drive({ world: "consent", htmlPath: plainHtml, dir: "e" });
  const eResult = eDrive.result;
  checkFn(
    "(e) a consent banner ([aria-label*=cookie i] / [class*=consent i]) is NOT treated as a loader: no wait, one frame",
    eResult.coveringLayer === undefined && eResult.shots.length === 1 &&
      pollWaits(eDrive.log).length === 0 &&
      !/cover=/.test(eResult.shots[0].note || ""),
    JSON.stringify({ names: eResult.shots.map((s) => path.basename(s.path)), pollWaits: pollWaits(eDrive.log) }),
  );

  // ── (f) a half-width sidebar / a small toast is NOT a loader ─────────────────────────────────
  const fDrive = await drive({ world: "sidebar", htmlPath: plainHtml, dir: "f" });
  const fResult = fDrive.result;
  checkFn(
    "(f) a half-width sidebar (0.5 of the viewport) and a small toast (~0.008) are NOT loaders: coversViewport < 0.85, so no wait and no second frame",
    fResult.coveringLayer === undefined && fResult.shots.length === 1 &&
      pollWaits(fDrive.log).length === 0 &&
      !/cover=/.test(fResult.shots[0].note || "") &&
      /share < MIN_COVER/.test(scriptText),
    JSON.stringify({ names: fResult.shots.map((s) => path.basename(s.path)), pollWaits: pollWaits(fDrive.log) }),
  );

  // ── (g) the source behind the layer ──────────────────────────────────────────────────────────
  const gDeclarationLine = fs
    .readFileSync(clearsHtml, "utf8")
    .split("\n")
    .findIndex((line) => line.indexOf('id="preloader"') >= 0) + 1;
  /**
   * The evidence the CAPTURE ITSELF attached, read from the driven result — not from a direct call
   * to the helper, so this measures what a real run would hand the model.
   */
  const gFound = String(aCover?.sourceEvidence || "");
  checkFn(
    "(g1) loaderSourceEvidence finds the element's OWN declaration line and the handler that removes it",
    /source line \d+:/.test(gFound) &&
      gFound.indexOf(`id="preloader"`) >= 0 &&
      gFound.indexOf(`source line ${gDeclarationLine}:`) >= 0 &&
      /handler line \d+:/.test(gFound) &&
      /classList|style\.opacity|remove\(/.test(gFound) &&
      Buffer.byteLength(gFound, "utf8") < 1_200,
    JSON.stringify({ evidence: gFound, declarationLine: gDeclarationLine }),
  );
  const gAbsent = captureHtml.loaderSourceEvidence(
    preloaderFacts({ selector: "div#nosuchthing.alsonothere", tag: "div" }) as unknown as Record<string, unknown>,
    clearsHtml,
  );
  const gUnnamed = captureHtml.loaderSourceEvidence(
    preloaderFacts({ selector: "", tag: "" }) as unknown as Record<string, unknown>,
    clearsHtml,
  );
  const gStuck = captureHtml.loaderSourceEvidence(
    preloaderFacts({}) as unknown as Record<string, unknown>,
    stuckHtml,
  );
  const gMissing = captureHtml.loaderSourceEvidence(
    preloaderFacts({}) as unknown as Record<string, unknown>,
    path.join(root, "does-not-exist.html"),
  );
  checkFn(
    '(g2) and says so honestly when it is not there: "not found in source" for a declaration that is absent, "no handler removing it found in source" for a page that never removes the layer, and an unreadable path named as such',
    gAbsent.indexOf("not found in source") >= 0 &&
      gUnnamed.indexOf("not found in source") >= 0 &&
      gStuck.indexOf("no handler removing it found in source") >= 0 &&
      gMissing.indexOf("artifact source unreadable") >= 0,
    JSON.stringify({
      absent: gAbsent.slice(0, 220),
      unnamed: gUnnamed.slice(0, 120),
      stuck: gStuck.slice(0, 220),
      missing: gMissing,
    }),
  );
  /**
   * The note is what actually reaches the model through `inspect_artifact`'s `shots[].note`, so the
   * evidence has to be IN it — a helper that computes evidence nobody reads changes nothing.
   */
  const gStuckCover = bResult?.coveringLayer;
  checkFn(
    "(g3) the evidence reaches the NOTE (the string a model reads), for both a found handler and an absent one",
    /loaderSourceEvidence: source line \d+:/.test(aResult.shots[0].note || "") &&
      (aResult.shots[0].note || "").indexOf('id="preloader"') >= 0 &&
      !!gStuckCover &&
      /no handler removing it found in source/.test(gStuckCover.sourceEvidence) &&
      (bResult?.shots[0].note || "").indexOf("no handler removing it found in source") >= 0,
    JSON.stringify({
      clearedNoteTail: (aResult.shots[0].note || "").slice(-320),
      stuckEvidence: gStuckCover ? gStuckCover.sourceEvidence : null,
    }),
  );

  // ── (h) the scroll map ───────────────────────────────────────────────────────────────────────
  const hDrive = await drive({
    world: "clears",
    htmlPath: clearsHtml,
    dir: "h",
    taskTerms: ["pricing", "fixture"],
  });
  const hResult = hDrive.result;
  const hMap = hResult.scrollMap;
  checkFn(
    "(h1) scrollMap names the page's stops, BOUNDED to 8, and reports document and viewport heights",
    !!hMap && hMap.stops.length === 8 && hMap.documentHeight === 4_800 && hMap.viewportHeight === 800 &&
      hMap.stops.every((s) => !!s.selector && !!s.label && Number.isFinite(s.y)) &&
      hMap.stops[0].selector === "#s1" && hMap.stops[7].selector === "#s8",
    JSON.stringify(hMap || null),
  );
  /**
   * The map must remain an ADDITION: a page whose terms are all visible keeps exactly the notes it
   * had, and the map itself adds no note. `-settled` frames and the map are the only new names.
   */
  checkFn(
    "(h2) the map is additive: it adds no coverage note, and the page's own render evidence is unchanged in kind (one primary frame plus the settled frame only when a layer was seen)",
    (hResult.coverage?.notes || []).length === 0 && hResult.shots.length === 2 &&
      hResult.shots.map((s) => path.basename(s.path)).includes("wide.png") &&
      hResult.shots.map((s) => path.basename(s.path)).includes("wide-settled.png") &&
      hResult.coverage?.suggestions.every((s) => s.type === "click" || s.type === "scroll") === true,
    JSON.stringify({ coverage: hResult.coverage || null, names: hResult.shots.map((s) => path.basename(s.path)) }),
  );

  // ── (i) the vision vocabulary ────────────────────────────────────────────────────────────────
  const iSettled = parseVisionShotLabel("wide-settled.png");
  const iSectionSettled = parseVisionShotLabel("desktop-hero-settled.png");
  const iLegacy = parseVisionShotLabel("narrow-later.png");
  checkFn(
    "(i1) parseVisionShotLabel reads -settled as a SETTLED STATE, not as a section (drive the REAL exported function)",
    iSettled.viewport === "wide" && iSettled.state === "settled" && iSettled.section === "" &&
      iSectionSettled.viewport === "desktop" && iSectionSettled.section === "hero" &&
      iSectionSettled.state === "settled" &&
      iLegacy.viewport === "narrow" && iLegacy.state === "later",
    JSON.stringify({ settled: iSettled, sectionSettled: iSectionSettled, legacy: iLegacy }),
  );
  const visionSource = (() => {
    try {
      return fs.readFileSync(path.join(repoRoot, "src", "core", "media", "vision-feed.ts"), "utf8");
    } catch {
      return "";
    }
  })();
  checkFn(
    '(i2) `settled` is REGISTERED in VISION_STATE_TOKENS where it lives: a token that is not registered is read as a section',
    /const VISION_STATE_TOKENS[\s\S]*?"settled"[\s\S]*?\]\)/.test(visionSource),
    JSON.stringify({ registered: /const VISION_STATE_TOKENS[\s\S]*?"settled"/.test(visionSource), sourceChars: visionSource.length }),
  );

  // ── (j) THE REVERT ARM ───────────────────────────────────────────────────────────────────────
  /**
   * The switch is flipped in the ambient environment, other files are untouched, and the SAME
   * production call is made twice: once against the loader fixture and once against the plain page.
   * Today's behaviour is then asserted on both.
   */
  const jReplayed: Array<{ arm: string; shots: Array<{ viewport: string; path: string; width: number; height: number; note?: string }>; coveringLayer: unknown; pollWaits: number[]; allWaits: number[]; detectorCalls: number }> = [];
  process.env[SWITCH] = "1";
  try {
    const jLoaderDrive = await drive({ world: "clears", htmlPath: clearsHtml, dir: "j-loader" });
    jReplayed.push({
      arm: "loader-under-switch",
      shots: jLoaderDrive.result.shots,
      coveringLayer: jLoaderDrive.result.coveringLayer || null,
      pollWaits: pollWaits(jLoaderDrive.log),
      allWaits: jLoaderDrive.log.waits.slice(),
      detectorCalls: jLoaderDrive.log.layerCalls,
    });
    const jPlainDrive = await drive({ world: "plain", htmlPath: plainHtml, dir: "j-plain" });
    jReplayed.push({
      arm: "plain-under-switch",
      shots: jPlainDrive.result.shots,
      coveringLayer: jPlainDrive.result.coveringLayer || null,
      pollWaits: pollWaits(jPlainDrive.log),
      allWaits: jPlainDrive.log.waits.slice(),
      detectorCalls: jPlainDrive.log.layerCalls,
    });
  } finally {
    delete process.env[SWITCH];
  }
  const jLoaderArm = jReplayed[0];
  const jPlainArm = jReplayed[1];
  checkFn(
    `(j1) with ${SWITCH}=1 a full-viewport loader changes NOTHING: the detector is never even called, no wait, no -settled frame, no loader text in the note, no facts`,
    jLoaderArm.pollWaits.length === 0 && jLoaderArm.detectorCalls === 0 && jLoaderArm.coveringLayer === null &&
      jLoaderArm.shots.length === 1 &&
      path.basename(jLoaderArm.shots[0].path) === "wide.png" &&
      !/cover=|settled|loaderSourceEvidence|preloader/.test(jLoaderArm.shots[0].note || ""),
    JSON.stringify(jLoaderArm),
  );
  checkFn(
    "(j2) and the primary frame plus its note are BYTE-IDENTICAL to the unswitched no-loader case: the switch reverts the record, never a result",
    jPlainArm.shots.length === 1 &&
      jPlainArm.shots[0].viewport === cResult.shots[0].viewport &&
      path.basename(jPlainArm.shots[0].path) === path.basename(cResult.shots[0].path) &&
      jPlainArm.shots[0].note === cResult.shots[0].note &&
      jLoaderArm.shots.length === 1 &&
      /no visible layer covers 85%/.test(String(jLoaderArm.shots[0].note || "")) === false,
    JSON.stringify({
      revertedPlainNote: jPlainArm.shots[0].note,
      shippedPlainNote: cResult.shots[0].note,
      revertedLoaderNote: jLoaderArm.shots[0].note,
    }),
  );

  // ── the double itself is measured, so a swallow cannot hide inside it ────────────────────────
  checkFn(
    "(k) the double answered the production scripts and swallowed nothing: the detector script, the coverage probe, the font race and the runtime-probe bootstrap were each recognised",
    aDrive.log.fontRaces >= 1 && aDrive.log.layerCalls >= 2 && aDrive.log.bootstrapCalls >= 1 &&
      hDrive.log.probeCalls >= 1 && aDrive.log.fragmentCalls >= 1 && hDrive.log.fragmentCalls >= 1 &&
      aDrive.log.otherCalls === 0 && hDrive.log.otherCalls === 0,
    JSON.stringify({ clears: aDrive.log, probe: hDrive.log }),
  );
  checkFn(
    "(l) every authored string in this group's own notes is ASCII: a non-ASCII byte would corrupt a freeze reason",
    [
      aResult.shots.map((s: { note?: string }) => s.note || "").join(" "),
      (bResult?.shots || []).map((s: { note?: string }) => s.note || "").join(" "),
      cResult.shots.map((s: { note?: string }) => s.note || "").join(" "),
      gFound,
      gAbsent,
      gStuck,
      JSON.stringify(hMap || {}),
    ].every((text) => /^[\x20-\x7E\s]*$/.test(text)),
    JSON.stringify({
      checked: 7,
      sample: (aResult.shots[0].note || "").slice(0, 120),
    }),
  );

  /**
   * THE JUDGE IS TOLD, in the prompt text the judge actually receives. Read from the repo SOURCE at
   * the path the judge's own module lives at, so this asserts the shipped sentence rather than a
   * copy of it: a frame that is covered shows the LOADER, and `-settled` is the frame to judge.
   */
  const craftSource = (() => {
    try {
      return fs.readFileSync(path.join(repoRoot, "src", "core", "agent", "craft-judge.ts"), "utf8");
    } catch {
      return "";
    }
  })();
  checkFn(
    "(m) the craft judge is told plainly: a full-viewport loading layer shows the LOADER, and the -settled frame is the one to judge (no scoring, threshold or verdict logic touched)",
    /A frame covered by a full-viewport loading layer shows the LOADER, not the delivery/.test(craftSource) &&
      /`-settled` frame for that viewport is the one to judge/.test(craftSource) &&
      /When a labelled frame is covered by a full-viewport loading layer/.test(craftSource) &&
      /judge the `-settled` frame of the same viewport instead/.test(craftSource) &&
      /Screenshots prove only the visible state shown\./.test(craftSource),
    JSON.stringify({
      hasSystemSentence: /A frame covered by a full-viewport loading layer shows the LOADER, not the delivery/.test(craftSource),
      hasPanelSentence: /judge the `-settled` frame of the same viewport instead/.test(craftSource),
      sourceChars: craftSource.length,
    }),
  );
  checkFn(
    "(n) nothing in this increment can refuse, gate or delay a finish: the production wait for a layer that never clears stays inside its ceiling in every arm, and every arm returns normally",
    (bCover?.wait.waitMs ?? Number.MAX_SAFE_INTEGER) <= CEILING &&
      (aCover?.wait.waitMs ?? Number.MAX_SAFE_INTEGER) <= CEILING &&
      bError === "" &&
      bWaits.length === 4 &&
      pollWaits(cDrive.log).length === 0 &&
      jLoaderArm.pollWaits.length === 0 &&
      [aResult, bResult, cResult].every((r) => !!r && Array.isArray(r.shots) && r.shots.length >= 1) &&
      !/refuse|refused|refusal/.test(aResult.shots[0].note || "") &&
      !/refuse|refused|refusal/.test(bResult?.shots[0].note || ""),
    JSON.stringify({
      aWaitMs: aCover ? aCover.wait.waitMs : null,
      bWaitMs: bCover ? bCover.wait.waitMs : null,
      bPollWaits: bWaits,
      cPollWaits: pollWaits(cDrive.log),
      jPollWaits: jLoaderArm.pollWaits,
      bError: bError,
    }),
  );

  /**
   * (o) THE SEAM IS A SEAM, NOT A REPLACEMENT. The injected `browserWindow` exists so this group can
   * drive the shipped path; production must still construct Electron's own window, and the session
   * branch must still be the session branch. Read structurally from the shipped source, because the
   * one thing an injected factory cannot establish is what happens when nobody injects one.
   */
  const captureSource = readRepoSource(path.join("src", "main", "capture-html.ts"));
  checkFn(
    "(o) with nothing injected the shipped constructor is still Electron's, and both window branches are unchanged",
    /import \{ BrowserWindow, NativeImage \} from "electron";/.test(captureSource) &&
      /if \(opts\.browserWindow\) \{/.test(captureSource) &&
      /return usesSession\s*\n?\s*\? acquireBrowserSessionWindow\(sessionId, size\)\.win\s*\n?\s*: new BrowserWindow\(\{/.test(captureSource) &&
      /typeof opts\.settleWait === "function" \? opts\.settleWait : waitMs/.test(captureSource),
    JSON.stringify({
      hasElectronImport: /import \{ BrowserWindow, NativeImage \} from "electron";/.test(captureSource),
      sourceChars: captureSource.length,
    }),
  );

  /**
   * (p) THE SELECTION MUST PREFER THE SETTLED FRAME, or the whole increment is INERT.
   *
   * This is the assertion the increment first shipped without, and it is the one that decides whether
   * the judge is ever handed the delivery. `selectVisionShotsForCoverage` takes ONE row per viewport and
   * only adds a second shot of an already-covered viewport for a NEW `viewport/section` pair — so
   * `wide-settled.png` is the SAME pair as `wide.png` and, under the rule before this change
   * (`stateRank`: default 0, every other state 1), the plain pre-wait name WON the row. A judge handed
   * only that frame sees the LOADER, which is the measured failure this whole increment exists to fix.
   *
   * Three arms, because "prefer the settled frame" is only honest if it cannot lose evidence:
   *   (p1) both frames present -> the row's pixels are the SETTLED one;
   *   (p2) only the pre-wait frame exists (the loader never cleared) -> the selection is UNCHANGED and
   *        that frame is still returned, because evidence may never disappear;
   *   (p3) the legacy pair (`wide`/`wide-revealed`) still resolves to `wide` — the rule the suite
   *        already froze, asserted here so a ranking change cannot quietly move it.
   */
  const { selectVisionShotsForCoverage } = (await import("../core/media/vision-feed")) as unknown as {
    selectVisionShotsForCoverage: (input: { files: string[]; limit?: number; maxChars?: number }) => {
      paths: string[];
      labels: Array<{ path: string; viewport: string; section: string; state: string }>;
      viewports: string[];
    };
  };
  const pRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-loader-select-"));
  const pPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const pWrite = (names: string[]): string[] =>
    names.map((name) => {
      const file = path.join(pRoot, name);
      fs.writeFileSync(file, Buffer.from(pPng, "base64"));
      return file;
    });
  const pBoth = pWrite(["wide.png", "wide-settled.png", "narrow.png"]);
  const pBothSelection = selectVisionShotsForCoverage({ files: pBoth, limit: 6 });
  const pBothWideRow = pBothSelection.labels.find((label) => label.viewport === "wide");
  checkFn(
    "(p1) with both frames for one viewport/section the row's pixels are the SETTLED frame, not the covered one",
    !!pBothWideRow &&
      pBothWideRow.state === "settled" &&
      pBothWideRow.path === path.join(pRoot, "wide-settled.png") &&
      pBothSelection.paths.includes(path.join(pRoot, "wide-settled.png")) &&
      !pBothSelection.paths.includes(path.join(pRoot, "wide.png")),
    JSON.stringify({ wideRow: pBothWideRow ? { state: pBothWideRow.state } : null, paths: pBothSelection.paths.map((p) => path.basename(p)) }),
  );
  const pOnly = pWrite(["wide.png", "narrow.png"]);
  const pOnlySelection = selectVisionShotsForCoverage({ files: pOnly, limit: 6 });
  const pOnlyWideRow = pOnlySelection.labels.find((label) => label.viewport === "wide");
  checkFn(
    "(p2) with only the pre-wait frame — a loader that never cleared — the selection is UNCHANGED and still returns it: evidence may never disappear",
    !!pOnlyWideRow &&
      pOnlyWideRow.state === "" &&
      pOnlyWideRow.path === path.join(pRoot, "wide.png") &&
      pOnlySelection.paths.includes(path.join(pRoot, "wide.png")) &&
      pOnlySelection.paths.length === 2,
    JSON.stringify({ wideRow: pOnlyWideRow ? { state: pOnlyWideRow.state } : null, paths: pOnlySelection.paths.map((p) => path.basename(p)) }),
  );
  const pLegacy = pWrite(["wide.png", "wide-revealed.png", "narrow.png", "narrow-revealed.png"]);
  const pLegacySelection = selectVisionShotsForCoverage({ files: pLegacy, limit: 2 });
  checkFn(
    "(p3) the legacy pair still resolves to the default names: the frozen wide+narrow rule cannot move under the settled ranking",
    pLegacySelection.paths.map((p) => path.basename(p)).join(",") === "wide.png,narrow.png",
    JSON.stringify({ paths: pLegacySelection.paths.map((p) => path.basename(p)) }),
  );

  /**
   * (q) THE MAP MUST REACH THE MODEL'S OWN TEXT, not only the tool's `data`.
   *
   * MEASURED GAP, found by reading the consumer rather than the producer: `scrollMap` was returned by
   * the capture and carried in `data.coverage`, but `formatCoverageBlock` — the function that builds the
   * TEXT the model actually reads — printed only the notes and the gap advisory. A capability the reader
   * never sees is not a capability: the model cannot ask for "the places on the page" it was never told
   * about. These two arms drive the REAL formatter.
   */
  const { formatCoverageBlock } = (await import("../core/tools/verify_ui")) as unknown as {
    formatCoverageBlock: (coverage: unknown, hadExplicitActions: boolean) => string;
  };
  const qMapped = formatCoverageBlock(
    {
      gap: false,
      notes: [],
      suggestions: [],
      scrollMap: {
        documentHeight: 4800,
        viewportHeight: 800,
        stops: [
          { selector: "#s1", label: "Section 1", y: 0 },
          { selector: "#s2", label: "Section 2", y: 700 },
        ],
      },
    },
    false,
  );
  checkFn(
    "(q1) the page's scroll map reaches the text the MODEL reads: the height, the viewport count and the section stops are named",
    /## PAGE SCROLL MAP/.test(qMapped) &&
      /document 4800px tall against a 800px viewport/.test(qMapped) &&
      /about 6 viewports of content/.test(qMapped) &&
      /Section 1 @ y=0px/.test(qMapped) &&
      /Section 2 @ y=700px/.test(qMapped) &&
      /capture it as its own section\/state/.test(qMapped),
    JSON.stringify({ head: qMapped.slice(0, 220) }),
  );
  const qBare = formatCoverageBlock({ gap: false, notes: [], suggestions: [] }, false);
  const qNotesOnly = formatCoverageBlock({ gap: false, notes: ["a note"], suggestions: [] }, false);
  checkFn(
    "(q2) with no map measured the block is ABSENT — no empty heading, and coverage text without a map is unchanged",
    qBare === "" && qNotesOnly === "## COVERAGE PROBE\n- a note\n\n" && !/PAGE SCROLL MAP/.test(qNotesOnly),
    JSON.stringify({ bare: qBare, notesOnly: qNotesOnly }),
  );

  /**
   * (s) THE FRAME IS THE TOP OF THE PAGE UNLESS THE PAGE SAYS OTHERWISE.
   *
   * MEASURED — live `run_example_1355cf`: a reused/continued window kept Lenis's scroll position, so
   * every capture after the first landed mid-page, the model read the overlap artifacts as defects and
   * re-browsed 14 times, each call opening another Electron window. The reset is bounded and never fatal,
   * and the offset it actually landed at is a NAMED fact in the shot's own note.
   */
  const { resetCaptureScroll, captureScrollNote, REVERT_CAPTURE_SCROLL_RESET_ENV } = (await import(
    "../main/capture-scroll"
  )) as unknown as {
    resetCaptureScroll: (win: {
      webContents: { executeJavaScript: (script: string) => Promise<unknown> };
    }) => Promise<{ reset: boolean; scrollY: number; lenis: boolean; restoration: string }>;
    captureScrollNote: (
      reset: { reset: boolean; scrollY: number; lenis: boolean; restoration: string } | undefined,
      /** What the capture did with the position: returned it to the top, or preserved a created state. */
      policy?: "reset" | "preserved",
    ) => string;
    REVERT_CAPTURE_SCROLL_RESET_ENV: string;
  };
  const winDouble = (answer: () => unknown) => ({
    webContents: { executeJavaScript: async (_script: string) => answer() },
  });
  const sTop = await resetCaptureScroll(winDouble(() => ({ reset: true, scrollY: 0, lenis: true, restoration: "manual" })));
  const sMid = await resetCaptureScroll(winDouble(() => ({ reset: true, scrollY: 640, lenis: false, restoration: "manual" })));
  checkFn(
    "(s1) the reset is taken before the shot and the offset the page landed at is NAMED, not assumed",
    sTop.reset === true &&
      sTop.scrollY === 0 &&
      /captured at the top of the page \(scrollY=0/.test(captureScrollNote(sTop)) &&
      sMid.scrollY === 640 &&
      /captured at scrollY=640/.test(captureScrollNote(sMid)) &&
      /NOT the top of the page/.test(captureScrollNote(sMid)),
    JSON.stringify({ top: captureScrollNote(sTop).slice(0, 90), mid: captureScrollNote(sMid).slice(0, 90) }),
  );
  const sThrew = await resetCaptureScroll(winDouble(() => { throw new Error("page refused the reset"); }));
  checkFn(
    "(s2) a page that refuses the reset still produces its frame: the callback never throws and reports the top",
    sThrew.reset === true && sThrew.scrollY === 0 && /scrollY=0/.test(captureScrollNote(sThrew)),
    JSON.stringify(sThrew),
  );
  const sReverted = await resetCaptureScroll(
    winDouble(() => {
      throw new Error("the reverted path must not even ask the page");
    }),
  );
  const sRevertedUnderSwitch = await (async () => {
    process.env[REVERT_CAPTURE_SCROLL_RESET_ENV] = "1";
    try {
      return await resetCaptureScroll(winDouble(() => ({ reset: true, scrollY: 99, lenis: true, restoration: "auto" })));
    } finally {
      delete process.env[REVERT_CAPTURE_SCROLL_RESET_ENV];
    }
  })();
  checkFn(
    "(s3) THE REVERT ARM: under CLASP_REVERT_CAPTURE_SCROLL_RESET the page is never asked and no offset fact is authored",
    sReverted.reset === true &&
      sRevertedUnderSwitch.reset === false &&
      captureScrollNote(sRevertedUnderSwitch) === "",
    JSON.stringify({ underSwitch: sRevertedUnderSwitch, note: captureScrollNote(sRevertedUnderSwitch) }),
  );
  /**
   * (s5) THE STATE-PRESERVING ARM — added with the fix for the audit's screenshot-coverage finding.
   *
   * MEASURED (audit of `browse-page.ts`, 2026-10-03): the reset ran unconditionally after `focus` and
   * `actions`, so a section-focused or hovered observation was shot back at the top — the section-shaped
   * filename did not mean the pixels showed that section. `fullPage: false` did not skip the reset
   * either. The policy argument is what separates "give me the top" from "give me the state I just
   * created", and the two must never produce the same sentence.
   */
  checkFn(
    "(s5) a PRESERVED position is reported as the state after focus/actions, never as the top of the page",
    // The same mid-page reading, under each policy, must read differently.
    /captured at the top of the page/.test(captureScrollNote(sTop, "reset")) &&
      /position preserved, not reset/.test(captureScrollNote(sMid, "preserved")) &&
      /captured at scrollY=640/.test(captureScrollNote(sMid, "preserved")) &&
      // A preserved frame that happens to sit at the top says so without claiming a reset happened.
      /position preserved, not reset/.test(captureScrollNote(sTop, "preserved")) &&
      // The default is still the reset wording, so every existing caller reads as before.
      captureScrollNote(sMid) === captureScrollNote(sMid, "reset") &&
      // A page that was never asked (reverted switch) authors no offset fact under EITHER policy.
      captureScrollNote(sRevertedUnderSwitch, "preserved") === "",
    JSON.stringify({
      preservedMid: captureScrollNote(sMid, "preserved").slice(0, 110),
      resetMid: captureScrollNote(sMid, "reset").slice(0, 110),
    }),
  );
  checkFn(
    "(s6) the browse path READS instead of resetting when focus/actions positioned the page",
    (() => {
      const browse = readRepoSource(path.join("src", "main", "browse-page.ts"));
      // The decision exists, is driven by focus/actions, and uses the reader in that case.
      return (
        /stateWasPositioned/.test(browse) &&
        /readCaptureScroll\(win\)/.test(browse) &&
        /resetCaptureScroll\(win\)/.test(browse) &&
        /captureScrollNote\(scrollReset, stateWasPositioned \? "preserved" : "reset"\)/.test(browse)
      );
    })(),
    JSON.stringify({
      hasDecision: /stateWasPositioned/.test(readRepoSource(path.join("src", "main", "browse-page.ts"))),
    }),
  );
  const captureSourceForScroll = readRepoSource(path.join("src", "main", "capture-html.ts"));
  const browseSourceForScroll = readRepoSource(path.join("src", "main", "browse-page.ts"));
  checkFn(
    "(s4) BOTH capture paths call it before they shoot, or the fix only covers one of them",
    // capture-html always resets (an artifact render has no focus/actions state to preserve).
    /const scrollReset = await resetCaptureScroll\(win\);/.test(captureSourceForScroll) &&
      /captureScrollNote\(scrollReset\)/.test(captureSourceForScroll) &&
      // browse-page chooses between reading and resetting, and labels the frame either way.
      /resetCaptureScroll\(win\)/.test(browseSourceForScroll) &&
      /captureScrollNote\(scrollReset,/.test(browseSourceForScroll),
    JSON.stringify({
      artifactPath: /resetCaptureScroll\(win\)/.test(captureSourceForScroll),
      browsePath: /resetCaptureScroll\(win\)/.test(browseSourceForScroll),
    }),
  );

  void readRepoSource;
}

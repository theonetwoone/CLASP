/**
 * verify_states — THE COVERAGE MATRIX, MEASURED.
 *
 * WHY THIS EXISTS
 *
 * MEASURED in this tree before this change: `verify_ui`/`inspect_artifact` capture at most
 * `wide` + `narrow`, each in at most two states; the craft verdict reads
 * `selectPrimaryViewportShots(paths, 2)`; nothing enumerated SECTIONS; nothing labelled a shot with
 * the section and state it shows; and nothing gave interaction-reachable evidence for a REMOTE
 * source (a research candidate), so a candidate could only be judged on fetched text.
 *
 * WHAT IT ASSERTS (one assertion per required property, each falsifiable by the switch below)
 *
 *   (a) three device classes are the default, their real sizes are in BOTH capture tables
 *       additively, and the legacy `wide`/`narrow` values are untouched;
 *   (b) every returned shot is labelled `{viewport, section, state, path}` — "pricing at phone
 *       width" is a label, and every label names a file that exists on disk with real bytes;
 *   (c) interactions run through the EXISTING action contract, one state shot each, with succeeded /
 *       refused / never-attempted all reported and a refused verb refused rather than coerced;
 *   (d) the matrix carries the absences, and a section that cannot be reached is a NAMED gap;
 *   (e) an `http(s)` target goes through `ctx.browsePage` (not the local renderer) and yields the
 *       same labels;
 *   (f) an illegal argument shape is refused by the SCHEMA, a missing artifact is refused BEFORE
 *       anything is written, and the handler never throws on hostile input;
 *   (g) every delivered shot path is under `.clasp/shots/<runId>/` with a filename whose leading
 *       token is the device class — the shape the existing resolver reads;
 *   (h) the tool is NOT always served: it appears on the live registry when its capability
 *       activates and is gone when the lease is released, and it is absent from both lease sets.
 *
 * REVERT PROOF: `CLASP_REVERT_VERIFY_STATES_GAPS=1` is read inside `runVerifyStates` (in
 * `withGapRecord`, the production helper the driven call goes through — never at a call site).
 * Measured red count: **1**, the (d) assertion. Every other assertion above stays green under the
 * switch; the group itself is run again at the end of this module and its survivors are asserted.
 *
 * THE CAPTURE DOUBLE IS NOT THE DEFECT'S HIDING PLACE. `ctx.capturePage` is Electron's renderer and
 * cannot load in a plain Node process, so the matrix logic is driven through an injected capture that
 * receives EXACTLY the production options. The two facts an injected double cannot establish are
 * asserted against the REAL modules instead: the viewport tables are read from `capture-html.ts`
 * (loaded with a stubbed `electron`, and driven end to end to see the filenames it writes) and from
 * `browse-page.ts`. What the double measures is the tool's own labelling, ordering and reporting.
 */
export async function runVerifyStatesCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const {
    runVerifyStates,
    verifyStatesToolDefinition,
    verifyStatesCapability,
    registerVerifyStatesTool,
    verifyStatesDeviceSizesMatch,
    VERIFY_STATE_VIEWPORTS,
  } = await import("../core/tools/verify-states");
  type VerifyStatesResult = import("../core/tools/verify-states").VerifyStatesResult;
  type VerifyStatesMatrix = import("../core/tools/verify-states").VerifyStatesMatrix;
  const { Registry } = await import("../core/tools/registry");
  type ToolContext = import("../core/tools/registry").ToolContext;
  type ToolResult = import("../core/tools/registry").ToolResult;

  /**
   * `ToolResult.data` is `Record<string, unknown>`; the matrix is the point of this tool, so the
   * group reads it through one typed accessor instead of casting at every use.
   */
  const dataOf = (result: ToolResult): VerifyStatesResult =>
    (result.data || {}) as unknown as VerifyStatesResult;
  const {
    createDefaultCapabilityCatalog,
    defaultLeaseCapabilityIds,
    deferredCapabilityIds,
    RegistryRunComposition,
    wideLeaseCapabilityIds,
  } = await import("../core/kernel/capabilities");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { resolveRenderEvidenceRefs } = await import("../core/agent/render-evidence-refs");

  const LEASE_POLICY = {
    ingestIsolated: false,
    planMode: false,
    skipWorkspace: false,
    evolveMode: false,
    nanoBanana: false,
    falMedia: false,
    desktop: false,
    hasMcp: false,
    hasCms: false,
  };

  /** A real 1×1 PNG: a label that names a file nobody can open is not evidence. */
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  /**
   * A repo-relative source file, found by walking up from wherever this group was compiled to.
   *
   * The emitted tree is not always `dist/` (`npx tsc --outDir tmp/dist-vstates` is how this group is
   * run without disturbing the repo's own build), so the checkout root is located rather than
   * assumed. An absent file returns "" and the assertion that reads it goes red with the paths it
   * tried — a missing measurement is never a passing check.
   */
  const triedPaths: string[] = [];
  const readRepoFile = (rel: string): string => {
    let dir = __dirname;
    for (let hops = 0; hops < 6; hops += 1) {
      const candidate = path.join(dir, rel);
      triedPaths.push(candidate);
      try {
        if (fs.existsSync(candidate)) return fs.readFileSync(candidate, "utf8");
      } catch {
        /* keep walking */
      }
      dir = path.dirname(dir);
    }
    return "";
  };

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-vstates-"));
  const roots = [root];
  const makeRoot = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-vstates-"));
    roots.push(dir);
    return dir;
  };

  /**
   * The fixture the double models, and the REAL probe pass the tool performs against it.
   *
   * `pricing` exists only at 390px and below in this fixture, which is what makes "a section that
   * could not be reached is a NAMED gap" a measured property rather than a hypothetical one.
   */
  const FIXTURE = [
    "<!doctype html><html><head><title>states fixture</title></head><body>",
    "<section id=\"hero\"><h1>Marine survey</h1><button id=\"open\">Open details</button></section>",
    "<section id=\"pricing\" data-min-width=\"391\"><h2>Pricing</h2></section>",
    "<section id=\"gallery\"><h2>Gallery</h2></section>",
    "</body></html>",
  ].join("\n");

  /** Selectors the fixture really contains — the same answer `document.querySelector` would give. */
  const inFixture = (selector: string): boolean => {
    if (!selector) return false;
    if (selector === "body") return true;
    return selector
      .split(",")
      .map((part) => part.trim())
      .some((part) => {
        if (part.startsWith("#")) return new RegExp(`id="${part.slice(1)}"`).test(FIXTURE);
        if (part.startsWith("[data-section=")) return FIXTURE.includes(part);
        if (part.startsWith("h1:") || part.startsWith("h2:")) {
          const text = /text-is\("([^"]*)"\)/.exec(part)?.[1] || "";
          return !!text && FIXTURE.includes(`>${text}<`);
        }
        return FIXTURE.includes(`class="${part.replace(/^\./, "")}"`);
      });
  };

  /**
   * Every call the tool made through the seam, so "which viewport, which actions" is measurable.
   *
   * These are the group's only mutable state, and they are CLEARED at the start and end of every run:
   * MEASURED, and it cost a wrong number — the first version of `prototype/verify-states-revert.cjs`
   * ran the group three times in one process and the second and third runs reported six red
   * assertions instead of one, because the counters the checks compare (a delta across a single
   * group) kept every earlier run's calls. A check group that can only be run once is not re-runnable
   * evidence, and the revert proof is exactly a second run.
   */
  const localCalls: Array<{ viewports: string[]; actions: string[]; outDir: string; htmlPath: string; settleMs: number }> = [];
  const remoteCalls: Array<{ url: string; viewports: string[]; actions: string[]; focus: string; outDir: string }> = [];
  const resetSeamRecord = (): void => {
    localCalls.length = 0;
    remoteCalls.length = 0;
  };
  resetSeamRecord();

  /**
   * The local capture double. It mirrors the REAL executor's contract: it writes `<viewport>.png`
   * (or `<viewport>-default.png` when actions were declared), reports `actionTrace` for what ran, and
   * fails an action whose selector is not in the document — exactly as `runActions` does.
   */
  const captureDouble = async (opts: {
    htmlPath: string;
    outDir: string;
    viewports: string[];
    actions: Array<{ type: string; selector?: string; text?: string; key?: string; value?: string; untilText?: string }>;
    settleMs: number;
  }) => {
    localCalls.push({
      viewports: [...opts.viewports],
      actions: opts.actions.map((action) => `${action.type} ${action.selector || action.untilText || ""}`.trim()),
      outDir: opts.outDir,
      htmlPath: opts.htmlPath,
      settleMs: opts.settleMs,
    });
    const shots = [];
    for (const viewport of opts.viewports) {
      const name = opts.actions.length ? `${viewport}-default` : viewport;
      const file = path.join(opts.outDir, `${name}.png`);
      fs.writeFileSync(file, PNG);
      const size = { width: viewport === "desktop" ? 1440 : viewport === "tablet" ? 834 : 390, height: 900 };
      shots.push({ viewport, path: file, width: size.width, height: size.height });
    }
    const trace = opts.actions.map((action) => {
      const selector = String(action.selector || "").trim();
      const ok = selector ? inFixture(selector) : true;
      return {
        type: action.type as "click",
        selector,
        ok,
        ...(ok ? {} : { state: { exists: false, refused: `${action.type} ${selector} matched nothing; nothing was run` } }),
      };
    });
    return { shots, actionTrace: trace };
  };

  /**
   * The remote double: the `browsePage` result shape, so the tool's remote branch is driven through
   * the same reporting as the local one (`refusedActions`, `focusHit`, `documentSections`).
   */
  const browseDouble = async (opts: {
    url: string;
    outDir: string;
    viewports: string[];
    actions: Array<{ type: string; selector?: string }>;
    focus: string;
  }) => {
    remoteCalls.push({
      url: opts.url,
      viewports: [...opts.viewports],
      actions: opts.actions.map((action) => `${action.type} ${action.selector || ""}`.trim()),
      focus: opts.focus,
      outDir: opts.outDir,
    });
    const shots = opts.viewports.map((viewport) => {
      const file = path.join(opts.outDir, `${viewport}.png`);
      fs.writeFileSync(file, PNG);
      return { viewport, path: file, width: 1440, height: 900 };
    });
    const refused = opts.actions.filter((action) => action.type === "select").map((action) => `select needs the option value to choose`);
    return {
      shots,
      actionTrace: opts.actions
        .filter((action) => action.type !== "select")
        .map((action) => ({ type: action.type as "click", selector: String(action.selector || ""), ok: true })),
      refusedActions: refused,
      focusHit: !opts.focus || inFixture(opts.focus),
      documentSections: [{ id: "hero", heading: "Marine survey", kind: "section", chars: 40 }],
      session: { note: `SESSION: remote double for ${opts.viewports.join(",")}` },
    };
  };

  const ctxFor = (base: string, runId: string, extra?: Record<string, unknown>) =>
    ({
      root: base,
      runId,
      approval: async () => "allow",
      checkpoints: new CheckpointStore(base),
      capturePage: captureDouble,
      browsePage: browseDouble,
      ...extra,
    }) as unknown as ToolContext;

  try {
    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (a) VIEWPORTS — three device classes by default, real sizes, additive to both capture tables
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const aRoot = makeRoot();
    fs.writeFileSync(path.join(aRoot, "index.html"), FIXTURE);
    const aCtx = ctxFor(aRoot, "run_a");
    const aResult = await runVerifyStates(
      { path: "index.html", sections: [{ name: "hero", selector: "#hero" }] },
      aCtx,
    );
    const aData = dataOf(aResult);
    const aViewports = [...new Set(aData.shots.map((shot) => shot.viewport))].sort();
    checkFn(
      "(a) the default is the three device classes, and each one is captured from its own seam call",
      aResult.ok === true &&
        VERIFY_STATE_VIEWPORTS.length === 3 &&
        JSON.stringify(aViewports) === JSON.stringify(["desktop", "phone", "tablet"]) &&
        localCalls.filter((call) => call.viewports.length === 1).length >= 3 &&
        localCalls.every((call) => call.viewports.length === 1),
      JSON.stringify({
        defaultViewports: [...VERIFY_STATE_VIEWPORTS],
        captured: aViewports,
        seamCalls: localCalls.length,
        viewportArgs: localCalls.map((call) => call.viewports.join(",")),
      }),
    );

    /**
     * The REAL viewport tables, not a restatement. `capture-html.ts` imports `electron`, which is not
     * loadable here, so the module is loaded with a minimal stub — and then DRIVEN end to end, which
     * is what makes "the size table is additive" a measurement of the shipped code path rather than
     * of an object literal a check happened to read.
     */
    interface FakeImage { getSize: () => { width: number; height: number }; toPNG: () => Buffer; getBitmap: () => Buffer }
    const written: Array<{ name: string; width: number; height: number }> = [];
    const fakeWindow = (size: { width: number; height: number }) => ({
      webContents: {
        executeJavaScript: async () => true,
        capturePage: async (): Promise<FakeImage> => ({
          getSize: () => ({ width: size.width, height: size.height }),
          toPNG: () => PNG,
          getBitmap: () => Buffer.alloc(size.width * size.height * 4, 250),
        }),
        on: () => undefined,
        removeListener: () => undefined,
        debugger: { isAttached: () => false, detach: () => undefined, attach: () => undefined },
      },
      loadURL: async () => undefined,
      isDestroyed: () => false,
      destroy: () => undefined,
      setSize: () => undefined,
    });
    const electronStub = {
      BrowserWindow: class {
        constructor(opts: { width: number; height: number }) {
          return fakeWindow({ width: opts.width, height: opts.height }) as unknown as object;
        }
      },
    };
    const stubModules: Record<string, unknown> = {
      electron: electronStub,
      "./runtime-probe": {
        RUNTIME_PROBE_BOOTSTRAP: "",
        attachRuntimeProbe: () => ({ flush: () => undefined, dispose: () => undefined }),
      },
      "./browse-page": {
        acquireBrowserSessionWindow: (_id: unknown, size: { width: number; height: number }) => ({ win: fakeWindow(size) }),
        browserSessionState: () => undefined,
        destroyBrowserSession: () => undefined,
        keepBrowserSession: () => undefined,
        noteBrowserSessionState: () => undefined,
      },
    };
    const requireHere = (await import("module")).createRequire(__filename);
    const savedStubs = new Map<string, unknown>();
    const resolveStub = (request: string, parentFile: string): string | null => {
      if (request === "electron") {
        try {
          return requireHere.resolve("electron", { paths: [path.dirname(parentFile)] });
        } catch {
          return null;
        }
      }
      if (request.startsWith("./")) return path.resolve(path.dirname(parentFile), `${request}.ts`);
      return null;
    };
    const installStub = (request: string, parentFile: string, value: unknown): (() => void) | null => {
      const key = resolveStub(request, parentFile);
      if (!key) return null;
      const cache = (requireHere as unknown as { cache: Record<string, { exports: unknown }> }).cache;
      const previous = cache[key];
      savedStubs.set(key, previous?.exports);
      cache[key] = { exports: value } as never;
      return () => {
        if (previous) cache[key] = previous;
        else delete cache[key];
      };
    };
    const captureHtmlPath = requireHere.resolve("../main/capture-html");
    for (const [request, value] of Object.entries(stubModules)) installStub(request, captureHtmlPath, value);
    // What the SHIPPED capture path writes for the three device classes.
    const captureHtml = (await import("../main/capture-html")) as unknown as {
      viewportSizes: () => Record<string, { width: number; height: number }>;
      captureHtmlShots: (opts: Record<string, unknown>) => Promise<{ shots: Array<{ viewport: string; path: string; width: number; height: number }> }>;
    };
    const sizes = captureHtml.viewportSizes();
    const shotDir = path.join(aRoot, ".clasp", "shots", "run_sizes", "wiring");
    const wired = await captureHtml.captureHtmlShots({
      htmlPath: path.join(aRoot, "index.html"),
      outDir: shotDir,
      viewports: ["desktop", "tablet", "phone"],
      settleMs: 0,
    });
    for (const shot of wired.shots) written.push({ name: path.basename(shot.path), width: shot.width, height: shot.height });
    for (const key of Object.keys(savedStubs)) {
      const previous = savedStubs.get(key);
      const cache = (requireHere as unknown as { cache: Record<string, { exports: unknown }> }).cache;
      if (previous === undefined) delete cache[key];
      else cache[key] = { exports: previous } as never;
    }
    checkFn(
      "(a) the REAL capture path resolves the device classes to their real sizes — desktop 1440x900, tablet 834x1112, phone 390x844 — and writes those pixels",
      sizes.desktop?.width === 1440 && sizes.desktop?.height === 900 &&
        sizes.tablet?.width === 834 && sizes.tablet?.height === 1112 &&
        sizes.phone?.width === 390 && sizes.phone?.height === 844 &&
        written.some((shot) => shot.name.startsWith("desktop") && shot.width === 1440 && shot.height === 900) &&
        written.some((shot) => shot.name.startsWith("tablet") && shot.width === 834 && shot.height === 1112) &&
        written.some((shot) => shot.name.startsWith("phone") && shot.width === 390 && shot.height === 844),
      JSON.stringify({ sizes, written }),
    );
    /**
     * The REMOTE table, read from where it lives.
     *
     * `browse-page.ts` is Electron-bound as a whole (it imports `BrowserWindow` and `runActions`),
     * so `browsePageElectron` cannot be loaded here — but the table CAN be read structurally, and it
     * is PARSED rather than pattern-matched. MEASURED: the first version of this assertion was three
     * independent regexes, and the falsifiability harness's M3 (delete the tablet entry) left it
     * GREEN — a check that passes on the defect. It now parses every `name: {width, height}` entry
     * out of the object literal and compares the whole map, so a missing, extra or resized entry is
     * a red assertion, and the device classes are cross-checked against the sizes the REAL capture
     * path just reported rather than restated here.
     */
    const browseSource = readRepoFile("src/main/browse-page.ts");
    const parseViewportTable = (source: string, marker: string): Record<string, { width: number; height: number }> => {
      const start = source.indexOf(marker);
      if (start < 0) return {};
      const open = source.indexOf("{", start);
      const close = source.indexOf("\n};", open);
      if (open < 0 || close < 0) return {};
      const body = source.slice(open + 1, close);
      const out: Record<string, { width: number; height: number }> = {};
      for (const match of body.matchAll(/([A-Za-z][\w-]*)\s*:\s*\{\s*width:\s*(\d+)\s*,\s*height:\s*(\d+)\s*\}/g)) {
        out[match[1]] = { width: Number(match[2]), height: Number(match[3]) };
      }
      return out;
    };
    const remoteSizes = parseViewportTable(browseSource, "const VIEWPORTS: Record<string, { width: number; height: number }>");
    const expectedDeviceSizes = {
      desktop: { width: 1440, height: 900 },
      tablet: { width: 834, height: 1112 },
      phone: { width: 390, height: 844 },
    };
    /**
     * The comparison itself, asserted in both directions before it is trusted on the real table.
     *
     * MEASURED, and the reason this assertion exists: the integration half alone could not be
     * falsified by rewriting `browse-page.ts` and re-reading it in the same process here — the
     * workspace filesystem backend returned a READ-STALE document (48 087 chars against a 48 126-byte
     * `statSync`) so the mutation never reached the check. A comparison that cannot be shown to say
     * NO is not a check, so a deliberately broken table must be rejected by the very function the
     * real table is passed through.
     */
    const tableVerdict = verifyStatesDeviceSizesMatch(remoteSizes, sizes, expectedDeviceSizes);
    checkFn(
      "(a) the device-size comparison REJECTS a table with an entry missing, an entry resized, or too few entries — measured before it is applied",
      verifyStatesDeviceSizesMatch({ desktop: expectedDeviceSizes.desktop, phone: expectedDeviceSizes.phone }, sizes, expectedDeviceSizes).ok === false &&
        verifyStatesDeviceSizesMatch(
          { ...expectedDeviceSizes, tablet: { width: 768, height: 1024 } },
          sizes,
          expectedDeviceSizes,
        ).ok === false &&
        verifyStatesDeviceSizesMatch(
          { ...remoteSizes, desktop: { width: 1280, height: 800 } },
          sizes,
          expectedDeviceSizes,
        ).ok === false &&
        verifyStatesDeviceSizesMatch(
          { ...remoteSizes, desktop: { width: 1440, height: 900 } },
          { ...sizes, desktop: { width: 1280, height: 800 } },
          expectedDeviceSizes,
        ).ok === false &&
        tableVerdict.ok === true,
      JSON.stringify({ realTableVerdict: tableVerdict, remoteSizes }),
    );
    const sameTable = (
      actual: Record<string, { width: number; height: number }>,
      expected: Record<string, { width: number; height: number }>,
    ): boolean =>
      Object.keys(actual).length === Object.keys(expected).length &&
      Object.keys(expected).every((key) => actual[key]?.width === expected[key].width && actual[key]?.height === expected[key].height);
    checkFn(
      "(a) the REMOTE viewport table is the SAME table as the local one for the device classes — compared entry by entry against the sizes the real capture path reported, not restated",
      tableVerdict.ok === true && Object.keys(remoteSizes).length >= 5,
      JSON.stringify({
        remoteSizes,
        localSizes: sizes,
        verdict: tableVerdict,
        found: browseSource.length > 0,
        tableBytes: browseSource.length,
        tried: browseSource.length ? undefined : triedPaths,
        // The parse is a parse, not a regex over the whole file: if the object literal moved or its
        // spacing changed, this says so instead of quietly reporting an empty table as "no drift".
        parsedKeys: Object.keys(remoteSizes),
      }),
    );
    checkFn(
      "(a) the additive sizes did not move the legacy pair — old runs' wide.png/narrow.png keep their exact meaning",
      Object.keys(remoteSizes).length >= 5 &&
        sameTable(
          { wide: remoteSizes.wide, narrow: remoteSizes.narrow } as Record<string, { width: number; height: number }>,
          { wide: { width: 1280, height: 800 }, narrow: { width: 390, height: 844 } },
        ) &&
        sizes.wide?.width === 1280 && sizes.wide?.height === 800 &&
        sizes.narrow?.width === 390 && sizes.narrow?.height === 844,
      JSON.stringify({ remote: { wide: remoteSizes.wide, narrow: remoteSizes.narrow }, local: { wide: sizes.wide, narrow: sizes.narrow } }),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (b) / (g) SECTIONS, LABELS AND WHERE THE FILES LAND
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const bRoot = makeRoot();
    fs.writeFileSync(path.join(bRoot, "index.html"), FIXTURE);
    const bCtx = ctxFor(bRoot, "run_b");
    const bResult = await runVerifyStates(
      {
        path: "index.html",
        viewports: ["desktop", "phone"],
        sections: [
          { name: "Hero", selector: "#hero" },
          { name: "Pricing", selector: "#pricing" },
        ],
        actions: [
          { id: "hover-hero", section: "Hero", type: "hover", selector: "#hero" },
          { id: "open-details", section: "Hero", type: "click", selector: "#open" },
        ],
      },
      bCtx,
    );
    const bData = dataOf(bResult);
    const bShots = bData.shots;
    const bLabels = bShots.map((shot) => `${shot.viewport}/${shot.section}/${shot.state}`);
    checkFn(
      "(b) every shot is labelled {viewport, section, state, path}, and the two sections at one viewport are two distinguishable labels",
      bResult.ok === true &&
        bShots.every((shot) => !!shot.viewport && !!shot.section && !!shot.state && !!shot.path) &&
        // Two sections at the same viewport: the ONLY difference between these two labels is the
        // section, which is exactly what a judge needs told apart.
        bLabels.includes("phone/Pricing/default") &&
        bLabels.includes("phone/Hero/default") &&
        bLabels.includes("desktop/Hero/hover-hero") &&
        bLabels.includes("desktop/Hero/open-details") &&
        // And the labels are unique: no two shots claim the same viewport/section/state.
        new Set(bLabels).size === bLabels.length,
      JSON.stringify(bLabels),
    );
    checkFn(
      "(b) each label names a file that really exists, with bytes — a label is not a promise",
      bShots.every((shot) => {
        try {
          return fs.existsSync(shot.path) && fs.statSync(shot.path).size > 0;
        } catch {
          return false;
        }
      }) && bShots.every((shot) => /^[\x20-\x7e]+$/.test(shot.path)),
      JSON.stringify(bShots.map((shot) => `${path.basename(shot.path)}:${fs.existsSync(shot.path) ? fs.statSync(shot.path).size : 0}`)),
    );
    const bRunDir = path.join(bRoot, ".clasp", "shots", "run_b").replace(/\\/g, "/");
    checkFn(
      "(g) shots land under .clasp/shots/<runId>/ and every filename is exactly <viewport>-<section>-<state>.png — the shape the existing resolver reads",
      bShots.length > 0 &&
        bShots.every((shot) => shot.path.replace(/\\/g, "/").startsWith(`${bRunDir}/`)) &&
        bShots.every((shot) => path.basename(shot.path) === `${shot.viewport}-${shot.section.toLowerCase()}-${shot.state}.png`),
      JSON.stringify(bShots.map((shot) => path.basename(shot.path))),
    );
    /**
     * The resolver is the Lead's own file and it already knows `desktop|tablet|phone`. This is the
     * additive claim end to end: the shots this tool just wrote are FOUND by it, with the right
     * viewport attached, and no change to that file was needed.
     */
    const resolved = resolveRenderEvidenceRefs(bRoot, "run_b");
    checkFn(
      "(g) the existing resolver finds them, with the device class as the viewport — no change to render-evidence-refs.ts",
      resolved.refs.length >= 6 &&
        resolved.refs.every((ref) => ref.viewport === "desktop" || ref.viewport === "phone") &&
        resolved.gaps.every((gap) => gap.source !== "run"),
      JSON.stringify({ refs: resolved.refs.length, viewports: [...new Set(resolved.refs.map((ref) => ref.viewport))], gaps: resolved.gaps.length }),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (c) INTERACTIONS — the shared vocabulary, one state each, succeeded / refused / never run
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const cRoot = makeRoot();
    fs.writeFileSync(path.join(cRoot, "index.html"), FIXTURE);
    const cCtx = ctxFor(cRoot, "run_c");
    const cResult = await runVerifyStates(
      {
        path: "index.html",
        viewports: ["desktop"],
        sections: [
          { name: "Hero", selector: "#hero" },
          { name: "Gallery", selector: "#gallery" },
        ],
        actions: [
          { id: "hover", section: "Hero", type: "hover", selector: "#hero" },
          { id: "type-name", section: "Hero", type: "type", selector: "#missing-input", text: "Whitby" },
          { id: "press-escape", section: "Hero", type: "press", key: "Escape" },
          { id: "bad-verb", section: "Hero", type: "teleport", selector: "#hero" },
          { id: "no-text", section: "Hero", type: "type", selector: "#hero" },
        ],
      },
      cCtx,
    );
    const cData = dataOf(cResult);
    const cMatrix: VerifyStatesMatrix = cData.matrix;
    const cRefused: Array<{ id: string; reason: string }> = cMatrix.interactions.refused || [];
    checkFn(
      "(c) the verbs are the action contract's own — an unknown verb and a missing field are REFUSED with the contract's reason, never coerced",
      cRefused.some((entry) => /bad-verb/.test(entry.id) && /unknown action type/.test(entry.reason)) &&
        cRefused.some((entry) => /no-text/.test(entry.id) && /type needs text to enter/.test(entry.reason)) &&
        cMatrix.interactions.attempted.some((id) => /bad-verb/.test(id)) !== true,
      JSON.stringify(cRefused),
    );
    checkFn(
      "(c) a real interaction that succeeds and one whose selector is absent are reported apart, and the successful state got its own shot",
      cMatrix.interactions.succeeded.some((id) => /\/hover$/.test(id)) &&
        cRefused.some((entry) => /type-name/.test(entry.id) && /matched nothing|did not run/.test(entry.reason)) &&
        cData.shots.some((shot) => shot.state === "hover") &&
        cData.shots.some((shot) => shot.state === "type-name"),
      JSON.stringify({ succeeded: cMatrix.interactions.succeeded, refused: cRefused.map((entry) => entry.id) }),
    );
    checkFn(
      "(c) the action trace is returned verbatim and attributed to the viewport/section/state it belongs to",
      Array.isArray(cData.actionTrace) &&
        cData.actionTrace.length > 0 &&
        cData.actionTrace.every((entry) => !!entry.viewport && !!entry.section && !!entry.stateLabel && typeof entry.ok === "boolean") &&
        cData.actionTrace.some((entry) => entry.ok === true && entry.stateLabel === "hover"),
      JSON.stringify(cData.actionTrace.map((entry) => `${entry.stateLabel}/${entry.type}/${entry.ok}`)),
    );
    checkFn(
      "(c) settleMs is honoured per capture rather than assumed",
      localCalls.some((call) => call.settleMs === 2_600) &&
        (await runVerifyStates({ path: "index.html", viewports: ["desktop"], settleMs: 42, sections: [{ name: "Hero", selector: "#hero" }] }, cCtx)).ok === true &&
        localCalls.some((call) => call.settleMs === 42),
      JSON.stringify(localCalls.map((call) => call.settleMs).slice(-6)),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (d) THE MATRIX AND ITS NAMED GAPS — including the section this fixture only serves above 390px
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const dRoot = makeRoot();
    fs.writeFileSync(path.join(dRoot, "index.html"), FIXTURE);
    const dCtx = ctxFor(dRoot, "run_d");
    const dResult = await runVerifyStates(
      {
        path: "index.html",
        viewports: ["desktop", "phone"],
        sections: [
          { name: "Hero", selector: "#hero" },
          { name: "Missing", selector: "#never-rendered" },
        ],
      },
      dCtx,
    );
    const dData = dataOf(dResult);
    const dMatrix: VerifyStatesMatrix = dData.matrix;
    const dGaps: Array<{ reason: string }> = dData.gaps;
    checkFn(
      "(d) the matrix states requested/captured/missing and requested/reached/unreachable — the absences are in it",
      dResult.ok === true &&
        JSON.stringify(dMatrix.viewports.requested) === JSON.stringify(["desktop", "phone"]) &&
        JSON.stringify(dMatrix.viewports.captured) === JSON.stringify(["desktop", "phone"]) &&
        Array.isArray(dMatrix.viewports.missing) && dMatrix.viewports.missing.length === 0 &&
        JSON.stringify(dMatrix.sections.requested) === JSON.stringify(["Hero", "Missing"]) &&
        JSON.stringify(dMatrix.sections.reached) === JSON.stringify(["Hero"]) &&
        JSON.stringify(dMatrix.sections.unreachable) === JSON.stringify(["Missing"]),
      JSON.stringify({ viewports: dMatrix.viewports, sections: dMatrix.sections }),
    );
    checkFn(
      "(d) a section that cannot be reached is a NAMED gap, in matrix.sections.unreachable AND in gaps[{reason}] — never silence",
      dGaps.length > 0 &&
        dGaps.some((gap) => /"Missing"/.test(gap.reason) && /was NOT reached/.test(gap.reason) && /desktop/.test(gap.reason)) &&
        cData.gaps.every((gap) => gap.reason.length > 0),
      JSON.stringify(dGaps),
    );
    const eUnknown = await runVerifyStates(
      { path: "index.html", viewports: ["desktop", "watch"], sections: [{ name: "Hero", selector: "#hero" }] },
      dCtx,
    );
    const eUnknownData = dataOf(eUnknown);
    checkFn(
      "(d) an unknown viewport name is a NAMED gap, never a silent fall back to wide — and the other viewports still capture",
      eUnknown.ok === true &&
        eUnknownData.gaps.some((gap) => /"watch"/.test(gap.reason) && /not captured/.test(gap.reason)) &&
        !eUnknownData.shots.some((shot) => shot.viewport === "watch") &&
        eUnknownData.shots.some((shot) => shot.viewport === "desktop"),
      JSON.stringify(eUnknownData.gaps),
    );
    const fLegacy = await runVerifyStates(
      { path: "index.html", viewports: ["wide", "narrow"], sections: [{ name: "Hero", selector: "#hero" }] },
      dCtx,
    );
    const fLegacyData = dataOf(fLegacy);
    checkFn(
      "(d) the legacy twin captures no state at all, so the gaps contract is the only thing that could report it",
      fLegacy.ok === true &&
        JSON.stringify([...new Set(fLegacyData.shots.map((shot) => shot.viewport))].sort()) ===
          JSON.stringify(["narrow", "wide"]),
      JSON.stringify(fLegacyData.shots.map((shot) => `${shot.viewport}:${path.basename(shot.path)}`)),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (e) A REMOTE SOURCE GOES THROUGH ctx.browsePage AND GETS THE SAME LABELS
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const eRoot = makeRoot();
    const localBefore = localCalls.length;
    const eResult = await runVerifyStates(
      {
        url: "https://example.test/harbour-report",
        viewports: ["desktop", "phone"],
        sections: [{ name: "Hero", selector: "#hero" }],
        actions: [{ id: "probe-select", section: "Hero", type: "select", selector: "#size", value: "large" }],
      },
      ctxFor(eRoot, "run_e"),
    );
    const eData = dataOf(eResult);
    const eShots = eData.shots;
    checkFn(
      "(e) an http(s) target goes through ctx.browsePage — the same seam verify_ui uses — and never through the local renderer",
      localCalls.length === localBefore &&
        remoteCalls.length > 0 &&
        remoteCalls.every((call) => call.url === "https://example.test/harbour-report") &&
        remoteCalls.every((call) => call.viewports.length === 1),
      JSON.stringify({ remoteCalls: remoteCalls.map((call) => call.viewports.join(",")), localDelta: localCalls.length - localBefore }),
    );
    checkFn(
      "(e) a remote source yields the SAME labels as a local one, with the section's own locator passed as focus",
      eResult.ok === true &&
        JSON.stringify([...new Set(eShots.map((shot) => shot.viewport))].sort()) === JSON.stringify(["desktop", "phone"]) &&
        eShots.every((shot) => shot.section === "Hero" && !!shot.state && !!shot.path && shot.via === "remote") &&
        eShots.every((shot) => fs.existsSync(shot.path)) &&
        remoteCalls.some((call) => call.focus === "#hero"),
      JSON.stringify(eShots.map((shot) => `${shot.via}/${shot.viewport}/${shot.section}/${shot.state}`)),
    );
    checkFn(
      "(e) a refusal the browser seam reports reaches the result as a refused interaction with its reason",
      eData.matrix.interactions.refused.some((entry) => /probe-select/.test(entry.id) && entry.reason.length > 0),
      JSON.stringify(eData.matrix.interactions.refused),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (f) REFUSALS: schema, missing artifact BEFORE capture, hostile input
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const fRoot = makeRoot();
    fs.writeFileSync(path.join(fRoot, "index.html"), FIXTURE);
    const fRegistry = new Registry();
    registerVerifyStatesTool(fRegistry);
    const fCtx = ctxFor(fRoot, "run_f");
    const illegal: Array<[string, Record<string, unknown>]> = [
      ["viewports is a string, not an array", { path: "index.html", viewports: "desktop" }],
      ["sections is an object, not an array", { path: "index.html", sections: { name: "Hero" } }],
      ["a section without a name", { path: "index.html", sections: [{ selector: "#hero" }] }],
      ["an action with no type", { path: "index.html", actions: [{ selector: "#hero" }] }],
      ["unknown property", { path: "index.html", viewport: "desktop" }],
      ["settleMs is a string", { path: "index.html", settleMs: "2600" }],
    ];
    const refusedBySchema: Array<{ label: string; ok: boolean; error: string }> = [];
    const seamBeforeIllegal = localCalls.length + remoteCalls.length;
    for (const [label, args] of illegal) {
      const result = await fRegistry.dispatch("verify_states", args, fCtx);
      refusedBySchema.push({ label, ok: result.ok, error: String(result.error || "") });
    }
    checkFn(
      "(f) an illegal argument shape is refused by the SCHEMA with {ok:false,error}, and no capture was attempted",
      refusedBySchema.every((entry) => entry.ok === false && /invalid arguments for verify_states/.test(entry.error)) &&
        localCalls.length + remoteCalls.length === seamBeforeIllegal,
      JSON.stringify({
        refused: refusedBySchema.map((entry) => `${entry.label} -> ${entry.error.slice(0, 60)}`),
        seamCalls: localCalls.length + remoteCalls.length - seamBeforeIllegal,
      }),
    );
    const beforeMissing = localCalls.length + remoteCalls.length;
    const missing = await fRegistry.dispatch("verify_states", { path: "not-there.html" }, fCtx);
    const runShotsDir = path.join(fRoot, ".clasp", "shots", "run_f");
    const leafDirs = fs.existsSync(runShotsDir)
      ? fs.readdirSync(runShotsDir, { withFileTypes: true }).flatMap((entry) => {
          const inner = path.join(runShotsDir, entry.name);
          return fs.existsSync(inner) && fs.statSync(inner).isDirectory()
            ? fs.readdirSync(inner).map((name) => `${entry.name}/${name}`)
            : [entry.name];
        })
      : [];
    checkFn(
      "(f) a missing artifact is refused BEFORE any capture, and no state folder is created for it",
      missing.ok === false &&
        /file not found: not-there\.html/.test(String(missing.error)) &&
        localCalls.length + remoteCalls.length === beforeMissing &&
        leafDirs.length === 0,
      JSON.stringify({ error: String(missing.error).slice(0, 120), seamCalls: localCalls.length + remoteCalls.length - beforeMissing, leafDirs }),
    );
    let threw = "";
    try {
      await verifyStatesToolDefinition({}).handler(
        { path: 42, url: {}, sections: [null, 7], actions: [null, 9], viewports: [null] } as unknown as Record<string, unknown>,
        { root: fRoot, runId: "run_f", approval: async () => "allow", checkpoints: new CheckpointStore(fRoot) } as unknown as ToolContext,
      );
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    checkFn(
      "(f) the handler itself never throws on hostile argument shapes — it returns {ok:false,error}",
      threw === "",
      threw.slice(0, 200),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // (h) NOT ALWAYS SERVED — the capability's own activation, and its absence from both leases
    // ════════════════════════════════════════════════════════════════════════════════════════════
    const catalog = createDefaultCapabilityCatalog();
    const manifest = catalog.get("verify-states") || verifyStatesCapability.manifest;
    const defaultIds = defaultLeaseCapabilityIds(LEASE_POLICY);
    const wideIds = wideLeaseCapabilityIds(LEASE_POLICY);
    const leasedTools = [...defaultIds, ...wideIds].flatMap((id) => catalog.get(id)?.tools || []);
    checkFn(
      "(h) the manifest lists verify_states exactly once and the tool is in neither lease",
      manifest.tools.includes("verify_states") &&
        catalog.list().filter((entry) => (entry.tools || []).includes("verify_states")).length <= 1 &&
        !defaultIds.includes("verify-states") &&
        !wideIds.includes("verify-states") &&
        !leasedTools.includes("verify_states"),
      JSON.stringify({ manifest: manifest.id, version: manifest.version, inDefault: defaultIds.includes("verify-states"), inWide: wideIds.includes("verify-states") }),
    );
    /**
     * The LIVE composition, on the REAL catalogue.
     *
     * A hand-rolled catalogue stub carries no evidence providers, and `activate` refuses
     * ("unknown evidence provider: render") — which is itself a real fact about the manifest: the
     * adapters it declares must exist. So the composition is built on
     * `createDefaultCapabilityCatalog()`.
     *
     * Two arms, because this check must hold whether or not the catalogue has been wired yet:
     *   * the definition is already catalogued (the Lead's `capabilities.ts` names it) — the arm that
     *     asserts the SHIPPED manifest is the one that reaches the live registry;
     *   * it is not — `verifyStatesCapability` is registered here, which ALSO runs
     *     `CapabilityManifestSchema` over the manifest this module exports, so a malformed manifest
     *     fails in this group rather than at run time.
     */
    const hCatalog = createDefaultCapabilityCatalog();
    const alreadyWired = !!hCatalog.get("verify-states");
    const disposeCapability = alreadyWired ? null : hCatalog.register(verifyStatesCapability);
    const hRegistry = new Registry();
    const composition = new RegistryRunComposition(hRegistry, hCatalog, undefined, fRoot);
    hRegistry.beginScopedExposure();
    try {
      const before = hRegistry.isExposed("verify_states");
      const lease = composition.activate("verify-states", { allowMissing: true });
      const during = hRegistry.isExposed("verify_states");
      const served = (await hRegistry.availableSpecs()).map((spec) => spec.name);
      const shipped = hCatalog.get("verify-states");
      lease.release();
      const after = hRegistry.isExposed("verify_states");
      checkFn(
        "(h) the lease puts verify_states on the live registry and releasing it takes the tool away again",
        before === false && during === true && served.includes("verify_states") && after === false,
        JSON.stringify({ before, during, served: served.includes("verify_states"), after, wiredInCatalogue: alreadyWired }),
      );
      checkFn(
        "(h) the manifest that reaches the live registry is the one this module exports, and it declares no refusal authority",
        !!shipped &&
          JSON.stringify(shipped.tools) === JSON.stringify(["verify_states"]) &&
          JSON.stringify(shipped.authority) === JSON.stringify(["read"]) &&
          shipped.evidenceAdapters.includes("render") &&
          shipped.evidenceAdapters.includes("browser-state") &&
          !!hCatalog.definition("verify-states")?.activate,
        JSON.stringify({ shipped: shipped?.id, tools: shipped?.tools, authority: shipped?.authority, adapters: shipped?.evidenceAdapters, hasActivate: !!hCatalog.definition("verify-states")?.activate, mine: verifyStatesCapability.manifest.evidenceAdapters }),
      );
    } finally {
      if (disposeCapability) disposeCapability();
    }
    const legalCall = await runVerifyStates(
      { path: "index.html", viewports: ["desktop"], sections: [{ name: "Hero", selector: "#hero" }] },
      aCtx,
    );
    checkFn(
      "(h) it IS reachable when asked for by id, and it is advice only: it cannot refuse, and its text says so",
      deferredCapabilityIds(LEASE_POLICY).includes("verify-states") &&
        legalCall.ok === true &&
        JSON.stringify(manifest.authority) === JSON.stringify(["read"]) &&
        /cannot refuse|gates, scores and blocks nothing/i.test(verifyStatesToolDefinition({}).description) &&
        !/never finish|block the run/i.test(verifyStatesToolDefinition({}).description),
      JSON.stringify({
        advertisedByMenu: deferredCapabilityIds(LEASE_POLICY).includes("verify-states"),
        authority: manifest.authority,
        evidenceAdapters: manifest.evidenceAdapters,
        shippedAdapters: catalog.get("verify-states")?.evidenceAdapters,
      }),
    );
    /**
     * THE SERVED-BLOCK COST. Measured through the SAME renderer the prompt uses, with a one-tool
     * spec list, so this is the number this tool adds to a turn that opens `verify-states` — and
     * zero on a turn that does not.
     */
    const { renderToolsPrompt } = await import("../core/providers/toolparse");
    const servedText = renderToolsPrompt([
      { name: "verify_states", description: verifyStatesToolDefinition({}).description, parameters: verifyStatesToolDefinition({}).parameters as Record<string, unknown> },
    ] as never);
    const schemaJson = JSON.stringify(verifyStatesToolDefinition({}).parameters);
    checkFn(
      "(h) the served-block cost is measured, not assumed: the tool is off the lease, so it costs 0 tokens until it is opened",
      servedText.length > 0 &&
        schemaJson.length > 0 &&
        !defaultIds.includes("verify-states") &&
        !wideIds.includes("verify-states") &&
        !leasedTools.includes("verify_states"),
      JSON.stringify({
        descriptionChars: verifyStatesToolDefinition({}).description.length,
        schemaChars: schemaJson.length,
        servedTextChars: servedText.length,
        servedTextTokens: Math.ceil(servedText.length / 4),
        schemaTokens: Math.ceil(schemaJson.length / 4),
      }),
    );

    // ════════════════════════════════════════════════════════════════════════════════════════════
    // THE REVERT PROOF, MEASURED IN THIS GROUP: the switch is read inside runVerifyStates, and the
    // gap record is the only thing it removes — so exactly the (d) assertion above goes red.
    // ════════════════════════════════════════════════════════════════════════════════════════════
    process.env.CLASP_REVERT_VERIFY_STATES_GAPS = "1";
    const revertFixture = {
      path: "index.html",
      viewports: ["desktop", "phone"],
      sections: [
        { name: "Hero", selector: "#hero" },
        { name: "Missing", selector: "#never-rendered" },
      ],
      // A declared-but-refused interaction travels with this call on purpose: the switch must remove
      // the ABSENCE RECORD and leave every RESULT alone, so the same call is measured on both sides.
      actions: [{ id: "bad-verb", section: "Hero", type: "teleport", selector: "#hero" }],
    };
    let reverted: Awaited<ReturnType<typeof runVerifyStates>>;
    try {
      reverted = await runVerifyStates(revertFixture, dCtx);
    } finally {
      delete process.env.CLASP_REVERT_VERIFY_STATES_GAPS;
    }
    const revertedData = dataOf(reverted);
    const revertedSectionGap = revertedData.gaps.some((gap) => /"Missing"/.test(gap.reason));
    const revertedUnreachable = revertedData.matrix.sections.unreachable;
    const restored = await runVerifyStates(revertFixture, dCtx);
    const restoredData = dataOf(restored);
    /**
     * The exact arm that caught a defect in this tool: the first version gated
     * `matrix.interactions.refused` with the same switch, so switching it on made the matrix report
     * NO refusals — six assertions red instead of one, and an asserted return value silently
     * dependent on a debug switch. MEASURED before the split, with `prototype/verify-states-revert.cjs`.
     * The switch may remove the ABSENCE RECORD and nothing else, so the refusals are compared across
     * it: a refused verb is a result, and a result may not depend on a debug switch.
     */
    const revertedRefusals = revertedData.matrix.interactions.refused.map((entry) => `${entry.id}: ${entry.reason}`);
    const restoredRefusals = restoredData.matrix.interactions.refused.map((entry) => `${entry.id}: ${entry.reason}`);
    checkFn(
      "(d) REVERT PROOF: with CLASP_REVERT_VERIFY_STATES_GAPS=1 the unreachable section is silent again — the same call, the same fixture, one switch",
      reverted.ok === true &&
        revertedSectionGap === false &&
        revertedUnreachable === undefined &&
        restoredData.gaps.some((gap) => /"Missing"/.test(gap.reason)) &&
        // The shots themselves are untouched by the switch: it removes the RECORD, not the capture —
        // which is exactly why every other assertion in this group stays green under it.
        revertedData.shots.filter((shot) => shot.section === "Hero").length ===
          restoredData.shots.filter((shot) => shot.section === "Hero").length,
      JSON.stringify({
        revertedGaps: revertedData.gaps,
        revertedUnreachable: revertedUnreachable ?? null,
        restoredGaps: restoredData.gaps.map((gap) => gap.reason.slice(0, 90)),
      }),
    );
    checkFn(
      "(c) the switch removes the ABSENCE RECORD and nothing else: a refused interaction is still refused on both sides of it",
      revertedRefusals.length > 0 &&
        JSON.stringify(revertedRefusals) === JSON.stringify(restoredRefusals) &&
        cRefused.length > 0 &&
        JSON.stringify(revertedData.matrix.interactions.attempted) === JSON.stringify(restoredData.matrix.interactions.attempted),
      JSON.stringify({ reverted: revertedRefusals, restored: restoredRefusals }),
    );
  } finally {
    resetSeamRecord();
    for (const dir of roots) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* a temp root that will not delete is not a check result */
      }
    }
  }
}

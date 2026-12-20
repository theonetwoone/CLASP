// verify_ui — model-invoked visual proof after real delivery.
// Captures screenshots of a delivered HTML file. Does NOT auto-run, does NOT
// invent pass/fail scores. Refuses if the run has not mutated the workspace.
// Smart coverage: probes for ask content hidden behind tabs/off-view and can
// click/scroll to reveal it (or tell the model to fix default visibility).

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { resolveWithin } from "./fs";
import { pathAllowedExternal } from "../workspace/external-authority";
import { getProjectAppUrl, httpUrlForProjectFile, isHtmlLivePath, isVisualLivePath, projectAppUrlForFile } from "./open-preview";
import { formatDevServerDiagnostics, readDevServerDiagnostics } from "./dev-server-diagnostics";

/**
 * A SERVED HTML ENTRY IS NOT THE APP — inspect the running server instead.
 *
 * MEASURED (`run_example_9f6b8f`, 2026-11-25): the task said "run the server instead
 * of just looking in the index", the model started `npm run dev` (READY at
 * http://localhost:5173) and then called `inspect_artifact {path:"index.html"}`. The
 * HTML branch captured `file://…/index.html`; a Vite module script cannot load from
 * file://, so the shot showed an unstyled page and the model rewrote main.css four
 * times chasing a false negative. When a dev server URL is known for this project,
 * an HTML entry is inspected from that origin instead.
 */
export function servedAppUrlForHtml(relativePath: string, origin: string): string {
  const rel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const base = rel.split("/").pop() || "";
  const isRootIndex = /^index\.html?$/i.test(rel);
  if (isRootIndex || (!base || base === rel)) return new URL("/", origin).toString();
  return new URL(`/${rel}`, origin).toString();
}

/**
 * A framework dev-server project cannot be verified from a static HTML file.
 *
 * MEASURED (`run_example_9f6b8f`, 2026-11-25): before `npm run dev` was observed, the
 * same `inspect_artifact {path:"index.html"}` call on a Vite project would capture
 * `file://…/index.html`, which cannot load the module entry; the shot showed an
 * unstyled page and the model "fixed" CSS that was never broken. When the project
 * declares a dev server (package.json dev/start script plus a framework dependency),
 * the static capture is refused with the exact recovery step.
 */
export function looksLikeFrameworkDevServerProject(root: string): boolean {
  try {
    const pkgPath = path.join(root, "package.json");
    if (!fs.existsSync(pkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const scripts = pkg.scripts || {};
    const hasDevScript =
      typeof scripts.dev === "string" ||
      typeof scripts.start === "string" ||
      Object.values(scripts).some((command) => /\b(vite|next dev|astro dev|nuxt dev|parcel|webpack serve|react-scripts start)\b/.test(String(command)));
    if (!hasDevScript) return false;
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    return ["vite", "next", "astro", "nuxt", "parcel", "@parcel/core", "webpack", "react-scripts"]
      .some((name) => name in deps);
  } catch {
    return false;
  }
}
import {
  ACTION_TYPE_LIST,
  parseActionsDetailed,
} from "../browser/action-contract";
import {
  CaptureAction,
  CaptureCoverage,
  CapturePageResult,
  CaptureShot,
  interactionEvidence,
  compactToolParameters,
  Registry,
  ToolResult,
} from "./registry";

const DEFAULT_VIEWPORTS = ["wide", "narrow"];
function parseViewports(value: unknown): string[] {
  const selected = Array.isArray(value)
    ? [...new Set(value.map(String).map(viewport => viewport.toLowerCase()).filter(viewport => DEFAULT_VIEWPORTS.includes(viewport)))]
    : [];
  return selected.length ? selected : DEFAULT_VIEWPORTS;
}

const STOP = new Set([
  "about", "after", "again", "also", "same", "style", "styles", "current", "existing",
  "create", "making", "make", "page", "pages", "section", "sections", "site", "sites",
  "website", "using", "utilize", "utilizing", "with", "from", "that", "this", "them",
  "their", "there", "have", "been", "will", "into", "default", "theme", "light",
  "dark", "html", "index", "file", "files", "content", "function", "functions",
  "relation", "related", "please", "just", "like", "look", "looks", "very", "more",
  "little", "cool", "unique", "polish", "polished", "feel", "feeling", "build",
  "built", "new", "added", "add", "keep", "keeping", "should", "would", "could",
]);

/** Significant content tokens from the user ask — for coverage probe. */
export function extractVerifyAskTerms(task: string): string[] {
  const raw = String(task || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of raw) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeCaptureResult(
  raw: CaptureShot[] | CapturePageResult,
): CapturePageResult {
  if (Array.isArray(raw)) return { shots: raw };
  return {
    shots: Array.isArray(raw?.shots) ? raw.shots : [],
    coverage: raw?.coverage,
    designObservation: raw?.designObservation,
    actionTrace: raw?.actionTrace,
    actionPairs: raw?.actionPairs,
    runtime: raw?.runtime,
    session: raw?.session,
  };
}

// The parser itself lives in the shared action contract so the model-facing
// schema, the Electron executor and auto-reveal suggestions cannot drift apart.
export { parseActionsDetailed, ACTION_TYPE_LIST, type ParsedActions } from "../browser/action-contract";

function parseActions(raw: unknown): CaptureAction[] {
  return parseActionsDetailed(raw).actions;
}

/** Split a model-supplied inspect locator into a real file plus hash/query. */
export function splitArtifactLocator(raw: string): {
  filePath: string;
  hash: string;
  search: string;
} {
  let value = String(raw || "").trim().replace(/\\/g, "/");
  if (!value || /^https?:\/\//i.test(value)) {
    return { filePath: value || "index.html", hash: "", search: "" };
  }
  let hash = "";
  const hashAt = value.indexOf("#");
  if (hashAt >= 0) {
    hash = value.slice(hashAt);
    value = value.slice(0, hashAt);
  }
  let search = "";
  const queryAt = value.indexOf("?");
  if (queryAt >= 0) {
    search = value.slice(queryAt);
    value = value.slice(0, queryAt);
  }
  const filePath = value.replace(/^\.\//, "").replace(/\/+$/, "").trim() || "index.html";
  return { filePath, hash, search };
}

export function registerVerifyUiTool(registry: Registry, opts?: { isAvailable?: () => boolean }): void {
  // Registry derives its capped wire description and full tool_help from semantics.purpose.
  const guidance =
    "Inspect the current rendered artifact as evidence for the task contract. Accepts project HTML, " +
    "images, PDFs, or URLs. Hash routes belong on the HTML path (index.html#/models), not as a separate file. " +
    "Hover is a first-class action for pointer-reveal interactions; do not coerce hover into click. " +
    "Clicks and hovers are sent as real pointer input at the element's centre, and each step reports whether it " +
    "got a real pointer or a declared DOM fallback. " +
    "Opens the same file in CLASP Live so the user can watch. Screenshots prove " +
    "visible state only; interaction claims require the returned browser action/state trace. Existing " +
    "relevant BEFORE evidence is included when available. Connect every observation to a task criterion " +
    "and choose the next useful action. Inspection reuses this run's live page, so a multi-step flow can be " +
    "observed across several calls and previously performed interactions are still in effect; pass reload=true " +
    "to start over deliberately. One honest pass is enough when the page matches the ask — then finish. " +
    "HTML shots observe live JS/CSS timing. Differences from earlier observations require comparison of artifact revision, viewport, timing and action state; no capture alone determines correctness.";
  registry.register({
    name: "inspect_artifact",
    availability: opts?.isAvailable,
    description: guidance,
    parameters: {
      type: "object",
      properties: {
        settleMs: { type: "integer", minimum: 0, maximum: 30000, description: "Real wait after font readiness before HTML capture (default 2600ms). Set from the known animation duration when needed; no clocks or animations are modified." },
        path: {
          type: "string",
          description:
            "project-relative HTML path, optionally with a hash route (default index.html, e.g. index.html#/models)",
        },
        /**
         * MEASURED on a real run (`run_example_630726`): the model held the live preview URL in hand
         * and called `inspect_artifact` with `{url, focus, question}`. `url` was not a declared
         * property, so the whole call was refused with
         * `additionalProperties: must NOT have additional properties` — the inspection never happened,
         * and the run lost the one piece of evidence it asked for. Accepting the natural alias is the
         * fix; `path` still wins when both are given, so nothing about existing callers changes.
         */
        url: {
          type: "string",
          description:
            "Alias of `path` (a URL or a project-relative HTML file). Identical behaviour; use whichever names the document you mean. `path` wins if both are supplied.",
        },
        viewports: {
          type: "array",
          items: { type: "string" },
          description: "subset of 'wide' and/or 'narrow' (default both)",
        },
        fullPage: {
          type: "boolean",
          description: "True requests a whole-document browser capture (height capped). False keeps the natural viewport. Omit for the normal capture mode. Use explicit actions for full-page captures.",
        },
        focus: {
          type: "string",
          description:
            "Scroll a CSS selector into view. Use an explicit click action to activate a control.",
        },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["click", "scroll", "hover", "type", "press", "select", "waitFor"],
                description:
                  "click | scroll | hover | type (enter text) | press (a key) | select (choose an option) | waitFor (wait for a selector or untilText)",
              },
              selector: { type: "string", description: "CSS selector (optional for press, and for waitFor when untilText is given)" },
              text: { type: "string", description: "type: the text to enter" },
              key: { type: "string", description: 'press: key to send, e.g. "Enter", "Escape", "Tab"' },
              value: { type: "string", description: "select: the option value to choose" },
              untilText: { type: "string", description: "waitFor: wait until the page contains this text" },
              timeoutMs: { type: "integer", description: "waitFor: how long to allow, default 5000" },
              why: { type: "string", description: "why this step is needed" },
            },
          },
          description:
            "Ordered real interactions before the *-revealed shots. Forms, keyboards and menus are drivable " +
            "(type/press/select), and waitFor replaces guessing with a condition. Clicks and hovers use a real " +
            "pointer at the element's centre (a synthetic DOM click does not fire pointerdown/mousedown and misses " +
            "default browser behaviour); each step reports `pointer: \"real\" | \"dom-fallback\"`, and a step that " +
            "could not run is reported as refused with its reason. An unknown verb or a missing " +
            "required field is refused, never coerced into a different action.",
        },
        autoReveal: {
          type: "boolean",
          description:
            "Optional opt-in (default false): follow suggested reveal actions. Prefer explicit observed actions when needed for the task.",
        },
        reload: {
          type: "boolean",
          description:
            "Force a fresh load. By default the page is only reloaded when it can no longer be the same document " +
            "(the artifact's bytes changed on disk, a different path/route was asked for, or the live page expired), " +
            "so several inspections in one run share one page and earlier clicks/typed values are still in effect. " +
            "Set reload=true to deliberately start over, or when the ask is about what happens on a clean load.",
        },
        controlLabel: {
          type: "string",
          description: "Exact previously observed safe read-only control label to activate in the persistent browser session",
        },
        question: {
          type: "string",
          description:
            "Optional focus for this inspection (what to look at). Evidence still comes from the captured render, not this text.",
        },
      },
      required: [],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      // `url` is the alias the model reached for when it had the live preview address in hand; the
      // declared argument is `path`, which already accepts URLs. MEASURED: without this the whole
      // call was refused by the schema and the inspection was lost.
      const rawPath = String(args.path ?? args.url ?? "index.html").trim() || "index.html";
      const isUrl = /^https?:\/\//i.test(rawPath);
      const locator = isUrl
        ? { filePath: rawPath, hash: "", search: "" }
        : splitArtifactLocator(rawPath);
      const rel = locator.filePath;
      let abs: string;
      if (isUrl) {
        abs = rel;
      } else {
        try {
          abs = resolveWithin(ctx.root, rel);
        } catch (err) {
          if (pathAllowedExternal(ctx.externalReadRoots, path.resolve(rel))) {
            return {
              ok: false,
              output: "",
              error:
                `inspect_artifact renders project UI files; ${rel} is an explicitly named external target. ` +
                "List it with list_files on that absolute path, then hand the absolute executable to the REA tools " +
                "(rea__open_binary / rea__binary_session).",
            };
          }
          return { ok: false, output: "", error: err instanceof Error ? err.message : String(err) };
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return { ok: false, output: "", error: `file not found: ${rel}` };
        }
      }
      // Prefer the RUNNING app for any HTML entry once a dev server has answered:
      // file:// captures of a module app are not render evidence.
      const servedHtmlUrl =
        !isUrl && isHtmlLivePath(abs)
          ? (() => {
              const origin = getProjectAppUrl(ctx.root);
              return origin ? servedAppUrlForHtml(rel, origin) : null;
            })()
          : null;
      /**
       * The dev server's own compile/runtime log is render evidence too. A CSS/JS
       * compile error means the served page is not the page on disk, and the browser
       * runtime probe cannot see a request Vite failed to answer.
       */
      const devServerDiagnostics = readDevServerDiagnostics(ctx.root);
      const devServerBlock = formatDevServerDiagnostics(devServerDiagnostics);
      const devServerData =
        devServerDiagnostics && devServerDiagnostics.errorCount
          ? { devServer: devServerDiagnostics }
          : {};
      const appUrl = !isUrl && !servedHtmlUrl && !isVisualLivePath(abs) ? projectAppUrlForFile(ctx.root, abs) : null;
      if (!isUrl && isHtmlLivePath(abs) && !servedHtmlUrl && looksLikeFrameworkDevServerProject(ctx.root)) {
        return {
          ok: false,
          output: "",
          error:
            `${rel} is the static entry of a dev-server project. A file:// capture cannot render it ` +
            "(module scripts do not load from file://), so it is not render evidence. " +
            'Start the server with run_command({background:true, readyUrl:"http://localhost:<port>"}) and inspect that URL, ' +
            "or call inspect_artifact with the http URL directly.",
        };
      }
      if (!isUrl && !isVisualLivePath(abs) && !appUrl) {
        return {
          ok: false, output: "",
          error: `Cannot render source file ${rel}. Start the application with run_command(background=true, readyUrl=the actual app URL), then inspect that URL. Source text is not render evidence.`,
        };
      }
      const standalone = !servedHtmlUrl && !isUrl && /\.html?$/i.test(abs);
      // The standalone HTML adapter captures natural viewports. For an explicit
      // document capture use the same persistent browser as a served project.
      const browserCapture = !standalone || args.fullPage === true || !!String(args.controlLabel || "").trim();
      if (browserCapture && (args.autoReveal === true || args.autoReveal === "true")) {
        return { ok: false, output: "", error: "autoReveal requires a standalone HTML viewport. For this capture, specify the relevant actions or omit autoReveal." };
      }
      if (ctx.openPath) {
        try {
          const liveUrl = isUrl ? rel : servedHtmlUrl || appUrl || await httpUrlForProjectFile(abs, ctx.root);
          const withRoute = liveUrl
            ? `${liveUrl}${locator.search || ""}${locator.hash || ""}`
            : "";
          if (withRoute) await ctx.openPath(withRoute);
        } catch {
          /* inspection still proceeds if Live cannot open */
        }
      }
      // Inspect the UI that was actually opened, independent of the language of the ask.
      const observeDesign = isUrl || isHtmlLivePath(abs) || !!appUrl;
      if (browserCapture) {
        if (!ctx.browsePage) {
          return {
            ok: false,
            output: "",
            error: standalone
              ? "Full-page or controlLabel inspection requires the browser adapter. Omit both for a natural HTML viewport."
              : "artifact inspection for URLs/images/PDFs requires the persistent browser adapter",
          };
        }
        try {
          // Actions used to be dropped silently on this path: inspect_artifact
          // with a URL ran nothing and reported no refusal.
          const urlActions = parseActionsDetailed(args.actions);
          const result = await ctx.browsePage({
            url: isUrl
              ? rel
              : servedHtmlUrl
                ? `${servedHtmlUrl}${locator.search || ""}${locator.hash || ""}`
                : appUrl
                  ? `${appUrl}${locator.search || ""}${locator.hash || ""}`
                  : pathToFileURL(abs).toString() + locator.search + locator.hash,
            outDir: path.join(ctx.root, ".clasp", "shots", ctx.runId, "artifact", crypto.randomUUID()),
            viewports: parseViewports(args.viewports),
            captureShots: true,
            ...(typeof args.fullPage === "boolean" ? { fullPage: args.fullPage } : standalone ? { fullPage: false } : {}),
            ...(observeDesign ? { observeDesign: true } : {}),
            sessionId: ctx.runId,
            ...(urlActions.actions.length ? { actions: urlActions.actions } : {}),
            ...(args.reload === true ? { reload: true } : {}),
            ...(typeof args.settleMs === "number" ? {settleMs: Math.max(0, Math.min(30000, args.settleMs))} : {}),
            focus: String(args.focus || "").trim() || undefined,
            controlLabel: String(args.controlLabel || "").trim() || undefined,
          });
          const actionTrace = {
            requestedFocus: String(args.focus || "").trim() || undefined,
            focusHit: result.focusHit,
            controlLabel: String(args.controlLabel || "").trim() || undefined,
            controlHit: result.controlHit,
            finalUrl: result.finalUrl,
            discoveredActions: result.actions || [],
          };
          const runtimeBlock = formatRuntimeBlock(result.runtime);
          const refused = [...urlActions.rejected, ...(result.refusedActions || [])];
          const effects = interactionEvidence(urlActions.actions, result.actionTrace, refused, result.actionPairs);
          return {
            ok: !(result.statusCode && result.statusCode >= 400) && (result.shots.length > 0 || !!result.text),
            ...(result.statusCode && result.statusCode >= 400 ? { error: "Artifact rendered an HTTP " + result.statusCode + " response" } : {}),
            output: [
              `ARTIFACT: ${result.title || rel}`,
              `CURRENT STATE: ${result.finalUrl}`,
              ...(servedHtmlUrl
                ? [
                    `SERVED APP: ${servedHtmlUrl} — inspected through the running dev server; the static ${rel} file is NOT the page the user sees.`,
                  ]
                : []),
              result.designPending || "",
              standalone && result.shots.length ? "For pixel detail, read_file on the current screenshot path returns a typed image ref for evidence_open." : "",
              `RENDER EVIDENCE:\n${result.shots.map((shot) => `- ${shot.viewport}: ${shot.path}` +
                (shot.fullPage ? (shot.truncated ? " (document height capped)" : " (full document)") : shot.note ? " — " + shot.note : "")).join("\n") || "- no screenshot"}`,
              ...(result.experience || "").split(/\r?\n/).filter(line =>
                /^stage (?:top|middle|bottom): (?:skipped unverified frame \(target \d+px, observed (?:\d+|NaN)px\)|capture failed)$/.test(line),
              ).slice(0, 3),
              runtimeBlock.trimEnd(),
              !result.shots.length ? "Text only. No rendered pixels were captured." : "",
              interactionSummary(effects),
              result.designObservation ? "RENDER SAMPLE (untrusted measurements, after actions):\n" + result.designObservation : "",
              devServerBlock,
              result.session?.note || "",
              result.actionTrace?.length
                ? `ACTION TRACE (see actionSubmitted for delivery, effect unassessed): ${JSON.stringify(result.actionTrace)}`
                : "",
              refused.length
                ? `REFUSED ACTIONS (not run — fix and retry if they matter): ${refused.join("; ")}`
                : "",
              `ACTION/STATE TRACE: ${JSON.stringify(actionTrace)}`,
              `VISIBLE TEXT/OUTLINE:\n${String(result.outline || result.text || "").slice(0, 12_000)}`,
              "A screenshot alone does not prove interaction. Relate observations to the original task criteria.",
            ]
              .filter(Boolean)
              .join("\n\n"),
            data: {
              shots: result.shots,
              renderCaptured: result.shots.length > 0 && !result.designPending,
              ...(result.designPending ? { designPending: result.designPending } : {}),
              interactionEvidence: effects,
              finalUrl: result.finalUrl,
              statusCode: result.statusCode,
              designObservation: result.designObservation,
              path: rel,
              browserState: actionTrace,
              runtime: result.runtime,
              ...devServerData,
              actionTrace: result.actionTrace || [],
              refusedActions: refused,
              session: result.session,
            },
          };
        } catch (err) {
          return { ok: false, output: "", error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (!ctx.capturePage) {
        return {
          ok: false,
          output: "",
          error: "HTML artifact inspection requires the render adapter",
        };
      }
      const vps = parseViewports(args.viewports);
      const parsedActions = parseActionsDetailed(args.actions);
      const actions = parsedActions.actions;
      // A refused step must be visible in the result: silently coercing it (the
      // old behaviour turned any unknown verb into a click) ran a different
      // action than the model asked for and hid the mistake.
      const refusedActions = parsedActions.rejected;
      const focus = String(args.focus ?? "").trim();
      if (focus) {
        actions.push({ type: "scroll", selector: focus });
      }
      const settleMs = typeof args.settleMs === "number" ? Math.max(0, Math.min(30000, args.settleMs)) : 2600;
      const autoReveal = args.autoReveal === true || args.autoReveal === "true";
      const taskTerms = autoReveal ? extractVerifyAskTerms(ctx.getTask?.() || "") : [];
      const displayPath = `${rel}${locator.search || ""}${locator.hash || ""}`;
      const inspectionHash = crypto.createHash("sha256")
        .update(fs.readFileSync(abs))
        .update(JSON.stringify({ rel: displayPath, viewports: vps, actions, autoReveal, settleMs }))
        .digest("hex")
        .slice(0, 12);
      // Live captures of the same revision may differ. Never overwrite evidence
      // referenced by an earlier inspection or comparison.
      const outDir = path.join(ctx.root, ".clasp", "shots", ctx.runId, inspectionHash, crypto.randomUUID());
      fs.mkdirSync(outDir, { recursive: true });
      try {
        const raw = await ctx.capturePage({
          htmlPath: abs,
          hash: locator.hash || undefined,
          search: locator.search || undefined,
          outDir,
          viewports: vps,
          actions,
          taskTerms,
          ...(observeDesign ? { observeDesign: true } : {}),
          autoReveal,
          settleMs,
          sessionId: ctx.runId,
          reload: args.reload === true,
        });
        const { shots, coverage, designObservation, actionTrace, runtime, session, actionPairs } = normalizeCaptureResult(raw);
        const effects = interactionEvidence(actions, actionTrace, refusedActions, actionPairs, vps);
        if (!shots.length) {
          return { ok: false, output: "", error: "capture produced no shots" };
        }
        const lines = shots.map((s) => {
          const note = s.note ? ` — ${s.note}` : "";
          return `- ${s.viewport}: ${s.path} (${s.width}×${s.height})${note}`;
        });
        lines.push("For pixel detail, read_file on the current screenshot path returns a typed image ref for evidence_open.");
        const before = ctx.getUiBeforeComparison?.();
        const beforeNorm = (before?.path || "").replace(/\\/g, "/");
        const beforePaths =
          before &&
          (beforeNorm === rel.replace(/\\/g, "/") ||
            beforeNorm === displayPath.replace(/\\/g, "/"))
            ? before.shotPaths.filter(Boolean).slice(0, 4)
            : [];
        const comparisonBlock = beforePaths.length
          ? [
              "## BEFORE / AFTER EVIDENCE",
              `BEFORE (${before!.path}):`,
              ...beforePaths.map((p) => `- ${p}`),
              `AFTER (${displayPath}):`,
              ...shots.map((s) => `- ${s.path}`),
              "Compare the actual pixels. A visible change is not automatically an improvement; " +
                "look for regressions and judge the result against the USER ask and served STANDARD.",
              "",
            ].join("\n")
          : "";
        const actionBlock = actionTrace?.length
          ? `ACTION/STATE TRACE: ${JSON.stringify(actionTrace)}\n\n`
          : "ACTION/STATE TRACE: none — do not claim interaction from screenshots.\n\n";
        const refusedBlock = refusedActions.length
          ? `REFUSED ACTIONS (not run — fix and retry if they matter): ${refusedActions.join("; ")}\n\n`
          : "";
        // Which state the shots describe is evidence, not decoration: a shot of
        // a continued page shows accumulated interaction state, a shot of a
        // fresh load does not. Without this line the two are indistinguishable.
        const sessionBlock = session?.note ? `${session.note}\n\n` : "";
        const coverageBlock = formatCoverageBlock(coverage, actions.length > 0);
        const runtimeBlock = formatRuntimeBlock(runtime);
        return {
          ok: true,
          output:
            `Captured ${shots.length} shot(s) of ${displayPath}:\n${lines.join("\n")}\n\n` +
            comparisonBlock +
            sessionBlock +
            actionBlock +
            interactionSummary(effects) +
            refusedBlock +
            runtimeBlock +
            (devServerBlock ? `${devServerBlock}\n\n` : "") +
            coverageBlock +
            (designObservation ? "RENDER SAMPLE (untrusted measurements, after actions):\n" + designObservation + "\n" : "") +
            "NOTE: screenshots prove visible state, not interaction. Judge against the original task. " +
            "Reconcile conflicting observations using artifact revision, viewport, timing and action state; do not assume either capture is authoritative. Action submission is not proof of the intended effect. " +
            "If no material user-facing gap remains, finish.",
          data: {
            shots,
            path: displayPath,
            renderCaptured: true,
            interactionEvidence: effects,
            coverage,
            designObservation,
            coverageGap: !!coverage?.gap,
            beforeShotPaths: beforePaths,
            actionTrace: actionTrace || [],
            refusedActions,
            runtime,
            ...devServerData,
            session,
          },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    semantics: {
      purpose: guidance,
      prerequisites: ["render/capture adapter", "a project artifact or URL"],
      authority: ["read", "process"],
      evidenceType: ["render", "browser-state"],
      sideEffects: ["process"],
      resultShape: "shots + coverage + actionTrace + runtime + session",
    },
    toolsets: ["core"],
  });
  const primary = registry.get("inspect_artifact");
  if (primary) {
    registry.register({
      ...primary,
      name: "verify_ui",
      availability: opts?.isAvailable,
      // The served description is rendered from `semantics.purpose`, so spreading
      // the canonical definition made this alias textually IDENTICAL to it: the
      // model saw two tools with the same 1 418-char description and the same
      // schema, which is a selection hazard for a weak model on top of the token
      // cost. The alias now states what it is.
      semantics: {
        ...primary.semantics,
        purpose: "Legacy alias of inspect_artifact. Same arguments. See tool_help for inspect_artifact.",
      },
      // Same validated contract, none of the duplicated prose. Types, `required`,
      // enums and bounds are untouched, so every call that was legal still is;
      // the full argument notes remain served with inspect_artifact.
      parameters: compactToolParameters(primary.parameters),
    });
  }
}

function formatRuntimeBlock(
  runtime:
    | {
        consoleCount: number;
        exceptionCount: number;
        failedLoadCount: number;
        messages?: Array<{ kind: string; text: string; source?: string }>;
      }
    | undefined,
): string {
  if (!runtime) return "";
  const { consoleCount, exceptionCount, failedLoadCount, messages } = runtime;
  if (!consoleCount && !exceptionCount && !failedLoadCount) {
    return "RUNTIME: 0 console errors · 0 uncaught · 0 failed loads\n\n";
  }
  const lines = [
    `RUNTIME: ${consoleCount} console error/warn · ${exceptionCount} uncaught · ${failedLoadCount} failed load(s)`,
  ];
  for (const m of (messages || []).slice(0, 8)) {
    const loc = m.source ? ` @ ${m.source}` : "";
    lines.push(`- [${m.kind}] ${m.text}${loc}`);
  }
  return `${lines.join("\n")}\n\n`;
}

function interactionSummary(result: ReturnType<typeof interactionEvidence>): string {
  if (!result.requested && !result.refused && !result.unaligned) return "";
  return "INPUT OBSERVATIONS (a changed frame or field does not prove the intended effect). " +
    JSON.stringify(result) + "\n\n";
}

function formatCoverageBlock(
  coverage: CaptureCoverage | undefined,
  hadExplicitActions: boolean,
): string {
  if (!coverage) return "";
  const bits: string[] = [];
  if (coverage.notes.length) {
    bits.push("## COVERAGE PROBE");
    for (const n of coverage.notes.slice(0, 8)) bits.push(`- ${n}`);
  }
  if (coverage.gap) {
    bits.push(
      "ADVISORY: a lexical probe found potentially hidden content; this is not an unmet task criterion.",
      "Decide whether it matters to the user's requested outcome. Source comments, CSS names and metadata need not appear on screen.",
      "If relevant, inspect the actual state; do not change the deliverable merely to satisfy this probe.",
    );
    if (coverage.suggestions.length && !hadExplicitActions) {
      bits.push("Suggested actions:");
      for (const s of coverage.suggestions.slice(0, 4)) {
        bits.push(
          `- { "type": "${s.type}", "selector": ${JSON.stringify(s.selector)} }` +
            (s.why ? ` // ${s.why}` : ""),
        );
      }
    }
  } else if (coverage.notes.some((n) => /after reveal|visible after/i.test(n))) {
    bits.push(
      "Check the action trace and compare the two captures. Their labels alone cannot establish a changed state.",
    );
  } else if (coverage.notes.some((n) => /off-view node/i.test(n))) {
    bits.push(
      "Below-the-fold content is not a delivery failure. Use a focused capture only when its visual details matter to an unresolved criterion.",
    );
  }
  /**
   * THE PAGE'S OWN SHAPE, IN THE MODEL'S OWN TEXT.
   *
   * `scrollMap` is measured by the capture for every artifact and it is the ONLY thing that tells the
   * model the page is taller than the viewport and where its sections actually sit. It reached `data`
   * but not this text — and a capability the reader never sees is not a capability: the model cannot
   * ask for "the places on the page" it was never told about. No new action, no refusal, nothing
   * required; it is the same shape as the coverage notes above.
   */
  const scrollMap = coverage.scrollMap;
  if (scrollMap && scrollMap.stops.length) {
    const views = scrollMap.viewportHeight > 0 ? Math.ceil(scrollMap.documentHeight / scrollMap.viewportHeight) : 0;
    bits.push(
      "## PAGE SCROLL MAP",
      `- document ${scrollMap.documentHeight}px tall against a ${scrollMap.viewportHeight}px viewport` +
        (views > 1 ? ` (about ${views} viewports of content)` : "") +
        `; every shot above is the TOP of the page unless its name says otherwise.`,
    );
    for (const stop of scrollMap.stops.slice(0, 8)) {
      bits.push(
        `- ${stop.label || stop.selector || "(unnamed)"} @ y=${Math.round(Number(stop.y) || 0)}px` +
          (stop.selector ? ` — selector ${JSON.stringify(stop.selector)}` : ""),
      );
    }
    bits.push(
      "If a criterion depends on a section the captured frame does not show, capture it as its own " +
        "section/state rather than judging the whole page from the top frame.",
    );
  }
  return bits.length ? `${bits.join("\n")}\n\n` : "";
}

/**
 * Exported so the loader-aware-capture check can drive the REAL formatter with a coverage object that
 * carries a scroll map — a source-text assertion would measure this file's spelling instead of what the
 * model is handed. Nothing else about the function changed.
 */
export { formatCoverageBlock };

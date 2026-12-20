// browse_page / research_page — Electron Chromium navigate + outline/text + optional shots.
// Token discipline inspired by agent-browser: prefer outline/text; screenshot only with intent.
// Primary look-at tool: research URLs and local project HTML — mirrors into CLASP Live sandbox.

import * as fs from "fs";
import { randomUUID } from "crypto";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  effectiveFetchAllowlist,
  normalizeResearchGate,
  ResearchGate,
  ResearchHologram,
} from "../research/hologram";
import {
  classifyResearchSource,
  discoverySurfaceNotice,
  discoveryUrl,
  galleryIdForUrl,
} from "../research/discovery";
import { resolveWithin } from "./fs";
import { httpUrlForProjectHtml } from "./open-preview";
import { interactionEvidence, Registry, ToolResult } from "./registry";
import { parseActionsDetailed } from "../browser/action-contract";
import { DESIGN_OBSERVATION_LIMIT } from "../research/design-observation";
import {
  formatBrowseReport,
  sanitizeBrowseGrep,
  sanitizeBrowseSelect,
} from "./browse-extract";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export type BrowseMode = "text" | "shot" | "both";

export function normalizeBrowseMode(raw: unknown): BrowseMode {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "shot" || s === "screenshot" || s === "vision") return "shot";
  if (s === "both" || s === "all") return "both";
  return "text";
}

/** Resolve url / project-relative path / absolute file into a loadable target + Live mirror URL. */
export async function resolveBrowseTarget(
  raw: string,
  root: string,
): Promise<{ loadUrl: string; mirrorUrl: string; display: string; isRemote: boolean }> {
  const input = raw.trim();
  if (/^https?:\/\//i.test(input)) {
    return { loadUrl: input, mirrorUrl: input, display: input, isRemote: true };
  }

  const localInput = (() => {
    if (!/^file:/i.test(input)) return input.split(/[?#]/, 1)[0];
    try {
      return fileURLToPath(input);
    } catch {
      throw new Error(`path escapes the project root: ${input}`);
    }
  })();
  const localSuffix = /^file:/i.test(input) ? "" : input.slice(localInput.length);

  let abs: string;
  try {
    abs = resolveWithin(root, localInput);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`local browse target not found: ${input}`);
  }

  const http = await httpUrlForProjectHtml(abs, root);
  if (http) {
    return {
      loadUrl: http + localSuffix,
      mirrorUrl: http + localSuffix,
      display: path.relative(root, abs) || abs,
      isRemote: false,
    };
  }
  const fileUrl = pathToFileURL(abs).href;
  return {
    loadUrl: fileUrl,
    mirrorUrl: fileUrl,
    display: path.relative(root, abs) || abs,
    isRemote: false,
  };
}

export function registerBrowseTools(
  registry: Registry,
  opts?: {
    getGate?: () => ResearchGate;
    getRoot?: () => string;
    getConfigAllowlist?: () => string[];
    isAvailable?: () => boolean;
  },
): void {
  registry.register({
    name: "browse_page",
    availability: opts?.isAvailable,
    description:
      "PRIMARY look-at tool — open ONE deliberate http(s) URL or local project HTML/file in CLASP Chromium. " +
      "Returns a compact DOM tag map first, then outline/text with huge data URIs collapsed. " +
      "Editor sources (CodePen HTML/CSS/JS, CodeMirror) are saved on disk — read_file only the pane you will reconstruct. " +
      "Use grep=literal or select=CSS to pull a slice instead of dumping the page into thoughts. " +
      "Use for research pages AND to visually/text-inspect local UI (paths like index.html). " +
      "Mirrors the same URL into the CLASP Live sandbox so the user sees what you look at. " +
      "Never launch Chrome/Edge via run_command. Prefer this over read_file when you need rendered layout, " +
      "links, or shots (local VL: mode=shot|both is cheap). " +
      "open_preview = show the user without inspecting; inspect_artifact = evidence-producing review tied to the task criteria. " +
      "Use mode=text for tags, outline and text without screenshots. " +
      "mode=shot|both (default both) includes PNGs and element-level measurements of layout, type, surfaces, media and motion. " +
      "Shot mode also measures scroll stages, active animations and scroll-linked style changes (EXPERIENCE PROBE), and can open a visible assisted-inspect surface where the user clicks focused elements for this exact URL (assisted=true). " +
      "Remote http(s) needs approval. Gated mode requires approved hosts.",
    parameters: {
      type: "object",
      properties: {
        settleMs: {
          type: "integer", minimum: 0, maximum: 30000,
          description: "Real wait after navigation before observation, 0–30000ms. For entrance animations use their known duration plus delay; repeated navigation otherwise restarts the same early frame. No CSS is changed.",
        },
        url: {
          type: "string",
          description:
            "http(s) URL or a path inside this project (e.g. index.html). Local files outside the project root are refused.",
        },
        mode: {
          type: "string",
          description:
            "text (outline+text, no shots) | shot (PNGs + short text) | both (default: text+outline+PNGs)",
        },
        focus: {
          type: "string",
          description:
            "optional CSS selector or section/label to scroll into view before a shot (e.g. '.mark', 'Use Cases')",
        },
        viewports: {
          type: "array",
          items: { type: "string" },
          description:
            "only for shot/both: 'wide' and/or 'narrow'. Default one wide shot — do not request both unless needed",
        },
        fullPage: {
          type: "boolean",
          description:
            "shot/both only: capture the WHOLE document, not just the first viewport (default true). " +
            "Pass false for a deliberate above-the-fold frame. The shot reports its own document height, " +
            "and `truncated: true` when the frame was capped.",
        },
        question: {
          type: "string",
          description: "why this URL (echoed in result) — forces intentional navigation",
        },
        grep: {
          type: "string",
          description:
            "literal substring to search in tags/text/source panes — returns short windows, not the whole page",
        },
        select: {
          type: "string",
          description:
            "CSS selector to pull matching outerHTML slices (saved on disk). Use after the tag map, not as a first dump.",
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
            "Ordered real interactions to perform after the page loads, before it is read (max 8): forms, keyboards, " +
            "menus and disclosures are drivable, and waitFor replaces a guessed settleMs with a condition. Clicks and " +
            "hovers use a real pointer at the element's centre. Declaring actions also continues this run's live page " +
            "instead of reloading it, so a multi-step flow can be observed across several calls. An unknown verb or a " +
            "missing required field is refused with its reason, never silently replaced by a different action.",
        },
        reload: {
          type: "boolean",
          description:
            "Force a fresh load. By default a read re-loads the page (it must reflect the page as it is now), while a " +
            "call that declares actions continues the live page. Set reload=true to start over deliberately.",
        },
        assisted: {
          type: "boolean",
          description:
            "Open a visible CLASP inspect surface on this page. The user can click elements; each selection is captured " +
            "with its measured styles and a local crop and tagged to this exact URL. Use when the user wants to point at " +
            "specific elements during research; wait for the user to press DONE.",
        },
        assistedTimeoutMs: {
          type: "integer",
          minimum: 15000,
          maximum: 300000,
          description: "assisted mode: how long to wait for the user, default 120000ms.",
        },
      },
      required: ["url"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const url = str(args.url);
      if (!url) return { ok: false, output: "", error: "url is empty" };
      if (!ctx.browsePage) {
        return {
          ok: false,
          output: "",
          error: "browse_page unavailable: browser capture is not wired in this host",
        };
      }

      let resolved: Awaited<ReturnType<typeof resolveBrowseTarget>>;
      try {
        resolved = await resolveBrowseTarget(url, ctx.root);
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Screenshots were decided ONLY by the model's `mode` argument, and an omitted mode silently
      // meant `text`. MEASURED (`run_example_02260c`): a design ask browsed two award-winning
      // portfolio sites with no mode, so the model judged how they look from rendered text alone —
      // and then redesigned the hero from that. Appearance is the one thing text cannot carry and
      // the one thing a screenshot cannot be reconstructed from later, so an unstated mode now
      // captures. Pass mode=text explicitly to skip the shot for non-visual reading.
      const modeStated = String(args.mode ?? "").trim().length > 0;
      const mode: BrowseMode = modeStated ? normalizeBrowseMode(args.mode) : "both";
      const focus = str(args.focus);
      const captureShots = mode === "shot" || mode === "both";
      if (resolved.isRemote) {
        const gate = normalizeResearchGate(opts?.getGate?.() ?? "ungated");
        if (gate === "gated") {
          let approvedHosts: string[] = [];
          try {
            if (opts?.getRoot) {
              const h = await ResearchHologram.open(opts.getRoot());
              approvedHosts = h.approvedHosts();
              h.close();
            }
          } catch {
            approvedHosts = [];
          }
          const list = effectiveFetchAllowlist({
            gate,
            configAllowlist: opts?.getConfigAllowlist?.() ?? [],
            approvedHosts,
          });
          let host = "";
          try {
            host = new URL(resolved.loadUrl).hostname.toLowerCase();
          } catch {
            return { ok: false, output: "", error: `invalid URL: ${url}` };
          }
          if (!list.length) {
            return {
              ok: false,
              output: "",
              error:
                "research is GATED and no hosts are approved yet. " +
                "research_source_propose → research_source_set_status(approved), then browse_page.",
            };
          }
          if (!list.includes(host)) {
            return {
              ok: false,
              output: "",
              error:
                `host ${host} is not an approved research source (gated). ` +
                `Approved: [${list.join(", ")}]. Propose+approve first.`,
            };
          }
        }
        const decision = await ctx.approval({
          tool: "browse_page",
          args: { url: resolved.loadUrl, mode, ...(focus ? { focus } : {}) },
          summary: `browse ${resolved.loadUrl} (${mode}${focus ? `, focus=${focus}` : ""})`,
          reason: captureShots
            ? "navigates Chromium + intentional screenshot (mirrored in Live sandbox)"
            : "navigates Chromium for rendered text/outline; mirrors in Live sandbox",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "browse_page denied by user" };
        }
      }

      let viewports: string[] = [];
      if (captureShots) {
        viewports = Array.isArray(args.viewports)
          ? args.viewports.map(String).filter((v) => v === "wide" || v === "narrow")
          : ["wide"];
        if (!viewports.length) viewports.push("wide");
        // Hard cap: one viewport unless the agent explicitly asked for both.
        if (viewports.length > 1 && !(Array.isArray(args.viewports) && args.viewports.length > 1)) {
          viewports = ["wide"];
        }
        if (viewports.length > 2) viewports = viewports.slice(0, 2);
      }

      const outDir = path.join(
        ctx.root,
        ".clasp",
        "runs",
        ctx.runId,
        "browse",
        String(Date.now()) + "-" + randomUUID(),
      );
      fs.mkdirSync(outDir, { recursive: true });

      try {
        const select = sanitizeBrowseSelect(args.select);
        const grep = sanitizeBrowseGrep(args.grep);
        const parsedActions = parseActionsDetailed(args.actions);
        const page = await ctx.browsePage({
          url: resolved.loadUrl,
          outDir,
          viewports,
          sessionId: ctx.runId,
          captureShots,
          ...(captureShots ? { observeDesign: true } : {}),
          ...(typeof args.fullPage === "boolean" ? { fullPage: args.fullPage } : {}),
          ...(parsedActions.actions.length ? { actions: parsedActions.actions } : {}),
          ...(args.reload === true ? { reload: true } : {}),
          ...(args.assisted === true ? { assisted: true } : {}),
          ...(typeof args.assistedTimeoutMs === "number"
            ? { assistedTimeoutMs: Math.max(15000, Math.min(300000, Math.floor(args.assistedTimeoutMs))) }
            : {}),
          ...(typeof args.settleMs === "number" ? { settleMs: Math.max(0, Math.min(30000, args.settleMs)) } : {}),
          ...(focus ? { focus } : {}),
          ...(select ? { select } : {}),
          ...(grep ? { grep } : {}),
        });
        // Mirror after browse returns so a hung capture cannot stall while Live already opened.
        let mirrored = false;
        if (
          ctx.openPath &&
          (/^https?:\/\//i.test(resolved.mirrorUrl) || /^file:/i.test(resolved.mirrorUrl))
        ) {
          try {
            const err = await ctx.openPath(resolved.mirrorUrl);
            mirrored = !err;
          } catch {
            mirrored = false;
          }
        }
        const question = str(args.question);
        const shotLines = (page.shots || []).map(
          (s) =>
            `- ${s.viewport}: ${s.path} (${s.width}×${s.height})` +
            // What the frame COVERS, not just its pixel size: a hero frame and a whole-document frame
            // are the difference between judging a page and judging its top.
            (s.fullPage
              ? ` — full document (measured height ${s.documentHeight ?? s.height}px${s.truncated ? ", capped: the frame stops above the document bottom" : ""})`
              : s.note ? ` — ${s.note}` : " — viewport only"),
        );
        const outline = String(page.outline || "").trim();
        const designProbe = String(page.designProbe || "").trim();
        const designObservation = captureShots ? String(page.designObservation || "").trim().slice(0, DESIGN_OBSERVATION_LIMIT) : "";
        const actions = Array.isArray(page.actions) ? page.actions.slice(0, 90) : [];
        const actionLines = actions.map((action, index) => {
          const target = action.href
            ? ` -> ${action.href}`
            : " (rendered control; research_walk may activate only a tightly allowlisted read-only dismissal/disclosure)";
          return `${index + 1}. [${action.kind}] ${JSON.stringify(action.label)}${target}`;
        });
        const focusNote =
          focus && page.focusHit === false
            ? `Focus "${focus}" not found — shot may be hero/top of page.`
            : focus && page.focusHit
              ? `Focused region matched: "${focus}".`
              : null;

        /**
         * WHAT KIND OF PAGE THIS IS — decided mechanically from the page itself, then stated to the
         * model at the moment it is holding the result.
         *
         * MEASURED (`run_example_75b74c`): a design-reference search led with the Awwwards gallery
         * index, and the run's "research" was that index's preview cards. Nothing downstream could
         * tell an index from a source, so nothing refused it. `../research/discovery` classifies the
         * page (external-site link count, prose volume, gallery/index URL shape) and the notice below
         * hands over the candidates it points at plus the depth bar for reading them.
         */
        const documentUrl = page.finalUrl || resolved.loadUrl || url;
        const classification = classifyResearchSource({
          url: documentUrl,
          title: page.title,
          text: page.text,
          // A dense gallery can put project links after the displayed action list.
          links: (page.actions || []).slice(0, 256).map((action) => ({
            href: action.href,
            label: action.label,
            sameOrigin: action.sameOrigin,
          })),
        });
        const statusCode = page.statusCode;
        const httpFailure = statusCode !== undefined && statusCode >= 400 && statusCode <= 599;
        const start = discoveryUrl(resolved.loadUrl);
        const final = discoveryUrl(documentUrl);
        const sameOrigin = !!start && !!final && start.origin === final.origin;
        const discovery = resolved.isRemote && !httpFailure && start && final &&
          (classification.kind === "listing" || classification.surface === "entry");
        // A recognised gallery redirect can expose same-origin entries on its
        // final page. Its outbound sites never inherit the requested venue.
        const details = discovery && (sameOrigin || (galleryIdForUrl(start.href) && classification.galleryId))
          ? classification.detailLinks || [] : [];
        const sites = discovery && sameOrigin ? classification.candidates : [];
        const discoveryBlock = discovery ? discoverySurfaceNotice({
          url: documentUrl, classification: { ...classification, candidates: sites, detailLinks: details },
        }) : "";
        return {
          ok: !httpFailure,
          ...(httpFailure ? { error: "HTTP " + statusCode + " loading the main document. The error page cannot substantiate the requested source." } : {}),
          output:
            formatBrowseReport({
              mode,
              captureShots,
              question: question || undefined,
              url,
              display: resolved.display,
              finalUrl: page.finalUrl,
              statusCode,
              title: page.title,
              mirrored,
              // Keep leads before the potentially long DOM, layout and interaction traces.
              focusNote: [page.designPending, focusNote, discoveryBlock].filter(Boolean).join("\n\n"),
              outline,
              actionLines,
              shotLines,
              text: page.text,
              tags: page.tags,
              designProbe: designProbe || undefined,
              designObservation: designObservation || undefined,
              experience: String(page.experience || "").trim() || undefined,
              assisted: String(page.assisted || "").trim() || undefined,
              panes: page.panes,
              selectHits: page.selectHits,
              grepHits: page.grepHits,
              select: select || undefined,
              grep: grep || undefined,
              runtime: page.runtime,
              actionTrace: page.actionTrace,
              refusedActions: page.refusedActions?.length
                ? [...parsedActions.rejected, ...page.refusedActions]
                : parsedActions.rejected,
              sessionNote: page.session?.note,
            }),
          data: {
            url,
            // Stable project-relative evidence target for local artifacts.
            // Completion freshness must not infer this back from a localhost
            // port or file URL.
            path: resolved.isRemote ? undefined : resolved.display.replace(/\\/g, "/"),
            loadUrl: resolved.loadUrl,
            finalUrl: page.finalUrl,
            ...(statusCode ? { statusCode } : {}),
            title: page.title,
            mode,
            focus: focus || undefined,
            focusHit: page.focusHit,
            outline,
            tags: page.tags,
            actions,
            panes: page.panes,
            selectHits: page.selectHits,
            grepHits: page.grepHits,
            shots: page.shots || [],
            evidenceKind: captureShots && !page.designPending ? "render" : "browser-state",
            ...(page.designPending ? { designPending: page.designPending } : {}),
            ...(captureShots && designProbe ? { designProbe: designProbe.slice(0, 6000) } : {}),
            ...(designObservation ? { designObservation } : {}),
            experience: String(page.experience || "").trim() || undefined,
            assisted: String(page.assisted || "").trim() || undefined,
            textChars: page.text.length,
            outDir,
            mirrored,
            select: select || undefined,
            grep: grep || undefined,
            runtime: page.runtime,
            interactionTrace: page.actionTrace,
            interactionEvidence: interactionEvidence(parsedActions.actions, page.actionTrace,
              [...parsedActions.rejected, ...(page.refusedActions || [])], page.actionPairs),
            refusedActions: [...parsedActions.rejected, ...(page.refusedActions || [])],
            browserSession: page.session,
            // The surface this page actually is, and (for an index) the candidate sites it named.
            // Recorded by the loop so a run that read only indices cannot claim reference research.
            researchSource: {
              kind: classification.kind, reason: classification.reason,
              ...(classification.galleryId ? { galleryId: classification.galleryId } : {}),
              ...(classification.surface ? { surface: classification.surface } : {}),
            },
            ...(sites.length ? { discoveryCandidates: sites.map(candidate => candidate.url) } : {}),
            ...(details.length ? { discoveryDetailLinks: details.map(link => link.href) } : {}),
          },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: `browse_page failed: ${err instanceof Error ? err.message : String(err)}`,
          data: { browseFailed: true },
        };
      }
    },
    toolsets: ["core", "web"],
    tier: "network",
  });

  registry.register({
    name: "research_page",
    availability: opts?.isAvailable,
    description:
      "Convenience: browse_page with a focus question. Same modes (default both), Live mirror, and approval rules.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        question: { type: "string" },
        mode: { type: "string", description: "text | shot | both (default both)" },
        focus: { type: "string" },
        grep: { type: "string" },
        select: { type: "string" },
        actions: {
          type: "array",
          items: { type: "object" },
          description: "same ordered interactions as browse_page",
        },
        reload: { type: "boolean" },
        viewports: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["url"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const browse = registry.get("browse_page");
      if (!browse) return { ok: false, output: "", error: "browse_page not registered" };
      return browse.handler(
        {
          url: args.url,
          question: args.question,
          mode: args.mode,
          focus: args.focus,
          grep: args.grep,
          select: args.select,
          actions: args.actions,
          reload: args.reload,
          viewports: args.viewports,
        },
        ctx,
      );
    },
    toolsets: ["core", "web"],
    tier: "network",
  });
}

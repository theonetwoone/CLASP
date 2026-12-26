// Engine host — the thin Electron adapter over EngineSession. Owns: the
// project-root resolution/persistence (~/.clasp/desktop.json), the folder
// picker, event fan-out to the renderer, the permission round-trip (pending
// map keyed by the loop's permission-event id), and the clasp:rpc dispatcher.

import { app, dialog, ipcMain, BrowserWindow, shell, screen } from "electron";
import { cancelLaptopLink, runtimeIsChanging } from "../core/integrations/clasped";
import { laptopAddress } from "../core/integrations/laptop-link";
import { cancelSetup, desktopKit, setupBusy, startSetup } from "../core/integrations/clasped-setup";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { normalizeAttachments } from "../core/agent/attachments";
import { CapsuleRefSchema, GoalIdSchema, IntegrationRpcRequestSchema, RunOptionsSchema } from "../core/kernel/contracts";
import { integrationManager } from "../core/integrations/manager";
import { stopDesktopSessions } from "../core/integrations/windows-desktop";
import { saveDesktopSecret, clearExtraSecret } from "../core/secure-secrets";
import { annotateEvent, EngineEvent } from "../core/events";
import { ApprovalDecision, ApprovalRequest } from "../core/tools/registry";
import { captureHtmlShots } from "./capture-html";
import { renderNativeReport } from "./render-report";
import { browsePageElectron, destroyBrowserSession } from "./browse-page";
import { EngineSession, PREVIEW_DATA_OPEN, PREVIEW_DATA_CLOSE } from "./engine-session";
import { checkForUpdates, downloadUpdate, updateProgress, cancelUpdate, installUpdate, getUpdateSettings, saveUpdateSettings } from "./update-service";
import { createDevSelfTestHandler } from "./dev-selftest";
import { IdeHost } from "./ide-host";
import { openInAppPreview } from "./preview-window";
import { openPinterestInspiration } from "./inspiration-picker";
import { closeImageStudio, openImageStudio as openImageStudioWindow } from "./image-studio";
import { ensureProjectGitRepo } from "../core/tools/git";
import { clearEnvironmentProbeCache } from "../core/context/environment";
import { listWorkspaceMentions } from "../core/workspace/mentions";
import { mcpMentionItems, pentestMentionItems } from "../core/mcp/mentions";
import {
  closeViewerWindow,
  isPreviewEditor,
  isViewerWindowOpen,
  openViewerUrl,
  showOrReloadLive,
  getLastViewerSession,
  presentViewerWindow,
  pushViewerReasoning,
  reloadViewerWindow,
  resetViewerProject,
  resetViewerSession,
  toggleViewerWindow,
} from "./viewer-window";
import {
  httpUrlForProjectFile,
  isHtmlLivePath,
  isVisualLivePath,
  listPresentableFiles,
  getProjectAppUrl,
} from "../core/tools/open-preview";
import { detectProjectLocalApp, normalizeLiveAddress } from "../core/tools/live-address";
import { resolveWithin } from "../core/tools/fs";
import {
  closeContextCapsule,
  isContextCapsuleOpen,
  presentContextCapsule,
  pushContextCapsuleSnapshot,
} from "./context-capsule-window";
import {
  closeResultBubble,
  presentResultBubble,
  setBubbleOpenLiveHandler,
} from "./result-bubble";
import { webSearchBrowserElectron } from "./web-search-browser";
import { blindBenchmarkProjectPath, loadPreparedBenchmarkRun } from "./mcp-benchmark";
import {
  ClaspMcpBridge,
  DEFAULT_MCP_PORT,
  CLASP_MCP_BRIDGE_TOOLS,
  buildMcpHandoffPrompt,
  type ClaspMcpHandlers,
  type ClaspMcpStatus,
} from "./mcp-server";

type RpcParams = Record<string, unknown>;

type PreviewTarget = { projectRoot: string; runId: string };
type PreviewAction = "draft" | "steer" | "run";
type PreviewReply = { ok: boolean; action?: PreviewAction; error?: string };

function previewEditText(input: RpcParams): string {
  const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
  if (!instruction || instruction.length > 12_000) throw new Error("Provide an edit request of up to 12,000 characters.");
  if (typeof input.context !== "string" || input.context.length > 48_000) throw new Error("Select fewer elements or edits.");
  let context: unknown;
  try { context = JSON.parse(input.context); }
  catch { throw new Error("Invalid selection data. Select the element again."); }
  if (!context || typeof context !== "object") throw new Error("Missing selection data.");
  // Keep the user's request separate from quoted page data. Escape characters
  // that otherwise activate CLASP's textual tool grants or workspace mentions.
  const quoted = JSON.stringify(context, (key, value) =>
    /^(?:html|innerHTML|outerHTML|inputValue|formValue|password|cookies?|authorization)$/i.test(key) ? undefined : value)
    .replace(/@/g, "\\u0040").replace(/\[(?=ENABLE TOOL:|\/?CLASP_PREVIEW_DATA\])/gi, "\\u005b")
    .replace(/[\u2028\u2029]/g, " ");
  if (quoted.length > 48_000) throw new Error("Select fewer elements or edits.");
  const text = instruction + "\n\n" + PREVIEW_DATA_OPEN + quoted + PREVIEW_DATA_CLOSE;
  if (input.runId && text.length > 8_000) {
    throw new Error("Live steering is limited to 8,000 characters including selection data. Select fewer changes or shorten the request.");
  }
  return text;
}

function isAppFrame(win: BrowserWindow | null, event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    win.webContents.getURL().split("#")[0] === pathToFileURL(path.join(app.getAppPath(), "src", "renderer", "index.html")).href;
}

function parseEmbeddingRelationReceipt(value: unknown):
  | { providerId: string; fingerprint: string; similarity: number }
  | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const providerId = String(row.providerId ?? "").trim();
  const fingerprint = String(row.fingerprint ?? "").trim();
  const similarity = Number(row.similarity);
  return providerId && fingerprint && Number.isFinite(similarity)
    ? { providerId, fingerprint, similarity }
    : undefined;
}

const NORMAL_MIN_WIDTH = 880;
const NORMAL_MIN_HEIGHT = 600;
const MCP_COMPACT_WIDTH = 208;
const MCP_COMPACT_HEIGHT = 292;
const ASSISTANT_COMPACT_WIDTH = 220;
const ASSISTANT_COMPACT_HEIGHT = 360;

function desktopStateFile(): string {
  return path.join(os.homedir(), ".clasp", "desktop.json");
}

interface DesktopState {
  projectRoot?: string;
  baselineDir?: string;
  /** Last folder used for FILE/FOLDER ingest pickers (~/.clasp/desktop.json). */
  lastIngestDir?: string;
  /** Last concrete source path (file, folder, or left empty for URLs). */
  lastIngestSource?: string;
  /** Password-gated developer tools (ctx export, etc.). */
  developerModeEnabled?: boolean;
  /**
   * When true, opening/picking a project folder runs `git init` (+ soft initial
   * commit) if `.git` is missing — so git_diff/status work in that workspace.
   */
  initGitOnOpen?: boolean;
}

function loadDesktopState(): DesktopState {
  try {
    return JSON.parse(fs.readFileSync(desktopStateFile(), "utf8")) as DesktopState;
  } catch {
    return {};
  }
}

function loadPersistedRoot(): string | null {
  const raw = loadDesktopState();
  if (raw.projectRoot && fs.existsSync(raw.projectRoot)) return raw.projectRoot;
  return null;
}

function persistDesktopState(patch: DesktopState): void {
  try {
    const file = desktopStateFile();
    const merged = { ...loadDesktopState(), ...patch };
    if (!patch.baselineDir && "baselineDir" in patch) delete merged.baselineDir;
    if (!patch.lastIngestDir && "lastIngestDir" in patch) delete merged.lastIngestDir;
    if (!patch.lastIngestSource && "lastIngestSource" in patch) delete merged.lastIngestSource;
    if (patch.developerModeEnabled === false) delete merged.developerModeEnabled;
    if (patch.initGitOnOpen === false) delete merged.initGitOnOpen;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(merged, null, 2));
  } catch {
    // Persistence is a convenience — never fatal.
  }
}

const DEVELOPER_UNLOCK_PASSWORD = "2402";

function isDeveloperModeEnabled(): boolean {
  return !!loadDesktopState().developerModeEnabled;
}

/** Directory the next FILE/FOLDER ingest picker should open in.
 *  Global last-ingest folder wins over the project root so a new workdir
 *  still opens the capsule source library the user last used. */
function resolveIngestBrowseDir(hintPath?: string, projectRoot?: string): string | undefined {
  const tryDir = (p: string | undefined): string | undefined => {
    const raw = String(p || "").trim();
    if (!raw || /^https?:\/\//i.test(raw)) return undefined;
    try {
      if (fs.existsSync(raw)) {
        const st = fs.statSync(raw);
        return st.isDirectory() ? raw : path.dirname(raw);
      }
      const parent = path.dirname(raw);
      if (parent && parent !== raw && fs.existsSync(parent)) return parent;
    } catch {
      /* ignore */
    }
    return undefined;
  };
  const desk = loadDesktopState();
  const globalDir = tryDir(desk.lastIngestDir) || tryDir(desk.lastIngestSource);
  const hintDir = tryDir(hintPath);
  const rootDir = tryDir(projectRoot);

  // Hint only if the user pointed at a real path that is not just the project cwd.
  if (hintDir && (!rootDir || path.resolve(hintDir) !== path.resolve(rootDir))) {
    return hintDir;
  }
  if (globalDir) return globalDir;
  if (hintDir) return hintDir;
  return undefined;
}

function rememberIngestBrowse(sourcePath: string): void {
  const raw = String(sourcePath || "").trim();
  if (!raw || /^https?:\/\//i.test(raw)) return;
  let dir: string | undefined;
  try {
    if (fs.existsSync(raw)) {
      const st = fs.statSync(raw);
      dir = st.isDirectory() ? raw : path.dirname(raw);
    } else {
      const parent = path.dirname(raw);
      if (parent && parent !== raw && fs.existsSync(parent)) dir = parent;
    }
  } catch {
    /* ignore */
  }
  const patch: DesktopState = { lastIngestSource: raw };
  if (dir) patch.lastIngestDir = dir;
  persistDesktopState(patch);
}

function persistRoot(root: string): void {
  persistDesktopState({ projectRoot: root });
}

/** Project root from argv: --project <dir> or first existing directory arg. */
export function parseProjectRootFromArgv(argv: string[] = process.argv): string | null {
  const args = argv.slice();
  const flagIndex = args.indexOf("--project");
  if (flagIndex >= 0 && args[flagIndex + 1]) {
    const candidate = path.resolve(args[flagIndex + 1]);
    if (fs.existsSync(candidate)) return candidate;
  }
  // Skip electron binary, app path (`.`), and switches.
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i] || "");
    if (!a || a === "." || a.startsWith("-")) continue;
    if (a === "--project") {
      i += 1;
      continue;
    }
    // Skip the electron / packaged exe path and the app entry.
    if (/\.(exe|js|asar)$/i.test(a) && !fs.existsSync(a + path.sep) && fs.existsSync(a) && !fs.statSync(a).isDirectory()) {
      continue;
    }
    try {
      const candidate = path.resolve(a);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Project root precedence: --project / folder argv > last-used > Documents. */
function resolveProjectRoot(): string {
  return parseProjectRootFromArgv(process.argv) ?? loadPersistedRoot() ?? app.getPath("documents");
}

export class EngineHost {
  emergencyStop(): void { this.session.cancel(); void stopDesktopSessions(); try { this.ide.dispose(); } catch { /* old code must keep working */ } }
  private win: BrowserWindow | null = null;
  private session: EngineSession;
  /** IDE mode backend (watcher, fs/git/search RPCs, terminals) — see ide-host.ts. */
  private ide: IdeHost;
  private mcp = new ClaspMcpBridge();
  /** Bounds to restore when leaving MCP compact HUD. */
  private savedWindowBounds: Electron.Rectangle | null = null;
  /** Bounds before maximize — frameless restore fallback. */
  private savedRestoreBounds: Electron.Rectangle | null = null;
  private windowCompact = false;
  private compactProfile: "mcp" | "assistant" = "mcp";
  private compactClampTimer: ReturnType<typeof setTimeout> | null = null;
  /** permission-event id → resolve; resolved by permissionRespond rpc. */
  private pendingPermissions = new Map<string, (decision: ApprovalDecision) => void>();
  /** Write call id → watched path. Reload only after the successful tool
   * result, never while a file is still being replaced on disk. */
  private pendingViewerWrites = new Map<string, { path: string; tool: string }>();
  /** The loop emits 'permission requested' synchronously right before it
   *  awaits the approval callback — correlate by recency. */
  private lastRequestedPermissionId: string | null = null;
  /** Capsule push coalescing: last push time, trailing timer, and the last pushed signature. */
  private static readonly CAPSULE_PUSH_INTERVAL_MS = 700;
  private capsulePushAt = 0;
  private capsulePushTimer: ReturnType<typeof setTimeout> | null = null;
  private capsulePushSignature = "";
  private capsulePushCount = 0;
  private capsulePushSkipped = 0;

  constructor() {
    const root = resolveProjectRoot();
    persistRoot(root);
    setBubbleOpenLiveHandler((url) => {
      openViewerUrl(url);
    });
    this.session = new EngineSession({
      isInstallingUpdate:()=>updateProgress().installing,
      projectRoot: root,
      emit: (event) => this.onEngineEvent(event),
      askPermission: (req) => this.requestPermission(req),
      capturePage: captureHtmlShots,
      renderReport: renderNativeReport,
      browsePage: browsePageElectron,
      releaseRunBrowser: destroyBrowserSession,
      webSearchBrowser: webSearchBrowserElectron,
      getCurrentPreviewPath: () => getLastViewerSession().previewPath,
      openPath: async (target: string) => {
        if (/^https?:\/\//i.test(target) || /^file:/i.test(target)) {
          try {
            // Live sandbox Viewer — extract filename from URL as watch hint.
            let previewPath = "";
            try {
              const u = new URL(target);
              previewPath = decodeURIComponent(u.pathname.replace(/^\/+/, "")) || "";
            } catch {
              /* ignore */
            }
            showOrReloadLive(target, previewPath);
            return "";
          } catch (err) {
            try {
              openInAppPreview(target);
              return "";
            } catch {
              try {
                await shell.openExternal(target);
                return "";
              } catch {
                return err instanceof Error ? err.message : String(err);
              }
            }
          }
        }
        return shell.openPath(target);
      },
    });
    this.ide = new IdeHost({
      getRoot: () => this.session.getProjectRoot(),
      emit: (event) => this.emitIdeEvent(event),
    });
  }

  /** Push an IDE-mode event to the renderer; no-op without a live window. */
  private emitIdeEvent(event: Record<string, unknown>): void {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      this.win.webContents.send("clasp:ide-event", event);
    } catch {
      /* the window may be tearing down mid-send */
    }
  }

  /** Start MCP bridge if config.mcpServerEnabled (call after app ready). */
  async bootMcpFromConfig(): Promise<void> {
    try {
      const cfg = this.session.getConfig();
      if (cfg.mcpServerEnabled) {
        await this.syncMcpBridge(true);
      }
      await this.session.refreshMcpClientConnections();
    } catch (err) {
      console.warn(
        "[clasp] MCP boot failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Explicit development launch path. Starts the localhost bridge and grants
   * project-scoped control for this process only; neither setting is persisted.
   * Project changes still clear the grant in EngineSession.
   */
  async bootMcpDeveloperMode(): Promise<ClaspMcpStatus> {
    this.session.saveMcpServer({ fullControl: true });
    const status = await this.syncMcpBridge(true);
    await this.session.refreshMcpClientConnections();
    console.warn(
      `[clasp] DEV MCP PROJECT CONTROL active for ${this.session.getProjectRoot()} ` +
        `(localhost only; process-ephemeral)`,
    );
    return status;
  }

  private mcpHandlers(): ClaspMcpHandlers {
    const s = this.session;
    const wrap = async <T>(
      label: string,
      hint: string,
      fn: () => Promise<T> | T,
    ): Promise<T> => {
      this.onEngineEvent(
        annotateEvent("status", {
          message: `MCP · ${label}`,
          mascotHint: hint,
          mcp: true,
        }),
      );
      try {
        const out = await fn();
        this.onEngineEvent(
          annotateEvent("status", {
            message: s.isMcpFullControl()
              ? "MCP · DEV PROJECT CONTROL active"
              : "MCP bridge listening",
            mascotHint: "idle",
            mcp: true,
            mcpIdle: true,
          }),
        );
        return out;
      } catch (err) {
        this.onEngineEvent(
          annotateEvent("status", {
            message: `MCP · ${label} failed`,
            mascotHint: "error",
            mcp: true,
          }),
        );
        throw err;
      }
    };
    const hintFor = (tool: string): string => {
      if (/research|search|browse|fetch|ingest|brief/i.test(tool)) return "researching";
      if (/memory|capsule|skill/i.test(tool)) return "remembering";
      if (/read|list|search_files|project/i.test(tool)) return "inspecting";
      return "tooling";
    };
    return {
      getProjectRoot: () => s.getProjectRoot(),
      isFullControl: () => s.isMcpFullControl(),
      runtimeInfo: () =>
        wrap("runtime_info", "inspecting", () => {
          const cfg = s.getConfig();
          const state = s.getState();
          const peel = s.getPeelCalibrationStatus();
          return {
            version: 1,
            projectRoot: state.projectRoot,
            provider: {
              provider: state.provider.provider,
              model: state.provider.model,
              contextWindow: state.provider.contextWindow ?? null,
              toolMode: state.provider.toolMode ?? "auto",
              useServerDefaults: state.provider.useServerDefaults === true,
              thinking: state.provider.thinking === true,
              reasoningEffort: state.provider.reasoningEffort ?? null,
              temperature: state.provider.temperature ?? null,
              hasApiKey: state.provider.hasApiKey,
            },
            budgets: {
              maxIterations: cfg.maxIterations ?? null,
              maxRunTokens: cfg.maxRunTokens ?? 0,
              tokenBudgets: cfg.tokenBudgets ?? null,
            },
            modes: {
              researchStance: cfg.researchStance ?? "auto",
              adaptiveTaskLoop: cfg.adaptiveTaskLoop === true,
              intentClarify: cfg.intentClarify ?? "auto",
              brainJudgment: cfg.brainJudgment ?? "auto",
            },
            receiver: {
              provider: peel.receiver?.provider ?? null,
              model: peel.receiver?.model ?? null,
              peelMode: peel.receiverPeelMode,
              runtimeFingerprint: peel.activePeelProfile?.runtime_fingerprint ?? null,
              stale: peel.activePeelStale,
              mismatchedFields: peel.activePeelMismatched,
              recalibrationDue: peel.recalibrationDue,
            },
            run: {
              running: state.running,
              runId: state.runId,
            },
          };
        }),
      memoryList: () =>
        wrap("memory_list", "remembering", () => s.memoryList()),
      memoryField: (query: string) =>
        wrap("memory_field", "remembering", () => s.memoryFieldMcp(query)),
      memorySetStatus: (
        id: string,
        status: "pending" | "approved" | "rejected",
        opts?: { conflictAction?: "merge" | "overwrite" | "keep_both" },
      ) =>
        wrap("memory_set_status", "remembering", () =>
          s.memorySetStatusMcp(id, status, opts),
        ),
      memoryPropose: (args: Record<string, unknown>) =>
        wrap("memory_propose", "remembering", () => s.memoryProposeMcp(args)),
      researchQuery: (query: string, limit?: number) =>
        wrap("research_query", "researching", () => s.researchQueryMcp(query, limit)),
      researchListCapsules: (status?: string) =>
        wrap("research_list", "researching", () => s.researchListCapsulesMcp(status)),
      researchCapsuleWrite: (args: Record<string, unknown>) =>
        wrap("research_capsule_write", "researching", () =>
          s.researchCapsuleWriteMcp(args),
        ),
      skillsList: () => wrap("skills_list", "remembering", () => s.skillsList()),
      skillLoad: (name: string) =>
        wrap("skill_load", "remembering", () => s.skillLoad(name)),
      peelStatus: () =>
        wrap("peel_status", "inspecting", () => s.getPeelCalibrationStatus()),
      peelCalibrate: (opts: {
        trialsPerLevel: number;
        levelIds?: string[];
        fixtureLimit?: number;
        resume?: boolean;
      }) =>
        wrap("peel_calibrate", "inspecting", () =>
          s.runPeelCalibration(opts),
        ),
      peelAbort: () =>
        wrap("peel_abort", "tooling", () => s.abortPeelCalibration()),
      benchmarkRun: (runDirectory, opts) =>
        wrap("benchmark_run", "planning", async () => {
          // Validate before changing root. This is deliberately frozen-pack
          // traversal, not a generic MCP project switch.
          const prepared = loadPreparedBenchmarkRun(runDirectory);
          const blindRoot = blindBenchmarkProjectPath(prepared);
          // The frozen project memory has already been checked byte-for-byte
          // against RUN.json. Exclude ordinary global memory so an unrelated
          // capsule cannot contaminate the treatment or its causal score.
          s.setProjectRoot(blindRoot, { isolateGlobalMemory: true });
          this.resetSessionSurfaces(true);
          persistRoot(blindRoot);
          // setProjectRoot clears project control. The already-authorized
          // benchmark call may re-arm it only for the validated destination.
          s.saveMcpServer({ fullControl: true });

          const condition = prepared.run.condition;
          let runtimeFingerprint: string | null = null;
          if (condition.runtime === "local") {
            const peel = s.getPeelCalibrationStatus();
            runtimeFingerprint = peel.activePeelProfile?.runtime_fingerprint ?? null;
            if (
              peel.receiverPeelMode !== "live" ||
              !peel.activePeelProfile ||
              peel.activePeelStale
            ) {
              const reason = peel.activePeelStale
                ? peel.recalibrationDue || "receiver fingerprint is stale"
                : !peel.activePeelProfile
                  ? "no exact promoted receiver profile"
                  : `receiver peel mode is ${peel.receiverPeelMode}`;
              throw new Error(
                `local benchmark blocked until promotion-eligible calibration is active: ${reason}`,
              );
            }
          }

          const started = await s.runTask(prepared.prompt, [], {
            maxIterations: opts.maxIterations,
            maxRunTokens: opts.maxRunTokens,
            effort: opts.effort,
            researchStance: condition.research,
            serveMemory: condition.capsules !== "off",
            mcpWorkspaceOnly: true,
            hiddenPaths: [".clasp", "RUN.json", "RESULT.json", "JUDGMENT.json", "FINAL.md"],
            readOnlyPaths: prepared.immutableFixtures.map((fixture) => fixture.relativePath),
            commandAllowlist: prepared.checkCommand ? [prepared.checkCommand] : [],
          });
          return {
            ...started,
            projectRoot: prepared.runDir,
            blindProjectRoot: blindRoot,
            benchmarkRunId: prepared.run.run_id,
            blindId: prepared.run.blind_id,
            caseId: prepared.run.case_id,
            trial: prepared.run.trial,
            condition: condition.id,
            runtimeFingerprint,
          };
        }),
      runTask: (task, opts) => {
        const { readOnly, ...runOpts } = opts;
        return wrap("run_task", "planning", () =>
          s.runTask(task, [], {
            ...runOpts,
            planMode: false,
            mcpWorkspaceOnly: true,
            mcpReadOnly: readOnly !== false,
          }),
        );
      },
      runStatus: () => wrap("run_status", "inspecting", () => s.getState()),
      runCancel: () => wrap("run_cancel", "tooling", () => s.cancel()),
      sessionRead: (runId: string) =>
        wrap("session_read", "inspecting", () => s.loadSessionBundle(runId)),
      dispatchTool: (name: string, args: Record<string, unknown>) =>
        wrap(name, hintFor(name), () => s.dispatchMcpTool(name, args)),
      listToolNames: () => s.listMcpToolNames(),
      devSelfTest: createDevSelfTestHandler({
        isFullControl: () => this.session.isMcpFullControl(),
        getProjectRoot: () => s.getProjectRoot(),
        appRoot: app.getAppPath(),
      }),
    };
  }

  private async syncMcpBridge(enabled: boolean): Promise<ClaspMcpStatus> {
    if (!enabled) {
      return this.mcp.stop();
    }
    const cfg = this.session.getConfig();
    const port =
      typeof cfg.mcpServerPort === "number" && cfg.mcpServerPort > 0
        ? Math.floor(cfg.mcpServerPort)
        : DEFAULT_MCP_PORT;
    try {
      return await this.mcp.start(this.mcpHandlers(), { port });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const st = this.mcp.status();
      return { ...st, enabled: true, running: false, error: msg };
    }
  }

  getMcpStatus(): ClaspMcpStatus {
    const cfg = this.session.getConfig();
    const st = this.mcp.status();
    const port =
      typeof cfg.mcpServerPort === "number" && cfg.mcpServerPort > 0
        ? Math.floor(cfg.mcpServerPort)
        : DEFAULT_MCP_PORT;
    const url = st.running ? st.url : `http://127.0.0.1:${port}/mcp`;
    const healthUrl = st.running
      ? st.healthUrl
      : `http://127.0.0.1:${port}/health`;
    const projectRoot = this.session.getProjectRoot();
    let curatedTools = st.curatedTools || [];
    if (!curatedTools.length) {
      try {
        curatedTools = this.session.listMcpToolNames();
      } catch {
        curatedTools = [];
      }
    }
    const cursorSnippet = JSON.stringify(
      { mcpServers: { clasp: { url } } },
      null,
      2,
    );
    return {
      ...st,
      enabled: st.running || !!cfg.mcpServerEnabled,
      port: st.running ? st.port : port,
      url,
      healthUrl,
      projectRoot,
      cursorSnippet,
      curatedTools,
      fullControl: this.session.isMcpFullControl(),
      bridgeTools: CLASP_MCP_BRIDGE_TOOLS,
      handoffPrompt: buildMcpHandoffPrompt({
        url,
        healthUrl,
        projectRoot,
        curatedTools,
        fullControl: this.session.isMcpFullControl(),
      }),
    };
  }

  async setMcpServer(params: {
    enabled?: boolean;
    port?: number;
    fullControl?: boolean;
  }): Promise<ClaspMcpStatus> {
    const saved = this.session.saveMcpServer({
      enabled: typeof params.enabled === "boolean" ? params.enabled : undefined,
      port: typeof params.port === "number" ? params.port : undefined,
      fullControl:
        typeof params.fullControl === "boolean" ? params.fullControl : undefined,
    });
    return this.syncMcpBridge(saved.mcpServerEnabled);
  }

  /** Shrink / restore the desktop window for MCP or assistant HUD. */
  setWindowCompact(
    compact: boolean,
    opts?: { profile?: "mcp" | "assistant" | "assistantViewer" },
  ): {
    ok: boolean;
    compact: boolean;
    error?: string;
  } {
    if (!this.win || this.win.isDestroyed()) {
      return { ok: false, compact: false, error: "no window" };
    }
    const win = this.win;
    // assistantViewer is legacy — Viewer is a separate window; keep HUD size.
    const profile =
      opts?.profile === "assistant" || opts?.profile === "assistantViewer"
        ? "assistant"
        : "mcp";
    this.compactProfile = profile;
    const cw = profile === "assistant" ? ASSISTANT_COMPACT_WIDTH : MCP_COMPACT_WIDTH;
    const ch = profile === "assistant" ? ASSISTANT_COMPACT_HEIGHT : MCP_COMPACT_HEIGHT;
    try {
      if (compact) {
        const firstEnter = !this.windowCompact;
        if (firstEnter) {
          // Unmaximize BEFORE saving bounds — otherwise restore stays fullscreen-sized.
          if (win.isMaximized()) win.unmaximize();
          if (win.isFullScreen()) win.setFullScreen(false);
          try {
            this.savedWindowBounds = win.getBounds();
          } catch {
            this.savedWindowBounds = null;
          }
        } else if (win.isMaximized()) {
          win.unmaximize();
        }
        this.windowCompact = true;
        win.setMinimumSize(160, 200);
        win.setAlwaysOnTop(true, "floating");
        try {
          win.setOpacity(1);
        } catch {
          /* ignore */
        }
        const placeCompact = (forceCorner: boolean): void => {
          if (!this.win || this.win.isDestroyed() || !this.windowCompact) return;
          try {
            if (this.win.isMaximized()) this.win.unmaximize();
            if (this.win.isFullScreen()) this.win.setFullScreen(false);
            const cur = this.win.getBounds();
            const display = screen.getDisplayMatching(cur);
            const wa = display.workArea;
            const x = forceCorner
              ? Math.max(wa.x, wa.x + wa.width - cw - 24)
              : Math.max(wa.x, Math.min(cur.x, wa.x + wa.width - cw));
            const y = forceCorner
              ? Math.max(wa.y, wa.y + 28)
              : Math.max(wa.y, Math.min(cur.y, wa.y + wa.height - ch));
            this.win.setBounds({ x, y, width: cw, height: ch });
          } catch {
            try {
              this.win.setSize(cw, ch);
            } catch {
              /* ignore */
            }
          }
        };
        // Windows applies unmaximize asynchronously — re-apply so compact sticks.
        placeCompact(firstEnter);
        setTimeout(() => placeCompact(firstEnter), 50);
        setTimeout(() => placeCompact(firstEnter), 200);
      } else {
        this.windowCompact = false;
        win.setAlwaysOnTop(false);
        try {
          win.setOpacity(1);
        } catch {
          /* ignore */
        }
        win.setMinimumSize(NORMAL_MIN_WIDTH, NORMAL_MIN_HEIGHT);
        if (this.savedWindowBounds) {
          win.setBounds(this.savedWindowBounds);
          this.savedWindowBounds = null;
        } else {
          win.setSize(1480, 940);
        }
      }
      return { ok: true, compact: this.windowCompact };
    } catch (err) {
      return {
        ok: false,
        compact: this.windowCompact,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private viewerNearBounds(): { x: number; y: number; width: number; height: number } | null {
    if (!this.win || this.win.isDestroyed()) return null;
    try {
      // Prefer compact HUD bounds; otherwise use main window for placement.
      return this.win.getBounds();
    } catch {
      return null;
    }
  }

  viewerPresent(params: {
    mode?: string;
    url?: string;
    text?: string;
    title?: string;
    previewPath?: string;
    showFiles?: boolean;
  }): { ok: boolean; open: boolean; mode: string; error?: string } {
    return presentViewerWindow({
      mode: params.mode === "site" ? "site" : "message",
      url: params.url != null ? String(params.url) : undefined,
      text: params.text != null ? String(params.text) : undefined,
      title: params.title != null ? String(params.title) : undefined,
      previewPath: params.previewPath != null ? String(params.previewPath) : undefined,
      showFiles: params.showFiles === true,
      near: this.viewerNearBounds(),
    });
  }

  viewerListPresentable(): { files: Array<{ path: string; kind: string }> } {
    const root = this.session.getProjectRoot();
    if (!root || !fs.existsSync(root)) return { files: [] };
    return { files: listPresentableFiles(root) };
  }

  async viewerLocalApp(): Promise<{ url: string }> {
    const root = this.session.getProjectRoot();
    return { url: root ? await detectProjectLocalApp(root, getProjectAppUrl(root) || "") || "" : "" };
  }

  viewerNavigate(address: string) {
    const url = normalizeLiveAddress(address);
    return this.viewerPresent({ mode: "site", url, title: url, previewPath: "" });
  }

  async viewerOpenWorkspaceFile(relPath: string, resolveOnly = false): Promise<{
    ok: boolean;
    path?: string;
    url?: string;
    error?: string;
  }> {
    const root = this.session.getProjectRoot();
    const rel = String(relPath || "").trim();
    if (!root) return { ok: false, error: "no project folder set" };
    if (!rel) return { ok: false, error: "path required" };
    let abs: string;
    try {
      abs = resolveWithin(root, rel);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { ok: false, error: `file not found: ${rel}` };
    }
    try {
      if (resolveOnly && !/\.(?:html?|xhtml|svg)$/i.test(rel)) return {ok:false,error:"Choose an HTML or SVG file."};
      const url = await httpUrlForProjectFile(abs, root, true);
      if (root !== this.session.getProjectRoot()) return {ok:false,error:"Project changed."};
      if (!url) return { ok: false, error: `could not preview ${rel}` };
      if (!resolveOnly) showOrReloadLive(url, rel.replace(/\\/g, "/"));
      return { ok: true, path: rel.replace(/\\/g, "/"), url };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * While a visual file is being written, open it in Live (or reload if it is
   * already the watched page). CSS/JS next to an open page just reload.
   */
  private async syncLiveViewerAfterWrite(relPath: string, tool: string): Promise<void> {
    const rel = String(relPath || "").replace(/\\/g, "/").trim();
    if (!rel || rel.includes("/.clasp/") || rel.startsWith(".clasp/")) return;
    const root = this.session.getProjectRoot();
    if (!root) return;
    let abs: string;
    try {
      abs = resolveWithin(root, rel);
    } catch {
      return;
    }
    const sess = getLastViewerSession();
    const liveOpen = isViewerWindowOpen() && sess.hasSite;
    if (isHtmlLivePath(rel) || (isVisualLivePath(rel) && !liveOpen)) {
      try {
        const url = await httpUrlForProjectFile(abs, root);
        if (!url) {
          if (liveOpen) reloadViewerWindow({ path: rel, reason: tool });
          return;
        }
        const watching = String(sess.previewPath || "").replace(/\\/g, "/").toLowerCase();
        const same =
          liveOpen &&
          watching &&
          (watching === rel.toLowerCase() ||
            watching.endsWith("/" + rel.toLowerCase()) ||
            rel.toLowerCase().endsWith("/" + watching));
        if (same) {
          reloadViewerWindow({ reason: tool });
        } else {
          showOrReloadLive(url, rel);
        }
      } catch {
        if (liveOpen) reloadViewerWindow({ path: rel, reason: tool });
      }
      return;
    }
    if (liveOpen) {
      reloadViewerWindow({ path: rel, reason: tool });
    }
  }

  viewerClose(): { ok: boolean; open: boolean } {
    return closeViewerWindow();
  }

  viewerToggle(params: {
    mode?: string;
    url?: string;
    text?: string;
    title?: string;
    previewPath?: string;
  }): { ok: boolean; open: boolean; mode?: string; error?: string } {
    return toggleViewerWindow({
      mode: params.mode === "site" ? "site" : "message",
      url: params.url != null ? String(params.url) : undefined,
      text: params.text != null ? String(params.text) : undefined,
      title: params.title != null ? String(params.title) : undefined,
      previewPath: params.previewPath != null ? String(params.previewPath) : undefined,
      near: this.viewerNearBounds(),
    });
  }

  viewerIsOpen(): { open: boolean } {
    return { open: isViewerWindowOpen() };
  }

  viewerLastSession() {
    return getLastViewerSession();
  }

  viewerReload(params: { path?: string; reason?: string }): {
    ok: boolean;
    open: boolean;
    reloaded: boolean;
    error?: string;
  } {
    return reloadViewerWindow({
      path: params.path != null ? String(params.path) : undefined,
      reason: params.reason != null ? String(params.reason) : undefined,
    });
  }

  resultBubblePresent(params: {
    text?: string;
    title?: string;
    url?: string;
  }): { ok: boolean; open: boolean; error?: string } {
    return presentResultBubble({
      text: params.text != null ? String(params.text) : undefined,
      title: params.title != null ? String(params.title) : undefined,
      url: params.url != null ? String(params.url) : undefined,
      near: this.viewerNearBounds(),
    });
  }

  resultBubbleClose(): { ok: boolean; open: boolean } {
    return closeResultBubble();
  }

  async contextCapsulePresent(): Promise<{ ok: boolean; open: boolean; error?: string }> {
    const out = await presentContextCapsule({ near: this.viewerNearBounds() });
    if (out.ok) {
      this.broadcastContextCapsule();
    }
    return out;
  }

  /**
   * THE CAPSULE PUSH IS COALESCED, CHANGE-GATED AND TERMINAL-BIASED.
   *
   * MEASURED (`buildContextUsage` + `outlineMessages` bench, 2026-09-28): one snapshot is ~4.6ms and
   * ~3.6MB of allocations at a 300×12KB transcript, ~8.7ms and ~8.4MB at 600×20KB — and that whole
   * payload was structured-cloned over IPC to the capsule window on EVERY status / tool_result, where
   * the MESSAGES pane rebuilds one card per message through `renderRich()`. A long agentic run does
   * hundreds of tool results, so the cost grew with the transcript and every push re-rendered the
   * pane: that is the observed "slower and slower while it runs".
   *
   * So: terminal moments (`result`, `run`) push immediately and always; everything else is throttled
   * to one push per window and skipped entirely when nothing a reader can see changed.
   */
  private broadcastContextCapsule(reason = "direct"): void {
    const immediate = reason === "result" || reason === "run" || reason === "direct";
    if (reason === "trailing" && !isContextCapsuleOpen()) return;
    if (immediate && this.capsulePushTimer) {
      clearTimeout(this.capsulePushTimer);
      this.capsulePushTimer = null;
    }
    const now = Date.now();
    const elapsed = now - this.capsulePushAt;
    if (!immediate && elapsed < EngineHost.CAPSULE_PUSH_INTERVAL_MS) {
      if (!this.capsulePushTimer) {
        this.capsulePushTimer = setTimeout(() => {
          this.capsulePushTimer = null;
          this.broadcastContextCapsule("trailing");
        }, EngineHost.CAPSULE_PUSH_INTERVAL_MS - elapsed);
      }
      return;
    }
    this.capsulePushAt = now;
    try {
      const snap = this.session.getContextCapsule();
      const signature = [
        snap.runId || "",
        snap.messages.length,
        snap.blocks.length,
        snap.distilled.length,
        snap.log.length,
        Math.round(snap.usage.used),
        snap.servedMemory.length,
      ].join("|");
      if (!immediate && signature === this.capsulePushSignature) {
        this.capsulePushSkipped += 1;
        return;
      }
      this.capsulePushSignature = signature;
      this.capsulePushCount += 1;
      pushContextCapsuleSnapshot(snap);
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send("clasp:context-usage", snap.usage);
      }
    } catch {
      /* ignore */
    }
  }

  /** Human-facing view of the coalescing above, for diagnosis on a live machine. */
  contextCapsulePerf(): { pushes: number; skippedUnchanged: number; intervalMs: number } {
    return {
      pushes: this.capsulePushCount,
      skippedUnchanged: this.capsulePushSkipped,
      intervalMs: EngineHost.CAPSULE_PUSH_INTERVAL_MS,
    };
  }

  contextCapsuleClose(): { ok: boolean; open: boolean } {
    return closeContextCapsule();
  }

  contextCapsuleIsOpen(): { open: boolean } {
    return { open: isContextCapsuleOpen() };
  }

  getDeveloperMode(): { ok: boolean; enabled: boolean } {
    return { ok: true, enabled: isDeveloperModeEnabled() };
  }

  unlockDeveloperMode(password: string): { ok: boolean; enabled: boolean; error?: string } {
    if (String(password ?? "") !== DEVELOPER_UNLOCK_PASSWORD) {
      return { ok: false, enabled: false, error: "incorrect password" };
    }
    persistDesktopState({ developerModeEnabled: true });
    return { ok: true, enabled: true };
  }

  setDeveloperMode(enabled: boolean): { ok: boolean; enabled: boolean } {
    if (enabled) {
      return { ok: false, enabled: isDeveloperModeEnabled() };
    }
    persistDesktopState({ developerModeEnabled: false });
    return { ok: true, enabled: false };
  }

  async exportContextJson(): Promise<{
    ok: boolean;
    path?: string;
    cancelled?: boolean;
    error?: string;
    tokens?: number;
  }> {
    if (!isDeveloperModeEnabled()) {
      return { ok: false, error: "developer mode required" };
    }
    if (!this.win || this.win.isDestroyed()) {
      return { ok: false, error: "no window" };
    }
    const payload = this.session.getFullContextExport();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const defaultName = `clasp-context-${stamp}.json`;
    const root = payload.projectRoot;
    const picked = await dialog.showSaveDialog(this.win, {
      title: "Export full context (JSON)",
      defaultPath: root ? path.join(root, ".clasp", defaultName) : defaultName,
      filters: [{ name: "CLASP context JSON", extensions: ["json"] }],
    });
    if (picked.canceled || !picked.filePath) {
      return { ok: false, cancelled: true };
    }
    try {
      const dir = path.dirname(picked.filePath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(picked.filePath, JSON.stringify(payload, null, 2), "utf8");
      return {
        ok: true,
        path: picked.filePath,
        tokens: payload.snapshot.usage?.used ?? 0,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async runPeelCalibration(params: {
    trialsPerLevel?: number;
  }): Promise<Record<string, unknown>> {
    if (!isDeveloperModeEnabled()) {
      return { ok: false, error: "developer mode required" };
    }
    const trials =
      params.trialsPerLevel != null && Number.isFinite(Number(params.trialsPerLevel))
        ? Math.max(1, Math.min(5, Math.floor(Number(params.trialsPerLevel))))
        : 3;
    const result = await this.session.runPeelCalibration({ trialsPerLevel: trials });
    return result as unknown as Record<string, unknown>;
  }

  abortPeelCalibration(): { ok: boolean; error?: string } {
    if (!isDeveloperModeEnabled()) {
      return { ok: false, error: "developer mode required" };
    }
    return this.session.abortPeelCalibration();
  }

  getPeelCalibrationStatus(): Record<string, unknown> {
    if (!isDeveloperModeEnabled()) {
      return { ok: false, error: "developer mode required", running: false, profiles: [], vector: "" };
    }
    return this.session.getPeelCalibrationStatus();
  }

  /** Manual Nano Banana studio: additive to runs, writes assets inside the current project. */
  openImageStudio(): { ok: boolean; error?: string } {
    try {
      return openImageStudioWindow(this.session.getProjectRoot(), this.win);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  /** Inspect click from Live sandbox → rich tag into the main ask/steer box. */
  liveInspectTag(params: {
    tag?: string;
    kind?: string;
    selector?: string;
    text?: string;
    tagName?: string;
    pageUrl?: string;
    pageTitle?: string;
    favicon?: string;
    canonical?: string;
    href?: string;
    role?: string;
    context?: unknown;
    media?: unknown;
    styles?: unknown;
    html?: string;
    capturedAt?: string;
  }): { ok: boolean } {
    const tag = String(params.tag || "").trim();
    if (!tag) return { ok: false };
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send("clasp:live-tag", {
        tag,
        kind: String(params.kind || ""),
        selector: String(params.selector || ""),
        text: String(params.text || ""),
        tagName: String(params.tagName || ""),
        pageUrl: String(params.pageUrl || ""),
        pageTitle: String(params.pageTitle || ""),
        favicon: String(params.favicon || ""),
        canonical: String(params.canonical || ""),
        href: String(params.href || ""),
        role: String(params.role || ""),
        context: params.context || null,
        media: params.media || null,
        styles: params.styles || null,
        html: String(params.html || ""),
        capturedAt: String(params.capturedAt || ""),
        previewPath: getLastViewerSession().previewPath || "",
      });
      try {
        if (this.win.isMinimized()) this.win.restore();
        this.win.focus();
      } catch {
        /* ignore */
      }
    }
    return { ok: true };
  }

  windowControls(action: "minimize" | "maximize" | "close"): {
    ok: boolean;
    maximized?: boolean;
    error?: string;
  } {
    if (!this.win || this.win.isDestroyed()) {
      return { ok: false, error: "no window" };
    }
    const win = this.win;
    try {
      if (action === "minimize") {
        win.minimize();
      } else if (action === "close") {
        win.close();
      } else if (action === "maximize") {
        if (this.windowCompact) {
          // Don't maximize while in assistant/MCP HUD — expand first.
          return { ok: false, maximized: false, error: "exit assistant/MCP HUD before maximize" };
        }
        if (win.isMaximized()) {
          win.unmaximize();
          const b = this.savedRestoreBounds;
          if (b) {
            setTimeout(() => {
              if (!this.win || this.win.isDestroyed() || this.win.isMaximized()) return;
              try {
                this.win.setBounds(b);
              } catch {
                /* ignore */
              }
            }, 30);
          }
        } else {
          try {
            this.savedRestoreBounds = win.getBounds();
          } catch {
            this.savedRestoreBounds = null;
          }
          win.maximize();
        }
      }
      return { ok: true, maximized: !win.isDestroyed() && win.isMaximized() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  windowState(): { ok: boolean; maximized: boolean; compact: boolean } {
    if (!this.win || this.win.isDestroyed()) {
      return { ok: false, maximized: false, compact: this.windowCompact };
    }
    return {
      ok: true,
      maximized: this.win.isMaximized(),
      compact: this.windowCompact,
    };
  }

  /** Paths the renderer needs (kept out of preload to avoid Node imports there). */
  getAppPaths(): { ok: boolean; viewerGuestPreload: string } {
    return {
      ok: true,
      viewerGuestPreload: path.join(__dirname, "viewer-guest-preload.js"),
    };
  }

  /** Stop listening without clearing the durable mcpServerEnabled flag. */
  async shutdownMcp(): Promise<void> {
    this.session.pauseIngestJobs();
    // These local runtimes are owned by this host process even when they were
    // started through their legacy compatibility RPCs. Stop them before the
    // final managed-integration shutdown so no CLASP child survives app exit.
    try { this.session.llamaStop(); } catch { /* already stopped */ }
    try { this.session.stopScoutDualServer(); } catch { /* already stopped */ }
    await this.session.shutdownMcpClients();
    await this.mcp.stop({ keepWanted: true });
  }

  attachWindow(win: BrowserWindow): void {
    this.win = win;
    win.on("closed", () => {
      this.win = null;
    });
    const emitWindowState = (): void => {
      if (!this.win || this.win.isDestroyed()) return;
      try {
        this.win.webContents.send("clasp:window-state", {
          maximized: this.win.isMaximized(),
          compact: this.windowCompact,
        });
      } catch {
        /* ignore */
      }
    };
    const reclampCompact = (): void => {
      if (!this.windowCompact || !this.win || this.win.isDestroyed()) return;
      if (this.compactClampTimer) clearTimeout(this.compactClampTimer);
      this.compactClampTimer = setTimeout(() => {
        this.compactClampTimer = null;
        if (!this.windowCompact || !this.win || this.win.isDestroyed()) return;
        const cw =
          this.compactProfile === "assistant" ? ASSISTANT_COMPACT_WIDTH : MCP_COMPACT_WIDTH;
        const ch =
          this.compactProfile === "assistant" ? ASSISTANT_COMPACT_HEIGHT : MCP_COMPACT_HEIGHT;
        try {
          if (this.win.isMaximized()) this.win.unmaximize();
          if (this.win.isFullScreen()) this.win.setFullScreen(false);
          const cur = this.win.getBounds();
          if (Math.abs(cur.width - cw) > 8 || Math.abs(cur.height - ch) > 8) {
            this.win.setBounds({ x: cur.x, y: cur.y, width: cw, height: ch });
          }
        } catch {
          /* ignore */
        }
      }, 40);
    };
    win.on("maximize", () => {
      if (this.windowCompact) reclampCompact();
      emitWindowState();
    });
    win.on("unmaximize", emitWindowState);
    win.on("enter-full-screen", () => {
      if (this.windowCompact) reclampCompact();
      emitWindowState();
    });
    win.on("leave-full-screen", emitWindowState);
    win.on("resized", reclampCompact);
  }

  registerIpc(): void {
    // Let the same renderer controller own warm-up, modal approvals and event
    // fan-out for all entry points. Bind one edit to one specific workspace
    // and run, including the second hop back into runTask or steer.
    let pending: (PreviewTarget & { id: string; action: PreviewAction; text: string; consumed: boolean }) | null = null;
    const target = () => {
      const state = this.session.getState();
      return { projectRoot: state.projectRoot, running: state.running, runId: state.runId || "" };
    };
    const verifyTarget = (expected: PreviewTarget) => {
      const current = target();
      if (!current.projectRoot || current.projectRoot !== expected.projectRoot ||
          current.runId !== expected.runId || current.running !== !!expected.runId) {
        throw new Error("The project or run changed. Review the current preview before submitting again.");
      }
    };
    ipcMain.handle("clasp:preview-edit-state", (event) => {
      if (!isPreviewEditor(event)) throw new Error("Open CLASP Live to use the Preview Editor.");
      return target();
    });
    ipcMain.handle("clasp:preview-edit-submit", async (event, input: RpcParams): Promise<PreviewReply> => {
      try {
        if (!isPreviewEditor(event)) throw new Error("Only CLASP Live can submit preview edits.");
        if (pending) throw new Error("Another preview edit is being submitted.");
        const win = this.win;
        if (!win || win.isDestroyed() || win.webContents.isLoadingMainFrame()) throw new Error("The main CLASP window is unavailable.");
        if (!input || (input.mode !== "send" && input.mode !== "draft") ||
            typeof input.projectRoot !== "string" || typeof input.runId !== "string") throw new Error("Invalid preview target.");
        const { projectRoot, runId } = input;
        verifyTarget({ projectRoot, runId });
        const action: PreviewAction = input.mode === "draft" ? "draft" : runId ? "steer" : "run";
        const request = { id: randomUUID(), projectRoot, runId, action, text: previewEditText(input), consumed: false };
        const owner = win.webContents;
        if (owner.getURL().split("#")[0] !== pathToFileURL(path.join(app.getAppPath(), "src", "renderer", "index.html")).href) {
          throw new Error("The CLASP workspace is not open.");
        }
        pending = request;
        const expiresAt = Date.now() + 30_000;
        return await new Promise<PreviewReply>(resolve => {
          const finish = (reply: PreviewReply) => {
            clearTimeout(timer);
            owner.removeListener("destroyed", unavailable);
            owner.removeListener("render-process-gone", unavailable);
            ipcMain.removeListener("clasp:preview-edit-result", receive);
            pending = null;
            resolve(reply);
          };
          const unavailable = () => finish({ ok: false, error: "No confirmation from CLASP. Check the task before retrying." });
          const timer = setTimeout(unavailable, expiresAt - Date.now());
          const receive = (replyEvent: Electron.IpcMainEvent, id: string, result: PreviewReply) => {
            if (request.id !== id || !isAppFrame(win, replyEvent) || this.win !== win) return;
            if (result?.ok !== true || (action !== "draft" && !request.consumed)) {
              finish({ ok: false, error: String(result?.error || "The edit was not accepted.").slice(0, 1000) });
              return;
            }
            if (action === "draft") {
              try { if (win.isMinimized()) win.restore(); win.focus(); } catch { /* Draft is already inserted. */ }
            }
            finish({ ok: true, action });
          };
          ipcMain.on("clasp:preview-edit-result", receive);
          owner.once("destroyed", unavailable);
          owner.once("render-process-gone", unavailable);
          try { owner.send("clasp:preview-edit", { ...request, expiresAt }); }
          catch { unavailable(); }
        });
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    ipcMain.handle("clasp:rpc", async (event, message: { method?: string; params?: RpcParams }) => {
      const method = String(message?.method ?? "");
      let params = (message?.params ?? {}) as RpcParams;
      try {
        if (method.startsWith("clasped") && !isAppFrame(this.win, event)) {
          throw new Error("Clasped controls require the main desktop window.");
        }
        if ((method.startsWith("update") || method === "saveUpdateSettings") && !isAppFrame(this.win, event)) {
          throw new Error("Updates require the main CLASP window.");
        }
        if (params.previewEditId !== undefined) {
          const edit = pending;
          if (!edit || edit.id !== params.previewEditId || edit.consumed || !isAppFrame(this.win, event) ||
              edit.action === "draft" || method !== (edit.action === "run" ? "runTask" : "steer")) {
            throw new Error("The preview request expired or was already sent.");
          }
          verifyTarget(edit);
          edit.consumed = true;
          // A fresh run may inherit normal task settings, never attachments,
          // one-shot permissions, goal continuations or other side effects.
          params = method === "steer" ? { text: edit.text } : {
            task: edit.text, planMode: params.planMode, serveMemory: params.serveMemory,
            maxIterations: params.maxIterations, maxRunTokens: params.maxRunTokens,
            reasoning: params.reasoning, researchStance: params.researchStance, intentClarify: params.intentClarify,
            brainJudgment: params.brainJudgment, adaptiveTaskLoop: params.adaptiveTaskLoop,
          };
        }
        return { ok: true, result: await this.dispatch(method, params) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
    ipcMain.handle("clasp:ide", async (_event, message: { method?: string; params?: RpcParams }) => {
      const method = String(message?.method ?? "");
      const params = (message?.params ?? {}) as RpcParams;
      try {
        return { ok: true, result: await this.ide.handle(method, params) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  // --- event fan-out + permission bridge ------------------------------------

  private onEngineEvent(event: EngineEvent): void {
    if (event.type === "permission" && event.data.state === "requested") {
      this.lastRequestedPermissionId = String(event.data.id ?? "");
    }
    if (event.type === "result") {
      // Run over: nothing may hang waiting on a modal answer.
      this.flushPermissions("deny");
      this.pendingViewerWrites.clear();
    }
    // Live sandbox: remember writes at preparation, then reload only after a
    // successful result. Reloading on tool_call raced the atomic write and
    // caused Electron guest ERR_ABORTED noise plus stale intermediate views.
    if (event.type === "tool_call") {
      const tool = String(event.data.tool || "");
      if (tool === "write_file" || tool === "edit_file") {
        const p = String((event.data.args as { path?: string } | undefined)?.path || "");
        const id = String(event.data.id || "");
        if (id && p) this.pendingViewerWrites.set(id, { path: p, tool });
      }
    } else if (event.type === "tool_result") {
      const id = String(event.data.id || "");
      const pending = id ? this.pendingViewerWrites.get(id) : undefined;
      if (id) this.pendingViewerWrites.delete(id);
      if (pending && event.data.ok !== false) {
        void this.syncLiveViewerAfterWrite(pending.path, pending.tool);
      }
      if (event.data.tool === "report_export" && event.data.ok !== false && isViewerWindowOpen()) {
        const report = String(event.data.path || "");
        if (/\.report\.html$/i.test(report)) void this.syncLiveViewerAfterWrite(report, "report_export");
      }
    }
    // Live preview window: mirror the model's thinking into its REASONING panel.
    if (event.type === "run") {
      pushViewerReasoning({
        reset: true,
        provider: String(event.data.provider || ""),
        model: String(event.data.model || ""),
      });
    } else if (event.type === "reasoning") {
      pushViewerReasoning({
        text: String(event.data.text || ""),
        final: event.data.final === true,
      });
    } else if (
      (event.type === "status" &&
        event.data.reasoning &&
        (event.data.reasoning as { enabled?: boolean }).enabled === false) ||
      event.type === "result" ||
      event.type === "error"
    ) {
      // A provider may expose no summary (or thinking may be off). Never leave
      // VIEW displaying a permanent live/waiting state after the run ends.
      pushViewerReasoning({ final: true });
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send("clasp:event", event);
    }
    if (isContextCapsuleOpen()) {
      try {
        if (
          event.type === "status" ||
          event.type === "result" ||
          event.type === "run" ||
          event.type === "tool_result"
        ) {
          this.broadcastContextCapsule(event.type);
        }
      } catch {
        /* ignore */
      }
    } else if (event.type === "status" && this.win && !this.win.isDestroyed()) {
      // Keep CTX dots alive even when capsule is closed. USAGE ONLY: the full snapshot
      // (outlineMessages over the whole transcript + sticky-notes disk read) used to be built here
      // and thrown away for four numbers, once per status event, growing with the session.
      try {
        this.win.webContents.send("clasp:context-usage", this.session.getContextUsage());
      } catch {
        /* ignore */
      }
    }
  }

  private requestPermission(req: ApprovalRequest): Promise<ApprovalDecision> {
    // The agent loop emits the 'permission requested' event synchronously right
    // before it calls askPermission, so that event supplies the id. A request
    // that did not come from the loop (Memory → apply improvement, managed MCP
    // install, Windows desktop) has no such event: emit one here, or the modal
    // is never shown and the RPC waits forever for an answer nobody can give.
    const announcedByLoop = !!this.lastRequestedPermissionId;
    const id =
      this.lastRequestedPermissionId ??
      `perm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.lastRequestedPermissionId = null;
    if (!announcedByLoop) {
      this.onEngineEvent(
        annotateEvent("permission", {
          id,
          state: "requested",
          tool: req.tool,
          summary: req.summary,
          reason: req.reason ?? "",
          ...(req.title ? { title: req.title } : {}),
          ...(req.detail ? { detail: req.detail } : {}),
          ...(req.explicit ? { explicit: true } : {}),
          ...(Array.isArray(req.choices) && req.choices.length ? { choices: req.choices } : {}),
        }),
      );
      // onEngineEvent records the id of any 'requested' event it forwards. This
      // request already owns `id`, and the map entry is keyed below; leaving the
      // field set would make the NEXT host-initiated approval look loop-announced
      // (no event, stale id) and hang.
      this.lastRequestedPermissionId = null;
    }
    return new Promise<ApprovalDecision>((resolve) => {
      this.pendingPermissions.set(id, resolve);
    });
  }

  /** Local image preview for the run log (tool screenshots, browser renders). */
  private readImageDataUrl(rawPath: string): { ok: true; dataUrl: string; mime: string; size: number; path: string } {
    const root = path.resolve(this.session.getProjectRoot());
    const cleaned = String(rawPath || "").trim();
    if (!cleaned) throw new Error("image path is required");
    const abs = path.resolve(path.isAbsolute(cleaned) ? cleaned : path.join(root, cleaned));
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("image path is outside the project folder");
    }
    const ext = path.extname(abs).toLowerCase();
    const mime = ext === ".png" ? "image/png"
      : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
      : ext === ".webp" ? "image/webp"
      : ext === ".gif" ? "image/gif"
      : "";
    if (!mime) throw new Error(`not an image file: ${cleaned}`);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error(`not a file: ${cleaned}`);
    if (stat.size > 12 * 1024 * 1024) throw new Error(`image is too large to preview (${stat.size} bytes)`);
    const dataUrl = `data:${mime};base64,${fs.readFileSync(abs).toString("base64")}`;
    return { ok: true, dataUrl, mime, size: stat.size, path: rel.split(path.sep).join("/") };
  }

  private flushPermissions(decision: ApprovalDecision): void {
    for (const resolve of this.pendingPermissions.values()) resolve(decision);
    this.pendingPermissions.clear();
  }

  /** Clear stale run state without closing the project on a new chat. */
  private resetSessionSurfaces(projectChanged: boolean): void {
    this.pendingViewerWrites.clear();
    this.lastRequestedPermissionId = null;
    if (this.capsulePushTimer) clearTimeout(this.capsulePushTimer);
    this.capsulePushTimer = null;
    this.capsulePushSignature = "";
    this.capsulePushAt = 0;
    if (projectChanged) {
      closeImageStudio();
      resetViewerProject();
    } else resetViewerSession();
    if (isContextCapsuleOpen()) this.broadcastContextCapsule();
    else if (this.win && !this.win.isDestroyed()) {
      try { this.win.webContents.send("clasp:context-usage", this.session.getContextUsage()); }
      catch { /* the renderer may be closing */ }
    }
  }

  // --- rpc dispatch -----------------------------------------------------------

  private async dispatch(method: string, params: RpcParams): Promise<unknown> {
    const s = this.session;
    switch (method) {
      case "saveDesktopSecret":
        if (typeof params.value !== "string") throw new Error("secret value must be text");
        return { ref: saveDesktopSecret(params.value) };
      case "deleteDesktopSecret":
        if (typeof params.ref !== "string" || !/^desktop:[a-f0-9-]{36}$/.test(params.ref)) throw new Error("invalid desktop secret reference");
        clearExtraSecret(params.ref); return { ok: true };
      case "runTask": {
        const sharedRunOptions = RunOptionsSchema.parse({
          goalMode: params.goalMode === true,
          goalId: typeof params.goalId === "string" && params.goalId.trim() ? params.goalId.trim() : undefined,
          evolveMode: params.evolveMode === true,
          windowsDesktop: params.windowsDesktop === true,
          fullAccessForRun: params.fullAccessForRun === true,
          elevatedControl: params.elevatedControl === true && isDeveloperModeEnabled(),
          reasoning: params.reasoning ?? s.getConfig().reasoning,
          allowHistoryImport: params.allowHistoryImport === true,
          nanoBanana: params.nanoBanana === true,
          falMedia: params.falMedia === true,
        });
        const effortRaw = String(params.effort ?? "auto").toLowerCase();
        const effort =
          effortRaw === "compact" ||
          effortRaw === "standard" ||
          effortRaw === "detailed" ||
          effortRaw === "auto"
            ? effortRaw
            : "auto";
        const researchRaw = String(params.researchStance ?? "auto").toLowerCase();
        const researchStance =
          researchRaw === "eager" || researchRaw === "deep" || researchRaw === "off" || researchRaw === "auto"
            ? researchRaw
            : "auto";
        const intentRaw = String(params.intentClarify ?? "auto").toLowerCase();
        const intentClarify =
          intentRaw === "on" || intentRaw === "off" || intentRaw === "auto"
            ? intentRaw
            : "auto";
        const brainRaw = String(params.brainJudgment ?? "auto").toLowerCase();
        const brainJudgment =
          brainRaw === "on" || brainRaw === "off" || brainRaw === "auto"
            ? brainRaw
            : "auto";
        const maxRaw = Number(params.maxIterations);
        const runTokRaw = Number(params.maxRunTokens);
        // Local-model no-cap setting: llama.cpp is the only runtime where the
        // operator owns the compute, so the run keeps going until it finishes /
        // hits STEPS / is cancelled instead of stopping on a configured token cap.
        const localCfg = s.getConfig() as {
          provider?: { provider?: string };
          llama?: { localNoTokenCap?: boolean };
        };
        const localNoTokenCap =
          (localCfg.provider?.provider === "llamacpp" || localCfg.provider?.provider === "ninfer") && localCfg.llama?.localNoTokenCap !== false;
        const effectiveRunTokens = localNoTokenCap
          ? 0
          : Number.isFinite(runTokRaw) ? runTokRaw : undefined;
        return s.runTask(String(params.task ?? ""), normalizeAttachments(params.attachments), {
          effort,
          researchStance,
          intentClarify,
          brainJudgment,
          adaptiveTaskLoop:
            typeof params.adaptiveTaskLoop === "boolean"
              ? params.adaptiveTaskLoop
              : undefined,
          goalMode: sharedRunOptions.goalMode,
          goalId: sharedRunOptions.goalId,
          evolveMode: sharedRunOptions.evolveMode,
          windowsDesktop: sharedRunOptions.windowsDesktop,
          fullAccessForRun: sharedRunOptions.fullAccessForRun,
          elevatedControl: sharedRunOptions.elevatedControl,
          reasoning: sharedRunOptions.reasoning,
          allowHistoryImport: sharedRunOptions.allowHistoryImport,
          nanoBanana: sharedRunOptions.nanoBanana,
          falMedia: sharedRunOptions.falMedia,
          maxIterations: Number.isFinite(maxRaw) ? maxRaw : undefined,
          maxRunTokens: effectiveRunTokens,
          planMode: params.planMode === true,
          scoutFront: params.scoutFront === true,
          serveMemory: params.serveMemory !== false,
        });
      }
      case "steer":
        return s.steer(String(params.text ?? ""));
      case "cancel": {
        this.flushPermissions("deny");
        return s.cancel();
      }
      case "clearSession": {
        this.flushPermissions("deny");
        const cleared = s.clearSession();
        this.resetSessionSurfaces(false);
        return cleared;
      }
      case "permissionRespond": {
        const id = String(params.id ?? "");
        const decision = String(params.decision ?? "deny");
        const resolve = this.pendingPermissions.get(id);
        const allowed =
          decision === "allow" ||
          decision === "deny" ||
          decision === "always" ||
          /^[a-z][a-z0-9_]{0,40}$/i.test(decision);
        if (!resolve || !allowed) return { ok: false };
        this.pendingPermissions.delete(id);
        resolve(decision);
        return { ok: true };
      }
      case "getConfig":
        return s.getConfig(params.forSetup === true);
      case "getUpdateSettings":
        return getUpdateSettings();
      case "saveUpdateSettings":
        return saveUpdateSettings(params);
      case "updateCheck":
        return await checkForUpdates(params.force === true);
      case "updateDownload":
        return await downloadUpdate(params.version, params.sha256);
      case "updateProgress":
        return updateProgress();
      case "updateCancel":
        return cancelUpdate(params.version);
      case "updateInstall":
        if (setupBusy() || runtimeIsChanging()) throw Error("Finish model setup or pairing before installing.");
        return await installUpdate(params.version, params.sha256, () => s.getState().running || setupBusy() || runtimeIsChanging());
      case "getMemoryRepairStatus":
        return s.getMemoryRepairStatus();
      case "saveConfig":
        return s.saveConfig(params.provider as never);
      case "rememberProviderModel":
        return s.rememberProviderModel(
          String(params.provider ?? ""),
          String(params.model ?? ""),
        );
      case "refreshProviderModels":
        return await s.refreshProviderModels(params.provider as never);
      case "saveReasoningConfig":
        return s.saveReasoningConfig(params.reasoning);
      case "resolveReasoning":
        return s.resolveReasoning(params.reasoning);
      case "savePlanProvider":
        return s.savePlanProvider(
          params.planProvider && typeof params.planProvider === "object"
            ? (params.planProvider as never)
            : null,
        );
      case "saveTaskAuditProvider":
        return s.saveTaskAuditProvider(
          params.taskAuditProvider && typeof params.taskAuditProvider === "object"
            ? (params.taskAuditProvider as never)
            : null,
        );
      case "savePeelJudgeProvider":
        if (!isDeveloperModeEnabled()) {
          return { ok: false, error: "developer mode required", peelJudgeProvider: null };
        }
        return await s.savePeelJudgeProvider(
          params.peelJudgeProvider && typeof params.peelJudgeProvider === "object"
            ? (params.peelJudgeProvider as never)
            : null,
        );
      case "listPlans":
        return s.listPlans();
      case "listGoals":
        return s.listGoals();
      case "abandonGoal":
        return s.abandonGoal(GoalIdSchema.parse(params.id));
      case "readPlan":
        return s.readPlan(String(params.path ?? params.id ?? ""));
      case "testProvider":
        return s.testProvider(params.provider as never);
      case "enhanceTask":
        return s.enhanceTask(String(params.task ?? ""));
      case "listSessions":
        return s.listSessions();
      case "loadSession":
        return s.loadSession(String(params.runId ?? ""));
      case "loadSessionBundle":
        return s.loadSessionBundle(String(params.runId ?? ""));
      case "memoryList":
        return s.memoryList();
      case "incidentAction":
        return s.incidentAction(params);
      case "improvementAction":
        return s.improvementAction(params);
      case "memoryCoalitionStatus":
        return s.memoryCoalitionStatus();
      case "memoryReconcileCoalitions":
        return s.memoryReconcileCoalitions(params.apply !== false);
      case "memoryReindex":
        return s.memoryReindex();
      case "memoryAutoMapHolography":
        return s.memoryAutoMapHolography();
      case "memoryHolographyStatus":
        return s.memoryHolographyStatus();
      case "memoryProposeRelation":
        return s.memoryProposeRelation(
          String(params.projectId ?? ""),
          String(params.globalId ?? ""),
          /^(?:B0|B1|B2|B3|E)$/.test(String(params.fromBand ?? ""))
            ? String(params.fromBand) as import("../core/kernel/contracts").ThroughBand
            : undefined,
          /^(?:B0|B1|B2|B3|E)$/.test(String(params.toBand ?? ""))
            ? String(params.toBand) as import("../core/kernel/contracts").ThroughBand
            : undefined,
        );
      case "memoryProposeCapsuleRelation":
        return s.memoryProposeCapsuleRelation(
          CapsuleRefSchema.parse(params.from),
          CapsuleRefSchema.parse(params.to),
        );
      case "memoryLinkCoalition":
        const relation = String(params.relation ?? "auto");
        const allowedRelations = new Set(["auto", "related", "same", "complementary", "conflicting", "specializes", "implements", "constrains"]);
        return s.memoryLinkCoalition(
          String(params.projectId ?? ""),
          String(params.globalId ?? ""),
          (allowedRelations.has(relation) ? relation : "auto") as import("../core/memory/store").CrossScopeRelation,
          String(params.statement ?? "") || undefined,
          /^(?:B0|B1|B2|B3|E)$/.test(String(params.fromBand ?? ""))
            ? String(params.fromBand) as import("../core/kernel/contracts").ThroughBand
            : undefined,
          /^(?:B0|B1|B2|B3|E)$/.test(String(params.toBand ?? ""))
            ? String(params.toBand) as import("../core/kernel/contracts").ThroughBand
            : undefined,
        );
      case "memoryLinkCapsuleRelation": {
        const semanticRelation = String(params.relation ?? "");
        if (!/^(?:same|complementary|conflicting|specializes|implements|constrains)$/.test(semanticRelation)) {
          throw new Error("memoryLinkCapsuleRelation requires a valid semantic relation");
        }
        return s.memoryLinkCapsuleRelation(
          CapsuleRefSchema.parse(params.from),
          CapsuleRefSchema.parse(params.to),
          semanticRelation as import("../core/kernel/contracts").SourceRelation["relation"],
          String(params.statement ?? ""),
          {
            origin: "user",
            evidenceRefs: Array.isArray(params.evidenceRefs)
              ? params.evidenceRefs.map(String).filter(Boolean).slice(0, 8)
              : undefined,
            reconstructionRationale: String(params.reconstructionRationale ?? params.statement ?? ""),
          },
        );
      }
      case "memoryProposeBandEdge": {
        const scope = String(params.scope ?? "project") === "global" ? "global" : "project";
        const fromBand = String(params.fromBand ?? "") as import("../core/kernel/contracts").ThroughBand;
        const toBand = String(params.toBand ?? "") as import("../core/kernel/contracts").ThroughBand;
        if (!/^(?:B0|B1|B2|B3|E)$/.test(fromBand) || !/^(?:B0|B1|B2|B3|E)$/.test(toBand)) {
          throw new Error("memoryProposeBandEdge requires valid fromBand/toBand");
        }
        return s.memoryProposeBandEdge(scope, String(params.id ?? ""), fromBand, toBand);
      }
      case "memoryLinkBandEdge": {
        const scope = String(params.scope ?? "project") === "global" ? "global" : "project";
        const fromBand = String(params.fromBand ?? "") as import("../core/kernel/contracts").ThroughBand;
        const toBand = String(params.toBand ?? "") as import("../core/kernel/contracts").ThroughBand;
        const relation = String(params.relation ?? "");
        if (!/^(?:B0|B1|B2|B3|E)$/.test(fromBand) || !/^(?:B0|B1|B2|B3|E)$/.test(toBand)) {
          throw new Error("memoryLinkBandEdge requires valid fromBand/toBand");
        }
        if (!/^(?:activates|explains|executes|recovers|grounds|constrains)$/.test(relation)) {
          throw new Error("memoryLinkBandEdge requires a valid semantic relation");
        }
        const embeddingReceipt = parseEmbeddingRelationReceipt(params.embeddingReceipt);
        return s.memoryLinkBandEdge(
          scope,
          String(params.id ?? ""),
          fromBand,
          toBand,
          relation as "activates" | "explains" | "executes" | "recovers" | "grounds" | "constrains",
          String(params.statement ?? ""),
          {
            origin: "user",
            evidenceRefs: Array.isArray(params.evidenceRefs)
              ? params.evidenceRefs.map(String).filter(Boolean).slice(0, 8)
              : undefined,
            ...(embeddingReceipt ? { embeddingReceipt } : {}),
            reconstructionRationale: String(params.reconstructionRationale ?? params.statement ?? ""),
          },
        );
      }
      case "memoryPersistenceInfo":
        return s.memoryPersistenceInfo();
      case "memoryExportJson":
        return s.memoryExportJson(
          String(params.scope ?? "project").toLowerCase() === "global"
            ? "global"
            : "project",
          String(params.path ?? ""),
        );
      case "memoryImportJson":
        return s.memoryImportJson(
          String(params.scope ?? "project").toLowerCase() === "global"
            ? "global"
            : "project",
          String(params.path ?? ""),
          String(params.mode ?? "merge").toLowerCase() === "replace"
            ? "replace"
            : "merge",
        );
      case "memoryExportBundle":
        return s.memoryExportBundle(
          String(params.scope ?? "project").toLowerCase() === "global" ? "global" : "project",
          String(params.path ?? ""),
        );
      case "memoryImportBundle":
        return s.memoryImportBundle(
          String(params.scope ?? "project").toLowerCase() === "global" ? "global" : "project",
          String(params.path ?? ""),
          String(params.mode ?? "merge").toLowerCase() === "replace" ? "replace" : "merge",
          params.trusted === true,
        );
      case "pickMemoryExportPath":
        return await this.pickMemoryExportPath(
          String(params.scope ?? "project").toLowerCase() === "global"
            ? "global"
            : "project",
          params.kind === "bundle" ? "bundle" : "json",
        );
      case "pickMemoryImportPath":
        return await this.pickMemoryImportPath(params.kind === "bundle" ? "bundle" : "json");
      case "memoryField":
        return await s.memoryFieldMcp(String(params.query ?? ""));
      case "memorySetStatus":
        return s.memorySetStatus(
          String(params.id ?? ""),
          String(params.status ?? "pending") as "pending" | "approved" | "rejected",
          params.conflictAction
            ? {
                conflictAction: String(params.conflictAction) as
                  | "merge"
                  | "overwrite"
                  | "keep_both",
                scope: String(params.scope ?? "") === "global" ? "global" : "project",
              }
            : params.scope
              ? { scope: String(params.scope) === "global" ? "global" : "project" }
              : undefined,
        );
      case "memoryApplyCueCompress":
        return s.memoryApplyCueCompress(String(params.id ?? ""));
      case "memoryListProposals":
        return s.memoryListProposals();
      case "memoryDeleteProposal":
        return s.memoryDeleteProposal(String(params.id ?? ""));
      case "memorySanitizeProposals":
        return s.memorySanitizeProposals();
      case "memorySanitizeCapsules":
        return s.memorySanitizeCapsules({
          ids: Array.isArray(params.ids) ? params.ids.map(String) : undefined,
          sourceHash: params.sourceHash != null ? String(params.sourceHash) : undefined,
          sourceLabel: params.sourceLabel != null ? String(params.sourceLabel) : undefined,
          sourcePath: params.sourcePath != null ? String(params.sourcePath) : undefined,
          apply: params.apply !== false,
        });
      case "memoryMatchSource":
        return s.memoryMatchSource({
          sourcePath: params.sourcePath != null ? String(params.sourcePath) : undefined,
          sourceHash: params.sourceHash != null ? String(params.sourceHash) : undefined,
        });
      case "ingestSanitizeRecommendation":
        return s.ingestSanitizeRecommendation();
      case "saveIngestSanitizeRecommend":
        return s.saveIngestSanitizeRecommend(
          String(params.mode ?? "auto").toLowerCase() as "auto" | "on" | "off",
        );
      case "saveIngestAllowEarlyPartialAck":
        return s.saveIngestAllowEarlyPartialAck(!!params.enabled);
      case "memoryPromoteProposal":
        return await s.memoryPromoteProposal(String(params.id ?? ""));
      case "memoryToGlobal":
        return s.memoryToGlobal(String(params.id ?? ""));
      case "saveProbeOnPromote":
        return s.saveProbeOnPromote(!!params.enabled);
      case "saveGitToken":
        return s.saveGitToken(
          params.token != null ? String(params.token) : undefined,
        );
      case "clearGitToken":
        return s.clearGitToken();
      case "saveAutoApprovePackageInstalls":
        return s.saveAutoApprovePackageInstalls(!!params.enabled);
      case "saveInstaticConfig":
        return s.saveInstaticConfig(
          (params.instatic as Record<string, unknown>) ??
            (params as Record<string, unknown>),
        );
      case "getInstaticStatus":
        return await s.getInstaticStatus();
      case "instaticInstall":
        return await s.instaticInstall();
      case "instaticStart":
        return await s.instaticStart();
      case "instaticStop":
        return s.instaticStop();
      case "getLlamaHardware":
        return await s.getLlamaHardware();
      case "listLlamaCatalog":
        return s.listLlamaCatalog();
      case "llamaCatalogWithFit":
        return await s.llamaCatalogWithFit();
      case "llamaModelOverview":
        return s.llamaModelOverview();
      case "exportModelProfile": {
        const exported = s.exportModelProfile();
        const picked = this.win
          ? await dialog.showSaveDialog(this.win, {
              title: "Export CLASP model profile (no tokens or API keys)",
              defaultPath: path.join(s.getState().projectRoot || os.homedir(), exported.filename),
              filters: [{ name: "CLASP model profile JSON", extensions: ["json"] }],
            })
          : await dialog.showSaveDialog({
              title: "Export CLASP model profile (no tokens or API keys)",
              defaultPath: path.join(s.getState().projectRoot || os.homedir(), exported.filename),
              filters: [{ name: "CLASP model profile JSON", extensions: ["json"] }],
            });
        if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
        fs.mkdirSync(path.dirname(picked.filePath), { recursive: true });
        fs.writeFileSync(picked.filePath, exported.json);
        return { ok: true, path: picked.filePath, profile: exported.profile };
      }
      case "importModelProfile": {
        let profile = params.profile;
        if (profile === undefined) {
          const picked = this.win
            ? await dialog.showOpenDialog(this.win, {
                title: "Import CLASP model profile",
                defaultPath: s.getState().projectRoot || os.homedir(),
                properties: ["openFile"],
                filters: [{ name: "CLASP model profile JSON", extensions: ["json"] }],
              })
            : await dialog.showOpenDialog({
                title: "Import CLASP model profile",
                defaultPath: s.getState().projectRoot || os.homedir(),
                properties: ["openFile"],
                filters: [{ name: "CLASP model profile JSON", extensions: ["json"] }],
              });
          const file = picked.filePaths?.[0];
          if (!file) return { ok: false, canceled: true };
          try {
            profile = JSON.parse(fs.readFileSync(file, "utf8"));
          } catch (error) {
            return { ok: false, message: `could not read model profile: ${error instanceof Error ? error.message : String(error)}` };
          }
        }
        return await s.importModelProfile({
          profile,
          ...(params.hfToken != null ? { hfToken: String(params.hfToken) } : {}),
          ...(params.modelsDir != null ? { modelsDir: String(params.modelsDir) } : {}),
          installRuntime: params.installRuntime === true,
          installEmbedding: params.installEmbedding === true,
          downloadAll: params.downloadAll === true,
        });
      }
      case "getLlamaStatus":
        return await s.getLlamaStatus();
      case "getLlamaVisionStatus":
        return s.getLlamaVisionStatus();
      case "getScoutStatus":
        return s.getScoutStatus();
      case "refreshScoutFit":
        return await s.refreshScoutFit();
      case "stopScoutDual":
        return s.stopScoutDualServer();
      case "llamaLocateMmproj":
        return await s.llamaLocateMmproj();
      case "llamaInstall":
        return await s.llamaInstall();
      case "llamaResolveModel":
        return await s.llamaResolveModel(String(params.query ?? ""));
      case "llamaDownloadModel":
        return await s.llamaDownloadModel({
          repo: String(params.repo ?? ""),
          filename: String(params.filename ?? ""),
          catalogId: params.catalogId != null ? String(params.catalogId) : undefined,
        });
      case "llamaStart":
        return await s.llamaStart();
      case "llamaStop":
        return s.llamaStop();
      case "claspedStatus":
        return s.claspedStatus();
      case "claspedSetupCancel":
        cancelSetup();
        return s.claspedStatus();
      case "claspedSetup": {
        const model=desktopKit?.catalog.find(m=>m.key===params.key);
        const mode=params.mode;
        if(!model || (mode!=="download" && mode!=="import"))throw Error("Choose one model from the bundled Clasped catalog.");
        const guard=()=>{
          const current=s.claspedStatus();
          if(updateProgress().installing)throw Error("Finish the Windows update before setup.");
          if(current.running||current.busy||current.selected||current.external||setupBusy())
            throw Error("Finish the current task and release the Clasped model before setup.");
          if(!this.win||this.win.isDestroyed())throw Error("Reopen Models and try again.");
          return this.win;
        };
        const download=mode==="download";
        const picked=await dialog.showOpenDialog(guard(),{
          title:download?"Choose a dedicated folder for "+model.label:"Select the folder containing "+model.label,
          buttonLabel:download?"Use this folder":"Check these files",
          properties:download?["openDirectory","createDirectory"]:["openDirectory"]
        });
        if(picked.canceled||!picked.filePaths[0])return {...s.claspedStatus(),cancelled:true};
        const folder=picked.filePaths[0];
        const size=(model.bytes/2**30).toFixed(2)+" GiB";
        const consent=await dialog.showMessageBox(guard(),{
          type:"question",title:"Clasped setup",message:(download?"Download ":"Use existing files for ")+model.label+"?",
          detail:[download?"Download up to "+size+" of model files. Matching files are checked and reused.":"Check the existing "+size+" of model files. Missing weights will not be downloaded.",
            folder,"Only this model and its required components will be set up. Engine libraries may require additional downloads on the Windows drive. Your existing models and provider settings are kept.",
            "Review the model terms before continuing.",...model.sources.map(src=>src.repo+" · "+src.license+"\n"+src.url)].join("\n\n"),
          buttons:["Cancel",download?"Accept and download":"Accept and verify"],defaultId:0,cancelId:0,noLink:true
        });
        if(consent.response!==1)return {...s.claspedStatus(),cancelled:true};
        guard();
        startSetup(model.key,mode,folder);
        return s.claspedStatus();
      }
      case "claspedLaptop": {
        const action=params.action;
        if(action==="cancel") { cancelLaptopLink(); return s.claspedStatus(); }
        if(action!=="pair" && action!=="reconnect" && action!=="refresh" && action!=="disconnect" && action!=="forget")
          throw Error("Choose a Linked PC action.");
        const code=typeof params.code==="string" && action==="pair" ? params.code : "";
        const current=s.claspedStatus();
        if(current.running || current.busy) throw Error("Finish the current run or connection first.");
        if(action==="refresh" && !current.remote) throw Error("Connect to your PC first.");
        if(action==="pair" || action==="reconnect") {
          if(!this.win || this.win.isDestroyed()) throw Error("Reopen Models and try again.");
          const address=action==="pair" ? laptopAddress(code) : current.laptop?.address;
          if(!address) throw Error("Pair your PC again.");
          const consent=await dialog.showMessageBox(this.win,{
            type:"question", buttons:["Cancel","Use linked model"], defaultId:0, cancelId:0,
            title:"CLASP / Linked PC", message:"Send model requests to "+address+"?",
            detail:"Only connect to your own trusted PC. Prompts, conversation context, attachments and tool results go to its model. Tools still run on this computer under its permissions. Disconnect in Models to restore your saved provider."
          });
          if(consent.response!==1) return {...s.claspedStatus(),cancelled:true};
        }
        return s.selectClasped("",{action,code,remember:params.remember===true});
      }
      case "claspedSelect":
        if (typeof params.id !== "string" || !params.id) throw new Error("Select a Clasped model.");
        return await s.selectClasped(params.id,undefined,params.tuning);
      case "claspedRelease":
        return await s.selectClasped("");
      case "ninferStatus":
        return await s.ninferStatus();
      case "saveNinferConfig":
        return await s.saveNinferConfig({
          exePath: params.exePath != null ? String(params.exePath) : undefined,
          modelPath: params.modelPath != null ? String(params.modelPath) : undefined,
          engramPath: params.engramPath != null ? String(params.engramPath) : undefined,
          port: params.port != null ? Number(params.port) : undefined,
          maxContext: params.maxContext != null ? Number(params.maxContext) : undefined,
          loopAdapterPath: params.loopAdapterPath != null ? String(params.loopAdapterPath) : undefined,
          loopPasses: params.loopPasses != null ? Number(params.loopPasses) : undefined,
          loopCdOmega: params.loopCdOmega != null ? Number(params.loopCdOmega) : undefined,
          loopCdRef: params.loopCdRef === "prev" || params.loopCdRef === "first" ? params.loopCdRef : undefined,
        });
      case "ninferStart":
        return await s.ninferStart();
      case "ninferStop":
        return s.ninferStop();
      case "llamaServerConsole":
        return s.llamaServerConsole({
          lines: params.lines != null ? Number(params.lines) : undefined,
        });
      case "imageDataUrl":
        return this.readImageDataUrl(String(params.path ?? ""));
      case "llamaEnsure":
        return await s.llamaEnsure();
      case "llamaAutoTune":
        return await s.llamaAutoTune({
          modelPath: params.modelPath != null ? String(params.modelPath) : undefined,
          catalogId: params.catalogId != null ? String(params.catalogId) : undefined,
          apply: params.apply === false ? false : undefined,
          force: params.force === true,
        });
      case "llamaApplyRunPreset":
        return await s.llamaApplyRunPreset();
      case "llamaPasteCli":
        return s.llamaPasteCli(String(params.raw ?? params.text ?? params.cli ?? ""));
      case "llamaDeleteQuickRun":
        return s.llamaDeleteQuickRun(String(params.id ?? params.quickRunId ?? ""));
      case "llamaPasteScoutCli":
        return s.llamaPasteScoutCli(
          String(params.raw ?? params.text ?? params.cli ?? ""),
        );
      case "llamaBenchDiscover":
        return s.llamaBenchDiscover();
      case "llamaBenchLastReport":
        return s.llamaBenchLastReport();
      case "llamaBenchTuneCancel":
        return s.llamaBenchTuneCancel();
      case "llamaBenchTuneStart":
        return await s.llamaBenchTuneStart({
          profile:
            params.profile === "balanced" ||
            params.profile === "prompt" ||
            params.profile === "generation" ||
            params.profile === "interactive"
              ? params.profile
              : undefined,
          kv:
            params.kv === "f16" || params.kv === "balanced" || params.kv === "speed"
              ? params.kv
              : undefined,
          quick: params.quick !== false,
          exhaustive: params.exhaustive === true,
          context: params.context != null ? Number(params.context) : undefined,
        });
      case "llamaBenchTuneApply":
        return await s.llamaBenchTuneApply({
          trialId: params.trialId != null ? String(params.trialId) : undefined,
          pinQuickRun: params.pinQuickRun === true,
        });
      case "llamaListLocalModels":
        return await s.llamaListLocalModels();
      case "embeddingModels":
        return s.embeddingModels();
      case "saveEmbeddingConfig":
        return s.saveEmbeddingConfig(params.embedding ?? params);
      case "embeddingProbe":
        return await s.embeddingProbe(params.ref ?? params);
      case "saveLlamaConfig":
        return s.saveLlamaConfig(
          (params.llama as Record<string, unknown>) ??
            (params as Record<string, unknown>),
        );
      case "openPinterestInspiration":
        return await openPinterestInspiration(s.getProjectRoot());
      case "getPinterestApiConfigured":
        return s.getPinterestApiConfigured();
      case "savePinterestApiToken":
        return s.savePinterestApiToken(String(params.token || ""));
      case "pickLlamaPath":
        return await this.pickLlamaPath(
          params.kind === "modelsDir" ||
            params.kind === "serverBinary" ||
            params.kind === "serverDir" ||
            params.kind === "modelFile" ||
            params.kind === "mmprojFile"
            ? params.kind
            : "modelsDir",
        );
      case "saveAgentDefaults":
        return s.saveAgentDefaults({
          brainJudgment: params.brainJudgment as string | undefined,
          intentClarify: params.intentClarify as string | undefined,
          researchStance: params.researchStance as string | undefined,
          researchGate: params.researchGate as string | undefined,
          selfImproveMode: params.selfImproveMode as string | undefined,
          adaptiveTaskLoop:
            typeof params.adaptiveTaskLoop === "boolean"
              ? params.adaptiveTaskLoop
              : undefined,
          tokenBudgets:
            params.tokenBudgets && typeof params.tokenBudgets === "object"
              ? (params.tokenBudgets as Record<string, unknown>)
              : undefined,
        });
      case "getToolPolicy":
        return s.getToolPolicy();
      case "saveToolPolicy":
        return s.saveToolPolicy((params.policy as Record<string, unknown>) ?? params);
      case "listCustomTools":
        return s.listCustomTools();
      case "setCustomToolStatus":
        return s.setCustomToolStatus(
          String(params.id ?? ""),
          String(params.status ?? "pending") as
            | "pending"
            | "approved"
            | "rejected"
            | "disabled",
        );
      case "proposeCustomTool":
        return s.proposeCustomTool({
          name: String(params.name ?? ""),
          description: String(params.description ?? ""),
          commandTemplate: String(params.commandTemplate ?? ""),
          scope: params.scope === "global" ? "global" : "project",
          timeoutMs:
            typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        });
      case "openArtifact":
        return await s.openArtifact({
          path: params.path != null ? String(params.path) : undefined,
          url: params.url != null ? String(params.url) : undefined,
        });
      case "inlineReport":
        return await s.inlineReport(String(params.path ?? ""));
      case "memoryUpdate":
        return s.memoryUpdate(String(params.id ?? ""), (params.patch as Record<string, unknown>) ?? {});
      case "memoryDelete": {
        const sc = String(params.scope ?? "").toLowerCase();
        const scope =
          sc === "global" || sc === "project"
            ? (sc as "global" | "project")
            : undefined;
        return s.memoryDelete(String(params.id ?? ""), scope);
      }
      case "standardsList":
        return s.standardsList();
      case "standardSave":
        return s.standardSave(
          String(params.name ?? ""),
          String(params.content ?? ""),
          params.scope === "global" ? "global" : params.scope === "project" ? "project" : undefined,
        );
      case "standardDelete":
        return s.standardDelete(
          String(params.name ?? ""),
          params.scope === "global" ? "global" : params.scope === "project" ? "project" : undefined,
        );
      case "skillsList":
        return s.skillsList();
      case "skillLoad":
        return s.skillLoad(String(params.name ?? ""));
      case "skillImport":
        return await s.skillImport({
          source: String(params.source ?? ""),
          name: params.name != null ? String(params.name) : undefined,
          global: !!params.global,
          asCapsule: !!params.asCapsule,
        });
      case "pickProjectFolder":
        return this.pickProjectFolder();
      case "openProjectInExplorer":
        return this.openProjectInExplorer();
      case "getMediaToolchain":
        return this.getMediaToolchain();
      case "installMediaTool":
        return this.installMediaTool(String(params.tool ?? ""));
      case "integrationsList":
        return integrationManager.list();
      case "integrationInstall":
        return integrationManager.install(IntegrationRpcRequestSchema.parse({ id: params.id }).id);
      case "integrationUpdate":
        return integrationManager.update(IntegrationRpcRequestSchema.parse({ id: params.id }).id);
      case "integrationHealth":
        return integrationManager.health(IntegrationRpcRequestSchema.parse({ id: params.id }).id);
      case "integrationStart":
        return integrationManager.start(IntegrationRpcRequestSchema.parse({ id: params.id }).id);
      case "integrationStop":
        await integrationManager.stop(IntegrationRpcRequestSchema.parse({ id: params.id }).id);
        return integrationManager.status(IntegrationRpcRequestSchema.parse({ id: params.id }).id);
      case "integrationLogs":
        return { logs: integrationManager.logs(IntegrationRpcRequestSchema.parse({ id: params.id }).id) };
      case "integrationUninstall":
        {
          const request = IntegrationRpcRequestSchema.parse({ id: params.id, ...(params.version ? { version: params.version } : {}) });
          await integrationManager.uninstall(request.id, request.version);
        }
        return { ok: true };
      case "relaunchApp":
        return this.relaunchApp();
      case "installDesktopShortcut":
        return this.installDesktopShortcut();
      case "pickBaselineFolder":
        return this.pickBaselineFolder();
      case "pickIngestSource":
        return this.pickIngestSource(
          String(params.mode ?? "folder") as "file" | "folder",
          params.hintPath != null ? String(params.hintPath) : undefined,
        );
      case "rememberIngestBrowse": {
        const p = String(params.path ?? "").trim();
        if (p) rememberIngestBrowse(p);
        const desk = loadDesktopState();
        return {
          ok: true,
          lastIngestDir: desk.lastIngestDir || null,
          lastIngestSource: desk.lastIngestSource || null,
        };
      }
      case "getIngestBrowseMemory": {
        const desk = loadDesktopState();
        return {
          lastIngestDir: desk.lastIngestDir || null,
          lastIngestSource: desk.lastIngestSource || null,
        };
      }
      case "getProjectOpenPrefs": {
        const desk = loadDesktopState();
        return { initGitOnOpen: desk.initGitOnOpen === true };
      }
      case "setProjectOpenPrefs": {
        const initGitOnOpen = params.initGitOnOpen === true;
        persistDesktopState({ initGitOnOpen });
        return { initGitOnOpen };
      }
      case "ensureProjectGit": {
        const root = String(params.root || s.getState().projectRoot || "").trim();
        if (!root) return { ok: false, error: "no project folder" };
        const git = await this.ensureGitForProject(root);
        return { ok: !git.error || !!git.created || !!git.already, ...git };
      }
      case "saveBaselineDir": {
        const result = s.saveBaselineDir(String(params.baselineDir ?? ""));
        persistDesktopState({
          baselineDir: result.baselineDir || undefined,
        });
        return result;
      }
      case "baselineStatus":
        return s.baselineStatus();
      case "saveBaselineSource": {
        const result = await s.saveBaselineSource({
          source: params.source != null ? String(params.source) : undefined,
          dir: params.dir != null ? String(params.dir) : undefined,
          url: params.url != null ? String(params.url) : undefined,
          ref: params.ref != null ? String(params.ref) : undefined,
          subdir: params.subdir != null ? String(params.subdir) : undefined,
        });
        if (result.ok && result.baselineDir) {
          persistDesktopState({ baselineDir: result.baselineDir });
        }
        return result;
      }
      case "syncBaselineRepo":
        return s.syncBaselineRepo();
      case "distillBaselineStandard":
        return s.distillBaselineStandard(
          params.name != null ? String(params.name) : undefined,
          {
            mode:
              String(params.mode ?? "").toLowerCase() === "merge" ? "merge" : "replace",
          },
        );
      case "promoteStandardGlobal":
        return s.promoteStandardGlobal(
          params.name != null ? String(params.name) : undefined,
        );
      case "standardConflictStatus":
        return s.standardConflictStatus(
          params.name != null ? String(params.name) : undefined,
        );
      case "getDistillReport":
        return s.getDistillReport();
      case "capsuleIngestStart":
        return s.capsuleIngestStart({
          input: String(params.input ?? ""),
          goal: String(params.goal ?? ""),
          scope: String(params.scope ?? "project"),
        });
      case "capsuleIngestStatus":
        return s.capsuleIngestStatus(params.jobId != null ? String(params.jobId) : undefined, params.page);
      case "capsuleIngestInspect":
        return s.capsuleIngestInspect(params);
      case "capsuleIngestControl":
        return s.capsuleIngestControl(
          String(params.jobId ?? ""),
          String(params.action ?? "pause") as "pause" | "resume" | "cancel" | "retry",
        );
      case "estimateIngestCost":
        return s.estimateIngestCost(String(params.source ?? ""));
      case "estimateBaselineDistillCost":
        return s.estimateBaselineDistillCost();
      case "estimateResearchCapsuleCost":
        return s.estimateResearchCapsuleCost();
      case "listProcessedOrphans":
        return s.listProcessedOrphans(
          params.kind != null ? String(params.kind) : undefined,
          params.corpusRoot != null ? String(params.corpusRoot) : undefined,
        );
      case "resolveProcessedOrphans":
        return s.resolveProcessedOrphans(
          Array.isArray(params.decisions) ? params.decisions : [],
        );
      case "getState":
        return s.getState();
      case "memoryDiagnostics": {
        // Long-run memory attribution: main-process totals + what the live session
        // still retains (the renderer half is window.ClaspApp.uiStats()).
        const usage = process.memoryUsage();
        return {
          process: {
            rss: usage.rss,
            heapUsed: usage.heapUsed,
            heapTotal: usage.heapTotal,
            external: usage.external,
            arrayBuffers: usage.arrayBuffers,
          },
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          session: s.memoryDiagnostics(),
        };
      }
      case "listWorkspaceMentions": {
        const root = String(s.getState().projectRoot || "").trim();
        const query = String(params.query ?? "");
        const limit = params.limit ?? 24;
        if (!root) return { root: "", items: [], truncated: false };
        const mentions = listWorkspaceMentions(root, { query, limit });
        // Installed MCP servers are @-tag targets too: the tag is what grants that server's
        // tools to the run, so they belong in the same menu as paths rather than off in
        // Settings where the tag text has to be remembered and typed exactly.
        const mcpItems = (() => {
          try {
            return mcpMentionItems(s.listMcpMentionServers(), query);
          } catch {
            return [];
          }
        })();
        // The built-in review owns this tag. A remote server cannot shadow it.
        return { ...mentions, items: [...pentestMentionItems(query), ...mcpItems.filter(row => row.name !== "pentest"), ...mentions.items] };
      }
      case "getMcpStatus":
        return this.getMcpStatus();
      case "setMcpServer":
        return await this.setMcpServer({
          enabled: typeof params.enabled === "boolean" ? params.enabled : undefined,
          port: typeof params.port === "number" ? params.port : undefined,
          fullControl:
            typeof params.fullControl === "boolean" ? params.fullControl : undefined,
        });
      case "setWindowCompact":
        return this.setWindowCompact(params.compact === true, {
          profile:
            params.profile === "assistantViewer"
              ? "assistantViewer"
              : params.profile === "assistant"
                ? "assistant"
                : "mcp",
        });
      case "openImageStudio":
        return this.openImageStudio();
      case "viewerPresent":
        return this.viewerPresent({
          mode: params.mode != null ? String(params.mode) : undefined,
          url: params.url != null ? String(params.url) : undefined,
          text: params.text != null ? String(params.text) : undefined,
          title: params.title != null ? String(params.title) : undefined,
          previewPath: params.previewPath != null ? String(params.previewPath) : undefined,
          showFiles: params.showFiles === true,
        });
      case "viewerClose":
        return this.viewerClose();
      case "viewerToggle":
        return this.viewerToggle({
          mode: params.mode != null ? String(params.mode) : undefined,
          url: params.url != null ? String(params.url) : undefined,
          text: params.text != null ? String(params.text) : undefined,
          title: params.title != null ? String(params.title) : undefined,
          previewPath: params.previewPath != null ? String(params.previewPath) : undefined,
        });
      case "viewerIsOpen":
        return this.viewerIsOpen();
      case "viewerLastSession":
        return this.viewerLastSession();
      case "viewerReload":
        return this.viewerReload({
          path: params.path != null ? String(params.path) : undefined,
          reason: params.reason != null ? String(params.reason) : undefined,
        });
      case "viewerListPresentable":
        return this.viewerListPresentable();
      case "viewerLocalApp":
        return await this.viewerLocalApp();
      case "viewerNavigate":
        return this.viewerNavigate(String(params.url ?? ""));
      case "viewerResolveWorkspaceFile":
        return await this.viewerOpenWorkspaceFile(String(params.path ?? ""), true);
      case "viewerOpenWorkspaceFile":
        return await this.viewerOpenWorkspaceFile(String(params.path ?? ""));
      case "resultBubblePresent":
        return this.resultBubblePresent({
          text: params.text != null ? String(params.text) : undefined,
          title: params.title != null ? String(params.title) : undefined,
          url: params.url != null ? String(params.url) : undefined,
        });
      case "resultBubbleClose":
        return this.resultBubbleClose();
      case "contextCapsulePresent":
        return await this.contextCapsulePresent();
      case "contextCapsuleClose":
        return this.contextCapsuleClose();
      case "contextCapsuleIsOpen":
        return this.contextCapsuleIsOpen();
      case "getDeveloperMode":
        return this.getDeveloperMode();
      case "unlockDeveloperMode":
        return this.unlockDeveloperMode(String(params.password ?? ""));
      case "setDeveloperMode":
        return this.setDeveloperMode(params.enabled === true);
      case "getDeveloperSettings":
        if (!isDeveloperModeEnabled()) return { ok: false, error: "developer mode required" };
        return s.getDeveloperSettings();
      case "setDeveloperSettings": {
        if (!isDeveloperModeEnabled()) return { ok: false, error: "developer mode required" };
        const patch: { elevatedControl?: boolean; allowElevatedShell?: boolean } = {};
        if (typeof params.elevatedControl === "boolean") patch.elevatedControl = params.elevatedControl;
        if (typeof params.allowElevatedShell === "boolean") patch.allowElevatedShell = params.allowElevatedShell;
        return await s.setDeveloperSettings(patch);
      }
      case "exportContextJson":
        return await this.exportContextJson();
      case "runPeelCalibration":
        return await this.runPeelCalibration({
          trialsPerLevel:
            params.trialsPerLevel != null ? Number(params.trialsPerLevel) : undefined,
        });
      case "abortPeelCalibration":
        return this.abortPeelCalibration();
      case "getPeelCalibrationStatus":
        return this.getPeelCalibrationStatus();
      case "setReceiverPeelEnabled":
        if (!isDeveloperModeEnabled()) {
          return { ok: false, error: "developer mode required" };
        }
        return this.session.setReceiverPeelEnabled(params.enabled !== false);
      case "setReceiverPeelMode":
        if (!isDeveloperModeEnabled()) {
          return { ok: false, error: "developer mode required" };
        }
        return this.session.setReceiverPeelMode(String(params.mode ?? ""));
      case "getContextCapsule":
        return s.getContextCapsule();
      // Diagnosis for a machine that feels slow after a long run: how many capsule pushes were sent,
      // how many were skipped as unchanged, and the coalescing window. Reachable from the renderer
      // devtools console as `window.clasp.rpc("contextCapsulePerf")`.
      case "contextCapsulePerf":
        return this.contextCapsulePerf();
      case "saveContextNotes": {
        const saved = s.saveContextNotes(String(params.text ?? ""));
        this.broadcastContextCapsule();
        return saved;
      }
      case "contextCapsuleCompact": {
        const compacted = await s.contextCapsuleCompact();
        this.broadcastContextCapsule();
        return compacted;
      }
      case "liveInspectTag":
        return this.liveInspectTag({
          tag: params.tag != null ? String(params.tag) : undefined,
          kind: params.kind != null ? String(params.kind) : undefined,
          selector: params.selector != null ? String(params.selector) : undefined,
          text: params.text != null ? String(params.text) : undefined,
          tagName: params.tagName != null ? String(params.tagName) : undefined,
          pageUrl: params.pageUrl != null ? String(params.pageUrl) : undefined,
          pageTitle: params.pageTitle != null ? String(params.pageTitle) : undefined,
          favicon: params.favicon != null ? String(params.favicon) : undefined,
          canonical: params.canonical != null ? String(params.canonical) : undefined,
          href: params.href != null ? String(params.href) : undefined,
          role: params.role != null ? String(params.role) : undefined,
          context: params.context,
          media: params.media,
          styles: params.styles,
          html: params.html != null ? String(params.html) : undefined,
          capturedAt: params.capturedAt != null ? String(params.capturedAt) : undefined,
        });
      case "windowControls":
        return this.windowControls(
          params.action === "minimize" || params.action === "close" || params.action === "maximize"
            ? params.action
            : "minimize",
        );
      case "windowState":
        return this.windowState();
      case "getAppPaths":
        return this.getAppPaths();
      case "openExternal": {
        const target = String(params.url ?? "").trim();
        if (!/^https?:\/\//i.test(target) && !target.startsWith("file:")) {
          return { ok: false, error: "openExternal requires http(s) or file URL" };
        }
        await shell.openExternal(target);
        return { ok: true, url: target };
      }
      case "getAssistantPrefs":
        return s.getAssistantPrefs();
      case "getGeneratedMediaCredentials":
        return s.getGeneratedMediaCredentials();
      case "saveFalApiKey":
        return s.saveFalApiKey(String(params.apiKey ?? ""), params.clear === true);
      case "saveAssistantPrefs":
        return s.saveAssistantPrefs(params);
      case "assistantSpeak":
        return await s.assistantSpeak(String(params.text ?? ""));
      case "assistantTranscribeAudio":
        return await s.assistantTranscribeAudio({
          audioBase64: String(params.audioBase64 ?? ""),
          mimeType: params.mimeType != null ? String(params.mimeType) : undefined,
        });
      case "listMcpClients":
        return s.listMcpClients();
      case "authorizeMcpClient":
        return s.authorizeMcpClient(String(params.id || ""), url => shell.openExternal(url));
      case "prepareMcpInstall":
        return s.prepareMcpInstall(params);
      case "installMcpProposal":
        return s.installMcpProposal(String(params.id || ""), String(params.hash || ""));
      case "manageMcpInstall": {
        const action = String(params.action);
        if (!["details", "update", "rollback", "uninstall"].includes(action)) throw new Error("Invalid managed MCP action");
        return s.manageMcpInstall(String(params.id || ""), action as "details" | "update" | "rollback" | "uninstall");
      }
      case "pickMcpRuntime": {
        const picked = await dialog.showOpenDialog({ title: "Select installed Node.js or Python runtime to copy into CLASP", properties: ["openFile"], filters: [{ name: "Runtime executable", extensions: ["exe"] }] });
        return { path: picked.canceled ? undefined : picked.filePaths[0] };
      }
      case "implementMcpClient":
        return await s.implementMcpClient({
          config: String(params.config ?? ""),
          name: params.name != null ? String(params.name) : undefined,
          scope: String(params.scope ?? "").toLowerCase() === "global" ? "global" : "project",
        });
      case "setMcpClientStatus":
        return await s.setMcpClientStatus({
          id: String(params.id ?? ""),
          status: String(params.status ?? "disabled") as
            | "pending"
            | "enabled"
            | "disabled"
            | "error",
        });
      case "removeMcpClient":
        return await s.removeMcpClient(String(params.id ?? ""));
      case "refreshMcpClients":
        return await s.refreshMcpClientConnections();
      default:
        throw new Error(`unknown rpc method "${method}"`);
    }
  }

  private async pickProjectFolder(): Promise<{
    root?: string;
    cancelled?: boolean;
    git?: { created?: boolean; already?: boolean; error?: string; output?: string };
  }> {
    if (!this.win) return { cancelled: true };
    const picked = await dialog.showOpenDialog(this.win, {
      title: "Choose the CLASP project folder",
      defaultPath: this.session.getState().projectRoot,
      properties: ["openDirectory", "createDirectory"],
    });
    const root = picked.filePaths[0];
    if (picked.canceled || !root) return { cancelled: true };
    return this.openAtProject(root);
  }

  /**
   * Switch workspace to an existing folder (CLI / Explorer / second-instance).
   * No-ops if a run is active — returns error for the caller to surface.
   * When desktop.initGitOnOpen is set, ensures a git repo so git_* tools work.
   */
  openAtProject(root: string): {
    root?: string;
    error?: string;
    git?: { created?: boolean; already?: boolean; error?: string; output?: string };
  } {
    const abs = path.resolve(String(root || "").trim());
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { error: `folder not found: ${root}` };
    }
    const previousRoot = this.session.getProjectRoot();
    try {
      this.session.setProjectRoot(abs);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    this.resetSessionSurfaces(previousRoot !== this.session.getProjectRoot());
    persistRoot(abs);
    this.ide.rootChanged();
    clearEnvironmentProbeCache(abs);
    if (this.session.getConfig().mcpServerEnabled) {
      void this.syncMcpBridge(true);
    }
    void this.session.refreshMcpClientConnections();
    this.onEngineEvent(
      annotateEvent("status", {
        message: `project root: ${abs}`,
        projectRoot: abs,
      }),
    );
    if (this.win) {
      if (this.win.isMinimized()) this.win.restore();
      this.win.show();
      this.win.focus();
    }
    // Fire-and-forget git ensure when toggle is on — do not block open.
    const wantGit = loadDesktopState().initGitOnOpen === true;
    if (wantGit) {
      void this.ensureGitForProject(abs).then((git) => {
        if (git.created) {
          this.onEngineEvent(
            annotateEvent("status", {
              message: `git ready: ${git.output || "initialized"}`,
              projectRoot: abs,
            }),
          );
        } else if (git.error) {
          this.onEngineEvent(
            annotateEvent("status", {
              message: `git init skipped: ${git.error}`,
              projectRoot: abs,
              degraded: true,
            }),
          );
        }
      });
    }
    return { root: abs };
  }

  private async ensureGitForProject(root: string): Promise<{
    created?: boolean;
    already?: boolean;
    error?: string;
    output?: string;
  }> {
    try {
      const result = await ensureProjectGitRepo(root);
      clearEnvironmentProbeCache(root);
      return result;
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Open the current working / project folder in the OS file manager. */
  private async openProjectInExplorer(): Promise<{
    ok: boolean;
    path?: string;
    error?: string;
  }> {
    const root = this.session.getState().projectRoot;
    if (!root) return { ok: false, error: "no project folder set" };
    if (!fs.existsSync(root)) {
      return { ok: false, path: root, error: "project folder does not exist" };
    }
    const err = await shell.openPath(root);
    if (err) return { ok: false, path: root, error: err };
    return { ok: true, path: root };
  }

  private async getMediaToolchain() {
    const { getMediaToolchainStatus } = await import("../core/media/toolchain");
    const status = getMediaToolchainStatus();
    const cfg = this.session.getConfig();
    const caps = this.session.getProviderCapabilities();
    const out: Record<string, unknown> = {
      ...status,
      visionConfigured: !!caps.vision,
      provider: cfg.provider?.provider,
      model: cfg.provider?.model,
    };
    if (cfg.provider?.provider === "llamacpp") {
      out.llamaVision = this.session.getLlamaVisionStatus();
    }
    return out;
  }

  private async installMediaTool(toolRaw: string) {
    const { installMediaTool } = await import("../core/media/toolchain");
    const tool =
      toolRaw === "ffmpeg" || toolRaw === "whisper" || toolRaw === "ytdlp"
        ? toolRaw
        : null;
    if (!tool) {
      return {
        ok: false,
        tool: toolRaw,
        summary: "unknown tool",
        restartRequired: false,
        error: `unknown tool "${toolRaw}" — use ffmpeg | whisper | ytdlp`,
      };
    }
    return installMediaTool(tool);
  }

  private relaunchApp(): { ok: boolean } {
    app.relaunch();
    app.exit(0);
    return { ok: true };
  }

  /** Install Desktop + Start Menu shortcuts that launch without a terminal. */
  private async installDesktopShortcut(): Promise<{
    ok: boolean;
    desktop?: string;
    startMenu?: string;
    error?: string;
    detail?: string;
  }> {
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const execFileAsync = promisify(execFile);
    const root = app.getAppPath();
    const ps1 = path.join(root, "scripts", "install-shortcuts.ps1");
    const icoJs = path.join(root, "scripts", "ensure-icon-ico.js");
    if (!fs.existsSync(ps1)) {
      return {
        ok: false,
        error:
          "shortcut installer missing — run from the CLASP repo (npm run shortcut), or build a packaged installer (npm run dist)",
      };
    }
    try {
      if (fs.existsSync(icoJs)) {
        await execFileAsync(process.execPath, [icoJs], {
          cwd: root,
          windowsHide: true,
          // Inside Electron, process.execPath is electron.exe. ensure-icon-ico.js
          // is a Node script; without this it is treated as a second Electron app
          // (the same failure class fixed for clasp_dev_selftest).
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          maxBuffer: 2 * 1024 * 1024,
        });
      }
      const { stdout, stderr } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1],
        { cwd: root, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      );
      const out = `${stdout || ""}\n${stderr || ""}`;
      const desk = /OK desktop=(.+)/.exec(out)?.[1]?.trim();
      const start = /OK startmenu=(.+)/.exec(out)?.[1]?.trim();
      return {
        ok: true,
        desktop: desk,
        startMenu: start,
        detail: out.trim(),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async pickBaselineFolder(): Promise<{ path?: string; cancelled?: boolean }> {
    if (!this.win) return { cancelled: true };
    const state = this.session.getState();
    const cfg = this.session.getConfig();
    const picked = await dialog.showOpenDialog(this.win, {
      title: "Choose expectations / baseline directory",
      defaultPath: cfg.baselineDir || state.projectRoot,
      properties: ["openDirectory"],
    });
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return { cancelled: true };
    return { path: dir };
  }

  private async pickMemoryExportPath(
    scope: "project" | "global",
    kind: "json" | "bundle" = "json",
  ): Promise<{ path?: string; cancelled?: boolean }> {
    if (!this.win) return { cancelled: true };
    const root = this.session.getState().projectRoot;
    const stamp = new Date().toISOString().slice(0, 10);
    const bundle = kind === "bundle";
    const defaultName = bundle
      ? `clasp-${scope}-capsules-${stamp}.clasp-capsules.json`
      : scope === "global"
        ? `clasp-global-memory-${stamp}.json`
        : `clasp-project-memory-${stamp}.json`;
    const picked = await dialog.showSaveDialog(this.win, {
      title: bundle
        ? (scope === "global"
            ? "Export global capsule bundle (canonical capsules + archives)"
            : "Export project capsule bundle (canonical capsules + archives)")
        : (scope === "global"
            ? "Export global capsule memory (JSON)"
            : "Export project capsule memory (JSON)"),
      defaultPath: root ? path.join(root, defaultName) : defaultName,
      filters: bundle
        ? [{ name: "CLASP capsule bundle", extensions: ["json"] }]
        : [{ name: "CLASP memory JSON", extensions: ["json"] }],
    });
    if (picked.canceled || !picked.filePath) return { cancelled: true };
    return { path: picked.filePath };
  }

  private async pickMemoryImportPath(
    kind: "json" | "bundle" = "json",
  ): Promise<{ path?: string; cancelled?: boolean }> {
    if (!this.win) return { cancelled: true };
    const root = this.session.getState().projectRoot;
    const picked = await dialog.showOpenDialog(this.win, {
      title: kind === "bundle" ? "Import capsule bundle" : "Import capsule memory JSON",
      defaultPath: root || undefined,
      properties: ["openFile"],
      filters: kind === "bundle"
        ? [{ name: "CLASP capsule bundle", extensions: ["json"] }]
        : [{ name: "CLASP memory JSON", extensions: ["json"] }],
    });
    const file = picked.filePaths[0];
    if (picked.canceled || !file) return { cancelled: true };
    return { path: file };
  }

  private async pickLlamaPath(
    kind: "modelsDir" | "serverBinary" | "serverDir" | "modelFile" | "mmprojFile",
  ): Promise<{ path?: string; cancelled?: boolean; resolved?: string; message?: string }> {
    if (!this.win) return { cancelled: true };
    const cfg = this.session.getConfig() as {
      llama?: { modelsDir?: string; serverBinary?: string; modelPath?: string; mmprojPath?: string };
    };
    if (kind === "modelsDir") {
      const picked = await dialog.showOpenDialog(this.win, {
        title: "Choose GGUF models folder (e.g. .lmstudio/models)",
        defaultPath:
          cfg.llama?.modelsDir ||
          path.join(os.homedir(), ".lmstudio", "models") ||
          undefined,
        properties: ["openDirectory"],
      });
      const dir = picked.filePaths[0];
      if (picked.canceled || !dir) return { cancelled: true };
      return { path: dir };
    }
    if (kind === "mmprojFile") {
      const picked = await dialog.showOpenDialog(this.win, {
        title: "Choose vision projector (mmproj-*.gguf)",
        defaultPath:
          cfg.llama?.mmprojPath ||
          cfg.llama?.modelPath ||
          cfg.llama?.modelsDir ||
          undefined,
        properties: ["openFile"],
        filters: [{ name: "GGUF mmproj", extensions: ["gguf"] }],
      });
      const file = picked.filePaths[0];
      if (picked.canceled || !file) return { cancelled: true };
      return { path: file };
    }
    if (kind === "modelFile") {
      const picked = await dialog.showOpenDialog(this.win, {
        title: "Choose a GGUF model file",
        defaultPath: cfg.llama?.modelPath || cfg.llama?.modelsDir || undefined,
        properties: ["openFile"],
        filters: [{ name: "GGUF", extensions: ["gguf"] }],
      });
      const file = picked.filePaths[0];
      if (picked.canceled || !file) return { cancelled: true };
      return { path: file };
    }
    // serverDir / serverBinary: Windows cannot reliably mix openFile+openDirectory.
    if (kind === "serverDir") {
      const picked = await dialog.showOpenDialog(this.win, {
        title: "Choose folder containing llama-server (e.g. .lmstudio or backends)",
        defaultPath:
          cfg.llama?.serverBinary ||
          path.join(os.homedir(), ".lmstudio") ||
          undefined,
        properties: ["openDirectory"],
      });
      const dir = picked.filePaths[0];
      if (picked.canceled || !dir) return { cancelled: true };
      const { resolveAndPreferServerBinary } = await import(
        "../core/integrations/llamacpp"
      );
      const resolved = resolveAndPreferServerBinary(dir);
      return {
        path: resolved.ok ? resolved.path : dir,
        resolved: resolved.ok ? resolved.path : undefined,
        message: resolved.message,
      };
    }
    const picked = await dialog.showOpenDialog(this.win, {
      title: "Choose llama-server.exe",
      defaultPath: cfg.llama?.serverBinary || undefined,
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [{ name: "Executable", extensions: ["exe"] }]
          : undefined,
    });
    const file = picked.filePaths[0];
    if (picked.canceled || !file) return { cancelled: true };
    const { resolveAndPreferServerBinary } = await import(
      "../core/integrations/llamacpp"
    );
    const resolved = resolveAndPreferServerBinary(file);
    return {
      path: resolved.ok ? resolved.path : file,
      resolved: resolved.ok ? resolved.path : undefined,
      message: resolved.message,
    };
  }

  /** Pick any file or folder to ingest into capsules (not the baseline).
   *  Opens in the global last-ingest folder (~/.clasp/desktop.json), independent of workdir. */
  private async pickIngestSource(
    mode: "file" | "folder",
    hintPath?: string,
  ): Promise<{ path?: string; cancelled?: boolean; mode?: "file" | "folder" }> {
    if (!this.win) return { cancelled: true };
    const state = this.session.getState();
    const isFolder = mode !== "file";
    const startDir =
      resolveIngestBrowseDir(hintPath, state.projectRoot) ||
      app.getPath("documents");
    const picked = await dialog.showOpenDialog(this.win, {
      title: isFolder ? "Choose a folder to ingest into capsules" : "Choose a file to ingest into capsules",
      defaultPath: startDir,
      properties: isFolder ? ["openDirectory"] : ["openFile"],
    });
    const chosen = picked.filePaths[0];
    if (picked.canceled || !chosen) return { cancelled: true };
    rememberIngestBrowse(chosen);
    return { path: chosen, mode: isFolder ? "folder" : "file" };
  }
}

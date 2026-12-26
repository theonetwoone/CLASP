// CLASP desktop — Electron main process. Boots the window and hosts the
// agent engine (EngineHost) in this process; the renderer is a thin protocol
// client that talks over clasp:rpc / clasp:event and never touches Node.

import { app, BrowserWindow, screen, session, globalShortcut, dialog, safeStorage } from "electron";
import { cancelSetup } from "../core/integrations/clasped-setup";
import { connectPreviewReceiver } from "./preview-follow";
import { configureLaptopLink, shutdownDesktopRuntime } from "../core/integrations/clasped";
import { LaptopLink } from "../core/integrations/laptop-link";
import { connectPhoneLink } from "./phone-link";
import { bootDesktop } from "./startup";
import * as os from "os";
import { stopDesktopSessions } from "../core/integrations/windows-desktop";
import * as fs from "fs";
import * as path from "path";
import { bootSqlJs } from "../core/sqljs";
import { integrationManager } from "../core/integrations/manager";
import { shutdownLocalEmbeddingRuntimes } from "../core/search/managed-embedding";
import { stopNinfer } from "../core/integrations/ninfer";
import { stopLlama } from "../core/integrations/llamacpp";
import { EngineHost, parseProjectRootFromArgv } from "./engine-host";
import { shutdownBrowseSessions } from "./browse-page";
import {
  applySoftProcessBudgetEnv,
  electronLaunchJsFlags,
  softMaxOldSpaceMb,
} from "./process-budget";

// Soft ceilings only — raise V8/heap budget without locking RAM from other apps.
// Launch scripts also pass --js-flags so the main isolate sees the ceiling early.
applySoftProcessBudgetEnv();
/**
 * BOOT TRACE. A silent "nothing opens" is the worst desktop failure mode: the
 * shortcut fires, Electron exits 0, and no window appears. Every boot phase is
 * appended to %TEMP%\clasp-boot.log before it can fail, so a launch that dies
 * before any window exists still leaves a readable reason (single-instance lock,
 * module load, fatal startup report). Best-effort only — diagnostics must never
 * be the reason the app cannot start.
 */
function bootTrace(stage: string): void {
  const line = [
    new Date().toISOString(),
    stage,
    `pid=${process.pid}`,
    `appPath=${app.getAppPath()}`,
    `userData=${app.getPath("userData")}`,
  ].join(" ");
  const targets: string[] = [];
  try {
    targets.push(path.join(os.tmpdir(), "clasp-boot.log"));
  } catch {
    /* ignore */
  }
  try {
    // The app-data copy is the one a user can find and send: %APPDATA%\clasp\clasp-boot.log
    targets.push(path.join(app.getPath("userData"), "clasp-boot.log"));
  } catch {
    /* ignore */
  }
  for (const file of targets) {
    try {
      fs.appendFileSync(file, `${line}\n`);
    } catch {
      /* diagnostics must not break boot */
    }
  }
}
bootTrace("module-loaded");
try {
  const heapMb = softMaxOldSpaceMb();
  app.commandLine.appendSwitch("js-flags", electronLaunchJsFlags(heapMb));
  // Keep the agent/MCP HUD responsive when the window is small / unfocused.
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-background-timer-throttling");
} catch {
  /* ignore — tests / headless */
}

// A previous CLASP may still be shutting down when a shortcut is clicked twice
// in quick succession. Retry the single-instance lock briefly before treating
// it as a real conflict; only the "still locked" case quits (with a visible
// dialog + boot log) instead of the old silent exit-0 "nothing opened".
function sleepBlockingMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no SharedArrayBuffer: skip the delay */
  }
}
let gotTheLock = app.requestSingleInstanceLock();
bootTrace(`single-instance-lock=${gotTheLock}`);
if (!gotTheLock) {
  for (let attempt = 1; attempt <= 3 && !gotTheLock; attempt += 1) {
    sleepBlockingMs(500);
    gotTheLock = app.requestSingleInstanceLock();
    bootTrace(`single-instance-lock-retry-${attempt}=${gotTheLock}`);
  }
}
if (!gotTheLock) {
  // Normal second launch: the primary instance owns the single-instance lock
  // and receives the `second-instance` event. Exit this process silently so a
  // shortcut/double-click focuses the running window instead of showing an
  // "already running" error box.
  bootTrace("single-instance secondary launch: focusing the primary instance");
  app.quit();
}

let win: BrowserWindow | null = null;
let host: EngineHost | null = null;

/** Installer/first-run entry point: open the in-app download center. */
const OPEN_DOWNLOADS = process.argv.some(
  (arg) => arg === "--setup=downloads" || arg === "--open-model-manager",
);

function openDownloadsWhenReady(): void {
  if (!OPEN_DOWNLOADS || !win) return;
  let attempts = 0;
  const tick = (): void => {
    attempts += 1;
    if (!win || win.isDestroyed()) return;
    win.webContents
      .executeJavaScript("!!(window.ClaspModelManager && typeof window.ClaspModelManager.open === 'function')")
      .then((ready) => {
        if (ready) {
          win?.webContents.executeJavaScript("window.ClaspModelManager.open()").catch(() => {});
          return;
        }
        if (attempts < 20) setTimeout(tick, 500);
      })
      .catch(() => {
        if (attempts < 20) setTimeout(tick, 500);
      });
  };
  setTimeout(tick, 1200);
}

function appIconPath(): string {
  const base = path.join(app.getAppPath(), "assets");
  const ico = path.join(base, "icon.ico");
  if (process.platform === "win32" && fs.existsSync(ico)) return ico;
  return path.join(base, "icon.png");
}

/** Default size must fit RUN + ANSWER side rail without clipping metrics. */
function defaultWindowBounds(): { width: number; height: number; minWidth: number; minHeight: number } {
  // Allow shrinking into the responsive shell (nav collapses ~720–900px).
  const minWidth = 880;
  const minHeight = 600;
  let width = 1480;
  let height = 940;
  try {
    const area = screen.getPrimaryDisplay().workAreaSize;
    // Leave a little margin so the window doesn't look maximize-stuck on small laptops.
    width = Math.min(Math.max(minWidth, width), Math.max(minWidth, area.width - 48));
    height = Math.min(Math.max(minHeight, height), Math.max(minHeight, area.height - 48));
  } catch {
    /* screen may be unavailable in some test harnesses */
  }
  return { width, height, minWidth, minHeight };
}

function createWindow(): void {
  const bounds = defaultWindowBounds();
  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: bounds.minWidth,
    minHeight: bounds.minHeight,
    // Frameless custom chrome, but keep Windows thick frame so Aero Snap,
    // edge resize, and maximize/restore work. transparent:true disables that.
    frame: false,
    thickFrame: true,
    transparent: false,
    backgroundColor: "#0c0d0e",
    hasShadow: true,
    title: "CLASP",
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      // Docked Viewer embeds guest pages for HTML / localhost preview.
      webviewTag: true,
    },
  });
  win.removeMenu();
  // Allow mic for Whisper capture in the renderer.
  try {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      if (permission === "media") {
        callback(true);
        return;
      }
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
      return permission === "media";
    });
  } catch {
    /* older Electron */
  }
  host?.attachWindow(win);
  // Renderer sources stay uncompiled under src/renderer.
  bootTrace("window-created");
  const rendererPath = path.join(app.getAppPath(), "src", "renderer", "index.html");
  connectPreviewReceiver(win, rendererPath);
  connectPhoneLink(win, rendererPath);
  // Chromium fires 'load' even for an iframe's internal error document.
  // Route the actual network failure to the matching local preview only.
  const owner = win.webContents;
  owner.on("did-fail-load", (_event, code, description, url, main) => {
    if (main || code === -3 || owner.isDestroyed()) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") return;
      owner.send("clasp:preview-load-error", { url: parsed.href, reason: description || String(code) });
    } catch { /* No matching IDE frame. */ }
  });
  win.loadFile(rendererPath);
  win.webContents.once("did-finish-load", openDownloadsWhenReady);
  win.on("closed", () => {
    bootTrace("window-closed");
    win = null;
  });
}

/**
 * Emergency-stop accelerators, tried in order.
 *
 * `Control+Alt+Pause` was the original and is NOT a valid Electron
 * accelerator: every boot threw "conversion failure from Control+Alt+Pause",
 * so the emergency stop silently did not exist while the RUN button still
 * advertised the shortcut. Registration now walks a ladder of valid
 * accelerators, and a rejection costs only that candidate.
 */
const EMERGENCY_STOP_ACCELERATORS = ["Control+Alt+Shift+S", "Control+Alt+End", "Control+Alt+F12"];
let emergencyStopAccelerator: string | null = null;

function reportStartupError(error: unknown, fatal: boolean): void {
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  const log = path.join(os.tmpdir(), "clasp-startup.log");
  try { fs.appendFileSync(log, `${new Date().toISOString()} ${fatal ? "FATAL" : "OPTIONAL"} ${detail}\n`); } catch { /* stderr remains available */ }
  try { bootTrace(`${fatal ? "FATAL" : "OPTIONAL"}-startup ${detail.slice(0, 500)}`); } catch { /* diagnostics best effort */ }
  console.error("[clasp] startup:", detail);
  if (fatal) {
    dialog.showErrorBox("CLASP could not start", `${detail}\n\nDiagnostics: ${log}\nCheckout: ${app.getAppPath()}`);
    app.quit();
  }
}

app.whenReady().then(async () => {
  if(process.platform==="win32") configureLaptopLink(new LaptopLink({
    path:path.join(app.getPath("userData"),"laptop-link.v1"),
    encode:plain=>safeStorage.encryptString(plain),
    decode:encrypted=>safeStorage.decryptString(encrypted),
  }));
  bootTrace("app-ready");
  if (!gotTheLock) return;
  await bootDesktop({
    initialize: async () => {
      bootTrace("initialize:begin");
      await bootSqlJs();
      bootTrace("initialize:sqljs-ready");
      host = new EngineHost();
      host.registerIpc();
      bootTrace("initialize:engine-host-ready");
    },
    // CLASP_HEADLESS=1 boots the real engine + MCP bridge without a visible
    // window, so supervised lanes (dist/scripts/mcp-e2e-check.js) can drive the
    // bridge on a machine with no interactive desktop. Default launches are
    // unchanged: every other value still creates the window.
    createWindow: () => {
      bootTrace(`createWindow:begin headless=${process.env.CLASP_HEADLESS === "1"}`);
      if (process.env.CLASP_HEADLESS !== "1") createWindow();
    },
    registerEmergencyStop: () => {
      for (const accelerator of EMERGENCY_STOP_ACCELERATORS) {
        try {
          if (globalShortcut.register(accelerator, () => { host?.emergencyStop(); })) {
            emergencyStopAccelerator = accelerator;
            return;
          }
        } catch {
          // A value this Electron build rejects must not cost us the next one.
        }
      }
      throw new Error(
        "Emergency stop shortcut unavailable — every candidate accelerator was rejected. " +
        "Use the persistent STOP CONTROL button.",
      );
    },
    connectOptional: async () => {
      if (process.env.CLASP_DEV_MCP_FULL_CONTROL === "1") await host!.bootMcpDeveloperMode();
      else await host!.bootMcpFromConfig();
    },
    report: reportStartupError,
  });
  void integrationManager.processInstallerSelections().then((results) => {
    for (const result of results) {
      if (!result.ok) console.warn(`[clasp] optional component ${result.id}: ${result.error}`);
    }
  }).catch((error) => {
    console.warn("[clasp] optional component receipt:", error);
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch(error => reportStartupError(error, true));

app.on("second-instance", (_event, argv) => {
  const root = parseProjectRootFromArgv(argv);
  if (root && host) {
    const res = host.openAtProject(root);
    if (res.error) {
      console.warn("[clasp] second-instance openAtProject:", res.error);
    }
  } else if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let ownedShutdownComplete = false;
let ownedShutdownStarted = false;
app.on("before-quit", (event) => {
  if (ownedShutdownComplete) return;
  event.preventDefault();
  if (ownedShutdownStarted) return;
  ownedShutdownStarted = true;
  cancelSetup();
  if (emergencyStopAccelerator) {
    try { globalShortcut.unregister(emergencyStopAccelerator); } catch { /* shutdown must not depend on it */ }
  }
  shutdownBrowseSessions();
  host?.emergencyStop();
  // Local inference engines are child processes; closing the desktop must not
  // leave them holding VRAM/RAM. Do this synchronously before the async MCP/
  // integration shutdown so the GPU is released even if that shutdown hangs.
  try { stopNinfer(); } catch { /* not managed */ }
  try { stopLlama(); } catch { /* not managed */ }
  const finish = () => { if (!ownedShutdownComplete) { ownedShutdownComplete = true; app.quit(); } };
  const deadline = setTimeout(finish, 6_000);
  void Promise.allSettled([shutdownDesktopRuntime(), host?.shutdownMcp(), stopDesktopSessions(), integrationManager.shutdownAll(), shutdownLocalEmbeddingRuntimes()])
    .finally(() => { clearTimeout(deadline); finish(); });
});

// CLASP live sandbox Viewer — BrowserWindow with dynamic toolbox + reload-on-write.

import * as path from "path";
import { pathToFileURL } from "node:url";
import type { IpcMainInvokeEvent } from "electron";
import { connectPreviewReceiver } from "./preview-follow";
import { app, BrowserWindow, screen, shell } from "electron";

export type ViewerPresentParams = {
  mode?: "site" | "message";
  url?: string;
  text?: string;
  title?: string;
  /** Project-relative path being previewed (for live reload matching). */
  previewPath?: string;
  /** Open the workspace file picker in the Live chrome. */
  showFiles?: boolean;
  near?: { x: number; y: number; width: number; height: number } | null;
};

let viewerWin: BrowserWindow | null = null;
let viewerReloadTimer: NodeJS.Timeout | null = null;
let pendingReloadReason = "write";
let shellLoadPromise: Promise<void> | null = null;
let viewerPresentSequence = 0;
let lastSite: { url: string; previewPath: string; title: string } = {
  url: "",
  previewPath: "",
  title: "Live",
};

/** Live reasoning/thinking feed mirrored into the viewer's REASONING panel. */
const REASONING_CAP = 400_000;
let reasoningBuf = "";
let reasoningLive = false;
let reasoningProvider = "";
let reasoningModel = "";
let reasoningPending = "";
let reasoningTimer: NodeJS.Timeout | null = null;

function flushViewerReasoning(): void {
  reasoningTimer = null;
  if (!reasoningPending) return;
  if (!viewerWin || viewerWin.isDestroyed() || !viewerWin.isVisible()) {
    reasoningPending = "";
    return;
  }
  const chunk = reasoningPending;
  reasoningPending = "";
  void viewerWin.webContents
    .executeJavaScript(
      `window.__reasoning && window.__reasoning(${JSON.stringify({ append: chunk, live: reasoningLive })})`,
      true,
    )
    .catch(() => {
      /* viewer reloading — drop chunk */
    });
}

/**
 * Feed the viewer's collapsible REASONING panel.
 * reset on run start; text appends (throttled ~150ms to batch token deltas).
 */
export function pushViewerReasoning(p: {
  text?: string;
  reset?: boolean;
  final?: boolean;
  provider?: string;
  model?: string;
}): void {
  if (p.reset) {
    reasoningBuf = "";
    reasoningPending = "";
    reasoningLive = true;
    reasoningProvider = String(p.provider || "");
    reasoningModel = String(p.model || "");
    if (reasoningTimer) {
      clearTimeout(reasoningTimer);
      reasoningTimer = null;
    }
    if (viewerWin && !viewerWin.isDestroyed() && viewerWin.isVisible()) {
      void viewerWin.webContents
        .executeJavaScript(
          `window.__reasoning && window.__reasoning(${JSON.stringify({
            reset: true,
            provider: reasoningProvider,
            model: reasoningModel,
          })})`,
          true,
        )
        .catch(() => {});
    }
    return;
  }
  if (p.text) {
    reasoningBuf += p.text;
    if (reasoningBuf.length > REASONING_CAP) {
      reasoningBuf = reasoningBuf.slice(-Math.floor(REASONING_CAP * 0.75));
    }
    reasoningPending += p.text;
  }
  if (p.final) reasoningLive = false;
  if (!viewerWin || viewerWin.isDestroyed() || !viewerWin.isVisible()) {
    reasoningPending = "";
    return;
  }
  if (p.final) {
    if (reasoningTimer) {
      clearTimeout(reasoningTimer);
      reasoningTimer = null;
    }
    if (reasoningPending) flushViewerReasoning();
    void viewerWin.webContents
      .executeJavaScript(`window.__reasoning && window.__reasoning({"final":true})`, true)
      .catch(() => {});
    return;
  }
  if (!reasoningTimer) {
    reasoningTimer = setTimeout(flushViewerReasoning, 150);
  }
}

function shellPath(): string {
  return path.join(app.getAppPath(), "src", "renderer", "viewer-shell.html");
}

/** A selected page can report observations. Only CLASP Live's own top-level
 * shell can ask the main application to insert or submit an edit. */
export function isPreviewEditor(event: IpcMainInvokeEvent): boolean {
  const win = viewerWin;
  return !!win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    win.webContents.getURL().split("#")[0] === pathToFileURL(shellPath()).href;
}

function placeNear(
  win: BrowserWindow,
  near?: ViewerPresentParams["near"],
): void {
  try {
    const { width, height } = win.getBounds();
    const display = near
      ? screen.getDisplayMatching(near)
      : screen.getPrimaryDisplay();
    const wa = display.workArea;
    // Default LEFT — assistant compact HUD owns the right edge (mascot stays clear).
    let x = wa.x + 16;
    let y = wa.y + 28;
    if (near && near.width > 0) {
      const left = near.x - width - 20;
      const right = near.x + near.width + 20;
      if (left >= wa.x) {
        x = left;
        y = Math.max(wa.y + 8, Math.min(near.y, wa.y + wa.height - height - 8));
      } else if (right + width <= wa.x + wa.width) {
        x = right;
        y = Math.max(wa.y + 8, Math.min(near.y, wa.y + wa.height - height - 8));
      } else {
        // Sides too tight — sit below the HUD, never on top of the mascot.
        x = Math.max(wa.x + 8, Math.min(near.x, wa.x + wa.width - width - 8));
        y = Math.min(near.y + near.height + 12, wa.y + wa.height - height - 8);
      }
    }
    win.setPosition(Math.round(x), Math.round(y));
  } catch {
    /* keep default */
  }
}

function ensureWindow(near?: ViewerPresentParams["near"]): BrowserWindow {
  if (viewerWin && !viewerWin.isDestroyed()) {
    return viewerWin;
  }

  viewerWin = new BrowserWindow({
    width: 560,
    height: 640,
    minWidth: 380,
    minHeight: 320,
    title: "CLASP Live",
    backgroundColor: "#0b0c0a",
    autoHideMenuBar: true,
    show: false,
    // Not always-on-top — other windows (main, dialogs) can sit in front.
    alwaysOnTop: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // Guest pages run in <webview> so Inspect can executeJavaScript (iframe is cross-origin).
      webviewTag: true,
    },
  });

  connectPreviewReceiver(viewerWin, shellPath());
  viewerWin.webContents.setWindowOpenHandler(({ url }) => {
    const target = String(url || "").trim();
    if (/^https?:\/\//i.test(target)) {
      void shell.openExternal(target);
    }
    return { action: "deny" };
  });

  const instance = viewerWin;
  viewerWin.on("closed", () => {
    if (viewerWin && viewerWin !== instance) return;
    if (reasoningTimer) clearTimeout(reasoningTimer);
    reasoningTimer = null;
    reasoningPending = "";
    if (viewerReloadTimer) clearTimeout(viewerReloadTimer);
    viewerReloadTimer = null;
    shellLoadPromise = null;
    viewerPresentSequence += 1;
    viewerWin = null;
  });

  placeNear(viewerWin, near);
  return viewerWin;
}

/** Bump when viewer-shell.html toolbox/chrome changes — forces reload of open windows. */
const SHELL_REV = 22;

async function loadShell(win: BrowserWindow): Promise<void> {
  const current = win.webContents.getURL();
  if (current.includes("viewer-shell.html")) {
    try {
      const rev = await win.webContents.executeJavaScript(
        "Number(window.__claspShellRev||0)",
        true,
      );
      if (Number(rev) === SHELL_REV) return;
    } catch {
      /* reload */
    }
  }
  await win.loadFile(shellPath());
}

/** One host-shell navigation at a time. Multiple preview/open events may land
 * in the same Electron tick; only the newest payload should be presented. */
function ensureShellLoaded(win: BrowserWindow): Promise<void> {
  if (shellLoadPromise) return shellLoadPromise;
  shellLoadPromise = loadShell(win).finally(() => {
    shellLoadPromise = null;
  });
  return shellLoadPromise;
}

function normalizeRel(p: string): string {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim()
    .toLowerCase();
}

function previewPathFromSiteUrl(url: string): string {
  try {
    const u = new URL(String(url || ""));
    const p = decodeURIComponent(u.pathname.replace(/^\/+/, ""))
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .trim();
    if (!p || p === "/" || p.includes("..") || /^https?:\/\//i.test(p)) return "";
    return p;
  } catch {
    return "";
  }
}

export function getSandboxPreviewPath(): string {
  return lastSite.previewPath || previewPathFromSiteUrl(lastSite.url);
}

/** Last site/reasoning for VIEW reopen after close or shell reload. */
export function getLastViewerSession(): {
  url: string;
  previewPath: string;
  title: string;
  hasSite: boolean;
  reasoning: string;
  reasoningLive: boolean;
  reasoningProvider: string;
  reasoningModel: string;
} {
  return {
    url: lastSite.url || "",
    previewPath: lastSite.previewPath || previewPathFromSiteUrl(lastSite.url),
    title: lastSite.title || "Live sandbox",
    hasSite: !!(lastSite.url && /^https?:\/\//i.test(lastSite.url)),
    reasoning: reasoningBuf,
    reasoningLive,
    reasoningProvider,
    reasoningModel,
  };
}

export function resetViewerSession(): void {
  if (reasoningTimer) clearTimeout(reasoningTimer);
  reasoningTimer = null;
  reasoningBuf = reasoningPending = reasoningProvider = reasoningModel = "";
  reasoningLive = false;
  const win = viewerWin;
  if (win && !win.isDestroyed()) {
    void win.webContents.executeJavaScript("window.__resetRun?.()",false).catch(()=>{});
  }
}

export function resetViewerProject(): void {
  ++viewerPresentSequence;
  if (viewerReloadTimer) clearTimeout(viewerReloadTimer);
  viewerReloadTimer = null;
  lastSite = { url: "", previewPath: "", title: "Live" };
  resetViewerSession();
  const win = viewerWin;
  if (win && !win.isDestroyed()) {
    win.setTitle("CLASP Live");
    void win.webContents.executeJavaScript("window.__resetProject?.()",false).catch(()=>{});
  }
}

export function isViewerWindowOpen(): boolean {
  return !!(viewerWin && !viewerWin.isDestroyed() && viewerWin.isVisible());
}

export function closeViewerWindow(): { ok: boolean; open: boolean } {
  if (viewerWin && !viewerWin.isDestroyed()) {
    viewerWin.close();
  }
  if (viewerReloadTimer) clearTimeout(viewerReloadTimer);
  viewerReloadTimer = null;
  shellLoadPromise = null;
  viewerWin = null;
  return { ok: true, open: false };
}

export function reloadViewerWindow(opts?: {
  reason?: string;
  path?: string;
}): { ok: boolean; open: boolean; reloaded: boolean; error?: string } {
  if (!viewerWin || viewerWin.isDestroyed() || !viewerWin.isVisible()) {
    return { ok: true, open: false, reloaded: false };
  }
  if (!lastSite.url) {
    return { ok: true, open: true, reloaded: false, error: "no live site" };
  }
  const written = normalizeRel(opts?.path || "");
  // Ignore harness internals. Any other write while Live is showing should
  // refresh — CSS/JS/assets next to the page count, not only the HTML path.
  if (written.includes("/.clasp/") || written.startsWith(".clasp/")) {
    return { ok: true, open: true, reloaded: false };
  }
  pendingReloadReason = String(opts?.reason || "write");
  if (viewerReloadTimer) clearTimeout(viewerReloadTimer);
  viewerReloadTimer = setTimeout(() => {
    viewerReloadTimer = null;
    const win = viewerWin;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    void win.webContents.executeJavaScript(
      `window.__reloadLive && window.__reloadLive(${JSON.stringify(pendingReloadReason)})`,
      true,
    ).catch(() => {
      // The shell may itself be navigating/closing. A later file event or
      // explicit refresh can retry; cancelled guest navigation is not fatal.
    });
  }, 300);
  return { ok: true, open: true, reloaded: true };
}

export function presentViewerWindow(
  params: ViewerPresentParams,
): { ok: boolean; open: boolean; mode: string; error?: string } {
  const mode = params.mode === "site" ? "site" : "message";
  const title = String(
    params.title || (mode === "site" ? "Live sandbox" : "Result"),
  ).trim();
  try {
    const win = ensureWindow(params.near || null);
    placeNear(win, params.near || null);
    win.setTitle(`${title} — CLASP Live`);

    const url = mode === "site" ? String(params.url || "").trim() : "";
    const previewPath = String(params.previewPath || "").trim();
    const payload = {
      mode,
      url,
      text: mode === "message" ? String(params.text || "") : "",
      title,
      live: mode === "site",
      previewPath,
      showFiles: params.showFiles === true,
      // Replay the in-flight reasoning feed for late-opened windows.
      reasoning: reasoningBuf,
      reasoningLive,
      reasoningProvider,
      reasoningModel,
    };
    if (mode === "site") {
      if (!url) return { ok: false, open: false, mode, error: "viewer site url required" };
      if (!/^https?:\/\//i.test(url) && !url.startsWith("file:")) {
        return { ok: false, open: false, mode, error: "viewer url must be http(s)" };
      }
      lastSite = {
        url,
        previewPath,
        title,
      };
    }

    const presentSequence = ++viewerPresentSequence;
    void (async () => {
      await ensureShellLoaded(win);
      if (
        presentSequence !== viewerPresentSequence ||
        win.isDestroyed() ||
        win !== viewerWin
      ) return;
      // Payload replays the full buffer — drop any queued deltas to avoid doubles.
      reasoningPending = "";
      if (reasoningTimer) {
        clearTimeout(reasoningTimer);
        reasoningTimer = null;
      }
      // A late shell load may span several deltas or the final event.
      Object.assign(payload, {reasoning: reasoningBuf, reasoningLive, reasoningProvider, reasoningModel});
      const js = `window.__present && window.__present(${JSON.stringify(payload)})`;
      await win.webContents.executeJavaScript(js, true);
      try {
        win.setAlwaysOnTop(false);
      } catch {
        /* ignore */
      }
      if (!win.isVisible()) win.show();
      if (win.isMinimized()) win.restore();
      // Bring Live forward when opened/updated, but do not pin it above other apps.
      win.focus();
    })().catch((err) => {
      console.warn("[clasp] viewer present failed:", err);
    });

    return { ok: true, open: true, mode };
  } catch (err) {
    return {
      ok: false,
      open: isViewerWindowOpen(),
      mode,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function toggleViewerWindow(
  params: ViewerPresentParams,
): { ok: boolean; open: boolean; mode?: string; error?: string } {
  if (isViewerWindowOpen()) {
    return closeViewerWindow();
  }
  // Prefer last live site when toggling open with no explicit site.
  if (params.mode !== "site" && lastSite.url) {
    return presentViewerWindow({
      mode: "site",
      url: lastSite.url,
      previewPath: lastSite.previewPath,
      title: lastSite.title || "Live sandbox",
      near: params.near,
    });
  }
  return presentViewerWindow(params);
}

export function showOrReloadLive(url: string, previewPath?: string): void {
  const target = String(url || "").trim();
  if (!target) throw new Error("viewer url is required");
  const sess = getLastViewerSession();
  const sameUrl = sess.url === target;
  const samePath =
    !!previewPath &&
    normalizeRel(sess.previewPath) === normalizeRel(previewPath);
  if (isViewerWindowOpen() && sess.hasSite && (sameUrl || samePath)) {
    reloadViewerWindow({ reason: "live-sync" });
    return;
  }
  openViewerUrl(target, previewPath);
}

/** Open a URL in the live sandbox (artifact / open_preview). */
export function openViewerUrl(url: string, previewPath?: string): void {
  const target = String(url || "").trim();
  if (!target) throw new Error("viewer url is required");
  const res = presentViewerWindow({
    mode: "site",
    url: target,
    previewPath: previewPath || "",
    title: previewPath || target,
  });
  if (!res.ok) {
    void shell.openExternal(target);
  }
}

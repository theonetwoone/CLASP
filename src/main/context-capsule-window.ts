// CONTEXT CAPSULE — dedicated explorer for compiled blocks, live messages,
// compaction peel, and sticky notes. Separate from Live Viewer / result bubble.

import * as path from "path";
import { app, BrowserWindow, screen } from "electron";

let capsuleWin: BrowserWindow | null = null;

function shellPath(): string {
  return path.join(app.getAppPath(), "src", "renderer", "context-capsule.html");
}

function placeNear(win: BrowserWindow, near?: { x: number; y: number; width: number; height: number } | null): void {
  try {
    const { width, height } = win.getBounds();
    const display = near ? screen.getDisplayMatching(near) : screen.getPrimaryDisplay();
    const wa = display.workArea;
    let x = wa.x + 16;
    let y = wa.y + 28;
    if (near && near.width > 0) {
      const left = near.x - width - 16;
      const right = near.x + near.width + 16;
      if (left >= wa.x) {
        x = left;
        y = Math.max(wa.y + 8, Math.min(near.y, wa.y + wa.height - height - 8));
      } else if (right + width <= wa.x + wa.width) {
        x = right;
        y = Math.max(wa.y + 8, Math.min(near.y, wa.y + wa.height - height - 8));
      } else {
        x = Math.max(wa.x + 8, Math.min(near.x, wa.x + wa.width - width - 8));
        y = Math.min(near.y + near.height + 12, wa.y + wa.height - height - 8);
      }
    }
    win.setPosition(Math.round(x), Math.round(y));
  } catch {
    /* keep */
  }
}

function ensureWindow(): BrowserWindow {
  if (capsuleWin && !capsuleWin.isDestroyed()) return capsuleWin;

  capsuleWin = new BrowserWindow({
    width: 520,
    height: 680,
    minWidth: 380,
    minHeight: 420,
    title: "CONTEXT CAPSULE",
    backgroundColor: "#0c0d0e",
    autoHideMenuBar: true,
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  capsuleWin.on("closed", () => {
    capsuleWin = null;
  });

  return capsuleWin;
}

async function loadShell(win: BrowserWindow): Promise<void> {
  await win.loadFile(shellPath());
}

export function isContextCapsuleOpen(): boolean {
  return !!(capsuleWin && !capsuleWin.isDestroyed() && capsuleWin.isVisible());
}

export function closeContextCapsule(): { ok: boolean; open: boolean } {
  if (capsuleWin && !capsuleWin.isDestroyed()) {
    capsuleWin.close();
  }
  capsuleWin = null;
  return { ok: true, open: false };
}

export async function presentContextCapsule(opts?: {
  near?: { x: number; y: number; width: number; height: number } | null;
}): Promise<{ ok: boolean; open: boolean; error?: string }> {
  try {
    const win = ensureWindow();
    if (!win.webContents.getURL() || win.webContents.getURL() === "about:blank") {
      await loadShell(win);
    }
    placeNear(win, opts?.near ?? null);
    if (!win.isVisible()) win.show();
    win.focus();
    return { ok: true, open: true };
  } catch (err) {
    return {
      ok: false,
      open: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function pushContextCapsuleSnapshot(snapshot: unknown): void {
  if (!capsuleWin || capsuleWin.isDestroyed()) return;
  try {
    capsuleWin.webContents.send("clasp:event", {
      type: "context_capsule",
      timestamp: Date.now(),
      data: snapshot,
      mascotActivity: "idle",
      mascotStickyMs: 0,
      mascotStatus: "",
    });
  } catch {
    /* ignore */
  }
}

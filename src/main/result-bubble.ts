// Placement-aware mascot result speech-bubble (separate from the live sandbox Viewer).
// Prefer above the HUD; fall below when near the top of the screen. Tail points at mascot.

import * as path from "path";
import { app, BrowserWindow, screen } from "electron";

export type BubblePresentParams = {
  text?: string;
  title?: string;
  /** Optional site URL — shows OPEN LIVE if set. */
  url?: string;
  near?: { x: number; y: number; width: number; height: number } | null;
};

export type BubbleSide = "above" | "below";

let bubbleWin: BrowserWindow | null = null;
let lastBubble: BubblePresentParams = {};
let onOpenLive: ((url: string) => void) | null = null;

export function setBubbleOpenLiveHandler(fn: ((url: string) => void) | null): void {
  onOpenLive = fn;
}

function bubblePath(): string {
  return path.join(app.getAppPath(), "src", "renderer", "result-bubble.html");
}

function placeBubble(
  win: BrowserWindow,
  near?: BubblePresentParams["near"],
): BubbleSide {
  let side: BubbleSide = "above";
  try {
    const { width, height } = win.getBounds();
    const display = near
      ? screen.getDisplayMatching(near)
      : screen.getPrimaryDisplay();
    const wa = display.workArea;
    const gap = 14;
    let x = wa.x + 24;
    let y = wa.y + 48;

    if (near && near.width > 0) {
      // Center on the mascot HUD horizontally.
      x = Math.round(near.x + near.width / 2 - width / 2);
      x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - width - 8));

      const aboveY = near.y - height - gap;
      const belowY = near.y + near.height + gap;
      const aboveFits = aboveY >= wa.y + 8;
      const belowFits = belowY + height <= wa.y + wa.height - 8;

      if (aboveFits) {
        y = aboveY;
        side = "above";
      } else if (belowFits) {
        y = belowY;
        side = "below";
      } else if (near.y > wa.y + wa.height / 2) {
        // Prefer the side with more room.
        y = Math.max(wa.y + 8, aboveY);
        side = "above";
      } else {
        y = Math.min(belowY, wa.y + wa.height - height - 8);
        side = "below";
      }
    } else {
      x = Math.max(wa.x, wa.x + wa.width - width - 24);
      y = wa.y + 48;
      side = "below";
    }

    win.setPosition(Math.round(x), Math.round(y));
  } catch {
    /* keep */
  }
  return side;
}

function ensureBubble(): BrowserWindow {
  if (bubbleWin && !bubbleWin.isDestroyed()) return bubbleWin;

  bubbleWin = new BrowserWindow({
    width: 340,
    height: 220,
    minWidth: 260,
    minHeight: 140,
    maxWidth: 480,
    maxHeight: 420,
    title: "CLASP",
    backgroundColor: "#00000000",
    transparent: true,
    frame: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  bubbleWin.on("closed", () => {
    bubbleWin = null;
  });

  bubbleWin.on("page-title-updated", (_e, title) => {
    if (title === "CLASP_BUBBLE_OPEN_LIVE") {
      const url = String(lastBubble.url || "").trim();
      if (url && onOpenLive) onOpenLive(url);
    }
  });

  return bubbleWin;
}

export function closeResultBubble(): { ok: boolean; open: boolean } {
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.close();
  bubbleWin = null;
  return { ok: true, open: false };
}

export function isResultBubbleOpen(): boolean {
  return !!(bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible());
}

export function presentResultBubble(
  params: BubblePresentParams,
): { ok: boolean; open: boolean; error?: string } {
  const text = String(params.text || "").trim();
  if (!text) return { ok: false, open: false, error: "empty bubble text" };
  lastBubble = {
    text,
    title: String(params.title || "Result"),
    url: String(params.url || "").trim(),
    near: params.near || null,
  };
  try {
    const win = ensureBubble();
    const side = placeBubble(win, params.near || null);
    const payload = {
      text: lastBubble.text,
      title: lastBubble.title,
      url: lastBubble.url,
      side,
    };
    void (async () => {
      const cur = win.webContents.getURL();
      if (!cur.includes("result-bubble.html")) {
        await win.loadFile(bubblePath());
      }
      await win.webContents.executeJavaScript(
        `window.__presentBubble && window.__presentBubble(${JSON.stringify(payload)})`,
        true,
      );
      const lines = Math.min(12, Math.max(3, Math.ceil(text.length / 42)));
      const h = Math.min(400, 110 + lines * 18);
      win.setSize(340, h);
      placeBubble(win, params.near || null);
      try {
        win.setAlwaysOnTop(true, "floating");
      } catch {
        /* ignore */
      }
      if (!win.isVisible()) win.showInactive();
      try {
        win.moveTop();
      } catch {
        /* ignore */
      }
    })().catch((err) => console.warn("[clasp] bubble present failed:", err));
    return { ok: true, open: true };
  } catch (err) {
    return {
      ok: false,
      open: isResultBubbleOpen(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

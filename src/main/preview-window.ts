// In-app HTML preview window — sandboxed BrowserWindow so "open/show/preview"
// actually shows the page inside CLASP (not only OS browser).

import { BrowserWindow } from "electron";

let previewWin: BrowserWindow | null = null;

export function openInAppPreview(url: string): void {
  const target = String(url || "").trim();
  if (!target) throw new Error("preview url is required");

  if (previewWin && !previewWin.isDestroyed()) {
    previewWin.focus();
    void previewWin.loadURL(target);
    return;
  }

  previewWin = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 480,
    minHeight: 360,
    title: "CLASP Preview",
    backgroundColor: "#0b0c0a",
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  previewWin.on("closed", () => {
    previewWin = null;
  });

  void previewWin.loadURL(target);
}

export function closeInAppPreview(): void {
  if (previewWin && !previewWin.isDestroyed()) previewWin.close();
  previewWin = null;
}

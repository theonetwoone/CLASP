// Preload for Live sandbox <webview> guests — send inspect/console to host via ipc.
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("claspLiveGuest", {
  send: (channel: string, payload?: unknown): void => {
    const ch = String(channel || "");
    if (ch !== "clasp-live-inspect" && ch !== "clasp-live-console") return;
    try {
      ipcRenderer.sendToHost(ch, payload ?? {});
    } catch {
      /* ignore */
    }
  },
});

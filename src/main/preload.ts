// Safe bridge exposed to the renderer (contextIsolation on, sandbox on — the
// page itself gets no Node/Electron powers beyond this surface).
//
//   window.clasp.rpc(method, params) → Promise<{ok, result} | {ok:false, error}>
//   window.clasp.onEvent(cb) → unsubscribe   (engine events, mascot-annotated)
//   window.clasp.offEvent(cb)
//   window.clasp.platform / .versions

import { contextBridge, ipcRenderer, IpcRendererEvent } from "electron";

type EventCallback = (event: unknown) => void;

const listeners = new Map<EventCallback, (e: IpcRendererEvent, event: unknown) => void>();
const ideListeners = new Map<EventCallback, (e: IpcRendererEvent, event: unknown) => void>();

try {
  contextBridge.exposeInMainWorld("clasp", {
    platform: process.platform,
    openLaptopLink: (): Promise<{ok:boolean;error?:string}> => ipcRenderer.invoke("clasp:open-phone-link","laptop"),
    openPhoneLink: (): Promise<{ok:boolean;error?:string}> => ipcRenderer.invoke("clasp:open-phone-link"),
    versions: {
      app: "0.1.0",
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
    rpc: (method: string, params?: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke("clasp:rpc", { method, params: params ?? {} }),
    previewEditState: () => ipcRenderer.invoke("clasp:preview-edit-state"),
    previewEditSubmit: (request: unknown) => ipcRenderer.invoke("clasp:preview-edit-submit", request),
    onPreviewEdit: (cb: (request: unknown) => unknown): (() => void) => {
      const receive = async (_event: IpcRendererEvent, request: { id: string }) => {
        let reply;
        try { reply = await cb(request); }
        catch (error) { reply = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        ipcRenderer.send("clasp:preview-edit-result", request.id, reply);
      };
      ipcRenderer.on("clasp:preview-edit", receive);
      return () => { ipcRenderer.removeListener("clasp:preview-edit", receive); };
    },
    onPreviewLoadError: (cb: EventCallback): (() => void) => {
      const wrapped = (_event: IpcRendererEvent, details: unknown) => cb(details);
      ipcRenderer.on("clasp:preview-load-error", wrapped);
      return () => { ipcRenderer.removeListener("clasp:preview-load-error", wrapped); };
    },
    onPreviewFrame: (cb: EventCallback): (() => void) => {
      const wrapped = (_event: IpcRendererEvent, frame: unknown) => cb(frame);
      ipcRenderer.on("clasp:preview-frame", wrapped);
      ipcRenderer.send("clasp:preview-follow", true);
      return () => {
        ipcRenderer.removeListener("clasp:preview-frame", wrapped);
        if (!ipcRenderer.listenerCount("clasp:preview-frame")) ipcRenderer.send("clasp:preview-follow", false);
      };
    },
    onEvent: (cb: EventCallback): (() => void) => {
      const wrapped = (_e: IpcRendererEvent, event: unknown): void => cb(event);
      listeners.set(cb, wrapped);
      ipcRenderer.on("clasp:event", wrapped);
      return () => {
        ipcRenderer.removeListener("clasp:event", wrapped);
        listeners.delete(cb);
      };
    },
    offEvent: (cb: EventCallback): void => {
      const wrapped = listeners.get(cb);
      if (wrapped) {
        ipcRenderer.removeListener("clasp:event", wrapped);
        listeners.delete(cb);
      }
    },
    /** IDE mode RPC surface (docs/IDE-MODE-CONTRACT.md §7). */
    ideRpc: (method: string, params?: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke("clasp:ide", { method, params: params ?? {} }),
    onIdeEvent: (cb: EventCallback): (() => void) => {
      const wrapped = (_e: IpcRendererEvent, event: unknown): void => cb(event);
      ideListeners.set(cb, wrapped);
      ipcRenderer.on("clasp:ide-event", wrapped);
      return () => {
        ipcRenderer.removeListener("clasp:ide-event", wrapped);
        ideListeners.delete(cb);
      };
    },
    offIdeEvent: (cb: EventCallback): void => {
      const wrapped = ideListeners.get(cb);
      if (wrapped) {
        ipcRenderer.removeListener("clasp:ide-event", wrapped);
        ideListeners.delete(cb);
      }
    },
    /** Live sandbox inspect → insert short element tag into the ask box. */
    onLiveTag: (cb: (payload: unknown) => void): (() => void) => {
      const wrapped = (_e: IpcRendererEvent, payload: unknown): void => cb(payload);
      ipcRenderer.on("clasp:live-tag", wrapped);
      return () => ipcRenderer.removeListener("clasp:live-tag", wrapped);
    },
    onWindowState: (cb: (state: unknown) => void): (() => void) => {
      const wrapped = (_e: IpcRendererEvent, state: unknown): void => cb(state);
      ipcRenderer.on("clasp:window-state", wrapped);
      return () => ipcRenderer.removeListener("clasp:window-state", wrapped);
    },
    onContextUsage: (cb: (usage: unknown) => void): (() => void) => {
      const wrapped = (_e: IpcRendererEvent, usage: unknown): void => cb(usage);
      ipcRenderer.on("clasp:context-usage", wrapped);
      return () => ipcRenderer.removeListener("clasp:context-usage", wrapped);
    },
  });
} catch (err) {
  // Surface preload failures in main logs — blank clasp breaks every RPC.
  console.error("[clasp] preload exposeInMainWorld failed:", err);
}

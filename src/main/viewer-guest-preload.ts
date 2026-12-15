// Preload for Live sandbox <webview> guests — send inspect/console to host via ipc.
import { contextBridge, ipcRenderer } from "electron";

// The main-process tsconfig deliberately excludes DOM globals. Describe just
// the isolated guest surface used in this preload, without changing that config.
type GuestAnchor = { target: string; href: string; protocol: string; hasAttribute(name:string): boolean };
declare const HTMLAnchorElement: new () => GuestAnchor;
declare const window: {
  addEventListener(name: "click", cb: (event: {
    isTrusted: boolean; defaultPrevented: boolean; button: number;
    ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean;
    composedPath(): unknown[]; preventDefault(): void;
  }) => void): void;
  location: { assign(url: string): void };
};

// Keep explicit new-tab link clicks navigable within the existing guest.
// Do not grant the guest a popup window or an operating-system launch.
window.addEventListener("click", event => {
  if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||
      event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
  const link = event.composedPath().find(item => item instanceof HTMLAnchorElement) as GuestAnchor | undefined;
  if (!link || link.target.toLowerCase() !== "_blank" || link.hasAttribute("download")) return;
  if (link.protocol !== "http:" && link.protocol !== "https:") return;
  event.preventDefault();
  window.location.assign(link.href);
});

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

import { BrowserWindow, type BrowserWindowConstructorOptions, type Session } from "electron";
import { randomUUID } from "node:crypto";

// One nonpersistent partition per active research window. An agent's open page
// keeps its state until its owner closes it. A concurrent run never borrows it.
const available = new Map<string, string[]>();
export function researchWindow(
  purpose: "gallery" | "search" | "browse",
  options: BrowserWindowConstructorOptions,
  setUp?: (guest: Session) => void,
): BrowserWindow {
  const clean = available.get(purpose) ?? [];
  available.set(purpose, clean);
  const slot = clean.pop();
  const partition = slot ?? "research-" + purpose + "-" + randomUUID();
  const win = new BrowserWindow({
    ...options,
    webPreferences: { ...options.webPreferences, partition, sandbox:true, contextIsolation:true, nodeIntegration:false },
  });
  const guest = win.webContents.session;
  if (guest && !guest.isPersistent()) {
    let ready = false;
    win.once("closed", () => {
      // Keep the pool small for long sessions. Discard a slot on any cleanup failure.
      void (async () => {
        // Let the window close and let a synchronous process exit complete
        // before scheduling work on Chromium's network service.
        await new Promise<void>(resolve => setImmediate(resolve));
        await guest.closeAllConnections();
        await Promise.all([guest.clearData(), guest.clearCache(), guest.clearAuthCache()]);
        if (ready && clean.length < 5) clean.push(partition);
      })().catch(() => undefined);
    });
    try {
      if (!slot) setUp?.(guest);
      win.webContents.setWindowOpenHandler(() => ({action:"deny"}));
      ready = true;
    } catch (error) {
      win.destroy();
      throw error;
    }
  }
  return win;
}

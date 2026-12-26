import { app, BrowserWindow } from "electron";
import { updateProgress } from "./update-service";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Only the desktop shell may open the signed-in user's pairing window. No
// renderer-supplied path, arguments, token or network address cross this IPC.
export function connectPhoneLink(win: BrowserWindow, shell: string): void {
  const view = win.webContents;
  const expected = pathToFileURL(shell).href;
  view.ipc.handle("clasp:open-phone-link", async (event,mode?:unknown) => {
    if (event.senderFrame !== view.mainFrame || view.getURL().split("#")[0] !== expected)
      return {ok:false, error:"Open pairing from CLASP."};
    if (updateProgress().installing) return {ok:false, error:"Start sharing after the Windows update."};
    if (process.platform !== "win32") return {ok:false, error:"PC sharing requires Windows."};
    const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build", "desktop");
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(join(root, "CLASP-Link.exe"), [mode==="laptop" ? "--laptop" : "--clasped"], {
          cwd:root, detached:true, stdio:"ignore", windowsHide:false
        });
        child.once("error", reject);
        child.once("spawn", () => { child.unref(); resolve(); });
      });
      return {ok:true};
    } catch {
      return {ok:false, error:"Unable to open CLASP Link. Repair the Windows installation or open CLASP Link separately."};
    }
  });
}

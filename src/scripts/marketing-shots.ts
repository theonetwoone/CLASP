// Marketing capture against the real renderer + real EngineHost. Run:
//   node_modules/electron/dist/electron.exe dist/scripts/marketing-shots.js
// Writes fresh PNGs to test-artifacts/marketing/.
import { app, BrowserWindow } from "electron";
import * as fs from "fs";
import * as path from "path";
import { EngineHost } from "../main/engine-host";

const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(ROOT, "test-artifacts", "marketing");
const WIDTH = 1440;
const HEIGHT = 900;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function capture(win: BrowserWindow, name: string): Promise<void> {
  const image = await win.webContents.capturePage();
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  const bytes = fs.statSync(file).size;
  console.log(`[marketing] ${name}.png ${(bytes / 1024).toFixed(1)} KB`);
  if (bytes < 20 * 1024) throw new Error(`${name}.png looks blank (${bytes} bytes)`);
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const host = new EngineHost();
  host.registerIpc();
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    backgroundColor: "#0c0c0d",
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: path.join(ROOT, "dist", "main", "preload.js"),
      offscreen: true,
    },
  });
  win.loadFile(path.join(ROOT, "src", "renderer", "index.html"));
  await new Promise<void>((resolve, reject) => {
    win.webContents.once("did-finish-load", () => resolve());
    win.webContents.once("did-fail-load", (_event, code, description) => reject(new Error(`load failed ${code}: ${description}`)));
  });
  await sleep(2800);

  // Classic RUN — the primary chat/agent surface.
  await capture(win, "01-run");

  // SETUP → LOCAL MODELS / MODEL MANAGER against the configured real library.
  await win.webContents.executeJavaScript(`document.querySelector('#nav button[data-screen="setup"]').click()`);
  await sleep(1600);
  await win.webContents.executeJavaScript(`(() => {
    const group = [...document.querySelectorAll('[data-setup-group]')].find((node) => node.getAttribute('data-setup-group') === 'models');
    if (group) group.scrollIntoView({ block: 'start' });
    const panel = document.querySelector('#setupLlamaPanel');
    if (panel) { panel.hidden = false; panel.style.display = ''; }
  })()`);
  await sleep(1200);
  await capture(win, "02-setup-models");

  // Open the shared model manager and capture the real overview.
  await win.webContents.executeJavaScript(`(() => {
    if (window.ClaspModelManager && typeof window.ClaspModelManager.open === 'function') {
      window.ClaspModelManager.open();
      return true;
    }
    return false;
  })()`);
  await sleep(2500);
  await capture(win, "03-model-manager");
  await win.webContents.executeJavaScript(`window.ClaspModelManager && window.ClaspModelManager.close && window.ClaspModelManager.close()`);
  await sleep(500);

  // IDE workbench uses the same real renderer; capture the command palette too.
  await win.webContents.executeJavaScript(`(() => {
    const ide = window.ClaspIDE && window.ClaspIDE.api;
    if (ide && typeof ide.enable === 'function') { void ide.enable(); return true; }
    return false;
  })()`);
  await sleep(2600);
  await capture(win, "04-ide");

  win.destroy();
  app.quit();
}

app.whenReady().then(() => {
  void main().catch((error) => {
    console.error(error);
    app.exit(1);
  });
});

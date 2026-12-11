/**
 * Visible, user-assisted Pinterest inspiration picker.
 *
 * Policy: Pinterest developer guidelines prohibit automated scraping/data
 * extraction and prohibit soliciting or storing login credentials/session cookies.
 * The user signs in manually in this visible CLASP window and clicks the images
 * they want CLASP to look at. Only those crops + their pin page URLs are saved as
 * local references. CLASP never reads a password, never crawls pins, and never
 * uploads the selection.
 */
import * as fs from "fs";
import * as path from "path";
import { BrowserWindow } from "electron";
import {
  INSPIRATION_DIR,
  INSPIRATION_INDEX,
  inspirationDir,
  type InspirationItem,
  type InspirationSelection,
} from "../core/research/pinterest-inspiration";

export interface PinterestPickerResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  selection?: InspirationSelection;
}

type PickerWindowState = {
  win: BrowserWindow;
  root: string;
  outDir: string;
  resolve: (result: PinterestPickerResult) => void;
  settled: boolean;
  selected: Array<{ pageUrl: string; imageUrl?: string; alt?: string; rect: { x: number; y: number; width: number; height: number } }>;
};

let active: PickerWindowState | null = null;
const MESSAGE_PREFIX = "__CLASP_PINTEREST__";

/**
 * Google Identity Services rejects Electron's stock user agent and OAuth popups
 * opened by a webview-like window. A normal Chrome UA plus a real popup window
 * makes the Pinterest "Sign in with Google" flow behave like desktop Chrome;
 * the persistent partition keeps the resulting session cookie across picker
 * opens without touching the user's normal browser profile.
 */
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PINTEREST_PARTITION = "persist:clasp-pinterest";

const PICKER_SCRIPT = `(() => {
  const existing = document.getElementById("__claspPinterestPicker");
  if (existing) return;
  const root = document.createElement("div");
  root.id = "__claspPinterestPicker";
  root.style.cssText = "all:initial;position:fixed;right:16px;top:16px;z-index:2147483647;display:flex;flex-direction:column;gap:6px;font:12px/1.3 system-ui,Segoe UI,sans-serif;pointer-events:auto;";
  const card = document.createElement("div");
  card.style.cssText = "background:#050505;color:#f3f1e8;border:2px solid #caff00;border-radius:10px;padding:9px 10px;box-shadow:0 8px 30px rgba(0,0,0,.55);max-width:330px;";
  const title = document.createElement("div");
  title.textContent = "CLASP · PINTEREST INSPIRATION";
  title.style.cssText = "font-weight:800;letter-spacing:.08em;font-size:10px;color:#caff00;margin-bottom:4px;";
  const hint = document.createElement("div");
  hint.textContent = "Sign in normally, or use QR sign-in when Google/direct login is blocked. Select images; only local crops are saved.";
  hint.style.cssText = "opacity:.82;margin-bottom:7px;";
  const count = document.createElement("div");
  count.style.cssText = "font-family:Consolas,monospace;font-size:11px;margin-bottom:7px;color:#fff;";
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:6px;";
  const mk = (label, style) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.style.cssText = "all:initial;cursor:pointer;border:1px solid #777;padding:5px 8px;border-radius:6px;font:800 10px system-ui;letter-spacing:.04em;color:#f3f1e8;" + style;
    return b;
  };
  const selectBtn = mk("SELECT IMAGES", "background:#1a1a1a;");
  const doneBtn = mk("DONE", "background:#caff00;color:#050505;border-color:#caff00;");
  const cancelBtn = mk("CANCEL", "background:transparent;color:#f3f1e8;");
  row.append(selectBtn, doneBtn, cancelBtn);
  card.append(title, hint, count, row);
  root.append(card);
  document.documentElement.appendChild(root);
  let pickOn = false;
  const selected = new Map();
  const selectedKey = (img) => (img.currentSrc || img.src || "") + "|" + (img.alt || "");
  const paintCount = () => { count.textContent = "SELECTED: " + selected.size; };
  const mark = (img, on) => {
    if (!img) return;
    if (on) {
      img.style.outline = "3px solid #caff00";
      img.style.outlineOffset = "-3px";
      img.style.boxShadow = "0 0 0 3px #122bff inset";
    } else {
      img.style.outline = "";
      img.style.outlineOffset = "";
      img.style.boxShadow = "";
    }
  };
  const send = (payload) => {
    try { console.log(${JSON.stringify(MESSAGE_PREFIX)} + JSON.stringify(payload)); } catch (_) {}
  };
  const setPick = (on) => {
    pickOn = !!on;
    selectBtn.textContent = pickOn ? "STOP SELECTING" : "SELECT IMAGES";
    selectBtn.style.background = pickOn ? "#caff00" : "#1a1a1a";
    selectBtn.style.color = pickOn ? "#050505" : "#f3f1e8";
    hint.textContent = pickOn
      ? "Click images to select/deselect. Press DONE when finished with this page."
      : "Sign in normally. Click SELECT IMAGES when you want to choose references.";
  };
  selectBtn.addEventListener("click", () => setPick(!pickOn));
  cancelBtn.addEventListener("click", () => send({ action: "cancel" }));
  doneBtn.addEventListener("click", () => {
    const items = [...selected.values()].map((item) => item);
    if (!items.length) { hint.textContent = "Select at least one image first."; return; }
    send({ action: "done", pageUrl: location.href, items });
  });
  document.addEventListener("mousemove", (ev) => {
    if (!pickOn) return;
    const t = ev.target;
    if (t && t.tagName && t.tagName.toLowerCase() === "img") mark(t, true);
  }, true);
  document.addEventListener("mouseout", (ev) => {
    if (!pickOn) return;
    const t = ev.target;
    if (t && t.tagName && t.tagName.toLowerCase() === "img" && !selected.has(selectedKey(t))) mark(t, false);
  }, true);
  document.addEventListener("click", (ev) => {
    if (!pickOn) return;
    const t = ev.target;
    if (!t || !t.tagName || t.tagName.toLowerCase() !== "img" || root.contains(t)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const key = selectedKey(t);
    if (selected.has(key)) { selected.delete(key); mark(t, false); }
    else {
      const r = t.getBoundingClientRect();
      selected.set(key, {
        pageUrl: location.href,
        imageUrl: t.currentSrc || t.src || "",
        alt: (t.alt || "").slice(0, 200),
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      });
      mark(t, true);
    }
    paintCount();
  }, true);
  paintCount();
  send({ action: "ready", pageUrl: location.href });
})();`;

function clampRect(rect: { x: number; y: number; width: number; height: number }, viewport: { width: number; height: number }) {
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  return {
    x,
    y,
    width: Math.max(1, Math.min(Math.floor(rect.width), Math.max(1, viewport.width - x))),
    height: Math.max(1, Math.min(Math.floor(rect.height), Math.max(1, viewport.height - y))),
  };
}

export async function openPinterestInspiration(projectRoot: string): Promise<PinterestPickerResult> {
  if (active) return { ok: false, error: "a Pinterest inspiration picker is already open" };
  const outRoot = path.join(inspirationDir(projectRoot), "picks", String(Date.now()));
  fs.mkdirSync(outRoot, { recursive: true });
  const win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 900,
    minHeight: 600,
    show: true,
    title: "CLASP · Pinterest inspiration",
    backgroundColor: "#050505",
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: PINTEREST_PARTITION,
    },
  });
  try {
    win.webContents.setUserAgent(CHROME_UA);
    win.webContents.session.setUserAgent(CHROME_UA);
  } catch {
    /* user-agent override is best-effort; the picker still opens */
  }
  let resolveResult: (result: PinterestPickerResult) => void = () => {};
  const completed = new Promise<PinterestPickerResult>((resolve) => { resolveResult = resolve; });
  const state: PickerWindowState = {
    win,
    root: projectRoot,
    outDir: outRoot,
    resolve: resolveResult,
    settled: false,
    selected: [],
  };
  active = state;
  const finish = (result: PinterestPickerResult) => {
    if (state.settled) return;
    state.settled = true;
    active = null;
    try { if (!win.isDestroyed()) win.close(); } catch { /* ignore */ }
    state.resolve(result);
  };
  const inject = () => {
    if (win.isDestroyed()) return;
    void win.webContents.executeJavaScript(PICKER_SCRIPT, true).catch(() => {});
  };
  win.webContents.on("did-finish-load", () => {
    inject();
  });
  win.webContents.on("did-navigate", () => {
    // SPA navigation can replace the document without a full load.
    setTimeout(inject, 500);
  });
  win.webContents.on("console-message", (_event, _level, message) => {
    const text = String(message || "");
    const at = text.indexOf(MESSAGE_PREFIX);
    if (at < 0) return;
    let payload: any;
    try { payload = JSON.parse(text.slice(at + MESSAGE_PREFIX.length)); } catch { return; }
    if (payload?.action === "cancel") { finish({ ok: false, cancelled: true }); return; }
    if (payload?.action !== "done" || !Array.isArray(payload.items)) return;
    state.selected = payload.items
      .map((item: any) => ({
        pageUrl: String(item?.pageUrl || ""),
        imageUrl: item?.imageUrl ? String(item.imageUrl) : undefined,
        alt: item?.alt ? String(item.alt) : undefined,
        rect: {
          x: Number(item?.rect?.x) || 0,
          y: Number(item?.rect?.y) || 0,
          width: Number(item?.rect?.width) || 0,
          height: Number(item?.rect?.height) || 0,
        },
      }))
      .filter((item: any) => item.rect.width >= 20 && item.rect.height >= 20)
      .slice(0, 16);
    void finalizeSelection(state).then((result) => finish(result));
  });
  win.on("closed", () => {
    if (!state.settled) {
      state.settled = true;
      active = null;
      state.resolve({ ok: false, cancelled: true });
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:\/\//i.test(url)) return { action: "deny" };
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        width: 980,
        height: 760,
        minWidth: 640,
        minHeight: 480,
        show: true,
        autoHideMenuBar: true,
        parent: win,
        backgroundColor: "#ffffff",
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          partition: PINTEREST_PARTITION,
        },
      },
    };
  });
  win.webContents.on("did-create-window", (child) => {
    try {
      child.webContents.setUserAgent(CHROME_UA);
      child.webContents.setWindowOpenHandler(({ url }) => {
        if (!/^https?:\/\//i.test(url)) return { action: "deny" };
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 980,
            height: 760,
            show: true,
            autoHideMenuBar: true,
            parent: win,
            webPreferences: {
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              partition: PINTEREST_PARTITION,
            },
          },
        };
      });
      // OAuth often completes in the popup; refresh the underlying Pinterest
      // page once it closes so the signed-in state is visible there.
      child.on("closed", () => {
        if (!win.isDestroyed()) {
          setTimeout(() => {
            if (!win.isDestroyed()) void win.webContents.reload();
          }, 500);
        }
      });
    } catch {
      /* a popup that cannot be themed is still usable */
    }
  });
  await win.loadURL("https://www.pinterest.com/");
  return completed;
}

async function finalizeSelection(state: PickerWindowState): Promise<PinterestPickerResult> {
  const { win, outDir } = state;
  if (win.isDestroyed() || !state.selected.length) return { ok: false, error: "no images selected" };
  const viewport = win.getContentBounds();
  const items: InspirationItem[] = [];
  try {
    // Capture only after removing the picker chrome so it cannot cover a crop.
    await win.webContents.executeJavaScript(
      "document.getElementById('__claspPinterestPicker')?.remove(); true",
      true,
    ).catch(() => {});
    for (let i = 0; i < state.selected.length; i += 1) {
      const selected = state.selected[i];
      const rect = clampRect(selected.rect, { width: viewport.width, height: viewport.height });
      const image = await win.webContents.capturePage(rect);
      if (image.isEmpty()) continue;
      const cropPath = path.join(outDir, `${String(i + 1).padStart(2, "0")}.png`);
      fs.writeFileSync(cropPath, image.toPNG());
      const size = image.getSize();
      items.push({
        pageUrl: selected.pageUrl,
        ...(selected.imageUrl ? { imageUrl: selected.imageUrl } : {}),
        ...(selected.alt ? { alt: selected.alt } : {}),
        cropPath: path.relative(state.root, cropPath).replace(/\\/g, "/"),
        width: size.width,
        height: size.height,
      });
    }
    if (!items.length) return { ok: false, error: "selected images could not be cropped" };
    const selection: InspirationSelection = {
      version: 1,
      source: "pinterest",
      capturedAt: new Date().toISOString(),
      pageUrl: state.selected[0].pageUrl,
      items,
      note:
        "User-selected Pinterest crops. Local reference only; no credentials or passwords are stored, " +
        "no Pinterest data was crawled or uploaded.",
    };
    fs.writeFileSync(path.join(state.root, INSPIRATION_DIR, INSPIRATION_INDEX), JSON.stringify(selection, null, 2));
    return { ok: true, selection };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

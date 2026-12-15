// Local, ephemeral observation of the browser that actually performed the input.
// No re-execution on the user's preview, no DOM overlays in the test document,
// no recording to disk, provider requests or general event bus traffic.
import type { BrowserWindow, NativeImage } from "electron";
import { pathToFileURL } from "node:url";
import type { CaptureActionType } from "../core/tools/registry";

const channel = "clasp:preview-frame";
const active = new Set<BrowserWindow>();
let sequence = 0;
type Kind = CaptureActionType | "inspect" | "read";
type Point = { x: number; y: number; width?: number; height?: number };

export function connectPreviewReceiver(win: BrowserWindow, shell: string): void {
  const view = win.webContents;
  const expected = pathToFileURL(shell).href;
  const disconnect = () => { active.delete(win); };
  // Only a known top-level CLASP window is enrolled. Never a guest or subframe.
  view.ipc.on("clasp:preview-follow", (event, on) => {
    if (event.senderFrame !== view.mainFrame || view.getURL().split("#")[0] !== expected) return;
    if (on === true) active.add(win);
    else disconnect();
  });
  view.on("did-start-navigation", (_event, _url, sameDocument, main) => {
    if (main && !sameDocument) disconnect();
  });
  view.on("render-process-gone", disconnect);
  view.once("destroyed", disconnect);
  win.once("closed", disconnect);
}

function watching(win: BrowserWindow) {
  return active.has(win) && !win.isDestroyed() && !win.webContents.isDestroyed() &&
    win.isVisible() && !win.isMinimized() && !win.webContents.isCrashed();
}

function sourceName(win: BrowserWindow) {
  try {
    const url = new URL(win.webContents.getURL());
    if (url.protocol === "file:") return "Local file";
    return url.hostname ? url.host.slice(0, 90) : "Page";
  } catch { return "Page"; }
}

// Reading or painting a preview must never determine the outcome of an action.
async function bounded<T>(read: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read(),new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), ms);
    })]);
  } catch { return undefined; }
  finally { if (timer) clearTimeout(timer); }
}

export function previewStep(win: BrowserWindow, kind: Kind, step = 1, total = 1) {
  if (active.size === 0) return;
  const recipients = Array.from(active).filter(watching);
  if (!recipients.length) return;
  const id = ++sequence;
  let completed = false;
  let motionTimer: NodeJS.Timeout | undefined;
  const send = (payload: object) => {
    for (const recipient of recipients) {
      try {
        if (watching(recipient)) recipient.webContents.send(channel, {
          id, kind, step, total, origin: sourceName(win), ...payload,
        });
      } catch { /* a closing viewer has no effect on a run */ }
    }
  };
  const emit = async (phase: "before" | "motion" | "after", point?: Point, ok?: boolean, existing?: NativeImage) => {
    if (completed) return;
    if (phase === "after") {
      completed = true;
      if (motionTimer) clearTimeout(motionTimer);
    }
    try {
      if (!recipients.some(watching)) return;
      const image = existing || await bounded(() => win.webContents.capturePage(), 155);
      if (phase === "motion" && completed) return;
      if (!image || image.isEmpty()) { send({phase,ok}); return; }
      const size = image.getSize();
      const ratio = Math.min(1, 1152/size.width, 860/size.height);
      const thumb = ratio < 1 ? image.resize({width:Math.max(1, Math.round(size.width*ratio)),quality:"good"}) : image;
      const bytes = thumb.toJPEG(78);
      if (!bytes.length || bytes.length > 650000) { send({phase,ok}); return; }
      // Captures are in content DIPs. Element coordinates are CSS pixels.
      const [width,height] = win.getContentSize();
      const zoom = win.webContents.getZoomFactor();
      const x = point ? point.x * zoom / width : NaN;
      const y = point ? point.y * zoom / height : NaN;
      const target = point && x>=0 && x<=1 && y>=0 && y<=1
        ? {x, y, w:Math.min(1,(point.width||0)*zoom/width), h:Math.min(1,(point.height||0)*zoom/height)}
        : undefined;
      send({phase,ok,target,width:size.width,height:size.height,frame:"data:image/jpeg;base64,"+bytes.toString("base64")});
    } catch { send({phase,ok}); }
  };
  // Sample a transition during the action's existing settle time. Never start
  // a polling loop, queue captures or delay input for an intermediate frame.
  const motion = (remaining: number) => {
    if (completed || !remaining || !recipients.some(watching)) return;
    motionTimer = setTimeout(async () => {
      if (completed) return;
      await emit("motion");
      if (!completed) motion(remaining - 1);
    }, kind === "hover" ? 280 : 355);
  };
  return {
    at: (point?: Point) => emit("before",point),
    moved: () => motion(1),
    clicked: () => {
      if (!completed) { send({phase:"input",ok:true}); motion(2); }
    },
    async locate(selector: string, focused = false) {
      const match = selector ? "document.querySelector("+JSON.stringify(selector)+")" : focused ? "document.activeElement" : "null";
      const p = selector || focused ? await bounded<Point>(() => win.webContents.executeJavaScriptInIsolatedWorld(1214,[{
        code:"(() => {const e="+match+";if(!e || e===document.body)return;const r=e.getBoundingClientRect();return r.width && r.height ? {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height}:undefined})()"
      }]),65) : undefined;
      return emit("before",p);
    },
    done: (ok: boolean,point?: Point) => emit("after",point,ok),
    still: (image?: NativeImage) => emit("after",undefined,true,image),
  };
}

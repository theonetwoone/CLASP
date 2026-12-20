// Electron browse — navigate http(s) or file://, extract outline + text, optional PNG shots.
// Token discipline (agent-browser-inspired): text/outline first; shots only when asked.

import { BrowserWindow } from "electron";
import { researchWindow } from "./research-window";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { captureScrollNote, readCaptureScroll, resetCaptureScroll } from "./capture-scroll";
import {
  BROWSE_MAX_PANE_CHARS,
  BROWSE_TAG_CAP,
  collapseHeavyLiterals,
  paneExtension,
  panePreview,
  safePaneFilename,
  sanitizeBrowseGrep,
  sanitizeBrowseSelect,
  type BrowseGrepHit,
  type BrowsePane,
  type BrowseSelectHit,
} from "../core/tools/browse-extract";
import {
  RUNTIME_PROBE_BOOTSTRAP,
  attachRuntimeProbe,
  type RuntimeProbeSummary,
} from "./runtime-probe";
import type { BrowserSessionState } from "../core/browser/session-plan";
import { browserSessionIdleMs, decideNavigationReuse } from "../core/browser/session-plan";
import { parseActionsDetailed } from "../core/browser/action-contract";
import { designContrastProbeSource } from "../core/research/design-contrast";
import {
  compactDesignObservation, DESIGN_OBSERVATION_LIMIT, DESIGN_OBSERVATION_SCRIPT, DESIGN_TIMELINE_END, DESIGN_TIMELINE_MID,
  designTimelineRows, designTimelineStart, type DesignInputKind,
} from "../core/research/design-observation";
import { localViewTarget, probeViewFit } from "../core/research/view-fit";
import { compareActionFrames, runActions } from "./browser-actions";
import { previewStep } from "./preview-follow";
import { sampleRender } from "../core/research/visual-iteration";
import { probeExperience } from "./experience-probe";
import { assistedInspect } from "./assisted-inspect";
import type { CaptureAction, CaptureActionEvidence, InteractionPair } from "../core/tools/registry";

export interface BrowseShot {
  viewport: string;
  path: string;
  width: number;
  height: number;
  /** What the frame is, when the capture knows something the name does not (e.g. the scroll offset). */
  note?: string;
  /**
   * True when the frame spans the WHOLE document rather than the first viewport, and the pixels it
   * covers — so a reader can tell a full-page frame from a hero frame without opening the file.
   */
  fullPage?: boolean;
  /** The document's own measured height at capture time (px). */
  documentHeight?: number;
  /** The frame's height was capped: the document is taller than this shot reaches. */
  truncated?: boolean;
}

export interface BrowseAction {
  kind: "link" | "section" | "control";
  label: string;
  href?: string;
  sameOrigin?: boolean;
}

export interface BrowsePageResult {
  url: string;
  finalUrl: string;
  /** Latest main-frame HTTP response, preserved when the live document is reused. */
  statusCode?: number;
  title: string;
  /** Compact heading/nav outline — cheap structure map (prefer over extra shots). */
  outline: string;
  /** Compact DOM tag map (structure without huge attributes / data URIs). */
  tags: string;
  text: string;
  /** Full semantic body is persisted on disk; text above is only its preview. */
  documentPath?: string;
  documentBlocksPath?: string;
  documentSections?: Array<{ id: string; heading: string; kind: string; chars: number }>;
  extractionQuality?: { quality: "good" | "degraded" | "blocked"; diagnostics: string[]; relevantLinks: string[] };
  /** Measured design values (CSS-declaration shaped) from the live document, when any were found. */
  designProbe?: string;
  /** Element-linked layout, media and motion in the primary viewport. */
  designObservation?: string;
  designPending?: string;
  /** Measured motion/scroll experience: stages, animation inventory, scroll-linked changes. */
  experience?: string;
  /** User-selected elements from an assisted inspect window. */
  assisted?: string;
  shots: BrowseShot[];
  focusHit?: boolean;
  controlHit?: boolean;
  /** Rendered, observed affordances for a model-directed read-only walk. */
  actions: BrowseAction[];
  /** Editor/source panes saved under outDir (full text on disk, preview in report). */
  panes: BrowsePane[];
  selectHits: BrowseSelectHit[];
  grepHits: BrowseGrepHit[];
  /** Console / exception / failed-load counts from this load. */
  runtime?: RuntimeProbeSummary;
  /** What each declared interaction did (real pointer vs DOM fallback, refusals). */
  actionTrace?: CaptureActionEvidence[];
  actionPairs?: InteractionPair[];
  /** Declared interactions that were refused, with the reason. */
  refusedActions?: string[];
  /** Whether this call continued the run's live page or loaded fresh, and why. */
  session?: { reused: boolean; reason: string; note: string };
}

/**
 * ADDITIVE (verify_states): the three device classes beside the legacy two, kept in step with
 * `VIEWPORT_SIZES` in `capture-html.ts` because this table is what the REMOTE branch filters
 * against (`viewports.filter((v) => VIEWPORTS[v])`). Without these entries a URL capture asked for
 * `desktop`/`tablet`/`phone` was filtered to nothing, fell back to `shotViewports = ["wide"]`, and
 * returned one 1280×800 shot labelled as nothing in particular — the silent fallback this tool
 * exists to replace with a named gap. `wide`/`narrow` are unchanged.
 */
const VIEWPORTS: Record<string, { width: number; height: number }> = {
  wide: { width: 1280, height: 800 },
  narrow: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  phone: { width: 390, height: 844 },
};

/** Read-only view of the viewport table, so a check can measure it rather than restate it. */
export function browseViewports(): Record<string, { width: number; height: number }> {
  return { ...VIEWPORTS };
}

const MAX_TEXT = 24_000;
const MAX_OUTLINE = 4_000;
/** Default settle after load — SPAs/award sites need more than a flash. */
const DEFAULT_SETTLE_MS = 1_800;
/**
 * THE TALLEST FRAME A FULL-PAGE SHOT MAY REACH.
 *
 * The window is grown to the document height so `capturePage()` can see past the fold; this bounds the
 * bitmap that produces (~8 MB at 1280×6400). A document taller than this is captured to the cap and the
 * shot says `truncated`, so "the frame stops here" is a stated fact rather than a silent one.
 */
const MAX_FULL_PAGE_HEIGHT = 6_400;
interface BrowserSessionEntry {
  win: BrowserWindow;
  idle?: ReturnType<typeof setTimeout>;
  /** What the live page currently shows — drives the continue/reload decision. */
  state?: BrowserSessionState;
}
const browserSessions = new Map<string, BrowserSessionEntry>();
const documentStatus = new WeakMap<BrowserWindow, number>();

/** Only this module's private capture surfaces. Keep native controls for
 * assisted inspection, but do not subtract their chrome from the viewport.
 * The invisible pointer surface is temporarily shown at zero opacity. */
function sizeCaptureWindow(win: BrowserWindow, width: number, height: number): void {
  if (win.isVisible?.() && win.getOpacity?.() !== 0) return;
  if (typeof win.setContentSize === "function") win.setContentSize(width, height);
  else win.setSize(width, height); // Minimal non-Electron test windows.
}

function browserSessionKey(value: string | undefined): string {
  return String(value || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}

/** Never let a late close, timeout or continuation evict a replacement page. */
function forgetBrowserSession(key: string, owner?: BrowserWindow): BrowserSessionEntry | undefined {
  const entry = browserSessions.get(key);
  if (!entry || (owner && entry.win !== owner)) return;
  if (entry.idle) clearTimeout(entry.idle);
  browserSessions.delete(key);
  return entry;
}

/**
 * Reuse the run's live page when there is one, otherwise open a hidden window.
 *
 * Both the URL browser and the HTML artifact inspector share this registry, so a
 * run has at most one live page per session key and interactions performed by
 * one tool are visible to the other.
 */
export function acquireBrowserSessionWindow(
  sessionId: string | undefined,
  size: { width: number; height: number },
): { win: BrowserWindow; reused: boolean } {
  const key = browserSessionKey(sessionId);
  const prior = key ? browserSessions.get(key) : undefined;
  if (prior?.idle) {
    clearTimeout(prior.idle);
    prior.idle = undefined;
  }
  const reusable = prior?.win && !prior.win.isDestroyed() ? prior.win : undefined;
  const win =
    reusable ??
    researchWindow("browse", {
      width: size.width,
      height: size.height,
      useContentSize: true,
      show: false,
      // Keep offscreen browsing windows hidden throughout initialization.
      skipTaskbar: true,
      autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
  if (!reusable) {
    // Main-frame navigations only. An absent icon or a failed subframe is not the page's status.
    win.webContents.on("did-navigate", (_event, url, code) => {
      if (/^https?:/i.test(url) && code >= 100 && code <= 599) documentStatus.set(win, code);
      else documentStatus.delete(win);
    });
  }
  if (key && !reusable) {
    browserSessions.set(key, { win });
    win.once("closed", () => { forgetBrowserSession(key, win); });
    win.webContents.once("render-process-gone", () => { destroyBrowserSession(key, win); });
  }
  try {
    sizeCaptureWindow(win, size.width, size.height);
  } catch (error) {
    forgetBrowserSession(key, win);
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
  return { win, reused: !!reusable };
}

export function browserSessionState(sessionId: string | undefined): BrowserSessionState | undefined {
  const key = browserSessionKey(sessionId);
  const entry = key ? browserSessions.get(key) : undefined;
  if (entry?.win.isDestroyed()) {
    forgetBrowserSession(key, entry.win);
    return;
  }
  return entry?.state;
}

/** Record what the live page shows now, so the next call can tell whether the
 *  artifact or route changed underneath it. */
export function noteBrowserSessionState(sessionId: string | undefined, state: BrowserSessionState, owner?: BrowserWindow): void {
  const key = browserSessionKey(sessionId);
  const entry = key ? browserSessions.get(key) : undefined;
  if (entry && (!owner || entry.win === owner)) entry.state = state;
}

export function browserSessionCount(): number {
  return browserSessions.size;
}

export function releaseBrowserSessionLater(key: string, owner?: BrowserWindow): void {
  const entry = browserSessions.get(key);
  if (!entry || (owner && entry.win !== owner)) return;
  if (entry.win.isDestroyed()) {
    forgetBrowserSession(key, entry.win);
    return;
  }
  if (entry.idle) clearTimeout(entry.idle);
  const timer = setTimeout(() => {
    if (entry.idle === timer) destroyBrowserSession(key, entry.win);
  }, browserSessionIdleMs());
  entry.idle = timer;
  timer.unref?.();
}

/** Keep one run's live page for its next call instead of destroying it now. */
export function keepBrowserSession(sessionId: string | undefined, owner?: BrowserWindow): void {
  const key = browserSessionKey(sessionId);
  if (key) releaseBrowserSessionLater(key, owner);
}

/** Release one run's live page now (run teardown / explicit discard). */
export function destroyBrowserSession(sessionId: string | undefined, owner?: BrowserWindow): boolean {
  const key = browserSessionKey(sessionId);
  const entry = key ? forgetBrowserSession(key, owner) : undefined;
  if (!entry) return false;
  if (!entry.win.isDestroyed()) entry.win.destroy();
  return true;
}

export function shutdownBrowseSessions(): void {
  for (const entry of browserSessions.values()) {
    if (entry.idle) clearTimeout(entry.idle);
    if (!entry.win.isDestroyed()) entry.win.destroy();
  }
  browserSessions.clear();
}

/** In-page inspect: compact tags, editor panes, optional CSS select / literal grep. */
function inspectDomScript(select: string, grep: string): string {
  return `(() => {
    const SELECT = ${JSON.stringify(select)};
    const GREP = ${JSON.stringify(grep)};
    const collapse = (value) => String(value || "").replace(
      /data:([a-z0-9.+-]+\\/[a-z0-9.+-]+);base64,[a-z0-9+/=\\s]{80,}/gi,
      (full, mime) => "data:" + mime + ";base64,…(" + full.length + " chars)"
    );
    const skip = new Set(["script","style","noscript","link","meta","head"]);
    const labelOf = (el) => {
      const tag = String(el.tagName || "").toLowerCase();
      let s = tag || "node";
      if (el.id) s += "#" + String(el.id).slice(0, 40);
      const raw = typeof el.className === "string" ? el.className : "";
      const cls = raw.trim().split(/\\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) s += "." + cls.join(".");
      return s;
    };
    const lines = [];
    const budget = { n: 0 };
    const walk = (el, depth, count) => {
      if (!el || budget.n >= 90 || depth > 6) return;
      const tag = String(el.tagName || "").toLowerCase();
      if (skip.has(tag)) return;
      budget.n += 1;
      lines.push("  ".repeat(depth) + labelOf(el) + (count > 1 ? "*" + count : ""));
      if (count > 1) return;
      const kids = Array.from(el.children || []).filter((c) => !skip.has(String(c.tagName || "").toLowerCase()));
      const groups = [];
      let i = 0;
      while (i < kids.length) {
        const lab = labelOf(kids[i]);
        let n = 1;
        while (i + n < kids.length && labelOf(kids[i + n]) === lab) n += 1;
        groups.push({ el: kids[i], count: n });
        i += n;
      }
      for (const g of groups) walk(g.el, depth + 1, g.count);
    };
    if (document.documentElement) walk(document.documentElement, 0, 1);
    const tags = lines.slice(0, 90).join("\\n");

    const panes = [];
    const seen = new Set();
    const addPane = (key, label, text) => {
      const body = String(text || "");
      if (body.trim().length < 8) return;
      const sig = String(key) + ":" + body.length + ":" + body.slice(0, 64);
      if (seen.has(sig)) return;
      seen.add(sig);
      panes.push({ key: String(key || "pane").slice(0, 60), label: String(label || key).slice(0, 60), text: body });
    };
    try {
      document.querySelectorAll(".CodeMirror").forEach((el, i) => {
        const cm = el.CodeMirror;
        if (!cm || typeof cm.getValue !== "function") return;
        const box = el.closest("[id]") || el.closest("[class]");
        const key = (box && (box.id || String(box.className || "").split(/\\s+/)[0])) || ("cm-" + i);
        addPane(key, key, cm.getValue());
      });
    } catch (e) {}
    try {
      document.querySelectorAll(".cm-editor .cm-content").forEach((el, i) => {
        const box = el.closest("[id]") || el.closest("[data-type]") || el.closest("[data-box]");
        const key = (box && (box.id || box.getAttribute("data-type") || box.getAttribute("data-box"))) || ("cm6-" + i);
        addPane(key, key, el.innerText || el.textContent || "");
      });
    } catch (e) {}
    ["html","css","js","javascript"].forEach((lang) => {
      const el = document.querySelector(
        '[data-type="' + lang + '"], #box-' + lang + ", .box-" + lang + ', [data-box="' + lang + '"]'
      );
      if (!el) return;
      const cm = el.querySelector(".CodeMirror");
      const text = (cm && cm.CodeMirror && cm.CodeMirror.getValue && cm.CodeMirror.getValue())
        || el.innerText
        || "";
      addPane(lang, lang, text);
    });
    const walkJson = (obj, path, depth) => {
      if (!obj || depth > 8 || panes.length > 12) return;
      if (typeof obj === "string") {
        const leaf = String(path.split(".").pop() || "").toLowerCase();
        if (["html","css","js","javascript","scss","less"].includes(leaf) && obj.length > 20) {
          addPane(path, leaf, obj);
        }
        return;
      }
      if (Array.isArray(obj)) {
        obj.slice(0, 16).forEach((v, i) => walkJson(v, path + "[" + i + "]", depth + 1));
        return;
      }
      if (typeof obj === "object") {
        for (const [k, v] of Object.entries(obj).slice(0, 48)) {
          walkJson(v, path ? path + "." + k : k, depth + 1);
        }
      }
    };
    document.querySelectorAll("script[type='application/json'], script#__NEXT_DATA__").forEach((el, i) => {
      try { walkJson(JSON.parse(el.textContent || "null"), el.id || ("json-" + i), 0); } catch (e) {}
    });
    try {
      if (window.__CP) walkJson(window.__CP, "__CP", 0);
    } catch (e) {}
    document.querySelectorAll("iframe[srcdoc]").forEach((el, i) => {
      addPane("iframe-srcdoc-" + i, "iframe-srcdoc", el.getAttribute("srcdoc") || "");
    });

    const grepHits = [];
    if (GREP) {
      const needle = GREP.toLowerCase();
      const scan = (where, raw) => {
        const t = String(raw || "");
        const low = t.toLowerCase();
        let from = 0;
        while (grepHits.length < 8) {
          const idx = low.indexOf(needle, from);
          if (idx < 0) break;
          const a = Math.max(0, idx - 160);
          const b = Math.min(t.length, idx + GREP.length + 160);
          grepHits.push({ where, snippet: collapse(t.slice(a, b)) });
          from = idx + Math.max(1, GREP.length);
        }
      };
      scan("text", document.body ? document.body.innerText : "");
      scan("html", document.documentElement ? document.documentElement.outerHTML : "");
      panes.forEach((p) => scan("pane:" + p.label, p.text));
    }

    const selectHits = [];
    if (SELECT) {
      try {
        Array.from(document.querySelectorAll(SELECT)).slice(0, 6).forEach((el) => {
          selectHits.push({ selector: SELECT, html: el.outerHTML || "" });
        });
      } catch (err) {
        selectHits.push({ selector: SELECT, html: "(invalid selector: " + (err && err.message ? err.message : String(err)) + ")" });
      }
    }

    return { tags, panes, selectHits, grepHits };
  })()`;
}

function writeInspectArtifacts(
  outDir: string,
  raw: {
    tags?: string;
    panes?: Array<{ key?: string; label?: string; text?: string }>;
    selectHits?: Array<{ selector?: string; html?: string }>;
    grepHits?: Array<{ where?: string; snippet?: string }>;
  },
): { tags: string; panes: BrowsePane[]; selectHits: BrowseSelectHit[]; grepHits: BrowseGrepHit[] } {
  const tags = collapseHeavyLiterals(String(raw.tags || "")).slice(0, BROWSE_TAG_CAP);
  const panes: BrowsePane[] = [];
  const used = new Set<string>();
  for (const [index, pane] of (raw.panes || []).slice(0, 8).entries()) {
    let body = String(pane.text || "");
    if (body.length > BROWSE_MAX_PANE_CHARS) {
      body = `${body.slice(0, BROWSE_MAX_PANE_CHARS)}\n… truncated at ${BROWSE_MAX_PANE_CHARS} chars`;
    }
    const key = String(pane.key || pane.label || `pane-${index}`);
    const label = String(pane.label || key);
    const ext = paneExtension(key, label);
    let file = `${safePaneFilename(key, index)}.${ext}`;
    if (used.has(file)) file = `${safePaneFilename(key, index)}-${index}.${ext}`;
    used.add(file);
    const abs = path.join(outDir, file);
    fs.writeFileSync(abs, body, "utf8");
    panes.push({
      key,
      label,
      path: abs,
      chars: body.length,
      preview: panePreview(body),
    });
  }
  const selectHits: BrowseSelectHit[] = [];
  for (const [index, hit] of (raw.selectHits || []).entries()) {
    const html = String(hit.html || "");
    const file = `select-${index}.html`;
    const abs = path.join(outDir, file);
    fs.writeFileSync(abs, html, "utf8");
    selectHits.push({
      selector: String(hit.selector || ""),
      path: abs,
      chars: html.length,
      preview: panePreview(html, 800),
    });
  }
  const grepHits: BrowseGrepHit[] = (raw.grepHits || []).map((hit) => ({
    where: String(hit.where || "page"),
    snippet: collapseHeavyLiterals(String(hit.snippet || "")).slice(0, 500),
  }));
  return { tags, panes, selectHits, grepHits };
}

/** sha256 of a local load target; "" for remote URLs or unreadable files. */
function localFileHash(url: string): string {
  try {
    const text = String(url || "");
    if (!/^file:/i.test(text)) return "";
    const filePath = decodeURIComponent(new URL(text).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

function toLoadUrl(target: string): string {
  const t = target.trim();
  if (/^https?:\/\//i.test(t) || /^file:/i.test(t)) return t;
  if (path.isAbsolute(t) && fs.existsSync(t)) return pathToFileURL(t).href;
  throw new Error(
    `browse target must be http(s) URL or existing absolute file path (got ${t.slice(0, 80)})`,
  );
}

/**
 * Load a page in a hidden sandboxed BrowserWindow.
 * Shots are optional — prefer outline + text for research tokens.
 * Hard timeout so heavy sites (CodePen SPAs, etc.) cannot stall the agent forever.
 */
export async function browsePageElectron(opts: {  url: string;
  outDir: string;
  viewports?: string[];
  settleMs?: number;
  /** Overall budget including load + extract + shots. Default 45s. */
  timeoutMs?: number;
  sessionId?: string;
  /** When false, skip PNG capture (text/outline only). Default: true if viewports non-empty. */
  captureShots?: boolean;
  observeDesign?: boolean;
  /**
   * Capture the WHOLE document rather than the first viewport (default true).
   *
   * `capturePage()` returns the visible viewport, so before this a design verdict on a long page was a
   * verdict on its hero — measured: *"every screenshot from both browser tools returned the document
   * top"*. The window is grown to the measured document height (capped) and restored after the shot.
   * Pass `false` for a deliberate above-the-fold frame.
   */
  fullPage?: boolean;
  /** Scroll first matching region into view before a shot (section / label / heading text). */
  focus?: string;
  /** Exact observed label of a read-only disclosure/consent-dismiss control. */
  controlLabel?: string;
  /** CSS selector — pull matching outerHTML slices (saved on disk). */
  select?: string;
  /** Literal substring search across tags, text, and source panes. */
  grep?: string;
  /** Ordered interactions to perform after load (same verbs as the artifact inspector). */
  actions?: CaptureAction[];
  /** Force a fresh load instead of continuing this run's live page. */
  reload?: boolean;
  /** Show a visible inspect overlay so the user can add focused elements. */
  assisted?: boolean;
  /** How long to wait for the user in assisted mode. Default 120s. */
  assistedTimeoutMs?: number;
}): Promise<BrowsePageResult> {
  const timeoutMs = Math.max(
    8_000,
    Math.min(opts.assisted ? 300_000 : 120_000, Number(opts.timeoutMs) || (opts.assisted ? 180_000 : 45_000)),
  );
  const held: { win: BrowserWindow | null } = { win: null };
  const sessionKey = browserSessionKey(opts.sessionId);
  let completed = false;
  const run = browsePageElectronInner({ ...opts, deadlineMs: Date.now() + timeoutMs }, (w) => {
    held.win = w;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run,
      new Promise<BrowsePageResult>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `browse_page timed out after ${Math.round(timeoutMs / 1000)}s — try mode=text or a simpler URL`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
    completed = true;
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    const w = held.win;
    if (sessionKey && completed && w && !w.isDestroyed()) {
      releaseBrowserSessionLater(sessionKey, w);
    } else if (w) {
      if (sessionKey) forgetBrowserSession(sessionKey, w);
      try {
        if (!w.isDestroyed()) w.destroy();
      } catch {
        /* ok */
      }
    }
  }
}

// A style probe can read the entire DOM behind a loading screen. Check for
// a visible, viewport-covering loading layer before sampling the composition.
// Small progress meters, background activity and inert hidden layers do not count.
const CHECK_LOADING_LAYER = `(() => {
  const nodes = document.querySelectorAll('[role="progressbar"],[aria-busy="true"],progress,[class*="loader" i],[id*="loader" i],[class*="loading" i],[id*="loading" i]');
  for (let i=0; i<Math.min(nodes.length,64); ++i) {
    const node=nodes[i];
    if (!node.matches('progress,[role="progressbar"],[aria-busy="true"]') &&
        !/(^|[\\s_-])(preloader|loader|loading)([\\s_-]|$)/i.test(node.id+' '+node.getAttribute('class'))) continue;
    if (node.getAttribute('aria-busy')==='false') continue;
    const r=node.getBoundingClientRect();
    if (!r.width || !r.height || r.right<0 || r.bottom<0 || r.left>=innerWidth || r.top>=innerHeight) continue;
    let layer=false;
    for(let n=node; n && n!==document.body; n=n.parentElement) {
      const style=getComputedStyle(n);
      if(style.display==='none' || style.visibility!=='visible' || Number(style.opacity)<0.05) {layer=false; break;}
      if (style.position!=='fixed' && style.position!=='absolute') continue;
      const b=n.getBoundingClientRect();
      if (Math.min(b.right,innerWidth)-Math.max(b.left,0)<innerWidth*.85 ||
          Math.min(b.bottom,innerHeight)-Math.max(b.top,0)<innerHeight*.85) continue;
      if (Number(style.zIndex)<0) continue;
      if (node===n || n.matches('[role="progressbar"],[aria-busy="true"]') ||
          /(^|[\\s_-])(preloader|loader|loading)([\\s_-]|$)/i.test(n.id+' '+n.getAttribute('class'))) layer=true;
    }
    if(layer)return true;
  }
  return false;
})()`;

/** A fully uniform bitmap has no visible relationships to measure. Compare
 * exact neighboring pixels to avoid interpreting a small mark or quiet
 * palette as blank. Never reject the frame or assign a style score. */
function solidFrame(image: Electron.NativeImage): boolean {
  try {
    if (image.isEmpty()) return true;
    const bytes = image.getBitmap();
    return bytes.length <= 4 || bytes.subarray(4).equals(bytes.subarray(0, -4));
  } catch { return false; }
}

async function browsePageElectronInner(
  opts: {
    url: string;
    deadlineMs: number;
    outDir: string;
    viewports?: string[];
    settleMs?: number;
    captureShots?: boolean;
    observeDesign?: boolean;
    fullPage?: boolean;
    sessionId?: string;
    focus?: string;
    controlLabel?: string;
    select?: string;
    grep?: string;
    actions?: CaptureAction[];
    reload?: boolean;
    assisted?: boolean;
    assistedTimeoutMs?: number;
  },
  onWindow: (win: BrowserWindow) => void,
): Promise<BrowsePageResult> {
  const loadUrl = toLoadUrl(opts.url);
  const viewports = (opts.viewports?.length ? opts.viewports : []).filter(
    (v) => VIEWPORTS[v],
  );
  const captureShots =
    opts.captureShots !== undefined
      ? !!opts.captureShots
      : viewports.length > 0;
  const shotViewports = captureShots
    ? viewports.length
      ? viewports.slice(0, 2)
      : (["wide"] as string[])
    : [];

  fs.mkdirSync(opts.outDir, { recursive: true });

  const primary = VIEWPORTS[shotViewports[0] || "wide"];
  const sessionKey = browserSessionKey(opts.sessionId);
  const { win } = acquireBrowserSessionWindow(opts.sessionId, primary);
  onWindow(win);
  const runtimeProbe = attachRuntimeProbe(win);

  try {
    // Cap navigation itself — loadURL can hang on slow/blocked hosts.
    const mutableLocalTarget = /^file:/i.test(loadUrl) || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(loadUrl);
    const requestedActions = parseActionsDetailed(opts.actions);
    const sessionDecision = decideNavigationReuse({
      session: browserSessionState(opts.sessionId),
      url: loadUrl,
      sourceHash: localFileHash(loadUrl),
      forceReload: opts.reload === true,
      hasActions: requestedActions.actions.length > 0,
    });
    if (!sessionDecision.reuse) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let closed: () => void = () => {};
      try {
        const deadline = new Promise<never>((_, reject) => {
          closed = () => reject(new Error("browse window closed during navigation"));
          win.once("closed", closed);
          timeout = setTimeout(() => reject(new Error("page navigation timed out (20s)")), 20_000);
        });
        await Promise.race([deadline, win.loadURL(loadUrl, {
          httpReferrer: "",
          ...(mutableLocalTarget ? { extraHeaders: "Cache-Control: no-cache\r\nPragma: no-cache\r\n" } : {}),
        })]);
      } finally {
        if (timeout) clearTimeout(timeout);
        win.removeListener("closed", closed);
      }
    }
    // Install error/rejection bridges for pages we did not pre-inject.
    try {
      await win.webContents.executeJavaScript(RUNTIME_PROBE_BOOTSTRAP, true);
    } catch {
      /* best-effort */
    }
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(30000, opts.settleMs ?? DEFAULT_SETTLE_MS))));

    // Sample within existing settle intervals. No input, page activation, or
    // extra scrolling is introduced by this probe. Never retry a failed action.
    const timelines: Array<{ url: string; rows: string[] }> = [];
    let timelineAttempts = 0;
    const observeInput = captureShots && opts.observeDesign && (documentStatus.get(win) ?? 0) < 400;
    const isolated = async (code: string, limitMs = 160) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          win.webContents.executeJavaScriptInIsolatedWorld(1213, [{ code }], false),
          new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), limitMs); }),
        ]);
      } catch { return null; }
      finally { if (timeout) clearTimeout(timeout); }
    };
    // Keep the existing action timing for interactive and local inspections.
    // Bound the extra wait by the caller's remaining capture budget.
    const checkLoading = observeInput && !mutableLocalTarget && !requestedActions.actions.length &&
      !opts.assisted && !opts.controlLabel && !opts.focus;
    let designPending = "";
    if (checkLoading && await isolated(CHECK_LOADING_LAYER, 350) === true) {
      const until = Math.min(Date.now() + 10000, opts.deadlineMs - 6500);
      let blocked = true;
      while (Date.now() < until && !win.isDestroyed()) {
        await new Promise(r => setTimeout(r, Math.min(350, Math.max(0, until - Date.now()))));
        if (await isolated(CHECK_LOADING_LAYER, 350) === false) { blocked = false; break; }
      }
      if (blocked) designPending = "A full-screen loading layer still covered the page. These frames may show the intro only. Revisit this session or inspect another candidate before inferring the design.";
    }
    const beginTimeline = async (kind: DesignInputKind, index = 0, selector = "") => {
      if (!observeInput || timelineAttempts >= 2 || selector.length > 512) return;
      timelineAttempts++;
      const url = win.webContents.getURL();
      const ready = await isolated(designTimelineStart(selector));
      // Host timers also work on hidden documents with throttled page timers.
      const timers = ready ? [45, 170, 335].map(ms => setTimeout(() => {
        void isolated(DESIGN_TIMELINE_MID);
      }, ms)) : [];
      return async (submitted: boolean) => {
        for (const timer of timers) clearTimeout(timer);
        const samples = ready ? await isolated(DESIGN_TIMELINE_END) : null;
        if (url !== win.webContents.getURL()) return;
        const rows = designTimelineRows(kind, index, samples, submitted);
        // Lazy loading on a one-screen page has no scroll to report.
        if (kind === "lazy-scroll" && !(samples as { scroll?: number[] } | null)?.scroll?.some(y => y !== 0)) return;
        timelines.push({ url, rows });
      };
    };

    // Drive the page when the caller declared interactions. The same runner the
    // artifact inspector uses, so any page — served or local — is drivable.
    let actionTrace: CaptureActionEvidence[] = [];
    // URL actions run once on the primary viewport. The full-page shots afterwards
    // may use different geometry and cannot establish how this input changed the page.
    const viewport = shotViewports[0] || "wide";
    const actionPairs: InteractionPair[] = [];
    const beforeActions = captureShots && requestedActions.actions.some(a => a.type !== "waitFor")
      ? await win.webContents.capturePage().catch(() => undefined) : undefined;
    if (observeInput && requestedActions.actions.some(a => a.type === "hover" || a.type === "scroll")) {
      for (const [i, action] of requestedActions.actions.entries()) {
        const finish = action.type === "hover" || action.type === "scroll"
          ? await beginTimeline(action.type, i + 1, action.selector) : undefined;
        const trace = await runActions(win, [action], {offset:i,total:requestedActions.actions.length,viewport});
        actionTrace.push(...trace);
        await finish?.(trace[0]?.ok === true);
      }
    } else if (requestedActions.actions.length) {
      actionTrace = await runActions(win, requestedActions.actions, {offset:0,total:requestedActions.actions.length,viewport});
    }
    if (beforeActions && typeof beforeActions.isEmpty === "function" && !beforeActions.isEmpty()) {
      try {
        const afterActions = await win.webContents.capturePage();
        if (!afterActions.isEmpty()) {
          const pairId = crypto.randomUUID();
          const beforePath = path.join(opts.outDir, viewport + "-" + pairId + "-pre-input.png");
          const afterPath = path.join(opts.outDir, viewport + "-" + pairId + "-post-input.png");
          fs.writeFileSync(beforePath, beforeActions.toPNG(), {flag:"wx"});
          fs.writeFileSync(afterPath, afterActions.toPNG(), {flag:"wx"});
          actionPairs.push(compareActionFrames(viewport, beforePath, afterPath, beforeActions, afterActions));
        }
      } catch { /* No pair is evidence of no measurement. Never repeat the user's actions. */ }
    }

    const controlLabel = String(opts.controlLabel || "").replace(/\s+/g, " ").trim().slice(0, 140);
    let controlHit = false;
    if (controlLabel) {
      if (!/^(reject all|reject optional|decline|refuse|dismiss|close|continue without accepting|necessary only|essential only|show more|load more|expand|see more)$/i.test(controlLabel)) {
        throw new Error(`refused unsafe rendered control: ${controlLabel}`);
      }
      const tracking = previewStep(win,"click");
      try {
        const findControl = `(() => {
            const wanted = ${JSON.stringify(controlLabel.toLowerCase())};
            const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim().toLowerCase();
            const candidates = Array.from(document.querySelectorAll("body *"));
            const matches = (el) => {
              if (!el.getClientRects().length || el.matches(":disabled,[aria-disabled=true]")) return false;
              return clean(
                el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent
              ) === wanted;
            };
            // A wrapper often has the exact same innerText. Prefer its actual control.
            return candidates.find(el => el.matches('button,a[href],input[type="button"],[role="button"],summary') && matches(el))
              || candidates.find(el => el.children.length<=3 && matches(el));
          })()`;
        if (tracking) {
          const point = await win.webContents.executeJavaScriptInIsolatedWorld(1214,[{
            code:`(() => {const e=${findControl}; if (!e) return;const r=e.getBoundingClientRect();
              return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height}})()`,
          }]).catch(()=>undefined);
          await tracking.at(point);
        }
        controlHit = !!(await win.webContents.executeJavaScript(
          `(() => {const hit=${findControl}; if(!hit) return false; hit.click(); return true})()`,true));
        if (controlHit) tracking?.clicked();
        if (controlHit) await new Promise((r) => setTimeout(r, 650));
      } catch {
        controlHit = false;
      }
      if (tracking) await tracking.done(controlHit);
    }

    const focus = String(opts.focus || "").trim().slice(0, 120);
    let focusHit = false;
    if (!focus && !controlLabel && !requestedActions.actions.length) await previewStep(win,"read")?.still();
    if (focus) {
      const finish = await beginTimeline("focus-scroll");
      const tracking = previewStep(win,"scroll");
      if (tracking) await tracking.at();
      try {
        focusHit = !!(await win.webContents.executeJavaScript(
          `(() => {
            const q = ${JSON.stringify(focus.toLowerCase())};
            if (!q) return false;
            const nodes = Array.from(
              document.querySelectorAll("h1,h2,h3,h4,h5,section,[id],main,article,a,button,p,li")
            );
            let selectorHit = null;
            try { selectorHit = document.querySelector(${JSON.stringify(focus)}); } catch {}
            const hit = selectorHit || nodes.find((el) => {
              const t = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
              return t.length >= 2 && t.includes(q);
            });
            if (!hit) return false;
            hit.scrollIntoView({ block: "center", inline: "nearest" });
            return true;
          })()`,
          true,
        ));
        if (focusHit) await new Promise((r) => setTimeout(r, 350));
      } catch {
        focusHit = false;
      }
      await finish?.(focusHit);
      if (tracking) await tracking.done(focusHit);
    } else if (captureShots && !requestedActions.actions.length) {
      // Light scroll to wake lazy content, then back to top for a honest hero shot.
      const finish = await beginTimeline("lazy-scroll");
      let completed = false;
      try {
        await win.webContents.executeJavaScript(
          `(() => {
            const h = Math.max(
              document.body ? document.body.scrollHeight : 0,
              document.documentElement ? document.documentElement.scrollHeight : 0,
              1,
            );
            const step = Math.max(400, Math.floor(window.innerHeight * 0.85));
            let y = 0;
            return new Promise((resolve) => {
              let n = 0;
              const tick = () => {
                y = Math.min(y + step, h);
                window.scrollTo(0, y);
                n += 1;
                if (y < h - 8 && n < 8) setTimeout(tick, 160);
                else {
                  window.scrollTo(0, 0);
                  setTimeout(resolve, 200);
                }
              };
              tick();
            });
          })()`,
          true,
        );
        completed = true;
      } catch {
        /* best-effort */
      }
      await finish?.(completed);
    }

    const title = win.webContents.getTitle() || "";
    const finalUrl = win.webContents.getURL() || loadUrl;
    const statusCode = documentStatus.get(win);

    const outline = String(
      (await win.webContents.executeJavaScript(
        `(() => {
          const lines = [];
          const seen = new Set();
          const push = (kind, el) => {
            const t = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 100);
            if (!t || t.length < 2) return;
            const key = kind + ":" + t.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            lines.push(kind + ": " + t);
          };
          document.querySelectorAll("h1,h2,h3").forEach((el) => push(el.tagName.toLowerCase(), el));
          document.querySelectorAll("nav a, [role=navigation] a, header a").forEach((el) => {
            if (lines.length >= 36) return;
            push("nav", el);
          });
          return lines.slice(0, 36).join("\\n");
        })()`,
        true,
      )) || "",
    ).slice(0, MAX_OUTLINE);

    const actions = (await win.webContents.executeJavaScript(
      `(() => {
        const rows = [];
        const seen = new Set();
        const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, 140);
        const add = (kind, label, href, contentRank = 2) => {
          label = clean(label);
          /**
           * An anchor whose body is an inline SVG — Awwwards' "visit site" control, the ONLY off-site
           * link on a card — has no aria-label, no title, no innerText and no <img alt>. Dropping it
           * for having no label is what left a research run unable to see where the page pointed: the
           * model asked nine times for the candidate URLs and got none. Derive the label from the URL
           * rather than discarding the link.
           */
          if ((!label || label.length < 2) && href) {
            try {
              const derived = new URL(href, location.href);
              label = clean(derived.hostname.replace(/^www\\./i, "") + derived.pathname);
            } catch { /* leave it unlabelled and let the guard below decide */ }
          }
          if (!label || label.length < 2) return;
          let absolute = "";
          if (href) {
            try {
              absolute = new URL(href, location.href).href;
              if (!/^https?:/i.test(absolute)) return;
            } catch { return; }
          }
          const key = kind + ":" + label.toLowerCase() + ":" + absolute;
          if (seen.has(key)) return;
          seen.add(key);
          rows.push({
            kind,
            label,
            contentRank,
            ...(absolute ? { href: absolute, sameOrigin: new URL(absolute).origin === location.origin } : {}),
          });
        };
        for (const el of document.querySelectorAll("a[href]")) {
          const label = el.getAttribute("aria-label") || el.getAttribute("title") ||
            el.innerText || el.textContent || el.querySelector("img")?.getAttribute("alt") ||
            el.closest("figure,article,li")?.innerText;
          const contentRank = el.closest("header,nav,footer")
            ? 3
            : el.closest("figure,article")
              ? 0
              : el.closest("main,[role=main]")
                ? 1
                : 2;
          add("link", label, el.getAttribute("href"), contentRank);
        }
        for (const el of document.querySelectorAll("section[id], article[id], main[id], h1[id], h2[id], h3[id]")) {
          const heading = el.matches("h1,h2,h3") ? el : el.querySelector("h1,h2,h3");
          const label = el.getAttribute("aria-label") || heading?.innerText || heading?.textContent || el.id;
          add("section", label, "#" + el.id);
        }
        for (const el of document.querySelectorAll("button,[role=button],[role=tab],summary")) {
          const label = el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent;
          const normalized = clean(label).toLowerCase();
          const safe = /^(reject all|reject optional|decline|refuse|dismiss|close|continue without accepting|necessary only|essential only|show more|load more|expand|see more)$/.test(normalized);
          add("control", label, "", safe ? -1 : 4);
        }
        for (const el of document.querySelectorAll("body *")) {
          if (el.children.length > 3 || !el.getClientRects().length) continue;
          const label = el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent;
          const normalized = clean(label).toLowerCase();
          if (/^(reject all|reject optional|decline|refuse|dismiss|close|continue without accepting|necessary only|essential only)$/.test(normalized)) {
            add("control", label, "", -1);
          }
        }
        /**
         * An OFF-SITE link outranks site chrome.
         *
         * The order used to put every same-origin nav/footer link (3) above every external link (4),
         * then slice at 90 — so on a gallery page, whose nav and footer alone can exceed 90 entries,
         * the candidate links were cut off before the model ever saw them. A link that leaves this
         * page is the discovery-relevant one; chrome is not.
         */
        const priority = (row) => row.kind === "control" && row.contentRank === -1
          ? -1
          : row.kind === "link" && row.contentRank === 0
            ? 0
            : row.kind === "section"
              ? 1
              : row.kind === "link" && row.contentRank === 1
                ? 2
                : row.kind === "link" && row.href && !row.sameOrigin
                  ? 3
                  : row.sameOrigin
                    ? 4
                    : row.kind === "link"
                      ? 5
                      : 6;
        return rows
          .sort((a, b) => priority(a) - priority(b))
          .slice(0, 90)
          .map(({ contentRank, ...row }) => row);
      })()`,
      true,
    )) as BrowseAction[];

    const text = collapseHeavyLiterals(
      String(
        (await win.webContents.executeJavaScript(
          `(() => {
            const clone = document.body ? document.body.cloneNode(true) : null;
            if (!clone) return document.title || "";
            for (const sel of ["script","style","noscript","svg","iframe","template"]) {
              clone.querySelectorAll(sel).forEach((n) => n.remove());
            }
            const raw = (clone.innerText || clone.textContent || "")
              .replace(/\\s+\\n/g, "\\n")
              .replace(/\\n{3,}/g, "\\n\\n")
              .trim();
            return raw.slice(0, ${MAX_TEXT});
          })()`,
          true,
        )) || "",
      ),
    ).slice(0, MAX_TEXT);

    let semanticDocument: {
      content?: string;
      blocks?: Array<{ id?: string; heading?: string; kind?: string; text?: string }>;
      relevantLinks?: string[];
      diagnostics?: string[];
    } = {};
    try {
      semanticDocument = await win.webContents.executeJavaScript(
        `(() => {
          const candidates = Array.from(document.querySelectorAll("main,article,[role=main]"));
          const ranked = candidates.map((el) => ({ el, score: (el.innerText || el.textContent || "").trim().length }))
            .sort((a,b) => b.score - a.score);
          const source = (ranked[0] && ranked[0].score >= 200 ? ranked[0].el : document.body);
          if (!source) return { content: "", blocks: [], relevantLinks: [], diagnostics: ["document has no body"] };
          const clone = source.cloneNode(true);
          const remove = [
            "script","style","noscript","iframe","template","svg","canvas",
            "nav","footer","header","aside","[role=navigation]","[role=banner]","[role=contentinfo]",
            "[aria-label*=cookie i]","[class*=cookie i]","[id*=cookie i]","[class*=consent i]","[id*=consent i]",
            "[class*=comment i]","[id*=comment i]","[class*=login i]","[id*=login i]"
          ];
          for (const selector of remove) { try { clone.querySelectorAll(selector).forEach((node) => node.remove()); } catch {} }
          const clean = (value) => String(value || "").replace(/\\u0000/g, "").replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
          const kindOf = (el) => {
            const tag = String(el.tagName || "").toLowerCase();
            if (/^h[1-6]$/.test(tag)) return "heading";
            if (tag === "pre" || tag === "code") return "code";
            if (tag === "table") return "table";
            if (tag === "li" || tag === "ul" || tag === "ol") return "list";
            if (tag === "summary" || tag === "details") return "disclosure";
            if (tag === "figcaption" || tag === "caption") return "caption";
            return "paragraph";
          };
          let heading = document.title || "Source";
          const blocks = [];
          for (const el of clone.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,table,figcaption,caption,summary")) {
            if (el.parentElement && el.parentElement.closest("pre,table,li")) continue;
            const kind = kindOf(el);
            const text = kind === "code" ? String(el.textContent || "").replace(/\\u0000/g, "").trim()
              : kind === "table" ? Array.from(el.querySelectorAll("tr")).map(row =>
                  Array.from(row.querySelectorAll("th,td")).map(cell => clean(cell.textContent)).join(" | ")).join("\\n")
              : clean(el.innerText || el.textContent || "");
            if (!text) continue;
            if (kind === "heading") heading = text;
            blocks.push({ id: "block_" + (blocks.length + 1), heading, kind, text });
          }
          if (!blocks.length) {
            const fallback = clean(clone.innerText || clone.textContent || "");
            if (fallback) blocks.push({ id: "block_1", heading, kind: "paragraph", text: fallback });
          }
          const content = blocks.map((block) => block.kind === "heading" ? "## " + block.text
            : block.kind === "code" ? "~~~\\n" + block.text + "\\n~~~" : block.text).join("\\n\\n");
          const links = Array.from(document.querySelectorAll("main a[href],article a[href],nav a[href],[role=navigation] a[href]")).map((link) => {
            try { return new URL(link.getAttribute("href"), location.href).href; } catch { return ""; }
          }).filter((url) => /^https?:/i.test(url));
          const diagnostics = [];
          if (content.length < 400) diagnostics.push("little semantic body content");
          if (/captcha|access denied|enable javascript/i.test(content.slice(0,4000))) diagnostics.push("blocked or JavaScript-dependent body");
          return { content, blocks, relevantLinks: Array.from(new Set(links)), diagnostics };
        })()`,
        true,
      ) as typeof semanticDocument;
    } catch {
      semanticDocument = { content: text, blocks: [], relevantLinks: [], diagnostics: ["semantic block extraction failed; retained body preview"] };
    }
    // Canonical authored code must remain reconstructable. Preview-only
    // literal collapsing is not appropriate for durable source evidence.
    const fullDocument = String(semanticDocument.content || text);
    const documentPath = path.join(opts.outDir, "canonical-document.txt");
    const documentBlocksPath = path.join(opts.outDir, "canonical-blocks.json");
    fs.writeFileSync(documentPath, fullDocument, "utf8");
    fs.writeFileSync(documentBlocksPath, `${JSON.stringify(semanticDocument.blocks || [], null, 2)}\n`, "utf8");
    const extractionDiagnostics = (semanticDocument.diagnostics || []).map(String);

    /**
     * THE DESIGN PROBE — measured, not reported.
     *
     * MEASURED (`run_example_1c0050`, 2026-09-29): the two candidate design sources were captured as
     * prose and DOM labels, with no font names, no colour values, no type sizes and no motion timings — so
     * nothing from the references was importable, and the build fell back on the project's existing palette
     * and an invented canvas. A page's design language is measurable from the live document, so it is
     * measured here and written as CSS declarations: the model reads real values, and the run's design
     * handover can parse them into commitments.
     */
    if (designPending && await isolated(CHECK_LOADING_LAYER, 350) === false) designPending = "";
    let designProbe = "";
    try {
      designProbe = String(
        await win.webContents.executeJavaScript(
          `(() => {
            const lines = [];
            const seen = new Set();
            const push = (label, value) => {
              const text = String(value === undefined || value === null ? "" : value).trim();
              if (!text || text === "none" || text === "normal" || text === "auto" || text === "0px") return;
              const key = label + text;
              if (seen.has(key)) return;
              seen.add(key);
              lines.push(label + ": " + text.slice(0, 160) + ";");
            };
            const styleOf = (el) => { try { return el ? getComputedStyle(el) : null; } catch { return null; } };
            const body = styleOf(document.body);
            if (body) {
              push("font-family", body.fontFamily);
              push("font-size", body.fontSize);
              push("line-height", body.lineHeight);
              push("color", body.color);
              push("background-color", body.backgroundColor);
            }
            for (const selector of ["h1", "h2", "h3", "a", "button", "nav a"]) {
              const el = document.querySelector(selector);
              const style = styleOf(el);
              if (!style) continue;
              push(selector + " font-family", style.fontFamily);
              push(selector + " font-size", style.fontSize);
              push(selector + " letter-spacing", style.letterSpacing);
              push(selector + " text-transform", style.textTransform);
              push(selector + " color", style.color);
            }
            const nodes = Array.from(document.querySelectorAll("main,section,header,article,div,ul,li,canvas"));
            let colours = 0, grids = 0, motions = 0, cursors = 0;
            for (const el of nodes.slice(0, 600)) {
              const style = styleOf(el);
              if (!style) continue;
              if (colours < 8 && style.backgroundColor && style.backgroundColor !== "rgba(0, 0, 0, 0)") {
                push("background-color", style.backgroundColor); colours += 1;
              }
              if (grids < 4 && style.gridTemplateColumns && style.gridTemplateColumns !== "none") {
                push("grid-template-columns", style.gridTemplateColumns); grids += 1;
              }
              if (motions < 6 && style.transitionProperty && style.transitionProperty !== "all" && style.transitionProperty !== "none") {
                push("transition", style.transitionDuration + " " + style.transitionTimingFunction + " " + style.transitionProperty); motions += 1;
              }
              if (cursors < 2 && style.cursor && style.cursor !== "auto" && style.cursor !== "pointer") {
                push("cursor", style.cursor); cursors += 1;
              }
              if (colours >= 8 && grids >= 4 && motions >= 6 && cursors >= 2) break;
            }
            const containers = ["main", "section > div", ".container", "[class*=container]", "[class*=wrapper]"];
            for (const selector of containers) {
              const el = document.querySelector(selector);
              const style = styleOf(el);
              if (style && style.maxWidth && style.maxWidth !== "none") { push("max-width", style.maxWidth); break; }
            }
            /**
             * CONTRAST, MEASURED — the third thing a design verdict needs and the one thing this probe
             * could not answer. Palette names the colours; it does not say whether the text on them is
             * readable, and "it looks good" is not a reading. The maths and the DOM walk live in
             * core/research/design-contrast.ts so they are unit-tested rather than embedded here;
             * this call is the only copy.
             */
            ${designContrastProbeSource()}
            try {
              const families = new Set();
              document.fonts.forEach((font) => families.add(font.family));
              if (families.size) push("font-family", Array.from(families).slice(0, 6).join(", "));
            } catch {}
            const canvases = document.querySelectorAll("canvas").length;
            if (canvases) push("canvas-elements", String(canvases));
            // Raised from 48 to make room for the measured contrast readings, which sit at the END of
            // this order: the cheapest, most transferable facts (fonts, scale, palette, READABILITY)
            // must not be the ones pushed off the end by eight background-colour samples.
            return lines.slice(0, 56).join("\\n");
          })()`,
          true,
        ),
      ).trim();
    } catch {
      designProbe = "";
    }
    // Inspect animation and visual effects as well as static layout and typography.
    try {
      const effects = String(
        await win.webContents.executeJavaScript(
          `(() => {
            const lines = []; const seen = new Set();
            const push = (label, value) => {
              const text = String(value === undefined || value === null ? "" : value).trim();
              if (!text || text === "none" || text === "normal" || text === "auto" || text === "0px") return;
              const key = label + text;
              if (seen.has(key)) return;
              seen.add(key);
              lines.push(label + ": " + text.slice(0, 170) + ";");
            };
            for (const [name, value] of [["gsap", window.gsap], ["ScrollTrigger", window.ScrollTrigger], ["Lenis", window.Lenis], ["THREE", window.THREE], ["framer-motion", window.Motion], ["anime", window.anime], ["barba", window.barba], ["Swup", window.Swup]]) {
              if (value) push("library", name);
            }
            try {
              const body = getComputedStyle(document.body);
              push("scroll-behavior", body.scrollBehavior);
              push("body-perspective", body.perspective);
            } catch {}
            const nodes = Array.from(document.querySelectorAll("*")).slice(0, 900);
            let anims = 0, effects = 0, sticky = 0, snaps = 0, observers = 0;
            for (const el of nodes) {
              const s = getComputedStyle(el);
              if (anims < 6 && s.animationName && s.animationName !== "none") {
                push("animation", s.animationName + " " + s.animationDuration + " " + s.animationTimingFunction + " " + s.animationIterationCount + " " + s.animationDirection);
                anims += 1;
              }
              if (effects < 8) {
                if (s.mixBlendMode && s.mixBlendMode !== "normal") { push("mix-blend-mode", s.mixBlendMode); effects += 1; }
                else if (s.filter && s.filter !== "none") { push("filter", s.filter); effects += 1; }
                else if (s.backdropFilter && s.backdropFilter !== "none") { push("backdrop-filter", s.backdropFilter); effects += 1; }
                else if (s.clipPath && s.clipPath !== "none") { push("clip-path", s.clipPath); effects += 1; }
                else if (s.maskImage && s.maskImage !== "none") { push("mask-image", s.maskImage); effects += 1; }
                else if (s.transform && s.transform !== "none" && s.transform !== "matrix(1, 0, 0, 1, 0, 0)") { push("transform", s.transform); effects += 1; }
              }
              if (sticky < 3 && s.position === "sticky") { push("position", "sticky"); sticky += 1; }
              if (snaps < 2 && s.scrollSnapType && s.scrollSnapType !== "none") { push("scroll-snap-type", s.scrollSnapType); snaps += 1; }
              if (anims >= 6 && effects >= 8 && sticky >= 3 && snaps >= 2) break;
            }
            // Scroll-linked behaviour is observable through the library hooks a page installs.
            try { if (window.ScrollTrigger && typeof window.ScrollTrigger.getAll === "function") observers = window.ScrollTrigger.getAll().length; } catch {}
            if (observers) push("scroll-trigger-count", String(observers));
            const canvases = document.querySelectorAll("canvas");
            if (canvases.length) push("canvas-elements", String(canvases.length));
            // Calling getContext on an uninitialized canvas permanently selects its renderer.
            // Read dimensions and visible attributes in the element probe instead.
            return lines.slice(0, 56).join("\\n");
          })()`,
          true,
        ),
      ).trim();
      if (effects) designProbe = [designProbe, effects].filter(Boolean).join("\n");
    } catch {
      /* no effects probe: fonts/colours/motion from the first probe still stand */
    }

    // Measure the requested state before the full-document capture resizes the window.
    // An isolated world keeps page-supplied JS from providing the measurement functions.
    let designObservation = "";
    if (captureShots && opts.observeDesign && !(statusCode && statusCode >= 400)) {
      try {
        const groups = await isolated(DESIGN_OBSERVATION_SCRIPT, 650);
        const timelineGroups = timelines.filter(t => t.url === finalUrl)
          .flatMap(t => t.rows.map(row => [row]));
        designObservation = compactDesignObservation([...timelineGroups, ...(Array.isArray(groups) ? groups : [])]);
      } catch {
        /* Missing dynamic measurements leave the static styles and visual captures intact. */
      }
    }

    const select = sanitizeBrowseSelect(opts.select);
    const grep = sanitizeBrowseGrep(opts.grep);
    let inspected: {
      tags?: string;
      panes?: Array<{ key?: string; label?: string; text?: string }>;
      selectHits?: Array<{ selector?: string; html?: string }>;
      grepHits?: Array<{ where?: string; snippet?: string }>;
    } = {};
    try {
      inspected = (await win.webContents.executeJavaScript(
        inspectDomScript(select, grep),
        true,
      )) as typeof inspected;
    } catch {
      inspected = {};
    }
    const artifacts = writeInspectArtifacts(opts.outDir, inspected || {});

    const shots: BrowseShot[] = [];
    /**
     * THE FRAME IS THE TOP OF THE PAGE UNLESS THE CALLER PUT IT SOMEWHERE ELSE. MEASURED (live
     * `run_example_1355cf`): a reused window kept Lenis's scroll position, so every later capture landed
     * mid-page, the model read the overlap artifacts as defects, and it re-browsed 14 times — each call
     * opening another window. The reset is bounded and never fatal; the offset it landed at is stated in
     * the shot's own note so a mid-page frame is a named fact rather than a silent one.
     *
     * AND IT IS NOT UNCONDITIONAL ANY MORE. A `focus` (scroll a section into view) or `actions`
     * (scroll/hover/click) call created a state ON PURPOSE; resetting after it shot the frame back at
     * the top, so a section-labelled observation did not depict its section. When the caller positioned
     * the page, the position is READ rather than moved, and the note says the frame is that state.
     */
    const stateWasPositioned = Boolean(focus) || (opts.actions?.length ?? 0) > 0;
    const scrollReset =
      stateWasPositioned && !opts.fullPage
        ? await readCaptureScroll(win)
        : await resetCaptureScroll(win);
    const scrollNote = captureScrollNote(scrollReset, stateWasPositioned ? "preserved" : "reset");
    /**
     * THE FRAME SPANS THE DOCUMENT, NOT THE FIRST VIEWPORT.
     *
     * MEASURED (owner's own report, a redesign task, 2026-10-03): *"it didnt actually see the
     * changes mid page"* — and the run's own finish summary agreed: *"mid-page appearance is not
     * pixel-verified. Every screenshot from both browser tools returned the document top."* It was
     * right, and it was structural: `capturePage()` with no rect returns the VISIBLE viewport, and the
     * code above deliberately scrolls back to the top first, so everything below the fold was
     * unreachable by pixels no matter how many shots were taken or where the model scrolled. A design
     * verdict on a hero frame is a verdict on the hero.
     *
     * So the window is grown to the document's own measured height before capturing, and restored
     * afterwards. The height is measured and the shot carries it, including when it was capped.
     */
    const viewFits: string[] = [];
    const measureFit = localViewTarget(loadUrl) && localViewTarget(finalUrl) &&
      !(statusCode && statusCode >= 400);
    for (const name of shotViewports) {
      const size = VIEWPORTS[name];
      if (!size) continue;
      if (measureFit) {
        // Inspect at natural height before expanding for a full-page screenshot.
        // On the second viewport reflow at the new width before measuring it.
        if (name !== shotViewports[0]) {
          sizeCaptureWindow(win, size.width, size.height);
          await new Promise(resolve => setTimeout(resolve, 45));
        }
        const fit = await probeViewFit(win.webContents);
        if (fit) viewFits.push(fit);
      }
      const fullPage = opts.fullPage !== false;
      let documentHeight = size.height;
      if (fullPage) {
        try {
          const measured = (await win.webContents.executeJavaScript(
            `(() => {
              const de = document.documentElement;
              const body = document.body;
              return Math.max(
                de ? de.scrollHeight : 0,
                body ? body.scrollHeight : 0,
                de ? de.offsetHeight : 0,
                body ? body.offsetHeight : 0,
                window.innerHeight,
              );
            })()`,
            true,
          )) as number;
          if (Number.isFinite(measured) && measured > 0) documentHeight = Math.floor(measured);
        } catch {
          /* measurement is best-effort: fall back to the viewport height */
        }
      }
      const frameHeight = fullPage
        ? Math.max(size.height, Math.min(MAX_FULL_PAGE_HEIGHT, documentHeight))
        : size.height;
      // Scroll to the top once more at the FINAL size: a lazy/scroll-linked page may have reflowed
      // while the window grew, and the frame must start at the document top, not wherever it settled.
      sizeCaptureWindow(win, size.width, frameHeight);
      await new Promise((r) => setTimeout(r, 250));
      if (fullPage) {
        try {
          await win.webContents.executeJavaScript('window.scrollTo({ top: 0, left: 0, behavior: "instant" }); true', true);
          await new Promise((r) => setTimeout(r, 120));
        } catch {
          /* best-effort */
        }
      }
      let image = await win.webContents.capturePage();
      // Some portfolio intros use a blank canvas with no DOM progress marker.
      // Re-sample only the initial read-only remote view. No new interaction.
      if (checkLoading && !designPending && name === shotViewports[0] && solidFrame(image)) {
        const until = Math.min(Date.now() + 4200, opts.deadlineMs - 4300);
        const startUrl = win.webContents.getURL();
        let visible = false;
        for (const delay of [400, 900, 1450, 1050]) {
          if (Date.now() + delay >= until || win.isDestroyed()) break;
          await new Promise(resolve => setTimeout(resolve, delay));
          if (win.isDestroyed() || win.webContents.getURL() !== startUrl) break;
          const next = await win.webContents.capturePage().catch(() => undefined);
          if (!next || solidFrame(next) || win.webContents.getURL() !== startUrl) continue;
          image = next;
          // The first non-solid frame can still be the first tile of a staggered
          // reveal. Use the remaining wait budget for one later frame. Keep the
          // earlier image if a loop returns to blank or the document changes.
          const settle = Math.min(1550, until - Date.now() - 150);
          if (settle > 250) {
            await new Promise(resolve => setTimeout(resolve, settle));
            if (!win.isDestroyed() && win.webContents.getURL() === startUrl) {
              const later = await win.webContents.capturePage().catch(() => undefined);
              if (later && !solidFrame(later) && win.webContents.getURL() === startUrl) image = later;
            }
          }
          if (frameHeight === size.height) {
            const fresh = await isolated(DESIGN_OBSERVATION_SCRIPT, 650);
            if (Array.isArray(fresh) && fresh.length) designObservation = compactDesignObservation(fresh);
          }
          visible = true;
          break;
        }
        if (!visible) designPending = "The primary capture is a single solid color. It cannot establish the layout behind it. Check another state or revisit the site.";
      }
      const sizePx = image.getSize();
      const outPath = path.join(opts.outDir, `${name}.png`);
      fs.writeFileSync(outPath, image.toPNG());
      shots.push(sampleRender({
        viewport: name,
        path: outPath,
        width: sizePx.width,
        height: sizePx.height,
        ...(scrollNote ? { note: scrollNote } : {}),
        ...(fullPage
          ? {
              fullPage: true,
              documentHeight,
              ...(documentHeight > MAX_FULL_PAGE_HEIGHT ? { truncated: true } : {}),
            }
          : {}),
      }, image));
      // Leave the window at its natural size, so an interaction the caller makes after this capture
      // does not land in a 6000px-tall viewport.
      sizeCaptureWindow(win, size.width, size.height);
    }

    // Persist the same bounded sample that the model sees, including viewport fit.
    // Keep complete observation rows when the extra fit measurements take space.
    if (viewFits.length) {
      const fit = viewFits.join("\n").slice(0, DESIGN_OBSERVATION_LIMIT);
      let space = DESIGN_OBSERVATION_LIMIT - fit.length;
      const rows = designObservation.split("\n").filter(line => {
        if (!line || line.length + 1 > space) return false;
        space -= line.length + 1;
        return true;
      });
      designObservation = [fit, ...rows].join("\n");
    }
    if (designProbe && !designPending) {
      try {
        fs.writeFileSync(path.join(opts.outDir, "design-probe.css"), `${designProbe}\n`, "utf8");
      } catch {
        /* the probe is still returned in-memory; a failed write is not a browse failure */
      }
    }
    if (designObservation && opts.observeDesign) {
      try { fs.writeFileSync(path.join(opts.outDir, "design-observation.txt"), (designPending || designObservation) + "\n", "utf8"); }
      catch { /* The in-memory receipt remains usable when sidecar storage is unavailable. */ }
    }

    // Run after the primary frame so the hero pixels stay untouched. The probe
    // returns its own measured note and stage frames; it never clicks controls.
    let experience = "";
    let assisted = "";
    if (opts.assisted) {
      try {
        const inspected = await assistedInspect(win, opts.outDir, opts.assistedTimeoutMs);
        if (inspected.text) assisted = inspected.text;
        if (inspected.shots.length) shots.push(...inspected.shots);
      } catch {
        assisted = "assisted inspect failed before returning selected elements";
      }
    }
    if (captureShots) {
      try {
        // Let the final viewport return to its natural height before measuring
        // scroll extent. A full-document capture just expanded it to the page.
        if (opts.fullPage !== false) await new Promise(resolve => setTimeout(resolve, 45));
        const probed = await probeExperience(win, opts.outDir);
        if (probed.text) experience = probed.text;
        if (probed.shots.length) shots.push(...probed.shots);
      } catch {
        /* experience is additive; the primary browse result still stands */
      }
    }

    // The live page now shows `finalUrl` (redirects included). Record it so the
    // next call — from either the browser or the artifact inspector — can tell
    // whether it is looking at the same document or needs a fresh load.
    noteBrowserSessionState(opts.sessionId, {
      url: finalUrl || loadUrl,
      sourceHash: localFileHash(finalUrl || loadUrl),
      usedAt: Date.now(),
    }, win);
    return {
      url: opts.url,
      finalUrl,
      ...(statusCode ? { statusCode } : {}),
      title: String(title || ""),
      outline,
      tags: artifacts.tags,
      text,
      documentPath,
      documentBlocksPath,
      /** Measured design values (CSS-declaration shaped) from the live document, when any were found. */
      ...(designPending ? { designPending } : {
        designProbe,
        ...(designObservation ? { designObservation } : {}),
        ...(experience ? { experience } : {}),
      }),
      ...(assisted ? { assisted } : {}),
      documentSections: (semanticDocument.blocks || []).map((block, index) => ({ id: String(block.id || `block_${index + 1}`), heading: String(block.heading || "Source"), kind: String(block.kind || "paragraph"), chars: String(block.text || "").length })),
      extractionQuality: {
        quality: !fullDocument.trim() ? "blocked" : extractionDiagnostics.length ? "degraded" : "good",
        diagnostics: extractionDiagnostics,
        relevantLinks: (semanticDocument.relevantLinks || []).map(String),
      },
      shots,
      actions: Array.isArray(actions) ? actions : [],
      panes: artifacts.panes,
      selectHits: artifacts.selectHits,
      grepHits: artifacts.grepHits,
      runtime: runtimeProbe.flush(),
      actionTrace,
      actionPairs,
      refusedActions: requestedActions.rejected,
      session: {
        reused: sessionDecision.reuse,
        reason: sessionDecision.reason,
        note: sessionDecision.note,
      },
      ...(focus ? { focusHit } : {}),
      ...(controlLabel ? { controlHit } : {}),
    };
  } finally {
    runtimeProbe.dispose();
    if (!sessionKey && !win.isDestroyed()) win.destroy();
  }
}

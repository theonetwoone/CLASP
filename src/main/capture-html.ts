// Electron HTML screenshot capture for verify_ui. Loads a local file:// URL
// in a hidden BrowserWindow and writes PNGs. Core stays Electron-free.
// Supports reveal actions (click/scroll/hover) and a DOM coverage probe so
// off-default tabs/sections matching the ask are not silently missed.

import { BrowserWindow, NativeImage } from "electron";
import { compactDesignObservation, DESIGN_OBSERVATION_SCRIPT } from "../core/research/design-observation";
import { probeViewFit } from "../core/research/view-fit";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { pathToFileURL } from "url";
import {
  CaptureAction,
  CaptureActionEvidence,
  InteractionPair,
  CaptureCoverage,
  CaptureShot,
} from "../core/tools/registry";
import {
  RUNTIME_PROBE_BOOTSTRAP,
  attachRuntimeProbe,
  type RuntimeProbeSummary,
} from "./runtime-probe";
import {
  acquireBrowserSessionWindow,
  browserSessionState,
  destroyBrowserSession,
  keepBrowserSession,
  noteBrowserSessionState,
} from "./browse-page";
import {
  decideSessionReuse,
  describeSessionDecision,
  freshViewportsOf,
  viewportSessionPlan,
  type SessionReuseDecision,
} from "../core/browser/session-plan";
import { parseActionsDetailed } from "../core/browser/action-contract";
import { compareActionFrames, runActions, waitMs } from "./browser-actions";
import { previewStep } from "./preview-follow";
import { sampleRender } from "../core/research/visual-iteration";
import { captureScrollNote, resetCaptureScroll } from "./capture-scroll";

/**
 * ADDITIVE (verify_states): the three real device classes beside the legacy two.
 *
 * `wide`/`narrow` are UNCHANGED — every existing caller, and every `wide.png`/`narrow.png` already
 * on disk in a real run's `.clasp/shots/`, keeps its exact meaning. The device classes are what
 * `verify_states` asks for, and a table that only knew `wide`/`narrow` would silently resolve
 * `desktop`/`tablet`/`phone` to `wide` (`VIEWPORT_SIZES[name] ?? VIEWPORT_SIZES.wide`) — a phone
 * shot labelled 1280×800 is worse than a named gap.
 *
 * `browse-page.ts` carries the same three entries for the remote branch; `checks-verify-states.ts`
 * asserts both tables agree, so the two cannot drift apart silently.
 */
const VIEWPORT_SIZES: Record<string, { width: number; height: number }> = {
  wide: { width: 1280, height: 800 },
  narrow: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  phone: { width: 390, height: 844 },
};

/** Read-only view of the viewport table, so a check can measure it rather than restate it. */
export function viewportSizes(): Record<string, { width: number; height: number }> {
  return { ...VIEWPORT_SIZES };
}

/** Real JS time so boot/rAF intros can finish. browse_page default is 1800ms. */
const INSPECT_SETTLE_MS = 2_600;
const INSPECT_DARK_RETRY_MS = 1_600;

/**
 * LOADER-AWARE CAPTURE — THE MEASURED FAILURE THIS ANSWERS.
 *
 * A live run delivered a designed site and the captured frame was the site's OWN full-viewport
 * preloader (`100%` / `NORDFIX.DK - KLAR`). The craft/vision judge then reported "The only visible
 * pixels are a full-viewport preloader" and called a working delivery broken. Before this, the only
 * "this frame is not the deliverable" logic in the tree was the dark-frame retry below, and the only
 * overlay concept anywhere was a consent banner matched by its aria-label text.
 *
 * WHAT IS ADDITIVE HERE, AND WHAT IS NOT. Nothing below adds a gate, a refusal, a score, a phase or
 * a delay to any finish: a covering layer changes WHICH PIXELS are kept and what the frame's own note
 * SAYS, and a loader that never clears is reported as a fact. The primary frame keeps today's name,
 * pixels and note shape; the settled frame is a SECOND frame beside it.
 *
 * REVERT PROOF: `CLASP_REVERT_LOADER_AWARE_CAPTURE=1` is read INSIDE `settleRenderedPage` (the one
 * production function every local capture passes), never at a call site.
 */
export const LOADER_AWARE_CAPTURE_REVERT_ENV = "CLASP_REVERT_LOADER_AWARE_CAPTURE";

/** One poll slice: long enough for a real boot animation to hand over, short enough to stay cheap. */
const LOADER_WAIT_SLICE_MS = 800;

/**
 * THE CEILING, and why it is not a taste. Four slices is 3 200 ms of polling; the whole wait is
 * additionally hard-capped at `LOADER_WAIT_MAX_MS` so the wait can never become unbounded, and the
 * wait STOPS at the first poll that finds no covering layer. `INSPECT_SETTLE_MS` (2 600 ms) already
 * covers a nine-second first paint at typical loader durations; this is the bounded extension for a
 * loader that outlives it, and a loader that outlives THIS is reported, not waited on further.
 */
const LOADER_WAIT_MAX_TOTAL_MS = 2_500;
const LOADER_WAIT_SLICES = 4;

/**
 * A covering layer's clipped share of the viewport AREA. 0.85 admits a loader inset by a margin and
 * excludes a half-width sidebar (0.5), a toast, a cookie bar and every `nav`/`footer`/`aside`.
 */
const LOADER_MIN_COVER = 0.85;

/** The in-page detector's own identity, so a double (and a reader) can tell the script apart. */
export const COVERING_LAYER_SCRIPT_MARKER = "CLASP_COVERING_LAYER_FACTS";

/** Facts about a VISIBLE layer covering the viewport, for the frame about to be captured. */
export interface CoveringLayerFacts {
  present: boolean;
  /** A resolvable selector for the covering element, e.g. `div#preloader`. */
  selector: string;
  tag: string;
  zIndex: string;
  opacity: string;
  position: string;
  /** Share of viewport AREA covered, 0..1, from the element's rect clipped to the viewport. */
  coversViewport: number;
  /** Collapsed visible text, capped at 80 characters. */
  text: string;
  animating: boolean;
  animationName: string;
  transition: string;
  /** A safe in-layer control that dismisses it, when one exists; "" otherwise. */
  dismissControl: string;
  /** True when elementFromPoint at the sampled points returns the layer or a descendant. */
  hitTested: boolean;
  readyState: string;
  documentHeight: number;
  viewportHeight: number;
}

/** The bounded "wait past it" outcome: what was seen, whether it cleared, and what it cost. */
export interface CoveringLayerWait {
  waited: boolean;
  waitMs: number;
  cleared: boolean;
  firstSeenAt: "pre-settle";
  /**
   * THE FACTS OF THE FRAME THAT WAS ACTUALLY CAPTURED, and `firstSeen` the facts of the layer that
   * started it. MEASURED WHY BOTH EXIST: the first version returned only the LAST detection, so a
   * loader that CLEARED left an absence — and the note then described no covering element at all,
   * exactly in the case the note matters most. A cleared capture now says both what covered the
   * primary frame and what the settled frame shows.
   */
  firstSeen: CoveringLayerFacts;
}

/** One named scroll stop on the page. */
export interface ScrollMapStop {
  selector: string;
  label: string;
  y: number;
}

/** Bounded map of where a page can be looked at, beside the frame's own viewport. */
export interface CaptureScrollMap {
  documentHeight: number;
  viewportHeight: number;
  stops: ScrollMapStop[];
}

export interface CaptureHtmlResult {
  actionPairs?: InteractionPair[];
  designObservation?: string;
  shots: CaptureShot[];
  coverage?: CaptureCoverage;
  actionTrace?: CaptureActionEvidence[];
  runtime?: RuntimeProbeSummary;
  /**
   * ADDITIVE: what the covering-layer detector saw at capture time, whether the bounded wait cleared
   * it, and the artifact-source evidence for it. Absent when no covering layer was ever visible and
   * NEVER present under `CLASP_REVERT_LOADER_AWARE_CAPTURE=1` — an absence the caller can name.
   */
  coveringLayer?: {
    facts: CoveringLayerFacts;
    wait: CoveringLayerWait;
    /** Bounded artifact-source evidence, or the explicit string "not found in source". */
    sourceEvidence: string;
    /** The second frame's name, when one was kept. */
    settledShot?: string;
  };
  /** ADDITIVE: bounded scroll stops, so "different places on the page" is named rather than assumed. */
  scrollMap?: CaptureScrollMap;
  /** Which state the primary viewport started from, and why. */
  session?: {
    reused: boolean;
    reason: SessionReuseDecision["reason"];
    note: string;
    /** Extra viewports that could not share the live page. */
    viewportsFresh: string[];
  };
}

function mergeRuntimeProbes(
  a: RuntimeProbeSummary | undefined,
  b: RuntimeProbeSummary,
): RuntimeProbeSummary {
  if (!a) return b;
  const seen = new Set(a.messages.map((m) => `${m.kind}:${m.text}`));
  const messages = [...a.messages];
  for (const m of b.messages) {
    const key = `${m.kind}:${m.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (messages.length < 8) messages.push(m);
  }
  return {
    consoleCount: a.consoleCount + b.consoleCount,
    exceptionCount: a.exceptionCount + b.exceptionCount,
    failedLoadCount: a.failedLoadCount + b.failedLoadCount,
    messages,
  };
}

/** Wait until the scroll position is stable (smooth-scroll from anchor clicks). */

/**
 * The coverage probe's answer PLUS the two additive fields this increment names: the bounded scroll
 * map, and (when the probe itself saw one) the covering layer. `CaptureCoverage` is a structural
 * subset, so every existing consumer keeps reading exactly what it read before.
 */
interface CaptureProbe extends CaptureCoverage {
  scrollMap?: CaptureScrollMap;
  coveringLayer?: CoveringLayerFacts;
}

/**
 * Probe whether ask terms exist in hidden or off-viewport nodes. Only truly
 * hidden content is a hard coverage gap; normal below-the-fold content is a
 * focus suggestion, not a deterministic delivery failure.
 */
async function probeCoverage(
  win: BrowserWindow,
  taskTerms: string[],
): Promise<CaptureProbe> {
  if (!taskTerms.length) return emptyCoverageProbe();
  try {
    const raw = await win.webContents.executeJavaScript(
      `(() => {
        const terms = ${JSON.stringify(taskTerms)}.map((t) => String(t || "").toLowerCase()).filter(Boolean);
        if (!terms.length) return { gap: false, notes: [], suggestions: [] };
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const visibilityState = (el) => {
          if (!el || !(el instanceof Element)) return "hidden";
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return "hidden";
          if (el.getAttribute("hidden") != null || el.getAttribute("aria-hidden") === "true") return "hidden";
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) return "hidden";
          const inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
          return inView ? "visible" : "off-view";
        };
        const textOf = (el) => (el.innerText || el.textContent || "").toLowerCase();
        const notes = [];
        const suggestions = [];
        let hiddenGap = false;
        const seenSel = new Set();
        const pushSug = (type, selector, why) => {
          const key = type + "|" + selector;
          if (!selector || seenSel.has(key)) return;
          seenSel.add(key);
          suggestions.push({ type, selector, why });
        };
        const candidates = Array.from(document.querySelectorAll(
          "section, article, [role='tabpanel'], [id], [data-section], .notebook-spread, .spread, .panel, .tab-panel, .page"
        ));
        for (const el of candidates) {
          const text = textOf(el);
          if (text.length < 12) continue;
          const hit = terms.filter((t) => text.includes(t));
          if (!hit.length) continue;
          const visibility = visibilityState(el);
          if (visibility === "visible") continue;
          if (visibility === "hidden") hiddenGap = true;
          const id = el.id ? ("#" + el.id) : "";
          const cls = (el.className && typeof el.className === "string")
            ? ("." + el.className.trim().split(/\\s+/).slice(0, 2).join("."))
            : el.tagName.toLowerCase();
          notes.push(visibility + " node holds ask terms [" + hit.join(", ") + "] via " + (id || cls));
          if (id) {
            pushSug("scroll", id, "scroll ask content into view");
            const ctrl = document.querySelector(
              "[aria-controls='" + el.id + "'], [data-target='" + el.id + "'], [href='#" + el.id + "'], [onclick*='" + el.id + "']"
            );
            if (ctrl) {
              const csel = ctrl.id
                ? ("#" + ctrl.id)
                : (ctrl.getAttribute("onclick")
                    ? "[onclick*='" + el.id + "']"
                    : (ctrl.getAttribute("href") === ("#" + el.id) ? ("[href='#" + el.id + "']") : null));
              if (csel) pushSug("click", csel, "activate control that reveals #" + el.id);
            }
          }
          // Buttons/tabs whose label matches ask terms
          for (const btn of document.querySelectorAll("button, a, [role='tab'], .tool-btn")) {
            const bt = textOf(btn);
            if (!hit.some((t) => bt.includes(t))) continue;
            const bsel = btn.id
              ? ("#" + btn.id)
              : (btn.getAttribute("onclick")
                  ? ("[onclick='" + String(btn.getAttribute("onclick")).replace(/'/g, "\\\\'") + "']")
                  : null);
            if (bsel) pushSug("click", bsel, "click control labeled with ask terms");
          }
        }
        // Also: ask terms in document HTML but absent from visible body text —
        // ignore when title/H1 already carry them (dedicated pages / headings).
        const visibleText = textOf(document.body);
        const titleH1 = (
          String(document.title || "") + " " +
          Array.from(document.querySelectorAll("h1")).map((n) => textOf(n)).join(" ")
        ).toLowerCase();
        const htmlLower = document.documentElement.innerHTML.toLowerCase();
        const missingVisible = terms.filter((t) => {
          if (titleH1.includes(t)) return false;
          return htmlLower.includes(t) && !visibleText.includes(t);
        });
        if (missingVisible.length && !notes.length) {
          notes.push("ask terms present in DOM but not in visible body text: " + missingVisible.join(", "));
          // A term in CSS, metadata or a comment is not hidden requested UI.
          // Keep this lexical observation advisory; the reviewer owns meaning.
        }
        // ── AT DIFFERENT PLACES ON THE PAGE: a BOUNDED scroll map, up to 8 anchor stops ─────────
        const docHeight = Math.max(
          1,
          Math.round(
            (document.documentElement && document.documentElement.scrollHeight) ||
              (document.body && document.body.scrollHeight) || vh,
          ),
        );
        const anchorSel = (el) => {
          const tag = String(el.tagName || "").toLowerCase();
          if (el.id) return "#" + el.id;
          if (el.getAttribute && el.getAttribute("data-section")) {
            return "[data-section=" + JSON.stringify(String(el.getAttribute("data-section"))) + "]";
          }
          const cls = Array.from(el.classList || []).slice(0, 2).join(".");
          if (cls) return tag + "." + cls;
          return tag;
        };
        const stops = [];
        const stopSeen = new Set();
        const anchors = Array.from(
          document.querySelectorAll("h1, h2, h3, section, [data-section]"),
        ).slice(0, 40);
        for (const el of anchors) {
          if (stops.length >= 8) break;
          if (visibilityState(el) === "hidden") continue;
          const sel = anchorSel(el);
          if (!sel || stopSeen.has(sel)) continue;
          stopSeen.add(sel);
          const label = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
          const top = el.getBoundingClientRect().top + (window.scrollY || 0);
          stops.push({ selector: sel, label: label || sel, y: Math.max(0, Math.round(top)) });
        }
        const scrollMap = { documentHeight: docHeight, viewportHeight: vh, stops: stops };
        // ── A COVERING LAYER IS NOT AN ASK-TERM GAP, BUT IT DOES HIDE THE ASK ───────────────────
        // Its own dismiss control, when one exists, goes into the EXISTING suggestion vocabulary
        // ("click") so the existing auto-reveal machinery can act on it. No new verb is invented,
        // and a layer with no such control adds no suggestion at all.
        const loaderEl = document.getElementById("preloader") ||
          document.querySelector("[class*='preloader' i], [class*='loader' i], [id*='loader' i]");
        if (loaderEl && visibilityState(loaderEl) !== "hidden") {
          const r = loaderEl.getBoundingClientRect();
          const area = Math.max(1, vw * vh);
          const cover =
            (Math.max(0, Math.min(vw, r.right) - Math.max(0, Math.min(vw, r.left))) *
              Math.max(0, Math.min(vh, r.bottom) - Math.max(0, Math.min(vh, r.top)))) /
            area;
          if (cover >= 0.85) {
            const ctrl = Array.from(
              loaderEl.querySelectorAll("button, [role='button'], [aria-label]"),
            )
              .slice(0, 12)
              .filter((node) =>
                /dismiss|close|skip|enter|continue|start|begin/i.test(
                  String(node.innerText || node.textContent || "") +
                    " " + String(node.getAttribute("aria-label") || ""),
                ),
              )[0];
            if (ctrl && ctrl.id) {
              pushSug(
                "click",
                "#" + ctrl.id,
                "click the covering layer's own dismiss control before judging the frame",
              );
            } else if (loaderEl.id) {
              pushSug(
                "scroll",
                "#" + loaderEl.id,
                "a full-viewport layer covers the page; it has no dismiss control in the DOM",
              );
            }
          }
        }
        return { gap: hiddenGap, notes, suggestions: suggestions.slice(0, 6), scrollMap };
      })()`,
    );
    return {
      gap: !!raw?.gap,
      notes: Array.isArray(raw?.notes) ? raw.notes.map(String) : [],
      suggestions: Array.isArray(raw?.suggestions)
        ? raw.suggestions.map((s: { type?: string; selector?: string; why?: string }) => ({
            type: s?.type === "scroll" ? "scroll" as const : "click" as const,
            selector: String(s?.selector || ""),
            why: String(s?.why || ""),
          })).filter((s: CaptureAction & { why?: string }) => !!s.selector)
        : [],
      scrollMap: {
        documentHeight: Number(raw?.scrollMap?.documentHeight) || 0,
        viewportHeight: Number(raw?.scrollMap?.viewportHeight) || 0,
        stops: Array.isArray(raw?.scrollMap?.stops)
          ? (raw.scrollMap.stops as Array<{ selector?: string; label?: string; y?: number }>)
              .map((s) => ({
                selector: String(s?.selector || ""),
                label: String(s?.label || ""),
                y: Number(s?.y) || 0,
              }))
              .filter((s) => !!s.selector)
              .slice(0, 8)
          : [],
      },
    };
  } catch {
    return { gap: false, notes: ["coverage probe unavailable"], suggestions: [], scrollMap: emptyCoverageProbe().scrollMap };
  }
}

// Same-document links can silently resolve to an SVG definition instead of
// the visible section. Report the DOM facts, without clicking or failing the task.
export const FRAGMENT_DIAGNOSTICS_SCRIPT = `(() => {
  const links = document.querySelectorAll('a[href^="#"]');
  if (!links.length) return [];
  const targets = new Map();
  for (const link of links) {
    if (targets.size >= 128) break;
    const raw = link.getAttribute("href").slice(1);
    if (!raw || raw.startsWith("/") || raw.startsWith("!") || raw.length > 200) continue;
    try { targets.set(decodeURIComponent(raw), []); } catch { /* malformed fragment */ }
  }
  if (!targets.size) return [];
  for (const node of document.querySelectorAll("[id]")) {
    const found = targets.get(node.id);
    if (found && found.length < 4) found.push(node.tagName.toLowerCase());
  }
  const named = new Set(Array.from(document.querySelectorAll("a[name]"), a => a.getAttribute("name")));
  const warnings = [];
  for (const [id, tags] of targets) {
    const label = JSON.stringify("#" + id.slice(0, 72));
    if (tags.length > 1) warnings.push("Ambiguous link " + label + " matches duplicate IDs on " + tags.join(", ") + ". Check the intended target and test the link.");
    if (!tags.length && !named.has(id) && id.toLowerCase() !== "top")
      warnings.push("Link " + label + " has no DOM target in this state. Check for a scripted action.");
    if (warnings.length >= 4) break;
  }
  return warnings;
})()`;

/**
 * THE IN-PAGE COVERING-LAYER DETECTOR. Runs in the page, reports FACTS (never a verdict), and is
 * bounded by construction: at most `MAX_CANDIDATES` candidate nodes, at most 5 `elementFromPoint`
 * samples, at most 12 buttons inspected for a dismiss control, no framework guesses, no deep walk.
 *
 * It deliberately reuses the SAME visibility rules `probeCoverage` already applies
 * (`display`/`visibility`/`opacity`/`hidden`/`aria-hidden`/rect size) so the two probes cannot
 * disagree about what "hidden" means, and it EXCLUDES what is not a loader: `nav`/`footer`/`header`/
 * `aside`, anything matching `[aria-label*=cookie i]`/`[class*=cookie i]`/`[class*=consent i]` (a
 * consent banner is handled by its own aria-label elsewhere), and `canvas`/`video`/`iframe` (a
 * full-viewport canvas is usually the deliverable's own animation, not a loader over it).
 *
 * EXPORTED so a check can read the SHIPPED string — the same text `executeJavaScript` receives —
 * rather than restating the rules in the check and measuring the restatement.
 */
export const COVERING_LAYER_SCRIPT = `(() => {
  try {
    const MARKER = ${JSON.stringify(COVERING_LAYER_SCRIPT_MARKER)};
    const MIN_COVER = ${JSON.stringify(LOADER_MIN_COVER)};
    const MAX_CANDIDATES = 60;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const viewportArea = Math.max(1, vw * vh);
    const docHeight = Math.max(
      1,
      Math.round(
        (document.documentElement && document.documentElement.scrollHeight) ||
          (document.body && document.body.scrollHeight) || vh,
      ),
    );
    const readyState = String(document.readyState || "");
    const absent = (why) => ({
      marker: MARKER,
      present: false,
      absence: String(why || "not present"),
      selector: "",
      tag: "",
      zIndex: "",
      opacity: "",
      position: "",
      coversViewport: 0,
      text: "",
      animating: false,
      animationName: "",
      transition: "",
      dismissControl: "",
      hitTested: false,
      readyState,
      documentHeight: docHeight,
      viewportHeight: vh,
    });
    const NO_LOADER = "nav, footer, header, aside, canvas, video, iframe";
    const isConsent = (el) => {
      try {
        return !!el.closest(
          "[aria-label*='cookie' i], [class*='cookie' i], [class*='consent' i], [id*='consent' i]",
        );
      } catch (error) {
        return false;
      }
    };
    /** The existing probe's visibility rule, restated for one element. */
    const visibleBox = (el) => {
      if (!el || el.nodeType !== 1 || typeof el.getBoundingClientRect !== "function") return null;
      let st;
      try {
        st = window.getComputedStyle(el);
      } catch (error) {
        return null;
      }
      if (!st) return null;
      if (st.display === "none" || st.visibility === "hidden") return null;
      const opacityNum = Number(st.opacity);
      if (Number.isFinite(opacityNum) && opacityNum === 0) return null;
      if (el.getAttribute("hidden") != null || el.getAttribute("aria-hidden") === "true") return null;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      return { st: st, r: r };
    };
    const clippedShare = (r) => {
      const left = Math.max(0, Math.min(vw, r.left));
      const right = Math.max(0, Math.min(vw, r.right));
      const top = Math.max(0, Math.min(vh, r.top));
      const bottom = Math.max(0, Math.min(vh, r.bottom));
      const w = Math.max(0, right - left);
      const h = Math.max(0, bottom - top);
      return (w * h) / viewportArea;
    };
    const samplePoints = [
      [vw / 2, vh / 2],
      [Math.round(vw * 0.1), Math.round(vh * 0.1)],
      [Math.round(vw * 0.9), Math.round(vh * 0.1)],
      [Math.round(vw * 0.1), Math.round(vh * 0.9)],
      [Math.round(vw * 0.9), Math.round(vh * 0.9)],
    ];
    const hitTest = (el) => {
      let hits = 0;
      let misses = 0;
      for (const p of samplePoints) {
        let node = null;
        try {
          node = document.elementFromPoint(p[0], p[1]);
        } catch (error) {
          node = null;
        }
        if (node && (node === el || (typeof el.contains === "function" && el.contains(node)))) hits += 1;
        else misses += 1;
      }
      return { hitTested: hits > 0 && hits >= misses, hits: hits, misses: misses };
    };
    const classList = (el) => {
      try {
        return Array.from(el.classList || []);
      } catch (error) {
        return [];
      }
    };
    const cssEscape = (value) =>
      (window.CSS && typeof window.CSS.escape === "function")
        ? window.CSS.escape(String(value))
        : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
    const identity = (el) => {
      const tag = String(el.tagName || "").toLowerCase();
      if (el.id) return "#" + cssEscape(el.id);
      const cls = classList(el);
      if (cls.length) return "." + cls.slice(0, 2).map(cssEscape).join(".");
      const parent = el.parentElement;
      if (!parent) return tag;
      const same = Array.prototype.filter.call(parent.children, (c) => c.tagName === el.tagName);
      const index = same.indexOf(el) + 1;
      return tag + ":nth-of-type(" + (index > 0 ? index : 1) + ")";
    };
    const selectorOf = (el) => {
      const parts = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth += 1) {
        parts.unshift(identity(node));
        if (node.id || node === document.body) break;
        node = node.parentElement;
      }
      return parts.join(" ");
    };
    const dismissSelector = (el) => {
      let controls = [];
      try {
        controls = Array.prototype.slice.call(
          el.querySelectorAll("button, [role='button'], [aria-label], [data-dismiss], [data-close]"),
          0,
          12,
        );
      } catch (error) {
        return "";
      }
      const label = /dismiss|close|skip|enter|continue|start|begin/i;
      for (const node of controls) {
        if (node === el) continue;
        const text = String(node.innerText || node.textContent || "").trim();
        const aria = String(node.getAttribute("aria-label") || "");
        const title = String(node.getAttribute("title") || "");
        if (!label.test(text + " " + aria + " " + title)) continue;
        let sel = "";
        if (node.id) sel = "#" + cssEscape(node.id);
        else if (node.getAttribute && node.getAttribute("data-dismiss")) sel = "[data-dismiss]";
        else if (node.getAttribute && node.getAttribute("aria-label")) {
          try {
            sel = (String(node.tagName || "").toLowerCase() || "*") +
              "[aria-label=" + JSON.stringify(String(node.getAttribute("aria-label"))) + "]";
          } catch (error) {
            sel = "";
          }
        }
        if (!sel) continue;
        try {
          if (el.querySelector(sel)) return sel;
        } catch (error) {
          /* a selector that cannot be used is not a dismiss control we can name */
        }
      }
      return "";
    };
    const candidates = [];
    const push = (el) => {
      if (!el || candidates.length >= MAX_CANDIDATES) return;
      if (candidates.indexOf(el) !== -1) return;
      candidates.push(el);
    };
    if (document.body) {
      for (const child of Array.prototype.slice.call(document.body.children, 0, MAX_CANDIDATES)) push(child);
    }
    try {
      const positioned = document.querySelectorAll("*");
      for (const el of positioned) {
        if (candidates.length >= MAX_CANDIDATES) break;
        let st;
        try {
          st = window.getComputedStyle(el);
        } catch (error) {
          continue;
        }
        if (!st || (st.position !== "fixed" && st.position !== "sticky")) continue;
        push(el);
      }
    } catch (error) {
      /* the body children above are still candidates */
    }
    // A scrollable document can have a first section as tall as the viewport.
    // Its children win every hit test, just like those of an actual overlay.
    // Require evidence of ordinary flow before omitting a second observation.
    const flowsIntoNextSection = (el, box) => {
      const st = box.st;
      if (docHeight <= vh || (st.position !== "static" && st.position !== "relative") ||
          st.zIndex !== "auto" || (st.animationName && st.animationName !== "none") ||
          !el.matches("section, article, [role='region']") ||
          !el.querySelector("h1, h2, [role='heading']")) return false;
      const loading = "[aria-busy='true'], [aria-modal='true'], [role='progressbar'], [role='status'], progress, dialog[open]";
      if (el.closest(loading) || el.querySelector(loading)) return false;
      if (el.getAnimations && el.getAnimations().some(a => a.pending || a.playState === "running")) return false;
      for (const root of [document.documentElement, document.body]) {
        const overflow = window.getComputedStyle(root).overflowY;
        if (overflow === "hidden" || overflow === "clip") return false;
      }
      const next = el.nextElementSibling;
      const following = next && visibleBox(next);
      return !!following && (following.st.position === "static" || following.st.position === "relative") &&
        following.r.top >= box.r.bottom - 1;
    };
    let best = null;
    for (const c of candidates) {
      if (c === document.body) continue;
      if (c.matches && c.matches(NO_LOADER)) continue;
      if (isConsent(c)) continue;
      const box = visibleBox(c);
      if (!box) continue;
      // A scrolling main landmark contains most hit-test points by design.
      // Keep overlays, animated loading screens and busy landmarks eligible.
      if (c.matches && c.matches('main, [role="main"]') &&
          (box.st.position === "static" || box.st.position === "relative") &&
          box.r.height > vh && c.getAttribute("aria-busy") !== "true" &&
          (!box.st.animationName || box.st.animationName === "none")) continue;
      const share = clippedShare(box.r);
      if (share < MIN_COVER) continue;
      if (flowsIntoNextSection(c, box)) continue;
      const hit = hitTest(c);
      if (!hit.hitTested) continue;
      if (!best || share > best.share) best = { el: c, st: box.st, r: box.r, share: share, hit: hit };
    }
    if (!best) return absent("no visible layer covers " + Math.round(MIN_COVER * 100) + "% of the viewport");
    const el = best.el;
    const text = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    const animationName = String(best.st.animationName || "");
    const transition = String(best.st.transition || best.st.transitionProperty || "");
    return {
      marker: MARKER,
      present: true,
      absence: "",
      selector: selectorOf(el),
      tag: String(el.tagName || "").toLowerCase(),
      zIndex: String(best.st.zIndex || ""),
      opacity: String(best.st.opacity || ""),
      position: String(best.st.position || ""),
      coversViewport: Math.round(best.share * 1000) / 1000,
      text: text,
      animating: !!((animationName && animationName !== "none") || (transition && transition !== "none")),
      animationName: animationName,
      transition: transition,
      dismissControl: dismissSelector(el),
      hitTested: best.hit.hitTested,
      readyState: readyState,
      documentHeight: docHeight,
      viewportHeight: vh,
    };
  } catch (error) {
    return {
      marker: ${JSON.stringify(COVERING_LAYER_SCRIPT_MARKER)},
      present: false,
      absence: "detector error: " + (error && error.message ? String(error.message) : String(error)),
      selector: "",
      tag: "",
      zIndex: "",
      opacity: "",
      position: "",
      coversViewport: 0,
      text: "",
      animating: false,
      animationName: "",
      transition: "",
      dismissControl: "",
      hitTested: false,
      readyState: "",
      documentHeight: 0,
      viewportHeight: 0,
    };
  }
})()`;

/** One detection call: the page's own answer, or an explicit absence when the call itself fails. */
async function detectCoveringLayer(win: BrowserWindow): Promise<CoveringLayerFacts> {
  const absent = (why: string): CoveringLayerFacts => ({
    present: false,
    selector: "",
    tag: "",
    zIndex: "",
    opacity: "",
    position: "",
    coversViewport: 0,
    text: why,
    animating: false,
    animationName: "",
    transition: "",
    dismissControl: "",
    hitTested: false,
    readyState: "",
    documentHeight: 0,
    viewportHeight: 0,
  });
  try {
    const raw = (await win.webContents.executeJavaScript(COVERING_LAYER_SCRIPT)) as
      | (Partial<CoveringLayerFacts> & { absence?: string })
      | null;
    if (!raw || typeof raw !== "object") return absent("detector returned nothing");
    return {
      present: raw.present === true,
      selector: String(raw.selector || ""),
      tag: String(raw.tag || ""),
      zIndex: String(raw.zIndex || ""),
      opacity: String(raw.opacity || ""),
      position: String(raw.position || ""),
      coversViewport: Number.isFinite(Number(raw.coversViewport)) ? Number(raw.coversViewport) : 0,
      text: String(raw.text || ""),
      animating: raw.animating === true,
      animationName: String(raw.animationName || ""),
      transition: String(raw.transition || ""),
      dismissControl: String(raw.dismissControl || ""),
      hitTested: raw.hitTested === true,
      readyState: String(raw.readyState || ""),
      documentHeight: Number(raw.documentHeight) || 0,
      viewportHeight: Number(raw.viewportHeight) || 0,
    };
  } catch (error) {
    return absent(
      "detector unavailable: " + (error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)),
    );
  }
}

/**
 * THE BOUNDED "WAIT PAST IT".
 *
 * Polls `LOADER_WAIT_SLICES` times at `LOADER_WAIT_SLICE_MS`, stopping at the FIRST poll that finds
 * no covering layer, and hard-capped at `LOADER_WAIT_MAX_TOTAL_MS` so the total can never exceed it —
 * neither the slice count nor the elapsed-time cap can be exceeded by any page. A page that keeps a
 * loader up is a FACT to report, never an error: this function raises nothing and refuses nothing.
 *
 * The wait hook is injectable so a check can drive this path without spending real seconds; the
 * production default IS `waitMs`.
 */
async function waitPastCoveringLayer(
  win: BrowserWindow,
  first: CoveringLayerFacts,
  waitFor: (ms: number) => Promise<void> = waitMs,
): Promise<{ layer: CoveringLayerFacts; wait: CoveringLayerWait }> {
  const started = Date.now();
  let layer = first;
  let waited = false;
  for (let slice = 0; slice < LOADER_WAIT_SLICES; slice += 1) {
    const elapsed = Date.now() - started;
    if (elapsed >= LOADER_WAIT_MAX_TOTAL_MS) break;
    const step = Math.max(0, Math.min(LOADER_WAIT_SLICE_MS, LOADER_WAIT_MAX_TOTAL_MS - elapsed));
    if (step <= 0) break;
    await waitFor(step);
    waited = true;
    layer = await detectCoveringLayer(win);
    if (!layer.present) break;
  }
  return {
    layer,
    wait: {
      waited,
      waitMs: Math.max(0, Date.now() - started),
      cleared: waited && !layer.present,
      firstSeenAt: "pre-settle",
      firstSeen: first,
    },
  };
}

/** One compact clause naming what was covering the viewport, or the explicit absence. */
function describeCoveringLayer(facts: CoveringLayerFacts): string {
  if (!facts.present) {
    return `no covering layer (${facts.text ? facts.text : "detector reported none"})`;
  }
  const text = facts.text ? `, text "${facts.text}"` : "";
  return (
    `cover=${facts.selector || facts.tag || "unnamed element"} ` +
    `(position ${facts.position || "static"}, z-index ${facts.zIndex || "auto"}, ` +
    `opacity ${facts.opacity || "1"}, covers ${Math.round(facts.coversViewport * 100)}% of viewport, ` +
    `${facts.animating ? `animating ${facts.animationName || facts.transition}` : "not animating"}` +
    `${facts.dismissControl ? `, dismiss control ${facts.dismissControl}` : ""}${text})`
  );
}

/**
 * THE NOTE FOR A FRAME THAT WAS (OR BECAME) COVERED. ASCII only; every absence is named rather than
 * silent: whether a dismiss control exists, whether the layer cleared, and whether the artifact
 * source explains the layer at all.
 */
function coveringLayerNote(opts: {
  baseNote: string;
  first: CoveringLayerFacts;
  settled: CoveringLayerFacts;
  wait: CoveringLayerWait;
  settledShot?: string;
  sourceEvidence: string;
}): string {
  const head = describeCoveringLayer(opts.first);
  const outcome = opts.wait.cleared
    ? `loader cleared after ${opts.wait.waitMs}ms`
    : `still covering after ${opts.wait.waitMs}ms of bounded waiting (ceiling ${LOADER_WAIT_MAX_TOTAL_MS}ms); ` +
      "the page kept it up, so the covered frame is what the page shows and this is reported, not judged as a defect";
  const tail = opts.settledShot
    ? `second frame ${opts.settledShot}; judge the settled frame, not the covered one`
    : "no second frame was kept";
  /**
   * BOTH ENDS OF THE WAIT, NAMED. A cleared capture has to say that the layer is GONE — the last
   * detection is an absence by definition, and writing that absence down as "what was covering" is
   * what the first version got wrong.
   */
  const second = opts.settled.present
    ? `; after the wait: ${describeCoveringLayer(opts.settled)}`
    : opts.wait.cleared
      ? `; after the wait the covering layer is gone (${opts.settled.text || "no covering layer"})`
      : "";
  return `${opts.baseNote} ${head}; ${outcome}${second}; ${tail}; loaderSourceEvidence: ${opts.sourceEvidence}`;
}

/**
 * THE SOURCE-EVIDENCE BOUND. The block that reaches the model is `declaration | handler`, so this
 * caps EACH half: enough for a real opening tag and its removal handler, small enough that a note
 * stays a note. The whole evidence string is asserted under 1 200 bytes by the check group.
 */
const LOADER_EVIDENCE_SNIPPET_CHARS = 200;

/** A resolvable line number for `needle` at or after `from`, or -1. */
function lineNumberAfter(source: string, needle: string, from: number): number {
  const at = source.indexOf(needle, Math.max(0, from));
  if (at < 0) return -1;
  let line = 1;
  for (let i = 0; i < at && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * "UNDERSTAND THE CODE OF WHAT IT IS SEEING" — the artifact SOURCE behind the covering element.
 *
 * The artifact is a local file whose path the capture already holds, so the covering element's own
 * declaration and the handler that removes or hides it can be READ rather than guessed. Bounded on
 * every axis: at most 3 hits, at most 400 characters per hit, one linear scan of the file. When
 * nothing matches, the block says "not found in source" instead of inventing an explanation.
 */
export function loaderSourceEvidence(facts: CoveringLayerFacts, htmlPath: string): string {
  const path = String(htmlPath || "").trim();
  if (!path) return "not found in source (no artifact path)";
  let source = "";
  try {
    source = fs.readFileSync(path, "utf8");
  } catch (error) {
    return `artifact source unreadable (${error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)})`;
  }
  const flat = source.replace(/\s+/g, " ");
  const selector = String(facts.selector || "");
  const idMatch = /#([A-Za-z0-9_-]+)/.exec(selector);
  const classMatches = selector.match(/\.[A-Za-z0-9_-]+/g) || [];
  const id = idMatch ? idMatch[1] : "";
  /**
   * WHICH NEEDLE IDENTIFIES THE ELEMENT, most specific first. A bare `class="loader-cover` also
   * matches a stylesheet rule that is merely NEAR the element, which would hand back the wrong
   * snippet — measured against this increment's own fixture, where `class="loader-cover` appears at
   * the end of the `<style>` block. The id and the opening tag are the element's own text.
   */
  const primaryNeedles = idMatch
    ? [`id="${id}"`]
    : facts.tag
      ? [`<${facts.tag}`]
      : [];
  const fallbackNeedles: string[] = [];
  if (idMatch) {
    fallbackNeedles.push(`id='${id}'`, `id=${id}`);
  }
  for (const cls of classMatches.slice(0, 2)) {
    fallbackNeedles.push(`class="${cls.slice(1)}`, `class='${cls.slice(1)}`, `class=${cls.slice(1)}`);
  }
  /**
   * A BARE OPENING TAG IS ONLY A FALLBACK WHEN THERE IS NOTHING MORE SPECIFIC TO MATCH. MEASURED:
   * searching `<div` for a selector whose id is NOT in the source reported the FIRST div in the file
   * as "the element's declaration" — a guess dressed as a reading, which is exactly what
   * "not found in source" exists to prevent. With an id or a class to match on, a miss is a miss.
   */
  if (!idMatch && !classMatches.length && facts.tag) fallbackNeedles.push(`<${facts.tag}`);
  let declaration = "";
  let declarationLine = -1;
  for (const group of [primaryNeedles, fallbackNeedles]) {
    for (const needle of group) {
      const at = flat.indexOf(needle);
      if (at < 0) continue;
      const line = lineNumberAfter(source, needle, 0);
      if (line <= 0) continue;
      // THE ELEMENT'S OWN OPENING TAG, not an arbitrary 40 characters that can land mid-CSS-rule.
      const start = facts.tag ? flat.lastIndexOf(`<${facts.tag}`, at) : at;
      const from = start >= 0 && at - start <= 400 ? start : Math.max(0, at - 40);
      declaration = flat.slice(from, Math.min(flat.length, from + LOADER_EVIDENCE_SNIPPET_CHARS));
      declarationLine = line;
      break;
    }
    if (declarationLine > 0) break;
  }
  const parts: string[] = [];
  if (declaration) {
    parts.push(`source line ${declarationLine > 0 ? declarationLine : "?"}: ${declaration}`);
  } else {
    parts.push("not found in source (no declaration for " + (selector || facts.tag || "the layer") + ")");
  }
  // The handler that takes the layer away, if the source shows one at all.
  const handlerNeedles = id
    ? [
        `getElementById("${id}")`,
        `getElementById('${id}')`,
        `querySelector("#${id}")`,
        `querySelector('#${id}')`,
      ]
    : selector
      ? [`querySelector("${selector}")`, `querySelector('${selector}')`]
      : [];
  /**
   * WHAT COUNTS AS "THE HANDLER". A lookup alone is not one: the FIRST version accepted any of
   * `classList|style.|opacity|display|remove(|addEventListener('load'` inside a 400-character window
   * and therefore reported `getElementById("preloader")` as a removal handler even on a fixture whose
   * page never removes anything — the assertion that the honest "no handler" string is reported is
   * what caught it. A hit must TOUCH the looked-up element or the wrapper it is assigned from
   * (`boot.remove()`, `el.style.display`, `wrap.classList.add(...)`), or register load/transitionend.
   */
  const handlerTouch = (snippet: string, lookup: string): boolean => {
    /**
     * The receiver, declared OR re-assigned: a page whose function is itself named `boot` (a real
     * pattern) never writes `const boot =`, and the first version's `const|let|var`-only regex then
     * found no receiver and reported "no handler removing it found in source" for a page that
     * demonstrably removes the layer — caught by the check that drives this group's own fixture.
     */
    const receiver = /(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=\s*[^;]{0,120}?/.exec(snippet);
    const names = ["document", "window"];
    if (receiver && receiver[1]) names.push(receiver[1]);
    // `const boot = document.getElementById("x"); boot.remove()` and the direct-chain form both hit.
    const touched = names.some((name) =>
      new RegExp(
        `${name.replace(/[$]/g, "\\$")}\\s*(?:\\.style\\s*\\.|\\.classList\\s*\\.|\\.remove\\s*\\(|\\.hidden\\s*=|\\.setAttribute\\s*\\(|\\.removeAttribute\\s*\\()`,
      ).test(snippet),
    );
    if (touched) return true;
    return /\.addEventListener\s*\(\s*(?:"|')(?:load|transitionend|animationend)/.test(snippet);
  };
  let handler = "";
  let handlerLine = -1;
  for (const needle of handlerNeedles) {
    let from = 0;
    for (let hit = 0; hit < 3; hit += 1) {
      const at = flat.indexOf(needle, from);
      if (at < 0) break;
      /**
       * The STATEMENT BLOCK around the lookup, not a fixed window: starting at the lookup loses the
       * `const boot = ` that names the receiver, and a window long enough to run past the statement
       * swallows the NEXT function and turns an unrelated removal into this element's handler. Both
       * mistakes were measured against this increment's own fixtures.
       */
      const openers = [";", "{", "}"].map((ch) => flat.lastIndexOf(ch, at));
      const start = Math.max(0, Math.max(...openers) + 1);
      /**
       * THE BLOCK ENDS WHERE ANOTHER STATEMENT LIST BEGINS. A removal is routinely the statement
       * AFTER the lookup (`const boot = getElementById(...); boot.classList.add(...)`), so the
       * snippet has to reach past one semicolon — but never into a neighbouring function, or the
       * "no handler removing it found in source" case is reported as a hit by code that removes
       * something else entirely.
       */
      const limit = Math.min(flat.length, start + 400);
      const chunks = flat.slice(start, limit).split(";");
      let end = limit;
      for (let i = 0; i < chunks.length - 1; i += 1) {
        if (/\bfunction\b|\}\s*$/.test(chunks[i])) {
          end = start + chunks.slice(0, i + 1).join(";").length + 1;
          break;
        }
      }
      const snippet = flat
        .slice(start, Math.min(end, limit))
        .slice(0, LOADER_EVIDENCE_SNIPPET_CHARS);
      if (handlerTouch(snippet, needle)) {
        handler = snippet;
        handlerLine = lineNumberAfter(source, needle, from);
        break;
      }
      from = at + needle.length;
    }
    if (handler) break;
  }
  if (handler) parts.push(`handler line ${handlerLine > 0 ? handlerLine : "?"}: ${handler}`);
  else parts.push("no handler removing it found in source");
  return parts.join(" | ");
}

/**
 * A distinct `<viewport>-settled.png` name. Same convention family as `-later.png`, and distinct from
 * the three-part `<viewport>-<section>-<state>.png` that `verify_states` writes, so
 * `parseVisionShotLabel` reads it as the SETTLED STATE of that viewport rather than as a section.
 */
function settledShotName(outDir: string, viewport: string): string {
  const stem = `${viewport}-settled`;
  let target = path.join(outDir, `${stem}.png`);
  for (let n = 2; fs.existsSync(target) && n < 12; n += 1) {
    target = path.join(outDir, `${stem}-${n}.png`);
  }
  return path.basename(target);
}

/** The coverage probe's shape when it was not run: an absence, named. */
function emptyCoverageProbe(): CaptureProbe {
  return { gap: false, notes: [], suggestions: [], scrollMap: { documentHeight: 0, viewportHeight: 0, stops: [] } };
}

function uniformDarkShare(image: NativeImage): number {
  try {
    const buf = image.getBitmap();
    const pixels = Math.floor(buf.length / 4);
    if (pixels <= 0) return 1;
    const step = Math.max(1, Math.floor(pixels / 8_000));
    let dark = 0;
    let seen = 0;
    for (let i = 0; i < pixels; i += step) {
      const o = i * 4;
      const lum = 0.11 * buf[o] + 0.59 * buf[o + 1] + 0.3 * buf[o + 2];
      if (lum <= 8) dark += 1;
      seen += 1;
    }
    return seen ? dark / seen : 1;
  } catch {
    return 0;
  }
}


/**
 * THE SINGLE CHOKE POINT every local capture passes. Today's bounded font race and `extraMs` paint
 * wait are UNCHANGED; the covering-layer poll is strictly additive after them, and the whole new
 * branch is skipped by `CLASP_REVERT_LOADER_AWARE_CAPTURE=1` (read HERE, inside this function,
 * never at a call site — that is what makes the revert arm a measurement of the shipped path).
 *
 * `waitFor` is the same injectable hook as `waitPastCoveringLayer`'s, so a check can drive the real
 * production path without spending real seconds on the injected wait.
 */
async function settleRenderedPage(
  win: BrowserWindow,
  extraMs: number,
  waitFor: (ms: number) => Promise<void> = waitMs,
): Promise<{
  layer: CoveringLayerFacts;
  wait: CoveringLayerWait;
  reverted: boolean;
}> {
  try {
    await win.webContents.executeJavaScript(
      "document.fonts && document.fonts.ready ? " +
        "Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 800))]).then(() => true) : true",
    );
  } catch {
    // Font readiness is additive; keep the paint wait.
  }
  await waitFor(extraMs);
  const reverted = process.env[LOADER_AWARE_CAPTURE_REVERT_ENV] === "1";
  const clear: CoveringLayerFacts = {
    present: false,
    selector: "",
    tag: "",
    zIndex: "",
    opacity: "",
    position: "",
    coversViewport: 0,
    text: "",
    animating: false,
    animationName: "",
    transition: "",
    dismissControl: "",
    hitTested: false,
    readyState: "",
    documentHeight: 0,
    viewportHeight: 0,
  };
  if (reverted) {
    // EXACTLY today's behaviour: no detector call at all, so no wait, no second frame, no facts.
    return {
      layer: clear,
      wait: { waited: false, waitMs: 0, cleared: false, firstSeenAt: "pre-settle", firstSeen: clear },
      reverted: true,
    };
  }
  const first = await detectCoveringLayer(win);
  if (!first.present) {
    return {
      layer: first,
      wait: { waited: false, waitMs: 0, cleared: false, firstSeenAt: "pre-settle", firstSeen: first },
      reverted: false,
    };
  }
  const polled = await waitPastCoveringLayer(win, first, waitFor);
  return { layer: polled.layer, wait: polled.wait, reverted: false };
}

function writeShot(
  image: NativeImage,
  outDir: string,
  name: string,
): CaptureShot {
  const sizePx = image.getSize();
  const outPath = path.join(outDir, `${name}.png`);
  fs.writeFileSync(outPath, image.toPNG());
  return sampleRender({
    viewport: name,
    path: outPath,
    width: sizePx.width,
    height: sizePx.height,
  }, image);
}

async function syncHashRoute(
  win: BrowserWindow,
  hash?: string,
  search?: string,
): Promise<void> {
  const wantHash = String(hash || "");
  const wantSearch = String(search || "");
  if (!wantHash && !wantSearch) return;
  try {
    await win.webContents.executeJavaScript(
      `(() => {
        const hash = ${JSON.stringify(wantHash)};
        const search = ${JSON.stringify(wantSearch)};
        if (search && location.search !== search) {
          history.replaceState(null, "", location.pathname + search + (hash || location.hash || ""));
          window.dispatchEvent(new PopStateEvent("popstate"));
        }
        if (hash && location.hash !== hash) location.hash = hash;
        return location.href;
      })()`,
    );
  } catch {
    /* hash routers still get the loadURL fragment */
  }
  await waitMs(280);
}

export async function captureHtmlShots(opts: {
  observeDesign?: boolean;
  settleMs?: number;
  htmlPath: string;
  /** Hash/query from inspect (e.g. #/models). Loaded with the file URL. */
  hash?: string;
  search?: string;
  outDir: string;
  viewports: string[];
  /** Optional click/scroll/hover before the labeled shot pass. */
  actions?: CaptureAction[];
  /** Significant tokens from the user ask — used for coverage probe + auto-reveal. */
  taskTerms?: string[];
  /** Explicit opt-in; lexical matches alone never authorize reveal actions. */
  autoReveal?: boolean;
  /**
   * Run-scoped browser identity. With one, the primary viewport continues the
   * live page from an earlier inspection instead of reloading it, so an
   * observe → act → observe sequence keeps tabs, form values and scroll state.
   */
  sessionId?: string;
  /** Force a fresh load even when the live page still matches. */
  reload?: boolean;
  /**
   * Injected window factory, for a check that must drive this EXACT production path in a plain Node
   * process, where Electron's `BrowserWindow` cannot be constructed. It is deliberately explicit
   * rather than a module-cache stub: `require("electron")` executed BEFORE a stub is installed is
   * already bound to the real module, which is the trap that made the first version of the group
   * fail with "BrowserWindow is not a constructor". Production callers never pass it, so the shipped
   * constructor is `electron`'s and the session-window branch below is used exactly as before.
   */
  browserWindow?: new (opts: Record<string, unknown>) => unknown;
  /**
   * Injected wait, for checks that must drive this exact production path without spending real
   * seconds. Production callers never pass it, so the shipped default IS `waitMs`.
   */
  settleWait?: (ms: number) => Promise<void>;
}): Promise<CaptureHtmlResult> {
  fs.mkdirSync(opts.outDir, { recursive: true });
  // Inspect the actual artifact at its real location. Do not rewrite its base
  // URL, random source, clocks or animation timeline to manufacture a frame.
  const url = `${pathToFileURL(opts.htmlPath).href}${opts.search || ""}${opts.hash || ""}`;
  const sourceHash = crypto.createHash("sha256").update(fs.readFileSync(opts.htmlPath)).digest("hex");
  const settleMs = Number.isFinite(opts.settleMs) ? Math.max(0, Math.min(30000, opts.settleMs!)) : INSPECT_SETTLE_MS;
  const settleWait = typeof opts.settleWait === "function" ? opts.settleWait : waitMs;
  const shots: CaptureShot[] = [];
  const designObservations: string[] = [];
  const viewFits: string[] = [];
  const taskTerms = (opts.taskTerms || []).map((t) => String(t).toLowerCase()).filter((t) => t.length >= 4);
  const explicitActions = Array.isArray(opts.actions) ? opts.actions.filter((a) => a && (a.selector || a.type === "press" || a.type === "waitFor")) : [];
  const autoReveal = opts.autoReveal === true;
  let coverage: CaptureCoverage | undefined;
  let scrollMap: CaptureScrollMap | undefined;
  let covering: CaptureHtmlResult["coveringLayer"];
  const actionTrace: CaptureActionEvidence[] = [];
  const actionPairs: InteractionPair[] = [];
  let runtime: RuntimeProbeSummary | undefined;
  const sessionId = String(opts.sessionId || "").trim() || undefined;
  let sessionDecision: SessionReuseDecision | undefined;
  let primaryCompleted = false;
  const sessionPlan = viewportSessionPlan(opts.viewports, !!sessionId);
  const viewportsFresh = freshViewportsOf(sessionPlan, !!sessionId);

    for (const name of sessionPlan) {
      const startOfViewport = shots.length;
      const size = VIEWPORT_SIZES[name.viewport] ?? VIEWPORT_SIZES.wide;
      // Only the primary viewport can continue the live page: the session holds
      // one window, and a second window is by definition a fresh document.
      const usesSession = name.continuesLivePage;
      if (usesSession) {
        sessionDecision = decideSessionReuse({
          session: browserSessionState(sessionId),
          url,
          sourceHash,
          forceReload: opts.reload === true,
        });
      }
      const resumed = sessionDecision?.reuse === true && usesSession;
      /**
       * ONE window per viewport. Without an injected factory this is EXACTLY today's code: the
       * session window when this viewport continues the live page, else a fresh hidden window. With
       * one, both branches go through it — a check cannot construct Electron's window, and a check
       * that silently drove only the non-session branch would be measuring half the path.
       */
      const win = (() => {
        if (opts.browserWindow) {
          return new opts.browserWindow({
            width: size.width,
            height: size.height,
            show: false,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
          }) as BrowserWindow;
        }
        return usesSession
          ? acquireBrowserSessionWindow(sessionId, size).win
          : new BrowserWindow({
              width: size.width,
              height: size.height,
              // The viewport describes page content, excluding window chrome.
              useContentSize: true,
              autoHideMenuBar: true,
              show: false,
              webPreferences: {
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
              },
            });
      })();
      const probe = attachRuntimeProbe(win);
      let settleFacts: Awaited<ReturnType<typeof settleRenderedPage>> | undefined;
      try {
        if (!resumed) {
          await win.loadURL(url);
          await syncHashRoute(win, opts.hash, opts.search);
          try { await win.webContents.executeJavaScript(RUNTIME_PROBE_BOOTSTRAP); } catch {}
          settleFacts = await settleRenderedPage(win, settleMs, settleWait);
        }
        if (usesSession) {
          noteBrowserSessionState(sessionId, { url, sourceHash, usedAt: Date.now() }, win);
        }

      const baseName = explicitActions.length ? `${name.viewport}-default` : name.viewport;
      /**
       * THE FRAME IS THE TOP OF THE PAGE UNLESS THE PAGE SAYS OTHERWISE. MEASURED (live
       * `run_example_1355cf`): the run's own narration — "The wide capture landed mid-page — Lenis kept
       * its position", "The harness keeps landing mid-scroll" — came from a continued/reused window whose
       * scroll position was never reset, so the model re-browsed to get a top frame and every call opened
       * another window. Bounded, never fatal; the offset the page landed at rides in the shot's own note.
       */
      const scrollReset = await resetCaptureScroll(win);
      const scrollNote = captureScrollNote(scrollReset);
      const image = await win.webContents.capturePage();
      const baseShot = writeShot(image, opts.outDir, baseName);
      let actionStart = { image, path: baseShot.path };
      if (!explicitActions.length) await previewStep(win, "inspect")?.still(image);
      baseShot.note = `source sha256=${sourceHash}; original artifact; live JS/CSS timing; ${settleMs}ms settle after bounded font wait. Still appearance, not proof of motion or completion.`;
      if (scrollNote) baseShot.note = `${baseShot.note} ${scrollNote}.`;
      if (resumed) {
        baseShot.note = `source sha256=${sourceHash} (unchanged); continued live page, not a fresh load — state from earlier interactions is still present.`;
        if (scrollNote) baseShot.note = `${baseShot.note} ${scrollNote}.`;
      } else if (usesSession) {
        baseShot.note = `source sha256=${sourceHash}; fresh load (${sessionDecision?.reason}). Live JS/CSS timing; ${settleMs}ms settle after bounded font wait. Still appearance, not proof of motion or completion.`;
        if (scrollNote) baseShot.note = `${baseShot.note} ${scrollNote}.`;
      }
      /**
       * THE COVERING LAYER, IF THE SETTLE SAW ONE. The primary frame above is UNCHANGED — same name,
       * same pixels, same note prefix — and the settled frame is kept BESIDE it. Nothing here can
       * throw, refuse or delay a finish: a loader that never clears is stated in the note.
       *
       * THE FACTS AUTHORED ARE THE FIRST-SEEN ONES (`wait.firstSeen`), because a layer that CLEARED
       * is absent from the final poll — using the final poll would describe no covering element at
       * all in exactly the case the note matters most. The final poll is still written down beside
       * it, so a reader knows both what covered the primary frame and what the settled frame shows.
       * No extra detector call is made, so the note cannot disagree with the pixels just captured.
       */
      const layerFacts = settleFacts && settleFacts.layer.present
        ? settleFacts.layer
        : settleFacts?.wait.firstSeen.present
          ? settleFacts.wait.firstSeen
          : undefined;
      if (layerFacts && settleFacts) {
        // `settledShotName` returns the FILE name (`wide-settled.png`); `writeShot` adds the extension.
        const settledShotFile = settledShotName(opts.outDir, name.viewport);
        const settledName = settledShotFile.replace(/\.png$/i, "");
        const settledImage = await win.webContents.capturePage();
        const settledShot = writeShot(settledImage, opts.outDir, settledName);
        const sourceEvidence = loaderSourceEvidence(layerFacts, opts.htmlPath);
        baseShot.note = coveringLayerNote({
          baseNote: baseShot.note,
          first: layerFacts,
          settled: settleFacts.layer,
          wait: settleFacts.wait,
          settledShot: settledShotFile,
          sourceEvidence,
        });
        settledShot.note = coveringLayerNote({
          baseNote: `second observation of ${name.viewport} after the bounded cover-layer wait; original artifact, live timing.`,
          first: layerFacts,
          settled: settleFacts.layer,
          wait: settleFacts.wait,
          settledShot: settledShotFile,
          sourceEvidence,
        });
        shots.push(settledShot);
        actionStart = { image: settledImage, path: settledShot.path };
        covering = { facts: layerFacts, wait: settleFacts.wait, sourceEvidence, settledShot: settledShotFile };
      }
      shots.push(baseShot);
      if (uniformDarkShare(image) >= 0.992) {
        await settleRenderedPage(win, INSPECT_DARK_RETRY_MS, settleWait);
        const laterImage = await win.webContents.capturePage();
        const later = writeShot(laterImage, opts.outDir, `${name.viewport}-later`);
        actionStart = { image: laterImage, path: later.path };
        later.note = `additional observation after ${INSPECT_DARK_RETRY_MS}ms wait: first frame had mostly dark pixels. Both frames retained; cause and correctness are unassessed.`;
        shots.push(later);
      }

      let probeCov: CaptureProbe = taskTerms.length
        ? await probeCoverage(win, taskTerms)
        : emptyCoverageProbe();
      if (probeCov.scrollMap && !scrollMap && (probeCov.scrollMap.stops.length || probeCov.scrollMap.documentHeight)) {
        scrollMap = probeCov.scrollMap;
      }
      let revealActions = explicitActions.slice();
      if (!revealActions.length && autoReveal && probeCov.gap && probeCov.suggestions.length) {
        revealActions = probeCov.suggestions.slice(0, 2).map((s) => ({
          type: s.type,
          selector: s.selector,
        }));
      }

      if (revealActions.length) {
        for (const shot of shots.slice(startOfViewport)) shot.phase = "before-actions";
        const viewportTrace = await runActions(win, revealActions, {offset:0,total:revealActions.length,viewport:name.viewport});
        actionTrace.push(...viewportTrace);
        const actionNotes = viewportTrace.map((item) =>
          item.ok ? `${item.type} ${item.selector}` : `failed ${item.type} ${item.selector}`,
        );
        await waitMs(200);
        const afterImage = await win.webContents.capturePage();
        const revealed = writeShot(afterImage, opts.outDir, `${name.viewport}-revealed`);
        revealed.phase = "after-actions";
        revealed.note = `after attempted steps (effect unassessed) ${actionNotes.join("; ")}`;
        if (revealActions.some(a => a.type !== "waitFor")) {
          actionPairs.push(compareActionFrames(name.viewport, actionStart.path, revealed.path, actionStart.image, afterImage));
        }
        shots.push(revealed);
        // Re-probe after reveal
        probeCov = taskTerms.length
          ? await probeCoverage(win, taskTerms)
          : emptyCoverageProbe();
        if (probeCov.gap) {
          probeCov.notes = [
            ...actionNotes.map((n) => `action: ${n}`),
            ...probeCov.notes,
          ];
        } else {
          probeCov.notes = [
            ...actionNotes.map((n) => `action: ${n}`),
            ...(taskTerms.length ? ["lexical probe returned no gap after attempted actions"] : []),
          ];
        }
      }

      // Measure the delivered state with exactly the same observation code as a reference.
      // Keep wide and narrow samples separate. No input, timeline changes or replayed actions.
      if (opts.observeDesign) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const groups = await Promise.race([
            win.webContents.executeJavaScriptInIsolatedWorld(1213, [{ code: DESIGN_OBSERVATION_SCRIPT }], false),
            new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 650); }),
          ]);
          const compact = compactDesignObservation(groups, 1200);
          if (compact) designObservations.push(name.viewport + " — " + compact);
        } catch { /* Optional, and independent of image and link checks. */ }
        finally { if (timeout) clearTimeout(timeout); }
      }
      try {
        const issues: unknown = await win.webContents.executeJavaScript(FRAGMENT_DIAGNOSTICS_SCRIPT);
        if (Array.isArray(issues) && issues.length) {
          const notes = issues.slice(0, 4).filter((v): v is string => typeof v === "string")
            .map(v => v.slice(0, 240));
          probeCov.notes = [...notes, ...probeCov.notes];
        }
      } catch { /* optional DOM check, leave the captured evidence intact */ }
      const fit = await probeViewFit(win.webContents);
      if (fit) viewFits.push(fit);
      if (!coverage) coverage = probeCov;
      else {
        coverage = {
          gap: coverage.gap || probeCov.gap,
          notes: [...coverage.notes, ...probeCov.notes.filter((n) => !coverage!.notes.includes(n))],
          suggestions: [
            ...coverage.suggestions,
            ...probeCov.suggestions.filter(
              (s) => !coverage!.suggestions.some((c) => c.selector === s.selector && c.type === s.type),
            ),
          ].slice(0, 8),
        };
      }
      runtime = mergeRuntimeProbes(runtime, probe.flush());
      primaryCompleted = usesSession;
      } finally {
        try {
          if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
        } catch {
          /* ignore */
        }
        probe.dispose();
        // The session window must survive this call so the next inspection can
        // continue from the same live page. It idle-expires instead. A call that
        // did not finish is discarded rather than left looking like a live page
        // the next call could trust.
        if (usesSession) {
          if (primaryCompleted) keepBrowserSession(sessionId, win);
          else destroyBrowserSession(sessionId, win);
        } else if (!win.isDestroyed()) win.destroy();
      }
    }
    // Keep all viewport sizes within the bounded coverage summary. These
    // observations never alter lexical gap flags or trigger reveal actions.
    if (coverage && viewFits.length) coverage.notes.unshift(viewFits.join(" | "));
    return {
      shots,
      ...(designObservations.length ? { designObservation: designObservations.join("\n") } : {}),
      coverage,
      actionTrace,
      actionPairs,
      runtime,
      // Additive and NAMED: a covering layer that was seen is reported, and its absence stays absent
      // rather than becoming an empty object a caller could mistake for a measurement.
      ...(covering ? { coveringLayer: covering } : {}),
      ...(scrollMap ? { scrollMap } : {}),
      ...(sessionDecision
        ? {
            session: {
              reused: sessionDecision.reuse,
              reason: sessionDecision.reason,
              note: describeSessionDecision(sessionDecision, { viewportsFresh }),
              viewportsFresh,
            },
          }
        : {}),
    };
}

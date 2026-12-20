/**
 * Experience probe for rendered research.
 *
 * A single static screenshot proves appearance but not motion, scroll behavior
 * or scroll-linked style changes. This probe scrolls the live page in bounded
 * stages, measures which visible properties changed, records active animations
 * and saves one frame per stage. It is read-only: it never clicks a control.
 */
import * as fs from "fs";
import * as path from "path";
import { BrowserWindow } from "electron";

export interface ExperienceProbeShot {
  viewport: string;
  path: string;
  width: number;
  height: number;
  note: string;
  fullPage: boolean;
}

const STAGE_SCRIPT = `(() => {
  const round = (v) => Math.max(0, Math.round(Number(v) || 0));
  const selectorOf = (el) => {
    if (!el || !el.tagName) return "";
    const tag = el.tagName.toLowerCase();
    const id = el.id ? "#" + el.id : "";
    const cls = el.classList && el.classList.length
      ? "." + Array.from(el.classList).slice(0, 2).join(".")
      : "";
    return tag + id + cls;
  };
  const visible = (el) => {
    try {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity || 1) < 0.05) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 8 && r.height >= 8 && r.bottom >= 0 && r.top <= innerHeight;
    } catch { return false; }
  };
  const state = (el) => {
    let s;
    try { s = getComputedStyle(el); } catch { return null; }
    return {
      t: s.transform || "none",
      o: s.opacity || "1",
      f: s.filter || "none",
      c: s.clipPath || "none",
      p: s.position || "static",
      bg: s.backgroundColor || "transparent",
      col: s.color || "transparent",
    };
  };
  const samples = [];
  for (const el of Array.from(document.querySelectorAll("header,section,main,footer,a,button,h1,h2,h3,[class]")).slice(0, 160)) {
    if (!visible(el)) continue;
    const text = String((el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim()).slice(0, 90);
    const st = state(el);
    if (!st) continue;
    samples.push({ key: selectorOf(el) + "|" + text.slice(0, 28), text, ...st });
    if (samples.length >= 48) break;
  }
  return {
    scrollY: round(window.scrollY),
    innerHeight: round(window.innerHeight),
    scrollHeight: round(Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0)),
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    scrollBehavior: (() => { try { return getComputedStyle(document.documentElement).scrollBehavior || "auto"; } catch { return "auto"; } })(),
    samples,
  };
})()`;

const METRICS_SCRIPT = `(() => {
  const round = (v) => Math.max(0, Math.round(Number(v) || 0));
  const selectorOf = (el) => {
    if (!el || !el.tagName) return "";
    const tag = el.tagName.toLowerCase();
    const id = el.id ? "#" + el.id : "";
    return tag + id;
  };
  const animations = [];
  try {
    for (const a of (document.getAnimations ? document.getAnimations() : []).slice(0, 24)) {
      const timing = a.effect && typeof a.effect.getTiming === "function" ? a.effect.getTiming() : {};
      animations.push({
        name: String(a.animationName || a.id || "").slice(0, 90),
        target: selectorOf(a.effect && a.effect.target),
        duration: round(timing.duration),
        iterations: String(timing.iterations ?? ""),
        easing: String(timing.easing || "").slice(0, 80),
        playState: String(a.playState || ""),
      });
    }
  } catch {}
  let sticky = 0, snap = 0;
  for (const el of Array.from(document.querySelectorAll("*")).slice(0, 500)) {
    try {
      const s = getComputedStyle(el);
      if (sticky < 6 && s.position === "sticky") sticky += 1;
      if (snap < 3 && s.scrollSnapType && s.scrollSnapType !== "none") snap += 1;
    } catch {}
  }
  const libraries = ["gsap", "ScrollTrigger", "Lenis", "THREE", "Motion", "anime", "barba", "Swup"]
    .filter((name) => !!(window[name] || (name === "Lenis" && document.documentElement.__lenis)));
  return {
    scrollHeight: round(Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0)),
    innerHeight: round(window.innerHeight),
    scrollY: round(window.scrollY),
    scrollX: round(window.scrollX),
    animations,
    sticky,
    snap,
    libraries,
    canvases: document.querySelectorAll("canvas").length,
  };
})()`;

export async function probeExperience(
  win: BrowserWindow,
  outDir: string,
): Promise<{ text: string; shots: ExperienceProbeShot[] }> {
  // Hidden Chromium can report the new DOM scroll position while its
  // compositor still holds the previous viewport. Enable paints only for
  // this probe, including the entrance animations triggered by scrolling.
  const web = win.webContents;
  const throttled = web.getBackgroundThrottling?.() === true;
  try {
    if (throttled) web.setBackgroundThrottling(false);
    return await captureStages(win, outDir);
  } finally {
    if (throttled && !web.isDestroyed()) web.setBackgroundThrottling(true);
  }
}

async function captureStages(win: BrowserWindow, outDir: string) {
  const shots: ExperienceProbeShot[] = [];
  const lines: string[] = [];
  let metrics: {
    scrollHeight?: number;
    innerHeight?: number;
    scrollY?: number;
    scrollX?: number;
    animations?: Array<Record<string, unknown>>;
    sticky?: number;
    snap?: number;
    libraries?: string[];
    canvases?: number;
  } = {};
  try {
    metrics = (await win.webContents.executeJavaScript(METRICS_SCRIPT, true)) as typeof metrics;
  } catch {
    return { text: "", shots };
  }
  const scrollHeight = Math.max(0, Number(metrics.scrollHeight) || 0);
  const innerHeight = Math.max(1, Number(metrics.innerHeight) || 1);
  const maxScroll = Math.max(0, scrollHeight - innerHeight);
  lines.push(`scrollable height ${scrollHeight}px; viewport ${innerHeight}px; max scroll ${maxScroll}px`);
  if (metrics.libraries?.length) lines.push(`motion libraries: ${metrics.libraries.join(", ")}`);
  if (metrics.sticky) lines.push(`sticky elements: ${metrics.sticky}`);
  if (metrics.snap) lines.push(`scroll-snap containers: ${metrics.snap}`);
  if (metrics.canvases) lines.push(`canvas elements: ${metrics.canvases}`);
  const animations = Array.isArray(metrics.animations) ? metrics.animations : [];
  if (animations.length) {
    lines.push("active animations:");
    for (const anim of animations.slice(0, 10)) {
      lines.push(
        `- ${String(anim.name || "(unnamed)")}${anim.target ? ` on ${String(anim.target)}` : ""} ` +
          `${String(anim.duration || "?")}ms ${String(anim.easing || "")} iterations=${String(anim.iterations || "?")} ${String(anim.playState || "")}`.trim(),
      );
    }
  }
  const stages = maxScroll > 40
    ? [
        { label: "top", y: 0 },
        { label: "middle", y: Math.round(maxScroll * 0.5) },
        { label: "bottom", y: maxScroll },
      ]
    : [{ label: "top", y: 0 }];
  let previous: Map<string, Record<string, unknown>> | null = null;
  const changes: string[] = [];
  // A numeric scrollTo inherits the page's smooth scrolling. A hidden window
  // can still be on its first animation frame at the end of the settle delay.
  // Move instantly and check the offset on both sides of the actual capture.
  const evaluate = (code: string) => win.webContents.executeJavaScriptInIsolatedWorld(1213, [{ code }], false);
  const position = (y: number, x = 0) => evaluate(
    `window.scrollTo({ left: ${JSON.stringify(x)}, top: ${JSON.stringify(y)}, behavior: "instant" }); true`,
  );
  const seen = new Set<number>();
  for (const stage of stages) {
    try {
      type Snapshot = {
        scrollY?: number;
        scrollHeight?: number;
        innerHeight?: number;
        samples?: Array<Record<string, unknown>>;
      };
      let target = stage.y;
      let actualY = NaN;
      let verified: { snapshot: Snapshot; image: Electron.NativeImage } | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        await position(target);
        win.webContents.invalidate();
        // Drain a pending stale frame before the settle period. Never save it as proof.
        if (typeof win.webContents.getBackgroundThrottling === "function") await win.webContents.capturePage();
        await new Promise(r => setTimeout(r, attempt ? 250 : 650));
        if (typeof win.webContents.getBackgroundThrottling === "function") {
          // A hidden surface may not submit the newly revealed content until
          // Chromium has painted the scroll and delivered its intersection callbacks.
          await win.webContents.capturePage();
          const settling = await evaluate(`document.getAnimations().some(a=>{
            const t=a.effect?.getComputedTiming();
            return a.playState==="running" && Number.isFinite(t?.endTime) && t.endTime<=4000;
          })`).catch(() => false);
          await new Promise(r => setTimeout(r, settling ? 650 : 100));
        }
        const snapshot = await evaluate(STAGE_SCRIPT) as Snapshot;
        actualY = Number(snapshot.scrollY);
        // Lazy content or a viewport resize can change the extent between stages.
        const extent = Math.max(0, Number(snapshot.scrollHeight) - Number(snapshot.innerHeight));
        if (stage.label !== "top" && Number.isFinite(extent)) {
          target = stage.label === "middle" ? Math.round(extent / 2) : extent;
        }
        if (!Number.isFinite(actualY) || Math.abs(actualY - target) > 2 || seen.has(actualY)) continue;
        const image = await win.webContents.capturePage();
        const after = Number(await evaluate("Math.round(window.scrollY)"));
        if (!image.isEmpty() && Number.isFinite(after) && Math.abs(after - actualY) <= 2 && Math.abs(after - target) <= 2) {
          verified = { snapshot, image };
          break;
        }
        actualY = after;
      }
      if (!verified) {
        lines.push(`stage ${stage.label}: skipped unverified frame (target ${target}px, observed ${actualY}px)`);
        continue;
      }
      const { snapshot, image } = verified;
      seen.add(actualY);
      const current = new Map<string, Record<string, unknown>>();
      for (const item of Array.isArray(snapshot.samples) ? snapshot.samples : []) {
        if (!item || typeof item !== "object") continue;
        const key = String(item.key || "");
        if (key) current.set(key, item);
      }
      if (previous) {
        for (const [key, after] of current) {
          const before = previous.get(key);
          if (!before) continue;
          const props = ["t", "o", "f", "c", "p", "bg", "col"];
          const deltas = props.filter((prop) => String(before[prop] ?? "") !== String(after[prop] ?? ""));
          if (deltas.length) {
            changes.push(
              `- ${String(after.text || key)}: ${deltas.map((prop) => `${prop} ${String(before[prop] ?? "")} -> ${String(after[prop] ?? "")}`).join("; ")}`,
            );
          }
        }
      }
      previous = current;
      const stagePath = path.join(outDir, `experience-${stage.label}.png`);
      fs.writeFileSync(stagePath, image.toPNG());
      const size = image.getSize();
      shots.push({
        viewport: `experience-${stage.label}`,
        path: stagePath,
        width: size.width,
        height: size.height,
        note: `scroll stage ${stage.label} at scrollY=${actualY} (target ${target}px)`,
        fullPage: false,
      });
      lines.push(`stage ${stage.label}: scrollY=${actualY} -> ${stagePath}`);
    } catch {
      lines.push(`stage ${stage.label}: capture failed`);
    }
  }
  if (changes.length) {
    lines.push("measured scroll-linked changes:");
    lines.push(...changes.slice(0, 24));
  }
  try {
    await position(Number(metrics.scrollY) || 0, Number(metrics.scrollX) || 0);
  } catch {
    /* best-effort */
  }
  return { text: lines.join("\n"), shots };
}

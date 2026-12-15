/** Element-level measurements from the current viewport, separate from the page-wide CSS inventory.
 * The browser executes only this fixed source, in an isolated world without user activation. */
export const DESIGN_OBSERVATION_LIMIT = 2700;

/**
 * Passive, per-input samples in the same isolated world. Keep actual element references
 * for the whole interval so an unrelated replacement node cannot masquerade as motion.
 * Only the browser's own clock, geometry and computed values leave this probe.
 */
export type DesignInputKind = "scroll" | "hover" | "focus-scroll" | "lazy-scroll";

export function designTimelineStart(selector: string): string {
  return String.raw`(() => {
    const selector = ${JSON.stringify(selector)};
    const target = selector ? document.querySelector(selector) : null;
    const W = innerWidth, H = innerHeight;
    const candidates = new Set([target]);
    if (target) {
      for (let i=0; i<Math.min(3, target.children.length); i++) candidates.add(target.children[i]);
    }
    for (const y of [.12,.5,.82]) candidates.add(document.elementFromPoint(W/2,H*y));
    const nodes = document.body?.getElementsByTagName("*") || [];
    for (let i=0; i<Math.min(96, nodes.length) && candidates.size<14; i++) {
      const s = getComputedStyle(nodes[i]);
      if (/^(fixed|sticky)$/.test(s.position) || s.animationName !== "none" ||
        parseFloat(s.transitionDuration)>0) candidates.add(nodes[i]);
    }
    candidates.delete(null);
    const visible = (el,r,s) => r.width>0 && r.height>0 && r.left<W && r.top<H &&
      r.right>0 && r.bottom>0 && s.visibility==="visible" && s.display!=="none" &&
      Number(s.opacity)>0 && (!el.checkVisibility || el.checkVisibility({opacityProperty:true,visibilityProperty:true}));
    const items = Array.from(candidates).map(el => {
      const key = String(el.id || el.classList?.[0] || "").replace(/[^a-zA-Z0-9_-]/g,"").slice(0,22);
      return { el, name: el.localName.slice(0,18)+(key ? (el.id ? "#" : ".")+key : ""),
        scope: !target ? "" : el===target ? "target" : target.contains(el) ? "child" : "other", frames: [] };
    });
    // Sample generated decorations without exporting their content. The box of
    // the parent cannot establish the position of its pseudo-elements.
    if (target) for (const pseudo of ["::before","::after"]) {
      items.push({el:target, name:items[0].name, scope:pseudo.slice(2), pseudo, frames:[]});
    }
    const start = performance.now(), times = [], scroll = [], hover = [];
    globalThis.__claspMotionSample = (finish) => {
      if (finish) delete globalThis.__claspMotionSample;
      if (times.length>=5 || innerWidth!==W || innerHeight!==H) return null;
      times.push(Math.round(performance.now()-start));
      scroll.push(Math.round(scrollY));
      hover.push(target?.isConnected ? Number(target.matches(":hover")) : "?");
      for (const it of items) {
        const el = it.el;
        if (!el.isConnected) { it.frames.push(null); continue; }
        const r = el.getBoundingClientRect(), base = getComputedStyle(el);
        const s = it.pseudo ? getComputedStyle(el,it.pseudo) : base;
        const generated = !it.pseudo || (!["none","normal"].includes(s.content) && s.display!=="none" && s.visibility==="visible");
        it.frames.push(generated && visible(el,r,base) ? {
          opacity: String(Math.round(Number(s.opacity)*1000)/1000),
          box: it.pseudo ? "?" : "["+[r.x,r.y,r.width,r.height].map(Math.round).join(",")+"]",
          bg: s.backgroundColor.slice(0,32), color:s.color.slice(0,32),
          filter:s.filter, clip:s.clipPath, translate:s.translate, scale:s.scale, rotate:s.rotate,
          radius:s.borderRadius, tracking:s.letterSpacing, bgPosition:s.backgroundPosition, dash:s.strokeDashoffset,
          transform: s.transform.length<=44 && /^matrix[\d\s.,()+e-]*$/i.test(s.transform) ?
            s.transform : s.transform==="none"?"none":"?"
        } : null);
      }
      if (!finish) return true;
      return {times,scroll,hover,items:items.map(({name,frames,scope})=>({name,frames,scope}))};
    };
    return globalThis.__claspMotionSample(false);
  })()`;
}

export const DESIGN_TIMELINE_MID = "globalThis.__claspMotionSample?.(false)";
export const DESIGN_TIMELINE_END = "globalThis.__claspMotionSample?.(true)";

interface TimelineSamples {
  times: number[];
  scroll: number[];
  hover: (number | "?")[];
  items: Array<{ name: string; scope?: string; frames: Array<Record<string, string> | null> }>;
}

/** Short lines fit the existing page-data receipt and its downstream change parser. */
export function designTimelineRows(kind: DesignInputKind, index: number, raw: unknown, submitted: boolean): string[] {
  const title = kind + (index ? " #" + index : "");
  const unknown = (why: string) => ["Timeline " + title + " unknown (" + why + ")"];
  if (!submitted) return unknown("input not confirmed");
  const data = raw as TimelineSamples | null;
  if (!data || !Array.isArray(data.times) || data.times.length < 3 || data.times.length > 5 ||
      !Array.isArray(data.scroll) || !Array.isArray(data.hover) || !Array.isArray(data.items) ||
      data.times.length !== data.scroll.length || data.times.length !== data.hover.length ||
      data.times.some((n,i) => !Number.isSafeInteger(n) || n < 0 || (i > 0 && n <= data.times[i-1])) ||
      data.scroll.some(y => !Number.isSafeInteger(y)) ||
      data.hover.some(v => v !== 0 && v !== 1 && v !== "?")) return unknown("insufficient samples");
  const join = (values: unknown[]) => values.join("→");
  const elapsed = data.times[data.times.length - 1];
  const header = "Timeline " + title + " before→during→after t(ms)=" + join(data.times) +
    " scrollY=" + join(data.scroll) + (kind === "hover" ? " :hover=" + join(data.hover) : "") +
    " (sampled, cause unknown; ?=not visible/available)";
  const changes: string[] = [];
  for (const item of data.items.slice(0,16)) {
    if (!Array.isArray(item?.frames) || item.frames.length !== data.times.length || !item.frames.some(Boolean)) continue;
    const name = String(item.name).replace(/[^a-zA-Z0-9_#.-]/g, "").slice(0,42);
    const line = "Change " + name + " during " + title + " in " + elapsed + "ms ";
    const scope = item.scope && /^(target|child|other|before|after)$/.test(item.scope) ? " ("+item.scope+")" : "";
    const props: string[] = [];
    for (const field of ["opacity","filter","clip","translate","scale","rotate","transform","bg","color","radius","tracking","bgPosition","dash","box"]) {
      const values = item.frames.map(frame => frame?.[field] ?? "?");
      // Entering the viewport alone says nothing about a style transition.
      if (field !== "box" && new Set(values.filter(v => v !== "?")).size < 2) continue;
      if (new Set(values).size < 2 || values.some(v => typeof v !== "string" ||
        !/^[a-zA-Z\d\s.,()+?%\[\]-]{1,44}$/.test(v) || /url\(/i.test(v))) continue;
      const delta = field + "=" + join(values);
      if ((line + [...props, delta].join(" ") + scope).length <= 250) props.push(delta);
      if (props.length >= 2) break;
    }
    if (props.length) changes.push(line + props.join(" ") + scope);
  }
  // Two rows only. Do not spend both on content translating with normal document scroll.
  const priority = (row: string) => Number(row.endsWith("(other)")) * 2 + Number(/ms box=/.test(row));
  changes.sort((a,b) => priority(a) - priority(b));
  return [header, ...(changes.length ? changes.slice(0,2) : ["Timeline " + title + " no sampled visible change; other motion unknown"])];
}

export const DESIGN_OBSERVATION_SCRIPT = String.raw`(async () => {
  const clean = (value, n = 56) => String(value ?? "").slice(0, 256)
    .replace(/url\((?!["']?#)[^)]*(?:\)|$)/gi, "url(omitted)")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>\x60]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, n);
  const seconds = n => Math.round(n * 1000) / 1000;
  // A descendant can have opacity 1 and a full-size box inside a hidden menu.
  const visible = (el, s) => {
    if (s.visibility !== "visible" || s.display === "none" || Number(s.opacity) === 0) return false;
    if (typeof el.checkVisibility === "function") return el.checkVisibility({
      opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true
    });
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const ps = getComputedStyle(parent);
      if (Number(ps.opacity) === 0 || ps.contentVisibility === "hidden") return false;
    }
    return true;
  };
  const name = el => {
    const tag = el.localName;
    const token = el.id || el.classList?.[0] || "";
    const key = token.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 28);
    return tag + (key ? (el.id ? "#" : ".") + key : "");
  };
  const rect = r => [r.x, r.y, r.width, r.height].map(Math.round).join(",");
  const rows = new Map();
  const add = (kind, text) => {
    if (!rows.has(kind)) rows.set(kind, []);
    const group = rows.get(kind);
    if (group.length < 5) group.push(kind + " " + clean(text, 235));
  };
  const W = innerWidth, H = innerHeight;
  add("Viewport", W + "×" + H + " scrollY=" + Math.round(scrollY) +
    " boxes=[x,y,width,height] in CSS px; reduced motion=" + matchMedia("(prefers-reduced-motion: reduce)").matches);
  const items = [];
  const nodes = document.body?.getElementsByTagName("*") || [];
  const candidates = new Set();
  for (let i = 0; i < Math.min(nodes.length, 320); i++) candidates.add(nodes[i]);
  for (const selector of ["h1", "main", "video", "canvas", "svg", "nav", "img"]) {
    const hit = document.querySelector(selector);
    if (hit) candidates.add(hit);
  }
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    const area = Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0)) *
      Math.max(0, Math.min(r.bottom, H) - Math.max(r.top, 0));
    if (area < 96) continue;
    const s = getComputedStyle(el);
    if (!visible(el, s)) continue;
    items.push({ el, r, s, area, tag: el.localName, id: name(el) });
  }
  items.sort((a, b) => b.area - a.area);
  const boxes = items.filter(({s}) => /grid|flex/.test(s.display));
  for (const {id,r,s} of (boxes.length ? boxes : items).slice(0, 3)) {
    const layout = s.display.includes("grid") ? " columns=" + clean(s.gridTemplateColumns) :
      s.display.includes("flex") ? " " + s.flexDirection + " " + s.flexWrap : "";
    add("Composition", id + " [" + rect(r) + "] " + s.display + layout + " gap=" + s.gap +
      " padding=" + s.padding + " align=" + s.alignItems + "/" + s.justifyContent +
      " bg=" + s.backgroundColor);
  }
  const texts = items.filter(({tag}) => /^(h[1-6]|p|a|button|label|strong|span|li|blockquote)$/.test(tag));
  const lead = texts.slice().sort((a,b) => parseFloat(b.s.fontSize) - parseFloat(a.s.fontSize))[0];
  const type = new Set([lead, texts.find(x => x.tag === "p"), texts.find(x => /^(a|button)$/.test(x.tag))]);
  for (const item of type) {
    if (!item) continue;
    const {id,r,s} = item;
    add("Type", id + " [" + rect(r) + "] " + clean(s.fontFamily, 44) + " " + s.fontWeight +
      " " + s.fontSize + "/" + s.lineHeight + " tracking=" + s.letterSpacing +
      " " + s.textAlign + " ink=" + s.color);
  }

  const media = items.filter(({tag}) => /^(img|video|canvas|svg)$/.test(tag));
  // Reuse the motion sample interval. The browser may set paused=false
  // before receiving any media. Only report playback when the same visible
  // clip has frame data and an advancing clock in both samples.
  const clock = el => ({
    time: seconds(el.currentTime), ready: el.readyState,
    source: el.srcObject || el.currentSrc,
    active: !el.paused && !el.ended && !el.seeking && !el.error &&
      el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0
  });
  const playback = (el, before) => {
    if (!el.isConnected || !visible(el, getComputedStyle(el))) return " playback unverified";
    const after = clock(el);
    if (before.source !== after.source) return " source changed, playback unverified";
    const state = el.ended ? "ended" : el.paused ? "paused" : el.seeking ? "seeking" :
      before.active && after.active && after.time > before.time ? "playing" : "playback unverified";
    return " " + state + " ready=" + before.ready + "→" + after.ready +
      " time=" + before.time + "→" + after.time + "s rate=" + el.playbackRate + (el.loop ? " loop" : "");
  };
  const seenMedia = new Set(), mediaRows = [];
  if (media.length) rows.set("Media", []);
  for (const {el,tag,id,r,s} of media) {
    if (seenMedia.has(tag)) continue;
    seenMedia.add(tag);
    const dimensions = tag === "video" ? el.videoWidth + "×" + el.videoHeight :
      tag === "canvas" ? el.width + "×" + el.height :
      tag === "svg" ? "viewBox=" + clean(el.getAttribute("viewBox")) : el.naturalWidth + "×" + el.naturalHeight;
    let detail = " fit=" + s.objectFit + " " + s.objectPosition;
    const before = tag === "video" ? clock(el) : null;
    if (tag === "canvas") detail = " renderer unverified" + (el.dataset.engine ? " data-engine=" + clean(el.dataset.engine, 32) : "");
    if (tag === "svg") detail = " " + Array.from({length: Math.min(el.children.length, 5)}, (_, i) => el.children[i].localName).join("/");
    const meta = id + " [" + rect(r) + "] intrinsic=" + dimensions + detail;
    const position = " position=" + s.position + " z=" + s.zIndex;
    mediaRows.push(() => add("Media", meta + (before ? playback(el, before) : "") + position));
  }
  if (lead && media.length) {
    const m = media[0], a = lead.r, b = m.r;
    const cross = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
      Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    add("Composition", lead.id + " vs " + m.id + " bounding boxes: " +
      (cross ? Math.round(100 * cross / (a.width * a.height)) + "% of text box overlaps media box" :
        "horizontal gap=" + Math.round(Math.max(0, b.left - a.right, a.left - b.right)) +
        "px vertical gap=" + Math.round(Math.max(0, b.top - a.bottom, a.top - b.bottom)) + "px"));
  }

  const tracking = new Set();
  const filterIds = new Set();
  for (const {el,id,r,s} of items) {
    const fx = [];
    for (const prop of ["backdropFilter", "filter", "mixBlendMode", "clipPath", "maskImage", "backgroundImage", "boxShadow"]) {
      const value = s[prop];
      if (!value || value === "none" || value === "normal") continue;
      fx.push(prop + "=" + clean(value, 68));
      const ref = /url\(["']?#([\w-]+)["']?\)/.exec(value);
      if (ref) filterIds.add(ref[1]);
    }
    if (fx.length || /sticky|fixed/.test(s.position)) {
      add("Surface", id + " [" + rect(r) + "] " + s.position + " z=" + s.zIndex +
        " bg=" + s.backgroundColor + " radius=" + s.borderRadius + " " + fx.join(" "));
      tracking.add(el);
    }
    if (s.transitionProperty !== "none" && s.transitionDuration.split(",").some(x => parseFloat(x) > 0)) {
      add("Transition", id + " declared " + clean(s.transitionProperty) + " " + clean(s.transitionDuration) +
        " delay=" + clean(s.transitionDelay) + " " + clean(s.transitionTimingFunction));
      tracking.add(el);
    }
  }
  // SVG attribute text can stay fixed while SMIL overrides the live value.
  // Read only already-referenced filters. Reuse the motion sampling interval.
  const parameters = [];
  const readParameter = (child, prop) => {
    try {
      const value = child[prop];
      if (!Number.isFinite(value?.animVal) || !Number.isFinite(value?.baseVal)) return;
      return [Number(value.baseVal.toPrecision(6)), Number(value.animVal.toPrecision(6))];
    } catch { return; }
  };
  for (const id of Array.from(filterIds).slice(0, 3)) {
    const filter = document.getElementById(id);
    if (!filter) continue;
    const parts = [];
    for (let j = 0; j < Math.min(filter.children.length, 5); j++) {
      const child = filter.children[j];
      const values = ["baseFrequency", "scale", "stdDeviation", "numOctaves", "type", "in", "in2"]
        .filter(k => child.hasAttribute(k)).map(k => k + "=" + clean(child.getAttribute(k), 18));
      for (const prop of ["baseFrequencyX","baseFrequencyY","scale","stdDeviationX","stdDeviationY","radiusX","radiusY","dx","dy"]) {
        const sample = readParameter(child, prop);
        if (sample && parameters.length < 24) parameters.push({child, prop, sample, id});
      }
      parts.push(child.localName + (values.length ? "(" + values.join(" ") + ")" : ""));
    }
    if (parts.length) add("SVG", name(filter) + " " + parts.join(" → "));
  }
  const running = new Set();
  try {
    for (const a of document.getAnimations().slice(0, 24)) {
      const effect = a.effect, target = effect?.target;
      if (!target || !items.some(x => x.el === target) || running.size >= 6) continue;
      running.add(target);
      const timing = effect.getTiming();
      const frames = effect.getKeyframes();
      const first = frames[0] || {}, last = frames[frames.length-1] || {};
      const props = ["transform","translate","rotate","scale","opacity","clipPath","filter","backgroundColor","color","width","height"];
      const keys = props.filter(k => first[k] != null || last[k] != null).slice(0, 2);
      const steps = keys.map(k => k + "=" + clean(first[k], 24) + "→" + clean(last[k], 24));
      const kind = a.animationName ? "CSS " + clean(a.animationName, 24) :
        a.transitionProperty ? "CSS transition " + clean(a.transitionProperty, 24) : "WAAPI";
      const ms = typeof timing.duration === "number" ? timing.duration + "ms" : timing.duration;
      const ease = timing.easing === "linear" && first.easing ? first.easing : timing.easing;
      add("Motion", name(target) + (effect.pseudoElement || "") + " " + kind + " " + a.playState +
        " " + ms + " delay=" + timing.delay + "ms " + clean(ease, 44) + " ×" + timing.iterations +
        " " + (a.timeline?.constructor?.name || "no timeline") + " " + steps.join(" "));
    }
  } catch {}
  const sample = el => {
    const s = getComputedStyle(el);
    return {box: rect(el.getBoundingClientRect()), opacity: s.opacity, transform: s.transform,
      filter: s.filter, clip: s.clipPath, color: s.color, videoTime: el.localName === "video" ? seconds(el.currentTime) : ""};
  };
  const watch = Array.from(new Set([...running, ...media.slice(0,4).map(x => x.el),
    ...Array.from(tracking).slice(0,6), ...items.slice(0,10).map(x => x.el)])).slice(0,22);
  const start = performance.now();
  const baseline = watch.map(sample);
  if (watch.length) await new Promise(resolve => setTimeout(resolve, 96));
  const elapsed = Math.round(performance.now() - start);
  for (const addMedia of mediaRows) addMedia();
  for (const {child, prop, sample, id} of parameters) {
    if (!child.isConnected) continue;
    const final = readParameter(child, prop);
    if (!final) continue;
    if (sample[1] !== final[1]) {
      add("Change", name(child) + " in " + elapsed + "ms " + prop + ".animVal=" + sample[1] + "→" + final[1] +
        " baseVal=" + final[0] + " filter=" + clean(id, 28));
    } else if (final[0] !== final[1]) {
      add("SVG", "filter#" + clean(id, 28) + " " + name(child) + " " + prop + ".animVal=" + final[1] + " baseVal=" + final[0]);
    }
  }
  for (let i=0; i < watch.length; i++) {
    const el = watch[i];
    if (!el.isConnected) continue;
    const old = baseline[i], next = sample(el);
    const changed = Object.keys(old).filter(k => old[k] !== next[k]).slice(0, 2);
    if (changed.length) add("Change", name(el) + " in " + elapsed + "ms " +
      changed.map(k => k + "=" + clean(old[k], 50) + "→" + clean(next[k], 50)).join(" "));
  }
  return Array.from(rows.values());
})()`;

/** Prefer one observation in each available category before adding more examples. */
export function compactDesignObservation(groups: unknown, limit = DESIGN_OBSERVATION_LIMIT): string {
  if (!Array.isArray(groups)) return "";
  const available = groups.slice(0, 18).filter(Array.isArray);
  const lines = new Set<string>();
  let used = 0;
  for (let i = 0; i < 5; i++) {
    for (const group of available) {
      const row = group[i];
      if (typeof row !== "string") continue;
      const text = row.replace(/\s+/g, " ").trim().slice(0, 260);
      if (!text || lines.has(text) || used + text.length + 1 > limit) continue;
      lines.add(text);
      used += text.length + 1;
    }
  }
  return [...lines].join("\n");
}

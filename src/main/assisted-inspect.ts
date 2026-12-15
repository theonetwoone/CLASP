/**
 * User-assisted element capture for rendered research.
 *
 * The model gets the page analysis; the user gets a real inspect surface. While
 * a research window is open, selecting INSPECT and clicking elements captures
 * the exact elements, their measured styles and a local crop. Selections are
 * tagged with the page URL that was active when they were made, so a walk over
 * several sites does not merge references across sites.
 */
import * as fs from "fs";
import * as path from "path";
import { BrowserWindow } from "electron";

const PREFIX = "__CLASP_ASSIST__";

const OVERLAY_SCRIPT = `(() => {
  const existing = document.getElementById("__claspAssist");
  if (existing) return;
  const pageUrl = location.href;
  const root = document.createElement("div");
  root.id = "__claspAssist";
  root.style.cssText = "all:initial;position:fixed;left:14px;bottom:14px;z-index:2147483647;font:12px/1.4 system-ui,Segoe UI,sans-serif;pointer-events:auto;max-width:390px;";
  const card = document.createElement("div");
  card.style.cssText = "background:#050505;color:#f3f1e8;border:2px solid #caff00;box-shadow:0 10px 36px #000a;padding:10px 12px;max-height:70vh;overflow:auto;";
  const title = document.createElement("div");
  title.textContent = "CLASP / SITE INSPECT";
  title.style.cssText = "color:#caff00;font:800 10px system-ui;letter-spacing:.12em;margin-bottom:4px;";
  const hint = document.createElement("div");
  hint.textContent = "Press INSPECT and click the elements this site should contribute to the research. Each click freezes the element, its page URL and its context.";
  hint.style.cssText = "opacity:.82;margin-bottom:7px;font-size:12px;";
  const count = document.createElement("div");
  count.style.cssText = "font:700 11px Consolas,monospace;color:#fff;margin-bottom:7px;";
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;";
  const tagList = document.createElement("div");
  tagList.style.cssText = "display:flex;flex-direction:column;gap:6px;max-height:32vh;overflow:auto;";
  const mk = (label, style) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.style.cssText = "all:initial;cursor:pointer;border:1px solid #777;padding:6px 9px;font:800 10px system-ui;letter-spacing:.05em;color:#f3f1e8;" + style;
    return b;
  };
  const inspectBtn = mk("INSPECT", "background:#1a1a1a;");
  const doneBtn = mk("DONE", "background:#caff00;color:#050505;border-color:#caff00;");
  const cancelBtn = mk("CANCEL", "color:#f3f1e8;");
  row.append(inspectBtn, doneBtn, cancelBtn);
  card.append(title, hint, count, row, tagList);
  root.append(card);
  document.documentElement.appendChild(root);
  let pickOn = false;
  const selected = new Map();
  const send = (payload) => { try { console.log(${JSON.stringify(PREFIX)} + JSON.stringify(payload)); } catch (_) {} };
  const absolute = (value) => { try { return value ? new URL(value, location.href).href : ""; } catch { return String(value || ""); } };
  const selectorOf = (el) => {
    if (!el || !el.tagName) return "";
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 6; depth += 1) {
      let part = node.tagName.toLowerCase();
      if (node.id) { part += "#" + node.id; parts.unshift(part); break; }
      const cls = node.classList && node.classList.length ? "." + Array.from(node.classList).slice(0, 2).join(".") : "";
      part += cls;
      const siblings = node.parentElement ? Array.from(node.parentElement.children).filter((s) => s.tagName === node.tagName) : [];
      if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  };
  const contextOf = (el) => {
    let section = "";
    let node = el;
    for (let depth = 0; node && depth < 7 && !section; depth += 1) {
      if (node.querySelector) {
        const heading = node.querySelector("h1,h2,h3,h4,[role=heading]");
        if (heading && heading !== el) section = String((heading.innerText || heading.textContent || "").replace(/\\s+/g, " ").trim()).slice(0, 180);
      }
      node = node.parentElement;
    }
    const parent = el.parentElement ? String((el.parentElement.innerText || "").replace(/\\s+/g, " ").trim()).slice(0, 260) : "";
    const previous = el.previousElementSibling ? String((el.previousElementSibling.innerText || "").replace(/\\s+/g, " ").trim()).slice(0, 180) : "";
    const next = el.nextElementSibling ? String((el.nextElementSibling.innerText || "").replace(/\\s+/g, " ").trim()).slice(0, 180) : "";
    return { section, parent, previous, next };
  };
  const metaOf = () => {
    let favicon = "";
    try {
      const link = document.querySelector("link[rel~='icon'], link[rel='shortcut icon'], link[rel='apple-touch-icon']");
      favicon = link ? absolute(link.href) : absolute("/favicon.ico");
    } catch { favicon = ""; }
    let canonical = "";
    try { const c = document.querySelector("link[rel='canonical']"); canonical = c ? absolute(c.href) : ""; } catch {}
    return { pageUrl: location.href, pageTitle: String(document.title || "").slice(0, 240), favicon, canonical };
  };
  const pickTarget = (target) => {
    let node = target && target.nodeType === 3 ? target.parentElement : target;
    for (let depth = 0; node && node !== document.body && depth < 8; depth += 1) {
      if (node.matches && node.matches("img,video,picture,canvas,svg,iframe,figure,header,section,main,footer,nav,article,a,button,h1,h2,h3,h4,p,li,[role=button],[class]")) return node;
      node = node.parentElement;
    }
    return target;
  };
  const describe = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const meta = metaOf();
    const tag = String(el.tagName || "").toLowerCase();
    const isMedia = tag === "img" || tag === "video" || tag === "picture" || tag === "canvas" || tag === "svg" || tag === "iframe";
    const media = isMedia ? {
      kind: tag,
      src: absolute(el.currentSrc || el.src || el.getAttribute("src") || ""),
      poster: absolute(el.poster || el.getAttribute("poster") || ""),
      alt: String(el.alt || el.getAttribute("aria-label") || "").slice(0, 240),
      width: Number(el.naturalWidth || el.videoWidth || rect.width || 0),
      height: Number(el.naturalHeight || el.videoHeight || rect.height || 0),
    } : null;
    return {
      ...meta,
      capturedAt: new Date().toISOString(),
      selector: selectorOf(el),
      tag,
      role: String(el.getAttribute("role") || ""),
      href: absolute(el.getAttribute("href") || ""),
      text: String((el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim()).slice(0, 1_200),
      context: contextOf(el),
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      media,
      styles: {
        display: style.display,
        position: style.position,
        font: style.font,
        color: style.color,
        backgroundColor: style.backgroundColor,
        transform: style.transform,
        transition: style.transitionProperty + " " + style.transitionDuration + " " + style.transitionTimingFunction,
        animation: style.animationName + " " + style.animationDuration + " " + style.animationTimingFunction,
        opacity: style.opacity,
        filter: style.filter,
        clipPath: style.clipPath,
        mixBlendMode: style.mixBlendMode,
      },
      html: String(el.outerHTML || "").slice(0, 4_000),
    };
  };
  const marks = new Map();
  const mark = (el, on) => {
    if (!el) return;
    if (on) {
      if (!marks.has(el)) marks.set(el, {
        outline: el.style.outline, offset: el.style.outlineOffset
      });
      el.style.outline = "3px solid #caff00";
      el.style.outlineOffset = "-3px";
    } else {
      const prior = marks.get(el);
      if (!prior) return;
      el.style.outline = prior.outline;
      el.style.outlineOffset = prior.offset;
      marks.delete(el);
    }
  };
  const renderTags = () => {
    tagList.replaceChildren();
    for (const [key, item] of selected) {
      const box = document.createElement("div");
      box.style.cssText = "border:1px solid #4d3b78;background:#10130a;padding:6px 7px;display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:6px;align-items:start;";
      const icon = document.createElement("img");
      icon.src = item.favicon || "";
      icon.alt = "";
      icon.style.cssText = "width:22px;height:22px;object-fit:contain;background:#fff;";
      const copy = document.createElement("div");
      copy.style.cssText = "min-width:0;";
      const line1 = document.createElement("div");
      line1.textContent = item.pageTitle || item.pageUrl;
      line1.style.cssText = "font:800 11px system-ui;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      const line2 = document.createElement("div");
      line2.textContent = (item.media ? "[" + String(item.media.kind || "media").toUpperCase() + "] " : "") + (item.text || item.media && item.media.alt || item.selector);
      line2.style.cssText = "font:11px/1.35 system-ui;opacity:.86;max-height:38px;overflow:hidden;";
      const line3 = document.createElement("div");
      line3.textContent = item.href || item.pageUrl;
      line3.style.cssText = "font:9px/1.3 Consolas,monospace;color:#9da87c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      copy.append(line1, line2, line3);
      if (item.media) {
        const mediaUrl = item.media.poster || (item.media.kind !== "video" ? item.media.src : "");
        const preview = document.createElement(mediaUrl ? "img" : "div");
        if (mediaUrl) {
          preview.src = mediaUrl;
          preview.alt = item.media.alt || "";
        } else {
          preview.textContent = "VIDEO";
        }
        preview.style.cssText = "margin-top:5px;max-width:150px;max-height:84px;object-fit:cover;border:1px solid #caff00;display:block;font:800 10px system-ui;color:#caff00;";
        copy.appendChild(preview);
      }
      const remove = mk("X", "color:#ff8a6a;padding:3px 6px;");
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        selected.delete(key);
        for (const node of marks.keys()) {
          if (selectorOf(node) + "|" + location.href === key) mark(node, false);
        }
        renderTags();
        send({ action: "deselect", key });
      });
      box.append(icon, copy, remove);
      tagList.appendChild(box);
    }
  };
  const paint = () => { count.textContent = "CAPTURED: " + selected.size; renderTags(); };
  inspectBtn.addEventListener("click", () => {
    pickOn = !pickOn;
    inspectBtn.textContent = pickOn ? "STOP INSPECT" : "INSPECT";
    inspectBtn.style.background = pickOn ? "#caff00" : "#1a1a1a";
    inspectBtn.style.color = pickOn ? "#050505" : "#f3f1e8";
    hint.textContent = pickOn ? "Click elements to add/remove. DONE sends the frozen tags to the research run." : "Press INSPECT and click the elements this site should contribute to the research.";
  });
  const onPick = (ev) => {
    if (!pickOn) return;
    if (root.contains(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const el = pickTarget(ev.target) || ev.target;
    const key = selectorOf(el) + "|" + location.href;
    if (selected.has(key)) {
      selected.delete(key);
      mark(el, false);
      send({ action: "deselect", key });
    } else {
      selected.set(key, describe(el));
      mark(el, true);
      send({ action: "select", item: selected.get(key) });
    }
    paint();
  };
  document.addEventListener("click", onPick, true);
  document.addEventListener("__claspAssistDispose", () => {
    document.removeEventListener("click", onPick, true);
    for (const node of marks.keys()) mark(node, false);
    selected.clear();
    root.remove();
  }, { once: true });
  doneBtn.addEventListener("click", () => send({ action: "done", pageUrl: location.href, items: [...selected.values()] }));
  cancelBtn.addEventListener("click", () => send({ action: "cancel", pageUrl: location.href }));
  paint();
  send({ action: "ready", pageUrl });})();`;

export interface AssistedSelectionItem {
  pageUrl: string;
  pageTitle?: string;
  favicon?: string;
  canonical?: string;
  capturedAt?: string;
  selector: string;
  tag: string;
  role?: string;
  href?: string;
  text: string;
  context?: { section: string; parent: string; previous: string; next: string };
  rect: { x: number; y: number; width: number; height: number };
  media?: {
    kind: string;
    src: string;
    poster: string;
    alt: string;
    width: number;
    height: number;
  } | null;
  styles: Record<string, string>;
  html: string;
  cropPath?: string;
}

export interface AssistedInspectResult {
  text: string;
  items: AssistedSelectionItem[];
  shots: Array<{ viewport: string; path: string; width: number; height: number; note: string; fullPage: boolean }>;
}

export async function assistedInspect(
  win: BrowserWindow,
  outDir: string,
  timeoutMs = 120_000,
): Promise<AssistedInspectResult> {
  const items: AssistedSelectionItem[] = [];
  const shots: AssistedInspectResult["shots"] = [];
  if (win.isDestroyed()) return { text: "", items, shots };
  const seen = new Set<string>();
  const contents = win.webContents;
  let finish!: () => void;
  const completed = new Promise<void>(resolve => { finish = resolve; });
  let cancelled = false;
  const onConsole = (_event: unknown, _level: unknown, message: unknown) => {
    const text = String(message || "");
    const at = text.indexOf(PREFIX);
    if (at < 0) return;
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(text.slice(at + PREFIX.length)); } catch { return; }
    if (payload.action === "cancel") { cancelled = true; finish?.(); return; }
    if (payload.action === "deselect" && typeof payload.key === "string") {
      seen.delete(payload.key);
      const index = items.findIndex((entry) => `${entry.selector || ""}|${entry.pageUrl || ""}` === payload.key);
      if (index >= 0) items.splice(index, 1);
      return;
    }
    if (payload.action === "select" && payload.item && typeof payload.item === "object") {
      const item = payload.item as AssistedSelectionItem;
      const key = String(item.selector || "") + "|" + String(item.pageUrl || "");
      if (key && !seen.has(key)) { seen.add(key); items.push(item); }
      return;
    }
    if (payload.action === "done") finish?.();
  };
  const onClosed = () => { cancelled = true; finish(); };
  const install = async () => {
    try { await contents.executeJavaScript(OVERLAY_SCRIPT, true); } catch { /* navigating or closing */ }
  };
  contents.on("console-message", onConsole);
  contents.on("did-finish-load", install);
  win.once("closed", onClosed);
  const timer = setTimeout(finish, Math.max(15_000, Math.min(300_000, timeoutMs)));
  try {
    win.show();
    win.setAlwaysOnTop(false);
    void install();
    await completed;
  } finally {
    clearTimeout(timer);
    win.removeListener("closed", onClosed);
    contents.removeListener("console-message", onConsole);
    contents.removeListener("did-finish-load", install);
    if (!win.isDestroyed()) {
      try {
        await contents.executeJavaScript('document.dispatchEvent(new Event("__claspAssistDispose")); true', false);
      } catch { /* the previous document may already be gone */ }
    }
  }
  if (win.isDestroyed()) return { text: "", items: [], shots: [] };
  if (!cancelled) {
    for (const item of items.slice(0, 16)) {
      const rect = item.rect || { x: 0, y: 0, width: 0, height: 0 };
      if (!rect.width || !rect.height) continue;
      try {
        const image = await win.webContents.capturePage({
          x: Math.max(0, Math.floor(rect.x)),
          y: Math.max(0, Math.floor(rect.y)),
          width: Math.max(1, Math.floor(rect.width)),
          height: Math.max(1, Math.floor(rect.height)),
        });
        if (image.isEmpty()) continue;
        const idx = shots.length + 1;
        const cropPath = path.join(outDir, `assist-${String(idx).padStart(2, "0")}.png`);
        fs.writeFileSync(cropPath, image.toPNG());
        item.cropPath = cropPath;
        const size = image.getSize();
        shots.push({ viewport: `assist-${idx}`, path: cropPath, width: size.width, height: size.height, note: `user-selected element on ${item.pageUrl}`, fullPage: false });
      } catch {
        /* the selector/text/styles still survive */
      }
    }
  }
  try { win.hide(); } catch { /* already gone */ }
  fs.writeFileSync(path.join(outDir, "assisted-inspect.json"), JSON.stringify({ capturedAt: new Date().toISOString(), pageUrl: win.webContents.getURL(), cancelled, items }, null, 2));
  const lines = items.length
    ? [
        `user-selected elements: ${items.length}`,
        ...items.map((item, index) => {
          const media = item.media
            ? `\n  media: ${item.media.kind} ${item.media.src || item.media.poster || ""}${item.media.alt ? ` alt=${JSON.stringify(item.media.alt)}` : ""} ${item.media.width || "?"}x${item.media.height || "?"}`
            : "";
          const context = item.context
            ? `\n  context: section=${JSON.stringify(item.context.section || "")}; parent=${JSON.stringify(item.context.parent || "")}; before=${JSON.stringify(item.context.previous || "")}; after=${JSON.stringify(item.context.next || "")}`
            : "";
          return [
            `- ${index + 1}. [${item.tag.toUpperCase()}]${item.href ? ` href=${item.href}` : ""}`,
            `  site: ${item.pageTitle || "(untitled)"} · ${item.pageUrl}`,
            `  favicon: ${item.favicon || "(none)"} · canonical: ${item.canonical || "(none)"} · captured: ${item.capturedAt || ""}`,
            `  element: ${JSON.stringify(item.selector)}${item.role ? ` role=${item.role}` : ""}`,
            `  text: ${JSON.stringify((item.text || "").slice(0, 700))}`,
            context,
            media,
            item.cropPath ? `  crop: ${item.cropPath}` : "",
            `  measured: ${JSON.stringify(item.styles)}`,
            `  html: ${JSON.stringify((item.html || "").slice(0, 1_200))}`,
          ].filter(Boolean).join("\n");
        }),
      ]
    : [cancelled ? "assisted inspect cancelled" : "no elements were selected in assisted inspect"];
  return { text: lines.join("\n"), items, shots };
}

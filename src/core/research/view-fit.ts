/** Passive geometry only. No selectors, text, URL, labels or field values cross
 * the isolated-world boundary. Pixel counts are cues for inspection, not scores. */
export function localViewTarget(url: string): boolean {
  try {
    const target = new URL(url);
    return target.protocol === "file:" ||
      (["http:", "https:"].includes(target.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname));
  } catch { return false; }
}

export const VIEW_FIT_SCRIPT = String.raw`(() => {
  const root = document.documentElement;
  if (!root || !document.body || !(location.protocol === 'file:' ||
      (['http:', 'https:'].includes(location.protocol) && ['localhost','127.0.0.1','[::1]'].includes(location.hostname)))) return null;
  const w = root.clientWidth || innerWidth, h = root.clientHeight || innerHeight;
  const stats = { w, h, overflow: Math.max(0, root.scrollWidth - w), controls: 0, texts: 0 };
  const report = (key, r) => {
    if (!stats[key]) stats[key] = [0, Math.round(r.left), Math.round(r.top)];
    stats[key][0]++;
  };
  const styleCache = new WeakMap();
  const style = node => {
    if (!styleCache.has(node)) styleCache.set(node, getComputedStyle(node));
    return styleCache.get(node);
  };
  const visible = node => node.checkVisibility
    ? node.checkVisibility({opacityProperty:true,visibilityProperty:true})
    : style(node).visibility === "visible" && Number(style(node).opacity) > 0;
  const interactive = 'button,a[href],select,textarea,input:not([type=hidden]),summary,[role=button],[role=tab],[role=menuitem],[role=switch],[role=checkbox],[role=radio],[role=link],[role=slider],[contenteditable=true]';
  const textBlocks = 'p,h1,h2,h3,h4,h5,h6,span,label,button,a,summary,li,div,td,th,figcaption,small';
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  const start = performance.now();
  // Only test against the currently painted area. A horizontal scrolling rail,
  // a hidden tab or the next screen of a long page is not a missing control.
  for (let i=0; i<1800 && (stats.controls<56 || stats.texts<56); i++) {
    if (i%16===0 && performance.now()-start>18) break;
    const node = walk.nextNode();
    if (!node) break;
    const control = stats.controls<56 && node.matches(interactive);
    const text = stats.texts<56 && !node.childElementCount && node.matches(textBlocks) &&
      node.firstChild && node.firstChild.nodeType === Node.TEXT_NODE;
    if ((!control && !text) || !visible(node)) continue;
    const r = node.getBoundingClientRect();
    if (r.width<=1 || r.height<=1 || r.top>=h || r.bottom<=0) continue;
    const s = style(node);
    if (text && r.left<w && r.right>0 && node.clientWidth>0 && node.clientHeight>0) {
      stats.texts++;
      if (s.textOverflow!=='ellipsis' && (!s.webkitLineClamp || s.webkitLineClamp==='none') &&
          ((/^(hidden|clip)$/.test(s.overflowX) && node.scrollWidth>node.clientWidth+2) ||
           (/^(hidden|clip)$/.test(s.overflowY) && node.scrollHeight>node.clientHeight+2))) {
        report("textClip",r);
      }
    }
    if (!control || node.closest('[inert],[aria-hidden=true]')) continue;
    let left=0, right=w, top=0, bottom=h, rail=false;
    for (let p=node.parentElement, depth=0; p && p!==root && depth<12; p=p.parentElement,depth++) {
      const ps=style(p);
      if (ps.overflowX==='visible' && ps.overflowY==='visible') continue;
      const pr=p.getBoundingClientRect();
      if (ps.overflowX!=='visible') {
        left=Math.max(left,pr.left); right=Math.min(right,pr.right);
        if (/^(auto|scroll)$/.test(ps.overflowX) && p.scrollWidth>p.clientWidth+2) rail=true;
      }
      if (ps.overflowY!=='visible') { top=Math.max(top,pr.top); bottom=Math.min(bottom,pr.bottom); }
    }
    const l=Math.max(left,r.left), t=Math.max(top,r.top);
    const dx=Math.min(right,r.right)-l, dy=Math.min(bottom,r.bottom)-t;
    if (dy<1 || (rail && dx<1)) continue;
    stats.controls++;
    if (dx<1) { report("offX",r); continue; }
    if (!rail && dx<r.width-2) report("cutX",r);
    if (node.matches(':disabled,[aria-disabled=true]')) { report("inactive",r); continue; }
    if (dy<Math.min(5,r.height)) continue;
    const hit = (x,y) => {
      const at=document.elementFromPoint(l+dx*x,t+dy*y);
      return at && node.contains(at);
    };
    if (!hit(.5,.5) && !hit(.2,.2) && !hit(.8,.8) && !hit(.8,.2) && !hit(.2,.8)) {
      report("noHit",r);
      continue;
    }
    // A linked label can enlarge the hit area. Skip prose links and do not
    // infer a touch device, importance or a standards failure from size alone.
    if ((r.width<24 || r.height<24) && !(node.matches('a') && s.display==='inline')) {
      const label = node.labels?.[0];
      const box = label && visible(label) && label.getBoundingClientRect();
      if (!box || box.width<24 || box.height<24) report("small",r);
    }
  }
  return stats;
})()`;

const cues = [
  ["offX", "off-x"], ["cutX", "cut-x"], ["noHit", "no pointer hit"],
  ["inactive", "disabled"], ["small", "target side <24px"], ["textClip", "text overflow in clip"],
] as const;

export function compactViewFit(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return;
  const data = raw as Record<string, unknown>;
  const number = (n: unknown, min: number, max: number): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
  const { w, h, controls, texts, overflow } = data;
  if (!number(w, 1, 100000) || !number(h, 1, 100000) ||
      !number(controls, 0, 56) || !number(texts, 0, 56)) return;
  const parts = [`Fit sample ${w}×${h} CSS px: ${controls} control${controls === 1 ? "" : "s"}, ${texts} text block${texts === 1 ? "" : "s"}`];
  if (number(overflow, 3, 100000000)) parts.push(`document +${overflow}px wide`);
  for (const [key,label] of cues) {
    const sample = data[key];
    if (!Array.isArray(sample) || !number(sample[0],1,56)) continue;
    const xy = number(sample[1],-100000,100000) && number(sample[2],-100000,100000)
      ? ` @${sample[1]},${sample[2]}` : "";
    parts.push(`${label} ${sample[0]}${xy}`);
  }
  return parts.join("; ") + (parts.length > 1 ? ". Advisory; @x,y marks first example." : ".");
}

/** Best effort. An unavailable or busy renderer must not invalidate a shot. */
export async function probeViewFit(contents: {
  executeJavaScriptInIsolatedWorld(world: number, source: { code: string }[], userGesture?: boolean): Promise<unknown>;
}): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      contents.executeJavaScriptInIsolatedWorld(1214, [{ code: VIEW_FIT_SCRIPT }], false),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 150); }),
    ]);
    return compactViewFit(raw);
  } catch { return; }
  finally { if (timer) clearTimeout(timer); }
}

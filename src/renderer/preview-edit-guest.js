// Trusted shell evaluates only this fixed function and a serialized command in the
// guest. Everything returned is page-derived data and must be displayed as text.
(() => {
  "use strict";
  function previewEdit(command) {
    "use strict";
    const slot = Symbol.for("clasp.preview.edit.guest.v1");
    if (typeof window[slot] === "function") return window[slot](command);
    const empty = { selected: [], changes: [], picking: false, multi: false, revision: 0, dragRevision:0, dragging:false };
    if (command?.type !== "start" || !document.body) return empty;

    // Property names, functions and syntax are all limited independently. A patch
    // cannot supply CSS declarations, URLs, variables, markup or event handlers.
    const keys = new Set((
      "width height min-width min-height max-width max-height margin padding gap row-gap column-gap " +
      "border border-radius border-width border-style border-color box-shadow box-sizing " +
      "font-size font-weight font-style line-height letter-spacing word-spacing text-align text-transform " +
      "color background-color opacity display flex-direction flex-wrap flex-grow flex-shrink flex-basis " +
      "align-items align-self align-content justify-content justify-items justify-self order " +
      "grid-template-columns grid-template-rows object-fit object-position overflow overflow-x overflow-y " +
      "position top bottom left right z-index transform translate text-decoration white-space"
    ).split(" "));
    for (const side of ["top", "bottom", "left", "right"]) {
      for (const prop of ["margin", "padding", "border"]) keys.add(prop + "-" + side);
      for (const suffix of ["width", "style", "color"]) keys.add("border-" + side + "-" + suffix);
    }
    const units = new Set(["opacity", "font-weight", "order", "flex-grow", "flex-shrink", "z-index"]);
    const funcs = new Set(("rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix calc clamp min max " +
      "minmax repeat translate translatex translatey rotate scale scalex scaley").split(" "));
    const valid = (test, reason) => { if (!test) throw new Error(reason); };
    function checkedPatch(input) {
      valid(input && typeof input === "object" && !Array.isArray(input), "Invalid patch.");
      const out = {};
      for (const [key, raw] of Object.entries(input)) {
        valid(key === "text" || keys.has(key), "Unsupported property.");
        if (raw === null) { out[key] = null; continue; }
        if (key === "text") {
          valid(typeof raw === "string" && raw.length <= 2048, "Text must be at most 2048 characters.");
          out.text = raw;
          continue;
        }
        valid(typeof raw === "string" || Number.isFinite(raw), "Invalid CSS value.");
        let value = String(raw).trim();
        if (!value) { out[key] = null; continue; }
        valid(value.length <= 256 && /^[\w.,%# +/()-]+$/.test(value) && !value.includes("/*"), "Unsafe CSS value.");
        for (const match of value.matchAll(/([\w-]+)\s*\(/g)) {
          valid(funcs.has(match[1].toLowerCase()), "Unsupported CSS function.");
        }
        if (!units.has(key) && /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(value)) value += "px";
        valid(CSS.supports(key, value), "Invalid value for " + key + ".");
        out[key] = value;
      }
      return out;
    }

    let serial = 0, revision = 0, picking = true, multi = false, hover = null, frame = 0, stopped = false;
    // Match the trusted host's history size. Do not silently drop part of an
    // edit when the host serializes it for undo or source handoff.
    const maxItems = 40;
    let selectionWarning = "";
    const records = new Map(), selected = new Set(), edited = new Set(), identities = new WeakMap();
    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;display:block!important;" +
      "pointer-events:none!important;z-index:2147483647!important;contain:strict!important;overflow:hidden!important";
    const overlay = host.attachShadow({ mode: "closed" });
    const drawable = node => node instanceof Element && node !== host && node.style &&
      document.body.contains(node) && !node.closest("script,style,link,meta,template,noscript");
    const textSafe = node => node instanceof HTMLElement && !node.isContentEditable &&
      !node.closest("input,textarea,select,option,output,[contenteditable],[data-private],[data-sensitive],[data-secret]") &&
      /^(a|button|label|span|div|p|h[1-6]|li|strong|em|i|b|u|s|small|mark|figcaption|caption|td|th|summary|dt|dd|blockquote|address|cite|time|sup|sub)$/.test(node.localName) &&
      (node.childNodes.length === 0 || (node.childNodes.length === 1 && node.firstChild.nodeType === 3 &&
        node.firstChild.length <= 2048));
    // No classes, text, form data, URLs or attribute values are needed for a
    // structural path. Prefer a simple unique anchor over fragile sibling indexes.
    function selectorFor(node) {
      const path = [];
      while (node && node !== document.documentElement && path.length < 48) {
        const id = node.id;
        if (/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(id) && !/token|secret|password|nonce|session|\d{6}/i.test(id) &&
            document.querySelectorAll("#" + id).length === 1) {
          path.unshift("#" + id);
          break;
        }
        const tag = node.localName;
        if (node === document.body) { path.unshift("body"); break; }
        let nth = 1;
        for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
          if (sib.localName === tag) nth++;
        }
        path.unshift(tag + ":nth-of-type(" + nth + ")");
        node = node.parentElement;
      }
      return path.join(" > ");
    }
    function resolve(selector, tag) {
      if (typeof selector !== "string" || selector.length > 2000 ||
          !/^[#.a-zA-Z0-9_ >:()-]+$/.test(selector)) return null;
      try {
        const node = document.querySelector(selector);
        return drawable(node) && (!tag || node.localName === tag) ? node : null;
      } catch { return null; }
    }
    function identify(node, id) {
      const known = identities.get(node);
      if (known && records.get(known)?.node === node) return records.get(known);
      if (!id) { do { id = "e" + (++serial); } while (records.has(id)); }
      valid(!records.has(id), "Selection identity conflict.");
      const item = { id, node, tag:node.localName, selector:selectorFor(node), patch:{}, before:{}, beforePriority:{} };
      records.set(id, item);
      identities.set(node, id);
      return item;
    }

    // Snapshot expanded declarations, including longhands affected by shorthand
    // edits. Reset restores the exact original attribute when possible. If the
    // app has since changed the style, roll back only our surviving overrides.
    function declarations(style) {
      const map = new Map();
      for (const key of style) map.set(key, [style.getPropertyValue(key), style.getPropertyPriority(key)]);
      return map;
    }
    const equal = (a,b) => a?.[0] === b?.[0] && a?.[1] === b?.[1];
    function undo(item) {
      const { node, snapshot } = item;
      if (!snapshot) return;
      if (snapshot.css) {
        const current = node.getAttribute("style");
        if (current === snapshot.written) {
          if (snapshot.original === null) node.removeAttribute("style");
          else node.setAttribute("style", snapshot.original);
        } else {
          const now = declarations(node.style);
          for (const [key, original, written] of snapshot.delta) {
            if (!equal(now.get(key), written)) continue;
            if (original) node.style.setProperty(key, original[0], original[1]);
            else node.style.removeProperty(key);
          }
        }
      }
      if (snapshot.text !== undefined && textSafe(node) && node.textContent === snapshot.writtenText) {
        node.textContent = snapshot.text;
      }
      item.snapshot = null;
    }
    function apply(item, patch) {
      undo(item);
      item.patch = patch;
      if (Object.keys(patch).length) edited.add(item.id);
      else edited.delete(item.id);
      item.before = {};
      item.beforePriority = {};
      const { node } = item;
      const properties = Object.keys(patch).filter(key => key !== "text");
      const snapshot = item.snapshot = {};
      if (properties.length) {
        const style = node.style, computed = getComputedStyle(node);
        snapshot.css = true;
        snapshot.original = node.getAttribute("style");
        const old = declarations(style);
        for (const key of properties) {
          item.before[key] = computed.getPropertyValue(key).slice(0,512);
          item.beforePriority[key] = style.getPropertyPriority(key);
        }
        for (const key of properties) style.setProperty(key, patch[key], "important");
        snapshot.written = node.getAttribute("style");
        const now = declarations(style);
        snapshot.delta = [];
        for (const key of new Set([...old.keys(), ...now.keys()])) {
          if (!equal(old.get(key), now.get(key))) snapshot.delta.push([key, old.get(key), now.get(key)]);
        }
      }
      if (patch.text !== undefined && textSafe(node)) {
        item.before.text = snapshot.text = node.textContent;
        node.textContent = snapshot.writtenText = patch.text;
      }
    }
    const changed = item => Object.keys(item.patch).length > 0;
    function reconcile() {
      if (!host.isConnected) document.documentElement.append(host);
      for (const [id,item] of records) {
        if (drag?.item === item) {
          if (drawable(item.node)) continue;
          finishDrag(false);
        }
        if (!changed(item) && !selected.has(id)) {
          if (records.size > 128 || !drawable(item.node)) records.delete(id);
          continue;
        }
        if (drawable(item.node)) {
          // A framework may retain the node but overwrite a patched property.
          // Take the new value as the baseline, leaving unrelated writes alone.
          const { node, snapshot } = item;
          if (snapshot && changed(item)) {
            const textLost = item.patch.text !== undefined && textSafe(node) &&
              (snapshot.writtenText === undefined || node.textContent !== snapshot.writtenText);
            const styleLost = snapshot.css && node.getAttribute("style") !== snapshot.written &&
              snapshot.delta.some(([key, , written]) => written &&
                (node.style.getPropertyValue(key) !== written[0] || node.style.getPropertyPriority(key) !== written[1]));
            if (textLost || styleLost) { apply(item, item.patch); revision++; }
          }
          continue;
        }
        const next = resolve(item.selector, item.tag);
        if (!next || records.get(identities.get(next))?.node === next) continue;
        undo(item);
        item.node = next;
        identities.set(next, id);
        if (changed(item)) apply(item, item.patch);
        revision++;
      }
      if (hover && !drawable(hover)) hover = null;
    }
    function describe(item) {
      const { id, selector, tag, node } = item;
      const available = !!drawable(node);
      const box = available ? node.getBoundingClientRect() : {x:0,y:0,width:0,height:0};
      const rect = { x:Math.round(box.x), y:Math.round(box.y), width:Math.round(box.width), height:Math.round(box.height) };
      const styles = {}, editableText = available && textSafe(node);
      if (available) {
        const computed = getComputedStyle(node);
        for (const key of keys) styles[key] = computed.getPropertyValue(key).slice(0,512);
      }
      return { id, selector, tag, rect, styles, editableText, text:editableText ? node.textContent : "", available };
    }
    function state(error) {
      const changes = [];
      for (const item of records.values()) {
        if (!changed(item)) continue;
        const {id, selector, tag, patch, before, beforePriority} = item;
        changes.push({id, selector, tag, patch:{...patch}, before:{...before}, beforePriority:{...beforePriority},
          available:!!drawable(item.node) && (patch.text === undefined || textSafe(item.node))});
      }
      return { selected:[...selected].map(id => describe(records.get(id))), changes, picking, multi, revision,
        dragging:!!drag, dragRevision,
        ...(error ? { error } : {}) };
    }

    // The overlay lives outside the application subtree, never annotates real
    // nodes and needs no inline script, page stylesheet or event bridge.
    let dirty = true;
    const marks = document.createElement("div");
    overlay.append(marks);
    let drag = null, dragRevision = 0;
    function grip(move) {
      const handle = document.createElement("div");
      handle.title = move ? "Move selection" : "Resize selection";
      handle.textContent = move ? "✥" : "↘";
      handle.style.cssText = "position:absolute;display:none;place-items:center;pointer-events:auto;" +
        "user-select:none;touch-action:none;font:900 15px/1 sans-serif;color:#111;background:#bcff00;" +
        "border:1px solid #111;box-shadow:1px 1px 0 #111;transform:translate(-50%,-50%);height:18px;" +
        (move ? "width:30px;cursor:move" : "width:18px;cursor:nwse-resize");
      overlay.append(handle);
      return handle;
    }
    const mover = grip(true), resizer = grip(false);
    function positionGrip(handle, x, y, show) {
      handle.style.display = show ? "grid" : "none";
      if (!show) return;
      handle.style.left = Math.max(12, Math.min(innerWidth - 12, x)) + "px";
      handle.style.top = Math.max(12, Math.min(innerHeight - 12, y)) + "px";
    }
    function beginDrag(e, handle) {
      if (!e.isTrusted || !e.isPrimary || e.button !== 0 || drag || !picking || selected.size !== 1) return;
      const item = records.get([...selected][0]);
      if (!item || !drawable(item.node)) return;
      if (!edited.has(item.id) && edited.size >= maxItems) {
        selectionWarning = "Apply or reset earlier edits before dragging another element.";
        revision++;
        return;
      }
      const node = item.node, rect = node.getBoundingClientRect(), style = getComputedStyle(node);
      const offsets = style.translate.split(/\s+/);
      const px = (value, size) => (parseFloat(value) || 0) * (value?.endsWith("%") ? size / 100 : 1);
      try { handle.setPointerCapture(e.pointerId); } catch { return; }
      hover = null;
      drag = { handle, item, pointer:e.pointerId, x:e.clientX, y:e.clientY,
        tx:px(offsets[0], rect.width), ty:px(offsets[1], rect.height),
        width:parseFloat(style.width) || rect.width, height:parseFloat(style.height) || rect.height,
        inline:style.display === "inline", original:node.getAttribute("style"), prior:declarations(node.style) };
    }
    function moveDrag(e) {
      const d = drag, dx = e.clientX-d.x, dy = e.clientY-d.y;
      if (!d.pending && !d.patch && Math.hypot(dx,dy) < 2) return;
      const px = v => Math.round(v*10)/10 + "px";
      d.pending = d.handle === mover ?
        { translate:px(d.tx + dx) + " " + px(d.ty + dy) } :
        { ...(d.inline ? { display:"inline-block" } : {}),
          width:px(Math.max(1,d.width + dx)), height:px(Math.max(1,d.height + dy)) };
      schedule();
    }
    // A drag previews only a few inline longhands. Commit through apply() once
    // on release so its baseline and the host's undo stack stay per gesture.
    function drawDrag() {
      if (!drag?.pending) return;
      const d = drag, node = d.item.node;
      d.patch = d.pending;
      d.pending = null;
      for (const [key,value] of Object.entries(d.patch)) node.style.setProperty(key,value,"important");
      d.written = node.getAttribute("style");
    }
    function finishDrag(commit) {
      if (!drag) return;
      if (commit) drawDrag();
      const d = drag, item = d.item, node = item.node;
      drag = null;
      try { d.handle.releasePointerCapture(d.pointer); } catch { /* capture already released */ }
      if (d.patch) {
        if (node.getAttribute("style") === d.written) {
          if (d.original === null) node.removeAttribute("style");
          else node.setAttribute("style", d.original);
        } else {
          for (const [key,value] of Object.entries(d.patch)) {
            if (node.style.getPropertyValue(key) !== value || node.style.getPropertyPriority(key) !== "important") continue;
            const prev = d.prior.get(key);
            if (prev) node.style.setProperty(key,prev[0],prev[1]);
            else node.style.removeProperty(key);
          }
        }
        if (commit && drawable(node)) {
          apply(item,{ ...item.patch,...d.patch });
          revision++;
          dragRevision++;
        }
      }
      schedule();
    }
    function paint() {
      if (stopped) return;
      frame = 0;
      if (dirty) { dirty = false; reconcile(); }
      drawDrag();
      const nodes = picking ? [...selected].map(id => records.get(id)?.node).filter(drawable) : [];
      if (picking && hover && !nodes.includes(hover) && drawable(hover)) nodes.push(hover);
      const boxes = nodes.map(node => node.getBoundingClientRect());
      const box = boxes[0];
      const show = picking && selected.size === 1 && box && selected.has(identities.get(nodes[0])) &&
        box.width && box.height && box.bottom > 0 && box.right > 0 && box.left < innerWidth && box.top < innerHeight;
      positionGrip(mover, box && box.left+box.width/2, box?.top, show);
      positionGrip(resizer, box?.right, box?.bottom, show);
      while (marks.childElementCount > boxes.length) marks.lastElementChild.remove();
      for (let i=0; i<boxes.length; i++) {
        const rect = boxes[i];
        let mark = marks.children[i];
        if (!mark) { mark = document.createElement("div"); marks.append(mark); }
        const active = selected.has(identities.get(nodes[i]));
        const css = "position:absolute;pointer-events:none;box-sizing:border-box;left:0;top:0;" +
          "transform:translate(" + rect.x + "px," + rect.y + "px);width:" + rect.width + "px;height:" + rect.height + "px;" +
          (active ? "border:2px solid #bcff00;box-shadow:0 0 0 1px #171815,inset 0 0 0 1px #171815" :
            "border:2px dashed #7143ff;box-shadow:0 0 0 1px #fff;background:#7744ff13");
        if (mark._last !== css) { mark._last = css; mark.style.cssText = css; }
      }
      // Track animated transforms as well as ordinary document scrolling.
      if (nodes.length) schedule();
    }
    function schedule() {
      if (!frame && !stopped) frame = requestAnimationFrame(paint);
    }
    const observer = new MutationObserver(() => {
      if (selected.size || edited.size || !host.isConnected) { dirty = true; schedule(); }
    });
    observer.observe(document.documentElement, { subtree:true, childList:true, attributes:true,
      attributeFilter:["style","class","id"], characterData:true });
    const abort = new AbortController();
    function on(type, fn) {
      window.addEventListener(type, fn, { capture:true, passive:false, signal:abort.signal });
    }
    function choose(node, toggle) {
      const item = identify(node);
      selectionWarning = "";
      if (!toggle) selected.clear();
      if (selected.has(item.id)) selected.delete(item.id);
      else if (selected.size < maxItems) selected.add(item.id);
      else selectionWarning = "Select at most 40 elements at once.";
      hover = null;
      revision++;
      schedule();
    }
    for (const type of ["pointerdown","pointermove","pointerup","pointercancel","lostpointercapture","click"]) {
      on(type, e => {
        const live = drag && e.pointerId === drag.pointer;
        if (!live && e.target !== host) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.isTrusted) return;
        if (type === "pointerdown") {
          const handle = overlay.elementFromPoint(e.clientX,e.clientY);
          if (handle === mover || handle === resizer) beginDrag(e,handle);
        } else if (live && type === "pointermove") moveDrag(e);
        else if (live && type === "pointerup") { moveDrag(e); finishDrag(true); }
        else if (live) finishDrag(false);
      });
    }
    on("blur", e => { if (e.target === window) finishDrag(false); });
    on("pointermove", e => {
      if (!picking) return;
      const next = drawable(e.target) ? e.target : null;
      if (next !== hover) { hover = next; schedule(); }
    });
    on("pointerout", e => {
      if (!e.relatedTarget) { hover = null; schedule(); }
    });
    for (const type of ["pointerdown","mousedown","pointerup","mouseup","dblclick","click"]) {
      on(type, e => {
        if (!picking || e.button !== 0 || !drawable(e.target)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type === "click") choose(e.target, e.shiftKey || multi);
      });
    }
    on("keydown", e => {
      if (e.key !== "Escape" || !picking || (!selected.size && !hover)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (drag) { finishDrag(false); return; }
      selected.clear();
      hover = null;
      revision++;
      schedule();
    });

    function reset() {
      edited.clear();
      for (const item of records.values()) {
        undo(item);
        item.patch = {};
        item.before = {};
        item.beforePriority = {};
      }
    }
    function restore(changes) {
      valid(Array.isArray(changes) && changes.length <= maxItems, "Invalid change list.");
      const seen = new Set();
      // Validate the entire replay first. A missing target must not silently
      // erase the working edits or apply half of an undo operation.
      const plan = changes.map(change => {
        valid(change && typeof change.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(change.id), "Invalid target ID.");
        const patch = checkedPatch(change.patch);
        const known = records.get(change.id);
        const node = known && known.selector === change.selector && drawable(known.node)
          ? known.node : resolve(change.selector, change.tag);
        valid(node && !seen.has(node) && (!known || known.node === node), "A target is missing or ambiguous.");
        valid(patch.text == null || textSafe(node), "Text requires a plain text element.");
        seen.add(node);
        for (const key of Object.keys(patch)) if (patch[key] === null) delete patch[key];
        return [identify(node, change.id), patch];
      });
      reset();
      for (const [item,patch] of plan) apply(item, patch);
    }
    function run(cmd) {
      if (stopped) return empty;
      try {
        if (drag && cmd.type !== "state") finishDrag(false);
        reconcile();
        const ids = Array.isArray(cmd.ids) ? [...new Set(cmd.ids)] : [...selected];
        switch (cmd.type) {
          case "start":
          case "selectMode":
            picking = typeof cmd.picking === "boolean" ? cmd.picking : cmd.type === "start" || picking;
            if (typeof cmd.multi === "boolean") multi = cmd.multi;
            hover = null;
            break;
          case "state": {
            const warning = selectionWarning;
            selectionWarning = "";
            return state(warning);
          }
          case "clear": selected.clear(); hover = null; break;
          case "remove": for (const id of ids) selected.delete(id); break;
          case "parent": {
            const parents = new Set();
            for (const id of ids) {
              const node = records.get(id)?.node;
              if (drawable(node)) parents.add(drawable(node.parentElement) ? node.parentElement : node);
            }
            selected.clear();
            for (const node of parents) selected.add(identify(node).id);
            hover = null;
            break;
          }
          case "patch": {
            const patch = checkedPatch(cmd.patch);
            valid(ids.length > 0 && ids.length <= maxItems, "Select 1–40 elements first.");
            valid(new Set([...edited, ...ids]).size <= maxItems, "Apply or reset earlier edits before editing more than 40 elements.");
            const items = ids.map(id => records.get(id));
            valid(items.every(item => item && drawable(item.node)), "One of the selected elements is missing.");
            valid(patch.text == null || items.every(item => textSafe(item.node)), "Text requires a plain text element.");
            for (const item of items) {
              const merged = {...item.patch};
              for (const [key,value] of Object.entries(patch)) {
                delete merged[key];
                if (value !== null) merged[key] = value;
              }
              apply(item, merged);
            }
            break;
          }
          case "restore": restore(cmd.changes); break;
          case "reset": reset(); break;
          case "stop":
            stopped = true;
            abort.abort();
            observer.disconnect();
            if (frame) cancelAnimationFrame(frame);
            host.remove();
            reset();
            records.clear();
            selected.clear();
            hover = null;
            picking = multi = false;
            delete window[slot];
            break;
          default: return state("Unknown edit command.");
        }
        revision++;
        schedule();
        return state();
      } catch (error) {
        return state(String(error?.message || "Could not apply edit.").slice(0,160));
      }
    }
    Object.defineProperty(run, "revision", { get:() => revision });
    Object.defineProperty(run, "dragging", { get:() => !!drag });
    Object.defineProperty(run, "dragRevision", { get:() => dragRevision });
    Object.defineProperty(window, slot, { value:run, configurable:true });
    return run(command);
  }
  window.ClaspEditGuestSource = "(" + previewEdit.toString() + ")";
})();

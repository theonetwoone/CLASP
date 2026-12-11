// Shared browser action runner.
//
// One implementation for both entry points: the artifact inspector (capture-html)
// and the URL browser (browse-page). It used to exist only inside capture-html, so
// a remote page could be read but never driven — `type`/`press`/`select`/`waitFor`
// were unreachable for anything but local HTML.
//
// Every verb reports what it did: real pointer input where one can land, a
// declared DOM fallback otherwise, and a refusal (never a silent skip) when the
// action cannot run.

import { BrowserWindow } from "electron";
import { CaptureAction, CaptureActionEvidence } from "../core/tools/registry";
import { actionIssue, normalizeActionType } from "../core/browser/action-contract";

async function waitForScrollSettle(win: BrowserWindow, maxMs = 1500): Promise<void> {
  try {
    await win.webContents.executeJavaScript(
      `new Promise((resolve) => {
        let last = window.scrollY;
        let stable = 0;
        const start = Date.now();
        const tick = () => {
          const y = window.scrollY;
          if (y === last) stable += 1; else { stable = 0; last = y; }
          if (stable >= 2 || Date.now() - start > ${maxMs}) return resolve(true);
          setTimeout(tick, 120);
        };
        tick();
      })`,
      true,
    );
  } catch {
    /* best-effort */
  }
}

/** Known verbs only, from the shared contract. An unknown verb is refused here
 *  too — coercing it to a click runs a different action than the model asked for
 *  and hides the mistake. The tool schema and parser refuse it first; this is
 *  the last line, for host-generated actions. */
function actionKind(raw: CaptureAction["type"] | string | undefined): CaptureAction["type"] | undefined {
  return normalizeActionType(raw);
}

/**
 * Wait until a condition holds instead of sleeping a fixed time.
 *
 * `settleMs` is a guess: too short is flaky, too long is slow, and it never adapts
 * to what the page is actually doing. A `waitFor` action lets the model state the
 * condition, and the host resolve it as soon as it is true.
 */
async function waitForCondition(
  win: BrowserWindow,
  opts: { selector?: string; untilText?: string; timeoutMs?: number },
): Promise<{ ok: boolean; elapsedMs: number; detail: string }> {
  const started = Date.now();
  const timeout = Math.max(0, Math.min(60_000, Number(opts.timeoutMs) || 5000));
  const selector = String(opts.selector || "").trim();
  const untilText = String(opts.untilText || "").trim().toLowerCase();
  for (;;) {
    let hit = false;
    let detail = "";
    try {
      hit = await win.webContents.executeJavaScript(
        `(() => {
          const selector = ${JSON.stringify(selector)};
          const untilText = ${JSON.stringify(untilText)};
          if (selector && !document.querySelector(selector)) return false;
          if (untilText) {
            const body = (document.body ? document.body.innerText : "") || "";
            if (!body.toLowerCase().includes(untilText)) return false;
          }
          return true;
        })()`,
      ) as boolean;
      detail = selector ? `selector ${selector}` : `text ${JSON.stringify(untilText)}`;
    } catch (error) {
      detail = `evaluate failed: ${error instanceof Error ? error.message : String(error)}`;
      hit = false;
    }
    const elapsedMs = Date.now() - started;
    if (hit || elapsedMs >= timeout) return { ok: hit, elapsedMs, detail };
    await waitMs(Math.min(120, Math.max(0, timeout - elapsedMs)));
  }
}

async function readElementState(
  win: BrowserWindow,
  sel: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    return await win.webContents.executeJavaScript(
      `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return { exists: false, inViewport: false, url: location.href };
        const r = el.getBoundingClientRect();
        const cs = window.getComputedStyle(el);
        const collapsed =
          r.width <= 0 ||
          r.height <= 0 ||
          cs.display === "none" ||
          cs.visibility === "hidden";
        return {
          exists: true,
          ariaExpanded: el.getAttribute("aria-expanded"),
          ariaSelected: el.getAttribute("aria-selected"),
          hidden: el.hidden === true,
          checked: typeof el.checked === "boolean" ? el.checked : undefined,
          inViewport: !collapsed && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
          collapsedAfterActivate: collapsed,
          url: location.href,
        };
      })()`,
    ) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Off-screen but targetable: CSS :hover needs a real pointer, not a hidden window.
 *
 * The window is a utility surface. It must not become findable in the taskbar or Alt-Tab while it is
 * briefly shown — `skipTaskbar` is re-asserted here so a window created before this option existed
 * (or reused from an earlier session) cannot leak into the user's window list.
 */
async function preparePointerSurface(win: BrowserWindow): Promise<void> {
  try {
    win.setSkipTaskbar(true);
    win.setOpacity(0);
    win.showInactive();
  } catch {
    /* capture still proceeds */
  }
}

/** Locate an element's centre and make it reachable by a real pointer. */
async function pointAt(win: BrowserWindow, sel: string): Promise<{
  ok: boolean;
  x?: number;
  y?: number;
  before?: Record<string, unknown>;
}> {
  const loc = await win.webContents.executeJavaScript(
    `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return { ok: false };
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      const r = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      return {
        ok: r.width > 0 && r.height > 0,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        before: {
          exists: true,
          width: r.width,
          height: r.height,
          hidden: el.hidden === true,
          inViewport: r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden" && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
        },
      };
    })()`,
  ) as { ok?: boolean; x?: number; y?: number; before?: Record<string, unknown> };
  if (!loc?.ok) return { ok: false, before: loc?.before };
  const x = Math.max(1, Math.round(Number(loc.x) || 0));
  const y = Math.max(1, Math.round(Number(loc.y) || 0));
  await preparePointerSurface(win);
  return { ok: true, x, y, before: loc.before };
}

/**
 * Send one real mouse event at a point.
 *
 * Electron's input channel is tried first, then CDP. Returns whether any channel
 * accepted the event, so a caller can tell a real interaction from a fallback.
 */
/**
 * DELIVER ONE INPUT EVENT, ON ONE CHANNEL.
 *
 * Electron's input channel is tried first; CDP is the FALLBACK, and it runs only when the first channel
 * actually failed.
 *
 * MEASURED (audit finding, 2026-10-03 — source-confirmed, not reproduced live): the CDP branch used to
 * fire UNCONDITIONALLY after `sendInputEvent` succeeded, so every click, hover and mouse-move was
 * delivered TWICE. That is a real double-click on any element with a click handler, and `press Enter`
 * compounds it (it also calls `requestSubmit`). The window was moved between the two dispatches in the
 * old shape, so a handler could see two clicks at different coordinates.
 *
 * `sendInputEvent` signals a failed dispatch by THROWING (Electron requires the window to be alive and
 * the web contents to be attached); it returns nothing, so "did not throw" is the only honest success
 * signal available on this channel. A throw means the event never reached the page and the CDP fallback
 * is then genuinely needed — which is the case this function exists for.
 */
async function dispatchPointer(
  win: BrowserWindow,
  type: "mouseMove" | "mouseDown" | "mouseUp",
  x: number,
  y: number,
): Promise<boolean> {
  let delivered = false;
  try {
    win.webContents.sendInputEvent({
      type,
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    delivered = true;
  } catch {
    delivered = false;
  }
  // Only when the native channel threw. See the measured duplicate-delivery note above.
  if (!delivered) {
    try {
      const dbg = win.webContents.debugger;
      if (!dbg.isAttached()) dbg.attach("1.3");
      await dbg.sendCommand("Input.dispatchMouseEvent", {
        type: type === "mouseMove" ? "mouseMoved" : type === "mouseDown" ? "mousePressed" : "mouseReleased",
        x,
        y,
        button: "left",
        clickCount: 1,
        pointerType: "mouse",
      });
      delivered = true;
    } catch {
      /* both channels refused; the caller reports an undelivered interaction */
    }
  }
  return delivered;
}

async function hoverSelector(win: BrowserWindow, sel: string): Promise<{
  ok: boolean;
  before?: Record<string, unknown>;
  x?: number;
  y?: number;
}> {
  const spot = await pointAt(win, sel);
  if (!spot.ok || spot.x === undefined || spot.y === undefined) {
    return { ok: false, before: spot.before };
  }
  await dispatchPointer(win, "mouseMove", spot.x, spot.y);
  await waitMs(40);
  return { ok: true, before: spot.before, x: spot.x, y: spot.y };
}

/**
 * Click with a real pointer wherever one can land.
 *
 * `element.click()` fires a synthetic DOM click: no pointerdown/mousedown/mouseup,
 * no `:active`, no default browser behaviour (following a link, submitting a
 * form, focusing an input). Pages that gate on real pointer events therefore
 * looked unresponsive and the failure was attributed to the page. A real press
 * and release at the element's centre is what a user does; the DOM click stays
 * only as a declared fallback when no pointer can land.
 */
async function clickSelector(win: BrowserWindow, sel: string): Promise<{
  ok: boolean;
  before?: Record<string, unknown>;
  pointer: "real" | "dom-fallback" | "unavailable";
}> {
  const spot = await pointAt(win, sel);
  if (!spot.ok || spot.x === undefined || spot.y === undefined) {
    return { ok: false, before: spot.before, pointer: "unavailable" };
  }
  await dispatchPointer(win, "mouseMove", spot.x, spot.y);
  const down = await dispatchPointer(win, "mouseDown", spot.x, spot.y);
  await waitMs(20);
  const up = await dispatchPointer(win, "mouseUp", spot.x, spot.y);
  if (down && up) return { ok: true, before: spot.before, pointer: "real" };
  const dom = (await win.webContents
    .executeJavaScript(
      `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return false;
        if (typeof el.click === "function") el.click();
        else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
        return true;
      })()`,
    )
    .catch(() => false)) as boolean;
  return { ok: dom === true, before: spot.before, pointer: "dom-fallback" };
}

async function waitForHrefChange(
  win: BrowserWindow,
  previousHref: string,
  maxMs = 900,
): Promise<string> {
  const start = Date.now();
  let href = previousHref;
  while (Date.now() - start < maxMs) {
    try {
      href = String(await win.webContents.executeJavaScript("location.href") || previousHref);
      if (href && href !== previousHref) return href;
    } catch {
      return previousHref;
    }
    await waitMs(80);
  }
  return href;
}

export async function runActions(
  win: BrowserWindow,
  actions: CaptureAction[],
): Promise<CaptureActionEvidence[]> {
  const trace: CaptureActionEvidence[] = [];
  for (const action of actions) {
    const sel = String(action.selector || "").trim();
    const type = actionKind(action.type);
    if (!type) {
      // Refused, not coerced: report it so the model can fix the call.
      trace.push({
        type: "click",
        selector: sel,
        ok: false,
        state: {
          refused: `unknown action type ${JSON.stringify(String(action.type))}; nothing was run`,
          outcome: "refused",
          actionSubmitted: false,
        },
      });
      continue;
    }
    // `press` may be page-level and `waitFor` may key on text, so a selector is
    // required only for the verbs that address an element. A skipped action is
    // still reported — silently dropping it hides the mistake.
    const issue = actionIssue(type, {
      selector: sel,
      text: action.text,
      key: action.key,
      value: action.value,
      untilText: action.untilText,
    });
    if (issue) {
      trace.push({
        type,
        selector: sel,
        ok: false,
        state: {
          refused: `${issue}; nothing was run`,
          outcome: "refused",
          actionSubmitted: false,
        },
      });
      continue;
    }
    try {
      let raw: { ok?: boolean; before?: Record<string, unknown>; pointer?: string } = { ok: false };
      const hrefBefore = String(
        await win.webContents.executeJavaScript("location.href").catch(() => ""),
      );
      let waitNote: Record<string, unknown> | undefined;
      if (type === "hover") {
        raw = await hoverSelector(win, sel);
      } else if (type === "click") {
        raw = await clickSelector(win, sel);
      } else if (type === "waitFor") {
        const waited = await waitForCondition(win, {
          selector: sel,
          untilText: action.untilText,
          timeoutMs: action.timeoutMs,
        });
        raw = { ok: waited.ok };
        waitNote = { waitedFor: waited.detail, elapsedMs: waited.elapsedMs };
      } else if (type === "type" || type === "select") {
        // Set the value the way a user would: focus, assign, then fire input and
        // change so frameworks updating on either event see it.
        raw = await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(sel)});
            if (!el) return { ok: false };
            el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            if (typeof el.focus === "function") el.focus();
            const value = ${JSON.stringify(type === "type" ? String(action.text ?? "") : String(action.value ?? ""))};
            if (el.isContentEditable) el.textContent = value;
            else el.value = value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true };
          })()`,
        ) as { ok?: boolean };
      } else if (type === "press") {
        // Send the key to the focused element (or the page when none is named).
        // Enter additionally submits the nearest form when the page did not react,
        // because a bare synthetic keydown does not trigger native submission.
        raw = await win.webContents.executeJavaScript(
          `(() => {
            const el = ${sel ? `document.querySelector(${JSON.stringify(sel)})` : "document.activeElement"};
            if (!el) return { ok: false };
            if (typeof el.focus === "function") el.focus();
            const key = ${JSON.stringify(String(action.key ?? ""))};
            for (const kind of ["keydown", "keypress", "keyup"]) {
              el.dispatchEvent(new KeyboardEvent(kind, { key, bubbles: true, cancelable: true }));
            }
            const form = el.form || (el.closest ? el.closest("form") : null);
            if (key === "Enter" && form && typeof form.requestSubmit === "function") form.requestSubmit();
            return { ok: true };
          })()`,
        ) as { ok?: boolean };
      } else {
        raw = await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(sel)});
            if (!el) return { ok: false };
            const box = (node) => {
              const r = node.getBoundingClientRect();
              const cs = window.getComputedStyle(node);
              return {
                exists: true,
                width: r.width,
                height: r.height,
                hidden: node.hidden === true,
                inViewport: r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden" && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
              };
            };
            const before = box(el);
            el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            return { ok: true, before };
          })()`,
        ) as { ok?: boolean; before?: Record<string, unknown> };
      }
      const ok = !!raw?.ok;
      if (type === "scroll") await waitForScrollSettle(win);
      else if (type === "hover") await waitMs(450);
      else if (type === "waitFor") {
        /* the wait itself was the action */
      } else if (type === "type" || type === "select") await waitMs(150);
      else if (type === "press") {
        await waitForHrefChange(win, hrefBefore);
        await waitMs(200);
      } else {
        await waitForHrefChange(win, hrefBefore);
        await waitMs(200);
      }
      const state = ok && sel ? await readElementState(win, sel) : undefined;
      trace.push({
        type,
        selector: sel,
        ok,
        state: {
          ...state,
          before: raw?.before || null,
          after: state || null,
          actionSubmitted: ok,
          ...(raw?.pointer ? { pointer: raw.pointer } : {}),
          ...(waitNote || {}),
          ...(type === "type" ? { enteredChars: String(action.text ?? "").length } : {}),
          ...(type === "press" ? { key: String(action.key ?? "") } : {}),
          ...(type === "select" ? { choseValue: String(action.value ?? "") } : {}),
          outcome: "unassessed",
        },
      });
    } catch (error) {
      trace.push({ type, selector: sel, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return trace;
}

export async function waitMs(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}


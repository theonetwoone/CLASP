/* CLASP renderer — Live sandbox inspect tags: where they land, and how they are written.
 *
 * Live inspect (the Live window's Inspect toggle) sends one short element tag per click to the main
 * window. Until now that tag always went to the compose box, so tagging an element while steering a
 * run wrote into the NEXT task instead of the course correction being typed. The steer note is armed
 * by focusing it (its focus highlight stays on while the user is over in the Live window), and while
 * it is armed the tag goes there.
 *
 * This module is deliberately DOM-light and side-effect free: `apply` reads the document, writes the
 * field, and returns a receipt describing what it did, so the caller owns focus, toasts and flashes —
 * and so the routing can be tested without Electron. */
"use strict";

window.ClaspLiveTag = (() => {
  const STEER_ID = "runSteerInput";
  const STEER_ROW_CLASS = "run-steer-row";
  const STEER_ARMED_CLASS = "steer-armed";
  const COMPOSE_ID = "assistantComposeInput";
  const TASK_ID = "taskInput";

  const byId = (doc, id) => {
    try {
      return doc && typeof doc.getElementById === "function" ? doc.getElementById(id) : null;
    } catch {
      return null;
    }
  };

  /** True when the steer note is the field the user is working in. */
  function steerIsArmed(doc, steer) {
    if (!steer || steer.disabled) return false;
    if (doc.activeElement === steer) return true;
    // The window loses OS focus when the user clicks in the Live sandbox; the armed class is set on
    // focus and released when focus moves to another field IN THIS WINDOW, so it survives that trip.
    const row = typeof steer.closest === "function" ? steer.closest(`.${STEER_ROW_CLASS}`) : null;
    return !!(row && row.classList && row.classList.contains(STEER_ARMED_CLASS));
  }

  /**
   * Where a tag should land: the armed STEER note first, otherwise the compact assistant composer,
   * otherwise the task ask box. Returns null when the app has no field to write into.
   */
  function pickTarget(doc) {
    const steer = byId(doc, STEER_ID);
    if (steerIsArmed(doc, steer)) {
      return { kind: "steer", label: "steer note", node: steer };
    }
    const compact = !!(
      doc &&
      doc.body &&
      doc.body.classList &&
      doc.body.classList.contains("assistant-compact")
    );
    const node = byId(doc, compact ? COMPOSE_ID : TASK_ID);
    if (!node) return null;
    return { kind: compact ? "assistant" : "task", label: compact ? "assistant box" : "ask box", node };
  }

  /**
   * The text one tag adds to a field. A steer note is a sentence about what to change, so it takes the
   * bare tag; a compose box that is otherwise empty keeps its `About …:` opener.
   */
  function tagAddition(kind, text, current) {
    if (kind === "steer") return `${text} `;
    return String(current || "").trim() ? `${text} ` : `About ${text}: `;
  }

  /**
   * Write `line` into the destination field: at the caret when the user is in that field, otherwise
   * appended. Never throws; the receipt says what happened so the caller can announce it.
   */
  function apply(doc, line) {
    const text = String(line || "").trim();
    if (!text) return { ok: false, reason: "empty tag" };
    const target = pickTarget(doc);
    if (!target) return { ok: false, reason: "no destination field" };
    const node = target.node;
    const current = String(node.value || "");
    if (current.includes(text)) {
      return { ok: true, inserted: false, kind: target.kind, label: target.label, node, value: current };
    }
    const caretHere = doc.activeElement === node;
    const hasRange =
      caretHere && typeof node.selectionStart === "number" && typeof node.selectionEnd === "number";
    const start = hasRange ? node.selectionStart : current.length;
    const end = hasRange ? node.selectionEnd : current.length;
    const before = current.slice(0, start);
    const addition = tagAddition(target.kind, text, current);
    const glue = before && !/\s$/.test(before) ? " " : "";
    const value = `${before}${glue}${addition}${current.slice(end)}`;
    const caret = before.length + glue.length + addition.length;
    node.value = value;
    try {
      if (typeof node.setSelectionRange === "function") node.setSelectionRange(caret, caret);
    } catch {
      /* a detached or non-text field keeps the value; the caret is a nicety */
    }
    return { ok: true, inserted: true, kind: target.kind, label: target.label, node, value, caret };
  }

  return { apply, pickTarget, tagAddition, steerIsArmed, STEER_ID, STEER_ARMED_CLASS };
})();

/* CLASP renderer — what a NEW session may still see from the previous one.
 *
 * MEASURED (`nordfix - Kopi`, 2026-09-23, from the app's own Local Storage leveldb): the ask box's
 * persisted draft still held text from EARLIER, UNRELATED sessions —
 *
 *   "Explain how to fix a PostgreSQL …"
 *   "looks like its correct but hard to see without some sharp colorfull shapes with patterns moving
 *    behind the liquid glass elements"
 *
 * `clasp.run.taskDraft` was read on every app start and on every RUN-screen mount, and neither NEW
 * SESSION nor a started run ever cleared it — so a brand-new session could open with the previous
 * session's words already in the box. That is the leak the owner could literally see.
 *
 * The draft is SESSION state: it exists to survive a tab remount or an accidental reload while you are
 * still typing, not to outlive the session. Both ends of a session therefore clear it — NEW SESSION, and
 * the moment the ask has been handed to a run.
 */
"use strict";

window.ClaspSessionScope = (() => {
  const DRAFT_KEY = "clasp.run.taskDraft";

  function readComposeDraft(storage) {
    try {
      return String(storage?.getItem?.(DRAFT_KEY) || "");
    } catch {
      return "";
    }
  }

  function writeComposeDraft(storage, text) {
    try {
      const value = String(text ?? "");
      if (value) storage?.setItem?.(DRAFT_KEY, value);
      else storage?.removeItem?.(DRAFT_KEY);
    } catch {
      /* private mode / quota: the box still works, it just cannot survive a remount */
    }
  }

  /** End of the draft's life: NEW SESSION, or a run that has taken the ask. */
  function clearComposeDraft({ storage, doc } = {}) {
    writeComposeDraft(storage, "");
    const input = doc?.getElementById?.("taskInput");
    if (input) input.value = "";
  }

  return { DRAFT_KEY, readComposeDraft, writeComposeDraft, clearComposeDraft };
})();

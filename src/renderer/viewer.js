// CLASP surfaces:
//   1) Result bubble — placement-aware speech bubble for mascot answers
//   2) Live sandbox Viewer — browser-like window that auto-reloads on writes
// Never docks into the assistant HUD.

"use strict";

window.ClaspViewer = (() => {
  async function rpc(method, params) {
    if (!window.clasp?.rpc) throw new Error("rpc unavailable");
    const envelope = await window.clasp.rpc(method, params);
    if (!envelope || envelope.ok !== true) {
      throw new Error(envelope?.error || `rpc ${method} failed`);
    }
    return envelope.result;
  }

  let open = false;
  let lastDelivery = null;
  let lastPayload = {
    mode: "site",
    url: "",
    text: "",
    title: "Live sandbox",
    previewPath: "",
    showFiles: false,
  };
  let onTagTask = null;
  let busy = false;

  function setTagTaskHandler(fn) {
    onTagTask = typeof fn === "function" ? fn : null;
  }

  function isOpen() {
    return open;
  }

  function pickPresentable(delivery) {
    const arts = Array.isArray(delivery?.artifacts) ? delivery.artifacts : [];
    for (const a of arts) {
      const url = String(a?.url || "").trim();
      const path = String(a?.path || "").trim();
      const src = String(a?.source || "").toLowerCase();
      if (/^https?:\/\//i.test(url)) {
        return {
          mode: "site",
          url,
          title: a.title || path || "Live sandbox",
          previewPath: path,
        };
      }
      if (src === "preview" && url) {
        return {
          mode: "site",
          url,
          title: a.title || path || "Preview",
          previewPath: path,
        };
      }
    }
    const summary = String(delivery?.summary || "").trim();
    const fromSummary = summary.match(/https?:\/\/(?:127\.0\.0\.1|localhost)[^\s)"'\]]+/i);
    if (fromSummary) {
      return { mode: "site", url: fromSummary[0], title: fromSummary[0], previewPath: "" };
    }
    return {
      mode: "message",
      text: summary || String(delivery?.stopReason || "No delivery text"),
      title: "Result",
      previewPath: "",
    };
  }

  function notifyFail(err) {
    const msg = err?.message || String(err || "viewer failed");
    try {
      window.UI?.notify?.(msg, { tone: "error", title: "Viewer" });
    } catch {
      /* ignore */
    }
  }

  async function syncOpenFlag() {
    try {
      const st = await rpc("viewerIsOpen");
      open = !!st?.open;
    } catch {
      open = false;
    }
    document.body.classList.toggle("viewer-open", open);
    return open;
  }

  async function showSandbox(payload) {
    lastPayload = payload || lastPayload;
    const res = await rpc("viewerPresent", lastPayload);
    if (!res?.ok) throw new Error(res?.error || "viewerPresent failed");
    open = true;
    document.body.classList.add("viewer-open");
    return res;
  }

  /** Mascot result speech-bubble — out of the way, placement-aware. */
  async function showBubble(opts) {
    const text = String(opts?.text || "").trim();
    if (!text) return;
    await rpc("resultBubblePresent", {
      text,
      title: opts?.title || "Result",
      url: opts?.url || "",
    });
  }

  async function show() {
    // Prefer in-renderer memory, else recover last Live session from main.
    if (!(lastPayload.mode === "site" && lastPayload.url)) {
      try {
        const sess = await rpc("viewerLastSession");
        if (sess?.hasSite && sess.url) {
          lastPayload = {
            mode: "site",
            url: sess.url,
            title: sess.title || "Live sandbox",
            previewPath: sess.previewPath || "",
          };
        }
      } catch {
        /* ignore */
      }
    }
    if (lastPayload.mode === "site" && lastPayload.url) {
      return showSandbox(lastPayload);
    }
    try {
      const listed = await rpc("viewerListPresentable");
      const files = Array.isArray(listed?.files) ? listed.files : [];
      if (files.length) {
        return showSandbox({
          mode: "message",
          text: "Pick a file from FILES to open it in Live.",
          title: "Live sandbox",
          showFiles: true,
        });
      }
    } catch {
      /* fall through to empty sandbox */
    }
    return showSandbox({
      mode: "message",
      text: "Enter a web address above, open your local app, or choose a file from Files.",
      title: "Live sandbox",
    });
  }

  async function hide() {
    try {
      await rpc("viewerClose");
    } catch {
      /* ignore */
    }
    open = false;
    document.body.classList.remove("viewer-open");
  }

  async function toggle() {
    if (busy) return;
    busy = true;
    try {
      acknowledgeReasoningCue();
      if (await syncOpenFlag()) {
        await hide();
        return;
      }
      // Reopen last Live site even if delivery was cleared.
      try {
        const sess = await rpc("viewerLastSession");
        if (sess?.hasSite && sess.url) {
          lastPayload = {
            mode: "site",
            url: sess.url,
            title: sess.title || lastPayload.title || "Live sandbox",
            previewPath: sess.previewPath || lastPayload.previewPath || "",
          };
          await showSandbox(lastPayload);
          return;
        }
      } catch {
        /* fall through */
      }
      if (lastDelivery) {
        const picked = pickPresentable(lastDelivery);
        if (picked.mode === "site") {
          await showSandbox(picked);
          return;
        }
      }
      await show();
    } catch (err) {
      notifyFail(err);
    } finally {
      busy = false;
    }
  }

  /**
   * Delivery routing:
   * - site/preview → live sandbox (auto-update surface)
   * - text result → speech bubble (not the sandbox)
   */
  async function present(delivery, opts = {}) {
    lastDelivery = delivery || lastDelivery;
    const picked = pickPresentable(delivery || {});
    const auto = opts.auto !== false;
    const force = !!opts.forceOpen;

    if (picked.mode === "site") {
      lastPayload = picked;
      if (force || auto || open) {
        try {
          await showSandbox(picked);
        } catch (err) {
          notifyFail(err);
        }
      }
      // Also bubble a short confirmation if we have summary text.
      const summary = String(delivery?.summary || "").trim();
      if (auto && summary && !/^https?:\/\//i.test(summary)) {
        try {
          await showBubble({
            text: summary,
            title: "Done",
            url: picked.url,
          });
        } catch {
          /* ignore */
        }
      }
      return;
    }

    // Text-only answer → bubble. Sandbox stays as-is (live page if already open).
    if (auto || force) {
      try {
        await showBubble({
          text: picked.text,
          title: picked.title || "Result",
          url: lastPayload.mode === "site" ? lastPayload.url : "",
        });
      } catch (err) {
        notifyFail(err);
      }
    }
  }

  function bindUi() {
    document.getElementById("viewerClose")?.addEventListener("click", () => {
      void hide();
    });
    window.addEventListener("focus", () => {
      void syncOpenFlag();
    });
    if (window.clasp?.onLiveTag) {
      window.clasp.onLiveTag((payload) => {
        const tag = String(payload?.tag || "").trim();
        if (!tag || !onTagTask) return;
        const previewPath = String(payload?.previewPath || lastPayload.previewPath || "")
          .replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .trim();
        const parts = [];
        if (previewPath) parts.push(previewPath);
        if (payload?.pageTitle) parts.push(`site="${String(payload.pageTitle).slice(0, 160)}"`);
        if (payload?.pageUrl) parts.push(`url=${String(payload.pageUrl)}`);
        if (payload?.favicon) parts.push(`favicon=${String(payload.favicon)}`);
        parts.push(tag);
        if (payload?.selector) parts.push(`selector=${payload.selector}`);
        if (payload?.href) parts.push(`href=${payload.href}`);
        if (payload?.text) parts.push(`text="${String(payload.text).slice(0, 500)}"`);
        if (payload?.context && typeof payload.context === "object") parts.push(`context=${JSON.stringify(payload.context).slice(0, 1_200)}`);
        if (payload?.media && typeof payload.media === "object") parts.push(`media=${JSON.stringify(payload.media).slice(0, 1_000)}`);
        if (payload?.styles && typeof payload.styles === "object") parts.push(`styles=${JSON.stringify(payload.styles).slice(0, 1_200)}`);
        if (payload?.html) parts.push(`html="${String(payload.html).slice(0, 1_000).replace(/\s+/g, " ")}"`);
        const rich = parts.join(" | ").slice(0, 4_500);
        onTagTask(rich);
      });
    }
  }

  // --- Reasoning stream cue on VIEW buttons ---------------------------------
  let reasoningCueArmed = false;
  let reasoningCueAcked = false;
  let reasoningCueTagTimer = 0;

  function viewCueTargets() {
    return [
      ...document.querySelectorAll(".run-view-btn"),
      document.getElementById("assistantView"),
    ].filter(Boolean);
  }

  function ensureViewWrap(btn) {
    let wrap = btn.closest(".run-view-wrap");
    if (!wrap) {
      wrap = document.createElement("span");
      wrap.className = "run-view-wrap";
      btn.parentNode?.insertBefore(wrap, btn);
      wrap.appendChild(btn);
    }
    let cue = wrap.querySelector(".run-view-cue");
    if (!cue) {
      cue = document.createElement("span");
      cue.className = "run-view-cue";
      cue.setAttribute("role", "status");
      cue.hidden = true;
      cue.innerHTML =
        '<span class="run-view-cue-label">Reasoning</span><span class="run-view-cue-arrow" aria-hidden="true"></span>';
      wrap.appendChild(cue);
    }
    return { wrap, cue };
  }

  function clearReasoningCueVisual() {
    if (reasoningCueTagTimer) {
      clearTimeout(reasoningCueTagTimer);
      reasoningCueTagTimer = 0;
    }
    for (const btn of viewCueTargets()) {
      btn.classList.remove("reasoning-blink");
      const cue = btn.closest(".run-view-wrap")?.querySelector(".run-view-cue");
      if (cue) cue.hidden = true;
    }
    reasoningCueArmed = false;
  }

  /** Stop blink + hide tag (user opened VIEW). */
  function acknowledgeReasoningCue() {
    reasoningCueAcked = true;
    clearReasoningCueVisual();
  }

  /** New run — allow the cue again when streaming resumes. */
  function resetReasoningCue() {
    reasoningCueAcked = false;
    clearReasoningCueVisual();
  }

  /**
   * First successful reasoning token(s) this run — blink VIEW + short "Reasoning" tag.
   * Tag auto-hides; blink stays until VIEW is pressed.
   */
  function notifyReasoningStreaming() {
    if (reasoningCueAcked || reasoningCueArmed) return;
    // Already in the viewer — reasoning is streaming there; no nag.
    if (open || document.body.classList.contains("viewer-open")) return;
    reasoningCueArmed = true;
    for (const btn of viewCueTargets()) {
      const { cue } = ensureViewWrap(btn);
      btn.classList.add("reasoning-blink");
      cue.hidden = false;
    }
    reasoningCueTagTimer = window.setTimeout(() => {
      reasoningCueTagTimer = 0;
      for (const btn of viewCueTargets()) {
        const cue = btn.closest(".run-view-wrap")?.querySelector(".run-view-cue");
        if (cue) cue.hidden = true;
      }
      // Blink continues until acknowledgeReasoningCue().
    }, 4200);
  }

  return {
    bindUi,
    present,
    show,
    hide,
    toggle,
    isOpen,
    setTagTaskHandler,
    pickPresentable,
    showBubble,
    notifyReasoningStreaming,
    acknowledgeReasoningCue,
    resetReasoningCue,
    INSPECT_SCRIPT: "",
  };
})();

/* CLASP renderer — chrome, mascot manager, router, engine event bus.
   The renderer is a thin protocol client: everything privileged happens in
   the main process behind window.clasp. Events arrive mascot-annotated from
   the engine; the desktop mirrors, never invents, run state. */
"use strict";

(() => {
  const { $, el, fmt, rpc, notify, permissionDialog } = window.UI;

  // --- mascot manager (sticky/terminal semantics mirror the old client) -------

  const ACTIVITY_COPY = {
    idle: ["Ready", "Clasp is ready."],
    planning: ["Framing the work", "Clasp is planning."],
    inspecting: ["Reading the project", "Clasp is inspecting the project."],
    researching: ["Researching", "Clasp is researching."],
    remembering: ["Consulting memory", "Clasp is compiling and remembering."],
    tooling: ["Operating tools", "Clasp is using a tool."],
    editing: ["Editing", "Clasp is editing."],
    verifying: ["Verifying", "Clasp is verifying."],
    consulting: ["Second opinion", "Clasp is consulting the optional reviewer."],
    waiting: ["Permission gate", "Clasp is waiting for permission."],
    success: ["Delivered", "Clasp finished successfully."],
    degraded: ["Correcting", "Clasp is correcting after a tool refusal."],
    error: ["Runtime error", "Clasp encountered a runtime error."],
    cancelled: ["Cancelled", "Clasp was cancelled."],
  };
  const TERMINAL = ["success", "degraded", "error", "cancelled"];

  const mascot = {
    records: [],
    copySubscribers: new Set(),
    activity: "idle",
    status: "Clasp is ready.",
    previousActive: "idle",
    generation: 0,
    settleTimer: 0,
    errorUntil: 0,
    talking: false,
    spec: window.Mascot ? window.Mascot.defaultSpec() : {},

    /** Motion/intensity from SETUP prefs — same as clasp-ide shared MascotSpec. */
    syncSpecFromPrefs() {
      let motion = "full";
      let intensity = 1;
      try {
        const m = localStorage.getItem("clasp.motion");
        if (["full", "reduced", "off"].includes(m)) motion = m;
        const i = Number(localStorage.getItem("clasp.intensity"));
        if (Number.isFinite(i)) intensity = Math.max(0, Math.min(2, i));
      } catch { /* private mode */ }
      if (document.body?.dataset?.motion &&
          ["full", "reduced", "off"].includes(document.body.dataset.motion)) {
        motion = document.body.dataset.motion;
      }
      this.spec = window.Mascot.normalizeSpec({
        ...this.spec,
        motion,
        motion_intensity: intensity,
      });
      return this.spec;
    },

    mount(host, { compact = false } = {}) {
      this.syncSpecFromPrefs();
      const root = window.Mascot.createSvg(this.spec, { compact });
      host.replaceChildren(root);
      this.records = this.records.filter((r) => r.host?.isConnected);
      this.records.push({ host, root, compact: !!compact });
      window.Mascot.setSvgActivity(root, this.activity, { force: true });
      if (this.talking) root.dataset.talking = "1";
      else delete root.dataset.talking;
      return root;
    },

    /** Remount every live SVG after motion/intensity change (ide applyMascotSpec). */
    applyPrefs() {
      this.syncSpecFromPrefs();
      this.records = this.records.filter((r) => r.host?.isConnected);
      for (const record of this.records) {
        const replacement = window.Mascot.createSvg(this.spec, { compact: record.compact });
        record.root.replaceWith(replacement);
        record.root = replacement;
        window.Mascot.setSvgActivity(record.root, this.activity, { force: true });
        if (this.talking) record.root.dataset.talking = "1";
        else delete record.root.dataset.talking;
      }
    },

    getCopy() {
      const [title] = ACTIVITY_COPY[this.activity] || ACTIVITY_COPY.idle;
      return { activity: this.activity, title, sentence: this.status };
    },

    onCopy(cb) {
      this.copySubscribers.add(cb);
      return () => this.copySubscribers.delete(cb);
    },

    /** TTS playback — latch/jaw motion for the duration of speech (orthogonal to activity). */
    setTalking(on) {
      this.talking = !!on;
      this.records = this.records.filter((r) => r.host?.isConnected);
      for (const record of this.records) {
        if (this.talking) record.root.dataset.talking = "1";
        else delete record.root.dataset.talking;
      }
    },

    set(activity, { stickyMs = 0, retrigger = false, status = "" } = {}) {
      if (!ACTIVITY_COPY[activity]) activity = "tooling";
      if (!TERMINAL.includes(activity) && activity !== "waiting") this.previousActive = activity;
      if (this.activity === "cancelled" && activity !== "idle") return; // cancelled is sticky
      if (this.activity === "error" && Date.now() < this.errorUntil &&
          !["editing", "error"].includes(activity)) return; // error hold
      if (activity === "error") this.errorUntil = Date.now() + Math.max(2500, stickyMs);

      const same = activity === this.activity;
      this.activity = activity;
      if (status) this.status = status;
      else this.status = (ACTIVITY_COPY[activity] || ACTIVITY_COPY.idle)[1];

      this.generation += 1;
      window.clearTimeout(this.settleTimer);
      if (!same || retrigger) {
        this.records = this.records.filter((r) => r.host.isConnected);
        for (const record of this.records) {
          window.Mascot.setSvgActivity(record.root, activity, { retrigger });
        }
      }
      const copy = this.getCopy();
      for (const cb of this.copySubscribers) cb(copy);

      if (stickyMs > 0) {
        const generation = this.generation;
        const fallback = activity === "degraded" ? this.previousActive : "idle";
        this.settleTimer = window.setTimeout(() => {
          if (generation === this.generation) this.set(fallback, {});
        }, stickyMs);
      }
      updateChromeState();
    },
  };

  // --- chrome (topbar / footer / stagebar) ------------------------------------

  let running = false;
  /** idle | warming | running — warming = pressed RUN, waiting for first engine activity */
  let runPhase = "idle";
  let warmingTimer = null;
  const clearWarmingTimer = () => {
    if (warmingTimer != null) window.clearTimeout(warmingTimer);
    warmingTimer = null;
  };
  /** Nested scout recon UI — null when main is not waiting on scout. */
  let scoutUi = null;
  /** Run progress for the STEER status bar (pct 0–100, mode). */
  let runProgress = { mode: "idle", pct: 0, label: "idle" };
  let runBudgetIters = 0;
  let runTokens = 0;
  let sessionTokens = 0;

  /**
   * COALESCE THE PER-CHUNK CHROME WORK.
   *
   * `handleEngineEvent` runs for EVERY engine event, and a provider streams hundreds to thousands of
   * `token`/`reasoning` deltas per answer. Each one used to run the mascot set, `setStage()`
   * (`querySelectorAll` over the stage bar + a classList pass per cell) and `updateChromeState()`
   * (six lookups plus classList/text writes) even though a burst of deltas can only ever show its
   * LAST state. Batching them into one animation frame keeps the same visible behaviour — the frame
   * that paints always reflects the newest event — at one DOM pass per frame instead of per chunk,
   * which is what the UI pays for while a long answer streams.
   */
  let chromeFrame = 0;
  let chromePending = null;
  function queueChrome(activity, opts = {}) {
    chromePending = {
      activity: activity || chromePending?.activity || mascot.activity,
      stickyMs: Number(opts.stickyMs || 0),
      status: String(opts.status || ""),
      retrigger: chromePending?.retrigger === true || opts.retrigger === true,
    };
    if (chromeFrame) return;
    const raf =
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame.bind(window)
        : (cb) => window.setTimeout(cb, 16);
    chromeFrame = raf(() => {
      chromeFrame = 0;
      const pending = chromePending;
      chromePending = null;
      if (pending) {
        mascot.set(pending.activity, {
          stickyMs: pending.stickyMs,
          retrigger: pending.retrigger,
          status: pending.status,
        });
        if (!["success", "error", "degraded", "cancelled"].includes(pending.activity)) {
          setStage(pending.activity);
        }
      }
      updateChromeState();
    });
  }

  function updateChromeState() {
    const state = $("#agentState");
    if (state) state.textContent = mascot.activity;
    const dot = $("#liveDot");
    if (dot) dot.classList.toggle("live", running);
    const stopBtn = $("#stopRun");
    if (stopBtn) {
      stopBtn.disabled = !running;
      stopBtn.classList.toggle("armed", running);
    }
    const pulse = $("#enginePulse");
    if (pulse) {
      pulse.classList.toggle("ready", !running && mascot.activity !== "error");
      pulse.classList.toggle("error", mascot.activity === "error");
      pulse.classList.toggle("warming", running && runPhase === "warming");
      pulse.classList.toggle("scout", !!(running && scoutUi));
      pulse.textContent = !running
        ? "ENGINE // IDLE"
        : scoutUi
          ? "ENGINE // SCOUT"
          : runPhase === "warming"
            ? "ENGINE // WARMING UP"
            : "ENGINE // RUNNING";
    }
  }

  const STAGE_MAP = {
    planning: 1, remembering: 0, researching: 0, inspecting: 0,
    tooling: 2, editing: 2, verifying: 3, consulting: 3, success: 3,
  };

  function setStage(activity, { terminal = false, ok = false } = {}) {
    const cells = document.querySelectorAll("#stagebar .stage-cell");
    const index = STAGE_MAP[activity];
    cells.forEach((cell, i) => {
      cell.classList.remove("failed", "degraded");
      if (terminal) {
        cell.classList.toggle("complete", ok ? true : i < (STAGE_MAP[mascot.previousActive] ?? 0));
        cell.classList.toggle("active", false);
        if (!ok && i === 3) cell.classList.add(activity === "degraded" ? "degraded" : "failed");
      } else if (index !== undefined) {
        cell.classList.toggle("active", i === index);
        cell.classList.toggle("complete", i < index);
      }
    });
  }

  function resetStage() {
    document.querySelectorAll("#stagebar .stage-cell").forEach((cell, i) => {
      cell.classList.toggle("active", i === 0);
      cell.classList.remove("complete", "failed", "degraded");
    });
  }

  function paintContextDots(pct, usage) {
    const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    for (const id of ["assistantCtxFill", "topbarCtxFill"]) {
      const el = document.getElementById(id);
      if (el) el.style.setProperty("--ctx-pct", `${p}%`);
    }
    const used = usage?.used != null ? Math.round(usage.used) : null;
    const win = usage?.window != null ? Math.round(usage.window) : null;
    const label =
      used != null && win != null
        ? `Context ${used.toLocaleString("en-US")} / ${win.toLocaleString("en-US")} tok (${p}%) — open CONTEXT CAPSULE`
        : `Context ${p}% — open CONTEXT CAPSULE`;
    const btn = document.getElementById("assistantContext");
    if (btn) btn.title = label;
    const top = document.getElementById("topbarContext");
    if (top) top.title = label;
  }

  // Session totals are settled once, on result. The current request is a
  // replacement snapshot, so repeated progress messages never accumulate.
  const tokenCount = n => Number(n).toLocaleString("en-US");
  function resetRunMeters() {
    runTokens = 0;
    $("#frun").textContent = "—";
    $("#ftokens").textContent = sessionTokens ? tokenCount(sessionTokens) : "—";
    $("#ftps").textContent = "—";
    $("#fspeed").title = "Waiting for measured output tokens";
    $("#fcost").textContent = "—";
  }
  function setMeters({ tokens, contextUsed, contextWindow, claspedStats: stats } = {}) {
    const total = stats?.runTotal ?? tokens?.total;
    if (Number.isSafeInteger(total) && total >= 0) {
      runTokens = total;
      $("#frun").textContent = runTokens ? tokenCount(runTokens) : "—";
    }
    if (stats) {
      const rate = stats.decodeTps;
      const measured = Number.isFinite(rate) && rate > 0;
      const delivered = stats.source === "stream";
      $("#ftps").textContent = measured ? (delivered ? "~" : "") + rate.toFixed(1) : "—";
      const what = delivered ? "Delivered after first output" : "Worker decode after first token";
      const timing = Number.isFinite(stats.firstMs) ? " · First output " + (stats.firstMs / 1000).toFixed(2) + "s" : "";
      $("#fspeed").title = (measured ? (stats.finished ? "Last response · " : "Live · ") + what : stats.phase) +
        " · " + fmt(stats.prompt || 0) + " in · " + fmt(stats.completion || 0) + " out" + timing +
        (stats.cached ? " · " + fmt(stats.cached) + " cached" : "") +
        (stats.draft ? " · Draft acceptance " + Math.round(100 * stats.accepted / stats.draft) + "%" : "");
      $("#fcost").textContent = "LOCAL";
    }
    if (contextWindow > 0) {
      const pct = Math.min(100, Math.round((contextUsed / contextWindow) * 100));
      $("#fctx").textContent = `${pct}%`;
      paintContextDots(pct, { used: contextUsed, window: contextWindow });
    }
    const session = sessionTokens + runTokens;
    const value = session ? tokenCount(session) : "—";
    if ($("#ftokens").textContent !== value) $("#ftokens").textContent = value;
  }

  async function openContextCapsule() {
    try {
      await rpc("contextCapsulePresent");
    } catch (err) {
      notify(err?.message || String(err), { tone: "error", title: "Context" });
    }
  }

  async function changeProjectFolder() {
    try {
      if (running) {
        notify("finish or cancel the active run before changing project", {
          tone: "warn",
          title: "Project",
        });
        return;
      }
      const res = await rpc("pickProjectFolder");
      if (res.root) {
        notify(`project root: ${res.root}`, { tone: "ok", title: "Project" });
        await refreshChrome();
        for (const cb of projectChangeSubs) {
          try {
            cb(res.root);
          } catch (error) {
            console.warn("[clasp] IDE project observer:", error);
          }
        }
        // Re-render current screen so SETUP/RUN pick up the new root.
        setRoute(currentRoute);
      }
    } catch (err) {
      notify(err.message, { tone: "error", title: "Project folder" });
    }
  }

  async function openProjectInExplorer() {
    try {
      const res = await rpc("openProjectInExplorer");
      if (!res.ok) {
        notify(res.error || "could not open folder", {
          tone: "error",
          title: "Open folder",
        });
      }
    } catch (err) {
      notify(err.message, { tone: "error", title: "Open folder" });
    }
  }

  async function refreshChrome() {
    try {
      const state = await rpc("getState");
      $("#provider").textContent = `${state.provider.provider} / ${state.provider.model}`;
      $("#provider").dataset.engine = state.provider.provider;
      $("#provider").title = state.provider.baseUrl || state.provider.provider;
      if (state.provider.provider === "clasped") {
        const {vision,contextWindow,model} = state.provider;
        const ctx = Number(contextWindow) || 0;
        const compact = ctx % 1024 === 0 ? (ctx/1024)+"K" : ctx.toLocaleString("en-US");
        const inputs = vision ? "Text + images" : "Text only";
        const header = $("#provider");
        header.textContent = (state.provider.linkedPC ? "PC ↗ · " : "") + (vision ? "IMG+" : "TEXT") + " " + compact + " · Clasped / " + model.replace(/^qwen4-/, "");
        header.title = (state.provider.linkedPC ? "Linked PC / " : "Clasped / ") + model + " · " + inputs + " · " + ctx.toLocaleString("en-US") + " tokens. Open Models to switch.";
      }
      const root = state.projectRoot || "—";
      const parts = root.split(/[\\/]/).filter(Boolean);
      const cwd = $("#cwd");
      cwd.textContent = parts[parts.length - 1] || root;
      cwd.title = `${root}\nClick to change project folder`;
      if (state.running !== running) {
        running = state.running;
        updateChromeState();
      }
    } catch (err) {
      notify(err.message, { tone: "error", title: "Engine state" });
    }
  }

  // --- run controller (event log + delivery, screen-agnostic) -----------------

  const runController = (() => {
    let entries = [];
    let delivery = null;
    /** True after loading an archived session into RUN (cleared on next live start). */
    let hydratedFromSession = false;
    /** Unsent task compose — survives SETUP/other tab remounts, never a session boundary. */
    let composeDraft = "";
    try {
      composeDraft = window.ClaspSessionScope?.readComposeDraft?.(localStorage) ?? "";
    } catch { /* private mode */ }
    /** @type {{ name: string, mime: string, data: string, previewUrl: string, spent?: boolean, downsized?: boolean }[]} */
    let composeAttachments = [];
    const entrySubs = new Set();
    const stateSubs = new Set();

    /**
     * LIVE REASONING BUFFER (IDE middle "REASONING" view / split pane).
     *
     * The engine streams provider reasoning as `reasoning` events. The classic
     * VIEW panel mirrors them, but the IDE needs a first-class document/split
     * view source, so the run controller keeps a bounded transcript here and
     * notifies subscribers at most once per animation frame with the full text
     * (the editor coalesces to one DOM update per frame anyway; per-token full
     * strings would be O(n²) string copies for long reasoning).
     */
    const REASONING_CHAR_CAP = 200_000;
    const REASONING_BLOCK_CHARS = 4096;
    let reasoningChunks = [];
    let reasoningOffset = 0;
    let reasoningCache = "";
    let reasoningChars = 0;
    let reasoningFinal = false;
    let reasoningTrimmed = false;
    let reasoningRaf = 0;
    const reasoningSubs = new Set();

    const reasoningTextNow = () => {
      if (reasoningCache === null) {
        reasoningCache = (reasoningTrimmed ? "[… earlier reasoning trimmed — showing the most recent part …]\n" : "") +
          reasoningChunks.join("").slice(reasoningOffset);
      }
      return reasoningCache;
    };
    const emitReasoning = () => {
      if (reasoningRaf || !reasoningSubs.size) return;
      const raf = window.requestAnimationFrame || ((cb) => window.setTimeout(cb, 16));
      reasoningRaf = raf(() => {
        reasoningRaf = 0;
        if (!reasoningSubs.size) return;
        const payload = { text: reasoningTextNow(), final: reasoningFinal, trimmed: reasoningTrimmed };
        for (const cb of reasoningSubs) {
          try {
            cb(payload);
          } catch (error) {
            console.warn("[clasp] reasoning subscriber failed:", error);
          }
        }
      });
    };
    const resetReasoning = () => {
      reasoningChunks = [];
      reasoningOffset = 0;
      reasoningCache = "";
      reasoningChars = 0;
      reasoningFinal = false;
      reasoningTrimmed = false;
      if (reasoningRaf) {
        window.cancelAnimationFrame?.(reasoningRaf);
        reasoningRaf = 0;
      }
      emitReasoning();
    };
    const pushReasoning = (payload) => {
      if (!payload) return;
      if (payload.reset === true) {
        resetReasoning();
        return;
      }
      let chunk = String(payload.text ?? "");
      if (chunk) {
        // Keep a small deque of blocks, even when every delta is a single
        // character. Sliding the window no longer shifts 200k individual tokens.
        reasoningCache = null;
        if (chunk.length > REASONING_CHAR_CAP) {
          chunk = chunk.slice(-REASONING_CHAR_CAP);
          reasoningTrimmed = true;
        }
        for (let i = 0; i < chunk.length;) {
          const last = reasoningChunks.length - 1;
          const space = last < 0 ? 0 : REASONING_BLOCK_CHARS - reasoningChunks[last].length;
          if (space > 0) reasoningChunks[last] += chunk.slice(i, i + space);
          else reasoningChunks.push(chunk.slice(i, i + REASONING_BLOCK_CHARS));
          i += space || REASONING_BLOCK_CHARS;
        }
        reasoningChars += chunk.length;
        if (reasoningChars > REASONING_CHAR_CAP) {
          reasoningTrimmed = true;
          reasoningOffset += reasoningChars - REASONING_CHAR_CAP;
          reasoningChars = REASONING_CHAR_CAP;
          while (reasoningOffset >= reasoningChunks[0].length) reasoningOffset -= reasoningChunks.shift().length;
          // A UTF-16 boundary can fall between the two halves of one character.
          const first = reasoningChunks[0].charCodeAt(reasoningOffset);
          if (first >= 0xdc00 && first <= 0xdfff) {
            reasoningChars--;
            if (++reasoningOffset === reasoningChunks[0].length) {
              reasoningChunks.shift();
              reasoningOffset = 0;
            }
          }
        }
      }
      if (payload.final === true) reasoningFinal = true;
      emitReasoning();
    };

    /**
     * RETAINED LOG MEMORY (long-run fix).
     *
     * The RUN/IDE log is a transcript of every tool result, and a big task can
     * produce hundreds of multi-KB tool outputs / unified diffs. The old cap was
     * entry-COUNT only (1200), so a heavy task could pin hundreds of MB of tool
     * text in the renderer and make the whole UI sluggish. Retained payload is
     * now BUDGETED in characters:
     *   - the newest ENTRY_FULL_WINDOW entries keep their exact payload,
     *   - older entries keep their row/summary but their heavy text fields are
     *     slimmed in place with an explicit trim marker,
     *   - entries beyond the count cap (or the char budget) are dropped oldest-first.
     * The engine owns the authoritative evidence on disk; the UI log is a view.
     */
    const ENTRY_COUNT_CAP = 1200;
    const ENTRY_FULL_WINDOW = 160;
    const ENTRY_PAYLOAD_BUDGET = 8_000_000; // ≈8M chars retained across all entries
    const ENTRY_SLIM_CHARS = 4_000;
    let entryPayloadChars = 0;

    const entryPayloadCharsOf = (entry) => {
      if (!entry || typeof entry !== "object") return 0;
      let chars = 0;
      const addString = (value) => {
        if (typeof value === "string") chars += value.length;
      };
      addString(entry.text);
      addString(entry.output);
      addString(entry.error);
      addString(entry.diff);
      addString(entry.preview);
      addString(entry.summary);
      addString(entry.assessment);
      if (entry.data && typeof entry.data === "object") {
        addString(entry.data.preview);
        addString(entry.data.summary);
        addString(entry.data.title);
      }
      if (Array.isArray(entry.items)) {
        for (const item of entry.items.slice(0, 200)) {
          if (typeof item === "string") chars += item.length;
          else if (item && typeof item === "object") {
            addString(item.text);
            addString(item.output);
            addString(item.preview);
            addString(item.title);
          }
        }
      }
      return chars;
    };

    const slimText = (value) => {
      const text = String(value);
      if (text.length <= ENTRY_SLIM_CHARS) return text;
      const head = text.slice(0, ENTRY_SLIM_CHARS);
      return `${head}\n[… ${text.length - ENTRY_SLIM_CHARS} chars trimmed from this retained log row for memory; the full payload was shown live and stays in the run evidence on disk]`;
    };

    /** Shrink a single old entry's heavy fields in place (idempotent). */
    const slimEntryPayload = (entry) => {
      if (!entry || typeof entry !== "object" || entry.__slimmed) return;
      entry.__slimmed = true;
      if (typeof entry.output === "string") entry.output = slimText(entry.output);
      if (typeof entry.diff === "string") entry.diff = slimText(entry.diff);
      if (typeof entry.error === "string") entry.error = slimText(entry.error);
      if (typeof entry.preview === "string") entry.preview = slimText(entry.preview);
      if (entry.data && typeof entry.data === "object" && typeof entry.data.preview === "string") {
        entry.data.preview = slimText(entry.data.preview);
      }
      if (Array.isArray(entry.items) && entry.items.length > 60) {
        const dropped = entry.items.length - 60;
        entry.items = entry.items.slice(0, 60);
        entry.items.push(`[… ${dropped} items trimmed from this retained log row for memory]`);
      }
    };

    const rebalanceEntries = (bulk = false) => {
      if (!entries.length) {
        entryPayloadChars = 0;
        return;
      }
      // Only one row crosses the hot window on a live append. Historical
      // hydration still visits every retained row once.
      const end = entries.length - ENTRY_FULL_WINDOW;
      for (let i = bulk ? 0 : Math.max(0, end - 1); i < end; i += 1) {
        const entry = entries[i];
        if (entry && !entry.__slimmed) {
          const before = entry.__payloadChars || entryPayloadCharsOf(entry);
          slimEntryPayload(entry);
          const after = entryPayloadCharsOf(entry);
          entry.__payloadChars = after;
          entryPayloadChars += after - before;
        }
      }
      while (
        entries.length > 1 &&
        (entries.length > ENTRY_COUNT_CAP || entryPayloadChars > ENTRY_PAYLOAD_BUDGET)
      ) {
        const dropped = entries.shift();
        entryPayloadChars -= dropped && dropped.__payloadChars ? dropped.__payloadChars : entryPayloadCharsOf(dropped);
        if (entryPayloadChars < 0) entryPayloadChars = 0;
      }
    };

    const pushEntry = (entry) => {
      if (!entry || typeof entry !== "object") return;
      // The IDE and chat both display one current inference status. Keep just
      // that entry on replay so a long decode cannot evict useful history.
      if (entry.type === "status" && entry.progressKey === "clasped-progress") {
        const previous = entries.findLastIndex(e => e.type === "run" || e.progressKey === entry.progressKey);
        if (previous >= 0 && entries[previous].progressKey === entry.progressKey) {
          const old = entries[previous];
          entry.__payloadChars = entryPayloadCharsOf(entry);
          entryPayloadChars += entry.__payloadChars - (old.__payloadChars || entryPayloadCharsOf(old));
          entries[previous] = entry;
          for (const cb of entrySubs) cb(entry);
          return;
        }
      }
      entry.__payloadChars = entryPayloadCharsOf(entry);
      entries.push(entry);
      entryPayloadChars += entry.__payloadChars;
      if (entries.length > ENTRY_FULL_WINDOW) rebalanceEntries();
      for (const cb of entrySubs) cb(entry);
    };
    /** Update the last thought in place so typing does not stack vertical rows. */
    const coalesceThought = (text) => {
      const last = entries[entries.length - 1];
      if (last && last.type === "thought") {
        entryPayloadChars -= last.__payloadChars || entryPayloadCharsOf(last);
        last.text = text;
        last.__payloadChars = entryPayloadCharsOf(last);
        entryPayloadChars += last.__payloadChars;
        for (const cb of entrySubs) cb({ type: "thought", text, replace: true });
        return;
      }
      pushEntry({ type: "thought", text });
    };
    const emitState = (extra = {}) => {
      for (const cb of stateSubs) {
        cb({
          running,
          delivery,
          hydratedFromSession,
          phase: runPhase,
          scout: scoutUi,
          progress: runProgress,
          ...extra,
        });
      }
    };

    const setRunProgress = (patch) => {
      runProgress = {
        mode: patch.mode ?? runProgress.mode,
        pct: Math.max(0, Math.min(100, Number(patch.pct ?? runProgress.pct) || 0)),
        label: patch.label != null ? String(patch.label) : runProgress.label,
      };
      emitState({ progress: runProgress });
    };

    const beginWarming = (hint = "") => {
      clearWarmingTimer();
      running = true;
      runPhase = "warming";
      scoutUi = null;
      runBudgetIters = 0;
      setRunProgress({ mode: "warming", pct: 0, label: "warming up" });
      entries = [];
      entryPayloadChars = 0;
      delivery = null;
      hydratedFromSession = false;
      resetRunMeters();
      resetReasoning();
      resetStage();
      const msg = hint
        ? `Warming up — ${String(hint).slice(0, 120)}`
        : "Warming up…";
      pushEntry({ type: "status", message: msg });
      emitState({
        delivery: null,
        hydratedFromSession: false,
        resetLog: true,
        phase: "warming",
      });
      updateChromeState();
      mascot.set("planning", { status: "Warming up…" });
      warmingTimer = window.setTimeout(() => {
        if (!running || runPhase !== "warming") return;
        running = false;
        runPhase = "idle";
        warmingTimer = null;
        void rpc("cancel").catch(() => {});
        const error = "Startup did not produce engine activity within 180 seconds. The attempt was stopped; inspect the persistent error and integration logs, then retry.";
        pushEntry({ type: "error", error });
        setRunProgress({ mode: "idle", pct: 0, label: "startup error" });
        emitState({ phase: "idle", scout: null });
        updateChromeState();
        mascot.set("error", { status: "Startup timed out" });
        notify(error, { tone: "error", title: "Engine startup" });
      }, 180_000);
    };

    const endWarmingAbort = () => {
      if (!running || runPhase !== "warming") return;
      running = false;
      clearWarmingTimer();
      runPhase = "idle";
      emitState({ phase: "idle" });
      updateChromeState();
      resetStage();
    };

    /** Map a persisted engine event into a UI log entry. */
    const entryFromEvent = (event) => {
      const d = event?.data || {};
      switch (event?.type) {
        case "run":
          return {
            type: "run",
            task: d.task,
            attachmentMeta: Array.isArray(d.attachmentMeta) ? d.attachmentMeta : [],
          };
        case "thought":
          return { type: "thought", text: String(d.text ?? "") };
        case "tool_call":
          return { type: "tool_call", tool: d.tool, args: d.args };
        case "tool_result":
          return {
            type: "tool_result",
            tool: d.tool,
            ok: d.ok !== false,
            output: d.output,
            error: d.error,
            diff: d.diff,
            checkpoint: d.checkpoint,
            items: d.items,
            done: d.done,
            total: d.total,
            summary: d.summary,
            path: d.path,
            title: d.title,
            preview: d.preview,
            images: Array.isArray(d.images) ? d.images : undefined,
            planId: d.planId,
            suggestPlanMode: d.suggestPlanMode,
            reason: d.reason,
            data: {
              path: d.path,
              title: d.title,
              preview: d.preview,
              id: d.planId,
              reason: d.reason,
              suggestPlanMode: d.suggestPlanMode,
            },
          };
        case "status":
          return d.message || d.projectRoot
            ? {
                type: "status",
                message: d.message,
                projectRoot: d.projectRoot,
                scout: d.scout,
                phase: d.phase,
              }
            : null;
        case "permission":
          return {
            type: "permission",
            state: d.state,
            tool: d.tool,
            summary: d.summary,
            decision: d.decision,
          };
        case "error":
          return { type: "error", error: d.error };
        case "result":
          return {
            type: "result",
            stopReason: d.stopReason,
            summary: d.summary,
            assessment: d.assessment,
            verified: d.verified,
            noWorkspaceChange: d.noWorkspaceChange,
            blocked: d.blocked,
            workspaceMutated: d.workspaceMutated,
            artifacts: Array.isArray(d.artifacts) ? d.artifacts : [],
            planMode: !!d.planMode,
            planWritten: !!d.planWritten,
            planPath: d.planPath,
            planTitle: d.planTitle,
            goalMode: !!d.goalMode,
            goalId: d.goalId,
            goalStatus: d.goalStatus,
            reasoning: d.reasoning,
          };
        default:
          return null;
      }
    };

    return {
      getEntries: () => entries,
      /** Retained-log size, for the long-run memory diagnostics (see ClaspApp.uiStats). */
      getLogStats: () => ({
        entries: entries.length,
        payloadChars: Math.max(0, Math.round(entryPayloadChars)),
        budgetChars: ENTRY_PAYLOAD_BUDGET,
        fullWindow: ENTRY_FULL_WINDOW,
      }),
      /** Live provider reasoning for the IDE REASONING view/split (bounded). */
      getReasoning: () => ({
        text: reasoningTextNow(),
        final: reasoningFinal,
        trimmed: reasoningTrimmed,
        chars: reasoningChars,
      }),
      onReasoning(cb) {
        reasoningSubs.add(cb);
        return () => reasoningSubs.delete(cb);
      },
      pushReasoning,
      getDelivery: () => delivery,
      isRunning: () => running,
      getPhase: () => runPhase,
      /** Immediate UI feedback before health checks / rpc(runTask). */
      beginWarming,
      endWarmingAbort,
      isHydrated: () => hydratedFromSession,
      getPrefillTask: () => {
        const run = entries.find((e) => e.type === "run" && e.task);
        return run ? String(run.task) : "";
      },
      getComposeDraft: () => composeDraft,
      setComposeDraft(text) {
        composeDraft = String(text ?? "");
        window.ClaspSessionScope?.writeComposeDraft?.(localStorage, composeDraft);
      },
      /** The ask has been handed over (or NEW SESSION): the draft ends with it. */
      clearComposeDraft() {
        composeDraft = "";
        window.ClaspSessionScope?.clearComposeDraft?.({ storage: localStorage, doc: document });
      },
      getComposeAttachments: () => composeAttachments.slice(),
      setComposeAttachments(list) {
        composeAttachments = Array.isArray(list) ? list.slice() : [];
      },
      onEntry(cb) { entrySubs.add(cb); return () => entrySubs.delete(cb); },
      onState(cb) { stateSubs.add(cb); return () => stateSubs.delete(cb); },
      /**
       * Load an archived session into the RUN controller (UI only).
       * Does NOT replay into the model — the next RUN starts a fresh agent turn
       * so prior RESULT summaries cannot poison laziness.
       */
      hydrateSession(bundle) {
        const events = Array.isArray(bundle?.events) ? bundle.events : [];
        const next = [];
        let nextDelivery = null;
        for (const event of events) {
          const entry = entryFromEvent(event);
          if (!entry) continue;
          next.push(entry);
          if (entry.type === "result") {
            nextDelivery = {
              stopReason: entry.stopReason,
              summary: entry.summary,
              assessment: entry.assessment,
              verified: entry.verified,
              noWorkspaceChange: entry.noWorkspaceChange,
              blocked: entry.blocked,
              workspaceMutated: entry.workspaceMutated,
              artifacts: entry.artifacts,
              runId: bundle?.meta?.runId,
              usage: event.data?.usage || { prompt: 0, completion: 0 },
            };
          }
        }
        if (!next.some((e) => e.type === "run") && bundle?.meta?.task) {
          next.unshift({ type: "run", task: bundle.meta.task, attachmentMeta: [] });
        }
        // Discard the same oldest rows as the existing count cap in one slice.
        // Never shift a full archive one element at a time.
        entries = next.length > ENTRY_COUNT_CAP ? next.slice(-ENTRY_COUNT_CAP) : next;
        entryPayloadChars = 0;
        for (const entry of entries) {
          entry.__payloadChars = entryPayloadCharsOf(entry);
          entryPayloadChars += entry.__payloadChars;
        }
        rebalanceEntries(true);
        delivery = nextDelivery;
        hydratedFromSession = true;
        running = false;
        runPhase = "idle";
        emitState({ delivery, hydratedFromSession: true, resetLog: true });
        return {
          ok: true,
          task: bundle?.meta?.task || "",
          entryCount: entries.length,
        };
      },
      async start(task, attachments = [], opts = {}) {
        // Fresh agent turn — never feed prior RESULT / transcript into the model.
        // Each RUN is a new UI session (no sealed-log bleed from the previous run).
        if (!(running && runPhase === "warming")) {
          beginWarming(task);
        } else {
          // Already warming from beginWarming — keep the log; refresh chrome.
          emitState({ phase: "warming" });
          updateChromeState();
        }
        try {
          await rpc("runTask", {
            ...(opts.previewEditId ? { previewEditId: opts.previewEditId } : {}),
            task,
            attachments,
            maxIterations: opts.maxIterations,
            maxRunTokens: opts.maxRunTokens,
            reasoning: opts.reasoning || { level: "mid", guidance: "" },
            researchStance: opts.researchStance || "auto",
            adaptiveTaskLoop: opts.adaptiveTaskLoop !== false,
            intentClarify: opts.intentClarify || "auto",
            brainJudgment: opts.brainJudgment || "auto",
            planMode: !!opts.planMode,
            goalMode: !!opts.goalMode,
            goalId: opts.goalId,
            evolveMode: !!opts.evolveMode,
            windowsDesktop: !!opts.windowsDesktop,
            fullAccessForRun: !!opts.fullAccessForRun,
            elevatedControl: !!opts.elevatedControl,
            nanoBanana: !!opts.nanoBanana,
            falMedia: !!opts.falMedia,
            scoutFront: !!opts.scoutFront,
            serveMemory: opts.serveMemory !== false,
            // RECALL: carry the prior run's receipt + audit-sealed state into this run.
            // Off means this run gets no prior-run recall at all (fresh-session default).
            allowHistoryImport: opts.allowHistoryImport === true,
          });
        } catch (err) {
          clearWarmingTimer();
          running = false;
          runPhase = "idle";
          scoutUi = null;
          setRunProgress({ mode: "idle", pct: 0, label: "idle" });
          pushEntry({
            type: "error",
            error: err instanceof Error ? err.message : String(err),
          });
          emitState({ phase: "idle", scout: null });
          updateChromeState();
          throw err;
        }
        emitState({ phase: runPhase });
      },
      steer(text) {
        rpc("steer", { text }).then((res) => {
          if (!res?.ok) notify("no active run to steer", { tone: "warn", title: "Steer" });
        }).catch((err) => notify(err.message, { tone: "error", title: "Steer" }));
      },
      cancel() {
        rpc("cancel").catch((err) => notify(err.message, { tone: "error", title: "Cancel" }));
      },
      /**
       * Explicit new session: abort any run, clear engine todos/steers,
       * wipe RUN log + delivery chrome. Workdir / memory / config stay.
       */
      async clearSession() {
        try {
          await rpc("clearSession");
        } catch (err) {
          notify(err instanceof Error ? err.message : String(err), {
            tone: "error",
            title: "New session",
          });
          return { ok: false };
        }
        entries = [];
        entryPayloadChars = 0;
        delivery = null;
        hydratedFromSession = false;
        running = false;
        runPhase = "idle";
        scoutUi = null;
        runBudgetIters = 0;
        runProgress = { mode: "idle", pct: 0, label: "idle" };
        sessionTokens = 0;
        resetRunMeters();
        resetReasoning();
        // A NEW session starts with an empty ask box: the previous session's draft is not this one's.
        this.clearComposeDraft();
        setMeters({});
        resetStage();
        emitState({
          delivery: null,
          hydratedFromSession: false,
          resetLog: true,
          phase: "idle",
          scout: null,
          progress: runProgress,
        });
        notify("Session cleared — workdir unchanged", { title: "New session" });
        return { ok: true };
      },
      handleEvent(event) {
        const d = event.data || {};
        switch (event.type) {
          case "run":
            clearWarmingTimer();
            resetRunMeters();
            running = true;
            runPhase = "running";
            delivery = null;
            runBudgetIters = Number(d.maxIterations) > 0 ? Number(d.maxIterations) : runBudgetIters;
            setRunProgress({
              mode: "running",
              pct: Math.max(runProgress.pct, 6),
              label: "running",
            });
            // Notify the UI so each run starts a fresh RESULT/ACTION/RUN block.
            // start() already cleared entries for this run.
            pushEntry({
              type: "run",
              task: d.task,
              attachmentMeta: Array.isArray(d.attachmentMeta) ? d.attachmentMeta : [],
            });
            emitState({ phase: "running" });
            updateChromeState();
            break;
          case "thought":
            coalesceThought(String(d.text ?? ""));
            break;
          case "tool_call":
            pushEntry({ type: "tool_call", tool: d.tool, args: d.args });
            if (runProgress.mode !== "scout") {
              const next = Math.min(88, Math.max(runProgress.pct, 10) + 3);
              setRunProgress({
                mode: "running",
                pct: next,
                label: `tool · ${String(d.tool || "work").slice(0, 28)}`,
              });
            }
            if (document.body.classList.contains("assistant-compact")) {
              setAssistantStatus(`tool: ${String(d.tool || "").slice(0, 72)}`);
            }
            break;
          case "tool_result":
            pushEntry({
              type: "tool_result",
              tool: d.tool,
              ok: d.ok !== false,
              output: d.output,
              error: d.error,
              diff: d.diff,
              checkpoint: d.checkpoint,
              items: d.items,
              done: d.done,
              total: d.total,
              summary: d.summary,
              path: d.path,
              title: d.title,
              preview: d.preview,
              images: Array.isArray(d.images) ? d.images : undefined,
              planId: d.planId,
              suggestPlanMode: d.suggestPlanMode,
              reason: d.reason,
              data: {
                path: d.path,
                title: d.title,
                preview: d.preview,
                id: d.planId,
                reason: d.reason,
                suggestPlanMode: d.suggestPlanMode,
              },
            });
            break;
          case "status":
            // Bench / distill progress is for SETUP panels — don't spam RUN log.
            if (d.bench || d.distill) break;
            if (d.projectRoot) {
              void refreshChrome();
              try {
                setRoute(currentRoute);
              } catch {
                /* ignore */
              }
              notify(`project root: ${d.projectRoot}`, {
                tone: "ok",
                title: "Project",
              });
            }
            if (d.scout) {
              const phase = String(d.phase || "start");
              pushEntry({
                type: "status",
                message: d.message || `scout ${phase}`,
                scout: true,
                phase,
              });
              const scoutPct =
                phase === "done"
                  ? 100
                  : phase === "handoff"
                    ? 92
                    : phase === "tool"
                      ? Math.min(85, Math.max(runProgress.pct, 45) + 6)
                      : phase === "swap"
                        ? 28
                        : phase === "front"
                          ? 22
                          : 18;
              scoutUi =
                phase === "done"
                  ? null
                  : {
                      phase,
                      message: String(d.message || "").slice(0, 160),
                    };
              setRunProgress({
                mode: phase === "done" ? "running" : "scout",
                pct: scoutPct,
                label:
                  phase === "done"
                    ? "running"
                    : String(d.message || `scout ${phase}`).slice(0, 48),
              });
              if (
                document.body.classList.contains("assistant-compact") &&
                d.message
              ) {
                setAssistantStatus(String(d.message).slice(0, 100));
              }
              break;
            }
            if (d.message) pushEntry({
              type: "status",
              message: d.message,
              ...(d.progressKey ? { progressKey: d.progressKey } : {}),
              ...(d.llamaConsole ? { llamaConsole: d.llamaConsole } : {}),
              ...(d.toolProgress ? { toolProgress: d.toolProgress } : {}),
            });
            setMeters(d);
            if (typeof d.iteration === "number" && d.iteration >= 0) {
              const maxI =
                Number(d.maxIterations) > 0
                  ? Number(d.maxIterations)
                  : runBudgetIters;
              if (maxI > 0) {
                runBudgetIters = maxI;
                const pct = Math.min(
                  92,
                  Math.max(8, Math.round(((d.iteration + 1) / maxI) * 100)),
                );
                setRunProgress({
                  mode: "running",
                  pct,
                  label: `iter ${d.iteration + 1}/${maxI}`,
                });
              } else if (runPhase === "running") {
                setRunProgress({
                  mode: "running",
                  pct: Math.max(runProgress.pct, 12),
                  label: d.message
                    ? String(d.message).slice(0, 40)
                    : "running",
                });
              }
            } else if (
              runPhase === "warming" &&
              /context compiled|llama|server|ready|warmup|warm/i.test(
                String(d.message || ""),
              )
            ) {
              setRunProgress({
                mode: "warming",
                pct: 0,
                label: "warming up",
              });
            }
            if (
              document.body.classList.contains("assistant-compact") &&
              d.message
            ) {
              setAssistantStatus(String(d.message).slice(0, 100));
            }
            break;
          case "permission":
            pushEntry({ type: "permission", state: d.state, tool: d.tool, summary: d.summary, decision: d.decision });
            break;
          case "error":
            clearWarmingTimer();
            pushEntry({ type: "error", error: d.error });
            running = false;
            runPhase = "idle";
            scoutUi = null;
            setRunProgress({ mode: "idle", pct: 0, label: "idle" });
            emitState({ phase: "idle", scout: null });
            updateChromeState();
            if (!d.cancelled) notify(String(d.error ?? "engine error"), { tone: "error", title: "Engine" });
            break;
          case "result": {
            clearWarmingTimer();
            running = false;
            runPhase = "idle";
            scoutUi = null;
            setRunProgress({ mode: "complete", pct: 100, label: "done" });
            delivery = d;
            pushEntry({
              type: "result",
              stopReason: d.stopReason,
              summary: d.summary,
              assessment: d.assessment,
              verified: d.verified,
              noWorkspaceChange: d.noWorkspaceChange,
              blocked: d.blocked,
              workspaceMutated: d.workspaceMutated,
              artifacts: Array.isArray(d.artifacts) ? d.artifacts : [],
              planMode: !!d.planMode,
              planWritten: !!d.planWritten,
              planPath: d.planPath,
              planTitle: d.planTitle,
              goalMode: !!d.goalMode,
              goalId: d.goalId,
              goalStatus: d.goalStatus,
              reasoning: d.reasoning,
            });
            const total = (d.usage?.prompt || 0) + (d.usage?.completion || 0);
            setMeters({ tokens: { total: total || runTokens } });
            sessionTokens += runTokens;
            // Keep the last reading on screen until a new run begins.
            runTokens = 0;
            const okDone = d.stopReason === "finished";
            const degraded = d.stopReason === "budget" || d.stopReason === "incomplete";
            setStage(okDone ? "success" : (degraded ? "degraded" : "error"),
              { terminal: true, ok: okDone });
            const tones = {
              finished: "ok", cancelled: "warn", budget: "warn",
              incomplete: "warn", error: "error",
            };
            notify(String(d.summary ?? "").slice(0, 220) || d.stopReason,
              { tone: tones[d.stopReason] || "warn", title: `Run ${d.stopReason}` });
            emitState({ delivery: d, phase: "idle", scout: null });
            updateChromeState();
            window.setTimeout(() => {
              if (!running && runProgress.mode === "complete") {
                setRunProgress({ mode: "idle", pct: 0, label: "idle" });
              }
            }, 1000);
            if (document.body.classList.contains("assistant-compact")) {
              const summary = String(d.summary || d.stopReason || "").trim();
              assistantLastSummary = summary;
              const okDone = d.stopReason === "finished";
              const speakable =
                okDone ||
                d.stopReason === "budget" ||
                d.stopReason === "incomplete";
              setAssistantStatus(
                okDone
                  ? `Done: ${summary.slice(0, 100)}`
                  : `${d.stopReason}: ${summary.slice(0, 80)}`,
              );
              if (okDone) {
                assistantDoneVisible = true;
                const doneBtn = $("#assistantDone");
                if (doneBtn) doneBtn.hidden = false;
              }
              // TTS: final responses only — never tool/status/thought chatter.
              if (speakable && summary) void speakAssistantSummary(summary);
              // Result → speech bubble; site/preview → live sandbox (auto-reloads on writes).
              if (speakable && window.ClaspViewer) {
                window.ClaspViewer.present(
                  {
                    summary,
                    stopReason: d.stopReason,
                    artifacts: Array.isArray(d.artifacts) ? d.artifacts : [],
                  },
                  { auto: true },
                );
              }
              // DONE chip only — no sheet covering the mascot by default.
              if (okDone) {
                assistantDoneVisible = true;
                const doneBtn = $("#assistantDone");
                if (doneBtn) doneBtn.hidden = false;
              }
            }
            break;
          }
          default:
            break; // token events: stream volume — footer covers it
        }
        // Chrome state is painted on the same batched frame as the mascot/stage update.
        queueChrome(event.mascotActivity, {
          stickyMs: Number(event.mascotStickyMs || 0),
          status: event.mascotStatus,
        });
      },
    };
  })();

  // --- permission round-trip ----------------------------------------------------

  let permissionOpen = false;

  async function openPermissionGate(event) {
    if (permissionOpen) return;
    permissionOpen = true;
    try {
      const decision = await permissionDialog({
        tool: event.data.tool,
        summary: event.data.summary,
        reason: event.data.reason,
        choices: event.data.choices,
        title: event.data.title,
        detail: event.data.detail,
        explicit: event.data.explicit,
      });
      if (!decision) return; // gate resolved elsewhere — nothing to send
      await rpc("permissionRespond", { id: event.data.id, decision });
    } catch (err) {
      notify(err.message, { tone: "error", title: "Permission" });
    } finally {
      permissionOpen = false;
    }
  }

  // --- engine event bus ---------------------------------------------------------

  function handleEngineEvent(event) {
    if (!event || !event.type) return;
    // Mascot mirrors the engine's canonical annotation. Batched to one frame: a burst of token
    // deltas can only ever show its LAST state (see queueChrome).
    queueChrome(event.mascotActivity, {
      stickyMs: Number(event.mascotStickyMs || 0),
      retrigger: ["success", "error"].includes(event.mascotActivity) && event.type === "result",
      status: event.mascotStatus,
    });
    if (event.type === "run") {
      window.ClaspViewer?.resetReasoningCue?.();
      // New agent turn: the IDE REASONING view starts from a clean transcript.
      runController.pushReasoning({ reset: true });
    } else if (event.type === "reasoning") {
      // First successful reasoning stream chunk → cue VIEW.
      if (event.data?.text) window.ClaspViewer?.notifyReasoningStreaming?.();
      runController.pushReasoning({
        text: String(event.data?.text || ""),
        final: event.data?.final === true,
      });
    }
    if (event.type === "error") runController.pushReasoning({ final: true });
    if (event.type === "permission" && event.data?.state === "requested") {
      void openPermissionGate(event);
    }
    if (event.type === "permission" && event.data?.state === "resolved" && permissionOpen) {
      // Another client answered; close quietly.
      if (permissionDialog.forceClose) permissionDialog.forceClose();
      permissionOpen = false;
    }
    runController.handleEvent(event);
  }

  // --- router --------------------------------------------------------------------

  const ROUTES = ["run", "memory", "skills", "standards", "sessions", "setup"];
  let currentRoute = "";
  let leaveHooks = [];

  const ctx = {
    rpc,
    run: runController,
    mascot,
    refreshChrome,
    changeProjectFolder,
    openProjectInExplorer,
    go(route) { setRoute(route); },
    onLeave(fn) { leaveHooks.push(fn); },
    /** Enter/exit MCP mascot HUD (window shrink + overlay). */
    async setMcpHud(enabled) {
      return setMcpHud(!!enabled);
    },
    isMcpHud() {
      return document.body.classList.contains("mcp-compact");
    },
    async setAssistantHud(enabled) {
      return setAssistantHud(!!enabled);
    },
    isAssistantHud() {
      return document.body.classList.contains("assistant-compact");
    },
    assistantSubmitTask(task) {
      return assistantSubmitTask(String(task || "").trim());
    },
  };

  let mcpHudBusy = false;
  let mcpHudCopyOff = null;
  let assistantHudBusy = false;
  let assistantHudCopyOff = null;
  let assistantVoiceSession = null;
  let assistantLastSummary = "";
  let assistantDoneVisible = false;
  let assistantMicCancelTimer = 0;
  let assistantMicCancelArmed = false;
  let assistantMicPtr = null;
  let assistantTtsOn = false;
  let assistantTtsQueue = [];
  let assistantTtsPlaying = false;
  let assistantTtsAudio = null;
  let assistantTtsPrefsCache = null;

  // --- IDE mode bridge (window.ClaspApp) --------------------------------------
  // src/renderer/ide/* is a sibling workbench shell. It must drive the SAME run
  // controller, project switch and permission handling as the classic screens —
  // it never gets a second engine loop. IDE mode also listens for project
  // changes so its explorer/git/editor re-root when the folder changes here.
  const projectChangeSubs = new Set();
  window.ClaspApp = {
    version: 1,
    refreshChrome,
    run: {
      start: (task, attachments = [], opts = {}) => runController.start(task, attachments, opts),
      cancel: () => runController.cancel(),
      steer: (text) => runController.steer(text),
      isRunning: () => runController.isRunning(),
      getPhase: () => runController.getPhase(),
      clearSession: () => runController.clearSession(),
      getEntries: () => runController.getEntries(),
      onState: (cb) => runController.onState(cb),
      onEntry: (cb) => runController.onEntry(cb),
      /** IDE middle REASONING view / split: live provider reasoning stream. */
      onReasoning: (cb) => runController.onReasoning(cb),
      getReasoning: () => runController.getReasoning(),
    },
    project: {
      change: () => changeProjectFolder(),
      async root() {
        try {
          const state = await rpc("getState");
          return state.projectRoot || "";
        } catch {
          return "";
        }
      },
      onChange(cb) {
        projectChangeSubs.add(cb);
        return () => projectChangeSubs.delete(cb);
      },
    },
    go: (route) => setRoute(route),
    /**
     * Long-run memory diagnostics (read-only, cheap). The UI log is budgeted
     * (see runController's retained-log memory block); the main process owns the
     * authoritative evidence/ledger. `diagnostics()` joins both halves so a
     * sluggish big-task session can be attributed instead of guessed at:
     *   window.ClaspApp.diagnostics().then(console.log)
     */
    uiStats() {
      let domNodes = 0;
      try {
        domNodes = document.getElementsByTagName("*").length;
      } catch {
        domNodes = 0;
      }
      return {
        log: runController.getLogStats(),
        domNodes,
        heap: typeof performance !== "undefined" && performance.memory
          ? {
              used: performance.memory.usedJSHeapSize,
              total: performance.memory.totalJSHeapSize,
              limit: performance.memory.jsHeapSizeLimit,
            }
          : null,
        url: location.href,
      };
    },
    async diagnostics() {
      let main = null;
      try {
        main = await rpc("memoryDiagnostics");
      } catch (error) {
        main = { error: error instanceof Error ? error.message : String(error) };
      }
      return { main, ui: window.ClaspApp.uiStats(), at: new Date().toISOString() };
    },
  };

  // Preview edits share the ordinary run controller and its event subscribers.
  // An explicit Send must never submit or clear an unrelated composer draft,
  // its attachments, or one-shot permissions the user selected for another task.
  window.clasp?.onPreviewEdit?.(async ({ id, action, projectRoot, runId, text, expiresAt }) => {
    const config = action === "run" ? await rpc("getConfig") : null;
    const state = await rpc("getState");
    if (Date.now() >= expiresAt || state.projectRoot !== projectRoot ||
        (state.runId || "") !== runId || !!state.running !== !!runId ||
        (!runId && runController.isRunning())) {
      return { ok: false, error: "The workspace or run changed. Check the preview and try again." };
    }
    const ide = window.ClaspIDE?.api?.isEnabled?.() === true;
    if (action === "draft") {
      let field;
      if (document.body.classList.contains("assistant-compact") && !runId) {
        setAssistantComposeOpen(true);
        field = $("#assistantComposeInput");
      } else if (document.body.matches(".assistant-compact,.mcp-compact")) {
        return { ok: false, error: "Expand CLASP to insert this draft." };
      } else if (ide) {
        window.ClaspIDE.api.runtime?.mods?.agent?.focus?.();
        field = $("#ideAgentPane .ag-input");
      } else {
        if (!$("#taskInput")) setRoute("run");
        field = $(runId ? "#runSteerInput" : "#taskInput");
      }
      if (!field || field.disabled || field.readOnly) return { ok: false, error: "Open the composer and try again." };
      if (runId && field.value.length + (field.value ? 2 : 0) + text.length > 8000) {
        return { ok: false, error: "The combined steering draft would exceed 8,000 characters. Shorten it or select fewer changes." };
      }
      const singleLine = field.tagName === "INPUT";
      if (field.value) field.value += singleLine ? " " : "\n\n";
      field.value += singleLine ? text.replace(/[\r\n]+/g, " ") : text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      return { ok: true };
    }
    if (action === "steer") {
      const result = await rpc("steer", { text, previewEditId: id });
      if (!result?.ok) return { ok: false, error: result?.error || "The selected run no longer accepts edits." };
      return { ok: true };
    }
    if (action !== "run") return { ok: false, error: "Unknown preview action." };
    const pref = key => localStorage.getItem("clasp.run." + key);
    await runController.start(text, [], {
      previewEditId: id,
      planMode: ide ? localStorage.getItem("clasp.ide.agent.plan") === "1" : pref("planMode") === "1",
      serveMemory: pref("capsules") !== "0",
      reasoning: config?.reasoning,
      maxIterations: Number(pref("budget")) || config?.maxIterations || 60,
      maxRunTokens: pref("tokNoCap") === "0" ? Number(pref("maxRunTokens")) || 1000000 : 0,
      researchStance: pref("research") || config?.researchStance,
      intentClarify: pref("intent") || config?.intentClarify,
      brainJudgment: pref("brain") || config?.brainJudgment,
    });
    return { ok: true };
  });

  function paintMcpHudCopy(copy) {
    const title = $("#mcpHudTitle");
    const line = $("#mcpHudLine");
    if (title) title.textContent = copy?.title || "MCP";
    if (line) {
      const raw = String(copy?.sentence || copy?.status || "Bridge idle");
      line.textContent = raw;
      line.title = raw;
    }
  }

  function paintAssistantHudCopy(copy) {
    const title = $("#assistantHudTitle");
    const line = $("#assistantHudLine");
    const status = String(copy?.status || copy?.title || "ASSISTANT").trim();
    const sentence = String(copy?.sentence || "").trim();
    if (title) title.textContent = status || "ASSISTANT";
    if (line) {
      // Avoid READY / Ready echo — only show sentence when it adds info.
      const raw = sentence && sentence.toLowerCase() !== status.toLowerCase()
        ? sentence
        : "";
      line.textContent = raw;
      line.title = raw;
      line.hidden = !raw;
    }
  }

  function setAssistantStatus(text) {
    const line = $("#assistantHudLine");
    if (line) {
      const raw = String(text || "").trim();
      line.textContent = raw;
      line.title = raw;
      line.hidden = !raw;
    }
  }

  function setAssistantMicUi(state, label) {
    const btn = $("#assistantMic");
    const lab = $("#assistantMicLabel");
    if (!btn) return;
    btn.classList.toggle("is-listening", state === "listening");
    btn.classList.toggle("is-pressed", state === "pressed");
    btn.classList.toggle("is-cancel", state === "cancel");
    btn.classList.toggle("is-sent", state === "sent");
    btn.setAttribute("aria-pressed", state === "listening" || state === "pressed" ? "true" : "false");
    if (lab && label != null) lab.textContent = label;
    if (state === "cancel") {
      btn.title = "Cancel — tap within 2s";
    } else if (state === "listening" || state === "pressed") {
      btn.title = "Release to send · or tap again to send";
    } else {
      btn.title = "Hold to talk · click to talk, click to send";
    }
  }

  function clearAssistantMicCancelArm() {
    assistantMicCancelArmed = false;
    if (assistantMicCancelTimer) {
      window.clearTimeout(assistantMicCancelTimer);
      assistantMicCancelTimer = 0;
    }
    const btn = $("#assistantMic");
    if (btn && !assistantVoiceSession) {
      setAssistantMicUi("idle", "MIC");
    }
  }

  function armAssistantMicCancel() {
    assistantMicCancelArmed = true;
    if (assistantMicCancelTimer) window.clearTimeout(assistantMicCancelTimer);
    setAssistantMicUi("cancel", "CANCEL");
    const btn = $("#assistantMic");
    if (btn) {
      btn.classList.remove("is-sent");
      // retrigger sent→cancel pop
      void btn.offsetWidth;
      btn.classList.add("is-sent");
    }
    assistantMicCancelTimer = window.setTimeout(() => {
      assistantMicCancelArmed = false;
      assistantMicCancelTimer = 0;
      if (!assistantVoiceSession) setAssistantMicUi("idle", "MIC");
    }, 2000);
  }

  function cancelAssistantStage(reason) {
    const msg = reason || "Cancelled";
    if (assistantVoiceSession) {
      try {
        (assistantVoiceSession.cancel || assistantVoiceSession.stop)?.();
      } catch {
        /* ignore */
      }
      assistantVoiceSession = null;
    }
    if (runController.isRunning()) {
      runController.cancel();
    }
    try {
      window.speechSynthesis?.cancel?.();
    } catch {
      /* ignore */
    }
    clearAssistantTtsQueue(true);
    clearAssistantMicCancelArm();
    setAssistantDoneSheet(false);
    assistantDoneVisible = false;
    const doneBtn = $("#assistantDone");
    if (doneBtn) doneBtn.hidden = true;
    setAssistantStatus(msg);
    setAssistantMicUi("idle", "MIC");
    const btn = $("#assistantMic");
    if (btn) {
      btn.classList.add("is-cancel-flash");
      window.setTimeout(() => btn.classList.remove("is-cancel-flash"), 420);
    }
  }

  function setAssistantVoiceSheet(open, text) {
    const sheet = $("#assistantVoiceSheet");
    const ta = $("#assistantVoiceText");
    if (!sheet) return;
    if (ta && text != null) {
      ta.value = String(text || "");
      ta.style.height = "auto";
      const max = 160;
      ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 48), max)}px`;
    }
    if (open) {
      setAssistantComposeOpen(false);
      setAssistantDoneSheet(false);
      sheet.hidden = false;
      requestAnimationFrame(() => sheet.classList.add("is-open"));
      ta?.focus();
    } else {
      sheet.classList.remove("is-open");
      window.setTimeout(() => {
        if (!sheet.classList.contains("is-open")) sheet.hidden = true;
      }, 260);
    }
  }

  function startAssistantListening(opts = {}) {
    const holdMode = !!opts.holdMode;
    const Voice = window.AssistantVoice;
    if (!Voice) {
      setAssistantStatus("voice module missing");
      return null;
    }
    if (assistantVoiceSession) {
      try {
        (assistantVoiceSession.cancel || assistantVoiceSession.stop)?.();
      } catch {
        /* ignore */
      }
      assistantVoiceSession = null;
    }
    clearAssistantMicCancelArm();
    setAssistantDoneSheet(false);
    setAssistantVoiceSheet(false);
    const session = Voice.start({
      onPartial: (t) => {
        const s = String(t || "");
        if (/transcrib/i.test(s)) setAssistantStatus(s.slice(0, 80));
        else setAssistantStatus(`… ${s.slice(0, 80)}`);
      },
      onFinal: (t) => {
        assistantVoiceSession = null;
        const text = String(t || "").trim();
        if (!text) {
          clearAssistantMicCancelArm();
          setAssistantStatus("no speech heard");
          setAssistantMicUi("idle", "MIC");
          return;
        }
        setAssistantMicUi("idle", "MIC");
        setAssistantStatus("Confirm ask");
        setAssistantVoiceSheet(true, text);
      },
      onError: (msg) => {
        assistantVoiceSession = null;
        clearAssistantMicCancelArm();
        setAssistantStatus(msg);
        setAssistantMicUi("idle", "MIC");
      },
      onEnd: () => {
        if (assistantVoiceSession) assistantVoiceSession = null;
        if (!assistantMicCancelArmed) setAssistantMicUi("idle", "MIC");
      },
    });
    if (session.error) {
      setAssistantStatus(session.error);
      setAssistantMicUi("idle", "MIC");
      return null;
    }
    assistantVoiceSession = session;
    setAssistantMicUi(holdMode ? "pressed" : "listening", holdMode ? "HOLD" : "LISTEN");
    setAssistantStatus(
      holdMode ? "Hold… release to send" : "Listening… tap MIC to send",
    );
    return session;
  }

  function commitAssistantListening() {
    const session = assistantVoiceSession;
    if (!session) return;
    setAssistantStatus("Recognizing…");
    setAssistantMicUi("sent", "…");
    try {
      if (session.commit) session.commit();
      else session.stop?.();
    } catch (err) {
      clearAssistantMicCancelArm();
      setAssistantStatus(err.message || "mic commit failed");
      setAssistantMicUi("idle", "MIC");
    }
  }

  function setAssistantComposeOpen(open) {
    const bar = $("#assistantComposeBar");
    if (!bar) return;
    if (open) {
      bar.hidden = false;
      requestAnimationFrame(() => bar.classList.add("is-open"));
      $("#assistantComposeInput")?.focus();
    } else {
      bar.classList.remove("is-open");
      window.setTimeout(() => {
        if (!bar.classList.contains("is-open")) bar.hidden = true;
      }, 260);
    }
  }

  function setAssistantDoneSheet(open, summary) {
    const sheet = $("#assistantDoneSheet");
    const sum = $("#assistantDoneSummary");
    const doneBtn = $("#assistantDone");
    if (sum && summary != null) sum.textContent = String(summary || "");
    if (doneBtn) doneBtn.hidden = !open && !assistantDoneVisible;
    if (open) {
      assistantDoneVisible = true;
      if (doneBtn) doneBtn.hidden = false;
      if (sheet) sheet.hidden = false;
    } else if (sheet) {
      sheet.hidden = true;
    }
  }

  function paintAssistantTtsToggle() {
    const btn = $("#assistantTtsToggle");
    if (!btn) return;
    btn.classList.toggle("is-on", !!assistantTtsOn);
    btn.classList.toggle("is-speaking", !!assistantTtsPlaying && !!assistantTtsOn);
    btn.setAttribute("aria-pressed", assistantTtsOn ? "true" : "false");
    btn.title = assistantTtsOn
      ? "TTS on — final responses only (tap to mute)"
      : "TTS off — tap to speak final responses";
  }

  function clearAssistantTtsQueue(stopPlayback) {
    assistantTtsQueue = [];
    if (stopPlayback) {
      try {
        window.speechSynthesis?.cancel?.();
      } catch {
        /* ignore */
      }
      if (assistantTtsAudio) {
        try {
          assistantTtsAudio.pause();
          assistantTtsAudio.src = "";
        } catch {
          /* ignore */
        }
        assistantTtsAudio = null;
      }
      assistantTtsPlaying = false;
      paintAssistantTtsToggle();
      mascot.setTalking(false);
    }
  }

  function responseTextForTts(text) {
    // Final user-facing copy only — strip runaway whitespace, keep it speakable.
    return String(text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 800);
  }

  function enqueueAssistantResponseSpeech(text) {
    if (!assistantTtsOn) return;
    if (!document.body.classList.contains("assistant-compact")) return;
    const t = responseTextForTts(text);
    if (!t) return;
    assistantTtsQueue.push(t);
    void drainAssistantTtsQueue();
  }

  async function playAssistantTtsUtterance(text, prefs) {
    const engine = prefs?.ttsEngine || "native";
    const rateRaw = Number(prefs?.ttsRate);
    const rate = Number.isFinite(rateRaw)
      ? Math.min(2, Math.max(0.5, rateRaw))
      : 1;
    if (engine === "native") {
      if (!window.speechSynthesis) throw new Error("native TTS unavailable");
      await new Promise((resolve, reject) => {
        const u = new SpeechSynthesisUtterance(text);
        u.rate = rate;
        if (prefs?.ttsNativeVoice) {
          const voices = window.speechSynthesis.getVoices() || [];
          const hit = voices.find(
            (v) => v.voiceURI === prefs.ttsNativeVoice || v.name === prefs.ttsNativeVoice,
          );
          if (hit) u.voice = hit;
        }
        u.onend = () => resolve();
        u.onerror = () => resolve(); // don't kill the queue on a single utterance glitch
        try {
          // Do NOT cancel — queue organically behind anything already speaking.
          window.speechSynthesis.speak(u);
        } catch (err) {
          reject(err);
        }
      });
      return;
    }
    if (engine === "local") {
      throw new Error("local TTS not installed");
    }
    const res = await rpc("assistantSpeak", { text });
    if (!res?.ok) throw new Error(res?.error || "TTS failed");
    if (res.engine === "gemini" && res.audioBase64) {
      const mime = res.mimeType || "audio/wav";
      await window.UI.playAudioBase64(res.audioBase64, mime, {
        playbackRate: rate,
        onAudio: (a) => {
          assistantTtsAudio = a;
        },
      });
      assistantTtsAudio = null;
    }
  }

  async function drainAssistantTtsQueue() {
    if (assistantTtsPlaying) return;
    assistantTtsPlaying = true;
    paintAssistantTtsToggle();
    mascot.setTalking(true);
    try {
      while (assistantTtsOn && assistantTtsQueue.length) {
        const next = assistantTtsQueue.shift();
        let prefs = assistantTtsPrefsCache;
        try {
          prefs = await rpc("getAssistantPrefs");
          assistantTtsPrefsCache = prefs;
        } catch {
          /* use cache */
        }
        if (!assistantTtsOn) break;
        try {
          await playAssistantTtsUtterance(next, prefs || { ttsEngine: "native" });
        } catch (err) {
          setAssistantStatus(err.message || "TTS failed");
          break;
        }
      }
    } finally {
      assistantTtsPlaying = false;
      paintAssistantTtsToggle();
      mascot.setTalking(false);
    }
  }

  async function setAssistantTtsOn(on, { persist = true } = {}) {
    assistantTtsOn = !!on;
    paintAssistantTtsToggle();
    if (!assistantTtsOn) clearAssistantTtsQueue(true);
    if (persist) {
      try {
        const prefs = await rpc("saveAssistantPrefs", { ttsSpeakOnDone: assistantTtsOn });
        assistantTtsPrefsCache = prefs;
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "TTS" });
      }
    }
  }

  async function speakAssistantSummary(text) {
    // Only final responses — callers must not pass status/tool chatter.
    enqueueAssistantResponseSpeech(text);
  }

  async function assistantSubmitTask(task) {
    const t = String(task || "").trim();
    if (!t) {
      setAssistantStatus("empty task");
      return { ok: false, error: "empty task" };
    }
    if (runController.isRunning()) {
      setAssistantStatus("busy — stop or wait");
      return { ok: false, error: "busy" };
    }
    setAssistantComposeOpen(false);
    setAssistantDoneSheet(false);
    assistantDoneVisible = false;
    const doneBtn = $("#assistantDone");
    if (doneBtn) doneBtn.hidden = true;
    setAssistantStatus(`Running: ${t.slice(0, 80)}`);
    try {
      let cfg = {};
      try {
        cfg = await rpc("getConfig");
      } catch {
        /* defaults */
      }
      await runController.start(t, [], {
        maxIterations: cfg?.maxIterations,
        reasoning: cfg?.reasoning || { level: "mid", guidance: "" },
        researchStance: cfg?.researchStance || "auto",
        adaptiveTaskLoop: cfg?.adaptiveTaskLoop === true,
        intentClarify: cfg?.intentClarify || "auto",
        brainJudgment: cfg?.brainJudgment || "auto",
        planMode: false,
        goalMode: false,
        serveMemory: true,
      });
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAssistantStatus(msg);
      notify(msg, { tone: "error", title: "Assistant" });
      return { ok: false, error: msg };
    }
  }

  async function setAssistantHud(enabled) {
    if (assistantHudBusy) return { ok: false, busy: true };
    assistantHudBusy = true;
    const hud = $("#assistantHud");
    const art = $("#assistantHudArt");
    try {
      if (enabled) {
        // Own the compact window — exit MCP HUD UI (leave bridge if running).
        if (document.body.classList.contains("mcp-compact")) {
          await setMcpHud(false);
          if (document.body.classList.contains("mcp-compact")) {
            document.body.classList.remove("mcp-compact");
            const mcpEl = $("#mcpHud");
            if (mcpEl) mcpEl.hidden = true;
          }
        }
        document.body.classList.add("assistant-compact");
        if (hud) hud.hidden = false;
        if (art) mascot.mount(art, { compact: false });
        if (assistantHudCopyOff) {
          try {
            assistantHudCopyOff();
          } catch {
            /* ignore */
          }
        }
        assistantHudCopyOff = mascot.onCopy(paintAssistantHudCopy);
        paintAssistantHudCopy(mascot.getCopy());
        setAssistantStatus("Ready");
        try {
          await rpc("saveAssistantPrefs", { assistantModeEnabled: true });
        } catch {
          /* ignore */
        }
        window.dispatchEvent(new CustomEvent("clasp:assistant-changed", { detail: { enabled: true } }));
        const prefs = await rpc("getAssistantPrefs").catch(() => null);
        assistantTtsPrefsCache = prefs;
        await setAssistantTtsOn(!!prefs?.ttsSpeakOnDone, { persist: false });
        if (prefs?.ttsEngine === "local") {
          setAssistantStatus("local TTS not installed");
        }
        const win = await rpc("setWindowCompact", { compact: true, profile: "assistant" });
        if (win && win.ok === false && win.error) {
          notify(win.error, { tone: "warn", title: "Assistant" });
        }
        return { ok: true, compact: true };
      }
      if (assistantVoiceSession?.stop || assistantVoiceSession?.cancel) {
        try {
          (assistantVoiceSession.cancel || assistantVoiceSession.stop)?.();
        } catch {
          /* ignore */
        }
        assistantVoiceSession = null;
      }
      clearAssistantMicCancelArm();
      clearAssistantTtsQueue(true);
      setAssistantVoiceSheet(false);
      setAssistantComposeOpen(false);
      setAssistantDoneSheet(false);
      document.body.classList.remove("assistant-compact");
      if (hud) hud.hidden = true;
      if (assistantHudCopyOff) {
        try {
          assistantHudCopyOff();
        } catch {
          /* ignore */
        }
      }
      assistantHudCopyOff = null;
      try {
        await rpc("saveAssistantPrefs", { assistantModeEnabled: false });
      } catch {
        /* ignore */
      }
      window.dispatchEvent(new CustomEvent("clasp:assistant-changed", { detail: { enabled: false } }));
      const win = await rpc("setWindowCompact", { compact: false });
      const face = $("#mascotFace");
      if (face) mascot.mount(face, { compact: true });
      if (win && win.ok === false && win.error) {
        notify(win.error, { tone: "warn", title: "Assistant" });
      }
      return { ok: true, compact: false };
    } finally {
      assistantHudBusy = false;
    }
  }

  async function setMcpHud(enabled) {
    if (mcpHudBusy) return { ok: false, busy: true };
    mcpHudBusy = true;
    const hud = $("#mcpHud");
    const art = $("#mcpHudArt");
    try {
      if (enabled) {
        if (document.body.classList.contains("assistant-compact")) {
          await setAssistantHud(false);
          if (document.body.classList.contains("assistant-compact")) {
            document.body.classList.remove("assistant-compact");
            const aEl = $("#assistantHud");
            if (aEl) aEl.hidden = true;
          }
        }
        document.body.classList.add("mcp-compact");
        const mcpStatus = await rpc("getMcpStatus").catch(() => null);
        const fullControl = !!mcpStatus?.fullControl;
        document.body.classList.toggle("mcp-full-control", fullControl);
        const fullBadge = $("#mcpHudFullControl");
        if (fullBadge) fullBadge.hidden = !fullControl;
        if (hud) hud.hidden = false;
        if (art) mascot.mount(art, { compact: false });
        if (mcpHudCopyOff) { try { mcpHudCopyOff(); } catch { /* ignore */ } }
        mcpHudCopyOff = mascot.onCopy(paintMcpHudCopy);
        paintMcpHudCopy(mascot.getCopy());
        const win = await rpc("setWindowCompact", { compact: true, profile: "mcp" });
        if (win && win.ok === false && win.error) {
          notify(win.error, { tone: "warn", title: "MCP HUD" });
        }
        return { ok: true, compact: true };
      }
      document.body.classList.remove("mcp-compact");
      document.body.classList.remove("mcp-full-control");
      if (hud) hud.hidden = true;
      if (mcpHudCopyOff) { try { mcpHudCopyOff(); } catch { /* ignore */ } }
      mcpHudCopyOff = null;
      const win = await rpc("setWindowCompact", { compact: false });
      // Remount topbar face — compact mount may have been the only live record.
      const face = $("#mascotFace");
      if (face) mascot.mount(face, { compact: true });
      if (win && win.ok === false && win.error) {
        notify(win.error, { tone: "warn", title: "MCP HUD" });
      }
      return { ok: true, compact: false };
    } finally {
      mcpHudBusy = false;
    }
  }

  async function stopMcpFromHud() {
    const btn = $("#mcpHudStop");
    if (btn) btn.disabled = true;
    try {
      await rpc("setMcpServer", { enabled: false });
      await setMcpHud(false);
      notify("MCP off — full window restored", { tone: "ok", title: "MCP" });
      // Refresh RUN/SETUP toggles if those screens remount later via getConfig.
      window.dispatchEvent(new CustomEvent("clasp:mcp-changed", { detail: { enabled: false } }));
    } catch (err) {
      notify(err.message || String(err), { tone: "error", title: "MCP" });
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function setRoute(route) {
    // Mascot studio lives inside Setup now.
    if (route === "mascot") route = "setup";
    if (!ROUTES.includes(route)) route = "run";
    for (const fn of leaveHooks) { try { fn(); } catch { /* screen cleanup */ } }
    leaveHooks = [];
    currentRoute = route;
    document.querySelectorAll("#nav button[data-screen]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.screen === route);
    });
    const btn = $(`#nav button[data-screen="${route}"]`);
    $("#routeIndex").textContent = btn?.dataset.index ?? "01";
    $("#routeName").textContent = (btn?.textContent || route).toUpperCase();
    const screen = $("#screen");
    screen.classList.remove("screen-enter");
    void screen.offsetWidth;
    screen.classList.add("screen-enter");
    window.Screens[route](screen, ctx);
    screen.focus({ preventScroll: true });
  }

  // --- boot -----------------------------------------------------------------------

  function applyMotionPrefs() {
    try {
      const motion = localStorage.getItem("clasp.motion");
      if (["full", "reduced", "off"].includes(motion)) document.body.dataset.motion = motion;
      const intensity = localStorage.getItem("clasp.intensity");
      if (intensity) document.documentElement.style.setProperty("--clasp-intensity", intensity);
      const scale = localStorage.getItem("clasp.ui.scale");
      if (["comfortable", "default", "compact"].includes(scale)) {
        document.documentElement.dataset.uiScale = scale;
      } else {
        document.documentElement.dataset.uiScale = "comfortable";
      }
    } catch { /* private mode */ }
  }

  // --- GitHub Releases update notice -----------------------------------------
  // The installer owns update vs fresh detection; this client only discovers a
  // newer release, tells the user, and (after confirmation) downloads + launches
  // that installer. It never installs silently.
  let updateInfo = null;
  let updateBusy = false;
  async function refreshUpdateNotice({ manual = false } = {}) {
    const chip = $("#updateChip");
    try {
      const settings = await rpc("getUpdateSettings");
      if (!manual && settings?.autoCheck !== true) {
        if (chip) chip.hidden = true;
        return;
      }
      const info = await rpc("updateCheck", { force: manual });
      const alreadyShown = updateInfo?.latestVersion === info?.latestVersion && updateInfo?.available;
      if (!manual && !info?.ok) return;
      updateInfo = info || null;
      if (info?.available) {
        if (chip) {
          chip.hidden = false;
          chip.textContent = `UPDATE v${info.latestVersion}`;
          chip.title = `Review CLASP ${info.latestVersion}. You have ${info.currentVersion}.`;
        }
        if (manual || !alreadyShown) notify(`CLASP ${info.latestVersion} is available. Select Update to see what’s new.`, {
          tone: "warn",
          title: "UPDATE AVAILABLE",
          timeout: 9000,
        });
      } else {
        if (chip) chip.hidden = true;
        if (manual) {
          notify(info?.ok === false
            ? (info?.error || "Could not check for updates")
            : `CLASP ${info?.currentVersion || ""} is up to date`, {
            tone: info?.ok === false ? "error" : "ok",
            title: "UPDATES",
          });
        }
      }
    } catch (error) {
      if (manual) notify(error?.message || String(error), { tone: "error", title: "UPDATES" });
    }
  }
  async function installAvailableUpdate() {
    if (updateBusy) return;
    if (!updateInfo?.available) {
      await refreshUpdateNotice({ manual: true });
      return;
    }
    updateBusy = true;
    try {
      await window.ClaspUpdates.show(updateInfo);
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "UPDATES" });
    } finally { updateBusy = false; }
  }

  window.addEventListener("DOMContentLoaded", () => {
    applyMotionPrefs();
    mascot.mount($("#mascotFace"), { compact: true });
    document.querySelectorAll("#nav button[data-screen]").forEach((btn) => {
      btn.addEventListener("click", () => setRoute(btn.dataset.screen));
    });
    $("#cwd")?.addEventListener("click", () => void changeProjectFolder());
    $("#stopRun")?.addEventListener("click", () => {
      if (!runController.isRunning()) return;
      runController.cancel();
      if (permissionOpen && permissionDialog.forceClose) {
        permissionDialog.forceClose();
        permissionOpen = false;
      }
      notify("Stopping run…", { tone: "warn", title: "Cancel" });
    });
    $("#mcpHudStop")?.addEventListener("click", () => void stopMcpFromHud());
    $("#assistantTtsToggle")?.addEventListener("click", () => {
      void setAssistantTtsOn(!assistantTtsOn, { persist: true });
    });
    window.addEventListener("clasp:assistant-tts", (ev) => {
      void setAssistantTtsOn(!!ev.detail?.on, { persist: false });
    });
    window.ClaspViewer?.bindUi?.();
    /** The steer note briefly flashes when a Live inspect tag lands in it. */
    const flashSteerTagged = () => {
      const row = document.querySelector(".run-steer-row");
      if (!row) return;
      row.classList.remove("steer-tagged");
      void row.offsetWidth;
      row.classList.add("steer-tagged");
      window.setTimeout(() => row.classList.remove("steer-tagged"), 900);
    };
    window.ClaspViewer?.setTagTaskHandler?.((line) => {
      const tag = String(line || "").trim();
      if (!tag) return;
      /**
       * Live inspect tags go where the user is working: an armed STEER note first (focus it, then
       * click elements in the Live window — the highlight stays on), then the compact assistant box,
       * then the ask box. Routing and insertion live in live-tag.js so both are testable.
       */
      const receipt = window.ClaspLiveTag?.apply?.(document, tag);
      if (!receipt || !receipt.ok) {
        notify(receipt?.reason || "no destination field for this tag", { tone: "warn", title: "Inspect tag" });
        return;
      }
      const target = receipt.node;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      if (receipt.kind === "steer") {
        // The steer note is the field that was armed, so the tag belongs to the run being steered.
        flashSteerTagged();
        notify(`${tag} → steer note${receipt.inserted ? "" : " (already there)"}`, {
          tone: "ok",
          title: "Inspect tag",
        });
        target.focus?.();
        return;
      }
      if (document.body.classList.contains("assistant-compact")) {
        setAssistantComposeOpen(true);
        setAssistantStatus(`Tagged ${tag}`);
        target.focus?.();
        try {
          const pos = target.value.length;
          target.setSelectionRange(pos, pos);
        } catch {
          /* ignore */
        }
      } else {
        target.focus?.();
      }
    });
    $("#assistantView")?.addEventListener("click", () => {
      void window.ClaspViewer?.toggle?.();
    });
    $("#assistantVoiceDismiss")?.addEventListener("click", () => {
      setAssistantVoiceSheet(false);
      setAssistantStatus("Ready");
    });
    $("#updateChip")?.addEventListener("click", () => void installAvailableUpdate());
    window.setTimeout(() => void refreshUpdateNotice(), 2500);
    window.setInterval(() => { if (!updateBusy) void refreshUpdateNotice(); }, 4 * 60 * 60 * 1000);
    $("#assistantVoiceEdit")?.addEventListener("click", () => {
      const t = $("#assistantVoiceText")?.value || "";
      setAssistantVoiceSheet(false);
      const input = $("#assistantComposeInput");
      if (input) input.value = t;
      setAssistantComposeOpen(true);
    });
    $("#assistantVoiceSend")?.addEventListener("click", () => {
      const t = String($("#assistantVoiceText")?.value || "").trim();
      setAssistantVoiceSheet(false);
      if (!t) {
        setAssistantStatus("empty ask");
        return;
      }
      const input = $("#assistantComposeInput");
      if (input) input.value = t;
      armAssistantMicCancel();
      void assistantSubmitTask(t);
    });
    $("#assistantVoiceText")?.addEventListener("input", () => {
      const ta = $("#assistantVoiceText");
      if (!ta) return;
      ta.style.height = "auto";
      ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 48), 160)}px`;
    });
    $("#assistantExit")?.addEventListener("click", async () => {
      if (runController.isRunning()) runController.cancel();
      await setAssistantHud(false);
    });
    $("#assistantContext")?.addEventListener("click", () => {
      void openContextCapsule();
    });
    $("#topbarContext")?.addEventListener("click", () => {
      void openContextCapsule();
    });
    $("#assistantExpand")?.addEventListener("click", async () => {
      if (runController.isRunning()) runController.cancel();
      await setAssistantHud(false);
      setRoute("run");
    });
    $("#assistantCompose")?.addEventListener("click", () => {
      setAssistantDoneSheet(false);
      setAssistantComposeOpen(true);
    });
    // IDE MODE launcher in the classic nav: IDE mode replaces this whole shell,
    // so the topbar button alone is easy to miss on first use. Entering is owned
    // by ide/main.js (window.ClaspIDE.api); this is only a discoverable doorway.
    $("#ideNavLaunch")?.addEventListener("click", () => {
      const ide = window.ClaspIDE && window.ClaspIDE.api;
      if (ide && typeof ide.enable === "function") {
        void ide.enable();
        return;
      }
      notify("IDE mode is unavailable in this build — rebuild the app (npm run build) and restart CLASP.", {
        tone: "error",
        title: "IDE mode",
      });
    });
    $("#assistantComposeClose")?.addEventListener("click", () => setAssistantComposeOpen(false));
    $("#assistantComposeSend")?.addEventListener("click", () => {
      const input = $("#assistantComposeInput");
      const t = input?.value || "";
      if (String(t).trim()) armAssistantMicCancel();
      void assistantSubmitTask(t);
      if (input) input.value = "";
    });
    $("#assistantComposeInput")?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        $("#assistantComposeSend")?.click();
      }
    });
    $("#assistantMic")?.addEventListener("pointerdown", (ev) => {
      if (ev.button != null && ev.button !== 0) return;
      const btn = $("#assistantMic");
      if (!btn) return;
      ev.preventDefault();
      try {
        btn.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }

      if (assistantMicCancelArmed) {
        cancelAssistantStage("Cancelled");
        assistantMicPtr = { cancelled: true, pointerId: ev.pointerId };
        return;
      }

      const HOLD_MS = 200;
      if (assistantVoiceSession) {
        // Second press while listening → send on release (or immediately on short click)
        assistantMicPtr = {
          pointerId: ev.pointerId,
          mode: "send",
          downAt: Date.now(),
        };
        setAssistantMicUi("pressed", "SEND");
        return;
      }

      assistantMicPtr = {
        pointerId: ev.pointerId,
        mode: "arm",
        downAt: Date.now(),
        holdTimer: window.setTimeout(() => {
          if (!assistantMicPtr || assistantMicPtr.pointerId !== ev.pointerId) return;
          if (assistantMicPtr.mode !== "arm") return;
          assistantMicPtr.mode = "hold";
          startAssistantListening({ holdMode: true });
        }, HOLD_MS),
      };
      setAssistantMicUi("pressed", "MIC");
    });

    const endAssistantMicPtr = (ev, fromCancel) => {
      const ptr = assistantMicPtr;
      if (!ptr || (ev.pointerId != null && ptr.pointerId !== ev.pointerId)) return;
      if (ptr.holdTimer) {
        window.clearTimeout(ptr.holdTimer);
        ptr.holdTimer = 0;
      }
      assistantMicPtr = null;
      const btn = $("#assistantMic");
      try {
        if (btn?.hasPointerCapture?.(ev.pointerId)) btn.releasePointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      if (ptr.cancelled || fromCancel) return;

      if (ptr.mode === "send") {
        commitAssistantListening();
        return;
      }
      if (ptr.mode === "hold") {
        // Hold-to-talk: release sends
        if (assistantVoiceSession) commitAssistantListening();
        return;
      }
      if (ptr.mode === "arm") {
        // Short click → click-to-talk (stay listening until next tap)
        startAssistantListening({ holdMode: false });
      }
    };

    $("#assistantMic")?.addEventListener("pointerup", (ev) => endAssistantMicPtr(ev, false));
    $("#assistantMic")?.addEventListener("pointercancel", (ev) => {
      const ptr = assistantMicPtr;
      if (ptr?.mode === "hold" && assistantVoiceSession) {
        // Lost capture mid-hold — still send what we have
        endAssistantMicPtr(ev, false);
        return;
      }
      if (ptr?.holdTimer) window.clearTimeout(ptr.holdTimer);
      if (ptr?.mode === "arm") {
        assistantMicPtr = null;
        setAssistantMicUi("idle", "MIC");
        return;
      }
      endAssistantMicPtr(ev, true);
    });
    $("#assistantMic")?.addEventListener("click", (ev) => {
      // Handled by pointerdown/up — block synthetic click double-fire
      ev.preventDefault();
      ev.stopPropagation();
    });
    $("#assistantDone")?.addEventListener("click", () => {
      setAssistantComposeOpen(false);
      setAssistantDoneSheet(true, assistantLastSummary || "Finished");
    });
    $("#assistantDoneDismiss")?.addEventListener("click", () => {
      setAssistantDoneSheet(false);
      assistantDoneVisible = false;
      const doneBtn = $("#assistantDone");
      if (doneBtn) doneBtn.hidden = true;
      setAssistantStatus("Ready");
    });
    const paintWinMax = (maximized) => {
      const btn = $("#winMax");
      if (!btn) return;
      const on = !!maximized;
      btn.classList.toggle("is-maximized", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.title = on ? "Restore" : "Maximize";
      btn.setAttribute("aria-label", on ? "Restore" : "Maximize");
    };
    const runWindowControl = async (action) => {
      try {
        const res = await rpc("windowControls", { action });
        if (action === "maximize") paintWinMax(!!res?.maximized);
        return res;
      } catch (err) {
        notify(err?.message || String(err), { tone: "error", title: "Window" });
        return null;
      }
    };
    $("#winMin")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void runWindowControl("minimize");
    });
    $("#winMax")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void runWindowControl("maximize");
    });
    $("#winClose")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void runWindowControl("close");
    });
    if (window.clasp?.onWindowState) {
      window.clasp.onWindowState((st) => paintWinMax(!!st?.maximized));
    }
    const syncContextMeter = (u) => {
        if (!u || !(u.window > 0)) return;
        const pct = Math.min(100, Math.round((u.used / u.window) * 100));
        const fctx = $("#fctx");
        if (fctx) fctx.textContent = `${pct}%`;
        paintContextDots(pct, u);
    };
    window.addEventListener("clasped-selection", event=>syncContextMeter(event.detail?.usage));
    window.clasp?.onContextUsage?.(syncContextMeter);
    void rpc("windowState").then((st) => paintWinMax(!!st?.maximized)).catch(() => {});
    // Seed CTX meter from current capsule snapshot.
    void rpc("getContextCapsule")
      .then((snap) => {
        if (snap?.usage?.window > 0) {
          paintContextDots(snap.usage.pct, snap.usage);
          const fctx = $("#fctx");
          if (fctx) fctx.textContent = `${Math.round(snap.usage.pct)}%`;
        }
      })
      .catch(() => {});
    $("#assistantDoneExpand")?.addEventListener("click", async () => {
      await setAssistantHud(false);
      setRoute("run");
    });
    if (typeof window.clasp?.onEvent === "function") {
      window.clasp.onEvent(handleEngineEvent);
    } else {
      notify("CLASP bridge missing — quit the app fully and relaunch", {
        tone: "error",
        title: "Bridge",
      });
    }
    setRoute("run");
    resetStage();
    updateChromeState();
    void refreshChrome();
    // Boot compact: MCP wins if bridge left on; else assistant if enabled.
    void (async () => {
      try {
        const st = await rpc("getMcpStatus");
        if (st?.enabled) {
          await setMcpHud(true);
          return;
        }
      } catch {
        /* ignore */
      }
      try {
        const prefs = await rpc("getAssistantPrefs");
        if (prefs?.assistantModeEnabled) await setAssistantHud(true);
      } catch {
        /* ignore */
      }
    })();
  });
})();

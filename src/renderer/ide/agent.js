/* CLASP IDE — native CLASP agent pane (right rail).
   Implements docs/IDE-MODE-CONTRACT.md §5.7:
   - renders the SAME run controller/event stream as the classic RUN screen
     (never calls rpc("runTask") directly — all model work goes through
     window.ClaspApp.run, re-emitted by main.js on the renderer bus);
   - header (ASSISTANT state machine), per-run message stream, composer with
     honest [IDE CONTEXT] injection + PLAN MODE, empty state, commands;
   - incremental rendering only (thought nodes coalesce in place, code-edit
     diffs/tool/result rows append, ~600 rendered-item cap with a note).
   Classic script: no import/export/require, no Node APIs. */
(() => {
  "use strict";
  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  const HOST_ID = "ideAgentPane";
  const MAX_RENDERED = 600;
  const PRUNE_BATCH = 96;
  const SEL_MAX_LINES = 120;
  const SEL_MAX_CHARS = 12000;
  const THOUGHT_MAX_CHARS = 30000;
  const EDIT_TOOLS = new Set(["write_file", "edit_file"]);
  const VERIFY_TOOL_RE = /verify|check|test|lint|build|typecheck|audit|prove|run_command|exec/i;
  const AGENT_STATES = new Set(["idle", "thinking", "tooling", "verifying", "done", "error"]);
  const STATE_LABELS = {
    idle: "IDLE",
    thinking: "THINKING",
    tooling: "TOOLING",
    verifying: "VERIFYING",
    done: "DONE",
    error: "ERROR",
  };
  const STORE_CTX = "clasp.ide.agent.context";
  const STORE_PLAN = "clasp.ide.agent.plan";

  // --- small pure helpers -----------------------------------------------------

  const oneLine = (text, max = 160) => {
    const s = String(text ?? "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  };

  const basename = (pathLike) => {
    const s = String(pathLike ?? "").replace(/\\/g, "/");
    const idx = s.lastIndexOf("/");
    return idx >= 0 ? s.slice(idx + 1) : s;
  };

  const normPath = (pathLike) =>
    String(pathLike ?? "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "");

  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };

  const normRange = (range) => {
    if (!range) return null;
    if (Array.isArray(range)) {
      const a = num(range[0]);
      const b = num(range[1]) || a;
      const text = typeof range[2] === "string" ? range[2] : "";
      if (!a) return null;
      return { startLine: Math.min(a, b), endLine: Math.max(a, b), text };
    }
    if (typeof range !== "object") return null;
    const start = num(
      range.startLine ?? range.start?.line ?? range.from ?? range.line ?? range.start,
    );
    const end = num(
      range.endLine ?? range.end?.line ?? range.to ?? range.end ?? range.line,
    ) || start;
    if (!start) return null;
    const text =
      typeof range.text === "string"
        ? range.text
        : typeof range.selection?.text === "string"
          ? range.selection.text
          : typeof range.selectedText === "string"
            ? range.selectedText
            : "";
    return { startLine: Math.min(start, end), endLine: Math.max(start, end), text };
  };

  const LANG_BY_EXT = {
    ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mjs: "js", cjs: "js",
    json: "json", md: "md", css: "css", scss: "scss", less: "less",
    html: "html", htm: "html", xml: "xml", svg: "svg", py: "py", go: "go",
    rs: "rs", sh: "sh", bash: "sh", ps1: "ps1", yml: "yaml", yaml: "yaml",
    toml: "toml", sql: "sql", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
    java: "java", cs: "cs", rb: "rb", php: "php", kt: "kt", swift: "swift",
    dart: "dart", lua: "lua", ini: "ini", env: "env",
  };

  const detectLang = (pathLike) => {
    const p = String(pathLike ?? "");
    const ext = /\.([A-Za-z0-9]+)$/.exec(p);
    if (ext && LANG_BY_EXT[ext[1].toLowerCase()]) return LANG_BY_EXT[ext[1].toLowerCase()];
    try {
      const fn = window.ClaspIDE && window.ClaspIDE.detectLanguage;
      if (typeof fn === "function") return String(fn(p) || "text");
    } catch { /* not loaded yet */ }
    return "text";
  };

  const capSelection = (text) => {
    let s = String(text ?? "");
    if (!s) return "";
    let clipped = false;
    const lines = s.split(/\r?\n/);
    if (lines.length > SEL_MAX_LINES) {
      s = lines.slice(0, SEL_MAX_LINES).join("\n");
      clipped = true;
    }
    if (s.length > SEL_MAX_CHARS) {
      s = s.slice(0, SEL_MAX_CHARS);
      clipped = true;
    }
    return clipped ? `${s}\n… (selection truncated)` : s;
  };

  /** Exact block from contract §5.7 — only what is previewed is ever injected. */
  const buildContextBlock = (ctx) => {
    let out = `[IDE CONTEXT]\nactive file: ${ctx.path} (line ${ctx.line})`;
    if (ctx.selection && ctx.selection.text) {
      out +=
        `\nselection (lines ${ctx.selection.startLine}-${ctx.selection.endLine}):\n` +
        "```" + (ctx.language || "text") + "\n" +
        ctx.selection.text +
        "\n```";
    }
    return out;
  };

  /** The injected context block is not part of what the user "asked". */
  const displayTask = (task) => {
    const s = String(task ?? "");
    if (!s.startsWith("[IDE CONTEXT]")) return s;
    const fenceEnd = s.indexOf("\n```\n");
    const from = fenceEnd >= 0 ? fenceEnd + 5 : 0;
    const sep = s.indexOf("\n\n", from);
    return sep >= 0 ? s.slice(sep + 2) : "";
  };

  const tryJson = (text) => {
    try {
      return JSON.parse(String(text ?? "").trim());
    } catch {
      return null;
    }
  };

  const argsSummary = (tool, args) => {
    const a = args && typeof args === "object" ? args : {};
    switch (tool) {
      case "write_file":
        return `${a.path ?? "?"} (${String(a.content ?? "").length} bytes)`;
      case "edit_file":
        return `${a.path ?? "?"} (patch)`;
      case "todo":
        return Array.isArray(a.items) ? `${a.action || "read"} · ${a.items.length} steps` : String(a.action || "read");
      case "finish":
        return a.summary ? oneLine(a.summary, 100) : (a.blocked ? "blocked" : "deliver");
      case "memory_propose":
      case "memory_write":
        return oneLine(a.title || a.trigger || a.cue || JSON.stringify(a), 100);
      case "research_capsule_write":
        return oneLine(a.title || a.cue || "", 100);
      case "web_search":
      case "research_query":
        return oneLine(a.query || a.q || "", 100);
      case "browse_page":
      case "fetch_url":
        return oneLine(a.url || a.path || "", 100);
      case "read_file":
      case "list_files":
      case "search_files":
        return oneLine(a.path || a.pattern || a.query || "", 100);
      case "ingest":
        return oneLine(a.source || a.path || a.url || "", 100);
      default: {
        const text = JSON.stringify(a);
        return text && text.length > 90 ? `${text.slice(0, 90)}…` : (text || "");
      }
    }
  };

  const toolCallDetail = (tool, args) => {
    const a = args && typeof args === "object" ? args : {};
    if (tool === "write_file") {
      return `${tool} ${a.path ?? "?"}\n${String(a.content ?? "").length} bytes of content ` +
        "(hidden in call preview — see CODE EDIT result)";
    }
    if (tool === "edit_file") {
      try {
        return JSON.stringify(
          {
            path: a.path,
            old_string: oneLine(a.oldText ?? a.old_string ?? a.oldString, 200),
            new_string: oneLine(a.newText ?? a.new_string ?? a.newString, 200),
          },
          null,
          2,
        );
      } catch {
        return String(a.path ?? "edit_file");
      }
    }
    try {
      return JSON.stringify(a, null, 2);
    } catch {
      return String(a);
    }
  };

  const toolResultDetail = (entry) => {
    const out = String(entry?.output ?? "");
    const data = entry?.data && typeof entry.data === "object" ? entry.data : null;
    if (data && (data.summary || data.verified || data.assessment || data.title)) {
      const merged = { ...data };
      if (!(out && out.length < 80)) merged.output = out;
      try {
        return JSON.stringify(merged, null, 2);
      } catch {
        /* fall through */
      }
    }
    const trimmed = out.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return out;
    if (entry?.error) return `${out}\n\nERROR\n${entry.error}`.trim();
    return out || (entry?.ok === false ? "(failed)" : "(ok)");
  };

  const entryFilePath = (entry, fallback) => {
    const direct = normPath(entry?.path || entry?.data?.path || fallback || "");
    if (direct) return direct;
    const out = String(entry?.output ?? "");
    const parsed = tryJson(out);
    if (parsed && typeof parsed === "object" && typeof parsed.path === "string") {
      const p = normPath(parsed.path);
      if (p) return p;
    }
    const blob = `${String(entry?.diff ?? "")}\n${out}`;
    const diffMatch = blob.match(/\+\+\+\s+b\/([^\n\r\t]+)/);
    if (diffMatch) return normPath(diffMatch[1].trim());
    const jsonMatch = out.match(/"path"\s*:\s*"([^"]+)"/);
    if (jsonMatch) return normPath(jsonMatch[1]);
    const wrote = out.match(/\b(?:wrote|written|saved|updated)\b[^\n]{0,80}?\bto\s+([^\s"'<>|]+)/i);
    if (wrote) return normPath(wrote[1]);
    return "";
  };

  // --- module -----------------------------------------------------------------

  let liveAgent = null;
  IDE.modules.agent = {
    /** Called once by ide/main.js; returns the §5.7 API. */
    init(runtime) {
      liveAgent?.destroy();
      let disposed = false;
      let suspended = false;
      const requestPaint = fn => typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(fn) : window.setTimeout(fn, 16);
      const cancelPaint = id => {
        if (!id) return;
        if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(id);
        else window.clearTimeout(id);
      };
      const ui = (runtime && runtime.ui) || window.UI || {};
      const el = typeof ui.el === "function" ? (...args) => ui.el(...args) : fallbackEl;
      const rich = (value) => {
        if (typeof ui.formatLogValue === "function") {
          try {
            return ui.formatLogValue(String(value ?? ""));
          } catch { /* fall through */ }
        }
        return el("span", { class: "v rich" }, String(value ?? ""));
      };
      const notify = (message, opts) => {
        if (typeof ui.notify === "function") {
          try {
            ui.notify(message, opts);
          } catch { /* never break the pane on a toast */ }
        }
      };
      const detailOf = (event) => {
        if (event && typeof event === "object" && "detail" in event && event.detail !== undefined) {
          return event.detail;
        }
        return event;
      };
      const safe = (name, fn) => (event) => {
        try {
          fn(event);
        } catch (err) {
          try {
            console.warn(`[IDE agent] ${name} failed`, err);
          } catch { /* ignore */ }
        }
      };
      const storeGet = (key, fallback) => {
        try {
          const value = window.localStorage.getItem(key);
          if (value === "1") return true;
          if (value === "0") return false;
        } catch { /* private mode */ }
        return fallback;
      };
      const storeSet = (key, value) => {
        try {
          window.localStorage.setItem(key, value ? "1" : "0");
        } catch { /* private mode */ }
      };
      const app = () => window.ClaspApp || null;
      const runApi = () => {
        const a = app();
        return a && a.run ? a.run : null;
      };

      // --- DOM ----------------------------------------------------------------
      const host = document.getElementById(HOST_ID);
      if (host) {
        if (host.classList) host.classList.add("ag-host");
        host.replaceChildren();
      } else {
        try {
          console.warn("[IDE agent] #ideAgentPane host missing — pane detached");
        } catch { /* ignore */ }
      }

      // header
      const stateDot = el("span", { class: "ag-dot", "aria-hidden": "true" });
      const stateText = el("span", { class: "ag-state-text" }, "IDLE");
      const stateWrap = el("span", {
        class: "ag-state",
        role: "status",
        "aria-live": "polite",
        dataset: { state: "idle" },
      }, stateDot, stateText);
      const modelEl = el("span", { class: "ag-model", title: "Active model" }, "MODEL —");
      const speedEl = el("span", { class: "ag-meter ag-speed", title: "Output tokens per second" }, "— tok/s");
      const tokEl = el("span", { class: "ag-meter", title: "Run tokens (topbar meter)" }, "TOK —");
      const ctxMeterEl = el("span", { class: "ag-meter", title: "Context window usage" }, "CTX —");
      const newBtn = el("button", {
        class: "ag-btn",
        type: "button",
        title: "Abort the run and start a clean CLASP session",
      }, "NEW SESSION");
      const stopBtn = el("button", {
        class: "ag-btn ag-btn-danger",
        type: "button",
        hidden: true,
        title: "Stop the active run",
      }, "STOP");
      const clearBtn = el("button", {
        class: "ag-btn",
        type: "button",
        title: "Clear this pane (log only — session untouched)",
      }, "CLEAR");
      const logBtn = el("button", {
        class: "ag-btn ag-btn-mini",
        type: "button",
        title: "Show/hide reasoning + status lines (model console) in this transcript",
        "aria-pressed": "true",
      }, "LOG");
      // NInfer recurrent-depth quick control. Hidden unless the active provider
      // is NInfer; the shared dialog owns the parameter form and save path.
      // Raw window.clasp.rpc returns {ok,result}; unwrap it here (the IDE's
      // later rpc helper is not initialized yet at panel build time).
      const quickRpc = async (method, params = {}) => {
        const res = await window.clasp.rpc(method, params);
        if (!res || res.ok !== true) throw new Error((res && res.error) || `rpc ${method} failed`);
        return res.result;
      };
      const loopBtn = el("button", {
        class: "ag-btn ag-btn-mini",
        type: "button",
        hidden: true,
        title: "NInfer loop quick control (recurrent depth)",
      }, "LOOP");
      let quickBusy = false;
      let quickPoll = 0;
      const refreshNinferQuick = async () => {
        if (disposed || suspended || document.hidden || quickBusy) return;
        quickBusy = true;
        try {
          const cfg = await quickRpc("getConfig", {});
          if (disposed || suspended || document.hidden) return;
          const providerText = String(document.getElementById("provider")?.textContent || "").toLowerCase();
          const active = String(cfg?.provider?.provider || "") === "ninfer" || providerText.includes("ninfer");
          loopBtn.hidden = !active;
          if (!active) return;
          let loop = cfg?.ninfer || {};
          let status = null;
          try { status = await quickRpc("ninferStatus", {}); } catch { /* optional */ }
          if (disposed || suspended || document.hidden) return;
          if (!String(loop.loopAdapterPath || "").trim() && status?.config) {
            loop = status.config;
          }
          const passes = Number(loop.loopPasses || 1);
          const hasAdapter = !!String(loop.loopAdapterPath || "").trim();
          const live = status?.loopActive === true && status?.loopEvidence?.passes > 1;
          loopBtn.textContent = live
            ? `LOOP ×${status.loopEvidence.passes} ACTIVE`
            : hasAdapter
              ? (passes > 1 ? `LOOP ×${passes}` : "LOOP OFF")
              : "LOOP SETUP";
          loopBtn.classList.toggle("is-on", live || (hasAdapter && passes > 1));
          loopBtn.title = live
            ? `NInfer server log confirms ${status.loopEvidence.passes} passes over core layers ${status.loopEvidence.coreLayers} (${status.loopEvidence.layerVisits} layer visits/token)`
            : "NInfer loop quick control";
        } catch { if (!disposed) loopBtn.hidden = true; }
        finally { quickBusy = false; }
      };
      loopBtn.addEventListener("click", async () => {
        loopBtn.disabled = true;
        try {
          const cfg = await quickRpc("getConfig", {});
          let loopConfig = cfg?.ninfer || {};
          if (!String(loopConfig.loopAdapterPath || "").trim()) {
            try {
              const status = await quickRpc("ninferStatus", {});
              loopConfig = status?.config || loopConfig;
            } catch { /* keep getConfig result */ }
          }
          const saved = await window.UI.ninferQuickDialog({
            config: loopConfig,
            onSave: async (patch) => {
              await quickRpc("saveNinferConfig", patch);
              notify("NInfer loop settings saved. Press STOP/START NINFER to apply.", { tone: "ok", title: "NInfer loop" });
            },
          });
          if (saved) await refreshNinferQuick();
        } catch (error) {
          notify(error.message || String(error), { tone: "error", title: "NInfer loop" });
        } finally {
          loopBtn.disabled = false;
        }
      });
      const syncQuickPolling = () => {
        if (quickPoll) window.clearInterval(quickPoll);
        quickPoll = 0;
        if (disposed || suspended || document.hidden || host?.isConnected === false) return;
        void refreshNinferQuick();
        quickPoll = window.setInterval(refreshNinferQuick, 6_000);
      };
      window.addEventListener("focus", syncQuickPolling);
      document.addEventListener("visibilitychange", syncQuickPolling);
      syncQuickPolling();

      const head = el("header", { class: "ag-head" },
        el("div", { class: "ag-head-row" },
          el("span", { class: "ag-mark", "aria-hidden": "true" }, "✳"),
          el("span", { class: "ag-head-id" },
            el("span", { class: "ag-kicker" }, "ASSISTANT"),
            stateWrap),
          el("span", { class: "ag-head-actions" }, loopBtn, newBtn, stopBtn, logBtn, clearBtn)),
        el("div", { class: "ag-head-meta" }, modelEl, speedEl, tokEl, ctxMeterEl));

      const progressFill = el("span", { class: "ag-progress-fill" });
      const progress = el("div", { class: "ag-progress", hidden: true, "aria-hidden": "true" }, progressFill);

      // empty state
      const mkSuggestion = (label, handler) => {
        const btn = el("button", { class: "ag-empty-chip", type: "button" }, label);
        btn.addEventListener("click", handler);
        return btn;
      };
      const empty = el("div", { class: "ag-empty" },
        el("pre", { class: "ag-empty-mark", "aria-hidden": "true" },
          "+--[ CLASP :: IDE ]--------+\n" +
          "| ASSISTANT / PAIR PROGRAM |\n" +
          "+--[ CTX > PLAN > BUILD ]--+"),
        el("p", { class: "ag-empty-title" }, "Ask CLASP to build, fix, explain or research."),
        el("p", { class: "ag-empty-note" },
          "CLASP's memory, research and workspace tools are active in this session."),
        el("div", { class: "ag-empty-chips" },
          mkSuggestion("EXPLAIN ACTIVE FILE", () => suggest("explain")),
          mkSuggestion("FIX SELECTION", () => suggest("fix")),
          mkSuggestion("WRITE TESTS", () => suggest("tests")),
          mkSuggestion("REVIEW CHANGES", () => suggest("review"))));

      // stream
      const trunc = el("div", { class: "ag-trunc", hidden: true, role: "status" });
      const stream = el("div", {
        class: "ag-stream",
        role: "log",
        "aria-live": "polite",
        "aria-relevant": "additions text",
        "aria-label": "CLASP conversation",
      }, trunc);
      const body = el("div", { class: "ag-body" }, empty, stream);

      // composer
      const ctxKey = el("span", { class: "ag-chip-key" }, "CTX");
      const ctxVal = el("span", { class: "ag-chip-val" }, "NO FILE");
      const ctxRange = el("span", { class: "ag-chip-range", hidden: true });
      const ctxChip = el("button", {
        class: "ag-chip ag-ctx",
        type: "button",
        "aria-pressed": "true",
        title: "IDE context: click to detach/attach · double-click to follow the active file",
        dataset: { state: "empty" },
      }, ctxKey, ctxVal, ctxRange);
      const planChip = el("button", {
        class: "ag-chip ag-plan",
        type: "button",
        "aria-pressed": "false",
        title: "Plan mode: CLASP plans first, then builds",
      }, "PLAN MODE");
      const runChip = el("span", {
        class: "ag-run-chip",
        role: "status",
        "aria-live": "off",
      }, "READY");
      const composerBar = el("div", { class: "ag-composer-bar" }, ctxChip, planChip, runChip);
      const input = el("textarea", {
        class: "ag-input",
        rows: "3",
        placeholder: "Ask CLASP to build, fix, explain or research…",
        "aria-label": "Task for CLASP",
        spellcheck: "false",
      });
      const errBox = el("div", { class: "ag-composer-err", role: "alert", hidden: true });
      const attachInput = el("input", {
        type: "file", accept: "image/png,image/jpeg,image/webp,image/gif",
        multiple: true, class: "hidden", "aria-hidden": "true",
      });
      const attachBtn = el("button", {
        class: "ag-btn ag-attach-btn", type: "button",
        title: "Attach reference images to a new run (or drag them into the composer)",
      }, "+ IMG");
      const attachStrip = el("div", { class: "ag-attach-strip", hidden: true, "aria-label": "Attached images" });
      const toolSelect = el("select", {
        class: "ag-tool-select", "aria-label": "Enable a tool capability for the next turn",
        title: "Enable a tool capability. While a run is active this is sent as a steer; otherwise it is part of the new task.",
      },
        el("option", { value: "" }, "TOOLS +"),
        el("option", { value: "nano-banana" }, "NANO BANANA"),
        el("option", { value: "fal-media" }, "FAL MEDIA"),
        el("option", { value: "research" }, "RESEARCH"),
        el("option", { value: "verify-states" }, "VERIFY STATES"));
      const hint = el("span", { class: "ag-hint" }, "ENTER SEND · SHIFT+ENTER NEWLINE · @ FILE / FOLDER / MCP");
      const sendBtn = el("button", { class: "ag-btn ag-send", type: "button" }, "SEND");
      const previewCount = el("span", { class: "ag-preview-count" }, "");
      const previewText = el("pre", { class: "ag-preview-text" });
      const preview = el("details", { class: "ag-preview" },
        el("summary", { class: "ag-preview-sum" },
          el("span", {}, "WHAT WILL BE SENT"),
          previewCount),
        previewText);
      const mentionMenu = el("div", {
        class: "ag-mention-menu",
        role: "listbox",
        "aria-label": "Workspace paths and MCP servers — @ tags",
        hidden: true,
      });
      const liveProgressText = el("span", { class: "ag-live-progress-text" }, "");
      const liveProgressMeter = el("span", { class: "ag-live-progress-meter" }, el("i", {}));
      const liveProgress = el("div", {
        class: "ag-live-progress",
        role: "status",
        "aria-live": "polite",
        hidden: true,
      },
        el("span", { class: "ag-live-progress-mark", "aria-hidden": "true" }, "▸"),
        liveProgressText,
        liveProgressMeter);
      const composer = el("div", { class: "ag-composer" },
        composerBar,
        liveProgress,
        input,
        mentionMenu,
        errBox,
        attachStrip,
        el("div", { class: "ag-composer-actions" }, attachBtn, toolSelect, hint, sendBtn),
        attachInput,
        preview);
      const foot = el("footer", { class: "ag-foot" }, composer);

      let showModelLog = storeGet("clasp.agent.showLog", true);
      const pane = el("div", { class: "ag-pane" }, head, progress, body, foot);
      if (host) host.append(pane);

      const applyModelLog = () => {
        pane.classList.toggle("ag-hide-model-log", !showModelLog);
        logBtn.textContent = showModelLog ? "LOG" : "LOG+";
        logBtn.setAttribute("aria-pressed", showModelLog ? "true" : "false");
        logBtn.classList.toggle("is-on", showModelLog);
        logBtn.title = showModelLog
          ? "Hide reasoning + status lines (model console) in this transcript"
          : "Show reasoning + status lines (model console) in this transcript";
      };
      logBtn.addEventListener("click", () => {
        showModelLog = !showModelLog;
        storeSet("clasp.agent.showLog", showModelLog);
        applyModelLog();
        scrollIfPinned();
      });
      applyModelLog();

      // --- pane state ---------------------------------------------------------
      let status = "idle";
      let waitingApproval = false;
      let running = false;
      let sending = false;
      let lastTerminal = "";
      let lastTerminalKind = "";
      let lastPermKey = "";
      let lastState = { running: false, phase: "idle", delivery: null, progress: null, scout: null };
      let contextEnabled = storeGet(STORE_CTX, true);
      let planMode = storeGet(STORE_PLAN, false);
      let contextTarget = null; // { path, range: {startLine,endLine,text} | null }
      let currentRun = null;
      let runSeq = 0;
      let dropCount = 0;
      const runs = [];
      const items = [];
      let seenEntries = new WeakSet();
      let replayQueue = [];
      let replayScheduled = 0;
      let meterScheduled = 0;
      let cursorScheduled = 0;
      const unsubs = [];

      // --- scroll pin ---------------------------------------------------------
      if (typeof ui.attachLogScrollPin === "function") {
        try {
          ui.attachLogScrollPin(body);
        } catch { /* fall through */ }
      } else {
        body.dataset.pinScroll = "1";
        body.addEventListener("scroll", () => {
          const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight <= 80;
          body.dataset.pinScroll = nearBottom ? "1" : "0";
        }, { passive: true });
      }
      const scrollIfPinned = () => {
        if (typeof ui.scrollLogIfPinned === "function") {
          try {
            ui.scrollLogIfPinned(body);
            return;
          } catch { /* fall through */ }
        }
        if (body.dataset.pinScroll !== "0") body.scrollTop = body.scrollHeight;
      };

      // --- status header ------------------------------------------------------
      const paintAgentState = () => {
        const label = waitingApproval ? "WAITING · APPROVAL" : (STATE_LABELS[status] || "IDLE");
        stateWrap.dataset.state = waitingApproval ? "waiting" : status;
        if (stateText.textContent !== label) stateText.textContent = label;
        if (host) host.dataset.agentState = waitingApproval ? "waiting" : status;
      };

      const setStatus = (next) => {
        const state = AGENT_STATES.has(next) ? next : "idle";
        status = state;
        paintAgentState();
        try {
          if (runtime && runtime.status && typeof runtime.status.update === "function") {
            runtime.status.update({ agent: state });
          }
        } catch { /* statusbar is cosmetic */ }
        try {
          if (runtime && typeof runtime.emit === "function") {
            runtime.emit("agent:activity", { state });
          }
        } catch { /* ignore */ }
      };

      const setText = (node, value) => {
        if (!node) return;
        const next = String(value ?? "");
        if (node.textContent !== next) node.textContent = next;
      };

      const refreshMeters = () => {
        if (disposed) return;
        const providerEl = document.getElementById("provider");
        const model = providerEl && providerEl.textContent
          ? oneLine(String(providerEl.textContent).trim(), 44)
          : "MODEL —";
        setText(modelEl, model || "MODEL —");
        modelEl.title = (providerEl && providerEl.title) || model || "Active model";
        const speed = document.getElementById("ftps");
        setText(speedEl, (speed?.textContent || "—") + " tok/s");
        speedEl.title = document.getElementById("fspeed")?.title || "Output tokens per second";
        speedEl.classList.toggle("measured", !!speed?.textContent && speed.textContent !== "—");
        tokEl.title = "Run tokens · Session " + (document.getElementById("ftokens")?.textContent || "—");
        const tok = document.getElementById("frun");
        const tokText = tok && tok.textContent ? String(tok.textContent).trim() : "";
        setText(tokEl, tokText && tokText !== "0" ? `TOK ${tokText}` : "TOK —");
        const ctx = document.getElementById("fctx");
        const ctxText = ctx && ctx.textContent ? String(ctx.textContent).trim() : "";
        setText(ctxMeterEl, ctxText && ctxText !== "0%" ? `CTX ${ctxText}` : "CTX —");
      };
      const refreshMetersSoon = () => {
        if (meterScheduled || disposed) return;
        meterScheduled = requestPaint(() => { meterScheduled = 0; refreshMeters(); });
      };

      // The footer is the shared source of telemetry. Its value can change
      // without a new log entry (coalesced progress and usage-only frames).
      const meterObserver = new MutationObserver(() => {
        if (!suspended) refreshMetersSoon();
      });
      for (const id of ["ftps", "frun", "ftokens", "fctx"]) {
        const node = document.getElementById(id);
        if (node) meterObserver.observe(node, { childList: true, characterData: true, subtree: true });
      }

      const updateRunChrome = () => {
        stopBtn.hidden = !running;
        if (!sending) {
          sendBtn.textContent = running ? "STEER" : "SEND";
          sendBtn.disabled = false;
        }
        sendBtn.dataset.mode = running ? "steer" : "send";
        hint.textContent = running
          ? "ENTER STEER · SHIFT+ENTER NEWLINE"
          : "ENTER SEND · SHIFT+ENTER NEWLINE";
        progress.hidden = !running;
        const pct = running ? Number(lastState.progress && lastState.progress.pct) : 0;
        progressFill.style.width = Number.isFinite(pct) && pct > 0
          ? `${Math.max(2, Math.min(100, pct))}%`
          : running ? "2%" : "0%";
        let chip = "READY";
        if (waitingApproval) chip = "AWAITING APPROVAL";
        else if (running) {
          const scout = lastState.scout && lastState.scout.message;
          const label = scout
            || (lastState.progress && lastState.progress.label)
            || lastState.phase
            || "running";
          chip = `RUNNING · ${label}`;
        } else if (lastTerminal) {
          chip = `IDLE · ${lastTerminal.toUpperCase()}`;
        }
        setText(runChip, oneLine(chip, 64));
        runChip.dataset.state = waitingApproval ? "waiting" : running ? "running" : "idle";
        input.placeholder = running
          ? "Steer the running task… (ENTER to send)"
          : "Ask CLASP to build, fix, explain or research…";
      };

      const showComposerError = (message) => {
        errBox.hidden = false;
        const text = String(message ?? "unknown error");
        if (errBox.textContent !== text) errBox.textContent = text;
      };
      const clearComposerError = () => {
        if (!errBox.hidden) errBox.hidden = true;
        if (errBox.textContent) errBox.textContent = "";
      };

      const pendingImages = [];
      const renderAttachStrip = () => {
        attachStrip.replaceChildren();
        attachStrip.hidden = pendingImages.length === 0;
        pendingImages.forEach((image, index) => {
          const cell = el("div", { class: "ag-attach-cell", title: [image.name, image.note].filter(Boolean).join(" · ") },
            el("img", { class: "ag-attach-img", src: image.previewUrl, alt: image.name, style: "object-fit:contain" }),
            el("button", {
              class: "ag-attach-remove", type: "button", "aria-label": `Remove ${image.name}`,
              onclick: () => {
                pendingImages.splice(index, 1);
                renderAttachStrip();
              },
            }, "x"),
            el("span", { class: "ag-attach-name" }, image.name));
          attachStrip.append(cell);
        });
      };
      const addImageFiles = (files) => {
        clearComposerError();
        return window.ClaspAttachments.add(
          files, pendingImages, () => { if (!disposed) renderAttachStrip(); },
          showComposerError,
          message => notify(message, { tone: "info", title: "Upload copy" }),
        );
      };
      attachBtn.addEventListener("click", () => attachInput.click());
      attachInput.addEventListener("change", () => {
        void addImageFiles(attachInput.files);
        attachInput.value = "";
      });
      composer.addEventListener("dragover", (event) => {
        event.preventDefault();
        input.classList.add("drag-over");
      });
      composer.addEventListener("dragleave", () => input.classList.remove("drag-over"));
      composer.addEventListener("drop", (event) => {
        event.preventDefault();
        input.classList.remove("drag-over");
        if (event.dataTransfer && event.dataTransfer.files) void addImageFiles(event.dataTransfer.files);
      });
      composer.addEventListener("paste", (event) => {
        const files = window.ClaspAttachments.pastedImages(event);
        if (files.length) void addImageFiles(files);
      });
      toolSelect.addEventListener("change", () => {
        const id = String(toolSelect.value || "").trim();
        toolSelect.value = "";
        if (!id) return;
        const token = `[ENABLE TOOL: ${id}] `;
        const current = String(input.value || "");
        if (!current.includes(`[ENABLE TOOL: ${id}]`)) {
          input.value = token + current;
          refreshPreview();
          input.focus();
          showComposerError(`Tool request queued: ${id}. It is enabled on ${isRunningNow() || running ? "the next steer" : "this run"}.`);
          window.setTimeout(clearComposerError, 2600);
        }
      });
      // --- model / editor context --------------------------------------------
      const readActive = () => {
        try {
          const mods = runtime && runtime.mods;
          const editor = mods && mods.editor;
          const active = editor && typeof editor.getActive === "function" ? editor.getActive() : null;
          if (!active || !active.path) return null;
          const selection = active.selection ? normRange(active.selection) : null;
          return {
            path: normPath(active.path),
            language: String(active.language || ""),
            cursor: active.cursor && num(active.cursor.line)
              ? { line: num(active.cursor.line), col: num(active.cursor.col) }
              : null,
            selection: selection && selection.text ? selection : null,
          };
        } catch {
          return null;
        }
      };

      const resolveContext = () => {
        if (!contextEnabled) return null;
        const active = readActive();
        const target = contextTarget;
        const path = normPath(target?.path || active?.path || "");
        if (!path) return null;
        const isActive =
          !!active && active.path.toLowerCase() === path.toLowerCase();
        const targetRange = target?.range ? { ...target.range } : null;
        let range = targetRange
          || (isActive && active.selection ? { ...active.selection } : null);
        let selection = null;
        if (range) {
          let text = capSelection(range.text || "");
          if (!text && isActive && active.selection) {
            const live = active.selection;
            if (!targetRange
              || (num(live.startLine) === num(range.startLine) && num(live.endLine) === num(range.endLine))) {
              text = capSelection(live.text || "");
            }
          }
          if (text) {
            selection = {
              startLine: num(range.startLine) || 1,
              endLine: num(range.endLine) || num(range.startLine) || 1,
              text,
            };
          }
        }
        let line = 0;
        if (isActive && active.cursor) line = active.cursor.line;
        if (!line && selection) line = selection.startLine;
        if (!line) line = 1;
        return {
          path,
          line,
          language: (isActive && active.language) || detectLang(path),
          selection,
        };
      };

      const refreshChip = () => {
        const active = readActive();
        const target = contextTarget;
        const path = normPath(target?.path || active?.path || "");
        const range = target?.range || (active && active.selection) || null;
        ctxChip.setAttribute("aria-pressed", contextEnabled ? "true" : "false");
        ctxChip.dataset.state = !contextEnabled ? "off" : path ? "on" : "empty";
        ctxVal.textContent = !contextEnabled ? "OFF" : path ? basename(path) : "NO FILE";
        if (range) {
          ctxRange.hidden = false;
          ctxRange.textContent = `L${num(range.startLine) || 1}-${num(range.endLine) || num(range.startLine) || 1}`;
        } else {
          ctxRange.hidden = true;
          ctxRange.textContent = "";
        }
        ctxChip.title = !contextEnabled
          ? "IDE context off — click to attach the active file"
          : path
            ? `${path}${range ? ` (lines ${num(range.startLine) || 1}-${num(range.endLine) || num(range.startLine) || 1})` : ""}\n` +
              "Click: detach/attach · Double-click: follow the active editor file"
            : "No file in the editor — open one or use Ask CLASP about this file";
      };

      const composePayload = () => {
        const task = input.value.trim();
        if (!task) return { task: "", payload: "", ctx: null };
        if (running) return { task, payload: task, ctx: null };
        const ctx = resolveContext();
        if (!ctx) return { task, payload: task, ctx: null };
        const block = buildContextBlock(ctx);
        return { task, payload: `${block}\n\n${task}`, ctx };
      };

      const refreshPreview = () => {
        const { payload, ctx } = composePayload();
        const shown = payload || "(nothing — the composer is empty)";
        if (previewText.textContent !== shown) previewText.textContent = shown;
        previewCount.textContent = payload
          ? `${payload.length} chars${ctx?.selection ? " · ctx+selection" : ctx ? " · ctx" : ""}`
          : "";
        preview.dataset.mode = running ? "steer" : "task";
      };

      const refreshContextSurfaces = () => {
        refreshChip();
        refreshPreview();
      };
      const scheduleCursorContext = () => {
        if (cursorScheduled || disposed || suspended) return;
        cursorScheduled = requestPaint(() => {
          cursorScheduled = 0;
          if (!disposed && !suspended) refreshContextSurfaces();
        });
      };

      // --- stream -------------------------------------------------------------
      const setEmpty = (isEmpty) => {
        if (empty) empty.hidden = !isEmpty;
      };

      const sealThought = (run) => {
        if (run && run.last && run.last.kind === "thought" && run.last.node) {
          run.last.node.classList.remove("is-streaming");
        }
      };

      const trackItem = (run, node, isProtected) => {
        run.count += 1;
        items.push({ node, run, protected: Boolean(isProtected) });
      };

      const capRendered = () => {
        if (items.length <= MAX_RENDERED) return;
        let removed = 0;
        while (items.length > MAX_RENDERED && removed < PRUNE_BATCH) {
          let idx = -1;
          for (let i = 0; i < items.length; i += 1) {
            if (!items[i].protected) {
              idx = i;
              break;
            }
          }
          if (idx < 0) {
            // Everything left is a protected card (user task / result / error).
            // A long session with many finished runs would then grow the DOM
            // without bound, so evict the oldest CLOSED run as a whole.
            const victim = runs.find(
              (run) => run !== currentRun && run.closed && run.node && run.node.isConnected !== false,
            );
            if (!victim) break;
            const victimItems = items.filter((it) => it.run === victim);
            for (const it of victimItems) {
              try {
                it.node.remove();
              } catch { /* ignore */ }
              const at = items.indexOf(it);
              if (at >= 0) items.splice(at, 1);
            }
            try {
              victim.node.remove();
            } catch { /* ignore */ }
            const runIndex = runs.indexOf(victim);
            if (runIndex >= 0) runs.splice(runIndex, 1);
            dropCount += victimItems.length;
            removed += victimItems.length;
            continue;
          }
          const item = items.splice(idx, 1)[0];
          try {
            item.node.remove();
          } catch { /* ignore */ }
          item.run.count = Math.max(0, item.run.count - 1);
          dropCount += 1;
          removed += 1;
          if (item.run.count === 0 && item.run !== currentRun) {
            try {
              item.run.node.remove();
            } catch { /* ignore */ }
            const runIndex = runs.indexOf(item.run);
            if (runIndex >= 0) runs.splice(runIndex, 1);
          }
        }
        if (removed > 0) {
          trunc.hidden = false;
          trunc.textContent =
            `▲ ${dropCount} earlier item${dropCount === 1 ? "" : "s"} hidden · CLEAR resets this pane`;
        }
      };

      const createRun = () => {
        const seq = ++runSeq;
        const node = el("section", {
          class: "ag-run",
          dataset: { run: String(seq) },
          "aria-label": `Run ${seq}`,
        });
        stream.append(node);
        const run = {
          seq,
          node,
          itemsHost: null,
          taskEl: null,
          resultEl: null,
          filesHost: null,
          files: [],
          closed: false,
          last: null,
          count: 0,
          pendingEditPath: "",
        };
        runs.push(run);
        currentRun = run;
        setEmpty(false);
        return run;
      };

      /** Items host is lazy: a run that only has a task card is 3 nodes total. */
      const itemsHostOf = (run) => {
        if (!run.itemsHost) {
          run.itemsHost = el("div", { class: "ag-run-items" });
          run.node.append(run.itemsHost);
        }
        return run.itemsHost;
      };

      const ensureRun = () => {
        if (!currentRun || currentRun.closed) currentRun = createRun();
        return currentRun;
      };

      const appendNode = (run, node, isProtected) => {
        sealThought(run);
        run.last = null;
        itemsHostOf(run).append(node);
        trackItem(run, node, isProtected);
        setEmpty(false);
        scrollIfPinned();
        capRendered();
        return node;
      };

      const attachTask = (run, task, hasContext) => {
        const time = new Date().toLocaleTimeString("en-GB");
        const label = el("span", { class: "ag-task-run" },
          `RUN ${String(run.seq).padStart(2, "0")} · ${time}${hasContext ? " · IDE CONTEXT" : ""}`);
        const card = el("div", { class: "ag-task" }, label);
        card.append(document.createTextNode(`\n${task || "(task text unavailable)"}`));
        run.node.prepend(card);
        run.taskEl = card;
        trackItem(run, card, true);
        setEmpty(false);
        scrollIfPinned();
      };

      const beginRun = (entry) => {
        const raw = String(entry?.task ?? "");
        const hasContext = raw.startsWith("[IDE CONTEXT]");
        const task = displayTask(raw) || (hasContext ? "(task follows attached IDE context)" : "");
        if (currentRun && !currentRun.closed && !currentRun.taskEl) {
          attachTask(currentRun, task, hasContext);
          return;
        }
        const run = createRun();
        attachTask(run, task, hasContext);
      };

      const clipThought = (text) => {
        const s = String(text ?? "");
        return s.length > THOUGHT_MAX_CHARS ? `…\n${s.slice(-THOUGHT_MAX_CHARS)}` : s;
      };

      const appendThought = (text, replay) => {
        const run = ensureRun();
        const live = !replay && running;
        const last = run.last && run.last.kind === "thought"
          && run.last.node && run.last.node.isConnected !== false
          ? run.last
          : null;
        if (last) {
          const clipped = clipThought(text);
          if (last.textEl.textContent !== clipped) last.textEl.textContent = clipped;
          last.peekEl.textContent = oneLine(text, 100);
          if (live) last.node.classList.add("is-streaming");
          else last.node.classList.remove("is-streaming");
          scrollIfPinned();
          return;
        }
        const textEl = el("div", { class: "ag-thought-text" });
        textEl.textContent = clipThought(text);
        const cursor = el("span", { class: "ag-cursor", "aria-hidden": "true" }, "▌");
        const bodyEl = el("div", { class: "ag-thought-body" }, textEl, cursor);
        const peekEl = el("span", { class: "ag-thought-peek" });
        peekEl.textContent = oneLine(text, 100);
        const node = el("details", { class: "ag-thought", open: !replay },
          el("summary", { class: "ag-thought-sum" },
            el("span", { class: "ag-thought-lbl" }, "REASONING"),
            peekEl),
          bodyEl);
        if (live) node.classList.add("is-streaming");
        itemsHostOf(run).append(node);
        trackItem(run, node, false);
        run.last = { kind: "thought", node, textEl, peekEl };
        setEmpty(false);
        scrollIfPinned();
        capRendered();
      };

      const setLiveProgress = (entry) => {
        const message = String(entry?.message || "").trim();
        if (!message) return;
        liveProgressText.textContent = message;
        liveProgressText.title = message;
        liveProgress.classList.toggle("clasped", entry.progressKey === "clasped-progress");
        const raw = entry?.llamaConsole?.progress;
        const pct = Number(raw);
        if (Number.isFinite(pct) && pct >= 0 && pct <= 1) {
          liveProgress.classList.remove("indeterminate");
          const fill = liveProgressMeter.querySelector("i");
          if (fill) fill.style.width = `${Math.round(pct * 100)}%`;
        } else {
          liveProgress.classList.add("indeterminate");
        }
        liveProgress.hidden = false;
      };
      const hideLiveProgress = () => {
        liveProgress.hidden = true;
        liveProgressText.textContent = "";
        const fill = liveProgressMeter.querySelector("i");
        if (fill) fill.style.width = "0%";
      };

      const appendStatusLine = (entry) => {
        const message = String(entry?.message ?? "").trim();
        if (!message) return;
        const run = ensureRun();
        const progressKey = String(
          entry?.progressKey ||
            (entry?.llamaConsole
              ? "llama-server-progress"
              : entry?.toolProgress?.id
                ? `tool-progress-${entry.toolProgress.id}`
                : ""),
        ).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
        if (progressKey) {
          const current = itemsHostOf(run).querySelector(`.ag-status[data-progress-key="${progressKey}"]`);
          if (current) {
            const text = current.querySelector(".ag-status-text");
            if (text) {
              text.textContent = message;
              text.title = message;
            }
            current.classList.add("ag-status-progress");
            scrollIfPinned();
            return;
          }
        }
        const node = el("div", { class: "ag-status" },
          el("span", { class: "ag-status-mark", "aria-hidden": "true" }, "▸"),
          el("span", { class: "ag-status-text", title: message }, message));
        if (entry.scout) node.classList.add("ag-status-scout");
        if (progressKey) {
          node.dataset.progressKey = progressKey;
          node.classList.add("ag-status-progress");
        }
        appendNode(run, node, false);
      };

      const appendPermission = (entry, replay) => {
        const state = String(entry?.state || "");
        const tool = String(entry?.tool || "tool");
        const key = `${state}|${tool}|${String(entry?.summary ?? "")}`;
        if (key === lastPermKey) return;
        lastPermKey = key;
        const run = ensureRun();
        const requested = state === "requested";
        const text = requested
          ? `permission · ${tool} — ${entry.summary ? oneLine(entry.summary, 200) : "waiting for approval"}`
          : `permission · ${tool} → ${entry.decision || "resolved"}`;
        const node = el("div", { class: `ag-perm${requested ? " ag-perm-wait" : ""}` },
          el("span", { class: "ag-perm-mark", "aria-hidden": "true" }, requested ? "⏸" : "✓"),
          el("span", { class: "ag-perm-text", title: text }, text));
        appendNode(run, node, false);
        if (!replay) {
          waitingApproval = requested;
          paintAgentState();
          updateRunChrome();
        }
      };

      const makeToolRow = (kind, summary, detail, opts) => {
        if (typeof ui.makeToolRow === "function") {
          try {
            const node = ui.makeToolRow(kind, summary, detail, opts || {});
            if (node) {
              if (node.classList) node.classList.add("ag-tool");
              return node;
            }
          } catch { /* fall back */ }
        }
        const fallback = el("details", { class: "ag-tool ag-tool-fallback", open: !!(opts && opts.open) },
          el("summary", { class: "ev-group-sum" },
            el("span", { class: "k" }, `${kind} `),
            el("span", { class: "v sum" }, oneLine(summary, 140)),
            opts && opts.ok === false ? el("span", { class: "fail" }, " fail") : null),
          el("div", { class: "ev-group-body" },
            el("pre", { class: "ag-fallback-detail" }, String(detail ?? ""))));
        return fallback;
      };

      const appendToolCall = (entry) => {
        const tool = String(entry?.tool || "tool");
        const args = entry?.args;
        const run = ensureRun();
        if (EDIT_TOOLS.has(tool)) {
          const pending = normPath(args && typeof args === "object" ? args.path : "");
          if (pending) run.pendingEditPath = pending;
        }
        const node = makeToolRow(tool, argsSummary(tool, args), toolCallDetail(tool, args));
        if (node.setAttribute) node.setAttribute("data-tool", tool);
        appendNode(run, node, false);
      };

      const makeCodeEdit = (entry) => {
        if (typeof ui.makeCodeEditBlock === "function") {
          try {
            const node = ui.makeCodeEditBlock(entry);
            if (node) {
              if (node.classList) node.classList.add("ag-diff");
              return node;
            }
          } catch { /* fall back */ }
        }
        const diff = String(entry?.diff ?? entry?.output ?? "");
        return el("details", { class: "ag-diff ag-diff-fallback", open: true },
          el("summary", { class: "ev-group-sum" },
            el("span", { class: "k" }, "CODE EDIT "),
            el("span", { class: "v sum" }, oneLine(String(entry?.tool || "edit"), 140))),
          el("div", { class: "ev-group-body" },
            el("pre", { class: "ag-fallback-detail" }, diff || "(no diff)")));
      };

      const renderFilesInto = (hostEl, files) => {
        if (!hostEl) return;
        hostEl.replaceChildren();
        hostEl.append(el("div", { class: "ag-files-hd" },
          el("span", {}, "FILES CHANGED"),
          el("b", {}, String(files.length))));
        if (!files.length) {
          hostEl.append(el("div", { class: "ag-files-empty" }, "no file writes in this run"));
          return;
        }
        const list = el("div", { class: "ag-files-list" });
        for (const file of files) {
          const btn = el("button", {
            class: "ag-file",
            type: "button",
            title: `Open ${file.path}`,
          },
            el("span", { class: "ag-file-mark", "aria-hidden": "true" }, "+"),
            el("span", { class: "ag-file-path" }, file.path),
            el("span", { class: "ag-file-tool" }, file.tool));
          btn.addEventListener("click", () => openFile(file.path));
          list.append(btn);
        }
        hostEl.append(list);
      };

      const noteChangedFile = (run, path, tool) => {
        const p = normPath(path);
        if (!p) return;
        const key = p.toLowerCase();
        if (!run.files.some((file) => file.path.toLowerCase() === key)) {
          run.files.push({ path: p, tool: String(tool || "edit") });
          if (run.filesHost) renderFilesInto(run.filesHost, run.files);
        }
      };

      const appendCodeEditResult = (entry) => {
        const run = ensureRun();
        const tool = String(entry?.tool || "edit");
        const node = makeCodeEdit(entry);
        if (node && node.classList) node.classList.add("ag-diff-result");
        appendNode(run, node, false);
        if (entry?.ok !== false) {
          const fallback = run.pendingEditPath;
          const path = entryFilePath(entry, fallback);
          if (path) noteChangedFile(run, path, tool);
        }
        run.pendingEditPath = "";
      };

      const appendToolResult = (entry) => {
        const tool = String(entry?.tool || "tool");
        if (EDIT_TOOLS.has(tool) || (entry?.diff && String(entry.diff).trim())) {
          appendCodeEditResult(entry);
          return;
        }
        // Successful finish is owned by the RESULT card; failures and refusals are visible.
        const finishText = String(entry?.output || entry?.error || "");
        const finishRefused = tool === "finish" && /finish not accepted|resumable checkpoint|refus/i.test(finishText);
        if (tool === "finish" && entry?.ok !== false && !finishRefused) return;
        const run = ensureRun();
        const summary = finishRefused
          ? "FINISH REFUSED — " + oneLine(finishText, 180)
          : oneLine(entry?.output ?? (entry?.ok ? "(ok)" : "(failed)"));
        const node = makeToolRow(`→ ${tool}`, summary, toolResultDetail(entry), {
          ok: finishRefused ? false : entry?.ok,
          open: entry?.ok === false || finishRefused,
        });
        if (node && finishRefused && node.classList) node.classList.add("ag-finish-refused");
        if (node.setAttribute) node.setAttribute("data-tool", tool);
        appendNode(run, node, false);
        const imageStrip = typeof ui.makeRunLogImageStrip === "function"
          ? ui.makeRunLogImageStrip(entry)
          : null;
        if (imageStrip) appendNode(run, imageStrip, false);
      };

      const buildResultCard = (entry, run) => {
        const stop = String(entry?.stopReason || "finished");
        const kind = stop === "finished" ? "RESULT" : stop.toUpperCase();
        const tone = stop === "error" ? "error" : stop === "finished" ? "ok" : "warn";
        const summary = String(entry?.summary ?? "").trim();
        const verified = String(entry?.verified ?? "").trim();
        const assessment = String(entry?.assessment ?? "").trim();
        const mainText = summary || verified || assessment || "(done)";
        const main = el("div", { class: "ag-result-main" });
        main.append(rich(mainText));
        const verifiedBlock = verified && verified !== mainText
          ? el("details", { class: "ag-result-fold" },
              el("summary", {}, "VERIFIED"),
              el("div", { class: "ag-rich" }, rich(verified)))
          : null;
        const assessmentBlock = assessment && assessment !== mainText && assessment !== verified
          ? el("details", { class: "ag-result-fold" },
              el("summary", {}, "ASSESSMENT"),
              el("div", { class: "ag-rich" }, rich(assessment)))
          : null;
        if (entry?.blocked) {
          main.append(el("div", { class: "ag-result-flag" }, "BLOCKED"));
        }
        if (entry?.noWorkspaceChange) {
          main.append(el("div", { class: "ag-result-flag ag-result-flag-soft" }, "NO WORKSPACE CHANGE"));
        }
        const filesHost = el("div", { class: "ag-result-files" });
        run.filesHost = filesHost;
        renderFilesInto(filesHost, run.files);
        return el("details", {
          class: "ag-result",
          open: true,
          dataset: { stop, tone },
        },
          el("summary", { class: "ag-result-sum" },
            el("span", { class: "ag-result-kind" }, kind),
            el("span", { class: "ag-result-stop" }, stop.toUpperCase()),
            el("span", { class: "ag-result-peek" }, oneLine(summary || verified || assessment, 120))),
          el("div", { class: "ag-result-body" },
            main,
            verifiedBlock,
            assessmentBlock,
            filesHost,
            el("div", { class: "ag-result-meta" },
              el("span", {}, `STOP ${stop.toUpperCase()}`),
              entry?.planMode ? el("span", {}, "PLAN MODE") : null)));
      };

      const appendResult = (entry) => {
        const run = ensureRun();
        sealThought(run);
        run.last = null;
        const card = buildResultCard(entry, run);
        run.resultEl = card;
        run.closed = true;
        appendNode(run, card, true);
        lastTerminal = String(entry?.stopReason || "finished");
        lastTerminalKind = lastTerminal === "error"
          ? "error"
          : lastTerminal === "cancelled" ? "idle" : "done";
        if (!replayFlag) {
          waitingApproval = false;
          running = false;
          updateRunChrome();
        }
      };

      const appendError = (entry) => {
        const run = ensureRun();
        sealThought(run);
        run.last = null;
        const message = String(entry?.error ?? "unknown error");
        const copyBtn = el("button", { class: "ag-btn ag-btn-mini", type: "button" }, "COPY");
        const pre = el("pre", { class: "ag-error-text" });
        pre.textContent = message;
        copyBtn.addEventListener("click", () => copyText(message, copyBtn));
        const node = el("div", { class: "ag-error", role: "alert" },
          el("div", { class: "ag-error-hd" },
            el("span", { class: "ag-error-k" }, "ERROR"),
            copyBtn),
          pre);
        appendNode(run, node, true);
        if (!replayFlag) {
          lastTerminal = lastTerminal || "error";
          lastTerminalKind = "error";
        }
      };

      const copyText = async (text, btn) => {
        try {
          await navigator.clipboard.writeText(String(text ?? ""));
          if (btn) {
            btn.textContent = "COPIED";
            window.setTimeout(() => {
              if (btn.isConnected !== false) btn.textContent = "COPY";
            }, 1400);
          }
        } catch {
          notify("Could not copy to clipboard", { tone: "warn", title: "Copy" });
        }
      };

      const openFile = (path) => {
        const p = normPath(path);
        if (!p) return;
        try {
          let pending;
          if (runtime && typeof runtime.openFile === "function") {
            pending = runtime.openFile(p);
          } else {
            const editor = runtime && runtime.mods && runtime.mods.editor;
            if (editor && typeof editor.open === "function") {
              pending = editor.open(p);
            } else {
              notify("Editor unavailable — cannot open file", { tone: "warn", title: "Open file" });
              return;
            }
          }
          if (pending && typeof pending.catch === "function") {
            pending.catch((err) => {
              notify(err?.message || String(err), { tone: "error", title: "Open file" });
            });
          }
        } catch (err) {
          notify(err?.message || String(err), { tone: "error", title: "Open file" });
        }
      };

      // --- entry dispatch -----------------------------------------------------
      // replayFlag is only read by handlers that must not move live status.
      let replayFlag = false;

      const renderEntry = (entry, replay) => {
        if (!entry || typeof entry !== "object" || !entry.type) return;
        replayFlag = Boolean(replay);
        try {
          switch (entry.type) {
            case "run":
              beginRun(entry);
              hideLiveProgress();
              break;
            case "thought":
              appendThought(entry.text, Boolean(replay));
              break;
            case "status":
              // Model/server progress lives above the composer, never in the
              // transcript. This is the "live counter" space; only durable
              // statuses become log rows.
              if (entry.progressKey || entry.llamaConsole || entry.toolProgress) {
                if (!replay) setLiveProgress(entry);
                break;
              }
              appendStatusLine(entry);
              break;
            case "tool_call":
              appendToolCall(entry);
              break;
            case "tool_result":
              appendToolResult(entry);
              break;
            case "permission":
              appendPermission(entry, Boolean(replay));
              break;
            case "error":
              hideLiveProgress();
              appendError(entry);
              break;
            case "result":
              hideLiveProgress();
              appendResult(entry);
              break;
            default:
              return;
          }
        } finally {
          replayFlag = false;
        }
        if (!replay) deriveStatusFromEntry(entry);
      };

      const deriveStatusFromEntry = (entry) => {
        // main.js does not re-emit run:permission; any new run activity after a
        // gate means the permission dialog was answered — clear the badge then.
        const clearWaitingOnActivity = () => {
          if (!waitingApproval) return;
          waitingApproval = false;
          paintAgentState();
          updateRunChrome();
        };
        switch (entry.type) {
          case "run":
            clearWaitingOnActivity();
            running = true;
            lastTerminal = "";
            lastTerminalKind = "";
            setStatus("thinking");
            updateRunChrome();
            refreshMetersSoon();
            break;
          case "thought":
            clearWaitingOnActivity();
            if (running) setStatus("thinking");
            break;
          case "tool_call": {
            clearWaitingOnActivity();
            const tool = String(entry.tool || "");
            if (VERIFY_TOOL_RE.test(tool)) setStatus("verifying");
            else setStatus("tooling");
            break;
          }
          case "tool_result": {
            clearWaitingOnActivity();
            const tool = String(entry.tool || "");
            if (VERIFY_TOOL_RE.test(tool)) setStatus("verifying");
            else if (running) setStatus("thinking");
            refreshMetersSoon();
            break;
          }
          case "status": {
            if (running && /iter\b|iteration|thinking|context|compil|warm/i.test(String(entry.message || ""))) {
              if (status === "idle" || status === "done") setStatus("thinking");
            }
            break;
          }
          case "permission": {
            waitingApproval = entry.state === "requested";
            paintAgentState();
            updateRunChrome();
            break;
          }
          case "error":
            setStatus("error");
            break;
          case "result":
            if (lastTerminalKind === "error") setStatus("error");
            else if (lastTerminalKind === "idle") setStatus("idle");
            else setStatus("done");
            refreshMetersSoon();
            break;
          default:
            break;
        }
      };

      // --- replay batching ----------------------------------------------------
      const flushReplay = (beforeLive = false) => {
        if (disposed) return;
        if (beforeLive) cancelPaint(replayScheduled);
        replayScheduled = 0;
        const deadline = performance.now() + 6;
        let consumed = 0;
        while (consumed < replayQueue.length) {
          const entry = replayQueue[consumed++];
          try {
            renderEntry(entry, true);
          } catch (err) {
            try {
              console.warn("[IDE agent] replay entry failed", err);
            } catch { /* ignore */ }
          }
          if (!beforeLive && (consumed >= 48 || performance.now() >= deadline)) break;
        }
        replayQueue.splice(0, consumed);
        if (replayQueue.length) {
          scheduleReplayFlush();
          return;
        }
        refreshMetersSoon();
        // A replayed archive can end with a RESULT; the synthetic run:state
        // arrives before this frame, so restore the terminal header state here.
        if (!running && lastTerminalKind && status === "idle") {
          setStatus(lastTerminalKind === "error" ? "error" : lastTerminalKind === "idle" ? "idle" : "done");
        }
        updateRunChrome();
      };
      const scheduleReplayFlush = () => {
        if (!replayScheduled && !disposed) replayScheduled = requestPaint(() => flushReplay());
      };

      const handleEntryEvent = (event) => {
        const detail = detailOf(event) || {};
        const entry = detail.entry || detail;
        const replay = Boolean(detail.replay);
        if (!entry || typeof entry !== "object" || !entry.type) return;
        if (replay) {
          if (!seenEntries) seenEntries = new WeakSet();
          if (seenEntries.has(entry)) return;
          seenEntries.add(entry);
          replayQueue.push(entry);
          scheduleReplayFlush();
          return;
        }
        if (replayQueue.length) flushReplay(true);
        if (seenEntries && seenEntries.has(entry)) return;
        if (seenEntries) seenEntries.add(entry);
        renderEntry(entry, false);
      };

      // --- run state ----------------------------------------------------------
      const mapDeliveryToStatus = (delivery) => {
        const stop = String(delivery && delivery.stopReason || "");
        if (stop === "error") {
          lastTerminal = "error";
          lastTerminalKind = "error";
          setStatus("error");
        } else if (stop === "cancelled") {
          lastTerminal = "cancelled";
          lastTerminalKind = "idle";
          setStatus("idle");
        } else if (stop) {
          lastTerminal = stop;
          lastTerminalKind = "done";
          setStatus("done");
        } else {
          setStatus("idle");
        }
      };

      const applyRunState = (state) => {
        if (!state || typeof state !== "object") return;
        if (state.resetLog) {
          clearLog();
          lastTerminal = "";
          lastTerminalKind = "";
          lastPermKey = "";
          if (state.hydratedFromSession) {
            for (const entry of runApi()?.getEntries?.() || []) handleEntryEvent({ entry, replay: true });
          }
        }
        lastState = { ...lastState, ...state, running: Boolean(state.running) };
        running = Boolean(state.running);
        if (!running) waitingApproval = false;
        refreshMetersSoon();
        updateRunChrome();
        refreshPreview();
        if (running) {
          const phase = String(state.phase || "").toLowerCase();
          if (phase === "warming") setStatus("thinking");
          else if (!["tooling", "verifying"].includes(status)) setStatus("thinking");
          return;
        }
        if (lastTerminalKind) {
          setStatus(lastTerminalKind === "error" ? "error" : lastTerminalKind === "idle" ? "idle" : "done");
        } else if (state.delivery && typeof state.delivery === "object") {
          mapDeliveryToStatus(state.delivery);
        } else {
          setStatus("idle");
        }
      };

      const handleStateEvent = (event) => {
        const detail = detailOf(event);
        const state = detail && detail.state && typeof detail.state === "object"
          ? detail.state
          : detail && typeof detail === "object" ? detail : null;
        applyRunState(state);
        if (!running) hideLiveProgress();
      };

      const handlePermissionEvent = (event) => {
        const detail = detailOf(event) || {};
        const state = String(detail.state || "");
        if (state === "requested") {
          waitingApproval = true;
          paintAgentState();
          updateRunChrome();
          if (running) setStatus("thinking");
        } else if (state === "resolved") {
          waitingApproval = false;
          paintAgentState();
          updateRunChrome();
        }
      };

      // --- clear / hydrate ----------------------------------------------------
      const clearLog = () => {
        cancelPaint(replayScheduled);
        replayQueue = [];
        replayScheduled = 0;
        for (const run of runs) {
          try {
            run.node.remove();
          } catch { /* ignore */ }
        }
        runs.length = 0;
        items.length = 0;
        currentRun = null;
        runSeq = 0;
        dropCount = 0;
        seenEntries = new WeakSet();
        lastPermKey = "";
        trunc.hidden = true;
        trunc.textContent = "";
        setEmpty(true);
        try {
          body.scrollTop = 0;
        } catch { /* ignore */ }
      };

      const hydrate = (entries) => {
        clearLog();
        const list = Array.isArray(entries) ? entries : [];
        for (const entry of list) {
          if (!entry || typeof entry !== "object" || !entry.type) continue;
          seenEntries.add(entry);
          try {
            renderEntry(entry, true);
          } catch (err) {
            try {
              console.warn("[IDE agent] hydrate entry failed", err);
            } catch { /* ignore */ }
          }
        }
        setEmpty(items.length === 0);
        scrollIfPinned();
        refreshMetersSoon();
      };

      // --- interaction --------------------------------------------------------
      const setSending = (value) => {
        sending = Boolean(value);
        sendBtn.disabled = sending;
        if (sending) sendBtn.textContent = "STARTING…";
        else updateRunChrome();
      };

      const isRunningNow = () => {
        const run = runApi();
        if (run && typeof run.isRunning === "function") {
          try {
            return Boolean(run.isRunning());
          } catch { /* fall back */ }
        }
        return running;
      };

      const send = async () => {
        clearComposerError();
        if (window.ClaspAttachments?.busy(pendingImages)) {
          showComposerError("Preparing images. Wait for the thumbnails before sending.");
          return;
        }
        const steering = isRunningNow() || running;
        const text = input.value.trim();
        if (!text && (steering || !pendingImages.length)) {
          showComposerError(steering ? "Type a steer first." : "Type a task first.");
          focus();
          return;
        }
        const run = runApi();
        if (!run || typeof run.start !== "function") {
          showComposerError("CLASP run controller is unavailable — relaunch the app.");
          return;
        }
        const snapshot = input.value;
        const attachments = pendingImages.map(({ name, mime, data }) => ({ name, mime, data }));
        if (steering && attachments.length) {
          showComposerError("Images apply to a new run. Send this steer without them, then start a new run with the references.");
          return;
        }
        if (steering) {
          try {
            run.steer(text);
            if (input.value === snapshot) {
              input.value = "";
              refreshPreview();
            }
          } catch (err) {
            showComposerError(err?.message || String(err));
          }
          return;
        }
        const ctx = text ? resolveContext() : null;
        const payload = ctx ? `${buildContextBlock(ctx)}\n\n${text}` : text;
        setSending(true);
        try {
          await run.start(payload, attachments, { planMode: Boolean(planMode) });
          if (input.value === snapshot) {
            input.value = "";
            pendingImages.length = 0;
            renderAttachStrip();
            refreshPreview();
          }
        } catch (err) {
          showComposerError(err?.message || String(err));
        } finally {
          setSending(false);
        }
      };

      const stopRun = () => {
        clearComposerError();
        const run = runApi();
        if (!run || typeof run.cancel !== "function") {
          showComposerError("CLASP run controller is unavailable — relaunch the app.");
          return;
        }
        try {
          run.cancel();
        } catch (err) {
          showComposerError(err?.message || String(err));
        }
      };

      const newSession = async () => {
        clearComposerError();
        const run = runApi();
        try {
          if (run && typeof run.clearSession === "function") {
            const result = await run.clearSession();
            if (result && result.ok === false) throw new Error("New session failed");
          }
          clearLog();
          running = false;
          sending = false;
          waitingApproval = false;
          lastTerminal = "";
          lastTerminalKind = "";
          lastState = { running: false, phase: "idle", delivery: null, progress: null, scout: null };
          setStatus("idle");
          updateRunChrome();
          refreshPreview();
        } catch (err) {
          showComposerError(err?.message || String(err));
        }
      };

      const clear = () => {
        clearLog();
        updateRunChrome();
      };

      const toggleContext = () => {
        contextEnabled = !contextEnabled;
        storeSet(STORE_CTX, contextEnabled);
        refreshContextSurfaces();
      };

      const resetContextTarget = () => {
        contextTarget = null;
        contextEnabled = true;
        storeSet(STORE_CTX, true);
        refreshContextSurfaces();
      };

      const togglePlanMode = () => {
        planMode = !planMode;
        storeSet(STORE_PLAN, planMode);
        paintPlanChip();
      };

      const paintPlanChip = () => {
        planChip.setAttribute("aria-pressed", planMode ? "true" : "false");
        planChip.dataset.state = planMode ? "on" : "off";
      };

      const focus = () => {
        try {
          const rects = host && typeof host.getClientRects === "function"
            ? host.getClientRects()
            : null;
          if (rects && rects.length === 0 && runtime && typeof runtime.toggleView === "function") {
            runtime.toggleView("agent");
          }
        } catch { /* best effort */ }
        try {
          input.focus();
          const end = input.value.length;
          if (typeof input.setSelectionRange === "function") input.setSelectionRange(end, end);
        } catch { /* best effort */ }
      };

      const prefill = (text) => {
        if (input.value.trim()) return false;
        input.value = String(text ?? "");
        refreshPreview();
        return true;
      };

      const addContext = (path, range) => {
        const p = normPath(path);
        if (!p) return;
        contextTarget = { path: p, range: normRange(range) };
        contextEnabled = true;
        storeSet(STORE_CTX, true);
        refreshContextSurfaces();
      };

      const askAbout = (path, opts) => {
        const p = normPath(path);
        if (!p) return;
        const range = normRange(opts && opts.range);
        addContext(p, range);
        focus();
        const rangeText = range ? ` (lines ${range.startLine}-${range.endLine})` : "";
        prefill(`Explain ${p}${rangeText}.`);
      };

      const readSelectionForAsk = () => {
        const active = readActive();
        if (!active) return null;
        const selection = active.selection;
        return { active, selection };
      };

      const askSelection = () => {
        const found = readSelectionForAsk();
        if (!found) {
          notify("Open a file in the editor first", { tone: "warn", title: "CLASP" });
          return;
        }
        if (!found.selection) {
          notify("Select some code first", { tone: "warn", title: "CLASP" });
          return;
        }
        const { active, selection } = found;
        addContext(active.path, selection);
        focus();
        prefill(`Explain the selected code in ${active.path} (lines ${selection.startLine}-${selection.endLine}).`);
      };

      const explainFile = () => {
        const active = readActive();
        if (!active) {
          notify("Open a file in the editor first", { tone: "warn", title: "CLASP" });
          return;
        }
        addContext(active.path, active.selection);
        focus();
        prefill(`Explain ${active.path}.`);
      };

      const fixSelection = () => {
        const found = readSelectionForAsk();
        if (!found) {
          notify("Open a file in the editor first", { tone: "warn", title: "CLASP" });
          return;
        }
        if (!found.selection) {
          notify("Select the code you want fixed", { tone: "warn", title: "CLASP" });
          return;
        }
        const { active, selection } = found;
        addContext(active.path, selection);
        focus();
        prefill(`Fix the selected code in ${active.path} (lines ${selection.startLine}-${selection.endLine}).`);
      };

      const reviewChanges = () => {
        focus();
        prefill("Review the current uncommitted changes in this workspace and tell me what to fix.");
      };

      const suggest = (kind) => {
        const active = readActive();
        if (kind === "review") {
          reviewChanges();
          return;
        }
        if (!active) {
          notify("Open a file in the editor first", { tone: "warn", title: "CLASP" });
          focus();
          return;
        }
        if (kind === "explain") {
          addContext(active.path, active.selection);
          focus();
          prefill(`Explain ${active.path}.`);
        } else if (kind === "fix") {
          if (!active.selection) {
            notify("Select the code you want fixed", { tone: "warn", title: "CLASP" });
            focus();
            return;
          }
          addContext(active.path, active.selection);
          focus();
          prefill(`Fix the selected code in ${active.path} (lines ${active.selection.startLine}-${active.selection.endLine}).`);
        } else if (kind === "tests") {
          addContext(active.path, null);
          focus();
          prefill(`Write tests for ${active.path}.`);
        }
      };

      // ------------------------------------------------------------ @ mentions
      // The classic RUN composer accepts @path / @folder / @mcp-server tags; the
      // IDE composer must accept the same language because the engine parses the
      // task text for workspace mentions and MCP grants. MCP servers are tagged
      // bare (@unified) so they cannot be confused with quoted paths.
      const MENTION_GATED_TOOLS = [
        { path: "nano-banana", kind: "tool", detail: "Gemini image generation · uses stored Gemini key" },
        { path: "fal-media", kind: "tool", detail: "fal.ai image/video generation · uses stored fal key" },
      ];
      let mentionTimer = 0;
      let mentionRequest = 0;
      let mentionItems = [];
      let mentionIndex = 0;
      let mentionRange = null;
      const mentionRpc = async (method, params) => {
        if (!window.clasp || typeof window.clasp.rpc !== "function") {
          throw new Error("CLASP bridge unavailable — relaunch the app");
        }
        const res = await window.clasp.rpc(method, params || {});
        if (!res || res.ok !== true) throw new Error((res && res.error) || `rpc ${method} failed`);
        return res.result;
      };
      const closeMentions = () => {
        mentionMenu.hidden = true;
        mentionMenu.replaceChildren();
        input.setAttribute("aria-expanded", "false");
        input.removeAttribute("aria-activedescendant");
        mentionItems = [];
        mentionIndex = 0;
        mentionRange = null;
      };
      const activeMention = () => {
        const caret = Number(input.selectionStart);
        if (!Number.isFinite(caret) || caret < 1) return null;
        const before = input.value.slice(0, caret);
        const match = /(^|[\s([{])@([^@"\r\n]{0,240})$/.exec(before);
        if (!match) return null;
        const start = before.lastIndexOf("@");
        if (start < 0) return null;
        return { start, end: caret, query: String(match[2] || "").trim() };
      };
      const paintMentionSelection = () => {
        const options = [...mentionMenu.querySelectorAll("[role=option]")];
        options.forEach((node, index) => {
          const selected = index === mentionIndex;
          node.classList.toggle("selected", selected);
          node.setAttribute("aria-selected", selected ? "true" : "false");
          if (selected) {
            input.setAttribute("aria-activedescendant", node.id);
            node.scrollIntoView({ block: "nearest" });
          }
        });
      };
      const chooseMention = (item) => {
        const active = mentionRange || activeMention();
        if (!active || !item || !item.path) return;
        const token = item.kind === "tool" || item.kind === "mcp"
          ? `@${String(item.path).replace(/\\/g, "/")}`
          : `@"${String(item.path).replace(/\\/g, "/") + (item.kind === "folder" && item.path !== "." ? "/" : "")}"`;
        input.setRangeText(`${token} `, active.start, active.end, "end");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        closeMentions();
        input.focus();
      };
      const renderMentions = (items, truncated) => {
        mentionItems = Array.isArray(items) ? items : [];
        mentionIndex = 0;
        mentionMenu.replaceChildren();
        if (!mentionItems.length) {
          mentionMenu.append(el("div", { class: "ag-mention-empty" }, "No matching workspace paths or MCP servers"));
        } else {
          mentionItems.forEach((item, index) => {
            const option = el("button", {
              id: `agMentionOption${index}`,
              class: "ag-mention-option",
              type: "button",
              role: "option",
              "aria-selected": index === 0 ? "true" : "false",
              title: item.path,
            },
              el("span", { class: `ag-mention-kind ${item.kind}` }, item.kind === "folder" ? "DIR" : item.kind === "tool" ? "TOOL" : item.kind === "mcp" ? "MCP" : "FILE"),
              el("span", { class: "ag-mention-path" }, item.path),
              item.detail ? el("span", { class: "ag-mention-detail" }, item.detail) : "");
            option.addEventListener("mousedown", (event) => {
              event.preventDefault();
              chooseMention(item);
            });
            mentionMenu.append(option);
          });
        }
        if (truncated) mentionMenu.append(el("div", { class: "ag-mention-note" }, "Large workspace · type more to narrow"));
        mentionMenu.hidden = false;
        input.setAttribute("aria-expanded", "true");
        paintMentionSelection();
      };
      const refreshMentions = () => {
        const active = activeMention();
        if (!active) { closeMentions(); return; }
        mentionRange = active;
        const request = ++mentionRequest;
        mentionMenu.hidden = false;
        mentionMenu.replaceChildren(el("div", { class: "ag-mention-empty" }, "Finding workspace paths and MCP servers…"));
        input.setAttribute("aria-expanded", "true");
        void mentionRpc("listWorkspaceMentions", { query: active.query, limit: 24 })
          .then((result) => {
            if (request !== mentionRequest) return;
            const current = activeMention();
            if (!current || current.start !== active.start || current.query !== active.query) return;
            mentionRange = current;
            const needle = String(active.query || "").toLowerCase();
            const tools = MENTION_GATED_TOOLS.filter((item) => !needle || item.path.includes(needle) || item.detail.toLowerCase().includes(needle));
            renderMentions([...tools, ...(Array.isArray(result && result.items) ? result.items : [])], result && result.truncated === true);
          })
          .catch(() => {
            if (request !== mentionRequest) return;
            renderMentions([], false);
          });
      };
      const scheduleMentions = () => {
        if (mentionTimer) window.clearTimeout(mentionTimer);
        mentionTimer = window.setTimeout(() => { mentionTimer = 0; refreshMentions(); }, 80);
      };
      const onMentionKeyDown = (event) => {
        if (mentionMenu.hidden) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!mentionItems.length) return;
          const delta = event.key === "ArrowDown" ? 1 : -1;
          mentionIndex = (mentionIndex + delta + mentionItems.length) % mentionItems.length;
          paintMentionSelection();
          return;
        }
        if ((event.key === "Enter" || event.key === "Tab") && mentionItems[mentionIndex]) {
          event.preventDefault();
          event.stopImmediatePropagation();
          chooseMention(mentionItems[mentionIndex]);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeMentions();
        }
      };
      input.addEventListener("input", scheduleMentions);
      input.addEventListener("keydown", onMentionKeyDown);
      input.addEventListener("blur", () => window.setTimeout(closeMentions, 120));

      const submit = async (text) => {
        if (text != null && String(text).length) {
          input.value = String(text);
          refreshPreview();
        }
        await send();
      };

      const toggle = () => {
        try {
          if (runtime && typeof runtime.toggleView === "function") {
            runtime.toggleView("agent");
            return;
          }
          if (host) host.hidden = !host.hidden;
        } catch { /* best effort */ }
      };

      // --- event wiring -------------------------------------------------------
      const on = (name, handler) => {
        if (!runtime || typeof runtime.on !== "function") return;
        try {
          const off = runtime.on(name, handler);
          if (typeof off === "function") unsubs.push(off);
        } catch (err) {
          try {
            console.warn(`[IDE agent] could not subscribe ${name}`, err);
          } catch { /* ignore */ }
        }
      };

      newBtn.addEventListener("click", () => {
        void newSession();
      });
      stopBtn.addEventListener("click", stopRun);
      clearBtn.addEventListener("click", clear);
      sendBtn.addEventListener("click", () => {
        void send();
      });
      input.addEventListener("input", () => {
        clearComposerError();
        refreshPreview();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        void send();
      });
      ctxChip.addEventListener("click", toggleContext);
      ctxChip.addEventListener("dblclick", (event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        resetContextTarget();
      });
      planChip.addEventListener("click", togglePlanMode);

      on("run:state", safe("run:state", handleStateEvent));
      on("run:entry", safe("run:entry", handleEntryEvent));
      on("run:permission", safe("run:permission", handlePermissionEvent));
      on("editor:active", safe("editor:active", refreshContextSurfaces));
      on("editor:cursor", safe("editor:cursor", scheduleCursorContext));
      on("editor:closed", safe("editor:closed", refreshContextSurfaces));
      on("ide:ready", safe("ide:ready", () => {
        refreshMeters();
        refreshContextSurfaces();
        const run = runApi();
        if (run && typeof run.isRunning === "function" && run.isRunning() && status === "idle") {
          setStatus("thinking");
        }
      }));
      on("ide:enabled", safe("ide:enabled", () => {
        suspended = false;
        syncQuickPolling();
        refreshMeters();
        refreshContextSurfaces();
        scrollIfPinned();
      }));
      on("ide:disabled", () => {
        suspended = true;
        syncQuickPolling();
      });
      on("workspace:changed", safe("workspace:changed", () => {
        refreshContextSurfaces();
      }));

      // --- commands -----------------------------------------------------------
      const register = (command) => {
        if (!runtime || !runtime.commands || typeof runtime.commands.register !== "function") return;
        try {
          runtime.commands.register(command);
        } catch (err) {
          try {
            console.warn(`[IDE agent] command ${command.id} not registered`, err);
          } catch { /* ignore */ }
        }
      };
      register({
        id: "agent.toggle",
        title: "Toggle CLASP agent pane",
        group: "CLASP",
        run: () => toggle(),
      });
      register({
        id: "agent.newSession",
        title: "CLASP: new session",
        group: "CLASP",
        run: () => newSession(),
      });
      register({
        id: "agent.askSelection",
        title: "CLASP: ask about selection",
        keybinding: "Ctrl+I",
        group: "CLASP",
        run: () => askSelection(),
      });
      register({
        id: "agent.explainFile",
        title: "CLASP: explain active file",
        group: "CLASP",
        run: () => explainFile(),
      });
      register({
        id: "agent.fixSelection",
        title: "CLASP: fix selection",
        group: "CLASP",
        run: () => fixSelection(),
      });
      register({
        id: "agent.reviewChanges",
        title: "CLASP: review changes",
        group: "CLASP",
        run: () => reviewChanges(),
      });

      // --- initial paint ------------------------------------------------------
      paintPlanChip();
      setStatus("idle");
      refreshMeters();
      refreshContextSurfaces();
      updateRunChrome();
      setEmpty(true);

      liveAgent = {
        focus,
        askAbout,
        submit,
        addContext,
        hydrate,
        clear,
        toggle,
        // Extra lifecycle/helpers (main.js may ignore).
        isRunning: () => isRunningNow(),
        destroy() {
          if (disposed) return;
          disposed = true;
          syncQuickPolling();
          window.removeEventListener("focus", syncQuickPolling);
          document.removeEventListener("visibilitychange", syncQuickPolling);
          if (mentionTimer) window.clearTimeout(mentionTimer);
          mentionRequest++;
          meterObserver.disconnect();
          cancelPaint(meterScheduled);
          cancelPaint(cursorScheduled);
          cancelPaint(replayScheduled);
          for (const off of unsubs.splice(0)) {
            try {
              off();
            } catch { /* ignore */ }
          }
          replayQueue = [];
          replayScheduled = 0;
          liveAgent = null;
        },
      };
      return liveAgent;
    },
  };

  /** Minimal element factory used only if window.UI.el is unavailable. */
  function fallbackEl(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null) continue;
      if (key === "class") node.className = value;
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (["disabled", "checked", "selected", "hidden", "open"].includes(key)) {
        if (value) node[key] = true;
      } else node.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }
})();

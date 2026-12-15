/* CLASP IDE MODE — workbench bootstrap (owner: Lead).
   Turns the existing desktop shell into a VSCode-class workbench without a
   second engine: the IDE drives the SAME run controller, project switching and
   permission handling as the classic screens (window.ClaspApp in app.js).

   Loaded last (after every ide/*.js module and app.js). It creates the single
   runtime object described in docs/IDE-MODE-CONTRACT.md §3, inits the modules
   in contract order, owns the command registry + keydown dispatcher, the
   overlay stack, the statusbar, the layout/resizers, theme persistence and the
   ide-event bridge. */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};
  IDE.version = 1;

  const MODULE_ORDER = ["editor", "explorer", "search", "git", "terminal", "palette", "agent"];
  const SIDEBAR_VIEWS = ["explorer", "search", "git"];
  const PREF = {
    enabled: "clasp.ide.enabled",
    view: "clasp.ide.view",
    theme: "clasp.ide.theme",
    sidebar: "clasp.ide.sidebar",
    agent: "clasp.ide.agent",
    term: "clasp.ide.term",
    sidebarW: "clasp.ide.sidebarW",
    agentW: "clasp.ide.agentW",
    termH: "clasp.ide.termH",
  };

  // --- state -----------------------------------------------------------------
  const NARROW_BREAKPOINT = 1024;
  const state = {
    enabled: false,
    booted: false,
    booting: false,
    failed: false,
    view: "explorer",
    theme: "ink",
    sidebar: true,
    agent: true,
    term: false,
    sidebarW: 264,
    agentW: 392,
    termH: 230,
    root: "",
    rootName: "",
    /** True while the window is below NARROW_BREAKPOINT: side panes become
     *  on-demand overlay drawers instead of eating the editor column. */
    narrow: false,
    savedSidebar: true,
    savedAgent: true,
  };
  const faults = [];
  const bootMsgs = [];

  // --- tiny dom helpers ------------------------------------------------------
  const $ = (sel) => document.querySelector(sel);
  function make(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function prefGet(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : raw;
    } catch {
      return fallback;
    }
  }
  function prefSet(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch {
      /* private mode */
    }
  }
  function prefBool(key, fallback) {
    const raw = prefGet(key, null);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return fallback;
  }
  function prefNum(key, fallback) {
    const num = Number(prefGet(key, ""));
    return Number.isFinite(num) && num > 0 ? num : fallback;
  }

  // --- bus -------------------------------------------------------------------
  const bus = new EventTarget();
  function on(name, cb) {
    const handler = (event) => {
      try {
        cb(event.detail);
      } catch (error) {
        console.error(`[clasp ide] listener for ${name} failed:`, error);
      }
    };
    bus.addEventListener(name, handler);
    return () => bus.removeEventListener(name, handler);
  }
  function emit(name, detail) {
    try {
      bus.dispatchEvent(new CustomEvent(name, { detail }));
    } catch (error) {
      console.error(`[clasp ide] emit ${name} failed:`, error);
    }
  }

  // --- overlay stack ---------------------------------------------------------
  const overlayStack = [];
  const overlays = {
    push(overlay) {
      if (!overlay || typeof overlay.close !== "function") return;
      overlayStack.push(overlay);
    },
    pop() {
      overlayStack.pop();
    },
    top() {
      return overlayStack[overlayStack.length - 1] || null;
    },
    size() {
      return overlayStack.length;
    },
    closeTop() {
      return closeTopOverlay();
    },
  };
  function closeTopOverlay() {
    const top = overlayStack[overlayStack.length - 1];
    if (!top) return false;
    try {
      top.close();
    } catch (error) {
      console.error("[clasp ide] overlay close failed:", error);
    }
    const index = overlayStack.lastIndexOf(top);
    if (index >= 0) overlayStack.splice(index, 1);
    return true;
  }

  // --- command registry + keybindings ---------------------------------------
  const commands = new Map();
  const bindings = new Map();

  function registerCommand(cmd) {
    if (!cmd || typeof cmd.id !== "string" || !cmd.id) return;
    commands.set(cmd.id, {
      id: cmd.id,
      title: typeof cmd.title === "string" && cmd.title ? cmd.title : cmd.id,
      keybinding: typeof cmd.keybinding === "string" ? cmd.keybinding : "",
      group: typeof cmd.group === "string" && cmd.group ? cmd.group.toUpperCase() : "IDE",
      run: typeof cmd.run === "function" ? cmd.run : () => {},
      when: typeof cmd.when === "function" ? cmd.when : null,
    });
    rebuildBindings();
  }

  function normalizeCombo(combo) {
    const parts = String(combo || "")
      .toLowerCase()
      .replace(/\s+/g, "")
      .split("+")
      .filter(Boolean)
      .map((part) => {
        if (part === "cmd" || part === "command" || part === "meta" || part === "mod") return "ctrl";
        if (part === "option") return "alt";
        if (part === "control") return "ctrl";
        if (part === "delete") return "del";
        return part;
      });
    if (!parts.length) return "";
    const key = parts.pop();
    const mods = new Set(parts);
    const ordered = ["ctrl", "alt", "shift"].filter((mod) => mods.has(mod));
    return [...ordered, key].join("+");
  }

  function eventCombo(event) {
    const key = String(event.key || "").toLowerCase();
    if (!key) return "";
    const mods = [];
    if (event.ctrlKey || event.metaKey) mods.push("ctrl");
    if (event.altKey) mods.push("alt");
    if (event.shiftKey) mods.push("shift");
    if (!mods.length) return key;
    return [...mods, key].join("+");
  }

  function rebuildBindings() {
    bindings.clear();
    for (const cmd of commands.values()) {
      if (!cmd.keybinding) continue;
      const combo = normalizeCombo(cmd.keybinding);
      if (combo) bindings.set(combo, cmd.id);
    }
  }

  async function runCommand(id) {
    const cmd = commands.get(id);
    if (!cmd) return false;
    try {
      if (cmd.when && !cmd.when()) return false;
      await cmd.run();
      return true;
    } catch (error) {
      console.error(`[clasp ide] command ${id} failed:`, error);
      runtime.ui.notify(String(error && error.message ? error.message : error), {
        tone: "error",
        title: "IDE",
      });
      return false;
    }
  }

  // --- rpc wrappers ----------------------------------------------------------
  function bridgeRpc(kind) {
    return async (method, params = {}) => {
      const bridge = window.clasp;
      if (!bridge || typeof bridge[kind] !== "function") {
        throw new Error("IDE bridge unavailable — rebuild the app and restart");
      }
      let res;
      try {
        res = await bridge[kind](method, params);
      } catch (error) {
        throw new Error(error && error.message ? error.message : String(error));
      }
      if (res && res.ok === false) throw new Error(res.error || `${method} failed`);
      if (res && typeof res === "object" && "result" in res) return res.result;
      return res;
    };
  }

  // --- statusbar -------------------------------------------------------------
  const status = {
    root: "",
    branch: "",
    ahead: 0,
    behind: 0,
    gitDirty: 0,
    cursor: "",
    selection: "",
    language: "",
    indent: "",
    eol: "",
    encoding: "UTF-8",
    agent: "idle",
    term: "",
    watch: "",
    theme: "",
  };
  let statusFrame = 0;

  function updateStatus(patch) {
    if (!patch || typeof patch !== "object") return;
    let changed=false;
    for (const key of Object.keys(patch)) {
      if (patch[key] == null) {
        if (Object.hasOwn(status,key)) { delete status[key]; changed=true; }
      } else if (status[key] !== patch[key]) { status[key]=patch[key]; changed=true; }
    }
    if (changed) scheduleStatus();
  }

  function scheduleStatus() {
    if (statusFrame) return;
    statusFrame = window.requestAnimationFrame(() => {
      statusFrame = 0;
      renderStatus();
    });
  }

  function statusItem(text, { title = "", cls = "", onClick = null } = {}) {
    const node = document.createElement(onClick ? "button" : "span");
    node.className = `ide-status-item${cls ? ` ${cls}` : ""}`;
    if (onClick) node.type = "button";
    if (title) node.title = title;
    const label = document.createElement("b");
    label.textContent = String(text);
    node.appendChild(label);
    if (onClick) node.addEventListener("click", onClick);
    return node;
  }

  function statusPlain(text, { title = "", cls = "" } = {}) {
    const node = document.createElement("span");
    node.className = `ide-status-item${cls ? ` ${cls}` : ""}`;
    if (title) node.title = title;
    node.textContent = String(text);
    return node;
  }

  const AGENT_LABELS = {
    idle: "ASSISTANT",
    thinking: "THINKING",
    tooling: "TOOLING",
    verifying: "VERIFYING",
    waiting: "APPROVAL",
    done: "DONE",
    error: "ERROR",
  };

  function renderStatus() {
    const bar = $("#ideStatusbar");
    if (!bar) return;

    const leftGroup = make("div", "ide-status-group");
    const rightGroup = make("div", "ide-status-group right");

    leftGroup.appendChild(
      statusItem(status.root || "NO WORKSPACE", {
        title: "Workspace root — click to reveal the explorer",
        cls: status.root ? "" : "err",
        onClick: () => setView("explorer"),
      }),
    );
    if (status.branch) {
      const drift = status.ahead || status.behind ? ` ↑${status.ahead || 0} ↓${status.behind || 0}` : "";
      leftGroup.appendChild(
        statusItem(`⑂ ${status.branch}${drift}${status.gitDirty ? ` *${status.gitDirty}` : ""}`, {
          title: "Git branch — click to open source control",
          cls: status.gitDirty ? "accent" : "",
          onClick: () => setView("git"),
        }),
      );
    }
    if (status.branch) leftGroup.children[1].dataset.item="branch";
    const agentState = AGENT_LABELS[status.agent] || "ASSISTANT";
    leftGroup.appendChild(
      statusItem(`✳ ${agentState}`, {
        title: "CLASP agent — click to open the assistant pane",
        cls: ["thinking", "tooling", "verifying"].includes(status.agent) ? "agent-running" : "",
        onClick: () => {
          if (!state.agent) toggleView("agent");
          runtime.mods.agent && runtime.mods.agent.focus && runtime.mods.agent.focus();
        },
      }),
    );
    // Terminal afffordance is ALWAYS visible (VSCode-style bottom-panel button),
    // not only while the panel is open — otherwise the integrated terminal is
    // undiscoverable unless you already know Ctrl+`.
    leftGroup.appendChild(
      statusItem(status.term ? "▣ TERMINAL" : "▣ TERMINAL", {
        title: status.term
          ? "Integrated terminal is open — click to hide (Ctrl+`)"
          : "Open the integrated terminal (Ctrl+`) — multiple folder sessions supported",
        cls: status.term ? "accent term-on" : "term-off",
        onClick: () => toggleView("terminal"),
      }),
    );
    leftGroup.appendChild(
      statusItem("◈ IMAGE STUDIO", {
        title: "Open Image Studio for the current project",
        onClick: () => void runCommand("ide.imageStudio"),
      }),
    );
    // Middle-section special views: reasoning and live preview open as documents
    // or beside the current file in a split (editor API owns the panes).
    leftGroup.appendChild(
      statusItem("◉ REASONING", {
        title: "Open the live model reasoning in the editor split (Ctrl+\\ to split, or command palette for full document)",
        cls: "view-reasoning-off",
        onClick: () => openReasoningView(true),
      }),
    );
    leftGroup.appendChild(
      statusItem("◈ MODELS", {
        title: "Model manager — installed models, recommended Qwen4 top pick, portable profile export/import",
        cls: "view-models-off",
        onClick: () => {
          if (window.ClaspModelManager && typeof window.ClaspModelManager.open === "function") {
            window.ClaspModelManager.open();
          }
        },
      }),
    );
    leftGroup.appendChild(
      statusItem("■ LLAMA", {
        title: "Stop the local llama-server (asks for confirmation; hidden when none is running)",
        cls: "ide-llama-status",
        onClick: () => {
          if (window.ClaspModelManager && typeof window.ClaspModelManager.stopLlama === "function") {
            void window.ClaspModelManager.stopLlama();
          }
        },
      }),
    );
    const ideLlama = leftGroup.querySelector(".ide-llama-status");
    if (ideLlama) ideLlama.hidden = true;
    leftGroup.appendChild(
      statusItem("◧ PREVIEW", {
        title: "Preview the current HTML file, project page or local app",
        cls: "view-preview-off",
        onClick: () => void runCommand("ide.preview.project"),
      }),
    );
    leftGroup.appendChild(
      statusItem("◫ SPLIT", {
        title: status.split ? "Close the editor split" : "Split the editor: keep the current file beside reasoning / preview (Ctrl+\\)",
        cls: status.split ? "accent split-on" : "",
        onClick: () => toggleEditorSplit(),
      }),
    );

    if (status.cursor) rightGroup.appendChild(statusPlain(status.cursor, { title: "Cursor line:column" }));
    if (status.selection) rightGroup.appendChild(statusPlain(status.selection, { title: "Selection size" }));
    if (status.language) rightGroup.appendChild(statusPlain(status.language.toUpperCase(), { title: "Language" }));
    if (status.indent) rightGroup.appendChild(statusPlain(status.indent, { title: "Indentation" }));
    if (status.eol) rightGroup.appendChild(statusPlain(status.eol, { title: "Line endings" }));
    if (status.encoding) rightGroup.appendChild(statusPlain(status.encoding, { title: "Encoding" }));
    rightGroup.appendChild(
      statusItem(state.theme === "paper" ? "PAPER" : "INK", {
        title: "Toggle IDE theme",
        onClick: () => toggleTheme(),
      }),
    );
    rightGroup.appendChild(statusItem("CLASP IDE", { title: "CLASP IDE mode (Ctrl+Shift+I to exit)" }));

    // Streaming tokens and cursor changes may arrive between pointerdown and
    // click. Keep the actual controls mounted, including their focus and scroll.
    if (!bar.firstElementChild || bar.children.length !== 2) {
      bar.replaceChildren(leftGroup,rightGroup);
    } else {
      const current = bar.firstElementChild;
      // The branch is the only optional left-hand item.
      const controls=Array.from(leftGroup.children);
      const hadBranch = current.children[1]?.dataset.item === "branch";
      if (hadBranch && !status.branch) current.children[1].remove();
      if (!hadBranch && status.branch) current.insertBefore(controls[1],current.children[1]);
      for (let i=0; i<controls.length; i++) {
        const old = current.children[i], fresh = controls[i];
        if (old.className!==fresh.className) old.className=fresh.className;
        if (old.title!==fresh.title) old.title=fresh.title;
        if (old.textContent!==fresh.textContent) old.firstElementChild.textContent=fresh.textContent;
      }
      const right = bar.lastElementChild;
      if (right.textContent!==rightGroup.textContent) right.replaceChildren(...rightGroup.childNodes);
    }
    queueMicrotask(() => {
      try { window.ClaspModelManager && window.ClaspModelManager.syncStop && window.ClaspModelManager.syncStop(); } catch { /* non-fatal */ }
    });
  }

  // --- runtime ---------------------------------------------------------------
  const runtime = {
    version: 1,
    root: "",
    rpc: bridgeRpc("rpc"),
    ideRpc: bridgeRpc("ideRpc"),
    on,
    emit,
    ui: window.UI,
    mods: {},
    overlays,
    commands: {
      register: registerCommand,
      list: () => Array.from(commands.values()),
      run: (id) => runCommand(id),
    },
    status: { update: updateStatus },
    openFile(path, opts) {
      const editor = runtime.mods.editor;
      if (!editor || typeof editor.open !== "function") {
        runtime.ui.notify("Editor module unavailable", { tone: "error", title: "IDE" });
        return;
      }
      return editor.open(path, opts);
    },
    toggleView,
    focusAgent() {
      const agent = runtime.mods.agent;
      if (agent && typeof agent.focus === "function") agent.focus();
    },
  };

  // --- middle-section special views (reasoning / live preview) ----------------
  // The editor module owns the panes; main.js is the command/statusbar doorway
  // and keeps `status.split` in sync from the `editor:split` bus event.
  function editorModule() {
    const editor = runtime.mods.editor;
    return editor && typeof editor === "object" ? editor : null;
  }
  // The editor module owns split state; main.js mirrors it into the statusbar.
  // The mirror must tolerate the module applying/emitting its state a tick after
  // toggleSplit()/openReasoning() returns (harness caught a stale "SPLIT on"
  // chip when a close was observed before the editor:split event landed), so we
  // refresh now AND once more on the next frames.
  let splitStatusTimer = 0;
  function scheduleSplitStatusSync(delay = 90) {
    if (splitStatusTimer) window.clearTimeout(splitStatusTimer);
    splitStatusTimer = window.setTimeout(() => {
      splitStatusTimer = 0;
      refreshSplitStatus();
    }, delay);
  }
  function refreshSplitStatus() {
    const editor = editorModule();
    if (editor && typeof editor.getSplit === "function") {
      try {
        const split = editor.getSplit();
        updateStatus({ split: split && (split.open === undefined ? !!split : !!split.open) ? "ON" : "" });
        return;
      } catch {
        /* fall through to off */
      }
    }
    updateStatus({ split: "" });
  }
  function toggleEditorSplit() {
    const editor = editorModule();
    if (!editor || typeof editor.toggleSplit !== "function") {
      runtime.ui.notify("Editor module unavailable", { tone: "error", title: "IDE" });
      return;
    }
    editor.toggleSplit();
    refreshSplitStatus();
    scheduleSplitStatusSync();
  }
  function openReasoningView(split = false) {
    const editor = editorModule();
    if (!editor || typeof editor.openReasoning !== "function") {
      runtime.ui.notify("Reasoning view unavailable — rebuild the app", { tone: "error", title: "IDE" });
      return;
    }
    editor.openReasoning({ split: split === true });
    refreshSplitStatus();
    scheduleSplitStatusSync();
  }
  async function promptPreviewUrl() {
    const answer = await runtime.ui.textInputDialog({
      title: "Live preview URL",
      message: "Local dev-server URL (the IDE can embed http://127.0.0.1:<port>). Example: http://127.0.0.1:5173/",
      initial: "http://127.0.0.1:5173/",
      placeholder: "http://127.0.0.1:5173/",
      confirmLabel: "OPEN PREVIEW",
    });
    return answer == null ? null : String(answer).trim();
  }
  function normalizePreviewUrl(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
      if (!/^https?:$/.test(url.protocol)) return null;
      return url.href;
    } catch {
      return null;
    }
  }
  async function openPreviewView(split = true, explicitUrl = null) {
    const editor = editorModule();
    if (!editor || typeof editor.openPreview !== "function") {
      runtime.ui.notify("Live preview unavailable — rebuild the app", { tone: "error", title: "IDE" });
      return;
    }
    const url = explicitUrl || (await promptPreviewUrl());
    if (!url) return;
    const normalized = normalizePreviewUrl(url);
    if (!normalized) {
      runtime.ui.notify("That is not a valid http(s) URL", { tone: "warn", title: "Preview" });
      return;
    }
    editor.openPreview({ url: normalized, split: split === true });
    refreshSplitStatus();
    scheduleSplitStatusSync();
  }
  async function openPreviewFileView(split = true) {
    const editor = editorModule();
    if (!editor || typeof editor.openPreview !== "function") {
      runtime.ui.notify("Live preview unavailable — rebuild the app", { tone: "error", title: "IDE" });
      return;
    }
    const answer = await runtime.ui.textInputDialog({
      title: "Preview workspace HTML file",
      message: "Workspace-relative HTML/SVG path. Relative assets only load in Electron webview mode; otherwise a static preview is shown.",
      initial: "index.html",
      placeholder: "index.html",
      confirmLabel: "OPEN PREVIEW",
    });
    if (answer == null) return;
    const rel = String(answer).trim().replace(/^[\\/]+|[\\/]+$/g, "");
    if (!rel) return;
    editor.openPreview({ path: rel, split: split === true });
    refreshSplitStatus();
    scheduleSplitStatusSync();
  }

  // --- layout ----------------------------------------------------------------
  function applyLayout() {
    const shell = $("#ideShell");
    const rootEl = $("#ideRoot");
    if (!shell || !rootEl) return;
    shell.classList.toggle("no-sidebar", !state.sidebar);
    shell.classList.toggle("no-agent", !state.agent);
    shell.classList.toggle("term-open", !!state.term);
    rootEl.style.setProperty("--ide-sidebar-w", `${Math.round(state.sidebarW)}px`);
    rootEl.style.setProperty("--ide-agent-w", `${Math.round(state.agentW)}px`);
    rootEl.style.setProperty("--ide-term-h", `${Math.round(state.termH)}px`);

    for (const view of SIDEBAR_VIEWS) {
      const pane = document.querySelector(`.ide-pane[data-pane="${view}"]`);
      if (pane) pane.hidden = !(state.sidebar && state.view === view);
    }
    const termHost = $("#ideTerminalHost");
    if (termHost) termHost.hidden = !state.term;
    const termResizer = $("#ideTerminalResizer");
    if (termResizer) termResizer.hidden = !state.term;

    const sidebarResizer = $("#ideSidebarResizer");
    if (sidebarResizer) sidebarResizer.hidden = !state.sidebar;
    const agentResizer = $("#ideAgentResizer");
    if (agentResizer) agentResizer.hidden = !state.agent;

    document.querySelectorAll(".ide-rail-btn[data-ide-view]").forEach((btn) => {
      const view = btn.dataset.ideView;
      let active = false;
      if (view === "agent") active = state.agent;
      else active = state.sidebar && state.view === view;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });

    const agentRail = document.querySelector('.ide-rail-btn[data-ide-view="agent"]');
    if (agentRail) agentRail.classList.toggle("active", !!state.agent);

    updateStatus({
      term: state.term ? "ON" : "",
      theme: state.theme,
    });
  }

  function setView(view, { toggle = true } = {}) {
    if (view === "agent") {
      state.agent = toggle ? !state.agent : true;
      persistLayout();
      applyLayout();
      emit("view:changed", { view: state.agent ? "agent" : state.view });
      if (state.agent) runtime.focusAgent();
      return;
    }
    if (view === "terminal") {
      state.term = toggle ? !state.term : true;
      persistLayout();
      applyLayout();
      emit("view:changed", { view: state.term ? "terminal" : state.view });
      const terminal = runtime.mods.terminal;
      if (terminal && typeof terminal.toggle === "function") {
        // Modules are told the explicit layout state; they apply their own UI and
        // never route back through toggleView (avoids recursion).
        try {
          terminal.toggle(!!state.term);
        } catch (error) {
          console.error("[clasp ide] terminal toggle failed:", error);
        }
      }
      return;
    }
    if (view === "sidebar") {
      state.sidebar = toggle ? !state.sidebar : true;
      persistLayout();
      applyLayout();
      emit("view:changed", { view: state.view });
      return;
    }
    if (!SIDEBAR_VIEWS.includes(view)) return;
    const same = state.view === view && state.sidebar;
    if (same && toggle) {
      state.sidebar = false;
    } else {
      state.view = view;
      state.sidebar = true;
    }
    persistLayout();
    applyLayout();
    emit("view:changed", { view: state.view });
    const mod = runtime.mods[state.view];
    if (state.sidebar && mod) {
      try {
        if (typeof mod.activate === "function") mod.activate();
        else if (typeof mod.focus === "function") mod.focus();
      } catch (error) {
        console.error(`[clasp ide] activate ${state.view} failed:`, error);
      }
    }
  }

  function toggleView(view) {
    setView(view, { toggle: true });
  }

  function persistLayout() {
    prefSet(PREF.view, state.view);
    prefSet(PREF.sidebar, state.sidebar ? "1" : "0");
    prefSet(PREF.agent, state.agent ? "1" : "0");
    prefSet(PREF.term, state.term ? "1" : "0");
    prefSet(PREF.sidebarW, String(Math.round(state.sidebarW)));
    prefSet(PREF.agentW, String(Math.round(state.agentW)));
    prefSet(PREF.termH, String(Math.round(state.termH)));
  }

  function applyTheme(theme, { persist = true } = {}) {
    state.theme = theme === "paper" ? "paper" : "ink";
    document.body.dataset.ideTheme = state.theme;
    if (persist) prefSet(PREF.theme, state.theme);
    updateStatus({ theme: state.theme });
    emit("theme:changed", { theme: state.theme });
  }

  function toggleTheme() {
    applyTheme(state.theme === "ink" ? "paper" : "ink");
  }

  // --- mode switch -----------------------------------------------------------
  function updateToggleButton() {
    const btn = $("#ideToggle");
    if (!btn) return;
    btn.textContent = state.enabled ? "EXIT IDE" : "IDE";
    btn.setAttribute("aria-pressed", state.enabled ? "true" : "false");
    btn.title = state.enabled ? "Exit IDE mode (Ctrl+Shift+I)" : "IDE MODE (Ctrl+Shift+I)";
  }

  async function enable() {
    if (state.enabled) return;
    state.enabled = true;
    document.body.classList.add("ide-on");
    const rootEl = $("#ideRoot");
    if (rootEl) rootEl.hidden = false;
    prefSet(PREF.enabled, "1");
    updateToggleButton();
    if (!state.booted) {
      await boot();
    } else {
      emit("ide:enabled", { root: state.root });
    }
    window.requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }

  function disable() {
    if (!state.enabled) return;
    emit("ide:disabled", {});
    state.enabled = false;
    document.body.classList.remove("ide-on");
    const rootEl = $("#ideRoot");
    if (rootEl) rootEl.hidden = true;
    prefSet(PREF.enabled, "0");
    updateToggleButton();
  }

  async function toggle() {
    if (state.enabled) disable();
    else await enable();
  }

  // --- boot ------------------------------------------------------------------
  function showBootOverlay(text, sub) {
    const rootEl = $("#ideRoot");
    if (!rootEl) return null;
    let boot = rootEl.querySelector(".ide-boot");
    if (!boot) {
      boot = make("div", "ide-boot");
      const card = make("div", "ide-boot-card");
      card.appendChild(make("div", "ide-boot-mark", "CLASP // IDE"));
      card.appendChild(make("span", "ide-boot-line", text || "OPENING WORKSPACE"));
      if (sub) card.appendChild(make("span", "ide-boot-sub", sub));
      boot.appendChild(card);
      rootEl.appendChild(boot);
    }
    boot.hidden = false;
    return boot;
  }

  function hideBootOverlay() {
    const boot = $("#ideRoot .ide-boot");
    if (boot) boot.hidden = true;
  }

  function showFault(message) {
    const rootEl = $("#ideRoot");
    if (!rootEl) return;
    let banner = rootEl.querySelector(".ide-fault");
    if (!banner) {
      banner = make("div", "ide-fault");
      banner.setAttribute("role", "alert");
      const label = make("b", null, "IDE FAULT");
      const text = make("span", "ide-fault-text");
      const close = make("button", "ide-fault-close", "HIDE");
      close.type = "button";
      close.addEventListener("click", () => {
        banner.hidden = true;
      });
      banner.append(label, text, close);
      rootEl.appendChild(banner);
    }
    const text = banner.querySelector(".ide-fault-text");
    if (text) text.textContent = message;
    banner.hidden = false;
  }

  async function loadWorkspace() {
    const ws = await runtime.ideRpc("workspace", {});
    state.root = String(ws && ws.root ? ws.root : "");
    state.rootName = String(ws && ws.name ? ws.name : "");
    runtime.root = state.root;
    updateStatus({ root: state.rootName || state.root });
    emit("workspace:changed", { root: state.root, name: state.rootName });
    return state.root;
  }

  function synthRunState() {
    const run = window.ClaspApp && window.ClaspApp.run;
    return {
      running: !!(run && typeof run.isRunning === "function" && run.isRunning()),
      phase: run && typeof run.getPhase === "function" ? run.getPhase() : "idle",
      delivery: null,
      hydratedFromSession: false,
      progress: { mode: "idle", pct: 0, label: "idle" },
    };
  }

  function replayRunLog() {
    const run = window.ClaspApp && window.ClaspApp.run;
    let entries = [];
    try {
      entries = run && typeof run.getEntries === "function" ? run.getEntries() : [];
    } catch (error) {
      console.error("[clasp ide] run log replay failed:", error);
    }
    for (const entry of entries) emit("run:entry", { entry, replay: true });
    emit("run:state", { state: synthRunState() });
  }

  function initModules() {
    for (const name of MODULE_ORDER) {
      const mod = IDE.modules[name];
      if (!mod) {
        faults.push(`${name} module missing`);
        continue;
      }
      try {
        // Contract form is { init(runtime) }; a bare factory is tolerated so a
        // module that returns its API directly still boots.
        const api =
          typeof mod.init === "function"
            ? mod.init(runtime) || {}
            : typeof mod === "function"
              ? mod(runtime) || {}
              : mod.api || {};
        runtime.mods[name] = api;
        IDE.modules[name].api = api;
      } catch (error) {
        console.error(`[clasp ide] module ${name} init failed:`, error);
        faults.push(`${name} init failed (${error && error.message ? error.message : error})`);
        runtime.mods[name] = {};
      }
    }
  }

  async function boot() {
    if (state.booting) return;
    state.booting = true;
    showBootOverlay("OPENING WORKSPACE", "starting IDE services…");
    try {
      loadPrefs();
      applyTheme(state.theme, { persist: false });
      applyLayout();

      const bridge = window.clasp;
      const hasBridge = bridge && typeof bridge.ideRpc === "function";
      if (!hasBridge) {
        state.failed = true;
        showBootOverlay(
          "IDE BACKEND NOT AVAILABLE",
          "rebuild the app (npm run build) and restart CLASP, then press IDE again",
        );
        showFault("window.clasp.ideRpc is missing — the main-process IDE services are not wired in this build.");
        return;
      }

      try {
        await loadWorkspace();
      } catch (error) {
        console.error("[clasp ide] workspace load failed:", error);
        faults.push(`workspace: ${error && error.message ? error.message : error}`);
        showFault(`Workspace could not be opened: ${error && error.message ? error.message : error}`);
      }

      initModules();
      bindIdeEvents();
      bindRunEvents();
      bindProjectChanges();
      bindResizers();
      bindResponsive();
      bindKeys();
      registerCoreCommands();
      // Editor-module split state drives the ◫ SPLIT statusbar chip.
      on("editor:split", (detail) => {
        updateStatus({ split: detail && detail.open ? "ON" : "" });
      });
      refreshSplitStatus();

      updateStatus({ agent: "idle" });
      applyLayout();
      syncResponsive({ initial: true });
      renderStatus();
      hideBootOverlay();
      state.booted = true;
      emit("ide:ready", { root: state.root });
      emit("ide:enabled", { root: state.root });
      if (state.term) setView("terminal", { toggle: false });
      replayRunLog();
      if (faults.length) {
        showFault(`Degraded IDE: ${faults.join("; ")}. See the renderer console for details.`);
      }
    } catch (error) {
      console.error("[clasp ide] boot failed:", error);
      state.failed = true;
      showBootOverlay("IDE BOOT FAILED", String(error && error.message ? error.message : error));
      showFault(`IDE boot failed: ${error && error.message ? error.message : error}`);
    } finally {
      state.booting = false;
    }
  }

  // --- preferences -----------------------------------------------------------
  function loadPrefs() {
    const view = prefGet(PREF.view, "explorer");
    state.view = SIDEBAR_VIEWS.includes(view) ? view : "explorer";
    state.theme = prefGet(PREF.theme, "ink") === "paper" ? "paper" : "ink";
    state.sidebar = prefBool(PREF.sidebar, true);
    state.agent = prefBool(PREF.agent, true);
    state.term = prefBool(PREF.term, true);
    state.sidebarW = clamp(prefNum(PREF.sidebarW, 264), 180, 560);
    state.agentW = clamp(prefNum(PREF.agentW, 392), 280, 720);
    state.termH = clamp(prefNum(PREF.termH, 230), 120, 640);
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  // --- events from main ------------------------------------------------------
  let ideEventOff = null;
  function bindIdeEvents() {
    if (ideEventOff) return;
    const bridge = window.clasp;
    if (!bridge || typeof bridge.onIdeEvent !== "function") return;
    ideEventOff = bridge.onIdeEvent((event) => {
      if (!event || typeof event.type !== "string") return;
      switch (event.type) {
        case "fs":
          emit("fs:changed", { changes: Array.isArray(event.changes) ? event.changes : [], root: event.root });
          break;
        case "git":
          emit("git:changed", { reason: event.reason || "changed" });
          break;
        case "terminal:data":
          emit("terminal:data", event);
          break;
        case "terminal:command-end":
          emit("terminal:command-end", event);
          break;
        case "terminal:exit":
          emit("terminal:exit", event);
          break;
        case "watch":
          emit("watch:changed", event);
          updateStatus({ watch: event.watching ? "WATCH" : event.error ? "WATCH ERR" : "" });
          break;
        default:
          break;
      }
    });
  }

  let runEntryOff = null;
  let runStateOff = null;
  function bindRunEvents() {
    const app = window.ClaspApp;
    if (!app || !app.run) {
      faults.push("window.ClaspApp bridge missing (app.js)");
      return;
    }
    if (!runEntryOff && typeof app.run.onEntry === "function") {
      runEntryOff = app.run.onEntry((entry) => emit("run:entry", { entry, replay: false }));
    }
    if (!runStateOff && typeof app.run.onState === "function") {
      runStateOff = app.run.onState((runState) => emit("run:state", { state: runState }));
    }
  }

  function bindProjectChanges() {
    const app = window.ClaspApp;
    if (!app || !app.project || typeof app.project.onChange !== "function") return;
    app.project.onChange(async () => {
      try {
        // loadWorkspace() emits workspace:changed exactly once for every module.
        await loadWorkspace();
        const explorer = runtime.mods.explorer;
        if (explorer && typeof explorer.refresh === "function") explorer.refresh(true);
        runtime.ui.notify(`IDE workspace: ${state.rootName || state.root}`, {
          tone: "ok",
          title: "Project changed",
        });
      } catch (error) {
        console.error("[clasp ide] workspace change failed:", error);
        showFault(`Workspace change failed: ${error && error.message ? error.message : error}`);
      }
    });
  }

  // --- resizers --------------------------------------------------------------
  function bindResizers() {
    const shell = $("#ideShell");
    const rootEl = $("#ideRoot");
    if (!shell || !rootEl) return;

    function drag(handle, { axis, read, write, min, max, invert = false }) {
      if (!handle || handle.dataset.ideBound === "1") return;
      handle.dataset.ideBound = "1";
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const startX = event.clientX;
        const startY = event.clientY;
        const startValue = read();
        handle.classList.add("active");
        document.body.classList.add("ide-resizing");
        const onMove = (moveEvent) => {
          const delta = axis === "x" ? moveEvent.clientX - startX : moveEvent.clientY - startY;
          const next = clamp(startValue + (invert ? -delta : delta), min, max);
          write(next);
        };
        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          handle.classList.remove("active");
          document.body.classList.remove("ide-resizing");
          persistLayout();
          window.dispatchEvent(new Event("resize"));
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });
    }

    drag($("#ideSidebarResizer"), {
      axis: "x",
      read: () => state.sidebarW,
      write: (value) => {
        state.sidebarW = value;
        applyLayout();
      },
      min: 180,
      max: 560,
    });
    drag($("#ideAgentResizer"), {
      axis: "x",
      read: () => state.agentW,
      write: (value) => {
        state.agentW = value;
        applyLayout();
      },
      min: 280,
      max: 720,
      invert: true,
    });
    drag($("#ideTerminalResizer"), {
      axis: "y",
      read: () => state.termH,
      write: (value) => {
        state.termH = value;
        applyLayout();
      },
      min: 120,
      max: 640,
      invert: true,
    });
  }

  // --- responsive side panes -------------------------------------------------
  // Below ~1024px two fixed side columns would leave a sliver for the editor
  // (the app window can shrink to 880×600). Enter "narrow": remember the user's
  // pane choice, collapse both drawers, and let the rail re-open them on demand.
  // Widening restores the pre-narrow layout. Toggling while narrow is respected
  // because this only acts when the breakpoint is crossed.
  let responsiveBound = false;
  function syncResponsive({ initial = false } = {}) {
    const narrow = window.innerWidth < NARROW_BREAKPOINT;
    if (narrow === state.narrow && !initial) return;
    if (narrow) {
      if (!state.narrow) {
        state.savedSidebar = state.sidebar;
        state.savedAgent = state.agent;
        state.narrow = true;
      }
      state.sidebar = false;
      state.agent = false;
    } else {
      state.narrow = false;
      state.sidebar = state.savedSidebar !== false;
      state.agent = state.savedAgent !== false;
    }
    applyLayout();
  }
  function bindResponsive() {
    if (responsiveBound) return;
    responsiveBound = true;
    let timer = 0;
    window.addEventListener("resize", () => {
      if (!state.enabled) return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = 0;
        syncResponsive();
      }, 140);
    });
  }

  // --- keyboard --------------------------------------------------------------
  let keysBound = false;
  function bindKeys() {
    if (keysBound) return;
    keysBound = true;
    document.addEventListener(
      "keydown",
      (event) => {
        const combo = eventCombo(event);
        if (state.enabled === false) {
          // The workbench enters from anywhere with Ctrl+Shift+I.
          if (combo === "ctrl+shift+i") {
            event.preventDefault();
            void enable();
          }
          return;
        }
        if (event.isComposing) return;
        if (event.key === "Escape") {
          if (closeTopOverlay()) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        const modLike = event.ctrlKey || event.metaKey;
        if (!modLike) return;
        const id = bindings.get(combo);
        if (!id) return;
        event.preventDefault();
        event.stopPropagation();
        void runCommand(id);
      },
      true,
    );
  }

  function registerCoreCommands() {
    registerCommand({
      id: "ide.toggle",
      title: "IDE: Toggle IDE mode",
      keybinding: "Ctrl+Shift+I",
      group: "IDE",
      run: () => toggle(),
    });
    registerCommand({
      id: "ide.exit",
      title: "IDE: Exit IDE mode",
      group: "IDE",
      run: () => disable(),
    });
    registerCommand({
      id: "ide.sidebar.toggle",
      title: "View: Toggle sidebar",
      keybinding: "Ctrl+B",
      group: "VIEW",
      run: () => toggleView("sidebar"),
    });
    registerCommand({
      id: "ide.view.explorer",
      title: "View: Explorer",
      keybinding: "Ctrl+Shift+E",
      group: "VIEW",
      run: () => setView("explorer"),
    });
    registerCommand({
      id: "ide.view.search",
      title: "View: Search",
      keybinding: "Ctrl+Shift+F",
      group: "VIEW",
      run: () => setView("search"),
    });
    registerCommand({
      id: "ide.view.git",
      title: "View: Source control",
      keybinding: "Ctrl+Shift+G",
      group: "VIEW",
      run: () => setView("git"),
    });
    registerCommand({
      id: "ide.agent.toggle",
      title: "CLASP: Toggle agent pane",
      keybinding: "Ctrl+Shift+A",
      group: "CLASP",
      run: () => toggleView("agent"),
    });
    registerCommand({
      id: "ide.terminal.toggle",
      title: "Terminal: Toggle integrated terminal",
      keybinding: "Ctrl+`",
      group: "VIEW",
      run: () => toggleView("terminal"),
    });
    registerCommand({
      id: "ide.terminal.new",
      title: "Terminal: New terminal (workspace root)",
      group: "TERMINAL",
      run: async () => {
        const terminal = runtime.mods.terminal;
        if (!terminal || typeof terminal.newTerminal !== "function") {
          return runtime.ui.notify("Terminal module unavailable", { tone: "error", title: "IDE" });
        }
        if (!state.term) toggleView("terminal");
        await terminal.newTerminal();
      },
    });
    registerCommand({
      id: "ide.terminal.newInFolder",
      title: "Terminal: New terminal in folder…",
      group: "TERMINAL",
      run: async () => {
        const terminal = runtime.mods.terminal;
        if (!terminal || typeof terminal.openInFolder !== "function") {
          return runtime.ui.notify("Terminal module unavailable", { tone: "error", title: "IDE" });
        }
        const folder = await runtime.ui.textInputDialog({
          title: "New terminal in folder",
          message: "Workspace-relative folder (e.g. src/main). For the project root use \u201CTerminal: New terminal\u201D.",
          placeholder: "src/main",
          confirmLabel: "OPEN TERMINAL",
        });
        if (folder == null) return;
        const rel = String(folder).trim().replace(/^[\\/]+|[\\/]+$/g, "");
        if (!state.term) toggleView("terminal");
        await terminal.openInFolder(rel);
      },
    });
    registerCommand({
      id: "ide.theme.toggle",
      title: "IDE: Toggle theme (ink / paper)",
      group: "IDE",
      run: () => toggleTheme(),
    });
    registerCommand({
      id: "ide.split.toggle",
      title: "View: Toggle editor split",
      keybinding: "Ctrl+\\",
      group: "VIEW",
      run: () => toggleEditorSplit(),
    });
    registerCommand({
      id: "ide.view.reasoning.split",
      title: "View: Reasoning in editor split",
      group: "VIEW",
      run: () => openReasoningView(true),
    });
    registerCommand({
      id: "ide.view.reasoning.full",
      title: "View: Reasoning as full editor tab",
      group: "VIEW",
      run: () => openReasoningView(false),
    });
    registerCommand({
      id: "ide.imageStudio",
      title: "Image Studio: Open for current project",
      group: "VIEW",
      run: async () => {
        const response = await runtime.rpc("openImageStudio");
        if (!response?.ok) throw new Error(response?.error || "Image Studio could not open.");
      },
    });
    registerCommand({
      id: "ide.preview.project",
      title: "Preview: Current page or project",
      group: "VIEW",
      run: () => {
        const editor=editorModule();
        if (!editor?.openProjectPreview) throw new Error("The editor is still starting. Try Preview again.");
        const width=document.getElementById("ideEditorHost")?.clientWidth || 0;
        editor.openProjectPreview({split: width >= 820 && !!editor.getActive()?.path});
        refreshSplitStatus();
        scheduleSplitStatusSync();
      },
    });
    registerCommand({
      id: "ide.preview.split",
      title: "Preview: Live localhost URL in editor split",
      group: "VIEW",
      run: () => openPreviewView(true),
    });
    registerCommand({
      id: "ide.preview.full",
      title: "Preview: Live localhost URL as full editor tab",
      group: "VIEW",
      run: () => openPreviewView(false),
    });
    registerCommand({
      id: "ide.preview.file",
      title: "Preview: Workspace HTML file",
      group: "VIEW",
      run: () => openPreviewFileView(true),
    });
    registerCommand({
      id: "ide.workspace.refresh",
      title: "IDE: Refresh workspace",
      group: "IDE",
      run: async () => {
        await loadWorkspace();
        if (runtime.mods.explorer && runtime.mods.explorer.refresh) runtime.mods.explorer.refresh(true);
        if (runtime.mods.git && runtime.mods.git.refresh) runtime.mods.git.refresh();
      },
    });
  }

  // --- chrome wiring ---------------------------------------------------------
  function bindChrome() {
    const toggleBtn = $("#ideToggle");
    if (toggleBtn) toggleBtn.addEventListener("click", () => void toggle());
    const exitBtn = $("#ideExit");
    if (exitBtn) exitBtn.addEventListener("click", () => disable());
    const themeBtn = $("#ideThemeToggle");
    if (themeBtn) themeBtn.addEventListener("click", () => toggleTheme());

    document.querySelectorAll(".ide-rail-btn[data-ide-view]").forEach((btn) => {
      btn.addEventListener("click", () => toggleView(btn.dataset.ideView));
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.enabled) window.dispatchEvent(new Event("resize"));
    });
  }

  // --- public test / host hook ----------------------------------------------
  IDE.api = {
    enable,
    disable,
    toggle,
    isEnabled: () => state.enabled,
    state,
    runtime,
    faults: () => faults.slice(),
    booted: () => state.booted,
    openPane: (view) => setView(view, { toggle: false }),
    openFile: (path, opts) => runtime.openFile(path, opts),
    disposeHooks() {
      if (ideEventOff) ideEventOff();
      if (runEntryOff) runEntryOff();
      if (runStateOff) runStateOff();
      ideEventOff = runEntryOff = runStateOff = null;
    },
  };

  // --- boot on DOM ready -----------------------------------------------------
  window.addEventListener("DOMContentLoaded", () => {
    const rootEl = $("#ideRoot");
    if (!rootEl) {
      console.error("[clasp ide] #ideRoot missing from index.html — IDE mode disabled");
      return;
    }
    loadPrefs();
    applyTheme(state.theme, { persist: false });
    bindChrome();
    updateToggleButton();
    bindKeys();
    // Restore the previous mode (default: classic UI).
    if (prefBool(PREF.enabled, false)) void enable();
  });
})();

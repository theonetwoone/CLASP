/* CLASP IDE — integrated terminal panel (window.ClaspIDE.modules.terminal).

   Implements contract §5.5 plus the multi-session upgrade: up to four persistent
   shells shown as tabs, per-session log/history/cwd/busy state, and
   "open a terminal in any workspace folder" (a NEW session rooted in that
   folder — the active session is never silently cd'd while the user watches).

   The renderer is sandboxed (`contextIsolation` + `sandbox`), so the shells live
   in the main process (`IdeHost`: terminalStart/terminalExec/terminalKill, cap
   MAX_TERMINALS=4); output arrives on the renderer bus and is routed to the
   owning tab by session id. Renderer rules: classic script, IIFE, "use strict",
   no require/import/Node, no global keydown listeners (main.js owns the single
   dispatcher and the panel layout/visibility). */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  const MAX_SESSIONS = 4; // mirrors IdeHost MAX_TERMINALS (§7/§9)
  const LOG_CAP = 5000; // §5.5: cap each session log at 5000 lines
  const HISTORY_CAP = 100; // per-session ArrowUp/ArrowDown depth
  const QUEUE_CAP = 8; // per-session commands accepted while one is running
  const PIN_SLACK = 48; // px from the bottom that still counts as "pinned"

  // OSC (title) / DCS / CSI / single-char escapes. The shell runs with
  // TERM=dumb, but commands themselves (git, npm, eslint, …) still emit codes.
  function stripAnsi(input) {
    return String(input == null ? "" : input)
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      .replace(/\u001b[PX^_][\s\S]*?\u001b\\/g, "")
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\u001b[@-_]/g, "")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g, "")
      .replace(/\u0007/g, "");
  }

  const errText = (error) => {
    const message =
      error && error.message ? String(error.message) : String(error == null ? "unknown error" : error);
    return message.replace(/\s+/g, " ").trim() || "unknown error";
  };

  const clip = (text, max) => {
    const value = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    if (value.length <= max) return value;
    return value.slice(0, Math.max(1, max - 1)) + "…";
  };

  /** runtime.on() passes the payload directly; tolerate a DOM CustomEvent too. */
  function payloadOf(argument) {
    if (!argument || typeof argument !== "object") return argument;
    if (typeof CustomEvent === "function" && argument instanceof CustomEvent) return argument.detail;
    if (typeof argument.preventDefault === "function" && typeof argument.type === "string") {
      return argument.detail;
    }
    return argument;
  }

  let liveApi = null;

  IDE.modules.terminal = {
    /** Called once by main.js with the shared runtime. Returns the §5.5 API. */
    init(runtime) {
      if (liveApi && typeof liveApi.destroy === "function") {
        try {
          liveApi.destroy();
        } catch {
          /* an old instance must never block a new one */
        }
      }

      const rt = runtime && typeof runtime === "object" ? runtime : {};
      const doc = document;
      const ui = window.UI || {};
      const el = typeof ui.el === "function" ? ui.el : null;
      const notify = typeof ui.notify === "function" ? ui.notify : null;

      // --- DOM references -------------------------------------------------
      let host = null;
      let panel = null;
      let tabsEl = null;
      let logsEl = null;
      let emptyEl = null;
      let shellEl = null;
      let cwdEl = null;
      let stateEl = null;
      let inputEl = null;
      let clearBtn = null;
      let newBtn = null;
      let powerBtn = null;

      let built = false;
      let destroyed = false;
      let missingNotified = false;

      // --- session state --------------------------------------------------
      /** Ordered tab list. Each entry owns its own log element + runtime. */
      let sessions = [];
      let activeSession = null;
      let sessionSeq = 0;
      let unsubscribes = [];

      // ===================================================================
      // small helpers
      // ===================================================================
      function notifyInfo(message) {
        if (!notify) return;
        try {
          notify(message, { title: "Terminal" });
        } catch {
          /* never let a toast break the panel */
        }
      }

      function notifyError(message) {
        if (!notify) {
          console.warn("[clasp-ide] terminal:", message);
          return;
        }
        try {
          notify(message, { title: "Terminal", tone: "error" });
        } catch {
          /* ignore */
        }
      }

      const isWindowsRoot = () => String(rt.root || "").indexOf("\\") >= 0;

      function basenameOf(path) {
        const normalized = String(path == null ? "" : path)
          .replace(/\\/g, "/")
          .replace(/\/+$/, "");
        if (!normalized) return "";
        const index = normalized.lastIndexOf("/");
        return index >= 0 ? normalized.slice(index + 1) : normalized;
      }

      function shortPath(path) {
        const value = String(path == null ? "" : path);
        if (value.length <= 48) return value || "—";
        return "…" + value.slice(-46);
      }

      function pathKey(path) {
        let value = String(path == null ? "" : path).replace(/\\/g, "/").replace(/\/+$/, "");
        if (!value) return "";
        if (isWindowsRoot() || /^[a-zA-Z]:/.test(value)) value = value.toLowerCase();
        return value;
      }

      function sameFolder(a, b) {
        const left = pathKey(a);
        const right = pathKey(b);
        return !!left && left === right;
      }

      /** Join the workspace root with a POSIX-relative folder. */
      function absoluteFolder(relDir) {
        const rootRaw = String(rt.root || "");
        const parts = String(relDir == null ? "" : relDir)
          .split("/")
          .filter((part) => part && part !== ".");
        const sep = rootRaw.indexOf("\\") >= 0 ? "\\" : "/";
        const base = rootRaw.replace(/[\\/]+$/, "");
        const joined = parts.join(sep);
        if (base) return joined ? base + sep + joined : base;
        return sep === "/" && joined ? "/" + joined : joined;
      }

      /**
       * Normalize a user/explorer folder to the workspace-relative POSIX path
       * that IdeHost accepts (contract §7; terminalStart.cwd is resolved by the
       * same root clamp). Returns "" for the workspace root, null when outside
       * the workspace or trying to escape it.
       */
      function normalizeRelDir(value) {
        let raw = String(value == null ? "" : value).replace(/\\/g, "/").trim();
        if (!raw || raw === "." || raw === "./") return "";
        if (raw.startsWith("./")) raw = raw.slice(2);
        const rootNorm = String(rt.root || "").replace(/\\/g, "/").replace(/\/+$/, "");
        const windowsAbsolute = /^[a-zA-Z]:\//.test(raw) || raw.startsWith("//");
        const posixAbsolute = raw.startsWith("/");
        if (windowsAbsolute || posixAbsolute) {
          const norm = raw.replace(/\/+/g, "/").replace(/\/+$/, "");
          if (!rootNorm) return null;
          const rootLower = rootNorm.toLowerCase();
          const normLower = norm.toLowerCase();
          if (normLower === rootLower) return "";
          if (normLower.startsWith(rootLower + "/")) raw = norm.slice(rootNorm.length);
          else return null; // outside the workspace — IdeHost cannot spawn there
        }
        const parts = raw.split("/").filter((part) => part && part !== ".");
        if (parts.some((part) => part === "..")) return null;
        return parts.join("/");
      }

      /** Contract §5.5: PowerShell-safe single-quote form; POSIX gets `'\''`. */
      function quoteShell(path, shellName) {
        const value = String(path == null ? "" : path);
        const shell = String(shellName || (activeSession && activeSession.shell) || "").toLowerCase();
        const posixShell =
          /(^|[\\/])(bash|zsh|sh|dash|fish)(\.exe)?$/.test(shell) || shell.indexOf("/bin/") >= 0;
        const windowsish =
          shell.indexOf("pwsh") >= 0 || shell.indexOf("powershell") >= 0 || (isWindowsRoot() && !posixShell);
        if (windowsish) return "'" + value.replace(/'/g, "''") + "'";
        return "'" + value.replace(/'/g, "'\\''") + "'";
      }

      function sessionState(session) {
        if (!session) return "none";
        if (session.running) return "busy";
        if (session.startPromise) return "starting";
        if (session.dead || !session.id) return "offline";
        return "ready";
      }

      function publicSession(session) {
        if (!session) return null;
        const labels = computeLabels();
        return {
          id: session.id || "",
          shell: session.shell || "",
          cwd: session.cwd || "",
          active: session === activeSession,
          busy: !!session.running,
          label: labels.get(session) || labelSeed(session),
        };
      }

      function sessionById(id) {
        const value = String(id == null ? "" : id);
        if (!value) return null;
        return sessions.find((item) => item.id === value) || null;
      }

      const isHostVisible = () => !!(built && host && !host.hidden);

      function isPinned(logElement) {
        return logElement.scrollHeight - logElement.scrollTop - logElement.clientHeight <= PIN_SLACK;
      }

      function scrollIfPinned(session) {
        if (!session || !session.logEl || session !== activeSession || !session.pinned) return;
        session.logEl.scrollTop = session.logEl.scrollHeight;
      }

      function focusInput() {
        if (!built || !inputEl || inputEl.disabled) return;
        try {
          inputEl.focus({ preventScroll: true });
        } catch {
          try {
            inputEl.focus();
          } catch {
            /* ignore */
          }
        }
      }

      // ===================================================================
      // DOM construction
      // ===================================================================
      function ensureBuilt() {
        if (built) return true;
        if (destroyed || !el) return false;
        if (!build()) {
          if (!missingNotified) {
            missingNotified = true;
            notifyError("IDE terminal host (#ideTerminalHost) is missing — the IDE shell did not finish loading.");
          }
          return false;
        }
        return true;
      }

      function actionButton(label, extraClass, title, handler) {
        const button = el("button", { class: "tm-btn " + extraClass, type: "button", title: title }, label);
        button.addEventListener("click", handler);
        return button;
      }

      function build() {
        host = doc.getElementById("ideTerminalHost");
        if (!host) return false;

        tabsEl = el("div", { class: "tm-tabs", role: "tablist", "aria-label": "Terminal sessions" });
        shellEl = el("span", { class: "tm-shell", title: "Shell" }, "NO SHELL");
        cwdEl = el("span", { class: "tm-cwd", title: "" }, "—");
        stateEl = el("span", { class: "tm-state" }, "NO SESSION");
        clearBtn = actionButton("CLEAR", "tm-clear", "Clear the active terminal log (Ctrl+L)", () => {
          clear();
          focusInput();
        });
        newBtn = actionButton("+ NEW", "tm-new", "New terminal at the workspace root", () => {
          void newTerminal({});
        });
        powerBtn = actionButton("START", "tm-power", "Start the shell", () => {
          void powerAction();
        });

        const head = el(
          "div",
          { class: "tm-head" },
          el(
            "div",
            { class: "tm-head-main", role: "group", "aria-label": "Active terminal session" },
            el("span", { class: "tm-label", "aria-hidden": "true" }, "TERMINAL"),
            shellEl,
            cwdEl,
            stateEl,
          ),
          el("div", { class: "tm-head-actions" }, clearBtn, newBtn, powerBtn),
        );

        logsEl = el("div", { class: "tm-logs" });
        emptyEl = el(
          "div",
          { class: "tm-empty", hidden: true },
          el("div", { class: "tm-empty-title" }, "NO TERMINAL SESSION"),
          el("div", { class: "tm-empty-hint" }, "press + NEW to start a shell"),
        );
        logsEl.append(emptyEl);

        inputEl = el("input", {
          class: "tm-input",
          type: "text",
          autocomplete: "off",
          spellcheck: "false",
          "aria-label": "Terminal command",
          placeholder: "type a command · ENTER to run",
        });
        const form = el(
          "form",
          { class: "tm-prompt" },
          el("span", { class: "tm-mark", "aria-hidden": "true" }, "❯"),
          inputEl,
          el("span", { class: "tm-enter", "aria-hidden": "true" }, "ENTER"),
        );
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          void submitInput();
        });
        inputEl.addEventListener("keydown", onInputKeydown);

        panel = el("div", { class: "tm-panel" }, tabsEl, head, logsEl, form);
        panel.addEventListener("mousedown", (event) => {
          const target = event.target;
          const hitEmpty = target === emptyEl || target === logsEl;
          const hitLog = !!activeSession && target === activeSession.logEl;
          if (!hitEmpty && !hitLog) return;
          // Keep text selection possible: only pull focus when nothing is selected.
          window.setTimeout(() => {
            if (!built) return;
            const selection = window.getSelection();
            if (!selection || selection.isCollapsed) focusInput();
          }, 0);
        });

        host.replaceChildren(panel);
        built = true;
        refreshUi();
        return true;
      }

      // ===================================================================
      // session objects + tab rendering
      // ===================================================================
      function createSessionObject(relDir) {
        const session = {
          key: "s" + (++sessionSeq),
          id: null,
          shell: "",
          cwd: "",
          relCwd: relDir || "",
          dead: false,
          history: [],
          histIndex: 0,
          draft: "",
          pending: { out: "", err: "" },
          running: null,
          queue: [],
          startPromise: null,
          pinned: true,
          logEl: el("div", {
            class: "tm-log",
            role: "log",
            "aria-label": "Terminal output",
            "aria-live": "off",
          }),
        };
        session.logEl.addEventListener(
          "scroll",
          () => {
            session.pinned = isPinned(session.logEl);
          },
          { passive: true },
        );
        return session;
      }

      function labelSeed(session) {
        const fromCwd = basenameOf(session && session.cwd);
        if (fromCwd) return fromCwd;
        const rel = String((session && session.relCwd) || "");
        const last = rel.split("/").filter(Boolean).pop() || "";
        return last || "TERMINAL";
      }

      function computeLabels() {
        const labels = new Map();
        const counts = new Map();
        for (const session of sessions) {
          const base = labelSeed(session);
          counts.set(base, (counts.get(base) || 0) + 1);
        }
        const seen = new Map();
        for (const session of sessions) {
          const base = labelSeed(session);
          if ((counts.get(base) || 0) > 1) {
            const ordinal = (seen.get(base) || 0) + 1;
            seen.set(base, ordinal);
            labels.set(session, base + " " + ordinal);
          } else {
            labels.set(session, base);
          }
        }
        return labels;
      }

      function sessionTitle(session, label) {
        if (session.cwd) return label + " — " + session.cwd;
        return label + " — starting…";
      }

      function renderTabs() {
        if (!built || !tabsEl) return;
        const labels = computeLabels();
        tabsEl.replaceChildren();
        for (const session of sessions) {
          const active = session === activeSession;
          const label = labels.get(session) || "TERMINAL";
          const state = sessionState(session);
          const close = el("button", {
            class: "tm-tab-close",
            type: "button",
            title: "Kill this terminal",
            "aria-label": "Close " + label,
          });
          close.addEventListener("click", (event) => {
            event.stopPropagation();
            event.preventDefault();
            void closeSession(session);
          });
          const classes = ["tm-tab"];
          if (active) classes.push("tm-tab-active");
          if (session.running) classes.push("tm-tab-busy");
          if (state === "offline") classes.push("tm-tab-offline");
          const tab = el(
            "div",
            {
              class: classes.join(" "),
              role: "tab",
              "aria-selected": active ? "true" : "false",
              title: sessionTitle(session, label),
              dataset: {
                sessionKey: session.key,
                sessionId: session.id || "",
                active: active ? "1" : "0",
                busy: session.running ? "1" : "0",
                state: state,
              },
            },
            el("span", { class: "tm-tab-dot", "aria-hidden": "true" }),
            el("span", { class: "tm-tab-lbl" }, label),
            close,
          );
          tab.addEventListener("click", () => {
            activateSession(session, { focus: true });
          });
          tabsEl.append(tab);
        }
        const add = el("button", {
          class: "tm-tab-new",
          type: "button",
          title: "New terminal",
          "aria-label": "New terminal",
        }, "+");
        add.addEventListener("click", () => {
          void newTerminal({});
        });
        tabsEl.append(add);
      }

      function syncActiveLog() {
        if (!built) return;
        for (const session of sessions) session.logEl.hidden = session !== activeSession;
        if (emptyEl) emptyEl.hidden = sessions.length > 0;
        // Keep the ACTIVE log as the first `.tm-log` in the DOM: automation and
        // assistive tech query the first match, and only the visible one matters.
        if (activeSession && activeSession.logEl && logsEl.firstElementChild !== activeSession.logEl) {
          logsEl.prepend(activeSession.logEl);
        }
      }

      function updateChrome() {
        if (!built) return;
        const session = activeSession;
        const state = sessionState(session);
        const busy = state === "busy";
        const starting = state === "starting";
        const offline = state === "offline";
        shellEl.textContent = session ? session.shell || "shell" : "NO SHELL";
        const cwd = session && session.cwd ? session.cwd : "—";
        cwdEl.textContent = shortPath(cwd);
        cwdEl.title = cwd === "—" ? "" : cwd;
        stateEl.textContent = !session
          ? "NO SESSION"
          : busy
            ? "RUNNING"
            : starting
              ? "STARTING"
              : offline
                ? "OFFLINE"
                : "READY";
        stateEl.classList.toggle("tm-state-run", busy);
        stateEl.classList.toggle("tm-state-ready", !!session && !busy && !starting && !offline);
        stateEl.classList.toggle("tm-state-offline", offline);
        if (!session) {
          powerBtn.textContent = "START";
          powerBtn.title = "Start a terminal";
          powerBtn.disabled = true;
        } else if (busy) {
          powerBtn.textContent = "STOP";
          powerBtn.title = "Kill the running command and restart this shell (cwd + environment reset)";
          powerBtn.disabled = false;
        } else if (starting) {
          powerBtn.textContent = "STARTING";
          powerBtn.title = "The shell is starting";
          powerBtn.disabled = true;
        } else {
          powerBtn.textContent = offline ? "START" : "RESTART";
          powerBtn.title = offline
            ? "Start a new shell in this tab"
            : "Kill this shell and start a new one (cwd + environment reset)";
          powerBtn.disabled = false;
        }
        clearBtn.disabled = !session;
        newBtn.disabled = sessions.length >= MAX_SESSIONS;
        newBtn.title =
          sessions.length >= MAX_SESSIONS
            ? "Maximum of " + MAX_SESSIONS + " terminals reached"
            : "New terminal at the workspace root";
        inputEl.disabled = !session || busy || starting;
        inputEl.placeholder = !session
          ? "no terminal session · press + NEW"
          : busy
            ? "command running · STOP to kill the shell"
            : starting
              ? "starting shell…"
              : offline
                ? "shell exited · ENTER restarts it"
                : "type a command · ENTER to run";
      }

      function refreshUi() {
        if (!built) return;
        renderTabs();
        syncActiveLog();
        updateChrome();
      }

      // ===================================================================
      // per-session log rendering
      // ===================================================================
      function trimLog(session) {
        while (session.logEl.childElementCount > LOG_CAP) {
          const first = session.logEl.firstElementChild;
          if (!first) break;
          first.remove();
        }
      }

      function pushLines(session, lines, cls) {
        if (!built || !session || !session.logEl || !lines || !lines.length) return;
        const fragment = doc.createDocumentFragment();
        for (const line of lines) fragment.append(el("div", { class: "tm-line " + cls }, line));
        session.logEl.append(fragment);
        trimLog(session);
        scrollIfPinned(session);
      }

      function appendLine(session, text, cls) {
        pushLines(session, [String(text == null ? "" : text)], cls || "tm-out");
      }

      function appendEcho(session, command) {
        if (!built || !session) return;
        session.logEl.append(
          el(
            "div",
            { class: "tm-line tm-echo" },
            el("span", { class: "tm-mark", "aria-hidden": "true" }, "❯ "),
            String(command),
          ),
        );
        trimLog(session);
        scrollIfPinned(session);
      }

      /** Feed a raw (ANSI-stripped) chunk into that session's line buffers. */
      function consumeChunk(session, stream, text) {
        const buffer = (session.pending[stream] || "") + text;
        let body = buffer;
        let carry = "";
        if (body.endsWith("\r")) {
          // Could be half of a CRLF split across chunks — wait for the next byte.
          carry = "\r";
          body = body.slice(0, -1);
        }
        const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const parts = normalized.split("\n");
        const tail = parts.pop();
        session.pending[stream] = (tail || "") + carry;
        if (!parts.length) return;
        pushLines(session, parts, stream === "err" ? "tm-out tm-err" : "tm-out");
      }

      function flushPending(session) {
        for (const stream of ["out", "err"]) {
          const raw = session.pending[stream];
          session.pending[stream] = "";
          if (!raw) continue;
          const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          const lines = normalized.split("\n");
          if (lines.length && lines[lines.length - 1] === "") lines.pop();
          if (!lines.length) continue;
          pushLines(session, lines, stream === "err" ? "tm-out tm-err" : "tm-out");
        }
      }

      function noteOnBest(message, cls) {
        const target = activeSession || sessions[0] || null;
        if (target) {
          appendLine(target, message, cls || "tm-hint");
          return;
        }
        notifyInfo(message);
      }

      function noteInline(session, message, cls) {
        if (session) appendLine(session, message, cls || "tm-hint");
        else noteOnBest(message, cls);
      }

      // ===================================================================
      // bus events (routed by backend session id)
      // ===================================================================
      // ----------------------------------------------------------- dev-server URL follow
      // A dev server announces itself in the terminal (`Local: http://localhost:5173/`,
      // or a duplicate-process error naming the running URL). The live preview follows
      // the newest loopback URL instead of requiring the user to copy it.
      const TERMINAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/?/gi;
      let lastFollowedPreviewUrl = '';
      function maybeFollowServerUrl(chunk) {
        const matches = String(chunk || '').match(TERMINAL_URL_RE);
        if (!matches || !matches.length) return;
        const url = matches[matches.length - 1].replace(/[),.;]+$/, '');
        if (url === lastFollowedPreviewUrl) return;
        lastFollowedPreviewUrl = url;
        const editor = rt.mods && rt.mods.editor;
        if (editor && typeof editor.followTerminalUrl === 'function') {
          try {
            if (editor.followTerminalUrl(url)) noteOnBest('[live preview] following ' + url, 'tm-hint');
          } catch (error) {
            /* preview follow is best effort */
          }
        }
      }

      function onData(event) {
        const data = payloadOf(event);
        if (!data) return;
        const session = sessionById(data.id);
        if (!session) return;
        const chunk = stripAnsi(data.chunk);
        if (!chunk) return;
        consumeChunk(session, data.stream === "err" ? "err" : "out", chunk);
        maybeFollowServerUrl(chunk);
      }

      function onCommandEnd(event) {
        const data = payloadOf(event);
        if (!data) return;
        const session = sessionById(data.id);
        if (!session || !session.running) return;
        if (
          session.running.commandId &&
          data.commandId != null &&
          String(data.commandId) !== String(session.running.commandId)
        ) {
          return; // stale completion for an earlier command
        }
        session.running = null;
        flushPending(session);
        const cwd = typeof data.cwd === "string" && data.cwd ? data.cwd : session.cwd;
        if (cwd) session.cwd = cwd;
        const exitCode = data.exitCode == null ? null : Number(data.exitCode);
        const bad = exitCode != null && !Number.isNaN(exitCode) && exitCode !== 0;
        const label = exitCode == null || Number.isNaN(exitCode) ? "[exit ?]" : "[exit " + exitCode + "]";
        appendLine(session, label + " · " + (session.cwd || "?"), bad ? "tm-exit tm-exit-err" : "tm-exit");
        if (data.truncated) {
          appendLine(session, "[output truncated at the per-command cap — the shell keeps running]", "tm-warn");
        }
        refreshUi();
        scrollIfPinned(session);
        if (session === activeSession && isHostVisible()) focusInput();
        runNextQueued(session);
      }

      function onExit(event) {
        const data = payloadOf(event);
        if (!data) return;
        const session = sessionById(data.id);
        if (!session) return;
        flushPending(session);
        session.running = null;
        if (session.queue.length) {
          appendLine(
            session,
            "[queue] dropped " + session.queue.length + " queued command(s) — the shell is gone",
            "tm-warn",
          );
          session.queue = [];
        }
        const code = data.code == null ? null : Number(data.code);
        appendLine(
          session,
          code == null || Number.isNaN(code) ? "[shell exited]" : "[shell exited " + code + "]",
          "tm-err",
        );
        appendLine(session, "[hint] press RESTART (or ENTER) to open a new shell — cwd/environment start over", "tm-hint");
        session.dead = true;
        session.id = null;
        refreshUi();
        if (session === activeSession && isHostVisible()) focusInput();
      }

      function subscribe() {
        if (typeof rt.on !== "function") return;
        const handlers = [
          ["terminal:data", onData],
          ["terminal:command-end", onCommandEnd],
          ["terminal:exit", onExit],
        ];
        for (const entry of handlers) {
          try {
            const off = rt.on(entry[0], entry[1]);
            if (typeof off === "function") unsubscribes.push(off);
          } catch (error) {
            console.warn("[clasp-ide] terminal subscription failed:", entry[0], error);
          }
        }
      }

      // ===================================================================
      // session lifecycle
      // ===================================================================
      function markStarting(session) {
        if (session === activeSession) refreshUi();
        else renderTabs();
      }

      /**
       * Start (or reconnect) the backend shell for a session. `terminalStart`
       * takes a workspace-relative `{ cwd }` (§7); if a backend build rejects
       * that folder we fall back to the root shell and `cd` in the brand-new
       * session (never silently moving a shell the user is already using).
       */
      function startSession(session) {
        if (!session) return Promise.resolve(null);
        if (session.id && !session.dead) return Promise.resolve(session);
        if (session.startPromise) return session.startPromise;
        if (destroyed || !sessions.includes(session)) return Promise.resolve(null);
        if (typeof rt.ideRpc !== "function") {
          appendLine(session, "[error] IDE bridge unavailable — cannot start a shell (relaunch the app)", "tm-err");
          session.dead = true;
          session.id = null;
          refreshUi();
          return Promise.resolve(null);
        }
        session.startPromise = (async () => {
          let fallbackCd = "";
          try {
            let result;
            try {
              result = await rt.ideRpc("terminalStart", session.relCwd ? { cwd: session.relCwd } : {});
            } catch (firstError) {
              if (!session.relCwd) throw firstError;
              fallbackCd = absoluteFolder(session.relCwd);
              result = await rt.ideRpc("terminalStart", {});
              appendLine(
                session,
                "[hint] the shell could not open that folder directly — starting at the workspace root and changing directory",
                "tm-hint",
              );
            }
            if (destroyed || !sessions.includes(session)) {
              const orphanId = result && result.id != null ? String(result.id) : "";
              if (orphanId) {
                try {
                  await rt.ideRpc("terminalKill", { id: orphanId });
                } catch {
                  /* ignore teardown races */
                }
              }
              return null;
            }
            session.id = String(result && result.id != null ? result.id : "");
            session.shell = String((result && result.shell) || "shell");
            session.cwd = String((result && result.cwd) || rt.root || "");
            session.dead = false;
            appendLine(session, "[shell] " + session.shell + " · " + (session.cwd || "?"), "tm-sys");
            if (fallbackCd) {
              try {
                await execute(session, "cd " + quoteShell(fallbackCd, session.shell));
              } catch {
                /* execute already appended its own inline error */
              }
            }
            return session;
          } catch (error) {
            if (destroyed || !sessions.includes(session)) return null;
            appendLine(session, "[error] shell failed to start: " + errText(error), "tm-err");
            appendLine(session, "[hint] press RESTART (or ENTER) to retry", "tm-hint");
            session.id = null;
            session.dead = true;
            return null;
          } finally {
            session.startPromise = null;
            if (!destroyed) {
              refreshUi();
              if (session === activeSession && isHostVisible()) focusInput();
            }
          }
        })();
        markStarting(session);
        return session.startPromise;
      }

      /** Create a session object, add its tab and start it. */
      async function spawnSession(relDir, options) {
        if (sessions.length >= MAX_SESSIONS) return null;
        const session = createSessionObject(relDir);
        sessions.push(session);
        logsEl.append(session.logEl);
        activateSession(session, { focus: false });
        refreshUi();
        const started = await startSession(session);
        if (started && options && options.focus && isHostVisible()) focusInput();
        return started;
      }

      function activateSession(session, options) {
        if (!built || !session || !sessions.includes(session)) return;
        if (activeSession && activeSession !== session && inputEl) {
          activeSession.draft = inputEl.value;
        }
        activeSession = session;
        refreshUi();
        if (inputEl) inputEl.value = session.draft || "";
        scrollIfPinned(session);
        if (options && options.focus && isHostVisible()) focusInput();
      }

      async function closeSession(session) {
        if (!session || !sessions.includes(session)) return false;
        const index = sessions.indexOf(session);
        const wasActive = session === activeSession;
        const oldId = session.id;
        session.running = null;
        session.queue = [];
        session.id = null;
        sessions.splice(index, 1);
        if (session.logEl && session.logEl.parentNode) session.logEl.remove();
        if (wasActive) {
          activeSession = sessions[Math.min(index, sessions.length - 1)] || null;
        }
        refreshUi();
        if (wasActive && activeSession) activateSession(activeSession, { focus: true });
        else if (!sessions.length && built) inputEl.blur();
        if (oldId && typeof rt.ideRpc === "function") {
          try {
            await rt.ideRpc("terminalKill", { id: oldId });
          } catch (error) {
            notifyError("Closing the terminal failed: " + errText(error));
          }
        }
        return true;
      }

      /** Honest KILL/RESTART: kill the shell (and any running command) and start
       *  a fresh one in the SAME tab (cwd + environment reset). */
      async function restartSession(session) {
        if (!session || !sessions.includes(session)) {
          await newTerminal({});
          return;
        }
        const active = session.running;
        const oldId = session.id;
        session.running = null;
        session.queue = [];
        session.id = null;
        session.pending = { out: "", err: "" };
        if (active) {
          appendLine(
            session,
            '[stop] killed "' + clip(active.command, 70) + '" — restarting the shell (cwd + environment reset)',
            "tm-sys",
          );
        } else {
          appendLine(session, "[restart] killing the shell (cwd + environment reset)", "tm-sys");
        }
        refreshUi();
        if (oldId && typeof rt.ideRpc === "function") {
          try {
            await rt.ideRpc("terminalKill", { id: oldId });
          } catch (error) {
            appendLine(session, "[error] terminalKill failed: " + errText(error), "tm-err");
          }
        }
        await startSession(session);
      }

      async function powerAction() {
        if (!activeSession) {
          await newTerminal({});
          return;
        }
        if (sessionState(activeSession) === "offline") await startSession(activeSession);
        else await restartSession(activeSession);
      }

      // ===================================================================
      // command execution (one command at a time per session)
      // ===================================================================
      function enqueue(session, command) {
        if (session.queue.length >= QUEUE_CAP) {
          appendLine(
            session,
            '[queue] dropped "' + clip(command, 60) + '" — ' + QUEUE_CAP + " commands already waiting",
            "tm-warn",
          );
          scrollIfPinned(session);
          return false;
        }
        session.queue.push(command);
        appendLine(session, "[queue] " + clip(command, 80), "tm-hint");
        scrollIfPinned(session);
        return false;
      }

      function runNextQueued(session) {
        if (!session || destroyed || session.running || session.startPromise) return;
        if (session.dead || !session.queue.length) return;
        if (!sessions.includes(session)) return;
        const next = session.queue.shift();
        void execute(session, next);
      }

      async function execute(session, command) {
        if (!session || !sessions.includes(session) || session.running || session.dead || !session.id) {
          return false;
        }
        flushPending(session);
        session.history.push(command);
        if (session.history.length > HISTORY_CAP) session.history = session.history.slice(-HISTORY_CAP);
        session.histIndex = session.history.length;
        session.draft = "";
        appendEcho(session, command);
        session.pending = { out: "", err: "" };
        const token = { command: command, commandId: null };
        session.running = token;
        refreshUi();
        scrollIfPinned(session);
        let result = null;
        try {
          result = await rt.ideRpc("terminalExec", { id: session.id, command: command });
        } catch (error) {
          if (session.running !== token) return false;
          session.running = null;
          flushPending(session);
          appendLine(session, "[error] command did not start: " + errText(error), "tm-err");
          refreshUi();
          scrollIfPinned(session);
          if (session === activeSession) focusInput();
          runNextQueued(session);
          return false;
        }
        // A fast command can finish before the RPC resolves; only stamp the id
        // while this is still the active command.
        if (session.running !== token) return true;
        if (result && result.commandId != null) token.commandId = String(result.commandId);
        return true;
      }

      // ===================================================================
      // input row
      // ===================================================================
      async function submitInput() {
        if (!built || destroyed || !inputEl || inputEl.disabled) return;
        const session = activeSession;
        if (!session) return;
        const raw = inputEl.value;
        inputEl.value = "";
        session.histIndex = session.history.length;
        session.draft = "";
        const command = raw.replace(/\r?\n/g, " ").trim();
        if (!command) return;
        if (session.dead || !session.id) {
          const started = await startSession(session);
          if (!started) return;
        }
        if (session.running) {
          enqueue(session, command);
          return;
        }
        await execute(session, command);
      }

      function onInputKeydown(event) {
        if (event.key === "ArrowUp") {
          event.preventDefault();
          historyStep(-1);
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          historyStep(1);
        } else if (event.key === "Escape") {
          // Local only — main.js owns the global Escape routing (§3).
          event.preventDefault();
          event.stopPropagation();
          inputEl.blur();
        } else if ((event.ctrlKey || event.metaKey) && (event.key === "l" || event.key === "L")) {
          event.preventDefault();
          clear();
        }
      }

      function historyStep(delta) {
        const session = activeSession;
        if (!session || !session.history.length) return;
        if (session.histIndex >= session.history.length) session.draft = inputEl.value;
        let next = session.histIndex + delta;
        if (next < 0) next = 0;
        if (next > session.history.length) next = session.history.length;
        session.histIndex = next;
        inputEl.value = next >= session.history.length ? session.draft : session.history[next];
        const end = inputEl.value.length;
        try {
          inputEl.setSelectionRange(end, end);
        } catch {
          /* ignore */
        }
      }

      // ===================================================================
      // public operations (all never reject)
      // ===================================================================
      function clear() {
        const session = activeSession;
        if (!built || !session) return false;
        session.logEl.replaceChildren();
        session.pending = { out: "", err: "" };
        session.pinned = true;
        return true;
      }

      async function runImpl(command) {
        const raw = String(command == null ? "" : command).replace(/\r\n/g, "\n").replace(/\n+$/, "");
        if (!raw.trim()) return false;
        if (!ensureBuilt()) return false;
        requestOpen();
        let session = activeSession;
        if (!session) {
          session = createSessionObject("");
          sessions.push(session);
          logsEl.append(session.logEl);
          activateSession(session, { focus: false });
          refreshUi();
        }
        if (session.dead || !session.id) {
          const started = await startSession(session);
          if (!started) return false;
        }
        if (session.running) return enqueue(session, raw);
        return execute(session, raw);
      }

      async function run(command) {
        try {
          return await runImpl(command);
        } catch (error) {
          notifyError("Terminal command failed: " + errText(error));
          return false;
        }
      }

      async function newTerminalImpl(options) {
        if (!ensureBuilt()) return null;
        const relRaw =
          options && typeof options === "object" && "relDir" in options ? options.relDir : "";
        const rel = normalizeRelDir(relRaw);
        if (rel === null) {
          notifyError("New terminal: the folder must be inside the workspace.");
          return null;
        }
        if (sessions.length >= MAX_SESSIONS) {
          noteOnBest(
            "[cap] " + MAX_SESSIONS + " terminals are already open — close one before creating another",
            "tm-warn",
          );
          activateSession(activeSession || sessions[0], { focus: true });
          return activeSession ? publicSession(activeSession) : null;
        }
        const session = createSessionObject(rel);
        sessions.push(session);
        logsEl.append(session.logEl);
        activateSession(session, { focus: false });
        refreshUi();
        requestOpen(); // panel visible before spawning (prevents a duplicate root tab)
        const started = await startSession(session);
        if (started && isHostVisible()) focusInput();
        return started ? publicSession(started) : null;
      }

      async function newTerminal(options) {
        try {
          return await newTerminalImpl(options);
        } catch (error) {
          notifyError("Opening a terminal failed: " + errText(error));
          return null;
        }
      }

      /**
       * VS Code-class "open in terminal": focus the ACTIVE tab when it is idle
       * and already sits in that folder; otherwise open a NEW tab rooted there.
       * Only when a new session cannot be created (4-session cap) does it fall
       * back to cd'ing an idle session — and it says so inline.
       */
      async function openInFolderImpl(relDir) {
        if (!ensureBuilt()) return false;
        const rel = normalizeRelDir(relDir);
        if (rel === null) {
          notifyError("Open in terminal: the folder must be inside the workspace.");
          return false;
        }
        const absolute = absoluteFolder(rel);
        const active = activeSession;
        const idle = (session) =>
          !!session && !session.running && !session.startPromise && !session.dead && !!session.id;
        if (idle(active) && sameFolder(active.cwd, absolute)) {
          requestOpen();
          activateSession(active, { focus: true });
          return Object.assign(publicSession(active), { reused: true });
        }
        if (sessions.length < MAX_SESSIONS) {
          const session = createSessionObject(rel);
          sessions.push(session);
          logsEl.append(session.logEl);
          activateSession(session, { focus: false });
          refreshUi();
          requestOpen();
          const started = await startSession(session);
          if (started) {
            if (isHostVisible()) focusInput();
            return publicSession(started);
          }
          // Keep the new tab (it shows the inline start error) so RESTART can retry.
          return null;
        }
        const target = idle(active) ? active : sessions.find((session) => idle(session));
        requestOpen();
        if (!target) {
          noteOnBest(
            "[folder] cannot open a terminal in " +
              (absolute || "the workspace root") +
              ": " +
              MAX_SESSIONS +
              " terminals are already open and every one of them is busy or offline — close one first",
            "tm-warn",
          );
          return null;
        }
        noteInline(
          target,
          "[folder] " +
            MAX_SESSIONS +
            "-terminal limit reached — changing this terminal's directory to " +
            (absolute || "the workspace root") +
            " instead of opening a new one",
          "tm-warn",
        );
        activateSession(target, { focus: true });
        await execute(target, "cd " + quoteShell(absolute, target.shell));
        return Object.assign(publicSession(target), {
          cwd: absolute || target.cwd,
          reused: true,
          cd: true,
        });
      }

      async function openInFolder(relDir) {
        try {
          return await openInFolderImpl(relDir);
        } catch (error) {
          notifyError("Open in terminal failed: " + errText(error));
          return false;
        }
      }

      const openAt = (relDir) => openInFolder(relDir);

      async function start() {
        try {
          if (!ensureBuilt()) return null;
          if (!activeSession) {
            if (sessions.length >= MAX_SESSIONS) return null;
            const session = await spawnSession("", {});
            return session ? publicSession(session) : null;
          }
          if (activeSession.id && !activeSession.dead) return publicSession(activeSession);
          const started = await startSession(activeSession);
          return started ? publicSession(started) : null;
        } catch (error) {
          notifyError("Starting the terminal failed: " + errText(error));
          return null;
        }
      }

      async function kill() {
        try {
          if (activeSession) await closeSession(activeSession);
        } catch (error) {
          notifyError("Killing the terminal failed: " + errText(error));
        }
      }

      function focus() {
        if (!ensureBuilt()) return;
        requestOpen();
        if (!sessions.length) {
          void newTerminal({});
          return;
        }
        if (!activeSession) activateSession(sessions[0], { focus: false });
        window.setTimeout(() => {
          if (!built) return;
          focusInput();
          if (activeSession) activeSession.logEl.scrollTop = activeSession.logEl.scrollHeight;
        }, 0);
      }

      async function runSelection() {
        const editor = rt.mods && rt.mods.editor;
        if (!editor || typeof editor.getActive !== "function") {
          notifyError("Editor module is not available — cannot read an editor selection.");
          return false;
        }
        let active = null;
        try {
          active = editor.getActive();
        } catch (error) {
          notifyError("Reading the editor selection failed: " + errText(error));
          return false;
        }
        const text =
          active && active.selection && typeof active.selection.text === "string"
            ? active.selection.text.trim()
            : "";
        if (!text) {
          notifyInfo("No editor selection — select one or more lines first.");
          focus();
          return false;
        }
        return run(text);
      }

      // ===================================================================
      // open / close of the panel (main.js owns layout + state.term)
      // ===================================================================
      function applyOpenState(visible) {
        if (!ensureBuilt()) return;
        const openNow = !!visible;
        if (host.hidden !== !openNow) host.hidden = !openNow;
        try {
          if (rt.status && typeof rt.status.update === "function") {
            rt.status.update({ term: openNow ? "ON" : "" });
          }
        } catch (error) {
          console.warn("[clasp-ide] status update failed:", error);
        }
        if (!openNow) return;
        if (!sessions.length) {
          void newTerminal({});
        } else {
          if (!activeSession) activateSession(sessions[0], { focus: false });
          else scrollIfPinned(activeSession);
          window.setTimeout(() => {
            if (isHostVisible()) focusInput();
          }, 0);
        }
      }

      /** Route a toggle through main.js, which owns layout + state.term. */
      function toggleViaMain() {
        if (typeof rt.toggleView === "function") {
          try {
            rt.toggleView("terminal");
            return;
          } catch (error) {
            console.warn("[clasp-ide] runtime.toggleView(terminal) failed:", error);
          }
        }
        // Fallback when main.js is not wired (unit harness / partial boot): flip
        // our own host only. Shell classes and the resizer stay untouched — main
        // owns them (§4).
        if (!ensureBuilt()) return;
        applyOpenState(!!host.hidden);
      }

      function requestOpen() {
        if (!ensureBuilt()) return;
        if (!host.hidden) return;
        toggleViaMain();
        if (host.hidden) applyOpenState(true);
      }

      function toggle(force) {
        if (destroyed) return;
        if (force === undefined || typeof force !== "boolean") {
          toggleViaMain();
          return;
        }
        // Explicit boolean from main.js applyLayout() — apply UI only.
        applyOpenState(force);
      }

      // ===================================================================
      // command registration
      // ===================================================================
      function registerCommands() {
        const commands = rt.commands;
        if (!commands || typeof commands.register !== "function") return;
        const register = (command) => {
          try {
            commands.register(command);
          } catch (error) {
            console.warn("[clasp-ide] terminal command registration failed:", command.id, error);
          }
        };
        register({
          id: "terminal.toggle",
          title: "Toggle terminal",
          keybinding: "Ctrl+`",
          group: "VIEW",
          // Layout is main.js-owned: route through runtime.toggleView, which
          // updates state.term / `.term-open` / the resizer and calls back into
          // toggle(boolean). The reserved Ctrl+` core command wins the binding.
          run: () => toggleViaMain(),
        });
        register({
          id: "terminal.clear",
          title: "Clear terminal",
          group: "TERMINAL",
          run: () => {
            requestOpen();
            clear();
          },
        });
        register({
          id: "terminal.new",
          title: "New terminal",
          group: "TERMINAL",
          run: () => newTerminal({}),
        });
        register({
          id: "terminal.newInFolder",
          title: "New terminal in folder…",
          group: "TERMINAL",
          run: async () => {
            const dialog = rt.ui && typeof rt.ui.textInputDialog === "function" ? rt.ui.textInputDialog : null;
            if (!dialog) {
              notifyError("Folder prompt is unavailable here — use the explorer's OPEN IN TERMINAL instead.");
              return;
            }
            let folder = null;
            try {
              folder = await dialog({
                title: "NEW TERMINAL IN FOLDER",
                message: "Workspace-relative folder for the new terminal (empty = workspace root).",
                initial: "",
                placeholder: "src/renderer",
                confirmLabel: "OPEN TERMINAL",
                cancelLabel: "CANCEL",
              });
            } catch (error) {
              notifyError("Reading the folder failed: " + errText(error));
              return;
            }
            if (folder == null) return;
            await openInFolder(String(folder).trim());
          },
        });
        register({
          id: "terminal.runSelection",
          title: "Run editor selection in terminal",
          group: "TERMINAL",
          run: () => runSelection(),
        });
      }

      function destroy() {
        if (destroyed) return;
        destroyed = true;
        for (const off of unsubscribes) {
          try {
            if (typeof off === "function") off();
          } catch {
            /* ignore */
          }
        }
        unsubscribes = [];
        const ids = sessions.map((session) => session.id).filter(Boolean);
        for (const session of sessions) {
          session.running = null;
          session.queue = [];
          session.id = null;
          if (session.logEl && session.logEl.parentNode) session.logEl.remove();
        }
        sessions = [];
        activeSession = null;
        if (typeof rt.ideRpc === "function") {
          for (const id of ids) {
            try {
              void rt.ideRpc("terminalKill", { id: id });
            } catch {
              /* teardown must not throw */
            }
          }
        }
        if (panel && panel.parentNode) panel.remove();
        panel = null;
        built = false;
        if (liveApi === api) liveApi = null;
      }

      // ===================================================================
      // public surface
      // ===================================================================
      function getSessions() {
        return sessions.map(publicSession);
      }

      function getSession() {
        return activeSession ? publicSession(activeSession) : null;
      }

      function activate(idOrKey) {
        const value = String(idOrKey == null ? "" : idOrKey);
        const session = sessions.find((item) => item.id === value || item.key === value);
        if (!session) return false;
        activateSession(session, { focus: true });
        return true;
      }

      subscribe();
      registerCommands();

      const api = {
        // §5.5 surface (kept) + multi-session additions
        toggle,
        focus,
        run,
        openAt,
        openInFolder,
        newTerminal,
        start,
        kill,
        clear,
        getSessions,
        getSession,
        activate,
        destroy,
        // Introspection helpers (main.js test hook / other modules).
        isOpen: () => isHostVisible(),
        isRunning: () => sessions.some((session) => !!session.running),
      };
      liveApi = api;
      return api;
    },
  };
})();

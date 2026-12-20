/* CLASP IDE — code editor module (contract §5.1).
 *
 * A textarea layered over a highlighted <pre> overlay (no dependencies):
 *   - line-number gutter, active-line highlight, bracket matching
 *   - auto-indent, bracket auto-close, indent detection, Ctrl+/ comment toggle
 *   - find & replace bar, goto line
 *   - CRLF + BOM preservation, dirty tracking, write-conflict handling
 *   - fs:changed handling: clean buffers reload silently, dirty buffers go stale
 *   - tabs (dirty dot / close / middle-click / keyboard), image + diff + notice
 *     preview tabs, welcome empty state, localStorage tab persistence per root
 *
 * Registers exactly: window.ClaspIDE.modules.editor.init(runtime).
 * Plain classic script: no imports, no require, no Node APIs.
 *
 * Written in two parts in source order: (A) model/DOM/file IO, (B) interaction.
 */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  // ------------------------------------------------------- module helpers

  const HTML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const escapeText = (text) => String(text).replace(/[&<>]/g, (ch) => HTML_ESC[ch]);
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const errorMessage = (err) => (err && err.message ? String(err.message) : String(err));

  function basicEl(tag, attrs, ...children) {
    const node = document.createElement(tag);
    const map = attrs || {};
    for (const key of Object.keys(map)) {
      const value = map[key];
      if (value == null || value === false) continue;
      if (key === "class") node.className = String(value);
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key === "hidden") node.hidden = true;
      else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else node.setAttribute(key, String(value));
    }
    appendKids(node, children);
    return node;
  }
  function appendKids(node, children) {
    for (const child of children) {
      if (Array.isArray(child)) {
        appendKids(node, child);
        continue;
      }
      if (child == null || child === false) continue;
      node.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
  }

  function basename(path) {
    const text = String(path == null ? "" : path).replace(/\\/g, "/");
    const slash = text.lastIndexOf("/");
    return slash >= 0 ? text.slice(slash + 1) : text;
  }
  function dirname(path) {
    const text = String(path == null ? "" : path).replace(/\\/g, "/");
    const slash = text.lastIndexOf("/");
    return slash > 0 ? text.slice(0, slash) : "";
  }
  function normalizePath(path) {
    return String(path == null ? "" : path)
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/{2,}/g, "/")
      .trim();
  }
  function formatSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return "?";
    if (value < 1024) return Math.round(value) + " B";
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KB";
    return (value / (1024 * 1024)).toFixed(1) + " MB";
  }
  function posFromOffset(value, offset) {
    const text = String(value == null ? "" : value);
    const off = clamp(Math.floor(Number(offset) || 0), 0, text.length);
    let line = 1;
    let last = -1;
    for (let i = 0; i < off; i++) {
      if (text.charCodeAt(i) === 10) {
        line++;
        last = i;
      }
    }
    return { line, col: off - last };
  }
  function offsetFromPos(value, line, col) {
    const text = String(value == null ? "" : value);
    const lines = text.split("\n");
    const lineIndex = clamp(Math.floor(Number(line) || 1) - 1, 0, Math.max(0, lines.length - 1));
    let offset = 0;
    for (let i = 0; i < lineIndex; i++) offset += lines[i].length + 1;
    const visualCol = clamp(Math.floor(Number(col) || 1), 1, (lines[lineIndex] || "").length + 1);
    return offset + visualCol - 1;
  }
  function lineStartOffset(value, offset) {
    const text = String(value == null ? "" : value);
    const off = clamp(Math.floor(Number(offset) || 0), 0, text.length);
    const idx = text.lastIndexOf("\n", Math.max(0, off - 1));
    return idx < 0 ? 0 : idx + 1;
  }
  function lineEndOffset(value, offset) {
    const text = String(value == null ? "" : value);
    const off = clamp(Math.floor(Number(offset) || 0), 0, text.length);
    const idx = text.indexOf("\n", off);
    return idx < 0 ? text.length : idx;
  }
  function computeLineStarts(value) {
    const text = String(value == null ? "" : value);
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    return starts;
  }
  function lineIndexAtOffset(starts, offset) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  }
  function visualColumn(lineText, col, tabSize) {
    const text = String(lineText || "");
    const end = clamp(col, 0, text.length);
    let visual = 0;
    for (let i = 0; i < end; i++) {
      if (text.charCodeAt(i) === 9) visual += tabSize - (visual % tabSize);
      else visual++;
    }
    return visual;
  }
  function gcdOf(a, b) {
    let x = a;
    let y = b;
    while (y) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x;
  }

  const CLASP_MARK = [
    " ██████╗██╗      █████╗ ███████╗██████╗ ",
    "██╔════╝██║     ██╔══██╗██╔════╝██╔══██╗",
    "██║     ██║     ███████║███████╗██████╔╝",
    "██║     ██║     ██╔══██║╚════██║██╔═══╝ ",
    "╚██████╗███████╗██║  ██║███████║██║     ",
    " ╚═════╝╚══════╝╚═╝  ╚═╝╚══════╝╚═╝     ",
  ].join("\n");

  // Degraded language metadata if highlight.js failed to load. The editor must
  // keep working (plain text + no color) rather than throw.
  const FALLBACK_COMMENT = {
    ts: "//", tsx: "//", js: "//", jsx: "//", java: "//", c: "//", cpp: "//", cs: "//",
    kt: "//", swift: "//", dart: "//", go: "//", rs: "//", php: "//", scss: "//",
    sh: "#", ps1: "#", py: "#", rb: "#", yaml: "#", toml: "#", ini: ";", env: "#",
    sql: "--", lua: "--",
  };
  const FALLBACK_BLOCK = {
    css: ["/*", "*/"], scss: ["/*", "*/"], html: ["<!--", "-->"],
    xml: ["<!--", "-->"], svg: ["<!--", "-->"], md: ["<!--", "-->"],
  };
  const FALLBACK_INDENT = {
    go: { kind: "tab", width: 1 },
    py: { kind: "spaces", width: 4 },
    rs: { kind: "spaces", width: 4 },
    java: { kind: "spaces", width: 4 },
    cs: { kind: "spaces", width: 4 },
    c: { kind: "spaces", width: 4 },
    cpp: { kind: "spaces", width: 4 },
    kt: { kind: "spaces", width: 4 },
    swift: { kind: "spaces", width: 4 },
    ps1: { kind: "spaces", width: 4 },
  };
  const FALLBACK_DETECT = {
    ts: "ts", tsx: "tsx", mts: "ts", cts: "ts",
    js: "js", mjs: "js", cjs: "js", jsx: "jsx",
    json: "json", md: "md", markdown: "md", mdx: "md",
    css: "css", scss: "scss", sass: "scss", less: "scss",
    html: "html", htm: "html", xhtml: "html", xml: "xml", svg: "svg",
    py: "py", go: "go", rs: "rs", sh: "sh", bash: "sh", zsh: "sh",
    ps1: "ps1", psm1: "ps1", psd1: "ps1", yml: "yaml", yaml: "yaml",
    toml: "toml", sql: "sql", c: "c", h: "c",
    cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
    java: "java", cs: "cs", rb: "rb", ruby: "rb", php: "php",
    kt: "kt", kts: "kt", swift: "swift", dart: "dart", lua: "lua",
    ini: "ini", cfg: "ini", conf: "ini", properties: "ini", env: "env",
    txt: "plaintext", log: "plaintext", lock: "plaintext",
  };

  function detectLanguage(path) {
    try {
      if (window.ClaspIDE && typeof window.ClaspIDE.detectLanguage === "function") {
        return window.ClaspIDE.detectLanguage(path);
      }
    } catch (err) { /* fall through to the minimal map */ }
    const base = basename(path).toLowerCase();
    if (base === ".env" || base.startsWith(".env.")) return "env";
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot + 1) : "";
    return FALLBACK_DETECT[ext] || "plaintext";
  }
  function languageInfoOf(language) {
    try {
      if (window.ClaspIDE && typeof window.ClaspIDE.languageInfo === "function") {
        return window.ClaspIDE.languageInfo(language);
      }
    } catch (err) { /* fall through */ }
    const id = String(language || "plaintext").toLowerCase();
    return {
      id,
      label: id.toUpperCase(),
      lineComment: FALLBACK_COMMENT[id] || null,
      blockComment: FALLBACK_BLOCK[id] || null,
      indent: FALLBACK_INDENT[id] || { kind: "spaces", width: 2 },
    };
  }
  function languageLabel(language) {
    const info = languageInfoOf(language);
    return info.label || "TEXT";
  }

  function makeNoopApi() {
    return {
      open: () => Promise.resolve(false),
      openDiff: () => {},
      save: () => Promise.resolve(false),
      saveAll: () => Promise.resolve(0),
      close: () => Promise.resolve(false),
      closeAll: () => Promise.resolve(0),
      focus: () => false,
      getActive: () => null,
      getOpenPaths: () => [],
      gotoLine: () => false,
      find: () => false,
      replace: () => false,
      refreshFromDisk: () => Promise.resolve(false),
      destroy: () => {},
    };
  }

  IDE.modules.editor = { init: initEditor };

  // ======================================================================
  // init(runtime) — contract §2 module registration
  // ======================================================================

  function initEditor(runtimeArg) {
    const runtime = runtimeArg || {};
    const ui = runtime.ui || {};
    const el = typeof ui.el === "function" ? ui.el : basicEl;
    const confirmDialog = typeof ui.confirmDialog === "function"
      ? (options) => ui.confirmDialog(options)
      : () => Promise.resolve(false);
    const choiceDialog = typeof ui.choiceDialog === "function"
      ? (options) => ui.choiceDialog(options)
      : () => Promise.resolve(null);
    const notify = typeof ui.notify === "function"
      ? (message, options) => ui.notify(message, options)
      : (message) => console.warn("[CLASP IDE]", message);

    // Contract §4: #ideTabstrip / #ideEditorHost are owned by index.html.
    const tabstripHost = document.getElementById("ideTabstrip");
    const editorHost = document.getElementById("ideEditorHost");
    if (!tabstripHost || !editorHost) {
      console.error(
        "[CLASP IDE] editor module disabled: missing DOM host(s) #ideTabstrip and/or #ideEditorHost. " +
        "Add the contract §4 skeleton to src/renderer/index.html.",
      );
      return makeNoopApi();
    }

    // ------------------------------------------------------------- state
    let root = String(runtime.root || "");
    let tabs = [];
    let activeId = null;
    const closedStack = [];
    const dom = {};
    const metrics = {
      lineHeight: 19,
      padTop: 10,
      padLeft: 14,
      charWidth: 7.8,
      tabSize: 4,
      digits: 0,
      measured: false,
    };
    let lexCache = null;
    let highlightTimer = 0;
    let highlightRaf = 0;
    let cursorTimer = 0;
    let scrollRaf = 0;
    let resizeTimer = 0;
    let findTimer = 0;
    let fsTimer = 0;
    let destroyed = false;
    const pendingFsPaths = new Set();
    const recentlySaved = new Map();
    const findState = {
      open: false,
      replaceMode: false,
      caseSensitive: false,
      regex: false,
      matches: [],
      index: -1,
      error: false,
    };
    const gotoState = { open: false };
    const findOverlay = { id: "ce-find", close: () => closeFindUI(false) };
    const gotoOverlay = { id: "ce-goto", close: () => closeGotoUI(false) };
    const offRuntime = [];
    let resizeObserver = null;

    // ---------------------------------------------------- special-view state
    const REASONING_CAP = 200000;
    const SPLIT_RATIO_KEY = "clasp.ide.splitRatio";
    const SPLIT_MIN = 0.25;
    const SPLIT_MAX = 0.75;
    const SPECIAL_KINDS = { reasoning: true, preview: true };
    let split = { open: false, kind: null, ratio: loadSplitRatio() };
    let lastSpecialKind = null;
    let splitterDrag = null;
    const reasoningState = {
      text: "",
      final: true,
      trimmed: false,
      rendered: "",
      unsub: null,
      raf: 0,
      pinned: true,
    };
    const previewState = {
      mode: null,
      requestedUrl: "",
      url: "",
      path: "",
      fileUrl: "",
      text: "",
      loading: false,
      error: "",
      note: "",
      frameKind: null,
      frameMode: null,
      token: 0,
      timer: 0,
    };

    // ------------------------------------------------------------ DOM build
    function buildDom() {
      if (window.getComputedStyle && editorHost) {
        try {
          if (window.getComputedStyle(editorHost).position === "static") {
            editorHost.style.position = "relative";
          }
        } catch (err) { /* best effort */ }
      }

      dom.rootEl = el("div", { class: "ce-root" });

      dom.findInput = el("input", {
        class: "ce-field", type: "text", placeholder: "FIND", "aria-label": "Find",
        spellcheck: "false", autocomplete: "off",
      });
      dom.replaceInput = el("input", {
        class: "ce-field", type: "text", placeholder: "REPLACE", "aria-label": "Replace",
        spellcheck: "false", autocomplete: "off",
      });
      dom.caseBtn = el("button", {
        class: "ce-btn", type: "button", dataset: { action: "case" },
        title: "Match case", "aria-pressed": "false",
      }, "Aa");
      dom.regexBtn = el("button", {
        class: "ce-btn", type: "button", dataset: { action: "regex" },
        title: "Use regular expression", "aria-pressed": "false",
      }, ".*");
      dom.findCount = el("span", { class: "ce-find-count", "aria-live": "polite" }, "");
      dom.replaceRow = el("div", { class: "ce-find-row ce-find-replace", hidden: true },
        dom.replaceInput,
        el("button", { class: "ce-btn", type: "button", dataset: { action: "replace" } }, "REPLACE"),
        el("button", { class: "ce-btn", type: "button", dataset: { action: "replaceAll" } }, "ALL"));
      dom.findBar = el("div", { class: "ce-find", hidden: true, role: "search", "aria-label": "Find and replace" },
        el("div", { class: "ce-find-row" },
          dom.findInput, dom.caseBtn, dom.regexBtn, dom.findCount,
          el("button", { class: "ce-btn", type: "button", dataset: { action: "prev" }, title: "Previous match" }, "↑"),
          el("button", { class: "ce-btn", type: "button", dataset: { action: "next" }, title: "Next match" }, "↓"),
          el("button", { class: "ce-btn", type: "button", dataset: { action: "close" }, title: "Close find" }, "×")),
        dom.replaceRow);

      dom.gotoInput = el("input", {
        class: "ce-field", type: "text", placeholder: "LINE", "aria-label": "Go to line",
        inputmode: "numeric", autocomplete: "off",
      });
      dom.gotoBar = el("div", { class: "ce-goto", hidden: true },
        el("span", { class: "ce-goto-lbl" }, "GO TO LINE"),
        dom.gotoInput,
        el("button", { class: "ce-btn", type: "button", dataset: { action: "goto" } }, "GO"),
        el("button", { class: "ce-btn", type: "button", dataset: { action: "close" } }, "×"));

      dom.staleText = el("span", { class: "ce-stale-text" }, "");
      dom.staleBar = el("div", { class: "ce-stale", hidden: true, role: "status" },
        dom.staleText,
        el("button", { class: "ce-btn", type: "button", dataset: { action: "reload" } }, "RELOAD"),
        el("button", { class: "ce-btn", type: "button", dataset: { action: "keep" } }, "KEEP MINE"));

      dom.activeLine = el("div", { class: "ce-activeline", hidden: true });
      dom.bracketA = el("div", { class: "ce-bracket", hidden: true });
      dom.bracketB = el("div", { class: "ce-bracket", hidden: true });
      dom.matchesLayer = el("div", { class: "ce-matches", "aria-hidden": "true" });
      dom.marksLayer = el("div", { class: "ce-marks", "aria-hidden": "true" }, dom.bracketA, dom.bracketB);
      dom.preInner = el("div", { class: "ce-pre-inner" });
      dom.pre = el("pre", { class: "ce-pre", "aria-hidden": "true" }, dom.preInner);
      dom.input = el("textarea", {
        class: "ce-input", spellcheck: "false", autocomplete: "off", autocapitalize: "off",
        autocorrect: "off", wrap: "off", "aria-label": "Code editor", role: "textbox",
      });
      dom.codePane = el("div", { class: "ce-code-pane" },
        dom.activeLine, dom.matchesLayer, dom.pre, dom.marksLayer, dom.input);
      dom.gutterInner = el("div", { class: "ce-gutter-inner" });
      dom.gutter = el("div", { class: "ce-gutter", "aria-hidden": "true" }, dom.gutterInner);
      dom.codeView = el("div", { class: "ce-code", hidden: true }, dom.gutter, dom.codePane);
      dom.runDiffBtn = el('button', {
        class: 'ce-run-diff-btn', type: 'button',
        title: "View this file's changes from the newest run (Ctrl+Shift+D)",
      }, '◩ RUN DIFF');
      dom.codeView.append(dom.runDiffBtn);

      dom.imageEl = el("img", { class: "ce-image-img", alt: "Image preview" });
      dom.imageMeta = el("div", { class: "ce-image-meta" }, "");
      dom.imageView = el("div", { class: "ce-image", hidden: true },
        el("div", { class: "ce-image-body" }, dom.imageEl), dom.imageMeta);

      dom.noticeTitle = el("div", { class: "ce-notice-title" }, "");
      dom.noticeBody = el("div", { class: "ce-notice-body" }, "");
      dom.noticeView = el("div", { class: "ce-notice", hidden: true }, dom.noticeTitle, dom.noticeBody);

      dom.diffView = el("div", {
        class: "ce-diff", hidden: true, tabindex: "0", role: "document",
        "aria-label": "Unified diff (read-only)",
      });

      dom.welcomeEl = el("div", { class: "ce-welcome", hidden: true });

      // Full-mode special views mount into this host inside .ce-main.
      dom.viewHostFull = el("div", { class: "ce-view-host ce-view-host-full", hidden: true });

      dom.main = el("div", { class: "ce-main" },
        dom.staleBar, dom.codeView, dom.imageView, dom.noticeView, dom.diffView,
        dom.welcomeEl, dom.viewHostFull);

      // Split mode: LEFT keeps the normal editor (tabstrip stays above both
      // panes), RIGHT is the special-view pane with a slim header.
      dom.splitLeft = el("div", { class: "ce-split-pane ce-split-pane-left" }, dom.main);
      dom.splitTitle = el("span", { class: "ce-view-title" }, "");
      dom.splitReload = el("button", {
        class: "ce-btn", type: "button", dataset: { action: "split-reload" },
        title: "Reload the split view", hidden: true,
      }, "RELOAD");
      dom.splitExternal = el("button", {
        class: "ce-btn", type: "button", dataset: { action: "split-external" },
        title: "Open the preview outside the IDE", hidden: true,
      }, "OPEN");
      dom.splitClose = el("button", {
        class: "ce-btn ce-view-close", type: "button", dataset: { action: "split-close" },
        title: "Close split view", "aria-label": "Close split view",
      }, "×");
      dom.splitHead = el("div", { class: "ce-view-head" },
        dom.splitTitle,
        el("div", { class: "ce-view-actions" }, dom.splitReload, dom.splitExternal, dom.splitClose));
      dom.splitHost = el("div", { class: "ce-view-host ce-view-host-split" });
      dom.splitRight = el("aside", {
        class: "ce-split-pane ce-split-pane-right", hidden: true, "aria-label": "Special view pane",
      }, dom.splitHead, dom.splitHost);
      dom.splitter = el("div", {
        class: "ce-splitter", role: "separator", "aria-orientation": "vertical",
        "aria-label": "Resize split view", "aria-valuemin": "25", "aria-valuemax": "75",
        tabindex: "0", hidden: true,
      });
      dom.splitEl = el("div", { class: "ce-split" }, dom.splitLeft, dom.splitter, dom.splitRight);
      dom.rootEl.append(dom.findBar, dom.gotoBar, dom.splitEl);
      editorHost.replaceChildren(dom.rootEl);

      buildReasoningView();
      buildPreviewView();
      applySplitRatio();

      dom.tabsEl = el("div", { class: "ce-tabs", role: "presentation" });
      tabstripHost.replaceChildren(dom.tabsEl);
    }

    // ------------------------------------------------------ geometry metrics
    function measureMetrics() {
      if (!dom || !dom.pre) return;
      try {
        const style = window.getComputedStyle(dom.pre);
        const lineHeight = parseFloat(style.lineHeight);
        if (Number.isFinite(lineHeight) && lineHeight > 0) metrics.lineHeight = lineHeight;
        const padTop = parseFloat(style.paddingTop);
        if (Number.isFinite(padTop)) metrics.padTop = padTop;
        const padLeft = parseFloat(style.paddingLeft);
        if (Number.isFinite(padLeft)) metrics.padLeft = padLeft;
        const fontSize = parseFloat(style.fontSize) || 13;
        const fontFamily = style.fontFamily || "monospace";
        let width = 0;
        const canvas = document.createElement("canvas");
        const ctx = canvas && canvas.getContext ? canvas.getContext("2d") : null;
        if (ctx) {
          ctx.font = fontSize + "px " + fontFamily;
          width = ctx.measureText("0000000000").width / 10;
        }
        if (!(width > 0)) {
          const probe = document.createElement("span");
          probe.textContent = "0000000000";
          probe.style.cssText =
            "position:absolute;visibility:hidden;white-space:pre;font-family:" +
            fontFamily + ";font-size:" + fontSize + "px;letter-spacing:0";
          dom.codePane.append(probe);
          width = probe.getBoundingClientRect().width / 10;
          probe.remove();
        }
        if (width > 0) metrics.charWidth = width;
        metrics.measured = true;
      } catch (err) {
        metrics.measured = false;
      }
      updateGutterWidth(dom.gutterInner ? dom.gutterInner.childElementCount : 0);
    }
    function ensureMetrics() {
      if (!metrics.measured || !(metrics.charWidth > 0)) measureMetrics();
      else updateGutterWidth(dom.gutterInner ? dom.gutterInner.childElementCount : 0);
    }
    function updateGutterWidth(lineCount) {
      if (!dom || !dom.gutter) return;
      const count = Math.max(1, lineCount || 0);
      metrics.digits = String(count).length;
      const width = Math.max(38, Math.round(metrics.digits * metrics.charWidth + 24));
      dom.gutter.style.width = width + "px";
    }

    // ------------------------------------------------------------ tab model
    function activeTab() {
      if (!activeId) return null;
      return tabs.find((tab) => tab.id === activeId) || null;
    }
    function activeTextTab() {
      const tab = activeTab();
      return tab && tab.kind === "text" ? tab : null;
    }
    function isActiveTab(tab) {
      return !!tab && !!activeId && tab.id === activeId;
    }
    function findTabByPath(path) {
      const target = normalizePath(path);
      return tabs.find((tab) => tab.path === target && tab.kind === "text")
        || tabs.find((tab) => tab.path === target)
        || null;
    }
    function stashActive() {
      const tab = activeTab();
      if (!tab || tab.kind !== "text" || !dom.input) return;
      if (dom.codeView && dom.codeView.hidden) return;
      tab.value = dom.input.value;
      tab.cursor = posFromOffset(tab.value, dom.input.selectionStart);
      tab.sel = [dom.input.selectionStart, dom.input.selectionEnd];
      tab.scroll = { top: dom.input.scrollTop, left: dom.input.scrollLeft };
    }

    // ------------------------------------------------------------ tab strip
    function renderTabstrip() {
      if (!dom || !dom.tabsEl) return;
      const nodes = tabs.map((tab) => {
        const isActive = tab.id === activeId;
        const special = isSpecialKind(tab.kind);
        const label = special
          ? tab.title || tab.name || tab.kind.toUpperCase()
          : tab.kind === "diff" ? tab.title || tab.name || "DIFF" : tab.name || tab.path;
        const dotEl = el("span", { class: "ce-tab-dot", "aria-hidden": "true" });
        const closeEl = el("button", {
          class: "ce-tab-close", type: "button", "aria-label": "Close " + (tab.path || label),
          "data-ce-close": "1", title: "Close",
        }, "×");
        let kindEl = null;
        if (tab.kind === "diff") kindEl = el("span", { class: "ce-tab-kind" }, "DIFF");
        else if (tab.kind === "image") kindEl = el("span", { class: "ce-tab-kind" }, "IMG");
        else if (tab.kind === "notice") kindEl = el("span", { class: "ce-tab-kind" }, "RO");
        else if (special) kindEl = el("span", { class: "ce-tab-kind" }, "VIEW");
        const tabEl = el("div", {
          class: "ce-tab" + (isActive ? " ce-active" : "") + (tab.dirty ? " ce-dirty" : "") +
            (special ? " ce-tab-view ce-tab-" + tab.kind : ""),
          role: "tab", tabindex: "0", "aria-selected": isActive ? "true" : "false",
          title: tab.path || label,
          dataset: { tabId: tab.id, path: tab.path || "", kind: tab.kind },
        }, kindEl, dotEl, el("span", { class: "ce-tab-name" }, label), closeEl);
        tab.el = tabEl;
        tab.dotEl = dotEl;
        tab.closeEl = closeEl;
        return tabEl;
      });
      dom.tabsEl.replaceChildren(...nodes);
    }
    function syncTabState(tab) {
      if (!tab || !tab.el) return;
      tab.el.classList.toggle("ce-dirty", !!tab.dirty);
      tab.el.classList.toggle("ce-active", tab.id === activeId);
      tab.el.setAttribute("aria-selected", tab.id === activeId ? "true" : "false");
    }

    // --------------------------------------------------------------- views
    function hideAllViews() {
      const views = [dom.codeView, dom.imageView, dom.noticeView, dom.diffView, dom.welcomeEl, dom.viewHostFull];
      for (const view of views) if (view) view.hidden = true;
    }
    function showView(kind) {
      hideAllViews();
      if (kind === "welcome" || !kind) {
        dom.welcomeEl.hidden = false;
        renderWelcome();
        return;
      }
      if (kind === "code") dom.codeView.hidden = false;
      else if (kind === "image") dom.imageView.hidden = false;
      else if (kind === "notice") dom.noticeView.hidden = false;
      else if (kind === "diff") dom.diffView.hidden = false;
      else if (kind === "reasoning" || kind === "preview") {
        dom.viewHostFull.hidden = false;
        mountSpecialIn(dom.viewHostFull, kind);
        if (kind === "reasoning") renderReasoningView(false);
        else renderPreviewView(false);
      }
    }
    function renderImageTab(tab) {
      dom.imageEl.src = tab.dataUrl || "";
      dom.imageEl.alt = tab.name || "Image preview";
      dom.imageMeta.textContent =
        (tab.path || "") + " · " + (tab.mime || "image") + " · " + formatSize(tab.size) + " · READ-ONLY PREVIEW";
    }
    function renderNoticeTab(tab) {
      dom.noticeTitle.textContent = tab.noticeTitle || "NOT AVAILABLE";
      dom.noticeBody.textContent = tab.noticeBody || "";
    }
    function renderDiffTab(tab) {
      const lines = String(tab.diffText || "").split("\n");
      const cap = 20000;
      const fragment = document.createDocumentFragment();
      fragment.append(el("div", { class: "ce-diff-head" },
        (tab.title || tab.path || "DIFF") + " — READ-ONLY UNIFIED DIFF"));
      for (let i = 0; i < Math.min(lines.length, cap); i++) {
        const line = lines[i];
        let cls = "ce-diff-line";
        if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("\\")) cls += " ce-diff-meta";
        else if (line.startsWith("@@")) cls += " ce-diff-hunk";
        else if (line.startsWith("+")) cls += " ce-diff-add";
        else if (line.startsWith("-")) cls += " ce-diff-del";
        else cls += " ce-diff-ctx";
        fragment.append(el("div", { class: cls }, line || " "));
      }
      if (lines.length > cap) {
        fragment.append(el("div", { class: "ce-diff-meta" },
          "[TRUNCATED " + (lines.length - cap) + " LINES]"));
      }
      dom.diffView.replaceChildren(fragment);
    }
    function focusActive() {
      const tab = activeTab();
      if (!tab) return false;
      if (tab.kind === "text") {
        dom.input.focus();
        return true;
      }
      if (tab.kind === "diff") {
        dom.diffView.focus();
        return true;
      }
      if (tab.kind === "reasoning" || tab.kind === "preview") {
        const view = specialViewEl(tab.kind);
        if (view && typeof view.focus === "function") {
          view.focus();
          return true;
        }
      }
      return false;
    }

    // ------------------------------------------------------------ activate
    function activate(id, options) {
      const opts = options || {};
      if (!id) {
        activeId = null;
        showView("welcome");
        renderTabstrip();
        updateStatus();
        return;
      }
      if (id === activeId) {
        if (opts.focus !== false) focusActive();
        return;
      }
      stashActive();
      const tab = tabs.find((item) => item.id === id);
      if (!tab) return;
      activeId = tab.id;
      if (isSpecialKind(tab.kind)) {
        // A special document opened from the tabstrip goes full-width; the
        // split pane (if any) closes first so both views never fight for the
        // same node.
        if (split.open) closeSplitLayout();
        if (findState.open) closeFindUI(false);
        if (gotoState.open) closeGotoUI(false);
        showView(tab.kind);
        if (opts.focus !== false) focusActive();
      } else if (tab.kind === "text") showView("code");
      else if (tab.kind === "image") {
        showView("image");
        renderImageTab(tab);
      } else if (tab.kind === "notice") {
        showView("notice");
        renderNoticeTab(tab);
      } else if (tab.kind === "diff") {
        showView("diff");
        renderDiffTab(tab);
      }
      if (tab.kind === "text") enterTextTab(tab, opts);
      else if (opts.focus !== false) focusActive();
      updateStaleBanner(tab);
      renderTabstrip();
      updateStatus();
      emitActive();
      persistTabs();
      if (tab.kind === "text") scheduleCursor();
    }

    // ---------------------------------------------------------- open / tabs
    function makeTextTab(path, payload) {
      const language = detectLanguage(path);
      return {
        id: "file:" + path,
        path,
        name: basename(path),
        kind: "text",
        value: payload.value,
        saved: payload.value,
        language,
        eol: payload.eol,
        bom: !!payload.bom,
        mtimeMs: Number.isFinite(payload.mtimeMs) ? payload.mtimeMs : null,
        size: payload.size,
        dirty: false,
        stale: false,
        missing: false,
        readonly: false,
        cursor: { line: 1, col: 1 },
        sel: null,
        scroll: { top: 0, left: 0 },
        indent: detectIndent(payload.value, language),
        el: null,
        dotEl: null,
        closeEl: null,
      };
    }
    function safeImageDataUrl(dataUrl) {
      if (typeof dataUrl !== "string") return "";
      return /^data:image\//i.test(dataUrl) ? dataUrl : "";
    }
    function makeImageTab(path, payload) {
      const dataUrl = safeImageDataUrl(payload.dataUrl);
      if (!dataUrl) {
        return makeNoticeTab(path, {
          size: payload.size,
          noticeTitle: "PREVIEW UNAVAILABLE",
          noticeBody: "This binary file cannot be previewed in the IDE.",
        });
      }
      return {
        id: "image:" + path,
        path,
        name: basename(path),
        kind: "image",
        language: "image",
        dataUrl,
        mime: payload.mime || "",
        size: payload.size,
        readonly: true,
        dirty: false,
        stale: false,
        cursor: { line: 1, col: 1 },
        sel: null,
        scroll: { top: 0, left: 0 },
        el: null,
      };
    }
    function makeNoticeTab(path, payload) {
      const title = payload.noticeTitle || "FILE TOO LARGE";
      const body = payload.noticeBody
        || ("This file is " + formatSize(payload.size) +
          " and was not loaded to keep the IDE responsive. Open it in an external editor.");
      return {
        id: "notice:" + path,
        path,
        name: basename(path),
        kind: "notice",
        language: detectLanguage(path),
        noticeTitle: title,
        noticeBody: body,
        size: payload.size,
        readonly: true,
        dirty: false,
        stale: false,
        cursor: { line: 1, col: 1 },
        sel: null,
        scroll: { top: 0, left: 0 },
        el: null,
      };
    }
    function parseReadPayload(res) {
      if (!res || typeof res !== "object") return null;
      if (res.tooLarge) return { tooLarge: true, size: res.size };
      if (res.binary || (typeof res.dataUrl === "string" && res.dataUrl)) {
        return { binary: true, dataUrl: res.dataUrl, mime: res.mime, size: res.size };
      }
      if (typeof res.text === "string") {
        const raw = res.text;
        const bom = raw.charCodeAt(0) === 0xfeff;
        const body = bom ? raw.slice(1) : raw;
        const eol = body.includes("\r\n") ? "\r\n" : "\n";
        const value = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        return {
          text: true,
          value,
          bom,
          eol,
          mtimeMs: res.mtimeMs,
          size: res.size,
        };
      }
      return null;
    }
    function tabFromPayload(path, payload) {
      if (payload.tooLarge) return makeNoticeTab(path, payload);
      if (payload.binary) return makeImageTab(path, payload);
      if (payload.text) return makeTextTab(path, payload);
      return null;
    }
    async function openFile(path, options) {
      const opts = options || {};
      const target = normalizePath(path);
      if (!target) return false;
      const existing = tabs.find((tab) => tab.path === target && tab.kind !== "diff");
      if (existing) {
        activate(existing.id, { focus: opts.focus !== false });
        if (Number.isFinite(opts.line)) applyGotoLine(opts.line, opts.col);
        return true;
      }
      let res;
      try {
        res = await ideCall("readFile", { path: target });
      } catch (err) {
        notify("Open failed: " + errorMessage(err), { tone: "error", title: "Editor" });
        return false;
      }
      const payload = parseReadPayload(res);
      const tab = payload ? tabFromPayload(target, payload) : null;
      if (!tab) {
        notify("Open failed: unexpected readFile result for " + target, { tone: "error", title: "Editor" });
        return false;
      }
      tabs.push(tab);
      activate(tab.id, { focus: opts.focus !== false });
      if (Number.isFinite(opts.line)) applyGotoLine(opts.line, opts.col);
      if (!opts.restore) recordRecent(target);
      persistTabs();
      return true;
    }
    function openDiffTab(options) {
      const opts = options || {};
      const path = normalizePath(opts.path || "");
      const title = String(opts.title || basename(path) || "DIFF");
      const diffText = String(opts.diffText == null ? "" : opts.diffText);
      const existing = tabs.find((tab) => tab.kind === "diff" && ((path && tab.path === path) || (!path && tab.title === title)));
      const tab = existing || {
        id: "diff:" + (path || title) + ":" + tabs.length,
        path,
        name: path ? basename(path) : title,
        title,
        kind: "diff",
        language: "diff",
        diffText: "",
        runDiff: opts.runDiff === true,
        readonly: true,
        dirty: false,
        stale: false,
        cursor: { line: 1, col: 1 },
        sel: null,
        scroll: { top: 0, left: 0 },
        el: null,
      };
      tab.path = path;
      tab.name = path ? basename(path) : title;
      tab.title = title;
      tab.diffText = diffText;
      tab.runDiff = opts.runDiff === true || tab.runDiff === true;
      if (!existing) tabs.push(tab);
      if (existing && existing.id === activeId) {
        // Same diff tab re-opened (e.g. staged → worktree): refresh in place.
        renderDiffTab(existing);
        renderTabstrip();
        updateStatus();
        emitActive();
      } else {
        activate(tab.id, { focus: false });
      }
    }

    // ------------------------------------------------------- run diffs
    async function openRunDiffForPath(path) {
      const rel = normalizePath(path || "");
      if (!rel) {
        notify("Open a file first to view its newest-run diff", { tone: "info", title: "Run diff" });
        return false;
      }
      try {
        const res = await ideCall("fileDiff", { path: rel });
        const statusText = res && res.status ? ' · ' + String(res.status).toUpperCase() : '';
        openDiffTab({
          path: rel,
          title: rel + ' · RUN DIFF' + statusText,
          diffText: String((res && res.diff) || ''),
          runDiff: true,
        });
        return true;
      } catch (error) {
        notify("No run diff for " + rel + ": " + errorMessage(error), { tone: "info", title: "Run diff" });
        return false;
      }
    }

    async function refreshOpenRunDiffs() {
      const targets = tabs.filter((tab) => tab.kind === "diff" && tab.runDiff && tab.path);
      if (!targets.length) return;
      await Promise.all(targets.map(async (tab) => {
        try {
          const res = await ideCall("fileDiff", { path: tab.path });
          tab.diffText = String((res && res.diff) || '');
          if (res && res.status) tab.title = tab.path + ' · RUN DIFF · ' + String(res.status).toUpperCase();
          if (tab.id === activeId) renderDiffTab(tab);
          renderTabstrip();
          updateStatus();
        } catch (error) {
          /* the file may no longer be part of the newest run */
        }
      }));
    }

    async function openRunChangesOverview() {
      try {
        const res = await ideCall("workspaceChanges");
        const files = (res && res.files) || [];
        if (!files.length) {
          notify("No file changes recorded for the newest run yet", { tone: "info", title: "Run changes" });
          return false;
        }
        const header = 'NEWEST RUN ' + (res && res.runId ? res.runId : '') + ' — ' + files.length + ' changed file(s)';
        const parts = [header, '='.repeat(header.length), ''];
        for (const file of files.slice(0, 20)) {
          parts.push(String(file.status).toUpperCase() + ' ' + file.path + ' (+' + file.added + ' −' + file.removed + ')');
        }
        if (files.length > 20) parts.push('… and ' + (files.length - 20) + ' more');
        parts.push('', 'Open a file and press Ctrl+Shift+D for its full diff.');
        openDiffTab({ title: "NEWEST RUN CHANGES", diffText: parts.join("\n"), runDiff: true });
        return true;
      } catch (error) {
        notify("No run changes available yet", { tone: "info", title: "Run changes" });
        return false;
      }
    }

    // -------------------------------------------------------------- saving
    function serializeTabText(tab) {
      const body = tab.value.split("\n").join(tab.eol || "\n");
      return (tab.bom ? "\uFEFF" : "") + body;
    }
    function finalizeSave(tab, result) {
      const res = result || {};
      if (Number.isFinite(res.mtimeMs)) tab.mtimeMs = res.mtimeMs;
      tab.saved = tab.value;
      tab.dirty = false;
      tab.stale = false;
      tab.missing = false;
      recentlySaved.set(tab.path, Date.now());
      syncTabState(tab);
      if (isActiveTab(tab)) {
        hideStaleBanner();
        updateStatus();
      }
      emitBus("editor:changed", { path: tab.path, dirty: false });
      emitBus("editor:saved", { path: tab.path });
      recordRecent(tab.path);
      persistTabs();
    }
    async function save(path) {
      const tab = path ? findTabByPath(path) : activeTab();
      if (!tab) return false;
      if (tab.kind !== "text") {
        notify("This tab is read-only.", { title: "Editor" });
        return false;
      }
      try {
        const res = await ideCall("writeFile", {
          path: tab.path,
          text: serializeTabText(tab),
          expectedMtimeMs: tab.mtimeMs,
        });
        const result = res || {};
        if (result.conflict) {
          const choice = await choiceDialog({
            title: "FILE CHANGED ON DISK",
            message:
              tab.path + " was modified outside CLASP.\n\n" +
              "OVERWRITE: write your buffer to disk.\n" +
              "RELOAD: discard your buffer and load the disk file.\n" +
              "CANCEL: keep editing.",
            cancelLabel: "CANCEL",
            options: [
              { id: "overwrite", label: "OVERWRITE", danger: true },
              { id: "reload", label: "RELOAD" },
            ],
          });
          if (choice === "overwrite") {
            const forced = await ideCall("writeFile", {
              path: tab.path,
              text: serializeTabText(tab),
            });
            finalizeSave(tab, forced);
            return true;
          }
          if (choice === "reload") {
            await refreshTabFromDisk(tab);
            return false;
          }
          return false;
        }
        finalizeSave(tab, result);
        return true;
      } catch (err) {
        notify("Save failed: " + errorMessage(err), { tone: "error", title: "Editor" });
        return false;
      }
    }
    async function saveAll() {
      let saved = 0;
      for (const tab of tabs.slice()) {
        if (tab.kind !== "text") continue;
        if (!tab.dirty && !tab.stale) continue;
        const ok = await save(tab.path);
        if (ok) saved++;
      }
      return saved;
    }

    // ------------------------------------------------------------- closing
    function removeTab(tab) {
      const index = tabs.indexOf(tab);
      if (index < 0) return;
      stashActive();
      if (split.open && split.kind === tab.kind) closeSplitLayout();
      tabs.splice(index, 1);
      if (tab.kind === "text" && tab.path) {
        closedStack.push({ path: tab.path, cursor: tab.cursor ? { ...tab.cursor } : null });
        while (closedStack.length > 25) closedStack.shift();
      }
      if (activeId === tab.id) {
        activeId = null;
        const next = tabs[Math.min(index, tabs.length - 1)] || null;
        if (next) activate(next.id, { focus: false });
        else {
          hideStaleBanner();
          showView("welcome");
          renderTabstrip();
          updateStatus();
        }
      } else {
        renderTabstrip();
      }
      if (!specialTab("preview")) teardownPreviewFrame();
      if (tab.path) emitBus("editor:closed", { path: tab.path });
      persistTabs();
    }
    async function closeTab(tab) {
      if (!tab) return false;
      if (tab.dirty) {
        const ok = await confirmDialog({
          title: "UNSAVED CHANGES",
          message: "Close " + (tab.path || tab.name) + " without saving?",
          confirmLabel: "CLOSE",
          danger: true,
        });
        if (!ok) return false;
      }
      removeTab(tab);
      return true;
    }
    async function close(path) {
      const tab = path ? findTabByPath(path) : activeTab();
      if (!tab) return false;
      return closeTab(tab);
    }
    async function closeAll() {
      if (!tabs.length) return 0;
      const dirty = tabs.filter((tab) => tab.dirty);
      if (dirty.length) {
        const ok = await confirmDialog({
          title: "CLOSE ALL TABS",
          message: "Discard unsaved changes in " + dirty.length + " file(s)?",
          confirmLabel: "CLOSE ALL",
          danger: true,
        });
        if (!ok) return 0;
      }
      const paths = tabs.map((tab) => tab.path).filter(Boolean);
      tabs = [];
      activeId = null;
      lexCache = null;
      closeSplitLayout();
      hideStaleBanner();
      closeFindUI(false);
      closeGotoUI(false);
      teardownPreviewFrame();
      showView("welcome");
      renderTabstrip();
      for (const path of paths) emitBus("editor:closed", { path });
      persistTabs();
      updateStatus();
      return paths.length;
    }

    // --------------------------------------------------- stale / disk reload
    function updateStaleBanner(tab) {
      if (!dom || !dom.staleBar) return;
      if (!tab || tab.kind !== "text" || !tab.stale) {
        dom.staleBar.hidden = true;
        return;
      }
      dom.staleBar.hidden = false;
      dom.staleText.textContent =
        (tab.path || "file") + " — " +
        (tab.missing ? "DELETED OR UNREADABLE ON DISK" : "CHANGED ON DISK") +
        " — LOCAL CHANGES KEPT";
    }
    function hideStaleBanner() {
      if (dom && dom.staleBar) dom.staleBar.hidden = true;
    }
    function convertToImage(tab, payload) {
      const dataUrl = safeImageDataUrl(payload.dataUrl);
      if (!dataUrl) {
        convertToNotice(tab, payload, "PREVIEW UNAVAILABLE", "This binary file cannot be previewed in the IDE.");
        return;
      }
      tab.kind = "image";
      tab.dataUrl = dataUrl;
      tab.mime = payload.mime || "";
      tab.size = payload.size;
      tab.readonly = true;
      tab.dirty = false;
      tab.stale = false;
      if (isActiveTab(tab)) {
        showView("image");
        renderImageTab(tab);
      }
    }
    function convertToNotice(tab, payload, noticeTitle, noticeBody) {
      tab.kind = "notice";
      tab.noticeTitle = noticeTitle;
      tab.noticeBody = noticeBody || "";
      tab.size = payload ? payload.size : tab.size;
      tab.readonly = true;
      tab.dirty = false;
      tab.stale = false;
      if (isActiveTab(tab)) {
        showView("notice");
        renderNoticeTab(tab);
      }
    }
    async function refreshTabFromDisk(tab) {
      if (!tab || !tab.path) return false;
      let res;
      try {
        res = await ideCall("readFile", { path: tab.path });
      } catch (err) {
        tab.stale = true;
        tab.missing = true;
        if (isActiveTab(tab)) updateStaleBanner(tab);
        return false;
      }
      const payload = parseReadPayload(res);
      if (!payload) return false;
      tab.missing = false;
      if (payload.tooLarge) {
        convertToNotice(tab, payload);
        remainActiveView(tab);
        return true;
      }
      if (payload.binary) {
        convertToImage(tab, payload);
        remainActiveView(tab);
        return true;
      }
      if (!payload.text) return false;
      const cursor = isActiveTab(tab) && tab.kind === "text"
        ? liveCursor()
        : (tab.cursor || { line: 1, col: 1 });
      const scroll = isActiveTab(tab) && tab.kind === "text"
        ? { top: dom.input.scrollTop, left: dom.input.scrollLeft }
        : (tab.scroll || { top: 0, left: 0 });
      const changed = tab.kind !== "text" || tab.value !== payload.value;
      tab.kind = "text";
      tab.value = payload.value;
      tab.saved = payload.value;
      tab.eol = payload.eol;
      tab.bom = !!payload.bom;
      tab.mtimeMs = Number.isFinite(payload.mtimeMs) ? payload.mtimeMs : null;
      tab.size = payload.size;
      tab.language = detectLanguage(tab.path);
      tab.indent = detectIndent(payload.value, tab.language);
      tab.dirty = false;
      tab.stale = false;
      tab.missing = false;
      tab.readonly = false;
      if (isActiveTab(tab)) {
        showView("code");
        setEditorValue(payload.value, cursor, scroll);
        hideStaleBanner();
      }
      syncTabState(tab);
      if (changed) emitBus("editor:changed", { path: tab.path, dirty: false });
      return true;
    }
    function remainActiveView(tab) {
      if (!isActiveTab(tab)) return;
      renderTabstrip();
      updateStatus();
    }
    function detectIndent(value, language) {
      const info = languageInfoOf(language);
      const fallback = info.indent || { kind: "spaces", width: 2 };
      if (fallback.kind === "tab") return { kind: "tab", width: 1 };
      const lines = String(value || "").split("\n").slice(0, 4000);
      let tabbed = 0;
      let spaced = 0;
      const widths = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        if (/^\t+/.test(line)) {
          tabbed++;
          continue;
        }
        const spaces = /^( +)/.exec(line);
        if (spaces) {
          spaced++;
          const count = spaces[1].length;
          if (count >= 2 && count <= 16) widths.push(count);
        }
      }
      if (tabbed > 0 && tabbed >= spaced) return { kind: "tab", width: 1 };
      if (spaced > 0 && widths.length) {
        let gcd = widths[0];
        for (const width of widths) {
          gcd = gcdOf(gcd, width);
          if (gcd === 1) break;
        }
        if (gcd >= 2 && gcd <= 8) return { kind: "spaces", width: gcd };
      }
      return { kind: fallback.kind, width: fallback.width };
    }
    async function refreshFromDisk(path) {
      const tab = path ? findTabByPath(path) : activeTab();
      if (!tab) return false;
      if (tab.kind === "diff") return false;
      if (tab.dirty) {
        tab.stale = true;
        if (isActiveTab(tab)) updateStaleBanner(tab);
        return false;
      }
      return refreshTabFromDisk(tab);
    }
    function reloadActiveFromDisk() {
      const tab = activeTab();
      if (!tab || tab.kind !== "text") return;
      refreshTabFromDisk(tab).then((ok) => {
        if (!ok) notify("Reload failed: the file could not be read from disk.", { tone: "error", title: "Editor" });
      });
    }
    function keepMine() {
      const tab = activeTab();
      if (!tab) return;
      tab.stale = false;
      tab.missing = false;
      hideStaleBanner();
      updateStatus();
      notify("Local buffer kept — SAVE overwrites the disk file.", { title: "Editor" });
    }

    // ------------------------------------------------------------- recents
    const tabsStorageKey = () => "clasp.ide.tabs:" + root;
    const recentStorageKey = () => "clasp.ide.recent:" + root;
    function readRecents() {
      try {
        const raw = window.localStorage.getItem(recentStorageKey());
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === "string" && item);
      } catch (err) { /* private mode */ }
      return [];
    }
    function recordRecent(path) {
      if (!path) return;
      try {
        const list = readRecents().filter((item) => item !== path);
        list.unshift(path);
        window.localStorage.setItem(recentStorageKey(), JSON.stringify(list.slice(0, 15)));
      } catch (err) { /* private mode */ }
    }
    function persistTabs() {
      try {
        const paths = [];
        for (const tab of tabs) {
          if (tab.kind !== "text" && tab.kind !== "notice") continue;
          if (tab.path && !paths.includes(tab.path)) paths.push(tab.path);
        }
        const current = activeTab();
        const activePath = current && current.path && (current.kind === "text" || current.kind === "notice")
          ? current.path
          : "";
        window.localStorage.setItem(tabsStorageKey(), JSON.stringify({ paths, active: activePath }));
      } catch (err) { /* best effort */ }
    }
    async function restoreTabs() {
      let data = null;
      try {
        const raw = window.localStorage.getItem(tabsStorageKey());
        data = raw ? JSON.parse(raw) : null;
      } catch (err) {
        data = null;
      }
      if (!data || !Array.isArray(data.paths) || !data.paths.length) {
        if (!tabs.length) showView("welcome");
        return;
      }
      for (const path of data.paths.slice(0, 40)) {
        if (typeof path !== "string" || !path) continue;
        try {
          await openFile(path, { focus: false, restore: true });
        } catch (err) { /* skip unreadable persisted tab */ }
      }
      if (data.active && typeof data.active === "string") {
        const target = tabs.find((tab) => tab.path === data.active);
        if (target) activate(target.id, { focus: false });
      }
      if (!tabs.length) showView("welcome");
    }

    // ------------------------------------------------------------- welcome
    function renderWelcome() {
      if (!dom) return;
      const recents = readRecents().slice(0, 8);
      const shortcuts = [
        ["SAVE", "Ctrl+S"],
        ["SAVE ALL", "Ctrl+Shift+S"],
        ["QUICK OPEN", "Ctrl+P"],
        ["FIND", "Ctrl+F"],
        ["REPLACE", "Ctrl+H"],
        ["GO TO LINE", "Ctrl+G"],
        ["COMMENT LINE", "Ctrl+/"],
        ["CLOSE TAB", "Ctrl+W"],
        ["COMMAND PALETTE", "Ctrl+Shift+P"],
        ["NEXT TAB", "Ctrl+Tab"],
      ];
      dom.welcomeEl.replaceChildren(el("div", { class: "ce-welcome-inner" },
        el("pre", { class: "ce-mark", "aria-hidden": "true" }, CLASP_MARK),
        el("div", { class: "ce-welcome-title" }, "CLASP IDE"),
        el("div", { class: "ce-welcome-sub" },
          "NO FILE OPEN — OPEN WITH CTRL+P OR PICK A RECENT FILE"),
        el("div", { class: "ce-welcome-cols" },
          el("section", { class: "ce-welcome-col" },
            el("div", { class: "ce-col-h" }, "SHORTCUTS"),
            shortcuts.map(([label, key]) => el("div", { class: "ce-shortcut" },
              el("span", {}, label), el("span", { class: "ce-key" }, key)))),
          el("section", { class: "ce-welcome-col" },
            el("div", { class: "ce-col-h" }, "RECENT FILES"),
            recents.length
              ? recents.map((path) => el("button", {
                  class: "ce-recent", type: "button", dataset: { path }, title: path,
                },
                  el("span", { class: "ce-recent-name" }, basename(path)),
                  el("span", { class: "ce-recent-path" }, dirname(path) || ".")))
              : el("div", { class: "ce-empty-note" }, "NO RECENT FILES YET")))));
    }

    // ------------------------------------------------------------ bus/status
    function emitBus(name, detail) {
      try {
        if (typeof runtime.emit === "function") runtime.emit(name, detail);
      } catch (err) {
        console.error("[CLASP IDE] emit " + name + " failed", err);
      }
    }
    function statusUpdate(patch) {
      try {
        if (runtime.status && typeof runtime.status.update === "function") runtime.status.update(patch);
      } catch (err) { /* statusbar is best effort */ }
    }
    function emitActive() {
      const tab = activeTab();
      if (!tab) return;
      emitBus("editor:active", {
        path: tab.path,
        language: tab.language,
        dirty: !!tab.dirty,
        cursor: tab.kind === "text" ? liveCursor() : (tab.cursor || { line: 1, col: 1 }),
      });
    }
    function liveCursor() {
      const tab = activeTextTab();
      if (!tab) return { line: 1, col: 1 };
      return posFromOffset(dom.input.value, dom.input.selectionStart);
    }
    function liveSelection() {
      const tab = activeTextTab();
      if (!tab) return null;
      const start = dom.input.selectionStart;
      const end = dom.input.selectionEnd;
      if (start === end) return null;
      const value = dom.input.value;
      const startPos = posFromOffset(value, start);
      const endPos = posFromOffset(value, end);
      return { startLine: startPos.line, endLine: endPos.line, text: value.slice(start, end) };
    }
    function updateStatus() {
      const tab = activeTab();
      if (!tab) {
        statusUpdate({ cursor: "", selection: "", language: "", indent: "", eol: "", encoding: "UTF-8" });
        return;
      }
      const patch = {
        language: tab.kind === "diff" ? "DIFF"
          : tab.kind === "image" ? "IMG"
            : tab.kind === "reasoning" ? "REASONING"
              : tab.kind === "preview" ? "PREVIEW"
                : languageLabel(tab.language),
        cursor: "",
        selection: "",
        indent: "",
        eol: "",
        encoding: "UTF-8",
      };
      if (tab.kind === "text") {
        const cursor = liveCursor();
        const selection = liveSelection();
        patch.cursor = cursor.line + ":" + cursor.col;
        patch.selection = selection
          ? (selection.startLine === selection.endLine
              ? "1 line"
              : (selection.endLine - selection.startLine + 1) + " lines")
          : "";
        patch.indent = tab.indent && tab.indent.kind === "tab" ? "tab" : "spaces:" + (tab.indent ? tab.indent.width : 2);
        patch.eol = tab.eol === "\r\n" ? "CRLF" : "LF";
      }
      statusUpdate(patch);
    }

    // --------------------------------------------------------------- RPC
    function ideCall(method, params) {
      if (!runtime || typeof runtime.ideRpc !== "function") {
        return Promise.reject(new Error("IDE bridge unavailable — window.clasp.ideRpc is missing"));
      }
      return Promise.resolve()
        .then(() => runtime.ideRpc(method, params))
        .then(unwrapRpc);
    }
    function unwrapRpc(res) {
      if (res && typeof res === "object") {
        if (res.ok === false && hasOwn(res, "error") && !hasOwn(res, "result")) {
          throw new Error(String(res.error || "IDE RPC failed"));
        }
        if (res.ok === true && hasOwn(res, "result") && res.result !== undefined) return res.result;
      }
      return res;
    }

    // ==================================================================
    // PART B — interaction core
    // ==================================================================

    const TAB_SIZE = 4;
    const HIGHLIGHT_DELAY = 26;
    const OPEN_TO_CLOSE = { "(": ")", "[": "]", "{": "}", '"': '"', "'": "'", "`": "`" };
    const CLOSING_CHARS = { ")": true, "]": true, "}": true };
    const PAIR_CLOSERS = { "(": ")", "[": "]", "{": "}" };
    const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let activeGutterEl = null;

    // -------------------------------------------------- enter / set buffer
    function enterTextTab(tab, options) {
      const opts = options || {};
      ensureMetrics();
      dom.input.value = tab.value;
      lexCache = null;
      dom.input.scrollTop = clamp(tab.scroll ? tab.scroll.top || 0 : 0, 0, Math.max(0, dom.input.scrollHeight));
      dom.input.scrollLeft = clamp(tab.scroll ? tab.scroll.left || 0 : 0, 0, Math.max(0, dom.input.scrollWidth));
      renderHighlight(tab);
      applyScroll();
      const selection = tab.sel;
      if (Array.isArray(selection) && selection.length === 2) {
        const start = clamp(selection[0], 0, dom.input.value.length);
        const end = clamp(selection[1], 0, dom.input.value.length);
        dom.input.setSelectionRange(start, end);
      } else {
        const cursor = tab.cursor || { line: 1, col: 1 };
        const offset = offsetFromPos(dom.input.value, cursor.line, cursor.col);
        dom.input.setSelectionRange(offset, offset);
      }
      revealOffset(dom.input.selectionStart);
      if (opts.focus !== false) dom.input.focus();
      updateCursorNow();
    }

    function setEditorValue(value, cursor, scroll) {
      const tab = activeTextTab();
      if (!tab) return;
      dom.input.value = value;
      tab.value = value;
      lexCache = null;
      const offset = offsetFromPos(value, cursor ? cursor.line : 1, cursor ? cursor.col : 1);
      dom.input.setSelectionRange(offset, offset);
      if (scroll) {
        dom.input.scrollTop = clamp(scroll.top || 0, 0, Math.max(0, dom.input.scrollHeight));
        dom.input.scrollLeft = clamp(scroll.left || 0, 0, Math.max(0, dom.input.scrollWidth));
      }
      renderHighlight(tab);
      applyScroll();
      updateCursorNow();
    }

    // -------------------------------------------------------- highlighting
    function scheduleHighlight() {
      if (destroyed) return;
      if (highlightTimer) window.clearTimeout(highlightTimer);
      highlightTimer = window.setTimeout(() => {
        highlightTimer = 0;
        if (highlightRaf) return;
        highlightRaf = window.requestAnimationFrame(() => {
          highlightRaf = 0;
          if (!destroyed) renderHighlight(activeTextTab());
        });
      }, HIGHLIGHT_DELAY);
    }

    function ensureLineElements(count) {
      const wanted = Math.max(1, count);
      while (dom.preInner.childElementCount < wanted) {
        dom.preInner.append(el("div", { class: "ce-line" }));
        const gutterLine = el("div", { class: "ce-line-no" });
        gutterLine.textContent = String(dom.gutterInner.childElementCount + 1);
        dom.gutterInner.append(gutterLine);
      }
      while (dom.preInner.childElementCount > wanted) {
        dom.preInner.lastElementChild.remove();
        if (dom.gutterInner.lastElementChild) dom.gutterInner.lastElementChild.remove();
      }
      updateGutterWidth(wanted);
    }

    function renderHighlight(tab) {
      if (!tab || tab.kind !== "text") return;
      const value = dom.input.value;
      const lines = value.split("\n");
      let html = null;
      let states = null;
      try {
        if (window.ClaspIDE && typeof window.ClaspIDE.highlightLinesStateful === "function") {
          const result = window.ClaspIDE.highlightLinesStateful(lines, tab.language);
          if (result && Array.isArray(result.html)) {
            html = result.html;
            states = result.states;
          }
        } else if (window.ClaspIDE && typeof window.ClaspIDE.highlightLines === "function") {
          html = window.ClaspIDE.highlightLines(lines, tab.language);
        }
      } catch (err) {
        html = null;
        states = null;
      }
      if (!Array.isArray(html)) html = lines.map((line) => escapeText(line));
      ensureLineElements(lines.length);
      lexCache = {
        value,
        lines,
        html,
        states,
        lineStarts: computeLineStarts(value),
      };
      paintWindow();
      updateDecorations();
    }

    function paintWindow() {
      if (!lexCache || !dom.preInner) return;
      const lines = lexCache.lines;
      const html = lexCache.html;
      const lineHeight = metrics.lineHeight || 19;
      const paneHeight = dom.codePane.clientHeight || 600;
      const first = Math.max(0, Math.floor(dom.input.scrollTop / lineHeight) - 8);
      const last = Math.min(lines.length - 1, first + Math.ceil(paneHeight / lineHeight) + 16);
      const children = dom.preInner.children;
      for (let i = 0; i < children.length; i++) {
        const node = children[i];
        if (i < first || i > last) {
          if (node.__ceHtml !== null) {
            node.innerHTML = "";
            node.__ceHtml = null;
          }
          continue;
        }
        const next = html[i] == null ? "" : html[i];
        if (node.__ceHtml !== next) {
          // Safe: highlight.js escapes every character of user content.
          node.innerHTML = next;
          node.__ceHtml = next;
        }
      }
    }

    // ------------------------------------------------------------- scroll
    function applyScroll() {
      if (!dom.input) return;
      const top = dom.input.scrollTop;
      const left = dom.input.scrollLeft;
      dom.preInner.style.transform = "translate(" + -left + "px, " + -top + "px)";
      dom.gutterInner.style.transform = "translateY(" + -top + "px)";
      const tab = activeTextTab();
      if (tab) tab.scroll = { top, left };
      paintWindow();
      updateDecorations();
    }

    function onScroll() {
      if (scrollRaf) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = 0;
        applyScroll();
      });
    }

    // --------------------------------------------------------- decorations
    function updateDecorations() {
      updateActiveLine();
      updateBrackets();
      renderFindMatches();
    }

    function updateActiveLine() {
      if (!dom || !dom.activeLine) return;
      if (activeGutterEl) {
        activeGutterEl.classList.remove("ce-active");
        activeGutterEl = null;
      }
      const tab = activeTextTab();
      if (!tab || !dom.codeView || dom.codeView.hidden) {
        dom.activeLine.hidden = true;
        return;
      }
      const cursor = liveCursor();
      const lineHeight = metrics.lineHeight || 19;
      const top = metrics.padTop + (cursor.line - 1) * lineHeight - dom.input.scrollTop;
      const viewHeight = dom.codePane.clientHeight || 0;
      if (top + lineHeight < 0 || top > viewHeight) {
        dom.activeLine.hidden = true;
      } else {
        dom.activeLine.hidden = false;
        dom.activeLine.style.top = top + "px";
        dom.activeLine.style.height = lineHeight + "px";
      }
      const gutterLine = dom.gutterInner.children[cursor.line - 1];
      if (gutterLine) {
        gutterLine.classList.add("ce-active");
        activeGutterEl = gutterLine;
      }
    }

    function findBracketCandidate(lines, line, col) {
      const text = (lines[line] || "");
      for (const candidate of [col, col - 1]) {
        if (candidate < 0 || candidate >= text.length) continue;
        const ch = text[candidate];
        if ("()[]{}".includes(ch)) return { line, col: candidate };
      }
      return null;
    }

    function updateBrackets() {
      if (!dom.bracketA || !dom.bracketB) return;
      const hide = () => {
        dom.bracketA.hidden = true;
        dom.bracketB.hidden = true;
      };
      const tab = activeTextTab();
      if (!tab || !lexCache || !lexCache.states || lexCache.value !== dom.input.value) {
        hide();
        return;
      }
      const cursor = liveCursor();
      const candidate = findBracketCandidate(lexCache.lines, cursor.line - 1, cursor.col - 1);
      if (!candidate) {
        hide();
        return;
      }
      let match = null;
      try {
        if (window.ClaspIDE && typeof window.ClaspIDE.matchBracket === "function") {
          match = window.ClaspIDE.matchBracket(
            lexCache.lines, lexCache.states, tab.language, cursor.line - 1, cursor.col - 1,
          );
        }
      } catch (err) {
        match = null;
      }
      if (!match || (match.line === candidate.line && match.col === candidate.col)) {
        hide();
        return;
      }
      const firstVisible = placeBracketMarker(
        dom.bracketA, lexCache.lines[candidate.line] || "", candidate.line, candidate.col);
      const secondVisible = placeBracketMarker(
        dom.bracketB, lexCache.lines[match.line] || "", match.line, match.col);
      dom.bracketA.hidden = !firstVisible;
      dom.bracketB.hidden = !secondVisible;
    }

    function placeBracketMarker(marker, lineText, lineIndex, charIndex) {
      if (!marker) return false;
      const lineHeight = metrics.lineHeight || 19;
      const charWidth = metrics.charWidth || 7.8;
      const visual = visualColumn(lineText, charIndex, metrics.tabSize || TAB_SIZE);
      const x = metrics.padLeft + visual * charWidth - dom.input.scrollLeft;
      const y = metrics.padTop + lineIndex * lineHeight - dom.input.scrollTop;
      const paneWidth = dom.codePane.clientWidth || 0;
      const paneHeight = dom.codePane.clientHeight || 0;
      if (y + lineHeight < 0 || y > paneHeight || x + charWidth < 0 || x > paneWidth) return false;
      marker.style.transform = "translate(" + x + "px, " + y + "px)";
      marker.style.width = Math.max(2, charWidth) + "px";
      marker.style.height = lineHeight + "px";
      return true;
    }

    function renderFindMatches() {
      if (!dom.matchesLayer) return;
      if (!findState.open || !findState.matches.length) {
        if (dom.matchesLayer.childElementCount) dom.matchesLayer.replaceChildren();
        return;
      }
      const tab = activeTextTab();
      if (!tab || !lexCache || lexCache.value !== dom.input.value) return;
      const lineHeight = metrics.lineHeight || 19;
      const charWidth = metrics.charWidth || 7.8;
      const starts = lexCache.lineStarts;
      const lines = lexCache.lines;
      const firstVisible = Math.max(0, Math.floor(dom.input.scrollTop / lineHeight) - 2);
      const lastVisible = firstVisible + Math.ceil((dom.codePane.clientHeight || 600) / lineHeight) + 4;
      const rects = [];
      const limit = 400;
      for (let index = 0; index < findState.matches.length && rects.length < limit; index++) {
        const match = findState.matches[index];
        const startLine = lineIndexAtOffset(starts, match.from);
        const endLine = lineIndexAtOffset(starts, match.to);
        if (endLine < firstVisible || startLine > lastVisible) continue;
        for (let line = Math.max(startLine, firstVisible); line <= Math.min(endLine, lastVisible); line++) {
          const lineText = lines[line] || "";
          const lineStart = starts[line];
          const fromCol = line === startLine ? match.from - lineStart : 0;
          const toCol = line === endLine ? match.to - lineStart : lineText.length;
          if (toCol <= fromCol && line !== startLine) continue;
          if (toCol <= fromCol) continue;
          const visualFrom = visualColumn(lineText, fromCol, metrics.tabSize || TAB_SIZE);
          const visualTo = visualColumn(lineText, toCol, metrics.tabSize || TAB_SIZE);
          const x = metrics.padLeft + visualFrom * charWidth - dom.input.scrollLeft;
          const y = metrics.padTop + line * lineHeight - dom.input.scrollTop;
          const rect = el("div", {
            class: "ce-match" + (index === findState.index ? " ce-current" : ""),
          });
          rect.style.transform = "translate(" + x + "px, " + y + "px)";
          rect.style.width = Math.max(charWidth, (visualTo - visualFrom) * charWidth) + "px";
          rect.style.height = lineHeight + "px";
          rects.push(rect);
          if (rects.length >= limit) break;
        }
      }
      dom.matchesLayer.replaceChildren(...rects);
    }

    // -------------------------------------------------------------- cursor
    function scheduleCursor() {
      if (destroyed) return;
      if (cursorTimer) return;
      cursorTimer = window.setTimeout(() => {
        cursorTimer = 0;
        updateCursorNow();
      }, 32);
    }

    function updateCursorNow() {
      const tab = activeTextTab();
      if (!tab) {
        updateStatus();
        return;
      }
      tab.cursor = liveCursor();
      tab.sel = [dom.input.selectionStart, dom.input.selectionEnd];
      updateDecorations();
      updateStatus();
      emitBus("editor:cursor", { path: tab.path, cursor: tab.cursor, selection: liveSelection() });
    }

    // --------------------------------------------------------------- input
    function onInput() {
      if (destroyed) return;
      const tab = activeTextTab();
      if (!tab) return;
      tab.value = dom.input.value;
      const dirty = tab.value !== tab.saved;
      const dirtyChanged = dirty !== tab.dirty;
      tab.dirty = dirty;
      if (dirtyChanged) syncTabState(tab);
      scheduleHighlight();
      scheduleCursor();
      updateStatus();
      emitBus("editor:changed", { path: tab.path, dirty });
    }

    // ------------------------------------------------------- edit plumbing
    function replaceRange(start, end, text, selStart, selEnd) {
      const input = dom.input;
      const previous = input.value;
      let handled = false;
      try {
        input.setSelectionRange(start, end);
        handled = !!(document.execCommand && document.execCommand("insertText", false, text));
      } catch (err) {
        handled = false;
      }
      if (!handled) input.value = previous.slice(0, start) + text + previous.slice(end);
      const caretStart = selStart == null ? start + text.length : selStart;
      const caretEnd = selEnd == null ? caretStart : selEnd;
      input.setSelectionRange(
        clamp(caretStart, 0, input.value.length),
        clamp(caretEnd, 0, input.value.length),
      );
      onInput();
      scheduleCursor();
      updateStatus();
    }

    function replaceRangeDirect(start, end, text, selStart, selEnd) {
      const input = dom.input;
      const previous = input.value;
      input.value = previous.slice(0, start) + text + previous.slice(end);
      const caretStart = selStart == null ? start + text.length : selStart;
      const caretEnd = selEnd == null ? caretStart : selEnd;
      input.setSelectionRange(
        clamp(caretStart, 0, input.value.length),
        clamp(caretEnd, 0, input.value.length),
      );
      onInput();
      scheduleCursor();
      updateStatus();
    }

    function handleTabKey(shift) {
      const tab = activeTextTab();
      if (!tab) return;
      const value = dom.input.value;
      const start = dom.input.selectionStart;
      const end = dom.input.selectionEnd;
      const unit = tab.indent && tab.indent.kind === "tab"
        ? "\t"
        : " ".repeat((tab.indent && tab.indent.width) || 2);
      const blockStart = lineStartOffset(value, start);
      const blockEnd = lineEndOffset(value, Math.max(start, end));
      const block = value.slice(blockStart, blockEnd);
      const multiLine = block.includes("\n");
      if (!multiLine) {
        if (!shift) {
          replaceRange(start, end, unit, start + unit.length, start + unit.length);
          return;
        }
        const lineText = block;
        const indentMatch = /^[ \t]*/.exec(lineText);
        const indent = indentMatch ? indentMatch[0] : "";
        if (!indent) return;
        const remove = indent.startsWith("\t") ? 1 : Math.min(indent.length, unit.length);
        replaceRange(
          blockStart, blockStart + remove, "",
          Math.max(start - remove, blockStart), Math.max(end - remove, blockStart),
        );
        return;
      }
      const lines = block.split("\n");
      const newLines = lines.map((line) => {
        if (shift) {
          if (line.startsWith("\t")) return line.slice(1);
          const match = /^( +)/.exec(line);
          if (!match) return line;
          return line.slice(Math.min(match[1].length, unit.length));
        }
        return line.length ? unit + line : line;
      });
      const newBlock = newLines.join("\n");
      replaceRange(blockStart, blockEnd, newBlock, blockStart, blockStart + newBlock.length);
    }

    function handleEnterKey() {
      const input = dom.input;
      if (input.selectionStart !== input.selectionEnd) return false;
      const tab = activeTextTab();
      if (!tab) return false;
      const value = input.value;
      const caret = input.selectionStart;
      const lineStart = lineStartOffset(value, caret);
      const before = value.slice(lineStart, caret);
      const indentMatch = /^[ \t]*/.exec(before);
      const baseIndent = indentMatch ? indentMatch[0] : "";
      const unit = tab.indent && tab.indent.kind === "tab"
        ? "\t"
        : " ".repeat((tab.indent && tab.indent.width) || 2);
      const prevChar = caret > 0 ? value[caret - 1] : "";
      const nextChar = value[caret] || "";
      let extra = "";
      if ("([{".includes(prevChar)) extra = unit;
      else if (prevChar === ":" && (tab.language === "py" || tab.language === "yaml")) extra = unit;
      const closer = PAIR_CLOSERS[prevChar];
      if (closer && nextChar === closer) {
        const inner = baseIndent + (extra || unit);
        const insert = "\n" + inner + "\n" + baseIndent;
        const caretAt = caret + 1 + inner.length;
        replaceRange(caret, caret, insert, caretAt, caretAt);
        return true;
      }
      const insert = "\n" + baseIndent + extra;
      const caretAt = caret + insert.length;
      replaceRange(caret, caret, insert, caretAt, caretAt);
      return true;
    }

    function handleBackspacePair() {
      const input = dom.input;
      if (input.selectionStart !== input.selectionEnd) return false;
      const caret = input.selectionStart;
      if (caret <= 0) return false;
      const prev = input.value[caret - 1];
      const next = input.value[caret] || "";
      const closer = OPEN_TO_CLOSE[prev];
      if (!closer || closer !== next) return false;
      replaceRange(caret - 1, caret + 1, "", caret - 1, caret - 1);
      return true;
    }

    function handleAutoPair(key) {
      const tab = activeTextTab();
      if (!tab) return false;
      const input = dom.input;
      const value = input.value;
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const closer = OPEN_TO_CLOSE[key];
      if (!closer) return false;
      const nextChar = value[end] || "";
      const prevChar = start > 0 ? value[start - 1] : "";
      if (start !== end) {
        const selected = value.slice(start, end);
        if (selected.includes("\n") && (key === '"' || key === "'" || key === "`")) return false;
        replaceRange(start, end, key + selected + closer, start + 1, start + 1 + selected.length);
        return true;
      }
      if (key === '"' || key === "'" || key === "`") {
        if (nextChar === closer) {
          input.setSelectionRange(start + 1, start + 1);
          scheduleCursor();
          return true;
        }
        if (nextChar && /[A-Za-z0-9_$]/.test(nextChar)) return false;
        if (prevChar && /[A-Za-z0-9_$]/.test(prevChar)) return false;
      } else if (nextChar && /[A-Za-z0-9_$]/.test(nextChar)) {
        return false;
      }
      if (nextChar === closer) return false;
      replaceRange(start, start, key + closer, start + 1, start + 1);
      return true;
    }

    function skipOverCloser(key) {
      const input = dom.input;
      if (input.selectionStart !== input.selectionEnd) return false;
      const caret = input.selectionStart;
      if ((input.value[caret] || "") !== key) return false;
      input.setSelectionRange(caret + 1, caret + 1);
      scheduleCursor();
      return true;
    }

    function onEditorKeyDown(event) {
      if (event.isComposing || event.keyCode === 229) return;
      const tab = activeTextTab();
      if (!tab) return;
      const key = event.key;
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
      if (key === "Tab" && plain) {
        event.preventDefault();
        handleTabKey(event.shiftKey);
        return;
      }
      if (key === "Enter" && plain && !event.shiftKey) {
        if (handleEnterKey()) event.preventDefault();
        return;
      }
      if (key === "Backspace" && plain) {
        if (handleBackspacePair()) event.preventDefault();
        return;
      }
      if (key === "Escape") return; // main.js owns Escape → runtime.overlays.closeTop()
      if (plain && key.length === 1) {
        if (hasOwn(OPEN_TO_CLOSE, key)) {
          if (handleAutoPair(key)) {
            event.preventDefault();
            return;
          }
        } else if (hasOwn(CLOSING_CHARS, key)) {
          if (skipOverCloser(key)) {
            event.preventDefault();
            return;
          }
        }
      }
    }

    // ---------------------------------------------------- comment toggling
    function toggleComment() {
      const tab = activeTextTab();
      if (!tab) return false;
      const info = languageInfoOf(tab.language);
      const input = dom.input;
      const value = input.value;
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const blockStart = lineStartOffset(value, start);
      const blockEnd = lineEndOffset(value, Math.max(start, end));
      const block = value.slice(blockStart, blockEnd);
      if (info.lineComment) {
        const token = info.lineComment;
        const lines = block.split("\n");
        const nonEmpty = lines.filter((line) => line.trim() !== "");
        if (!nonEmpty.length) {
          notify("Nothing to comment.", { title: "Editor" });
          return false;
        }
        const commentedRe = new RegExp("^[ \\t]*" + escapeRegExp(token));
        const allCommented = nonEmpty.every((line) => commentedRe.test(line));
        const newLines = lines.map((line) => {
          if (line.trim() === "") return line;
          const indent = /^[ \t]*/.exec(line)[0];
          const rest = line.slice(indent.length);
          if (allCommented) {
            if (!rest.startsWith(token)) return line;
            let after = rest.slice(token.length);
            if (after.startsWith(" ")) after = after.slice(1);
            return indent + after;
          }
          return indent + token + " " + rest;
        });
        const newBlock = newLines.join("\n");
        replaceRange(blockStart, blockEnd, newBlock, blockStart, blockStart + newBlock.length);
        return true;
      }
      if (info.blockComment) {
        const open = info.blockComment[0];
        const close = info.blockComment[1];
        const trimmed = block.trim();
        if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
          const inner = trimmed.slice(open.length, trimmed.length - close.length).trim();
          replaceRange(blockStart, blockEnd, inner, blockStart, blockStart + inner.length);
        } else {
          const wrapped = open + " " + block + " " + close;
          replaceRange(blockStart, blockEnd, wrapped, blockStart, blockStart + wrapped.length);
        }
        return true;
      }
      notify("Comments are not supported in " + languageLabel(tab.language) + ".", { title: "Editor" });
      return false;
    }

    // ------------------------------------------------------ find & replace
    function overlayTop() {
      try {
        return runtime.overlays && typeof runtime.overlays.top === "function" ? runtime.overlays.top() : null;
      } catch (err) {
        return null;
      }
    }
    function pushOverlay(overlay) {
      try {
        if (runtime.overlays && typeof runtime.overlays.push === "function") runtime.overlays.push(overlay);
      } catch (err) { /* optional */ }
    }
    function popOverlay(overlay) {
      try {
        if (!runtime.overlays || typeof runtime.overlays.pop !== "function") return;
        if (runtime.overlays.top && runtime.overlays.top() !== overlay) return;
        runtime.overlays.pop();
      } catch (err) { /* optional */ }
    }

    function openFind(asReplace) {
      if (!activeTextTab()) {
        notify("Open a file to search in.", { title: "Editor" });
        return false;
      }
      if (gotoState.open) closeGotoUI(true);
      const modal = !!asReplace;
      findState.replaceMode = modal;
      dom.replaceRow.hidden = !modal;
      if (!findState.open) {
        findState.open = true;
        dom.findBar.hidden = false;
        const selection = liveSelection();
        if (selection && selection.text && selection.text.length <= 200 && !selection.text.includes("\n")) {
          dom.findInput.value = selection.text;
        }
        pushOverlay(findOverlay);
      }
      runFind(true);
      const target = modal ? dom.replaceInput : dom.findInput;
      target.focus();
      if (target.select) target.select();
      return true;
    }

    function closeFindUI(pop) {
      if (!findState.open) return;
      window.clearTimeout(findTimer);
      findTimer = 0;
      findState.open = false;
      findState.replaceMode = false;
      dom.findBar.hidden = true;
      findState.matches = [];
      findState.index = -1;
      dom.findCount.textContent = "";
      if (dom.matchesLayer) dom.matchesLayer.replaceChildren();
      if (pop !== false) popOverlay(findOverlay);
      if (activeTextTab() && dom.codeView && !dom.codeView.hidden) dom.input.focus();
    }

    function computeMatches(value, query, caseSensitive, isRegex) {
      if (!query) return { matches: [], error: false };
      const pattern = isRegex ? query : escapeRegExp(query);
      let re;
      try {
        re = new RegExp(pattern, "g" + (caseSensitive ? "" : "i"));
      } catch (err) {
        return { matches: [], error: true };
      }
      const matches = [];
      let guard = 0;
      let match = re.exec(value);
      while (match && guard < 40000) {
        guard++;
        if (match[0].length === 0) {
          re.lastIndex++;
        } else {
          matches.push({ from: match.index, to: match.index + match[0].length, groups: match.slice() });
          if (matches.length >= 5000) break;
        }
        match = re.exec(value);
      }
      return { matches, error: false };
    }

    function nearestMatchIndex(matches, offset) {
      let best = 0;
      for (let i = 0; i < matches.length; i++) {
        if (matches[i].from >= offset) return i;
        best = i;
      }
      return best;
    }

    function runFind() {
      if (!findState.open) return;
      window.clearTimeout(findTimer);
      findTimer = 0;
      const tab = activeTextTab();
      if (!tab) return;
      const query = dom.findInput.value;
      const result = computeMatches(dom.input.value, query, findState.caseSensitive, findState.regex);
      findState.matches = result.matches;
      findState.error = result.error;
      if (result.error) {
        findState.index = -1;
        dom.findCount.textContent = "BAD REGEX";
        dom.matchesLayer.replaceChildren();
        return;
      }
      if (!query) {
        findState.index = -1;
        dom.findCount.textContent = "";
        dom.matchesLayer.replaceChildren();
        return;
      }
      if (!result.matches.length) {
        findState.index = -1;
        dom.findCount.textContent = "NO RESULTS";
        dom.matchesLayer.replaceChildren();
        return;
      }
      findState.index = nearestMatchIndex(result.matches, dom.input.selectionStart);
      dom.findCount.textContent = (findState.index + 1) + "/" + result.matches.length;
      selectMatch(findState.index);
    }

    function selectMatch(index) {
      const match = findState.matches[index];
      if (!match) return;
      findState.index = index;
      dom.input.setSelectionRange(match.from, match.to);
      revealOffset(match.from);
      dom.findCount.textContent = (index + 1) + "/" + findState.matches.length;
      updateDecorations();
      scheduleCursor();
    }

    function findNext(direction) {
      if (!findState.open) {
        openFind(false);
        return false;
      }
      if (!findState.matches.length) {
        // First Enter after opening/finding selects the nearest match; do not
        // advance past it (runFind already selected it).
        runFind();
        return findState.matches.length > 0;
      }
      const count = findState.matches.length;
      const step = direction >= 0 ? 1 : -1;
      const next = findState.index < 0 ? 0 : (findState.index + step + count) % count;
      selectMatch(next);
      return true;
    }

    function replacementTextFor(match, replacement) {
      if (!findState.regex) return replacement;
      const groups = match.groups || [""];
      return String(replacement).replace(/\$(\$|&|\d{1,2})/g, (whole, token) => {
        if (token === "$") return "$";
        if (token === "&") return groups[0] == null ? "" : groups[0];
        const index = Number(token);
        return groups[index] == null ? whole : groups[index];
      });
    }

    function replaceCurrent() {
      if (!findState.open || findState.error) return false;
      if (!findState.matches.length) {
        runFind();
        if (!findState.matches.length) return false;
      }
      const match = findState.matches[findState.index < 0 ? 0 : findState.index];
      if (!match) return false;
      const replacement = replacementTextFor(match, dom.replaceInput.value);
      const caret = match.from + replacement.length;
      replaceRangeDirect(match.from, match.to, replacement, caret, caret);
      runFind();
      return true;
    }

    function replaceAllMatches() {
      if (!findState.open || findState.error) return 0;
      const matches = findState.matches;
      if (!matches.length) return 0;
      const value = dom.input.value;
      const replacement = dom.replaceInput.value;
      let result = "";
      let last = 0;
      for (const match of matches) {
        result += value.slice(last, match.from);
        result += findState.regex ? replacementTextFor(match, replacement) : replacement;
        last = match.to;
      }
      result += value.slice(last);
      const count = matches.length;
      replaceRangeDirect(0, value.length, result, 0, 0);
      runFind();
      notify("Replaced " + count + " occurrence" + (count === 1 ? "" : "s") + ".", { title: "Editor" });
      return count;
    }

    function revealOffset(offset) {
      const input = dom.input;
      const value = input.value;
      const lineStarts = lexCache && lexCache.value === value ? lexCache.lineStarts : computeLineStarts(value);
      const line = lineIndexAtOffset(lineStarts, offset);
      const lineHeight = metrics.lineHeight || 19;
      const lineTop = metrics.padTop + line * lineHeight;
      const viewTop = input.scrollTop;
      const viewHeight = input.clientHeight || 0;
      if (lineTop < viewTop) {
        input.scrollTop = Math.max(0, lineTop - lineHeight);
      } else if (lineTop + lineHeight > viewTop + viewHeight - lineHeight) {
        input.scrollTop = Math.max(0, lineTop - viewHeight + lineHeight * 2);
      }
      updateDecorations();
    }

    // ------------------------------------------------------------ goto line
    function openGotoBar() {
      if (!activeTextTab()) {
        notify("Open a file to jump in.", { title: "Editor" });
        return false;
      }
      if (findState.open) closeFindUI(true);
      if (!gotoState.open) {
        gotoState.open = true;
        dom.gotoBar.hidden = false;
        dom.gotoInput.value = String(liveCursor().line);
        pushOverlay(gotoOverlay);
      }
      dom.gotoInput.focus();
      if (dom.gotoInput.select) dom.gotoInput.select();
      return true;
    }

    function closeGotoUI(pop) {
      if (!gotoState.open) return;
      gotoState.open = false;
      dom.gotoBar.hidden = true;
      if (pop !== false) popOverlay(gotoOverlay);
      if (activeTextTab()) dom.input.focus();
    }

    function applyGotoLine(line, col) {
      if (!activeTextTab()) return false;
      const value = dom.input.value;
      const lines = value.split("\n");
      const targetLine = clamp(Math.floor(Number(line) || 1), 1, lines.length);
      const lineStart = offsetFromPos(value, targetLine, 1);
      const lineText = lines[targetLine - 1] || "";
      if (col == null) {
        dom.input.setSelectionRange(lineStart, lineStart + lineText.length);
      } else {
        const targetCol = clamp(Math.floor(Number(col) || 1), 1, lineText.length + 1);
        dom.input.setSelectionRange(lineStart + targetCol - 1, lineStart + targetCol - 1);
      }
      revealOffset(lineStart);
      dom.input.focus();
      updateCursorNow();
      return true;
    }

    function submitGoto() {
      const parsed = parseInt(dom.gotoInput.value, 10);
      if (!Number.isFinite(parsed)) {
        dom.gotoInput.focus();
        return false;
      }
      const ok = applyGotoLine(parsed, null);
      closeGotoUI(true);
      return ok;
    }

    function gotoLine(line, col) {
      if (line == null) return openGotoBar();
      const parsed = Number(line);
      if (!Number.isFinite(parsed)) return openGotoBar();
      return applyGotoLine(parsed, col == null ? null : Number(col));
    }

    function reopenClosed() {
      while (closedStack.length) {
        const entry = closedStack.pop();
        if (!entry || !entry.path) continue;
        if (tabs.some((tab) => tab.path === entry.path)) continue;
        openFile(entry.path, { focus: true }).then((ok) => {
          if (ok && entry.cursor) applyGotoLine(entry.cursor.line, entry.cursor.col);
        }).catch(() => {});
        return true;
      }
      notify("No closed editors to reopen.", { title: "Editor" });
      return false;
    }

    // ------------------------------------------------------------ commands
    function registerCommands() {
      if (!runtime.commands || typeof runtime.commands.register !== "function") {
        console.error("[CLASP IDE] editor: runtime.commands.register unavailable — commands not registered");
        return;
      }
      const register = (command) => {
        try {
          runtime.commands.register(command);
        } catch (err) {
          console.error("[CLASP IDE] editor: command registration failed (" + command.id + ")", err);
        }
      };
      register({ id: "file.save", title: "Save file", keybinding: "Ctrl+S", group: "FILE", run: () => save() });
      register({ id: "file.saveAll", title: "Save all files", keybinding: "Ctrl+Shift+S", group: "FILE", run: () => saveAll() });
      register({ id: "file.close", title: "Close editor", keybinding: "Ctrl+W", group: "FILE", run: () => close() });
      register({ id: "tab.next", title: "Next editor tab", keybinding: "Ctrl+Tab", group: "VIEW", run: () => cycleTab(1) });
      register({ id: "tab.prev", title: "Previous editor tab", keybinding: "Ctrl+Shift+Tab", group: "VIEW", run: () => cycleTab(-1) });
      register({ id: "editor.find", title: "Find in file", keybinding: "Ctrl+F", group: "EDITOR", run: () => openFind(false) });
      register({ id: "editor.replace", title: "Replace in file", keybinding: "Ctrl+H", group: "EDITOR", run: () => openFind(true) });
      register({ id: "editor.gotoLine", title: "Go to line", keybinding: "Ctrl+G", group: "EDITOR", run: () => openGotoBar() });
      register({ id: "editor.commentLine", title: "Toggle line comment", keybinding: "Ctrl+/", group: "EDITOR", run: () => toggleComment() });
      register({ id: "editor.reopenClosed", title: "Reopen closed editor", group: "EDITOR", run: () => reopenClosed() });
      register({
        id: "file.quickOpen",
        title: "Quick open file",
        keybinding: "Ctrl+P",
        group: "FILE",
        run: () => {
          const palette = runtime.mods && runtime.mods.palette;
          if (palette && typeof palette.openQuickOpen === "function") {
            palette.openQuickOpen();
            return true;
          }
          return false;
        },
      });
      register({
        id: 'file.runDiff',
        title: "View this file's changes from the newest run",
        keybinding: 'Ctrl+Shift+D',
        group: 'FILE',
        run: () => {
          const active = activeTab();
          return active && active.path ? openRunDiffForPath(active.path) : openRunDiffForPath('');
        },
      });
      register({
        id: 'file.runChanges',
        title: 'Show files changed by the newest run',
        group: 'FILE',
        run: () => openRunChangesOverview(),
      });
    }

    function cycleTab(direction) {
      if (tabs.length < 2) return false;
      const index = tabs.findIndex((tab) => tab.id === activeId);
      const next = (index + (direction >= 0 ? 1 : -1) + tabs.length) % tabs.length;
      activate(tabs[next].id, { focus: true });
      return true;
    }

    // -------------------------------------------------------------- events
    function bindEvents() {
      dom.tabsEl.addEventListener("click", onTabstripClick);
      dom.tabsEl.addEventListener("auxclick", onTabstripAuxClick);
      dom.tabsEl.addEventListener("mousedown", onTabstripMouseDown);
      dom.tabsEl.addEventListener("keydown", onTabstripKeyDown);
      dom.tabsEl.addEventListener("wheel", onTabstripWheel, { passive: false });

      dom.input.addEventListener("input", onInput);
      dom.input.addEventListener("keydown", onEditorKeyDown);
      dom.input.addEventListener("scroll", onScroll, { passive: true });
      dom.input.addEventListener("select", scheduleCursor);
      dom.input.addEventListener("click", scheduleCursor);
      dom.input.addEventListener("keyup", scheduleCursor);
      dom.input.addEventListener("compositionend", onInput);
      dom.input.addEventListener("focus", scheduleCursor);
      dom.input.addEventListener("blur", scheduleCursor);

      dom.findBar.addEventListener("click", onFindClick);
      dom.findInput.addEventListener("input", onFindInput);
      dom.findInput.addEventListener("keydown", onFindKeyDown);
      dom.replaceInput.addEventListener("keydown", onFindKeyDown);
      dom.gotoBar.addEventListener("click", onGotoClick);
      dom.gotoInput.addEventListener("keydown", onGotoKeyDown);
      dom.staleBar.addEventListener("click", onStaleClick);
      dom.runDiffBtn.addEventListener('click', () => {
        const active = activeTab();
        if (active && active.path && active.kind !== 'diff') void openRunDiffForPath(active.path);
      });
      dom.welcomeEl.addEventListener("click", onWelcomeClick);
      window.addEventListener("resize", onWindowResize);
      attachResizeObserver();

      // special views + splitter
      dom.splitter.addEventListener("pointerdown", onSplitterPointerDown);
      dom.splitter.addEventListener("keydown", onSplitterKeyDown);
      dom.splitHead.addEventListener("click", onSplitHeadClick);
      dom.reasoningEl.addEventListener("click", onSpecialViewClick);
      dom.previewEl.addEventListener("click", onSpecialViewClick);
      dom.previewEl.addEventListener("keydown", onSpecialViewKeyDown);
      dom.reasoningPre.addEventListener("scroll", onReasoningScroll, { passive: true });
    }

    /** Repaint the visible window when the editor pane resizes (terminal
     *  toggles, sidebar/agent collapse), without waiting for a scroll event. */
    function attachResizeObserver() {
      if (typeof window.ResizeObserver !== "function" || !dom.codePane) return;
      try {
        resizeObserver = new window.ResizeObserver(() => {
          if (destroyed) return;
          measureMetrics();
          if (activeTextTab()) {
            paintWindow();
            updateDecorations();
          }
        });
        resizeObserver.observe(dom.codePane);
      } catch (err) {
        resizeObserver = null;
      }
    }

    function onTabstripClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const closeBtn = target.closest("[data-ce-close]");
      const tabEl = target.closest(".ce-tab");
      if (!tabEl) return;
      const tab = tabs.find((item) => item.id === tabEl.dataset.tabId);
      if (!tab) return;
      if (closeBtn) {
        event.stopPropagation();
        closeTab(tab).catch(() => {});
        return;
      }
      activate(tab.id, { focus: true });
    }

    function onTabstripAuxClick(event) {
      if (event.button !== 1) return;
      const target = event.target;
      if (!target || !target.closest) return;
      const tabEl = target.closest(".ce-tab");
      if (!tabEl) return;
      event.preventDefault();
      const tab = tabs.find((item) => item.id === tabEl.dataset.tabId);
      if (tab) closeTab(tab).catch(() => {});
    }

    function onTabstripMouseDown(event) {
      if (event.button === 1) event.preventDefault();
    }

    function onTabstripKeyDown(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const tabEl = target.closest(".ce-tab");
      if (!tabEl) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        const tab = tabs.find((item) => item.id === tabEl.dataset.tabId);
        if (tab) activate(tab.id, { focus: true });
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        cycleTab(event.key === "ArrowRight" ? 1 : -1);
      } else if (event.key === "Delete") {
        event.preventDefault();
        const tab = tabs.find((item) => item.id === tabEl.dataset.tabId);
        if (tab) closeTab(tab).catch(() => {});
      }
    }

    function onTabstripWheel(event) {
      const delta = event.deltaY || event.deltaX || 0;
      if (!delta) return;
      if (dom.tabsEl.scrollWidth <= dom.tabsEl.clientWidth) return;
      dom.tabsEl.scrollLeft += delta;
      event.preventDefault();
    }

    function onWelcomeClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest("[data-path]");
      if (!button) return;
      const path = button.dataset.path;
      if (path) openFile(path, { focus: true }).catch(() => {});
    }

    function onStaleClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest("[data-action]");
      if (!button) return;
      if (button.dataset.action === "reload") reloadActiveFromDisk();
      else if (button.dataset.action === "keep") keepMine();
    }

    function toggleFindFlag(key, button) {
      findState[key] = !findState[key];
      if (button && button.setAttribute) button.setAttribute("aria-pressed", findState[key] ? "true" : "false");
      runFind();
    }

    function onFindClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest("[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      if (action === "case") toggleFindFlag("caseSensitive", dom.caseBtn);
      else if (action === "regex") toggleFindFlag("regex", dom.regexBtn);
      else if (action === "next") findNext(1);
      else if (action === "prev") findNext(-1);
      else if (action === "replace") replaceCurrent();
      else if (action === "replaceAll") replaceAllMatches();
      else if (action === "close") closeFindUI(true);
    }

    function onFindInput() {
      if (!findState.open) return;
      window.clearTimeout(findTimer);
      findTimer = window.setTimeout(() => runFind(), 90);
    }

    function onFindKeyDown(event) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target === dom.replaceInput && event.ctrlKey) replaceAllMatches();
        else if (event.target === dom.replaceInput) replaceCurrent();
        else findNext(event.shiftKey ? -1 : 1);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeFindUI(true);
        if (activeTextTab()) dom.input.focus();
      }
    }

    function onGotoClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest("[data-action]");
      if (!button) return;
      if (button.dataset.action === "goto") submitGoto();
      else if (button.dataset.action === "close") closeGotoUI(true);
    }

    function onGotoKeyDown(event) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        submitGoto();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeGotoUI(true);
      }
    }

    function onWindowResize() {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = 0;
        measureMetrics();
        if (activeTextTab()) {
          applyScroll();
          updateDecorations();
        }
      }, 120);
    }

    // ----------------------------------------------------- runtime events
    function subscribeRuntimeEvents() {
      if (typeof runtime.on !== "function") return;
      const listen = (event, handler) => {
        try {
          const off = runtime.on(event, handler);
          if (typeof off === "function") offRuntime.push(off);
        } catch (err) {
          console.error("[CLASP IDE] editor: failed to subscribe to " + event, err);
        }
      };
      listen("fs:changed", onFsChanged);
      listen("workspace:changed", onWorkspaceChanged);
      listen("theme:changed", onThemeChanged);
    }

    function onFsChanged(detail) {
      const changes = detail && Array.isArray(detail.changes)
        ? detail.changes
        : Array.isArray(detail) ? detail : [];
      for (const change of changes) {
        const path = typeof change === "string" ? change : change && change.path;
        if (path) pendingFsPaths.add(normalizePath(path));
      }
      if (!pendingFsPaths.size) return;
      window.clearTimeout(fsTimer);
      fsTimer = window.setTimeout(processFsChanges, 140);
    }

    function processFsChanges() {
      fsTimer = 0;
      const changed = Array.from(pendingFsPaths);
      pendingFsPaths.clear();
      if (!changed.length) return;
      const changedSet = new Set(changed);
      if (previewState.mode==="file" && specialShownNow("preview") &&
          changed.some(name=>name===previewState.path || /\.(?:css|m?js|jpe?g|png|svg|webp|woff2?)$/i.test(name))) {
        reloadPreview();
      }
      for (const tab of tabs.slice()) {
        if (!tab.path || !changedSet.has(tab.path)) continue;
        if (tab.kind === "diff") continue;
        const savedAt = recentlySaved.get(tab.path) || 0;
        if (Date.now() - savedAt < 900) continue;
        if (tab.dirty) {
          tab.stale = true;
          if (isActiveTab(tab)) updateStaleBanner(tab);
        } else {
          refreshTabFromDisk(tab).catch(() => {});
        }
      }
      if (tabs.some((tab) => tab.kind === 'diff' && tab.runDiff)) void refreshOpenRunDiffs();
    }

    function onWorkspaceChanged(detail) {
      persistTabs();
      stashActive();
      tabs = [];
      activeId = null;
      lexCache = null;
      closeSplitLayout();
      preparePreviewEmpty();
      dom.previewFollow?.clear();
      dom.previewSources?.replaceChildren();
      if (dom.previewSources) dom.previewSources.hidden=true;
      if (dom.previewUrlInput) dom.previewUrlInput.value="";
      pendingFsPaths.clear();
      hideStaleBanner();
      closeFindUI(false);
      closeGotoUI(false);
      const nextRoot = detail && typeof detail.root === "string" ? detail.root : String(runtime.root || "");
      root = nextRoot;
      if (dom.tabsEl) dom.tabsEl.replaceChildren();
      showView("welcome");
      updateStatus();
      restoreTabs().catch(() => {});
    }

    function onThemeChanged() {
      measureMetrics();
      if (activeTextTab()) updateDecorations();
    }

    // ==================================================================
    // SPECIAL VIEWS — REASONING + LIVE PREVIEW (full documents and split)
    // ==================================================================

    function isSpecialKind(kind) {
      return !!SPECIAL_KINDS[kind];
    }
    function specialViewEl(kind) {
      return kind === "reasoning" ? dom.reasoningEl : dom.previewEl;
    }
    function specialTab(kind) {
      return tabs.find((tab) => tab.kind === kind) || null;
    }
    function specialTitle(kind) {
      if (kind === "reasoning") return "REASONING";
      if (previewState.mode === "url") return "PREVIEW · " + (previewState.url || previewState.requestedUrl || "URL");
      if (previewState.mode === "file") return "PREVIEW · " + (previewState.path || "FILE");
      return "PREVIEW";
    }
    function specialShownNow(kind) {
      if (split.open) return split.kind === kind;
      const tab = activeTab();
      return !!tab && tab.kind === kind;
    }

    // --------------------------------------------------------- split layout
    function loadSplitRatio() {
      try {
        const raw = window.localStorage.getItem(SPLIT_RATIO_KEY);
        if (raw != null && raw !== "") {
          const value = Number(raw);
          if (Number.isFinite(value)) {
            const ratio = value > 1 ? value / 100 : value;
            return clamp(ratio, SPLIT_MIN, SPLIT_MAX);
          }
        }
      } catch (err) { /* private mode */ }
      return 0.5;
    }
    function persistSplitRatio() {
      try {
        window.localStorage.setItem(SPLIT_RATIO_KEY, split.ratio.toFixed(4));
      } catch (err) { /* private mode */ }
    }
    function applySplitRatio() {
      if (!dom || !dom.splitEl) return;
      const ratio = clamp(split.ratio, SPLIT_MIN, SPLIT_MAX);
      if (dom.splitLeft) {
        try {
          dom.splitLeft.style.flex = split.open ? "0 0 " + (ratio * 100).toFixed(2) + "%" : "";
        } catch (err) { /* cosmetic only */ }
      }
      if (dom.splitter) dom.splitter.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    }

    function mountView(view, host) {
      if (!view || !host) return;
      if (view.parentNode !== host) host.append(view);
    }
    function mountSpecialIn(host, kind) {
      const otherKind = kind === "reasoning" ? "preview" : "reasoning";
      const other = specialViewEl(otherKind);
      if (other) other.hidden = true;
      const view = specialViewEl(kind);
      mountView(view, host);
      if (view) view.hidden = false;
    }

    function updateSplitHead(kind) {
      if (!dom || !dom.splitHead) return;
      const current = kind || split.kind || "";
      dom.splitHead.setAttribute("data-kind", current);
      if (dom.splitTitle) {
        dom.splitTitle.textContent = current === "reasoning" ? "REASONING"
          : current === "preview" ? specialTitle("preview") : "";
      }
      const preview = current === "preview";
      if (dom.splitReload) dom.splitReload.hidden = !preview;
      if (dom.splitExternal) dom.splitExternal.hidden = !preview || !previewState.mode;
    }

    /** main.js keeps the ◫ SPLIT statusbar chip in sync from `editor:split`. */
    function emitSplitState() {
      emitBus("editor:split", {
        open: !!split.open,
        kind: split.kind,
        ratio: Number(clamp(split.ratio, SPLIT_MIN, SPLIT_MAX).toFixed(4)),
      });
    }

    function ensureLeftFileVisible() {
      const tab = activeTab();
      if (!tab || !isSpecialKind(tab.kind)) return;
      const fallback = tabs.slice().reverse().find((item) => !isSpecialKind(item.kind));
      if (fallback) {
        activate(fallback.id, { focus: false });
      } else {
        activeId = null;
        showView("welcome");
        renderTabstrip();
        updateStatus();
      }
    }

    function openSplitLayout(kind) {
      const target = isSpecialKind(kind) ? kind : "reasoning";
      split.open = true;
      split.kind = target;
      lastSpecialKind = target;
      if (dom.splitEl) dom.splitEl.classList.add("ce-split-open");
      if (dom.splitRight) dom.splitRight.hidden = false;
      if (dom.splitter) dom.splitter.hidden = false;
      mountSpecialIn(dom.splitHost, target);
      applySplitRatio();
      ensureLeftFileVisible();
      updateSplitHead(target);
      if (target === "reasoning") {
        ensureReasoningSubscription();
        syncReasoningFromApp();
        renderReasoningView(false);
      } else {
        renderPreviewView(false);
      }
      updateStatus();
      emitSplitState();
      return true;
    }

    function closeSplitLayout() {
      if (!split.open) return false;
      split.open = false;
      split.kind = null;
      if (dom.splitEl) dom.splitEl.classList.remove("ce-split-open");
      if (dom.splitRight) dom.splitRight.hidden = true;
      if (dom.splitter) dom.splitter.hidden = true;
      applySplitRatio();
      if (!specialTab("preview")) teardownPreviewFrame();
      if (activeTextTab() && dom.codeView && !dom.codeView.hidden) dom.input.focus();
      emitSplitState();
      return true;
    }

    function toggleSplit(force) {
      const want = force === undefined ? !split.open : !!force;
      if (!want) {
        if (split.open) closeSplitLayout();
        return false;
      }
      if (split.open) return true;
      openSplitLayout(lastSpecialKind || "reasoning");
      return true;
    }

    function getSplit() {
      return {
        open: !!split.open,
        kind: split.kind,
        ratio: Number(clamp(split.ratio, SPLIT_MIN, SPLIT_MAX).toFixed(4)),
      };
    }

    function closeSpecial() {
      if (split.open) {
        closeSplitLayout();
        return true;
      }
      const active = activeTab();
      if (active && isSpecialKind(active.kind)) {
        closeTab(active).catch(() => {});
        return true;
      }
      const anySpecial = tabs.find((tab) => isSpecialKind(tab.kind));
      if (anySpecial) {
        closeTab(anySpecial).catch(() => {});
        return true;
      }
      return false;
    }

    // ------------------------------------------------------- special tabs
    function ensureSpecialTab(kind) {
      let tab = specialTab(kind);
      if (!tab) {
        tab = {
          id: "view:" + kind,
          path: "",
          name: kind === "reasoning" ? "REASONING" : "PREVIEW",
          title: kind === "reasoning" ? "REASONING" : "PREVIEW",
          kind,
          language: kind,
          readonly: true,
          dirty: false,
          stale: false,
          cursor: { line: 1, col: 1 },
          sel: null,
          scroll: { top: 0, left: 0 },
          el: null,
        };
        tabs.push(tab);
      }
      return tab;
    }
    function updateSpecialTabTitle(kind) {
      const tab = specialTab(kind);
      if (!tab) return;
      if (kind === "reasoning") {
        tab.name = "REASONING";
        tab.title = "REASONING";
      } else {
        const title = specialTitle("preview");
        tab.name = title;
        tab.title = title;
      }
      renderTabstrip();
      if (split.open && split.kind === kind) updateSplitHead(kind);
      updateStatus();
    }

    // ------------------------------------------------------------ DOM build
    function buildReasoningView() {
      dom.reasoningStatus = el("span", { class: "ce-view-status" }, "IDLE");
      dom.reasoningChars = el("span", { class: "ce-view-chars" }, "");
      dom.reasoningNote = el("div", { class: "ce-view-note", hidden: true }, "");
      dom.reasoningPre = el("pre", {
        class: "ce-reasoning-text ce-reasoning-rich", tabindex: "0", "aria-label": "Provider reasoning transcript",
        "aria-live": "off",
      });
      dom.reasoningEmpty = el("div", { class: "ce-view-empty" },
        "No reasoning from this run yet — start a task, or enable reasoning in SETUP");
      dom.reasoningEl = el("div", {
        class: "ce-view ce-view-reasoning", dataset: { view: "reasoning" },
        tabindex: "0", role: "document", "aria-label": "Reasoning view",
      },
        el("div", { class: "ce-view-bar" },
          el("span", { class: "ce-view-bar-label" }, "REASONING"),
          dom.reasoningStatus,
          dom.reasoningChars,
          el("span", { class: "ce-view-actions" },
            el("button", {
              class: "ce-btn", type: "button", dataset: { action: "reasoning-refresh" },
              title: "Re-read the current reasoning transcript",
            }, "REFRESH"))),
        dom.reasoningNote,
        el("div", { class: "ce-view-body ce-view-body-reasoning" },
          dom.reasoningPre, dom.reasoningEmpty));
      dom.reasoningEl.hidden = true;
    }

    function buildPreviewView() {
      dom.previewUrlInput = el("input", {
        class: "ce-field ce-preview-url", type: "text",
        placeholder: "http://127.0.0.1:5173/", "aria-label": "Preview URL",
        spellcheck: "false", autocomplete: "off",
      });
      const followButton = el("button", { class:"ce-btn cpf-toggle", type:"button" }, "Follow");
      dom.previewSources = el("select",{class:"ce-field ce-preview-sources",hidden:true,"aria-label":"Project preview source",title:"Choose a page or a running project server"});
      dom.previewSources.addEventListener("change",()=>{
        const value=dom.previewSources.value;
        if (!value) return;
        const splitMode=split.open && split.kind==="preview";
        if (value.startsWith("file:")) openPreview({path:value.slice(5),split:splitMode});
        else if (value.startsWith("url:")) openPreview({url:value.slice(4),split:splitMode});
      });
      dom.previewStatus = el("span", { class: "ce-view-status" }, "EMPTY");
      dom.previewMode = el("span", { class: "ce-view-chars" }, "");
      dom.previewNote = el("div", { class: "ce-view-note", hidden: true }, "");
      dom.previewFrame = el("div", { class: "ce-preview-frame", hidden: true });
      dom.previewErrorTitle = el("div", { class: "ce-view-error-title" }, "");
      dom.previewErrorDetail = el("div", { class: "ce-view-error-detail" }, "");
      dom.previewError = el("div", { class: "ce-view-error", hidden: true, role: "alert" },
        dom.previewErrorTitle, dom.previewErrorDetail);
      dom.previewEmpty = el("div", { class: "ce-view-empty" },
        "No preview yet — open a localhost URL or an HTML file");
      dom.previewEl = el("div", {
        class: "ce-view ce-view-preview", dataset: { view: "preview" },
        tabindex: "0", role: "document", "aria-label": "Live preview",
      },
        el("div", { class: "ce-view-bar" },
          el("span", { class: "ce-view-bar-label" }, "LIVE PREVIEW"),
          dom.previewSources,dom.previewUrlInput,
          el("button", { class: "ce-btn", type: "button", dataset: { action: "preview-load" } }, "OPEN"),
          el("button", {
            class: "ce-btn", type: "button", dataset: { action: "preview-reload" },
            title: "Reload the preview",
          }, "RELOAD"),
          el("button", {
            class: "ce-btn", type: "button", dataset: { action: "preview-external" },
            title: "Open the preview outside the IDE",
          }, "OPEN IN WINDOW"),
          followButton,
          dom.previewStatus,
          dom.previewMode),
        dom.previewNote,
        el("div", { class: "ce-view-body ce-view-body-preview" },
          dom.previewFrame, dom.previewError, dom.previewEmpty));
      dom.previewEl.hidden = true;
      dom.previewFollow = window.ClaspPreviewFollow?.mount(dom.previewFrame.parentElement,followButton);
    }

    // ----------------------------------------------------------- reasoning
    function syncReasoningFromApp() {
      const run = window.ClaspApp && window.ClaspApp.run;
      if (!run || typeof run.getReasoning !== "function") return false;
      try {
        const snapshot = run.getReasoning();
        if (snapshot && typeof snapshot === "object") {
          applyReasoningPayload({
            text: snapshot.text,
            final: snapshot.final,
            trimmed: snapshot.trimmed,
          });
          return true;
        }
      } catch (err) {
        console.warn("[CLASP IDE] getReasoning failed:", err);
      }
      return false;
    }
    function ensureReasoningSubscription() {
      if (reasoningState.unsub) return;
      const run = window.ClaspApp && window.ClaspApp.run;
      if (!run || typeof run.onReasoning !== "function") return;
      try {
        const off = run.onReasoning((payload) => applyReasoningPayload(payload));
        if (typeof off === "function") reasoningState.unsub = off;
      } catch (err) {
        console.warn("[CLASP IDE] reasoning subscribe failed:", err);
      }
    }
    function applyReasoningPayload(payload) {
      if (!payload || typeof payload !== "object") return;
      const state = reasoningState;
      if (payload.reset === true) {
        state.text = "";
        state.final = false;
        state.trimmed = false;
      } else {
        if (typeof payload.text === "string") state.text = payload.text;
        if (payload.final === true) state.final = true;
        else if (payload.final === false) state.final = false;
        if (payload.trimmed) state.trimmed = true;
      }
      if (state.text.length > REASONING_CAP) {
        state.text = "…[earlier reasoning truncated]…\n" + state.text.slice(-REASONING_CAP);
        state.trimmed = true;
      }
      scheduleReasoningRender();
    }
    function scheduleReasoningRender() {
      if (reasoningState.raf) return;
      const raf = window.requestAnimationFrame || ((callback) => window.setTimeout(callback, 16));
      reasoningState.raf = raf(() => {
        reasoningState.raf = 0;
        if (destroyed) return;
        renderReasoningText();
      });
    }
    function renderReasoningView(force) {
      ensureReasoningSubscription();
      if (force) syncReasoningFromApp();
      renderReasoningText();
    }
    function renderReasoningText() {
      if (!dom || !dom.reasoningPre) return;
      const state = reasoningState;
      const text = state.text || "";
      const pre = dom.reasoningPre;
      if (text !== state.rendered) {
        // The IDE already has a safe markdown-to-DOM painter in widgets.js.
        // Reuse it so reasoning reads like the live preview instead of a raw
        // wall of monospace punctuation. All model text stays text nodes.
        const painter = window.UI && typeof window.UI.formatLogValue === "function"
          ? window.UI.formatLogValue
          : null;
        if (painter) pre.replaceChildren(painter(text));
        else pre.textContent = text;
        state.rendered = text;
      }
      // Chrome first: the <pre> is hidden while the transcript is empty, so its
      // scroll metrics are 0 until it becomes visible.
      updateReasoningChrome(text);
      if (state.pinned && text) pre.scrollTop = pre.scrollHeight;
    }
    function updateReasoningChrome(text) {
      const state = reasoningState;
      const hasText = !!text;
      if (dom.reasoningEmpty) dom.reasoningEmpty.hidden = hasText;
      if (dom.reasoningPre) dom.reasoningPre.hidden = !hasText;
      if (dom.reasoningStatus) {
        const status = hasText ? (state.final ? "FINAL" : "LIVE") : "IDLE";
        dom.reasoningStatus.textContent = status;
        dom.reasoningStatus.className = "ce-view-status" +
          (status === "LIVE" ? " ce-live" : status === "FINAL" ? " ce-final" : "");
      }
      if (dom.reasoningChars) {
        dom.reasoningChars.textContent = hasText ? text.length.toLocaleString() + " CHARS" : "";
      }
      if (dom.reasoningNote) {
        dom.reasoningNote.hidden = !state.trimmed;
        dom.reasoningNote.textContent = state.trimmed
          ? "TRANSCRIPT TRIMMED — showing the most recent " + REASONING_CAP.toLocaleString() + " characters"
          : "";
      }
    }
    function onReasoningScroll() {
      const pre = dom.reasoningPre;
      if (!pre) return;
      reasoningState.pinned = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 28;
    }

    // ------------------------------------------------------------- preview
    function normalizePreviewUrl(raw) {
      let text = String(raw || "").trim();
      if (!text) return { url: "", error: "", note: "", title: "" };
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "http://" + text;
      const match = /^(https?):\/\/([^/?#]+)([/?#].*)?$/i.exec(text);
      if (!match) {
        return {
          url: "",
          error: "INVALID PREVIEW URL — enter a loopback http URL such as http://127.0.0.1:5173/",
          note: "",
          title: "INVALID PREVIEW URL",
        };
      }
      const scheme = match[1].toLowerCase();
      const hostPort = match[2];
      const rest = match[3] || "/";
      if (hostPort.includes("@")) {
        return {
          url: "",
          error: "PREVIEW URL with credentials is not allowed",
          note: "",
          title: "INVALID PREVIEW URL",
        };
      }
      let host = hostPort;
      let port = "";
      const bracketed = /^(\[[^\]]+\])(?::(\d+))?$/.exec(hostPort);
      if (bracketed) {
        host = bracketed[1];
        port = bracketed[2] || "";
      } else {
        const plain = /^([^:]+)(?::(\d+))?$/.exec(hostPort);
        if (!plain) {
          return {
            url: "",
            error: "INVALID PREVIEW URL host — " + hostPort,
            note: "",
            title: "INVALID PREVIEW URL",
          };
        }
        host = plain[1];
        port = plain[2] || "";
      }
      host = host.toLowerCase();
      if (host === "localhost") host = "127.0.0.1";
      const loopback = host === "127.0.0.1" || host === "[::1]";
      if (!loopback) {
        return {
          url: "",
          error: "ONLY LOOPBACK PREVIEWS — use 127.0.0.1 or localhost (got " + host + ")",
          note: "",
          title: "ONLY LOOPBACK PREVIEWS",
        };
      }
      if (port && !(Number(port) >= 1 && Number(port) <= 65535)) {
        return {
          url: "",
          error: "INVALID PREVIEW PORT — " + port,
          note: "",
          title: "INVALID PREVIEW URL",
        };
      }
      const path = rest.startsWith("/") ? rest : "/" + rest;
      const url = scheme + "://" + host + (port ? ":" + port : "") + path;
      const note = "";
      return { url, error: "", note, title: "" };
    }

    function preparePreviewUrl(raw) {
      const requested = String(raw || "").trim();
      const normalized = normalizePreviewUrl(requested);
      const state = previewState;
      state.mode = "url";
      state.requestedUrl = requested;
      state.url = normalized.url;
      state.path = "";
      state.text = "";
      state.fileUrl = "";
      state.loading = !normalized.error;
      state.error = normalized.error;
      state.errorTitle = normalized.error ? (normalized.title || "INVALID PREVIEW URL") : "";
      state.note = normalized.note;
      state.token += 1;
      teardownPreviewFrame();
    }
    function preparePreviewEmpty() {
      const state = previewState;
      state.mode = null;
      state.requestedUrl = "";
      state.url = "";
      state.path = "";
      state.text = "";
      state.fileUrl = "";
      state.loading = false;
      state.error = "";
      state.errorTitle = "";
      state.note = "";
      state.token += 1;
      teardownPreviewFrame();
    }
    function preparePreviewFile(path) {
      const state = previewState;
      state.mode = "file";
      state.requestedUrl = "";
      state.url = "";
      state.path = normalizePath(path);
      state.text = "";
      state.fileUrl = "";
      state.loading = true;
      state.error = "";
      state.errorTitle = "";
      state.note = "";
      state.token += 1;
      teardownPreviewFrame();
      loadPreviewFile().catch(() => {});
    }
    function joinAbsolutePath(base, rel) {
      const normalizedBase = String(base || "").replace(/\\/g, "/").replace(/\/+$/, "");
      const normalizedRel = normalizePath(rel).replace(/^\/+/, "");
      return normalizedBase ? normalizedBase + "/" + normalizedRel : normalizedRel;
    }
    function toFileUri(absolutePath) {
      const posix = String(absolutePath || "").replace(/\\/g, "/");
      if (!posix) return "";
      const rooted = posix.startsWith("/") ? posix : "/" + posix;
      return "file://" + encodeURI(rooted).replace(/#/g, "%23").replace(/\?/g, "%3F");
    }
    let webviewSupport = null;
    function webviewAvailable() {
      if (webviewSupport !== null) return webviewSupport;
      try {
        const probe = document.createElement("webview");
        webviewSupport = !!(probe && typeof probe.getWebContentsId === "function");
      } catch (err) {
        webviewSupport = false;
      }
      return webviewSupport;
    }

    async function loadPreviewFile() {
      const state = previewState;
      const token = state.token;
      state.loading = true;
      state.error = "";
      state.errorTitle = "";
      state.note = "";
      try {
        // Use the same loopback server as Live so nested pages, ES modules
        // and absolute project assets work without file:// origin restrictions.
        if (runtime.rpc && /\.(?:html?|xhtml|svg)$/i.test(state.path)) {
          const result = await runtime.rpc("viewerResolveWorkspaceFile", {path:state.path});
          if (destroyed || token !== state.token || state.mode!=="file") return;
          if (result?.ok===false) throw new Error(result.error||"Could not serve this file");
          if (result?.url && /^http:\/\/127\.0\.0\.1:\d+\//.test(result.url)) {
            state.url=result.url;
            state.fileUrl=result.url;
            refreshPreviewIfShown(true);
            return;
          }
        }
        const res = await ideCall("readFile", { path: state.path });
        if (destroyed || token !== state.token || state.mode !== "file") return;
        if (res && res.tooLarge) {
          state.loading = false;
          state.error = "File is " + formatSize(res.size) + " — too large to preview";
          state.errorTitle = "PREVIEW UNAVAILABLE";
        } else if (!res || (typeof res.text !== "string")) {
          state.loading = false;
          state.error = "readFile returned no text (binary or unsupported file)";
          state.errorTitle = "PREVIEW UNAVAILABLE";
        } else {
          state.text = res.text;
          state.fileUrl = toFileUri(joinAbsolutePath(runtime.root || "", state.path));
          state.loading = false;
          state.error = "";
          state.errorTitle = "";
          state.note = "";
        }
      } catch (err) {
        if (destroyed || token !== state.token) return;
        state.loading = false;
        state.error = "Cannot read " + state.path + ": " + errorMessage(err);
        state.errorTitle = "PREVIEW UNAVAILABLE";
      }
      refreshPreviewIfShown(true);
    }

    let unwatchPreviewError = null;
    function teardownPreviewFrame() {
      if (unwatchPreviewError) { unwatchPreviewError(); unwatchPreviewError = null; }
      window.clearTimeout(previewState.timer);
      previewState.timer = 0;
      previewState.frameKind = null;
      previewState.frameMode = null;
      if (!dom || !dom.previewFrame) return;
      try {
        dom.previewFrame.replaceChildren();
      } catch (err) {
        while (dom.previewFrame.firstChild) dom.previewFrame.removeChild(dom.previewFrame.firstChild);
      }
      dom.previewFrame.hidden = true;
    }

    function refreshPreviewIfShown(forceFrame) {
      if (specialShownNow("preview")) renderPreviewView(!!forceFrame);
      else updateSpecialTabTitle("preview");
    }
    function setPreviewError(title, detail) {
      previewState.loading = false;
      previewState.errorTitle = title || "PREVIEW UNAVAILABLE";
      previewState.error = detail || "";
      refreshPreviewIfShown(false);
    }

    function ensurePreviewFrame(force) {
      const state = previewState;
      // File mode: readFile is still in flight — render the LOADING state
      // instead of mounting an empty/static frame prematurely.
      if (state.mode === "file" && !state.text && !state.fileUrl && !state.error) return;
      const ready = !!(state.frameKind && state.frameMode === state.mode && dom.previewFrame.childElementCount);
      if (!force && ready) return;
      teardownPreviewFrame();
      if (state.mode === "url") mountUrlFrame();
      else if (state.mode === "file") mountFileFrame();
    }

    function mountUrlFrame() {
      const state = previewState;
      if (!state.url) return;
      const token = state.token;
      if (!state.url.startsWith("http://127.0.0.1:") && !state.url.startsWith("http://127.0.0.1/")) {
        state.loading = false;
        state.errorTitle = "OPEN IN CLASP LIVE";
        state.error = "Use Open in window for HTTPS or IPv6. The embedded preview supports HTTP on 127.0.0.1.";
        return;
      }
      const iframe = document.createElement("iframe");
      const stale = () => destroyed || token !== state.token || iframe.parentNode !== dom.previewFrame;
      iframe.className = "ce-preview-iframe";
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.setAttribute("title", "Live preview: " + state.url);
      let settled = false;
      const fail = (detail) => {
        if (settled || stale()) return;
        settled = true;
        window.clearTimeout(state.timer);
        state.timer = 0;
        console.warn("[CLASP IDE] preview iframe refused:", detail);
        setPreviewError("BROWSER REFUSED TO LOAD", detail);
      };
      let refused = false;
      unwatchPreviewError = window.clasp?.onPreviewLoadError?.(issue => {
        if (stale() || issue?.url?.split("#")[0] !== iframe.src.split("#")[0]) return;
        refused = true;
        window.clearTimeout(state.timer);
        state.timer = 0;
        setPreviewError("LOCAL PREVIEW UNAVAILABLE", (issue.reason || "Connection failed") + " — check the server and click Reload.");
      });
      iframe.addEventListener("load", () => {
        if (stale() || refused) return;
        settled = true;
        window.clearTimeout(state.timer);
        state.timer = 0;
        state.loading = false;
        state.error = "";
        state.errorTitle = "";
        refreshPreviewIfShown(false);
      });
      iframe.addEventListener("error", () => {
        fail(state.url + " could not be loaded — is the dev server running?");
      });
      iframe.src = state.url;
      dom.previewFrame.append(iframe);
      dom.previewFrame.hidden = false;
      state.frameKind = "url";
      state.frameMode = state.mode;
      state.timer = window.setTimeout(() => {
        if (settled) return;
        fail(state.url + " did not load within 8s — is the dev server running? " +
          "The app CSP allows http://127.0.0.1:* frames only.");
      }, 8000);
    }

    function mountFileFrame() {
      const state = previewState;
      if (state.url && state.url===state.fileUrl) { mountUrlFrame(); return; }
      if (state.text && state.fileUrl && webviewAvailable()) {
        try {
          const webview = document.createElement("webview");
          webview.className = "ce-preview-webview";
          webview.setAttribute("title", "File preview: " + (state.path || ""));
          let settled = false;
          const token = state.token;
          const stale = () => destroyed || token !== state.token || webview.parentNode !== dom.previewFrame;
          const fallback = (reason) => {
            if (settled || stale()) return;
            settled = true;
            window.clearTimeout(state.timer);
            state.timer = 0;
            console.warn("[CLASP IDE] webview preview fell back to static srcdoc:", reason);
            mountStaticPreview(reason);
          };
          webview.addEventListener("dom-ready", () => {
            if (stale()) return;
            settled = true;
            window.clearTimeout(state.timer);
            state.timer = 0;
            state.loading = false;
            state.error = "";
            state.errorTitle = "";
            state.note = "";
            refreshPreviewIfShown(false);
          });
          webview.addEventListener("did-fail-load", (event) => {
            const code = event && event.errorCode;
            if (code === -3) return; // aborted navigations are not failures
            fallback("did-fail-load " + String(code) + " " + String((event && event.errorDescription) || ""));
          });
          dom.previewFrame.append(webview);
          dom.previewFrame.hidden = false;
          state.frameKind = "webview";
          state.frameMode = "file";
          state.timer = window.setTimeout(() => fallback("webview did not attach within 4s"), 4000);
          webview.src = state.fileUrl;
          return;
        } catch (err) {
          console.warn("[CLASP IDE] webview preview unavailable:", err);
        }
      }
      mountStaticPreview(webviewAvailable() ? "webview could not be created" : "webview unavailable");
    }

    function mountStaticPreview(reason) {
      const state = previewState;
      teardownPreviewFrame();
      if (!state.text) {
        setPreviewError("PREVIEW UNAVAILABLE", "No readable HTML/SVG text for " + (state.path || "this file") +
          (reason ? " (" + reason + ")" : ""));
        return;
      }
      state.frameKind = "static";
      state.frameMode = "file";
      state.loading = false;
      state.error = "";
      state.errorTitle = "";
      state.note = "STATIC PREVIEW — relative assets may not load; use a localhost URL for a live app" +
        (reason ? " (" + reason + ")" : "");
      const iframe = document.createElement("iframe");
      iframe.className = "ce-preview-iframe ce-preview-iframe-static";
      iframe.setAttribute("sandbox", "allow-scripts allow-forms");
      iframe.setAttribute("title", "Static preview: " + (state.path || ""));
      iframe.srcdoc = state.text;
      dom.previewFrame.append(iframe);
      dom.previewFrame.hidden = false;
      refreshPreviewIfShown(false);
    }

    function renderPreviewView(forceFrame) {
      if (!dom || !dom.previewEl) return;
      const state = previewState;
      if (dom.previewUrlInput && document.activeElement !== dom.previewUrlInput) {
        dom.previewUrlInput.value = state.mode === "url" ? (state.url || state.requestedUrl || "") : "";
      }
      if (dom.previewMode) {
        dom.previewMode.textContent = state.mode === "url" ? "URL" : state.mode === "file" ? "FILE" : "";
      }
      if (dom.previewSources && !dom.previewSources.hidden) {
        const val=state.mode==="file"?"file:"+state.path:"url:"+state.url;
        dom.previewSources.value=Array.from(dom.previewSources.options).some(o=>o.value===val)?val:"";
      }
      if (forceFrame) teardownPreviewFrame();
      if (state.mode && !state.error) ensurePreviewFrame(forceFrame);
      const frameReady = !!(dom.previewFrame && dom.previewFrame.childElementCount);
      if (dom.previewFrame) dom.previewFrame.hidden = !(state.mode && !state.error && frameReady);
      const showEmpty = !state.mode || (state.loading && !frameReady);
      if (dom.previewEmpty) {
        dom.previewEmpty.hidden = !showEmpty;
        dom.previewEmpty.textContent = state.mode
          ? "LOADING PREVIEW…"
          : "No preview yet — open a localhost URL or an HTML file";
      }
      if (dom.previewError) {
        dom.previewError.hidden = !state.error;
        if (dom.previewErrorTitle) dom.previewErrorTitle.textContent = state.errorTitle || "PREVIEW UNAVAILABLE";
        if (dom.previewErrorDetail) dom.previewErrorDetail.textContent = state.error || "";
      }
      if (dom.previewNote) {
        dom.previewNote.hidden = !state.note;
        dom.previewNote.textContent = state.note || "";
      }
      if (dom.previewStatus) {
        const status = state.error ? "ERROR"
          : state.loading ? "LOADING"
            : state.frameKind === "static" ? "STATIC"
              : state.mode ? "LIVE" : "EMPTY";
        dom.previewStatus.textContent = status;
        dom.previewStatus.className = "ce-view-status" +
          (status === "LIVE" ? " ce-live" : status === "ERROR" ? " ce-error" : "");
      }
      updateSplitHead(split.kind || "");
    }

    function reloadPreview() {
      const state = previewState;
      if (state.mode === "url") {
        if (!state.url) return false;
        state.loading = true;
        state.error = "";
        state.errorTitle = "";
        state.token += 1;
        renderPreviewView(true);
        return true;
      }
      if (state.mode === "file") {
        state.loading = true;
        state.error = "";
        state.errorTitle = "";
        state.token += 1;
        state.fileUrl=""; state.url=""; state.text="";
        teardownPreviewFrame();
        renderPreviewView(false);
        loadPreviewFile().catch(() => {});
        return true;
      }
      return false;
    }

    function loadPreviewFromInput() {
      const value = dom.previewUrlInput ? String(dom.previewUrlInput.value || "").trim() : "";
      if (!value) return false;
      const inSplit = split.open && split.kind === "preview";
      openPreview({ url: value, split: inSplit });
      return true;
    }

    function openPreviewExternal() {
      const state = previewState;
      const target = state.mode === "url" ? state.url : state.mode === "file" ? (state.fileUrl || "") : "";
      if (!target) return false;
      // Use the same managed Live window as chat, including inspection and actions.
      if (window.clasp?.rpc) {
        const token = state.token;
        const request = state.mode === "file"
          ? window.clasp.rpc("viewerOpenWorkspaceFile",{path:state.path})
          : window.clasp.rpc("viewerNavigate",{url:target});
        void Promise.resolve(request).then(res => {
          if (destroyed || state.token !== token) return;
          if (!res?.ok || res.result?.ok === false) throw new Error(res?.error || res?.result?.error || "No preview window");
          state.note = "OPENED IN CLASP LIVE";
          refreshPreviewIfShown(false);
        }).catch(err => {
          if (destroyed || state.token !== token) return;
          state.note = "Window unavailable — " + errorMessage(err);
          refreshPreviewIfShown(false);
        });
        return true;
      }
      if (typeof window.open === "function") {
        try {
          const opened = window.open(target, "_blank");
          if (opened) {
            state.note = "OPENED IN A SEPARATE WINDOW";
            refreshPreviewIfShown(false);
            return true;
          }
        } catch (err) {
          console.warn("[CLASP IDE] opening the preview window failed:", err);
        }
      }
      setPreviewError(
        "CANNOT OPEN PREVIEW",
        "This environment blocked a preview window for " + target +
        ". Copy the URL into a browser, or embed it with the LIVE PREVIEW bar.",
      );
      return false;
    }

    // ------------------------------------------------- special-view actions
    function openReasoning(options) {
      const opts = options || {};
      lastSpecialKind = "reasoning";
      ensureReasoningSubscription();
      syncReasoningFromApp();
      ensureSpecialTab("reasoning");
      updateSpecialTabTitle("reasoning");
      renderReasoningView(false);
      if (opts.split) {
        if (!split.open || split.kind !== "reasoning") openSplitLayout("reasoning");
        else renderReasoningView(false);
        return;
      }
      if (split.open) closeSplitLayout();
      const tab = ensureSpecialTab("reasoning");
      if (activeId === tab.id) {
        showView("reasoning");
        focusActive();
      } else {
        activate(tab.id, { focus: true });
      }
    }

    function followTerminalUrl(rawUrl) {
      const normalized = normalizePreviewUrl(String(rawUrl || ''));
      if (!normalized || !normalized.url) return false;
      if (previewState.mode === 'url' && previewState.url === normalized.url) return false;
      preparePreviewUrl(normalized.url);
      previewState.note = 'AUTO-FOLLOWED FROM THE TERMINAL — ' + normalized.url;
      ensureSpecialTab('preview');
      updateSpecialTabTitle('preview');
      refreshPreviewIfShown(true);
      return true;
    }

    let discovery=0;
    function openProjectPreview(options={}) {
      const currentPath=getActive()?.path || "";
      const active=/\.(?:html?|xhtml|svg)$/i.test(currentPath) ? currentPath : "";
      const resume=!!(previewState.mode && !previewState.error && specialTab("preview") &&
        (!active || active===previewState.path));
      const splitMode=!!options.split;
      if (active && !resume) openPreview({path:active,split:splitMode});
      else openPreview({split:splitMode,resume});
      if (!runtime.rpc) return;
      const epoch=++discovery, currentRoot=runtime.root, token=previewState.token;
      const alive=()=>!destroyed && epoch===discovery && currentRoot===runtime.root;
      const untouched=()=>alive() && token===previewState.token && specialShownNow("preview") &&
        !dom.previewUrlInput.value && document.activeElement!==dom.previewUrlInput;
      if (!active && !resume) {
        dom.previewUrlInput.value="";
        dom.previewEmpty.textContent="Looking for a running app or workspace page…";
      }
      const query=(method)=>Promise.resolve().then(()=>runtime.rpc(method,{}));
      void Promise.allSettled([query("viewerLocalApp"),query("viewerListPresentable")]).then(([local,listing])=>{
        if (!alive()) return;
        const pages=(Array.isArray(listing.value?.files)?listing.value.files:[])
          .map(f=>String(f?.path||"").replace(/\\/g,"/")).filter(f=>/\.(?:html?|xhtml|svg)$/i.test(f));
        if (active && !pages.includes(active)) pages.unshift(active);
        const url=normalizePreviewUrl(local.value?.url||"").url;
        const menu=dom.previewSources;
        const option=(value,text)=>{const o=document.createElement("option");o.value=value;o.textContent=text;menu.append(o);};
        menu.replaceChildren();
        option("","Project pages");
        if (url) option("url:"+url,"App · "+url);
        for (const page of pages) option("file:"+page,page);
        menu.hidden=!url && !pages.length;
        const current=previewState.mode==="file"?"file:"+previewState.path:"url:"+previewState.url;
        menu.value=Array.from(menu.options).some(o=>o.value===current)?current:"";
        if (resume || active || !untouched()) return;
        const page=pages.find(p=>/^index\.html?$/i.test(p)) || pages.find(p=>/(?:^|\/)index\.html?$/i.test(p))
          || (pages.length===1 ? pages[0] : "");
        if (url || page) openPreview(url?{url,split:splitMode}:{path:page,split:splitMode});
        else dom.previewEmpty.textContent=pages.length?"Choose a project page above or enter a local address.":
          "No running app or HTML page found. Open an HTML file or start the project server, then press Preview again.";
      }).catch(e=>{if(untouched()) setPreviewError("PROJECT PREVIEW",errorMessage(e));});
    }

    function openPreview(options) {
      const opts = options || {};
      lastSpecialKind = "preview";
      const hasUrl = typeof opts.url === "string" && opts.url.trim() !== "";
      const hasPath = typeof opts.path === "string" && opts.path.trim() !== "";
      if (hasUrl) preparePreviewUrl(opts.url);
      else if (hasPath) preparePreviewFile(opts.path);
      else if (!opts.resume) preparePreviewEmpty();
      ensureSpecialTab("preview");
      updateSpecialTabTitle("preview");
      if (opts.split) {
        if (!split.open || split.kind !== "preview") openSplitLayout("preview");
        else {
          updateSplitHead("preview");
          renderPreviewView(false);
        }
        return;
      }
      if (split.open) closeSplitLayout();
      const tab = ensureSpecialTab("preview");
      if (activeId === tab.id) {
        showView("preview");
        renderPreviewView(false);
        focusActive();
      } else {
        activate(tab.id, { focus: true });
      }
    }

    // ------------------------------------------------------ splitter events
    function onSplitterPointerDown(event) {
      if (!split.open || !dom.splitEl) return;
      if (typeof event.button === "number" && event.button !== 0) return;
      try { event.preventDefault(); } catch (err) { /* ignore */ }
      splitterDrag = { rect: dom.splitEl.getBoundingClientRect() };
      window.addEventListener("pointermove", onSplitterPointerMove);
      window.addEventListener("pointerup", onSplitterPointerUp);
      window.addEventListener("pointercancel", onSplitterPointerUp);
      if (dom.splitter.setPointerCapture && event.pointerId != null) {
        try { dom.splitter.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
      }
    }
    function onSplitterPointerMove(event) {
      if (!splitterDrag || !splitterDrag.rect || !splitterDrag.rect.width) return;
      const ratio = (event.clientX - splitterDrag.rect.left) / splitterDrag.rect.width;
      split.ratio = clamp(ratio, SPLIT_MIN, SPLIT_MAX);
      applySplitRatio();
    }
    function onSplitterPointerUp() {
      window.removeEventListener("pointermove", onSplitterPointerMove);
      window.removeEventListener("pointerup", onSplitterPointerUp);
      window.removeEventListener("pointercancel", onSplitterPointerUp);
      if (!splitterDrag) return;
      splitterDrag = null;
      persistSplitRatio();
    }
    function onSplitterKeyDown(event) {
      if (!split.open) return;
      const key = event.key;
      if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
      event.preventDefault();
      const step = event.shiftKey ? 0.1 : 0.02;
      let ratio = split.ratio;
      if (key === "ArrowLeft") ratio -= step;
      else if (key === "ArrowRight") ratio += step;
      else if (key === "Home") ratio = SPLIT_MIN;
      else ratio = SPLIT_MAX;
      split.ratio = clamp(ratio, SPLIT_MIN, SPLIT_MAX);
      applySplitRatio();
      persistSplitRatio();
    }

    function onSplitHeadClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest("[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      if (action === "split-close") closeSpecial();
      else if (action === "split-reload") reloadPreview();
      else if (action === "split-external") openPreviewExternal();
    }

    function onSpecialViewClick(event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest("[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      if (action === "reasoning-refresh") {
        openReasoning({ split: split.open && split.kind === "reasoning" });
      } else if (action === "preview-load") {
        loadPreviewFromInput();
      } else if (action === "preview-reload") {
        reloadPreview();
      } else if (action === "preview-external") {
        openPreviewExternal();
      }
    }

    function onSpecialViewKeyDown(event) {
      if (event.target !== dom.previewUrlInput) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        loadPreviewFromInput();
      }
    }

    // ------------------------------------------------------- public API bits
    function getActive() {
      const tab = activeTab();
      if (!tab) return null;
      if (tab.kind !== "text") {
        return {
          path: tab.path,
          language: tab.language,
          dirty: false,
          cursor: { line: 1, col: 1 },
          selection: null,
          readonly: true,
          stale: !!tab.stale,
        };
      }
      return {
        path: tab.path,
        language: tab.language,
        dirty: !!tab.dirty,
        cursor: liveCursor(),
        selection: liveSelection(),
        readonly: false,
        stale: !!tab.stale,
      };
    }

    function getOpenPaths() {
      const paths = [];
      for (const tab of tabs) {
        if (tab.path && !paths.includes(tab.path)) paths.push(tab.path);
      }
      return paths;
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      dom?.previewFollow?.destroy();
      persistTabs();
      stashActive();
      if (split.open) closeSplitLayout();
      if (splitterDrag) {
        window.removeEventListener("pointermove", onSplitterPointerMove);
        window.removeEventListener("pointerup", onSplitterPointerUp);
        window.removeEventListener("pointercancel", onSplitterPointerUp);
        splitterDrag = null;
      }
      if (reasoningState.unsub) {
        try { reasoningState.unsub(); } catch (err) { /* ignore */ }
        reasoningState.unsub = null;
      }
      if (reasoningState.raf) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(reasoningState.raf);
        reasoningState.raf = 0;
      }
      teardownPreviewFrame();
      for (const off of offRuntime) {
        try {
          if (typeof off === "function") off();
        } catch (err) { /* ignore */ }
      }
      offRuntime.length = 0;
      window.clearTimeout(highlightTimer);
      if (highlightRaf) window.cancelAnimationFrame(highlightRaf);
      window.clearTimeout(cursorTimer);
      if (scrollRaf) window.cancelAnimationFrame(scrollRaf);
      window.clearTimeout(resizeTimer);
      window.clearTimeout(findTimer);
      window.clearTimeout(fsTimer);
      window.removeEventListener("resize", onWindowResize);
      if (resizeObserver) {
        try { resizeObserver.disconnect(); } catch (err) { /* ignore */ }
        resizeObserver = null;
      }
      try {
        if (dom.rootEl && dom.rootEl.remove) dom.rootEl.remove();
      } catch (err) { /* ignore */ }
      try {
        if (tabstripHost) tabstripHost.replaceChildren();
      } catch (err) { /* ignore */ }
      tabs = [];
      activeId = null;
      lexCache = null;
    }

    // ------------------------------------------------------------ bootstrap
    buildDom();
    bindEvents();
    subscribeRuntimeEvents();
    registerCommands();
    updateStatus();
    renderTabstrip();
    showView("welcome");
    restoreTabs().catch(() => {});

    const api = {
      open: (path, options) => openFile(path, options),
      openDiff: (options) => openDiffTab(options || {}),
      save: (path) => save(path),
      saveAll: () => saveAll(),
      hasUnsavedChanges: () => tabs.some(tab => tab.dirty),
      close: (path) => close(path),
      closeAll: () => closeAll(),
      focus: () => focusActive(),
      getActive: () => getActive(),
      getOpenPaths: () => getOpenPaths(),
      gotoLine: (line, col) => gotoLine(line, col),
      find: () => openFind(false),
      replace: () => openFind(true),
      refreshFromDisk: (path) => refreshFromDisk(path),
      openReasoning: (options) => openReasoning(options || {}),
      openPreview: (options) => openPreview(options || {}),
      openProjectPreview,
      openRunDiff: (options) => openRunDiffForPath((options && options.path) || ''),
      showRunChanges: () => openRunChangesOverview(),
      followTerminalUrl: (url) => followTerminalUrl(url),
      toggleSplit: (force) => toggleSplit(force),
      getSplit: () => getSplit(),
      closeSpecial: () => closeSpecial(),
      destroy: () => destroy(),
    };
    return api;
  }
})();

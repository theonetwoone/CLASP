/* CLASP IDE — command palette / quick-open overlay (window.ClaspIDE.modules.palette).

   Implements contract §5.6. One self-contained overlay appended inside #ideRoot
   (so it is clipped and stacked with the IDE shell):
     · files mode     — Ctrl+P, ideRpc("searchFiles") debounced 80ms, fuzzy
                        subsequence highlight, localStorage MRU ranked first on
                        an empty query;
     · commands mode  — Ctrl+Shift+P (or a leading ">"), runtime.commands.list()
                        filtered by title/id, grouped by cmd.group, keybinding
                        hint on the right;
     · goto-line mode — a leading ":"; Enter calls mods.editor.gotoLine(n).

   Renderer rules: classic script, IIFE, "use strict", no require/import/Node,
   no global keydown listeners (this input owns its own navigation keys;
   main.js owns the single global dispatcher + Escape/overlay routing). */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  const SEARCH_DEBOUNCE_MS = 80; // §5.6: debounced ~80ms
  const FILE_LIMIT = 100;
  const MRU_CAP = 12;
  const RECENT_GROUP = "RECENT";
  const GROUP_ORDER = ["FILE", "EDITOR", "VIEW", "GIT", "CLASP", "IDE", "TERMINAL"];

  const errText = (error) => {
    const message =
      error && error.message ? String(error.message) : String(error == null ? "unknown error" : error);
    return message.replace(/\s+/g, " ").trim() || "unknown error";
  };

  const clip = (text, max) => {
    const value = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    return value.length <= max ? value : value.slice(0, Math.max(1, max - 1)) + "…";
  };

  const normalizePath = (value) =>
    String(value == null ? "" : value)
      .replace(/\\/g, "/")
      .replace(/^\.\//, "");

  const basename = (path) => {
    const value = String(path == null ? "" : path);
    const index = value.lastIndexOf("/");
    return index >= 0 ? value.slice(index + 1) : value;
  };

  const dirname = (path) => {
    const value = String(path == null ? "" : path);
    const index = value.lastIndexOf("/");
    return index > 0 ? value.slice(0, index) : "";
  };

  /** runtime.on() passes the payload directly; tolerate a CustomEvent too. */
  function payloadOf(argument) {
    if (!argument || typeof argument !== "object") return argument;
    if (typeof CustomEvent === "function" && argument instanceof CustomEvent) return argument.detail;
    if (typeof argument.preventDefault === "function" && typeof argument.type === "string") {
      return argument.detail;
    }
    return argument;
  }

  /** Subsequence match → { positions, score } or null. Empty query matches all. */
  function fuzzy(query, text) {
    const needle = String(query == null ? "" : query).toLowerCase();
    const haystack = String(text == null ? "" : text);
    if (!needle.trim()) return { positions: [], score: 0 };
    const lower = haystack.toLowerCase();
    const positions = [];
    let from = 0;
    for (let i = 0; i < needle.length; i += 1) {
      const char = needle[i];
      if (char === " ") continue; // spaces in the query are separators, not glyphs
      const found = lower.indexOf(char, from);
      if (found < 0) return null;
      positions.push(found);
      from = found + 1;
    }
    let score = 0;
    for (let i = 1; i < positions.length; i += 1) {
      if (positions[i] === positions[i - 1] + 1) score += 2;
    }
    if (positions.length && positions[0] === 0) score += 3;
    score -= positions[0] * 0.05;
    return { positions: positions, score: score };
  }

  let liveApi = null;

  IDE.modules.palette = {
    /** Called once by main.js with the shared runtime. Returns the §5.6 API. */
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

      let rootEl = null;
      let overlayEl = null;
      let backdropEl = null;
      let panelEl = null;
      let inputEl = null;
      let listEl = null;
      let modeEl = null;
      let hintEl = null;
      let countEl = null;

      let built = false;
      let destroyed = false;
      let paletteOpen = false;
      let pushed = false;
      let self = null;
      let missingNotified = false;

      let baseMode = "files";
      let mode = "files";
      let items = [];
      let selected = 0;
      let errorMessage = "";

      let fileCache = { query: null, files: [], total: 0, truncated: false };
      let searchTimer = null;
      let searchTicket = 0;
      let unsubscribes = [];

      // --- notifications ---------------------------------------------------
      function notifyInfo(message) {
        if (!notify) return;
        try {
          notify(message, { title: "Palette" });
        } catch {
          /* ignore */
        }
      }

      function notifyError(message) {
        if (!notify) {
          console.warn("[clasp-ide] palette:", message);
          return;
        }
        try {
          notify(message, { title: "Palette", tone: "error" });
        } catch {
          /* ignore */
        }
      }

      /** Missing dependency: inline where the overlay is visible, toast otherwise. */
      function reportMissing(message) {
        if (paletteOpen) {
          showInlineError(message);
          return;
        }
        notifyError(message);
      }

      function showInlineError(message) {
        errorMessage = String(message || "Something went wrong.");
        renderCurrent();
      }

      // --- recent files MRU (localStorage) ---------------------------------
      function mruKey() {
        return "clasp.ide.recent:" + String(rt.root || "");
      }

      function readMru() {
        try {
          const raw = window.localStorage.getItem(mruKey());
          if (!raw) return [];
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return [];
          const seen = new Set();
          const out = [];
          for (const entry of parsed) {
            if (typeof entry !== "string") continue;
            const path = normalizePath(entry);
            if (!path || seen.has(path)) continue;
            seen.add(path);
            out.push(path);
            if (out.length >= MRU_CAP) break;
          }
          return out;
        } catch {
          return []; // private mode / corrupt value
        }
      }

      function rememberRecent(path) {
        const value = normalizePath(path);
        if (!value) return;
        try {
          const list = readMru().filter((entry) => entry !== value);
          list.unshift(value);
          window.localStorage.setItem(mruKey(), JSON.stringify(list.slice(0, MRU_CAP)));
        } catch {
          /* private mode */
        }
      }

      function onEditorActivity(event) {
        const data = payloadOf(event);
        if (!data || typeof data.path !== "string" || !data.path) return;
        rememberRecent(data.path);
      }

      // --- DOM --------------------------------------------------------------
      function ensureBuilt() {
        if (built) return true;
        if (destroyed || !el) return false;
        if (!build()) {
          if (!missingNotified) {
            missingNotified = true;
            notifyError("IDE palette host (#ideRoot) is missing — the IDE shell did not finish loading.");
          }
          return false;
        }
        return true;
      }

      function build() {
        rootEl = doc.getElementById("ideRoot");
        if (!rootEl) return false;

        overlayEl = el("div", { class: "cp-root", hidden: true });
        backdropEl = el("div", { class: "cp-backdrop", "aria-hidden": "true" });

        inputEl = el("input", {
          class: "cp-input",
          type: "text",
          role: "combobox",
          autocomplete: "off",
          spellcheck: "false",
          "aria-expanded": "true",
          "aria-controls": "cp-list",
          "aria-autocomplete": "list",
          "aria-label": "Quick open",
          placeholder: "Search files by name",
        });
        listEl = el("div", {
          class: "cp-list",
          id: "cp-list",
          role: "listbox",
          "aria-label": "Palette results",
        });
        modeEl = el("span", { class: "cp-mode" }, "FILES");
        hintEl = el("span", { class: "cp-hint" }, "↑↓ NAVIGATE · ENTER OPEN · ESC CLOSE");
        countEl = el("span", { class: "cp-count" }, "");

        panelEl = el(
          "div",
          {
            class: "cp-panel",
            role: "dialog",
            "aria-modal": "true",
            "aria-label": "Command palette",
          },
          el("div", { class: "cp-head" },
            el("span", { class: "cp-glyph", "aria-hidden": "true" }, "❯"),
            inputEl),
          listEl,
          el("div", { class: "cp-foot" }, modeEl, hintEl, countEl),
        );

        overlayEl.append(backdropEl, panelEl);
        backdropEl.addEventListener("mousedown", (event) => {
          event.preventDefault();
          close();
        });
        overlayEl.addEventListener("mousedown", (event) => {
          if (event.target === overlayEl) {
            event.preventDefault();
            close();
          }
        });
        inputEl.addEventListener("input", onInput);
        inputEl.addEventListener("keydown", onKeydown);

        rootEl.append(overlayEl);
        built = true;
        self = { id: "palette", close: close };
        return true;
      }

      function updateChrome() {
        if (!built) return;
        modeEl.textContent = mode === "commands" ? "COMMANDS" : mode === "goto" ? "GO TO LINE" : "FILES";
        hintEl.textContent =
          mode === "files"
            ? "↑↓ NAVIGATE · ENTER OPEN · ESC CLOSE"
            : "↑↓ NAVIGATE · ENTER RUN · ESC CLOSE";
        inputEl.setAttribute(
          "placeholder",
          mode === "commands"
            ? "Search commands — type > for files"
            : mode === "goto"
              ? "Line number — e.g. 42"
              : "Search files by name — type > for commands, : for line",
        );
        inputEl.setAttribute("aria-label", mode === "commands" ? "Search commands" : mode === "goto" ? "Go to line" : "Quick open file");
      }

      // --- mode/query derivation -------------------------------------------
      function deriveMode() {
        const raw = inputEl ? inputEl.value : "";
        if (raw.startsWith(">")) return "commands";
        if (raw.startsWith(":")) return "goto";
        return baseMode === "commands" ? "commands" : "files";
      }

      function currentQuery() {
        const raw = inputEl ? inputEl.value : "";
        if (raw.startsWith(">") || raw.startsWith(":")) return raw.slice(1).replace(/^\s+/, "");
        return raw;
      }

      function onInput() {
        if (!paletteOpen || !built) return;
        errorMessage = "";
        mode = deriveMode();
        updateChrome();
        if (mode === "commands") {
          cancelPendingSearch();
          renderCommands(currentQuery());
        } else if (mode === "goto") {
          cancelPendingSearch();
          renderGoto();
        } else {
          renderFiles();
          scheduleSearch(currentQuery());
        }
      }

      // --- file search ------------------------------------------------------
      function cancelPendingSearch() {
        if (searchTimer != null) {
          window.clearTimeout(searchTimer);
          searchTimer = null;
        }
      }

      function scheduleSearch(query) {
        cancelPendingSearch();
        searchTimer = window.setTimeout(() => {
          searchTimer = null;
          void runSearch(query);
        }, SEARCH_DEBOUNCE_MS);
      }

      async function runSearch(query) {
        const ticket = ++searchTicket;
        let result = null;
        try {
          if (typeof rt.ideRpc !== "function") throw new Error("IDE bridge unavailable");
          result = await rt.ideRpc("searchFiles", { query: query, limit: FILE_LIMIT });
        } catch (error) {
          if (ticket !== searchTicket || !paletteOpen || destroyed || mode !== "files") return;
          fileCache = { query: query, files: [], total: 0, truncated: false };
          errorMessage = "File search failed: " + errText(error);
          renderFiles();
          return;
        }
        if (ticket !== searchTicket || !paletteOpen || destroyed || !built || mode !== "files") return;
        const files = Array.isArray(result && result.files) ? result.files : [];
        fileCache = {
          query: query,
          files: files,
          total: Number(result && result.total) || files.length,
          truncated: !!(result && result.truncated),
        };
        renderFiles();
      }

      // --- row builders ------------------------------------------------------
      function highlighted(text, positions, className) {
        const span = el("span", { class: className || "" });
        const value = String(text == null ? "" : text);
        const marks = new Set(
          (positions || []).filter((position) => Number.isInteger(position) && position >= 0 && position < value.length),
        );
        if (!marks.size) {
          span.textContent = value;
          return span;
        }
        let buffer = "";
        const flush = () => {
          if (!buffer) return;
          span.append(doc.createTextNode(buffer));
          buffer = "";
        };
        for (let i = 0; i < value.length; i += 1) {
          if (marks.has(i)) {
            flush();
            span.append(el("mark", { class: "cp-hl" }, value[i]));
          } else {
            buffer += value[i];
          }
        }
        flush();
        return span;
      }

      function fileRow(path, options) {
        const normalized = normalizePath(path);
        const name = (options && options.name && String(options.name)) || basename(normalized);
        const query = (options && options.query) || "";
        const match = fuzzy(query, name) || fuzzy(query, normalized);
        return {
          kind: "file",
          key: "file:" + normalized,
          path: normalized,
          label: name,
          detail: dirname(normalized) || ".",
          positions: match ? match.positions : [],
          recent: !!(options && options.recent),
        };
      }

      function buildRow(row) {
        const node = el("div", {
          class: "cp-item cp-item-" + row.kind,
          role: "option",
          "aria-selected": "false",
        });
        if (row.kind === "file") {
          node.append(el("span", { class: "cp-ico", "aria-hidden": "true" }, row.recent ? "↺" : "▤"));
          node.append(highlighted(row.label, row.positions, "cp-name"));
          node.append(el("span", { class: "cp-path", title: row.path }, row.detail || "."));
          if (row.recent) node.append(el("span", { class: "cp-tag" }, "RECENT"));
        } else if (row.kind === "command") {
          node.append(el("span", { class: "cp-ico", "aria-hidden": "true" }, "›"));
          node.append(highlighted(row.label, row.positions, "cp-name"));
          if (row.detail) node.append(el("span", { class: "cp-id", title: row.detail }, row.detail));
          if (row.keybinding) node.append(el("span", { class: "cp-key" }, row.keybinding));
        } else {
          node.append(el("span", { class: "cp-ico", "aria-hidden": "true" }, ":"));
          node.append(el("span", { class: "cp-name" }, row.label));
        }
        node.addEventListener("mousedown", (event) => {
          // Keep keyboard focus in the input while clicking a row.
          event.preventDefault();
        });
        node.addEventListener("click", () => {
          const index = items.indexOf(row);
          if (index < 0) return;
          selected = index;
          selectIndex(index, { scroll: false });
          activate();
        });
        return node;
      }

      // --- rendering --------------------------------------------------------
      function selectIndex(index, options) {
        if (!built) return;
        if (!items.length) {
          selected = 0;
          inputEl.removeAttribute("aria-activedescendant");
          return;
        }
        const next = Math.max(0, Math.min(items.length - 1, index));
        selected = next;
        for (let i = 0; i < items.length; i += 1) {
          const row = items[i];
          if (!row || !row.node) continue;
          const on = i === selected;
          row.node.classList.toggle("selected", on);
          row.node.setAttribute("aria-selected", on ? "true" : "false");
        }
        const active = items[selected];
        if (active && active.node) {
          if (active.node.id) inputEl.setAttribute("aria-activedescendant", active.node.id);
          if (!options || options.scroll !== false) active.node.scrollIntoView({ block: "nearest" });
        }
      }

      function renderSections(sections, emptyText, options) {
        if (!built) return;
        const previous = items.length && items[selected] ? items[selected].key : "";
        listEl.replaceChildren();
        items = [];
        for (const section of sections || []) {
          const rows = section && Array.isArray(section.rows) ? section.rows : [];
          if (!rows.length) continue;
          if (section.label) {
            listEl.append(
              el("div", { class: "cp-group", role: "presentation" },
                el("span", { class: "cp-group-lbl" }, section.label),
                el("span", { class: "cp-group-n", "aria-hidden": "true" }, String(rows.length))),
            );
          }
          for (const row of rows) {
            row.node = buildRow(row);
            row.node.id = "cp-opt-" + items.length;
            listEl.append(row.node);
            items.push(row);
          }
        }
        if (!items.length) {
          listEl.append(el("div", { class: "cp-empty" }, emptyText || "no results"));
        }
        if (errorMessage) {
          listEl.prepend(el("div", { class: "cp-error", role: "alert" }, errorMessage));
        }
        countEl.textContent = items.length
          ? String(items.length) + " RESULT" + (items.length === 1 ? "" : "S")
          : "0 RESULTS";
        if (options && options.note) countEl.textContent += " · " + options.note;
        let nextIndex = 0;
        if (previous) {
          const found = items.findIndex((row) => row.key === previous);
          if (found >= 0) nextIndex = found;
        }
        selectIndex(nextIndex, { scroll: false });
      }

      function renderFiles() {
        if (!built) return;
        const query = currentQuery();
        const showRecents = !query;
        const recentRows = showRecents
          ? readMru().map((path) => fileRow(path, { query: "", recent: true }))
          : [];
        const seen = new Set(recentRows.map((row) => row.path));
        const fileRows = [];
        if (fileCache.query === query) {
          for (const file of fileCache.files) {
            const path = normalizePath(file && file.path != null ? file.path : file);
            if (!path || seen.has(path)) continue;
            seen.add(path);
            fileRows.push(fileRow(path, { name: file && file.name, query: query, recent: false }));
          }
        }
        const pending = fileCache.query !== query;
        const sections = [];
        if (recentRows.length) sections.push({ label: RECENT_GROUP, rows: recentRows });
        sections.push({ label: "FILES", rows: fileRows });
        let emptyText;
        if (pending) emptyText = "searching…";
        else if (query) emptyText = 'no files match "' + clip(query, 44) + '"';
        else emptyText = "no files";
        renderSections(sections, emptyText, {
          note: fileCache.truncated && fileCache.query === query ? "TRUNCATED AT " + FILE_LIMIT : "",
        });
      }

      function renderCommands(query) {
        const commands = readCommands();
        const byGroup = new Map();
        for (const command of commands) {
          if (!command || typeof command.id !== "string" || !command.id) continue;
          const title = String(command.title || command.id);
          const match = query ? fuzzy(query, title) || fuzzy(query, command.id) : { positions: [], score: 0 };
          if (!match) continue;
          const group = String(command.group || "OTHER").toUpperCase();
          if (!byGroup.has(group)) byGroup.set(group, []);
          byGroup.get(group).push({
            kind: "command",
            key: "cmd:" + command.id,
            id: command.id,
            label: title,
            detail: command.id,
            keybinding: typeof command.keybinding === "string" ? command.keybinding : "",
            positions: match.positions || [],
          });
        }
        for (const rows of byGroup.values()) {
          rows.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
        }
        const known = GROUP_ORDER.filter((group) => byGroup.has(group));
        const extra = [...byGroup.keys()].filter((group) => GROUP_ORDER.indexOf(group) < 0).sort();
        const sections = known.concat(extra).map((group) => ({ label: group, rows: byGroup.get(group) }));
        renderSections(
          sections,
          query ? 'no commands match "' + clip(query, 44) + '"' : "no commands registered",
        );
      }

      function readCommands() {
        try {
          const list =
            rt.commands && typeof rt.commands.list === "function" ? rt.commands.list() : [];
          return Array.isArray(list) ? list : [];
        } catch (error) {
          console.warn("[clasp-ide] palette: reading the command registry failed:", error);
          return [];
        }
      }

      function renderGoto() {
        const raw = currentQuery().trim();
        const line = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : NaN;
        const rows = [];
        if (Number.isFinite(line) && line >= 1) {
          rows.push({ kind: "goto", key: "goto:" + line, label: "GO TO LINE " + line, line: line });
        }
        const editor = rt.mods && rt.mods.editor;
        if (!editor || typeof editor.gotoLine !== "function") {
          errorMessage = "EDITOR UNAVAILABLE — goto-line needs the editor module. Reload IDE mode.";
        }
        renderSections([{ label: "EDITOR", rows: rows }], "type a line number — e.g. :42");
      }

      function renderCurrent() {
        if (!built) return;
        mode = deriveMode();
        updateChrome();
        if (mode === "commands") renderCommands(currentQuery());
        else if (mode === "goto") renderGoto();
        else renderFiles();
      }

      // --- activation -------------------------------------------------------
      function activate() {
        const row = items[selected];
        if (!row) return;
        if (row.kind === "file") void openFile(row.path);
        else if (row.kind === "command") void runCommand(row.id);
        else if (row.kind === "goto") runGoto(row.line);
      }

      async function openFile(path) {
        if (destroyed) return;
        const editor = rt.mods && rt.mods.editor;
        const openFn =
          typeof rt.openFile === "function"
            ? rt.openFile.bind(rt)
            : editor && typeof editor.open === "function"
              ? editor.open.bind(editor)
              : null;
        if (!openFn) {
          reportMissing("EDITOR UNAVAILABLE — the editor module did not load, so files cannot open.");
          return;
        }
        close();
        rememberRecent(path);
        try {
          await openFn(path);
        } catch (error) {
          notifyError("Opening " + path + " failed: " + errText(error));
        }
      }

      async function runCommand(id) {
        if (destroyed) return;
        const commands = rt.commands;
        if (!commands || typeof commands.run !== "function") {
          reportMissing("Command registry is unavailable — commands cannot run.");
          return;
        }
        close();
        try {
          const ran = await commands.run(id);
          if (ran === false) notifyInfo("Command is not available: " + id);
        } catch (error) {
          notifyError("Command failed: " + errText(error));
        }
      }

      function runGoto(line) {
        const editor = rt.mods && rt.mods.editor;
        if (!editor || typeof editor.gotoLine !== "function") {
          errorMessage = "EDITOR UNAVAILABLE — goto-line needs the editor module. Reload IDE mode.";
          renderGoto();
          return;
        }
        close();
        try {
          const result = editor.gotoLine(line);
          if (result && typeof result.catch === "function") {
            result.catch((error) => notifyError("Goto line failed: " + errText(error)));
          }
        } catch (error) {
          notifyError("Goto line failed: " + errText(error));
        }
      }

      function moveSelection(delta) {
        if (!items.length) return;
        selectIndex(selected + delta, { scroll: true });
      }

      function onKeydown(event) {
        if (!paletteOpen || !built) return;
        const key = event.key;
        if (key === "ArrowDown") {
          event.preventDefault();
          moveSelection(1);
        } else if (key === "ArrowUp") {
          event.preventDefault();
          moveSelection(-1);
        } else if (key === "PageDown") {
          event.preventDefault();
          moveSelection(8);
        } else if (key === "PageUp") {
          event.preventDefault();
          moveSelection(-8);
        } else if (key === "Home" && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          selectIndex(0, { scroll: true });
        } else if (key === "End" && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          selectIndex(items.length - 1, { scroll: true });
        } else if (key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          activate();
        } else if (key === "Escape") {
          // Local only; main.js owns the global Escape routing (§3).
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (key === "Tab") {
          event.preventDefault();
        }
      }

      // --- open / close -----------------------------------------------------
      function openPalette(nextMode) {
        if (destroyed) return;
        if (!ensureBuilt()) return;
        const target = nextMode === "commands" ? "commands" : "files";
        const wasOpen = paletteOpen;
        baseMode = target;
        paletteOpen = true;
        errorMessage = "";
        cancelPendingSearch();
        searchTicket += 1;
        overlayEl.hidden = false;
        if (!pushed) {
          pushed = true;
          try {
            if (rt.overlays && typeof rt.overlays.push === "function") rt.overlays.push(self);
          } catch (error) {
            console.warn("[clasp-ide] palette: overlays.push failed:", error);
          }
        }
        inputEl.value = target === "commands" ? ">" : "";
        mode = deriveMode();
        updateChrome();
        if (!wasOpen) {
          try {
            if (typeof rt.emit === "function") rt.emit("palette:opened", { mode: target });
          } catch {
            /* ignore */
          }
        }
        if (mode === "commands") renderCommands("");
        else {
          renderFiles();
          scheduleSearch("");
        }
        window.setTimeout(() => {
          if (!paletteOpen || !built) return;
          try {
            inputEl.focus();
            if (target === "commands") inputEl.setSelectionRange(1, 1);
            else inputEl.select();
          } catch {
            /* ignore */
          }
        }, 0);
      }

      function open(modeName) {
        openPalette(modeName === "commands" ? "commands" : "files");
      }

      function openQuickOpen() {
        openPalette("files");
      }

      function openCommands() {
        openPalette("commands");
      }

      function close() {
        if (!built) return;
        const wasOpen = paletteOpen;
        paletteOpen = false;
        cancelPendingSearch();
        searchTicket += 1;
        if (overlayEl) overlayEl.hidden = true;
        if (pushed) {
          pushed = false;
          try {
            const overlays = rt.overlays;
            // main.js closeTopOverlay() calls overlay.close() first and only then
            // removes the entry, so pop only when we are still the top entry.
            if (
              overlays &&
              typeof overlays.top === "function" &&
              typeof overlays.pop === "function" &&
              overlays.top() === self
            ) {
              overlays.pop();
            }
          } catch (error) {
            console.warn("[clasp-ide] palette: overlays.pop failed:", error);
          }
        }
        if (wasOpen) {
          try {
            if (typeof rt.emit === "function") rt.emit("palette:closed", {});
          } catch {
            /* ignore */
          }
        }
      }

      // --- registered commands (§5.6) --------------------------------------
      function showView(view) {
        if (typeof rt.toggleView === "function") {
          try {
            rt.toggleView(view);
            return;
          } catch (error) {
            reportMissing("View switching failed: " + errText(error));
            return;
          }
        }
        const button = doc.querySelector('#ideRail [data-ide-view="' + view + '"]');
        if (button) {
          button.click();
          return;
        }
        reportMissing("View switching is unavailable — the IDE shell did not finish loading.");
      }

      function toggleAgent() {
        const agent = rt.mods && rt.mods.agent;
        if (!agent || typeof agent.toggle !== "function") {
          reportMissing("CLASP AGENT UNAVAILABLE — the agent module did not load, so the pane cannot toggle.");
          return;
        }
        try {
          const result = agent.toggle();
          if (result && typeof result.catch === "function") {
            result.catch((error) => notifyError("Toggling the agent pane failed: " + errText(error)));
          }
        } catch (error) {
          notifyError("Toggling the agent pane failed: " + errText(error));
        }
      }

      function toggleTheme() {
        const button = doc.getElementById("ideThemeToggle");
        if (button && typeof button.click === "function") {
          button.click();
          return;
        }
        // Fallback for harnesses without main.js wiring: flip the documented
        // body[data-ide-theme] attribute + persisted key (§1/§6).
        const body = doc.body;
        const current = body && body.dataset ? body.dataset.ideTheme : "ink";
        const next = current === "paper" ? "ink" : "paper";
        try {
          if (body && body.dataset) body.dataset.ideTheme = next;
        } catch {
          /* ignore */
        }
        try {
          window.localStorage.setItem("clasp.ide.theme", next);
        } catch {
          /* private mode */
        }
      }

      async function openFolder() {
        const app = window.ClaspApp;
        if (!app || !app.project || typeof app.project.change !== "function") {
          reportMissing("PROJECT SWITCHING UNAVAILABLE — window.ClaspApp.project is not wired yet.");
          return;
        }
        close();
        try {
          await app.project.change();
        } catch (error) {
          notifyError("Opening a project folder failed: " + errText(error));
        }
      }

      function registerCommands() {
        const commands = rt.commands;
        if (!commands || typeof commands.register !== "function") return;
        const register = (command) => {
          try {
            commands.register(command);
          } catch (error) {
            console.warn("[clasp-ide] palette command registration failed:", command.id, error);
          }
        };
        register({
          id: "palette.commands",
          title: "Show all commands",
          keybinding: "Ctrl+Shift+P",
          group: "IDE",
          run: () => openCommands(),
        });
        register({
          id: "file.quickOpen",
          title: "Quick open file",
          keybinding: "Ctrl+P",
          group: "FILE",
          run: () => openQuickOpen(),
        });
        register({
          id: "pane.explorer",
          title: "Show explorer",
          group: "VIEW",
          run: () => showView("explorer"),
        });
        register({
          id: "agent.toggle",
          title: "Toggle CLASP agent pane",
          group: "CLASP",
          run: () => toggleAgent(),
        });
        register({
          id: "theme.toggle",
          title: "Toggle IDE theme (ink / paper)",
          group: "IDE",
          run: () => toggleTheme(),
        });
        register({
          id: "file.openFolder",
          title: "Open project folder…",
          group: "FILE",
          run: () => openFolder(),
        });
      }

      function subscribe() {
        if (typeof rt.on !== "function") return;
        const handlers = [
          ["editor:active", onEditorActivity],
          ["editor:saved", onEditorActivity],
          ["ide:disabled", () => close()],
        ];
        for (const entry of handlers) {
          try {
            const off = rt.on(entry[0], entry[1]);
            if (typeof off === "function") unsubscribes.push(off);
          } catch (error) {
            console.warn("[clasp-ide] palette subscription failed:", entry[0], error);
          }
        }
      }

      function destroy() {
        if (destroyed) return;
        destroyed = true;
        close();
        for (const off of unsubscribes) {
          try {
            if (typeof off === "function") off();
          } catch {
            /* ignore */
          }
        }
        unsubscribes = [];
        if (overlayEl && overlayEl.parentNode) overlayEl.remove();
        overlayEl = null;
        built = false;
        if (liveApi === api) liveApi = null;
      }

      subscribe();
      registerCommands();

      const api = {
        open,
        openQuickOpen,
        openCommands,
        close,
        destroy,
        // Introspection helpers (main.js test hook / other modules).
        isOpen: () => !!paletteOpen,
      };
      liveApi = api;
      return api;
    },
  };
})();

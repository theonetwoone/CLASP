/* CLASP IDE mode — Search sidebar view.
 *
 * Plain classic script (no imports, no require, no Node APIs) loaded before
 * ide/main.js. Registers IDE.modules.search per docs/IDE-MODE-CONTRACT.md §2
 * and implements the §5.3 contract:
 *   - pane inside #ideSearchPane: query, Aa / .* / W toggles, include+exclude
 *     globs (collapsible), SEARCH button (Enter also runs)
 *   - ideRpc("search", {...maxResults: 500}) results grouped by file with the
 *     matched range highlighted; click -> runtime.openFile(path, {line, col})
 *   - summary line "N results in M files · rg|js · Xms" + truncation notice
 *   - re-run when the pane becomes active while a query is set
 *   - debounced (600ms) re-run on fs:changed only while the pane is visible
 *
 * Every path is a workspace-relative POSIX string.
 */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  const MAX_RESULTS = 500;
  const MAX_PREVIEW = 240;
  const FS_DEBOUNCE_MS = 600;

  function messageOf(error) {
    return String((error && error.message) || error || "unknown error");
  }

  function detailOf(event) {
    if (event && typeof event === "object" && "detail" in event) return event.detail;
    return event;
  }

  function plural(count, singular, pluralForm) {
    return count + " " + (count === 1 ? singular : (pluralForm || singular + "s"));
  }

  IDE.modules.search = {
    init(runtime) {
      const ui = (runtime && runtime.ui) || window.UI || {};
      const el = ui.el;
      const host = document.getElementById("ideSearchPane");

      if (!host || typeof el !== "function") {
        if (window.console && console.warn) {
          console.warn("[ide] search: missing #ideSearchPane host or window.UI.el");
        }
        return { focus() {}, setQuery() {}, run() {}, activate() {}, deactivate() {}, destroy() {} };
      }

      const state = {
        runtime,
        host,
        ui,
        active: false,
        busy: false,
        ticket: 0,
        fsTimer: 0,
        runTimer: 0,
        lastQuery: "",
        lastResult: null,
        collapsed: new Set(),
        queryEl: null,
        searchBtn: null,
        caseBtn: null,
        regexBtn: null,
        wordBtn: null,
        globsBtn: null,
        globsEl: null,
        includeEl: null,
        excludeEl: null,
        summaryEl: null,
        resultsEl: null,
        unsubs: [],
      };

      /* --------------------------- helpers ---------------------------- */
      function ideRpc(method, params) {
        if (!state.runtime || typeof state.runtime.ideRpc !== "function") {
          return Promise.reject(new Error("IDE bridge unavailable — relaunch the app"));
        }
        return state.runtime.ideRpc(method, params || {});
      }

      function notify(message, opts) {
        try {
          if (state.ui && typeof state.ui.notify === "function") {
            state.ui.notify(String(message), opts || { title: "Search" });
          }
        } catch {
          /* notifications are decorative-only here */
        }
      }

      function paneVisible() {
        return !!(state.host && !state.host.hidden);
      }

      function openMatch(path, match) {
        const line = Number(match && match.line) || 1;
        const col = Number(match && match.col) || 1;
        try {
          if (state.runtime && typeof state.runtime.openFile === "function") {
            state.runtime.openFile(path, { line, col });
            return;
          }
          const editor = state.runtime && state.runtime.mods && state.runtime.mods.editor;
          if (editor && typeof editor.open === "function") {
            void editor.open(path, { line, col });
            return;
          }
          notify("Editor unavailable", { tone: "error" });
        } catch (error) {
          notify(messageOf(error), { tone: "error" });
        }
      }

      /* ----------------------------- DOM ------------------------------ */
      state.queryEl = el("input", {
        class: "sr-input sr-query",
        type: "search",
        placeholder: "SEARCH \u2026",
        "aria-label": "Search query",
        spellcheck: "false",
        autocomplete: "off",
      });
      state.searchBtn = el("button", {
        class: "sr-btn sr-run",
        type: "button",
        title: "Run search (Enter)",
      }, "SEARCH");
      state.searchBtn.addEventListener("click", () => {
        void run();
      });
      state.queryEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void run();
        } else if (event.key === "Escape" && state.queryEl.value) {
          event.preventDefault();
          event.stopPropagation();
          state.queryEl.value = "";
          state.lastQuery = "";
          state.lastResult = null;
          renderIdle();
        }
      });

      function makeToggle(label, kind, title) {
        const button = el("button", {
          class: "sr-toggle sr-toggle-" + kind,
          type: "button",
          title,
          "aria-label": title,
          "aria-pressed": "false",
          dataset: { kind },
        }, label);
        button.addEventListener("click", () => {
          const pressed = button.getAttribute("aria-pressed") === "true";
          button.setAttribute("aria-pressed", pressed ? "false" : "true");
          button.classList.toggle("is-on", !pressed);
          if (state.queryEl.value.trim() && paneVisible()) void run();
        });
        return button;
      }
      state.caseBtn = makeToggle("Aa", "case", "Match case");
      state.regexBtn = makeToggle(".*", "regex", "Use regular expression");
      state.wordBtn = makeToggle("W", "word", "Match whole word");

      state.globsBtn = el("button", {
        class: "sr-btn sr-globs-btn",
        type: "button",
        title: "Toggle include / exclude globs",
        "aria-expanded": "false",
      }, "GLOBS");
      state.globsBtn.addEventListener("click", () => {
        const open = state.globsBtn.getAttribute("aria-expanded") === "true";
        state.globsBtn.setAttribute("aria-expanded", open ? "false" : "true");
        state.globsBtn.classList.toggle("is-on", !open);
        state.globsEl.hidden = open;
        if (!open) state.includeEl.focus();
      });

      state.includeEl = el("input", {
        class: "sr-input sr-glob",
        type: "text",
        placeholder: "src/**/*.ts, *.md",
        "aria-label": "Include globs",
        spellcheck: "false",
        autocomplete: "off",
      });
      state.excludeEl = el("input", {
        class: "sr-input sr-glob",
        type: "text",
        placeholder: "dist/**, *.min.js",
        "aria-label": "Exclude globs",
        spellcheck: "false",
        autocomplete: "off",
      });
      for (const input of [state.includeEl, state.excludeEl]) {
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void run();
          }
        });
      }

      state.globsEl = el("div", { class: "sr-globs", hidden: true },
        el("label", { class: "sr-field" },
          el("span", { class: "sr-lbl" }, "INCLUDE"),
          state.includeEl),
        el("label", { class: "sr-field" },
          el("span", { class: "sr-lbl" }, "EXCLUDE"),
          state.excludeEl));

      state.summaryEl = el("div", { class: "sr-summary", role: "status", "aria-live": "polite" });
      state.resultsEl = el("div", {
        class: "sr-results",
        role: "region",
        "aria-label": "Search results",
        tabindex: "0",
      });

      const shell = el("div", { class: "sr-shell" },
        el("div", { class: "sr-head" },
          el("span", { class: "sr-title-lbl" }, "SEARCH"),
          state.globsBtn),
        el("div", { class: "sr-query-row" }, state.queryEl, state.searchBtn),
        el("div", { class: "sr-toggles" },
          state.caseBtn, state.regexBtn, state.wordBtn,
          el("span", { class: "sr-toggle-hint", "aria-hidden": "true" }, "CASE REGEX WORD")),
        state.globsEl,
        state.summaryEl,
        state.resultsEl);
      host.replaceChildren(shell);

      /* -------------------------- rendering --------------------------- */
      function setSummary(text, truncated) {
        state.summaryEl.replaceChildren();
        state.summaryEl.append(el("span", { class: "sr-summary-text" }, String(text || "")));
        if (truncated) {
          state.summaryEl.append(el("span", { class: "sr-trunc" }, "TRUNCATED AT " + MAX_RESULTS));
        }
      }

      function showNote(kicker, message, actionLabel, action) {
        const kids = [
          el("span", { class: "sr-note-k" }, kicker),
          el("p", { class: "sr-note-msg" }, message),
        ];
        if (actionLabel && typeof action === "function") {
          const button = el("button", { class: "sr-btn sr-retry", type: "button" }, actionLabel);
          button.addEventListener("click", action);
          kids.push(button);
        }
        state.resultsEl.replaceChildren(el("div", { class: "sr-note" }, ...kids));
      }

      function renderIdle() {
        state.summaryEl.replaceChildren();
        showNote(
          "SEARCH THE WORKSPACE",
          "Type a query and press Enter. Aa = match case, .* = regular expression, W = whole word." +
          " Add include / exclude globs to narrow the walk.",
        );
      }

      function renderBusy() {
        setSummary("SEARCHING \u2026", false);
      }

      function renderError(error) {
        setSummary("SEARCH FAILED", false);
        showNote("SEARCH ERROR", messageOf(error), "RETRY", () => {
          void run();
        });
      }

      /** Build one highlighted code preview line with a clipped window. */
      function codePreview(lineText, start, end) {
        const text = String(lineText == null ? "" : lineText);
        const length = text.length;
        let hitStart = Number.isFinite(start) ? Math.floor(start) : 0;
        let hitEnd = Number.isFinite(end) ? Math.floor(end) : hitStart + Math.max(1, state.lastQuery.length);
        hitStart = Math.max(0, Math.min(hitStart, length));
        hitEnd = Math.max(hitStart, Math.min(hitEnd, length));

        let viewStart = 0;
        let viewEnd = length;
        if (length > MAX_PREVIEW) {
          viewStart = Math.max(0, hitStart - 60);
          viewEnd = Math.min(length, viewStart + MAX_PREVIEW);
          if (viewEnd - viewStart < MAX_PREVIEW) viewStart = Math.max(0, viewEnd - MAX_PREVIEW);
        }
        const before = text.slice(viewStart, hitStart);
        const hit = text.slice(hitStart, hitEnd) || (length ? "" : " ");
        const after = text.slice(hitEnd, viewEnd);
        return el("span", { class: "sr-code" },
          viewStart > 0 ? "\u2026" : null,
          before,
          hit ? el("mark", { class: "sr-hit" }, hit) : el("mark", { class: "sr-hit sr-hit-empty" }, "\u00a0"),
          after,
          viewEnd < length ? "\u2026" : null);
      }

      function fileGroup(path, matches) {
        const collapsed = state.collapsed.has(path);
        const head = el("button", {
          class: "sr-file-head",
          type: "button",
          "aria-expanded": collapsed ? "false" : "true",
          title: path,
        },
          el("span", { class: "sr-file-chev", "aria-hidden": "true" }, collapsed ? "\u25b8" : "\u25be"),
          el("span", { class: "sr-file-path" }, path),
          el("span", { class: "sr-file-count" }, String(matches.length)));
        const body = el("div", { class: "sr-file-body", role: "group", "aria-label": path });
        if (collapsed) body.hidden = true;

        for (const match of matches) {
          const start = Number.isFinite(match && match.start) ? match.start : (Number(match && match.col) > 0 ? Number(match.col) - 1 : 0);
          const end = Number.isFinite(match && match.end) ? match.end : start + Math.max(1, state.lastQuery.length);
          const row = el("button", {
            class: "sr-match",
            type: "button",
            title: path + ":" + (Number(match && match.line) || 1) + ":" + (Number(match && match.col) || 1),
          },
            el("span", { class: "sr-line" }, String(Number(match && match.line) || 1)),
            codePreview(match && match.lineText, start, end));
          row.addEventListener("click", () => openMatch(path, match));
          body.append(row);
        }

        head.addEventListener("click", () => {
          const nowCollapsed = !state.collapsed.has(path);
          if (nowCollapsed) state.collapsed.add(path);
          else state.collapsed.delete(path);
          renderResults();
        });

        return el("div", { class: "sr-file" }, head, body);
      }

      function normaliseResult(raw) {
        const results = Array.isArray(raw && raw.results) ? raw.results : [];
        const groups = [];
        let counted = 0;
        for (const file of results) {
          if (!file || typeof file !== "object") continue;
          const path = String(file.path || "");
          if (!path) continue;
          const matches = Array.isArray(file.matches) ? file.matches.filter(Boolean) : [];
          if (!matches.length) continue;
          groups.push({ path, matches });
          counted += matches.length;
        }
        const totalMatches = Number.isFinite(raw && raw.totalMatches) ? Number(raw.totalMatches) : counted;
        const files = Number.isFinite(raw && raw.files) ? Number(raw.files) : groups.length;
        const engine = String((raw && raw.engine) || "js");
        const elapsedMs = Number(raw && raw.elapsedMs) || 0;
        return {
          groups,
          totalMatches,
          files,
          engine,
          elapsedMs,
          truncated: !!(raw && raw.truncated),
          query: state.lastQuery,
        };
      }

      function renderResults() {
        const result = state.lastResult;
        if (!result) {
          renderIdle();
          return;
        }
        const scrollTop = state.resultsEl.scrollTop;
        const summary = plural(result.totalMatches, "result") + " in " +
          plural(result.files, "file") + " \u00b7 " + result.engine + " \u00b7 " +
          result.elapsedMs + "ms";
        setSummary(summary, result.truncated);
        if (!result.groups.length) {
          showNote(
            "NO MATCHES",
            result.totalMatches
              ? "The engine reported matches but returned no preview rows."
              : "No match for \u201c" + result.query + "\u201d in the workspace.",
          );
          state.resultsEl.scrollTop = scrollTop;
          return;
        }
        const nodes = result.groups.map((group) => fileGroup(group.path, group.matches));
        state.resultsEl.replaceChildren(...nodes);
        state.resultsEl.scrollTop = scrollTop;
      }

      /* ----------------------------- run ------------------------------ */
      function toggled(button) {
        return button.getAttribute("aria-pressed") === "true";
      }

      async function run() {
        const query = String(state.queryEl.value || "").trim();
        state.lastQuery = query;
        if (!query) {
          state.lastResult = null;
          renderIdle();
          return null;
        }
        const ticket = ++state.ticket;
        state.busy = true;
        state.searchBtn.disabled = true;
        state.searchBtn.textContent = "RUNNING";
        renderBusy();
        try {
          const raw = await ideRpc("search", {
            query,
            regex: toggled(state.regexBtn),
            caseSensitive: toggled(state.caseBtn),
            wholeWord: toggled(state.wordBtn),
            include: String(state.includeEl.value || "").trim(),
            exclude: String(state.excludeEl.value || "").trim(),
            maxResults: MAX_RESULTS,
          });
          if (ticket !== state.ticket) return null;
          state.lastResult = normaliseResult(raw);
          renderResults();
          return state.lastResult;
        } catch (error) {
          if (ticket !== state.ticket) return null;
          state.lastResult = null;
          renderError(error);
          return null;
        } finally {
          if (ticket === state.ticket) {
            state.busy = false;
            state.searchBtn.disabled = false;
            state.searchBtn.textContent = "SEARCH";
          }
        }
      }

      /* ------------------------ event reactions ----------------------- */
      function scheduleRerun(delay) {
        if (state.runTimer) window.clearTimeout(state.runTimer);
        state.runTimer = window.setTimeout(() => {
          state.runTimer = 0;
          if (!state.queryEl.value.trim()) return;
          void run();
        }, delay == null ? 60 : delay);
      }

      function onFsChanged() {
        if (!state.active || !paneVisible()) return;
        if (!state.queryEl.value.trim()) return;
        if (state.fsTimer) window.clearTimeout(state.fsTimer);
        state.fsTimer = window.setTimeout(() => {
          state.fsTimer = 0;
          if (!state.active || !paneVisible()) return;
          if (!state.queryEl.value.trim()) return;
          void run();
        }, FS_DEBOUNCE_MS);
      }

      function activate() {
        state.active = true;
        if (state.queryEl.value.trim()) scheduleRerun(30);
      }

      function deactivate() {
        state.active = false;
        if (state.runTimer) window.clearTimeout(state.runTimer);
        if (state.fsTimer) window.clearTimeout(state.fsTimer);
        state.runTimer = 0;
        state.fsTimer = 0;
      }

      /* ---------------------------- public API ------------------------ */
      const api = {
        focus() {
          try {
            state.queryEl.focus();
            state.queryEl.select();
          } catch {
            /* ignore */
          }
        },
        setQuery(query) {
          state.queryEl.value = String(query == null ? "" : query);
          state.lastQuery = String(query == null ? "" : query).trim();
          if (state.lastQuery && paneVisible()) void run();
        },
        run() {
          return run();
        },
        activate,
        deactivate,
        destroy() {
          deactivate();
          for (const unsubscribe of state.unsubs) {
            try {
              if (typeof unsubscribe === "function") unsubscribe();
            } catch {
              /* ignore */
            }
          }
          state.unsubs = [];
          if (state.host) state.host.replaceChildren();
        },
      };

      renderIdle();

      if (state.runtime && typeof state.runtime.on === "function") {
        try {
          state.unsubs.push(state.runtime.on("fs:changed", onFsChanged));
        } catch {
          /* bus optional in harnesses */
        }
      }

      function register(command) {
        try {
          if (state.runtime && state.runtime.commands && typeof state.runtime.commands.register === "function") {
            state.runtime.commands.register(command);
          }
        } catch {
          /* command registry optional */
        }
      }

      function openSearchView() {
        try {
          if (state.runtime && typeof state.runtime.toggleView === "function") {
            state.runtime.toggleView("search");
          }
        } catch (error) {
          notify(messageOf(error), { tone: "error" });
        }
        window.setTimeout(() => api.focus(), 0);
      }

      register({
        id: "pane.search",
        title: "Search: Find in Files",
        group: "SEARCH",
        run: () => openSearchView(),
      });
      register({
        id: "search.focus",
        title: "Search: Focus Query",
        group: "SEARCH",
        run: () => {
          if (!paneVisible()) {
            openSearchView();
            return;
          }
          api.focus();
        },
      });

      /* When the module is initialised while the pane is already the active
         view, main.js may not call activate() again. */
      if (!state.host.hidden) activate();

      return api;
    },
  };
})();

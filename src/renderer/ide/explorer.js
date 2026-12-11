/* CLASP IDE mode — Explorer sidebar view.
 *
 * Plain classic script (no imports, no require, no Node APIs) loaded before
 * ide/main.js. Registers IDE.modules.explorer per docs/IDE-MODE-CONTRACT.md §2
 * and implements the §5.2 contract:
 *   - lazy tree from ideRpc("listDir") inside #ideExplorerPane
 *   - expanded-dir persistence per workspace root in localStorage
 *   - header actions (new file / new folder / refresh / collapse) + filter
 *   - row open via runtime.openFile, Enter / F2 / Delete keys
 *   - right-click context menu (new, rename, delete, reveal, copy path,
 *     open in terminal, ask CLASP) + ARIA tree semantics + ext-group icons
 *   - debounced refresh of expanded dirs on fs:changed
 *
 * Every path handled here is a workspace-relative POSIX string ("" = root).
 */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  /* ------------------------------------------------------------------ */
  /* Extension groups -> text glyph + CSS class (brutalist ASCII icons). */
  /* ------------------------------------------------------------------ */
  const EXT_GROUPS = {
    code: ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "c", "h", "hpp",
      "cpp", "cc", "cs", "java", "kt", "kts", "swift", "dart", "rb", "php", "lua"],
    web: ["html", "htm", "xhtml", "css", "scss", "sass", "less", "vue", "svelte",
      "xml", "svg"],
    data: ["json", "json5", "jsonc", "yml", "yaml", "toml", "ini", "cfg", "conf",
      "env", "lock", "csv", "tsv", "sql", "graphql", "gql"],
    doc: ["md", "mdx", "txt", "rst", "log", "pdf"],
    img: ["png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "avif"],
    sh: ["sh", "bash", "zsh", "ps1", "psm1", "bat", "cmd", "fish"],
    bin: ["exe", "dll", "node", "so", "dylib", "zip", "gz", "tar", "7z", "wasm",
      "map", "snap", "bin"],
    git: ["gitignore", "gitattributes", "gitmodules", "npmrc", "editorconfig",
      "prettierrc", "eslintrc", "nvmrc", "dockerignore"],
  };

  const EXT_GROUP = new Map();
  for (const group of Object.keys(EXT_GROUPS)) {
    for (const ext of EXT_GROUPS[group]) EXT_GROUP.set(ext, group);
  }

  const DOTFILE_GROUP = {
    ".gitignore": "git",
    ".gitattributes": "git",
    ".gitmodules": "git",
    ".editorconfig": "git",
    ".npmrc": "git",
    ".prettierrc": "git",
    ".eslintrc": "git",
    ".dockerignore": "git",
    ".env": "data",
    ".env.local": "data",
  };

  const NAME_GROUP = {
    dockerfile: "sh",
    "docker-compose.yml": "sh",
    makefile: "sh",
    license: "doc",
    "license.md": "doc",
  };

  /** Extension (lowercase, no dot) of a file name, or "". */
  function extensionOf(name) {
    const match = /\.([A-Za-z0-9_]+)$/.exec(name || "");
    return match ? match[1].toLowerCase() : "";
  }

  /** Icon descriptor for a loaded entry: { glyph, cls }. */
  function iconFor(entry) {
    if (entry && entry.kind === "dir") {
      return { glyph: "\u25a3", cls: "ex-ico ex-ico-dir" };
    }
    const name = String(entry && entry.name ? entry.name : "");
    const lower = name.toLowerCase();
    const group = DOTFILE_GROUP[lower] || NAME_GROUP[lower] || EXT_GROUP.get(extensionOf(name)) || "file";
    const ext = extensionOf(name);
    let glyph = "\u00b7"; // ·
    if (group === "img") glyph = "\u25a8"; // ▨
    else if (group === "git") glyph = "\u25c8"; // ◈
    else if (group === "bin") glyph = "\u00a7"; // §
    else if (ext) glyph = ext.slice(0, 3).toUpperCase();
    return { glyph, cls: "ex-ico ex-ico-" + group };
  }

  /* ------------------------------------------------------------------ */
  /* Small path helpers (workspace-relative POSIX paths only).          */
  /* ------------------------------------------------------------------ */
  function basename(path) {
    const p = String(path || "").replace(/\/+$/, "");
    const slash = p.lastIndexOf("/");
    return slash < 0 ? p : p.slice(slash + 1);
  }

  function dirname(path) {
    const p = String(path || "");
    const slash = p.lastIndexOf("/");
    return slash < 0 ? "" : p.slice(0, slash);
  }

  function joinPath(dir, name) {
    return dir ? dir + "/" + name : name;
  }

  /** Kind-preserving parent bundle: a directory's children live in it,
   *  a file's siblings live in its parent. */
  function containerOf(path, kind) {
    return kind === "dir" ? path : dirname(path);
  }

  /** Normalise user input to a safe relative path ("" when invalid). */
  function cleanRelative(input) {
    let path = String(input == null ? "" : input).trim().replace(/\\/g, "/");
    while (path.startsWith("./")) path = path.slice(2);
    path = path.replace(/^\/+/, "");
    if (!path) return "";
    if (/^[A-Za-z]:/.test(path)) return "";
    const parts = path.split("/").filter((part) => part && part !== ".");
    if (!parts.length) return "";
    if (parts.some((part) => part === "..")) return "";
    return parts.join("/");
  }

  function messageOf(error) {
    return String((error && error.message) || error || "unknown error");
  }

  /** Bus events may hand us either a CustomEvent or a plain detail object. */
  function detailOf(event) {
    if (event && typeof event === "object" && "detail" in event) return event.detail;
    return event;
  }

  function compareEntries(a, b) {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), undefined, {
      numeric: true,
      sensitivity: "base",
    });
  }

  /* ------------------------------------------------------------------ */
  /* Module registration (contract §2).                                  */
  /* ------------------------------------------------------------------ */
  IDE.modules.explorer = {
    init(runtime) {
      const ui = (runtime && runtime.ui) || window.UI || {};
      const el = ui.el;
      const host = document.getElementById("ideExplorerPane");

      /* Defensive: a missing host or UI helper must not break IDE startup. */
      if (!host || typeof el !== "function") {
        if (window.console && console.warn) {
          console.warn("[ide] explorer: missing #ideExplorerPane host or window.UI.el");
        }
        return {
          refresh() {}, reveal() {}, setRoot() {}, toggleHidden() {},
          newFile() {}, newFolder() {}, rename() {}, remove() {},
          activate() {}, deactivate() {}, destroy() {},
        };
      }

      const state = {
        runtime,
        host,
        ui,
        root: String((runtime && runtime.root) || ""),
        name: "",
        showHidden: false,
        expanded: new Set(),          // dir paths ("" is implicit root)
        loaded: new Map(),            // dir -> entry[]
        dirErrors: new Map(),         // dir -> message
        pending: new Set(),           // dirs currently being listed
        entries: new Map(),           // path -> entry (all loaded)
        kinds: new Map(),             // path -> "dir" | "file"
        selected: null,
        filter: "",
        generation: 0,                // bumps whenever the workspace root changes
        fsTimer: 0,
        filterTimer: 0,
        runChanges: new Map(),      // path -> { status, added, removed } vs the newest run baseline
        runChangeTotals: null,
        runId: '',
        runChangesTimer: 0,
        runChangesToken: 0,
        menu: null,
        menuCleanup: null,
        countEl: null,
        hiddenBtn: null,
        rootEl: null,
        treeEl: null,
        emptyEl: null,
        shellEl: null,
        btns: {},
        unsubs: [],
      };

      /* -------------------------- runtime helpers ---------------------- */
      function ideRpc(method, params) {
        if (!state.runtime || typeof state.runtime.ideRpc !== "function") {
          return Promise.reject(new Error("IDE bridge unavailable — relaunch the app"));
        }
        return state.runtime.ideRpc(method, params || {});
      }

      function notify(message, opts) {
        try {
          if (state.ui && typeof state.ui.notify === "function") {
            state.ui.notify(String(message), opts || { title: "Explorer" });
          }
        } catch {
          /* notifications must never break the tree */
        }
      }

      function inputDialog(opts) {
        return new Promise((resolve) => {
          try {
            if (state.ui && typeof state.ui.textInputDialog === "function") {
              state.ui.textInputDialog(opts).then((value) => resolve(value == null ? null : String(value)), () => resolve(null));
              return;
            }
            resolve(null);
          } catch {
            resolve(null);
          }
        });
      }

      function confirmDialog(opts) {
        return new Promise((resolve) => {
          try {
            if (state.ui && typeof state.ui.confirmDialog === "function") {
              state.ui.confirmDialog(opts).then((ok) => resolve(!!ok), () => resolve(false));
              return;
            }
            resolve(false);
          } catch {
            resolve(false);
          }
        });
      }

      function detailOfEvent(event) {
        return detailOf(event) || {};
      }

      function openPath(path) {
        if (!path) return;
        try {
          if (state.runtime && typeof state.runtime.openFile === "function") {
            state.runtime.openFile(path);
            return;
          }
          const editor = state.runtime && state.runtime.mods && state.runtime.mods.editor;
          if (editor && typeof editor.open === "function") {
            void editor.open(path);
            return;
          }
          notify("Editor unavailable", { tone: "error" });
        } catch (error) {
          notify(messageOf(error), { tone: "error" });
        }
      }

      function legacyCopy(value) {
        try {
          const field = document.createElement("textarea");
          field.value = value;
          field.setAttribute("aria-hidden", "true");
          field.style.cssText = "position:fixed;left:-9999px;top:0";
          document.body.append(field);
          field.select();
          const copied = document.execCommand("copy");
          field.remove();
          return !!copied;
        } catch {
          return false;
        }
      }

      function clipboardWrite(text) {
        const value = String(text == null ? "" : text);
        return new Promise((resolve) => {
          try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
              navigator.clipboard.writeText(value).then(
                () => resolve(true),
                () => resolve(legacyCopy(value)),
              );
              return;
            }
            resolve(legacyCopy(value));
          } catch {
            resolve(false);
          }
        });
      }

      /* ------------------------- persistence -------------------------- */
      function storageKey() {
        return "clasp.ide.explorer:" + state.root;
      }

      function loadExpanded() {
        state.expanded = new Set();
        try {
          const raw = localStorage.getItem(storageKey());
          if (!raw) return;
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return;
          for (const item of parsed) {
            if (typeof item === "string" && item) state.expanded.add(item.replace(/\\/g, "/"));
          }
        } catch {
          /* private mode / corrupt value: start collapsed */
        }
      }

      function saveExpanded() {
        try {
          localStorage.setItem(storageKey(), JSON.stringify([...state.expanded]));
        } catch {
          /* private mode */
        }
      }

      /* --------------------------- DOM shell -------------------------- */
      function iconButton(label, title, action) {
        const button = el("button", {
          class: "ex-btn",
          type: "button",
          title,
          "aria-label": title,
        }, label);
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          action();
        });
        return button;
      }

      function buildShell() {
        state.rootEl = el("span", { class: "ex-root", title: "Workspace root" }, "NO WORKSPACE");
        state.btns.newFile = iconButton("NEW FILE", "New file", () => newFile());
        state.btns.newFolder = iconButton("NEW FOLDER", "New folder", () => newFolder());
        state.btns.refresh = iconButton("REFRESH", "Refresh explorer", () => refresh());
        state.btns.collapse = iconButton("COLLAPSE", "Collapse all folders", () => collapseAll());

        const actions = el("div", { class: "ex-actions" },
          state.btns.newFile, state.btns.newFolder, state.btns.refresh, state.btns.collapse);

        const head = el("div", { class: "ex-head" },
          el("div", { class: "ex-head-top" },
            el("span", { class: "ex-title-lbl" }, "EXPLORER"),
            actions),
          el("div", { class: "ex-root-row" }, state.rootEl));

        const filter = el("input", {
          class: "ex-filter",
          type: "search",
          placeholder: "FILTER LOADED FILES \u2026",
          "aria-label": "Filter loaded files",
          spellcheck: "false",
          autocomplete: "off",
        });
        filter.addEventListener("input", () => {
          onFilterInput(filter.value);
        });
        filter.addEventListener("keydown", (event) => {
          if (event.key === "Escape" && filter.value) {
            event.stopPropagation();
            filter.value = "";
            onFilterInput("");
          } else if (event.key === "ArrowDown" || event.key === "Enter") {
            const first = state.treeEl && state.treeEl.querySelector(".ex-row");
            if (first) {
              event.preventDefault();
              focusRow(first);
            }
          }
        });
        head.append(filter);

        state.treeEl = el("div", {
          class: "ex-tree",
          role: "tree",
          "aria-label": "Workspace files",
          tabindex: "0",
        });
        state.treeEl.addEventListener("keydown", onTreeKeyDown);
        state.treeEl.addEventListener("contextmenu", onTreeBackgroundContext);

        state.emptyEl = el("div", { class: "ex-empty", role: "status", hidden: true });

        state.countEl = el("span", { class: "ex-count" }, "");
        state.hiddenBtn = el("button", {
          class: "ex-hidden-btn",
          type: "button",
          title: "Show or hide ignored dotfiles",
          "aria-pressed": "false",
        }, "HIDDEN: OFF");
        state.hiddenBtn.addEventListener("click", () => {
          toggleHidden();
        });
        const status = el("div", { class: "ex-status" },
          state.countEl,
          el("span", { class: "ex-status-sep", "aria-hidden": "true" }, "\u00b7"),
          state.hiddenBtn);

        state.shellEl = el("div", { class: "ex-shell" }, head, state.treeEl, state.emptyEl, status);
        host.replaceChildren(state.shellEl);
      }

      /* --------------------------- rendering -------------------------- */
      function entriesToMaps() {
        state.entries = new Map();
        state.kinds = new Map();
        for (const list of state.loaded.values()) {
          for (const entry of list) {
            state.entries.set(entry.path, entry);
            state.kinds.set(entry.path, entry.kind);
          }
        }
      }

      function visible(entry) {
        if (!state.filter) return true;
        const filter = state.filter;
        if (String(entry.name).toLowerCase().includes(filter) ||
            String(entry.path).toLowerCase().includes(filter)) {
          return true;
        }
        if (entry.kind === "dir" && state.expanded.has(entry.path)) {
          const kids = state.loaded.get(entry.path);
          if (kids && kids.some((kid) => visible(kid))) return true;
        }
        return false;
      }

      function findRow(path) {
        if (!state.treeEl || !path) return null;
        for (const row of state.treeEl.querySelectorAll(".ex-row")) {
          if (row.dataset.path === path) return row;
        }
        return null;
      }

      function entryFromRow(row) {
        if (!row) return null;
        return state.entries.get(row.dataset.path) || null;
      }

      function applySelection(entry, row) {
        if (!state.treeEl) return;
        state.selected = entry ? entry.path : null;
        for (const other of state.treeEl.querySelectorAll(".ex-row")) {
          other.classList.remove("is-selected");
          other.setAttribute("aria-selected", "false");
          other.tabIndex = -1;
        }
        if (row) {
          row.classList.add("is-selected");
          row.setAttribute("aria-selected", "true");
          row.tabIndex = 0;
        }
        updateStatus();
      }

      function focusRow(row) {
        if (!row) return;
        const entry = entryFromRow(row);
        if (entry) applySelection(entry, row);
        try {
          row.focus({ preventScroll: false });
        } catch {
          row.focus();
        }
      }

      function buildRow(entry, depth) {
        const isDir = entry.kind === "dir";
        const isOpen = isDir && state.expanded.has(entry.path);
        const selected = state.selected === entry.path;
        const icon = iconFor(entry);

        const chevron = isDir
          ? el("span", { class: "ex-chev", "aria-hidden": "true" }, isOpen ? "\u25be" : "\u25b8")
          : el("span", { class: "ex-chev ex-chev-file", "aria-hidden": "true" }, "");
        if (isDir) {
          chevron.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            void toggleDir(entry);
          });
          chevron.addEventListener("dblclick", (event) => {
            event.preventDefault();
            event.stopPropagation();
          });
        }

        const row = el("div", {
          class: "ex-row" + (isDir ? " is-dir" : " is-file") + (selected ? " is-selected" : ""),
          role: "treeitem",
          tabindex: selected ? "0" : "-1",
          "aria-level": String(depth + 1),
          "aria-selected": selected ? "true" : "false",
          dataset: { path: entry.path, kind: entry.kind },
          title: entry.path || entry.name,
          style: "padding-left:" + (6 + depth * 12) + "px",
        },
          chevron,
          el("span", { class: icon.cls, "aria-hidden": "true" }, icon.glyph),
          el("span", { class: "ex-name" + (isDir ? " ex-name-dir" : "") }, entry.name));

        const runChange = !isDir ? state.runChanges.get(entry.path) : null;
        if (runChange) {
          row.classList.add('is-run-' + runChange.status);
          const badge = el('button', {
            class: 'ex-run-badge is-' + runChange.status,
            type: 'button',
            title: 'Changes in this run: ' + runChange.status + ' (+' + runChange.added + ' −' + runChange.removed + ')' + (state.runId ? ' · ' + state.runId : ''),
            dataset: { action: 'run-diff' },
          }, runChange.status === 'new'
            ? 'NEW'
            : runChange.status === 'deleted'
              ? 'DEL'
              : '+' + runChange.added + ' −' + runChange.removed);
          badge.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            void openRunDiff(entry.path);
          });
          badge.addEventListener('dblclick', (event) => {
            event.preventDefault();
            event.stopPropagation();
          });
          row.append(badge);
        }

        if (isDir) row.setAttribute("aria-expanded", isOpen ? "true" : "false");

        row.addEventListener("click", () => {
          applySelection(entry, row);
          try {
            row.focus({ preventScroll: true });
          } catch {
            row.focus();
          }
        });
        row.addEventListener("dblclick", () => {
          activateEntry(entry);
        });
        row.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          event.stopPropagation();
          applySelection(entry, row);
          showContextMenu(event.clientX, event.clientY, entry);
        });
        return row;
      }

      function loadingRow(depth) {
        return el("div", {
          class: "ex-ghost",
          role: "none",
          style: "padding-left:" + (6 + depth * 12 + 18) + "px",
        }, "\u00b7 \u00b7 \u00b7");
      }

      function dirErrorRow(dir, depth) {
        const retry = el("button", { class: "ex-retry", type: "button", title: "Retry listing" }, "RETRY");
        retry.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void fetchDir(dir).then(() => render());
        });
        return el("div", {
          class: "ex-dir-err",
          role: "none",
          style: "padding-left:" + (6 + depth * 12 + 18) + "px",
        }, el("span", { class: "ex-err-text" }, state.dirErrors.get(dir) || "failed to list folder"), retry);
      }

      function buildLevel(dir, depth, out) {
        const list = state.loaded.get(dir);
        if (list === undefined) {
          if (state.pending.has(dir) || dir === "") out.push(loadingRow(depth));
          else if (state.dirErrors.has(dir) && dir) out.push(dirErrorRow(dir, depth));
          return;
        }
        for (const entry of list) {
          if (!visible(entry)) continue;
          out.push(buildRow(entry, depth));
          if (entry.kind === "dir" && state.expanded.has(entry.path)) {
            buildLevel(entry.path, depth + 1, out);
          }
        }
      }

      function updateHeader() {
        if (state.rootEl) {
          const label = state.name || (state.root ? basename(state.root) : "") || "NO WORKSPACE";
          state.rootEl.textContent = label;
          state.rootEl.title = state.root || "No workspace open";
        }
        const hasRoot = !!state.root;
        if (state.btns.newFile) state.btns.newFile.disabled = !hasRoot;
        if (state.btns.newFolder) state.btns.newFolder.disabled = !hasRoot;
        if (state.btns.refresh) state.btns.refresh.disabled = !hasRoot;
        if (state.btns.collapse) state.btns.collapse.disabled = !hasRoot || state.expanded.size === 0;
      }

      function updateStatus() {
        if (state.countEl) {
          if (!state.root) {
            state.countEl.textContent = "NO WORKSPACE";
          } else {
            const rows = state.treeEl ? state.treeEl.querySelectorAll(".ex-row").length : 0;
            const runTotals = state.runChangeTotals;
            if (runTotals && (runTotals.new || runTotals.modified || runTotals.deleted)) {
              state.countEl.title = 'Changes recorded by the newest run' + (state.runId ? ' (' + state.runId + ')' : '');
              state.countEl.textContent += ' · ' + (runTotals.new || 0) + ' NEW · ' + (runTotals.modified || 0) + ' MOD · +' + (runTotals.addedLines || 0) + ' −' + (runTotals.removedLines || 0);
            } else {
              state.countEl.title = '';
            }
            state.countEl.textContent = rows + (rows === 1 ? " ITEM" : " ITEMS");
          }
        }
        if (state.hiddenBtn) {
          state.hiddenBtn.textContent = "HIDDEN: " + (state.showHidden ? "ON" : "OFF");
          state.hiddenBtn.setAttribute("aria-pressed", state.showHidden ? "true" : "false");
        }
      }

      function showEmpty(kicker, message, actionLabel, action) {
        if (!state.emptyEl) return;
        const kids = [
          el("span", { class: "ex-empty-k" }, kicker),
          el("p", { class: "ex-empty-msg" }, message),
        ];
        if (actionLabel && typeof action === "function") {
          const button = el("button", { class: "ex-btn ex-empty-btn", type: "button" }, actionLabel);
          button.addEventListener("click", action);
          kids.push(button);
        }
        state.emptyEl.replaceChildren(...kids);
        state.emptyEl.hidden = false;
      }

      function hideEmpty() {
        if (state.emptyEl) state.emptyEl.hidden = true;
      }

      function render() {
        if (!state.treeEl) return;
        updateHeader();
        entriesToMaps();
        if (state.selected && !state.entries.has(state.selected)) state.selected = null;

        if (!state.root) {
          state.treeEl.hidden = true;
          showEmpty("NO WORKSPACE",
            "Open a project folder to browse its files with the CLASP IDE explorer.",
            openFolderAvailable() ? "OPEN FOLDER" : "",
            () => openFolder());
          updateStatus();
          return;
        }

        const rootError = state.dirErrors.get("");
        if (rootError) {
          state.treeEl.hidden = true;
          showEmpty("EXPLORER ERROR", rootError, "RETRY", () => {
            void refresh();
          });
          updateStatus();
          return;
        }

        hideEmpty();
        state.treeEl.hidden = false;
        const focusedPath = state.treeEl.contains(document.activeElement) && state.selected
          ? state.selected
          : null;
        const scrollTop = state.treeEl.scrollTop;
        const out = [];
        buildLevel("", 0, out);
        if (!out.length) {
          if (state.filter) {
            out.push(el("div", { class: "ex-none", role: "none" }, "NO LOADED NAME MATCHES THE FILTER"));
          } else if (!state.pending.has("")) {
            out.push(el("div", { class: "ex-none", role: "none" }, "WORKSPACE IS EMPTY"));
          }
        }
        state.treeEl.replaceChildren(...out);
        state.treeEl.scrollTop = scrollTop;

        if (focusedPath) {
          const row = findRow(focusedPath);
          try {
            (row || state.treeEl).focus({ preventScroll: true });
          } catch {
            (row || state.treeEl).focus();
          }
        }
        updateStatus();
      }

      /* ------------------------- data loading ------------------------- */
      function entryPathOf(rawPath, dir, name) {
        let raw = String(rawPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
        if (/^[A-Za-z]:/.test(raw)) raw = raw.slice(2).replace(/^\/+/, "");
        return raw || joinPath(dir, name);
      }

      function normaliseEntries(rawEntries, dir) {
        const list = Array.isArray(rawEntries) ? rawEntries : [];
        const entries = [];
        const seen = new Set();
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const name = String(item.name || "");
          if (!name || name === "." || name === "..") continue;
          if (seen.has(name)) continue;
          seen.add(name);
          const kind = item.kind === "dir" ? "dir" : "file";
          const path = entryPathOf(item.path, dir, name);
          if (!path) continue;
          entries.push({
            name,
            path,
            kind,
            size: Number(item.size) || 0,
            mtimeMs: Number(item.mtimeMs) || 0,
          });
        }
        entries.sort(compareEntries);
        return entries;
      }

      async function fetchDir(dir) {
        const generation = state.generation;
        state.pending.add(dir);
        state.dirErrors.delete(dir);
        try {
          const result = await ideRpc("listDir", { dir, showHidden: state.showHidden });
          if (generation !== state.generation) return;
          state.loaded.set(dir, normaliseEntries(result && result.entries, dir));
          state.dirErrors.delete(dir);
        } catch (error) {
          if (generation !== state.generation) return;
          state.loaded.delete(dir);
          state.dirErrors.set(dir, messageOf(error));
        } finally {
          if (generation === state.generation) state.pending.delete(dir);
        }
      }

      let refreshToken = 0;

      async function refresh() {
        if (!state.treeEl) return;
        /* The workspace root is owned by the bus / setRoot(); only seed it here
           when a first refresh happens before either has run. */
        if (!state.root) state.root = String((state.runtime && state.runtime.root) || "");
        if (!state.root) {
          render();
          return;
        }
        const token = ++refreshToken;
        const dirs = [""];
        for (const dir of state.expanded) {
          if (dir && !dirs.includes(dir)) dirs.push(dir);
        }
        for (const dir of dirs) {
          state.pending.add(dir);
          state.dirErrors.delete(dir);
        }
        render();
        const results = await Promise.all(dirs.map(async (dir) => {
          try {
            const result = await ideRpc("listDir", { dir, showHidden: state.showHidden });
            return { dir, ok: true, entries: normaliseEntries(result && result.entries, dir) };
          } catch (error) {
            return { dir, ok: false, error: messageOf(error) };
          }
        }));
        if (token !== refreshToken || !state.treeEl) return;
        for (const item of results) {
          state.pending.delete(item.dir);
          if (item.ok) {
            state.loaded.set(item.dir, item.entries);
            state.dirErrors.delete(item.dir);
          } else {
            state.loaded.delete(item.dir);
            state.dirErrors.set(item.dir, item.error);
          }
        }
        /* Collapsed folders must re-fetch on expand so they never show stale data. */
        for (const dir of [...state.loaded.keys()]) {
          if (dir !== "" && !dirs.includes(dir)) state.loaded.delete(dir);
        }
        render();
        scheduleRunChanges();
      }

      async function loadWorkspaceMeta() {
        try {
          const workspace = await ideRpc("workspace");
          if (workspace && workspace.name) {
            state.name = String(workspace.name);
            updateHeader();
          }
        } catch {
          /* optional display info only */
        }
      }

      /* --------------------------- expansion -------------------------- */
      async function toggleDir(entry) {
        if (!entry || entry.kind !== "dir") return;
        if (state.expanded.has(entry.path)) {
          state.expanded.delete(entry.path);
          saveExpanded();
          render();
          return;
        }
        state.expanded.add(entry.path);
        saveExpanded();
        render();
        if (!state.loaded.has(entry.path) || state.dirErrors.has(entry.path)) {
          await fetchDir(entry.path);
          render();
        }
      }

      function collapseAll() {
        state.expanded.clear();
        saveExpanded();
        render();
      }

      function activateEntry(entry) {
        if (!entry) return;
        if (entry.kind === "dir") {
          void toggleDir(entry);
          return;
        }
        openPath(entry.path);
      }

      /* ----------------------- create / rename / remove ---------------- */
      function targetDirFor(parentPath) {
        if (parentPath) {
          const kind = state.kinds.get(parentPath);
          return kind === "dir" ? parentPath : dirname(parentPath);
        }
        if (state.selected) {
          const path = state.selected;
          const kind = state.kinds.get(path);
          return kind === "dir" ? path : dirname(path);
        }
        return "";
      }

      async function promptCreate(kind, parentPath) {
        if (!state.root) {
          notify("No workspace open", { tone: "error" });
          return null;
        }
        const parent = cleanRelative(targetDirFor(parentPath));
        const where = parent || "/";
        const isFolder = kind === "dir";
        const name = await inputDialog({
          title: isFolder ? "New Folder" : "New File",
          message: "Create in " + where + " (relative name, nested paths allowed)",
          placeholder: isFolder ? "new-folder" : "new-file.ts",
          confirmLabel: "CREATE",
        });
        if (name == null) return null;
        const clean = cleanRelative(name);
        if (!clean) {
          notify("Invalid name", { tone: "error" });
          return null;
        }
        const path = joinPath(parent, clean);
        try {
          if (isFolder) {
            await ideRpc("createDir", { path });
          } else {
            await ideRpc("createFile", { path, text: "" });
          }
        } catch (error) {
          notify("Could not create " + path + ": " + messageOf(error), { tone: "error" });
          return null;
        }
        await ensureAncestors(path);
        state.selected = path;
        state.kinds.set(path, isFolder ? "dir" : "file");
        await refresh();
        const row = findRow(path);
        if (row) {
          row.scrollIntoView({ block: "nearest" });
          focusRow(row);
        }
        if (!isFolder) openPath(path);
        return path;
      }

      async function ensureAncestors(path) {
        const parts = String(path || "").split("/").filter(Boolean);
        let added = false;
        let dir = "";
        for (let index = 0; index < parts.length - 1; index += 1) {
          dir = joinPath(dir, parts[index]);
          if (!state.expanded.has(dir)) {
            state.expanded.add(dir);
            added = true;
          }
        }
        if (added) saveExpanded();
        let dir2 = "";
        for (let index = 0; index < parts.length - 1; index += 1) {
          dir2 = joinPath(dir2, parts[index]);
          if (!state.loaded.has(dir2)) await fetchDir(dir2);
        }
      }

      async function newFile(parentPath) {
        return promptCreate("file", parentPath || "");
      }

      async function newFolder(parentPath) {
        return promptCreate("dir", parentPath || "");
      }

      async function rename(path) {
        const target = String(path || state.selected || "");
        if (!target) {
          notify("Select a file or folder first", { tone: "error" });
          return null;
        }
        const kind = state.kinds.get(target) || "file";
        const currentName = basename(target);
        const base = kind === "dir" ? target : dirname(target);
        const entered = await inputDialog({
          title: "Rename",
          message: "Rename " + (kind === "dir" ? "folder " : "file ") + target,
          initial: currentName,
          placeholder: currentName,
          confirmLabel: "RENAME",
        });
        if (entered == null) return null;
        const clean = cleanRelative(entered);
        if (!clean || clean === currentName) return null;
        const next = joinPath(base, clean);
        if (next === target) return null;
        try {
          await ideRpc("rename", { from: target, to: next });
        } catch (error) {
          notify("Rename failed: " + messageOf(error), { tone: "error" });
          return null;
        }
        if (kind === "dir") {
          /* Re-key expanded descendant paths under the new directory name. */
          const moved = [];
          for (const dir of state.expanded) {
            if (dir === target || dir.startsWith(target + "/")) {
              moved.push([dir, next + dir.slice(target.length)]);
            }
          }
          for (const [from, to] of moved) {
            state.expanded.delete(from);
            state.expanded.add(to);
          }
          if (moved.length) saveExpanded();
        }
        if (state.selected === target) state.selected = next;
        await ensureAncestors(next);
        await refresh();
        const row = findRow(next);
        if (row) {
          row.scrollIntoView({ block: "nearest" });
          focusRow(row);
        }
        notify("Renamed to " + next, { title: "Explorer" });
        return next;
      }

      async function remove(path) {
        const target = String(path || state.selected || "");
        if (!target) {
          notify("Select a file or folder first", { tone: "error" });
          return false;
        }
        const kind = state.kinds.get(target) || "file";
        const confirmed = await confirmDialog({
          title: "Delete",
          message: "Delete " + (kind === "dir" ? "folder " : "file ") + target +
            "?\n\nThis cannot be undone.",
          confirmLabel: "DELETE",
          danger: true,
        });
        if (!confirmed) return false;
        try {
          await ideRpc("delete", { path: target, recursive: kind === "dir" });
        } catch (error) {
          notify("Delete failed: " + messageOf(error), { tone: "error" });
          return false;
        }
        for (const dir of [...state.expanded]) {
          if (dir === target || dir.startsWith(target + "/")) state.expanded.delete(dir);
        }
        saveExpanded();
        if (state.selected === target || (state.selected || "").startsWith(target + "/")) {
          state.selected = null;
        }
        await refresh();
        notify("Deleted " + target, { title: "Explorer" });
        return true;
      }

      /* ------------------------ keyboard navigation ------------------- */
      function visibleRows() {
        if (!state.treeEl) return [];
        return [...state.treeEl.querySelectorAll(".ex-row")];
      }

      function onTreeKeyDown(event) {
        const row = event.target && event.target.closest ? event.target.closest(".ex-row") : null;
        const entry = entryFromRow(row);
        if (event.key === "Enter") {
          event.preventDefault();
          activateEntry(entry);
          return;
        }
        if (event.key === "F2") {
          event.preventDefault();
          if (entry) void rename(entry.path);
          return;
        }
        if (event.key === "Delete") {
          event.preventDefault();
          if (entry) void remove(entry.path);
          return;
        }
        if (event.key === " ") {
          event.preventDefault();
          activateEntry(entry);
          return;
        }
        if (event.key === "Escape") {
          if (state.filter) {
            event.preventDefault();
            event.stopPropagation();
            state.filter = "";
            const filter = state.shellEl && state.shellEl.querySelector(".ex-filter");
            if (filter) filter.value = "";
            render();
          }
          return;
        }
        const rows = visibleRows();
        if (!rows.length) return;
        const index = row ? rows.indexOf(row) : -1;
        let next = null;
        switch (event.key) {
          case "ArrowDown":
            next = rows[Math.min(rows.length - 1, index + 1)];
            break;
          case "ArrowUp":
            next = rows[Math.max(0, index - 1)];
            break;
          case "Home":
            next = rows[0];
            break;
          case "End":
            next = rows[rows.length - 1];
            break;
          case "ArrowRight":
            if (entry && entry.kind === "dir" && !state.expanded.has(entry.path)) {
              event.preventDefault();
              void toggleDir(entry);
              return;
            }
            next = rows[index + 1] || null;
            break;
          case "ArrowLeft": {
            if (entry && entry.kind === "dir" && state.expanded.has(entry.path)) {
              event.preventDefault();
              void toggleDir(entry);
              return;
            }
            const parent = entry ? containerOf(entry.path, entry.kind) : "";
            next = parent ? findRow(parent) : null;
            break;
          }
          default:
            return;
        }
        if (next) {
          event.preventDefault();
          focusRow(next);
        }
      }

      /* --------------------------- context menu ----------------------- */
      function closeContextMenu() {
        if (state.menuCleanup) {
          try {
            state.menuCleanup();
          } catch {
            /* already gone */
          }
          state.menuCleanup = null;
        }
        if (state.menu && state.menu.isConnected) state.menu.remove();
        state.menu = null;
      }

      function contextMenuItems(entry) {
        const items = [];
        if (!entry) {
          items.push({ label: "NEW FILE", run: () => newFile("") });
          items.push({ label: "NEW FOLDER", run: () => newFolder("") });
          items.push({ separator: true });
          items.push({ label: "REFRESH", run: () => refresh() });
          items.push({ label: "COLLAPSE ALL", run: () => collapseAll() });
          return items;
        }
        const isDir = entry.kind === "dir";
        const container = isDir ? entry.path : dirname(entry.path);
        items.push({ label: "NEW FILE", run: () => newFile(container) });
        items.push({ label: "NEW FOLDER", run: () => newFolder(container) });
        items.push({ separator: true });
        items.push({ label: "RENAME", hint: "F2", run: () => rename(entry.path) });
        items.push({ label: "DELETE", hint: "DEL", danger: true, run: () => remove(entry.path) });
        items.push({ separator: true });
        items.push({ label: "REVEAL IN EXPLORER", run: () => revealInOs(entry.path) });
        items.push({ label: "COPY PATH", run: () => copyPath(entry.path) });
        items.push({ label: "OPEN IN TERMINAL", run: () => openInTerminal(entry) });
        if (!isDir) {
          items.push({ separator: true });
          items.push({ label: "ASK CLASP ABOUT THIS FILE", run: () => askAbout(entry) });
        }
        return items;
      }

      function showContextMenu(x, y, entry) {
        closeContextMenu();
        if (!state.shellEl) return;
        const items = contextMenuItems(entry);
        const menu = el("div", { class: "ex-menu", role: "menu", "aria-label": "File actions" });
        for (const item of items) {
          if (item.separator) {
            menu.append(el("div", { class: "ex-menu-sep", role: "separator" }));
            continue;
          }
          const hint = item.hint ? el("span", { class: "ex-menu-hint", "aria-hidden": "true" }, item.hint) : null;
          const button = el("button", {
            class: "ex-menu-item" + (item.danger ? " is-danger" : ""),
            type: "button",
            role: "menuitem",
          }, el("span", { class: "ex-menu-lbl" }, item.label), hint);
          button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            closeContextMenu();
            try {
              const result = item.run();
              if (result && typeof result.catch === "function") {
                result.catch((error) => notify(messageOf(error), { tone: "error" }));
              }
            } catch (error) {
              notify(messageOf(error), { tone: "error" });
            }
          });
          menu.append(button);
        }
        menu.style.left = "0px";
        menu.style.top = "0px";
        const mount = document.getElementById("ideRoot") || document.body;
        mount.append(menu);
        state.menu = menu;
        const rect = menu.getBoundingClientRect();
        const pad = 8;
        let left = x;
        let top = y;
        if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - pad - rect.width);
        if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - pad - rect.height);
        menu.style.left = Math.round(left) + "px";
        menu.style.top = Math.round(top) + "px";

        const onDocDown = (event) => {
          if (state.menu && !state.menu.contains(event.target)) closeContextMenu();
        };
        const onDocKey = (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeContextMenu();
            return;
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            const nodes = [...menu.querySelectorAll(".ex-menu-item")];
            if (!nodes.length) return;
            let index = nodes.indexOf(document.activeElement);
            index = event.key === "ArrowDown" ? (index + 1) % nodes.length : (index - 1 + nodes.length) % nodes.length;
            event.preventDefault();
            nodes[index].focus();
          }
        };
        const onBlur = () => closeContextMenu();
        document.addEventListener("mousedown", onDocDown, true);
        document.addEventListener("keydown", onDocKey, true);
        window.addEventListener("blur", onBlur);
        window.addEventListener("resize", onBlur);
        state.menuCleanup = () => {
          document.removeEventListener("mousedown", onDocDown, true);
          document.removeEventListener("keydown", onDocKey, true);
          window.removeEventListener("blur", onBlur);
          window.removeEventListener("resize", onBlur);
        };
        const first = menu.querySelector(".ex-menu-item");
        if (first) {
          try {
            first.focus();
          } catch {
            /* focus is best-effort */
          }
        }
      }

      function onTreeBackgroundContext(event) {
        if (event.target && event.target.closest && event.target.closest(".ex-row")) return;
        event.preventDefault();
        showContextMenu(event.clientX, event.clientY, null);
      }

      /* ------------------------ menu side actions --------------------- */
      function revealInOs(path) {
        return ideRpc("revealPath", { path: String(path || "") }).then(
          () => true,
          (error) => {
            notify("Reveal failed: " + messageOf(error), { tone: "error" });
            return false;
          },
        );
      }

      async function copyPath(path) {
        const target = String(path || "");
        const copied = await clipboardWrite(target);
        if (copied) notify("COPIED " + (target || "/"), { title: "Explorer" });
        else notify("Clipboard unavailable", { tone: "error" });
        return copied;
      }

      function openInTerminal(entry) {
        const terminal = state.runtime && state.runtime.mods && state.runtime.mods.terminal;
        if (!terminal || typeof terminal.openAt !== "function") {
          notify("Terminal module unavailable", { tone: "error" });
          return;
        }
        try {
          const relDir = entry ? containerOf(entry.path, entry.kind) : "";
          terminal.openAt(relDir);
        } catch (error) {
          notify(messageOf(error), { tone: "error" });
        }
      }

      function askAbout(entry) {
        const agent = state.runtime && state.runtime.mods && state.runtime.mods.agent;
        if (!agent || typeof agent.askAbout !== "function") {
          notify("CLASP agent unavailable", { tone: "error" });
          return;
        }
        try {
          agent.askAbout(entry.path);
        } catch (error) {
          notify(messageOf(error), { tone: "error" });
        }
      }

      /* -------------------------- filter ------------------------------ */
      function onFilterInput(value) {
        if (state.filterTimer) window.clearTimeout(state.filterTimer);
        state.filterTimer = window.setTimeout(() => {
          state.filterTimer = 0;
          state.filter = String(value || "").trim().toLowerCase();
          render();
        }, 80);
      }

      /* --------------------- run changes (live) ---------------------- */
      async function loadRunChanges() {
        if (!state.root) {
          state.runChanges = new Map();
          state.runChangeTotals = null;
          state.runId = '';
          render();
          return;
        }
        const token = ++state.runChangesToken;
        try {
          const result = await ideRpc("workspaceChanges");
          if (token !== state.runChangesToken) return;
          const map = new Map();
          for (const file of (result && result.files) || []) {
            if (file && typeof file.path === 'string') map.set(file.path, file);
          }
          state.runChanges = map;
          state.runChangeTotals = result && result.totals ? result.totals : null;
          state.runId = result && result.runId ? String(result.runId) : '';
          render();
        } catch (error) {
          /* no run checkpoints yet: the tree simply stays unmarked */
        }
      }
      function scheduleRunChanges() {
        if (state.runChangesTimer) window.clearTimeout(state.runChangesTimer);
        state.runChangesTimer = window.setTimeout(() => {
          state.runChangesTimer = 0;
          void loadRunChanges();
        }, 300);
      }
      async function openRunDiff(rel) {
        if (!rel) return;
        try {
          const result = await ideRpc("fileDiff", { path: rel });
          const editor = state.runtime && state.runtime.mods && state.runtime.mods.editor;
          if (editor && typeof editor.openDiff === 'function') {
            editor.openDiff({
              path: rel,
              title: rel + ' · RUN DIFF',
              diffText: String((result && result.diff) || ''),
              runDiff: true,
            });
          } else {
            notify("Diff view unavailable in this window", { tone: "error", title: "Run diff" });
          }
        } catch (error) {
          notify("No run diff for " + rel + ": " + messageOf(error), { tone: "error", title: "Run diff" });
        }
      }

      /* ------------------------ fs:changed ---------------------------- */
      function scheduleFsRefresh() {
        if (state.fsTimer) window.clearTimeout(state.fsTimer);
        state.fsTimer = window.setTimeout(() => {
          state.fsTimer = 0;
          void refresh();
        }, 250);
      }

      function onWorkspaceChanged(event) {
        const detail = detailOfEvent(event);
        const nextRoot = String(detail.root || (state.runtime && state.runtime.root) || "");
        state.name = String(detail.name || "");
        if (nextRoot === state.root) {
          updateHeader();
          void refresh();
          scheduleRunChanges();
          return;
        }
        state.root = nextRoot;
        state.generation += 1;
        state.selected = null;
        state.filter = "";
        state.loaded.clear();
        state.dirErrors.clear();
        state.pending.clear();
        loadExpanded();
        const filter = state.shellEl && state.shellEl.querySelector(".ex-filter");
        if (filter) filter.value = "";
        render();
        if (state.root) {
          void loadWorkspaceMeta();
          void refresh();
          scheduleRunChanges();
        }
      }

      function openFolderAvailable() {
        return !!(window.ClaspApp && window.ClaspApp.project &&
          typeof window.ClaspApp.project.change === "function");
      }

      function openFolder() {
        try {
          if (openFolderAvailable()) void window.ClaspApp.project.change();
          else notify("Project folder switching unavailable", { tone: "error" });
        } catch (error) {
          notify(messageOf(error), { tone: "error" });
        }
      }

      /* ---------------------------- public API ------------------------ */
      const api = {
        refresh() {
          return refresh();
        },
        reveal(path) {
          return revealPath(path);
        },
        setRoot(rootOverride) {
          const nextRoot = String(rootOverride != null
            ? rootOverride
            : ((state.runtime && state.runtime.root) || ""));
          if (nextRoot === state.root) {
            updateHeader();
            return Promise.resolve();
          }
          state.root = nextRoot;
          state.generation += 1;
          state.selected = null;
          state.loaded.clear();
          state.dirErrors.clear();
          state.pending.clear();
          loadExpanded();
          render();
          return state.root ? refresh() : Promise.resolve();
        },
        toggleHidden() {
          state.showHidden = !state.showHidden;
          state.loaded.clear();
          state.dirErrors.clear();
          render();
          return refresh();
        },
        newFile(parentPath) {
          return newFile(parentPath);
        },
        newFolder(parentPath) {
          return newFolder(parentPath);
        },
        rename(path) {
          return rename(path);
        },
        remove(path) {
          return remove(path);
        },
        /* Optional lifecycle hooks honoured by main.js (contract §2). */
        activate() {
          updateHeader();
        },
        deactivate() {
          closeContextMenu();
        },
        destroy() {
          if (state.fsTimer) window.clearTimeout(state.fsTimer);
          if (state.filterTimer) window.clearTimeout(state.filterTimer);
          closeContextMenu();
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

      /* ------------------------- reveal helper ------------------------ */
      async function revealPath(path) {
        const clean = cleanRelative(path);
        if (!clean) {
          await refresh();
          return;
        }
        let kind = state.kinds.get(clean);
        if (!kind) {
          try {
            const stat = await ideRpc("stat", { path: clean });
            if (stat && stat.exists) kind = stat.dir ? "dir" : "file";
          } catch {
            /* fall through: assume file */
          }
        }
        await ensureAncestors(clean);
        state.selected = clean;
        await refresh();
        const row = findRow(clean);
        if (row) {
          row.scrollIntoView({ block: "nearest" });
          focusRow(row);
        }
      }

      /* -------------------------- wiring up --------------------------- */
      buildShell();
      loadExpanded();
      render();

      if (state.runtime && typeof state.runtime.on === "function") {
        try {
          state.unsubs.push(state.runtime.on("fs:changed", scheduleFsRefresh));
          state.unsubs.push(state.runtime.on("workspace:changed", onWorkspaceChanged));
        } catch {
          /* bus may not be ready in harnesses; the panes still work */
        }
      }

      function register(command) {
        try {
          if (state.runtime && state.runtime.commands && typeof state.runtime.commands.register === "function") {
            state.runtime.commands.register(command);
          }
        } catch {
          /* command registry is optional */
        }
      }

      register({
        id: "explorer.newFile",
        title: "Explorer: New File",
        group: "EXPLORER",
        run: () => api.newFile(),
      });
      register({
        id: "explorer.newFolder",
        title: "Explorer: New Folder",
        group: "EXPLORER",
        run: () => api.newFolder(),
      });
      register({
        id: "explorer.refresh",
        title: "Explorer: Refresh",
        group: "EXPLORER",
        run: () => api.refresh(),
      });
      register({
        id: "workbench.toggleSidebar",
        title: "View: Toggle Sidebar",
        group: "VIEW",
        run: () => {
          try {
            if (state.runtime && typeof state.runtime.toggleView === "function") {
              state.runtime.toggleView("sidebar");
            }
          } catch (error) {
            notify(messageOf(error), { tone: "error" });
          }
        },
      });

      if (state.root) {
        void loadWorkspaceMeta();
        void refresh();
      }

      return api;
    },
  };
})();

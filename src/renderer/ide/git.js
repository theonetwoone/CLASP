/* CLASP IDE mode — Source Control sidebar view.
 *
 * Plain classic script (no imports, no require, no Node APIs) loaded before
 * ide/main.js. Registers IDE.modules.git per docs/IDE-MODE-CONTRACT.md §2 and
 * implements the §5.4 contract:
 *   - branch / ahead / behind row with gitBranches checkout dropdown + create
 *   - INIT REPOSITORY when the workspace is not a git repository
 *   - STAGED (n) / CHANGES (n) sections from ideRpc("gitStatus"), per-row
 *     stage / unstage, STAGE ALL, diff tabs via ideRpc("gitDiff") +
 *     runtime.mods.editor.openDiff, discard with confirm via gitDiscard
 *   - commit textarea + COMMIT via ideRpc("gitCommit") (disabled when nothing
 *     is staged or the message is empty)
 *   - last-20 history via ideRpc("gitLog") (click copies the hash)
 *   - refresh on git:changed + fs:changed (debounced 600ms)
 *   - statusbar update {branch, ahead, behind, gitDirty}
 *
 * Every path is a workspace-relative POSIX string.
 */
(() => {
  "use strict";

  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};

  const REFRESH_DEBOUNCE_MS = 600;
  const LOG_LIMIT = 20;
  /* Run checkpoints (CLASP per-run shadow snapshots) refresh cadence. */
  const CHECKPOINTS_DEBOUNCE_MS = 300;
  const CHECKPOINTS_DIFF_MAX_LINES = 4000;
  const CHECKPOINTS_CONFIRM_PATHS = 8;
  const CHECKPOINTS_FILE_LIST_CAP = 40;
  const CHECKPOINTS_DIFF_NOTE_PREFIX = "\\ ";

  const CHECKPOINTS_EXPLAINER =
    "Saved pre-run file versions from CLASP runs \u2014 independent of your git commits. " +
    "Restore reverts the files that run changed (a safety snapshot is taken first).";

  function messageOf(error) {
    return String((error && error.message) || error || "unknown error");
  }

  function detailOf(event) {
    if (event && typeof event === "object" && "detail" in event) return event.detail;
    return event;
  }

  function basename(path) {
    const value = String(path || "");
    const slash = value.lastIndexOf("/");
    return slash < 0 ? value : value.slice(slash + 1);
  }

  function dirname(path) {
    const value = String(path || "");
    const slash = value.lastIndexOf("/");
    return slash < 0 ? "" : value.slice(0, slash);
  }

  function statusClass(character) {
    switch (character) {
      case "A":
      case "?":
        return "gt-st-add";
      case "D":
        return "gt-st-del";
      case "U":
        return "gt-st-untracked";
      case "M":
      case "R":
      case "C":
      case "T":
      default:
        return "gt-st-mod";
    }
  }

  function statusGlyph(character) {
    const value = String(character || "").trim().charAt(0).toUpperCase();
    return value || "?";
  }

  function formatLogDate(value) {
    if (value == null || value === "") return "";
    const numeric = typeof value === "number" ? value : Date.parse(String(value));
    if (!Number.isFinite(numeric)) return String(value).slice(0, 22);
    const date = new Date(numeric);
    if (Number.isNaN(date.getTime())) return String(value).slice(0, 22);
    const iso = date.toISOString();
    return iso.slice(0, 10) + " " + iso.slice(11, 16);
  }

  IDE.modules.git = {
    init(runtime) {
      const ui = (runtime && runtime.ui) || window.UI || {};
      const el = ui.el;
      const host = document.getElementById("ideGitPane");

      if (!host || typeof el !== "function") {
        if (window.console && console.warn) {
          console.warn("[ide] git: missing #ideGitPane host or window.UI.el");
        }
        return { refresh() {}, status() {}, activate() {}, deactivate() {}, destroy() {} };
      }

      const state = {
        runtime,
        host,
        ui,
        status: null,        // normalised gitStatus result
        rpcError: "",
        errorMessage: "",    // banner text (status.error or last action failure)
        loading: false,
        actionBusy: false,
        ticket: 0,
        changeTimer: 0,
        branches: [],
        currentBranch: "",
        branchSignature: null,
        commits: [],
        historyOpen: false,
        lastRefreshAt: 0,
        /* RUN CHECKPOINTS — saved per-run shadow versions (.clasp/checkpoints). */
        checkpointsOpen: true,
        checkpoints: null,            // { entries, total, truncated } | null
        checkpointsLoading: false,
        checkpointsError: "",         // inline banner text
        checkpointsUnavailable: false,
        checkpointsUnavailableReason: "",
        checkpointsTicket: 0,
        checkpointsTimer: 0,
        lastCheckpointsRefreshAt: 0,
        checkpointsExpanded: new Set(),   // runIds with the file list open
        checkpointTextCache: new Map(),   // runId\0path -> { beforeText, truncated, binary }
        checkpointBusyPaths: new Set(),   // runId\0path currently fetching
        checkpointRestoring: false,
        els: {},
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
            state.ui.notify(String(message), opts || { title: "Git" });
          }
        } catch {
          /* notifications must not break the pane */
        }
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

      function inputDialog(opts) {
        return new Promise((resolve) => {
          try {
            if (state.ui && typeof state.ui.textInputDialog === "function") {
              state.ui.textInputDialog(opts).then(
                (value) => resolve(value == null ? null : String(value)),
                () => resolve(null),
              );
              return;
            }
            resolve(null);
          } catch {
            resolve(null);
          }
        });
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

      function editorApi() {
        return state.runtime && state.runtime.mods ? state.runtime.mods.editor : null;
      }

      /* ------------------- run checkpoint helpers -------------------- */
      function numberOr(value, fallback) {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : fallback;
      }

      /** "3M AGO" / "2D AGO" / date — updatedAt may be epoch ms, epoch s or ISO. */
      function formatRelativeTime(value) {
        if (value == null || value === "") return "UNKNOWN TIME";
        let ms = typeof value === "number" ? value : Date.parse(String(value));
        if (!Number.isFinite(ms)) return String(value).slice(0, 19);
        if (ms < 1e12) ms *= 1000; // epoch seconds
        const delta = Date.now() - ms;
        if (!Number.isFinite(delta) || delta < 0) return "JUST NOW";
        const seconds = Math.floor(delta / 1000);
        if (seconds < 45) return "JUST NOW";
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return minutes + "M AGO";
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return hours + "H AGO";
        const days = Math.floor(hours / 24);
        if (days < 30) return days + "D AGO";
        return new Date(ms).toISOString().slice(0, 10);
      }

      function formatAbsoluteTime(value) {
        if (value == null || value === "") return "";
        let ms = typeof value === "number" ? value : Date.parse(String(value));
        if (!Number.isFinite(ms)) return String(value);
        if (ms < 1e12) ms *= 1000;
        const date = new Date(ms);
        if (Number.isNaN(date.getTime())) return String(value);
        return date.toISOString().slice(0, 19).replace("T", " ") + " UTC";
      }

      function formatBytes(value) {
        const bytes = Number(value);
        if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
        if (bytes < 1024) return Math.round(bytes) + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
        return (bytes / (1024 * 1024)).toFixed(1) + " MB";
      }

      function shortRunId(runId) {
        const value = String(runId || "");
        if (!value) return "\u2014";
        if (value.length <= 14) return value;
        return value.slice(0, 8) + "\u2026" + value.slice(-4);
      }

      function normaliseCheckpoints(raw) {
        const source = raw && typeof raw === "object" ? raw : {};
        const entries = [];
        for (const entry of Array.isArray(source.entries) ? source.entries : []) {
          if (!entry || typeof entry !== "object") continue;
          const runId = String(entry.runId || "");
          if (!runId) continue;
          const files = [];
          for (const file of Array.isArray(entry.files) ? entry.files : []) {
            if (!file || typeof file !== "object") continue;
            const path = String(file.path || "");
            if (!path) continue;
            files.push({
              path,
              existed: file.existed !== false,
              seq: numberOr(file.seq, 0),
              time: file.time,
            });
          }
          entries.push({
            runId,
            updatedAt: entry.updatedAt,
            fileCount: numberOr(entry.fileCount, files.length),
            restoreCount: numberOr(entry.restoreCount, 0),
            createCount: numberOr(entry.createCount, 0),
            bytes: numberOr(entry.bytes, 0),
            restorable: entry.restorable !== false,
            files,
          });
        }
        return {
          entries,
          total: Number.isFinite(Number(source.total)) ? Number(source.total) : entries.length,
          truncated: !!source.truncated,
        };
      }

      function splitTextLines(text) {
        const value = String(text == null ? "" : text);
        if (!value) return [];
        const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
        if (lines.length && lines[lines.length - 1] === "") lines.pop();
        return lines;
      }

      /** LCS line diff; null when the file pair is too large for the DP table. */
      function diffOperations(oldLines, newLines) {
        const rows = oldLines.length;
        const columns = newLines.length;
        if ((rows + 1) * (columns + 1) > 1_200_000) return null;
        const width = columns + 1;
        const table = new Uint32Array((rows + 1) * width);
        for (let row = rows - 1; row >= 0; row -= 1) {
          for (let column = columns - 1; column >= 0; column -= 1) {
            table[row * width + column] = oldLines[row] === newLines[column]
              ? table[(row + 1) * width + column + 1] + 1
              : Math.max(table[(row + 1) * width + column], table[row * width + column + 1]);
          }
        }
        const operations = [];
        let row = 0;
        let column = 0;
        while (row < rows && column < columns) {
          if (oldLines[row] === newLines[column]) {
            operations.push({ type: "=", line: oldLines[row] });
            row += 1;
            column += 1;
          } else if (table[(row + 1) * width + column] >= table[row * width + column + 1]) {
            operations.push({ type: "-", line: oldLines[row] });
            row += 1;
          } else {
            operations.push({ type: "+", line: newLines[column] });
            column += 1;
          }
        }
        while (row < rows) { operations.push({ type: "-", line: oldLines[row] }); row += 1; }
        while (column < columns) { operations.push({ type: "+", line: newLines[column] }); column += 1; }
        return operations;
      }

      function hunkRanges(operations, context) {
        const changed = [];
        for (let index = 0; index < operations.length; index += 1) {
          if (operations[index].type !== "=") changed.push(index);
        }
        if (!changed.length) return [];
        const ranges = [];
        let start = Math.max(0, changed[0] - context);
        let end = Math.min(operations.length - 1, changed[0] + context);
        for (let index = 1; index < changed.length; index += 1) {
          const from = Math.max(0, changed[index] - context);
          const to = Math.min(operations.length - 1, changed[index] + context);
          if (from <= end + 1) end = Math.max(end, to);
          else { ranges.push([start, end]); start = from; end = to; }
        }
        ranges.push([start, end]);
        return ranges;
      }

      /** Simple unified diff: saved pre-run snapshot (a) vs current file (b). */
      function buildSavedDiff(runId, path, beforeText, currentText, options) {
        const opts = options || {};
        const savedLines = splitTextLines(beforeText);
        const currentMissing = currentText == null;
        const currentLines = currentMissing ? [] : splitTextLines(currentText);
        const out = [
          "--- a/" + path + "\t(saved pre-run snapshot \u00b7 run " + runId + ")",
          "+++ b/" + path + "\t(" + (currentMissing ? "current file no longer exists" : "current working file") + ")",
        ];
        if (opts.savedTruncated) out.push(CHECKPOINTS_DIFF_NOTE_PREFIX + "saved snapshot was truncated by CLASP");
        if (opts.currentNote) out.push(CHECKPOINTS_DIFF_NOTE_PREFIX + String(opts.currentNote));

        const operations = diffOperations(savedLines, currentLines);
        if (!operations) {
          /* Too large for an LCS table: whole-file replacement form, capped. */
          const sideCap = 900;
          const oldCount = savedLines.length;
          const newCount = currentLines.length;
          out.push("@@ -1," + oldCount + " +1," + newCount + " @@");
          for (const line of savedLines.slice(0, sideCap)) out.push("-" + line);
          if (oldCount > sideCap) {
            out.push(CHECKPOINTS_DIFF_NOTE_PREFIX + (oldCount - sideCap) + " saved lines suppressed (file too large for a line diff)");
          }
          for (const line of currentLines.slice(0, sideCap)) out.push("+" + line);
          if (newCount > sideCap) {
            out.push(CHECKPOINTS_DIFF_NOTE_PREFIX + (newCount - sideCap) + " current lines suppressed (file too large for a line diff)");
          }
          const clipped = out.slice(0, CHECKPOINTS_DIFF_MAX_LINES);
          if (out.length > clipped.length) {
            clipped.push(CHECKPOINTS_DIFF_NOTE_PREFIX + "diff truncated at " + CHECKPOINTS_DIFF_MAX_LINES + " lines");
          }
          return clipped.join("\n");
        }

        const ranges = hunkRanges(operations, 3);
        if (!ranges.length) {
          out.push("@@ -1,1 +1,1 @@");
          out.push(CHECKPOINTS_DIFF_NOTE_PREFIX + "saved snapshot is identical to the current file");
          return out.join("\n");
        }

        let oldLine = 1;
        let newLine = 1;
        for (let index = 0; index < ranges[0][0]; index += 1) {
          if (operations[index].type === "=" || operations[index].type === "-") oldLine += 1;
          if (operations[index].type === "=" || operations[index].type === "+") newLine += 1;
        }
        for (const [start, end] of ranges) {
          let oldCount = 0;
          let newCount = 0;
          for (let index = start; index <= end; index += 1) {
            if (operations[index].type === "=" || operations[index].type === "-") oldCount += 1;
            if (operations[index].type === "=" || operations[index].type === "+") newCount += 1;
          }
          const oldStart = oldCount === 0 ? Math.max(0, oldLine - 1) : oldLine;
          const newStart = newCount === 0 ? Math.max(0, newLine - 1) : newLine;
          out.push("@@ -" + oldStart + "," + oldCount + " +" + newStart + "," + newCount + " @@");
          for (let index = start; index <= end; index += 1) {
            const operation = operations[index];
            out.push((operation.type === "=" ? " " : operation.type) + operation.line);
          }
          for (let index = start; index <= end; index += 1) {
            if (operations[index].type === "=" || operations[index].type === "-") oldLine += 1;
            if (operations[index].type === "=" || operations[index].type === "+") newLine += 1;
          }
        }
        if (out.length > CHECKPOINTS_DIFF_MAX_LINES) {
          const clipped = out.slice(0, CHECKPOINTS_DIFF_MAX_LINES);
          clipped.push(CHECKPOINTS_DIFF_NOTE_PREFIX + "diff truncated at " + CHECKPOINTS_DIFF_MAX_LINES + " lines");
          return clipped.join("\n");
        }
        return out.join("\n");
      }

      /* ------------------------- normalisation ------------------------ */
      function normaliseStatus(raw) {
        const source = raw && typeof raw === "object" ? raw : {};
        const files = Array.isArray(source.files) ? source.files : [];
        const normalisedFiles = [];
        for (const file of files) {
          if (!file || typeof file !== "object") continue;
          const path = String(file.path || "");
          if (!path) continue;
          const indexChar = String(file.index == null ? "" : file.index).slice(0, 1);
          const workChar = String(file.worktree == null ? "" : file.worktree).slice(0, 1);
          const status = String(file.status || workChar || indexChar || "?").slice(0, 1);
          const staged = typeof file.staged === "boolean"
            ? file.staged
            : !!indexChar && indexChar !== " " && indexChar !== "?";
          normalisedFiles.push({
            path,
            status,
            staged,
            indexChar,
            workChar,
            origPath: file.origPath ? String(file.origPath) : "",
            untracked: status === "?" || workChar === "?" || indexChar === "?",
          });
        }
        const ahead = Number(source.ahead);
        const behind = Number(source.behind);
        return {
          isRepo: !!source.isRepo,
          branch: String(source.branch || ""),
          ahead: Number.isFinite(ahead) ? ahead : 0,
          behind: Number.isFinite(behind) ? behind : 0,
          files: normalisedFiles,
          error: source.error ? String(source.error) : "",
        };
      }

      function stagedFiles() {
        if (!state.status || !state.status.isRepo) return [];
        return state.status.files.filter((file) => file.staged);
      }

      function changedFiles() {
        if (!state.status || !state.status.isRepo) return [];
        return state.status.files.filter((file) => !file.staged);
      }

      /* ------------------------------ DOM ----------------------------- */
      function buildShell() {
        const refreshButton = el("button", {
          class: "gt-btn gt-refresh",
          type: "button",
          title: "Refresh source control",
          "aria-label": "Refresh source control",
        }, "\u27f3");
        refreshButton.addEventListener("click", () => {
          void refresh();
        });

        const branchName = el("span", { class: "gt-branch" }, "\u2014");
        const ahead = el("span", { class: "gt-ahead", hidden: true }, "");
        const behind = el("span", { class: "gt-behind", hidden: true }, "");
        const branchSelect = el("select", {
          class: "gt-branch-select",
          "aria-label": "Switch branch",
          title: "Switch branch",
          hidden: true,
        });
        branchSelect.addEventListener("change", () => {
          const next = String(branchSelect.value || "");
          const current = state.currentBranch || (state.status && state.status.branch) || "";
          if (!next || next === current) return;
          void checkoutBranch(next, false);
        });
        const createBranch = el("button", {
          class: "gt-btn gt-branch-create",
          type: "button",
          title: "Create branch",
          "aria-label": "Create branch",
        }, "+");
        createBranch.addEventListener("click", () => {
          void promptCreateBranch();
        });

        const head = el("div", { class: "gt-head" },
          el("div", { class: "gt-head-top" },
            el("span", { class: "gt-title-lbl" }, "SOURCE CONTROL"),
            el("div", { class: "gt-head-actions" }, refreshButton)),
          el("div", { class: "gt-branch-row" },
            branchName, ahead, behind,
            el("span", { class: "gt-branch-spacer", "aria-hidden": "true" }),
            branchSelect, createBranch));

        const errorEl = el("div", { class: "gt-error", role: "alert", hidden: true });
        const emptyEl = el("div", { class: "gt-empty", role: "status", hidden: true });
        const sectionsEl = el("div", { class: "gt-sections" });

        const msgEl = el("textarea", {
          class: "gt-msg",
          rows: "3",
          placeholder: "COMMIT MESSAGE (Ctrl+Enter to commit)",
          "aria-label": "Commit message",
          spellcheck: "false",
        });
        msgEl.addEventListener("input", () => {
          updateCommitState();
        });
        msgEl.addEventListener("keydown", (event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            void commit();
          }
        });
        const commitHint = el("span", { class: "gt-commit-hint" }, "STAGE FILES TO COMMIT");
        const commitBtn = el("button", {
          class: "gt-btn gt-btn-primary gt-commit-btn",
          type: "button",
          disabled: true,
          title: "Commit staged changes",
        }, "COMMIT");
        commitBtn.addEventListener("click", () => {
          void commit();
        });
        const commitEl = el("div", { class: "gt-commit" },
          el("div", { class: "gt-sec-hd gt-commit-hd" },
            el("span", { class: "gt-sec-title" }, "COMMIT"),
            el("span", { class: "gt-sec-count" }, "STAGED")),
          msgEl,
          el("div", { class: "gt-commit-row" }, commitHint, commitBtn));

        const historyChev = el("span", { class: "gt-sec-chev", "aria-hidden": "true" }, "\u25b8");
        const historyHead = el("button", {
          class: "gt-sec-hd gt-history-head",
          type: "button",
          "aria-expanded": "false",
          title: "Toggle commit history",
        },
          historyChev,
          el("span", { class: "gt-sec-title" }, "HISTORY"),
          el("span", { class: "gt-sec-count gt-history-count" }, "0"));
        const historyBody = el("div", { class: "gt-history-body", role: "list", hidden: true });
        historyHead.addEventListener("click", () => {
          state.historyOpen = !state.historyOpen;
          renderHistory();
        });
        const historyEl = el("div", { class: "gt-history" }, historyHead, historyBody);

        /* RUN CHECKPOINTS — independent of git: lives below the git body so it
           is visible even when the workspace is not a repository. */
        const checkpointsChev = el("span", { class: "gt-sec-chev gt-checkpoints-chev", "aria-hidden": "true" }, "\u25be");
        const checkpointsCount = el("span", { class: "gt-sec-count gt-checkpoints-count" }, "0");
        const checkpointsHead = el("button", {
          class: "gt-sec-hd gt-checkpoints-head",
          type: "button",
          "aria-expanded": "true",
          title: "Toggle saved run checkpoints",
        },
          checkpointsChev,
          el("span", { class: "gt-sec-title gt-checkpoints-title" }, "RUN CHECKPOINTS"),
          checkpointsCount);
        const checkpointsRefresh = el("button", {
          class: "gt-btn gt-cp-refresh",
          type: "button",
          title: "Refresh saved run checkpoints",
          "aria-label": "Refresh saved run checkpoints",
        }, "\u27f3");
        checkpointsRefresh.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void refreshCheckpoints();
        });
        checkpointsHead.addEventListener("click", () => {
          state.checkpointsOpen = !state.checkpointsOpen;
          renderCheckpoints();
        });
        const checkpointsBody = el("div", {
          class: "gt-checkpoints-body",
          role: "region",
          "aria-label": "Saved run checkpoints",
        });
        const checkpointsEl = el("section", {
          class: "gt-checkpoints",
          "aria-label": "Run checkpoints",
        },
          el("div", { class: "gt-cp-header" }, checkpointsHead, checkpointsRefresh),
          checkpointsBody);

        const body = el("div", { class: "gt-body" }, sectionsEl, commitEl, historyEl);
        const shell = el("div", { class: "gt-shell" }, head, errorEl, emptyEl, body, checkpointsEl);
        host.replaceChildren(shell);

        state.els = {
          refreshButton,
          branchName,
          ahead,
          behind,
          branchSelect,
          createBranch,
          errorEl,
          emptyEl,
          sectionsEl,
          msgEl,
          commitHint,
          commitBtn,
          commitEl,
          body,
          historyChev,
          historyHead,
          historyBody,
          historyCount: historyHead.querySelector(".gt-history-count"),
          checkpointsEl,
          checkpointsHead,
          checkpointsChev,
          checkpointsCount,
          checkpointsRefresh,
          checkpointsBody,
        };
      }

      /* ---------------------------- rendering ------------------------- */
      function updateRefreshButton() {
        const button = state.els.refreshButton;
        if (!button) return;
        button.disabled = state.loading || state.actionBusy;
        button.textContent = state.loading ? "\u2026" : "\u27f3";
      }

      function updateBranchSelect() {
        const select = state.els.branchSelect;
        if (!select) return;
        const status = state.status;
        const isRepo = !!(status && status.isRepo);
        select.hidden = !isRepo;
        if (!isRepo) {
          select.disabled = true;
          return;
        }
        const current = state.currentBranch || status.branch || "";
        const branches = state.branches.length
          ? state.branches.slice()
          : (current ? [current] : []);
        if (current && !branches.includes(current)) branches.unshift(current);
        const signature = current + "\u0000" + branches.join("\u0000");
        select.disabled = state.actionBusy;
        if (state.branchSignature !== signature) {
          state.branchSignature = signature;
          select.replaceChildren(...branches.map((branch) => el("option", {
            value: branch,
            selected: branch === current ? true : undefined,
          }, branch)));
          select.value = current || (branches[0] || "");
        } else if (select.value !== current) {
          select.value = current;
        }
      }

      function updateCommitState() {
        const isRepo = !!(state.status && state.status.isRepo);
        const staged = stagedFiles().length;
        const hasMessage = String(state.els.msgEl ? state.els.msgEl.value : "").trim().length > 0;
        if (state.els.commitBtn) {
          state.els.commitBtn.disabled = !isRepo || staged === 0 || !hasMessage || state.actionBusy;
        }
        if (state.els.commitHint) {
          state.els.commitHint.textContent = staged > 0
            ? "STAGED: " + staged
            : "STAGE FILES TO COMMIT";
        }
      }

      function rowAction(label, title, className, handler) {
        const button = el("button", {
          class: "gt-row-btn " + className,
          type: "button",
          title,
          "aria-label": title,
          disabled: state.actionBusy ? true : undefined,
        }, label);
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (state.actionBusy) return;
          void handler();
        });
        return button;
      }

      function fileRow(file, section) {
        const staged = section === "staged";
        const dir = dirname(file.path);
        const name = basename(file.path);
        const statusChip = el("span", {
          class: "gt-st " + statusClass(file.status),
          title: "git status: " + statusGlyph(file.status),
        }, statusGlyph(file.status));
        const nameEl = el("span", { class: "gt-name" }, name);
        const dirEl = dir ? el("span", { class: "gt-dir" }, dir) : null;
        const actions = el("span", { class: "gt-file-actions" });
        if (staged) {
          actions.append(rowAction("\u2212", "Unstage " + file.path, "gt-row-unstage", () => {
            return runAction("Unstage", () => ideRpc("gitUnstage", { paths: [file.path] }));
          }));
        } else {
          actions.append(rowAction("+", "Stage " + file.path, "gt-row-stage", () => {
            return runAction("Stage", () => ideRpc("gitStage", { paths: [file.path] }));
          }));
          actions.append(rowAction("\u00d7", "Discard changes in " + file.path, "gt-row-discard", () => {
            return discard(file);
          }));
        }

        const row = el("div", {
          class: "gt-file" + (file.untracked ? " is-untracked" : ""),
          role: "listitem",
          tabindex: "0",
          title: file.path + (file.origPath ? " (from " + file.origPath + ")" : "") + " \u00b7 " + statusGlyph(file.status),
          dataset: { path: file.path },
        },
          statusChip,
          el("span", { class: "gt-file-main" }, nameEl, dirEl),
          actions);

        row.addEventListener("click", (event) => {
          if (event.target && event.target.closest && event.target.closest(".gt-row-btn")) return;
          void openDiff(file, staged);
        });
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void openDiff(file, staged);
          }
        });
        return row;
      }

      function sectionBlock(title, files, section, extraAction) {
        const header = el("div", { class: "gt-sec-hd" },
          el("span", { class: "gt-sec-title" }, title),
          el("span", { class: "gt-sec-count" }, String(files.length)),
          extraAction || null);
        const rows = el("div", { class: "gt-rows", role: "list", "aria-label": title });
        if (!files.length) {
          rows.append(el("div", { class: "gt-none" },
            section === "staged" ? "NO STAGED CHANGES" : "NO UNSTAGED CHANGES"));
        } else {
          for (const file of files) rows.append(fileRow(file, section));
        }
        return el("section", { class: "gt-sec gt-sec-" + section }, header, rows);
      }

      function renderSections() {
        const staged = stagedFiles();
        const changed = changedFiles();
        const stageAll = el("button", {
          class: "gt-btn gt-stage-all",
          type: "button",
          title: "Stage every unstaged file",
          disabled: !changed.length || state.actionBusy ? true : undefined,
        }, "STAGE ALL");
        stageAll.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void stageAllFiles();
        });
        state.els.sectionsEl.replaceChildren(
          sectionBlock("STAGED", staged, "staged"),
          sectionBlock("CHANGES", changed, "changes", stageAll),
        );
      }

      function renderHistory() {
        const chevron = state.els.historyChev;
        const head = state.els.historyHead;
        const body = state.els.historyBody;
        if (!state.els.historyCount) return;
        state.els.historyCount.textContent = String(state.commits.length);
        if (chevron) chevron.textContent = state.historyOpen ? "\u25be" : "\u25b8";
        if (head) head.setAttribute("aria-expanded", state.historyOpen ? "true" : "false");
        if (body) body.hidden = !state.historyOpen;
        if (!state.historyOpen) {
          if (body) body.replaceChildren();
          return;
        }
        if (!state.commits.length) {
          body.replaceChildren(el("div", { class: "gt-none" }, "NO COMMITS YET"));
          return;
        }
        const rows = state.commits.slice(0, LOG_LIMIT).map((commit) => {
          const hash = String(commit.hash || "");
          const short = String(commit.short || hash.slice(0, 7));
          const row = el("button", {
            class: "gt-commit-row-item",
            type: "button",
            title: "Copy " + (hash || short) + "\n" + String(commit.subject || ""),
            role: "listitem",
          },
            el("span", { class: "gt-sha" }, short),
            el("span", { class: "gt-subject" }, String(commit.subject || "(no subject)")),
            el("span", { class: "gt-date" }, formatLogDate(commit.date)));
          row.addEventListener("click", () => {
            void clipboardWrite(hash || short).then((copied) => {
              if (copied) notify("COPIED " + (hash || short), { title: "Git" });
              else notify("Clipboard unavailable", { tone: "error" });
            });
          });
          return row;
        });
        body.replaceChildren(...rows);
      }

      /* --------------------- run checkpoints (UI) --------------------- */
      function checkpointNote(kicker, message, actionLabel, action) {
        const kids = [
          el("span", { class: "gt-cp-note-k" }, kicker),
          el("p", { class: "gt-cp-note-msg" }, message),
        ];
        if (actionLabel && typeof action === "function") {
          const button = el("button", { class: "gt-btn gt-cp-retry", type: "button" }, actionLabel);
          button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            void action();
          });
          kids.push(button);
        }
        return el("div", { class: "gt-cp-note" }, ...kids);
      }

      function checkpointBanner(message) {
        return el("div", { class: "gt-cp-error", role: "alert" },
          el("span", { class: "gt-cp-error-text" }, message));
      }

      function checkpointFileList(entry) {
        const list = el("div", { class: "gt-checkpoint-files", role: "list" });
        if (!entry.files.length) {
          list.append(el("div", { class: "gt-cp-muted" }, "NO SAVED FILE PATHS REPORTED"));
          return list;
        }
        const shown = entry.files.slice(0, CHECKPOINTS_FILE_LIST_CAP);
        for (const file of shown) {
          const key = entry.runId + "\u0000" + file.path;
          const busy = state.checkpointBusyPaths.has(key);
          const pathButton = el("button", {
            class: "gt-checkpoint-path" + (file.existed ? "" : " is-created"),
            type: "button",
            role: "listitem",
            title: file.path + (file.existed
              ? " \u2014 click for saved-vs-current diff"
              : " \u2014 created by this run (no earlier saved version)"),
            disabled: busy ? true : undefined,
            dataset: { path: file.path, runId: entry.runId },
          },
            el("span", {
              class: "gt-cp-path-state " + (file.existed ? "gt-cp-mod" : "gt-cp-add"),
              title: file.existed ? "existed before the run" : "created by the run",
            }, file.existed ? "M" : "+"),
            el("span", { class: "gt-cp-path-name" }, file.path),
            busy ? el("span", { class: "gt-cp-busy", "aria-hidden": "true" }, "\u2026") : null);
          pathButton.addEventListener("click", () => {
            void openSavedFile(entry, file);
          });
          list.append(pathButton);
        }
        if (entry.files.length > shown.length) {
          list.append(el("div", { class: "gt-cp-trunc" },
            "+" + (entry.files.length - shown.length) + " MORE SAVED PATHS"));
        }
        return list;
      }

      function checkpointRow(entry) {
        const expanded = state.checkpointsExpanded.has(entry.runId);
        const restoring = state.checkpointRestoring;
        const expandButton = el("button", {
          class: "gt-btn gt-checkpoint-expand",
          type: "button",
          "aria-expanded": expanded ? "true" : "false",
          title: expanded ? "Hide saved files" : "Show saved files",
          "aria-label": expanded ? "Hide saved files" : "Show saved files",
        }, expanded ? "\u25be" : "\u25b8");
        expandButton.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (state.checkpointsExpanded.has(entry.runId)) state.checkpointsExpanded.delete(entry.runId);
          else state.checkpointsExpanded.add(entry.runId);
          renderCheckpoints();
        });

        const meta = el("span", { class: "gt-checkpoint-meta" },
          el("span", { class: "gt-cp-badge" }, entry.fileCount + (entry.fileCount === 1 ? " FILE" : " FILES")));
        if (entry.fileCount > 0) {
          meta.append(
            el("span", { class: "gt-cp-badge gt-cp-add", title: "files created by this run" }, "+" + entry.createCount),
            el("span", { class: "gt-cp-badge gt-cp-del", title: "files restored to their pre-run version" }, "\u2212" + entry.restoreCount));
        } else {
          meta.append(el("span", { class: "gt-cp-muted" }, "NO FILE CHANGES"));
        }
        meta.append(el("span", { class: "gt-checkpoint-bytes", title: "snapshot size" }, formatBytes(entry.bytes)));

        const restoreButton = el("button", {
          class: "gt-btn gt-btn-primary gt-checkpoint-restore",
          type: "button",
          title: entry.restorable
            ? "Restore this run's files to their pre-run version (safety snapshot first)"
            : "This checkpoint cannot be restored",
          disabled: !entry.restorable || restoring ? true : undefined,
          dataset: { runId: entry.runId },
        }, restoring ? "\u2026" : "RESTORE");
        restoreButton.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void restoreCheckpoint(entry);
        });

        const row = el("div", {
          class: "gt-checkpoint-row" + (expanded ? " is-expanded" : "") + (restoring ? " is-busy" : ""),
          role: "group",
          dataset: { runId: entry.runId },
          title: entry.runId,
        },
          el("div", { class: "gt-checkpoint-main" },
            expandButton,
            el("span", {
              class: "gt-checkpoint-time",
              title: formatAbsoluteTime(entry.updatedAt),
            }, formatRelativeTime(entry.updatedAt)),
            el("span", { class: "gt-checkpoint-id", title: entry.runId }, shortRunId(entry.runId)),
            meta,
            el("span", { class: "gt-checkpoint-spacer", "aria-hidden": "true" }),
            restoreButton),
          expanded ? checkpointFileList(entry) : null);
        return row;
      }

      function renderCheckpoints() {
        const els = state.els;
        if (!els.checkpointsBody) return;
        if (els.checkpointsCount) {
          const count = state.checkpoints ? state.checkpoints.total : 0;
          els.checkpointsCount.textContent = String(count);
        }
        if (els.checkpointsHead) {
          els.checkpointsHead.setAttribute("aria-expanded", state.checkpointsOpen ? "true" : "false");
        }
        if (els.checkpointsChev) {
          els.checkpointsChev.textContent = state.checkpointsOpen ? "\u25be" : "\u25b8";
        }
        if (els.checkpointsRefresh) {
          els.checkpointsRefresh.disabled = state.checkpointsLoading;
          els.checkpointsRefresh.textContent = state.checkpointsLoading ? "\u2026" : "\u27f3";
        }
        els.checkpointsBody.hidden = !state.checkpointsOpen;
        if (!state.checkpointsOpen) return;

        const nodes = [el("p", { class: "gt-cp-explainer" }, CHECKPOINTS_EXPLAINER)];
        if (state.checkpointsError) nodes.push(checkpointBanner(state.checkpointsError));

        if (state.checkpointsUnavailable) {
          nodes.push(checkpointNote(
            "CHECKPOINTS UNAVAILABLE",
            (state.checkpointsUnavailableReason || "The IDE backend did not provide checkpoint data.") +
            " Rebuild the app to enable saved run versions.",
            "RETRY",
            () => refreshCheckpoints(),
          ));
        } else if (!state.checkpoints && state.checkpointsLoading) {
          nodes.push(checkpointNote("LOADING CHECKPOINTS", "Reading saved run versions from .clasp/checkpoints\u2026"));
        } else if (!state.checkpoints) {
          nodes.push(checkpointNote("RUN CHECKPOINTS", "Saved run versions are not loaded yet."));
        } else if (!state.checkpoints.entries.length) {
          nodes.push(checkpointNote(
            "NO RUN CHECKPOINTS YET",
            "CLASP records them when an agent run edits files.",
          ));
        } else {
          for (const entry of state.checkpoints.entries) nodes.push(checkpointRow(entry));
          if (state.checkpoints.truncated) {
            nodes.push(el("div", { class: "gt-cp-trunc" },
              "SHOWING FIRST " + state.checkpoints.entries.length + " OF " + state.checkpoints.total + " RUN CHECKPOINTS"));
          }
        }
        els.checkpointsBody.replaceChildren(...nodes);
      }

      async function refreshCheckpoints() {
        if (!state.els.checkpointsBody) return;
        const token = ++state.checkpointsTicket;
        state.checkpointsLoading = true;
        state.lastCheckpointsRefreshAt = Date.now();
        renderCheckpoints();
        try {
          const raw = await ideRpc("ideCheckpoints");
          if (token !== state.checkpointsTicket) return;
          state.checkpoints = normaliseCheckpoints(raw);
          state.checkpointsUnavailable = false;
          state.checkpointsUnavailableReason = "";
          state.checkpointsError = "";
        } catch (error) {
          if (token !== state.checkpointsTicket) return;
          if (state.checkpoints) {
            state.checkpointsError = "Checkpoints refresh failed: " + messageOf(error);
          } else {
            state.checkpointsUnavailable = true;
            state.checkpointsUnavailableReason = messageOf(error);
          }
        } finally {
          if (token === state.checkpointsTicket) {
            state.checkpointsLoading = false;
            renderCheckpoints();
          }
        }
      }

      function scheduleCheckpointsRefresh(delay) {
        if (state.checkpointsTimer) window.clearTimeout(state.checkpointsTimer);
        state.checkpointsTimer = window.setTimeout(() => {
          state.checkpointsTimer = 0;
          void refreshCheckpoints();
        }, delay == null ? CHECKPOINTS_DEBOUNCE_MS : delay);
      }

      /** Click on a saved path: fetch saved text + current text, open a diff tab. */
      async function openSavedFile(entry, file) {
        const editor = editorApi();
        if (!editor || typeof editor.openDiff !== "function") {
          notify("Editor module unavailable", { title: "Checkpoints", tone: "error" });
          return;
        }
        const key = entry.runId + "\u0000" + file.path;
        if (state.checkpointBusyPaths.has(key)) return;
        const cached = state.checkpointTextCache.get(key);
        if (cached && cached.binary) {
          notify(file.path + " is binary \u2014 no text preview", { title: "Checkpoints" });
          return;
        }
        if (cached && cached.beforeText == null) {
          notify("No earlier saved version of " + file.path + " \u2014 the run created it", { title: "Checkpoints" });
          return;
        }
        state.checkpointBusyPaths.add(key);
        renderCheckpoints();
        try {
          const saved = cached || await ideRpc("ideCheckpointEntry", { runId: entry.runId, path: file.path });
          if (saved && saved.binary) {
            state.checkpointTextCache.set(key, { binary: true, beforeText: null });
            notify(file.path + " is binary \u2014 no saved text preview", { title: "Checkpoints" });
            return;
          }
          const beforeText = saved && typeof saved.beforeText === "string" ? saved.beforeText : null;
          const savedTruncated = !!(saved && saved.truncated);
          state.checkpointTextCache.set(key, { beforeText, truncated: savedTruncated, binary: false });
          if (beforeText == null) {
            notify("No earlier saved version of " + file.path + " \u2014 the run created it", { title: "Checkpoints" });
            return;
          }
          let currentText = null;
          let currentNote = "";
          try {
            const current = await ideRpc("readFile", { path: file.path });
            if (current && current.binary) {
              notify(file.path + " is binary now \u2014 cannot build a text diff", { title: "Checkpoints" });
              return;
            }
            if (current && current.tooLarge) {
              notify(file.path + " is too large to diff (saved snapshot shown alone)", { title: "Checkpoints" });
              currentNote = "current file is too large to diff";
            } else if (current && typeof current.text === "string") {
              currentText = current.text;
            } else {
              currentNote = "current file content unavailable";
            }
          } catch (error) {
            currentNote = "current file could not be read (" + messageOf(error) + ") \u2014 showing saved removal only";
          }
          const diffText = buildSavedDiff(entry.runId, file.path, beforeText, currentText, {
            savedTruncated,
            currentNote,
          });
          editor.openDiff({
            title: "SAVED \u00b7 " + file.path + " \u00b7 " + entry.runId,
            path: file.path,
            diffText,
          });
        } catch (error) {
          state.checkpointsError = "Saved snapshot unavailable: " + messageOf(error);
          renderCheckpoints();
          notify(state.checkpointsError, { title: "Checkpoints", tone: "error" });
        } finally {
          state.checkpointBusyPaths.delete(key);
          renderCheckpoints();
        }
      }

      /** One-click rollback: confirm, call ideRestoreCheckpoint, refresh both lists. */
      async function restoreCheckpoint(entry) {
        if (!entry || state.checkpointRestoring) return false;
        if (!entry.restorable) {
          notify("This checkpoint cannot be restored", { title: "Checkpoints", tone: "error" });
          return false;
        }
        const paths = entry.files.map((file) => file.path);
        const shown = paths.slice(0, CHECKPOINTS_CONFIRM_PATHS);
        const hiddenCount = paths.length - shown.length;
        const affected = shown.length
          ? shown.join("\n") + (hiddenCount > 0 ? "\n\u2026and " + hiddenCount + " more" : "")
          : entry.fileCount + " file(s) changed by this run (paths not reported)";
        const confirmed = await confirmDialog({
          title: "Restore run checkpoint",
          message: "Restore " + entry.fileCount + (entry.fileCount === 1 ? " file" : " files") +
            " from run " + shortRunId(entry.runId) + " (" + formatRelativeTime(entry.updatedAt).toLowerCase() + ")?\n\n" +
            affected +
            "\n\nA safety snapshot is taken first. Your git commits and history are untouched.",
          confirmLabel: "RESTORE",
          danger: true,
        });
        if (!confirmed) return false;
        state.checkpointRestoring = true;
        state.checkpointsError = "";
        renderCheckpoints();
        try {
          const result = await ideRpc("ideRestoreCheckpoint", { runId: entry.runId });
          const restored = Array.isArray(result && result.restored) ? result.restored.length : 0;
          const removed = Array.isArray(result && result.removed) ? result.removed.length : 0;
          const safety = result && result.safetyRunId ? String(result.safetyRunId) : "";
          const note = result && result.note ? " " + String(result.note) : "";
          notify("RESTORED " + restored + " \u00b7 REMOVED " + removed +
            (safety ? " \u00b7 SAFETY " + shortRunId(safety) : "") + note,
          { title: "Checkpoints", tone: "ok" });
          state.checkpointTextCache.clear();
          state.checkpointsExpanded.clear();
          await Promise.all([refresh(), refreshCheckpoints()]);
          return true;
        } catch (error) {
          state.checkpointsError = "Restore failed: " + messageOf(error);
          renderCheckpoints();
          notify(state.checkpointsError, { title: "Checkpoints", tone: "error" });
          return false;
        } finally {
          state.checkpointRestoring = false;
          renderCheckpoints();
        }
      }

      /** Command target: newest restorable checkpoint. */
      async function restoreLatestCheckpoint() {
        if (!state.checkpoints) await refreshCheckpoints();
        const entries = state.checkpoints ? state.checkpoints.entries : [];
        const target = entries.find((entry) => entry.restorable);
        if (!target) {
          notify("No restorable run checkpoint", { title: "Checkpoints", tone: "error" });
          return false;
        }
        return restoreCheckpoint(target);
      }

      function emptyState(kicker, message, actionLabel, action) {
        const kids = [
          el("span", { class: "gt-empty-k" }, kicker),
          el("p", { class: "gt-empty-msg" }, message),
        ];
        if (actionLabel && typeof action === "function") {
          const button = el("button", { class: "gt-btn gt-btn-primary gt-empty-btn", type: "button" }, actionLabel);
          button.addEventListener("click", () => {
            void action();
          });
          kids.push(button);
        }
        state.els.emptyEl.replaceChildren(...kids);
      }

      function renderEmptyState() {
        const status = state.status;
        if (state.rpcError) {
          emptyState("SOURCE CONTROL ERROR", state.rpcError, "RETRY", refresh);
          return;
        }
        if (!status) {
          emptyState("SOURCE CONTROL", "Reading repository status\u2026");
          return;
        }
        if (status.error) {
          emptyState("GIT UNAVAILABLE", status.error);
          return;
        }
        emptyState(
          "NOT A GIT REPOSITORY",
          "This workspace is not a git repository yet. Initialise one to stage, commit and review changes.",
          state.actionBusy ? "" : "INIT REPOSITORY",
          async () => {
            const confirmed = await confirmDialog({
              title: "Initialise Repository",
              message: "Create a git repository in the workspace root?",
              confirmLabel: "INIT",
            });
            if (!confirmed) return;
            await runAction("Initialise", () => ideRpc("gitInit"));
          },
        );
      }

      function render() {
        const status = state.status;
        const isRepo = !!(status && status.isRepo);
        updateRefreshButton();

        if (state.els.branchName) {
          const label = isRepo ? (status.branch || "DETACHED") : "\u2014";
          state.els.branchName.textContent = label;
          state.els.branchName.title = isRepo ? "Current branch: " + label : "No repository";
        }
        const aheadCount = isRepo ? Math.max(0, Number(status.ahead) || 0) : 0;
        const behindCount = isRepo ? Math.max(0, Number(status.behind) || 0) : 0;
        if (state.els.ahead) {
          state.els.ahead.hidden = aheadCount === 0;
          state.els.ahead.textContent = "\u25b2" + aheadCount;
        }
        if (state.els.behind) {
          state.els.behind.hidden = behindCount === 0;
          state.els.behind.textContent = "\u25bc" + behindCount;
        }
        if (state.els.createBranch) state.els.createBranch.disabled = !isRepo || state.actionBusy;
        updateBranchSelect();

        if (state.els.errorEl) {
          /* A stale repo status plus a failed refresh still has to surface the
             failure; when there is no repo the empty state carries the error. */
          const showBanner = !!state.errorMessage && isRepo;
          state.els.errorEl.hidden = !showBanner;
          if (showBanner) state.els.errorEl.textContent = state.errorMessage;
        }

        if (!isRepo) {
          if (state.els.body) state.els.body.hidden = true;
          if (state.els.emptyEl) state.els.emptyEl.hidden = false;
          renderEmptyState();
          return;
        }

        if (state.els.emptyEl) state.els.emptyEl.hidden = true;
        if (state.els.body) state.els.body.hidden = false;
        renderSections();
        updateCommitState();
        renderHistory();
      }

      /* ------------------------------ data ---------------------------- */
      async function loadBranches() {
        try {
          const raw = await ideRpc("gitBranches");
          const branches = Array.isArray(raw && raw.branches)
            ? raw.branches.map((branch) => String(branch)).filter(Boolean)
            : [];
          state.branches = branches;
          state.currentBranch = String((raw && raw.current) || state.currentBranch || "");
        } catch {
          state.branches = state.currentBranch ? [state.currentBranch] : [];
        }
      }

      async function loadLog() {
        try {
          const raw = await ideRpc("gitLog", { limit: LOG_LIMIT });
          const commits = Array.isArray(raw && raw.commits) ? raw.commits : [];
          state.commits = commits.slice(0, LOG_LIMIT);
        } catch {
          state.commits = [];
        }
      }

      function updateStatusbar() {
        const status = state.status;
        let patch;
        if (status && status.isRepo) {
          patch = {
            branch: status.branch || "\u2014",
            ahead: Math.max(0, Number(status.ahead) || 0),
            behind: Math.max(0, Number(status.behind) || 0),
            /* main.js renders this as a count (`*N`), so pass the file count. */
            gitDirty: status.files.length,
          };
        } else if (status) {
          patch = { branch: "", ahead: 0, behind: 0, gitDirty: 0 };
        } else {
          return;
        }
        try {
          if (state.runtime && state.runtime.status && typeof state.runtime.status.update === "function") {
            state.runtime.status.update(patch);
          }
        } catch {
          /* statusbar is best-effort */
        }
      }

      async function refresh() {
        if (!state.host) return;
        const token = ++state.ticket;
        state.loading = true;
        updateRefreshButton();
        try {
          const raw = await ideRpc("gitStatus");
          if (token !== state.ticket) return;
          state.status = normaliseStatus(raw);
          state.rpcError = "";
          state.errorMessage = state.status.error || "";
          if (state.status.isRepo) {
            await Promise.all([loadBranches(), loadLog()]);
            if (token !== state.ticket) return;
          } else {
            state.branches = [];
            state.commits = [];
            state.currentBranch = "";
          }
          state.lastRefreshAt = Date.now();
          updateStatusbar();
          render();
        } catch (error) {
          if (token !== state.ticket) return;
          state.rpcError = messageOf(error);
          state.errorMessage = state.rpcError;
          render();
        } finally {
          if (token === state.ticket) {
            state.loading = false;
            updateRefreshButton();
          }
        }
      }

      async function runAction(label, action) {
        if (state.actionBusy) return false;
        state.actionBusy = true;
        render();
        try {
          await action();
          state.errorMessage = "";
          await refresh();
          return true;
        } catch (error) {
          state.errorMessage = label + " failed: " + messageOf(error);
          render();
          notify(state.errorMessage, { tone: "error" });
          return false;
        } finally {
          state.actionBusy = false;
          render();
        }
      }

      /* ----------------------------- actions -------------------------- */
      async function openDiff(file, staged) {
        const editor = editorApi();
        if (!editor || typeof editor.openDiff !== "function") {
          notify("Editor module unavailable", { tone: "error" });
          return;
        }
        try {
          const raw = await ideRpc("gitDiff", { path: file.path, staged: !!staged });
          if (raw && raw.binary) {
            notify(file.path + " is binary \u2014 no text diff", { title: "Git" });
            return;
          }
          const diffText = String((raw && raw.diff) || "");
          editor.openDiff({
            title: (staged ? "STAGED \u00b7 " : "WORKTREE \u00b7 ") + file.status + " " + file.path,
            path: file.path,
            diffText,
          });
        } catch (error) {
          state.errorMessage = "Diff failed: " + messageOf(error);
          render();
          notify(state.errorMessage, { tone: "error" });
        }
      }

      async function discard(file) {
        const untracked = !!file.untracked;
        const confirmed = await confirmDialog({
          title: "Discard Changes",
          message: untracked
            ? "Delete untracked file " + file.path + "?\n\nThis cannot be undone."
            : "Discard changes in " + file.path + "?\n\nThis cannot be undone.",
          confirmLabel: "DISCARD",
          danger: true,
        });
        if (!confirmed) return;
        await runAction("Discard", () => ideRpc("gitDiscard", {
          paths: [file.path],
          includeUntracked: untracked,
        }));
      }

      async function stageAllFiles() {
        const paths = changedFiles().map((file) => file.path);
        if (!paths.length) return;
        await runAction("Stage all", () => ideRpc("gitStage", { paths }));
      }

      async function commit() {
        if (state.actionBusy) return;
        const message = String(state.els.msgEl ? state.els.msgEl.value : "").trim();
        const staged = stagedFiles();
        if (!message) {
          notify("Commit message required", { tone: "error" });
          if (state.els.msgEl) state.els.msgEl.focus();
          return;
        }
        if (!staged.length) {
          notify("Stage files before committing", { tone: "error" });
          return;
        }
        await runAction("Commit", async () => {
          const result = await ideRpc("gitCommit", { message });
          if (state.els.msgEl) state.els.msgEl.value = "";
          const hash = result && result.commit && (result.commit.short || result.commit.hash);
          notify("Committed " + (hash ? hash + " " : "") + staged.length +
            (staged.length === 1 ? " file" : " files"), { title: "Git", tone: "ok" });
        });
      }

      async function checkoutBranch(branch, create) {
        const target = String(branch || "").trim();
        if (!target) return;
        const ok = await runAction(create ? "Create branch" : "Checkout", async () => {
          await ideRpc("gitCheckout", { branch: target, create: !!create });
          state.currentBranch = target;
        });
        if (!ok) {
          state.branchSignature = null;
          render();
        }
      }

      async function promptCreateBranch() {
        if (!state.status || !state.status.isRepo) return;
        const current = state.currentBranch || state.status.branch || "";
        const name = await inputDialog({
          title: "New Branch",
          message: current ? "Create and check out a branch from " + current : "Create and check out a branch",
          placeholder: "feature/branch-name",
          confirmLabel: "CREATE",
        });
        if (name == null) return;
        const branch = name.trim();
        if (!branch) return;
        if (!/^[A-Za-z0-9._\/-]+$/.test(branch) || branch.startsWith("-") || branch.includes("..")) {
          notify("Invalid branch name", { tone: "error" });
          return;
        }
        await checkoutBranch(branch, true);
      }

      /* -------------------------- event wiring ------------------------ */
      function scheduleRefresh() {
        if (state.changeTimer) window.clearTimeout(state.changeTimer);
        state.changeTimer = window.setTimeout(() => {
          state.changeTimer = 0;
          void refresh();
          scheduleCheckpointsRefresh();
        }, REFRESH_DEBOUNCE_MS);
      }

      /** A finished agent run may have written a new checkpoint journal. */
      function onRunEntry(event) {
        const detail = detailOf(event) || {};
        const entry = detail.entry;
        if (!entry || String(entry.type) !== "result") return;
        scheduleCheckpointsRefresh(400);
      }

      /* ---------------------------- public API ------------------------ */
      const api = {
        refresh() {
          return refresh();
        },
        refreshCheckpoints() {
          return refreshCheckpoints();
        },
        status() {
          if (!state.status && !state.loading) void refresh();
          return state.status;
        },
        activate() {
          if (Date.now() - state.lastRefreshAt > 1200) void refresh();
          if (Date.now() - (state.lastCheckpointsRefreshAt || 0) > 900) void refreshCheckpoints();
        },
        deactivate() {},
        destroy() {
          if (state.changeTimer) window.clearTimeout(state.changeTimer);
          if (state.checkpointsTimer) window.clearTimeout(state.checkpointsTimer);
          state.checkpointTextCache.clear();
          state.checkpointBusyPaths.clear();
          state.checkpointsExpanded.clear();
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

      buildShell();
      render();
      renderCheckpoints();

      if (state.runtime && typeof state.runtime.on === "function") {
        try {
          state.unsubs.push(state.runtime.on("git:changed", scheduleRefresh));
          state.unsubs.push(state.runtime.on("fs:changed", scheduleRefresh));
          state.unsubs.push(state.runtime.on("run:entry", onRunEntry));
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

      register({
        id: "git.refresh",
        title: "Source Control: Refresh",
        group: "GIT",
        run: () => api.refresh(),
      });
      register({
        id: "git.stageAll",
        title: "Source Control: Stage All",
        group: "GIT",
        run: () => stageAllFiles(),
      });
      register({
        id: "git.commit",
        title: "Source Control: Commit",
        group: "GIT",
        run: () => commit(),
      });
      register({
        id: "git.checkpoints.refresh",
        title: "Source Control: Refresh Run Checkpoints",
        group: "GIT",
        run: () => api.refreshCheckpoints(),
      });
      register({
        id: "git.checkpoint.restore",
        title: "Source Control: Restore Latest Run Checkpoint",
        group: "GIT",
        run: () => restoreLatestCheckpoint(),
      });
      register({
        id: "pane.git",
        title: "View: Source Control",
        group: "VIEW",
        run: () => {
          try {
            if (state.runtime && typeof state.runtime.toggleView === "function") {
              state.runtime.toggleView("git");
            }
          } catch (error) {
            notify(messageOf(error), { tone: "error" });
          }
        },
      });

      void refresh();
      void refreshCheckpoints();
      return api;
    },
  };
})();

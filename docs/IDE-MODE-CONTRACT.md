# CLASP IDE MODE — implementation contract (v1)

This document is the single source of truth for the parallel implementation of
**IDE mode**: a button that turns the CLASP desktop app into a full, VSCode-class
IDE with the CLASP agent natively integrated in the right-hand pane.

Everyone implements against this contract. Do not improvise names, DOM ids,
RPC method names, event names, or file paths. If the contract is wrong or
impossible, report it to the Lead instead of silently diverging.

---

## 0. Ownership / file scope (do not write outside your scope)

| Owner | Files |
|---|---|
| Lead | `src/renderer/index.html`, `src/renderer/app.js`, `src/renderer/ide/ide.css`, `src/renderer/ide/main.js`, `package.json`, `README.md`, docs |
| ide-backend | `src/main/ide-host.ts` (new), `src/main/preload.ts`, surgical edits in `src/main/engine-host.ts` |
| ide-editor | `src/renderer/ide/highlight.js`, `src/renderer/ide/editor.js`, `src/renderer/ide/editor.css` |
| ide-workspace | `src/renderer/ide/explorer.js`, `src/renderer/ide/search.js`, `src/renderer/ide/git.js`, `src/renderer/ide/workspace.css` |
| ide-tools | `src/renderer/ide/terminal.js`, `src/renderer/ide/palette.js`, `src/renderer/ide/tools.css` |
| ide-agent | `src/renderer/ide/agent.js`, `src/renderer/ide/agent.css` |
| ide-verify | `src/scripts/ide-shot.ts`, `docs/IDE-VERIFICATION.md` (no source fixes) |

Rules:
- **No new npm dependencies.** Everything is hand-written. The repo must stay
  install-free/offline.
- **Renderer = plain classic scripts.** No `import`/`export`, no `require`, no
  Node APIs, no `type="module"`. Each file is an IIFE:
  `(() => { "use strict"; const IDE = window.ClaspIDE = window.ClaspIDE || {}; … })();`
- The renderer runs with `contextIsolation: true, sandbox: true`. The only
  privileged surface is `window.clasp.*` (preload) plus `window.UI` helpers.
- Keep `tsc` clean (`strict`). Renderer JS is not type-checked but every file must
  pass `node --check <file>`.
- Never touch another owner's files. Cross-module needs are served by the
  `runtime` object and the event bus defined below.

---

## 1. Product shape

- A topbar button `#ideToggle` (`IDE` / `EXIT IDE`) and `Ctrl+Shift+I` toggle IDE
  mode. `document.body.classList.toggle("ide-on")`.
- In IDE mode `#body` (nav + workspace + footer) is hidden; `#ideRoot` fills the
  window below the existing 58px topbar. The topbar stays (window controls,
  project, model, CTX, STOP keep working).
- IDE mode persists in `localStorage["clasp.ide.enabled"]` (`"1"`/`"0"`).
- Layout: left icon rail (52px) · sidebar (explorer/search/git) · editor column
  (tabstrip + code editor + terminal panel + statusbar) · right agent pane
  (CLASP chat). Sidebar and agent pane are collapsible; terminal panel toggles.
- Two brutalist themes, switched by `document.body.dataset.ideTheme`:
  `"ink"` (dark, default) and `"paper"` (light). All module CSS MUST use the
  theme variables in §6 and never hard-code colors.
- Narrow windows: below 1024px `main.js` auto-collapses both side panes to
  on-demand overlay drawers (the rail re-opens them) so the editor keeps the
  full column down to the app's 880px minimum width. This is shell behaviour,
  owned by `main.js`/`ide.css`; module CSS only needs the `no-sidebar`/
  `no-agent` class states to be irrelevant to its own pane.
- `IdeHost.gitStatus` filters CLASP-owned `.clasp/…` state out of the
  source-control file list (engine bookkeeping is not a user change).

The agent pane is the reason IDE mode exists: CLASP is the AI pair programmer,
running through the **same engine session, run controller, permission dialogs
and event stream** as the existing RUN screen. No second agent loop.

---

## 2. Script loading

`src/renderer/index.html` loads, in this exact order, at the end of `<body>`:

```html
<link rel="stylesheet" href="ide/ide.css" />
<link rel="stylesheet" href="ide/editor.css" />
<link rel="stylesheet" href="ide/workspace.css" />
<link rel="stylesheet" href="ide/tools.css" />
<link rel="stylesheet" href="ide/agent.css" />
...
<script src="ide/highlight.js"></script>
<script src="ide/editor.js"></script>
<script src="ide/explorer.js"></script>
<script src="ide/search.js"></script>
<script src="ide/git.js"></script>
<script src="ide/terminal.js"></script>
<script src="ide/palette.js"></script>
<script src="ide/agent.js"></script>
<script src="ide/main.js"></script>
```

Each module file registers itself (Lead-owned `ide/bootstrap.js`, loaded before
all modules, defines `window.ClaspIDE` + `registerModule()` so load order can
never leave the namespace undefined; it is additive to the list below):

```js
(() => {
  "use strict";
  const IDE = (window.ClaspIDE = window.ClaspIDE || {});
  IDE.modules = IDE.modules || {};
  IDE.modules.editor = {
    /** Called once, when IDE mode is first enabled. Return the module's public API. */
    init(runtime) {
      // build DOM inside the host elements owned by the module (see §4)
      return { open, save, /* … */ };
    },
  };
})();
```

`main.js` calls `init(runtime)` in this order: `editor, explorer, search, git,
terminal, palette, agent`, registers each returned API at `runtime.mods.<name>`,
then emits `ide:ready`. Modules must obtain other modules lazily at event time
via `runtime.mods.<name>` (never during their own `init`).

Optional module lifecycle hooks main.js respects: `api.activate()` and
`api.deactivate()` when its sidebar view becomes active/inactive, and
`api.destroy()`.

---

## 3. `runtime` object (created by main.js, passed to every module)

```js
runtime = {
  version: 1,
  root: string,                 // absolute workspace root (for display only)
  rpc(method, params) => Promise<any>,   // → window.clasp.rpc(); rejects on {ok:false}
  ideRpc(method, params) => Promise<any>,// → window.clasp.ideRpc(); rejects on {ok:false}
  on(eventName, cb) => unsubscribe,      // EventTarget bus helpers
  emit(eventName, detail) => void,
  ui: window.UI,                // shared widgets (el, notify, dialogs, markdown, …)
  mods: {},                     // runtime.mods.editor / .explorer / .search / .git / .terminal / .palette / .agent
  overlays: {
    push(overlay) => void,      // overlay = { id, close() }  (palette/find/dialog-like)
    pop() => void,
    top() => overlay|null,
    closeTop() => boolean,      // used by Esc routing
    size() => number,
  },
  commands: {
    register(cmd) => void,      // cmd = { id, title, keybinding?, group?, run() }
    list() => cmd[],
    run(id) => Promise<boolean>,
  },
  status: {
    update(patch) => void,      // shallow merge; see §5.9
  },
  openFile(path, opts) => void, // convenience → mods.editor.open(path, opts)
  toggleView(view) => void,     // "explorer" | "search" | "git" | "agent" | "terminal" | "sidebar"
  focusAgent() => void,
};
```

Keybindings are strings like `"Ctrl+S"`, `"Ctrl+Shift+P"`, `"Ctrl+`"`,
`"F2"`. `main.js` owns the single global keydown dispatcher and only acts when
`body.ide-on`. Modules register commands instead of adding their own document
keydown listeners (except inside their own text inputs, e.g. palette navigation,
textarea editing, terminal input).

`runtime.status.update(patch)` keys (renderers should display when present):
`root`, `branch`, `ahead`, `behind`, `gitDirty`, `cursor` (`"12:4"`),
`selection` (`"3 lines"`), `language`, `indent` (`"spaces:2"`), `eol` (`"LF"`),
`encoding` (`"UTF-8"`), `agent` (`"idle" | "thinking" | "tooling" | "verifying" |
"done" | "error"`), `term` (`"ON"`/`""`), `theme`. Module code never writes into
`#ideStatusbar` directly.

---

## 4. DOM skeleton (owned by Lead, in `src/renderer/index.html`)

```html
<div id="ideRoot" hidden aria-label="CLASP IDE">
  <div class="ide-shell" id="ideShell">
    <nav class="ide-rail" id="ideRail" aria-label="IDE views">
      <div class="ide-rail-top">
        <button type="button" class="ide-rail-btn active" data-ide-view="explorer" title="Explorer (Ctrl+Shift+E)"><span class="ide-rail-ico" aria-hidden="true">▤</span><span class="ide-rail-lbl">EXPL</span></button>
        <button type="button" class="ide-rail-btn" data-ide-view="search" title="Search (Ctrl+Shift+F)"><span class="ide-rail-ico" aria-hidden="true">⌕</span><span class="ide-rail-lbl">FIND</span></button>
        <button type="button" class="ide-rail-btn" data-ide-view="git" title="Source control (Ctrl+Shift+G)"><span class="ide-rail-ico" aria-hidden="true">⑂</span><span class="ide-rail-lbl">GIT</span></button>
        <button type="button" class="ide-rail-btn" data-ide-view="agent" title="CLASP agent (Ctrl+Shift+A)"><span class="ide-rail-ico" aria-hidden="true">✳</span><span class="ide-rail-lbl">CLASP</span></button>
      </div>
      <div class="ide-rail-bottom">
        <button type="button" class="ide-rail-btn" id="ideThemeToggle" title="Toggle theme"><span class="ide-rail-ico" aria-hidden="true">◐</span><span class="ide-rail-lbl">THEME</span></button>
        <button type="button" class="ide-rail-btn" id="ideExit" title="Exit IDE (Ctrl+Shift+I)"><span class="ide-rail-ico" aria-hidden="true">⏻</span><span class="ide-rail-lbl">EXIT</span></button>
      </div>
    </nav>
    <aside class="ide-sidebar" id="ideSidebar" aria-label="Sidebar">
      <div class="ide-pane" id="ideExplorerPane" data-pane="explorer"></div>
      <div class="ide-pane" id="ideSearchPane" data-pane="search" hidden></div>
      <div class="ide-pane" id="ideGitPane" data-pane="git" hidden></div>
    </aside>
    <div class="ide-main">
      <div class="ide-tabstrip" id="ideTabstrip" role="tablist" aria-label="Open editors"></div>
      <div class="ide-editor-wrap" id="ideEditorWrap">
        <div class="ide-editor-host" id="ideEditorHost"></div>
      </div>
      <div class="ide-terminal-host" id="ideTerminalHost" hidden></div>
      <div class="ide-statusbar" id="ideStatusbar" role="status" aria-live="off"></div>
    </div>
    <aside class="ide-agent" id="ideAgentPane" aria-label="CLASP agent"></aside>
    <div class="ide-resizer ide-resizer-sidebar" id="ideSidebarResizer" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"></div>
    <div class="ide-resizer ide-resizer-agent" id="ideAgentResizer" role="separator" aria-orientation="vertical" aria-label="Resize agent pane"></div>
    <div class="ide-resizer ide-resizer-terminal" id="ideTerminalResizer" role="separator" aria-orientation="horizontal" aria-label="Resize terminal" hidden></div>
  </div>
</div>
```

Module hosts (module owns the inside, never replaces the host element):

| Module | Hosts |
|---|---|
| editor | `#ideTabstrip`, `#ideEditorHost` (creates find bar + welcome inside the host) |
| explorer | `#ideExplorerPane` |
| search | `#ideSearchPane` |
| git | `#ideGitPane` |
| terminal | `#ideTerminalHost` |
| palette | creates its own overlay appended to `#ideRoot` |
| agent | `#ideAgentPane` |

`main.js` owns: mode toggle, shell class state (`no-sidebar`, `no-agent`,
`term-open`), rail view switching (it toggles `hidden` on the three sidebar
panes and calls `activate()/deactivate()`), resizers, statusbar rendering,
theme, localStorage, event subscriptions, command registry + keyboard, and the
`window.ClaspIDE.api` test hook.

Do **not** create fixed-position overlays outside `#ideRoot` except the palette,
which appends into `#ideRoot` so it is clipped and stacked correctly.

---

## 5. Module API contracts

### 5.1 editor (`runtime.mods.editor`)

```js
{
  open(path, { line, col, focus = true } = {}) => Promise<boolean>, // path is workspace-relative POSIX
  openDiff({ title, path, diffText }) => void,   // read-only unified-diff tab
  openReasoning({ split = false } = {}) => void, // live model reasoning document / split view
  openPreview({ url, path, split = false } = {}) => void, // live localhost URL or workspace HTML
  toggleSplit(force) => boolean,                 // editor split pane (keeps the current file)
  getSplit() => { open, kind, ratio },
  closeSpecial() => boolean,
  save(path?) => Promise<boolean>,               // active or given path
  saveAll() => Promise<number>,
  close(path), closeAll(),
  focus(),
  getActive() => null | { path, language, dirty, cursor: { line, col },
                          selection: { startLine, endLine, text } | null, readonly, stale },
  getOpenPaths() => string[],
  gotoLine(line, col?), find(), replace(),
  refreshFromDisk(path),
}
```

- Implemented with a **textarea + highlighted `<pre>` overlay** (no dependencies).
  Syntax highlighting comes from `ide/highlight.js` (exposed as
  `window.ClaspIDE.highlight(text, language)` returning HTML-escaped highlighted
  HTML; and `window.ClaspIDE.detectLanguage(path)`). Languages required:
  ts, tsx, js, jsx, json, md, css/scss, html/xml/svg, py, go, rs, sh/ps1,
  yml/yaml, toml, sql, c, cpp, java, cs, rb, php, kt, swift, dart, lua, ini,
  env, plaintext. Unknown → escaped plaintext.
- Features: line numbers, active-line highlight, bracket matching, auto-indent,
  bracket auto-close, Tab inserts detected indent (default 2 spaces for TS/JS/
  JSON/CSS/MD, tab for Go), Ctrl+/ line comment toggle, find & replace bar,
  goto line, current-line/column display, dirty tracking, CRLF preserved,
  BOM preserved, UTF-8.
- Files: text via `ideRpc("readFile")`; images (png/jpg/jpeg/gif/webp/ico/bmp)
  render as a preview tab using the `dataUrl` returned by readFile; SVG opens as
  text code. `readFile` may return `{ tooLarge: true }` → read-only notice tab.
- Save uses `ideRpc("writeFile", { path, text, expectedMtimeMs })`. On
  `{ conflict: true }` ask via `runtime.ui.choiceDialog`:
  `OVERWRITE` / `RELOAD` / `CANCEL`.
- On bus event `fs:changed`: clean buffers reload silently (keep cursor/scroll);
  dirty buffers get `stale = true` + a visible banner with `RELOAD` /
  `KEEP MINE`; statusbar `eol`/dirty unchanged.
- Tabs: click activate, middle-click or `×` close (confirm when dirty),
  `Ctrl+W`, `Ctrl+Tab`/`Ctrl+Shift+Tab`, dirty dot, path tooltip, drag to reorder
  (optional). Persist open paths + active path per root under
  `localStorage["clasp.ide.tabs:" + runtime.root]`.
- Welcome empty state: CLASP mark, shortcut cheat-sheet, and recent files.
- **Middle special views (REASONING / LIVE PREVIEW).** Full mode = a normal
  read-only document tab in `#ideTabstrip` (one reused instance per kind, not
  persisted, empty `path`, dirty false, kind `reasoning`/`preview`). Split mode =
  the editor area splits: LEFT keeps the active file and its tabs untouched,
  RIGHT is a slim special-view pane with its own header (title, reload/open, ×),
  plus a draggable + keyboard-accessible vertical splitter whose ratio is clamped
  25–75% and persisted as a fraction in `localStorage["clasp.ide.splitRatio"]`.
  Opening a full special tab closes the split; activating a normal file tab while
  in split keeps the split; only one right-pane view exists at a time; workspace
  change/closeAll/destroy close it. Main.js's `◉ REASONING` / `◧ PREVIEW` /
  `◫ SPLIT` statusbar chips and `Ctrl+\` are only doorways into this API.
  - REASONING source is `window.ClaspApp.run.getReasoning()` /
    `onReasoning(cb)` (bounded 200k chars, reset per run, frame-coalesced
    notifications). Render with IDLE/LIVE/FINAL status, a trim note when capped,
    empty state, auto-scroll only when pinned.
  - PREVIEW (URL) embeds a sandboxed iframe limited to loopback
    (`http://127.0.0.1:*`, CSP) with LOADING/LIVE/ERROR states and an 8s timeout.
    PREVIEW (file) reads `ideRpc("readFile")` and prefers a guarded Electron
    `<webview src="file://…">`; if unavailable it falls back to an iframe
    `srcdoc` static preview with the explicit "relative assets may not load" note.
- Emits bus events:
  - `editor:active` `{ path, language, dirty, cursor: {line,col} }`
  - `editor:changed` `{ path, dirty }`
  - `editor:saved` `{ path }`
  - `editor:closed` `{ path }`
  - `editor:cursor` `{ path, cursor, selection }`
  - `editor:split` `{ open, kind, ratio }` (special-view split open/close/swap)
- Registers commands: `file.save`, `file.saveAll`, `file.close`, `tab.next`,
  `tab.prev`, `editor.find`, `editor.replace`, `editor.gotoLine`,
  `editor.commentLine`, `editor.reopenClosed` (optional), `file.quickOpen`
  (delegates to `runtime.mods.palette.openQuickOpen()`).

### 5.2 explorer (`runtime.mods.explorer`)

```js
{ refresh(), reveal(path), setRoot(), toggleHidden(),
  newFile(parentPath?), newFolder(parentPath?), rename(path), remove(path) }
```

- Lazy tree from `ideRpc("listDir", { dir, showHidden })` (dir `""` = root).
  Persist expanded dirs per root in `localStorage["clasp.ide.explorer:"+root]`.
- Header: root name, actions NEW FILE / NEW FOLDER / REFRESH / COLLAPSE, and a
  filter input that filters loaded names.
- Single click select · double click / Enter open via `runtime.openFile` ·
  F2 rename · Delete remove (confirm via `runtime.ui.confirmDialog`) ·
  context menu: New File, New Folder, Rename, Delete, Reveal in Explorer,
  Copy Path, Open in Terminal (`runtime.mods.terminal.openAt(relDir)`),
  **Ask CLASP about this file** (`runtime.mods.agent.askAbout(path)`).
- Icons are text/ASCII glyphs colored per extension group; directories have
  expand chevrons. ARIA `role="tree"`/`treeitem`.
- On `fs:changed` (debounce 250ms): refresh expanded dirs; if the active file
  was deleted, tell editor via bus (editor handles its own reload errors).
- Registers commands: `explorer.newFile`, `explorer.newFolder`,
  `explorer.refresh`, `workbench.toggleSidebar`.

### 5.3 search (`runtime.mods.search`)

```js
{ focus(), setQuery(q), run() }
```

- Input + toggles `Aa` (case sensitive), `.*` (regex), `W` (whole word),
  collapsible include/exclude globs, SEARCH button (Enter).
- `ideRpc("search", { query, regex, caseSensitive, wholeWord, include, exclude, maxResults: 500 })`.
- Results grouped by file (collapsible), match line preview with highlighted
  match range, click → `runtime.openFile(path, { line, col })`. Show
  `"N results in M files · rg|js · Xms"` and a truncation notice.
- Re-run when the pane becomes active if a query is set; refresh on `fs:changed`
  only while visible (debounce 600ms).
- Registers commands: `pane.search`, `search.focus`.

### 5.4 git (`runtime.mods.git`)

```js
{ refresh(), status() }
```

- `ideRpc("gitStatus")` → `{ isRepo, branch, ahead, behind, files: [
  { path, index, worktree, status, staged, origPath? } ], error? }`.
  `status` is a single char: `M A D R U ?` (`?` = untracked).
- UI sections `STAGED (n)` and `CHANGES (n)`; per row stage/unstage button,
  click opens diff tab via `runtime.mods.editor.openDiff({ title, path, diffText })`
  using `ideRpc("gitDiff", { path, staged })`; discard with confirm
  (`ideRpc("gitDiscard")`).
- If not a repo: message + `INIT REPOSITORY` button (`ideRpc("gitInit")`).
- Commit area: textarea + `COMMIT` (`ideRpc("gitCommit", { message })`), disabled
  when no staged files or empty message. `STAGE ALL` command in palette.
- Branch row: current branch, `gitBranches` dropdown to checkout
  (`gitCheckout`), `+` to create branch, history list (`gitLog` limit 20)
  with hash/subject/date (click = no-op or copy hash).
- **RUN CHECKPOINTS (version history, independent of git).** Every agent run
  snapshots the prior version of each file an agent fs tool is about to modify
  into `.clasp/checkpoints/<runId>/<seq>__<safeRel>` with a `journal.json`
  (`{ seq, relPath, checkpoint, time }`). The pane renders a collapsible
  `RUN CHECKPOINTS <n>` section (last child of `.gt-shell`, also visible when the
  workspace is not a git repo) listing runs newest-first with relative time,
  short runId, file counts (`+creates −restores`), bytes, and a `RESTORE` action
  behind a danger confirm listing the affected paths. Expanding a run lists the
  saved paths; clicking one opens a read-only `SAVED · <path> · <runId>` unified
  diff between the saved bytes (`ideRpc("ideCheckpointEntry")`) and the current
  file. Restoring (`ideRpc("ideRestoreCheckpoint")`) takes a **safety snapshot of
  the current files first** and returns `safetyRunId`, then restores the pre-run
  state (files the run created are deleted). Refresh on `git:changed`/
  `fs:changed`, pane activation, and `run:entry` `result`; failures render an
  inline banner, never break the git pane. Commands: `git.checkpoints.refresh`,
  `git.checkpoint.restore`. **CLASP never auto-commits the user's repo — git
  commits remain the user's milestones; checkpoints are the no-commit undo.**
- Listen `git:changed` + `fs:changed` (debounce 600ms) → refresh.
- Statusbar: `runtime.status.update({ branch, ahead, behind, gitDirty })`.
- Registers commands: `git.refresh`, `git.stageAll`, `git.commit`, `pane.git`.

### 5.5 terminal (`runtime.mods.terminal`)

```js
{ toggle(force), focus(), run(command), openAt(relDir), openInFolder(relDir),
  newTerminal({ relDir? }), start(), kill(), clear(),
  getSessions(), getSession() }
```

- The terminal is the VS Code-style BOTTOM MIDDLE panel: `ideTerminalHost` sits
  between the editor and the statusbar inside `.ide-main`. Main.js owns
  `.term-open`/the resizer and opens the panel **by default the first time IDE
  mode is entered** (persisted `clasp.ide.term`), and the statusbar always shows
  a clickable `▣ TERMINAL` chip whether the panel is open or closed.
- **Multiple sessions (up to 4)**, one per folder: a tab strip (`.tm-tabs`) shows
  one chip per session (`basename(cwd)` label), with active state, close, busy
  dot and a `+` new-terminal button. Each session keeps its own log, command
  history, cwd and busy state; streamed bus events are routed by session id.
- `openInFolder(relDir)` / `openAt(relDir)` is the VS Code "Open in integrated
  terminal" behaviour: if the active session is idle and already in that folder
  it just focuses it; otherwise a NEW session is started with
  `ideRpc("terminalStart", { cwd: <absolute folder> })` at that workspace folder
  and activated. A session the user is watching is never silently `cd`-ed; if the
  4-session cap is reached the active idle session is cd-ed with an inline note.
- Calling `openInFolder` from the explorer context menu or the palette must make
  the panel visible (explicit-boolean `toggle()` never routes back to main.js —
  same recursion guard as before).
- `ideRpc("terminalStart", { cwd? })` → `{ id, shell, cwd }`; then
  `ideRpc("terminalExec", { id, command })` per command. Output streams via bus
  events `terminal:data` `{ id, stream, chunk }`, completion via
  `terminal:command-end` `{ id, commandId, exitCode, cwd, truncated }`.
  One command at a time per session: input disabled while a command runs (show
  STOP which calls `terminalKill` then restarts that session, honest about the
  cwd/env reset).
- Render: tabs + header (shell, active cwd, CLEAR, KILL/RESTART, +NEW), scroll
  log with local echo `❯ command`, stderr styled `--err`, exit line
  `[exit N] · cwd`. Strip ANSI escapes. Cap log at 5000 lines. Auto-scroll only
  when pinned to bottom. Keep command history per session for ArrowUp/Down.
- Local `cd` support: after a command ends, if the completion `cwd` differs,
  update the prompt cwd.
- Register commands: `terminal.toggle` (Ctrl+`), `terminal.new`,
  `terminal.clear`, `terminal.runSelection` (optional: send selection).

### 5.6 palette (`runtime.mods.palette`)

```js
{ open(mode), openQuickOpen(), openCommands(), close() }
```

- Modes: `"files"` (default, `Ctrl+P`), `"commands"` (`Ctrl+Shift+P`).
  Typing `>` at the start switches files→commands; `:` switches to goto-line
  (calls `runtime.mods.editor.gotoLine(n)` on Enter).
- Files come from `ideRpc("searchFiles", { query, limit: 100 })` debounced 80ms,
  with fuzzy subsequence highlight; recent files (from a small localStorage MRU
  list updated on `editor:saved`/`editor:active`) rank first on empty query.
  Commands from `runtime.commands.list()`, filtered by title/id, grouped by
  `group` (e.g. "FILE", "EDITOR", "VIEW", "GIT", "CLASP", "IDE").
- Keyboard: ArrowUp/Down, PageUp/Down, Enter run, Esc close (use
  `runtime.overlays.push/pop`). Overlay is self-contained inside `#ideRoot`.
- Register commands: `palette.commands`, `file.quickOpen`, `pane.explorer`,
  `agent.toggle`, `theme.toggle`, `file.openFolder` (→ `window.ClaspApp.project.change()`).

### 5.7 agent (`runtime.mods.agent`)

```js
{ focus(), askAbout(path, { range } = {}), submit(text?), addContext(path, range?),
  hydrate(entries), clear(), toggle() }
```

**Integration rule:** the IDE pane never calls `runTask` directly. It uses the
existing RUN controller exposed by app.js as `window.ClaspApp` (Lead wires it):

```js
window.ClaspApp = {
  version: 1,
  run: {
    start(task, attachments = [], opts = {}) => Promise<void>,
    cancel() => void,
    steer(text) => void,
    isRunning() => boolean,
    clearSession() => Promise<{ ok: boolean }>,
    getEntries() => entry[],
    onState(cb) => unsubscribe,
    onEntry(cb) => unsubscribe,
  },
  project: { change() => Promise<void>, onChange(cb) => unsubscribe },
};
```

main.js subscribes once and re-emits on the bus:
- `run:state` `{ state }` (same shape as `runController` state:
  `{ running, phase, delivery, progress, scout, hydratedFromSession, resetLog? }`)
- `run:entry` `{ entry, replay: boolean }` (`replay: true` when hydrating the
  existing log into a freshly enabled IDE)
- `run:permission` `{ state: "requested" | "resolved", tool, summary }`
  (optional; permission dialogs themselves are still handled globally by app.js)

Entry object shapes (from `app.js` `entryFromEvent`);
`{type:"run",task}`, `{type:"thought",text}` (streaming; may be replace-updates),
`{type:"status",message}`, `{type:"tool_call",tool,args}`,
`{type:"tool_result",tool,ok,output,error,diff,checkpoint,path,…}`,
`{type:"error",error}`, `{type:"result",summary,assessment,verified,stopReason,artifacts,…}`,
`{type:"permission",…}`.

Behavior:
- Header: `ASSISTANT` status (idle/thinking/tooling/verifying/done/error), model
  name (read cheaply: `window.ClaspApp` does not expose it — use the topbar
  `#provider` text or omit), token/context chip reused from topbar visuals;
  buttons: NEW SESSION, STOP (while running), CLEAR.
- Message stream grouped per run. User task card (`run`), reasoning/thought
  block (coalesced, collapsible, streaming cursor), tool rows (compact; use
  `runtime.ui.makeToolRow` where practical), code-edit cards for
  `write_file`/`edit_file` results (reuse `runtime.ui.makeCodeEditBlock(entry)`),
  result card with summary/verified/assessment + **FILES CHANGED** list
  (paths from successful write_file/edit_file tool_results since the last run
  start; click = open file), error card.
- Composer: textarea (Enter send / Shift+Enter newline), CONTEXT chip showing
  the active file (+ optional selection range) — when ON it prepends a compact
  context block to the task text:
  ```
  [IDE CONTEXT]
  active file: src/foo.ts (line 12)
  selection (lines 12-18):
  ```ts
  …selected text (max 120 lines / 12k chars)…
  ```
  ```
  Followed by the user task. Show exactly what will be sent in a collapsible
  preview chip (honesty: never hide injected context).
- When running: SEND becomes STEER (`window.ClaspApp.run.steer`), STOP calls
  cancel, and the composer shows the run phase/label.
- `askAbout(path, {range})`: adds that file/range to context, focuses composer,
  and pre-fills a short prompt like `Explain <path> (lines 12-18) …` only when
  composer is empty; never overwrites typed text.
- `hydrate(entries)`: render existing log (main.js replays `run:entry` with
  `replay:true` instead of calling this, but keep the method for tests).
- Empty state: CLASP mark, "Ask CLASP to build, fix, explain or research",
  suggestion chips (EXPLAIN ACTIVE FILE, FIX SELECTION, WRITE TESTS, REVIEW
  CHANGES), and a note that CLASP's memory/research/tools are active.
- Registers commands: `agent.toggle`, `agent.newSession`, `agent.askSelection`
  (Ctrl+I), `agent.explainFile`, `agent.fixSelection`, `agent.reviewChanges`.

---

## 6. CSS contract

`ide/ide.css` defines on `#ideRoot` (and inherits from the app tokens):

```
--ide-bg        page background            --ide-bg-2      recessed background
--ide-panel     panel background           --ide-panel-2   hover/selected row
--ide-line      hard border color          --ide-line-soft  faint rule
--ide-ink       primary text               --ide-muted     secondary text
--ide-accent    acid accent (selection, focus)
--ide-accent-ink text on accent
--ide-sel       editor selection background --ide-sel-ink   selection text
--ide-add       diff added                 --ide-del       diff removed
--ide-add-bg    diff added line background --ide-del-bg    diff removed line background
--ide-mod       modified/changed
--ide-font      code font (var(--mono))    --ide-ui        UI font
--ide-warn, --ide-err, --ide-ok
--ide-radius    0px (brutalist: keep hard corners; 2px max)
```

`body[data-ide-theme="ink"]` and `body[data-ide-theme="paper"]` set these.
Theme is persisted in `localStorage["clasp.ide.theme"]`. Modules must only use
these variables + `var(--mono)`, borders 1–2px solid `--ide-line`, no rounded
cards, no soft shadows. Uppercase micro-labels (10–11px, letter-spacing), hard
numbered/ruled surfaces, acid accent used sparingly for focus/active states.

Each module prefixes its classes: editor `ce-`, explorer `ex-`, search `sr-`,
git `gt-`, terminal `tm-`, palette `cp-`, agent `ag-`, shell `ide-`.

Fonts: `--ide-font: var(--mono)`, size 12–13px, line-height 18–20px; editor uses
a fixed line-height so the pre/textarea overlay aligns exactly.

---

## 7. RPC surface — `window.clasp.ideRpc(method, params)`

Preload adds `ideRpc` and `onIdeEvent`. Main handles
`ipcMain.handle("clasp:ide", …)` → `IdeHost.handle(method, params)`, returns
`{ ok: true, result }` / `{ ok: false, error }`.

**All paths are workspace-relative POSIX strings** (`"src/main/index.ts"`).
Absolute paths are only accepted where noted (`revealPath` uses the resolved
absolute path internally). Traversal outside the project root is rejected.

| method | params | result |
|---|---|---|
| `ping` | — | `{ ok: true, version: 1, root }` |
| `workspace` | — | `{ root, name }` |
| `listDir` | `{ dir = "", showHidden = false, includeIgnored = false }` | `{ entries: [{ name, path, kind: "dir"\|"file", size, mtimeMs }], truncated }` |
| `readFile` | `{ path }` | `{ path, text, size, mtimeMs }` or `{ path, binary: true, mime, dataUrl, size }` or `{ path, tooLarge: true, size }` |
| `writeFile` | `{ path, text, expectedMtimeMs? }` | `{ ok, path, mtimeMs, size, conflict? }` |
| `createFile` | `{ path, text = "" }` | `{ ok, path, mtimeMs }` |
| `createDir` | `{ path }` | `{ ok, path }` |
| `rename` | `{ from, to }` | `{ ok, path }` |
| `delete` | `{ path, recursive = false }` | `{ ok }` |
| `stat` | `{ path }` | `{ exists, dir, size, mtimeMs }` |
| `revealPath` | `{ path }` | `{ ok }` (OS explorer, uses `shell.showItemInFolder`) |
| `search` | `{ query, regex = false, caseSensitive = false, wholeWord = false, include = "", exclude = "", maxResults = 500 }` | `{ results: [{ path, matches: [{ line, col, lineText, start, end }] }], totalMatches, files, truncated, engine: "rg"\|"js", elapsedMs }` |
| `searchFiles` | `{ query = "", limit = 100 }` | `{ files: [{ path, name }], total, truncated }` |
| `gitStatus` | — | `{ isRepo, branch, ahead, behind, files: [{ path, index, worktree, status, staged, origPath? }], error? }` |
| `gitDiff` | `{ path, staged = false }` | `{ diff, binary? }` |
| `gitStage` / `gitUnstage` | `{ paths: string[] }` | `{ ok, changed }` |
| `gitDiscard` | `{ paths: string[], includeUntracked = false }` | `{ ok }` |
| `gitCommit` | `{ message }` | `{ ok, commit }` |
| `gitLog` | `{ limit = 20 }` | `{ commits: [{ hash, short, subject, author, date }] }` |
| `gitBranches` | — | `{ current, branches: string[] }` |
| `gitCheckout` | `{ branch, create = false }` | `{ ok, branch }` |
| `gitInit` | — | `{ ok }` |
| `ideCheckpoints` | — | `{ root, entries: [{ runId, updatedAt, fileCount, restoreCount, createCount, bytes, restorable, files: [{ path, existed, seq, time }] }], total, truncated }` |
| `ideCheckpointEntry` | `{ runId, path }` | `{ runId, path, beforeText: string\|null, exists, truncated }` or `{ runId, path, binary: true }` (saved pre-run bytes; refused when the path is not in that run's journal) |
| `ideRestoreCheckpoint` | `{ runId }` | `{ ok, runId, restored: string[], removed: string[], safetyRunId, note }` — takes a safety snapshot of current files first; runId is strictly validated and confined to `.clasp/checkpoints/` |
| `terminalStart` | `{ cwd? }` | `{ id, shell, cwd }` |
| `terminalExec` | `{ id, command }` | `{ commandId }` |
| `terminalKill` | `{ id }` | `{ ok }` |
| `watch` | `{ enabled = true }` | `{ watching }` |

Push events: preload `window.clasp.onIdeEvent(cb)` → main sends
`win.webContents.send("clasp:ide-event", event)`:

| event | payload |
|---|---|
| `fs` | `{ type: "fs", root, changes: [{ path, kind: "add"\|"change"\|"unlink" }] }` |
| `git` | `{ type: "git", reason }` |
| `terminal:data` | `{ type, id, stream: "out"\|"err", chunk }` |
| `terminal:command-end` | `{ type, id, commandId, exitCode, cwd, truncated }` |
| `terminal:exit` | `{ type, id, code }` |
| `watch` | `{ type: "watch", watching, error? }` |

`main.js` re-emits them on the renderer bus as `fs:changed`, `git:changed`,
`terminal:data`, `terminal:command-end`, `terminal:exit`, `watch:changed`.

---

## 8. Renderer event bus (final list)

Emitted by main.js (modules only listen):
`ide:enabled`, `ide:disabled`, `ide:ready`, `workspace:changed` `{ root, name }`,
`fs:changed` `{ changes }`, `git:changed` `{ reason }`, `theme:changed` `{ theme }`,
`view:changed` `{ view }`, `run:state` `{ state }`, `run:entry` `{ entry, replay }`,
`run:permission` `{ … }`, `terminal:data` `{ id, stream, chunk }`,
`terminal:command-end` `{ id, commandId, exitCode, cwd, truncated }`,
`terminal:exit` `{ id, code }`, `watch:changed` `{ watching, error }`.

Emitted by modules (main.js and other modules listen):
`editor:active`, `editor:changed`, `editor:saved`, `editor:closed`,
`editor:cursor`, `editor:split` `{ open, kind, ratio }` (special-view split
open/close/swap), `agent:activity` `{ state }`, `palette:opened`, `palette:closed`.

Command registry shape:
```js
runtime.commands.register({
  id: "editor.find",            // unique, dot-namespaced, kebab/simple
  title: "Find in file",        // palette label
  keybinding: "Ctrl+F",         // optional
  group: "EDITOR",              // palette group label
  run: () => { … },             // may return Promise
});
```

Reserved global bindings (main.js dispatcher): `Ctrl+Shift+I`, `Ctrl+B`,
`Ctrl+Shift+E`, `Ctrl+Shift+F`, `Ctrl+Shift+G`, `Ctrl+Shift+A`, `Ctrl+``,
`Ctrl+P`, `Ctrl+Shift+P`, `Ctrl+S`, `Ctrl+Shift+S`, `Ctrl+W`,
`Ctrl+Tab`, `Ctrl+Shift+Tab`, `Ctrl+F`, `Ctrl+H`, `Ctrl+G`, `Ctrl+/`, `Ctrl+I`,
`Ctrl+\`, `Escape`, `F2`, `Delete`. Modules own bindings only by registering commands.

---

## 9. Backend implementation notes (`src/main/ide-host.ts`)

- Class `IdeHost` with constructor `{ getRoot: () => string, emit: (event) => void }`.
  `handle(method, params)` switch; every path resolved with the root clamp:
  `resolveRel(root, rel)` → reject `..`, absolute, NUL, empty for writes.
  Block writes inside `.git`, `.clasp/checkpoints`; reads allowed everywhere
  inside root.
- `EngineHost` wiring (only these edits allowed):
  1. `import { IdeHost } from "./ide-host";`
  2. after `this.session = new EngineSession(...)`: create `this.ide = new IdeHost({ getRoot: () => this.session.getProjectRoot(), emit: (ev) => this.emitIdeEvent(ev) })`.
  3. new private `emitIdeEvent(ev)` that sends `clasp:ide-event` when `this.win` is alive.
  4. in `registerIpc()`: `ipcMain.handle("clasp:ide", async (_e, msg) => { try { return { ok: true, result: await this.ide.handle(String(msg?.method ?? ""), msg?.params ?? {}) }; } catch (err) { return { ok: false, error: message }; } });`
  5. in `openAtProject()` after `setProjectRoot`: `this.ide.rootChanged();`
  6. in `emergencyStop()` (or shutdown path): `this.ide.dispose();`
- File watcher: `fs.watch(root, { recursive: true })`, debounce 120–150ms,
  coalesce changes into one `fs` event; separate `.git/` changes into a `git`
  event; recover if the root disappears; no watcher in headless/no-window mode
  is still fine (the RPCs must work without a window).
- Ignore set for listing/search/index (default): `.git`, `node_modules`,
  `release`, `dist`, `dist-lead`, `_dist`, `build`, `coverage`, `.clasp`,
  `.next`, `target`, `obj`, `bin`, `vendor`. `includeIgnored: true` overrides
  for `listDir`; `search` falls back to JS when `rg` is absent (respect the
  same ignore set + honor `.gitignore` best-effort for `rg` automatically).
- `search`: prefer `rg --json -n --no-messages` with `--max-count`, `-g`
  globs, `-i/-s`, `-w`, `-F/-e`; timeout 8s; fall back to a JS walker with the
  ignore set, max 500 matches, max file 2 MB, 2000 files scan budget, stop
  early. Never throw on a missing binary.
- `git`: spawn `git` with `{ cwd: root, windowsHide: true }`; 15s timeout;
  ENOENT → `isRepo: false, error: "git not installed"`. No shell interpolation.
- terminal: persistent shell, one session is enough but support a map of up to 4.
  Windows: prefer `pwsh.exe` if found (`fs.existsSync` of
  `%ProgramFiles%\\PowerShell\\7\\pwsh.exe`), else `powershell.exe`; args
  `-NoLogo -NoProfile -NonInteractive -Command -`. POSIX: `$SHELL || /bin/bash`
  with `-s`. Env: `TERM=dumb`, `PAGER=cat`, `GIT_PAGER=cat`, `CLASP_IDE_TERM=1`.
  After each `terminalExec` write `<command>\n` then a unique sentinel line
  that prints exit status + cwd:
  `Write-Output ("__CLASP_END__<token>|" + $LASTEXITCODE + "|" + $PWD.Path)`
  (PowerShell) / `printf '__CLASP_END__…'` (bash). Parse stdout lines; on sentinel
  emit `terminal:command-end` and never show the sentinel to the user. Cap
  output 2 MB/command with `truncated` flag. Kill children in `dispose()`.
- Do not slow down or alter non-IDE behavior; all IDE work is lazy (no watcher
  until first `workspace`/`listDir`/`watch` call).

---

## 10. Verification & done criteria

Every owner must report:
1. `node --check` clean for each JS file they own.
2. `npx tsc -p tsconfig.json --noEmit` clean for TS owners (full repo build:
   `npm run build`).
3. A short manual/harness proof they actually exercised: RPC round-trips via
   `dist/scripts/ide-shot.js` once the verifier writes it, or a direct
   `node`/Electron probe for backend methods.

IDE mode "done" means, in the real app:
- Press IDE → IDE shell renders over the workspace; press again → classic UI
  back; state survives restart.
- Explorer lists the real project; double-click opens a real file in the editor
  with syntax color, line numbers, editing works; Ctrl+S writes to disk and the
  watcher/statusbar reflect it.
- Ctrl+P fuzzy-opens a file; Ctrl+Shift+P runs commands.
- Search finds real matches and jumps to the right line; Git shows real status,
  diffs, stage/commit work; terminal runs a real shell command and streams
  output.
- Agent pane: ask something; reasoning/tool/diff/result stream in; files the
  agent writes refresh in open clean editor tabs; STOP/STEER work; permission
  dialog appears for risky tools; FILES CHANGED opens the touched files.
- Version history: the source-control pane lists CLASP run checkpoints (saved
  pre-run file versions) with saved-vs-current diffs and a one-click restore that
  first snapshots the current state; this works even when the workspace is not a
  git repo, and it never writes to the user's git history.
- No renderer console errors; no CSP violations; classic RUN/MEMORY/… screens
  unaffected; `npm run build`, `npm run smoke`, `npm run smoke:ui` still pass.

Out of scope for v1 (do not start): real PTY/tmux, LSP, extensions, debugger,
multi-root workspaces, remote/SSH, inline ghost-text autocomplete, semantic
symbol search, git push/pull/PRs, replace-all across files, formatting/linting.

# IDE MODE — independent verification record

End-to-end, independent verification of CLASP IDE mode (`Ctrl+Shift+I` / the
topbar **IDE** button) against `docs/IDE-MODE-CONTRACT.md`.

- Harness (verifier-owned): `src/scripts/ide-shot.ts` → `npm run shots:ide`
- Static audit (verifier-owned): `scripts/ide-audit.cjs`
- Adversarial backend probe (verifier-owned, plain Node):
  `test-artifacts/ide/scratch/backend-probe.cjs`
- Recorded artifacts: `test-artifacts/ide/` (PNGs, `results.json`,
  `backend-probe-report.json`, raw logs under `test-artifacts/ide/phase-b/`)

**Last recorded run: `npm run shots:ide` exit 0 · 68 PASS · 0 FAIL · 0 WARN ·
12 screenshots · 0 renderer console errors** (recorded 2026-11-16 21:51:52–21:52:13
local, in an explicitly granted quiet window with no concurrent harness). Backend
adversarial probe: **103 PASS · 0 FAIL** (86 base + 17 run-checkpoint RPC probes).
Audit: **53 PASS · 0 FAIL · 1 intentional WARN**. (68 includes the multi-session
terminal checks, the middle special-view checks — live REASONING split/document,
live localhost PREVIEW split/document, honest file fallback, split restore,
composer readability — and four version-history checks: run-checkpoint listing,
saved-copy bytes, restore+safety snapshot, and the RUN CHECKPOINTS pane section.)

This revision was written by the independent verifier from its own recorded
runs. It corrects the previous revision where that revision's claims could not be
reproduced (see “Corrections to the previous revision” at the end).

---

## Environment

| fact | value |
|---|---|
| OS | Microsoft Windows 11 Home, 10.0.26300, 64-bit |
| repo | `C:\Users\example-user\Desktop\0010\clasp - Kopi (2)` |
| host toolchain | node v25.2.1, npm 9.8.1, git 2.54.0.windows.1 |
| Electron harness runtime | Electron 31.7.7, embedded Node 20.18.0, Chrome 126.0.6478.234 |
| integrated terminal | `powershell.exe` (Windows PowerShell), `TERM=dumb`, line-oriented (no PTY) |
| IDE harness isolation | Electron `userData = test-artifacts/ide/userdata`, `CLASP_HOME = test-artifacts/ide/clasp-home`, workspace = fresh `test-artifacts/ide-fixture` git repo; `~/.clasp/desktop.json` snapshotted + restored explicitly (EngineHost resolves it from `os.homedir()`, not `CLASP_HOME`) |
| automation sandbox note | In this DSH automation shell Chromium cannot initialise its sandbox, so plain `electron dist/scripts/ide-shot.js` (and even `electron --version`) dies with `0x80000003` **before any JS runs**. All Electron commands below were therefore launched with `ELECTRON_DISABLE_SANDBOX=1`. This is an environment requirement of the automation shell, **not** a product requirement: the harness window still uses `contextIsolation: true, sandbox: true, nodeIntegration: false` exactly like `src/main/index.ts`, and no product script hard-codes `--no-sandbox`. |

## Commands and results (recorded, in order)

Logs: `test-artifacts/ide/phase-b/NN-*.log`.

| # | command | exit | observed result |
|---|---|---|---|
| 1 | `npm run build` | **0** | `tsc` + desktop/provenance steps clean; provenance reports **673** actual source hashes |
| 2 | `npx tsc -p tsconfig.json --noEmit` | **0** | whole repo typecheck clean (main + core + scripts) |
| 3 | `node scripts/ide-audit.cjs` | **0** | **53 PASS · 0 FAIL · 1 WARN · 0 SKIP** — WARN is the intentional `ide/bootstrap.js` extra script (Lead-owned; additive loader, confirmed) |
| 4 | `ELECTRON_DISABLE_SANDBOX=1 npm run shots:ide` | **0** | **68 PASS · 0 FAIL · 0 WARN**, 12 PNGs + `results.json`; 0 renderer console errors; 0 preload/render crashes; includes terminal, special-view and run-checkpoint (version history) checks |
| 5 | `node test-artifacts/ide/scratch/backend-probe.cjs` | **0** | **103 PASS · 0 FAIL · 0 SKIP** adversarial backend checks (below; includes 17 checkpoint-RPC probes) |
| 6 | `npm run smoke:ui` | **1** | **50/53** — 3 pre-existing engine failures (below), not IDE code |
| 7 | `npm run smoke` | **1** | **2957/2967** — 10 engine/skills/module-inventory failures (below), not IDE code |
| 8 | `ELECTRON_DISABLE_SANDBOX=1 npm run shots` (classic screenshot harness) | **1** | Captures `run.png`, `memory.png`, `setup-top.png`, `setup-models.png`, `setup-tools.png`, `setup-mcp-safe.png`, `setup-mcp-full-control-armed.png`; the stale SETUP specialist selectors were fixed by the Lead in `src/scripts/screenshot.ts` (specialist models reuse the main connection). Remaining failure is the final MCP full-control HUD assertion, which needs the dev-only `--mcp-dev-full-control` launch state — pre-existing tooling/environment coupling, not an IDE regression. Re-verified verbatim in this recorded pass |

**Recorded-run integrity.** The final IDE run was recorded in a quiet window after
the Lead stopped all concurrent harness/deploy jobs. Two earlier v2 attempts made
during overlapping runs were *rejected as evidence*, not hidden: one produced a
false FAIL (`removed` list missing `created-by-run.ts`) because another harness
instance rebuilt the shared `test-artifacts/ide-fixture` mid-run; one crashed at
load with `EPERM unlink test-artifacts/ide/userdata\Cache\Cache_Data\data_0` on a
locked Chromium cache. The harness now retries/rebuilds fixture dirs and re-seeds
the checkpoint restore preconditions, and this record only reports the clean-window
run above. Rows 6–7 (`smoke:ui`, `smoke`) were recorded earlier in the same
session; the subsequent tree changes are renderer/IDE-only (`src/renderer/ide/*`,
`src/scripts/ide-shot.ts`, docs) and neither suite loads the IDE renderer, so those
counts stand.

`npm run smoke:ui` failures (50/53) — identical set to the previous revision:

- `dangerous delete executed after allow`
- `memoryField serves approved capsule`
- `field text carries the essence`

`smoke-ui.ts` imports `EngineSession` directly and contains **no** reference to
`IdeHost`, `ideRpc`, `clasp:ide` or the renderer (verified by grep), so these are
engine permission/memory-field paths, outside the IDE change set.

`npm run smoke` failures (2957/2967), by area — none reference an IDE-owned file:

- `browse_page text mode skips shots` (browse-page path)
- capability-lease narrowing/restoration checks (4×: default vs wide lease, tool
  routing, unreachable tools — `present_report`/`report_export`/`report_schema`/
  `report_validate` “no route”)
- module-inventory checks (3×: unlisted/dead/unwired `src/core/mcp/connect.ts`,
  `src/core/reports/office.ts`, `src/core/reports/render.ts`; stale allow-list
  entry `llamacpp/tune.ts`)
- skills content checks (2×: `reverse-engineering` house-shape markers)

The repo has no `.git` at the checkout root, so these were **not** bisected
against a pre-IDE baseline; “pre-existing/unrelated” is inferred from file
ownership (no IDE-owned file is involved) and from the fact that both suites
drive engine/components directly, never the IDE renderer.

## Screenshots (`test-artifacts/ide/`, captured by the recorded run)

All twelve were opened individually and judged against contract §1/§6 and the
CLASP brutalist bar (real content, no blank/clipped/overlapping panes, readable
contrast, both themes coherent, native-looking agent pane, narrow layout usable).

| file | pixels | judgment / what it proves |
|---|---|---|
| `01-explorer-editor-ink.png` | 1440×900 · 139.2 KB | Ink workbench fully populated: explorer lists the real fixture (9 entries incl. `src/` expanded with `created-by-run.ts`, `pixel.png`, `big.txt`, `preview.html`, `README.md`, `styles.css`), `app.ts` tab open with syntax colors, line numbers, active-line rule and clean tabstrip; agent pane shows its native empty state with context chip/composer; statusbar shows root, `⑂ master`, agent state, `12:1`, `TS`, `spaces:2`, `LF`, `UTF-8`, `INK`, `CLASP IDE`. No overlap/clipping. |
| `02-search.png` | 1440×900 · 134.6 KB | Search runs real ripgrep: query `CLASP_MARKER`, summary `1 result in 1 file · rg · 27ms` in this run (timing varies), one grouped result row with highlighted range; clicking it moved the editor to line 3 (statusbar cursor `3:4`). |
| `03-git-diff.png` | 1440×900 · 146.8 KB | Source control on the real repo: `STAGED 0`, `CHANGES 2` (`M README.md` plus the checkpoint fixture's untracked `? created-by-run.ts`), stage/discard actions, commit area, branch row, history; read-only unified-diff tab with a genuinely removed line rendered red (`rgb(255,97,97)` + red left bar) and an added line rendered green (`rgb(90,215,143)` + green background) — per-line diff styling actually exercised (not just `+`/`-` characters). |
| `04-terminal.png` | 1440×900 · 156.6 KB | VS Code-style bottom-middle terminal with **two tabs** (`IDE-FIXTURE`, `SRC` + `×`/`+`): header `TERMINAL · POWERSHELL.EXE · cwd · READY · CLEAR · + NEW · RESTART`; the second session opened in the `src` folder ran `❯ echo CLASP_SECOND_TERM` in its own cwd with `[exit 0] · …\src`; prompt below; `▣ TERMINAL` chip active in the statusbar. |
| `05-agent.png` | 1440×900 · 174.5 KB | Native pair-programmer pane (`86 ag-` nodes): run card, READING/`READ_FILE` tool rows, `WRITE_FILE` row, a `CODE EDIT` card with unified diff (`write_file (+1 −0)`), `RESULT` card with summary + VERIFIED/ASSESSMENT foldouts, `FILES CHANGED 1` listing `src/util.ts`, `STOP FINISHED`, composer with `CTX README.MD`, PLAN MODE, and `IDLE · FINISHED`. Reads as CLASP, not a web widget. |
| `06-palette.png` | 1440×900 · 107.8 KB | `Ctrl+P` quick open overlay inside `#ideRoot`: query `app`, FILES group, selected `app.ts` row with `src` path, footer `↑↓ NAVIGATE · ENTER OPEN · ESC CLOSE` + `1 RESULT`. |
| `07-paper-theme.png` | 1440×900 · 104.3 KB | **Paper** theme across explorer / reasoning document / terminal / agent / statusbar: computed `background rgb(243,242,233)`, `color rgb(9,10,8)`, violet accent instead of acid; the middle area shows the `REASONING · FINAL · 56 CHARS` document with `REASONING_ALPHA/BETA`, terminal shows the two folder sessions, statusbar reads `PAPER` with the THINKING/TERMINAL/REASONING/PREVIEW/SPLIT chips; topbar remains the shared classic chrome (by contract the topbar stays). The agent header reads THINKING because the synthetic `run` engine event used by the special-view checks leaves app.js believing a run is active — a harness-state artifact, not a live run. Readable contrast everywhere. |
| `08-narrow-880x600.png` | 880×600 · 63.2 KB | At the app’s `minWidth` 880×600: the editor keeps the **full 828 px** column (rail 52 + editor 828; scratch probe: `.ide-main` x=52 w=828, `scrollWidth` 880) and both side panes are on-demand overlay drawers (their open geometry was asserted in the same run — agent drawer ≥300×300, sidebar drawer w≥200 at left≈52 — then closed before this frame). Terminal/agent drawers closed, reasoning view tab and statusbar chips legible, no horizontal overflow. |
| `09-classic-run-after-exit.png` | 1440×900 · 134 KB | `EXIT IDE` returns the classic app: `#body`, nav (01–06), stagebar, RUN screen (402 nodes), footer/telemetry, topbar `IDE` button — no IDE residue. |
| `10-reasoning-split.png` | 1440×900 · 141.5 KB | **REASONING split view**: `src/app.ts` stays in the left pane (tabstrip unchanged, caret/line numbers visible) while the right pane streams the run's reasoning (`REASONING · FINAL · 56 CHARS`, `REASONING_ALPHA/BETA`, REFRESH) behind a draggable splitter; the tabstrip also shows the `VIEW · REASONING` document tab; statusbar shows `◉ REASONING · ◧ PREVIEW · ◫ SPLIT` chips. |
| `11-preview-split.png` | 1440×900 · 147.1 KB | **LIVE PREVIEW split view**: `app.ts` still left; right pane is a live localhost iframe (`http://127.0.0.1:<port>/` served by the harness, page rendered `CLASP PREVIEW`) with URL bar, OPEN/RELOAD/OPEN IN WINDOW, `LIVE`/`URL` badges; a `VIEW · PREVIEW · http://127.0.0._` document tab exists too. |
| `12-run-checkpoints.png` | 1440×900 · 145.4 KB | **Version history in source control**: `RUN CHECKPOINTS 1` section under COMMIT/HISTORY with the explainer (“Saved pre-run file versions from CLASP runs — independent of your git commits. Restore reverts the files that run changed (a safety snapshot is taken first).”), one row (`run_h…`, `2 FILES`, RESTORE) and REFRESH; the git pane itself still shows the real README worktree diff plus the checkpoint fixture's untracked created file. |

## What the harness actually asserted (68 checks)

Grouped; every row is a printed PASS/FAIL check in `results.json`.

- **Fixture / backend / boot (10):** fresh git fixture (incl. `pixel.png`,
  2 MB+ `big.txt`, `CLASP_MARKER`); `EngineHost.openAtProject(fixture)`; real
  `index.html` in a hidden **offscreen** window with the real preload and
  `contextIsolation/sandbox`; `window.ClaspIDE.api`; `api.booted()` with **0
  module faults**; `window.ClaspApp` run/project bridge (same engine session);
  all seven contract §5 module APIs present; `ideRpc` `ping` + `workspace`
  round-trip with the fixture as root.
- **Shell / layout / theme (6):** `body.ide-on`, `#ideRoot` visible, classic
  `#body` hidden; statusbar items + workspace name + persisted
  `clasp.ide.enabled`; ink at boot; 1440×900 geometry without overlap or
  horizontal overflow (editor 732 px / agent 392 px); ink→paper→ink with computed
  bg/ink actually changing; narrow 880×600 (full-width editor + both overlay
  drawers opened/measured).
- **Explorer (2):** real root listing; `src/` expands to `app.ts`/`util.ts`.
- **Editor (6):** `openFile('src/app.ts')` through the public API; fixture text +
  syntax-highlight spans + tab + `language = ts` + 115 `ce-` nodes; typed edit
  becomes dirty → `save()` → **disk verified from the main process** → baseline
  restored clean; image preview tab (`data:image/png` dataUrl) and oversized-file
  notice tab (`FILE TOO LARGE`); headline capture.
- **Palette (2):** `Ctrl+P` quick open selects `src/app.ts` (Enter, row-click
  fallback), overlay stack empties; Esc closes the overlay.
- **Search (1):** `CLASP_MARKER` → real `rg` results → clicking the match opens
  `src/app.ts` at **line 3**.
- **Git (3):** modified tracked file appears in source control; diff tab renders
  a real unified diff with removed-line and added-line **classes/colors**
  (red-dominant vs green-dominant, computed styles); baseline restored.
- **Terminal (6):** real shell streams `echo CLASP_TERM_OK` + `[exit 0]`
  completion; `.term-open` layout ownership; **multi-session** — `openInFolder("src")`
  starts a second PowerShell session whose active cwd is the `src` folder (2 tabs
  rendered), that folder session runs its own `echo CLASP_SECOND_TERM` in its own
  cwd, the panel is **open by default** and the statusbar shows an always-visible
  `▣ TERMINAL` toggle, and all toggle/new/new-in-folder commands are registered.
- **Agent (5):** synthetic `run:state` + `run:entry` on the same bus the engine
  uses (run/thought/status/tool_call/tool_result with `diff`/`result`) renders
  ≥6 `ag-` nodes incl. task card, thought, tool row, code-edit diff, result
  summary and `FILES CHANGED`; unknown entry types do not crash the pane; 10
  replayed entries render once each (bounded node growth); `CLEAR` returns the
  native empty state with suggestion chips.
- **Persistence / classic (3):** full renderer reload restores IDE mode + ink +
  open `src/app.ts` tab from `localStorage`; `#ideToggle` returns the classic UI
  (body/nav/footer + `clasp.ide.enabled = 0`); classic RUN screen renders.
- **Middle special views (9):** engine `reasoning` events (sent through the real
  `clasp:event` channel) stream into a full `REASONING` document tab (status
  FINAL); `openReasoning({split:true})` opens the split with `src/app.ts` still in
  the left pane, file path unchanged, reasoning text in the right pane, splitter
  present and both panes ≥200 px; `toggleSplit(false)` closes it and restores the
  full-width editor/statusbar chip; a **real HTTP server on 127.0.0.1** is
  embedded through `openPreview({url, split:true})` — iframe loads and the page
  posts back `claspPreviewReady`, file stays visible; preview also opens as a full
  document tab and closes the split; workspace `preview.html` renders through the
  guarded webview **or** the disclosed static fallback (harness observed the
  static fallback under the app's real CSP); statusbar REASONING/PREVIEW/SPLIT
  chips + 6 view commands registered; **focused agent composer keeps the IDE skin**
  (`background rgb(12,13,14)`, light text, transform/box-shadow `none`) — the
  reported acid-focus/unreadable-input regression.
- **Run checkpoints / version history (4):** a real journal seeded under
  `.clasp/checkpoints/run_harness_checkpoints` → `ideCheckpoints` lists it
  (2 files, `existed` flags distinguish saved versions from run-created files) and
  `ideCheckpointEntry` returns the pre-run bytes (no post-run marker); a traversal
  `runId` is refused; `ideRestoreCheckpoint` restores `src/app.ts` to its exact
  pre-run bytes, deletes the file the run created, and returns a
  `restore-safety-*` id that is itself listed/restorable; the source-control pane
  renders `RUN CHECKPOINTS` with ≥1 row and a RESTORE action.
- **Console gate (2):** 0 unexpected renderer error-level messages (tight
  allowlist only), 0 preload/renderer crashes.

Not asserted by the harness (do not read the screenshots as proof): live provider
run, dbl-click file open, Ctrl+S key dispatch, command-palette (`Ctrl+Shift+P`)
mode, git stage/commit via UI clicks, agent FILES CHANGED click, STOP/STEER,
permission dialog from the pane, a non-loopback preview URL (rejected by design),
and LSP/extensions/debugger (out of scope). The reasoning/preview/split views ARE
asserted (see the middle special-views group above).

## Adversarial backend probe (103 checks, plain Node on `dist/main/ide-host.js`)

`node test-artifacts/ide/scratch/backend-probe.cjs` → **103 PASS · 0 FAIL · 0
SKIP**, report in `test-artifacts/ide/backend-probe-report.json`.

- **Root clamp:** rejected `../`, `..\`, `src/../../`, absolute Windows paths,
  NUL bytes, empty write path, rename-to-`../`, delete-`../`, `listDir("../..")`;
  verified no outside file was created. Junction/symlink escapes (`escape-link/`
  and `src/nested-link/`) rejected on read and write (“path escapes the workspace
  root through a symlink”), with no outside file written.
- **Writable root protection:** writes inside `.git` (config/hooks/dirs) and
  `.clasp/checkpoints` rejected; reads inside `.git` still allowed.
- **File semantics:** UTF-8 text + `mtimeMs`; PNG `dataUrl`/mime; non-text binary
  detection; >2 MB text → `{tooLarge:true}` with no body; missing file and
  directory reads rejected; BOM + CRLF round-trip; stale `expectedMtimeMs` →
  `{ok:false, conflict:true}` with disk untouched, fresh mtime wins;
  create/exists/createDir/rename/delete/stat paths.
- **Listing/search:** `node_modules` ignored by default and included with
  `includeIgnored`, dotfile hidden by default and included with `showHidden`;
  `search` finds the marker with `engine=rg`, excludes `node_modules`, supports
  regex / case-sensitive / include-glob; `searchFiles` works.
- **Git:** repo/branch/modified file; `gitDiff` unified diff; stage/unstage/
  commit/log/branches/checkout-create/discard; non-repo `gitStatus` clean and
  `gitInit`; ENOENT → `{isRepo:false, error:"git not installed"}`; `.clasp/…`
  bookkeeping filtered from `gitStatus` while real user changes stay listed.
- **Run shadow checkpoints (17):** a real `CheckpointStore` journal is seeded
  (saved copy + creation) → `ideCheckpoints` reports `fileCount`/`restoreCount`/
  `createCount`/`restorable` and per-file `existed` flags; `ideCheckpointEntry`
  serves exact pre-run bytes (`truncated:false`) and `beforeText:null` for a
  run-created file; path-not-in-journal, traversal path, traversal `runId` and
  unknown run are all refused; a journal escaping the workspace root and a journal
  referencing `.git/config` are listed as **non-restorable** and refused by
  `ideRestoreCheckpoint`; a valid restore reverts the bytes, deletes the created
  file, returns a `restore-safety-*` id that is itself listed **and** restorable,
  and the on-disk bytes are verified from plain Node.
- **Terminal:** `terminalStart` returns id/shell/cwd; streams output; sentinel
  `terminal:command-end` with exit code and cwd; shell PID observed in-shell and
  **gone after `terminalKill`**; unknown id / escaping cwd rejected.
- **Watcher:** `watch` enables, external write → coalesced `fs` event, `.git`
  write → separate `git` event, disable stops events.
- **Dispose:** watcher stops, terminal map cleared, idempotent.

## Contract §10 “done” matrix

| §10 criterion | verdict | evidence |
|---|---|---|
| Press IDE → shell renders over workspace; press again → classic UI back; state survives restart | **PASS** | harness shell/classic checks; `#ideToggle` click round-trip; renderer reload restores IDE mode + theme + tab (renderer restart, not full process restart) |
| Explorer lists the real project; double-click opens a real file with syntax color + line numbers; editing works; Ctrl+S writes to disk and the watcher/statusbar reflect it | **PARTIAL** | explorer/editor/save checks pass (open via public API, save via editor API, disk verified from main process, fs watcher + statusbar observed). Double-click open and physical Ctrl+S key dispatch were **not** driven. |
| Ctrl+P fuzzy-opens a file; Ctrl+Shift+P runs commands | **PARTIAL** | Ctrl+P file mode verified end-to-end (incl. Enter + Esc). Command mode (`Ctrl+Shift+P`) was not exercised. |
| Search finds real matches and jumps to the right line | **PASS** | `rg` results + click → cursor line 3 |
| Git shows real status, diffs; stage/commit work | **PARTIAL** | status + diff verified through the **UI**; stage/unstage/commit/branch/discard verified through the **backend RPCs** by the adversarial probe, not by clicking the pane buttons |
| Terminal runs a real shell command and streams output | **PASS** | real PowerShell, streamed output, `[exit 0] · cwd` |
| Terminal is a bottom-middle panel with tabs; a session can be opened in any workdir folder | **PASS** | panel open by default + statusbar TERMINAL chip; `openInFolder("src")` → 2 sessions with active cwd `…\ide-fixture\src`, tab strip has 2 `.tm-tab`s, second session ran `echo CLASP_SECOND_TERM` in its own cwd; per-session isolation/tab-switch/4-cap covered by terminal module's fake-DOM harness (78/78) and the backend `terminalStart {cwd}` is exercised by the harness |
| Live preview opens in the middle area as a normal document **and** in a split that keeps the chosen file visible | **PASS** | `openPreview({url: real 127.0.0.1 server, split:true})` → split open, iframe LIVE + page postMessage, `src/app.ts` still active/visible left; full-mode preview opens a `VIEW·PREVIEW` document tab and closes the split; workspace HTML falls back to the disclosed static preview when webview is unavailable under the app CSP |
| Model reasoning opens in the middle area as a normal document **and** in a split that keeps the file visible | **PASS** | engine `reasoning` stream → full `REASONING` document (FINAL, alpha+beta text) and split view with `src/app.ts` left + reasoning right + splitter; split closes cleanly and restores full width |
| Focused chat/composer input stays readable (no classic acid focus skin) | **PASS** | focused `.ag-input` computed `background rgb(12,13,14)`, light `rgb(243,242,233)` text, `transform/box-shadow: none` — regression check added after the reported unreadable-input bug |
| Saved run versions are listed with a saved-vs-current view and one-click rollback that stays undoable | **PASS** | harness-seeded real `.clasp/checkpoints` journal: `ideCheckpoints` lists the run and file flags, `ideCheckpointEntry` returns pre-run bytes, `ideRestoreCheckpoint` reverts bytes/deletes created files and returns a listed `restore-safety-*` snapshot; RUN CHECKPOINTS pane renders with a RESTORE action; traversal `runId` refused. Manual **UI click** of RESTORE (confirm dialog) was not driven — backend RPC + pane presence were |
| Agent pane: ask something; reasoning/tool/diff/result stream in; files written by the agent refresh open clean editor tabs; STOP/STEER work; permission dialog appears for risky tools; FILES CHANGED opens touched files | **PARTIAL** | streaming/rendering of run/thought/tool/diff/result and **FILES CHANGED list** verified with synthetic entries on the same bus; the live provider ask, agent-written-file refresh of an open tab, STOP/STEER and the permission dialog from the pane were **not** exercised |
| No renderer console errors; no CSP violations; classic RUN/MEMORY/… unaffected; `npm run build`, `npm run smoke`, `npm run smoke:ui` still pass | **PARTIAL** | build/tsc/audit pass; IDE harness: 0 renderer errors (so no CSP violations in the IDE flow); classic UI proven by `09` + classic RUN capture. **`npm run smoke:ui` = 50/53 and `npm run smoke` = 2957/2967, with the same non-IDE failures described above, so the “still pass” clause is not met in this checkout** — recorded, not hidden. |

## Defects found during verification

Fixed and re-verified (all by the Lead; the verifier did not patch product code):

| sev | defect | evidence | status |
|---|---|---|---|
| **P1** | At exactly 880 px (the app’s own `minWidth`) the editor collapsed to 8 px: the `@media (max-width:880px)` rule made `.ide-sidebar` absolute, so `.ide-main` auto-placed into the sidebar’s 0 px track. Isolated probe: grid `52px 0px 828px 0px` but `.ide-main` x=52 w=0. | `test-artifacts/ide/scratch/layout-probe.js` numbers; screenshot 08 from the pre-fix run | fixed by pinning explicit grid tracks for rail/sidebar/main/agent; re-probed 1440/1180/900/880 → `.ide-main` 828 px at 880 and screenshot 08 is clean |
| **P2** | Pinning `grid-column` on the absolute drawer made the 0 px track its containing block, so `left:52px` double-offset the sidebar to x=104 instead of x=52 at 880. | layout probe measured before/after an injected `grid-column:auto` override | fixed with `grid-column:auto` on the absolute drawer rules; probe now shows sidebar x=52 w=252 |
| **P2** | Source-control listed `.clasp/…` engine bookkeeping as user changes | early-run screenshot 05/03 showed `? environment-probe…`, `? repomap.json` | fixed by `parsePorcelainStatus` filtering CLASP-owned state; adversarial probe confirms `.clasp/…` excluded while `user-change.txt` is listed |
| **P2** | Two fixed side columns starved the editor at narrow widths | narrow behaviour before `main.js` responsive rule | fixed with the <1024 px “narrow” state in `main.js`; harness verifies editor 828 px at 880 + open drawer geometry |
| **P3** | `editor.css` was missing while `editor.js` had already landed (parallel build) | audit FAIL in Phase A | resolved; audit and harness now pass with the stylesheet present |
| **P1** | **Focused chat/composer text was unreadable** (user report, screenshot: lime input with pale text). The classic shell's `textarea:focus` skin (acid background + ink shadow + translate) outranks a module's class rule, so every focused IDE input turned acid while keeping light text. | user screenshot + focused-composer aria/caret; harness now asserts computed focus styles | fixed centrally in `ide/ide.css` with a pinned IDE form skin (`#ideRoot :where(input,textarea,select):not(.ce-input):focus/:hover`) + readable `::selection`; visible input still transparent (editor overlay). Harness regression check added and passing |
| **P1** | Middle area could only show files — no reasoning or live-preview document/split | user request | implemented in `editor.js/editor.css` (`openReasoning`, `openPreview`, `toggleSplit`, `getSplit`, `closeSpecial`; full document tabs + split pane with persisted ratio), wired through app.js reasoning bridge + main.js commands/statusbar; harness covers full+split reasoning, live 127.0.0.1 preview split, full preview doc, file fallback, split restore |

**Open observations (not product blockers, reported, not patched by verifier):**

| sev | observation |
|---|---|
| **P3** | Paper-theme diff additions used `var(--ide-sel)` as the line background, so they read violet (paper selection tint) with green text/bar. **FIXED 2026-11-16**: added `--ide-add-bg` / `--ide-del-bg` theme tokens (ink `#132417`/`#2a1414`, paper `#e2f0e4`/`#f7e3e3`) in `ide/ide.css`; `editor.css` now uses them. Per-line add/del signalling and colors unchanged. The fix is **source-verified** (tokens + usage present); screenshot `03` verifies the ink per-line colors, but no paper-theme diff screenshot was captured (`07` shows the reasoning document in paper), so the paper tint itself is not screenshot-verified. |
| **P3** | **`npm run shots` (classic screenshot harness) still exits 1 — do not claim it passes.** The stale SETUP specialist-selector failure reported earlier is **fixed by the Lead** in `src/scripts/screenshot.ts`: it no longer requires per-specialist Base URL/API key inputs (the October UI change made specialists reuse the main provider connection), and the harness now advances through `setup-models`, `setup-tools` and both MCP setup screenshots. It then fails at its final MCP live full-control HUD assertion (`{"compact":false,"fullControl":false,"badgeVisible":false}`), which depends on the dev-only `--mcp-dev-full-control` launch state — pre-existing harness/environment coupling, unrelated to IDE. Classic RUN/MEMORY still render, and the classic UI is independently proven by screenshot `09` + `smoke:ui`. |
| **P3** | In this DSH automation shell the Electron main process is denied writes to `C:\Users\example-user\.clasp` (`EPERM`), so the real `~/.clasp/desktop.json` is untouched by the harness regardless of restore logic; the harness still snapshots/restores it explicitly and logs `could not restore ~/.clasp/desktop.json: EPERM` on exit. The restore path is therefore **not proven with a writable profile** here (no fixture leak was observed: `projectRoot` still points at the user’s real project). |

## Corrections to the previous revision of this document

These were checked line-by-line against fresh runs and corrected:

1. **`npm run shots` still does not fully pass, but the stale SETUP failure is
   fixed.** The previous revision recorded exit 0; the intermediate revision
   recorded a SETUP selectors failure. The Lead updated `src/scripts/screenshot.ts`
   for the specialist-model UI reuse change, so the harness now advances to the
   final MCP full-control HUD assertion, which needs the dev-only
   `--mcp-dev-full-control` launch state. Exit is still 1; do not claim otherwise.
   See P3 above.
2. **Harness check count / headline** — recorded run is **68 PASS**, not 64/54/50/49;
   the harness gained image-preview + too-large-notice-tab checks, real git-diff
   line classes/colors, the multi-session terminal checks, nine middle
   special-view checks (reasoning full+split, live 127.0.0.1 preview split+full
   document, workspace-HTML fallback, splitter restore, statusbar/commands, and
   the focused-composer readability regression), and four run-checkpoint
   (version-history) checks.
3. **“image/notice/diff tab kinds”** — the previous revision claimed image and
   notice previews were asserted while the harness at that time did not test
   them. They are now genuinely asserted (and the fixture carries `pixel.png` +
   a >2 MB `big.txt` for it).
4. **Screenshot captions** — updated to the recorded run: search summary
   `rg · 31ms` (timing varies per run), 7 explorer entries (fixture now includes
   the preview files), diff caption now names the real red deletion / green
   addition, narrow caption states the measured 828 px editor and that drawers
   were opened/measured then closed before the frame.
5. **Isolation description** — previous revision described `desktop.json` as
   inside the `CLASP_HOME` isolation; in fact `EngineHost` resolves it from
   `os.homedir()` and ignores `CLASP_HOME`, so the harness snapshots/restores
   that real path explicitly (and, in this automation shell, cannot write it —
   see P3).
6. **Environment facts** — Windows 11 Home 10.0.26300, host node v25.2.1, build
   provenance 673 source hashes (not “Windows 10/11”/666/670).
7. **Backend probe count and recorded-run integrity** — the adversarial probe is
   **103 checks** (86 base + **17 run-checkpoint RPC probes** added by the
   verifier), not 86, and its report file now reflects that. The final harness run
   reported here was recorded in an explicitly granted quiet window: two earlier
   v2 attempts made during overlapping runs were rejected as evidence — one gave a
   false FAIL (`removed` list missing `created-by-run.ts`) because another harness
   instance rebuilt the shared `test-artifacts/ide-fixture` mid-run, and one
   crashed at load with `EPERM unlink …/userdata\Cache\Cache_Data\data_0`. The
   harness now retries/rebuilds fixture dirs, re-seeds the checkpoint restore
   preconditions, and this revision only reports the clean-window run.
8. **Checkpoint coverage in the record** — the harness and this document now
   include the version-history feature (`RUN CHECKPOINTS` pane section, saved
   bytes, restore + safety snapshot), and the backend probe independently attacks
   the three checkpoint RPCs (traversal `runId`/path, unknown run, malformed and
   `.git`-journal refusal, non-restorable marking, disk revert).

## Not verified / limitations

- **No live provider run from the IDE pane.** Agent rendering is verified with
  synthetic engine entries on the same bus the real engine uses; the model
  transport path is unchanged by IDE mode and covered only at engine level by
  the (partially red) smoke suites. One manual end-to-end ask with a configured
  provider is still recommended.
- No dbl-click file open, physical `Ctrl+S`, `Ctrl+Shift+P` command mode,
  git-pane stage/commit/checkout button clicks, agent STOP/STEER,
  FILES CHANGED click-through, or permission-dialog-from-pane flow in the
  harness (backend RPCs for git/terminal/watcher are independently probed, and
  the classic permission path is untouched by the IDE change set).
- `npm run smoke:ui` (50/53) and `npm run smoke` (2957/2967) are **red** in this
  checkout; the failures do not reference IDE-owned files but were not bisected
  against a pre-IDE baseline (repo has no history), so “pre-existing” is inferred
  from ownership, not proven. `npm run shots` (classic SETUP capture) is red for
  the stale-selector reason above.
- Terminal is line-oriented (no PTY): full-screen TUI programs are unsupported by
  design; one command at a time.
- Live preview is loopback-only: a real cross-origin/remote URL is intentionally
  rejected inline (CSP is `frame-src http://127.0.0.1:*`). Server-side
  `X-Frame-Options`/`Content-Security-Policy: frame-ancestors` cannot be
  introspected — a refused-embed page may show as a blank `LIVE` frame; only the
  8s timeout/error path is visible to the IDE.
- Workspace HTML file preview: under the real app CSP the harness observed the
  disclosed **static iframe fallback** (real `<webview>` file preview was proven
  in the editor's own unbounded-CSP Electron probe, but not inside the shipping
  CSP); either way the user sees a disclosed STATIC note, not a silent failure.
- Reasoning is bounded to the current run's most recent 200 000 chars; earlier
  reasoning is trimmed with a visible note and the classic VIEW/evidence trail
  remains the authoritative record.
- Run checkpoints cover files changed through the agent's **fs tools** (the normal
  write/edit path). Files mutated by shell/terminal commands, and manual IDE
  edits, are **not** journaled — the pane states this. `.clasp/checkpoints` is not
  yet pruned by run retention (snapshots are small file copies, but long-lived
  projects should expect growth). CLASP deliberately never auto-commits the
  user's git repo: git history stays the user's milestones, checkpoints are the
  no-commit undo.
- No real ripgrep-absent JS-fallback run (rg is installed; the fallback is only
  covered by the audit/implementation reading).
- `revealPath` was not invoked (would open the OS Explorer).
- Windows only. No Linux/macOS run, no other DPI/size combinations than
  1440×900 and 880×600, no long/multi-hour sessions.
- Renderer-restart persistence was verified by a full page reload of the harness
  window, not a process restart.

## How to re-run

```powershell
npm run build
npx tsc -p tsconfig.json --noEmit
node scripts/ide-audit.cjs
node test-artifacts/ide/scratch/backend-probe.cjs
# DSH automation shell only (Chromium sandbox cannot start here):
$env:ELECTRON_DISABLE_SANDBOX="1"
npm run shots:ide
```

Artifacts: `test-artifacts/ide/results.json` (68 checks, console errors, screenshot
metadata), `backend-probe-report.json` (103 probes), the twelve PNGs, archived
copies of the final run under `test-artifacts/ide/phase-b/record-FINAL/`, and raw
logs in `test-artifacts/ide/phase-b/`. **Run the harness one instance at a time** —
two concurrent `shots:ide` runs share `test-artifacts/ide-fixture` and
`test-artifacts/ide/userdata` and can corrupt each other (the harness is
collision-hardened but the artifacts are still single-writer). Scratch evidence
(layout probe, diff/setup/PNG/image inspectors) lives in
`test-artifacts/ide/scratch/` and is not shipped product code.

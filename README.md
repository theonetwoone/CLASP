# CLASP

Model-driven coding/agent framework, delivered as an Electron desktop app.

## Download and updates

- Latest Windows installer: **CLASP Setup 0.3.0.exe** on the GitHub Releases page.
- The installer detects an existing CLASP installation and updates it in place;
  a fresh machine gets the normal directory/optional-components flow.
- Settings → Project → **UPDATES** has a toggleable automatic GitHub Releases
  checker, CHECK NOW, release notes, and an in-app INSTALL UPDATE path. The top
  bar shows a pulsing UPDATE chip when a newer release exists.
- Updates preserve projects and `~/.clasp` data, and repair the Desktop/Start Menu
  shortcuts, Explorer context menus, PATH entry, and `clasp` CLI automatically.

## The thesis

CLASP's working thesis is that a capable-enough receiver becomes more capable on
bounded tasks when you give it three things:

1. **The right layered context** — not more context, the *right* context,
   served at the depth the moment calls for.
2. **Shown standards** — the bar for "good", visible to the model *before*
   it claims done.
3. **Verified iteration** — a free loop where the model acts, checks its own
   work against the standard, and decides itself when it is finished.

CLASP is built on that thesis. It is, in a sense, therapy for models: the
harness stops constraining the model with machinery and starts supporting it
with memory, standards, and honest feedback. Weak models get more support;
strong models get out of the way.

This is an engineering hypothesis, not a claim of universal small-model parity.
The included receiver calibration measures capability per served token against
gold synthetic fixtures; proving broad uplift still requires held-out,
multi-domain A/B evaluation against the same model without capsules.

## The philosophy: the model drives

There is **no phase machine** and **no scoring gate**. The model plans, acts,
reflects, and calls `finish` when it judges the work done — with an iteration
budget and one grace call as the only hard walls. Standards are *shown, not
enforced*: the compiler serves them verbatim as a `## STANDARD` block and the
loop requires a point-by-point self-assessment at finish, but nothing parses
or grades the model's prose. The honesty gates that do exist are *mechanical*
— evidence, provenance, verification — never keyword taste schemas that grade
writing and prime the next template twin. Composition judgment stays with the
model (the craft brain); the deterministics only refuse fake work.

## Features

- **Free agent loop** (`src/core/agent/loop.ts`) — tool dispatch, approvals,
  steering, honest token accounting. The loop never throws; internal errors
  become terminal result events.
- **Capsule memory (4+2 bands)** (`src/core/memory/`) — the unit of knowledge
  is a capsule served in hot bands of increasing depth: **B0 cue** (when this
  fires), **B1 grasp** (do/decide/avoid), **B2 enact** (reconstruction
  steps), **B3 scar** (lived failures) — plus two cold overlays: **E exact**
  (verbatim pins: thresholds, formulas, citations) and **A archive** (lineage,
  audit-only, never default-served). Legacy layer names L0–L5 survive as
  aliases (trigger/essence/procedure/experience/evidence).
- **Approval-time reconstruction** — pending capsules must first pass the
  structural R0-R5 contract. With the default live probe enabled, a fresh
  configured receiver then sees only Cue/Grasp/Enact and must return a
  structured reconstruction of activation, principle, and executable steps.
  Failed replacements leave the previously approved capsule untouched.
- **Serve intents + holographic field** — capsules are ranked by salience and
  peeled by serve intent: **spark** (B0+B1) → **perform** (+B2) →
  **harden** (+B3) → **audit** (+E/A). The top node gets its deepest render,
  peripheral ones cue+grasp only. Empty store → empty text; the field never
  fabricates context.
- **Receiver peel calibration** (`src/core/memory/receiver-calibration.ts`) —
  a one-time offline harness measures the minimum sufficient capsule depth
  per serve intent for the configured model runtime (SETUP → DEVELOPER →
  RUN PEEL CAL). Profiles are keyed by a full runtime fingerprint (model,
  quantization, backend, temperature, tool-schema hash) — a stale
  model-only match is flagged "recalibration due", never silently served.
  Serving mode is three-state: **off** (stock depth) / **shadow** (serve
  uncapped, log the would-be cap) / **live** (apply caps). Calibration runs
  under the production contract and iterates every fixture pack in
  `assets/calibration/`. A promotion-eligible protocol run activates its exact
  runtime profile as **live** automatically; diagnostics never change serving.
  The L0–L6 test conditions remain visible in SETUP separately from these
  three operating modes.
- **context_receipt telemetry** — every compile records what the model saw:
  per-block token estimates, served capsule ids + bands, serve intent,
  receiver profile id, prompt hash, and shadow-mode would-caps. It rides the
  existing manifest status event into `.clasp/sessions/<runId>.jsonl` — no
  new pipeline.
- **Research hologram** (`src/core/research/`) — deep-read findings persist
  as research capsules in `.clasp/research.sqlite` and are served as a
  task-ranked `## RESEARCH MEMORY` peel with the same intent ladder and peel
  caps as memory (never a whole-store dump).
- **Write-path dedup + repeat-task detection** — a near-duplicate research
  capsule or `memory_propose` draft is not written: the model gets the
  existing id back ("already known — reuse it"). And when an identical or
  near-identical task ran before in this project, the compiler serves a
  `## REPEAT TASK` block with the prior runs and their outcomes, so the model
  builds on the prior result instead of restarting.
- **Continuation-aware recall** — short critique turns such as "it still looks
  wrong" inherit a bounded chain back to the last subject-bearing task for
  retrieval. The current instruction remains authoritative; prior summaries
  are context, never completion proof. The RUN screen's **RECALL** toggle
  (`allowHistoryImport`) is defaulted from the host's own session mode — ON when
  this app session already has a finished run or a session was just loaded into
  RUN, OFF for a fresh session — and it is what serves the prior run's receipt,
  the resolved continuation subject, and (only for an audit-sealed prior run) its
  trusted outcome and evidence. Never the prior transcript.
- **Discovery surfaces are not evidence** — a gallery, index or round-up page
  lists candidate sites; it is not an observation of any design, source or
  product. `browse_page` classifies the page it just read, hands over the
  candidate sites it points at with the per-candidate depth bar (what it does,
  type scale, palette/contrast, layout/grid, motion behaviour, one verbatim
  quote), `web_search` labels every hit and serves real candidates mined from the
  measured gallery front pages, and a run whose only external reads are indices
  is refused at finish with the candidates named. Ingest applies the same
  distinction: a listing URL is not planned as a documentation tree.
- **Design-DNA research, domain-agnostic** — three built-in skills
  (`look-and-feel-transfer`, `candidate-discovery`, `asset-sourcing`) encode a seven-stage protocol
  (frame → aim → triage → measure → distil → realise → verify) that turns an ask into selection
  constraints BEFORE searching, picks venues by artefact kind across venue *types* rather than
  defaulting to one gallery, measures only what a source's own bytes can prove, and tags every fact
  `[SOURCE]` / `[DECLARED]` / `[REPORTED]` / `[UNOBSERVED]`. Tooling in `scripts/design-dna/`:
  `pipeline.cjs` (one command — ask in, evidence brief out: constraints → venues → candidates →
  level-1 measurement, with a "Not distilled" list of what could not be read and why),
  `find.cjs` (candidates for any ask — any artefact kind — with venue-diversity guards, negation
  handling and blocked-venue disclosure), `read.cjs` (level-1 measurement of shipped bytes;
  `--from` consumes a finder shortlist and carries its provenance), `image-dna.cjs` (reverse-engineer a
  design from SCREENSHOTS: palette by role, margins/columns/gutters, section rhythm, line ladder,
  contrast, plus an annotated overlay and a reference-vs-build comparison), `extract.cjs` + `probe.js`
  (level-2 live render: computed styles, scroll pass, frames, asset inventory), `build-snippets.cjs`
  (compiles transferable primitives from teardowns) and `verify-skills.cjs`. The method, the evidence
  ladder, the instrument ladder and the scars from a real run live in `research/design-dna/METHOD.md`.
- **Two-half keyed context plan** (`src/core/context/context-plan.ts`) — the served
  system context is split by DECLARED keys: a **macro** half for the overall source
  (invariants, environment, project commands, repo map, memory and skill indexes,
  standard, research rule) and a **micro** half for the direct detail of this turn
  (task contract, ask, notebook, output budget, peeled capsule detail, todo). Each
  half is declared 50% of the window, a half that needs less hands its unused share
  to the other, the micro floor is what the job actually needs, and only when the
  window cannot hold the blocks at all is the macro TAIL trimmed — never a required
  block, never the job, and always disclosed by key in a `## CONTEXT PLAN` block the
  model reads. Unchanged keys are reported as reused with the leading cacheable
  token run. The plan is registered as a prompt section, so it is what the provider
  receives; receipts and the ledger carry the same report.
- **Research satisfaction bar** (`src/core/research/satisfaction.ts`) — research declares what the
  ASK needs (each decision criterion the planner names becomes a need, each with its own floor) and
  then has to close it: a need is met by at least two independent sources on different registrable
  domains — or by the subject's own primary source — with an audited-supported claim citing them. Every
  fetched source is classed **primary / secondary / aggregator / unusable** with the reason recorded,
  and an aggregator (gallery, round-up, directory, listicle, empty shell) can never close a need: it is
  a lead. When a need is still open the run keeps going on its own gap-directed queries — bounded by
  effort, and stopping early only when a further round fetches nothing new — and the receipt names every
  open need, what is missing, why it stopped, and the queries that would close it. A finish that rests
  on one non-primary source, or on nothing but listings, or that leaves a declared need open, is refused
  with those names (bounded to two corrective passes, then the gap is a stated limitation). A research
  capsule can no longer be anchored to a listing or a stub.
- **Long-run UI throughput** — the work a session does per event does not grow with
  the session. Context meters read a usage-only accessor instead of building the
  whole capsule snapshot (outline of every message, sticky-notes disk read, config
  read) and discarding it; capsule pushes are coalesced to one per window, skipped
  when nothing a reader can see changed, and sent immediately only at terminal
  moments; streamed token deltas batch the mascot/stage/chrome DOM work to one
  animation frame; and the RUN screen's llama-down poll dies with the screen.
  `window.clasp.rpc("contextCapsulePerf")` reports pushes vs skipped-unchanged.
- **Bounded long-run memory** — a big task cannot grow the app without bound. The
  RUN/IDE log is char-budgeted (newest rows keep full payloads, older heavy tool
  outputs/diffs are slimmed in place with a visible trim marker, 1200-row cap) instead
  of a count-only cap; the run ledger, session transcript, task contract and evidence
  store bound their durable copies with disclosed `*Bounds` markers (small runs are
  byte-identical), the ledger/session/evidence readers stream instead of loading whole
  files, and per-evidence work no longer re-clones an ever-growing contract. Measured:
  session bytes −51…−67%, cumulative contract rewrites −84%, cold ledger open
  55.8 ms/57 MB → 1.7 ms/0.66 MB, listSessions 17 ms/17 MB → 1.1 ms/0.03 MB — see
  `docs/MEMORY-PERFORMANCE.md` for the attribution, bounded-semantics proof and
  reproduction probes (`npm run probe:memory`, `scripts/memory-bounds-check.cjs`).
  Watch a live session from DevTools: `await window.ClaspApp.diagnostics()` reports
  main-process memory plus the renderer's retained log stats.
- **Safe micro/macro self-improvement** — after an eligible run, the model may
  propose a surgical amendment to an actually served approved capsule and may
  compose a macro spine from several proven capsules. Both land pending for
  human review; approved or global memory is never silently rewritten.
- **Adaptive task and research brains** — non-trivial coding/workspace tasks get
  a model-authored objective, deliverables, preservation constraints, and
  evidence ledger. Deep research plans multiple evidence lanes, retains URL
  provenance, follows unresolved queries, and refuses hollow sufficiency.
- **Audit-sealed carry-forward state** — completion is judged in a fresh,
  no-tools context and persisted with its bounded evidence. Repeat and
  continuation runs may use an audited outcome as trusted prior state;
  legacy, malformed-verifier, and otherwise unverified summaries remain only
  navigation pointers. A differently configured provider/model can perform
  this audit without changing the executor or introducing a provider CLI.
- **Honesty deterministics** (`src/core/agent/delivery-gate.ts`) — mechanical
  gates only: a "live/realtime" claim with simulation markers and zero
  transport is denied (honestly labeled simulation passes); a summary that
  silently re-scopes an explicit requirement must disclose the deviation;
  the plan validator accepts materially complete plans with warnings instead
  of deadlocking; a thrice-repeated identical malformed tool call terminates
  the run instead of burning budget.
- **Agent-driven ingestion** — the `ingest` tool is not a hidden pipeline. It
  resolves a source (text / URL / project file / PDF), checks a content-hash
  ledger for idempotence, and returns a distillation brief. The calling
  model is the editor: it surveys, discards filler, and distills survivors
  into capsules and skills ("fold, don't stir").
- **Skills as files** — a skill is a folder with a `SKILL.md` plus optional
  progressive-disclosure references. Global at `~/.clasp/skills/`, project at
  `.clasp/skills/` (project shadows global). The compiler serves only the
  name+description index; the model loads bodies on demand via `skill_load`.
- **Plan mode** — separate thinking from doing: read-only explore plus a deep
  `plan_write` (multi-file plans allowed); BUILD with plan mode off. An
  optional alternate provider can drive planning.
- **Model-reliability dosing** — the loop counts tool calls, parse failures,
  and tool failures per provider+model (content-free counters only, in
  `~/.clasp/model-profiles.json`). Unreliable models get the `detailed` dose
  (deeper memory renders + anti-failure constraints); proven-reliable models
  get `compact`; everyone cold-starts at `standard`.
- **Provider-agnostic** — Anthropic, OpenAI-compatible, Gemini, and a managed
  local **llama.cpp** provider (GGUF models, context-size sync, optional
  vision mmproj) for fully offline runs. Configure a real provider in SETUP
  before running; missing credentials fail visibly.
- **Provider-aware Setup** — settings are grouped by workspace, models, knowledge,
  connections, tools, interface, and diagnostics. Provider-specific controls stay
  hidden until relevant; optional planning and completion-audit models keep their
  own provider credentials instead of inheriting foreign endpoints or keys.
- **Managed optional integrations** — Instatic remains opt-in for multi-page CMS
  work. Its Install button provisions an isolated CLASP-owned Bun runtime when
  necessary, downloads Instatic, and installs package dependencies without
  changing the user's shell PATH. Plain HTML remains the default for simple work.
- **Rendered visual proof** — `verify_ui` shot paths are retained as delivery
  evidence. Vision-capable providers receive the final wide/narrow pixels in
  both the agent loop and craft judgment, so a DOM-valid but visibly poor UI is
  not accepted from HTML self-description alone. Text-only receivers still
  require DOM/CSS evidence or a vision-capable provider for pixel judgment.
- **Text/XML tool-call fallback** — lenient parsing for models without native
  function calling: XML/Hermes blocks, balanced-JSON scanning, tool-name-as-key,
  and a lenient JSON repair pass for weak local models. A model that tried
  and failed to call a tool gets re-prompted with the exact format, not
  treated as an answer.
- **MCP bridge** (`src/main/mcp-server.ts`) — CLASP can host a localhost MCP
  server (default port 7878, bound to 127.0.0.1) so other agents and IDEs use
  this project's memory, research, ingest, and skills. Off by default.
- **Approvals + checkpoints + danger-classified shell** — shell commands are
  classified `blocked` (refused outright) / `risky` (human approval) /
  `safe` (run). Before any mutating fs tool runs, the target file is copied
  under `.clasp/checkpoints/<runId>/` and journaled, so a run can be rolled
  back. Plain file copies — no git required.
- **Brutalist desktop UI** with an animated clasp mascot whose pose reflects
  real engine state (planning, remembering, researching, tooling, verifying,
  success, degraded) — motion supplements authoritative text and never
  invents run state.

## Quick start

```sh
npm install
npm run build
npm start
```

### Desktop app vs. this checkout

The Desktop / Start-Menu **CLASP** shortcut boots the installed app under
`%LOCALAPPDATA%\Programs\CLASP` through its own `launch-clasp.vbs` (simple
`electron .` from the installed folder — the path proven to launch on Windows).
That copy is NOT this checkout automatically, so after changing code run:

```sh
npm run pack             # build + package + sync the desktop app + shell integration
# or, if you only changed build output:
npm run sync:installed   # dist/src/assets/package.json -> installed app + shortcut refresh
```

`npm run sync:installed` prints `IDE build in installed app: YES/NO`, so a stale
desktop app can never be silent again. Launcher/boot diagnostics:
`%APPDATA%\clasp\launch.log` and `%APPDATA%\clasp\clasp-boot.log`. The Explorer
**Open with CLASP** context menu launches the installed app with `--project <folder>`.

For supervised live MCP benchmarking during framework development, use the
explicit process-only debug launch:

```sh
npm run dev:mcp
```

This starts the localhost MCP bridge with DEV PROJECT CONTROL for the currently
opened CLASP project. The grant is visibly badged, remains project-scoped, is
cleared on project change/exit, and is never saved to project or global config.
Normal `npm start` remains locked by default.

Then open the **SETUP** screen and pick anthropic, openai, gemini, or
llamacpp + a model (and API key / base URL where needed; llama.cpp models are
managed under `~/.clasp/llama/`). Runs will not start until a real provider
is configured.

The llama.cpp quick-download catalog includes
`DJLougen/hermes-qwen3.5-35b-a3b-GGUF` at Q4_K_M with the Qwen3 agent/tool
preset and a long-context default sized conservatively below the model maximum.
It also includes DavidAU's
`Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF`
"plusIQ-TOOLS" MTP Q8_0 quant: vision projector, the card's own sampling sets
(thinking general 1.0 / thinking coding 0.6 / instruct 0.7-0.8-1.5), Q8 K/V
cache and `--spec-type draft-mtp` speculative flags. The draft flags are only
applied to MTP filenames — a regular (non-MTP) quant of the same repo runs
without them, and the card's rule (keep temp <= 1 and repetition penalty 1.0)
is encoded in the preset so MTP acceptance stays high. Because this 9B tends to
re-state its plan as notes instead of acting in long tool loops, the harness
profile also adds `min_p 0.05` on agent turns, the template author's `medium`
reasoning baseline (`chat_template_kwargs.reasoning_effort`, not the template's
`xhigh` directive), and server-enforced DRY sampling
(`--dry-multiplier 0.8 --dry-base 1.75 --dry-allowed-length 2
--dry-penalty-last-n 8192`) — an anti-loop guard measured on a quantized Qwen
coder harness that, unlike a flat repeat penalty, leaves the MTP-safe
`repeat_penalty 1.0` untouched.

Provider settings can also come from the environment:
`CLASP_PROVIDER_PROVIDER`, `CLASP_PROVIDER_MODEL`, `CLASP_PROVIDER_API_KEY`,
`CLASP_PROVIDER_BASE_URL`, `CLASP_PROVIDER_CONTEXT_WINDOW`,
`CLASP_PROVIDER_TOOL_MODE`.

An optional independent task auditor can be selected with
`CLASP_TASK_AUDIT_PROVIDER`, `CLASP_TASK_AUDIT_MODEL`, and
`CLASP_TASK_AUDIT_BASE_URL`. When unset, the run provider performs the same
fresh no-tools audit. The equivalent advanced config block is
`taskAuditProvider` and accepts the normal provider configuration shape.

Peel calibration lives under SETUP → DEVELOPER (password `2402`): snapshot a
strong judge model, switch SETUP to the receiver, RUN PEEL CAL, then leave
the peel mode at SHADOW to gather would-cap evidence before going LIVE.

## IDE mode

Press **IDE** in the topbar (or `Ctrl+Shift+I`) and CLASP becomes a
VSCode-class workbench with the CLASP agent natively integrated in the right
pane — not a chat window bolted onto an editor: the same engine session, run
controller, permission dialogs, capsules, research hologram and delivery gates
from the classic RUN screen drive the IDE assistant.

The workbench ships its own:

- **File explorer** — lazy tree, create/rename/delete, context menu, reveal in
  OS, open in terminal, "ask CLASP about this file".
- **Editor** — tabs, syntax highlighting for the common languages, line numbers,
  active line, bracket matching, auto-indent/auto-close, find & replace, go to
  line, dirty tracking, CRLF/BOM preservation, image preview, unified-diff tabs,
  and write-conflict detection against changes made by the agent or terminal.
- **Quick open (`Ctrl+P`) and command palette (`Ctrl+Shift+P`)** with fuzzy file
  matching; every IDE action is a registered command.
- **Project search (`Ctrl+Shift+F`)** — ripgrep when available, dependency-free
  JS scanner as fallback, results grouped per file with jump-to-line.
- **Source control (`Ctrl+Shift+G`)** — status, stage/unstage, discard, commit,
  branch checkout/create, commit history, real `git diff` tabs. It drives your
  project's **real git** and never commits for you.
- **RUN CHECKPOINTS (version history/rollback)** — every agent run snapshots the
  pre-edit version of each file its tools change (`.clasp/checkpoints/<runId>/`),
  independent of git. The source-control pane lists runs with file counts and
  sizes, opens a saved-vs-current unified diff per file, and RESTOREs a run in one
  click — taking a safety snapshot of the current state first, so the rollback is
  itself undoable. Works even in a folder that is not a git repo.
- **Integrated terminal (`Ctrl+`)** — a VS Code-style bottom panel that opens by
  default and always has a clickable `TERMINAL` chip in the statusbar. Up to four
  persistent PowerShell (or `$SHELL`) sessions with tabs, each with its own cwd,
  log, history and busy state; the explorer / palette "Open in integrated
  terminal" starts a session **in that folder** instead of cd-ing the one you are
  watching. Streamed output and honest completion/exit lines; line-oriented (no
  PTY), so full-screen TUI programs are honestly unsupported.
- **CLASP agent pane (`Ctrl+Shift+A`)** — streaming reasoning, tool rows, real
  unified diffs for every `write_file`/`edit_file`, a FILES CHANGED review list,
  stop/steer/new-session, plan mode, and a visible context chip showing the
  exact file/selection block injected into the ask.
  - **Middle special views** — live model **REASONING** and a **LIVE PREVIEW**
    (loopback dev-server URL or workspace HTML file) open either as normal documents
    in the editor tabstrip or in a **split view** that keeps the file you are
    looking at in the left pane (draggable splitter, persisted ratio; `Ctrl+\`
    toggles). Statusbar chips `◉ REASONING`, `◧ PREVIEW`, `◫ SPLIT` and the command
    palette are the doorways; focus styles are pinned so inputs never inherit the
    classic acid form skin.
- **Two brutalist themes** (ink default, paper), persisted pane widths, open
  tabs, active file and layout. Side panes become overlay drawers on narrow
  windows.

IDE paths are clamped to the project root in the main process — the renderer
never gets raw filesystem access. Agent edits refresh clean editor buffers live;
dirty buffers get a conflict banner instead of being clobbered. The classic
screens (RUN, MEMORY, …) are untouched and one click away.

Verification: `npm run shots:ide` drives the real hidden Electron app against a
fixture workspace and writes `test-artifacts/ide/results.json` plus screenshots;
`docs/IDE-VERIFICATION.md` records the last independent run.
`docs/IDE-MODE-CONTRACT.md` is the architecture/ownership contract.

## Project layout

```
src/
  main/        Electron main process: windows, EngineHost (IPC), MCP server
  core/        The engine, provider-agnostic and Electron-free
    agent/     loop, finish + delivery gates, plan mode, dosing, compaction
    context/   compiler, standards/expectations, skills, repomap, budgets
    memory/    capsules (4+2 bands), holographic field, receiver calibration
    research/  research hologram, briefs, web search, design/primary brains
    media/     ingest coverage, pdf/image/video processing
    mcp/       MCP bridge tool registration + client runtime
    providers/ anthropic / openai / gemini / llamacpp + lenient tool parsing
    tools/     fs, shell, fetch, ingest, memory, research, skills, todo, …
  renderer/    Uncompiled UI: index.html, screens.js, brutalist.css, mascot.js
  scripts/     smoke.ts, smoke4.ts, smoke-ui.ts, screenshot.ts
assets/        App icon + calibration pack (assets/calibration/)
dist/          tsc output (gitignored)
```

Persistent state lives per project under `.clasp/` (memory, research
hologram, skills, standards, checkpoints, sessions, ingest ledger) and per
user under `~/.clasp/` (global skills, model profiles, receiver profiles).

## Verification

```sh
npm run build       # tsc, must be clean
npm run smoke       # full agent run on the internal smoke harness (smoke.ts + smoke4.ts)
npm run smoke:ui    # EngineSession driven headlessly
npm run shots       # launches the app hidden, saves UI PNGs to test-artifacts/
```

The smokes are fully offline by default (internal test double, not exposed in the UI). With `CLASP_SMOKE_LIVE=1` plus
`CLASP_PROVIDER_API_KEY` / `CLASP_PROVIDER_BASE_URL`, `smoke` also makes one
tiny live OpenAI-compatible call to prove the transport.

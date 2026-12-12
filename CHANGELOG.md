# Changelog

All notable changes to CLASP are recorded here.

## [0.3.0] — 2026-12-12

### Added

- **Automatic installer update detection** — the NSIS installer now detects an
  existing CLASP installation (HKCU install marker / same install directory) and
  updates it in place instead of creating a second copy. Fresh installs still get
  the normal directory/optional-components flow. `/D=` remains available for
  portable or test installations.
- **GitHub Releases updater with a real notice** — Settings → Project → UPDATES
  has a toggle for automatic checks (on by default), CHECK NOW, RELEASE NOTES, and
  INSTALL UPDATE. When a newer release exists, the top bar shows a pulsing
  `UPDATE vX.Y.Z` chip and a notification; the download runs only after explicit
  confirmation, then launches the installer, which repairs shortcuts, Start Menu,
  context menus, PATH, and the CLI as part of the update.
- **Essentials settings mode** — SETUP now defaults to ESSENTIALS ONLY (Project,
  Main Model, Memory, MCP, Updates). Advanced panels stay hidden until SHOW ALL
  SETTINGS is selected. Search still finds everything and automatically reveals
  the relevant advanced panel.
- **Model Manager download center** — one place for the managed llama.cpp
  runtime, local embedding, recommended GGUF, NInfer loop adapter, and the large
  NInfer packs (never auto-downloaded), with sizes, disk requirements, status,
  progress, and persistent errors.
- **Secure Hugging Face token handling** — tokens are migrated out of plaintext
  config into the encrypted vault and are never returned by APIs or written to
  portable profiles/logs. The UI explains read-only token creation and safe scope
  selection.
- **Local embedding detection and selection** — Model Manager now lists locally
  installed embedding GGUFs (Qwen3-Embedding, Nomic, EmbeddingGemma, BGE, E5,
  GTE and related families), shows the active backend (including a cloud provider
  such as Gemini), and lets the user select a local model with USE. Instruct/chat
  GGUFs are explicitly ignored for embedding use.
- **2026-12 catalog refresh** — added LFM2.5-VL 450M Heretic, LFM2.5 350M Heretic
  xhigh-reasoning, Nanbeige4.2 3B Q8_0, Qwen3.5 2B Uncensored HauhauCS Aggressive,
  and Qwen3.5 0.8B Heretic. Existing Qwen4 / Qwen3.8 top picks remain; legacy
  Qwen2.5/Llama/Phi/Gemma entries were demoted rather than deleted.
- **License protection for capsules and abstraction** — added Protected Components
  (capsule lifecycle, abstraction/compression, memory schemas, evaluation
  harness/receipts, orchestration prompts), a no-training/distillation clause, an
  anti-circumvention clause, and survival/reservation terms. Additive only.

### Fixed

- Closing CLASP now stops managed NInfer and llama.cpp child processes, so local
  engines no longer hold VRAM/RAM after the window is closed.
- NInfer loop is now visibly reported from the live server log:
  `LOOP ×N ACTIVE` in IDE, `NINFER LOOP ×N ACTIVE` plus a live layer-visit badge
  in chat; configured-but-not-running is shown separately.
- Launching CLASP while it is already running exits the second process silently
  and focuses the existing window instead of showing an “already running” error.
- Closing the window exits CLASP fully; no tray/background linger is enabled.
- Shortcuts, Start Menu, context menus, and the CLI all use the normal CLASP.exe
  launcher; `clasp --help` and `clasp folder` work from PATH.
- Model Manager no longer crashes or silently fails on its NInfer card, refresh
  actions, or post-install errors.
- Final installer verification covers fresh install, reinstall/upgrade detection,
  shortcuts, context menus, PATH, CLI, and uninstall cleanup.

### Compatibility

- Existing projects and `~/.clasp` data are preserved across updates.
- The installer is per-user (`perMachine: false`); shell integration is written
  under HKCU and the user PATH.
- The installer is currently unsigned; Windows SmartScreen may warn.

## [0.2.0] — 2026-12-11

### Added

- **NInfer local provider** — a second local engine alongside llama.cpp, speaking the
  OpenAI-compatible API on its own port (`8090`). It supports the uncensored Qwen4
  Heretic V2 `.ninfer` pack with DFlash2, MTP, Vision and a separate Engram table.
- **NInfer quick start** — SETUP has an NInfer Boost panel with model/Engram paths,
  port, context, server status, START and STOP. MODELS has a one-click
  **START & USE NINFER** card.
- **Automatic NInfer startup on RUN** in both chat and IDE modes. Starting NInfer
  stops a CLASP-managed llama.cpp server first; starting llama.cpp stops a managed
  NInfer server.
- **Live NInfer server telemetry** — request, output-token, cache, TTFT, prefill,
  decode and DFlash2 acceptance lines are surfaced in the run status.
- **Durable run scratchpad** — a per-run `.clasp/runs/<runId>/scratchpad.md` mirror
  of the working set, written atomically after every update and named in the prompt.
- **Actionable finish rejections** — evidence-kind refusals now name the current
  refs and kinds, the accepted kinds, and the concrete tool/action that produces
  acceptable evidence. They explicitly say not to repeat `finish` with the same refs.
- **Context emergency recovery** — image pixels are stripped and one pressure
  re-entry is skipped after an emergency shrink, allowing the request to proceed
  under the hard window instead of terminating immediately.

### Changed

- NInfer sampling now matches the Qwen4 llama.cpp profile: temperature 1.0,
  top_p 0.95, top_k 20, min_p 0, presence 0, repeat 1.
- NInfer requests send an explicit reasoning effort: the configured level for agent
  turns, and off for structured progress/finish-decision side calls.
- NInfer now starts with vision enabled (`--vision --vision-residency overlay
  --vision-max-merged 512`), matching the provider's `vision: true` capability.
- Tool-argument progress updates every 750 ms instead of every 3 seconds.
- Provider switching preserves each engine's settings; switching back to llama.cpp
  does not carry the NInfer context value into the llama configuration.

### Fixed

- NInfer and llama.cpp no longer collide on port 8080.
- NInfer is reported as `ninfer`, not `llamacpp`.
- Stale "has not sent bytes yet" status no longer overwrites live reasoning and
  generation status after a stream has started.
- `vision_disabled` 400 errors when the provider advertised vision.
- Model selection and context are no longer lost when switching providers.
- Attachment request limits and image-downscale handling were raised to the current
  configured caps (12 host attachments, 6 hosted request images, 512 px derivatives).

### Compatibility

- llama.cpp remains on its existing port and configuration; no llama settings are
  migrated or rewritten by NInfer.
- NInfer is an external engine. The app does not bundle `ninfer-serve.exe` or the
  `.ninfer` model packs; SETUP points at user-provided files.
- The 200K NInfer profile is designed for a 24 GB RTX 4090 and is memory-tight at
  about 61 GB system RAM. llama.cpp and the 200K NInfer profile are not intended to
  run simultaneously.

## [0.1.0] — 2026-12-09

- Initial curated Windows and IDE release.

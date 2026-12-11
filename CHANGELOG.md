# Changelog

All notable changes to CLASP are recorded here.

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

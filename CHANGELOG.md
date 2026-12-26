# Changelog

All notable changes to CLASP are recorded here.

## [0.4.11] — Windows x64

This release brings the changes since 0.4.7 together in one installer.

### Using a local model

- Open **Models → Clasped → Config** in Chat or IDE. Set context, reply length, temperature, top P, top K, min P and presence penalty with sliders or exact values. Each control explains the tradeoff. Reset one value or restore all defaults. Overrides last until you quit CLASP.
- Limit the NInfer expert cache or move more GGUF expert layers to the CPU when another program needs GPU memory. The picker reports the placement the worker actually accepted. Sampling changes alone keep the model loaded. Fixed settings are marked on the card. [Tuning guide and measurements](docs/CLASPED-TUNING.md)
- **Clear GPU** releases the local Clasped worker and restores the saved provider. A connected laptop has its own disconnect action.
- Setup still includes the runtime kit and Python. Choose which model to download or point CLASP to your files. No weights are bundled.

### Reference images, projects and review

- CLASP distinguishes borrowing a visual style from reconstructing a layout or placing the supplied image directly. A fresh task in a reused workspace gets less unrelated project history. The agent refreshes its view of the files on disk.
- **Imprint** lets the model generate a standalone HTML scene or JavaScript module with editable drawing instructions. It supports layered 2D artwork and WebGL2 surfaces. A scene that cannot initialize shows an error instead of a blank canvas.
- A planned file no longer counts as an existing file. An inspection that demonstrates a new control or viewport counts as progress. Repeat checks of the same state still count toward the loop guard.
- Missing animation evidence prompts another observation. The reviewer asks for a repair when it can identify a defect. This helps avoid edits made just to satisfy the review loop.

### Working across computers

- **Models → Linked PC** pairs a Windows laptop with a desktop running Clasped on a private LAN or Tailscale. The laptop runs the tools and owns the project. Model requests, including relevant prompts, tool results and images, go to the desktop. [Pairing and privacy](docs/LAPTOP-LINK.md)
- The laptop shows the shared model’s context and image support. Refresh after changing the desktop model. Disconnect to restore the saved provider or forget the pairing.

### Evolve

- Inspect a trusted local repository, review the proposed skill files and MCP registration, then approve import. Use a connected server’s @mention in Chat or IDE. Repeating an import can repair missing skills and reuse a verified registration. [Repository modes](docs/REPO-MODES.md)

### Windows installation and updates

- The updater checks for a running CLASP Link before closing the app. **Retry install** reuses the verified download once the blockage clears. Setup waits for short-lived locks and distinguishes the updating process from other running copies.
- Setup tracks both tuning modules in its installation receipt. Existing projects and settings stay separate from the installed application. The standalone runtime ZIP includes the matching bridge and pairing changes.

## [0.4.7] — Windows x64

- **Install & restart** keeps a progress window open while CLASP exits. The updater verifies the download, checks the installed version and waits for the new window. If installation fails, it explains what happened and offers a recovery folder.
- **Phone pairing** is beside Models in Chat and IDE. [CLASP Link 1.2](docs/PHONE-LINK.md) lets you share a running model or a selected folder. You choose the network and approve the device. Compatible sessions last until you disconnect, stop sharing or close Link. Pairing codes still expire after five minutes.
- **Clasped** keeps a model available during a paired session. The standalone ZIP includes the same updated connection support.

**Upgrading from an older build?** The update starts with the helper you already have. If CLASP closed without reopening, run the 0.4.7 installer from [Releases](https://github.com/theonetwoone/CLASP/releases/tag/v0.4.7) once, using your existing account and installation folder. Close CLASP and CLASP Link first. The new helper handles subsequent updates.

0.4.6 was an internal Windows build.

## [0.4.5] — Windows x64

- Windows Setup now includes Clasped, a private Python interpreter and the controller dependencies. Choose a checkpoint in Models to install its engine dependencies and either verify existing files or download that package. Abliterated v3 shares weights across its two input modes.
- Chat and IDE now share a model picker organized by runtime. Compare installed status, image support, context, package size and the workload behind each speed figure. The picker also shows setup progress and cancellation.
- Guided setup respects an empty selection. Portable GGUF imports start unchecked in the picker. Choose individual models, the engine and embeddings separately. Existing quick picks keep their place. An unavailable local file is reported against its own entry.
- Evolve review keeps failed selections and displays the cause of an unsuccessful check. Approval checks for concurrent edits and reports skill-file delivery separately. See the [model guide](docs/MODEL-MANAGER.md) and [report review guide](docs/DEFENSIVE-REVIEW.md).
- The optional `@pentest` entry shows cached MCP registrations and helps review pasted assessment notes. It checks supporting excerpts against those notes. No provider is needed for the inventory.
- Clasped now reports generation and tool preparation in Chat and IDE. The counters distinguish measured throughput from estimates. A graphical updater shows the package and asks before installing.
- Fresh design work defers unrelated examples and skills. Pinned guidance stays available. A first review compares the request, permitted references and rendered work, with separate evidence for interactions. The optional Brain setting can compare directions on open briefs.
- Evolve identifies a packaged install without a source tree and reports which skill and MCP tools the host exposed. See [what Evolve can change](docs/EVOLVE.md).

## [0.4.3] — 2026-12-15

### Design research and creative control

- Enhance Prompt keeps open choices open. Its instructions now preserve the user's wording and restrictions and avoid adding a visual genre, section list, color palette or technical requirements.
- The task planner is asked to leave its own design examples out of the entire brief, including its research rationale and first move. For a new, open design, CLASP asks the model to weigh a different premise against its first idea and explain how the chosen interaction depends on the content.
- The planner considers whether visual references would improve the result independently of whether it needs facts. A new design can benefit from looking at real work even when the code is familiar. Existing designs, supplied references, local-only requests and research settings still take precedence.
- A visual search that returns vetted leads can get a short follow-up to inspect the actual project. The model can skip unsuitable results. No site count or aesthetic is imposed on an open brief.
- Gallery discovery can now read public listings through desktop Chromium. The search result includes available project names and categories and reports listings that failed. Progress distinguishes links from rendered observations. Public research windows use isolated temporary browser storage.
- UI briefs receive the machine's time offset in place of its time zone city. Review guidance asks whether the content behind a control fulfills the promise of its label.

### Verification and saved work

- Long pages get checked at their actual scroll positions. The capture tool reports the observed offset, retries a missed position and skips an unverified frame. It restores the initial scroll position afterwards.
- Independent workspace-root folders and new files can be created in the same model turn. Existing destinations, dependencies and conflicting operations retain the normal checks.
- A JavaScript change reversed after a failed syntax check now produces a failed tool result before the write can earn success credit. Reverted attempts no longer leave stale undo entries. Missing parser support is reported separately.
- Updating an existing Windows install skips the system-wide environment notification when the PATH is unchanged.

## [0.4.2] — 2026-12-15

### Token counts and Clasped Vision

Chat and the IDE now show output tokens per second beside the run counters. Hover over the rate for input, output, cache reuse, time to first output and draft acceptance when available. Rate estimates based on delivery carry a tilde. Local inference shows LOCAL in the cost field. Session totals include the active turn once, even when the worker sends the same measurement repeatedly.

Clasped requests usage even with server sampling defaults. The accompanying Windows runtime reports prefill and generated tokens while a native tool call is buffered. The run log keeps one performance record per streamed call, including interrupted requests.

Clasped Vision now keeps between 36 and 40 expert layers on the GPU. A larger prompt or output reservation moves only the layers needed to make room. The full window stays at 204,800 tokens. Changing placement rebuilds the prefix cache. Existing Clasped installations need the matching runtime update for these native changes.

### Creative work and long writes

Open website briefs no longer turn into landing-page briefs by default. When research is allowed, CLASP steers the model toward live work from the curated hubs before it settles on a direction. The default skills focus on how the result works for the audience. The brief and the evidence guide layout, color, typography and motion.

Clasped Vision keeps less old reasoning from completed tool calls in the next request while preserving the original history, outputs and tool arguments. Changing budget hints move out of the stable prefix. After a response hits its limit, CLASP can provide the last confirmed file size and hash for a guarded continuation. Incomplete actions still cannot execute. Broad file listings skip Git internals.

On a fresh, open visual brief with research enabled, Clasped Vision can use low reasoning effort for its first discovery decision. It restores xhigh on the next turn. All tools remain available. No provider or setting changes are saved.

### Clasped progress in chat and the IDE

The model status changes when reasoning, visible text or arguments start arriving. CLASP shows elapsed time and character counts during a stream. The response summary uses token totals and decode speed from the worker. A partial tool request stays pending until the full arguments pass validation.

The updated Clasped runtime reports the current request's loading, image encoding and processing phases. It can show NInfer's prefill and decode rates when a recent sampling window belongs to that request. Older runtimes can still display streamed activity. Missing counters stay blank. The live row updates in place to keep long runs from pushing earlier messages out of history.

### Stopping a task

Stopping a task after a successful edit now skips new optional model reviews. The receipt keeps completed work and identifies any review that never ran.

### Installing updates

A new update window shows the release version, download and verification progress. You choose when to close CLASP and open Setup. A Windows GUI helper waits for the current process to exit, verifies the installer again and checks the installed version afterward. The installer uses Windows' own PowerShell modules even when started from an environment with a custom module path.

The first update from an older version still uses the updater in that version. If the in-app button fails, close CLASP normally and use the standalone Setup file in the existing folder. Keep your existing installation and profile.

## [0.4.0] — 2026-12-15

CLASP 0.4.0 for Windows adds an optional local Qwen4 runtime, makes Preview editable and changes how the agent handles interrupted work. The research and memory changes address a common failure in creative work. A model can find a convincing reference, borrow its surface details and miss the interaction that made it useful. CLASP now carries more of the observed behavior into design decisions and checks the result against the current work.

### Clasped Vision on an RTX 4090

The first build left four expert layers in system memory for every request. Moving them onto the GPU for short prompts brought the median time for the same 256-token reply down from **1.93 s to 0.485 s**.

| Test | Result |
| --- | --- |
| Short JavaScript prompt, 43 input tokens, four warm repeats per build | **141 → 566 streamed tok/s** from the first Clasped Vision build to this release |
| Find three codes in one 203,688-token prompt | **3 of 3 correct** in 96.6 s |
| Read a 1,234 × 810 screenshot | Correctly identified both models and the recommended one in **12.8 s** |

These are separate measurements on Qwen4 35B-A3B Abliterated v3 with DFlash2. The speed comparison covers two builds within 0.4.0 development. [Test prompt, conditions and raw timings](docs/CLASPED-BENCHMARKS.md).

### Installing or updating

- **Windows x64 desktop** — Download `CLASP.Setup.0.4.0.exe` from this release. Save work and close CLASP before running it. Existing installations update in place. Keep your projects and user configuration. The installer is unsigned, so Windows may show a SmartScreen warning.
- **Optional local inference** — `Clasped-0.4.0-windows-x64.zip` is a separate download. Existing hosted, llama.cpp and NInfer users can continue with their saved provider. Neither the CLASP installer nor the Clasped ZIP includes model weights.
- **For developers** — The tagged source includes the desktop app and a separate [Clasped source folder](https://github.com/theonetwoone/CLASP/tree/v0.4.0/clasped). The GitHub-generated source archive requires a build. Use the release assets for installation.

### Clasped for Qwen4 35B-A3B

With Python 3.12 x64 installed, extract the ZIP to `%LOCALAPPDATA%\Clasped` and run `Setup.cmd`. Choose a model and its folder. Run `Clasped.cmd` for standalone use or restart CLASP for integration.

Open **Models → Clasped / Qwen4 35B-A3B** from Chat or IDE. Select a card to inspect it, then choose **Load & Use**. You can switch between turns. **Restore Saved Provider** ends the override. If you launched the session from the standalone controller, manage it in that window. Switching loads another worker and starts with a fresh cache.

Clasped manages one active model through a common local interface. The selected weights determine which native backend runs. You can keep multiple formats on disk without converting the original or running several full models at once.

| Model choice | What runs | Model files |
| --- | --- | ---: |
| Heretic V2 IQ4_XS | NInfer with vision, DFlash2, IQ4_NL Engram and loop adapter | 31.23 GiB |
| Abliterated v3 NVFP4 | QWEngine with DFlash2 and a choice of text or Clasped Vision worker | 43.67 GiB |
| AtomicChat 1.8 AD Q4_K_M | llama.cpp with MTP and the F16 image projector | 36.76 GiB |

The [model installer](https://github.com/theonetwoone/CLASP/blob/v0.4.0/clasped/CLASP-Runtime/MODELS.md) lists sizes and licenses before download. It supports a chosen folder, resumable downloads, offline verification and registration of matching existing files. Each profile pins its revisions and SHA-256 digests. Check the exact edition before reusing a GGUF. AtomicChat’s newer split releases have different files.

**Clasped Vision** uses the Abliterated checkpoint’s own vision tower on the CPU. The worker preserves image proportions and supports up to 1,024 merged image tokens per frame. Its 204,800-token window is shared by the prompt, image tokens, tools and output. A short request can keep all 40 expert layers on the GPU. A larger request maps four layers to host memory to make room for the longer cache. Placement changes between requests and clears the affected cache. The separate text profile keeps its 65,536-token window.

The supplied profiles target a single RTX 4090 on Windows. The launcher checks free VRAM, system RAM and Windows commit capacity where applicable. A busy machine may get a smaller cache, slower host or disk placement, or a load refusal. Close other GPU workloads before retrying. Remaining context in the picker is an estimate.

### Interrupted responses and tool calls

- A response can end after a complete call and half a file write. CLASP now withholds the entire unfinished batch. The agent can retry a smaller action, request more output room where supported, or retry a broken stream without streaming. Four consecutive incomplete or malformed batches stop the run as incomplete and preserve earlier completed work.
- The parser rejects ambiguous duplicate arguments where the original JSON is available. Compatibility repairs preserve punctuation and words inside quoted file bodies. Truncated XML arguments remain diagnostic evidence. Refusals and provider errors stay distinct from dropped connections.
- Supported official OpenAI Responses models retain call IDs and encrypted continuation data. Custom compatible endpoints keep their Chat Completions route. DeepSeek, Gemini and Claude retain the provider-specific reasoning fields, signatures, block order and tool associations needed for follow-up turns. A provider switch avoids replaying another provider’s private message format.
- Local Qwen4 setup and managed GGUF requests share thinking and sampling defaults. Native tool calls are tried in automatic mode, with explicit text compatibility still available. MCP tool search is scoped to the current run. Model capability, serving templates and the endpoint’s parser still matter.

### Research, design and verification

- Discovery distinguishes a gallery, a project entry and the live site. When research is enabled, CLASP can follow relevant candidates from permitted hubs. Equally relevant links can vary across runs while stronger matches keep priority. A gallery listing alone does not count as a studied design.
- Browser observations can connect input to a visible response through viewport measurements, image regions, hover and scroll samples, intermediate styles and animation timing. The agent can distinguish a change on the target from normal page movement or an unrelated video. A still image alone cannot establish easing or implementation details.
- A searchable catalog offers 211 techniques across 13 families. The agent can consult visual, motion and component methods through `tool_help`. The catalog stays out of the default prompt. The baseline describes the level of craft to look for while the brief, audience and available evidence drive the composition.
- Review tracks what the model requested, what the browser submitted, what changed and which checks failed. Current screenshots and action pairs are tied to the work under review. Missing evidence, an unavailable reviewer or a clean console alone cannot establish a visual outcome. A required render check can defer automatic completion so the agent can inspect the latest revision.
- The desktop image pipeline scales proportionally up to one megapixel where provider limits allow. A model can reopen a registered image region to inspect small type or edge detail. The original attachment remains intact.

### Capsules, project context and skills

- Baselines can use a folder or a Git repository, ref and subfolder. Ingestion filters file types, skips common credential locations and redacts recognizable secrets in sampled text. Image sampling can contribute visual evidence. Review the selected material before sending sensitive work to a hosted model. Pattern-based filtering cannot identify every secret.
- Capsule recall can change during a task as new instructions, inspections or gaps arrive. Compact references retain source identities and section locations. Ambiguous source handles require disambiguation. A helper-file write is less likely to displace the actual deliverable.
- Corrections to worked examples now persist. Editing an approved capsule creates a pending revision. If recorded feedback contradicts a verification claim, approval checks the surviving claim again. This check depends on the originating run and the feedback it recorded.
- Seven new skills cover software changes, data analysis, documents, native applications, media, research synthesis and capsule distillation. The source also includes offline tests for capsule integrity, recall and visual evidence, plus an opt-in blind comparison tool for benchmark outputs. Broader discovery and shorter prompts still need human review for originality.

### Preview, IDE and Setup

- IDE **Image Studio** opens from the workspace. **Preview** resolves the selected file or workspace app, with clearer development-server diagnostics. **Follow** shows the model’s browser actions and pauses during editing.
- In **Live Edit**, pick one element, Shift-click several, move to a parent or work on the whole page. Try changes, undo or redo, then choose **To draft** or **Send to CLASP**. Edits stay in the preview until CLASP applies a source change. Reloading can discard temporary changes.
- Setup search reaches advanced options from Essentials, keeps unsaved fields while switching views and hides credentials in endpoint summaries.

### Installer and release integrity

The updater checks the expected GitHub installer name, size and SHA-256 before launch. The installer records deployed files, backs up replaced files and preserves customized design-source settings. The uninstaller checks file hashes before removing recorded application files. Building with `npm run dist` leaves the installed app, shortcuts and shell registration alone.

This release covers Windows desktop and the optional Clasped package. Cloud adapter regression checks used simulated protocol events. The local measurements above used real model weights. Results vary with the hardware, workload and provider.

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

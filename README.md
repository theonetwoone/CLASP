# CLASP

**A local-first coding harness that builds, verifies, and proves its work.**

![CLASP — build, verify, repeat](docs/images/00-hero.png)

CLASP is a desktop agent for people who are tired of being told something works
when nobody checked.

It runs local GGUF models through llama.cpp, or a hosted provider when that is the
right tool, and puts a real workspace underneath them: files, commands, tests,
browsers, screenshots, memory, research and a finish gate that can say **no**.
The result is not a chat window with tools bolted on. It is a workbench where a
claim has to survive contact with the machine.

CLASP is built for coding, reverse engineering, research and long technical tasks
where "looks plausible" is not the same as "is true".

> **License:** CLASP is source-available proprietary software, not open source.
> Personal, non-commercial evaluation only. No resale, redistribution, rebranding,
> sublicensing, commercial use, or passing the harness off as your own. See
> [LICENSE](LICENSE).

---

## The short version

Most agents are optimized for the next token. CLASP is optimized for the next
**piece of evidence**.

- The model proposes. The host executes tools and records what happened.
- A finish can be refused when its claims are unsupported.
- Corrections are stored as exact user text, not paraphrased into a summary.
- Different domains get different proof: a rendered page, a compiled binary and a
  data notebook do not need the same checklist.
- Local models are treated as a real runtime, with hardware tuning, vision,
  context accounting and a model library that can move between machines.

It is not a wrapper around a prompt. It is a harness with an opinion about what
"done" means.

---

## The problem it was built around

Coding agents are extremely good at sounding finished. They summarize work they
did not do, claim tests they did not run, and describe a page they never rendered.
The gap between a confident sentence and a verified result is where trust dies.

CLASP closes that gap in the least magical way possible:

- execute the tool,
- record the result,
- bind the claim to the evidence,
- and refuse the finish when the binding is missing.

That is why the system can be useful with a model that is not the strongest one
available. The harness does not pretend the model is right. It makes the model's
claims inspectable.

---

## What it feels like to use

You open a project, describe the task, and watch the agent move through the same
loop a careful engineer would: read, plan, change, run, inspect, correct.

![RUN screen](docs/images/01-run.png)

When a result is visible, CLASP asks for the kind of evidence that fits it: a
screenshot, a browser runtime block, a command exit, a diff, a file identity, a
domain check. When the evidence is missing, the run continues instead of quietly
declaring victory.

Corrections you type along the way are not treated as chat noise. They update the
task, become durable criteria, and survive compaction and the next run.

---

## The design convictions

### 1. Evidence outranks prose

"It should work" is not evidence. A build exit code, a rendered state, a hashed
artifact, an inspected screenshot or a tool-backed observation is. The finish gate
is built around that distinction.

### 2. The host owns the gates

The model is allowed to propose a finish. The host decides whether the contract,
the workspace state and the evidence support it. A refusal is specific and
actionable — it names the missing criterion or evidence, not just "try again".

### 3. Current state outranks stale context

The prompt may contain an environment snapshot from the start of the run. The
working set holds the current artifact identity: path, sha256, bytes, lines and a
landmark outline. After a mutation, current disk state wins.

### 4. User authority outranks model summary

A live steer is exact user text. It is stored in the working set, in the task
contract, in the run ledger and in the session carry. Compaction cannot turn it
into a model-written paraphrase. A resumed run receives the corrections before it
reinterprets the original ask.

### 5. Different work needs different proof

A web page, a Rust binary, a data analysis and a reverse-engineering report do not
fail in the same way. Domain evaluation lenses select the evidence that actually
applies, with baseline preservation when a baseline exists and task-contract
evidence when it does not.

### 6. Local models deserve a real runtime

A local model is not a degraded cloud API. It has its own VRAM profile, context
window, vision projector, sampling behavior, server lifecycle and model formats.
CLASP treats those as first-class concerns rather than configuration trivia.

---

## A run, in practice

```text
ask
 ├─ task contract with criteria
 ├─ working set: current artifact, evidence, notebook, exact steers
 ├─ context: environment, workspace, research, skills, standards, domain lens
 ├─ model turn: reasoning + tool calls
 ├─ host: permission → execute → evidence → identity update
 ├─ finish proposal
 │    ├─ contract checks
 │    ├─ evidence checks
 │    ├─ domain checks
 │    └─ visible-delivery review
 └─ accepted, refused, continued or honestly blocked
```

The loop is dynamic. A small fix can be two turns. A large redesign can take
many. The host tracks context pressure, asks for a checkpoint, compacts, and keeps
a bounded continuity receipt instead of pretending the transcript never changed.

When a mutation happens, the working set records the new file identity. When
history is compacted, the exact steers, active criteria, artifact identity and
focused edit excerpt survive. When the model tries to edit from a stale memory of
the file, the identity mismatch is visible.

That is the everyday texture of CLASP: not a magic answer, but a system that keeps
the model's feet on the current disk.

---

## Local models, treated seriously

The current recommended local model is **Qwen4 35B-A3B Uncensored AD Q4_K_M**.

| | |
|---|---|
| Source | `AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF` |
| Weights | `Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf` |
| Vision | `mmproj-Qwen4-35B-A3B-F16.gguf` |
| Architecture | 35B total / ~3B active MoE |
| Tested context | 98,304 tokens |
| Runtime | llama.cpp, q8_0 KV cache |
| Optional boost runtime | NInfer SM89, DFlash2 K6, 200K tested profile |
| Measured VRAM | ~22.6 GB with full GPU offload and CPU expert layers |

It is the catalog top pick because it is the best local balance this project has
measured for coding, research and reverse engineering. Auto-tune still recomputes
context, GPU layers, CPU expert layers and threads for the actual machine.

### The model manager

![Model manager](docs/images/03-model-manager.png)

The same model manager opens from classic chat and from the IDE. It is an
overview, not a settings maze:

- current model and models folder;
- installed GGUFs, quick picks and recommended catalog;
- Qwen4 top pick status;
- download, runtime and embedding install controls;
- portable profile export/import;
- a confirmation-gated local llama stop control.

Downloads land in LM Studio's publisher/model layout, with the matching projector
beside the weights. Flat GGUF libraries are still discovered, so old installs are
not duplicated.

### Portable model profiles

Moving a local model setup to another machine usually means copying a huge folder
and a config full of machine-specific paths. CLASP's portable profile carries the
non-secret description instead:

- model sources and filenames;
- mmproj filenames;
- current model and quick-pick snapshots;
- installed-library identities.

It contains no HF token and no provider API key. On the destination machine, the
token is entered locally, missing selected models are downloaded, quick picks are
rebuilt and hardware tuning is recomputed. A profile is a recipe, not a copy of
the machine.

### A quick stop, where it belongs

The local llama-server control lives in the application chrome — not floating over
the composer. It appears only when a local server is running, asks for explicit
confirmation, and states that the model will need to reload. Nothing is deleted.

### NInfer boost

0.2.0 adds a second local runtime: **NInfer**, an SM89 engine for the uncensored
Qwen4 Heretic V2 `.ninfer` pack with DFlash2, MTP and Vision. It is not a
replacement for llama.cpp. It is the “more speed, same model” option.

- dedicated local port **8090**, so llama.cpp keeps 8080;
- model + Engram paths, server status, START and STOP in SETUP;
- **NINFER BOOST — QUICK START** in MODELS;
- auto-start on RUN in chat and IDE modes;
- live NInfer output tokens, decode tok/s, cache and DFlash2 acceptance in the run log;
- sampling aligned with the Qwen4 llama profile.

NInfer is user-provided: the app does not bundle the engine or the `.ninfer` packs.
The 200K profile is designed for a 24 GB RTX 4090 and is memory-tight; llama.cpp and
the 200K NInfer profile are not meant to run at the same time.

---

## Two surfaces, one engine

### Classic chat

The RUN screen is the project cockpit: workspace, task, plan and delivery in one
place. SETUP holds providers, models, tools, integrations and the model manager.

### IDE mode

![IDE mode](docs/images/04-ide.png)

IDE mode is a real workbench over the same engine:

- explorer, editor, search, git and terminal;
- command palette and editor splits;
- live reasoning and preview documents;
- assistant pane driving the same run controller;
- **MODELS** in both the top bar and status bar;
- llama stop in the status bar when a local server is running.

It is not a second agent. It is another way to operate the same session.

---

## What is inside the harness

The project is larger than a chat UI. Its main systems are:

**The agent loop.** A universal tool-use loop with task contracts, evidence
records, finish gates, context pressure handling, continuation and a working set.

**The context compiler.** A block-based prompt builder for task, environment,
workspace, research, skills, standards, memory, know-how, project commands,
expectations and domain evaluation.

**The tool layer.** Filesystem and exact edits, shell and checks, browser and
render inspection, evidence and artifacts, research, memory, MCP, model/runtime
management, media and documents.

**The local runtime.** Model catalog, Hugging Face downloads, LM Studio layout,
GGUF scanning, vision projectors, hardware fit, llama.cpp server lifecycle and
portable profiles.

**The workbench.** Classic screens, IDE mode and the shared model manager.

**The safety surface.** Path and permission gates, secret-file policy, bounded
tool payloads, honest failure classification, workspace-local dependency installs,
and a finish gate that refuses unsupported claims. Global package/toolchain
changes ask for their own explicit approval and are never covered by Full Access
or a remembered "Always" grant.

Technical detail lives in [docs/METHOD-AND-FEATURES.md](docs/METHOD-AND-FEATURES.md)
and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Built to be checked

0.2.0 adds NInfer, durable run scratchpads and action-based finish-evidence
rejections on top of the 0.1.0 harness.

This build was verified with:

- **66 check suites** passing;
- **86/86 IDE harness checks** passing, with zero failures and zero warnings;
- real renderer + engine-host screenshots;
- a compiled Windows installer.

The point of the numbers is not marketing. It is that the project takes its own
advice: a claim about a build should come with a result you can inspect.

The same rule applies to the limits. CLASP cannot make a weak model strong, fit a
model into hardware that cannot hold it, or guarantee every external service is
reachable. It can refuse to call those outcomes a success.

---

## Install

The Windows installer is attached to the
[v0.2.0 GitHub Release](https://github.com/theonetwoone/CLASP/releases/tag/v0.2.0).

![SETUP and local models](docs/images/02-setup-models.png)

Launch CLASP, open **SETUP**, choose a provider. For local work choose
`llamacpp`, then open **MODEL MANAGER** and select or download a model. Qwen4 is
the top pick.

Provider keys and HF tokens are machine-local. They are not part of this
repository and not part of a portable model profile.

## Build from source

```powershell
npm ci
npm run build
npm run dist
```

- `release/CLASP Setup 0.2.0.exe` — Windows installer
- `release/win-unpacked/CLASP.exe` — unpacked app

For development verification:

```powershell
node_modules/electron/dist/electron.exe --no-sandbox --disable-gpu dist/scripts/ide-shot.js
```

See [docs/BUILD-AND-RELEASE.md](docs/BUILD-AND-RELEASE.md).

---

## Repository guide

```text
src/main/        Electron main, IPC, engine host/session
src/core/        agent loop, context, tools, integrations, research
src/renderer/    classic UI, IDE workbench, shared model manager
scripts/         build, launch, checks, screenshots
assets/          icons, shipped skills, know-how, report assets
docs/            curated documentation and actual build screenshots
installer/       local installer (ignored by Git; GitHub Release asset)
```

## Documentation

- [Method and implemented features](docs/METHOD-AND-FEATURES.md) — how the system
  thinks and what it actually does
- [Architecture](docs/ARCHITECTURE.md) — components, data flow, invariants
- [Model manager and portable profiles](docs/MODEL-MANAGER.md) — the local model
  library
- [Build and release](docs/BUILD-AND-RELEASE.md) — build, verify, package, publish
- [Security and limitations](docs/SECURITY-AND-LIMITATIONS.md) — guardrails and
  honest limits

Earlier plans, research notes, audits and abstraction papers are intentionally not
part of this release repository. The documentation here describes the project as
it stands, not its changelog.

---

## License

**CLASP is proprietary source-available software. All rights reserved.**

You may view the source and run the unmodified software for personal,
non-commercial evaluation. You may not sell it, monetize it, use it commercially,
redistribute it, rebrand it, sublicense it, or pass the harness off as your own.

Commercial use or redistribution requires prior written permission. See
[LICENSE](LICENSE).

Copyright © 2026 theonetwoone.

<div align="center">

<img src="docs/images/00-hero.png" alt="CLASP — local-first coding harness" width="100%" />

# CLASP

**Build it. Verify it. Prove it.**

A local-first coding harness for people who are tired of an agent saying
“done” before anything was checked.

[![Latest release](https://img.shields.io/badge/release-0.4.0-E7FF45?style=for-the-badge&labelColor=0c0d0e)](https://github.com/theonetwoone/CLASP/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-E7FF45?style=for-the-badge&labelColor=0c0d0e)](#install)
[![Local first](https://img.shields.io/badge/local--first-llama.cpp%20%2B%20NInfer-E7FF45?style=for-the-badge&labelColor=0c0d0e)](#local-models)
[![License](https://img.shields.io/badge/license-proprietary%20%C2%B7%20source--available-E7FF45?style=for-the-badge&labelColor=0c0d0e)](LICENSE)

[**Download for Windows**](https://github.com/theonetwoone/CLASP/releases/latest) · [Screenshots](#screenshots) · [Docs](#documentation) · [What's new](#whats-new-in-030)

</div>

---

## The workbench, not another chat box

CLASP gives a model a real workspace: files, commands, tests, browsers,
screenshots, memory, research and a finish gate that can say **no**.

It runs **local GGUF models through llama.cpp** (or a hosted model when that is
the right tool), treats local inference as a first-class runtime, and binds every
claim to evidence the host can inspect.

> **The rule:** the model proposes. The host executes. Evidence decides.
> If the proof is missing, the run continues.

<table>
<tr>
<td width="50%">

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Local-first

Run Qwen4, Qwen3.8 or a smaller local model on your own machine. No cloud round
trip required for the core loop.

</td>
<td width="50%">

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Evidence-bound

A test that was not run, a page that was not rendered, or a file that was not
inspected is not “done”.

</td>
</tr>
<tr>
<td>

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Capsule memory

Durable, layered knowledge that survives compaction — not a transcript summary
that loses the exact instruction.

</td>
<td>

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> One harness, two surfaces

Classic RUN mode and a full IDE share the same engine, session and memory.

</td>
</tr>
</table>

---

## See it

![CLASP RUN screen](docs/images/01-run.png)

<p align="center"><em>RUN mode — one task, one loop, visible proof.</em></p>

| Classic chat | IDE workbench |
|---|---|
| ![CLASP chat](docs/images/01-run.png) | ![CLASP IDE](docs/images/04-ide.png) |

| SETUP & local models | Model Manager |
|---|---|
| ![CLASP setup](docs/images/02-setup-models.png) | ![CLASP model manager](docs/images/03-model-manager.png) |

---

## What makes it different

| | CLASP |
|---|---|
| **Finish condition** | Host-verified evidence, not model confidence |
| **Memory** | Capsules + working set + exact user corrections |
| **Local models** | Hardware auto-tune, vision projectors, model catalog, portable profiles |
| **Context** | Block compiler with pressure handling and continuation receipts |
| **Tools** | Files, shell, browser, screenshots, research, memory, MCP, media |
| **Corrections** | Stored verbatim, survive compaction and resume |
| **Interface** | RUN cockpit + IDE with the same engine |

---

## What’s new in 0.4.0

### Work from the reference

CLASP can follow a design hub to the actual project and compare rendered evidence with the work in progress. The review distinguishes visible observations from unsupported claims. A user correction can block promotion of a contradicted verification claim into global memory.

### Choose speed, context and image support

The optional [Clasped Windows runtime](clasped/README.md) runs independently or connects to Chat and IDE. It supports Qwen4 35B A3B through three engines. The Abliterated v3 vision worker uses the checkpoint’s own vision tower. Short requests keep all 40 expert layers on the GPU. Longer requests can use 204,800 tokens with four layers mapped to RAM. This build targets the RTX 4090.

The picker separates text-only profiles from image-capable profiles and reports coding measurements only where available. A 3840 × 2160 screenshot fits a 1 MP input at 1333 × 750. Originals stay intact.

### Recover from broken actions

The agent checks incomplete streams and malformed tool batches before executing actions. It can retry within the remaining budget. A model that cannot see screenshots gets an explicit evidence limitation.

### Update an existing installation

Use **Settings → Project → Updates** to enable or disable discovery. Save open work before starting Setup. CLASP 0.4.0 validates the SHA-256 of future installers against the GitHub release asset. Existing 0.3.0 clients use their earlier size check. The installer preserves unrelated files and saves files it replaces in the upgrade recovery folder.

[Read the full 0.4.0 changelog →](CHANGELOG.md)

---

## Local models

CLASP is built around local inference, not bolted onto it.

| Pick | Why it is here |
|---|---|
| **Qwen4 35B-A3B Uncensored AD Q4_K_M** | Top pick: 35B total / ~3B active MoE, vision, 98K-tested profile |
| **Qwen3.8 27B Twin Turbo 709 NEO** | Dense 27B quality, vision + thinking |
| **Qwen3.8 27B Turbo CODER 735-882** | Code-tuned imatrix IQ4_XS |
| **Qwen3.6 35B-A3B Code imatrix** | Fast MoE coding driver |
| **LFM2.5-VL 450M / Qwen3.5 0.8B–2B** | Tiny vision and smoke helpers |
| **Nanbeige4.2 3B** | Fast general model for smaller machines |

The catalog is curated and pinned to real Hugging Face repositories and filenames.
Hardware auto-tune computes the final context, GPU layers, CPU expert layers and
threads for the machine actually running the app.

### Local embeddings

The Model Manager detects installed embedding families such as **Qwen3-Embedding,
Nomic, EmbeddingGemma, BGE, E5 and GTE**. Local embeddings improve semantic
memory and know-how retrieval; they do not change model generation by themselves.
If a cloud embedding provider is active, the app says so and keeps the local
component optional.

### NInfer boost

NInfer is an optional second local runtime on its own port, with the Qwen4
Heretic `.ninfer` packs, DFlash2/MTP and a recurrent loop adapter. The loop
state is reported from the server log — `LOOP ×N ACTIVE`, layer visits and
server decode telemetry — instead of relying on a guessed UI state.

---

## Measured NInfer performance

These are measured `decode` / **output tokens per second** from CLASP's NInfer
server log on the current development machine — the same metric the NInfer
community usually quotes. Prefill and TTFT are listed separately because they
measure prompt processing, not generation speed.

**Test profile:** RTX 4090 · i9-13900KF · Qwen4-35B-A3B Heretic V2 UD-IQ4_XS ·
NInfer `--loop-adapter` with **2 passes** · 200K configured context.

| Measurement | Result |
|---|---|
| Sustained decode, long generation | **159.8–163.3 tok/s** |
| 7,714 output tokens | 48.3 s → **163.3 tok/s** |
| 13,247 output tokens | 84.5 s → **159.8 tok/s** |
| Observed 5-second decode windows | **118–182 tok/s** |
| Best short-context decode window | **202.5 tok/s** |
| Prefill (prompt processing) | **0.94k–5.12k tok/s** depending on prompt/cache |
| TTFT | **1.1–3.4 s** |
| DFlash2 draft acceptance | **19–39%** |

For context: an ordinary local agent loop often lands closer to 80–120 tok/s on
the same class of model. A **sustained ~160 tok/s with a 2-pass recurrent loop**
is the number worth showing — it is real measured output speed, not a
prefill-only best case.

**Caveat:** these are this machine's numbers with this model, adapter, context
and runtime build. They are not a universal benchmark; shorter prompts and
warm cache produce higher peaks, while long context and sampling changes lower
the sustained rate.

---

## Install

### Windows 10 / 11

1. Open the [latest release](https://github.com/theonetwoone/CLASP/releases/latest).
2. Download **CLASP.Setup.0.4.0.exe**.
3. Run it. Choose an install folder (fresh install) or let it update the existing
   installation in place.
4. Launch **CLASP**, open **MODELS**, and install or select a model.

The installer is currently **unsigned**; Windows SmartScreen may warn. Verify the
download against the release’s SHA-256 when available.

### From source

```powershell
npm ci
npm run build
npm run dist
```

Outputs:

```text
release/CLASP Setup 0.4.0.exe   Windows installer
release/win-unpacked/CLASP.exe  Unpacked app
```

---

## Built to be checked

CLASP’s own release gate covers:

- **69** core check suites
- **13/13** gap-closure checks
- **53/53** UI smoke checks
- **13/13** MCP dev self-test checks
- offline contract checks
- model-profile and model-manager UI checks
- fresh install, in-place update, shortcuts, context menus, PATH and uninstall

A claim about a build should come with a result you can inspect. CLASP tries to
hold itself to the same rule.

---

## Documentation

| Document | What it covers |
|---|---|
| [METHOD-AND-FEATURES.md](docs/METHOD-AND-FEATURES.md) | How the harness thinks and what it implements |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data flow and invariants |
| [MODEL-MANAGER.md](docs/MODEL-MANAGER.md) | Local models, embeddings and portable profiles |
| [BUILD-AND-RELEASE.md](docs/BUILD-AND-RELEASE.md) | Build, verify, package and publish |
| [SECURITY-AND-LIMITATIONS.md](docs/SECURITY-AND-LIMITATIONS.md) | Guardrails and honest limits |
| [IDE-MODE-CONTRACT.md](docs/IDE-MODE-CONTRACT.md) | IDE ownership and contracts |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

---

## Credits

CLASP is the harness. It does not claim authorship of the models, runtimes,
quantizations or adapters it runs. Credit belongs to their creators.

| Component | Creator / source | Used for |
|---|---|---|
| **NInfer / NInfer-all** | [iamwavecut (WaveCut)](https://github.com/iamwavecut/ninfer-all) | Optional high-throughput local runtime on port 8090 |
| **QWEngine and NVFP4** | [satellitedown](https://github.com/satellitedown/qwengine), [Integral Inference](https://huggingface.co/Integral-Inference/Qwen4-35B-A3B-NVFP4), [Abliterated v3](https://huggingface.co/satellitedown/Qwen4-35B-A3B-NVFP4-Abliterated) | Clasped uses a modified engine for Qwen4 vision and adaptive memory placement. See the [notices](clasped/build/THIRD_PARTY_NOTICES.md). |
| **NInfer for RTX 4090 and Heretic V2** | [spk-c](https://github.com/spk-c/ninfer-all-rtx4090), [SPK1337](https://huggingface.co/SPK1337/Qwen4-35B-A3B-Uncensored-Unsloth-NInfer-v3), [Unsloth](https://huggingface.co/unsloth) | Windows engine builds and vision-enabled NInfer checkpoints |
| **DFlash2** | [incoai](https://huggingface.co/incoai/Qwen4-35B-A3B-DFlash2) and [RadixArk](https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2) | Speculative decoding in the NVFP4 and Heretic profiles |
| **Image encoding** | [PyTorch](https://pytorch.org/), [Pillow](https://python-pillow.org/), [Hugging Face safetensors](https://github.com/huggingface/safetensors), [NumPy](https://numpy.org/) | Local preprocessing and vision inference using the Qwen checkpoint |
| **Looped Qwen4-35B-A3B adapter** | Jason Titus ([sliderforthewin](https://huggingface.co/sliderforthewin/Looped-Qwen4-35B-A3B)), converted and packaged by [WaveCut](https://huggingface.co/WaveCut/Looped-Qwen4-35B-A3B-Adapter-NInfer-v3) | Recurrent-depth adapter (`--loop-adapter`) |
| **Qwen4 / Qwen3.x / Qwen3-Embedding** | [Qwen team, Alibaba Cloud](https://huggingface.co/Qwen) | Base models and embedding model families |
| **NInfer Qwen4 packs / Engram** | [WaveCut on Hugging Face](https://huggingface.co/WaveCut) | `.ninfer` model and Engram artifacts, including UD-IQ4_XS and n-gram tables |
| **Qwen4 Uncensored GGUF** | [AtomicChat](https://huggingface.co/AtomicChat) | Catalog top pick and local quantization |
| **Qwen3.8 / Qwen3.6 / Qwen3.5 community GGUFs** | [DavidAU](https://huggingface.co/DavidAU), [Unsloth](https://huggingface.co/unsloth), [bartowski](https://huggingface.co/bartowski), and upstream model authors | Featured and fallback catalog models |
| **llama.cpp** | [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp) | Default local GGUF runtime |
| **Hugging Face Hub** | [Hugging Face](https://huggingface.co) | Model distribution API and download infrastructure |
| **Electron** | [Electron / OpenJS Foundation](https://www.electronjs.org) | Desktop runtime |

If a model card or repository carries its own license or acceptable-use terms,
those terms apply to that artifact. CLASP's license applies only to CLASP's own
code and documentation.

---

## License

**CLASP is proprietary, source-available software. All rights reserved.**

You may view the source and run the unmodified software for personal,
non-commercial evaluation. You may not sell, monetize, redistribute, rebrand,
sublicense, or use it commercially without prior written permission.

The license additionally protects the capsule/abstraction architecture and
prohibits using CLASP or its outputs to train, fine-tune or distill models.

See [LICENSE](LICENSE) for the full terms.

<div align="center">

**CLASP** · built for the next piece of evidence.

</div>

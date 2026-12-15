<div align="center">

<img src="docs/images/00-hero.png" alt="CLASP — local-first coding harness" width="100%" />

# CLASP

A Windows app for working on code with a local or hosted model. Open a project, give the model a task and follow along in Chat or the IDE.

[![Latest release](https://img.shields.io/badge/release-0.4.0-E7FF45?style=for-the-badge&labelColor=0c0d0e)](https://github.com/theonetwoone/CLASP/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-E7FF45?style=for-the-badge&labelColor=0c0d0e)](#install)
[![Local first](https://img.shields.io/badge/local--first-llama.cpp%20%2B%20NInfer%20%2B%20Clasped-E7FF45?style=for-the-badge&labelColor=0c0d0e)](#local-models)
[![License](https://img.shields.io/badge/license-proprietary%20%C2%B7%20source--available-E7FF45?style=for-the-badge&labelColor=0c0d0e)](LICENSE)

[**Download for Windows**](https://github.com/theonetwoone/CLASP/releases/latest) · [Install](#install) · [Screenshots](#screenshots) · [Benchmarks](#benchmarks) · [Clasped](clasped/README.md) · [Changelog](CHANGELOG.md)

</div>

---

If a menu breaks on a narrow screen, select it in Live Preview and describe what went wrong. CLASP can trace it back to the source, edit the code and try the menu again at the same width. You can watch the clicks, inspect the diff and check the new screenshot yourself.

The same session can run your test suite, search the project, work with images in Image Studio and call tools you’ve connected through MCP.

## Benchmarks

**566 tok/s on one RTX 4090** with [Clasped Vision](clasped/README.md), the optional local runtime for Qwen4 35B-A3B. The first build kept four expert layers in system memory, even for a short prompt. Letting those layers stay on the GPU brought the same 256-token reply down from **1.93 seconds to 0.485 seconds**.

| What we tried on Qwen4 Abliterated v3 with DFlash2 | What we measured |
| --- | --- |
| Generate JavaScript from a 43-token prompt | **141 → 566 tok/s (4.0×)** from the first Clasped Vision build to 0.4.0, median of four warm runs per build |
| Find three codes in a 203,688-token prompt | **All three correct** in 96.6 seconds with a 204,800-token window |
| Read a 1,234 × 810 screenshot of the model picker | **12.8 seconds** to name both models and identify the recommended one |

The speed figure covers streamed output after the first token, with reasoning off. The screenshot and long prompt were separate tests. [See the prompt, hardware and all 12 timings](docs/CLASPED-BENCHMARKS.md) or [jump to longer NInfer generations](#ninfer-performance).

## Working in CLASP

<table>
<tr>
<td width="50%">

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Model choice

Run a GGUF file with llama.cpp, use NInfer or connect Clasped. You can also use a hosted provider such as OpenAI, Anthropic, DeepSeek or Gemini.

</td>
<td width="50%">

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Checking a change

CLASP records which commands ran and what the browser showed. If a task requires a fresh render, CLASP can send the model back to inspect the latest change.

</td>
</tr>
<tr>
<td>

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Capsule memory

Capsules keep project decisions, corrections and links to their sources available when a long conversation gets shortened. You can review what gets saved.

</td>
<td>

### <img src="docs/images/clasp-block.svg" width="14" height="14" alt="" /> Chat and IDE

Switch from a conversation to the editor without starting over. Both views share your session, tools and project memory.

</td>
</tr>
</table>

---

## Screenshots

![CLASP RUN screen](docs/images/01-run.png)

<p align="center"><em>RUN mode shows the task, tool calls and results as they come in.</em></p>

| Classic chat | IDE workbench |
|---|---|
| ![CLASP chat](docs/images/01-run.png) | ![CLASP IDE](docs/images/04-ide.png) |

| SETUP & local models | Model Manager |
|---|---|
| ![CLASP setup](docs/images/02-setup-models.png) | ![CLASP model manager](docs/images/03-model-manager.png) |

---

## What’s new in 0.4.0

**Edit a page while it’s running.** In Live Preview, choose **Live Edit** and click an element. Shift-click to select more. Try a change, undo it or send the selection and your notes to CLASP. Preview edits are temporary until the change reaches the source files.

**Work from a reference.** With research enabled, CLASP can follow a gallery entry to the live site and check how an element responds to hover or scroll. If you supply a screenshot, the model can zoom in on a region. A 3840 × 2160 image fits a 1 MP input at 1333 × 750, and the original stays intact.

**Pick a model that can see the page.** The model picker shows which profiles accept images, how much context they have and which ones have speed measurements. The optional [Clasped download](clasped/README.md) also works as a standalone local server.

**Recover interrupted tool calls.** If the connection drops halfway through a file write request, CLASP checks the arguments before running it. It can ask the model to retry within the remaining budget.

[All changes in 0.4.0](CHANGELOG.md) · [Install and upgrade notes](RELEASE.md)

---

## Local models

If you already have a GGUF, start with **Models** and llama.cpp. CLASP estimates the context size, GPU layers and thread count for your hardware. For an image-capable GGUF you’ll also need the matching vision projector.

### Qwen4 with Clasped

Clasped lets you switch between these Qwen4 35B-A3B profiles on a single RTX 4090. Only one worker runs at a time. Choose **Full profile** for the listed context. A switchable desktop session uses 98,304 tokens across compatible profiles.

| Weights | Engine | Input | Full context |
| --- | --- | --- | ---: |
| Abliterated v3 NVFP4 | Clasped Vision | Text and images | 204,800 |
| Same NVFP4 files | QWEngine | Text | 65,536 |
| Heretic V2 IQ4_XS | NInfer with the two-pass adapter | Text and images | 204,800 |
| AtomicChat Q4_K_M | llama.cpp with projector | Text and images | 98,304 |

The [model guide](clasped/CLASP-Runtime/MODELS.md) lists the exact files and disk space for each profile. You can register matching files you already have.

### Other local models

The catalog also includes Qwen3.8 27B Twin Turbo and Turbo CODER, Qwen3.6 35B-A3B Code, Nanbeige4.2 3B and smaller models such as LFM2.5-VL 450M and Qwen3.5 0.8B–2B.

For searching project memory by meaning, Model Manager can use local embeddings from Qwen3-Embedding, Nomic, EmbeddingGemma, BGE, E5 or GTE. You can run CLASP without a separate embedding model.

### NInfer performance

These earlier measurements come from NInfer’s server log on an RTX 4090 and i9-13900KF. We used Qwen4 Heretic V2 UD-IQ4_XS with DFlash2, a 200K context setting and two passes through the recurrent adapter. The log shows when the loop is active.

| Server measurement | Observed range |
| --- | ---: |
| Sustained decode on long replies | **159.8–163.3 tok/s** |
| Five-second decode windows | 118–182 tok/s |
| Prompt processing | 940–5,120 tok/s |
| Time to first token | 1.1–3.4 s |
| DFlash2 draft acceptance | 19–39% |

The NInfer runs used a different checkpoint, longer replies and a second pass through part of the network. For a direct comparison of memory layouts on the same prompt, use the [Clasped Vision measurements](docs/CLASPED-BENCHMARKS.md).

---

## Install

### Windows 10 or 11, x64

1. Download **CLASP.Setup.0.4.0.exe** from [Releases](https://github.com/theonetwoone/CLASP/releases/tag/v0.4.0). The installer is unsigned, so Windows may show a SmartScreen warning. Compare the download with `SHA256SUMS.txt` on the release page.
2. Save your work, close CLASP if it’s open and run Setup. For an upgrade, use the same Windows account. Setup keeps your settings and saves copies of replaced application files in `.clasp-upgrades`.
3. Open **Models** and select a local model or a hosted provider. You can change automatic update checks under **Settings → Project → Updates**.

**Optional Clasped setup.** Download **Clasped-0.4.0-windows-x64.zip** separately. Install Python 3.12 x64, extract the ZIP to `%LOCALAPPDATA%\Clasped` and run `Setup.cmd`. Choose where your models live. Restart CLASP and select **Models → Clasped → Load & Use**, or run `Clasped.cmd` on its own. [Full setup instructions](clasped/README.md)

### Build from source

On Windows with Node.js 22.3 or later and the [Windows build prerequisites](docs/BUILD-AND-RELEASE.md) installed, run these commands from the repository root.

```powershell
npm ci
npm run dist
```

This produces `release/CLASP Setup 0.4.0.exe` and an unpacked app at `release/win-unpacked/CLASP.exe`. The [build guide](docs/BUILD-AND-RELEASE.md) covers the test commands and packaging checks.

---

## Documentation

| Document | What it covers |
|---|---|
| [METHOD-AND-FEATURES.md](docs/METHOD-AND-FEATURES.md) | How CLASP runs a task |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data flow and invariants |
| [MODEL-MANAGER.md](docs/MODEL-MANAGER.md) | Local models, embeddings and portable profiles |
| [BUILD-AND-RELEASE.md](docs/BUILD-AND-RELEASE.md) | Build, verify, package and publish |
| [SECURITY-AND-LIMITATIONS.md](docs/SECURITY-AND-LIMITATIONS.md) | Permissions and known limitations |
| [IDE-MODE-CONTRACT.md](docs/IDE-MODE-CONTRACT.md) | IDE ownership and contracts |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

---

## Credits

CLASP relies on the work of the runtime developers, model authors and maintainers listed below.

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

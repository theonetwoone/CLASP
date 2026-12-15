# Clasped for Windows x64

Run Qwen4 35B A3B locally through one authenticated endpoint. Clasped runs independently of CLASP. You can also use its model picker from the CLASP desktop app. This Windows build targets a single **RTX 4090** with recent NVIDIA drivers. The reference PC has 64 GB of RAM. The admission checks use free GPU memory and Windows commit headroom before loading. A game or another inference engine can prevent a load.

## Install from a release

1. Download **Clasped-0.4.0-windows-x64.zip** and the SHA-256 list from [Releases](https://github.com/theonetwoone/CLASP/releases/latest). Compare the ZIP with `Get-FileHash .\Clasped-0.4.0-windows-x64.zip` and extract the contents. Use `%LOCALAPPDATA%\Clasped` for desktop discovery, with Setup.cmd directly inside that folder. Another writable directory works for standalone use.
2. Install [Python 3.12 x64](https://www.python.org/downloads/windows/) with Tk and the Windows launcher, and the [Visual C++ x64 runtime](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) if needed. Run **Setup.cmd**. Pick a model, enter its exact folder or accept the default, and review the download and license prompts. You can register verified files offline after dependencies are installed. Run setup again to add another model.
3. Start **Clasped.cmd**, choose the model, then select **Load model**. Use **API access** for the session URL, model ID and optional copy of the private bearer token. Keep the token private. The controller binds to 127.0.0.1:18084 and unloads idle workers after 15 minutes. Closing it ends the session.
4. For Chat and IDE, close the standalone controller and restart CLASP. Open **Models → Clasped**, select the profile, then **Load & Use**. Alternatively use **Open CLASP** from the controller with the default desktop installation. Use one controller at a time.

The ZIP contains the CLASP controller and native Windows workers. The [model guide](CLASP-Runtime/MODELS.md) lists the separate weights, adapters and exact sizes. Setup uses an isolated environment, the selected backend dependencies, and immutable model revisions. No provider key is needed. Avoid sharing your configured directory because it can contain personal model paths, logs and downloads.

| Checkpoint | Engine | Inputs | Default context |
|---|---|---|---:|
| Abliterated v3 with DFlash2 | Clasped Vision, derived from QWEngine | Text and still images | 204,800 |
| Same NVFP4 files | QWEngine | Text | 65,536 |
| Heretic V2 with Engram and T2 adapter | NInfer | Text and still images | 204,800 |
| AtomicChat Q4_K_M with projector | llama.cpp | Text and still images | 98,304 |

Use **Full profile** for the large window. A switchable desktop session advertises 98,304 tokens across compatible profiles. The private server accepts OpenAI-style chat completions with inline PNG, JPEG or WebP data URLs on user messages in the vision worker. The original weights remain in their native formats. One worker runs at a time. Image features come from the selected checkpoint. The image encoder uses CPU memory so the GPU can retain more experts. Repeated images can reuse features within that worker. Images are never sent to another provider by this runtime.

## How to interpret speed

A test on one 4090 produced a median **566 tokens/s** for four warmed JavaScript requests of 43 input and 256 output tokens each, measured after the first token with reasoning disabled. The same worker read a real near-megapixel screenshot in **12.8 s** and retrieved all three requested codes from **203,688 tokens** in **96.6 s**. These measurements cover different workloads. Image encoding, load, prefill and tool use can dominate total time. A profile can have 204,800 tokens of capacity even when the current request uses only a small fraction of that space.

For the elastic worker, the prompt, output allowance and 512-token reserve determine whether to keep 40 expert layers on the GPU. Above a combined 49,152 tokens it reclaims the short-request expert space for K/V and maps four layers from system memory. A placement change drops cached snapshots and replays the supplied request. This does not change model, lower the output allowance or discard the prompt.

## Advanced use

From CLASP-Runtime, run `.\.venv\Scripts\python.exe service.py --load qwen4-abliterated-vision` for a terminal server. A new session token is printed in the terminal. Use `GET /v1/models` and `POST /v1/chat/completions`. Do not expose the port to other devices. Each request must use a supported profile ID. Model tooling and permission checks in CLASP are separate from the inference API.

For a clean native build from this repository see [build instructions](build/README.md). Check [third-party credits and terms](build/THIRD_PARTY_NOTICES.md) and the [project license](../LICENSE). The project license covers original CLASP code. Upstream components retain their own licenses. Model licenses and dependency terms apply separately.

For an upgrade, stop the controller and keep your profiles.json, model directories and any custom settings. Extract the new release into a separate folder first and compare changes before replacing modified files. Setup preserves existing profile paths unless explicitly relocated. You can also keep multiple standalone folders on different drives.

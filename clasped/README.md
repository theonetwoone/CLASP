# Clasped for Windows x64

Run Qwen4 35B A3B locally through one authenticated endpoint. Clasped runs independently of CLASP. You can also use its model picker from the CLASP desktop app. This Windows build targets a single **RTX 4090** with recent NVIDIA drivers. The reference PC has 64 GB of RAM. The admission checks use free GPU memory and Windows commit headroom before loading. A game or another inference engine can prevent a load.

## Inside CLASP for Windows

The Windows installer includes a private Clasped controller, CPython 3.12 x64, the controller wheels, the native host and the QWEngine text and vision workers. No model is downloaded during app installation. The app extracts its private runtime when you set up a model. Keep the model folder outside the app and the runtime folder so future updates can reuse it.

Open **Models → Clasped**. Review the size and sources for one model and select a folder. You can register matching existing files from that exact folder or download the missing files there. Setup verifies the selected model and its matching adapters. For example, the two Abliterated profiles share the same files. No other checkpoint is selected by that choice. Start the same download in the same folder after an interruption to resume.

The first setup for each engine needs internet access for additional libraries, even when reusing local weights. Allow several GB of temporary space on the system drive. Abliterated uses pinned CUDA libraries and CPU PyTorch. Heretic uses the NInfer runtime pack. AtomicChat uses the llama.cpp and CUDA runtime packs. Check the [model guide](CLASP-Runtime/MODELS.md) for precise file layouts. Install the [Microsoft Visual C++ x64 runtime](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) if a native library reports a missing Visual C++ dependency.

## Standalone ZIP

1. Get the Clasped Windows x64 ZIP and its matching SHA-256 list from the same [release](https://github.com/theonetwoone/CLASP/releases). Check the ZIP with `Get-FileHash` before extracting it. Use `%LOCALAPPDATA%\Clasped` for desktop discovery, with Setup.cmd directly inside that folder. Another writable directory works for standalone use.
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

Clasped Vision chooses the number of GPU expert layers from the prompt, the allowed output and 512 tokens of headroom. It keeps the same model, output allowance and 204,800-token maximum throughout. The worker reserves the memory once. It reuses space for the attention cache as the request grows.

| Required space including headroom | GPU layers | Layers mapped from system RAM |
| --- | ---: | ---: |
| Through 49,152 | 40 | 0 |
| Through 86,016 | 39 | 1 |
| Through 122,880 | 38 | 2 |
| Through 159,744 | 37 | 3 |
| Larger requests up to the native window | 36 | 4 |

Changing placement clears cached snapshots and replays the supplied request. Repeatedly switching across a boundary can cost more time than it saves on a short reply.

On one RTX 4090, a 36,857-token synthetic input with a 16,384-token output allowance produced identical 490-token JavaScript responses in three trials per build. Median decode rose from 143.84 to 305.38 tok/s. The first uncached request took 20.49 seconds on the old placement and 9.39 seconds with the new one. The next two calls in each set reused 36,352 tokens. This test used greedy sampling with thinking off. Reasoning, tool calls, image encoding and real project content have different costs.

For a tagged desktop stream the worker sends prefill progress and sampled counts of committed tokens. These include reasoning and buffered tool calls. The final speed uses the generation time after the first token. The desktop stores a performance receipt with the run.

## Advanced use

From CLASP-Runtime, run `.\.venv\Scripts\python.exe service.py --load qwen4-abliterated-vision` for a terminal server. A new session token is printed in the terminal. Use `GET /v1/models` and `POST /v1/chat/completions`. Do not expose the port to other devices. Each request must use a supported profile ID. Model tooling and permission checks in CLASP are separate from the inference API.

For a clean native build from this repository see [build instructions](build/README.md). Check [third-party credits and terms](build/THIRD_PARTY_NOTICES.md) and the [project license](../LICENSE). The project license covers original CLASP code. Upstream components retain their own licenses. Model licenses and dependency terms apply separately.

For an upgrade, stop the controller and keep your profiles.json, model directories and any custom settings. Extract the new release into a separate folder first and compare changes before replacing modified files. Setup preserves existing profile paths unless explicitly relocated. You can also keep multiple standalone folders on different drives.

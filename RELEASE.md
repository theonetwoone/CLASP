# CLASP 0.4.0 for Windows

[Release downloads](https://github.com/theonetwoone/CLASP/releases/tag/v0.4.0) · [Full changelog](CHANGELOG.md) · [Clasped Vision measurements](docs/CLASPED-BENCHMARKS.md) · [Build guide](docs/BUILD-AND-RELEASE.md)

## Choose a download

| File | When to use it |
| --- | --- |
| `CLASP.Setup.0.4.0.exe` | Install or update the Windows x64 desktop app, including Chat, IDE, Image Studio and Live Preview. |
| `Clasped-0.4.0-windows-x64.zip` | Optional standalone local runtime and desktop integration for Qwen4 35B-A3B on an RTX 4090. |
| Source archive for `v0.4.0` | Inspect the [desktop](src/) and [runtime](clasped/) sources or reproduce a build. |

The two packages are independent. Using a hosted provider or the existing llama.cpp and NInfer integrations requires only the desktop app. Model weights are separate downloads.

## Update CLASP

1. Save your work and close CLASP. Back up any changes you made directly to the installed application.
2. Run the installer from this release. For an existing installation, use the same Windows account. You can also search Setup for **Updates** and use the in-app installer when offered.
3. Reopen CLASP and confirm your project, saved provider and preferred model. For a CLI check, open a fresh terminal and run `clasp --help`.

Setup installs per user. It records deployed files in `.clasp-installed.json`. When replacing files, it keeps recovery copies under `.clasp-upgrades` in the installation directory. If you customized design-source JSON, your version stays active and the incoming default is available for comparison. Project folders and user settings are independent of this receipt. Keep your own backup of important data.

The installer is unsigned. Use the official release page, compare the SHA-256 digest before running a manual download and check the filename. A matching digest verifies the downloaded bytes against the release. It does not establish a Windows publisher identity.

## Add Clasped if you want local Qwen4

Install Python 3.12 x64 with Tk and use a current NVIDIA driver. Extract the ZIP so the desktop integration sees `%LOCALAPPDATA%\Clasped\Setup.cmd`. Open **Setup.cmd**, select a model, and choose an existing folder or a new destination. Setup asks separately about dependencies and model files. Allow about 3 GB for dependencies plus 31.23–43.67 GiB for one model set. Keep extra working space for temporary downloads and extraction.

Run **Clasped.cmd** to start the standalone controller. For integrated use, restart CLASP and choose **Models → Clasped / Qwen4 35B-A3B → Load & Use**. Let one controller manage the GPU. Use **Restore Saved Provider** to leave a session started from CLASP.

- **Heretic V2** supports text and images through NInfer. It includes a separate Engram table and loop adapter.
- **Abliterated v3** uses QWEngine. The short text profile and the 204,800-token elastic vision worker share one checkpoint. A longer request can move four expert layers to host memory.
- **AtomicChat** uses the pinned single-file GGUF with its F16 projector through llama.cpp. Check the [file and model guide](clasped/CLASP-Runtime/MODELS.md) before reusing a download.

The launcher may decline to load when other programs occupy GPU or system memory. Close unused local engines, check the selected profile and retry. The full window includes the answer budget and any images, history and tool results.

## Try the changes

- In Preview, enable **Follow** to see browser actions. In **Live Edit**, pick an element, adjust it, then use **To draft** to review the request before sending. Save the source change through the agent before reloading the preview.
- For a visual reference, describe what matters and whether you want close reproduction or loose inspiration. Ask for the result to be checked at the intended screen sizes and after the key interaction. A gallery card can help discovery, while the actual page provides stronger evidence of layout and motion.
- If a run ends as incomplete, check its last successful results. CLASP withholds damaged tool batches. Resume from the saved work and inspect any remaining requirements before accepting the result.

The [CLASP license](LICENSE) governs the application. Review the licenses for separately supplied engines, adapters, model weights and dependencies before use. This release covers Windows x64.

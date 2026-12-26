# CLASP 0.4.11 for Windows x64

[Download for Windows](https://github.com/theonetwoone/CLASP/releases/tag/v0.4.11) · [Full changelog](CHANGELOG.md) · [Clasped Vision measurements](docs/CLASPED-BENCHMARKS.md) · [Build guide](docs/BUILD-AND-RELEASE.md)

**For Chat and IDE, download the Windows installer.** It includes Clasped, Python and the controller dependencies. Choose which model to download, use an existing model folder or connect a hosted provider.

## What’s new in 0.4.11

- **Free up GPU memory.** Open **Models → Clasped → Config** to adjust memory, context and sampling per model. The controls explain what can affect speed or quality. **Clear GPU** unloads the local worker. [Tuning guide](docs/CLASPED-TUNING.md)
- **Use your desktop GPU from a laptop.** Pair both PCs in **Models → Linked PC** over a private LAN or Tailscale. The desktop runs the model. The laptop runs the tools. [Pairing guide](docs/LAPTOP-LINK.md)
- **Work from a picture.** Tell CLASP which parts you want to keep. It can use the picture as inspiration, reproduce the composition or incorporate the original asset. The new Imprint renderer can turn drawing instructions into editable Canvas and WebGL2 scenes.
- **Get more useful reviews.** CLASP now distinguishes missing evidence from a visible defect. Testing another control or viewport counts as progress. A new task gets less carryover from previous projects.
- **Reuse a repository.** Evolve can inspect a trusted repository, preview the skills and MCP tools it declares, and import the parts you approve. [Repository modes](docs/REPO-MODES.md)
- **Retry an update.** If CLASP Link is still running, close it and choose **Retry install**. The updater can reuse the verified installer.

**Coming from an older build?** Your current updater handles the first upgrade. If CLASP closes without reopening, save any other work, close CLASP and CLASP Link, then run [CLASP.Setup.0.4.11.exe](https://github.com/theonetwoone/CLASP/releases/download/v0.4.11/CLASP.Setup.0.4.11.exe) once using the same account and installation folder.

## Choose a download

| File | When to use it |
| --- | --- |
| `CLASP.Setup.0.4.11.exe` | Install or update the Windows desktop app, including Chat, IDE, Image Studio, Live Preview and the Clasped kit. |
| `Clasped-0.4.11-windows-x64.zip` | Run an independent local server for Qwen4 35B-A3B on an RTX 4090. |
| `SHA256SUMS.txt` | Compare the SHA-256 digest of your download with the corresponding filename. |
| Source archive for `v0.4.11` | Inspect the [desktop](src/) and [runtime](clasped/) sources. Use a Git checkout of this tag for packaging. |

You can check a manual installer download with `Get-FileHash -Algorithm SHA256 -LiteralPath '.\CLASP.Setup.0.4.11.exe'` in PowerShell.

## Update CLASP

1. Save your work and close CLASP and CLASP Link. Back up any changes you made directly to the installed application.
2. Run the installer from this release. For an existing installation, use the same Windows account and directory. You can also search Setup for **Updates** and use the in-app installer when offered.
3. Reopen CLASP and confirm your project, saved provider and preferred model. For a CLI check, open a fresh terminal and run `clasp --help`.

Setup installs per user. It records deployed files in `.clasp-installed.json`. When replacing files, it keeps recovery copies under `.clasp-upgrades` in the installation directory. If you customized design-source JSON, your version stays active and the incoming default is available for comparison. Project folders and user settings are independent of this receipt. Keep your own backup of important data.

The installer is unsigned. Use the official release page, compare the SHA-256 digest before running a manual download and check the filename. A matching digest verifies the downloaded bytes against the release. It does not establish a Windows publisher identity.

## Set up local Qwen4 in CLASP

The bundled runtime targets one RTX 4090 with a recent NVIDIA driver. The reference PC has 64 GB RAM. Allow several GB of temporary space on the Windows drive in addition to the model files. The first setup of each engine needs internet access for additional libraries, even when reusing weights.

1. Open **Models → Clasped** in Chat or the IDE. Check the installed profiles first.
2. Choose **Use files** for a complete model folder or **Download** to fetch a single package. Review its size, location and license terms. Keep the model folder outside the application directory. Restart an interrupted download with the same model and folder to resume.
3. Keep CLASP open during setup. Once ready, select a profile and choose **Load & use**. For screenshots, pick **Text + images**. **Restore saved provider** ends the temporary session. See the [model picker guide](docs/MODEL-MANAGER.md).

- **Heretic V2** (31.23 GiB) supports text and images through NInfer. It includes a separate Engram table and loop adapter.
- **Abliterated v3** (43.67 GiB) uses QWEngine. The short text profile and the 204,800-token elastic vision worker share one checkpoint. A longer request can move four expert layers to host memory.
- **AtomicChat** (36.76 GiB) uses the pinned single-file GGUF with its F16 projector through llama.cpp. Check the [file and model guide](clasped/CLASP-Runtime/MODELS.md) before reusing a download.

The launcher may decline to load when other programs occupy GPU or system memory. Close unused local engines, check the selected profile and retry. The full window includes the answer budget and any images, history and tool results.

## Run Clasped on its own

The optional ZIP requires Python 3.12 x64 with Tk and the Windows launcher. Extract it to a writable folder. Use `%LOCALAPPDATA%\Clasped` for desktop discovery, with **Setup.cmd** directly inside it. Run **Setup.cmd**, choose a model, confirm its dependencies and register or download the files. Run **Clasped.cmd** to start the controller. Use one controller at a time. [Clasped setup and troubleshooting](clasped/README.md)

## Try the changes

- In Preview, enable **Follow** to see browser actions. In **Live Edit**, pick an element, adjust it, then use **To draft** to review the request before sending. Save the source change through the agent before reloading the preview.
- For a visual reference, describe what matters and whether you want close reproduction or loose inspiration. Ask for the result to be checked at the intended screen sizes and after the key interaction. A gallery card can help discovery, while the actual page provides stronger evidence of layout and motion.
- If a run ends as incomplete, check its last successful results. CLASP withholds damaged tool batches. Resume from the saved work and inspect any remaining requirements before accepting the result.

The [CLASP license](LICENSE) governs the application. Review the licenses for separately supplied engines, adapters, model weights and dependencies before use. This release covers Windows x64.

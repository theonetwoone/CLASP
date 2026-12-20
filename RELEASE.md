# CLASP 0.4.7 for Windows x64

[Release downloads](https://github.com/theonetwoone/CLASP/releases/tag/v0.4.7) · [Full changelog](CHANGELOG.md) · [Clasped Vision measurements](docs/CLASPED-BENCHMARKS.md) · [Build guide](docs/BUILD-AND-RELEASE.md)

**For Chat and IDE, download the Windows installer.** It includes Clasped, Python and the controller dependencies. You can connect a hosted provider, use another local engine or set up one Qwen4 model from **Models → Clasped**. No weights download by default.

## Changes in 0.4.7

- **Install & restart** keeps a progress window open while CLASP exits. The updater verifies the download, checks the installed version and waits for the new window. If installation fails, it explains what happened and offers a recovery folder.
- **Phone pairing** is beside Models in Chat and IDE. [CLASP Link 1.2](docs/PHONE-LINK.md) lets you share a running model or a selected folder. You choose the network and approve the device. Compatible sessions last until you disconnect, stop sharing or close Link. Pairing codes still expire after five minutes.
- **Clasped** keeps a model available during a paired session. The standalone ZIP includes the same updated connection support.

**Upgrading from an older build?** The update starts with the helper you already have. If CLASP closed without reopening, run the 0.4.7 installer from [Releases](https://github.com/theonetwoone/CLASP/releases/tag/v0.4.7) once, using your existing account and installation folder. Close CLASP and CLASP Link first. The new helper handles subsequent updates.

## Included since 0.4.5

- The shared model picker shows storage, supported inputs, context and the workload behind a speed measurement. It can verify existing files, download one model package or import selected GGUF entries. Open the picker again to check progress or cancel.
- Chat and IDE show live Clasped activity and token counts. When generation is underway, the decode rate helps distinguish a slow reply from time spent loading a model or processing the prompt.
- Evolve review keeps failed selections and displays the reason when an approval check fails. The result distinguishes approval of the capsule from saving its skill file.
- Fresh visual tasks defer prior examples and the local skill catalogue until needed. Pinned guidance remains available.
- Research can inform a creative decision. Search results and links alone cannot verify a rendered design.
- The reviewer first sees the request, permitted references and rendered work. Recorded interaction outcomes support separate behavior checks.
- **Brain → On** lets the same model compare possible directions for an eligible open design. This experimental pass is optional. It can cost one additional request. Auto leaves it off.
- The optional [report review](docs/DEFENSIVE-REVIEW.md) can check existing assessment notes against quoted evidence and show cached MCP registration information.

## Choose a download

| File | When to use it |
| --- | --- |
| `CLASP.Setup.0.4.7.exe` | Install or update the Windows desktop app, including Chat, IDE, Image Studio, Live Preview and the Clasped kit. |
| `Clasped-0.4.7-windows-x64.zip` | Run an independent local server for Qwen4 35B-A3B on an RTX 4090. |
| `SHA256SUMS.txt` | Compare the SHA-256 digest of your download with the corresponding filename. |
| Source archive for `v0.4.7` | Inspect the [desktop](src/) and [runtime](clasped/) sources. Use a Git checkout of this tag for packaging. |

You can check a manual installer download with `Get-FileHash -Algorithm SHA256 -LiteralPath '.\CLASP.Setup.0.4.7.exe'` in PowerShell.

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

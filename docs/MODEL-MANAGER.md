# Choosing a model in CLASP

Open **Models** in the top bar or the IDE status bar. The header shows the current provider. Opening the window and refreshing the list never start a download.

| Goal | Where to go |
| --- | --- |
| Run a supported Qwen4 checkpoint through the included Windows runtime | **Clasped** |
| Use your own GGUF folder or browse other local models | **GGUF library** |
| Manage a separate NInfer server | **NInfer** |
| Choose a semantic search backend | **Embeddings** |
| Move GGUF settings and quick picks to another PC | **Profiles** |
| Add a read token for a gated GGUF repository | **Hugging Face** |
| Configure a cloud provider or advanced local settings | **Provider setup** opens the Setup screen outside IDE mode |

## Clasped on Windows

The desktop installer carries the runtime kit. Weights are optional and can live on another local drive. The initial release targets an RTX 4090. Allow space on the Windows drive for the extracted kit and engine libraries. The selected engine may need additional downloads, even when reusing local weights.

1. Choose one package. Expand **Files and licenses** to review its sources.
2. Select **Download** and choose a dedicated local model folder. To register a complete copy you already have, select **Use files** and choose the folder containing those files. In this mode missing weights are reported without fetching them.
3. Review the folder, size and model terms in the Windows confirmation. Accept to start. Keep CLASP open. You can close the Models window and reopen it to check progress or cancel setup.
4. Select an installed profile and press **Load & use**. The choice applies to Chat and IDE for the current session. **Restore saved provider** releases the model and returns to the saved provider. Do that before setting up another package.

| Package | Model files and adapters | Profiles |
| --- | ---: | --- |
| Abliterated v3 + DFlash2 | 46.9 GB / 43.67 GiB | Text + images at 204,800 tokens and text only at 65,536 tokens share the same files |
| Heretic V2 + Engram and loop adapter | 33.5 GB / 31.23 GiB | Text + images at 204,800 tokens |
| AtomicChat Q4_K_M + projector | 39.5 GB / 36.76 GiB | Text + images at 98,304 tokens |

The exact files and revisions are in [models.lock.json](../clasped/CLASP-Runtime/models.lock.json). Older standalone installations can also supply profiles, including additional conversions.

### Reading the comparison

Choose **Text + images** for screenshot review. Text-only profiles can still read source and use tools. The context estimate shows how much room the latest prompt would leave in each profile. New instructions, images, tool calls and answers need additional space.

The speed labels are reference measurements from an RTX 4090. **Warm JS** uses the same short JavaScript prompt after warm-up with reasoning disabled. **Mixed** includes different prompts and load conditions. Compare the same type of measurement across profiles. Expand **Speed and setup details** for tested context lengths, cache settings where available and time to first text. Long sessions, image processing and other GPU workloads affect actual performance.

## GGUF library

Use **Change folder** to point CLASP at your GGUF library. **Refresh** reads installed files, including configured external models and quick picks. A flat folder or a nested LM Studio library works. Catalog downloads use the following layout.

```text
<modelsDir>/<publisher>/<model-repo>/<weights>.gguf
<modelsDir>/<publisher>/<model-repo>/<projector>.gguf
```

Install the **llama.cpp engine** if needed. Search for a file and choose **Select** to tune it for this machine and save llama.cpp as your provider. Confirming a **Download** in this library also selects the model as your saved provider. Vision entries may include a matching projector. Check the confirmation for the total or any additional file.

For gated GGUF repositories, grant the account access on Hugging Face and save a read token under **Hugging Face**. The token stays on this PC. Enter it separately on another computer. Public downloads normally need no token.

When llama.cpp is serving the active model, the **■ LLAMA** control asks before stopping the server. Stopping interrupts in-flight requests and leaves the files on disk.

## Portable GGUF profiles

**Export profile** saves a JSON description of the GGUF library, current model, quick picks and known download sources. Model weights and provider credentials stay on the original machine. Review exported paths and launch settings before sharing the file.

1. Set the destination folder under **GGUF library**. Add a read token if required.
2. Open **Profiles → Choose profile** and select a trusted CLASP profile JSON.
3. Check only the entries you want. Every box starts unchecked, even for the source profile’s active model and quick picks. Missing local-only files require a manual copy. The optional engine and embedding downloads have separate checkboxes.
4. Review the selected count, download estimate and any unknown sizes. Choose **Import selected**. The host checks the files again, fetches missing selected weights and projectors where available and rebuilds eligible quick picks with local paths. Existing quick picks have priority within the 24-entry limit.
5. Check the GGUF library. Importing the selected source profile’s current model can change the configured GGUF file. Hardware tuning is evaluated on the destination PC.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| A Clasped setup button is unavailable | Finish the current task, restore the saved provider and wait for any active setup to finish. |
| A local Clasped folder fails verification | Check the selected package, directory layout and pinned revisions. A different quantization or a renamed file may need the GGUF library instead. |
| A GGUF file is missing from the list | Confirm the models folder, clear the search field and use **Refresh**. |
| Screenshot review is unavailable | Check that the selected profile supports images. For GGUF models verify the matching projector beside the weights. |
| A portable import fails | Review the named entry, file permissions, free space and repository access. Check which files already completed before retrying. |

For a renderer-only regression test, run `node scripts/check-model-manager.cjs` from the repository after installing the desktop development dependencies. The test uses an isolated Electron window and simulated host responses.

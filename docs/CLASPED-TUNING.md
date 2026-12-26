# Adjust a local model in Clasped

Open **Models → Clasped**, choose a model, then select **Config**. Drag a slider or enter a number. The button tells you whether applying the changes will load or reload the model. Finish active work before reloading. Each model keeps its choices until you quit CLASP. To clear overrides, reset a single field or select **Restore defaults**, then apply.

## Leave room for another GPU workload

Keep the context window you need. On NInfer, lower the **expert cache** limit. On GGUF, increase the number of **CPU expert layers**. CLASP can use a smaller cache or more CPU layers if memory is tight. The loaded figure appears on the card. Neither control sets a total VRAM limit. The model, attention cache, vision inputs and temporary buffers also consume memory.

Two separate Heretic V2 launches on one RTX 4090 used the same short check at 204,800 configured context.

| NInfer expert cache | Free GPU memory after load |
| --- | ---: |
| Automatic, 10,000 MiB | 2,894 MiB |
| Capped at 2,560 MiB | 10,263 MiB |

Both returned the correct answer. This measured headroom on one machine with a short input. A filled context or a concurrent game can change it considerably. Moving expert work off GPU can slow generation. QWEngine manages its own placement. Clasped Vision keeps its validated 204,800 window. Older runtime kits with unknown launch options show only the supported request settings.

## Tune the answer

| Setting | What to watch |
| --- | --- |
| Context | A larger window retains more history and evidence. It can cost memory and time. Increasing it alone does not improve a short answer. |
| Temperature | Lower values favor likely tokens. Higher values allow more variety and can make tool calls less reliable. |
| Top P, Top K and Min P | Respectively set the cumulative probability, maximum candidate count and probability floor relative to the most likely token. Tight filters can remove useful alternatives. |
| Presence penalty | Positive values discourage previously used tokens. Code often needs to repeat names exactly. |
| Maximum reply | A smaller cap can shorten a call but cut off a file or tool request. A larger cap permits longer replies. It does not increase tokens per second. |

Change one setting at a time and retry a representative task. Defaults can vary with thinking mode, backend and available memory. Resetting removes overrides so the runtime can choose again. Linked PCs and sessions launched outside this desktop app use their own settings.

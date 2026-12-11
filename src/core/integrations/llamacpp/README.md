# llama.cpp integration (optional)

Managed local LLM for CLASP. Select **llama.cpp** in SETUP → AI provider.

## What this does

- Downloads `llama-server` from official llama.cpp GitHub releases
- Curated GGUF catalog + paste-to-find on Hugging Face
- DuoNeural `qwen36_35b_Q4_K_M.gguf` as the top coding recommendation
- Hardware fit badges (RAM / disk / VRAM)
- Starts/stops OpenAI-compatible `/v1` server; CLASP uses it via OpenAIProvider

Data lives under `~/.clasp/llama/` (bin, models, runtime.json) by default.
SETUP can point at an existing `serverBinary`, `modelsDir`, and `.gguf` `modelPath`.
If `modelsDir` is empty and `~/.lmstudio/models` exists, that folder is used automatically
(publisher/model/*.gguf + sibling `mmproj-*.gguf` for vision). Auto-tune accounts for MoE
active params (e.g. `35B-A3B`) and reserves VRAM for mmproj when present; Start passes `--mmproj`.

Family run presets apply official sampling (Qwen3 think vs no-think, DeepSeek-R1, …).
Qwen3.6 uses Q8 K/V cache, and thinking is selected per request with
`chat_template_kwargs` while the model remains loaded. `--n-cpu-moe` is a separate
advanced control: keep it at `0` for full GPU, or move the first N expert layers to
CPU when VRAM is tight (Qwen3.6 has 40 layers).

Paste any `llama-server …` line from the web into SETUP — known flags fill CONTEXT / GPU /
sampling; leftovers go to **Launch args** and are passed through on Start.
**CONTEXT** sets llama-server `-c` and CLASP's compaction budget (compacts ~20% under `-c`
so prompts do not exceed the server window). Restart after changing context, GPU layers,
or MoE CPU layers; thinking changes do not require a restart.

## Remove completely

1. SETUP → switch provider away from llama.cpp; Stop server
2. Delete this folder: `src/core/integrations/llamacpp/`
3. Remove wire points (search `integrations/llamacpp` or `llamacpp`):
   - `src/core/config.ts` — ProviderName + llama / hfToken
   - `src/core/providers/index.ts` — factory case
   - `src/core/agent/loop.ts` — drains `llamacpp/server-log` while a local call
     waits for its first token (the `llamaConsole` block + its import)
   - `src/main/engine-session.ts` / `engine-host.ts` — RPCs; `llamaServerConsole`
     returns the raw server console and `startLlama`/`ensureLlamaRunning`
     report load progress
   - `src/renderer/screens.js` — SETUP panel (incl. the CONSOLE… pane)
   - `src/scripts/contract-check.ts` — llama-server console reader assertions
4. Delete `~/.clasp/llama/` (binaries + models)
5. `npm run build && npm run smoke`

Apart from the agent loop's console drain and the SETUP console pane (both listed
above), no other core system depends on this module.

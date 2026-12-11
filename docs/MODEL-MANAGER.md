# Model Manager and Portable Profiles

The model manager is the shared local-model surface for classic SETUP and IDE
mode. It is implemented in:

- `src/renderer/model-manager.js` — shared modal UI + quick stop control
- `src/main/engine-session.ts` — `llamaModelOverview`, export/import
- `src/core/integrations/llamacpp/portable-profile.ts` — profile schema/planning
- `src/core/integrations/llamacpp/hf.ts` — HF download, LM Studio layout
- `src/core/integrations/llamacpp/catalog.ts` — pinned recommended models

## Opening it

- Classic chat: **SETUP → LOCAL MODELS → OPEN MODEL MANAGER**
- IDE mode: **MODELS** in the status bar

## Overview

The modal reports the current model, configured models folder, installed GGUFs,
quick picks, recommended catalog entries and runtime status.

The recommended catalog is sorted by featured priority and top-pick status. Its
current head is:

```text
Qwen4 35B-A3B Uncensored AD Q4_K_M
AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF
Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf
mmproj-Qwen4-35B-A3B-F16.gguf
```

The model manager does not silently switch the active model. Selecting a model is
an explicit action; downloading is separate from selecting.

## Detection, not guessing

Installed things are detected from the host, not inferred from a label:

- configured llama-server binary and managed llama.cpp runtime version/health;
- local embedding integration status and health;
- the configured current GGUF even when it lives outside the models folder;
- quick-pick GGUFs on disk, including external paths;
- catalog entries already installed, matched by real filename;
- HF token presence, without revealing the token.

When something is already installed, its install button becomes a disabled
`… DETECTED` state and the corresponding import option is checked/disabled. The
model manager does not offer to "install" a dependency it can already see.

## Download layout

Downloads use:

```text
<modelsDir>/<publisher>/<model-repo>/<weights>.gguf
<modelsDir>/<publisher>/<model-repo>/mmproj-<...>.gguf
```

If a flat file with the same basename already exists, CLASP reuses it instead of
downloading a duplicate.

The default suggestion is `~/.lmstudio/models`, but any absolute models folder is
allowed. The scanner reads LM Studio-style nested trees and legacy flat trees.

## HF token

The token field is local UI input. It is used for the current download/import and
may be saved in the local llama config. It is **not** exported in a portable
profile and must be re-entered on another machine.

Gated repositories still require the account to have accepted the repository
terms on Hugging Face.

## Portable profile

### What it contains

- model identity and optional catalog id;
- HF repo and filename where known;
- mmproj filename;
- relative library path when the source machine had it;
- current model id and current model settings;
- quick-pick snapshots;
- `selected` markers for current/quick-pick entries;
- runtime intent flags.

### What it does not contain

- HF token;
- provider API keys;
- absolute source-machine paths as the only identity;
- model weights;
- machine-specific GPU/context/thread tuning.

### Export

The host asks for a destination `.json`, then writes the exact non-secret profile.
The default filename is `clasp-model-profile.json`.

### Import

The host asks for a source `.json`, then:

1. validates `kind = "clasp-model-profile"` and schema version;
2. resolves destination models directory;
3. plans downloads for selected/current/quick-pick entries;
4. downloads missing weights and mmproj into publisher/model folders;
5. rescans the folder;
6. rebuilds quick picks with destination paths;
7. sets the current model if it is present;
8. saves llama config with auto-tune enabled;
9. optionally installs managed llama.cpp and the embedding model.

By default only **selected** models (current + quick picks) are downloaded. The
checkbox **download every library model** opts into the full installed library.

Local-only entries with no identifiable HF repo are reported as unavailable; they
are not guessed.

### Hardware tuning

Imported quick runs deliberately drop `-ngl`, `-c`, CPU-MoE and thread values.
Auto-tune chooses them for the destination machine. This prevents a profile from
copying a 24 GB GPU setting onto a different machine.

## Quick stop

A compact **■ LLAMA** control appears in the application chrome only when the
active provider is llamacpp and a llama-server is running:

- classic chat: in the topbar stop cell, beside the normal STOP/RUN controls;
- IDE mode: in the statusbar, beside MODELS and the other workbench indicators.

It asks for explicit confirmation, states that the model must reload and
in-flight local generations fail, and calls the same `llamaStop` RPC as SETUP.
It is not a floating button over the composer.

Nothing is deleted. Model files remain on disk.

## Other controls

- **CHANGE MODELS FOLDER** opens the folder picker and saves the path.
- **INSTALL LLAMA.CPP** installs the managed runtime.
- **INSTALL EMBEDDING** installs the managed Qwen3 embedding model.
- **REFRESH** reloads the host overview.

## Troubleshooting

| Symptom | Cause / next step |
|---|---|
| Top pick not installed | download it; the catalog card shows the source and size |
| Model exists but not listed | ensure it is under the configured models folder; use CHANGE MODELS FOLDER |
| Vision unavailable | matching mmproj missing or not beside the weights |
| Import downloads nothing | profile has no selected models, or they are library-only with no HF source |
| Import failed for one model | network/HF token/gated access; the result names the entry |
| Cargo builds use old Rust | CLASP retries newest installed toolchain once; pin the project with `rust-toolchain.toml` for a permanent choice |

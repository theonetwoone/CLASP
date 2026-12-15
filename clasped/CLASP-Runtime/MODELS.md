# Install one Clasped model

Open PowerShell in this folder with Python 3.12 available. The model installer needs only the standard library. Run one installation at a time with Clasped closed.

```powershell
python -I -B get_models.py list
python -I -B get_models.py install abliterated
python -I -B get_models.py verify abliterated
```

Replace `abliterated` with the profile you want. The installer displays the source licenses, exact folder and remaining bytes, then asks before downloading or changing a profile. Use `--yes` only after reviewing the displayed terms.

| Choice | Pinned files | Storage | Runtime |
|---|---|---:|---|
| `abliterated` | [NVFP4 v3](https://huggingface.co/satellitedown/Qwen4-35B-A3B-NVFP4-Abliterated/tree/e0eb70d36f6607602cb8c8c709c8edb9ef282dc3) with vision tower and [DFlash2](https://huggingface.co/incoai/Qwen4-35B-A3B-DFlash2/tree/c5a9152602aa9af9165e518f1df3aa09688217fe) | 43.67 GiB | QWEngine, optional Clasped Vision worker |
| `heretic` | [Heretic V2 IQ4_XS, MTP1207 Q5_K, DFlash2, IQ4_NL Engram](https://huggingface.co/SPK1337/Qwen4-35B-A3B-Uncensored-Unsloth-NInfer-v3/tree/90e94092bf08e550d01f818684965bc9725ed8db) and [loop adapter](https://huggingface.co/WaveCut/Looped-Qwen4-35B-A3B-Adapter-NInfer.all/tree/daa3b92a6b1044472e201fff0c0cd359f5b6ffb7) | 31.23 GiB | NInfer |
| `atomic` | [AtomicChat 1.8 AD Q4_K_M single GGUF and F16 projector](https://huggingface.co/AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF/tree/ee8ecdc2c786205fc3e46bb1ed9057225c36febf) | 36.76 GiB | llama.cpp |

These are separate choices. The [lockfile](models.lock.json) records exact sizes, revisions, SHA-256 digests and license links. The model sources declare Apache-2.0 and the loop adapter uses MIT. AtomicChat’s newer split builds have different digests. The installer checks the original single-file edition.

## Reuse files or choose another drive

```powershell
python -I -B get_models.py install atomic --directory "D:\Models\AtomicChat"
python -I -B get_models.py verify atomic --directory "D:\Models\AtomicChat"
python -I -B get_models.py register atomic --directory "D:\Models\AtomicChat"
```

The directory is the exact folder containing the files. Use the same option on later commands. Defaults are portable under `models/<choice>`. Keep the NVFP4 tokenizer in `tokenizer-compat` and the drafter in `dflash2` beneath that model folder.

- `verify` reads local files only. `register` also works offline and adds a profile after every file passes. Engine installation is separate.
- `install` reuses verified files and resumes interrupted transfers from adjacent `.part` files. Rerun after interruption. A mismatched file is preserved for inspection. Move it aside before retrying.
- `--relocate` on `register` or `install` updates previously installer-managed paths after verification. Manually edited locations and other profiles stay untouched. Keep your local `profiles.json` private when sharing a portable copy.

Use the matching trusted launcher and lockfile. The downloader makes anonymous HTTPS requests to Hugging Face and its CDN. It never imports downloaded model code.

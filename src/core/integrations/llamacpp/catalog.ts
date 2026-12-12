// Curated starter GGUFs — pinned to real HF repos/filenames.

export interface CatalogModel {
  id: string;
  label: string;
  hfRepo: string;
  filename: string;
  /** Approx download size in bytes. */
  sizeBytes: number;
  paramsB: number;
  /** Active parameters per token for MoE models (for KV/runtime tuning). */
  activeParamsB?: number;
  /** True when the weight is a Mixture-of-Experts model. */
  moe?: boolean;
  /** Exact transformer/MoE layer count when the model card publishes it. */
  layers?: number;
  quant: string;
  /** Minimum recommended system RAM (GB). */
  minRamGb: number;
  /** 0 = CPU OK; else min VRAM GB when GPU offload desired. */
  minVramGb: number;
  suggestedCtx: number;
  vision: boolean;
  /** HF filename of the matching vision projector — downloaded with the weight. */
  mmprojFilename?: string;
  /** Pin to the top of the catalog and prefer as the machine recommendation. */
  featured?: boolean;
  /** Ordering among featured choices that actually fit the user's hardware. */
  featuredPriority?: number;
  notes: string;
}

/** Starter catalog — instruct GGUFs that work with llama-server. */
export const LLAMA_CATALOG: CatalogModel[] = [
  {
    id: "qwen4-35b-a3b-uncensored-ad-q4",
    label: "Qwen4 35B-A3B Uncensored AD Q4_K_M (TOP PICK · 38.6 GB)",
    hfRepo: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    filename: "Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf",
    sizeBytes: 38_576_714_016,
    paramsB: 35,
    activeParamsB: 3,
    moe: true,
    quant: "Q4_K_M",
    minRamGb: 48,
    minVramGb: 24,
    suggestedCtx: 98_304,
    vision: true,
    mmprojFilename: "mmproj-Qwen4-35B-A3B-F16.gguf",
    featured: true,
    featuredPriority: 200,
    notes:
      "Current top pick for CLASP local coding, research and RE. 35B total / ~3B active MoE, 98,304-token tested context profile, " +
      "vision via the matching F16 projector, q8_0 KV cache, thinking temperature 1.0 / top_p .95 / top_k 20. " +
      "Measured ~22.6 GB VRAM with -ngl 99 --n-cpu-moe 12; hardware auto-tune lowers context or raises CPU expert layers when the full profile does not fit. " +
      "No token cap by default on the local profile.",
  },
  {
    id: "qwen38-27b-twin-turbo-709-neo-q4",
    label: "Qwen3.8 27B Twin Turbo 709 NEO Q4_K_M (TOP FEATURED · 16.5 GB)",
    hfRepo: "DavidAU/Qwen3.8-27B-TWIN-TURBO-Fable-Cold-Fusion-709-L-Uncensored-NM-DAU-NEO-MTP-GGUF",
    filename: "Qwen3.8-27B-TTURBO-Fable-C-Fusion-709-L-Uncen-NM-DAU-NEO-Q4_K_M.gguf",
    sizeBytes: 16_547_408_480,
    paramsB: 27,
    quant: "Q4_K_M",
    minRamGb: 32,
    minVramGb: 24,
    // Model-card native window. 1M requires explicit supported RoPE/YaRN
    // configuration, not simply allocating a larger llama.cpp context.
    suggestedCtx: 262144,
    vision: true,
    mmprojFilename: "mmproj-F16.gguf",
    featured: true,
    featuredPriority: 100,
    notes: "User-requested top featured choice. Exact 16.5 GB regular NEO quant, NOT NEO-MAX or MTP; leave speculative MTP off. " +
      "Card sampling: thinking temp 1.0 / top_p .95 / top_k 20; instruct temp .7 / top_p .8 / presence 1.5; min_p 0, repeat 1.0. " +
      "Native context: 262,144 tokens (256K). Hardware auto-tuning may reduce allocation for memory fit; 1M is an explicit RoPE/YaRN extension, not the default. F16 KV is the quality-first cache setting. " +
      "Vision requires the matching ~928 MB F16 projector. No custom reasoning prompts are injected; native template and CLASP reasoning controls remain in charge.",
  },
  {
    id: "qwen38-27b-turbo-coder-735-882-iq4xs",
    label: "Qwen3.8 27B Turbo CODER 735-882 NEO IQ4_XS (FEATURED CODER · 15.9 GB)",
    hfRepo: "DavidAU/Qwen3.8-27B-TURBO-Fable-Cold-Fusion-735-882-Heretic-Uncensored-NEO-CODER-MAX-MTP-GGUF",
    filename: "Qwen3.8-27B-TurboFCFusion-735-882-Here-Uncen-NEO-CODER-MAX-MTP-IQ4_XS.gguf",
    // Exact Hub size, verified byte-for-byte against the local copy on 2026-09-30.
    // Keep it pinned: the fit and free-disk warnings are useless before a 17 GB fetch.
    sizeBytes: 17_033_680_416,
    paramsB: 27,
    quant: "IQ4_XS",
    minRamGb: 32,
    minVramGb: 24,
    // Repo metadata publishes 262,144 native (architecture qwen35).
    suggestedCtx: 262144,
    vision: true,
    // The repo ships F32 (1.72 GB) / F16 (0.93 GB) / BF16 (0.93 GB). F32 is pinned
    // because it is the projector this machine actually has; F16 is the smaller
    // default and is equally usable if a fresh download is wanted.
    mmprojFilename: "mmproj-F32.gguf",
    featured: true,
    // Deliberately below the user-pinned 709 twin (100), so the catalog head does not
    // move on its own. Raise to 110 AND move this entry to index 0 to promote it.
    featuredPriority: 90,
    notes:
      "CODER variant of the 735-882 NEO line: imatrix IQ4_XS, dense 27B, same author and family as the top featured 709 twin, tuned toward code. " +
      "The `-MTP-` filename means it ships multi-token-prediction draft heads, so speculative decoding applies (`--spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-p-min 0.75`). " +
      "Native context 262,144. The chat template exposes reasoning_effort xhigh/medium/low (xhigh default) and preserves <think> across turns, so CLASP's thinking toggle needs no prompt injection. " +
      "Sampling comes from the qwen3 family preset (thinking temp 0.6 / top_p 0.95 / top_k 20); tools use the model's native <tool_call> XML format.",
  },
  {
    id: "qwen36-35b-a3b-code-imatrix-q4",
    label: "Qwen3.6 35B-A3B Code imatrix Q4_K_M (FEATURED CODING)",
    hfRepo: "DuoNeural/Qwen3.6-35B-A3B-Code-imatrix-GGUF",
    filename: "qwen36_35b_Q4_K_M.gguf",
    // Exact Hub file size. The model card lists this as its recommended daily
    // driver / best quality-to-size quantization.
    sizeBytes: 21_166_758_144,
    paramsB: 35,
    activeParamsB: 3,
    moe: true,
    layers: 40,
    quant: "Q4_K_M",
    minRamGb: 32,
    minVramGb: 24,
    // Qwen's native window. Auto-tune may lower this when the machine cannot
    // hold the weights + Q8 KV/cache buffers safely.
    suggestedCtx: 262144,
    // This GGUF repository does not ship an mmproj file. Do not advertise
    // vision merely because the upstream BF16 architecture has an encoder.
    vision: false,
    featured: true,
    notes:
      "Top CLASP local coding model: 35B total / ~3B active, 40-layer MoE, code-imatrix Q4_K_M. " +
      "Full GPU default (-ngl 99) on 24 GB VRAM when it fits; Q8 K/V cache protects DeltaNet long-context quality. " +
      "Thinking is switched per request without reloading; --n-cpu-moe is the explicit VRAM pressure valve (0 = all MoE layers on GPU).",
  },
  {
    id: "qwen36-27b-fable-fusion-q4",
    label: "Qwen3.6 27B Fable Fusion 711 Q4_K_M (vision + thinking)",
    hfRepo: "DavidAU/Qwen3.6-27B-Fable-Fusion-711-Uncensored-Heretic-NM-DAU-NEO-MAX-MTP-GGUF",
    filename: "Qwen3.6-27B-Fable-Fus-711-UnHeretic-NM-DAU-NEO-MAX-NEO-Q4_K_M.gguf",
    // Exact Hub tree size as of 2026-08-12. Keep this pinned so the fit and
    // free-disk warnings are useful before the user starts an 18 GB download.
    sizeBytes: 18_047_255_072,
    paramsB: 27,
    quant: "Q4_K_M",
    minRamGb: 24,
    minVramGb: 20,
    // 262,144 native context; CLASP caps auto-tune at 131,072 (card min 8–16k).
    suggestedCtx: 131072,
    vision: true,
    // Repo ships generic-named projectors (mmproj-F16/BF16/F32.gguf); F16 is
    // the sensible default and is auto-downloaded beside the weight.
    mmprojFilename: "mmproj-F16.gguf",
    notes:
      "DavidAU multi-stage fine-tune of Qwen3.6-27B (dense, vision-capable, beats base on 6/7 benches). " +
      "Card settings — thinking general: temp 1.0 top_p 0.95 top_k 20; thinking precise/coding: temp 0.6 top_p 0.95 top_k 20; " +
      "instruct: temp 0.7 top_p 0.80 top_k 20 presence 1.5. CLASP applies the coding set for agent runs.",
  },
  {
    id: "qwen35-9b-defiant-fable-tools-mtp-q8",
    label: "Qwen3.5 9B The Defiant Fable Heretic NEO imatrix MAX MTP Q8_0 (vision · agent tools)",
    hfRepo: "DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
    // Pinned to the exact Hub file the owner runs locally (verified byte-for-byte
    // 2026-11-19). The repo also ships the same model without "plusIQ-TOOLS"
    // (plain MTP) and regular non-MTP quants — see the notes for the split.
    filename: "Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-plusIQ-TOOLS-NEO-MAX-MTP-Q8_0.gguf",
    sizeBytes: 10_739_640_512,
    paramsB: 9,
    quant: "Q8_0",
    minRamGb: 16,
    minVramGb: 16,
    // 262,144 native; CLASP targets 131,072 (Qwen advises keeping >=128K to
    // preserve thinking quality, and auto-tune's Qwen3.x quality cap agrees).
    suggestedCtx: 131072,
    vision: true,
    // One projector is enough for images. F16 is the smaller published default;
    // the owner's local copy already has the F32 one beside the weight.
    mmprojFilename: "mmproj-F16.gguf",
    notes:
      "DavidAU Qwen3.5-9B The Defiant Fable (NEO imatrix MAX MTP, 'plusIQ-TOOLS' robust-tools variant). " +
      "Card settings — thinking general: temp 1.0 / top_p 0.95 / top_k 20 / min_p 0 / presence 0 / repeat 1.0; " +
      "thinking precise coding (WebDev): temp 0.6 / top_p 0.95 / top_k 20 / presence 0; instruct: temp 0.7 / top_p 0.80 / presence 1.5. " +
      "Harness tuning (community-measured, beyond the card): agent turns use min_p 0.05 as a dynamic tail filter, the template " +
      "author's medium reasoning baseline instead of the template's xhigh directive (inline <|think_xhigh|> still escalates), and " +
      "server-enforced DRY sampling (--dry-multiplier 0.8 --dry-base 1.75 --dry-allowed-length 2 --dry-penalty-last-n 8192) — this " +
      "9B tends to re-state its plan as notes instead of acting in long tool loops and DRY breaks the repeated-phrase attractor " +
      "without a flat repeat penalty. MTP rule from the card: keep temp <= 1 and repetition penalty 1.0 — raising them degrades " +
      "draft acceptance; MTP files take --spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-p-min 0.75, and a regular (non-MTP) " +
      "quant of the same model must NOT get them. If MTP token acceptance falls below ~50%, switch to a regular quant. " +
      "Vision needs one mmproj beside the weight; native 262,144 context (CLASP targets 131,072 to keep harness history longer " +
      "before compaction). No custom mode/system prompt is injected; the creator's coding advice is to control it with the harness " +
      "system prompt. " +
      "Source: huggingface.co/DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
  },
  {
    id: "hermes-qwen35-35b-a3b-q4",
    label: "Hermes Qwen3.5 35B-A3B Q4_K_M (agent/tool use)",
    hfRepo: "DJLougen/hermes-qwen3.5-35b-a3b-GGUF",
    filename: "hermes-qwen3.5-35b-a3b-Q4_K_M.gguf",
    // Exact Hub tree size as of 2026-08-09. Keep this pinned so the fit and
    // free-disk warnings are useful before the user starts a 21 GB download.
    sizeBytes: 21_166_757_952,
    paramsB: 35,
    quant: "Q4_K_M",
    minRamGb: 32,
    minVramGb: 24,
    // The model card advertises 262,144 native context; CLASP currently caps
    // auto-tuning at 131,072 and then lowers it to what the machine can hold.
    suggestedCtx: 131072,
    vision: false,
    notes:
      "Hermes function-calling fine-tune; 35B MoE (~3B active/token). Q4 sweet spot. Designed for an agentic harness; CLASP applies Qwen3 tool/thinking presets.",
  },
  // ---- 2026-12 curated refresh: tiny / vision / fast local picks -------------
  // These are exact installed Hub artifacts (current local library), not guesses.
  {
    id: "lfm25-vl-450m-heretic-q8",
    label: "LFM2.5-VL 450M Heretic Q8_0 (TINY VISION · 0.36 GB)",
    hfRepo: "FadedRedStar/LFM2.5-VL-450M-heretic-GGUF",
    filename: "LFM2.5-VL-450M-heretic-Q8_0.gguf",
    sizeBytes: 379_219_040,
    paramsB: 0.45,
    quant: "Q8_0",
    minRamGb: 2,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: true,
    mmprojFilename: "mmproj-LFM2.5-VL-450M-heretic-BF16.gguf",
    featured: true,
    featuredPriority: 85,
    notes:
      "Fast tiny vision model for screenshot / UI / image triage and cheap visual checks. " +
      "The matching BF16 projector is ~190 MB and is downloaded with the weight. " +
      "Not a primary coding model; use it to inspect images and hand complex work to a larger local model.",
  },
  {
    id: "lfm25-350m-heretic-reasoning-q8",
    label: "LFM2.5 350M Heretic xhigh-reasoning Q8_0 (TINY · 0.36 GB)",
    hfRepo: "mradermacher/LFM2.5-350M-heretic-xhigh-reasoning-GGUF",
    filename: "LFM2.5-350M-heretic-xhigh-reasoning.Q8_0.gguf",
    sizeBytes: 379_218_304,
    paramsB: 0.35,
    quant: "Q8_0",
    minRamGb: 2,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    featured: true,
    featuredPriority: 75,
    notes:
      "Tiny reasoning/smoke model for quick classification, checks, and low-memory machines. " +
      "Use the 2B/3B picks when answer quality matters; this is a fast helper, not a coding driver.",
  },
  {
    id: "nanbeige42-3b-q8",
    label: "Nanbeige4.2 3B Q8_0 (FAST GENERAL · 4.1 GB)",
    hfRepo: "owao/Nanbeige4.2-3B-GGUF",
    filename: "nanbeige4.2-3b-Q8_0.gguf",
    sizeBytes: 4_434_787_200,
    paramsB: 3,
    quant: "Q8_0",
    minRamGb: 8,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    featured: true,
    featuredPriority: 70,
    notes:
      "Fast 3B general model for routing, extraction, summaries, and machines that cannot hold a 27B/35B model. " +
      "Q8_0 keeps quality high at a small size; hand hard coding/research tasks to the featured 27B/35B picks.",
  },
  {
    id: "qwen35-2b-hauhau-aggressive-bf16",
    label: "Qwen3.5 2B Uncensored HauhauCS Aggressive BF16 (VISION · 3.5 GB)",
    hfRepo: "HauhauCS/Qwen3.5-2B-Uncensored-HauhauCS-Aggressive",
    filename: "Qwen3.5-2B-Uncensored-HauhauCS-Aggressive-BF16.gguf",
    sizeBytes: 3_775_708_640,
    paramsB: 2,
    quant: "BF16",
    minRamGb: 8,
    minVramGb: 0,
    suggestedCtx: 131072,
    vision: true,
    mmprojFilename: "mmproj-Qwen3.5-2B-Uncensored-HauhauCS-Aggressive-f16.gguf",
    featured: true,
    featuredPriority: 65,
    notes:
      "Current 2B uncensored vision-capable local model; good for quick multimodal checks and low-VRAM agents. " +
      "Include the matching F16 projector; keep it below the 9B/27B picks for serious coding runs.",
  },
  {
    id: "qwen35-08b-heretic-bf16",
    label: "Qwen3.5 0.8B Heretic BF16 (SMOKE / VISION · 1.4 GB)",
    hfRepo: "tvall43/Qwen3.5-0.8B-heretic-gguf",
    filename: "Qwen3.5-0.8B-heretic-BF16.gguf",
    sizeBytes: 1_516_744_224,
    paramsB: 0.8,
    quant: "BF16",
    minRamGb: 4,
    minVramGb: 0,
    suggestedCtx: 131072,
    vision: true,
    mmprojFilename: "mmproj-F16.gguf",
    featured: true,
    featuredPriority: 60,
    notes:
      "Smallest current Qwen3.5 smoke/vision model. Use for install verification and fast image checks; " +
      "not a primary agent. The matching F16 projector is ~205 MB and is downloaded with the weight.",
  },
  {
    id: "qwen25-05b-q4",
    label: "Qwen2.5 0.5B Instruct Q4_K_M (tiny)",
    hfRepo: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
    filename: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
    sizeBytes: 400_000_000,
    paramsB: 0.5,
    quant: "Q4_K_M",
    minRamGb: 2,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy smoke model; use LFM2.5-350M or Qwen3.5-0.8B instead for a current tiny pick.",
  },
  {
    id: "qwen25-15b-q4",
    label: "Qwen2.5 1.5B Instruct Q4_K_M",
    hfRepo: "Qwen/Qwen2.5-1.5B-Instruct-GGUF",
    filename: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
    sizeBytes: 1_100_000_000,
    paramsB: 1.5,
    quant: "Q4_K_M",
    minRamGb: 4,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy light agent; use Qwen3.5-0.8B or Nanbeige4.2-3B instead.",
  },
  {
    id: "llama32-3b-q4",
    label: "Llama 3.2 3B Instruct Q4_K_M",
    hfRepo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    filename: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    sizeBytes: 2_000_000_000,
    paramsB: 3,
    quant: "Q4_K_M",
    minRamGb: 6,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy small general model; use Nanbeige4.2-3B or Qwen3.5-2B instead.",
  },
  {
    id: "phi35-mini-q4",
    label: "Phi-3.5 mini Instruct Q4_K_M",
    hfRepo: "bartowski/Phi-3.5-mini-instruct-GGUF",
    filename: "Phi-3.5-mini-instruct-Q4_K_M.gguf",
    sizeBytes: 2_400_000_000,
    paramsB: 3.8,
    quant: "Q4_K_M",
    minRamGb: 6,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy small instruct model; use Nanbeige4.2-3B or Qwen3.5-2B instead.",
  },
  {
    id: "qwen25-7b-q4",
    label: "Qwen2.5 7B Instruct Q4_K_M",
    hfRepo: "bartowski/Qwen2.5-7B-Instruct-GGUF",
    filename: "Qwen2.5-7B-Instruct-Q4_K_M.gguf",
    sizeBytes: 4_700_000_000,
    paramsB: 7,
    quant: "Q4_K_M",
    minRamGb: 10,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy 7B default; use the featured Qwen3.8 27B / Qwen4 35B picks for current quality.",
  },
  {
    id: "llama31-8b-q4",
    label: "Llama 3.1 8B Instruct Q4_K_M",
    hfRepo: "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF",
    filename: "Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf",
    sizeBytes: 4_900_000_000,
    paramsB: 8,
    quant: "Q4_K_M",
    minRamGb: 12,
    minVramGb: 0,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy 8B instruct; use the featured 2026 picks instead.",
  },
  {
    id: "qwen25-14b-q4",
    label: "Qwen2.5 14B Instruct Q4_K_M",
    hfRepo: "bartowski/Qwen2.5-14B-Instruct-GGUF",
    filename: "Qwen2.5-14B-Instruct-Q4_K_M.gguf",
    sizeBytes: 9_000_000_000,
    paramsB: 14,
    quant: "Q4_K_M",
    minRamGb: 18,
    minVramGb: 10,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy 14B model; current featured 27B/35B picks are stronger at similar or better efficiency.",
  },
  {
    id: "gemma2-9b-q4",
    label: "Gemma 2 9B Instruct Q4_K_M",
    hfRepo: "bartowski/gemma-2-9b-it-GGUF",
    filename: "gemma-2-9b-it-Q4_K_M.gguf",
    sizeBytes: 5_800_000_000,
    paramsB: 9,
    quant: "Q4_K_M",
    minRamGb: 14,
    minVramGb: 8,
    suggestedCtx: 32768,
    vision: false,
    notes: "Legacy mid-size model; use the featured Qwen3.8 / Qwen4 picks.",
  },
];

export function getCatalogModel(id: string): CatalogModel | undefined {
  return LLAMA_CATALOG.find((m) => m.id === id);
}

// Automatic per-model launch + sampling profile for llama.cpp.
//
// One model, one card: context/cache/MTP/reasoning/sampler are derived from the
// EXACT GGUF (family, size, quant, architecture) together with the live machine
// probe (VRAM/RAM/CPU), instead of reusing whatever flags the previous model
// left in config.json. SETUP model selection applies this profile.
//
// The tuned DavidAU Qwen3.8-27B TurboFC 735/882 profile is the reference: the
// measured 131k/q4_0/MTP/probabilistic/budget-4096 recipe that produced the best
// local coding runs. Other cards below are grounded in their model cards and the
// llama.cpp build this app ships (see notes/source per card).

import * as path from "path";
import type { ToolMode } from "../../config";
import type { HardwareProbe } from "./hardware";
import type { GgufArchitecture } from "./gguf";
import type { ResolvedRunParams, SamplingPreset } from "./model-presets";
import { resolveRunParams } from "./model-presets";
import type { RuntimeTune } from "./tune";
import { resolveModelTuneInput, suggestRuntimeParams } from "./tune";
import type { LlamaCppConfig } from "./types";

export type AutoCacheType = "f16" | "q8_0" | "q4_0";

export interface AutoMtpProfile {
  mode: "probabilistic" | "fixed";
  nMax?: number;
  pMin?: number;
}

interface AutoCardSampling {
  general: SamplingPreset;
  agent: SamplingPreset;
  noThink: SamplingPreset;
}

interface AutoModelCard {
  family: string;
  label: string;
  /** Tested against the lowercased full path + filename. */
  match: RegExp;
  thinking: boolean;
  reasoningFormat?: "deepseek";
  reasoningBudget?: number;
  preserveThinking?: boolean;
  noReasoningPreserve?: boolean;
  sampling: AutoCardSampling;
  toolMode: ToolMode;
  cacheK?: AutoCacheType;
  cacheV?: AutoCacheType;
  /** Hard context cap for this card (never above the GGUF's trained context). */
  contextCap?: number;
  /** Measured launch override for the KV placement when the card's recipe is proven. */
  kvOffload?: boolean;
  /** Measured launch overrides: full GPU layers, MoE experts kept on CPU, CPU threads. */
  gpuLayers?: number;
  cpuMoeLayers?: number;
  threads?: number;
  mtp?: AutoMtpProfile;
  /** Only enable MTP when the path/name says this model ships draft heads. */
  mtpWhen?: RegExp;
  /** Extra server argv carried by the card (e.g. small ubatch/batch for 27B). */
  serverExtra?: string[];
  cacheReuse?: number;
  notes: string;
  source?: string;
}

const QWEN38_GENERAL: SamplingPreset = {
  temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repeat_penalty: 1.0,
};
const QWEN38_AGENT: SamplingPreset = {
  temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0.05, presence_penalty: 0, repeat_penalty: 1.0,
};
const QWEN38_NO_THINK: SamplingPreset = {
  temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1.0,
};
// Qwen4-35B-A3B official recommendation: thinking 1.0/.95/20, non-thinking .7/.8/20.
// CLASP runs this card in thinking mode for coding/agent work, so the served
// sampling is the guide's thinking row (not the older 27B .6 coding value).
const QWEN4_THINK: SamplingPreset = {
  temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repeat_penalty: 1.0,
};
const QWEN4_NO_THINK: SamplingPreset = {
  temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1.0,
};
const QWEN36_GENERAL: SamplingPreset = { ...QWEN38_GENERAL };
const QWEN36_AGENT: SamplingPreset = { ...QWEN38_AGENT };
const QWEN36_NO_THINK: SamplingPreset = { ...QWEN38_NO_THINK };
const QWEN3_THINK: SamplingPreset = {
  temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, repeat_penalty: 1.0,
};
const QWEN3_NO_THINK: SamplingPreset = {
  temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1.0,
};
const QWEN3_CODER: SamplingPreset = {
  temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, repeat_penalty: 1.05,
};
const DEVSTRAL: SamplingPreset = {
  temperature: 0.15, top_p: 0.95, top_k: 64, min_p: 0.01, repeat_penalty: 1.0,
};
const LFM2: SamplingPreset = {
  temperature: 0.1, top_p: 0.95, top_k: 50, min_p: 0.05, repeat_penalty: 1.05,
};
const NANBEIGE: SamplingPreset = {
  temperature: 0.1, top_p: 0.9, top_k: 50, min_p: 0.05, repeat_penalty: 1.1,
};
const AGENT_DEFAULT: SamplingPreset = {
  temperature: 0.3, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.05,
};
const PLAIN_SAMPLING: AutoCardSampling = {
  general: AGENT_DEFAULT, agent: AGENT_DEFAULT, noThink: AGENT_DEFAULT,
};

const MTP_PROBABILISTIC: AutoMtpProfile = { mode: "probabilistic" };
const MTP_FIXED: AutoMtpProfile = { mode: "fixed", nMax: 2, pMin: 0.75 };

/** Ordered most-specific first. Path/filename matching, not a filename guess. */
const AUTO_CARDS: AutoModelCard[] = [
  {
    family: "qwen4-35b-a3b",
    label: "Qwen4-35B-A3B Uncensored (AtomicChat AD-Q4_K_M, 24 GB / 96K recipe)",
    match: /qwen4[^/\\]*(?:35b|a3b)/,
    thinking: true,
    reasoningFormat: "deepseek",
    reasoningBudget: 4096,
    preserveThinking: false,
    noReasoningPreserve: true,
    sampling: { general: QWEN4_THINK, agent: QWEN4_THINK, noThink: QWEN4_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 98304,
    // MEASURED on the owner's RTX 4090 (24.5 GB) + 64 GB RAM with b12977:
    // 96K + --n-cpu-moe 12 + PLE/engram CPU + mmproj + MTP used 22.6 GB VRAM.
    // 64K forced a budget stop in a real 9-iteration run (run_mxdrbse1_f0yhcz:
    // ~52K prompt + 12K reserve > 65.5K window).
    gpuLayers: 99,
    cpuMoeLayers: 12,
    kvOffload: true,
    threads: 16,
    mtp: { mode: "fixed", nMax: 2, pMin: 0 },
    serverExtra: ["-ub", "512", "-b", "2048", "--load-mode", "mmap", "--lazy-mode", "on", "-ot", "per_layer_token_embd=CPU", "--image-min-tokens", "1024"],
    notes:
      "Qwen4-35B-A3B (35B total / 3B active MoE, 40 layers) AD-Q4_K_M. " +
      "Full GPU offload (-ngl 99) with 12 MoE layers on CPU, the PLE/engram table on CPU/SSD, " +
      "96K context + the 0.84 GB vision projector and MTP measured at ~22.6 GB VRAM on a 24 GB 4090. q8_0 K/V; " +
      "guide thinking sampling temp 1.0 / top_p .95 / top_k 20 / min_p 0 / presence 0 / repeat 1.0 " +
      "(non-thinking .7 / .8 / 20 / presence 1.5); MTP fixed depth 2; no DRY. " +
      "64K was too small for a real 9-iteration agent run (budget stop); 96K keeps the full tool schema, " +
      "current file and compaction room. Native Jinja tool calls verified.",
    source: "https://atomic.chat/blog/guides/how-to-run-qwen-4-35b-uncensored-locally",
  },
  {
    family: "qwen3.8-turbo-fc-735-882",
    label: "DavidAU Qwen3.8-27B TurboFC 735/882 (measured local recipe)",
    match: /qwen3[._-]?8[^/\\]*27b.*(?:735|882|turbofc|turbo[._-]?fc)/,
    thinking: true,
    reasoningFormat: "deepseek",
    reasoningBudget: 4096,
    // The measured run deliberately drops prior thinking on every turn (agent
    // loop context growth), while the template default is preserve-on.
    preserveThinking: false,
    noReasoningPreserve: true,
    sampling: { general: QWEN38_GENERAL, agent: QWEN38_AGENT, noThink: QWEN38_NO_THINK },
    toolMode: "auto",
    cacheK: "q4_0",
    cacheV: "q4_0",
    contextCap: 131072,
    // Measured on the owner's 4090: 131k q4_0 KV + IQ4_XS fits fully in VRAM
    // (the generic safety margin would otherwise spill the KV to system RAM).
    kvOffload: true,
    mtp: MTP_PROBABILISTIC,
    serverExtra: ["-ub", "256", "-b", "2048"],
    cacheReuse: 256,
    notes:
      "Measured best local coding recipe: -c 131072, -ngl 99, q4_0 K/V, -ub 256 -b 2048, " +
      "MTP draft (probabilistic), --jinja --reasoning-format deepseek --reasoning-budget 4096 " +
      "--no-reasoning-preserve --cache-reuse 256; agent sampling temp .6 / top_p .95 / top_k 20 / min_p .05, " +
      "no DRY (DRY was measured to corrupt long authored CSS).",
    source:
      "huggingface.co/DavidAU/Qwen3.8-27B-TURBO-Fable-Cold-Fusion-735-882-Heretic-Uncensored-NEO-CODER-MAX-MTP-GGUF",
  },
  {
    family: "qwen3.8-twin-turbo-709",
    label: "DavidAU Qwen3.8-27B TwinTurbo 709",
    match: /qwen3[._-]?8[^/\\]*27b.*(?:twin[._-]?turbo|tturbo|709)/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: true,
    sampling: { general: QWEN38_GENERAL, agent: QWEN38_AGENT, noThink: QWEN38_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    mtp: MTP_PROBABILISTIC,
    serverExtra: ["-ub", "256", "-b", "2048"],
    notes:
      "Twin Turbo card: thinking general 1.0/.95/20, precise coding/agent .6/.95/20; " +
      "MTP quants require temp <= 1 and repeat penalty 1.0; native 256k but 131k is the " +
      "stable agent ceiling on 24 GB; MTP fallback strips the flags if this quant has no draft heads.",
    source:
      "huggingface.co/DavidAU/Qwen3.8-27B-TWIN-TURBO-Fable-Cold-Fusion-709-L-Uncensored-NM-DAU-NEO-MTP-GGUF",
  },
  {
    family: "qwen3.5-defiant-fable-9b",
    label: "DavidAU Qwen3.5-9B The Defiant Fable (NEO MAX MTP)",
    match: /defiant[-_ ]fable.*9b|defiant[-_ ]fable.*qwen3[._-]?5|qwen3[._-]?5.*9b.*defiant/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: true,
    sampling: { general: QWEN38_GENERAL, agent: QWEN38_AGENT, noThink: QWEN38_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    mtp: MTP_FIXED,
    mtpWhen: /mtp/i,
    notes:
      "Defiant Fable card: thinking general 1.0/.95/20, precise coding/agent .6/.95/20 min_p .05, " +
      "instruct .7/.8 + presence 1.5; repeat 1.0 (MTP-safe); q8_0 K/V; MTP draft fixed 2 / .75 when the " +
      "MTP quant is selected. No DRY: the anti-loop sampler was measured to corrupt authored CSS.",
    source:
      "huggingface.co/DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
  },
  {
    family: "qwen3-coder",
    label: "Qwen3-Coder (30B-A3B Instruct)",
    match: /qwen3[._-]?coder/,
    thinking: false,
    sampling: { general: QWEN3_CODER, agent: QWEN3_CODER, noThink: QWEN3_CODER },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    notes:
      "Qwen3-Coder official settings: temperature .7 / top_p .8 / top_k 20 / min_p 0 / repeat 1.05, " +
      "non-thinking model; --jinja for native tool calls; 256k trained context, 131k agent ceiling.",
    source: "unsloth.ai/docs/models/tutorials/qwen3-coder-how-to-run-locally",
  },
  {
    family: "qwen3.6",
    label: "Qwen3.6 (incl. 35B-A3B MoE)",
    match: /qwen3[._-]?6/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: true,
    sampling: { general: QWEN36_GENERAL, agent: QWEN36_AGENT, noThink: QWEN36_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    mtp: MTP_FIXED,
    mtpWhen: /mtp/i,
    notes:
      "Qwen3.6 card: thinking general 1.0/.95/20; precise coding/agent .6/.95/20; instruct .7/.8 presence 1.5; " +
      "q8_0 K/V, preserved thinking. MoE active experts make KV cheap, so 131k stays affordable.",
  },
  {
    family: "devstral",
    label: "Mistral Devstral Small",
    match: /devstral/,
    thinking: false,
    sampling: { general: DEVSTRAL, agent: DEVSTRAL, noThink: DEVSTRAL },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    notes:
      "Mistral Devstral settings: temperature 0.0-0.15, min_p .01, top_k 64, top_p .95, repeat 1.0, " +
      "q8_0 K cache, --jinja (system prompt); 128k context.",
    source: "unsloth.ai/docs/zh/mo-xing/tutorials/devstral-how-to-run-and-fine-tune",
  },
  {
    family: "lfm2.5",
    label: "LiquidAI LFM2.5",
    match: /lfm2/,
    thinking: false,
    sampling: { general: LFM2, agent: LFM2, noThink: LFM2 },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes:
      "LFM2.5 card (350M): temperature .1, top_k 50, repeat 1.05; 32k context. Native function calling.",
    source: "liquid4all docs LFM2.5-350M",
  },
  {
    family: "nanbeige4.2",
    label: "Nanbeige 4.2 3B",
    match: /nanbeige/,
    thinking: false,
    sampling: { general: NANBEIGE, agent: NANBEIGE, noThink: NANBEIGE },
    toolMode: "text",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 65536,
    notes:
      "Nanbeige4.2-3B card: temp .1, top_k 50, repeat 1.1; 256k trained but 3B loop-transformer " +
      "is a chat/instruction model, so 64k agent ceiling and text-delivered tools.",
    source: "huggingface.co/nicolasembleton/Nanbeige4.2-3B-GGUF",
  },
  {
    family: "llama3.1",
    label: "Llama 3.1 / Dolphin3 8B",
    match: /dolphin3|llama-?3\.?1|llama-?3/,
    thinking: false,
    sampling: { general: AGENT_DEFAULT, agent: AGENT_DEFAULT, noThink: AGENT_DEFAULT },
    toolMode: "text",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 65536,
    notes: "Llama 3.1 8B class: q8_0 K/V, 64k agent ceiling, standard instruct sampling.",
  },
  {
    family: "qwen3.8",
    label: "Qwen3.8 27B (non-Turbo)",
    match: /qwen3[._-]?8/,
    thinking: true,
    reasoningFormat: "deepseek",
    reasoningBudget: 4096,
    preserveThinking: true,
    sampling: { general: QWEN38_GENERAL, agent: QWEN38_AGENT, noThink: QWEN38_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    mtp: MTP_PROBABILISTIC,
    mtpWhen: /mtp/i,
    notes:
      "Qwen3.8 card: thinking 1.0/.95/20; precise coding/agent .6/.95/20; instruct .7/.8 presence 1.5; " +
      "MTP only on MTP quants; 128k agent ceiling.",
    source: "Qwen3.8 model card",
  },
  {
    family: "qwen3.5-small",
    label: "Qwen3.5 2B / 0.8B",
    match: /qwen3[._-]?5[^/\\]*(?:2b|0[._]8b)/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: true,
    sampling: { general: QWEN3_THINK, agent: QWEN3_THINK, noThink: QWEN3_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes:
      "Qwen3.5 small (2B/0.8B): thinking .6/.95/20, non-thinking .7/.8 + presence 1.5; " +
      "32k practical agent ceiling — a 350M-2B model cannot use a 128k context well even when the KV fits.",
  },
  {
    family: "qwen3",
    label: "Qwen3 / Qwen3.5 / Qwen3-Next",
    match: /qwen3|qwen-3/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: true,
    sampling: { general: QWEN3_THINK, agent: QWEN3_THINK, noThink: QWEN3_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 131072,
    mtp: MTP_FIXED,
    mtpWhen: /mtp/i,
    notes:
      "Qwen3 family card: thinking .6/.95/20; non-thinking .7/.8 + presence 1.5; q8_0 K/V; " +
      "preserved reasoning; native Jinja tool calls.",
  },
  {
    family: "qwq",
    label: "QwQ",
    match: /\bqwq\b/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: false,
    sampling: { general: QWEN3_THINK, agent: QWEN3_THINK, noThink: QWEN3_NO_THINK },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes: "QwQ reasoning — <think> blocks; 32k practical agent ceiling.",
  },
  {
    family: "deepseek-r1",
    label: "DeepSeek-R1 / distill",
    match: /deepseek.?r1|r1.?distill|deepseek-reasoner/,
    thinking: true,
    reasoningFormat: "deepseek",
    preserveThinking: false,
    sampling: {
      general: { temperature: 0.6, top_p: 0.95, top_k: 30, min_p: 0, repeat_penalty: 1.0 },
      agent: { temperature: 0.6, top_p: 0.95, top_k: 30, min_p: 0, repeat_penalty: 1.0 },
      noThink: { temperature: 0.6, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.0 },
    },
    toolMode: "auto",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes: "DeepSeek-R1 family — thinking via <think>; 32k practical agent ceiling.",
  },
  {
    family: "qwen2.5",
    label: "Qwen2.5",
    match: /qwen2\.5|qwen2/,
    thinking: false,
    sampling: {
      general: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, repeat_penalty: 1.05 },
      agent: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, repeat_penalty: 1.05 },
      noThink: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, repeat_penalty: 1.05 },
    },
    toolMode: "text",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes: "Qwen2.5 card: temp .7 / top_p .8 / top_k 20 / repeat 1.05; 32k practical ceiling.",
  },
  {
    family: "gemma",
    label: "Gemma",
    match: /gemma/,
    thinking: false,
    sampling: PLAIN_SAMPLING,
    toolMode: "text",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes: "Gemma instruct defaults.",
  },
  {
    family: "mistral",
    label: "Mistral / Mixtral",
    match: /mistral|mixtral/,
    thinking: false,
    sampling: PLAIN_SAMPLING,
    toolMode: "text",
    cacheK: "q8_0",
    cacheV: "q8_0",
    contextCap: 32768,
    notes: "Mistral instruct defaults.",
  },
];

const FALLBACK_CARD: AutoModelCard = {
  family: "generic",
  label: "Generic GGUF",
  match: /$^/,
  thinking: false,
  sampling: PLAIN_SAMPLING,
  toolMode: "text",
  cacheK: "q8_0",
  cacheV: "q8_0",
  notes: "Unknown family — conservative agent sampling, q8_0 K/V, no reasoning flags.",
};

export interface ModelAutoProfileOptions {
  modelPath?: string;
  filename?: string;
  catalogId?: string;
  sizeBytes?: number;
  modelsDir?: string;
  mmprojPath?: string;
  visionMmproj?: boolean;
  hardware: HardwareProbe;
  /** `"off"` disables thinking; any other level keeps the card's thinking-on path. */
  reasoningLevel?: string;
  /** CLASP drives the tool-using agent loop — use the card's precise-coding sampling. */
  agentic?: boolean;
  /** Local no-token-cap mode: omit the explicit reasoning budget (llama.cpp default is unrestricted). */
  uncappedReasoning?: boolean;
}

export interface ModelAutoProfile {
  modelPath?: string;
  filename: string;
  family: string;
  cardLabel: string;
  thinking: boolean;
  preserveThinking?: boolean;
  message: string;
  toolMode: ToolMode;
  sampling: SamplingPreset;
  contextSize: number;
  gpuLayers: number;
  cpuMoeLayers: number;
  kvOffload: boolean;
  threads: number;
  cacheTypeK: AutoCacheType;
  cacheTypeV: AutoCacheType;
  mtp: AutoMtpProfile | null;
  extraArgs: string;
  skipAutoServerArgs: true;
  summary: string;
  reasons: string[];
  warnings: string[];
  tune: RuntimeTune;
  run: ResolvedRunParams;
  notes: string;
  source?: string;
}

function cacheQuality(type: AutoCacheType): number {
  return type === "f16" ? 3 : type === "q8_0" ? 2 : 1;
}

function cardFor(haystack: string): AutoModelCard {
  for (const card of AUTO_CARDS) {
    if (card.match.test(haystack)) return card;
  }
  return FALLBACK_CARD;
}

function mtpActive(card: AutoModelCard, haystack: string): AutoMtpProfile | null {
  if (!card.mtp) return null;
  if (card.mtpWhen && !card.mtpWhen.test(haystack)) return null;
  return card.mtp;
}

function buildServerArgs(
  card: AutoModelCard,
  cache: { k: AutoCacheType; v: AutoCacheType },
  reasoningOn: boolean,
  mtp: AutoMtpProfile | null,
  hasVision: boolean,
  uncappedReasoning = false,
): string[] {
  const args: string[] = ["--jinja", "-fa", "on"];
  args.push("--cache-type-k", cache.k, "--cache-type-v", cache.v);
  if (mtp) {
    if (mtp.mode === "probabilistic") {
      // The measured 27B recipe: llama-server picks the draft sampling itself.
      args.push("--spec-default", "--spec-type", "draft-mtp", "--spec-draft-sampling", "probabilistic");
    } else {
      args.push("--spec-type", "draft-mtp", "--spec-draft-n-max", String(mtp.nMax ?? 2),
        "--spec-draft-p-min", String(mtp.pMin ?? 0.75));
    }
  }
  if (reasoningOn) {
    if (card.reasoningFormat === "deepseek") args.push("--reasoning-format", "deepseek");
    if (uncappedReasoning) {
      // Do not pass `--reasoning-budget -1` explicitly: llama.cpp's default is
      // already unrestricted, while some local builds have mishandled the
      // explicit negative flag (stalls / no end-of-thinking / tool-call loss).
      // Omitting it preserves no-cap thinking without the flag failure mode.
    } else if (card.reasoningBudget && card.reasoningBudget > 0) {
      args.push("--reasoning-budget", String(card.reasoningBudget));
    }
  }
  if (card.noReasoningPreserve && reasoningOn) args.push("--no-reasoning-preserve");
  if (card.serverExtra?.length) args.push(...card.serverExtra);
  // llama-server disables cache reuse for multimodal models anyway; do not ask.
  if (!hasVision && card.cacheReuse && card.cacheReuse > 0) {
    args.push("--cache-reuse", String(card.cacheReuse));
  }
  return args;
}

/**
 * Build the complete per-model profile for this machine.
 * Pure except for reading the GGUF header — safe to call from checks/SETUP preview.
 */
export function buildModelAutoProfile(opts: ModelAutoProfileOptions): ModelAutoProfile {
  const modelPath = opts.modelPath || "";
  const filename =
    (opts.filename || modelPath.split(/[/\\]/).pop() || "").trim();
  const haystack = `${modelPath} ${filename}`.toLowerCase();
  const card = cardFor(haystack);
  const reasoningOn = card.thinking && String(opts.reasoningLevel ?? "auto").toLowerCase() !== "off";
  const agentic = opts.agentic !== false;

  const tuneInputBase = resolveModelTuneInput({
    modelPath: modelPath || undefined,
    catalogId: opts.catalogId,
    sizeBytes: opts.sizeBytes,
    filename: filename || opts.filename,
    modelsDir: opts.modelsDir,
    mmprojPath: opts.mmprojPath,
    visionMmproj: opts.visionMmproj,
  });

  const preferred: { k: AutoCacheType; v: AutoCacheType } = {
    k: card.cacheK ?? "q8_0",
    v: card.cacheV ?? card.cacheK ?? "q8_0",
  };
  const candidates: Array<{ k: AutoCacheType; v: AutoCacheType }> = [];
  const addCandidate = (k: AutoCacheType, v: AutoCacheType): void => {
    if (!candidates.some((c) => c.k === k && c.v === v)) candidates.push({ k, v });
  };
  addCandidate(preferred.k, preferred.v);
  addCandidate("q8_0", "q8_0");
  addCandidate("q4_0", "q4_0");
  // F16 is only considered when a card explicitly asks for it: a quality-first
  // tie-break must never silently replace a measured q4/q8 recipe on a 24 GB GPU.
  if (preferred.k === "f16" || preferred.v === "f16") addCandidate("f16", "f16");

  const architecture: GgufArchitecture | undefined = tuneInputBase.architecture;
  const archContext = Number(architecture?.contextLength) > 0 ? Number(architecture?.contextLength) : 0;
  const hardCap = Math.min(
    card.contextCap ?? 131072,
    archContext > 0 ? archContext : Number.MAX_SAFE_INTEGER,
  );

  interface CandidateResult {
    cache: { k: AutoCacheType; v: AutoCacheType };
    tune: RuntimeTune;
    context: number;
    quality: number;
    preferred: boolean;
  }
  let best: CandidateResult | null = null;
  for (const candidate of candidates) {
    const tune = suggestRuntimeParams(
      { ...tuneInputBase, cacheTypes: [candidate.k, candidate.v] },
      opts.hardware,
    );
    const context = Math.max(2048, Math.min(tune.contextSize, hardCap));
    const rank = cacheQuality(candidate.k);
    const isPreferred = candidate.k === preferred.k && candidate.v === preferred.v;
    const result: CandidateResult = { cache: candidate, tune, context, quality: rank, preferred: isPreferred };
    if (
      !best ||
      result.context > best.context ||
      (result.context === best.context && result.preferred && !best.preferred) ||
      (result.context === best.context &&
        result.preferred === best.preferred &&
        result.quality > best.quality)
    ) {
      best = result;
    }
  }
  const chosen = best as CandidateResult;
  const contextSize = chosen.context;
  const kvOffload = card.kvOffload ?? chosen.tune.kvOffload;
  const gpuLayers = card.gpuLayers ?? chosen.tune.gpuLayers;
  const cpuMoeLayers = card.cpuMoeLayers ?? chosen.tune.cpuMoeLayers;
  const threads = card.threads ?? chosen.tune.threads;
  const tuneSummary = chosen.tune.summary
    .replace(`-c ${chosen.tune.contextSize}`, `-c ${contextSize}`)
    .replace(/-ngl \d+/, `-ngl ${gpuLayers}`)
    .replace(/--n-cpu-moe \d+/, cpuMoeLayers > 0 ? `--n-cpu-moe ${cpuMoeLayers}` : "")
    .replace(/,\s*--no-kv-offload/g, "")
    .replace(/--no-kv-offload,\s*/g, "");
  const tuneSummaryWithMoe =
    cpuMoeLayers > 0 && !/--n-cpu-moe/.test(tuneSummary)
      ? `${tuneSummary}, --n-cpu-moe ${cpuMoeLayers}`
      : tuneSummary;
  const tune: RuntimeTune = {
    ...chosen.tune,
    contextSize,
    gpuLayers,
    cpuMoeLayers,
    threads,
    kvOffload,
    summary: tuneSummaryWithMoe,
  };
  const mtp = mtpActive(card, haystack);
  const sampling = reasoningOn
    ? agentic
      ? card.sampling.agent
      : card.sampling.general
    : card.sampling.noThink;
  const extraArgs = buildServerArgs(card, chosen.cache, reasoningOn, mtp, !!tuneInputBase.hasMmproj, opts.uncappedReasoning === true).join(" ");

  const warnings: string[] = [];
  if (contextSize < 16384) warnings.push(`context fits only ${contextSize} on this machine`);
  if (card.contextCap && chosen.tune.contextSize > card.contextCap) {
    warnings.push(`${card.family} capped at ${card.contextCap} (hardware allowed ${chosen.tune.contextSize})`);
  }
  if (mtp) {
    warnings.push("MTP flags are stripped automatically once if this quant has no draft heads");
  }

  const mtpBit = mtp ? `MTP ${mtp.mode === "probabilistic" ? "probabilistic" : `${mtp.nMax ?? 2}x`}` : "no MTP";
  const summary =
    `MODEL PROFILE · ${card.label} · -c ${contextSize} · -ngl ${gpuLayers}` +
    (cpuMoeLayers > 0 ? ` · --n-cpu-moe ${cpuMoeLayers}` : "") +
    ` · ${chosen.cache.k}/${chosen.cache.v} KV · ${mtpBit}` +
    ` · ${reasoningOn ? "thinking ON" + (opts.uncappedReasoning ? " (no cap)" : card.reasoningBudget ? ` (${card.reasoningBudget})` : "") : "thinking OFF"}` +
    ` · temp ${sampling.temperature} top_p ${sampling.top_p} top_k ${sampling.top_k}` +
    (sampling.min_p ? ` min_p ${sampling.min_p}` : "");
  const run = resolveRunParams(filename || opts.filename || modelPath, {
    thinking: reasoningOn,
    agentic,
  });

  return {
    modelPath: modelPath || undefined,
    filename,
    family: card.family,
    cardLabel: card.label,
    thinking: reasoningOn,
    preserveThinking: card.preserveThinking,
    message: summary,
    toolMode: card.toolMode,
    sampling,
    contextSize,
    gpuLayers: tune.gpuLayers,
    cpuMoeLayers: tune.cpuMoeLayers,
    kvOffload: tune.kvOffload,
    threads: tune.threads,
    cacheTypeK: chosen.cache.k,
    cacheTypeV: chosen.cache.v,
    mtp,
    extraArgs,
    skipAutoServerArgs: true,
    summary,
    reasons: [...tune.reasons, `cache ${chosen.cache.k}/${chosen.cache.v} chosen from model card + fit`],
    warnings,
    tune,
    run,
    notes: card.notes,
    source: card.source,
  };
}

/** Apply a profile to the persisted llama config (paths handled by the caller). */
export function applyModelAutoProfileToConfig(
  cfg: LlamaCppConfig,
  profile: ModelAutoProfile,
  opts?: { modelPath?: string; mmprojPath?: string },
): LlamaCppConfig {
  return {
    ...cfg,
    ...(opts?.modelPath ? { modelPath: opts.modelPath } : {}),
    ...(opts?.mmprojPath ? { mmprojPath: opts.mmprojPath } : {}),
    contextSize: profile.contextSize,
    gpuLayers: profile.gpuLayers,
    cpuMoeLayers: profile.cpuMoeLayers,
    kvOffload: profile.kvOffload,
    threads: profile.threads,
    thinking: profile.thinking,
    ...(profile.preserveThinking !== undefined ? { preserveThinking: profile.preserveThinking } : {}),
    applyModelSampling: true,
    temperature: profile.sampling.temperature,
    topP: profile.sampling.top_p,
    topK: profile.sampling.top_k,
    minP: profile.sampling.min_p,
    presencePenalty: profile.sampling.presence_penalty,
    repeatPenalty: profile.sampling.repeat_penalty,
    extraArgs: profile.extraArgs,
    skipAutoServerArgs: true,
    autoTune: true,
    lastTuneSummary: profile.tune.summary,
    lastPresetSummary: profile.summary,
  };
}

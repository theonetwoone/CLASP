// Optimal llama-server runtime params from model + machine specs.
// Used on select / download / start when autoTune is enabled (default).
//
// Goal: maximize usable context on the machine (esp. MoE + high VRAM),
// not copy conservative “safe starter” defaults from download pages.

import * as fs from "fs";
import * as os from "os";
import type { CatalogModel } from "./catalog";
import { LLAMA_CATALOG } from "./catalog";
import type { HardwareProbe } from "./hardware";
import { parseGgufArchitecture, resolveMmprojForModel } from "./local-models";
import { readGgufArchitecture, measuredKvCacheGb, type GgufArchitecture } from "./gguf";
import {
  LLAMA_CONTEXT_MAX,
  LLAMA_CONTEXT_MIN,
  type LlamaCppConfig,
} from "./types";

export interface ModelTuneInput {
  sizeBytes: number;
  paramsB?: number;
  /** MoE active params (e.g. 3 for 35B-A3B) — used for KV estimate. */
  activeParamsB?: number;
  moe?: boolean;
  /** Exact model layer count when known (important for MoE CPU-layer bounds). */
  layers?: number;
  quant?: string;
  suggestedCtx?: number;
  filename?: string;
  /** Catalog id when known. */
  catalogId?: string;
  /** Vision projector present — reserve a little VRAM / note in summary. */
  hasMmproj?: boolean;
  /** Actual projector bytes when present; F32 projectors can exceed 1 GB. */
  mmprojSizeBytes?: number;
  architecture?: GgufArchitecture;
  cacheTypes?: string[];
}

export interface RuntimeTune {
  contextSize: number;
  gpuLayers: number;
  /** `--n-cpu-moe`; auto-tune prefers 0 and leaves pressure relief explicit. */
  cpuMoeLayers: number;
  /** False keeps long-context KV in system RAM while model layers stay on GPU. */
  kvOffload: boolean;
  /** Optional -t threads (llama-server). 0 = leave default. */
  threads: number;
  reasons: string[];
  /** Human one-liner for SETUP. */
  summary: string;
}

/** Practical context ladder for llama-server -c. */
const CTX_LADDER = [
  2048, 4096, 8192, 12288, 16384, 24576, 32768, 40960, 49152, 65536, 98304, 131072,
  196608, 262144,
];

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Rough transformer layer count from total parameter size. */
export function estimateLayerCount(paramsB: number): number {
  if (paramsB <= 0.6) return 24;
  if (paramsB <= 2) return 28;
  if (paramsB <= 4) return 32;
  if (paramsB <= 9) return 36;
  if (paramsB <= 14) return 40;
  if (paramsB <= 34) return 64; // Qwen3-32B / MoE shells often 48–64
  return 80;
}

/**
 * KV-cache GB heuristic.
 * Modern GQA (Qwen / Llama-3 class) is much cheaper than old MHA rules of thumb.
 * MoE: pass active expert params, not total.
 *
 * ~0.018 GB per active-B per 1k tokens (fp16 K/V, GQA) — slightly pessimistic
 * so we don't OOM; still allows large -c on 4090-class cards.
 */
export function estimateKvCacheGb(paramsB: number, contextSize: number): number {
  const p = Math.max(0.1, paramsB);
  const ctx = Math.max(512, contextSize);
  return (p * (ctx / 1000) * 0.018);
}

/**
 * Floor / ambition for context from architecture — not a hard ceiling.
 * Real -c is chosen from leftover VRAM/RAM after weights.
 */
export function inferModelFromFilename(
  filename: string,
  sizeBytes = 0,
): {
  paramsB: number;
  activeParamsB?: number;
  moe: boolean;
  quant: string;
  suggestedCtx: number;
} {
  const arch = parseGgufArchitecture(filename, sizeBytes);
  const paramsB = arch.paramsB;
  const moe = arch.moe;
  const active = arch.activeParamsB;

  // Ambition floor: MoE with tiny active budget should target long context.
  const scale = moe && active && active > 0 ? active : paramsB;
  let suggestedCtx = 32768;
  if (moe && active && active <= 5) suggestedCtx = 65536;
  else if (scale <= 4) suggestedCtx = 65536;
  else if (scale <= 9) suggestedCtx = 32768;
  else if (scale <= 15) suggestedCtx = 32768;
  else if (scale <= 34) suggestedCtx = 24576;
  else suggestedCtx = 16384;

  const name = String(filename || "").toLowerCase();
  // Explicit size tokens in the name raise the floor further.
  if (/128k|131072/.test(name)) suggestedCtx = Math.max(suggestedCtx, 131072);
  else if (/64k|65536/.test(name)) suggestedCtx = Math.max(suggestedCtx, 65536);
  else if (/32k|32768/.test(name)) suggestedCtx = Math.max(suggestedCtx, 32768);
  else if (/16k|16384/.test(name)) suggestedCtx = Math.max(suggestedCtx, 16384);

  return {
    paramsB,
    activeParamsB: active,
    moe,
    quant: arch.quant,
    suggestedCtx,
  };
}

export function resolveModelTuneInput(opts: {
  modelPath?: string;
  catalogId?: string;
  sizeBytes?: number;
  filename?: string;
  modelsDir?: string;
  mmprojPath?: string;
  visionMmproj?: boolean;
  extraArgs?: string;
}): ModelTuneInput {
  const catalog = opts.catalogId
    ? LLAMA_CATALOG.find((m) => m.id === opts.catalogId)
    : undefined;
  const byName =
    !catalog && opts.filename
      ? LLAMA_CATALOG.find(
          (m) => m.filename.toLowerCase() === opts.filename!.toLowerCase(),
        )
      : undefined;
  const hit: CatalogModel | undefined = catalog || byName;

  let sizeBytes = opts.sizeBytes || hit?.sizeBytes || 0;
  const pathOrName = opts.modelPath || opts.filename || hit?.filename || "";
  if (!sizeBytes && opts.modelPath) {
    try {
      if (fs.existsSync(opts.modelPath)) {
        sizeBytes = fs.statSync(opts.modelPath).size;
      }
    } catch {
      /* ignore */
    }
  }
  const base = pathOrName.split(/[/\\]/).pop() || pathOrName;
  const inferred = inferModelFromFilename(base, sizeBytes);
  const mmproj = opts.modelPath
    ? resolveMmprojForModel(opts.modelPath, {
        modelsDir: opts.modelsDir,
        configuredMmproj: opts.mmprojPath,
      })
    : undefined;

  // Catalog suggestedCtx is often a timid download-page default — take the max
  // of catalog vs filename ambition so we don't inherit 4k/8k ceilings.
  const suggestedCtx = Math.max(
    hit?.suggestedCtx ?? 0,
    inferred.suggestedCtx,
  );

  return {
    sizeBytes: sizeBytes || Math.round(inferred.paramsB * 0.6 * 1024 ** 3),
    paramsB: hit?.paramsB ?? inferred.paramsB,
    activeParamsB: hit?.activeParamsB ?? inferred.activeParamsB,
    moe: hit?.moe ?? inferred.moe,
    layers: hit?.layers,
    quant: hit?.quant ?? inferred.quant,
    suggestedCtx,
    filename: base,
    catalogId: hit?.id,
    hasMmproj: opts.visionMmproj !== false && (!!mmproj || !!hit?.vision),
    mmprojSizeBytes: mmproj ? (() => { try { return fs.statSync(mmproj).size; } catch { return undefined; } })() : undefined,
    architecture: opts.modelPath ? readGgufArchitecture(opts.modelPath) || undefined : undefined,
    cacheTypes: ["k", "v"].map(side => {
      const found = new RegExp(`(?:^|\\s)(?:--cache-type-${side}|-ct${side})[=\\s]+([^\\s]+)`, "i").exec(opts.extraArgs || "");
      return found?.[1]?.replace(/^["']|["']$/g, "") || "f16";
    }),
  };
}

function pickContextFromLadder(maxOk: number, preferred: number): number {
  const cap = Math.min(
    LLAMA_CONTEXT_MAX,
    Math.max(LLAMA_CONTEXT_MIN, Math.floor(maxOk)),
  );
  const want = Math.min(cap, Math.max(LLAMA_CONTEXT_MIN, preferred));
  let best = LLAMA_CONTEXT_MIN;
  for (const c of CTX_LADDER) {
    if (c <= cap) best = c;
    if (c >= want && c <= cap) return c;
  }
  return Math.min(cap, best);
}

/** Largest ladder rung whose KV estimate fits in memForKvGb. */
function maxContextForKv(activeB: number, memForKvGb: number): number {
  let maxCtx = LLAMA_CONTEXT_MIN;
  const budget = Math.max(0.25, memForKvGb);
  for (const c of CTX_LADDER) {
    if (estimateKvCacheGb(activeB, c) <= budget * 0.92) maxCtx = c;
  }
  return maxCtx;
}

/**
 * Compute optimal -c / -ngl / -t for this model on this machine.
 * Prefers full GPU offload + largest context that fits leftover VRAM/RAM.
 */
export function suggestRuntimeParams(
  model: ModelTuneInput,
  hw: HardwareProbe,
): RuntimeTune {
  const reasons: string[] = [];
  const paramsB = Math.max(0.1, model.paramsB || 7);
  const activeB =
    model.moe && model.activeParamsB && model.activeParamsB > 0
      ? model.activeParamsB
      : paramsB;
  const sizeGb = Math.max(0.1, (model.sizeBytes || 0) / 1024 ** 3);
  const layers = model.layers ?? estimateLayerCount(paramsB);
  // Ambition floor — memory may raise this much higher.
  const ambitionCtx = Math.max(model.suggestedCtx || 32768, 16384);

  // Qwen3.6 is a hybrid (Gated DeltaNet): only ~1/4 of layers keep full KV —
  // scale the KV estimate accordingly or long context looks unaffordable.
  const hybridKv = /qwen3\.6|qwen-3\.6|qwen36/.test(
    String(model.filename || "").toLowerCase(),
  );
  const kvActiveB = hybridKv ? activeB * 0.3 : activeB;
  if (hybridKv) {
    reasons.push("hybrid linear-attention arch (Qwen3.6) — KV estimate scaled ~0.3×");
  }

  if (model.moe) {
    reasons.push(
      `MoE ~${paramsB}B total` +
        (model.activeParamsB ? ` / ~${model.activeParamsB}B active` : "") +
        " — KV from active experts (long context is cheap)",
    );
  }
  const mmprojReserve = model.hasMmproj ? Math.max(1, (model.mmprojSizeBytes || 0) / 1024 ** 3) : 0;
  if (model.hasMmproj) {
    reasons.push(`mmproj — reserve ~${round1(mmprojReserve)} GB VRAM for vision projector`);
  }

  // Leave headroom for OS + Electron + browser tabs.
  const usableRamGb = Math.max(2, hw.totalRamGb - 4);
  const vramGb = hw.vramGb != null && hw.vramGb > 0 ? hw.vramGb : null;
  const hasGpu = !hw.cpuOnly && vramGb != null && vramGb > 0.5;
  // CUDA runtime / fragmentation / compute buffers.
  const cudaReserve = 1.2;

  let gpuLayers = 0;
  let fullGpuVramLeft = 0;
  /** Memory available for KV (and compute scratch) after weights. */
  let memForKvGb = 0;

  if (hasGpu && vramGb != null) {
    const usableVram = Math.max(0, vramGb - cudaReserve - mmprojReserve);
    if (usableVram >= sizeGb * 1.02) {
      gpuLayers = 99;
      const vramLeft = Math.max(0.5, usableVram - sizeGb);
      fullGpuVramLeft = vramLeft;
      // llama.cpp can keep KV in VRAM; spill extra budget from system RAM.
      // On 64 GB class machines, use a large RAM slice for long context.
      const ramKv = Math.max(2, usableRamGb * 0.55);
      memForKvGb = vramLeft + ramKv;
      reasons.push(
        `GPU ${hw.gpuName || "NVIDIA"} ${vramGb} GB fits ~${round1(sizeGb)} GB weights → full offload (-ngl 99); ` +
          `KV budget ~${round1(memForKvGb)} GB (VRAM left ${round1(vramLeft)} + RAM)`,
      );
    } else if (usableVram >= 2) {
      const frac = Math.min(0.95, usableVram / (sizeGb * 1.08));
      gpuLayers = Math.max(1, Math.min(layers - 1, Math.floor(layers * frac)));
      // Weights partly in RAM; KV mostly from remaining system RAM.
      const weightRam = sizeGb * (1 - frac);
      memForKvGb = Math.max(1, usableRamGb - weightRam - 2);
      reasons.push(
        `partial GPU: -ngl ${gpuLayers}/${layers} (VRAM ${vramGb} GB, weights ~${round1(sizeGb)} GB); KV from RAM ~${round1(memForKvGb)} GB`,
      );
    } else {
      gpuLayers = 0;
      memForKvGb = Math.max(0.5, usableRamGb - sizeGb - 2);
      reasons.push(
        `VRAM ${vramGb} GB too small for weights (~${round1(sizeGb)} GB) → CPU (-ngl 0)`,
      );
    }
  } else {
    gpuLayers = 0;
    memForKvGb = Math.max(0.5, usableRamGb - sizeGb - 2);
    reasons.push(
      hw.cpuOnly || !hw.gpuName
        ? `CPU path: ${hw.totalRamGb} GB RAM, weights ~${round1(sizeGb)} GB`
        : `GPU present but VRAM unknown → CPU offload (-ngl 0)`,
    );
  }

  // Physical GGUF geometry wins over a marketing filename. Use the larger
  // cache element size when K/V differ so this remains conservative.
  const nativeKv = model.architecture ? (context: number) => Math.max(...(model.cacheTypes || ["f16"]).map(type =>
    measuredKvCacheGb(model.architecture!, context, type) ?? measuredKvCacheGb(model.architecture!, context, "f16") ?? Infinity)) : null;
  const maxCtxByMem = nativeKv
    ? CTX_LADDER.filter(context => nativeKv(context) <= memForKvGb).at(-1) || LLAMA_CONTEXT_MIN
    : maxContextForKv(kvActiveB, memForKvGb);

  // Soft quality caps: Qwen3.6 is natively 262k (Qwen recommends at least
  // 128k to preserve thinking); older Qwen3 variants remain at 128k. Other dense
  // weights usually trained ~32–64k — still far above old 8k defaults.
  const nameLower = String(model.filename || "").toLowerCase();
  let qualityCap = LLAMA_CONTEXT_MAX;
  if (/128k|131072/.test(nameLower)) qualityCap = 131072;
  else if (/64k|65536/.test(nameLower)) qualityCap = 65536;
  else if (/qwen3\.[68]|qwen-3\.[68]|qwen3[68]/.test(nameLower)) qualityCap = 262144;
  else if (/qwen3|qwen-3|qwen.*3\.\d/.test(nameLower)) qualityCap = 131072;
  else if (model.moe && activeB <= 8) qualityCap = 131072;
  else qualityCap = 65536;
  if (model.architecture?.contextLength) qualityCap = Math.min(LLAMA_CONTEXT_MAX, model.architecture.contextLength);

  const maxOk = Math.min(maxCtxByMem, qualityCap);
  let targetPreferred = maxOk;
  if (maxCtxByMem < ambitionCtx) {
    reasons.push(
      `memory caps context at ${maxCtxByMem} (wanted ≥${ambitionCtx})`,
    );
  } else if (maxOk > ambitionCtx) {
    reasons.push(
      `ample headroom → context ${maxOk}` +
        (maxOk < maxCtxByMem ? ` (quality cap ${qualityCap})` : "") +
        ` (above ${ambitionCtx} ambition)`,
    );
  } else {
    reasons.push(`context ${maxOk} fits KV budget`);
  }

  const contextSize = pickContextFromLadder(maxOk, targetPreferred);
  const kvEstimateGb = nativeKv ? nativeKv(contextSize) : estimateKvCacheGb(kvActiveB, contextSize);
  // Qwen3.6 uses the model-card Q8 cache (roughly half this fp16 heuristic).
  // Keep an additional 60% safety margin for graph/compute buffers; otherwise
  // llama.cpp's fit pass may quietly reduce -ngl despite a requested full load.
  const q8KvEstimateGb = hybridKv ? kvEstimateGb * 0.5 : kvEstimateGb;
  const kvOffload = !(
    (hybridKv || !!nativeKv) &&
    gpuLayers === 99 &&
    (nativeKv ? kvEstimateGb : q8KvEstimateGb) * 1.6 > fullGpuVramLeft
  );
  if (!kvOffload) {
    reasons.push(
      `KV ~${round1(nativeKv ? kvEstimateGb : q8KvEstimateGb)} GB plus compute safety buffers exceeds GPU headroom ~${round1(fullGpuVramLeft)} GB → keep KV in RAM (--no-kv-offload)`,
    );
  }
  reasons.push(
    `context -c ${contextSize} (KV ~${round1(kvEstimateGb)} GB est. @ ${round1(activeB)}B active${hybridKv ? ", hybrid-scaled" : ""})`,
  );

  const cpus = Math.max(1, os.cpus()?.length || 4);
  const threads =
    cpus <= 4 ? Math.max(1, cpus - 1) : Math.min(24, Math.max(6, cpus - 2));
  if (gpuLayers === 0) {
    reasons.push(`CPU threads -t ${threads}`);
  }

  const moeBit =
    model.moe && model.activeParamsB
      ? `MoE ${paramsB}B~${model.activeParamsB}B `
      : `${paramsB}B `;
  const summary =
    `-c ${contextSize}, -ngl ${gpuLayers}` +
    (model.moe ? `, --n-cpu-moe 0` : "") +
    (!kvOffload ? `, --no-kv-offload` : "") +
    (gpuLayers === 0 ? `, -t ${threads}` : "") +
    (model.hasMmproj ? ", --mmproj" : "") +
    ` · ${moeBit}${model.quant || "GGUF"} on ${hasGpu ? `${vramGb} GB VRAM` : `${hw.totalRamGb} GB RAM`}`;

  return {
    contextSize,
    gpuLayers,
    cpuMoeLayers: 0,
    kvOffload,
    threads: gpuLayers === 0 ? threads : 0,
    reasons,
    summary,
  };
}

/** Merge tuned params into llama config (preserves paths/port/token). */
export function applyTuneToConfig(
  cfg: LlamaCppConfig,
  tune: RuntimeTune,
): LlamaCppConfig {
  return {
    ...cfg,
    contextSize: tune.contextSize,
    gpuLayers: tune.gpuLayers,
    cpuMoeLayers: tune.cpuMoeLayers,
    kvOffload: tune.kvOffload,
    threads: tune.threads,
    lastTuneSummary: tune.summary,
  };
}

// Managed llama.cpp config — global under ~/.clasp/llama/

/** Pinned launch snapshot from a pasted llama-server command (quick-run list). */
export interface LlamaQuickRun {
  id: string;
  label: string;
  createdAt: number;
  modelPath: string;
  /** Pasted --mmproj always wins over sibling/auto detect when selecting this run. */
  mmprojPath?: string;
  visionMmproj?: boolean;
  contextSize?: number;
  gpuLayers?: number;
  cpuMoeLayers?: number;
  threads?: number;
  extraArgs?: string;
  skipAutoServerArgs?: boolean;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  thinking?: boolean;
  /** Original pasted CLI (truncated) for display / re-apply. */
  sourceCli?: string;
}

export const LLAMA_QUICK_RUNS_MAX = 25;

export interface LlamaCppConfig {
  /** Port for llama-server OpenAI API. Default 8080. */
  port?: number;
  /** Absolute path to selected GGUF, or filename under modelsDir. */
  modelPath?: string;
  /**
   * Multimodal projector GGUF (--mmproj). Empty = auto-detect sibling mmproj-*.gguf
   * next to modelPath (LM Studio layout). Set explicitly to override.
   */
  mmprojPath?: string;
  /**
   * Pasted llama-server quick-runs — shown at the top of LOCAL MODELS / quick pick.
   * Selecting one restores the full snapshot (paths + -c/-ngl/extras + mmproj).
   */
  quickRuns?: LlamaQuickRun[];
  /**
   * When true (default if mmproj present), pass --mmproj and mark provider vision.
   * Set false to run text-only even when a projector file exists.
   */
  visionMmproj?: boolean;
  /**
   * Context size for llama-server `-c` AND CLASP provider.contextWindow
   * (drives mid-run compaction). Default 8192. Raise if you OOM on requests;
   * lower if VRAM/RAM is tight. Restart server after changing.
   */
  contextSize?: number;
  /** GPU layers (-ngl). 0 = CPU. Use -1 in UI → 99 (all). */
  gpuLayers?: number;
  /**
   * Number of initial MoE layers whose expert weights stay on CPU
   * (`--n-cpu-moe`). 0 = keep every MoE layer on GPU. This is independent of
   * `gpuLayers`: Qwen3.6 can keep dense layers fully offloaded while moving
   * only selected expert layers to system RAM.
   */
  cpuMoeLayers?: number;
  /**
   * Offload KV cache to GPU (llama.cpp default). Auto-tune may set false for
   * very long Qwen3.6 contexts so full model offload still fits in VRAM.
   */
  kvOffload?: boolean;
  /** CPU threads (-t). 0 = llama-server default. Set by auto-tune on CPU path. */
  threads?: number;
  /**
   * Enable model thinking / CoT tags when the family supports it (Qwen3, R1, QwQ).
   * This is a request-time switch for managed llama.cpp: the loaded model stays
   * resident and CLASP changes chat_template_kwargs + sampling on each call.
   * Prefer thinkingMode; kept for backward compat / last applied dose.
   */
  thinking?: boolean;
  /**
   * Replay prior thinking blocks in the conversation history?
   *
   * llama.cpp's server preserves them by default when the chat template supports
   * it ("may use more tokens", its own startup warning), and CLASP's Qwen preset
   * also asks the template for `preserve_thinking`. Qwen's model guidance is not to
   * replay earlier thinking, and in an agent loop preservation makes every turn's
   * prompt grow by all previous reasoning — a direct prefill cost per turn.
   * `false` sends `preserve_thinking:false` in the request (overriding the preset)
   * and should be paired with `--no-reasoning-preserve` in the launch args.
   * Unset = the family preset's own default (preserve, for backward compatibility).
   */
  preserveThinking?: boolean;
  /**
   * Local deliberation pin: auto = brain judges per turn; on/off = always.
   * Default auto.
   */
  thinkingMode?: "auto" | "on" | "off";
  /** Apply family sampling on chat (temp/top_p/…). When true (default), skip CLASP 0.2 override. */
  applyModelSampling?: boolean;
  /**
   * When true (default), makeProvider / run-preset apply family recommendedToolMode.
   * Set false to pin a manual SETUP toolMode across thinking toggles.
   */
  applyModelToolMode?: boolean;
  /**
   * LOCAL-ONLY EXPERIMENTAL: absolute path to a jinja chat-template override.
   *
   * Passed to llama-server as `--chat-template-file`; unset keeps the template
   * embedded in the GGUF. Exists to A/B tool-call/thinking formatting on local
   * models only (the hosted providers never read this field). A missing file is
   * ignored so a moved experiment cannot stop the local server from starting.
   */
  chatTemplateFile?: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  /**
   * LEGACY READ-ONLY. The Hugging Face token lives in the OS-encrypted secret
   * vault; `loadConfig` migrates any plaintext value found here into it and
   * removes it from config.json. Never write this field.
   */
  hfToken?: string;
  /** Advanced: override OpenAI base URL (normally managed). */
  baseUrlOverride?: string;
  /**
   * Absolute path to an existing llama-server binary (e.g. from a manual
   * llama.cpp install). Empty = use ~/.clasp/llama/bin/llama-server.
   */
  serverBinary?: string;
  /**
   * Absolute folder for GGUF downloads / relative modelPath resolution.
   * Empty = ~/.clasp/llama/models.
   */
  modelsDir?: string;
  /**
   * When true (default), Start / Select / Download recompute -c and -ngl from
   * model size + machine RAM/VRAM. Set false to keep manual CONTEXT / GPU layers.
   */
  autoTune?: boolean;
  /**
   * OPERATOR PIN. When true, CLASP never lets an automatic write change this
   * machine's pinned llama launch settings (contextSize, extraArgs, mmprojPath,
   * threads, minP, autoTune, skipAutoServerArgs). Set by hand in config.json; the
   * SETUP panel still shows auto-tune suggestions but cannot apply them.
   *
   * WHY IT EXISTS (measured 2026-11-25): the app's startup auto-tune/preset path
   * rewrote exactly contextSize/contextWindow/extraArgs/mmprojPath from its own
   * (older) renderer state, silently reverting the measured 131k-context MTP
   * configuration 16 s after launch: the next run then failed with a 65,536-token
   * model window and the "context could not be made safe" budget error again.
   */
  pinConfig?: boolean;
  /**
   * Local-only: no cap on cumulative run tokens and no reasoning-token ceiling.
   * Default true. The run then stops only at STEPS, finish, cancel, or the
   * model's own context window; thinking omits the family's card budget and
   * uses llama.cpp's default unrestricted behavior (no explicit `-1` flag).
   */
  localNoTokenCap?: boolean;
  /** Last auto-tune summary (informational). */
  lastTuneSummary?: string;
  /** Last family run-preset summary (thinking + sampling). */
  lastPresetSummary?: string;
  /**
   * When true, expose scout_recon and keep a scout instruct GGUF available
   * (dual server if free VRAM allows, else swap with main).
   */
  scoutEnabled?: boolean;
  /** Absolute path or filename under modelsDir for the scout instruct GGUF. */
  scoutModelPath?: string;
  /** Optional mmproj for vision-capable scout instruct models. */
  scoutMmprojPath?: string;
  /** Port for dual-mode scout llama-server. Default 8081. */
  scoutPort?: number;
  /** Soft context for scout server (-c). Default 8192 (front-door needs headroom). */
  scoutContextSize?: number;
  /** GPU layers for scout (-ngl). Default 99. */
  scoutGpuLayers?: number;
  /** CPU threads for scout (-t). 0 = llama-server default. */
  scoutThreads?: number;
  /** MoE experts on CPU for scout (`--n-cpu-moe`). */
  scoutCpuMoeLayers?: number;
  /**
   * Freeform scout llama-server argv (paste leftovers / manual flags).
   * Used by dual and swap scout launches (not main).
   */
  scoutExtraArgs?: string;
  /** When true, do not auto-append --jinja for scout if extras already cover tools. */
  scoutSkipAutoServerArgs?: boolean;
  /** Request-time sampling defaults for scout_recon / FRONT (optional). */
  scoutTemperature?: number;
  scoutTopP?: number;
  scoutTopK?: number;
  scoutMinP?: number;
  /** Last scout fit summary (dual | swap | off + reason). */
  lastScoutFitSummary?: string;
  /**
   * Freeform llama-server argv (paste leftovers / manual flags).
   * Appended after managed -m/-c/-ngl. Example: `--jinja -fa --reasoning-format deepseek`
   */
  extraArgs?: string;
  /**
   * When true, skip family tuning. Managed native tools still require --jinja
   * unless applyModelToolMode is false or --no-jinja was explicitly supplied.
   * Set automatically when paste/extraArgs already includes those flags; or by user.
   */
  skipAutoServerArgs?: boolean;
}

export const DEFAULT_LLAMA: Required<
  Pick<LlamaCppConfig, "port" | "contextSize" | "gpuLayers" | "cpuMoeLayers">
> & {
  modelPath: string;
  hfToken: string;
  baseUrlOverride: string;
  serverBinary: string;
  modelsDir: string;
} = {
  port: 8080,
  modelPath: "",
  contextSize: 8192,
  gpuLayers: 99,
  cpuMoeLayers: 0,
  hfToken: "",
  baseUrlOverride: "",
  serverBinary: "",
  modelsDir: "",
};

/** Max we accept for -c / contextWindow (llama.cpp practical ceiling). */
export const LLAMA_CONTEXT_MAX = 262_144;
/** Min context — below this compaction/tools are unusable. */
export const LLAMA_CONTEXT_MIN = 2048;

function optNum(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeQuickRun(raw: unknown): LlamaQuickRun | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const modelPath = typeof o.modelPath === "string" ? o.modelPath.trim() : "";
  if (!modelPath) return null;
  const id =
    typeof o.id === "string" && o.id.trim()
      ? o.id.trim()
      : `qr_${Date.now().toString(36)}`;
  const label =
    typeof o.label === "string" && o.label.trim()
      ? o.label.trim()
      : modelPath.split(/[/\\]/).pop() || modelPath;
  const createdAt = Number(o.createdAt);
  const mmprojPath =
    typeof o.mmprojPath === "string" ? o.mmprojPath.trim() || undefined : undefined;
  return {
    id,
    label,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
    modelPath,
    mmprojPath,
    visionMmproj:
      o.visionMmproj === false ? false : mmprojPath || o.visionMmproj === true ? true : undefined,
    contextSize: optNum(o.contextSize),
    gpuLayers: optNum(o.gpuLayers),
    cpuMoeLayers: optNum(o.cpuMoeLayers),
    threads: optNum(o.threads),
    extraArgs: typeof o.extraArgs === "string" ? o.extraArgs.trim() || undefined : undefined,
    skipAutoServerArgs: o.skipAutoServerArgs === true,
    temperature: optNum(o.temperature),
    topP: optNum(o.topP),
    topK: optNum(o.topK),
    minP: optNum(o.minP),
    presencePenalty: optNum(o.presencePenalty),
    repeatPenalty: optNum(o.repeatPenalty),
    thinking: o.thinking === true ? true : o.thinking === false ? false : undefined,
    sourceCli:
      typeof o.sourceCli === "string"
        ? o.sourceCli.trim().slice(0, 2000) || undefined
        : undefined,
  };
}

export function normalizeQuickRuns(raw: unknown): LlamaQuickRun[] {
  if (!Array.isArray(raw)) return [];
  const out: LlamaQuickRun[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const qr = normalizeQuickRun(item);
    if (!qr) continue;
    const key = `${qr.modelPath}|${qr.mmprojPath || ""}|${qr.extraArgs || ""}|${qr.contextSize ?? ""}|${qr.gpuLayers ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(qr);
    if (out.length >= LLAMA_QUICK_RUNS_MAX) break;
  }
  return out;
}

export function normalizeLlamaConfig(raw: unknown): Required<
  Pick<LlamaCppConfig, "port" | "contextSize" | "gpuLayers" | "cpuMoeLayers">
> &
  LlamaCppConfig {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const portRaw = Number(o.port);
  const ctxRaw = Number(o.contextSize);
  const nglRaw = Number(o.gpuLayers);
  const cpuMoeRaw = Number(o.cpuMoeLayers);
  const modelName = typeof o.modelPath === "string" ? o.modelPath.toLowerCase() : "";
  const cpuMoeMax = /qwen(?:3\.6|-3\.6|36).*35b/.test(modelName) ? 40 : 256;
  let contextSize = DEFAULT_LLAMA.contextSize;
  if (Number.isFinite(ctxRaw) && ctxRaw >= LLAMA_CONTEXT_MIN) {
    contextSize = Math.min(LLAMA_CONTEXT_MAX, Math.floor(ctxRaw));
  }
  return {
    port:
      Number.isFinite(portRaw) && portRaw > 0 && portRaw < 65536
        ? Math.floor(portRaw)
        : DEFAULT_LLAMA.port,
    modelPath: typeof o.modelPath === "string" ? o.modelPath.trim() : "",
    mmprojPath:
      typeof o.mmprojPath === "string"
        ? o.mmprojPath.trim() || undefined
        : undefined,
    quickRuns: normalizeQuickRuns(o.quickRuns),
    visionMmproj: o.visionMmproj === false ? false : o.visionMmproj === true ? true : undefined,
    contextSize,
    gpuLayers: Number.isFinite(nglRaw)
      ? nglRaw < 0
        ? 99
        : Math.floor(nglRaw)
      : DEFAULT_LLAMA.gpuLayers,
    cpuMoeLayers: Number.isFinite(cpuMoeRaw)
      ? Math.max(0, Math.min(cpuMoeMax, Math.floor(cpuMoeRaw)))
      : DEFAULT_LLAMA.cpuMoeLayers,
    kvOffload: o.kvOffload === false ? false : true,
    threads: (() => {
      const t = Number(o.threads);
      return Number.isFinite(t) && t > 0 ? Math.min(128, Math.floor(t)) : 0;
    })(),
    thinking: o.thinking === true ? true : o.thinking === false ? false : undefined,
    preserveThinking:
      o.preserveThinking === false ? false : o.preserveThinking === true ? true : undefined,
    thinkingMode: (() => {
      const m = String(o.thinkingMode || "").toLowerCase().trim();
      if (m === "auto" || m === "on" || m === "off") return m as "auto" | "on" | "off";
      if (o.thinking === true) return "on" as const;
      if (o.thinking === false) return "off" as const;
      return "auto" as const;
    })(),
    applyModelSampling: o.applyModelSampling === false ? false : true,
    applyModelToolMode: o.applyModelToolMode === false ? false : true,
    chatTemplateFile:
      typeof o.chatTemplateFile === "string" && o.chatTemplateFile.trim()
        ? o.chatTemplateFile.trim()
        : undefined,
    temperature: optNum(o.temperature),
    topP: optNum(o.topP),
    topK: optNum(o.topK),
    minP: optNum(o.minP),
    presencePenalty: optNum(o.presencePenalty),
    repeatPenalty: optNum(o.repeatPenalty),
    hfToken: typeof o.hfToken === "string" ? o.hfToken.trim() : undefined,
    baseUrlOverride:
      typeof o.baseUrlOverride === "string" ? o.baseUrlOverride.trim() : undefined,
    serverBinary:
      typeof o.serverBinary === "string" ? o.serverBinary.trim() : undefined,
    modelsDir: typeof o.modelsDir === "string" ? o.modelsDir.trim() : undefined,
    autoTune: o.autoTune === false ? false : true,
    localNoTokenCap: o.localNoTokenCap !== false,
    pinConfig: o.pinConfig === true ? true : undefined,
    lastTuneSummary:
      typeof o.lastTuneSummary === "string" ? o.lastTuneSummary.trim() : undefined,
    lastPresetSummary:
      typeof o.lastPresetSummary === "string" ? o.lastPresetSummary.trim() : undefined,
    scoutEnabled: o.scoutEnabled === true,
    scoutModelPath:
      typeof o.scoutModelPath === "string" ? o.scoutModelPath.trim() : undefined,
    scoutMmprojPath:
      typeof o.scoutMmprojPath === "string"
        ? o.scoutMmprojPath.trim() || undefined
        : undefined,
    scoutPort: (() => {
      const p = Number(o.scoutPort);
      return Number.isFinite(p) && p > 0 && p < 65536 ? Math.floor(p) : 8081;
    })(),
    scoutContextSize: (() => {
      const c = Number(o.scoutContextSize);
      return Number.isFinite(c) && c >= 2048
        ? Math.min(LLAMA_CONTEXT_MAX, Math.floor(c))
        : 8192;
    })(),
    scoutGpuLayers: (() => {
      const n = Number(o.scoutGpuLayers);
      if (!Number.isFinite(n)) return undefined;
      return n < 0 ? 99 : Math.floor(n);
    })(),
    scoutThreads: (() => {
      const t = Number(o.scoutThreads);
      return Number.isFinite(t) && t > 0 ? Math.min(128, Math.floor(t)) : undefined;
    })(),
    scoutCpuMoeLayers: (() => {
      const n = Number(o.scoutCpuMoeLayers);
      return Number.isFinite(n)
        ? Math.max(0, Math.min(256, Math.floor(n)))
        : undefined;
    })(),
    scoutExtraArgs:
      typeof o.scoutExtraArgs === "string" ? o.scoutExtraArgs.trim() : undefined,
    scoutSkipAutoServerArgs: o.scoutSkipAutoServerArgs === true,
    scoutTemperature: optNum(o.scoutTemperature),
    scoutTopP: optNum(o.scoutTopP),
    scoutTopK: optNum(o.scoutTopK),
    scoutMinP: optNum(o.scoutMinP),
    lastScoutFitSummary:
      typeof o.lastScoutFitSummary === "string"
        ? o.lastScoutFitSummary.trim() || undefined
        : undefined,
    extraArgs: typeof o.extraArgs === "string" ? o.extraArgs.trim() : undefined,
    skipAutoServerArgs: o.skipAutoServerArgs === true,
  };
}

export function llamaBaseUrl(cfg: LlamaCppConfig): string {
  const n = normalizeLlamaConfig(cfg);
  if (n.baseUrlOverride) return n.baseUrlOverride.replace(/\/+$/, "");
  return `http://127.0.0.1:${n.port}/v1`;
}

/**
 * Window passed to maybeCompact for local llama — slightly under `-c` so the
 * next completion + tool replies fit without "exceeds available context size".
 * Near-full policy: ~95% of context (leave small completion headroom).
 */
export function llamaCompactWindow(contextSize: number): number {
  const c = Math.max(LLAMA_CONTEXT_MIN, Math.floor(contextSize || DEFAULT_LLAMA.contextSize));
  return Math.max(Math.floor(LLAMA_CONTEXT_MIN * 0.75), Math.floor(c * 0.95));
}

/** Compact when usage reaches this fraction of the compact window (local llama). */
export const LLAMA_COMPACT_THRESHOLD = 0.95;

// Per-model-family suggested run params for llama.cpp.
// Sampling + thinking tags/flags differ by framework (Qwen3 ≠ DeepSeek-R1 ≠ plain Instruct).
// Sources: official Qwen llama.cpp docs, DeepSeek-R1 community defaults, llama-server flags,
// and concrete model cards (DavidAU Qwen3.5/3.6/3.8 NEO lines carry their own published sets).

import type { ToolMode } from "../../config";

export type ThinkingFamily = "none" | "qwen3" | "qwen4" | "deepseek_r1" | "qwq";

export interface SamplingPreset {
  temperature: number;
  top_p: number;
  top_k?: number;
  min_p?: number;
  presence_penalty?: number;
  /** llama.cpp / some servers */
  repeat_penalty?: number;
}

export interface ModelRunPreset {
  /** Short family id for UI. */
  family: string;
  thinkingFamily: ThinkingFamily;
  supportsThinking: boolean;
  /**
   * CLASP agent default: off (tools + short turns). User can enable in SETUP.
   * Model cards often ship thinking-on — we still apply the correct tags either way.
   */
  thinkingDefault: boolean;
  /**
   * Recommended tool delivery for this family.
   * auto = try native (Hermes/jinja), fall back to text; text = fences only.
   */
  recommendedToolMode: ToolMode;
  samplingThinking: SamplingPreset;
  /**
   * Thinking sampling for agentic / precise coding runs when it differs from
   * the card's general-task thinking set (e.g. Qwen3.6: 1.0 general, 0.6 coding).
   */
  samplingThinkingAgent?: SamplingPreset;
  samplingNoThink: SamplingPreset;
  /**
   * Cap on thinking tokens (llama-server --reasoning-budget N) when thinking is
   * ON — guards against fine-tunes that think forever. Omit = uncapped.
   */
  thinkingBudget?: number;
  /** llama-server process flags (besides -c/-ngl). */
  server: {
    jinja: boolean;
    /** deepseek-style <think> parse for Qwen3 / R1 / QwQ. */
    reasoningFormat?: "deepseek" | "none";
    flashAttn: boolean;
    /** KV cache types recommended by the quant/model card. */
    cacheTypeK?: "q8_0" | "f16";
    cacheTypeV?: "q8_0" | "f16";
    /**
     * Speculative decoding for a GGUF that ships MTP draft heads
     * (`--spec-type draft-mtp --spec-draft-n-max N --spec-draft-p-min P`).
     * Only set this for an MTP filename: a regular quant of the same model has
     * no draft layers and llama-server refuses to start when forced.
     */
    speculative?: {
      type: "draft-mtp";
      /** `--spec-draft-n-max` — draft tokens per step. */
      nMax: number;
      /** `--spec-draft-p-min` — minimum draft probability (greedy). */
      pMin: number;
    };
    /**
     * llama.cpp DRY ("Don't Repeat Yourself") anti-loop sampler, server
     * enforced (`--dry-multiplier/-base/-allowed-length/-penalty-last-n`).
     * Breaks phrase/sentence-level repetition spirals without a flat repeat
     * penalty — the one Qwen reasoning reacts badly to (and the MTP card
     * forbids above 1.0). A quantized Qwen coder harness measured this as the
     * load-bearing guard against a verbatim re-deriving loop.
     */
    dry?: {
      multiplier: number;
      base: number;
      allowedLength: number;
      penaltyLastN: number;
    };
  };
  /**
   * Thinking-mode effort passed to the template as `reasoning_effort` for
   * agentic (tool-driving) runs. The Defiant Fable template defaults to the
   * card's `xhigh` directive; the template author's fixed baseline is
   * `medium` (no injected deep-reasoning text) precisely because xhigh
   * over-deliberates and exhausts the budget on agent turns.
   */
  agenticReasoningEffort?: "low" | "medium" | "xhigh";
  /** Retain prior reasoning blocks in multi-turn agent conversations. */
  preserveThinking?: boolean;
  notes: string;
}

const AGENT_DEFAULT: SamplingPreset = {
  temperature: 0.3,
  top_p: 0.9,
  top_k: 40,
  min_p: 0.05,
  repeat_penalty: 1.05,
};

// Keep the direct GGUF selector, setup auto-profile and per-turn sampler in
// sync. Qwen4-35B-A3B has one thinking row, including tool-driving turns.
export const QWEN4_THINK: SamplingPreset = {
  temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repeat_penalty: 1.0,
};
export const QWEN4_NO_THINK: SamplingPreset = {
  temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1.0,
};

/** Qwen3 / Qwen3.5 / Qwen3.6 official llama.cpp recommendations. */
const QWEN3_THINK: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 20,
  min_p: 0,
};
const QWEN3_NO_THINK: SamplingPreset = {
  temperature: 0.7,
  top_p: 0.8,
  top_k: 20,
  min_p: 0,
  presence_penalty: 1.5,
};

/**
 * Qwen3.6 model card (incl. DavidAU Fable Fusion) splits thinking by task:
 * general 1.0 vs precise coding 0.6; instruct keeps presence_penalty 1.5.
 */
const QWEN36_THINK_GENERAL: SamplingPreset = {
  temperature: 1.0,
  top_p: 0.95,
  top_k: 20,
  min_p: 0,
  presence_penalty: 0,
  repeat_penalty: 1.0,
};
const QWEN36_THINK_CODING: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 20,
  min_p: 0,
  presence_penalty: 0,
  repeat_penalty: 1.0,
};
const QWEN36_NO_THINK: SamplingPreset = {
  temperature: 0.7,
  top_p: 0.8,
  top_k: 20,
  min_p: 0,
  presence_penalty: 1.5,
  repeat_penalty: 1.0,
};

/**
 * DavidAU Qwen3.5-9B "The Defiant Fable" card (NEO imatrix MAX line). The card
 * publishes the same three sets as the Qwen3.6 Fable Fusion card, plus one MTP
 * rule that changes how they must be held: keep temperature at or below 1 and
 * keep repetition penalty at 1.0 (off) — raising either degrades speculative
 * MTP acceptance, and an MTP quant below ~50% acceptance is slower than its
 * regular twin. So no set here carries a repeat penalty above 1.0.
 */
const DEFIANT_FABLE_THINK_GENERAL: SamplingPreset = {
  temperature: 1.0,
  top_p: 0.95,
  top_k: 20,
  min_p: 0,
  presence_penalty: 0,
  repeat_penalty: 1.0,
};
const DEFIANT_FABLE_THINK_CODING: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 20,
  // The card publishes min_p 0.0; llama.cpp users add a small dynamic filter
  // (0.05) at temp 0.6 because it trims the low-probability tail tokens that
  // compound into degeneration/looping without narrowing real code choices.
  min_p: 0.05,
  presence_penalty: 0,
  repeat_penalty: 1.0,
};
const DEFIANT_FABLE_NO_THINK: SamplingPreset = {
  temperature: 0.7,
  top_p: 0.8,
  top_k: 20,
  min_p: 0,
  presence_penalty: 1.5,
  repeat_penalty: 1.0,
};

/** The 2-token MTP draft this repo's catalog already documents for MTP GGUFs. */
const DEFIANT_FABLE_MTP = { type: "draft-mtp" as const, nMax: 2, pMin: 0.75 };

/**
 * Anti-loop DRY for the Aider/opencode-style Qwen harness pattern: multiplier
 * 0.8 penalises repeated 2+-token n-grams hard enough to break a verbatim
 * "I'm re-deriving the same conclusion / re-stating the same plan" spiral,
 * while base 1.75 is llama.cpp's default and 8192 lookback keeps it cheap at
 * long context. Replaced a flat repeat penalty in that measured harness because
 * Qwen reasoning degrades with one — DRY leaves repeat_penalty at the MTP-safe
 * 1.0 and only fires on actual repetition.
 * Source: the anti-loop sampling commit for a quantized Qwen coder (DRY 0.8 /
 * base 1.75 / allowed 2 / last-n 8192) plus llama.cpp DRY docs.
 */
const DEFIANT_FABLE_DRY = {
  multiplier: 0.8,
  base: 1.75,
  allowedLength: 2,
  penaltyLastN: 8192,
};

/** True when the FILENAME (not the folder path) names an MTP GGUF. */
function isMtpDraftGguf(filename: string): boolean {
  const base = String(filename || "").toLowerCase().split(/[/\\]/).pop() || "";
  return /\bmtp\b/.test(base);
}

/**
 * Hermes function-calling LoRAs on Qwen3.x — long unbounded <think> runs are
 * the common failure (model "stuck thinking"), so thinking gets a hard token
 * budget and both modes carry a light repeat penalty against degenerate loops.
 */
const HERMES_THINK: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 20,
  min_p: 0,
  repeat_penalty: 1.05,
};
const HERMES_NO_THINK: SamplingPreset = {
  ...QWEN3_NO_THINK,
  repeat_penalty: 1.05,
};

/** DeepSeek-R1 / distill — long CoT in <think>. */
const R1_THINK: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 30,
  min_p: 0,
};
const R1_NO_THINK: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.9,
  top_k: 40,
  min_p: 0.05,
};

/** QwQ reasoning. */
const QWQ_THINK: SamplingPreset = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 20,
  min_p: 0,
};

function plainInstruct(family: string, notes: string): ModelRunPreset {
  return {
    family,
    thinkingFamily: "none",
    supportsThinking: false,
    thinkingDefault: false,
    recommendedToolMode: "text",
    samplingThinking: AGENT_DEFAULT,
    samplingNoThink: AGENT_DEFAULT,
    server: { jinja: true, flashAttn: true },
    notes,
  };
}

/**
 * Infer framework run preset from a GGUF filename / label.
 * Conservative: unknown → plain instruct agent defaults.
 */
export function inferModelRunPreset(filename: string): ModelRunPreset {
  const n = String(filename || "").toLowerCase();
  const file = n.split(/[/\\]/).pop() || "";
  if (!file.includes("mmproj") && /(?:^|[^a-z0-9])qwen4[-_. ]35b[-_. ]a3b(?:[-_. ]|$)/.test(file)) {
    return {
      family: "qwen4-35b-a3b", thinkingFamily: "qwen4",
      supportsThinking: true, thinkingDefault: true, recommendedToolMode: "auto",
      samplingThinking: QWEN4_THINK, samplingNoThink: QWEN4_NO_THINK,
      server: { jinja: true, flashAttn: true },
      notes: "Qwen4 35B-A3B · native tools with fallback and separate thinking / non-thinking sampling.",
    };
  }

  // Match both the full repository label and the author's shortened GGUF name.
  // Keep this specific: do not change unrelated Qwen models or inject the
  // author's creative-writing/reasoning-mode prompts into general agent tasks.
  if (/qwen3[._-]?8.*27b/.test(n) && /(?:twin[-_ ]turbo|tturbo)/.test(n) && /709/.test(n)) {
    return {
      family: "qwen3.8-twin-turbo-709",
      thinkingFamily: "qwen3",
      supportsThinking: true,
      thinkingDefault: true,
      recommendedToolMode: "auto",
      samplingThinking: QWEN36_THINK_GENERAL,
      samplingThinkingAgent: QWEN36_THINK_GENERAL,
      samplingNoThink: QWEN36_NO_THINK,
      server: { jinja: true, reasoningFormat: "deepseek", flashAttn: true,
        cacheTypeK: "f16", cacheTypeV: "f16" },
      preserveThinking: true,
      notes: "DavidAU Twin Turbo 709 card defaults: thinking 1.0/.95/20, instruct .7/.8/20 with presence 1.5; " +
        "min_p 0, repeat 1.0. Preserved thinking, native Jinja tools, F16 KV quality-first default. " +
        "No fixed thinking-token cap or custom mode prompt. Regular 16.5 GB NEO Q4_K_M has no MTP draft head. " +
        "Source: huggingface.co/DavidAU/Qwen3.8-27B-TWIN-TURBO-Fable-Cold-Fusion-709-L-Uncensored-NM-DAU-NEO-MTP-GGUF",
    };
  }

  // QwQ before generic qwen (name contains qwen sometimes).
  if (/\bqwq\b/.test(n)) {
    return {
      family: "qwq",
      thinkingFamily: "qwq",
      supportsThinking: true,
      thinkingDefault: false,
      recommendedToolMode: "auto",
      samplingThinking: QWQ_THINK,
      samplingNoThink: { ...QWQ_THINK, temperature: 0.7, top_p: 0.8 },
      server: { jinja: true, reasoningFormat: "deepseek", flashAttn: true },
      notes: "QwQ — --jinja --reasoning-format deepseek; thinking uses <think> blocks",
    };
  }

  // Hermes function-calling fine-tunes on Qwen3.x — before generic qwen3.
  if (/hermes/.test(n) && /qwen.*3\.\d|qwen3/.test(n)) {
    return {
      family: "hermes-qwen3",
      thinkingFamily: "qwen3",
      supportsThinking: true,
      thinkingDefault: false,
      recommendedToolMode: "auto",
      samplingThinking: HERMES_THINK,
      samplingNoThink: HERMES_NO_THINK,
      // Unbounded thinking is the known Hermes failure mode — cap it.
      thinkingBudget: 4096,
      // Thinking stays opt-in here (documented runaway), but when the user does
      // turn it on the prior reasoning must survive agentic turns like the other
      // Qwen3 families.
      preserveThinking: true,
      server: { jinja: true, reasoningFormat: "deepseek", flashAttn: true },
      notes:
        "Hermes/Qwen3 tool-calling LoRA — thinking capped at 4096 tokens (--reasoning-budget), " +
        "repeat_penalty 1.05 both modes; request-time off uses template/reasoning controls",
    };
  }

  // DavidAU Qwen3.5-9B "The Defiant Fable" NEO imatrix MAX line — before the
  // Qwen3.6 and generic Qwen3 branches so the model card's own sets win. Kept
  // specific (Defiant Fable + Qwen3.5 + 9B): the card's mode/MTP rules belong
  // to this model, not to every Qwen3.5 fine-tune.
  if (
    /defiant[-_ ]fable/.test(n) &&
    /qwen3[._-]?5/.test(n) &&
    /(?:^|[^0-9])9b(?:[^0-9]|$)/.test(n)
  ) {
    return {
      family: "qwen3.5-defiant-fable",
      thinkingFamily: "qwen3",
      supportsThinking: true,
      thinkingDefault: true,
      recommendedToolMode: "auto",
      samplingThinking: DEFIANT_FABLE_THINK_GENERAL,
      samplingThinkingAgent: DEFIANT_FABLE_THINK_CODING,
      samplingNoThink: DEFIANT_FABLE_NO_THINK,
      // The DAU template defaults agent turns to its xhigh deep-reasoning
      // directive; the template author's baseline for agent loops is medium
      // (zero injected reasoning text). Deep reasoning stays available per turn
      // via the template's inline <|think_xhigh|> tag.
      agenticReasoningEffort: "medium",
      server: {
        jinja: true,
        reasoningFormat: "deepseek",
        flashAttn: true,
        // Hybrid Gated DeltaNet: only every 4th layer keeps a full-attention KV
        // cache, so Q8 costs little and protects long-context quality (the
        // NEO-imatrix intent; the owner's own 9B quick-run uses q8_0 too).
        cacheTypeK: "q8_0",
        cacheTypeV: "q8_0",
        // MTP quants only: regular quants of the same repo have no draft heads
        // and llama-server refuses to start if these flags are forced.
        ...(isMtpDraftGguf(n) ? { speculative: DEFIANT_FABLE_MTP } : {}),
        // Anti-loop guard: this 9B narrates planned work (e.g. repeated
        // run_notes) instead of executing it in long harness runs. DRY breaks
        // the repeated-phrase attractor while repeat_penalty stays at the
        // MTP-safe 1.0.
        dry: DEFIANT_FABLE_DRY,
      },
      preserveThinking: true,
      notes:
        "DavidAU Qwen3.5-9B The Defiant Fable card — thinking general: temp 1.0 top_p 0.95 top_k 20 presence 0; " +
        "thinking precise coding/agent: temp 0.6 top_p 0.95 top_k 20 min_p 0.05 (card 0, llama.cpp dynamic filter) presence 0; " +
        "instruct: temp 0.7 top_p 0.8 presence 1.5; repeat_penalty 1.0 everywhere (MTP-safe). " +
        "Agent turns pass the template author's medium reasoning baseline (no xhigh directive; inline <|think_xhigh|> still escalates), " +
        "and the server gets DRY sampling (multiplier 0.8 / base 1.75 / allowed length 2 / last-n 8192) to break repeated-phrase loops. " +
        "MTP files get --spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-p-min 0.75; keep temp <= 1 and repeat 1.0 or acceptance drops. " +
        "Q8 K/V cache, native Jinja tools, preserved reasoning. " +
        "Source: huggingface.co/DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF",
    };
  }

  // Qwen3.6 (incl. DavidAU Fable Fusion) — card splits thinking general vs coding.
  if (/qwen3\.6|qwen-3\.6|qwen36/.test(n)) {
    return {
      family: "qwen3.6",
      thinkingFamily: "qwen3",
      supportsThinking: true,
      thinkingDefault: true,
      recommendedToolMode: "auto",
      samplingThinking: QWEN36_THINK_GENERAL,
      samplingThinkingAgent: QWEN36_THINK_CODING,
      samplingNoThink: QWEN36_NO_THINK,
      // Qwen's own evals allow very long completions. Leave the server uncapped
      // and let CLASP's per-call effort/token budget be the dynamic guardrail.
      server: {
        jinja: true,
        reasoningFormat: "deepseek",
        flashAttn: true,
        cacheTypeK: "q8_0",
        cacheTypeV: "q8_0",
      },
      preserveThinking: true,
      notes:
        "Qwen3.6 card — thinking general: temp 1.0 top_p 0.95 top_k 20; thinking coding/agent: temp 0.6; " +
        "instruct: temp 0.7 top_p 0.8 presence 1.5; request-time thinking switch; Q8 K/V cache; preserved agent reasoning",
    };
  }

  // Qwen3 / 3.5 / 3.6 / 3-Next (incl. MoE A3B) — enable_thinking in jinja template.
  if (/qwen3|qwen-3|qwen3[-_.]?next|qwen2\.5-.*thinking/.test(n) || /qwen.*3\.\d/.test(n)) {
    return {
      family: "qwen3",
      thinkingFamily: "qwen3",
      supportsThinking: true,
      // Qwen3-family reasoning IS the capability: the non-thinking path is the
      // smaller mode. A fresh Qwen setup therefore starts thinking ON, and
      // preserve_thinking keeps the model's own prior reasoning across agentic
      // turns instead of dropping it on every request. An explicit per-run
      // reasoning level or the SETUP toggle still overrides this.
      thinkingDefault: true,
      recommendedToolMode: "auto",
      samplingThinking: QWEN3_THINK,
      samplingNoThink: QWEN3_NO_THINK,
      server: { jinja: true, reasoningFormat: "deepseek", flashAttn: true },
      preserveThinking: true,
      notes:
        "Qwen3 / Qwen3-Next — thinking: temp 0.6 top_p 0.95 top_k 20; no-think: temp 0.7 top_p 0.8 + presence 1.5; " +
        "server --jinja --reasoning-format deepseek; thinking switches per request; prior reasoning preserved across turns; " +
        "native Jinja tool calls preferred over fenced JSON",
    };
  }

  if (/deepseek.?r1|r1.?distill|deepseek-reasoner/.test(n)) {
    return {
      family: "deepseek-r1",
      thinkingFamily: "deepseek_r1",
      supportsThinking: true,
      thinkingDefault: false,
      recommendedToolMode: "auto",
      samplingThinking: R1_THINK,
      samplingNoThink: R1_NO_THINK,
      server: { jinja: true, reasoningFormat: "deepseek", flashAttn: true },
      notes: "DeepSeek-R1 — <think> CoT; --jinja --reasoning-format deepseek; request-time reasoning switch",
    };
  }

  if (/qwen2\.5|qwen2/.test(n)) {
    return plainInstruct(
      "qwen2.5",
      "Qwen2.5 instruct — no native thinking hard-switch; jinja chat template + agent sampling",
    );
  }
  if (/llama-?3|llama3/.test(n)) {
    return plainInstruct("llama3", "Llama 3.x instruct — standard chat template");
  }
  if (/gemma/.test(n)) {
    return plainInstruct("gemma", "Gemma instruct defaults");
  }
  if (/phi-?3|phi-?4/.test(n)) {
    return plainInstruct("phi", "Phi instruct defaults");
  }
  if (/mistral|mixtral/.test(n)) {
    return plainInstruct("mistral", "Mistral/Mixtral instruct defaults");
  }

  return plainInstruct("generic", "Generic GGUF — conservative agent sampling");
}

export interface ResolvedRunParams {
  preset: ModelRunPreset;
  thinking: boolean;
  sampling: SamplingPreset;
  /** Extra llama-server argv (after -m/-c/-ngl). */
  serverArgs: string[];
  /** OpenAI-compatible body fields for chat/completions. */
  chatBody: Record<string, unknown>;
  summary: string;
}

/**
 * Drop only the family auto flags a pasted command already sets — per flag.
 *
 * The previous check was all-or-nothing: any one of `--jinja`, `--reasoning-*`
 * or `-fa` in the pasted args suppressed the whole family block. A pasted
 * `-fa on` therefore also removed `--jinja` and `--reasoning-format`, which
 * carry the family's tool-call and thinking contract; the model then answered
 * in prose with no separable reasoning, and that reads as "poor results"
 * rather than as a server misconfiguration. `-fa` says nothing about either.
 *
 * Value flags (`-fa on`, `--reasoning-format deepseek`) are dropped together
 * with their value so no orphan token reaches llama-server.
 */
export function suppressCoveredServerArgs(serverArgs: string[], extraArgs: string): string[] {
  const extras = String(extraArgs || "").toLowerCase();
  const covered = {
    jinja: /--jinja\b/.test(extras),
    reasoning: /--reasoning-/.test(extras),
    flashAttn: /(^|\s)-fa\b/.test(extras) || /--flash-attn\b/.test(extras),
  };
  const valueFlag = (flag: string): boolean =>
    flag === "-fa" || flag === "--flash-attn" || flag.startsWith("--reasoning-");
  const kept: string[] = [];
  for (let i = 0; i < serverArgs.length; i += 1) {
    const flag = serverArgs[i]!;
    const suppress =
      (flag === "--jinja" && covered.jinja) ||
      (flag.startsWith("--reasoning-") && covered.reasoning) ||
      ((flag === "-fa" || flag === "--flash-attn") && covered.flashAttn);
    if (suppress) {
      if (valueFlag(flag)) i += 1;
      continue;
    }
    kept.push(flag);
  }
  return kept;
}

/**
 * Resolve thinking + sampling + server/API extras for a model filename.
 * `thinking` undefined → family/CLASP default (usually off).
 * `agentic` true → tool-driving coding runs; families with a split card
 * (Qwen3.6) use their precise-coding thinking sampling instead of general.
 */
export function resolveRunParams(
  filename: string,
  opts?: { thinking?: boolean; agentic?: boolean },
): ResolvedRunParams {
  const preset = inferModelRunPreset(filename);
  const thinking =
    preset.supportsThinking &&
    (opts?.thinking !== undefined ? !!opts.thinking : preset.thinkingDefault);
  const sampling = thinking
    ? opts?.agentic && preset.samplingThinkingAgent
      ? preset.samplingThinkingAgent
      : preset.samplingThinking
    : preset.samplingNoThink;

  const serverArgs: string[] = [];
  if (preset.server.jinja) serverArgs.push("--jinja");
  if (preset.server.flashAttn) {
    // Newer llama-server requires a value: on|off|auto. Bare `-fa` steals the next flag.
    serverArgs.push("-fa", "on");
  }
  if (preset.server.cacheTypeK) {
    serverArgs.push("--cache-type-k", preset.server.cacheTypeK);
  }
  if (preset.server.cacheTypeV) {
    serverArgs.push("--cache-type-v", preset.server.cacheTypeV);
  }
  if (preset.server.speculative) {
    // MTP draft heads: two draft tokens at the codebase's documented 0.75 floor.
    // Only families whose GGUF actually ships draft heads set this.
    serverArgs.push(
      "--spec-type",
      preset.server.speculative.type,
      "--spec-draft-n-max",
      String(preset.server.speculative.nMax),
      "--spec-draft-p-min",
      String(preset.server.speculative.pMin),
    );
  }
  if (preset.server.dry) {
    // Server-enforced DRY: a harness cannot accidentally turn the anti-loop
    // guard off per request, and repeat_penalty stays untouched (MTP-safe).
    serverArgs.push(
      "--dry-multiplier",
      String(preset.server.dry.multiplier),
      "--dry-base",
      String(preset.server.dry.base),
      "--dry-allowed-length",
      String(preset.server.dry.allowedLength),
      "--dry-penalty-last-n",
      String(preset.server.dry.penaltyLastN),
    );
  }
  if (preset.supportsThinking) {
    if (preset.server.reasoningFormat && preset.server.reasoningFormat !== "none") {
      serverArgs.push("--reasoning-format", preset.server.reasoningFormat);
    }
    if (preset.thinkingBudget != null && preset.thinkingBudget > 0) {
      // Cap runaway thinking (Hermes-style LoRAs can think forever otherwise).
      serverArgs.push("--reasoning-budget", String(preset.thinkingBudget));
    }
  }

  const chatBody: Record<string, unknown> = {
    temperature: sampling.temperature,
    top_p: sampling.top_p,
  };
  if (sampling.top_k != null) chatBody.top_k = sampling.top_k;
  if (sampling.min_p != null) chatBody.min_p = sampling.min_p;
  if (sampling.presence_penalty != null) {
    chatBody.presence_penalty = sampling.presence_penalty;
  }
  if (sampling.repeat_penalty != null) {
    chatBody.repeat_penalty = sampling.repeat_penalty;
  }
  if (preset.thinkingFamily === "qwen3" || preset.thinkingFamily === "qwen4") {
    chatBody.chat_template_kwargs = {
      enable_thinking: thinking,
      ...(preset.preserveThinking ? { preserve_thinking: true } : {}),
      // Template-read effort for Agent turns only. Omitted for general/chat
      // and instruct calls so those keep the model card's own defaults.
      ...(thinking && opts?.agentic && preset.agenticReasoningEffort
        ? { reasoning_effort: preset.agenticReasoningEffort }
        : {}),
    };
  }

  const thinkBit = preset.supportsThinking
    ? thinking
      ? `thinking ON${preset.thinkingBudget ? ` (budget ${preset.thinkingBudget})` : ""}`
      : "thinking OFF"
    : "no thinking";
  const samp =
    `temp ${sampling.temperature} top_p ${sampling.top_p}` +
    (sampling.top_k != null ? ` top_k ${sampling.top_k}` : "") +
    (sampling.presence_penalty != null
      ? ` presence ${sampling.presence_penalty}`
      : "");
  const specBit = preset.server.speculative
    ? ` · MTP draft x${preset.server.speculative.nMax}`
    : "";
  const loopBit = preset.server.dry ? " · DRY anti-loop" : "";
  const summary = `${preset.family} · ${thinkBit} · tools ${preset.recommendedToolMode}${specBit}${loopBit} · ${samp}`;

  return { preset, thinking, sampling, serverArgs, chatBody, summary };
}

/**
 * Family defaults patch for llama + provider config.
 * `applyToolMode` false keeps an existing user-pinned toolMode.
 */
export function applyFamilyDefaults(
  filename: string,
  opts?: {
    thinking?: boolean;
    applyToolMode?: boolean;
    agentic?: boolean;
  },
): {
  run: ResolvedRunParams;
  llamaSampling: ReturnType<typeof samplingToConfig>;
  toolMode?: ToolMode;
  summary: string;
} {
  const run = resolveRunParams(filename, {
    thinking: opts?.thinking,
    agentic: opts?.agentic,
  });
  const applyTool = opts?.applyToolMode !== false;
  return {
    run,
    llamaSampling: samplingToConfig(run.sampling),
    toolMode: applyTool ? run.preset.recommendedToolMode : undefined,
    summary: run.summary,
  };
}

/** Persistable slice of sampling for llama config. */
export function samplingToConfig(s: SamplingPreset): {
  temperature: number;
  topP: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
} {
  return {
    temperature: s.temperature,
    topP: s.top_p,
    topK: s.top_k,
    minP: s.min_p,
    presencePenalty: s.presence_penalty,
    repeatPenalty: s.repeat_penalty,
  };
}

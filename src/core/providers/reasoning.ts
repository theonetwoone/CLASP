// Frontier reasoning controls — temperature follows the provider default
// (1.0); thinking + effort are the adjustable knobs for cloud models.

import type {
  ReasoningConfig,
  ReasoningResolution,
} from "../kernel/contracts";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

export interface NativeReasoningResolution extends ReasoningResolution {
  enabled: boolean;
  /** Adapter-owned transport fragment. Shared prompt code must never send it. */
  native: Record<string, unknown>;
}

/**
 * Resolve the one CLASP level inside the provider boundary. This is intentionally
 * explicit: unsupported levels are visible instead of silently falling back.
 */
export function resolveNativeReasoning(opts: {
  provider: string;
  model: string;
  config: ReasoningConfig;
  llamaNativeThinking?: boolean;
}): NativeReasoningResolution {
  const provider = String(opts.provider || "").toLowerCase();
  const model = String(opts.model || "");
  const requested = opts.config.level;

  if (provider === "openai") {
    const reasoningModel = /(?:^|[-_.])(o[1-9]|gpt-5|codex)/i.test(model);
    if (!reasoningModel) {
      return {
        requested,
        resolved: "guidance-only",
        provider,
        model,
        transport: "guidance-only",
        enabled: requested !== "off",
        native: {},
        note: "This model does not declare native reasoning effort support.",
      };
    }
    const xhighSupported = /gpt-5(?:\.[2-9]|-codex|-pro)|codex/i.test(model);
    const native = requested === "off" ? "none" : requested === "mid" ? "medium" : requested;
    const resolved = native === "xhigh" && !xhighSupported ? "high" : native;
    return {
      requested,
      resolved,
      provider,
      model,
      transport: "native",
      field: "reasoning_effort",
      enabled: resolved !== "none",
      native: { reasoning_effort: resolved },
      note: resolved !== native ? `xhigh is unavailable for ${model}; resolved to high.` : undefined,
    };
  }

  if (provider === "anthropic") {
    if (requested === "off") {
      return {
        requested,
        resolved: "off",
        provider,
        model,
        transport: "native",
        field: "thinking/effort",
        enabled: false,
        native: {},
      };
    }
    const effortSupported = /claude-(?:(?:opus-4[.-](?:5|6|7|8))|(?:sonnet-4[.-]6)|(?:(?:fable|mythos|opus|sonnet)-5)|mythos-preview)/i.test(model);
    const adaptive = /claude-(?:(?:opus-4[.-](?:6|7|8))|(?:sonnet-4[.-]6)|(?:(?:fable|mythos|opus|sonnet)-5)|mythos-preview)/i.test(model);
    // The config level vocabulary is off|low|mid|xhigh (kernel/contracts
    // ReasoningConfig.level). Do not "fix" this into a chain that tests for
    // high/medium/minimal: those are agent-dose values, they are NOT valid
    // config levels, and tsc rejects the comparison (TS2367). A high/mid mix-up
    // here would be a cross-vocabulary bug elsewhere, not a mapping bug here.
    const effort = requested === "xhigh" ? "max" : requested === "mid" ? "medium" : "low";
    if (adaptive) {
      return {
        requested,
        resolved: effort,
        provider,
        model,
        transport: "native",
        field: "thinking.type + output_config.effort",
        enabled: true,
        native: { thinking: { type: "adaptive" }, output_config: { effort } },
      };
    }
    if (effortSupported) {
      return {
        requested,
        resolved: effort,
        provider,
        model,
        transport: "native",
        field: "output_config.effort",
        enabled: true,
        native: { output_config: { effort } },
        note: "This model supports effort but not a declared adaptive-thinking transport; no thinking field was invented.",
      };
    }
    const budget = requested === "low" ? 2_048 : requested === "mid" ? 8_000 : 16_000;
    return {
      requested,
      resolved: `budget:${budget}`,
      provider,
      model,
      transport: "native",
      field: "thinking.budget_tokens",
      enabled: true,
      native: { thinking: { type: "enabled", budget_tokens: budget } },
      note: "Adaptive effort is unavailable; resolved through the model's explicit thinking budget.",
    };
  }

  if (provider === "gemini") {
    const levelModel = /gemini-(?:3|4)/i.test(model);
    if (levelModel) {
      const supportsMinimal = /gemini-(?:3[.-](?:6-flash|5-flash|5-flash-lite|1-flash-lite-image)|3-flash-preview)/i.test(model);
      const supportsMedium = !/gemini-(?:3-pro-preview|3[.-]1-flash-lite-image)/i.test(model);
      const level = requested === "off"
        ? (supportsMinimal ? "MINIMAL" : "LOW")
        : requested === "mid"
          ? (supportsMedium ? "MEDIUM" : "HIGH")
          : requested === "xhigh" ? "HIGH" : "LOW";
      return {
        requested,
        resolved: level,
        provider,
        model,
        transport: "native",
        field: "thinkingConfig.thinkingLevel",
        enabled: true,
        native: { thinkingConfig: { thinkingLevel: level } },
        note: requested === "off"
          ? `Thinking cannot be disabled for ${model}; resolved to ${level.toLowerCase()}.`
          : requested === "mid" && !supportsMedium
            ? `${model} has no medium level; resolved to high.`
            : undefined,
      };
    }
    const cannotDisable = requested === "off" && /gemini-2\.5-pro/i.test(model);
    const budget = cannotDisable ? 128 : requested === "off" ? 0 : requested === "low" ? 1_024 : requested === "mid" ? 4_096 : 8_192;
    return {
      requested,
      resolved: cannotDisable ? "minimum:128" : `budget:${budget}`,
      provider,
      model,
      transport: "native",
      field: "thinkingConfig.thinkingBudget",
      enabled: budget > 0,
      native: { thinkingConfig: { thinkingBudget: budget } },
      note: cannotDisable ? "This model cannot disable thinking; resolved to its minimum budget." : undefined,
    };
  }

  if (provider === "deepseek") {
    if (requested === "off") {
      return {
        requested,
        resolved: "off",
        provider,
        model,
        transport: "native",
        field: "thinking.type",
        enabled: false,
        native: { thinking: { type: "disabled" } },
      };
    }
    // Config vocabulary is off|low|mid|xhigh, so mid is the only level that is
    // not low here. Testing for minimal/medium/high would be TS2367: they are
    // agent-dose values, not config levels.
    const effort = requested === "low" ? "low" : requested === "xhigh" ? "max" : "high";
    return {
      requested,
      resolved: effort,
      provider,
      model,
      transport: "native",
      field: "thinking.type + reasoning_effort",
      enabled: true,
      native: {
        thinking: { type: "enabled" },
        reasoning_effort: effort,
      },
      note: requested === "mid"
        ? "DeepSeek has no native medium effort; resolved to high."
        : undefined,
    };
  }

  if (provider === "llamacpp") {
    if (!opts.llamaNativeThinking) {
      return {
        requested,
        resolved: "guidance-only",
        provider,
        model,
        transport: "guidance-only",
        enabled: requested !== "off",
        native: {},
        note: "The active local template does not declare a native thinking control.",
      };
    }
    const enabled = requested !== "off";
    return {
      requested,
      resolved: enabled ? requested : "off",
      provider,
      model,
      transport: "native",
      field: "chat_template_kwargs.enable_thinking",
      enabled,
      native: { chat_template_kwargs: { enable_thinking: enabled } },
    };
  }

  return {
    requested,
    resolved: "guidance-only",
    provider,
    model,
    transport: "guidance-only",
    enabled: requested !== "off",
    native: {},
    note: "Provider exposes no declared reasoning transport.",
  };
}

export function legacyEffortFromReasoning(config: ReasoningConfig): ReasoningEffort {
  if (config.level === "low") return "low";
  if (config.level === "xhigh") return "high";
  return "medium";
}

export const FRONTIER_DEFAULT_TEMPERATURE = 1.0;

const EFFORTS = new Set<ReasoningEffort>(["minimal", "low", "medium", "high"]);

export function normalizeReasoningEffort(v: unknown): ReasoningEffort | undefined {
  const s = String(v || "").toLowerCase().trim();
  return EFFORTS.has(s as ReasoningEffort) ? (s as ReasoningEffort) : undefined;
}

/** Map RUN EFFORT (context dose) onto API reasoning effort. */
export function effortFromModelDose(
  dose: "compact" | "standard" | "detailed" | undefined,
): ReasoningEffort | undefined {
  // Compact shrinks context — not thinking. Keep at least medium deliberation.
  if (dose === "compact") return "medium";
  if (dose === "standard") return "medium";
  if (dose === "detailed") return "high";
  return undefined;
}

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
};

/**
 * Pick the deliberation effort for an agent call, and say WHO decided it.
 *
 * AN EXPLICIT USER CHOICE IS AUTHORITATIVE, not a floor. This used to take the MAX over
 * ["medium", dose, configured, buildAsk], so a user who asked for `low` silently received
 * `medium` or `high` and the request never reached the provider — the drift the gap register
 * records as its highest-value item. The policy now is:
 *
 *   no explicit choice  → the context dose decides (a floor of medium, high for `detailed`);
 *   explicit choice     → that choice, and nothing raises it silently;
 *   buildAsk            → a DEFECT REPAIR is evidence-based escalation, so it raises a user's
 *                         low/medium to high — and `escalatedBy` says so;
 *   denyBoost / parseDoseForced → the existing one-step bump after a refusal.
 */
export interface AgentReasoningEffortDecision {
  effort: ReasoningEffort;
  /** The effort the user asked for, when they named one. */
  configured?: ReasoningEffort;
  /** Why the result is higher than the bare policy would give. Empty = nothing was escalated. */
  escalatedBy: Array<"build-ask" | "deny-boost" | "parse-dose-forced">;
  /** True when the user asked for one effort and this call will use a different one. */
  overridesRequest: boolean;
}

export function decideAgentReasoningEffort(opts: {
  dose?: "compact" | "standard" | "detailed";
  configured?: unknown;
  buildAsk?: boolean;
  denyBoost?: boolean;
  parseDoseForced?: boolean;
}): AgentReasoningEffortDecision {
  const configured = normalizeReasoningEffort(opts.configured);
  const escalatedBy: AgentReasoningEffortDecision["escalatedBy"] = [];
  let effort: ReasoningEffort;
  if (configured) {
    // The user named an effort. Nothing below may lower OR silently raise it.
    effort = configured;
  } else {
    const dose = effortFromModelDose(opts.dose);
    effort = dose ?? "medium";
  }
  if (opts.buildAsk && EFFORT_RANK[effort] < EFFORT_RANK.high) {
    effort = "high";
    escalatedBy.push("build-ask");
  }
  if (opts.denyBoost) {
    const bumped = bumpEffortAfterDeny(effort);
    if (bumped !== effort) {
      effort = bumped;
      escalatedBy.push("deny-boost");
    }
  }
  if (opts.parseDoseForced) {
    const bumped = bumpEffortAfterDeny(effort);
    if (bumped !== effort) {
      effort = bumped;
      escalatedBy.push("parse-dose-forced");
    }
  }
  return {
    effort,
    ...(configured ? { configured } : {}),
    escalatedBy,
    overridesRequest: !!configured && effort !== configured,
  };
}

/** The effort alone. Use `decideAgentReasoningEffort` when the escalation must be reportable. */
export function selectAgentReasoningEffort(opts: {
  dose?: "compact" | "standard" | "detailed";
  configured?: unknown;
  buildAsk?: boolean;
  denyBoost?: boolean;
  parseDoseForced?: boolean;
}): ReasoningEffort {
  return decideAgentReasoningEffort(opts).effort;
}

export function isFrontierProvider(name: string): boolean {
  const p = String(name || "").toLowerCase();
  return p === "anthropic" || p === "openai" || p === "gemini" || p === "deepseek";
}

/** Effective effort: per-call override → config → medium when thinking on. */
export function resolveReasoningEffort(opts: {
  callEffort?: ReasoningEffort;
  configEffort?: ReasoningEffort;
  thinking?: boolean;
}): ReasoningEffort | undefined {
  if (opts.callEffort) return opts.callEffort;
  if (opts.configEffort) return opts.configEffort;
  if (opts.thinking) return "medium";
  return undefined;
}

/** Anthropic extended-thinking token budgets by effort. */
export function anthropicThinkingBudget(effort: ReasoningEffort): number {
  switch (effort) {
    case "minimal":
      return 1024;
    case "low":
      return 2048;
    case "medium":
      return 8000;
    case "high":
      return 16000;
  }
}

/** Gemini 3 thinkingLevel strings. */
export function geminiThinkingLevel(effort: ReasoningEffort): string {
  switch (effort) {
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
      return "HIGH";
  }
}

/** Gemini 2.5-style soft budget (-1 = dynamic). */
export function geminiThinkingBudget(effort: ReasoningEffort): number {
  switch (effort) {
    case "minimal":
      return 512;
    case "low":
      return 1024;
    case "medium":
      return 4096;
    case "high":
      return 8192;
  }
}

/** OpenAI o-series reasoning_effort (no "minimal" — map to low). */
export function openaiReasoningEffort(effort: ReasoningEffort): "low" | "medium" | "high" {
  if (effort === "minimal" || effort === "low") return "low";
  if (effort === "high") return "high";
  return "medium";
}

/**
 * Completion cap for agent turns. Thinking budgets (esp. Anthropic) must fit
 * under max_tokens — a flat 4096 with medium/high thinking breaks the chain.
 */
export function agentCompletionMaxTokens(opts: {
  thinking?: boolean;
  effort?: ReasoningEffort;
  provider?: string;
}): number {
  const thinking = !!opts.thinking;
  const effort = opts.effort || (thinking ? "medium" : undefined);
  const p = String(opts.provider || "").toLowerCase();
  if (p === "anthropic" && thinking && effort) {
    // Anthropic requires budget_tokens < max_tokens.
    return anthropicThinkingBudget(effort) + 8192;
  }
  // Budget reasoning and visible output together. A long internal reasoning sequence can consume
  // the entire completion allowance.
  if (thinking && effort === "high") {
    return p === "llamacpp" || p === "ninfer" ? 16_384 : 32_768;
  }
  if (thinking && effort === "medium") return 16_384;
  if (thinking) return 8192;
  // Build/tool turns still need room for tool JSON — 4096 truncates often.
  return 8192;
}

/** After a finish denial, prefer higher effort (do not stay at rushed medium). */
export function bumpEffortAfterDeny(
  current: ReasoningEffort | undefined,
): ReasoningEffort {
  if (current === "high") return "high";
  if (current === "medium") return "high";
  if (current === "low") return "medium";
  return "high";
}

/** Idle silence window per in-flight HTTP call. Streaming resets it on
 *  every reasoning/token/keepalive byte so a long thought is not cut by
 *  leftover wait from the previous message. Returns 0 for llamacpp. */
export function agentCallTimeoutMs(opts: {
  thinking?: boolean;
  effort?: ReasoningEffort;
  denyBoost?: boolean;
  provider?: string;
}): number {
  if (["llamacpp", "ninfer"].includes(String(opts.provider || "").toLowerCase())) {
    return 0;
  }
  if (opts.denyBoost || opts.effort === "high") return 300_000;
  if (opts.thinking) return 240_000;
  return 180_000;
}

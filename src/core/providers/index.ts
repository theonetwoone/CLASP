// Provider factory: config → Provider instance.
// Real providers only in the app. The internal test double is gated by
// CLASP_ALLOW_MOCK=1 for smoke harnesses — never exposed in the UI.

import { ProviderConfig, type ClaspConfig, resolvePeelJudgeProviderConfig } from "../config";
import { activeRuntimeProfile, RUNTIME_ENDPOINT, usesRuntimeConnection, sanitizeProviderConfig } from "../config";
import { llamaBaseUrl, llamaCompactWindow, normalizeLlamaConfig, resolveRunParams, assessLlamaVisionCapability, llamaModelsDir } from "../integrations/llamacpp";
import { AnthropicProvider } from "./anthropic";
import { GeminiProvider } from "./gemini";
import { DeepSeekProvider } from "./deepseek";
import { MockProvider } from "./mock";
import { OpenAIProvider } from "./openai";
import { Provider } from "./types";
import { withRuntimeContract } from "./runtime";
import { desktopRuntime } from "../integrations/clasped";

const REAL_PROVIDERS = new Set(["anthropic", "openai", "gemini", "deepseek", "llamacpp", "ninfer"]);

function mockAllowed(): boolean {
  return process.env.CLASP_ALLOW_MOCK === "1";
}

export function makeProvider(
  config: ProviderConfig,
  extras?: { llama?: unknown },
): Provider {
  return withRuntimeContract(makeRawProvider(config, extras), sanitizeProviderConfig(config), extras?.llama);
}

/** Existing secondary judge setting; same transport contract and canonical
 * reasoning, with no forced text-tool mode or silent thinking override. */
export function makeReconstructionJudge(config: ClaspConfig, main: Provider): Provider {
  const selected = resolvePeelJudgeProviderConfig(config);
  if (!selected) return main;
  return makeProvider({ ...selected, toolMode: "auto", thinking: config.reasoning?.level !== "off", temperature: config.peelJudgeProvider?.temperature }, { llama: config.llama });
}

function makeRawProvider(
  config: ProviderConfig,
  extras?: { llama?: unknown },
): Provider {
  const clean = sanitizeProviderConfig(config);
  switch (clean.provider) {
    case "anthropic":
      return new AnthropicProvider(clean);
    case "openai":
      if (usesRuntimeConnection(clean)) {
        const key = desktopRuntime()?.session || process.env.CLASP_RUNTIME_SESSION;
        if (!key || !activeRuntimeProfile() ||
            clean.model !== activeRuntimeProfile() || clean.baseUrl !== RUNTIME_ENDPOINT) {
          throw new Error("The runtime model and endpoint must match the active CLASP Runtime session.");
        }
        return new OpenAIProvider({ ...clean, apiKey: key },
          "clasp-runtime", undefined, true, desktopRuntime()?.laptop, desktopRuntime()?.tuning, desktopRuntime()?.customVision);
      }
      return new OpenAIProvider(clean);
    case "gemini":
      return new GeminiProvider(clean);
    case "deepseek":
      return new DeepSeekProvider(clean);
    case "llamacpp": {
      const llamaCfg = normalizeLlamaConfig(extras?.llama);
      const baseUrl =
        (clean.baseUrl && clean.baseUrl.trim()) || llamaBaseUrl(llamaCfg);
      // llama.contextSize is source of truth — keeps compaction under server -c.
      const contextWindow = llamaCfg.contextSize;
      const applySamp = llamaCfg.applyModelSampling !== false;
      const applyTool = llamaCfg.applyModelToolMode !== false;
      const useDefaults = applySamp
        ? false
        : (clean.useServerDefaults ?? true);
      const modelPath = clean.model || llamaCfg.modelPath || "";
      const run = resolveRunParams(modelPath, {
        thinking: llamaCfg.thinking,
        // The CLASP provider drives the tool-using agent loop — coding tier.
        agentic: true,
      });
      const kwargs = run.chatBody.chat_template_kwargs as
        | Record<string, unknown>
        | undefined;
      if (kwargs && llamaCfg.preserveThinking === false) {
        /**
         * PREVIOUS THINKING MUST NOT BE REPLAYED BY DEFAULT.
         *
         * Qwen's own guidance is not to feed earlier thinking back into the history;
         * llama.cpp's server preserves it when the template supports it (its startup
         * warning says "may use more tokens"), and this family preset also asks the
         * template for `preserve_thinking`. In an agent loop that makes every turn's
         * prompt grow by all previous reasoning — a direct prefill cost on each call
         * and less room for tool results. `llama.preserveThinking:false` is the
         * request-side half of the switch; the launch args carry
         * `--no-reasoning-preserve` as the server-side half.
         */
        kwargs.preserve_thinking = false;
      }
      const familyTool = run.preset.recommendedToolMode;
      // Vision usable only when mmproj resolves and not disabled — never trust a stale checkbox alone.
      const visionCap = assessLlamaVisionCapability({
        modelPath: llamaCfg.modelPath || modelPath,
        mmprojPath: llamaCfg.mmprojPath,
        modelsDir: llamaModelsDir(llamaCfg),
        visionMmproj: llamaCfg.visionMmproj,
      });
      return new OpenAIProvider({
        provider: "openai",
        model: clean.model,
        apiKey: clean.apiKey || "llamacpp",
        baseUrl,
        contextWindow,
        vision: visionCap.usable,
        toolMode: applyTool
          ? (clean.toolMode ?? familyTool)
          : (clean.toolMode ?? "text"),
        useServerDefaults: useDefaults,
        temperature: applySamp
          ? (llamaCfg.temperature ?? run.sampling.temperature)
          : clean.temperature,
        topP: applySamp ? (llamaCfg.topP ?? run.sampling.top_p) : clean.topP,
        topK: applySamp ? (llamaCfg.topK ?? run.sampling.top_k) : clean.topK,
        minP: applySamp ? (llamaCfg.minP ?? run.sampling.min_p) : clean.minP,
        presencePenalty: applySamp
          ? (llamaCfg.presencePenalty ?? run.sampling.presence_penalty)
          : clean.presencePenalty,
        repeatPenalty: applySamp
          ? (llamaCfg.repeatPenalty ?? run.sampling.repeat_penalty)
          : clean.repeatPenalty,
        chatTemplateKwargs: kwargs,
        thinking: llamaCfg.thinking,
      }, "llamacpp", applySamp ? { preset: run.preset, agentic: true } : undefined);
    }
    case "ninfer": {
      // Local NInfer boost server: OpenAI-compatible transport, no cloud key,
      // model metadata and the 200K context come from SETUP.
      return new OpenAIProvider({
        provider: "openai",
        model: clean.model || "qwen4-35b-a3b",
        apiKey: clean.apiKey || "ninfer",
        baseUrl: clean.baseUrl || "http://127.0.0.1:8090/v1",
        contextWindow: Math.max(8192, Number(clean.contextWindow) || 204800),
        vision: clean.vision !== false,
        toolMode: clean.toolMode ?? "auto",
        useServerDefaults: clean.useServerDefaults ?? false,
        // Match the Qwen4 llama.cpp profile used for this same model:
        // temp 1.0, top_p .95, top_k 20, min_p 0, no presence/repeat penalty.
        temperature: clean.temperature ?? 1.0,
        topP: clean.topP ?? 0.95,
        topK: clean.topK ?? 20,
        minP: clean.minP ?? 0,
        presencePenalty: clean.presencePenalty ?? 0,
        repeatPenalty: clean.repeatPenalty ?? 1,
        thinking: clean.thinking !== false,
      }, "ninfer", undefined, true);
    }
    case "mock":
      if (mockAllowed()) return new MockProvider();
      throw new Error(
        "No AI provider configured. Choose anthropic, openai, gemini, deepseek, or llamacpp in SETUP.",
      );
    default:
      throw new Error(
        `Unknown provider "${String((config as ProviderConfig).provider)}". ` +
          `Choose anthropic, openai, gemini, deepseek, or llamacpp in SETUP.`,
      );
  }
}

/** Compaction trigger window. Real model context remains on capabilities();
 * this only caps how much history the compact path tries to keep active. */
const COMPACT_ACTIVE_CONTEXT = 48_000;

export function compactContextWindow(
  config: ProviderConfig,
  extras?: { llama?: unknown },
): number {
  if (config.provider === "llamacpp") {
    const llamaCfg = normalizeLlamaConfig(extras?.llama);
    return Math.min(COMPACT_ACTIVE_CONTEXT, llamaCompactWindow(llamaCfg.contextSize));
  }
  if (config.provider === "ninfer") {
    return Math.min(COMPACT_ACTIVE_CONTEXT, config.contextWindow ?? 204800);
  }
  const providerDefault = config.provider === "deepseek"
    ? 1_000_000
    : config.provider === "gemini"
      ? 1_048_576
      : config.provider === "anthropic"
        ? 200_000
        : 128_000;
  return Math.min(COMPACT_ACTIVE_CONTEXT, config.contextWindow ?? providerDefault);
}

export function isRealProviderName(name: string): boolean {
  return REAL_PROVIDERS.has(name);
}

export {
  AnthropicProvider,
  GeminiProvider,
  DeepSeekProvider,
  MockProvider,
  OpenAIProvider,
};
export * from "./types";

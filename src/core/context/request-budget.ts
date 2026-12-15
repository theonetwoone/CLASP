import type { Provider, ToolSpec, ToolResultContent, ChatMessage } from "../providers/types";
import { estimateTokens } from "../providers/types";
import { runtimeProfileFor } from "../agent/runtime-profile";

/** Used only when nothing at all declares a window. Conservative on purpose. */
export const DEFAULT_CONTEXT_WINDOW = 32_768;

/**
 * THE window this run is served against — resolved once, in one place.
 *
 * `providers/index.ts` already folds a provider's own declaration into
 * `capabilities().contextWindow`, and for a local server that declaration is the source
 * of truth (`llama.contextSize` — compaction must stay under `llama-server -c`). Before
 * this helper existed, `compiler.ts` planned the two-half split against
 * `config.provider.contextWindow` instead: a DIFFERENT number, floored at 8,192. So the
 * plan could be budgeted for a 1M API window while the request was actually served
 * against an 8k local one, and vice versa.
 *
 * Precedence: what the provider declares → what the config declares → the fallback.
 */
export function resolveProviderWindow(input: {
  /** `provider.capabilities().contextWindow`. */
  declared?: number;
  /** `config.provider.contextWindow`. */
  configured?: number;
  fallback?: number;
}): number {
  const positive = (value: unknown): number | undefined => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  return positive(input.declared) ?? positive(input.configured) ?? positive(input.fallback) ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * The safety margin reserved below the window.
 *
 * `max(4_096, 5%)` was a constant sized for a ≥32k API model, and at an 8,192-token
 * window the floor alone was HALF the window — the request budget then had nothing left
 * for the prompt it was about to send. The floor is now bounded by the window it protects
 * (`min(4_096, window/8)`) while the proportional term keeps growing with big windows.
 *
 * 32k and above are therefore byte-for-byte unchanged; only sub-32k windows get their
 * margin back.
 */
export function safetyMarginTokensFor(modelContextTokens: number): number {
  const window = Math.max(0, Math.floor(modelContextTokens));
  const boundedFloor = Math.min(4_096, Math.floor(window / 8));
  return Math.max(boundedFloor, Math.ceil(window * 0.05));
}

/** Shared conservative estimate. Media bytes are not text tokens. Model-native
 * image tokenization may differ; the safety margin and receipt disclose that. */
export function estimateMessageEnvelopeTokens(messages: ChatMessage[], estimator = estimateTokens, _providerName = ""): number {
  const measured = (value: unknown): number => {
    let mediaTokens = 0;
    const serialized = JSON.stringify(value, (_key, item) => {
      if (item && typeof item === "object" && typeof item.data === "string" &&
          /^image\//.test(String(item.mime || item.mimeType || item.media_type || ""))) {
        mediaTokens += 2_048;
        return { ...item, data: "[image bytes counted separately]" };
      }
      return item;
    });
    return estimator(serialized || "") + mediaTokens;
  };
  return messages.reduce((sum, message) => {
    const { parts, attachments, ...legacy } = message;
    const legacyTokens = measured({ ...legacy, attachments });
    const nativeTokens = parts?.length ? measured({ role: message.role, parts,
      toolCallId: message.toolCallId, name: message.name, providerMeta: message.providerMeta }) : 0;
    return sum + Math.max(legacyTokens, nativeTokens);
  }, 0);
}

export interface ContextBudget {
  modelContextTokens: number;
  providerMaxOutputTokens: number;
  outputReserveTokens: number;
  toolSchemaTokens: number;
  safetyMarginTokens: number;
  messageLimitTokens: number;
  currentMessageTokens: number;
  availableResultTokens: number;
  compactionThresholdTokens: number;
}

/** Local preflight failure, never a provider/transport error. The retry target
 * accounts for sections added after ordinary history compaction. */
export class RequestContextOverflowError extends Error {
  readonly historyTargetTokens: number;
  constructor(readonly budget: ContextBudget, readonly finalInputTokens: number, rawHistoryTokens: number) {
    super(`Final request exceeds model context (${finalInputTokens} input + ${budget.toolSchemaTokens} tool schema + ${budget.outputReserveTokens} output + ${budget.safetyMarginTokens} margin / ${budget.modelContextTokens}). No provider call was made.`);
    this.name = "RequestContextOverflowError";
    const runtimeOverhead = Math.max(0, finalInputTokens - rawHistoryTokens);
    this.historyTargetTokens = Math.max(0, budget.messageLimitTokens - runtimeOverhead - Math.ceil(budget.modelContextTokens * 0.05));
  }
}

export interface PayloadBudget {
  /** Maximum result text that can safely enter the next model request. */
  maxInlineChars: number;
  /** Byte allowance for one coherent file read. */
  maxReadBytes: number;
  /** Shared byte allowance for a multi-file evidence batch. */
  maxBatchBytes: number;
  maxOutputTokens: number;
}

export interface ToolResultEnvelope {
  content?: ToolResultContent;
  mode: "complete" | "sectioned" | "reference";
  evidenceRef?: string;
  contentHash?: string;
  fullChars: number;
  inlineChars: number;
  omittedSections?: string[];
  continuation?: string;
}

export interface ResolveContextBudgetInput {
  provider: Provider;
  outputLimitRecovery?: boolean;
  tools?: ToolSpec[];
  currentMessageTokens?: number;
  requestedOutputTokens?: number;
  buildLike?: boolean;
  artifactTokens?: number;
}

/**
 * Allocate against the actual provider/model window. Tool schemas, output, and
 * transport variance are reserved before history/evidence gets a byte.
 */
export function resolveContextBudget(input: ResolveContextBudgetInput): ContextBudget {
  const capabilities = input.provider.capabilities();
  const finitePositive = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  const modelContextTokens = resolveProviderWindow({
    declared: capabilities.contextWindow,
    fallback: 128_000,
  });
  const providerMaxOutputTokens = Math.max(
    0,
    Math.min(modelContextTokens, finitePositive(capabilities.maxOutputTokens, Math.floor(modelContextTokens * 0.25))),
  );
  const toolSchemaTokens = input.tools?.length
    ? input.provider.estimateTokens(JSON.stringify(input.tools))
    : 0;
  const desiredOutput = input.requestedOutputTokens ?? (input.buildLike
    ? Math.max(16_384, Math.ceil((input.artifactTokens || 0) * 1.25))
    : 8_192);
  /**
   * LOCAL llama.cpp OUTPUT RESERVE — scaled to the window it serves.
   *
   * MEASURED (`run_example_70299a`, 2026-11-25, 65,536 window): 29,860 input +
   * 12,362 tool schema + 16,384 output + 8,006 margin overflowed the window. At
   * 65k the reserve had to be 8,192; on the pinned 131,072 window the same 16,384
   * reserve leaves ~94k for input, and it is worth having: a local model truncates
   * large write_file arguments when the per-call allowance is too small (the 174-byte
   * stylesheet in run_example_f73e04 was exactly a truncated payload). So the cap
   * is 12.5% of the window, bounded to [8,192, 16,384]:
   *   65,536  -> 8,192
   *  131,072 -> 16,384  (full per-call capacity, no truncation pressure)
   * Hosted providers are unchanged (their own reserve math below).
   */
  const runtimeProfile = runtimeProfileFor(input.provider.name);
  const isLocalLlama = runtimeProfile.context.localOutputReserve;
  const localOutputCap = Math.min(
    runtimeProfile.context.outputReserveMax,
    Math.max(runtimeProfile.context.outputReserveMin, Math.floor(modelContextTokens * runtimeProfile.context.outputReserveWindowRatio)),
  );
  const safetyMarginTokens = safetyMarginTokensFor(modelContextTokens);
  const currentMessageTokens = Math.max(0, Math.floor(input.currentMessageTokens || 0));
  // Only an actual output limit can borrow idle context on a local retry.
  // Keep the normal cap for small windows and never evict history to fund it.
  const recoveryCap = isLocalLlama && input.outputLimitRecovery && modelContextTokens >= 98_304
    ? Math.max(localOutputCap, Math.min(32_768, localOutputCap * 2,
        modelContextTokens - currentMessageTokens - toolSchemaTokens - safetyMarginTokens))
    : localOutputCap;
  const outputReserveTokens = Math.max(
    0,
    Math.min(
      providerMaxOutputTokens,
      isLocalLlama ? recoveryCap : Number.POSITIVE_INFINITY,
      Math.floor(modelContextTokens * 0.25),
      desiredOutput,
    ),
  );
  const messageLimitTokens = Math.max(
    0,
    modelContextTokens - outputReserveTokens - toolSchemaTokens - safetyMarginTokens,
  );
  const availableResultTokens = Math.max(0, messageLimitTokens - currentMessageTokens);
  return {
    modelContextTokens,
    providerMaxOutputTokens,
    outputReserveTokens,
    toolSchemaTokens,
    safetyMarginTokens,
    messageLimitTokens,
    currentMessageTokens,
    availableResultTokens,
    /**
     * The compaction trigger must sit below the ceiling the FINAL check applies.
     * The final check subtracts the runtime prompt correction from messageLimit,
     * so 90% of messageLimit can still land above that lower ceiling on a local
     * model with a large fixed prompt floor (measured 2026-11-25: 57,860 input
     * was compacted successfully yet refused). 75% for local leaves a real gap for
     * the correction and for the evidence a verification-heavy local turn adds
     * between compacts; hosted providers keep the existing 90%.
     */
    compactionThresholdTokens: Math.floor(messageLimitTokens * runtimeProfile.context.compactionThresholdRatio),
  };
}

/** Convert a request token allowance into conservative UTF-8/inline limits. */
export function payloadBudgetFromContext(
  context: ContextBudget,
  pendingResults = 1,
): PayloadBudget {
  const resultCount = Math.max(1, Math.floor(pendingResults));
  const perResultTokens = Math.max(0, Math.floor(context.availableResultTokens / resultCount));
  // Three chars per token keeps room for JSON/message framing and non-ASCII.
  const maxInlineChars = perResultTokens * 3;
  const maxReadBytes = perResultTokens * 3;
  const maxBatchBytes = Math.max(maxReadBytes, context.availableResultTokens * 3);
  return {
    maxInlineChars,
    maxReadBytes,
    maxBatchBytes,
    maxOutputTokens: context.outputReserveTokens,
  };
}

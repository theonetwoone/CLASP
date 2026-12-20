// Provider contract. Providers are pure transport + format mapping; the agent
// loop, tool parsing policy, and retries-live-where decisions stay outside.

export type ChatRole = "system" | "user" | "assistant" | "tool";

export type ChatContentPart =
  | { type: "text"; text: string; providerMeta?: unknown }
  | { type: "image"; image: ChatImageAttachment; providerMeta?: unknown }
  | { type: "audio"; mime: string; data: string; providerMeta?: unknown }
  | { type: "resource"; uri: string; mime?: string; name?: string; text?: string; providerMeta?: unknown }
  | { type: "reasoning"; text?: string; providerMeta: unknown }
  | { type: "tool_call"; call: ParsedToolCall; providerMeta?: unknown }
  | { type: "tool_result"; toolCallId: string; name?: string; content: string; providerMeta?: unknown }
  | { type: "citation"; value: unknown; providerMeta?: unknown }
  | { type: "opaque"; value: unknown };

export interface ToolResultContent {
  parts: ChatContentPart[];
  structuredContent?: unknown;
  evidenceRefs: string[];
  interpretation: "observation" | "action-result" | "proposal";
}

export type CapabilityKnowledge = "declared" | "verified" | "unknown";
export interface RuntimeCapabilityFact<T> {
  value?: T;
  knowledge: CapabilityKnowledge;
  source: "runtime" | "model-descriptor" | "user" | "fallback";
  observedAt?: string;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Invalid native payload: retain for recovery, but NEVER dispatch it. */
  argumentError?: { message: string; raw: string };
  /** Opaque provider round-trip fields (e.g. Gemini thoughtSignature). Loop ignores. */
  meta?: Record<string, unknown>;
}

/** Image bytes on a user message for vision-capable providers. */
export interface ChatImageAttachment {
  mime: string; // image/png | image/jpeg | image/webp | image/gif
  /** Raw base64, no data: prefix. */
  data: string;
  name?: string;
}

export interface ChatMessage {
  evidenceRefs?: string[];
  role: ChatRole;
  content: string;
  /** Ordered provider-neutral parts. `content` remains as a legacy text view. */
  parts?: ChatContentPart[];
  /** Present on assistant messages that requested tool calls. */
  toolCalls?: ParsedToolCall[];
  /** Present on tool messages: the call this message answers. */
  toolCallId?: string;
  /** Tool name on tool messages (some APIs want it). */
  name?: string;
  /** User-message image parts (vision). Ignored by non-vision providers. */
  attachments?: ChatImageAttachment[];
  /** Host-captured visual evidence. Release pixels after a successful observation;
   * original captures remain reachable at these paths. User attachments lack this marker. */
  visionEvidencePaths?: string[];
  /**
   * Chain-of-thought / reasoning for this assistant turn (Qwen/llama
   * reasoning_content, stripped think tags, Claude thinking text for UI).
   * Echoed back on multi-turn tool loops when the family requires it.
   */
  reasoningText?: string;
  /** Opaque provider payload (e.g. Claude thinking / redacted_thinking blocks). */
  reasoningMeta?: unknown;
  /**
   * True when CLASP itself authored this assistant turn rather than a model:
   * the host executes some actions on the model's behalf (open_preview,
   * delegate_tasks) and must still record the assistant tool_calls turn so the
   * transcript stays protocol-valid. Such a turn has no model reasoning — a
   * distinction adapters need, because DeepSeek refuses a request that carries
   * tools while an assistant turn carrying tool_calls has no reasoning_content.
   */
  hostAction?: boolean;
  /** Unknown provider fields survive persistence, compaction, retry, and replay. */
  providerMeta?: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON schema for the arguments object. */
  parameters: Record<string, unknown>;
}

export interface ChatUsage {
  prompt: number;
  completion: number;
  /** Provider-reported prompt tokens served from a cache, when available. */
  cacheHit?: number;
  /** Provider-reported prompt tokens that missed its cache, when available. */
  cacheMiss?: number;
  /** Provider-reported reasoning-token subset, when available. */
  reasoning?: number;
}

export interface TextToolParseInfo {
  /** Text looked like it tried to call a tool but nothing parsed. */
  attempted: boolean;
  parseFailures: number;
  /** True when calls were recovered from reasoning_content / think tags. */
  salvagedFromReasoning?: boolean;
}

export interface ChatResult {
  /** Provenance of actionable calls, before any text recovery. */
  toolTransport?: "native" | "text" | "reasoning";
  requestReceipt?: ProviderRequestReceipt;
  /** Assistant prose with any parsed tool-call spans removed. */
  text: string;
  toolCalls: ParsedToolCall[];
  usage: ChatUsage;
  /**
   * What the adapter ACTUALLY placed in this request body to constrain the reply
   * (strict tool schemas, a JSON envelope), or why it placed nothing. Present only
   * when a constraint was requested or sent, so a caller can never claim
   * structured output the provider never received. See `structured.ts`.
   */
  structured?: import("./structured").StructuredConstraintReport;
  /** Set when the provider parsed tool calls out of text (text mode). */
  textToolParse?: TextToolParseInfo;
  /** Thinking / CoT separated from final content (when the server provides it). */
  reasoningText?: string;
  /** Opaque provider payload (Claude thinking blocks, etc.). */
  reasoningMeta?: unknown;
  raw?: unknown;
  parts?: ChatContentPart[];
  providerMeta?: unknown;
}

export type StreamEvent =
  | { type: "token"; text: string }
  /** Live thinking/reasoning delta (before the final result exists). */
  | { type: "reasoning"; text: string }
  /** Incomplete native arguments are progress only, never dispatchable actions. */
  | { type: "tool_progress"; id: string; name: string; argumentCharacters: number }
  /** SSE comment / provider ping. Connection is live; no completion tokens yet. */
  | { type: "keepalive"; text?: string }
  | { type: "result"; result: ChatResult };

export interface ChatOpts {
  /** Local live display only. Never serialize into an inference request. */
  claspedProgress?: import("./clasped-progress").ClaspedProgress;
  onRequestReceipt?: (receipt: ProviderRequestReceipt) => void;
  /** Local adapter only. Receives digests of the final request per attempt, never the request itself. */
  onNativePrefix?: (snapshot: import("../context/native-prefix").NativePrefixSnapshot | undefined) => void;
  /** One local non-streaming recovery attempt. Do not retry its HTTP request again. */
  localStreamRecovery?: boolean;
  /** One local agent retry after a confirmed output limit. Recheck the live envelope. */
  outputLimitRecovery?: boolean;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  /**
   * Hard HTTP timeout for this call (ms). Defaults to provider HTTP helper (~120s).
   * Distill / long generations should pass a larger value.
   */
  timeoutMs?: number;
  /** Canonical run control. Adapters resolve this to their native schema. */
  reasoning?: import("../kernel/contracts").ReasoningConfig;
  /**
   * Ask this call to constrain its reply to a JSON envelope for one of the
   * harness's own small sub-tasks. The adapter decides whether the provider/model/
   * endpoint can honour it and reports the outcome on `ChatResult.structured`; a
   * provider that cannot support it is never sent the field. Use
   * `structured.ts#chatJsonTask` rather than setting this directly.
   */
  structured?: import("./structured").StructuredRequest;
  /** Adapter-internal. Callers outside src/core/providers must set `reasoning` instead. */
  thinking?: boolean;
  /** Adapter-internal. Callers outside src/core/providers must set `reasoning` instead. */
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
}

export interface ProviderModelCapabilities {
  runtimeFingerprint?: string;
  runtimeIdentity?: string;
  buildIdentity?: string;
  facts?: {
    contextWindow: RuntimeCapabilityFact<number>;
    maxOutputTokens: RuntimeCapabilityFact<number>;
    vision: RuntimeCapabilityFact<boolean>;
    nativeTools: RuntimeCapabilityFact<boolean>;
  };
  streaming: boolean;
  nativeTools: boolean;
  vision: boolean;
  /** Optional, smaller receiver-specific image ceilings. */
  maxImagePixels?: number;
  maxImageEdge?: number;
  /** Real provider/model request window, including generated output. */
  contextWindow?: number;
  /** Largest supported generated output for one request. */
  maxOutputTokens?: number;
  reasoning?: "native" | "guidance-only" | "none";
  /** False when sampling fields must be omitted while native thinking is on. */
  samplingWhileThinking?: boolean;
}

/** Backward-compatible name used by existing adapters and test doubles. */
export type ProviderCapabilities = ProviderModelCapabilities;

export interface Provider {
  lastRequestReceipt?(): ProviderRequestReceipt | undefined;
  readonly name: string;
  chat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts): Promise<ChatResult>;
  streamChat?(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOpts,
  ): AsyncIterable<StreamEvent>;
  capabilities(): ProviderCapabilities;
  estimateTokens(text: string): number;
  /** Optional provider-native model discovery for the settings quick picker. */
  listModels?(signal?: AbortSignal): Promise<string[]>;
  /** Preview the exact adapter-native reasoning schema before execution. */
  resolveReasoning?(config: import("../kernel/contracts").ReasoningConfig): import("./reasoning").NativeReasoningResolution;
}

export interface ProviderRequestReceipt {
  schemaVersion: 1;
  id: string;
  runtimeFingerprint: string;
  provider: string;
  adapterSchemaVersion: number;
  estimatedInputTokens: number;
  outputReserveTokens: number;
  toolSchemaTokens: number;
  contextWindow: number;
  safetyMarginTokens: number;
  toolNames: string[];
  status: "prepared" | "checkpoint";
  assumptions: string[];
}

/** Rough token estimate (~4 chars/token) when the provider omits usage. Not billing-accurate. */
export function estimateTokens(text: string): number {
  return Math.ceil((text || "").length / 4);
}

// Native DeepSeek Chat Completions adapter. DeepSeek intentionally has its
// own transport boundary: its thinking/tool replay and sampling rules differ
// from generic OpenAI-compatible servers even though the wire shape is close.

import { ProviderConfig, isLocalLoopbackBaseUrl } from "../config";
import { chatCompletionContent, openAIContent } from "./content";
import { normalizeReasoningConfig, type ReasoningConfig } from "../kernel/contracts";
import { getJson, HttpError, postJson, postSse, withRetry } from "./http";
import {
  collectToolDelta, foreignChatMetadata, guardToolBatch, parseNativeToolArguments, rejectsNativeToolTransport,
  renderToolsPrompt, resolveToolCallsFromResponse,
} from "./toolparse";
import { resolveNativeReasoning } from "./reasoning";
import {
  buildConstraintReport,
  decideJsonEnvelope,
  decideStrictTools,
  isOfficialEndpoint,
  openAiResponseFormat,
  resolveStructuredOutput,
  type StructuredConstraintReport,
} from "./structured";
import {
  ChatContentPart,
  ChatMessage,
  ChatOpts,
  ChatResult,
  ChatUsage,
  estimateTokens,
  ParsedToolCall,
  Provider,
  ProviderCapabilities,
  StreamEvent,
  ToolSpec,
} from "./types";

interface DeepSeekMessage {
  role: string;
  content: string | null | Array<Record<string, unknown>>;
  reasoning_content?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
  name?: string;
  [key: string]: unknown;
}

const DEEPSEEK_DEFAULT_MODELS = [
  "deepseek-flash",
  "deepseek-v4-pro",
  "deepseek-v4-flash",
  "deepseek-v4-flash-vision-exp",
];

/** V4.1 Flash is natively multimodal. Retired vision-exp / v4-flash names route to it. */
function isVisionModel(model: string): boolean {
  const id = String(model || "");
  return /deepseek-flash|deepseek-v4-flash|vision/i.test(id);
}

/**
 * Placeholders for assistant turns that have no model reasoning to replay. They
 * are labelled as host-authored so the transcript never claims the model reasoned
 * about something it never saw, and so a reader can tell a host action from a
 * lost reasoning block. DeepSeek rejects the request outright when the field is
 * simply absent (thinking mode + tools), so "absent" is not an option.
 */
export const HOST_ACTION_REASONING =
  "host: CLASP executed this action on the model's behalf, so no model reasoning preceded this turn; the paired tool result is the evidence for it.";

export const REASONING_NOT_RETAINED =
  "host: no model reasoning was retained for this turn (compacted or resumed transcript); the turn's content and its tool result are the evidence.";

function messageReasoning(message: ChatMessage): string {
  if (foreignChatMetadata(message)) return "";
  const saved = message.reasoningMeta as {reasoning_content?: unknown} | undefined;
  if (typeof saved?.reasoning_content === "string" && saved.reasoning_content) return saved.reasoning_content;
  if (message.reasoningText) return message.reasoningText;
  const meta = message.providerMeta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const value = (meta as Record<string, unknown>).reasoning_content;
    if (typeof value === "string") return value;
  }
  return "";
}

export function parseDeepSeekToolCall(id: string, name: string, raw: unknown, toolCall?: Record<string, unknown>): ParsedToolCall {
  return parseNativeToolArguments({provider:"DeepSeek", id,name,raw,meta:{provider:"deepseek",...(toolCall ? {toolCall} : {})}});
}

function parseNativeCalls(raw: unknown): ParsedToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ParsedToolCall[] = [];
  raw.forEach((entry, index) => {
    const tc = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const fn = tc.function && typeof tc.function === "object"
      ? tc.function as Record<string, unknown>
      : {};
    const name = String(fn.name || "");
    calls.push(parseDeepSeekToolCall(String(tc.id || `call_${index}`), name, fn.arguments, tc));
  });
  return calls;
}

function withCallDiagnostics(call: ParsedToolCall, finishReason: unknown, maxTokens: unknown): ParsedToolCall {
  const reason = typeof finishReason === "string" && finishReason ? finishReason : "unreported";
  const diagnostics = { finishReason: reason, requestedMaxTokens: maxTokens ?? "provider-default",
    ...(call.argumentError ? { receivedArgumentChars: call.argumentError.raw.length, receivedArgumentBytes: Buffer.byteLength(call.argumentError.raw, "utf8") } : {}) };
  const stop = reason === "length" ? "Provider reported output limit reached."
    : reason === "unreported" ? "Provider did not report a terminal reason; incomplete transport or malformed generation cannot be distinguished."
    : "Provider reported a terminal response; invalid argument JSON is not a filesystem size rejection.";
  return { ...call, meta: { ...call.meta, diagnostics }, ...(call.argumentError ? { argumentError: {
    ...call.argumentError, message: `${call.argumentError.message}. ${stop} Diagnostics: ${JSON.stringify(diagnostics)}`,
  } } : {}) };
}

function parseUsage(raw: unknown): ChatUsage {
  const usage = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const completionDetails = usage.completion_tokens_details &&
    typeof usage.completion_tokens_details === "object"
    ? usage.completion_tokens_details as Record<string, unknown>
    : {};
  return {
    prompt: Number(usage.prompt_tokens) || 0,
    completion: Number(usage.completion_tokens) || 0,
    cacheHit: Number(usage.prompt_cache_hit_tokens) || 0,
    cacheMiss: Number(usage.prompt_cache_miss_tokens) || 0,
    reasoning: Number(completionDetails.reasoning_tokens) || 0,
  };
}

function resultParts(
  text: string,
  reasoningText: string,
  toolCalls: ParsedToolCall[],
  providerMeta: unknown,
): ChatContentPart[] {
  return [
    ...(reasoningText
      ? [{ type: "reasoning" as const, text: reasoningText, providerMeta: { reasoning_content: reasoningText } }]
      : []),
    ...(text ? [{ type: "text" as const, text, providerMeta }] : []),
    ...toolCalls.map((call) => ({ type: "tool_call" as const, call, providerMeta: call.meta })),
  ];
}

export class DeepSeekProvider implements Provider {
  readonly name = "deepseek";
  private textModeForced = false;

  constructor(private readonly config: ProviderConfig) {}

  private get baseUrl(): string {
    return (this.config.baseUrl || "https://api.deepseek.com").replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    if (!this.config.apiKey) {
      // Custom compatible gateways can intentionally be unauthenticated.
      if (isLocalLoopbackBaseUrl(this.baseUrl) || new URL(this.baseUrl).hostname !== "api.deepseek.com") return {};
      throw new Error("DeepSeek requires a usable API key. Enter it in SETUP and Save. A stored encrypted key that cannot be read must be entered again; no provider request was sent.");
    }
    return { Authorization: `Bearer ${this.config.apiKey}` };
  }

  capabilities(): ProviderCapabilities {
    return {
      streaming: true,
      nativeTools: this.useNativeTools(),
      vision: isVisionModel(this.config.model) && this.config.vision !== false,
      contextWindow: this.config.contextWindow ?? 1_000_000,
      maxOutputTokens: 384_000,
      reasoning: "native",
      samplingWhileThinking: false,
    };
  }

  estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  resolveReasoning(config: ReasoningConfig) {
    return resolveNativeReasoning({
      provider: this.name,
      model: this.config.model,
      config,
    });
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const load = async () => {
      const raw = await getJson(`${this.baseUrl}/models`, this.headers(), signal);
      const body = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const rows = Array.isArray(body.data) ? body.data : [];
      const discovered = rows
        .map((entry) => entry && typeof entry === "object"
          ? String((entry as Record<string, unknown>).id || "").trim()
          : "")
        .filter(Boolean);
      return [...new Set([...DEEPSEEK_DEFAULT_MODELS, ...discovered])].sort();
    };
    return withRetry(load, {
      shouldRetry: (err) => err instanceof HttpError ? err.retryable : false,
    });
  }

  private useNativeTools(): boolean {
    const mode = this.config.toolMode || "auto";
    if (mode === "native") return true;
    if (mode === "text") return false;
    return !this.textModeForced;
  }

  private toApiMessages(
    messages: ChatMessage[],
    tools: ToolSpec[],
    nativeTools: boolean,
    replayReasoning: boolean,
  ): DeepSeekMessage[] {
    let source = messages;
    if (!nativeTools && tools.length) {
      const toolPrompt = renderToolsPrompt(tools);
      const systemIndex = source.findIndex((message) => message.role === "system");
      if (systemIndex >= 0) {
        source = source.slice();
        source[systemIndex] = {
          ...source[systemIndex],
          content: `${source[systemIndex].content}\n\n${toolPrompt}`,
        };
      } else {
        source = [{ role: "system", content: toolPrompt }, ...source];
      }
    }

    return chatCompletionContent(source, this.capabilities().vision).map((message) => {
      const opaque = message.providerMeta && typeof message.providerMeta === "object" &&
        !Array.isArray(message.providerMeta)
        ? message.providerMeta as Record<string, unknown>
        : {};
      const content: DeepSeekMessage["content"] = openAIContent(message, this.capabilities().vision);

      // Response diagnostics and opaque fields from other services are not
      // Chat Completions message fields. Reasoning is replayed explicitly.
      const out: DeepSeekMessage = {
        ...(isOfficialEndpoint(this.name, this.config.baseUrl) || foreignChatMetadata(message) ? {} : opaque), role: message.role, content,
      };
      delete out.tool_calls;
      delete out.finish_reason;
      delete out.incompleteToolCalls;
      delete out.requested_max_tokens;
      // DeepSeek requires complete reasoning_content replay on every subsequent
      // request that carries tools, including assistant turns without calls.
      const reasoning = messageReasoning(message);
      if (nativeTools && message.role === "assistant" && reasoning) {
        out.reasoning_content = reasoning;
      } else if (nativeTools && replayReasoning && message.role === "assistant") {
        // The request carries tools and thinking is on, so DeepSeek's contract is
        // "the reasoning_content of ALL previous turns must be passed back" —
        // a turn that carries tool_calls without it is answered with
        //   HTTP 400 "The `reasoning_content` in the thinking mode must be passed
        //             back to the API."
        // Two turn kinds reach here with nothing to pass back, and neither may be
        // left absent: a turn CLASP's host executed on the model's behalf
        // (open_preview, delegate_tasks), and a turn whose reasoning was never
        // retained (compacted or resumed transcript). Both are stated as what they
        // are rather than invented as model reasoning.
        out.reasoning_content = message.hostAction
          ? HOST_ACTION_REASONING
          : REASONING_NOT_RETAINED;
      } else if (!nativeTools) {
        delete out.reasoning_content;
      }
      if (message.role === "assistant" && message.toolCalls?.length) {
        out.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.argumentError?.raw ?? JSON.stringify(call.arguments) },
        }));
      }
      if (message.role === "tool") {
        out.tool_call_id = message.toolCallId;
        if (message.name) out.name = message.name;
      }
      return out;
    });
  }

  private buildBody(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts: ChatOpts | undefined,
    stream: boolean,
    forceReasoningReplay = false,
  ): { body: Record<string, unknown>; native: boolean; structured?: StructuredConstraintReport } {
    const native = this.useNativeTools() && tools.length > 0;
    const canonical = opts?.reasoning || normalizeReasoningConfig(undefined, {
      thinking: opts?.thinking !== undefined ? opts.thinking : this.config.thinking,
      reasoningEffort: opts?.reasoningEffort || this.config.reasoningEffort,
    });
    const reasoning = this.resolveReasoning(canonical);
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: this.toApiMessages(
        messages,
        tools,
        native,
        (native && reasoning.enabled) || forceReasoningReplay,
      ),
      stream,
      ...reasoning.native,
    };
    if (opts?.maxTokens != null || !this.config.useServerDefaults) {
      body.max_tokens = opts?.maxTokens ?? 8192;
    }
    if (stream) body.stream_options = { include_usage: true };
    if (!reasoning.enabled) {
      body.temperature = opts?.temperature ?? this.config.temperature ?? 1.0;
      if (this.config.topP != null) body.top_p = this.config.topP;
    }
    // Capability-gated constraint: the table gives this adapter JSON Output only
    // (`response_format: json_object`) for the models that document it, and no
    // tool-schema strictness at all. Unknown models and gateway endpoints get
    // today's bytes.
    const structuredResolution = resolveStructuredOutput({
      provider: this.name,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
    });
    const toolStrict = decideStrictTools(tools, structuredResolution);
    const envelope = decideJsonEnvelope({
      wire: "openai",
      resolution: structuredResolution,
      request: opts?.structured,
    });
    if (native) {
      body.tools = tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      body.tool_choice = "auto";
    }
    const responseFormat = openAiResponseFormat(envelope, opts?.structured);
    if (responseFormat) body.response_format = responseFormat;
    const report = buildConstraintReport({
      provider: this.name,
      model: this.config.model,
      task: opts?.structured?.name || "",
      strictTools: [],
      toolReason: toolStrict.reason,
      envelope,
      toolsSent: native,
    });
    return { body, native, ...(report ? { structured: report } : {}) };
  }

  /** Attach the report only when one exists; otherwise the result shape is unchanged. */
  private static withStructured(
    result: ChatResult,
    structured: StructuredConstraintReport | undefined,
  ): ChatResult {
    return structured ? { ...result, structured } : result;
  }

  private fromApiResponse(
    data: Record<string, unknown>,
    tools: ToolSpec[],
    native: boolean,
    maxTokens?: unknown,
  ): ChatResult {
    const choice = Array.isArray(data.choices)
      ? (data.choices[0] || {}) as Record<string, unknown>
      : {};
    if (data.error || choice.error || ["error","content_filter"].includes(String(choice.finish_reason))) {
      throw new Error("DeepSeek reported a failed or filtered response. No calls were dispatched.");
    }
    if (choice.finish_reason === "insufficient_system_resource") {
      throw new Error("DeepSeek could not complete the request because provider capacity was insufficient. Retry later.");
    }
    const message = choice.message && typeof choice.message === "object"
      ? choice.message as Record<string, unknown>
      : {};
    const content = typeof message.content === "string" ? message.content : "";
    const reasoning = typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : "";
    const nativeCalls = guardToolBatch(parseNativeCalls(message.tool_calls),choice.finish_reason)
      .map(call => withCallDiagnostics(call, choice.finish_reason, maxTokens));
    const resolved = resolveToolCallsFromResponse({
      allowReasoningCalls: false,
      content,
      reasoningText: reasoning,
      nativeCalls,
      toolNames: native && (nativeCalls.length || isOfficialEndpoint(this.name,this.config.baseUrl)) ? [] : tools.map((tool) => tool.name),
    });
    const toolCalls = nativeCalls.length ? nativeCalls : guardToolBatch(resolved.toolCalls, choice.finish_reason);
    return {
      text: resolved.text,
      toolCalls,
      toolTransport: toolCalls.length ? (nativeCalls.length ? "native" : "text") : undefined,
      reasoningText: resolved.reasoningText || undefined,
      reasoningMeta: reasoning ? { reasoning_content: reasoning } : undefined,
      usage: parseUsage(data.usage),
      textToolParse: nativeCalls.length ? undefined : resolved.textToolParse,
      parts: resultParts(
        resolved.text,
        resolved.reasoningText,
        toolCalls,
        message,
      ),
      providerMeta: { ...message, finish_reason: choice.finish_reason || null,
        ...(toolCalls.length && ["length","max_tokens","max_output_tokens","incomplete"].includes(String(choice.finish_reason))
          ? { incompleteToolCalls: true } : {}) },
      raw: data,
    };
  }

  private static isToolRejection(error: unknown): boolean {
    return error instanceof HttpError && rejectsNativeToolTransport(error.status,error.body);
  }

  /**
   * DeepSeek's thinking-mode replay refusal:
   *   HTTP 400 "The `reasoning_content` in the thinking mode must be passed back
   *             to the API."
   * The transcript builder already satisfies this contract by construction, so
   * reaching here means a turn arrived without reasoning that the builder could
   * not account for (a restored transcript, a provider that stopped returning
   * reasoning, a shape this build cannot reproduce locally). The request is
   * repairable — inject the labelled placeholder on every assistant turn that
   * lacks reasoning — so one bounded repair retry is issued instead of failing
   * the turn outright.
   */
  static isReasoningReplayRejection(error: unknown): boolean {
    return error instanceof HttpError && error.status === 400 &&
      /reasoning_content/i.test(error.body) && /passed back|thinking mode/i.test(error.body);
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts): Promise<ChatResult> {
    const attempt = async (): Promise<ChatResult> => {
      const request = this.buildBody(messages, tools, opts, false);
      try {
        const raw = await postJson(
          `${this.baseUrl}/chat/completions`,
          this.headers(),
          request.body,
          opts?.signal,
          opts?.timeoutMs,
        );
        return DeepSeekProvider.withStructured(
          this.fromApiResponse(raw as Record<string, unknown>, tools, request.native, request.body.max_tokens),
          request.structured,
        );
      } catch (error) {
        if (request.native && this.config.toolMode !== "native" && DeepSeekProvider.isToolRejection(error)) {
          this.textModeForced = true;
          const fallback = this.buildBody(messages, tools, opts, false);
          const raw = await postJson(
            `${this.baseUrl}/chat/completions`,
            this.headers(),
            fallback.body,
            opts?.signal,
            opts?.timeoutMs,
          );
          return DeepSeekProvider.withStructured(
            this.fromApiResponse(raw as Record<string, unknown>, tools, fallback.native, fallback.body.max_tokens),
            fallback.structured,
          );
        }
        if (request.native && !DeepSeekProvider.isToolRejection(error) &&
            DeepSeekProvider.isReasoningReplayRejection(error)) {
          const repaired = this.buildBody(messages, tools, opts, false, true);
          const raw = await postJson(
            `${this.baseUrl}/chat/completions`,
            this.headers(),
            repaired.body,
            opts?.signal,
            opts?.timeoutMs,
          );
          return DeepSeekProvider.withStructured(
            this.fromApiResponse(raw as Record<string, unknown>, tools, repaired.native, repaired.body.max_tokens),
            repaired.structured,
          );
        }
        throw error;
      }
    };
    return withRetry(attempt, {
      shouldRetry: (error) => error instanceof HttpError
        ? error.retryable
        : (error as { retryable?: boolean })?.retryable === true,
    });
  }

  async *streamChat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOpts,
  ): AsyncIterable<StreamEvent> {
    let request = this.buildBody(messages, tools, opts, true);
    let text = "";
    let reasoningText = "";
    let usage: ChatUsage = { prompt: 0, completion: 0 };
    let finishReason = "";
    const opaque: Record<string, unknown> = {};
    const pending = new Map<number, { id: string; name: string; arguments: string }>();
    let consumed = false;
    let completed = false;
    let done = false;
    /** One bounded repair retry for a reasoning-replay refusal (never a loop). */
    let reasoningRepaired = false;

    for (let attempt = 0; attempt < 4 && !completed; attempt += 1) {
      try {
        for await (const chunk of postSse(
          `${this.baseUrl}/chat/completions`,
          this.headers(),
          request.body,
          opts?.signal,
          opts?.timeoutMs,
          () => { done = true; },
        )) {
          const data = chunk && typeof chunk === "object" ? chunk as Record<string, unknown> : {};
          if (typeof data.__sseComment === "string") {
            yield { type: "keepalive", text: data.__sseComment };
            continue;
          }
          if (data.usage) usage = parseUsage(data.usage);
          const choice = Array.isArray(data.choices)
            ? (data.choices[0] || {}) as Record<string, unknown>
            : null;
          if (data.error || choice?.error || ["error","content_filter"].includes(String(choice?.finish_reason))) {
            throw new Error("DeepSeek reported a failed or filtered stream. No calls were dispatched.");
          }
          if (!choice) continue;
          if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) finishReason = choice.finish_reason.trim();
          const delta = choice.delta && typeof choice.delta === "object"
            ? choice.delta as Record<string, unknown>
            : {};
          for (const [key, value] of Object.entries(delta)) {
            if (!["content", "reasoning_content", "tool_calls"].includes(key)) opaque[key] = value;
          }
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
            consumed = true;
            reasoningText += delta.reasoning_content;
            yield { type: "reasoning", text: delta.reasoning_content };
          }
          if (typeof delta.content === "string" && delta.content) {
            consumed = true;
            text += delta.content;
            yield { type: "token", text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            consumed = true;
            for (const [pos, rawCall] of (delta.tool_calls as Array<Record<string, unknown>>).entries()) {
              const {index,slot} = collectToolDelta(pending,rawCall,pos,delta.tool_calls.length);
              const fn = rawCall.function && typeof rawCall.function === "object"
                ? rawCall.function as Record<string, unknown>
                : {};
              if (rawCall.id || fn.name || fn.arguments) {
                yield { type: "tool_progress", id: slot.id || `call_${index}`, name: slot.name, argumentCharacters: slot.arguments.length };
              }
            }
          }
        }
        completed = true;
      } catch (error) {
        if (request.native && !consumed && this.config.toolMode !== "native" && DeepSeekProvider.isToolRejection(error)) {
          this.textModeForced = true;
          yield* this.streamChat(messages, tools, opts);
          return;
        }
        if (request.native && !consumed && !reasoningRepaired &&
            DeepSeekProvider.isReasoningReplayRejection(error)) {
          reasoningRepaired = true;
          request = this.buildBody(messages, tools, opts, true, true);
          continue;
        }
        const retryable = error instanceof HttpError
          ? error.retryable
          : (error as { retryable?: boolean })?.retryable === true;
        if (consumed || !retryable || attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }

    if (finishReason === "insufficient_system_resource") {
      throw new Error("DeepSeek stopped because provider capacity was insufficient. Retry later.");
    }
    if (!done && !finishReason) {
      throw Object.assign(new Error("DeepSeek stream ended before the terminal event. No calls were dispatched."),
        { code: "CLASP_INCOMPLETE_STREAM" });
    }
    const nativeCalls = guardToolBatch([...pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, call]) => parseDeepSeekToolCall(call.id || `call_${index}`, call.name, call.arguments)), finishReason)
      .map(call => withCallDiagnostics(call, finishReason, request.body.max_tokens));
    const resolved = resolveToolCallsFromResponse({
      allowReasoningCalls: false,
      content: text,
      reasoningText,
      nativeCalls,
      toolNames: request.native && (nativeCalls.length || isOfficialEndpoint(this.name,this.config.baseUrl)) ? [] : tools.map((tool) => tool.name),
    });
    const toolCalls = nativeCalls.length ? nativeCalls : guardToolBatch(resolved.toolCalls, finishReason);
    yield {
      type: "result",
      result: DeepSeekProvider.withStructured({
        text: resolved.text,
        toolCalls,
        toolTransport: toolCalls.length ? (nativeCalls.length ? "native" : "text") : undefined,
        reasoningText: resolved.reasoningText || undefined,
        reasoningMeta: reasoningText ? { reasoning_content: reasoningText } : undefined,
        usage,
        textToolParse: nativeCalls.length ? undefined : resolved.textToolParse,
        parts: resultParts(resolved.text, resolved.reasoningText, toolCalls, opaque),
        providerMeta: { ...opaque, finish_reason: finishReason || null, requested_max_tokens: request.body.max_tokens,
          reasoning_content: reasoningText || undefined,
          ...(toolCalls.length && ["length","max_tokens","max_output_tokens","incomplete"].includes(finishReason)
            ? { incompleteToolCalls: true } : {}) },
      }, request.structured),
    };
  }
}

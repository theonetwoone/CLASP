// OpenAI-compatible provider: /v1/chat/completions via global fetch.
// Covers OpenRouter / LM Studio / llama.cpp / Ollama via baseUrl. Native
// tool calling when possible, text-mode (prompt-rendered tools + lenient
// parse) otherwise, with auto fallback on tool-related 4xx.

import { applySampling, localSamplingDefaults, type Tuning } from "../integrations/clasped-tuning";
import { ProviderConfig } from "../config";
import { captureNativePrefix, type NativePrefixSnapshot } from "../context/native-prefix";
import { chatCompletionContent, openAIContent } from "./content";
import { normalizeReasoningConfig, type ReasoningConfig } from "../kernel/contracts";
import type {
  ModelRunPreset,
  SamplingPreset,
} from "../integrations/llamacpp/model-presets";
import { HttpError, postJson, postSse, withRetry } from "./http";
import { asResponses, responsesModel, responsesResult, responsesStream } from "./openai-responses";
import {
  collectToolDelta, foreignChatMetadata, guardToolBatch, rejectsNativeToolTransport,
  parseNativeToolArguments,
  renderToolsPrompt,
  resolveToolCallsFromResponse,
  ThinkTagStreamSplitter,
} from "./toolparse";
import {
  FRONTIER_DEFAULT_TEMPERATURE,
  normalizeReasoningEffort,
  openaiReasoningEffort,
  resolveNativeReasoning,
  resolveReasoningEffort,
} from "./reasoning";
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
  estimateTokens,
  ParsedToolCall,
  Provider,
  ProviderCapabilities,
  StreamEvent,
  ToolSpec,
} from "./types";

/** HTTP 200 can still carry a generation failure inside a streaming event.
 * Never return partial arguments as an executable result after such an event. */
export class GenerationResponseError extends Error {
  constructor(message: string, readonly recoverable: boolean) {
    super(message);
    this.name = "GenerationResponseError";
  }
}

// The final choice often carries no delta or usage. Record its reason on
// both delivery paths so the host can distinguish clipped text from a stop.
function completionMetadata(meta: Record<string, unknown>, reason: unknown, calls: ParsedToolCall[]) {
  const finish = typeof reason === "string" ? reason.trim() : "";
  const withheld = calls.length > 0 && ["length", "max_tokens", "max_output_tokens", "incomplete"].includes(finish);
  return {
    ...meta,
    ...(finish ? { finish_reason: finish } : {}),
    ...(withheld ? { incompleteToolCalls: true } : {}),
  };
}

function assertGenerationResponse(data: Record<string, unknown>, choice?: Record<string, unknown>): void {
  const error = data.error ?? choice?.error;
  if (!error && choice?.finish_reason !== "error") return;
  const detail = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const code = Number(detail.status ?? detail.code ?? data.status);
  const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
  const serverError = status ? status >= 500 : /^(?:server_error|internal_error|generation_error)$/.test(String(detail.type || "")) ||
    /internal (?:server )?error|failed during generation/i.test(String(detail.message || error || ""));
  // Avoid copying arbitrary provider payloads (possibly including prompt data) into the run log.
  throw new GenerationResponseError(
    `provider reported a generation error${status ? ` (HTTP ${status})` : ""}`,
    serverError,
  );
}

interface OaiMessage {
  role: string;
  content: string | null | Array<Record<string, unknown>>;
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
  /** Qwen / llama.cpp / DeepSeek-style separated CoT. */
  reasoning_content?: string;
}

/** llama.cpp's tagged-argument parser treats a sibling oneOf as the whole
 * schema, losing the object's properties (write_file then has zero arguments).
 * Keep predicate-only alternatives as host validation: the wire still names
 * every field and requires the object's mandatory fields. Structural unions
 * remain untouched; this is not a general schema-flattening operation. */
export function llamaToolParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const predicates = (value: unknown): boolean => !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value as Record<string, unknown>).every(([key, child]) =>
      key === "required" ? Array.isArray(child) && child.every(name => typeof name === "string") :
      key === "not" ? predicates(child) : key === "description" && typeof child === "string");
  if (!parameters.properties || parameters.type !== "object") return parameters;
  const wire = { ...parameters };
  for (const key of ["oneOf", "anyOf"]) {
    const branches = parameters[key];
    if (Array.isArray(branches) && branches.length && branches.every(predicates)) delete wire[key];
  }
  return wire;
}

/**
 * Prompt-cache counters for OpenAI-compatible responses.
 *
 * `usage.prompt_tokens_details.cached_tokens` is reported by OpenAI and by local
 * servers (llama.cpp, vLLM) that implement the same field. Without reading it, a run
 * on those providers showed no cache line at all in its usage report while Anthropic
 * and DeepSeek runs did — the harness's own view of prompt caching depended on which
 * model answered. Emitted only when the field is present, so a provider that does not
 * report caching stays blank instead of claiming a 0 % hit rate.
 */
function openAiCacheCounters(usage: Record<string, unknown> | undefined): { cacheHit?: number; cacheMiss?: number } {
  const details = (usage?.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const cached = details.cached_tokens;
  const prompt = usage?.prompt_tokens;
  // An absent, null, negative or inconsistent reading is unknown. A reported
  // zero on a real prompt is a measured miss and must remain distinguishable.
  if (typeof prompt !== "number" || !Number.isSafeInteger(prompt) || prompt < 0 ||
      typeof cached !== "number" || !Number.isSafeInteger(cached) || cached < 0 || cached > prompt) return {};
  return { cacheHit: cached, cacheMiss: prompt - cached };
}

function exposedReasoningText(value: Record<string, unknown>): string {
  for (const key of ["reasoning_content", "reasoning", "thinking", "thought"]) {
    if (typeof value[key] === "string" && value[key]) return value[key];
  }
  return "";
}

// QWEngine's vision template preserves prior deliberation by default. Keep
// the start and the much longer decision tail of an unusually long tool turn.
// The projection depends on that message alone so appending another result
// cannot change the earlier KV prefix. Only the transport copy is shortened.
function visionToolRationale(text: string): string {
  if (text.length <= 4096) return text;
  const head = text.slice(0, 512);
  const tail = text.slice(-3456);
  const boundary = /(?:[.!?](?=\s)|\r?\n)/gu;
  const cuts = [...head.matchAll(boundary)];
  const start = cuts.at(-1)?.index;
  const end = tail.slice(0, 512).search(boundary);
  const prefix = start === undefined || start < 96 ? head.replace(/[\uD800-\uDBFF]$/, "") : head.slice(0, start + 1);
  const suffix = end < 0 ? tail.replace(/^[\uDC00-\uDFFF]/, "") : tail.slice(end + 1);
  return prefix.trimEnd() + "\n[… earlier reasoning omitted …]\n" + suffix.trimStart();
}

/** Apply llama.cpp's model-agnostic per-request thinking controls. */
export function applyLlamaReasoningControls(
  body: Record<string, unknown>,
  thinkingOn: boolean,
  preserveThinking = false,
): void {
  body.chat_template_kwargs = {
    ...((body.chat_template_kwargs as Record<string, unknown> | undefined) ?? {}),
    enable_thinking: thinkingOn,
    ...(preserveThinking ? { preserve_thinking: true } : {}),
  };
  if (!thinkingOn) body.reasoning_effort = "none";
  else if (body.reasoning_effort === "none") delete body.reasoning_effort;
}

/** Request-time model behavior for CLASP's managed llama.cpp transport. */
export interface LlamaRequestProfile {
  preset: ModelRunPreset;
  /** Tool-driving CLASP calls use the model card's precise-coding sampling. */
  agentic?: boolean;
}

function localToolArgumentCap(toolName: string): number {
  if (process.env.CLASP_DISABLE_LOCAL_TOOL_ARG_CAP === "1") return 0;
  const name = String(toolName || "").toLowerCase();
  // Safety split points, not file-size limits. A 12k write limit refused a
  // legitimate 12,002-character file and forced a needless second round trip.
  // Stopping below a full output allowance still prevents a truncated tool JSON.
  if (name === "edit_file") return 24_000;
  if (name === "write_file") return 48_000;
  return 0;
}

export class OpenAIProvider implements Provider {
  readonly name: string;
  /** Sticky: once a model proves it can't do native tools, stop trying. */
  private textModeForced = false;
  private localStructuredRejected = false;
  private readonly emptyNativeArguments = new Map<string, number>();
  /** Local-server behavior without pretending the adapter is llama.cpp. */
  private readonly localLike: boolean;

  /** A successful HTTP response can still have a broken tool transport. In auto
   * mode, repeated empty required-argument calls switch the NEXT request to text
   * transport. Keep this response as a failure; never invent lost arguments. */
  private observeNativeArguments(calls: ParsedToolCall[], tools: ToolSpec[]): void {
    if (!this.localLike) return;
    for (const call of calls) {
      const required = tools.find(tool => tool.name === call.name)?.parameters.required;
      if (!Array.isArray(required) || !required.length) continue;
      if (!call.argumentError && Object.keys(call.arguments).length) {
        this.emptyNativeArguments.delete(call.name);
        continue;
      }
      if (!Object.keys(call.arguments).length && (!call.argumentError || !call.argumentError.raw)) {
        const count = (this.emptyNativeArguments.get(call.name) || 0) + 1;
        this.emptyNativeArguments.set(call.name, count);
        if (!call.argumentError) call.argumentError = {
          message: `The local server returned tool ${JSON.stringify(call.name)} with a valid but empty argument object {}. Required fields: ${required.join(", ")}. No field values arrived; JSON decoding did not discard a complete payload`,
          raw: "{}",
        };
        if (count >= 2 && this.config.toolMode !== "native") this.textModeForced = true;
      }
    }
  }

  constructor(
    private readonly config: ProviderConfig,
    runtimeName = "openai",
    private readonly llamaProfile?: LlamaRequestProfile,
    localLike?: boolean,
    private readonly pairedInfer?: (body:Record<string,unknown>, signal?:AbortSignal)=>Promise<Response>,
    private readonly tuning?: Tuning,
    private readonly customVision = false,
  ) {
    this.name = runtimeName;
    this.localLike = localLike ?? runtimeName === "llamacpp";
  }

  /**
   * Is this a non-OpenAI endpoint (a local server, a gateway, any OpenAI-compatible
   * API)? Those accept `reasoning_effort` on models OpenAI itself would reject it for,
   * so the legacy fallback applies only there.
   *
   * Generic compatible endpoints have no declared structured-output contract.
   * The managed llama-server transport has its own documented schema envelope.
   */
  private isCustomEndpoint(): boolean {
    return !isOfficialEndpoint("openai", this.config.baseUrl);
  }

  /**
   * What this provider/model/endpoint may be asked to constrain. Resolved per
   * request: generic unknown models/endpoints are unsupported; managed llama
   * uses its server contract and remembers an explicit rejection for this instance.
   */
  private structuredResolution() {
    const resolved = resolveStructuredOutput({
      provider: this.name,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
    });
    return this.localStructuredRejected ? {
      ...resolved, json: "none" as const,
      jsonReason: "this llama-server explicitly rejected schema-constrained output; using validated JSON text for this provider instance",
    } : resolved;
  }

  // These fixed profiles run QWEngine with the Qwen4 effort template. A
  // switchable or user-registered worker may expose only a thinking toggle.
  private nativeQwenEffort(): boolean {
    return this.name === "clasp-runtime" &&
      (this.config.model === "qwen4-abliterated" || this.config.model === "qwen4-abliterated-vision" || this.customVision);
  }

  capabilities(): ProviderCapabilities {
    const local = this.localLike;
    const contextWindow = Math.max(8_192, this.config.contextWindow ?? 128_000);
    return {
      streaming: true,
      nativeTools: this.useNativeTools(),
      // Same rule as the Anthropic and Gemini adapters: an explicit false disables image
      // input, unset defaults on (cloud OpenAI-compatible models are overwhelmingly
      // multimodal, and the flag used to be ignored entirely so images were always sent).
      // Local servers stay strict — what a llama-server can see is genuinely unknown, so
      // it needs the explicit toggle.
      vision: local ? !!this.config.vision : this.config.vision !== false,
      contextWindow,
      maxOutputTokens: local ? ((this.name==="clasp-runtime" && !this.pairedInfer ? this.tuning?.maxOutputTokens : undefined)
        ?? Math.max(8_192, Math.floor(contextWindow * 0.25))) : 128_000,
      reasoning: local && !this.nativeQwenEffort() ? "guidance-only" : "native",
      samplingWhileThinking: local,
    };
  }

  estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  resolveReasoning(config: ReasoningConfig) {
    if (this.nativeQwenEffort()) {
      const requested = config.level;
      const resolved = requested === "mid" ? "high" : requested;
      return { requested, resolved, enabled: resolved !== "off", transport: "native" as const,
        provider: this.name, model: this.config.model, field: "reasoning_effort",
        native: { reasoning_effort: resolved },
        ...(requested === "mid" ? { note: "Qwen4 maps medium effort to high." } : {}) };
    }
    if (this.responsesApi()) {
      const requested = config.level;
      const resolved = requested === "off" ? "low" : requested === "mid" ? "medium" :
        requested === "xhigh" && /^gpt-5(?:\.1)?-codex(?:-mini)?$/i.test(this.config.model) ? "high" : requested;
      return {requested, resolved, enabled:true, transport:"native" as const, provider:this.name,
        model:this.config.model, field:"reasoning.effort", native:{reasoning:{effort:resolved}},
        ...(requested === "off" ? {note:"This model requires reasoning. Using its minimum effort."} : {})};
    }
    return resolveNativeReasoning({
      provider: this.name,
      model: this.config.model,
      config,
      llamaNativeThinking:
        this.localLike ||
        !!this.llamaProfile?.preset.supportsThinking ||
        Object.prototype.hasOwnProperty.call(this.config.chatTemplateKwargs || {}, "enable_thinking"),
    });
  }

  private get baseUrl(): string {
    return (this.config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  }

  private responsesApi(): boolean {
    return this.name === "openai" && !this.localLike && !this.isCustomEndpoint() && responsesModel(this.config.model);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.config.apiKey) h.authorization = `Bearer ${this.config.apiKey}`;
    return h;
  }

  private useNativeTools(): boolean {
    const mode = this.config.toolMode ?? "auto";
    if (mode === "native") return true;
    if (mode === "text") return false;
    return !this.textModeForced; // auto
  }

  /** Sampling: frontier sends temperature (provider default 1.0); reasoning
   *  calls (reasoning_effort set) omit it — o-series/gpt-5 reject it. */
  private sampling(opts?: ChatOpts): Record<string, unknown> {
    let requestPreset: SamplingPreset | undefined;
    if (
      this.localLike &&
      this.llamaProfile &&
      opts?.thinking !== undefined &&
      !this.config.useServerDefaults
    ) {
      const preset = this.llamaProfile.preset;
      requestPreset = opts.thinking
        ? this.llamaProfile.agentic && preset.samplingThinkingAgent
          ? preset.samplingThinkingAgent
          : preset.samplingThinking
        : preset.samplingNoThink;
    }
    const out: Record<string, unknown> = {
      temperature: this.localLike
        ? opts?.temperature ?? requestPreset?.temperature ?? this.config.temperature ?? FRONTIER_DEFAULT_TEMPERATURE
        : this.config.temperature ?? FRONTIER_DEFAULT_TEMPERATURE,
    };
    // A runtime profile owns sampling defaults, even on non-thinking turns.
    // A caller may still request a deterministic turn explicitly.
    if (this.name === "clasp-runtime" && opts?.temperature == null) delete out.temperature;
    if (!this.config.useServerDefaults) {
      out.max_tokens = opts?.maxTokens ?? 8192;
      const topP = requestPreset?.top_p ?? this.config.topP;
      if (topP != null) out.top_p = topP;
      const topK = requestPreset?.top_k ?? this.config.topK;
      const minP = requestPreset?.min_p ?? this.config.minP;
      const presencePenalty =
        requestPreset?.presence_penalty ?? this.config.presencePenalty;
      const repeatPenalty =
        requestPreset?.repeat_penalty ?? this.config.repeatPenalty;
      if (topK != null) out.top_k = topK;
      if (minP != null) out.min_p = minP;
      if (presencePenalty != null) {
        out.presence_penalty = presencePenalty;
      }
      if (repeatPenalty != null) {
        out.repeat_penalty = repeatPenalty;
      }
      if (this.config.chatTemplateKwargs) {
        out.chat_template_kwargs = this.config.chatTemplateKwargs;
      }
    } else if (opts?.maxTokens != null) {
      out.max_tokens = opts.maxTokens;
    }
    if (this.name === "clasp-runtime" && !this.pairedInfer) {
      const defaults=opts?.temperature == null ? localSamplingDefaults(this.config.model,this.customVision) : {};
      if ((this.tuning?.temperature ?? defaults.temperature) === 0) delete defaults.presencePenalty;
      applySampling(out,{...defaults,...this.tuning},opts?.temperature);
    }
    return out;
  }

  private toApiMessages(messages: ChatMessage[], tools: ToolSpec[], native: boolean): OaiMessage[] {
    let msgs = messages;
    if (!native && tools.length) {
      // Text mode: render the tool contract into the system prompt.
      const prompt = renderToolsPrompt(tools);
      const sysIdx = msgs.findIndex((m) => m.role === "system");
      if (sysIdx >= 0) {
        msgs = msgs.slice();
        msgs[sysIdx] = { ...msgs[sysIdx], content: msgs[sysIdx].content + "\n\n" + prompt };
      } else {
        msgs = [{ role: "system", content: prompt }, ...msgs];
      }
    }
    return chatCompletionContent(msgs, this.capabilities().vision).map((m) => {
      const content: OaiMessage["content"] = openAIContent(m, this.capabilities().vision);
      const opaque = m.providerMeta && typeof m.providerMeta === "object" && !Array.isArray(m.providerMeta)
        ? m.providerMeta as Record<string, unknown>
        : {};
      const compatible = (this.localLike || this.isCustomEndpoint()) && !foreignChatMetadata(m);
      const out: OaiMessage & Record<string, unknown> = { ...(compatible ? opaque : {}), role: m.role, content };
      delete out.finish_reason;
      delete out.incompleteToolCalls;
      delete out.requested_max_tokens;
      // Reconstruct from the actual calls that survived validation or
      // compaction. Never resurrect a removed tool batch from raw metadata.
      delete out.tool_calls;
      if (compatible && m.role === "assistant" && m.reasoningText) {
        const project = this.name === "clasp-runtime" && (this.config.model === "qwen4-abliterated-vision" || this.customVision) &&
          this.config.chatTemplateKwargs?.preserve_thinking !== true && m.reasoningMeta == null &&
          !opaque.signature && !opaque.thoughtSignature && !!m.toolCalls?.length &&
          m.toolCalls.every(call => !call.argumentError && !call.meta?.thoughtSignature);
        out.reasoning_content = project ? visionToolRationale(m.reasoningText) : m.reasoningText;
        if (project && out.reasoning_content !== m.reasoningText) {
          for (const key of ["reasoning", "thinking", "thought"]) {
            if (out[key] === m.reasoningText) delete out[key];
          }
        }
      }
      if (m.role === "assistant" && m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentError?.raw ?? JSON.stringify(tc.arguments) },
        }));
      }
      if (m.role === "tool") {
        out.tool_call_id = m.toolCallId;
        if (m.name) out.name = m.name;
      }
      return out;
    });
  }

  private buildBody(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts: ChatOpts | undefined,
    stream: boolean,
  ): { body: Record<string, unknown>; native: boolean; structured?: StructuredConstraintReport } {
    const native = this.useNativeTools() && tools.length > 0;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: this.toApiMessages(messages, tools, this.useNativeTools()),
      stream,
      ...this.sampling(opts),
    };
    // Usage is telemetry. It does not change model sampling or prompt bytes.
    if (stream && (!this.config.useServerDefaults || this.name === "clasp-runtime")) {
      body.stream_options = { include_usage: true };
    }
    // Constrained output. Both halves are capability-gated: an unknown model, and
    // any endpoint that is not the official one, resolve to "not supported" and
    // leave these bytes exactly as they were.
    const structuredResolution = this.structuredResolution();
    if (this.responsesApi()) {
      structuredResolution.toolStrict = true;
      structuredResolution.json = "json_schema";
      structuredResolution.toolStrictReason = structuredResolution.jsonReason = "Official OpenAI Responses API model.";
    }
    const toolStrict = decideStrictTools(tools, structuredResolution);
    const envelope = decideJsonEnvelope({
      wire: "openai",
      resolution: structuredResolution,
      request: opts?.structured,
    });
    if (native) {
      body.tools = tools.map((t, index) => {
        const strictParameters = toolStrict.schemas[index] ?? null;
        return {
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: this.name === "llamacpp" || (this.name === "clasp-runtime" && this.config.model === "qwen4-atomic")
              ? llamaToolParameters(t.parameters) : strictParameters ?? t.parameters,
            ...(strictParameters ? { strict: true } : {}),
          },
        };
      });
    }
    const responseFormat = openAiResponseFormat(envelope, opts?.structured);
    if (responseFormat) body.response_format = this.name === "llamacpp" && envelope.applied === "json_schema"
      ? { type: "json_object", schema: envelope.schema }
      : responseFormat;
    const canonicalReasoning = opts?.reasoning || normalizeReasoningConfig(undefined, {
      thinking: opts?.thinking !== undefined ? opts.thinking : this.config.thinking,
      reasoningEffort: opts?.reasoningEffort || this.config.reasoningEffort,
    });
    const resolution = this.resolveReasoning(canonicalReasoning);
    const thinkingOn = resolution.enabled;
    const qwen4 = this.isCustomEndpoint() && this.name === "openai" &&
      /(?:^|\/)qwen4(?:[-_.]|$)/i.test(this.config.model);
    if (this.name === "ninfer" || this.name === "clasp-runtime" || qwen4) {
      // NInfer's Qwen4 server accepts the native Qwen reasoning control. CLASP
      // side-calls (progress reflection / finish decisions) deliberately run with
      // thinking off; without this the server-default xhigh consumed the whole
      // small output allowance as reasoning and returned no JSON.
      const level = String(canonicalReasoning.level || "").toLowerCase();
      body.reasoning_effort =
        !thinkingOn || level === "off"
          ? "off"
          : level === "xhigh"
            ? "xhigh"
            : level === "high"
              ? "high"
              : level === "low"
                ? "low"
                : "high";
    }
    if (this.name === "llamacpp") {
      // Reuse KV for unchanged prefix on a warm llama-server (same session).
      body.cache_prompt = true;
      if (native) body.parse_tool_calls = true;
      const preset = this.llamaProfile?.preset;
      // Pass the documented template control for every managed llama model.
      // Templates that implement thinking consume it; others safely ignore the
      // extra Jinja kwarg. Output routing below is likewise model-family agnostic.
      applyLlamaReasoningControls(body, thinkingOn, preset?.preserveThinking === true);
      if (preset?.thinkingFamily === "qwen4") {
        const level = canonicalReasoning.level;
        // llama.cpp accepts "none" at the server level. Qwen4's Jinja
        // template instead takes "off", "low", "high" or "xhigh".
        const kwargs = body.chat_template_kwargs as Record<string, unknown>;
        kwargs.reasoning_effort = !thinkingOn ? "off" :
          level === "low" || level === "xhigh" ? level : "high";
      }
    }
    const effort = resolveReasoningEffort({
      callEffort: normalizeReasoningEffort(opts?.reasoningEffort),
      configEffort: normalizeReasoningEffort(this.config.reasoningEffort),
      thinking: thinkingOn,
    });
    // o-series / reasoning models accept reasoning_effort when thinking is on.
    // llama.cpp is NOT one of those: thinking there is controlled via
    // chat_template_kwargs + --reasoning-budget, and the card sampling
    // (temperature!) must reach the server untouched.
    if (!this.localLike && !qwen4 && resolution.transport === "native") {
      Object.assign(body, resolution.native);
      // o-series / gpt-5 reasoning models REJECT a non-default temperature —
      // omit it on reasoning calls instead of sending it.
      if (thinkingOn) {
        delete body.temperature;
        if (!this.isCustomEndpoint()) delete body.top_p;
      }
    } else if (!this.localLike && !qwen4 && thinkingOn && effort && this.isCustomEndpoint()) {
      // Legacy-compatible fallback for custom OpenAI-compatible endpoints only.
      //
      // It used to run for api.openai.com too, which meant a plain non-reasoning model
      // (gpt-4o class, and the default `reasoning.level` is not "off") was sent
      // `reasoning_effort` — a parameter OpenAI rejects with HTTP 400 for models that
      // do not support it, so the run failed before it started. The resolution above
      // already reports "guidance-only" for those models; this keeps that promise.
      body.reasoning_effort = openaiReasoningEffort(effort);
      delete body.temperature;
    }
    const report = buildConstraintReport({
      provider: this.name,
      model: this.config.model,
      task: opts?.structured?.name || "",
      strictTools: native ? toolStrict.names : [],
      toolReason: native
        ? toolStrict.reason
        : "no native tool payload was sent with this request, so there was no tool schema to make strict",
      envelope,
      toolsSent: native,
    });
    if (this.responsesApi()) {
      return {body:asResponses(body, messages, resolution.resolved, report), native, structured:report};
    }
    if (this.name === "openai" && !this.localLike && !this.isCustomEndpoint()) {
      if (resolution.transport === "native" && body.max_tokens != null) {
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
      }
      // Local-only settings must not break cloud requests after a provider change.
      for (const key of ["top_k", "min_p", "repeat_penalty", "chat_template_kwargs"]) delete body[key];
    }
    if (this.localLike && opts?.onNativePrefix) {
      let snapshot: NativePrefixSnapshot | undefined;
      try {
        snapshot = captureNativePrefix(body, this.baseUrl, native ? [] : tools);
      } catch {
        // Telemetry must not block inference or retain an earlier failed attempt.
      }
      opts.onNativePrefix(snapshot);
    }
    return { body, native, ...(report ? { structured: report } : {}) };
  }

  /** Attach the constraint report only when one exists, so a request that
   *  constrained nothing keeps exactly the result shape it has today. */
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
  ): ChatResult {
    if (this.responsesApi()) return responsesResult({...data, model:this.config.model}, tools, native);
    const choice = (data.choices as Array<Record<string, unknown>>)?.[0] ?? {};
    assertGenerationResponse(data, choice);
    if (choice.finish_reason === "content_filter") throw new GenerationResponseError("Provider filtered this response. No tools were executed.",false);
    const msg = (choice.message ?? {}) as Record<string, unknown>;
    const usage = (data.usage ?? {}) as Record<string, number>;
    const text = typeof msg.content === "string" ? msg.content : "";
    const reasoningRaw = exposedReasoningText(msg);
    let nativeCalls: ParsedToolCall[] = [];
    if (Array.isArray(msg.tool_calls)) {
      nativeCalls = (msg.tool_calls as Array<Record<string, unknown>>)
        .map((tc, i) => {
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          return parseNativeToolArguments({
            provider: this.name === "llamacpp" ? "The local server" : "The provider",
            id: String(tc.id ?? `call_${i}`),
            name: String(fn.name ?? ""),
            raw: fn.arguments,
            meta: { provider: tc },
          });
        });
    }
    nativeCalls = guardToolBatch(nativeCalls, choice.finish_reason);
    this.observeNativeArguments(nativeCalls, tools);
    const names = tools.map((t) => t.name);
    // Text mode, or native returned nothing but fences may still be in content/reasoning.
    const needTextParse = tools.length > 0 && (!native || !nativeCalls.length);
    if (needTextParse) {
      const resolved = resolveToolCallsFromResponse({
        allowReasoningCalls: false,
        content: text,
        reasoningText: reasoningRaw,
        nativeCalls: native ? nativeCalls : [],
        toolNames: native && !this.localLike && !this.isCustomEndpoint() ? [] : names,
      });
      resolved.toolCalls = guardToolBatch(resolved.toolCalls, choice.finish_reason);
      const resultParts: ChatContentPart[] = [
        ...(resolved.reasoningText ? [{ type: "reasoning" as const, text: resolved.reasoningText, providerMeta: msg }] : []),
        ...(resolved.text ? [{ type: "text" as const, text: resolved.text, providerMeta: msg.content }] : []),
        ...resolved.toolCalls.map((call) => ({ type: "tool_call" as const, call, providerMeta: call.meta })),
      ];
      return {
        text: resolved.text,
        toolCalls: resolved.toolCalls,
        toolTransport: resolved.toolCalls.length ? (resolved.textToolParse?.salvagedFromReasoning ? "reasoning" : "text") : undefined,
        reasoningText: resolved.reasoningText || undefined,
        usage: {
          prompt: usage.prompt_tokens ?? 0,
          completion: usage.completion_tokens ?? 0,
          ...openAiCacheCounters(usage),
        },
        textToolParse: resolved.textToolParse,
        parts: resultParts,
        providerMeta: completionMetadata(msg, choice.finish_reason, resolved.toolCalls),
        raw: data,
      };
    }
    const splitOnly = resolveToolCallsFromResponse({
      content: text,
      reasoningText: reasoningRaw,
      nativeCalls,
      toolNames: [],
    });
    const resultParts: ChatContentPart[] = [
      ...(splitOnly.reasoningText ? [{ type: "reasoning" as const, text: splitOnly.reasoningText, providerMeta: msg }] : []),
      ...(splitOnly.text ? [{ type: "text" as const, text: splitOnly.text, providerMeta: msg.content }] : []),
      ...nativeCalls.map((call) => ({ type: "tool_call" as const, call, providerMeta: call.meta })),
    ];
    return {
      text: splitOnly.text,
      toolCalls: nativeCalls,
      toolTransport: nativeCalls.length ? "native" : undefined,
      reasoningText: splitOnly.reasoningText || undefined,
      parts: resultParts,
      providerMeta: completionMetadata(msg, choice.finish_reason, nativeCalls),
      usage: {
        prompt: usage.prompt_tokens ?? 0,
        completion: usage.completion_tokens ?? 0,
        ...openAiCacheCounters(usage),
      },
      raw: data,
    };
  }

  /** 4xx whose body complains about tools → the model/endpoint can't do
   *  native function calling; drop to text mode and remember. */
  private static isToolRejection(err: unknown): boolean {
    return (
      err instanceof HttpError &&
      rejectsNativeToolTransport(err.status, err.body)
    );
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts): Promise<ChatResult> {
    if (this.pairedInfer) {
      // Helper and recovery calls must never fall back to an unpaired HTTP endpoint.
      for await (const event of this.streamChat(messages,tools,opts)) {
        if (event.type==="result") return event.result;
      }
      throw new GenerationResponseError("The linked PC returned no answer.",false);
    }
    const attempt = async (): Promise<ChatResult> => {
      // At most two compatibility changes. Keep them inside one transport
      // retry policy, so rejecting both controls cannot multiply retries.
      for (;;) {
        const { body, native, structured } = this.buildBody(messages, tools, opts, false);
        try {
          const data = await postJson(
            this.baseUrl + (this.responsesApi() ? "/responses" : "/chat/completions"),
            this.headers(),
            body,
            opts?.signal,
            opts?.timeoutMs,
          );
          const result = this.fromApiResponse(data as Record<string, unknown>, tools, native);
          if (opts?.localStreamRecovery && !result.text.trim() && !result.reasoningText?.trim() && !result.toolCalls.length) {
            throw new GenerationResponseError("local recovery returned no model output", false);
          }
          return OpenAIProvider.withStructured(result, structured);
        } catch (err) {
          if (opts?.localStreamRecovery) throw err;
          if (this.name === "llamacpp" && !this.localStructuredRejected && body.response_format &&
            err instanceof HttpError && err.status === 400 && /response_format|json_schema|grammar|unsupported.*schema/i.test(err.body)) {
            this.localStructuredRejected = true;
            continue;
          }
          if (native && !this.textModeForced && this.config.toolMode !== "native" && OpenAIProvider.isToolRejection(err)) {
            this.textModeForced = true;
            continue;
          }
          throw err;
        }
      }
    };
    return withRetry(attempt, {
      ...(opts?.localStreamRecovery ? { maxRetries: 0 } : {}),
      shouldRetry: (err) =>
        err instanceof HttpError ? err.retryable : (err as { retryable?: boolean })?.retryable === true,
    });
  }

  async *streamChat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOpts,
  ): AsyncIterable<StreamEvent> {
    const { body, native, structured } = this.buildBody(messages, tools, opts, true);
    if (this.responsesApi()) {
      yield* responsesStream(this.baseUrl + "/responses", this.headers(), body, tools, native, structured, opts);
      return;
    }
    /**
     * Local native tool arguments can be cut off at the request's output
     * allowance. This controller lets the early argument-budget path abort the
     * upstream HTTP stream after it has produced a correctable result, instead of
     * letting llama-server keep generating tokens nobody will read.
     */
    const toolBudgetAbort = new AbortController();
    const anySignal = (AbortSignal as unknown as {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }).any;
    const streamSignal = anySignal
      ? anySignal([...(opts?.signal ? [opts.signal] : []), toolBudgetAbort.signal])
      : opts?.signal;
    let text = "";
    let reasoningText = "";
    let separateReasoningSeen = false;
    const replayMeta: Record<string, unknown> = {};
    const canonicalReasoning = opts?.reasoning || normalizeReasoningConfig(undefined, {
      thinking: opts?.thinking !== undefined ? opts.thinking : this.config.thinking,
      reasoningEffort: opts?.reasoningEffort || this.config.reasoningEffort,
    });
    const embeddedThinking =
      this.name === "llamacpp" && this.resolveReasoning(canonicalReasoning).enabled
        ? new ThinkTagStreamSplitter()
        : null;
    const emitContentSegments = function* (
      segments: ReturnType<ThinkTagStreamSplitter["push"]>,
    ): Generator<StreamEvent> {
      for (const segment of segments) {
        if (segment.type === "reasoning") {
          if (separateReasoningSeen) continue;
          reasoningText += segment.text;
          yield { type: "reasoning", text: segment.text };
        } else {
          text += segment.text;
          yield { type: "token", text: segment.text };
        }
      }
    };
    // Indexed tool-call deltas: id/name arrive once, arguments stream in.
    const pending = new Map<number, { id: string; name: string; arguments: string }>();
    let usage: { prompt: number; completion: number; cacheHit?: number; cacheMiss?: number } = { prompt: 0, completion: 0 };
    let usageFields: Record<string, unknown> = {};
    let done = false;
    let finishReason = "";
    const progress = this.name === "clasp-runtime" ? opts?.claspedProgress : undefined;
    let nativeUsage: { prompt: number; completion: number; cacheHit: number } | undefined;
    try {
      for await (const chunk of postSse(
        `${this.baseUrl}/chat/completions`,
        this.pairedInfer ? {} : progress?.headers(this.baseUrl, this.headers()) ?? this.headers(),
        body,
        streamSignal,
        opts?.timeoutMs,
        () => { done = true; },
        this.pairedInfer ? signal=>this.pairedInfer!(body,signal) : undefined,
      )) {
        const data = chunk as Record<string, unknown>;
        if (data.prompt_progress) progress?.prefill(data.prompt_progress);
        if (data.timings && this.name === "clasp-runtime") {
          progress?.timing(data.timings);
          // Both native workers report newly evaluated prompt tokens separately from the cached prefix.
          const t = data.timings as Record<string, number>;
          if ([t.prompt_n, t.cache_n, t.predicted_n].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9))
            nativeUsage = { prompt: t.prompt_n + t.cache_n, completion: t.predicted_n, cacheHit: t.cache_n };
          // Buffered JSON can generate for minutes without a text delta. A worker
          // heartbeat keeps inactivity detection alive but is never a tool delta.
          if (!Array.isArray(data.choices) || !data.choices.length) yield { type: "keepalive" };
        }
        const u = data.usage as Record<string, unknown> | undefined;
        if (u) {
          // Some servers split cumulative counters over multiple events.
          // Merge keyed totals; a trailing completion-only event must not
          // erase a prompt/cache measurement or double-count previous totals.
          const details = u.prompt_tokens_details;
          usageFields = { ...usageFields, ...u, ...(details && typeof details === "object" ? {
            prompt_tokens_details: { ...(usageFields.prompt_tokens_details as object), ...details },
          } : {}) };
          usage = {
            prompt: typeof usageFields.prompt_tokens === "number" ? usageFields.prompt_tokens : 0,
            completion: typeof usageFields.completion_tokens === "number" ? usageFields.completion_tokens : 0,
            ...openAiCacheCounters(usageFields),
          };
        }
        const choice = (data.choices as Array<Record<string, unknown>>)?.[0];
        assertGenerationResponse(data, choice);
        if (!choice) continue;
        if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) finishReason = choice.finish_reason.trim();
        if (finishReason === "content_filter") throw new GenerationResponseError("Provider filtered this response. No tools were executed.",false);
        const delta = (choice.delta ?? {}) as Record<string, unknown>;
        for (const [key, value] of Object.entries(delta)) {
          if (!["content", "reasoning", "reasoning_content", "thinking", "tool_calls"].includes(key)) {
            replayMeta[key] = value;
          }
        }
        const reasoningDelta = exposedReasoningText(delta);
        if (reasoningDelta) {
          separateReasoningSeen = true;
          reasoningText += reasoningDelta;
          yield { type: "reasoning", text: reasoningDelta };
        }
        if (typeof delta.content === "string" && delta.content) {
          if (embeddedThinking) {
            yield* emitContentSegments(embeddedThinking.push(delta.content));
          } else {
            text += delta.content;
            yield { type: "token", text: delta.content };
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const [pos, rawTc] of (delta.tool_calls as Array<Record<string, unknown>>).entries()) {
            const {index:idx,slot} = collectToolDelta(pending,rawTc,pos,delta.tool_calls.length);
            const fn = (rawTc.function ?? {}) as Record<string, unknown>;
            /**
             * EARLY, ACTIONABLE ARGUMENT BUDGET.
             *
             * A local server keeps streaming a tool-call JSON string until the
             * model/output allowance ends it. By the time the SSE stream finishes,
             * the payload can be unterminated and no tool can run. Stop at the
             * split point instead: return a normal native call carrying an
             * argumentError so the loop returns the corrective split instruction
             * to the model without executing or saving anything.
             */
            if (this.name === "llamacpp" && native) {
              const cap = localToolArgumentCap(slot.name);
              if (cap > 0 && slot.arguments.length > cap) {
                const calls: ParsedToolCall[] = [...pending.entries()]
                  .sort((a, b) => a[0] - b[0])
                  .map(([callIdx, current]) => {
                    const call = parseNativeToolArguments({
                      provider: "The local server",
                      id: current.id || `call_${callIdx}`,
                      name: current.name,
                      raw: current.arguments,
                    });
                    if (callIdx === idx) {
                      call.argumentError = {
                        message:
                          `The local server stopped an oversized ${current.name || "tool"} argument stream at ` +
                          `${current.arguments.length.toLocaleString()} characters (safe split point: ${cap.toLocaleString()}). ` +
                          "Nothing was saved or executed. Split the change: use a line-range edit_file, or write_file mode=append " +
                          "with one coherent chunk; do not resend the same block.",
                        raw: current.arguments,
                      };
                    }
                    return call;
                  })
                  .filter((call) => call.name);
                yield {
                  type: "result",
                  result: OpenAIProvider.withStructured({
                    text,
                    toolCalls: guardToolBatch(calls, "length"),
                    toolTransport: "native",
                    ...(reasoningText ? { reasoningText } : {}),
                    usage,
                    providerMeta: completionMetadata(replayMeta, "length", calls),
                  }, structured),
                };
                toolBudgetAbort.abort(new Error("local tool argument budget reached"));
                return;
              }
            }
            if (rawTc.id || fn.name || fn.arguments) {
              yield { type: "tool_progress", id: slot.id || `call_${idx}`, name: slot.name, argumentCharacters: slot.arguments.length };
            }
          }
        }
      }
    } catch (err) {
      if (this.name === "llamacpp" && !this.localStructuredRejected && body.response_format &&
        err instanceof HttpError && err.status === 400 && /response_format|json_schema|grammar|unsupported.*schema/i.test(err.body)) {
        this.localStructuredRejected = true;
        yield* this.streamChat(messages, tools, opts);
        return;
      }
      // Same auto-fallback as chat(): retry the whole call in text mode.
      if (native && !this.textModeForced && this.config.toolMode !== "native" && OpenAIProvider.isToolRejection(err)) {
        this.textModeForced = true;
        yield* this.streamChat(messages, tools, opts);
        return;
      }
      throw err;
    }
    if (embeddedThinking) {
      yield* emitContentSegments(embeddedThinking.finish());
    }
    if (this.pairedInfer ? (!done || !finishReason) : (!done && !finishReason)) {
      throw Object.assign(new GenerationResponseError("Stream ended before the terminal tool or answer event. No calls were dispatched.",true),
        { code: "CLASP_INCOMPLETE_STREAM" });
    }
    if (nativeUsage) {
      usage.prompt ||= nativeUsage.prompt;
      usage.completion ||= nativeUsage.completion;
      if (usage.cacheHit == null && nativeUsage.cacheHit > 0 && nativeUsage.cacheHit <= usage.prompt)
        usage.cacheHit = nativeUsage.cacheHit;
    }
    if (this.localLike && !["length", "max_tokens", "max_output_tokens", "incomplete"].includes(finishReason) &&
        !text.trim() && !reasoningText.trim() && !pending.size &&
        !usage.prompt && !usage.completion) {
      throw new GenerationResponseError("local stream ended without model output or usage", true);
    }
    const nativeCalls: ParsedToolCall[] = guardToolBatch([...pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, slot]) =>
        parseNativeToolArguments({
          provider: this.name === "llamacpp" ? "The local server" : "The provider",
          id: slot.id || `call_${idx}`,
          name: slot.name,
          raw: slot.arguments,
        }),
      ), finishReason);
    this.observeNativeArguments(nativeCalls, tools);
    const names = tools.map((t) => t.name);
    const needTextParse = tools.length > 0 && (!native || !nativeCalls.length);
    if (needTextParse) {
      const resolved = resolveToolCallsFromResponse({
        allowReasoningCalls: false,
        content: text,
        reasoningText,
        nativeCalls: native ? nativeCalls : [],
        toolNames: native && !this.localLike && !this.isCustomEndpoint() ? [] : names,
      });
      resolved.toolCalls = guardToolBatch(resolved.toolCalls,finishReason);
      yield {
        type: "result",
        result: OpenAIProvider.withStructured({
          text: resolved.text,
          toolCalls: resolved.toolCalls,
          toolTransport: resolved.toolCalls.length ? (resolved.textToolParse?.salvagedFromReasoning ? "reasoning" : "text") : undefined,
          reasoningText: resolved.reasoningText || undefined,
          usage,
          textToolParse: resolved.textToolParse,
          parts: [
            ...(resolved.reasoningText
              ? [{ type: "reasoning" as const, text: resolved.reasoningText, providerMeta: { reasoning_content: resolved.reasoningText } }]
              : []),
            ...(resolved.text ? [{ type: "text" as const, text: resolved.text, providerMeta: { content: resolved.text } }] : []),
            ...resolved.toolCalls.map((call) => ({ type: "tool_call" as const, call, providerMeta: call.meta })),
          ],
          providerMeta: completionMetadata(replayMeta, finishReason, resolved.toolCalls),
        }, structured),
      };
      return;
    }
    const splitOnly = resolveToolCallsFromResponse({
      content: text,
      reasoningText,
      nativeCalls,
      toolNames: [],
    });
    yield {
      type: "result",
      result: OpenAIProvider.withStructured({
        text: splitOnly.text,
        toolCalls: nativeCalls,
        toolTransport: nativeCalls.length ? "native" : undefined,
        reasoningText: splitOnly.reasoningText || undefined,
        usage,
        parts: [
          ...(splitOnly.reasoningText
            ? [{ type: "reasoning" as const, text: splitOnly.reasoningText, providerMeta: { reasoning_content: splitOnly.reasoningText } }]
            : []),
          ...(splitOnly.text ? [{ type: "text" as const, text: splitOnly.text, providerMeta: { content: splitOnly.text } }] : []),
          ...nativeCalls.map((call) => ({ type: "tool_call" as const, call, providerMeta: call.meta })),
        ],
        providerMeta: completionMetadata(replayMeta, finishReason, nativeCalls),
      }, structured),
    };
  }
}

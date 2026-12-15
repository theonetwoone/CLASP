// Google Gemini provider: generateContent + streamGenerateContent with
// functionDeclarations/functionCall mapping.

import { ProviderConfig } from "../config";
import { geminiContent } from "./content";
import { normalizeReasoningConfig, type ReasoningConfig } from "../kernel/contracts";
import { postJson, postSse, withRetry } from "./http";
import { parseNativeToolArguments, parseToolCalls, renderToolsPrompt } from "./toolparse";
import {
  FRONTIER_DEFAULT_TEMPERATURE,
  resolveNativeReasoning,
} from "./reasoning";
import {
  buildConstraintReport,
  decideJsonEnvelope,
  decideStrictTools,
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

type Part = Record<string, unknown>;

/** Map Gemini usageMetadata → CLASP usage (include thinking tokens). */
function geminiUsageFromMeta(usageMeta: Record<string, number> | undefined): {
  prompt: number;
  completion: number;
  cacheHit?: number;
  cacheMiss?: number;
} {
  const meta = usageMeta ?? {};
  const prompt = meta.promptTokenCount ?? 0;
  const thoughts = meta.thoughtsTokenCount ?? 0;
  const candidates = meta.candidatesTokenCount ?? 0;
  let completion = candidates + thoughts;
  // totalTokenCount usually = prompt + candidates + thoughts
  const total = meta.totalTokenCount ?? 0;
  if (total > prompt && total - prompt > completion) {
    completion = total - prompt;
  }
  // Implicit/explicit prompt caching counts are reported only when the model used
  // them. Emitted only when the field is present: a run without cache information
  // must stay blank rather than claim a 0 % hit rate.
  const cached = meta.cachedContentTokenCount;
  const cache = typeof cached === "number"
    ? { cacheHit: cached, cacheMiss: Math.max(0, prompt - cached) }
    : {};
  return { prompt, completion, ...cache };
}

/** Fields accepted by the Gemini v1beta `Schema` protobuf. Keep this an
 * allowlist: copying a canonical JSON Schema object leaks keywords such as
 * `additionalProperties` into functionDeclarations and the API rejects the
 * whole request before the model sees it. */
const GEMINI_SCHEMA_SCALAR_FIELDS = [
  "title",
  "description",
  "format",
  "nullable",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minProperties",
  "maxProperties",
  "pattern",
  "default",
  "example",
] as const;

function geminiType(value: unknown): string | undefined {
  const candidate = Array.isArray(value)
    ? value.find((item) => String(item).toLowerCase() !== "null")
    : value;
  const normalized = String(candidate || "").toLowerCase();
  return ["string", "number", "integer", "boolean", "array", "object"].includes(normalized)
    ? normalized
    : undefined;
}

/**
 * Translate canonical tool JSON Schema into Gemini's strict OpenAPI subset.
 * The input is never mutated. Unsupported validation-only keywords are
 * intentionally omitted; `oneOf` is represented by Gemini's supported
 * `anyOf`, and tuple arrays degrade to their first item schema.
 */
export function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "string" };
  }
  const input = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const type = geminiType(input.type);
  if (type) out.type = type;

  for (const key of GEMINI_SCHEMA_SCALAR_FIELDS) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (Array.isArray(input.enum)) {
    out.enum = input.enum.map(String);
  } else if (input.const !== undefined && ["string", "number", "boolean"].includes(typeof input.const)) {
    // Gemini has no `const`; a one-value enum preserves the useful constraint.
    out.enum = [String(input.const)];
  }

  let propertyNames: string[] = [];
  if (input.properties && typeof input.properties === "object" && !Array.isArray(input.properties)) {
    const properties: Record<string, unknown> = {};
    for (const [name, property] of Object.entries(input.properties as Record<string, unknown>)) {
      properties[name] = sanitizeGeminiSchema(property);
    }
    propertyNames = Object.keys(properties);
    if (propertyNames.length) out.properties = properties;
  }
  if (Array.isArray(input.required) && propertyNames.length) {
    const known = new Set(propertyNames);
    const required = input.required.map(String).filter((name) => known.has(name));
    if (required.length) out.required = [...new Set(required)];
  }
  if (Array.isArray(input.propertyOrdering) && propertyNames.length) {
    const known = new Set(propertyNames);
    const ordering = input.propertyOrdering.map(String).filter((name) => known.has(name));
    if (ordering.length) out.propertyOrdering = [...new Set(ordering)];
  }

  if (type === "array") {
    const item = Array.isArray(input.items) ? input.items[0] : input.items;
    out.items = item ? sanitizeGeminiSchema(item) : { type: "string" };
  }
  const alternatives = Array.isArray(input.anyOf)
    ? input.anyOf
    : Array.isArray(input.oneOf)
      ? input.oneOf
      : [];
  if (alternatives.length) {
    out.anyOf = alternatives.map(sanitizeGeminiSchema);
  }

  // A property schema without a recognized type can still be a valid anyOf.
  // Otherwise give Gemini a harmless concrete type instead of `{}`, which its
  // function-declaration validator rejects for nested parameters.
  if (!out.type && !out.anyOf) out.type = "string";
  return out;
}

/** Gemini 3+ puts thoughtSignature on the Part (sibling of functionCall). */
function partThoughtSignature(p: Part): string | undefined {
  const v = p.thoughtSignature ?? p.thought_signature;
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Official last-resort token when a signature was lost (non-Gemini history,
 * stream gap). Prefer real signatures from the model response.
 */
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

function toolCallFromPart(p: Part, fallbackId: string, tools: ToolSpec[]): ParsedToolCall | null {
  const fc = p.functionCall as Part | undefined;
  if (!fc) return null;
  const name = String(fc.name ?? "");
  if (!name) throw new Error("Gemini returned a function call without a name");
  const thoughtSignature = partThoughtSignature(p);
  const nativeId = typeof fc.id === "string" && fc.id.trim() ? fc.id : undefined;
  // The API permits omitted args for no-parameter functions. Explicit null,
  // incomplete argument streams and missing required parameters are not {}.
  const schema = tools.find(t => t.name === name)?.parameters;
  const noRequired = schema && (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length));
  const absent = fc.args === undefined && noRequired && !fc.partialArgs && !fc.willContinue;
  const raw = absent ? {} : fc.args;
  const call = parseNativeToolArguments({
    provider: "gemini", id: nativeId || fallbackId, name,
    raw: Array.isArray(raw) ? JSON.stringify(raw) : raw,
    meta: { ...(thoughtSignature ? { thoughtSignature } : {}), ...(nativeId ? { geminiCallId: nativeId } : {}) },
  });
  if (fc.partialArgs != null || fc.willContinue) {
    throw new Error("Gemini returned incremental function arguments without a complete call");
  }
  return call;
}

function replayCall(call: ParsedToolCall): Part {
  const id = call.meta?.geminiCallId;
  return { name: call.name, args: call.arguments, ...(typeof id === "string" && id ? { id } : {}) };
}

/** A Gemini parallel step requires one user turn, with every response in
 * model order. Synthetic CLASP correlation IDs must never be sent as native IDs. */
function responseParts(messages: ChatMessage[], model: Part[], calls: ParsedToolCall[], vision: boolean, nestedMedia: boolean): Part[] {
  const nativeCalls = model.filter(p => p.functionCall).map(p => p.functionCall as Part);
  const ordered = messages.map((message, index) => {
    const target = message.toolCallId;
    const nativeIndex = target ? nativeCalls.findIndex(fc => fc.id === target) : -1;
    const match = nativeIndex >= 0 ? nativeIndex : target ? calls.findIndex(c => c.id === target) : -1;
    return { message, order: match >= 0 ? match : index };
  }).sort((a,b) => a.order - b.order);
  const parts: Part[] = [];
  const media: Part[] = [];
  for (const { message, order } of ordered) {
    const observed = geminiContent(message, vision);
    const text = observed.filter(p => typeof p.text === "string").map(p => p.text).join("\n");
    let value: unknown = text;
    try { value = JSON.parse(text); } catch { /* ordinary tool output */ }
    const response = value && typeof value === "object" && !Array.isArray(value) ? value : { result: value };
    const fc = nativeCalls[order];
    const images = observed.filter(p => !!p.inlineData);
    parts.push({ functionResponse: {
      name: fc?.name || message.name || "tool",
      ...(typeof fc?.id === "string" && fc.id ? { id: fc.id } : {}),
      response,
      ...(nestedMedia && images.length ? { parts: images } : {}),
    } });
    if (!nestedMedia) media.push(...images);
  }
  return parts.concat(media);
}

function checkGeminiResponse(data: Part, candidate: Part): void {
  const error = data.error as Part | undefined;
  if (error) throw new Error("Gemini API stream error (" + String(error.status || error.code || "unknown").slice(0, 80) + ")");
  const blocked = (data.promptFeedback as Part | undefined)?.blockReason;
  if (blocked && blocked !== "BLOCK_REASON_UNSPECIFIED") throw new Error("Gemini prompt blocked (" + String(blocked).slice(0, 80) + ")");
  const finish = candidate.finishReason;
  if (finish && !["STOP","MAX_TOKENS","FINISH_REASON_UNSPECIFIED"].includes(String(finish))) {
    throw new Error("Gemini generation stopped (" + String(finish).slice(0, 80) + "). No tools executed.");
  }
}

export class GeminiProvider implements Provider {
  readonly name = "gemini";

  constructor(private readonly config: ProviderConfig) {}

  capabilities(): ProviderCapabilities {
    // Explicit false disables; unset defaults on (Gemini models are vision-capable).
    return {
      streaming: true,
      nativeTools: true,
      vision: this.config.vision !== false,
      contextWindow: this.config.contextWindow ?? 1_048_576,
      maxOutputTokens: 65_536,
      reasoning: "native",
      samplingWhileThinking: false,
    };
  }

  estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  resolveReasoning(config: ReasoningConfig) {
    return resolveNativeReasoning({ provider: this.name, model: this.config.model, config });
  }

  private get baseUrl(): string {
    return (this.config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  }

  private endpoint(method: string, stream: boolean): string {
    const key = encodeURIComponent(this.config.apiKey ?? "");
    const sse = stream ? "?alt=sse&" : "?";
    return `${this.baseUrl}/models/${encodeURIComponent(this.config.model)}:${method}${sse}key=${key}`;
  }

  private useNativeTools(tools: ToolSpec[]): boolean {
    return (this.config.toolMode ?? "native") !== "text" && tools.length > 0;
  }

  private toContents(messages: ChatMessage[]): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    let calls: ParsedToolCall[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === "system") continue;
      if (m.role === "tool") {
        const batch = [m];
        while (messages[i + 1]?.role === "tool") batch.push(messages[++i]);
        const prior = out.at(-1);
        const model = prior?.role === "model" ? prior.parts as Part[] : [];
        const nestedMedia = /^gemini-(?:3|4)(?:[.-]|$)/i.test(this.config.model);
        out.push({ role: "user", parts: responseParts(batch, model, calls, this.capabilities().vision, nestedMedia) });
        calls = [];
        continue;
      }
      calls = m.role === "assistant" ? m.toolCalls || [] : [];
      if (m.role === "user" && (m.parts?.length || m.attachments?.length)) {
        out.push({ role: "user", parts: geminiContent(m, this.capabilities().vision) });
        continue;
      }
      const parts: Part[] = [];
      // Assistant turns are replayed from their ordered native parts whenever
      // available. This preserves thought signatures, thought/text order,
      // function-call relationships, and unknown future fields without
      // duplicating the legacy content/toolCalls views.
      if (m.role === "assistant" && Array.isArray(m.parts) && m.parts.length) {
        for (const stored of m.parts) {
          const native = stored.type === "opaque"
            ? stored.value
            : stored.providerMeta;
          // A copied conversation may contain Claude/OpenAI content blocks.
          // Keep foreign signatures out of this API and replay the neutral call.
          if (native && typeof native === "object" && !Array.isArray(native) && !("type" in native) &&
              (stored.type === "opaque" || "functionCall" in native || "text" in native ||
               "inlineData" in native || "fileData" in native)) {
            parts.push({ ...(native as Part) });
            continue;
          }
          if (stored.type === "text" && stored.text) {
            parts.push({ text: stored.text });
          } else if (stored.type === "tool_call") {
            const part: Part = {
              functionCall: replayCall(stored.call),
            };
            const sig = stored.call.meta?.thoughtSignature;
            if (typeof sig === "string" && sig) part.thoughtSignature = sig;
            else if (!parts.some(p => p.functionCall)) part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
            parts.push(part);
          }
        }
      } else if (Array.isArray(m.parts)) {
        for (const stored of m.parts) {
          if (stored.type === "opaque" && stored.value && typeof stored.value === "object") {
            parts.push({ ...(stored.value as Part) });
          }
        }
      }
      const replayedText = m.role === "assistant" && parts.some((part) => typeof part.text === "string" && part.thought !== true);
      const replayedCalls = m.role === "assistant" && parts.some((part) => !!part.functionCall);
      if (m.content && !replayedText) parts.push({ text: m.content });
      if (m.role === "user" && m.attachments?.length) {
        for (const att of m.attachments) {
          if (!att.data || !att.mime) continue;
          if (att.name) parts.push({ text: `Attachment: ${att.name}` });
          parts.push({ inlineData: { mimeType: att.mime, data: att.data } });
        }
      }
      if (m.role === "assistant" && m.toolCalls?.length && !replayedCalls) {
        m.toolCalls.forEach((tc, i) => {
          const part: Part = { functionCall: replayCall(tc) };
          const sig = tc.meta?.thoughtSignature;
          if (typeof sig === "string" && sig) {
            part.thoughtSignature = sig;
          } else if (i === 0) {
            // Gemini 3 validates the first functionCall part in each step.
            part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
          }
          parts.push(part);
        });
      }
      if (parts.length) out.push({ role: m.role === "assistant" ? "model" : "user", parts });
    }
    return out;
  }

  private buildBody(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts: ChatOpts | undefined,
  ): { body: Record<string, unknown>; native: boolean; structured?: StructuredConstraintReport } {
    const native = this.useNativeTools(tools);
    const body: Record<string, unknown> = { contents: this.toContents(messages) };
    let systemText = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    if (!native && tools.length) {
      systemText = systemText
        ? systemText + "\n\n" + renderToolsPrompt(tools)
        : renderToolsPrompt(tools);
    }
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
    if (native) {
      body.tools = [{
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(t.parameters),
        })),
      }];
    }
    // Gemini 3.x explicitly recommends omitting sampling knobs. For older
    // models, pin the provider's calibrated 1.0 default and ignore legacy
    // low-temperature helper overrides.
    const generationConfig: Record<string, unknown> = {};
    if (!/^gemini-3(?:\.|-|$)/i.test(this.config.model)) {
      generationConfig.temperature = this.config.temperature ?? FRONTIER_DEFAULT_TEMPERATURE;
    }
    if (!this.config.useServerDefaults || opts?.maxTokens != null) {
      generationConfig.maxOutputTokens = opts?.maxTokens ?? 65536;
    }

    const canonicalReasoning = opts?.reasoning || normalizeReasoningConfig(undefined, {
      thinking: opts?.thinking !== undefined ? opts.thinking : this.config.thinking,
      reasoningEffort: opts?.reasoningEffort || this.config.reasoningEffort,
    });
    const resolution = this.resolveReasoning(canonicalReasoning);
    const thinkingOn = resolution.enabled;
    const nativeThinking = resolution.native.thinkingConfig;
    if (nativeThinking && typeof nativeThinking === "object") {
      generationConfig.thinkingConfig = {
        ...(nativeThinking as Record<string, unknown>),
        // generateContent only returns text parts marked `thought: true` when
        // thought summaries are explicitly requested. Never send this while
        // thinking is disabled (Gemini rejects that combination).
        ...(thinkingOn ? { includeThoughts: true } : {}),
      };
    }

    body.generationConfig = generationConfig;
    // Capability-gated constraint. Gemini's controlled generation lives in
    // generationConfig: `responseMimeType` (valid JSON) and, when the task schema
    // is inside Gemini's Schema subset, `responseSchema` (that shape). Tool
    // declarations carry no strict flag, so they are sent exactly as before.
    const structuredResolution = resolveStructuredOutput({
      provider: this.name,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
    });
    const toolStrict = decideStrictTools(tools, structuredResolution);
    const envelope = decideJsonEnvelope({
      wire: "gemini",
      resolution: structuredResolution,
      request: opts?.structured,
    });
    if (envelope.applied !== "none") {
      generationConfig.responseMimeType = "application/json";
      if (envelope.applied === "json_schema" && envelope.schema) {
        generationConfig.responseSchema = sanitizeGeminiSchema(envelope.schema);
      }
    }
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

  private fromResponse(data: Record<string, unknown>, tools: ToolSpec[], native: boolean, streamed = false): ChatResult {
    const candidate = (data.candidates as Array<Record<string, unknown>>)?.[0] ?? {};
    checkGeminiResponse(data, candidate);
    const parts = ((candidate.content as Record<string, unknown>)?.parts ?? []) as Part[];
    // Skip thought-only parts for the user-visible text; keep non-thought text.
    const text = parts
      .filter((p) => typeof p.text === "string" && p.thought !== true)
      .map((p) => String(p.text))
      .join("");
    const byIndex = new Map<number, ParsedToolCall>();
    const ids = new Set<string>();
    const capped = candidate.finishReason === "MAX_TOKENS";
    const interrupted = streamed && !capped && candidate.finishReason !== "STOP";
    let clippedHeader = false;
    for (const [index, part] of parts.entries()) {
      const fc = part.functionCall as Part | undefined;
      if ((capped || interrupted) && fc && (!fc.name || fc.partialArgs != null || fc.willContinue ||
          (typeof fc.id === "string" && ids.has(fc.id)))) {
        // There is no complete call to replay. Preserve the cap and the
        // failed action signal even if it ended before the function name.
        clippedHeader = true;
        continue;
      }
      const call = toolCallFromPart(part, "call_" + index, tools);
      if (!call) continue;
      if (ids.has(call.id)) throw new Error("Gemini returned duplicate function call IDs. No tools executed.");
      ids.add(call.id);
      byIndex.set(index, call);
    }
    const toolCalls = [...byIndex.values()];
    const usageMeta = (data.usageMetadata ?? {}) as Record<string, number>;
    const reasoningParts = parts.filter((part) => typeof part.text === "string" && part.thought === true);
    const reasoningText = reasoningParts.map((part) => String(part.text)).join("");
    const result: ChatResult = {
      text,
      toolCalls,
      usage: geminiUsageFromMeta(usageMeta),
      reasoningText: reasoningText || undefined,
      reasoningMeta: reasoningParts.length ? reasoningParts.map((part) => ({ ...part })) : undefined,
      parts: parts.map((part, index): ChatContentPart => {
        if (typeof part.text === "string" && part.thought === true) return { type: "reasoning", text: part.text, providerMeta: part };
        if (typeof part.text === "string") return { type: "text", text: part.text, providerMeta: part };
        const call = byIndex.get(index);
        if (call) {
          // A signature belongs only to its original Part, even when that
          // Part contains empty text. Never copy a sibling signature here.
          const fc = part.functionCall as Part;
          const nativePart = call.argumentError || typeof fc.args === "string"
            ? { ...part, functionCall: { ...fc, args: call.arguments } } : part;
          return { type: "tool_call", call, providerMeta: nativePart };
        }
        return { type: "opaque", value: part };
      }),
      providerMeta: { ...candidate, ...(candidate.finishReason ? { finish_reason: candidate.finishReason } : {}) },
      raw: { ...data, ...(candidate.finishReason ? { finish_reason: candidate.finishReason } : {}) },
    };
    if (!native && tools.length) {
      const parsed = parseToolCalls(text, tools.map((t) => t.name));
      result.text = parsed.residual;
      result.toolCalls = parsed.calls;
      result.textToolParse = { attempted: parsed.attempted, parseFailures: parsed.parseFailures };
    }
    if (interrupted && !result.toolCalls.length) {
      throw Object.assign(new Error("Gemini stream ended before finishReason. No tools executed."),
        { code: "CLASP_INCOMPLETE_STREAM" });
    }
    if ((result.toolCalls.length || clippedHeader) && (capped || interrupted)) {
      result.providerMeta = { ...candidate, finish_reason: capped ? "MAX_TOKENS" : "incomplete", incompleteToolCalls: true };
      for (const call of result.toolCalls) {
        call.argumentError ??= {
          message: "Gemini did not complete this tool turn (" + String(candidate.finishReason || "stream ended before finishReason") + ")",
          raw: JSON.stringify(call.arguments),
        };
      }
    }
    return result;
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts): Promise<ChatResult> {
    const { body, native, structured } = this.buildBody(messages, tools, opts);
    const data = (await withRetry(() =>
      postJson(
        this.endpoint("generateContent", false),
        {},
        body,
        opts?.signal,
        opts?.timeoutMs,
      ),
    )) as Record<string, unknown>;
    return GeminiProvider.withStructured(this.fromResponse(data, tools, native), structured);
  }

  async *streamChat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOpts,
  ): AsyncIterable<StreamEvent> {
    const { body, native, structured } = this.buildBody(messages, tools, opts);
    const parts: Part[] = [];
    let metadata: Part = {};
    let usageMetadata: Part | undefined;
    for await (const chunk of postSse(
      this.endpoint("streamGenerateContent", true),
      {},
      body,
      opts?.signal,
      opts?.timeoutMs,
    )) {
      const data = chunk as Part;
      if (data.usageMetadata) usageMetadata = data.usageMetadata as Part;
      const candidate = (data.candidates as Part[] | undefined)?.[0] ?? {};
      checkGeminiResponse(data, candidate);
      const { content, ...meta } = candidate;
      metadata = { ...metadata, ...meta };
      for (const part of ((content as Part | undefined)?.parts ?? []) as Part[]) {
        const index = parts.push(part) - 1;
        if (typeof part.text === "string" && part.text) {
          yield { type: part.thought === true ? "reasoning" : "token", text: part.text };
        } else if (part.functionCall) {
          const fc = part.functionCall as Part;
          const id = typeof fc.id === "string" && fc.id.trim() ? fc.id : "call_" + index;
          yield { type: "tool_progress", id, name: String(fc.name ?? ""),
            argumentCharacters: JSON.stringify(fc.args ?? {}).length };
        }
      }
    }
    // Parse once after the terminal event, using the same ordered Part mapping
    // and ID rules as non-streaming requests.
    let result = this.fromResponse({
      candidates: [{ ...metadata, content: { role: "model", parts } }], usageMetadata,
    }, tools, native, true);
    // Empty stream after tool turns is a known Gemini thinking/stream failure —
    // retry once with non-stream generateContent (real call, not a mock).
    if (!result.text.trim() && result.toolCalls.length === 0 && metadata.finishReason !== "MAX_TOKENS" && !opts?.signal?.aborted) {
      // The retry is its own generateContent request and carries its own report;
      // only a result that has none takes this stream's.
      result = await this.chat(messages, tools, opts);
    }
    yield { type: "result", result: result.structured ? result : GeminiProvider.withStructured(result, structured) };
  }
}

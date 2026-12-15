// Anthropic Messages API provider. Native tools, prompt caching via
// cache_control breakpoints (last system block + last tool), SSE streaming.

import { ProviderConfig } from "../config";
import { anthropicContent } from "./content";
import { normalizeReasoningConfig, type ReasoningConfig } from "../kernel/contracts";
import { postJson, postSse, withRetry } from "./http";
import { parseNativeToolArguments, parseToolCalls, renderToolsPrompt } from "./toolparse";
import {
  anthropicThinkingBudget,
  normalizeReasoningEffort,
  resolveNativeReasoning,
  resolveReasoningEffort,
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

type ContentBlock = Record<string, unknown>;

/** Cache accounting from an Anthropic usage block.
 *
 *  Anthropic reports three disjoint input counters: `input_tokens` (uncached),
 *  `cache_read_input_tokens` (served from cache) and
 *  `cache_creation_input_tokens` (written to cache at a premium). Only the first
 *  two are needed for a hit rate, but `cacheMiss` must include the write, because
 *  the reported race is "share of input tokens that were served from cache" and
 *  a written token was not served from cache. The run-level metric at
 *  `loop.ts` divides hit by (hit + miss), so getting this arithmetic wrong would
 *  quietly misreport the one number that shows whether the stable prefix holds. */
export function anthropicCacheCounters(usage: Record<string, unknown> | undefined): {
  cacheHit: number;
  cacheMiss: number;
} {
  const num = (value: unknown) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  };
  const cacheHit = num(usage?.cache_read_input_tokens);
  const cacheMiss = num(usage?.input_tokens) + num(usage?.cache_creation_input_tokens);
  return { cacheHit, cacheMiss };
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";

  constructor(private readonly config: ProviderConfig) {}

  capabilities(): ProviderCapabilities {
    // Explicit false disables; unset defaults on (Claude models are vision-capable).
    return {
      streaming: true,
      nativeTools: true,
      vision: this.config.vision !== false,
      contextWindow: this.config.contextWindow ?? 200_000,
      maxOutputTokens: 64_000,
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
    return (this.config.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    return {
      "x-api-key": this.config.apiKey ?? "",
      "anthropic-version": "2023-06-01",
    };
  }

  private useNativeTools(tools: ToolSpec[]): boolean {
    return (this.config.toolMode ?? "native") !== "text" && tools.length > 0;
  }

  /** System prompt as text blocks with a cache breakpoint on the last one. */
  private systemBlocks(messages: ChatMessage[], tools: ToolSpec[], native: boolean): ContentBlock[] {
    let text = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    if (!native && tools.length) {
      text = text ? text + "\n\n" + renderToolsPrompt(tools) : renderToolsPrompt(tools);
    }
    if (!text) return [];
    const blocks: ContentBlock[] = text.split(/\n{3,}/).map((t) => ({ type: "text", text: t }));
    // Ephemeral cache breakpoint: the system prefix is the stable, reusable part.
    blocks[blocks.length - 1].cache_control = { type: "ephemeral" };
    return blocks;
  }

  private toApiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const m of messages) {
      if (m.role === "system") continue; // handled by systemBlocks
      if (m.role === "tool") {
        // Tool results arrive as user-role tool_result blocks. Merge adjacent
        // ones into a single user message (Anthropic requires alternation).
        const block: ContentBlock = {
          type: "tool_result",
          tool_use_id: m.toolCallId,
          content: anthropicContent(m, this.capabilities().vision),
        };
        const prev = out[out.length - 1];
        if (prev && prev.role === "user" && Array.isArray(prev.content) &&
            (prev.content as ContentBlock[]).every((b) => b.type === "tool_result")) {
          (prev.content as ContentBlock[]).push(block);
        } else {
          out.push({ role: "user", content: [block] });
        }
        continue;
      }
      if (m.role === "assistant" && Array.isArray(m.parts) && m.parts.length) {
        const content: ContentBlock[] = [];
        for (const stored of m.parts) {
          const native = stored.type === "opaque" ? stored.value : stored.providerMeta;
          // Foreign Gemini parts have no block type. Fall back to the neutral
          // content rather than replaying another provider's wire or signatures.
          const blockType = (native as ContentBlock | undefined)?.type;
          if (typeof blockType === "string" && (stored.type === "opaque" ||
              ["text","thinking","redacted_thinking","tool_use"].includes(blockType))) {
            content.push({ ...(native as ContentBlock) });
            continue;
          }
          if (stored.type === "text" && stored.text) {
            content.push({ type: "text", text: stored.text });
          } else if (stored.type === "tool_call") {
            content.push({
              type: "tool_use",
              id: stored.call.id,
              name: stored.call.name,
              input: stored.call.arguments,
            });
          }
        }
        if (!content.some(b => b.type === "tool_use")) {
          for (const tc of m.toolCalls ?? []) {
            content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
          }
        }
        if (content.length || m.content) out.push({ role: "assistant", content: content.length ? content : m.content });
        continue;
      }
      if (m.role === "assistant" && (m.toolCalls?.length || m.reasoningMeta)) {
        const content: ContentBlock[] = [];
        // Preserve signed thinking blocks unmodified (required for tool-use + thinking).
        const metaBlocks = Array.isArray(m.reasoningMeta)
          ? (m.reasoningMeta as ContentBlock[])
          : [];
        for (const b of metaBlocks) {
          if (b && (b.type === "thinking" || b.type === "redacted_thinking")) {
            content.push({ ...b });
          }
        }
        if (m.content) content.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls ?? []) {
          content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
        }
        out.push({ role: "assistant", content: content.length ? content : m.content });
        continue;
      }
      if (m.role === "user" && (m.parts?.length || m.attachments?.length)) {
        out.push({ role: "user", content: anthropicContent(m, this.capabilities().vision) });
        continue;
      }
      const opaque = m.providerMeta && typeof m.providerMeta === "object" && !Array.isArray(m.providerMeta)
        ? m.providerMeta as Record<string, unknown>
        : {};
      const { finish_reason, incompleteToolCalls, ...replay } = opaque;
      out.push({ ...replay, role: m.role, content: m.content });
    }
    return out;
  }

  private buildBody(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts: ChatOpts | undefined,
    stream: boolean,
  ): { body: Record<string, unknown>; native: boolean; structured?: StructuredConstraintReport } {
    const native = this.useNativeTools(tools);
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: this.toApiMessages(messages),
      stream,
    };
    const system = this.systemBlocks(messages, tools, native);
    if (system.length) body.system = system;

    const canonicalReasoning = opts?.reasoning || normalizeReasoningConfig(undefined, {
      thinking: opts?.thinking !== undefined ? opts.thinking : this.config.thinking,
      reasoningEffort: opts?.reasoningEffort || this.config.reasoningEffort,
    });
    const resolution = this.resolveReasoning(canonicalReasoning);
    const thinkingOn = resolution.enabled;
    const effort = resolveReasoningEffort({
      callEffort: normalizeReasoningEffort(opts?.reasoningEffort),
      configEffort: normalizeReasoningEffort(this.config.reasoningEffort),
      thinking: thinkingOn,
    });

    // max_tokens is always required. Current Claude models own sampling;
    // non-default temperatures are rejected by newer families. Omission is
    // the provider-native representation of its calibrated default.
    // budget_tokens MUST be < max_tokens or the API rejects / the chain breaks.
    const thinkingBudget =
      thinkingOn && effort ? anthropicThinkingBudget(effort) : 0;
    const requested = opts?.maxTokens;
    body.max_tokens =
      typeof requested === "number" && Number.isFinite(requested)
        ? Math.max(requested, thinkingBudget ? thinkingBudget + 4096 : 4096)
        : thinkingBudget
          ? thinkingBudget + 8192
          : 8192;
    if (thinkingOn) {
      Object.assign(body, resolution.native);
      const thinking = body.thinking as Record<string, unknown> | undefined;
      if (thinking?.type === "enabled") {
        thinking.budget_tokens = Math.min(
          Number(thinking.budget_tokens || thinkingBudget),
          Number(body.max_tokens) - 1024,
        );
      }
    }
    delete body.temperature;

    if (native) {
      const apiTools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
      // Cache breakpoint on the last tool — the tool list is stable per run.
      if (apiTools.length) {
        (apiTools[apiTools.length - 1] as ContentBlock).cache_control = { type: "ephemeral" };
      }
      body.tools = apiTools;
    }
    // This adapter only emits constraints declared by CLASP's capability
    // table. Unknown or untested model/endpoint combinations remain opt-in.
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

  private finishCalls(result: ChatResult, tools: ToolSpec[], native: boolean, incomplete?: string): ChatResult {
    if (!native && tools.length) {
      const parsed = parseToolCalls(result.text, tools.map(t => t.name));
      result.text = parsed.residual;
      result.toolCalls = parsed.calls;
      result.textToolParse = { attempted: parsed.attempted, parseFailures: parsed.parseFailures };
    }
    const reason = (result.providerMeta as ContentBlock | undefined)?.stop_reason;
    const stopped = incomplete || (reason && reason !== (native ? "tool_use" : "end_turn") ? String(reason) : "");
    // Keep an interrupted tool turn as a rejected batch for the existing
    // correction loop. A partial prose answer has no call to carry that error.
    if (incomplete && !result.toolCalls.length &&
        !["max_tokens","model_context_window_exceeded","refusal"].includes(String(reason))) {
      throw Object.assign(new Error("Claude " + incomplete + ". No tools executed."),
        { code: "CLASP_INCOMPLETE_STREAM" });
    }
    const finish = reason === "model_context_window_exceeded" ? "max_tokens" :
      incomplete && reason !== "max_tokens" && reason !== "refusal" ? "incomplete" : reason;
    result.providerMeta = {
      ...(result.providerMeta as ContentBlock | undefined),
      ...(finish ? { finish_reason: finish } : {}),
      ...(stopped && result.toolCalls.length ? { incompleteToolCalls: true } : {}),
    };
    const ids = new Set<string>();
    for (const call of result.toolCalls) {
      if (ids.has(call.id) && !stopped) throw new Error("Claude returned duplicate tool IDs. No tools executed.");
      ids.add(call.id);
      if (stopped) call.argumentError ??= {
        message: "Claude did not complete this tool turn (" + stopped + ")",
        raw: JSON.stringify(call.arguments),
      };
    }
    return result;
  }

  private static readCall(block: ContentBlock, raw: unknown, reason?: unknown): ParsedToolCall {
    if (typeof block.name !== "string" || !block.name || typeof block.id !== "string" || !block.id) {
      if (reason === "max_tokens" || reason === "model_context_window_exceeded") {
        // A capped block may end in the header itself. It has no valid
        // identity to dispatch. The host can still regenerate this turn.
        return { id: String(block.id ?? ""), name: String(block.name ?? ""), arguments: {},
          argumentError: { message: "Claude reached its limit before completing the tool header.", raw: "" } };
      }
      throw new Error("Claude returned tool_use without an ID or name. No tools executed.");
    }
    return parseNativeToolArguments({
      provider: "anthropic", id: block.id, name: block.name,
      raw: Array.isArray(raw) ? JSON.stringify(raw) : raw,
    });
  }

  /** Collect thinking blocks + UI text from Anthropic content array. */
  private static extractThinking(content: ContentBlock[]): {
    reasoningText: string;
    reasoningMeta: ContentBlock[];
  } {
    const reasoningMeta: ContentBlock[] = [];
    const texts: string[] = [];
    for (const b of content) {
      if (b.type === "thinking" || b.type === "redacted_thinking") {
        reasoningMeta.push({ ...b });
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking) {
          texts.push(b.thinking);
        }
      }
    }
    return { reasoningText: texts.join("\n\n").trim(), reasoningMeta };
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts): Promise<ChatResult> {
    const { body, native, structured } = this.buildBody(messages, tools, opts, false);
    const data = (await withRetry(() =>
      postJson(
        `${this.baseUrl}/v1/messages`,
        this.headers(),
        body,
        opts?.signal,
        opts?.timeoutMs,
      ),
    )) as Record<string, unknown>;
    const content = (data.content ?? []) as ContentBlock[];
    const text = content
      .filter((b) => b.type === "text")
      .map((b) => String(b.text ?? ""))
      .join("");
    const { reasoningText, reasoningMeta } = AnthropicProvider.extractThinking(content);
    const toolCalls: ParsedToolCall[] = [];
    const usage = (data.usage ?? {}) as Record<string, number>;
    const orderedParts: ChatContentPart[] = content.map((block) => {
      if (block.type === "text") return { type: "text", text: String(block.text || ""), providerMeta: block };
      if (block.type === "thinking" || block.type === "redacted_thinking") {
        return { type: "reasoning", text: typeof block.thinking === "string" ? block.thinking : undefined, providerMeta: block };
      }
      if (block.type === "tool_use") {
        const call = AnthropicProvider.readCall(block, block.input, data.stop_reason);
        toolCalls.push(call);
        return { type: "tool_call", call, providerMeta: { ...block, input: call.arguments } };
      }
      return { type: "opaque", value: block };
    });
    return AnthropicProvider.withStructured(
      this.finishCalls(
        {
          text,
          toolCalls,
          reasoningText: reasoningText || undefined,
          reasoningMeta: reasoningMeta.length ? reasoningMeta : undefined,
          parts: orderedParts,
          providerMeta: { id: data.id, model: data.model, stop_reason: data.stop_reason },
          usage: {
            prompt: usage.input_tokens ?? 0,
            completion: usage.output_tokens ?? 0,
            ...anthropicCacheCounters(usage as Record<string, unknown>),
          },
          raw: data,
        },
        tools,
        native,
      ),
      structured,
    );
  }

  async *streamChat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    opts?: ChatOpts,
  ): AsyncIterable<StreamEvent> {
    const { body, native, structured } = this.buildBody(messages, tools, opts, true);
    let text = "";
    let messageStopped = false;
    const endedBlocks = new Set<number>();
    const thinkingByIndex = new Map<number, ContentBlock>();
    const toolBlocks = new Map<number, { id: string; name: string; inputJson: string }>();
    const nativeByIndex = new Map<number, ContentBlock>();
    let providerMeta: Record<string, unknown> | undefined;
    let usage = { prompt: 0, completion: 0, cacheHit: 0, cacheMiss: 0 };
    for await (const event of postSse(
      `${this.baseUrl}/v1/messages`,
      this.headers(),
      body,
      opts?.signal,
      opts?.timeoutMs,
    )) {
      const ev = event as Record<string, unknown>;
      const type = String(ev.type ?? "");
      if (type === "error" || ev.error) {
        const error = ev.error as ContentBlock | undefined;
        throw new Error("Claude stream error (" + String(error?.type || "unknown").slice(0, 80) + "). No tools executed.");
      } else if (type === "message_stop") {
        messageStopped = true;
      } else if (type === "content_block_stop") {
        endedBlocks.add(Number(ev.index));
      } else if (type === "message_start") {
        const msg = ev.message as Record<string, unknown> | undefined;
        if (msg) {
          providerMeta = {
            id: msg.id,
            model: msg.model,
            role: msg.role,
            stop_reason: msg.stop_reason,
            stop_sequence: msg.stop_sequence,
          };
        }
        const u = msg?.usage as Record<string, number> | undefined;
        if (u) {
          usage.prompt = u.input_tokens ?? 0;
          Object.assign(usage, anthropicCacheCounters(u as unknown as Record<string, unknown>));
        }
      } else if (type === "content_block_start") {
        const block = ev.content_block as Record<string, unknown> | undefined;
        const idx = Number(ev.index ?? 0);
        if (block) nativeByIndex.set(idx, { ...block });
        if (block?.type === "text" && typeof block.text === "string" && block.text) {
          text += block.text;
          yield { type: "token", text: block.text };
        } else if (block?.type === "tool_use") {
          if (toolBlocks.has(idx)) throw new Error("Claude repeated a tool block index. No tools executed.");
          toolBlocks.set(idx, {
            id: String(block.id ?? ""),
            name: String(block.name ?? ""),
            inputJson: "",
          });
          yield { type: "tool_progress", id: String(block.id ?? `call_${idx}`), name: String(block.name ?? ""), argumentCharacters: 0 };
        } else if (block?.type === "thinking" || block?.type === "redacted_thinking") {
          thinkingByIndex.set(idx, { ...block });
        }
      } else if (type === "content_block_delta") {
        const delta = ev.delta as Record<string, unknown> | undefined;
        const idx = Number(ev.index ?? 0);
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          const block = nativeByIndex.get(idx) ?? { type: "text", text: "" };
          block.text = String(block.text || "") + delta.text;
          nativeByIndex.set(idx, block);
          yield { type: "token", text: delta.text };
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          const prev = thinkingByIndex.get(idx) ?? { type: "thinking", thinking: "" };
          prev.thinking = String(prev.thinking ?? "") + delta.thinking;
          thinkingByIndex.set(idx, prev);
          nativeByIndex.set(idx, { ...prev });
          yield { type: "reasoning", text: delta.thinking };
        } else if (delta?.type === "signature_delta" && typeof delta.signature === "string") {
          const prev = thinkingByIndex.get(idx) ?? { type: "thinking", thinking: "" };
          prev.signature = String(prev.signature ?? "") + delta.signature;
          thinkingByIndex.set(idx, prev);
          nativeByIndex.set(idx, { ...prev });
        } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const slot = toolBlocks.get(idx);
          if (slot) {
            slot.inputJson += delta.partial_json;
            yield { type: "tool_progress", id: slot.id || `call_${idx}`, name: slot.name, argumentCharacters: slot.inputJson.length };
          }
        }
      } else if (type === "message_delta") {
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (delta) providerMeta = { ...(providerMeta || {}), ...delta };
        const u = ev.usage as Record<string, number> | undefined;
        if (u) usage.completion = u.output_tokens ?? 0;
      }
    }
    // Accept the completed initial input (including an intentional {}) when
    // there were no JSON fragments. A fragment always takes precedence.
    const callsByIndex = new Map<number, ParsedToolCall>();
    for (const [idx, slot] of [...toolBlocks.entries()].sort((a,b) => a[0] - b[0])) {
      const block = nativeByIndex.get(idx)!;
      callsByIndex.set(idx, AnthropicProvider.readCall(block, slot.inputJson || block.input, providerMeta?.stop_reason));
    }
    const toolCalls = [...callsByIndex.values()];
    const incomplete = !messageStopped ? "stream ended before message_stop"
      : [...toolBlocks.keys()].some(idx => !endedBlocks.has(idx)) ? "incomplete tool block" : undefined;
    const reasoningMeta = [...thinkingByIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, b]) => b);
    const reasoningText = reasoningMeta
      .filter((b) => b.type === "thinking" && typeof b.thinking === "string")
      .map((b) => String(b.thinking))
      .join("\n\n")
      .trim();
    const orderedParts: ChatContentPart[] = [...nativeByIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, block]) => {
        const call = callsByIndex.get(index);
        if (call) {
          const nativeBlock = { ...block, type: "tool_use", id: call.id, name: call.name, input: call.arguments };
          return { type: "tool_call" as const, call, providerMeta: nativeBlock };
        }
        if (block.type === "thinking" || block.type === "redacted_thinking") {
          return {
            type: "reasoning" as const,
            text: typeof block.thinking === "string" ? block.thinking : undefined,
            providerMeta: { ...block },
          };
        }
        if (block.type === "text") {
          return { type: "text" as const, text: String(block.text || ""), providerMeta: { ...block } };
        }
        return { type: "opaque" as const, value: { ...block } };
      });
    yield {
      type: "result",
      result: AnthropicProvider.withStructured(
        this.finishCalls(
          {
            text,
            toolCalls,
            usage,
            reasoningText: reasoningText || undefined,
            reasoningMeta: reasoningMeta.length ? reasoningMeta : undefined,
            parts: orderedParts,
            providerMeta,
            raw: { stop_reason: providerMeta?.stop_reason },
          },
          tools,
          native,
          incomplete,
        ),
        structured,
      ),
    };
  }
}

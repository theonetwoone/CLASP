/**
 * Compare consecutive completed local agent requests AFTER adapter conversion.
 * This is telemetry only. A matching request does not prove that the runtime
 * retained any KV state. No prompt, image, model path or fingerprint is logged.
 */
import { createHash } from "node:crypto";
import { estimateTokens, type ChatUsage, type ToolSpec } from "../providers/types";

function digest(value: string): string {
  return createHash("sha256").update(value, "utf16le").digest("hex");
}

interface MessageStamp {
  envelope: string;
  content: string;
  media?: string;
  tokens: number;
  systemChunks?: string[];
}

export interface NativePrefixSnapshot {
  settings: string;
  toolContract: string;
  nativeToolTokens: number;
  messages: MessageStamp[];
}

const SYSTEM_CHUNK_CHARS = 512;

function stampMessage(message: Record<string, unknown>): MessageStamp {
  const { content } = message;
  // Include tool ids/arguments, assistant reasoning and opaque replay fields
  // in the comparison. Omit provider-specific framing from our token estimate.
  const auxiliary = (typeof message.reasoning_content === "string" ? message.reasoning_content : "")
    + (message.tool_calls ? JSON.stringify(message.tool_calls) : "");
  const stamp: MessageStamp = {
    envelope: digest(JSON.stringify({ ...message, content: Array.isArray(content) ? "parts" : typeof content })),
    content: digest(typeof content === "string" ? content : Array.isArray(content) ? "" : JSON.stringify(content) ?? ""),
    tokens: estimateTokens(auxiliary),
  };
  if (typeof content === "string") {
    stamp.tokens += estimateTokens(content);
    // A changed suffix in a large system message must not hide a stable head.
    // Count only consecutive whole chunks up to the first changed chunk.
    if (message.role === "system" && content.length >= SYSTEM_CHUNK_CHARS) {
      stamp.systemChunks = [];
      for (let at = 0; at + SYSTEM_CHUNK_CHARS <= content.length; at += SYSTEM_CHUNK_CHARS) {
        stamp.systemChunks.push(digest(content.slice(at, at + SYSTEM_CHUNK_CHARS)));
      }
    }
  } else if (Array.isArray(content)) {
    const media: string[] = [];
    const parts = content.map((part, index) => {
      if (part?.type === "text" && typeof part.text === "string") {
        stamp.tokens += estimateTokens(part.text);
        return digest(JSON.stringify(part));
      }
      // Avoid serializing a potentially multi-megabyte data URL a second time.
      const compact = typeof part?.image_url?.url === "string"
        ? { ...part, image_url: { ...part.image_url, url: digest(part.image_url.url) } }
        : part;
      const hash = digest(JSON.stringify([index, compact]));
      media.push(hash);
      return hash;
    });
    stamp.content = digest(JSON.stringify(parts));
    // Never approximate image tokens from the size of the base64 encoding.
    if (media.length) stamp.media = digest(JSON.stringify(media));
  }
  return stamp;
}

/** Preserve actual schema/property order. Sorting could mask a changed template input. */
export function captureNativePrefix(
  body: Record<string, unknown>,
  endpoint: string,
  textTools: ToolSpec[] = [],
): NativePrefixSnapshot {
  // The streaming protocol and generated-token ceiling do not enter prefill.
  const { messages, tools, stream, stream_options, max_tokens, ...settings } = body;
  const toolWire = JSON.stringify(tools ?? textTools);
  return {
    settings: digest(JSON.stringify([endpoint, settings])),
    toolContract: digest((tools ? "native" : "text") + toolWire),
    nativeToolTokens: tools ? estimateTokens(toolWire) : 0,
    messages: Array.isArray(messages) ? messages.map(stampMessage) : [],
  };
}

interface PrefixTurn {
  provider: string;
  runtimeFingerprint?: string;
  receiverFingerprint?: string | null;
  contextWindow: number;
  plannedPrefixTokens: number;
}

interface CompletedTurn {
  receiver: string;
  wire: NativePrefixSnapshot;
}

type PrefixReason = "first-request" | "receiver-changed" | "tools-changed" | "settings-changed"
  | "media-changed" | "message-changed" | "extended" | "shortened" | "identical";

function comparePrefix(previous: CompletedTurn | undefined, current: CompletedTurn) {
  let estimatedPrefixTokens = 0;
  let matchedMessages = 0;
  const result = (reason: PrefixReason) => ({ reason, estimatedPrefixTokens, matchedMessages });
  if (!previous) return result("first-request");
  if (previous.receiver !== current.receiver) return result("receiver-changed");
  const a = previous.wire;
  const b = current.wire;
  // The template may insert native tools before any text. Changing them
  // invalidates our estimate, regardless of how much system text matches.
  if (a.toolContract !== b.toolContract) return result("tools-changed");
  if (a.settings !== b.settings) return result("settings-changed");
  for (const [index, next] of b.messages.entries()) {
    const prior = a.messages[index];
    if (!prior) return result("extended");
    if (prior.media !== next.media) return result("media-changed");
    if (prior.envelope !== next.envelope) return result("message-changed");
    if (prior.content !== next.content) {
      for (const [i, hash] of (next.systemChunks ?? []).entries()) {
        if (prior.systemChunks?.[i] !== hash) break;
        estimatedPrefixTokens += SYSTEM_CHUNK_CHARS / 4;
      }
      return result("message-changed");
    }
    matchedMessages++;
    estimatedPrefixTokens += next.tokens;
  }
  return result(a.messages.length === b.messages.length ? "identical" : "shortened");
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** One tracker per agent run. Abandoned attempts never become the comparison baseline. */
export class NativePrefixTracker {
  private previous?: CompletedTurn;

  begin({ plannedPrefixTokens, provider, runtimeFingerprint, receiverFingerprint, contextWindow }: PrefixTurn) {
    const receiver = digest(JSON.stringify([provider, runtimeFingerprint, receiverFingerprint, contextWindow]));
    let snapshot: NativePrefixSnapshot | undefined;
    let attempts = 0;
    let closed = false;
    return {
      capture: (wire: NativePrefixSnapshot | undefined) => {
        if (closed) return;
        attempts++;
        snapshot = wire;
      },
      complete: (usage: ChatUsage) => {
        if (closed) return;
        closed = true;
        if (!snapshot) {
          // A completed but unobservable request breaks the comparison chain.
          this.previous = undefined;
          return;
        }
        const current = { receiver, wire: snapshot };
        const match = comparePrefix(this.previous, current);
        this.previous = current;
        const prompt = counter(usage.prompt) && usage.prompt > 0 ? usage.prompt : null;
        const hit = prompt !== null && counter(usage.cacheHit) && usage.cacheHit <= prompt
          && (usage.cacheMiss === undefined || usage.cacheMiss === prompt - usage.cacheHit) ? usage.cacheHit : null;
        return {
          version: 1,
          attempts,
          plannedPrefixTokens,
          ...match,
          messageCount: snapshot.messages.length,
          // Separate estimates: template placement and projected media tokens
          // are unknown, so neither is added to the wire text estimate.
          nativeToolTokens: snapshot.nativeToolTokens,
          hasMedia: snapshot.messages.some(m => !!m.media),
          observedPromptTokens: prompt,
          observedCacheHitTokens: hit,
          observedCacheMissTokens: hit !== null && prompt !== null ? prompt - hit : null,
          observedHitRate: hit !== null && prompt !== null ? hit / prompt : null,
          observedMinusPlannedTokens: hit !== null ? hit - plannedPrefixTokens : null,
          observedMinusEstimatedTokens: hit !== null ? hit - match.estimatedPrefixTokens : null,
        };
      },
    };
  }
}

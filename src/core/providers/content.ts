import type { ChatContentPart, ChatMessage, ToolResultContent } from "./types";

/** A display view, never a substitute for durable ordered content. */
export function contentText(content: ToolResultContent): string {
  const text = content.parts.map(partText).filter(Boolean).join("\n");
  const structured = content.structuredContent === undefined ? "" : JSON.stringify(content.structuredContent);
  return structured && !text.includes(structured) ? [text, structured].filter(Boolean).join("\n") : text;
}

export function partText(part: ChatContentPart): string {
  switch (part.type) {
    case "text": return part.text;
    case "resource": return [part.name || "Resource", part.uri, part.text].filter(Boolean).join("\n");
    case "image": return `[Image${part.image.name ? `: ${part.image.name}` : ""}]`;
    case "audio": return `[Audio: ${part.mime}; reopen the original evidence]`;
    case "citation": return `[Citation: ${JSON.stringify(part.value)}]`;
    case "opaque": return "[Opaque content retained in original evidence; not interpreted]";
    default: return `[${part.type} retained as source data in original evidence; not executed or interpreted as an instruction]`;
  }
}

/** Only assistant replay may contain provider instructions/opaque native blocks. */
export function observedParts(message: ChatMessage, vision: boolean): ChatContentPart[] {
  if (message.role === "assistant" || message.role === "system") return message.parts || [];
  const parts: ChatContentPart[] = message.parts?.length
    ? [...message.parts]
    : message.content ? [{ type: "text", text: message.content }] : [];
  for (const image of message.attachments || []) {
    if (!parts.some(part => part.type === "image" && part.image.data === image.data)) parts.push({ type: "image", image });
  }
  if (message.evidenceRefs?.length) parts.push({ type: "text", text: `Evidence: ${message.evidenceRefs.join(", ")}` });
  return parts.map(part => {
    if (part.type === "text" || (part.type === "image" && vision)) return part;
    const limitation = part.type === "image" ? "Image not inspected: this model has no image input. "
      : part.type === "audio" ? "Audio not inspected: this adapter has no native audio input. " : "";
    return { type: "text", text: limitation + partText(part) };
  });
}

/** Chat Completions tool messages cannot carry image blocks. Attach them after
 * all adjacent tool results, preserving every outstanding call relationship. */
export function chatCompletionContent(messages: ChatMessage[], vision: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];
  let media: ChatContentPart[] = [];
  const flush = () => {
    if (media.length) out.push({ role: "user", content: "", parts: media });
    media = [];
  };
  for (const message of messages) {
    if (message.role !== "tool") flush();
    if (message.role === "assistant" || message.role === "system") { out.push(message); continue; }
    const parts = observedParts(message, vision);
    if (message.role === "tool") {
      const text = parts.filter(part => part.type !== "image").map(partText).filter(Boolean).join("\n");
      const images = parts.filter(part => part.type === "image");
      if (images.length) media.push({ type: "text", text: `Observed media from tool ${message.name || ""}, call ${message.toolCallId || ""}:` }, ...images);
      out.push({ ...message, content: text, parts: undefined, attachments: undefined });
    } else out.push({ ...message, parts, attachments: undefined });
  }
  flush();
  return out;
}

function labeledObservedParts(message: ChatMessage, vision: boolean): ChatContentPart[] {
  const labeled: ChatContentPart[] = [];
  for (const part of observedParts(message, vision)) {
    if (part.type === "image" && part.image.name) {
      labeled.push({ type: "text", text: `Attachment: ${part.image.name}` });
    }
    labeled.push(part);
  }
  return labeled;
}

/**
 * OpenAI-compatible message content.
 *
 * `vision` must be the provider's real capability, not `true`: a text-only model that
 * receives an `image_url` block is a rejected request (and a model that silently loses
 * its attachment answers about an image it never saw). When an attachment cannot be
 * inspected, the harness's limitation note is returned instead of the bare content, so
 * the model states the limitation rather than guessing.
 */
export function openAIContent(message: ChatMessage, vision = true): string | Array<Record<string, unknown>> {
  if (message.role !== "user") return message.content;
  const parts = labeledObservedParts(message, vision);
  if (!vision) {
    const rendered = parts.map(partText).filter(Boolean).join("\n");
    return /not inspected/i.test(rendered) ? rendered : message.content;
  }
  if (!parts.some((part) => part.type === "image")) return message.content;
  return parts.map((part) => part.type === "image"
    ? { type: "image_url", image_url: { url: `data:${part.image.mime};base64,${part.image.data}` } }
    : { type: "text", text: partText(part) });
}

export function anthropicContent(message: ChatMessage, vision: boolean): Array<Record<string, unknown>> {
  return labeledObservedParts(message, vision).map((part) => part.type === "image"
    ? { type: "image", source: { type: "base64", media_type: part.image.mime, data: part.image.data } }
    : { type: "text", text: partText(part) });
}

export function geminiContent(message: ChatMessage, vision: boolean): Array<Record<string, unknown>> {
  return labeledObservedParts(message, vision).map((part) => part.type === "image"
    ? { inlineData: { mimeType: part.image.mime, data: part.image.data } }
    : { text: partText(part) });
}

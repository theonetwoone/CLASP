import type { ChatMessage, ParsedToolCall } from "../providers/types";

const MISSING_TOOL_RESULT =
  "host: tool result was not retained after this assistant call; continue from remaining evidence";

function callId(call: ParsedToolCall, index: number): string {
  const id = String(call.id || "").trim();
  return id || `call_${index}`;
}

/**
 * Provider chat-completions require every assistant `tool_calls` id to be
 * answered by an immediately following tool message. Compaction, vision
 * attachments, and host notes can insert user/system turns in that gap and
 * trip HTTP 400 on DeepSeek/OpenAI-style APIs.
 *
 * Mechanical pairing only: pull matching tool results forward, synthesize
 * any missing ids, and delay other turns until the batch is complete.
 */
export function repairAssistantToolPairing(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    index += 1;
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      if (message.role === "tool") continue;
      out.push(message);
      continue;
    }
    const toolCalls = message.toolCalls.map((call, callIndex) => ({
      ...call,
      id: callId(call, callIndex),
    }));
    out.push({ ...message, toolCalls });
    const needed = new Set(toolCalls.map((call) => call.id));
    const found = new Map<string, ChatMessage>();
    const delayed: ChatMessage[] = [];
    while (index < messages.length) {
      const current = messages[index];
      if (current.role === "assistant") break;
      index += 1;
      if (current.role === "tool") {
        const id = String(current.toolCallId || "").trim();
        if (needed.has(id) && !found.has(id)) {
          found.set(id, { ...current, toolCallId: id });
        }
        continue;
      }
      delayed.push(current);
    }
    for (const call of toolCalls) {
      out.push(
        found.get(call.id) || {
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: MISSING_TOOL_RESULT,
        },
      );
    }
    out.push(...delayed);
  }
  return out;
}

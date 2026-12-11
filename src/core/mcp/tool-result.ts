import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../tools/registry";
import { partText } from "../providers/content";

/** Inverse of inbound MCP content mapping, preserving media on the headless bridge too. */
export function toMcpToolResult(result: Pick<ToolResult, "ok" | "output" | "error" | "content"> & { data?: unknown }): CallToolResult {
  if (!result.content) return { isError: !result.ok, content: [{ type: "text", text: result.error || result.output || "(empty result)" }],
    ...(result.data && typeof result.data === "object" && !Array.isArray(result.data) ? { structuredContent: result.data as Record<string, unknown> } : {}) };
  const content: CallToolResult["content"] = [];
  for (const part of result.content.parts) {
    if (part.type === "image") content.push({ type: "image", data: part.image.data, mimeType: part.image.mime });
    else if (part.type === "audio") content.push({ type: "audio", data: part.data, mimeType: part.mime });
    else if (part.type === "resource") {
      const original = (part.providerMeta as { original?: unknown } | undefined)?.original;
      const retained = CallToolResultSchema.safeParse({ content: [original] });
      if (retained.success) content.push(retained.data.content[0]);
      else if (part.text !== undefined) content.push({ type: "resource", resource: { uri: part.uri, text: part.text, mimeType: part.mime } });
      else content.push({ type: "resource_link", uri: part.uri, name: part.name || part.uri, mimeType: part.mime });
    } else content.push({ type: "text", text: partText(part) });
  }
  if (result.error) content.push({ type: "text", text: result.error });
  for (const ref of result.content.evidenceRefs) content.push({ type: "resource_link", uri: ref, name: "CLASP evidence", description: "Reopen through evidence_open in the originating CLASP run." });
  const structured = result.content.structuredContent;
  return { isError: !result.ok, content,
    ...(structured === undefined ? {} : { structuredContent: structured && typeof structured === "object" && !Array.isArray(structured) ? structured as Record<string, unknown> : { value: structured } }) };
}

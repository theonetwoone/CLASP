import { z } from "zod";
import type { ToolResultContent } from "./types";

const meta = { providerMeta: z.unknown().optional() };
const call = z.object({ id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()),
  argumentError: z.object({ message: z.string(), raw: z.string() }).optional(), meta: z.record(z.string(), z.unknown()).optional() });
export const ChatContentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), ...meta }),
  z.object({ type: z.literal("image"), image: z.object({ mime: z.string().min(1), data: z.string(), name: z.string().optional() }), ...meta }),
  z.object({ type: z.literal("audio"), mime: z.string().min(1), data: z.string(), ...meta }),
  z.object({ type: z.literal("resource"), uri: z.string().min(1), mime: z.string().optional(), name: z.string().optional(), text: z.string().optional(), ...meta }),
  z.object({ type: z.literal("reasoning"), text: z.string().optional(), providerMeta: z.unknown() }),
  z.object({ type: z.literal("tool_call"), call, ...meta }),
  z.object({ type: z.literal("tool_result"), toolCallId: z.string(), name: z.string().optional(), content: z.string(), ...meta }),
  z.object({ type: z.literal("citation"), value: z.unknown(), ...meta }),
  z.object({ type: z.literal("opaque"), value: z.unknown() }),
]);
export const ToolResultContentSchema: z.ZodType<ToolResultContent> = z.object({
  parts: z.array(ChatContentPartSchema),
  structuredContent: z.unknown().optional(),
  evidenceRefs: z.array(z.string()),
  interpretation: z.enum(["observation", "action-result", "proposal"]),
});

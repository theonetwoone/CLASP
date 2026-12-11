// hand_to_main — instruct front-door hands an enriched task pack to the main model.

import { Registry, ToolResult } from "./registry";

export const HAND_TO_MAIN_TOOL_NAME = "hand_to_main";

export interface HandToMainBag {
  enhancedTask: string;
  findings: string[];
  contextNotes: string;
  reason: string;
}

function cleanList(raw: unknown, max: number, itemMax: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item ?? "")
      .trim()
      .slice(0, itemMax);
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

export function parseHandToMainArgs(args: Record<string, unknown>): {
  bag?: HandToMainBag;
  error?: string;
} {
  const enhancedTask = String(args.enhancedTask ?? args.enhanced_task ?? "")
    .trim()
    .slice(0, 12_000);
  if (!enhancedTask) return { error: "enhancedTask is required" };
  const reason = String(args.reason ?? "")
    .trim()
    .slice(0, 2_000);
  const contextNotes = String(args.contextNotes ?? args.context_notes ?? "")
    .trim()
    .slice(0, 8_000);
  return {
    bag: {
      enhancedTask,
      findings: cleanList(args.findings, 32, 800),
      contextNotes,
      reason: reason || "needs main model",
    },
  };
}

/**
 * Register hand_to_main. Only for instruct front-door runs.
 * onHandoff stores the bag; the agent loop treats a successful call as stopReason=handoff.
 */
export function registerHandToMainTool(
  registry: Registry,
  onHandoff: (bag: HandToMainBag) => void,
): void {
  registry.register({
    name: HAND_TO_MAIN_TOOL_NAME,
    description:
      "Hand this ask to the main (stronger) model with an enriched task pack. " +
      "Use when you are unsure, the work needs heavy reasoning, large delivery, deep debug, or substantial UI/build. " +
      "Prefer finish yourself for quick answers, light look-around, and small confident tool work. " +
      "Do not call finish after this — handoff ends your turn.",
    parameters: {
      type: "object",
      properties: {
        enhancedTask: {
          type: "string",
          description:
            "Clear task for the main model: original intent plus what you learned (paths, constraints, next steps).",
        },
        findings: {
          type: "array",
          items: { type: "string" },
          description: "Concrete evidence lines (paths, symbols, quotes) for the main model.",
        },
        contextNotes: {
          type: "string",
          description: "Optional surrounding context / directory map / pitfalls.",
        },
        reason: {
          type: "string",
          description: "Why you are handing off (limits / uncertainty / heavy work).",
        },
      },
      required: ["enhancedTask"],
    },
    handler: async (args): Promise<ToolResult> => {
      const parsed = parseHandToMainArgs(args);
      if (!parsed.bag) {
        return { ok: false, output: "", error: parsed.error || "invalid handoff" };
      }
      onHandoff(parsed.bag);
      return {
        ok: true,
        output:
          "Handoff accepted — main model will continue with your enhanced task. " +
          "Do not call other tools.",
        data: { handoff: true, findingCount: parsed.bag.findings.length },
      };
    },
    toolsets: ["core"],
    mutates: false,
  });
}

/** Sticky prepend for the main model after instruct front-door handoff. */
export function formatFrontHandoffSticky(
  originalAsk: string,
  bag: HandToMainBag,
): string {
  const lines = [
    "## INSTRUCT FRONT HANDOFF",
    "The instruct front-door looked first and handed this run to you.",
    "",
    "### Original user ask",
    originalAsk.trim() || "(empty)",
    "",
    "### Why handoff",
    bag.reason || "(unspecified)",
  ];
  if (bag.findings.length) {
    lines.push("", "### Findings", ...bag.findings.map((f) => `- ${f}`));
  }
  if (bag.contextNotes.trim()) {
    lines.push("", "### Context notes", bag.contextNotes.trim());
  }
  lines.push(
    "",
    "Honor the enhanced task as the working ask. Do not redo trivial look-around the front already covered unless evidence is missing.",
  );
  return lines.join("\n");
}

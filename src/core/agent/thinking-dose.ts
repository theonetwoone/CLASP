// Soft brain judgment: whether this local turn needs model thinking / CoT.
// Criterion-first — no greeting regex or keyword schemas.

import type { Provider } from "../providers/types";

export type ThinkingDose = "off" | "on";

const SYSTEM = `You decide whether this local LLM turn should enable chain-of-thought / thinking mode.

Return ONLY JSON: {"thinking":"on"|"off","rationale":"one short sentence"}

Criteria:
- off: trivial greetings, acknowledgements, one-line factual answers, or tasks that need no deliberation.
- on: coding, multi-step plans, tool use, research, debugging, design, or anything where rushing would hurt quality.
Prefer off when uncertain only if the ask is clearly trivial; otherwise on.`;

/**
 * Ask the live provider (no tools) for a thinking dose.
 * On parse/provider failure → "on" (prefer quality over rushing).
 */
export async function judgeThinkingDose(opts: {
  provider: Provider;
  task: string;
  signal?: AbortSignal;
}): Promise<{ dose: ThinkingDose; rationale: string; usedModel: boolean }> {
  const task = String(opts.task || "").trim().slice(0, 4000);
  if (!task) {
    return { dose: "off", rationale: "empty task", usedModel: false };
  }
  try {
    const res = await opts.provider.chat(
      [
        { role: "system", content: SYSTEM },
        { role: "user", content: task },
      ],
      [],
      {
        signal: opts.signal,
        reasoning: { level: "off", guidance: "" },
        maxTokens: 120,
        // Local: no hard timeout; cloud judges still get a modest bound via default.
        timeoutMs: opts.provider.name === "llamacpp" || opts.provider.name === "ninfer" ? 0 : 60_000,
      },
    );
    const text = String(res.text || "").trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { dose: "on", rationale: "unparsed judge output → thinking on", usedModel: true };
    }
    const parsed = JSON.parse(jsonMatch[0]!) as { thinking?: string; rationale?: string };
    const raw = String(parsed.thinking || "").toLowerCase();
    const dose: ThinkingDose = raw === "off" ? "off" : "on";
    return {
      dose,
      rationale: String(parsed.rationale || "").slice(0, 200) || `thinking ${dose}`,
      usedModel: true,
    };
  } catch (err) {
    return {
      dose: "on",
      rationale: `judge failed (${err instanceof Error ? err.message : String(err)}) → thinking on`,
      usedModel: false,
    };
  }
}

export function resolveLlamaThinkingMode(
  mode: unknown,
  thinkingFlag: unknown,
): "auto" | "on" | "off" {
  const m = String(mode || "").toLowerCase().trim();
  if (m === "auto" || m === "on" || m === "off") return m;
  // Legacy: explicit thinking boolean without mode → on/off pin.
  if (thinkingFlag === true) return "on";
  if (thinkingFlag === false) return "off";
  return "auto";
}

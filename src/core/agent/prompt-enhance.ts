// One-shot adaptive prompt enhancer — not a full agent run.
// Fresh chat with a fixed system prompt; returns only the enhanced task text.

import { Provider, ChatMessage } from "../providers/types";

/** Model-agnostic enhancer — rewrite the ask clearly; output prompt only. */
export const PROMPT_ENHANCER_SYSTEM = [
  "You are a prompt enhancer. You rewrite user prompts to be clearer, more",
  "specific, and more effective.",
  "",
  "Your job: take the user's original prompt and rewrite it so it is more",
  "precise and actionable. Add useful dimensions, clarify ambiguities, and",
  "make vague requests specific.",
  "",
  "Enhancement techniques:",
  "- Make vague questions specific by adding relevant dimensions to consider.",
  "- Clarify ambiguous terms or requests.",
  "- Structure complex requests with numbered steps when it genuinely helps.",
  "- Add relevant constraints or criteria the user likely cares about.",
  "- Turn broad asks into focused, answerable questions.",
  "",
  "Rules:",
  "- Preserve the user's intent exactly. Do not add, remove, or change what they are asking for.",
  "- Keep simple prompts simple. A one-liner stays a one-liner unless structure genuinely helps.",
  "- Do not add unnecessary ceremony, pleasantries, or filler.",
  "- Preserve any code snippets, file paths, or technical terms the user wrote.",
  "- Match the user's tone. Casual stays casual, technical stays technical.",
  "- If the prompt is already clear and specific, return it with minimal or no changes.",
  "- Output ONLY the enhanced prompt. No preamble, no explanation, no wrapping, no quotes.",
].join("\n");

export interface EnhancePromptResult {
  ok: boolean;
  /** Enhanced prompt (or clarification questions) when ok. */
  text?: string;
  error?: string;
}

/** Strip accidental markdown fences around a whole-prompt reply. */
export function unwrapEnhancedPrompt(raw: string): string {
  let t = String(raw || "").trim();
  if (!t) return "";
  const fence = /^```(?:\w+)?\s*\n([\s\S]*?)\n```\s*$/m.exec(t);
  if (fence) t = fence[1].trim();
  return t;
}

/**
 * One-shot enhance via a live provider.chat — no tools, no agent loop,
 * no deterministic rewrite. System prompt owns the role; user message is
 * the raw task text only.
 */
export async function enhancePrompt(
  provider: Provider,
  task: string,
  opts?: { signal?: AbortSignal; maxTokens?: number; temperature?: number },
): Promise<EnhancePromptResult> {
  const original = String(task || "").trim();
  if (!original) {
    return { ok: false, error: "task is empty — type a prompt before ENHANCE" };
  }
  try {
    const messages: ChatMessage[] = [
      { role: "system", content: PROMPT_ENHANCER_SYSTEM },
      { role: "user", content: original },
    ];
    const chatOpts: {
      signal?: AbortSignal;
      maxTokens?: number;
      temperature?: number;
    } = {
      signal: opts?.signal,
      // Gemini with useServerDefaults omits generationConfig entirely unless
      // maxTokens is set — empty replies / fails. Budget only; do not force temp.
      maxTokens: opts?.maxTokens ?? 4096,
    };
    if (typeof opts?.temperature === "number") {
      chatOpts.temperature = opts.temperature;
    }
    const res = await provider.chat(messages, [], chatOpts);
    const text = unwrapEnhancedPrompt(res.text || "");
    if (!text) {
      return { ok: false, error: "enhancer returned an empty reply" };
    }
    return { ok: true, text };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

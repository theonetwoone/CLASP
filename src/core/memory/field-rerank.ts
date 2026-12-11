// Field retrieve selection — deterministic high-recall pool first; the model
// owns final semantic selection/order when available. Heuristics are fallback.

import {
  BrainJudgmentMode,
  parseJsonObject,
  shouldBrainJudge,
} from "../agent/brain-judgment";
import { ChatMessage, Provider } from "../providers/types";

export interface FieldRerankCandidate {
  id: string;
  title: string;
  trigger: string;
  essence: string;
}

export interface FieldRerankResult {
  ids: string[];
  usedModel: boolean;
  rationale: string;
}

const RERANK_SYSTEM = [
  "You are CLASP's memory field selector and re-ranker.",
  "Given a query and candidate capsules (id + title + trigger + essence),",
  "return ONLY JSON: { selectedIds: string[], rationale: string }",
  "selectedIds is the useful subset in best-first order.",
  "A capsule may be selected when it materially helps ONE important subproblem; it does not need to solve the whole query.",
  "Return [] only when every candidate is merely incidental keyword overlap or would mislead the task.",
  "Do not invent ids. Prefer semantic relevance over shared keywords alone.",
].join("\n");

const TOP_K = 12;

export async function rerankFieldCandidates(opts: {
  provider?: Provider | null;
  mode: BrainJudgmentMode;
  query: string;
  candidates: FieldRerankCandidate[];
  signal?: AbortSignal;
}): Promise<FieldRerankResult> {
  const ids = opts.candidates.map((c) => c.id);
  const fallback: FieldRerankResult = {
    ids,
    usedModel: false,
    rationale: "bag-of-words order",
  };
  if (!shouldBrainJudge(opts.mode) || !opts.provider || ids.length < 1) {
    return fallback;
  }
  const slice = opts.candidates.slice(0, TOP_K);
  try {
    const payload = slice.map((c) => ({
      id: c.id,
      title: c.title.slice(0, 120),
      trigger: c.trigger.slice(0, 160),
      essence: c.essence.slice(0, 240),
    }));
    const messages: ChatMessage[] = [
      { role: "system", content: RERANK_SYSTEM },
      {
        role: "user",
        content: `Query: ${opts.query}\n\nCandidates:\n${JSON.stringify(payload, null, 0)}`,
      },
    ];
    const result = await opts.provider.chat(messages, [], {
      signal: opts.signal,
      reasoning: { level: "off", guidance: "" },
      maxTokens: 800,
      timeoutMs: opts.provider.name === "llamacpp" ? 20_000 : 45_000,
    });
    const parsed = parseJsonObject(result.text);
    if (!parsed) {
      const preview = String(result.text || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      return {
        ...fallback,
        rationale: preview
          ? `model selector returned non-JSON: ${preview}`
          : "model selector returned an empty response",
      };
    }
    // orderedIds is accepted for compatibility with older providers/tests, but
    // unlike the old contract the model is not forced to keep irrelevant ids.
    const selectedRaw = Array.isArray(parsed.selectedIds)
      ? parsed.selectedIds.map((x) => String(x))
      : Array.isArray(parsed.orderedIds)
        ? parsed.orderedIds.map((x) => String(x))
        : null;
    if (selectedRaw === null) {
      return {
        ...fallback,
        rationale: "model selector JSON omitted selectedIds",
      };
    }
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const id of selectedRaw) {
      if (ids.includes(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    return {
      ids: ordered,
      usedModel: true,
      rationale: String(parsed.rationale || "").trim() || "model re-rank",
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...fallback,
      rationale: `model selector failed: ${message.replace(/\s+/g, " ").slice(0, 240)}`,
    };
  }
}

/** Reorder ranked nodes by preferOrder ids (unknown ids keep relative BoW order at end). */
export function applyPreferOrder<T extends { capsule: { id: string } }>(
  ranked: T[],
  preferOrder: string[] | undefined,
): T[] {
  if (!preferOrder?.length) return ranked;
  const byId = new Map(ranked.map((n) => [n.capsule.id, n]));
  const out: T[] = [];
  const used = new Set<string>();
  for (const id of preferOrder) {
    const n = byId.get(id);
    if (n && !used.has(id)) {
      out.push(n);
      used.add(id);
    }
  }
  for (const n of ranked) {
    if (!used.has(n.capsule.id)) out.push(n);
  }
  return out;
}

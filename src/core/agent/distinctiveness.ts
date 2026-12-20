/**
 * THE DISTINCTIVENESS VERDICT (final-push §5a, P0-2).
 *
 * Every judge in the completion stack is refusal-shaped: it looks for a defect and says nothing
 * when it finds none, so a delivery that is competent and interchangeable reads exactly like one
 * that is specific. `judgeCraft`/`applyCraftTasteGate` — the only positive verdicts the tree has —
 * had no production caller, and `standards.ts` states a bar with nothing behind it.
 *
 * This is the missing question, asked once and recorded verbatim:
 *
 *     what would be lost if this delivery were replaced by a generic template?
 *
 * Two rules make it evidence rather than decoration:
 *
 *   · the ANSWER is the model's and is stored as it came back. Nothing here keyword-matches it,
 *     scores it, or decides what "generic" means — a word list would be the harness pretending to
 *     judge taste, which is exactly what the audit removed elsewhere in this tree.
 *   · EMPTINESS is the only thing the host measures, because that is a fact about the answer
 *     rather than a judgement of it: an empty answer is recorded as empty so a run cannot be
 *     reported as having said something distinctive when it said nothing.
 *
 * It never refuses a finish. A verdict that can only refuse is a gate, and this phase adds none.
 */

import type { Provider } from "../providers/types";

export const DISTINCTIVENESS_QUESTION =
  "What would be lost if this delivery were replaced by a generic template? Name the specific decisions, constraints or observations that only this work has; if there are none, say so plainly.";

export interface DistinctivenessVerdict {
  /** The question exactly as it was asked, so a reader can tell what the answer answers. */
  question: string;
  /** The answer, verbatim and bounded. Never rewritten, never scored here. */
  answer: string;
  /** The host's one measurement: did the run answer at all? */
  empty: boolean;
  /** False when no provider was available; the reason says so rather than implying an answer. */
  asked: boolean;
  reason?: string;
}

/**
 * Ask the question, or report why it was not asked.
 *
 * A provider failure is not a verdict: it is recorded as `asked: false` with the reason, so
 * "the run said nothing distinctive" and "the question was never put to it" stay different facts.
 */
export async function askDistinctiveness(opts: {
  provider: Provider | null | undefined;
  task: string;
  summary?: string;
  /** Bounded so a long delivery cannot turn one question into a second completion. */
  artifactText?: string;
  signal?: AbortSignal;
}): Promise<DistinctivenessVerdict> {
  const cancelled = (): DistinctivenessVerdict => ({
    question: DISTINCTIVENESS_QUESTION, answer: "", empty: true, asked: false,
    reason: "The run was cancelled before the review finished.",
  });
  if (opts.signal?.aborted) return cancelled();
  const provider = opts.provider;
  if (!provider || typeof provider.chat !== "function") {
    return { question: DISTINCTIVENESS_QUESTION, answer: "", empty: true, asked: false, reason: "no provider configured" };
  }
  try {
    const response = await provider.chat(
      [
        { role: "system", content: "You judge craft, not compliance. Answer the question in at most four sentences. Do not restate the task. If the work is interchangeable with a generic template, say that plainly and name what a template would have produced instead." },
        {
          role: "user",
          content: [
            `TASK:\n${String(opts.task || "").slice(0, 4_000)}`,
            `WHAT THE RUN SAYS IT DELIVERED:\n${String(opts.summary || "(none)").slice(0, 2_000)}`,
            opts.artifactText ? `DELIVERED CONTENT (bounded):\n${String(opts.artifactText).slice(0, 6_000)}` : "",
            `QUESTION (answer this one):\n${DISTINCTIVENESS_QUESTION}`,
          ].filter(Boolean).join("\n\n"),
        },
      ],
      [],
      { signal: opts.signal, maxTokens: 400, reasoning: { level: "off", guidance: "" } },
    );
    if (opts.signal?.aborted) return cancelled();
    const answer = String(response.text || "").trim().slice(0, 2_000);
    return {
      question: DISTINCTIVENESS_QUESTION,
      answer,
      empty: answer.length === 0,
      asked: true,
      ...(answer.length === 0 ? { reason: "the model returned an empty answer" } : {}),
    };
  } catch (error) {
    if (opts.signal?.aborted) return cancelled();
    return {
      question: DISTINCTIVENESS_QUESTION,
      answer: "",
      empty: true,
      asked: false,
      reason: `distinctiveness question failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

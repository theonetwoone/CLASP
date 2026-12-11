// ask_child — the head's way back into a child that is no longer running.
//
// A delegated package used to be one-shot: `delegate_tasks` returned a summary and the run
// directory on disk became unreachable. This tool addresses that child by handle and gets
// an answer out of its own compacted bands, at a stated price, with a hard cap.
//
// The tool itself owns no policy: the host supplies `ctx.askChild`, which resolves the
// handle, admits the ask through the governor, and states which tier paid for it. What
// lives here is the model-facing contract — the argument shape, the refusal text, and the
// output that tells the head what was served, what is still available, and what it cost.

import { Registry, type AskChildRequest, type AskChildResult, type ToolResult } from "./registry";
import {
  ASK_CHILD_FETCH_MIN_TOKENS,
  ASK_CHILD_FETCH_MAX_TOKENS,
  ASK_CHILD_MAX_TOKENS,
  ASK_CHILD_MIN_TOKENS,
} from "../agent/depth-handle";

const MAX_QUESTION_CHARS = 2_000;

function clean(value: unknown, max: number): string {
  return String(value ?? "").trim().slice(0, max);
}

export function parseAskChildArgs(raw: Record<string, unknown>): {
  request?: AskChildRequest;
  error?: string;
} {
  // `runId` is accepted as the same thing as `child`: the durable address IS the child's run
  // id, and a caller that names it that way should not have to learn a second word for it.
  const child = clean(raw.child ?? raw.runId, 200);
  if (!child) {
    return {
      error:
        "child is required: use the handle a package receipt carried (`child:<runId>`), the child's " +
        "run id (the `runId` argument is the same thing), a unique suffix of one, or `latest`",
    };
  }
  const question = clean(raw.question, MAX_QUESTION_CHARS);
  if (!question) return { error: "question is required — ask the one thing you need to decide" };
  const budgetRaw = raw.budget;
  const budget =
    budgetRaw === undefined || budgetRaw === null || budgetRaw === ""
      ? undefined
      : Math.floor(Number(budgetRaw));
  if (budget !== undefined && (!Number.isFinite(budget) || budget <= 0)) {
    return { error: "budget must be a positive integer number of tokens when given" };
  }
  return {
    request: {
      child,
      question,
      ...(budget === undefined ? {} : { budget }),
      ...(raw.allowFetch === true ? { allowFetch: true } : {}),
    },
  };
}

function renderAnswer(result: AskChildResult): string {
  const tier =
    result.tier === "fetch"
      ? `re-fetch tier (read-only tools, ${result.toolCalls ?? 0} read(s))`
      : "bands tier (no tools, one bounded call)";
  const deeper = result.bandsAvailable.filter((band) => !result.bandsUsed.includes(band));
  const lines = [
    `ASK ${result.handle} — ${tier}`,
    result.answer || "(the child returned no answer text)",
    "",
    `confidence: ${result.confidence} (${result.confidenceBasis}) — computed by the host from the package's acceptance and its pins, not from this answer's wording`,
    `bands served: ${result.bandsUsed.join(", ") || "(none)"}`,
    deeper.length
      ? `bands this ask did not serve: ${deeper.join(", ")} — ask again only if the answer says it needs them`
      : "bands this ask did not serve: none",
    ...(result.evidenceRefs.length
      ? [`exact pins (reopen with evidence_open, no model call): ${result.evidenceRefs.slice(0, 6).join(", ")}`]
      : []),
    ...(result.openQuestions.length
      ? [`the package's own open questions: ${result.openQuestions.join(" · ")}`]
      : []),
    `tokens: ${result.tokens.toLocaleString()}${result.note ? ` · ${result.note}` : ""}`,
    ...(result.stoppedReading ? [`reading stopped: ${result.stoppedReading}`] : []),
    result.tier === "fetch"
      ? "Read-only: this call re-read the package's own units through read-only tools and changed nothing."
      : "Read-only: this call served the child its own bands and read nothing from the workspace.",
  ];
  return lines.join("\n");
}

export function registerAskChildTools(registry: Registry): void {
  registry.register({
    name: "ask_child",
    description:
      "Ask a delegated child a follow-up question and get the answer from its own compacted bands " +
      "(B0 cue, B1 grasp, B2 enact, B3 calibration, E exact pins) — the child is not re-run and its " +
      "transcript is never re-sent. Use it when a package's receipt is not enough to check a claim that " +
      "decides your next action. By default the answer costs one bounded call with NO tools and no new " +
      "reading; set allowFetch=true only when the answer must come from re-reading the child's own units, " +
      "which is a higher price point the host may refuse. Every ask is governed (per-ask allowance, " +
      "per-child limit, per-run ceiling) and a refusal names the arithmetic. " +
      "For the raw body, use evidence_open on a pin from the receipt — that costs no model call.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        child: {
          type: "string",
          description:
            "The handle from a package receipt (`child:<runId>`). A bare run id, a unique suffix of one, " +
            "or `latest` also resolve; anything ambiguous is refused with the candidates listed.",
        },
        runId: {
          type: "string",
          description:
            "The child's run id — the same address as `child`, for callers that name it that way. " +
            "Either field is enough; `child` wins when both are given.",
        },
        question: {
          type: "string",
          description:
            "The one thing you need. It is answered from the bands the host selects for it, so name the " +
            "unit, the exact value, or the claim you are checking rather than asking for a summary.",
        },
        budget: {
          type: "integer",
          minimum: ASK_CHILD_MIN_TOKENS,
          maximum: ASK_CHILD_FETCH_MAX_TOKENS,
          description:
            `Token allowance for this ask, bounding input AND output. Bands tier clamps to ` +
            `${ASK_CHILD_MIN_TOKENS}-${ASK_CHILD_MAX_TOKENS} (default 4000); allowFetch=true clamps to ` +
            `${ASK_CHILD_FETCH_MIN_TOKENS}-${ASK_CHILD_FETCH_MAX_TOKENS}. Omit for the tier default.`,
        },
        allowFetch: {
          type: "boolean",
          description:
            "Grant read-only re-reading of the child's own units for this ask (read/unzip/search/pin tools " +
            "only, no network, no shell, no writes). Default false: bands only, cheapest, no new fetches.",
        },
      },
      required: ["question"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      if (!ctx.askChild) {
        return {
          ok: false,
          output: "",
          error:
            "query-back is unavailable in this host or from a delegated child: the package receipts and " +
            "their exact pins are still yours to use",
        };
      }
      const parsed = parseAskChildArgs(args);
      if (!parsed.request) return { ok: false, output: "", error: parsed.error };
      const result = await ctx.askChild(parsed.request);
      if (!result.ok) {
        const reason = result.refused || result.error || "the query-back did not produce an answer";
        return {
          ok: false,
          output: `query-back refused: ${reason}`,
          error: reason,
          data: {
            handle: result.handle,
            refused: result.refused,
            tier: result.tier,
            confidence: result.confidence,
          },
        };
      }
      return {
        ok: true,
        output: renderAnswer(result),
        data: {
          handle: result.handle,
          tier: result.tier,
          confidence: result.confidence,
          bandsUsed: result.bandsUsed,
          bandsAvailable: result.bandsAvailable,
          evidenceRefs: result.evidenceRefs,
          openQuestions: result.openQuestions,
          tokens: result.tokens,
          toolCalls: result.toolCalls ?? 0,
          stoppedReading: result.stoppedReading,
        },
      };
    },
    toolsets: ["core"],
    tier: "read",
  });
}

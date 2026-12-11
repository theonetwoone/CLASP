// Run spend accounting — what a run dispatched, what came back, and what it cost.
//
// WHY THIS EXISTS
//
// MEASURED (final-push program §2, M6): 596 of 1,402 provider calls in the recorded
// corpus (42.5%) have a `model.requested` row and no `model.completed` row. The ledger
// wrote the request BEFORE the call and the result only after it returned, so every
// killed, aborted, timed-out or crashed call left spend the harness could not attribute
// to anything — 54% of all recorded spend sits in runs with no outcome at all.
//
// The fix is not "write fewer rows": a call that never returns is a fact. The fix is that
// the dispatch row now carries everything needed to attribute it anyway — a stable
// `callId`, the purpose, and a token estimate computed from the exact request about to be
// sent. A matching `model.completed` row carries the same `callId` and reconciles it.
// What is left in `unreconciled` is the honest list of calls whose result never arrived,
// each with its estimate attached, instead of a count of anonymous requests.
//
// Doctrine, same as `providers/cost.ts`: no silent fallback. A provider with no published
// price is `priced: false` WITH the reason, never a guessed number.

import { estimateRunCost, type RunCostEstimate } from "../providers/cost";

/** One provider call whose result row never arrived. */
export interface UnreconciledCall {
  callId: string;
  purpose: string;
  /** Input tokens estimated from the request itself, at dispatch time. */
  estimatedInputTokens: number;
  dispatchedAt: string;
}

export interface CallReconciliation {
  /** Distinct calls the ledger says were dispatched (by `callId`). */
  dispatched: number;
  /** Dispatched calls with a matching `model.completed` row. */
  completed: number;
  /** Completion rows whose dispatch row is outside this window (callId never dispatched here). */
  completedUnmatched: number;
  /** Dispatch rows with no `callId` — they cannot be reconciled to a result. */
  anonymousDispatched: number;
  /** Completion rows with no `callId` (legacy or un-instrumented call sites). */
  anonymousCompleted: number;
  /** Dispatched calls still waiting for a result row. */
  unreconciled: UnreconciledCall[];
  /** Sum of the estimates carried by `unreconciled`. */
  estimatedUnreconciledInputTokens: number;
}

export interface AgentSpendTokens {
  prompt: number;
  completion: number;
  cacheHit: number;
  cacheMiss: number;
  reasoning: number;
}

export interface AgentSpend {
  /** Tokens the provider actually reported. */
  tokens: AgentSpendTokens;
  /** Priced, or explicitly unpriced with the reason. Never a guess. */
  estimatedCost: RunCostEstimate;
  /** The ledger's own requested/completed reconciliation. */
  calls: CallReconciliation;
}

/** A ledger row as a reader sees it (`ledger.jsonl`: version/id/runId/sequence/at/kind/data). */
export interface LedgerRowLike {
  kind?: string;
  at?: string;
  data?: Record<string, unknown> | null;
}

const asCount = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Reconcile dispatch rows against completion rows.
 *
 * A repeated `callId` on a dispatch side is the SAME call (the boundary receipt is
 * appended separately for the same dispatch), so it is counted once. A completion row
 * for an unknown `callId` counts as anonymous rather than inventing a dispatch.
 */
export function reconcileDispatchedCalls(rows: LedgerRowLike[]): CallReconciliation {
  const pending = new Map<string, UnreconciledCall>();
  const dispatchedIds = new Set<string>();
  const completedIds = new Set<string>();
  let completedUnmatched = 0;
  let anonymousDispatched = 0;
  let anonymousCompleted = 0;
  for (const row of rows) {
    const data = row.data || {};
    if (row.kind === "model.requested") {
      const callId = asText(data.callId);
      if (!callId) {
        anonymousDispatched += 1;
        continue;
      }
      if (dispatchedIds.has(callId)) continue; // the boundary receipt for the same dispatch
      dispatchedIds.add(callId);
      pending.set(callId, {
        callId,
        purpose: asText(data.purpose) || "agent-turn",
        estimatedInputTokens: asCount(data.estimatedInputTokens),
        dispatchedAt: asText(data.at) || asText(row.at),
      });
      continue;
    }
    if (row.kind === "model.completed") {
      const callId = asText(data.callId);
      if (!callId) {
        anonymousCompleted += 1;
        continue;
      }
      // A retried packet reuses its call's id, so a second completion for the same id
      // is a retry of a dispatched call — not an unmatched row.
      if (!dispatchedIds.has(callId)) {
        completedUnmatched += 1;
        continue;
      }
      if (!completedIds.has(callId)) {
        completedIds.add(callId);
        pending.delete(callId);
      }
    }
  }
  const unreconciled = [...pending.values()];
  return {
    dispatched: dispatchedIds.size,
    completed: completedIds.size,
    completedUnmatched,
    anonymousDispatched,
    anonymousCompleted,
    unreconciled,
    estimatedUnreconciledInputTokens: unreconciled.reduce(
      (sum, call) => sum + call.estimatedInputTokens,
      0,
    ),
  };
}

/**
 * The spend of one run: reported tokens, a priced-or-explicitly-unpriced estimate, and
 * the call reconciliation. `at` is passed through to the price window so the result is
 * reproducible from the ledger after the fact.
 */
export function spendFromLedger(opts: {
  rows: LedgerRowLike[];
  provider: string;
  model: string;
  usage: Partial<AgentSpendTokens>;
  at?: string | number | Date;
}): AgentSpend {
  const tokens: AgentSpendTokens = {
    prompt: asCount(opts.usage.prompt),
    completion: asCount(opts.usage.completion),
    cacheHit: asCount(opts.usage.cacheHit),
    cacheMiss: asCount(opts.usage.cacheMiss),
    reasoning: asCount(opts.usage.reasoning),
  };
  return {
    tokens,
    estimatedCost: estimateRunCost({
      provider: opts.provider,
      model: opts.model,
      usage: tokens,
      ...(opts.at === undefined ? {} : { at: opts.at }),
    }),
    calls: reconcileDispatchedCalls(opts.rows),
  };
}

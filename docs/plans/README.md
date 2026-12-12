# CLASP gap-closure plans

One executable plan per gap in [docs/gaps.md](../gaps.md). Run them **in the order below**, one at a time. Each file is self-contained: it states the exact current code, the target behaviour, the forbidden shortcuts, and the verification command.

## Order and dependencies

| # | Plan | Closes gap | Depends on |
| --- | --- | --- | --- |
| 01 | [Tool schema validation](01-tool-schema-validation.md) | 1 (P0) | none |
| 02 | [Completion evidence admissibility](02-completion-evidence.md) | 4 (P0) | none |
| 03 | [Transactional capability activation](03-capability-transaction.md) | 2 (P0) | 01 (registration identity) |
| 04 | [Ledger single-writer and corruption](04-ledger-integrity.md) | 3 (P0) | none |
| 05 | [Ingest phase receipts and targeted resume](05-ingest-phase-receipts.md) | 5 (P1) | 04 (ledger owner) |
| 06 | [Canonical reasoning configuration](06-canonical-reasoning.md) | 6 (P1) | none |
| 07 | [Runtime capability fact provenance](07-runtime-facts.md) | 9 (P1) | none |
| 08 | [Prompt provenance for host messages](08-prompt-provenance.md) | 10 (P1) | none |
| 09 | [Corpus-wide semantic retrieval](09-corpus-retrieval.md) | 7 (P1) | none |
| 10 | [Demonstrated reconstruction lane](10-demonstrated-reconstruction.md) | 8 (P1) | 07 (runtime facts) |
| 11 | [Incident scope and compatible matching](11-incident-continuity.md) | 11 (P2) | 07 (fingerprint narrowing) |
| 12 | [Repair execution vs recording](12-repair-bookkeeping.md) | 12 (P2) | 04 (ledger owner) |

Plans 01/02, 06/07/08, and 09 have no cross-dependencies and may be done in any order within their band. Everything else follows the table.

## The 2026-09-30 audit program (current)

The twelve plans above closed the gaps in [gaps.md](../gaps.md). A second, measured audit of the
whole harness — [docs/HARNESS_GAP_AUDIT_2026-09-30.md](../docs/HARNESS_GAP_AUDIT_2026-09-30.md),
whose every number is reproducible with `node prototype/harness-census.cjs` — found ten binding
constraints that survived those twelve, and its remediation is scoped phase by phase in
[.plans/CLASP_FINAL_PUSH_PROGRAM_2026-09-30.md](../../.plans/CLASP_FINAL_PUSH_PROGRAM_2026-09-30.md).

| Phase | Name | Depends on |
| --- | --- | --- |
| 0 | Verifiability ratchet (`npm run verify:harness` + a committed baseline) | none — **land this alone, first** |
| 1 | Cheap truth: retention graph, cost attribution, criteria discipline | 0 |
| 2 | Window-shaped context (lease and reserves scale with the window) | 0 |
| 3 | The sufficiency ledger (open questions as a run state) | 1, 2 |
| 4 | Reachable memory (semantic read head) and honest proof | 0 |
| 5 | The quality gradient (one positive verdict, pixels, research economics) | 3 |
| 6 | The compaction contract and capsules on the fly | 2, 4 |
| 7 | Durability and continuity (resume, idempotency, persisted state) | 1, 4 |
| 8 | Ingest completeness (addresses, not booleans) | 4, 6 |

Phases 4–8 have disjoint write scopes and may interleave; `src/core/agent/loop.ts` and
`src/main/engine-session.ts` are single-writer per phase (lane map in the program, §5). Each
phase is written in this README's own shape — exact current code, target behaviour, acceptance,
revert proof — so it can be copied into `docs/plans/13-…` onward unchanged.

**Status (2026-09-30, program §10).** Phase 0 is closed: `npm run verify:harness` exits 0
against `prototype/harness-baseline.json`, and the four dormant groups the ratchet was
written for now assert. Phase 1 is closed end to end — 1a (retention follows the goal
durability graph), 1b (every dispatch carries a `callId` and an estimate and reconciles
with its result row; `AgentResult.spend` is priced or explicitly unpriced; goal spend
persists beside the goal), and 1c (prohibitions advisory, deterministic path capped) —
each with its own check module and a revert proof that goes red. Phase 2 is closed too:
2a (one window resolver, a margin that scales with the window, and a capability lease
fitted to it — **M8 holds**, an 8,192-token window dispatches its first request) and 2b
(the system budget is work-shaped as well as window-capped, and the plan block states the
derivation). Phase 3's first half is closed too: 3a — the sufficiency ledger, where an open
question is a run state carrying the one acquisition that closes it, opened by the
reflection, closed **only** by recorded evidence, and read by the finish gate. Phase 3b
(the escalation ladder and the `under-informed` ending), the ledger's fan-out and compiler
writers, and phases 4–8 are untouched. Before starting any of them, run
`npm run verify:harness` and then `node prototype/harness-census.cjs` — the baseline is
what tells you whether your change moved something it did not intend to.

## Rules that apply to every plan

These come from the workspace rules and from the "Changes that would make the harness worse" section of [gaps.md](../gaps.md). Read them before starting any plan.

1. **Do not add keyword lists, brand bans, regex taste detectors, or ritual prompt checklists.** Every plan here is a *mechanical* contract (does this reference resolve, did this transaction commit, is this sequence unique). Mechanical honesty gates are allowed. Semantic judgment stays model-owned.
2. **Do not add mock data, canned responses, or silent fallbacks that pretend success.** If something cannot be verified, return an explicit unknown/error state. Never convert a failure into an empty success.
3. **Do not coerce, strip, or mutate model arguments to make them pass a check.** Reject with a structured reason instead.
4. **Do not delete an existing option or export before migrating its callers.** Every plan that removes a public API lists its call sites; migrate them in the same commit.
5. **Do not mark a gap closed because an interface or toggle exists.** Closed means the smoke check fails when the fix is reverted.

## Verification contract

Every plan ends with the same two commands:

```
npm run build
npm run smoke
```

`npm run smoke` runs `dist/scripts/smoke.js`, which imports `runPhase4Checks` from [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts). **Add new checks to `smoke4.ts`** unless the plan says otherwise.

A check is only acceptable if it fails when you revert the fix. After adding a check, temporarily undo your source change, confirm the check goes red, then restore the change. Do not skip this step.

## Recording progress

When a plan is finished and its smoke check is green, update the relevant row in [docs/gaps.md](../gaps.md) with the evidence (which check name proves it). Do not remove the gap entry; annotate it. `gaps.md` explicitly warns against marking an item solved on the basis of a compiled interface.

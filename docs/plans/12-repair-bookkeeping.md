# Plan 12 — Separate repair execution from telemetry failure

Closes gap 12 (P2) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first. Do plan 04 first — this plan writes through the ledger owner it establishes.

## Problem

`ImprovementStore.apply` in [src/core/kernel/improvements.ts](../../src/core/kernel/improvements.ts) (lines 82-122) performs the action and all of its bookkeeping inside one `try`:

```ts
record.state = "running"; this.save(record); dispatched = true;      // 103
new RunLedger(this.root, runId).append("improvement.started", {...}); // 104
const result = await host.execute(proposal.action, signal);           // 105  ← THE ACTION
const ref = new EvidenceStore(this.root, runId).put(...).ref;         // 106-108
record.evidenceRefs.push(ref, ...);
record.state = signal?.aborted ? "uncertain" : result.ok ? "applied-unverified" : "failed";
this.save(record);                                                    // 110
new IncidentIndex(this.root).observeAttempt(...);                     // 111
new RunLedger(this.root, runId).append("improvement.result", {...});  // 112
} catch (error) {
  if (dispatched) { ...; record.state = "uncertain"; ... }            // 115-118
}
```

Lines 106-112 are all **recording**. If `observeAttempt` at line 111 throws — a damaged incident index, a disk error — control enters the catch at line 114, `dispatched` is true, and an **already successfully executed** repair is rewritten to `uncertain`.

Conservative uncertainty is safer than replay, but it misidentifies which part failed. The user is told the restart is unexplained when in fact the restart worked and only the incident index needs repair.

Record states (line 31): `proposed | running | applied-unverified | failed | uncertain | development-required | dismissed`.

## Steps

### 1. Split the outcome into two fields

One field cannot represent both facts. Add:

```ts
executionOutcome: "not-dispatched" | "succeeded" | "failed" | "uncertain";
recordingOutcome: "complete" | "needs-repair";
```

`executionOutcome` describes what `host.execute` did. `recordingOutcome` describes whether the bookkeeping around it landed. Keep the existing `state` field for compatibility and derive it from the pair, so current consumers keep working while new ones can read the precise truth.

### 2. Commit the execution result first, alone

Immediately after `host.execute` returns at line 105, write the confirmed action result and nothing else. Wrap only that write in its own error handling.

Once the execution result is committed, **it is final**. No later bookkeeping failure may overwrite it. This is the invariant the whole plan exists to establish.

### 3. Isolate each recording step

Put the evidence write, incident `observeAttempt` and ledger append in separate try blocks after the execution commit. A failure in any of them sets `recordingOutcome: "needs-repair"` and records which step failed. None of them may touch `executionOutcome`.

### 4. Queue the bookkeeping repair independently

A `needs-repair` recording outcome should enqueue its own repair task, so the incident index or ledger can be fixed later without re-running the action.

Do not retry the *action*. Only the recording is retried.

### 5. Keep uncertain actions non-replayable

The existing guard at line 94 is correct and must survive:

> Only an unapplied proposal with its exact hash may execute; failed or uncertain actions are never replayed automatically.

An action that is genuinely `executionOutcome: "uncertain"` — aborted mid-flight, or threw during execute — stays non-replayable and requires a new inspected proposal. Automatic replay to hide uncertainty is on the `gaps.md` list of changes that make the harness worse.

### 6. Report the two facts separately to the user

The failure mode in the gap title is a reporting problem. A successful restart with a damaged incident index must read as:

> restart completed; incident update needs repair

not as an unexplained uncertain restart. Update wherever improvement state is surfaced so both facts appear.

### 7. Keep user-reported success a labelled observation

The `outcome()` method (lines 124-135) records user reports as `helped | failed | unknown`. That is an observation, not causal proof that the harness improved. Do not let a `helped` report promote anything automatically or mark an incident resolved on its own.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `repair bookkeeping separation` asserting:

- a successful `host.execute` followed by a **throwing** `observeAttempt` yields `executionOutcome: "succeeded"` and `recordingOutcome: "needs-repair"` — the current code yields `uncertain` here, so this is the assertion with teeth
- the same case does not rewrite the committed execution result
- a throwing ledger append after a successful execute behaves the same way
- an execution that itself throws yields `executionOutcome: "uncertain"` and remains non-replayable
- a pre-dispatch failure (hash mismatch, approval denied) yields `executionOutcome: "not-dispatched"` and records no execution evidence
- a user `helped` report does not by itself resolve the incident

Drive the throwing cases with an injected host and index that fail on demand. This is fault injection in a test, not a silent production fallback.

```
npm run build
npm run smoke
```

Revert the split, confirm the first assertion fails, restore it.

## Done when

A successful restart with a damaged incident index is reported as "restart completed; incident update needs repair". A reporting failure can no longer obscure an already completed action, and uncertain actions still never replay automatically.

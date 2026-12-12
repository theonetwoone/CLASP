# Plan 05 — Durable ingest phases and targeted resume

Closes gap 5 (P1) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first. Do plan 04 first — this plan writes through the ledger owner it establishes.

## Problem

`researchIngestPass` in [src/core/tools/ingest.ts](../../src/core/tools/ingest.ts) (lines 165-329) runs several expensive substeps inside one host call:

| Substep | Lines |
| --- | --- |
| observations / analyze | 196-226 |
| citation repair | 227-254 |
| semantic audit | 255-312 |

Relationship consolidation and the notebook commit are **outside** the function, in the caller:

```
1644  recordIngestPass(...)              // writes an EMPTY pass shell
1651  note = await researchIngestPass(...)
1649  note.relations = await consolidateTypedRelations(...)
1650  appendJobEvidenceLedger(...)
1651  notebook = noteIngestPass(...)     // the durable commit
```

So a provider failure in `consolidateTypedRelations` at line 1649 means `noteIngestPass` never runs and **the audited observations are lost**, even though the expensive research already succeeded. Same for a throw inside citation repair or audit: the pass shell on disk stays empty.

Partial mitigation exists but is not the same thing: [src/core/memory/ingest-invocation.ts](../../src/core/memory/ingest-invocation.ts) caches full provider responses at line 87, keyed at lines 39-40 by

```ts
inventoryHash(JSON.stringify({ jobId, runtime, messages, tools, reasoning, thinking, reasoningEffort, maxTokens }))
```

Because the key includes the entire `messages` array, an unrelated upstream change misses a perfectly reusable completed response.

Two more accounting problems in [src/core/memory/ingest-job.ts](../../src/core/memory/ingest-job.ts) `setIngestJobControl` (lines 328-347):

- Line 338 sets `estimatedTokensUsed = 0` on **both** `resume` and `retry`, so lifetime cost is erased and the run looks cheaper than it was.
- `retry` requeues **every** source in `failed | unresolved | deferred` and every `unresolved` group. There is no way to retry one source or one gap.

## Steps

### 1. Define a phase receipt

```ts
interface IngestPhaseReceipt {
  sourceId: string;
  phase: "observations" | "anchors" | "audit" | "relations";
  inputHashes: string[];        // what this phase consumed
  implementationHash: string;   // policy/schema version of the code that produced it
  outputRef?: string;           // where the output is persisted
  state: "prepared" | "complete" | "needs-repair" | "uncertain";
  providerReceiptRef?: string;
}
```

`implementationHash` matters: a receipt produced by an older phase implementation must not be silently reused after the phase logic changes. Reuse only **complete** receipts whose `implementationHash` matches the current one.

### 2. Persist each phase before advancing

Write the receipt and its output as each phase completes, not at the end:

- after observations parse and validate (line 226) — persist the draft observations
- after citation corrections are applied (line 248) — persist the corrections
- after the audit verdict (line 305) — persist the audit result
- after relationship consolidation (line 1649) — persist the relations

Commit grounded partial observations as **unverified**, never as approved knowledge. This is the key constraint: durability must not become a way to promote unaudited material.

### 3. Resume exactly the failed phase

On resume, load the receipts for the source, find the first phase that is not `complete` with a matching `implementationHash`, and start there. Earlier complete phases are read from their `outputRef`, not recomputed.

A failed citation repair must not require researching the page again. A failed relationship pass must not erase audited observations.

### 4. Narrow the response cache key

Change the key at lines 39-40 to hash the **semantic inputs** of the phase rather than the whole message array: source content hash, phase identifier, prompt/template version, model identity, reasoning configuration, and the requested output allowance.

Do not include volatile framing that does not change the meaning of the request. Do include anything that changes what a correct answer looks like — getting this wrong in the permissive direction returns a stale answer for a different question, which is worse than a cache miss. When in doubt, include it.

### 5. Separate lifetime cost from resume budget

`estimatedTokensUsed` at line 338 must **not** reset. Split the accounting:

- `lifetimeTokensUsed` — monotonic, never reset, shown to the user as the true cost
- `budgetTokensUsed` — reset against the newly granted budget on resume/retry

The user needs to see what the job has cost in total, not what it has cost since the last resume.

### 6. Offer per-source and per-gap retry

`retry` currently requeues everything. Add a scope parameter:

```ts
setIngestJobControl(root, id, "retry", { scope: "all" | { sourceId: string } | { gapId: string } })
```

Default stays `"all"` so existing callers keep working. Surface the narrower options in the UI where the failed source or gap is displayed, so the user can retry the one thing that broke without paying for the whole queue again.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `ingest phase durability` asserting:

- when the relations phase throws, the observations and audit receipts are still on disk and marked `complete`
- resuming that job starts at `relations` and does **not** re-issue the observations provider call (count calls on a stub provider)
- a receipt whose `implementationHash` differs from the current one is **not** reused
- partial observations committed after a failed audit are marked unverified, not approved
- `estimatedTokensUsed` equivalent (`lifetimeTokensUsed`) is unchanged across a resume, while the budget counter resets
- `retry` scoped to one source requeues only that source

Use a stub provider that counts calls and can be told to throw on a chosen phase. Do not add mock ingest *content* — the assertions are about call counts and receipt state, not about fabricated observations. README rule 2.

```
npm run build
npm run smoke
```

Revert the phase-receipt change, confirm the first two assertions fail, restore it.

## Done when

A failed citation repair cannot require researching the page again. A failed relationship pass cannot erase audited observations. One unavailable source does not obscure the rest of the queue, and lifetime cost stays visible across resumes.

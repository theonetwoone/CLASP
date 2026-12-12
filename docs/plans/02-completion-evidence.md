# Plan 02 — Bind completion to resolvable evidence

Closes gap 4 (P0) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

[src/core/kernel/core-kernel.ts](../../src/core/kernel/core-kernel.ts) `assessCompletion` (lines 39-73) is the advertised final owner of "may this run finish", but it only inspects struct fields:

```ts
const required = contract.criteria.filter(c => c.required && c.origin === "user");
const remaining = required.filter(c => c.status !== "satisfied" || c.evidenceRefs.length === 0)
```

Three concrete holes:

1. **`evidenceRefs` is never resolved.** Only `.length === 0` is checked. A criterion carrying the string `"evidence://fake/nope"` passes.
2. **An empty required-user-criteria set returns `accepted: true`.** With zero user criteria, `required = []` → `remaining = []` → line 57 returns accepted. Completion passes vacuously.
3. **`acceptableEvidence` is ignored.** It exists on `TaskCriterionSchema` ([src/core/kernel/contracts.ts](../../src/core/kernel/contracts.ts) lines 47-57) and is never read here, so a screenshot can authorize a criterion that demands interaction proof.

There is no notion of superseded or stale run evidence anywhere.

## What already exists and must be reused

[src/core/kernel/evidence-store.ts](../../src/core/kernel/evidence-store.ts):

- `put(id, body)` → `evidence://{runId}/{id}` ref plus sha256
- `putContent(tool, content)` → typed evidence with embedded hash
- `read(ref, startLine?, endLine?)` → line-range text
- `readContent(ref, partIndex?)` → typed JSON content, **verifies the checksum**
- `registerEvidenceTool()` at line 71 exposes `evidence_open`

Do not build a second evidence store. Resolve through this one.

## Non-goal

**Semantic assessment stays model-owned.** This plan adds *mechanical admissibility* only: does the ref resolve, is its kind allowed for this criterion, has it been superseded. It must not score quality, match keywords, or decide whether the work is good. That distinction is the whole point of the change — see README rule 1.

## Steps

### 1. Add a resolver to EvidenceStore

Add a method that answers admissibility without throwing:

```ts
export interface ResolvedEvidence {
  ref: string;
  exists: boolean;
  kind?: string;          // typed evidence kind, when known
  checksumValid?: boolean;
  supersededBy?: string;  // ref of the newer evidence for the same artifact
}

resolveAll(refs: string[]): ResolvedEvidence[]
```

`exists: false` for a ref with no body on disk. `checksumValid: false` when `readContent` finds a hash mismatch — that is a damaged artifact, not a missing one, and the two must stay distinguishable.

### 2. Represent supersession

Evidence for a revised artifact must be able to point at what replaced it. Add an optional `supersedes?: string` field written at `put`/`putContent` time by the caller that already knows it is producing a newer capture of the same artifact.

`resolveAll` then walks forward: if any stored record declares `supersedes: X`, then `X.supersededBy` is that record's ref.

Do **not** infer supersession from timestamps or filename similarity. If the producer did not declare it, the evidence is not superseded.

### 3. Give the kernel an evidence resolver

`CoreKernel` currently constructs `RunLedger` at line 17. Give it an `EvidenceStore` for the same run and hold it as a field, so `assessCompletion` can resolve without constructing a new store per call.

### 4. Rewrite the assessCompletion admissibility pass

Keep the existing shape of the return value — callers depend on `accepted` / `remaining` / `benchmarkWarnings` / `nextAction`. Extend the filter that produces `remaining`:

A required user criterion is **not** satisfied when any of these hold:

- `status !== "satisfied"` (unchanged)
- `evidenceRefs.length === 0` (unchanged)
- any resolved ref has `exists === false` → rationale: current supporting evidence is missing
- any resolved ref has `checksumValid === false` → rationale: supporting evidence is damaged
- any resolved ref has `supersededBy` set → rationale: evidence describes a superseded revision
- `acceptableEvidence` is non-empty and **no** resolved ref has a `kind` in that list → rationale: the recorded evidence kind cannot support this criterion

Each rationale must name the offending ref so the model can fix the specific thing.

### 5. Reject the vacuous empty contract

When `required.length === 0`, do **not** return `accepted: true`. Return `accepted: false` with a single `remaining` entry explaining that the task contract has no user-derived required criterion, and a `nextAction` asking for clarification or for an explicitly recorded no-deliverable contract.

There must be a way to record a legitimate no-deliverable contract (a pure question, an analysis-only ask). Add an explicit contract-level flag for it, set deliberately upstream — **not** inferred. When that flag is set, an empty required set is accepted and the reason is recorded.

Check the three call sites before changing this, because it makes the gate stricter:

- [src/core/agent/loop.ts](../../src/core/agent/loop.ts) lines 2937-2939 — passed to `registerFinishTool`
- [src/core/agent/loop.ts](../../src/core/agent/loop.ts) line 3566 — `terminal()` re-check, downgrades `finished` to `incomplete`
- [src/core/agent/finish.ts](../../src/core/agent/finish.ts) line 416 — blocks finish when `!accepted`

Run a real task end to end after this step. If ordinary conversational runs now fail to finish, the no-deliverable path is missing or is not being set — fix that, do **not** relax the gate back to vacuous accept.

### 6. Keep benchmark criteria non-authoritative

`benchmarkWarnings` is computed today and ignored by callers. Leave it advisory. A benchmark criterion must never block or authorize completion — `gaps.md` is explicit that benchmark criteria cannot replace the user's task.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `completion evidence admissibility` asserting:

- a required user criterion with `status: "satisfied"` and a **fabricated** ref is **not** accepted
- the same criterion with a ref actually written through `EvidenceStore.put` **is** accepted
- a criterion whose only ref has been superseded is **not** accepted
- a criterion whose `acceptableEvidence` excludes the resolved ref's kind is **not** accepted
- a contract with zero required user criteria is **not** accepted, and the same contract with the explicit no-deliverable flag **is** accepted
- a benchmark-origin criterion that is unsatisfied does **not** block acceptance

```
npm run build
npm run smoke
```

Revert the kernel change, confirm the fabricated-ref case goes green again (proving the check has teeth), restore it.

## Done when

A bare, fake or stale reference cannot authorize completion. An empty contract does not pass vacuously. A screenshot cannot satisfy a criterion that declared it needs interaction proof. Semantic quality judgment is still owned by the model, not by this function.

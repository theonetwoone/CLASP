# Plan 10 — Add an authorized demonstrated-application lane

Closes gap 8 (P1) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first. Do plan 07 first — the shared-runtime detection here depends on the narrowed runtime identity.

## Problem

[src/core/memory/reconstruction-runner.ts](../../src/core/memory/reconstruction-runner.ts) runs receivers deliberately without tools:

```ts
// lines 119-153
const receiver = await opts.provider.chat([
  { role: "system", content: "You are a fresh capsule receiver. ... You have no tools: do not claim to run code, inspect outside artifacts, or execute actions. ..." },
  { role: "user", content: JSON.stringify({ capsule, probe: {...} }) },
], [], prepared.options);   // empty tools array
...
execution: "not-executed"
```

This is **honest and should be preserved as the default**. The gap is that a capsule can explain a procedure convincingly and still fail when applied. The liquid-glass failure is exactly this shape: a fluent capsule, a broken result.

Two secondary issues:

- **Receiver and judge can share a runtime.** Line 85 is `const judge = opts.judgeProvider || opts.provider`. The `sharedRuntime` flag (line 146) records it, but nothing acts on it.
- **The repair cap is an inline literal.** Line 161: `Math.max(0, Math.min(3, opts.maxRepairRounds ?? 2))`. A round count is a resource bound, not evidence of sufficient quality.

The receipt schema is in [src/core/memory/reconstruction-receipt.ts](../../src/core/memory/reconstruction-receipt.ts): `DemonstrationSchema` (lines 14-24) hardcodes `execution: z.literal("not-executed")`, and `CapsuleReconstructionReceiptSchema` (lines 28-35) is `.strict()`.

## Steps

### 1. Widen the execution field honestly

Change `execution` from `z.literal("not-executed")` to an enum:

```ts
execution: z.enum(["not-executed", "simulated", "executed"])
```

- `not-executed` — reasoning only, current behaviour, still the default
- `simulated` — the receiver described applying it and a judge evaluated the description
- `executed` — a real tool ran and produced a real artifact

Both schemas are `.strict()`, so adding fields requires updating them explicitly. Also handle existing persisted receipts that carry the old literal — they must still parse, as `not-executed`.

### 2. Add the execution lane, opt-in and source-appropriate

Add an execution lane that is **explicitly authorized**, never automatic. Match the lane to the capsule's claim:

- code that should compile → compile a changed example
- a generation procedure → generate the artifact and inspect it
- a data transformation → run it on a small changed input
- a native-application task → perform it in the real environment

**Do not force executable probes on stories or conceptual knowledge.** A capsule about a design principle has no compile step, and demanding one produces noise. The lane applies only where the capsule's own claim is executable.

Authorization is the user's. The lane costs real resources and touches the real environment; it must not fire because a heuristic decided the capsule looked technical.

### 3. Keep receiver isolation intact

The receiver's inputs stay **capsule plus probe only**. That isolation is what makes the probe meaningful — a receiver that can see the source is not demonstrating that the capsule is sufficient.

Source-aware auditing stays a separate step with a separate input set. Do not merge them for convenience.

### 4. Record what actually happened

For an executed probe, record: which tools ran, which artifacts were produced, the environment, the limits in force, and the observed outcome. An execution with no recorded artifact is not an execution — mark it `uncertain`, not `executed`.

### 5. Act on shared runtime

`sharedRuntime` is computed and ignored. A demonstration where receiver and judge share a runtime is weaker evidence than one where they do not. Surface that in the receipt so a reader can weigh it. Do not silently discard such demonstrations, and do not treat them as equivalent to independent ones.

Use the narrowed `runtimeIdentity` from plan 07 for this comparison.

### 6. Replace the round cap with an evidence condition

Continue repairs while there is **measurable new evidence** and authorized budget remains. Checkpoint when results are repeatedly equivalent or regressive — that is the real stopping condition, and it is what the current inline `3` is approximating badly.

Keep a hard budget ceiling as a resource bound. Name it as a constant so it stops being a magic number, and make clear in a comment that it is a cost limit and not a quality threshold.

Reuse successful probes across rounds and preserve untouched bands rather than regenerating everything.

### 7. Do not claim the missing-edge repair works

`gaps.md` notes the missing-edge repair is implemented but its semantic effectiveness is unvalidated. This plan does not validate it. Do not mark it proven.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `demonstrated reconstruction` asserting:

- the default path still produces `execution: "not-executed"` and still passes an empty tools array to the receiver
- a persisted receipt written under the old `"not-executed"` literal still parses
- the execution lane does **not** run without explicit authorization
- an authorized executed probe with no recorded artifact is marked `uncertain`, not `executed`
- a demonstration with receiver and judge on the same runtime is flagged in the receipt
- repairs stop when two consecutive rounds produce equivalent results, even with budget remaining

```
npm run build
npm run smoke
```

Revert the execution-enum change, confirm the receipt assertions fail, restore it.

## Done when

Receipts distinguish explanation, simulated application and executed application. Cross-domain transfer is demonstrated for selected user-relevant claims rather than assumed from a PASS label. Conceptual capsules are not forced through a compile step.

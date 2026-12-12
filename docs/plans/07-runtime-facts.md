# Plan 07 — Make runtime capability facts reflect actual evidence

Closes gap 9 (P1) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

[src/core/providers/runtime.ts](../../src/core/providers/runtime.ts) builds capability facts entirely from declared config and fallbacks:

```ts
// lines 23-28
const capabilities = () => ({ ...raw.capabilities(), runtimeFingerprint, facts: {
  contextWindow:   { value: caps.contextWindow,   knowledge: "declared", source: config.contextWindow || raw.name === "llamacpp" ? "user" : "fallback" },
  maxOutputTokens: { value: caps.maxOutputTokens, knowledge: "unknown",  source: "fallback" },
  vision:          { value: caps.vision,          knowledge: "declared", source: config.vision !== undefined ? "user" : "fallback" },
  nativeTools:     { value: caps.nativeTools,     knowledge: "declared", source: "fallback" },
} });
```

The fact type ([src/core/providers/types.ts](../../src/core/providers/types.ts) lines 24-30) is `{ value?, knowledge, source, observedAt? }` where `source` may be `"runtime" | "model-descriptor" | "user" | "fallback"`.

**No fact ever uses `source: "runtime"`.** Nothing is observed. `observedAt` is never set. The richer facts a raw adapter may know are dropped when the provider is wrapped, because the values are captured once from `raw.capabilities()` at wrap time.

The fingerprint is also too broad:

```ts
// lines 11-22
adapterBuild = readBuildProvenance()?.sourceHash;
const runtimeFingerprint = createHash("sha256").update(JSON.stringify({
  provider: raw.name, endpoint, model: config.model, adapter: 2, adapterBuild, ...
})).digest("hex");
```

`adapterBuild` is the **whole-build** source hash from `dist/build-provenance.json`. A renderer-only edit changes it, which invalidates every provider incident and cache-compatibility record. This directly weakens plan 11.

## Steps

### 1. Merge facts by explicit provenance and recency

Define the precedence, highest first:

1. **valid runtime observation** — something actually happened at this endpoint with this model
2. **supported model descriptor** — a descriptor we trust for this exact model identity
3. **user override** — explicitly configured
4. **unknown fallback** — a guess

Rules that must hold:

- **A stronger observation is never overwritten by a weaker label.** A `"runtime"` fact must not be replaced by a `"fallback"` one on the next call. This is the main defect to fix.
- **Unknown stays unknown.** `maxOutputTokens` currently claims `knowledge: "unknown"` but still hands out a fallback value. Callers must be able to tell "we do not know" from "we know it is N". Keep the usable default for budgeting, but do not let it read as a verified fact.
- **Do not infer verified vision from a provider family.** Being an OpenAI-shaped endpoint is not evidence that this deployment accepts images.

### 2. Record real observations

When a call demonstrates a capability, record it as `source: "runtime"` with `observedAt`:

- a successful request carrying an image → vision observed true
- an explicit provider rejection of image content → vision observed false
- a context-length error naming a limit → context window observed at that bound
- a successful native tool call → nativeTools observed true

Only record what the response actually demonstrates. A request that failed for an unrelated reason proves nothing — do not infer a capability from an ambiguous error. When the signal is ambiguous, leave the fact unchanged.

Persist observations keyed by the **narrow** identity from step 4 so they survive restarts.

### 3. Preserve richer adapter facts

`withRuntimeContract` currently flattens `raw.capabilities()` into four hardcoded facts. If the raw adapter already exposes a `facts` object with better provenance, merge it under the step 1 precedence rather than discarding it.

### 4. Narrow the fingerprint

Split the current single fingerprint into two values with different jobs:

- **`runtimeIdentity`** — provider name, endpoint, model, adapter version, and a hash of **only the provider/adapter source**, not the whole build. This is what invalidates capability facts and incident matching.
- **`buildIdentity`** — the existing whole-build `sourceHash`, retained and surfaced so a user can tell which copied checkout or installed app produced a run.

Compute the provider-source hash from the provenance data if it already carries per-area hashes; if it only has one aggregate hash, extend [scripts/build-provenance.js](../../scripts/build-provenance.js) to emit a separate hash for the provider directory. Do not fake a narrower hash by substringing the aggregate.

Invalidate capability facts only when `runtimeIdentity` changes.

### 5. Surface build identity to the user

Make `buildIdentity` easy to compare against session receipts, so a user running two copies of CLASP can identify which one produced a given run. Put it where they can see it without opening a JSON file.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `runtime capability facts` asserting:

- a fact recorded with `source: "runtime"` is **not** overwritten by a later `"fallback"` value for the same key
- a user override beats a fallback but loses to a runtime observation
- `maxOutputTokens` with `knowledge: "unknown"` is distinguishable from a known value by callers
- vision is **not** reported as verified purely because of the provider name
- a change to a renderer-only file changes `buildIdentity` but leaves `runtimeIdentity` unchanged
- a change to the model name changes `runtimeIdentity`

Simulate the renderer-edit case by computing both identities from two provenance fixtures that differ only outside the provider area.

```
npm run build
npm run smoke
```

Revert the precedence change, confirm the first assertion fails, restore it.

## Done when

Unknown support stays unknown. A stronger observation is never overwritten by a fallback label. A renderer-only edit no longer invalidates every provider incident and cache-compatibility record.

# Plan 06 — One canonical reasoning configuration, allocated per phase

Closes gap 6 (P1) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

Three inconsistent reasoning conventions coexist. The canonical type is in [src/core/kernel/contracts.ts](../../src/core/kernel/contracts.ts) lines 9-16:

```ts
export const ReasoningLevelSchema = z.enum(["off", "low", "mid", "xhigh"]);
export const ReasoningConfigSchema = z.object({
  level: ReasoningLevelSchema.default("mid"),
  guidance: z.string().trim().max(500).default(""),
});
```

The legacy fields still live on `ChatOpts` in [src/core/providers/types.ts](../../src/core/providers/types.ts): `thinking?: boolean` (line 136) and `reasoningEffort?: "minimal"|"low"|"medium"|"high"` (line 138).

Call sites in [src/core/tools/ingest.ts](../../src/core/tools/ingest.ts):

| Lines | Context | Passes |
| --- | --- | --- |
| 216-218 | analyze | `reasoning` **and** `thinking: true` **and** `reasoningEffort: "medium"` |
| 235 | citation repair | `reasoning` only |
| 285-287 | audit | `reasoning` **and** both legacy fields |
| 1018, 1026 | `assessSurgicalRepair` | `reasoning` only |
| **1202** | **`consolidateTypedRelations`** | **legacy only — no `reasoning` at all** |
| 1284 | `draftGroupWithinBudget` | `reasoning` only |
| 1336 | `repairGroupProposal` | `reasoning` only |
| **1364** | **`groupCanDraftNow`** | **legacy only** |
| 1391 | `resolveSourceGroup` | `reasoning` only |
| **1440** | **`planDocumentationTreeBatch`** | **legacy only** |
| 1984 | `assessCoalitionReconstruction` | `reasoning` only |

Also legacy-only: [src/core/memory/receiver-calibration.ts](../../src/core/memory/receiver-calibration.ts) throughout, and [src/core/memory/field-rerank.ts](../../src/core/memory/field-rerank.ts) line 73.

Changing provider therefore changes what a phase's settings *mean*, because different adapters honour different fields.

**Output reserve is learned per runtime, not per phase.** [src/core/memory/ingest-invocation.ts](../../src/core/memory/ingest-invocation.ts):

```ts
// line 50 — read
let desired = requested + (options?.reasoning?.level === "off" || options?.thinking === false ? 0 : job.reasoningOutputReserve?.[runtime] || 0);

// lines 92-96 — learn
job.reasoningOutputReserve[runtime] = Math.max(job.reasoningOutputReserve[runtime] || 0, Math.ceil(reasoning * 1.25));
```

One expensive long draft therefore inflates the reserve for every later trivial citation correction on the same runtime.

Separately, the research call passes both the source evidence ledger **and** the current source pack, duplicating substantial material.

## Steps

### 1. Make `reasoning` the only field callers set

Convert every legacy-only site to pass canonical `reasoning`. Priority order, most harmful first:

1. **ingest.ts:1202** `consolidateTypedRelations` — this is the phase whose failure loses committed work (see plan 05); it should not also be the one with non-canonical settings
2. ingest.ts:1364, ingest.ts:1440
3. receiver-calibration.ts, field-rerank.ts

For the sites that pass **both** (216-218, 285-287), drop the legacy fields. Keeping both is how the two conventions drift.

### 2. Translate legacy at the adapter boundary only

Do not delete `thinking` / `reasoningEffort` from `ChatOpts` yet — provider adapters may read them. Instead, translate canonical `reasoning.level` into whatever each adapter needs **inside that adapter**, so exactly one place knows the mapping per provider.

Once no caller outside the adapters sets the legacy fields, mark them internal in the type with a comment naming the adapters that consume them.

### 3. Key the output reserve by phase, not only runtime

Change `reasoningOutputReserve` ([src/core/memory/ingest-job.ts](../../src/core/memory/ingest-job.ts) line 151) from `Record<runtime, number>` to `Record<runtime, Record<phase, number>>`.

Learn and read per `(runtime, phase)`. A citation repair then inherits a citation-repair-sized reserve, not the maximum from a previous long draft.

**Keep the hard final request allocation.** README rule 2 and the gaps doc are both explicit: output windows and safety limits remain necessary. This change makes the estimate phase-appropriate; it does not remove the ceiling.

### 4. Pass source material once

The research call currently includes both the source evidence ledger and the current source pack. Send the material **once** with a stable ID index, plus the relevant prior observations and the actual objective of this phase. Reference material by ID afterwards instead of repeating it.

Verify by measuring the prompt size before and after on a real source; record the numbers in the commit message.

### 5. Do not silently lower the user's chosen level

If an auxiliary phase should run cheaper than the user's global setting, that is a **user-approved policy**, not a silent override. Add an explicit auxiliary-phase reasoning policy the user can see and set. Until they set it, auxiliary phases use the user's level.

Show phase-specific cost and latency assumptions where the policy is configured, so the choice is informed.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `canonical reasoning config` asserting:

- no call site outside `src/core/providers/` sets `thinking` or `reasoningEffort` — assert this by scanning the compiled sources for those property names in the relevant directories, and fail with the offending file list
- a stub provider records the `reasoning` field on every ingest phase call, including `consolidateTypedRelations`
- the output reserve learned during a long drafting phase does **not** raise the reserve used by a subsequent citation-repair phase
- with no auxiliary policy set, an auxiliary phase receives the user's configured level unchanged

The first assertion is a structural check on the codebase, not a semantic keyword gate — it is enforcing "one field name" and is allowed. Do not extend it into a general prompt-content scanner.

```
npm run build
npm run smoke
```

Revert the reserve change, confirm the third assertion fails, restore it.

## Done when

Changing provider does not change the meaning of a phase's settings. A trivial citation correction cannot inherit an arbitrary maximum from a previous long draft. The user's chosen reasoning level is never lowered without their approval.

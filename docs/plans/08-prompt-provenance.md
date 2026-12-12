# Plan 08 — Route host-generated messages through owned prompt provenance

Closes gap 10 (P1) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

[src/core/agent/loop.ts](../../src/core/agent/loop.ts) has 24 direct `messages.push` calls. Eleven of them inject **host-authored** content using the `user` role, so the model cannot distinguish a real user instruction from a host workaround:

| Line | Injects |
| --- | --- |
| 3530 | `[CLASP_WORKING_SET_UPDATE_V1]` progress record |
| 3942 | host instruction after preview (finish or fix) |
| 3981 | steering notes drained from `steer()` |
| 4355 | parse correction plus `PARSE_ESCALATION_CONSTRAINTS` |
| 4360 | targeted parse correction |
| 4366 | `FORMAT_REMINDER` after parse failure |
| 5570 | `ARTIFACT BEFORE` vision attachments |
| 5587 | `CURRENT ARTIFACT INSPECTION` vision plus criteria/evidence |
| 5654 | `BROWSE OBSERVATION` vision attachments |
| 5672 | browse vision preprocessing unavailable fallback |
| 5682 | browse vision feed failed fallback |

The remaining pushes are legitimate: assistant echoes (3931, 4342, 4365, 4392, 4406), tool results (3936, 4467, 4493, 4519, 4551, 5477, 5519) and one system block (4057). **Leave those alone** — native assistant/tool boundaries must stay intact.

A central assembler already exists. [src/core/context/prompt-assembler.ts](../../src/core/context/prompt-assembler.ts) lines 16-22:

```ts
export class PromptAssembler {
  add(input: PromptSectionInput): this   // { id, owner, authority, activationReason, text, optional? }
  assemble(opts?: { maxTokens?: number }): { text, sections, omittedOptional }
  receipt(...): ModelRequestReceipt
}
```

It is wired at loop.ts lines 3123-3129, but only for the system prompt. The eleven injections above bypass it entirely.

## Steps

### 1. Classify the eleven injections

Two kinds, and they need different treatment:

**Evidence** — observations about the world. Lines 5570, 5587, 5654 (vision attachments and inspection results), and 3530 (progress record).

These stay in the conversation, because they are turn-scoped observations with attachments. But they must be **labelled as host-provided evidence**, not presented as user speech. An adapter fallback must never manufacture a new user requirement.

**Instruction** — guidance about how to behave. Lines 3942, 3981, 4355, 4360, 4366, 5672, 5682.

These belong in the assembler with an owner, an activation scope and an expiration.

### 2. Extend the assembler, do not add a second system

`gaps.md` is explicit: extend the existing assembler rather than introducing another prompt system. Add to `PromptSectionInput` what the injections need:

```ts
{
  id: string;
  owner: string;              // which subsystem authored this
  authority: ...;             // existing
  activationReason: string;   // existing — why it is present in THIS request
  scope: "run" | "turn" | "until-condition";
  expiresAfterTurns?: number;
  text: string;
  optional?: boolean;
}
```

Scope is the point. A parse-failure reminder is turn-scoped: it must not still be steering the model twenty turns later. A browse-vision fallback applies only while that fallback is active.

### 3. Migrate the instruction injections

For each of the seven instruction sites, replace the `messages.push({ role: "user", ... })` with an assembler section carrying the correct owner and scope.

Note that `PromptAssembler.add` throws on duplicate ids (line 18). Injections that can fire repeatedly — parse corrections especially — need either a stable id with replace semantics or a per-occurrence id. Choose replace semantics for corrections: the newest parse guidance should supersede the previous one, not stack.

Watch ordering. These currently take effect at their push position mid-conversation; as assembler sections they take effect at the next request's system block. For parse correction that is the same turn and equivalent. Confirm per site that the guidance still lands before the model acts on it, and note any site where behaviour genuinely changes.

### 4. Label the evidence injections

For 3530, 5570, 5587 and 5654, keep them as conversation messages (attachments require it) but mark them unambiguously as host-provided evidence rather than user instruction. The model must be able to tell "CLASP captured this screenshot" from "the user asked for this".

Do not solve this by prepending a fixed ALL-CAPS ritual block. A short, plain provenance label is enough. README rule 1.

### 5. Make the receipt explain everything

`PromptAssembler.receipt()` should be able to account for **every** instruction the model saw in a request. After migration, verify a receipt against a real run: if any model-visible host instruction is missing from it, that injection was not migrated.

### 6. Expire what should expire

Implement the scope semantics: turn-scoped sections drop after their turn, `until-condition` sections drop when their condition clears. No inactive domain guidance and no stale failure workaround should remain privileged context.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `prompt provenance` asserting:

- no host-authored instruction is emitted with `role: "user"` — assert structurally over the constructed message array for a simulated turn, listing offenders on failure
- a turn-scoped section added on turn N is absent from the request on turn N+1
- a repeated parse correction replaces the previous one rather than accumulating
- the request receipt accounts for every section present in the assembled system text
- an assistant echo and a tool result are still emitted with their native roles (regression guard for step 1's "leave those alone")

```
npm run build
npm run smoke
```

Revert one instruction migration, confirm the first assertion names that site, restore it.

## Done when

A request receipt can explain every instruction the model saw. Host evidence is labelled as evidence rather than user speech. No stale failure workaround or inactive domain guidance silently persists as privileged context.

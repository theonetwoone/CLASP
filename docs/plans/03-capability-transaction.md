# Plan 03 — Make capability activation genuinely transactional

Closes gap 2 (P0) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first. Do plan 01 before this one — it introduces the registration identity this plan needs.

## Problem

[src/core/kernel/capabilities.ts](../../src/core/kernel/capabilities.ts) `activate` (lines 179-252) has a precise ordering defect:

```
preflight (availability, integrations)   lines 186-209   outside try — throws leave nothing to clean
definition.activate()                    line 210        OUTSIDE the try block
merge contribution lists                 lines 211-218   outside try
try {                                    line 220
  mount(context ... listener)            lines 221-227
  registry.activateTools(tools)          line 228
  disposers.push(deactivateTools)        line 229
  disposers.push(contribution.dispose)   line 230        registered LAST
  leases.set(...)                        line 231
} catch { reverse(disposers) }           line 234
```

Two consequences:

1. `definition.activate()` runs at line 210, before the try at line 220. If it creates an effect and then throws, **nothing unwinds it**.
2. `contribution.dispose` is only pushed at line 230, after all mounts and `activateTools`. Any failure between line 210 and line 230 leaves the activation's own effects live.

Separately, `mount` (lines 165-177) only increments refcounts in `contributionRefs` and checks that a provider ID is known. **A refcount is not a lease.** It does not prove a process, listener or integration was actually acquired.

And `Registry.register` (lines 479-536) keys `this.tools` by `def.name` only, with a public `{ overwrite: true }` escape hatch. Ten production call sites use it:

| File | Line | Tool | Reason |
| --- | --- | --- | --- |
| [src/core/agent/finish.ts](../../src/core/agent/finish.ts) | 500 | `finish` | per-run rebinding with a run-specific `onFinish` closure |
| [src/core/tools/todo.ts](../../src/core/tools/todo.ts) | 273 | `todo` | re-register with run-specific step callbacks |
| [src/core/tools/custom.ts](../../src/core/tools/custom.ts) | 196 | each `custom_*` | idempotent re-registration of approved custom tools |
| [src/core/tools/custom.ts](../../src/core/tools/custom.ts) | 248 | `tool_propose` | idempotent meta-tool |
| [src/core/tools/custom.ts](../../src/core/tools/custom.ts) | 269 | `tool_list_custom` | idempotent meta-tool |
| [src/core/integrations/instatic/tools.ts](../../src/core/integrations/instatic/tools.ts) | 33, 63, 83, 98, 122 | `instatic_*` | idempotent re-registration |

Deep-freezing a replacement does not protect the original owner from being replaced.

## Steps

### 1. Give registrations an identity

In [src/core/tools/registry.ts](../../src/core/tools/registry.ts), stamp each registration with a `registrationId` (use `crypto.randomUUID()`) and an `owner` string. Track exposure by that identity, not only by name.

The existing unregister closure already compares object identity (`this.tools.get(def.name) !== withTier`). Make that comparison use `registrationId` so it survives object copying.

### 2. Replace public overwrite with owned lifecycle replacement

Add an explicit API for the legitimate case — the same owner rebinding its own tool for a new run:

```ts
rebind(registrationId: string, def: ToolDefinition): string  // returns the new registrationId
```

`rebind` succeeds only when the caller presents the `registrationId` it was given at registration. A different owner cannot replace the tool.

Migrate the ten call sites above:

- **finish.ts:500 and todo.ts:273** are true per-run rebinding. Hold the `registrationId` from the initial registration in `buildRegistry` and call `rebind`.
- **custom.ts (3 sites) and instatic/tools.ts (5 sites)** are idempotent re-registration, not rebinding. The correct fix is to make registration idempotent for an identical definition from the same owner, or to unregister before re-registering. Choose per site; do not blanket-apply `rebind` where the intent was "register once".

Remove `{ overwrite: true }` from the public signature **only after all ten sites compile without it**. README rule 4.

### 3. Build the activation transaction

Add a transaction object whose every acquiring method registers its own disposer **in the same call**:

```ts
await activationTransaction(async tx => {
  tx.preflight(manifest, requestedAuthority);   // pure — no effects
  await tx.acquireIntegration(requiredIntegration);
  tx.registerTool(toolDefinition);              // owns an exact registrationId
  tx.subscribe(eventSource, handler);
  return tx.commit();
});
```

Requirements:

- **Separate pure preflight from effectful commit.** Availability checks and integration preflight produce no effects and run first.
- **`definition.activate()` must run INSIDE the transaction.** This is the core fix. The activation context it receives is the `tx`, so anything it acquires is already tracked.
- **Every acquire registers its disposer atomically.** There must be no window where an effect exists but its disposer does not.
- **Unwind in reverse order** on any throw before `commit()`.
- **A disposer that throws must not stop the remaining disposers.** The current code already does this correctly (lines 234-236) — preserve that behaviour and keep recording each rollback error.

### 4. Make mount prove a real lease

`mount` currently only refcounts. For contribution kinds that represent real resources — `integration`, `timer`, `process`, `listener` — the provider must return an actual handle with a disposer, and `mount` must store that handle. If a provider cannot produce one, activation fails rather than recording a phantom lease.

For `context`, `prompt` and `evidence` the refcount is genuinely all there is; leave those as refcounts and say so in a comment, so the difference is deliberate rather than accidental.

### 5. A failed capability must not disable the general agent

Confirm the throw from `activate` is caught by the caller such that one broken capability leaves the rest of the agent working. If it currently propagates far enough to abort a run, contain it and surface the failure as a capability-level error.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `capability activation transaction` asserting:

- a capability whose `definition.activate()` acquires a tracked resource and **then throws** leaves zero live resources and zero registered tools (this is the case the current code fails)
- a capability that fails on a **later** mount, after `activate()` succeeded, also leaves nothing behind
- a duplicate tool name from a **different** owner is rejected rather than silently replacing the incumbent
- `rebind` with the correct `registrationId` succeeds, and with a wrong or stale id is rejected
- one failing capability does not prevent a second, healthy capability from activating

Assert cleanup by counting live handles before and after, not by inspecting log text.

```
npm run build
npm run smoke
```

Revert the transaction change, confirm the first two assertions fail, restore it.

## Done when

Missing dependencies, duplicate names and partial activation cannot leave tools, processes or observers behind. Tool exposure is tracked by registration identity. No public `overwrite` remains, and the callers that legitimately rebind do so through an owned lifecycle API.

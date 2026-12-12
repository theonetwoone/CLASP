# Plan 01 — Enforce the complete canonical tool schema

Closes gap 1 (P0) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

[src/core/tools/registry.ts](../../src/core/tools/registry.ts) validates tool arguments with a hand-rolled partial JSON Schema interpreter. A tool can advertise a constraint the host does not enforce.

Current state, confirmed:

- `validateArgs` at lines 837-865, `validateSchemaValue` at lines 867-917.
- **Ignored keywords:** `$ref`, `oneOf`, `allOf`, `const`, `pattern`, `if`/`then`/`else`.
- **Top-level `anyOf`** (lines 846-850) only checks that a branch's `required` keys are *present*. It never validates the branch's types, enums or nested shapes. Nested `anyOf` (lines 866-872) does validate properly — the two behave differently.
- **Optional `null` skips all validation.** Lines 854 and 907 `continue` on `null`/`undefined`, so an optional field explicitly set to `null` bypasses type and enum checks.
- **Extra properties are silently accepted** unless `additionalProperties === false` is set explicitly.
- **Errors are a bare `string | null`.** No instance path, no keyword, no expected shape, no signal about whether the handler ran.

Only two call sites:

- [src/core/tools/registry.ts](../../src/core/tools/registry.ts) line 712, inside `dispatchPrepared`, before `def.handler`.
- [src/main/engine-session.ts](../../src/main/engine-session.ts) line 4038, evolve/capsule-repair preflight, which `throw`s the raw string.

`package.json` dependencies are `@modelcontextprotocol/sdk`, `pdf-parse`, `sql.js`, `zod`. **There is no JSON Schema library.**

## Approach

Add `ajv`, compile each tool's canonical schema **once at registration**, cache the compiled validator on the registration record, and return structured errors. Reference: [Ajv schema compilation and caching](https://ajv.js.org/guide/managing-schemas.html).

## Steps

### 1. Add the dependency

```
npm install ajv
```

Use Ajv 8.x. Configure a single shared instance with `allErrors: true` and `strict: false` (tool schemas in this repo carry provider-oriented annotations that Ajv strict mode rejects).

Do **not** enable `useDefaults` or `coerceTypes`. Those mutate model arguments, which rule 3 in the README forbids.

Do **not** enable remote `$ref` fetching (`loadSchema`). `$ref` must resolve within the schema document or fail at registration.

### 2. Compile at registration, not at dispatch

In `Registry.register` (lines 479-536), compile `def.parameters` and store the validator alongside the definition. The registry currently stores `RegisteredToolDefinition` in `this.tools` keyed by name; extend that record.

Compilation failure is a **registration** failure, not a dispatch failure. If a tool advertises a schema Ajv cannot compile, `register` must throw with the tool name and the Ajv message. This surfaces broken schemas at startup instead of at model-call time.

### 3. Define the structured error type

Add to [src/core/tools/registry.ts](../../src/core/tools/registry.ts):

```ts
export interface ToolInputIssue {
  instancePath: string;   // e.g. "/files/0/path"
  keyword: string;        // e.g. "type", "required", "enum"
  message: string;        // human-readable
  expected?: unknown;     // schema value that was violated
}

export interface ToolInputRejection {
  kind: "invalid-input";
  issues: ToolInputIssue[];
  executed: false;
}
```

Map Ajv's `ErrorObject[]` onto `ToolInputIssue[]`. Keep `instancePath` as Ajv produces it (JSON Pointer) — do not reformat it into the old dotted style.

### 4. Replace the dispatch check

At line 712 in `dispatchPrepared`, call the cached validator instead of `validateArgs`. On failure return a result that carries the structured issues **and** keeps a readable `error` string for existing consumers:

```ts
if (!registered.validate(normalizedArgs)) {
  const issues = toToolInputIssues(registered.validate.errors);
  return {
    ok: false,
    output: "",
    error: `invalid arguments for ${name}: ${summarizeIssues(issues)}`,
    rejection: { kind: "invalid-input", issues, executed: false },
  };
}
```

The `error` string must name the failing instance path and the expected shape so the model can correct itself in one turn. Do not emit a vague "invalid arguments" with no path.

### 5. Close the null and extra-property holes

These are schema-authoring decisions, not validator hacks:

- Set `additionalProperties: false` on tool parameter schemas so unknown fields are rejected rather than discarded. Do this per tool; if a tool legitimately accepts open maps, leave it open and note why in a comment.
- For optional fields that must not be `null`, the schema should say so (omit `null` from `type`). Ajv then enforces it. Do not reintroduce a blanket "skip null" branch.

Expect this step to surface tools whose real accepted input differs from their advertised schema. **Fix the schema to match reality**; do not loosen the validator.

### 6. Migrate the second call site

[src/main/engine-session.ts](../../src/main/engine-session.ts) line 4038 currently throws a raw string. Change it to use the same compiled-validator path and to include the structured issues in the thrown error message.

### 7. Reconcile the zod double-validation

[src/core/tools/windows-desktop.ts](../../src/core/tools/windows-desktop.ts) lines 9-13 and 43-51 declare zod schemas, advertise them via `z.toJSONSchema(schema)`, then run `schema.safeParse(args)` in the handler **after** the registry already validated.

With ajv enforcing the full advertised schema, the handler-level `safeParse` becomes a redundant second gate. Keep it (defence in depth is cheap here) but make sure its failure message is distinguishable from the registry rejection so a future debugger can tell which layer refused.

### 8. Delete the old interpreter

Remove `validateArgs` and `validateSchemaValue` **after** both call sites are migrated. Confirm with a repository-wide search that nothing else imports them.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `tool schema validation` that registers a throwaway tool whose schema exercises the previously-ignored vocabulary, then asserts each of these is **rejected**:

- a value violating `pattern`
- a value violating `const`
- a top-level `anyOf` branch whose required keys are present but whose types are wrong (this is the exact case the old code accepted)
- an unknown property when `additionalProperties: false`
- an explicit `null` on an optional non-nullable field

And asserts these are **accepted**: a well-formed argument object for each `anyOf` branch.

Also assert the rejection carries a non-empty `issues` array whose first entry has a non-empty `instancePath` and `keyword`.

```
npm run build
npm run smoke
```

Revert your registry change, confirm the new check fails, restore it.

## Done when

Every production tool goes through one compiled canonical validator. Unknown fields are rejected rather than discarded. A rejection names the instance path, the violated keyword and the fact that the handler did not run. No tool advertises a constraint the host does not enforce.

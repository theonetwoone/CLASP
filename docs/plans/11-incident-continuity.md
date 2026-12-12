# Plan 11 — Preserve incident learning across models and projects

Closes gap 11 (P2) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first. Do plan 07 first — the fingerprint narrowing there is most of the fix for the obsolescence churn described below.

## Problem

[src/core/kernel/incidents.ts](../../src/core/kernel/incidents.ts) stores everything under one project index:

```ts
// lines 49-51
constructor(readonly root: string) {
  this.file = path.join(root, ".clasp", "incidents", "index.json");
}
```

Records carry a `scope: "project" | "framework"` field (line 10, default `"project"` at line 71), and framework captures do set it — for example [src/core/kernel/incident-provider.ts](../../src/core/kernel/incident-provider.ts) line 10 and [src/core/memory/ingest-invocation.ts](../../src/core/memory/ingest-invocation.ts) line 80. But there is no separate framework store, so a framework-scoped mechanical failure learned in project A is invisible in project B.

**Capture obsoletes records on any fingerprint difference:**

```ts
// lines 77-78
const rows = this.list();
for (const row of rows)
  if (row.operation === opts.operation && row.runtimeFingerprint !== opts.runtimeFingerprint && row.status !== "resolved")
    row.status = "obsolete";
```

Alternating between two still-valid models therefore marks each other's records obsolete. Combined with the whole-build `adapterBuild` in the fingerprint (plan 07), an unrelated renderer edit does the same thing.

**Matching is exact-fingerprint only:**

```ts
// lines 90-92
matching(operation, runtimeFingerprint) {
  return this.list().filter(i => i.operation === operation && i.runtimeFingerprint === runtimeFingerprint
    && i.status !== "obsolete" && i.status !== "resolved")
    .sort(...).slice(0, 4);
}
```

## Steps

### 1. Add a real framework incident index

Keep project incidents in the project index. Add a framework index under CLASP-owned storage (the same home directory that holds the global vector sidecar, see [src/core/search/memory-vector-index.ts](../../src/core/search/memory-vector-index.ts)).

Route by the `scope` field that already exists on capture — `"framework"` goes to the framework index, `"project"` stays local.

**The framework index holds sanitized operational facts only.** No project paths, no user content, no source text. A framework incident says "this mechanical operation fails this way under these runtime conditions" and nothing about what the user was working on. Apply the same redaction the codebase already uses (`redactIncidentText`) and verify it on real captured records before shipping.

### 2. Separate environment identity from compatibility

This is the core fix. Rewrite the obsolescence rule at lines 77-78.

**Another model's existence does not make an incident obsolete.** A record should become obsolete when the thing it described has actually changed — the operation was fixed, the adapter version moved past it, the endpoint changed — not merely because a different runtime was observed afterwards.

Concretely: capture must stop obsoleting records solely on `runtimeFingerprint` inequality. Model A's incident stays valid while Model A remains a configured, usable runtime.

### 3. Match by operation plus compatible owner

Replace exact-fingerprint matching with a compatibility relation. Retrieve by operation plus a compatible relevant owner, version and configuration, using the narrowed `runtimeIdentity` from plan 07.

Two tiers, and they must stay visually distinct to the reader:

- **confirmed** — same operation, same compatible runtime identity
- **hypothesis** — same operation, related but unverified runtime

A hypothesis must be labelled as one. It is a lead, not a known failure. Never present it as established.

### 4. Review only on new evidence

Do not re-open review after every repeat occurrence. Review when there is genuinely new evidence: a different failure shape, a new runtime, a changed outcome. Repetition of an already-known failure is not new information.

### 5. Never auto-approve a guessed fix

A hypothesis, or any fix derived from one, must not become approved memory automatically. It needs the same inspection path as any other proposal. `gaps.md` lists automatic promotion of guessed fixes among the changes that would make the harness worse.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `incident continuity` asserting:

- a framework-scoped incident captured under project A is retrievable from project B, without importing project A's session history
- a project-scoped incident captured under project A is **not** visible from project B
- capturing an incident for the same operation under model B does **not** obsolete the still-valid model A record
- a record **is** obsoleted when the adapter version it referenced moves past it
- `matching` returns a related-but-different runtime record labelled `hypothesis`, and an exact match labelled `confirmed`
- a framework index record contains no project path or user content
- a hypothesis-derived fix is not present in approved memory

```
npm run build
npm run smoke
```

Revert the obsolescence change, confirm the model-alternation assertion fails, restore it.

## Done when

CLASP can avoid a known mechanical failure in another project without importing session history. Switching models does not erase the usefulness of the first model's incident record. Unverified matches are labelled as hypotheses and never auto-promoted.

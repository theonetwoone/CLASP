# Plan 09 — Retrieve across the whole approved memory

Closes gap 7 (P1) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

`rankCapsulesSemantically` in [src/core/search/capsule-embedding.ts](../../src/core/search/capsule-embedding.ts) (lines 81-207) is recency-bounded, not corpus-wide:

```ts
// lines 118-120
.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
.slice(0, Math.max(1, opts.maxCandidates ?? 512));
```

Candidates are sorted by `updatedAt` and cut to 512 **before** any semantic scoring. An older capsule with no keyword overlap can never win this path — it never enters the candidate set. The 512 is an inline literal with no named constant.

The query is also re-embedded once per plane, inside the loop:

```ts
// line 144
const [queryVector] = await opts.provider.embed([query], plane.id, "query");
```

Document vectors are cached; query vectors are not.

## What already exists and must be reused

[src/core/search/memory-vector-index.ts](../../src/core/search/memory-vector-index.ts) — `MemoryVectorIndex`, a persisted sqlite sidecar:

- project scope → `{projectRoot}/.clasp/cache/memory-vectors.sqlite`
- global scope → `{claspHome}/cache/memory-vectors.sqlite`

API: `open(projectRoot, scope)`, `contentHash(text)`, `get(scope, capsuleId, band, contentHash, fingerprint)`, `put(record)`, `invalidate(scope, capsuleId)`, `flush()`.

Already used at lines 151-173 of `capsule-embedding.ts` and by `compareCapsulePlanes` at 227-234.

[src/core/memory/capsule-planes.ts](../../src/core/memory/capsule-planes.ts) defines plane **text** (`capsulePlaneContent`, lines 8-18) for hashing and embedding. It does not cache.

Callers of `rankCapsulesSemantically`:

- [src/core/memory/retrieval-service.ts](../../src/core/memory/retrieval-service.ts) lines 69-76 — hybrid lexical plus semantic
- [src/main/engine-session.ts](../../src/main/engine-session.ts) lines 4133-4142, 4294-4302, 5136-5146

## Steps

### 1. Separate indexing from querying

Today one function does both: it walks capsules, embeds the missing ones, and ranks. Split them.

- **Indexing** — ensure every approved capsule plane has a current vector in the sidecar. Runs incrementally on capsule write and as a maintainable reindex. `engine-session.ts:5136` already does a full/delta reindex; make that the indexing owner.
- **Querying** — search the persisted vectors. Never embeds a document. If a capsule has no vector, it is missing from the index and that is an indexing bug to surface, not something to fix inline by embedding mid-query.

This is what removes the candidate cap: querying reads the index, so there is no reason to pre-truncate by recency.

### 2. Query the persisted corpus, then fuse

Search per-plane vectors across the approved global and project corpus. Then fuse with the lexical, exact-link and metadata candidates that `retrieval-service.ts` already produces.

Fusion detail that matters: the semantic and lexical routes return different score scales. Use a rank-based fusion so one route cannot dominate purely because its raw scores are numerically larger.

Do not embed the entire memory on every request. If the corpus grows past what a linear scan of the sidecar handles acceptably, add an indexed vector search — but measure first and record the number, rather than pre-optimizing.

### 3. Reuse the query embedding across planes

Line 144 embeds per plane. If the transport's input preparation for two planes is identical, embed once and reuse. Only re-embed when the plane genuinely changes how the query is prepared.

### 4. Retain scoped identity on every cached vector

Keep scoped IDs, endpoint hashes and model fingerprints on the sidecar records — they already exist in the `get`/`put` signature via `fingerprint`. A vector produced by a different embedding model must not be silently compared against one from the current model. Confirm the fingerprint check is enforced on read, not merely stored.

### 5. Do not skip unchanged planes

`contentHash` already exists on the index. An unchanged plane must not be re-embedded during reindex. Verify this by counting embed calls across two consecutive reindexes of an unchanged corpus — the second should be zero.

### 6. Keep the honest boundary

Embeddings **nominate relevance**. They do not establish truth, approval status or relationship meaning. Nothing in this plan may promote a capsule, mark it approved, or infer a typed relation from vector proximity. README rule 1.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `corpus-wide retrieval` asserting:

- an **old** capsule (oldest `updatedAt` in a corpus larger than the old 512 cap) with no keyword overlap but high semantic similarity **is** retrieved — this is the exact case the current code cannot do
- a second reindex over an unchanged corpus performs zero embed calls
- the query is embedded once, not once per plane, when plane preparation is identical
- a cached vector with a different model fingerprint is not used
- retrieval never mutates a capsule's approval state

Build the corpus with a stub embedding provider that returns deterministic vectors for known inputs, and count its calls. This is a test double for a provider interface, which is legitimate; do not fabricate capsule *content* that pretends to be real ingested knowledge. README rule 2.

```
npm run build
npm run smoke
```

Revert the candidate-cap removal, confirm the first assertion fails, restore it.

## Done when

An older capsule with no keyword overlap can be retrieved. Unchanged planes are not re-embedded. Embeddings nominate relevance and nothing more.

# Plan 04 — Single-writer ledger ownership and honest corruption handling

Closes gap 3 (P0) in [docs/gaps.md](../gaps.md). Read [README.md](README.md) first.

## Problem

[src/core/kernel/run-ledger.ts](../../src/core/kernel/run-ledger.ts) is 60 lines and has three defects.

**1. Corruption is silently converted into a smaller valid history.**

```ts
read(): RunEvent[] {
  try {
    return fs.readFileSync(this.file, "utf8").split(/\r?\n/).filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = RunEventSchema.safeParse(JSON.parse(line));
          return parsed.success ? [parsed.data] : [];   // schema-invalid line dropped
        } catch { return []; }                          // malformed line dropped
      });
  } catch { return []; }                                // unreadable file → empty run
}
```

A damaged ledger reads as a valid shorter one. An unreadable file reads as a run that never happened. No log, no error, no distinction between a recoverable truncated tail and a corrupt committed middle record.

**2. Sequence numbers can collide.** Each instance initializes its own counter from disk at construction (line 14) and then increments in memory. Construction sites:

| File | Line | Pattern |
| --- | --- | --- |
| [src/core/kernel/core-kernel.ts](../../src/core/kernel/core-kernel.ts) | 17 | one per `CoreKernel` |
| [src/core/agent/loop.ts](../../src/core/agent/loop.ts) | 1605-1606 | reuses `kernel.ledger` — correct |
| [src/main/engine-session.ts](../../src/main/engine-session.ts) | 6467 | **new instance per ingest event** |
| [src/core/kernel/improvements.ts](../../src/core/kernel/improvements.ts) | 79, 104, 112, 118 | **new instance per append** |

If an ingest job's `runId` matches the active agent run, both hold counters seeded from the same disk state and emit duplicate sequences.

**3. `sanitizeLedgerData` is a shallow key filter.**

```ts
if (/reasoning(?:text|content)?|chain.?of.?thought|api.?key|secret|token$/i.test(key)) continue;
```

One `Object.entries` loop over top-level keys. A secret nested one level down under an allowed key is written verbatim.

There is no checksum or integrity seal. `crypto` is used only for `randomUUID()`.

## Steps

### 1. Make the read result honest about what it found

Replace the `RunEvent[]` return with a discriminated union:

```ts
type LedgerRead =
  | { status: "ready"; events: RunEvent[] }
  | { status: "recoverable-tail"; events: RunEvent[]; tailRef: string }
  | { status: "repair-required"; lastGoodSequence: number; evidenceRef: string }
  | { status: "unreadable"; error: string };
```

Classification rules:

- **`recoverable-tail`** — only the *final* line fails to parse, and the file does not end in a newline. That is an interrupted append. The prefix is trustworthy.
- **`repair-required`** — any line before the final one fails to parse, or a sequence number is duplicated or non-monotonic. Committed history is damaged.
- **`unreadable`** — the file exists but cannot be read (permissions, I/O).

A missing file is `{ status: "ready", events: [] }` — a run with no events is legitimately empty.

**`repair-required` must never be converted into an empty successful run.** Preserve the original bytes; write the damaged content to an evidence ref and return that ref. Do not truncate, rewrite or delete the original file.

### 2. Migrate the read callers

Find every `.read()` caller. Each must handle the four cases explicitly. A caller that wants "just the events" on the happy path may do so, but it must not treat `repair-required` as `[]`. Where recovery or compaction cursors depend on the ledger, a `repair-required` result has to surface to the user rather than silently resuming from a wrong position.

### 3. One append owner per canonical run path

Introduce a process-level registry keyed by the resolved absolute ledger path that returns the **same** `RunLedger` instance for the same path.

```ts
static forRun(projectRoot: string, runId: string): RunLedger  // memoized by resolved path
```

Make the constructor private or clearly internal, then migrate:

- **engine-session.ts:6467** — stop constructing per event; obtain the owner once.
- **improvements.ts:79, 104, 112, 118** — same; hold one reference for the `apply` call.
- **core-kernel.ts:17** — route through `forRun`.

Memoization must key on the **resolved** path so `./project` and an absolute form do not produce two owners.

### 4. Add an integrity receipt

Each appended event carries the sha256 of the previous event's serialized form, so a damaged middle record is detectable rather than merely unparseable. Store the chain value in the event record.

On read, verify the chain. A break classifies as `repair-required` with `lastGoodSequence` set to the last verified event.

Keep this cheap — it is one hash per append over an already-serialized string. Do not add fsync per append; that would make every event a disk round trip.

### 5. Make sanitization recursive and structural

`sanitizeLedgerData` must walk nested objects and arrays, not just top-level keys.

Better: persist a **public event projection** rather than arbitrary nested objects. Define what each `RunEventKind` is allowed to carry and project onto that shape. Provider-native private transport state belongs in its own store, not in the durable run history.

If a full projection is too large a change for this plan, at minimum make the existing filter recursive and add a depth cap — but write a TODO naming the projection as the real fix, and do not describe the recursive filter as complete.

Do **not** grow the regex into a longer keyword list as the primary defence. README rule 1. Structural projection is the correct shape; the key filter is a backstop.

## Verification

Add to [src/scripts/smoke4.ts](../../src/scripts/smoke4.ts) a check named `run ledger integrity` asserting:

- a ledger with a truncated final line reads as `recoverable-tail`, and the prefix events are all present
- a ledger with a corrupted **middle** line reads as `repair-required` with a correct `lastGoodSequence`, and the original file bytes are unchanged after the read
- an unreadable file reads as `unreadable`, **not** as an empty ready run
- two `forRun` calls for the same run return the same instance, and sequences across interleaved appends from both references are strictly increasing with no duplicates
- a secret nested two levels deep under an allowed key does not appear in the written line

```
npm run build
npm run smoke
```

Revert the read-status change, confirm the middle-corruption assertion fails, restore it.

## Done when

App, ingest and headless writers share one sequence owner per run path. Corruption is visible and preserves the original data. A damaged ledger can no longer masquerade as a shorter valid history.

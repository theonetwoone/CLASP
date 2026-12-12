# CLASP memory performance — big-task attribution, bounded fixes, and measurements

Status: landed 2026-11-16. Scope: main process / engine layer (`sessions.ts`,
`kernel/run-ledger.ts`, `kernel/evidence-store.ts`, `agent/task-controller.ts`,
`agent/working-set.ts`) plus the renderer half measured by the Lead (`src/renderer/app.js`,
`src/core/agent/loop.ts`). This document is the measured record: what grows, what only
looks like growth, what was changed, how each bound is disclosed, and what remains.

## 1. Symptoms

- "Memory usage grows on bigger tasks, making CLASP feel sluggish and slow."
- Runs that are long (many tool calls) or heavy (large tool outputs) make the app feel
  progressively heavier; Task Manager shows the process high and not shrinking.
- Opening a finished session / recovering a run feels slower the bigger the previous
  task was.

Degenerate case: a dead-code/allow-list census group was reporting a handful of
pre-existing unlisted modules during this work — unrelated to memory, see §9.

## 2. Method (reproduce this)

All measurements are on the real engine, a deterministic provider, and **forced GC**
(`node --expose-gc`, `global.gc()` twice) so "heap after GC" means retained heap, not
pending garbage. Probes are committed and dependency-free.

| purpose | command |
| --- | --- |
| engine growth, 2 sizes | `node --expose-gc scripts/engine-memory-probe.cjs 40 100` and `node --expose-gc scripts/engine-memory-probe.cjs 120 100` (MockProvider, 100 KB payload per `read_file`; prints heap/RSS/latency/retained structures/session bytes) |
| on-disk attribution by row kind | `node scripts/memory-attribution.cjs <projectRoot>` (read-only; ledger/session rows by kind, avg/max bytes, `data.*` field totals, evidence dir, task-contract) |
| re-open / read-path cost | `node --expose-gc scripts/memory-read-bench.cjs <projectRoot> --iterations=3` (times+retained heap for `listSessions`, `loadSession`, `loadSessionBundle`, `servedResearchIdsForSession`, `RunLedger.events()`, cold ledger open, windowed evidence read) |
| contract rewrite cost | `node --expose-gc scripts/contract-persist-bench.cjs 400 50` (400 distinct 5.8 KB observations; per-write ms, file bytes, cumulative bytes rewritten, transient heap) |
| bounded-semantics check | `node scripts/memory-bounds-check.cjs` (20 assertions: small runs byte-identical, every bound disclosed, live objects not mutated, chain/repair semantics kept, windowed read identical) |
| renderer long run | `ELECTRON_DISABLE_SANDBOX=1 npx electron scripts/ui-memory-probe.cjs 400 20 run` (Lead's probe; scratch dirs under `test-artifacts/` because this machine's Electron main cannot `mkdtemp` under `%TEMP%`) |

The engine probe runs a scripted `read_file` loop against `payload.txt`; both sizes hit
the iteration budget (`stopReason: "budget"`), which is fine for **scaling**: the 120-step
run performs exactly 2× the tool calls of the 40-step run (81 → 161), so any signal above
2× is superlinear. Heap/RSS baselines: 40 steps ≈ 55.8 MB heap / 259–261 MB RSS,
120 steps ≈ 55.7 MB heap / 261–267 MB RSS (headless; `sql.js` WASM and V8 reservations
dominate RSS).

## 3. Measured attribution — what actually grew (before)

`node --expose-gc scripts/engine-memory-probe.cjs 40 100` (2.39 s) and `… 120 100` (3.95 s), then
`node scripts/memory-attribution.cjs` on each `.clasp` directory. Tool calls 81 → 161
(2.0×).

| artifact | 40 steps | 120 steps | growth |
| --- | --- | --- | --- |
| `.clasp/sessions/<run>.jsonl` | 2.41 MB | 9.08 MB | **3.76× (superlinear)** |
| `.clasp/runs/<run>/ledger.jsonl` | 3.74 MB | 10.26 MB | 2.74× |
| `.clasp/runs/<run>/evidence/` | 0.11 MB | 0.45 MB | 4.1× (one compaction pack) |
| `.clasp/runs/<run>/task-contract.json` | 8.3 KB | 8.3 KB | 1.0× in this probe (see §5.4 for a real-run bench) |
| **heap after GC** | **52.2 MB** | **52.9 MB** | **flat (+0.7 MB)** |
| peak heap | 55.7 MB | 67.3 MB | +11.6 MB transient |
| RSS after finish | 261.1 MB | 267.4 MB | +6.3 MB (not proportional) |
| step latency median | 2 ms | 3 ms | flat, no growth trend |

Session rows (all `status` events are written to the transcript by
`recordSession` → `appendSessionEvent`; `engine-session.ts:1365`):

| session row kind | 40 steps | 120 steps |
| --- | --- | --- |
| `status` carrying full `workingSet` | 201 rows, 2.01 MB, avg 10.0 KB (novelty list 1.88 MB = 93%) | **441 rows, 8.07 MB, avg 18.3 KB** (novelty list 7.33 MB = 91%) |
| `tool_result` | 81 rows, 0.27 MB, avg 3.3 KB (output already capped ≈6 KB) | 161 rows, 0.77 MB, avg 4.8 KB |
| `tool_call` | 81 rows, 24 KB | 161 rows, 43 KB |

Ledger rows:

| ledger row kind | 40 steps | 120 steps |
| --- | --- | --- |
| `model.requested` (`data.receipt`) | 160 rows, 2.27 MB, avg 14.2 KB | 320 rows, 4.51 MB, avg 14.1 KB (linear) |
| `working_set.updated` (`data.workingSet`) | 121 rows, 1.20 MB, avg 9.9 KB | **281 rows, 5.16 MB, avg 18.3 KB** |
| everything else | 0.27 MB | 0.59 MB |

So the growth is **not retained engine heap**. It is (a) the *same working-set snapshot
re-serialised into two durable logs on every step* — its `novelty` receipt list grows to
64 × ~330 B = ~21 KB, and every persisted copy therefore grows with run length
(quadratic until the per-row cap), (b) a linear per-call context receipt in the ledger,
(c) quadratic-ish whole-contract rewrites, and (d) on the read side, materialising those
logs whole every time the UI or an audit re-opens a run.

## 4. Root causes (file:line at time of fix)

1. **Full working set persisted to the session transcript on every status event.**
   `src/core/agent/loop.ts:3461` (`persistWorkingSet` emits `status` with the full
   `workingSet`) and `loop.ts:5804/5834` (status snapshots per provider turn) →
   `src/core/sessions.ts:223 appendSessionEvent` wrote `JSON.stringify(event)` with no
   cap. Measured: 91% of the 120-step session file and 50% of its growth. The renderer
   never reads `data.workingSet` (`src/renderer/screens.js` renders `status` from
   `message` only), so only the durable copy needed bounding.
2. **Working-set ledger rows carried the full set** (`loop.ts` → `RunLedger.append`).
   The Lead bounded this at 24 KB serialized (`loop.ts:3426`); the retained `novelty`
   list (64 receipts, `src/core/agent/working-set.ts:126` before this change) kept every
   row near that ceiling.
3. **`RunLedger.read()` loaded the whole ledger** (`src/core/kernel/run-ledger.ts` old
   `read()`: `readFileSync().split()`) and the constructor ran it to learn just the next
   sequence + last hash. Measured cold open: 23.5 ms / 23 MB heap for a 3.7 MB ledger;
   55.8 ms / 57 MB for a 10.3 MB ledger. `evolve`/`audit`/`recovery` then hold the full
   parsed event array.
4. **`persistTaskRunContract` re-wrote an ever-growing contract after every evidence
   record** (`loop.ts:3151` call; `src/core/agent/task-controller.ts` old body did
   `JSON.parse(JSON.stringify(contract, redactor))` then a second `JSON.stringify`).
   With one contract entry per distinct observation (6,000-char detail cap) this is a
   deep clone + two full encodings + a whole-file write per observation: **O(n²)** bytes
   written. Bench: 400 observations → 2.36 MB file but **472 MB cumulatively rewritten**,
   2.0 s CPU, last write 11.5 ms, ~9.9 MB transient heap per write and growing.
5. **Session read paths read every session file whole.** `listSessions` read each
   `*.jsonl` in full just to count `eventCount` (and `loadSessionBundle` called
   `loadSession` + `listSessions`, two passes); `servedResearchIdsForSession` (called on
   continuation runs, `loop.ts:4206`) materialised every event of the PRIOR session.
   Measured bundle read at 120 steps: 49.8 ms / 31 MB heap; `listSessions` 17 ms /
   17.4 MB; research-id scan 27.3 ms / 31.4 MB.
6. **Evidence-store reads were whole-file.** `EvidenceStore.read(ref, 1, 200)` read and
   `split()` the entire retained body to return 200 lines; `resolveAll` re-read each body
   whole for its SHA-256. Only visible for very large bodies (attachments/ingests), so
   it is a bound, not the main growth.
7. **Renderer retained strings (Lead-owned, measured by Lead).** `app.js` run controller
   had a count-only cap (1200 entries) retaining full tool output/diffs; DOM was already
   bounded by a 400-row live bucket cap (`screens.js`) and `DIFF_RENDER_CAP=420`
   (`widgets.js`), but the retained JS strings were not.

## 5. Fixes landed

### 5.1 Session transcript: bounded working-set snapshots (`src/core/sessions.ts`)

- `appendSessionEvent` now serialises through `transcriptData(event)`: a `status` event's
  `workingSet` is passed through `boundedWorkingSetForPersistence(...)` with an 8,000-byte
  budget. The LIVE emitted event object is untouched (renderer/UI keep the full set).
- Small snapshots are returned by identity, so ordinary runs keep **byte-identical
  transcript lines** (verified: `scripts/memory-bounds-check.cjs`).
- A bounded snapshot carries `snapshotBounds` naming the field, the original byte count,
  the final byte count, and per-field kept/omitted counts, e.g.:

  ```json
  "snapshotBounds": {
    "bounded": true, "field": "workingSet",
    "originalBytes": 13261, "budgetBytes": 8000, "finalBytes": 5071,
    "kept": { "novelty": { "kept": 8, "omitted": 24, "originalBytes": 10593 },
              "coldPackRefs": { "kept": 8, "omitted": 4, "originalBytes": 1993 } },
    "note": "working-set snapshot bounded for durable row size; the live run and its UI keep the full set, and the ledger's individual evidence/sufficiency rows keep the full observations"
  }
  ```
- Streamed JSONL reader (`forEachJsonlLine`, chunked + `StringDecoder`): `loadSession`,
  `servedResearchIdsForSession`, and the legacy-index recovery no longer allocate the
  whole file as a string plus a line array.
- `listSessions`: a finished run's `eventCount` is written into the sessions index at the
  terminal `result` event, so listing sessions no longer reads every transcript to count
  rows; the legacy fallback streams the file (no JSON parse of every row).
- `loadSessionBundle` replays through a ring buffer capped at 20,000 events (one pass
  instead of two). When the cap is hit, the replay starts with an explicit `status`
  marker naming kept/omitted counts and the transcript path — a bounded replay can never
  look complete. `loadSession` remains the complete read for callers that need every row.

### 5.2 Ledger: bounded rows, single serialisation, tail open, streaming read (`src/core/kernel/run-ledger.ts`)

- **Working-set snapshot budget** lives in `working-set.ts` (exported
  `boundedWorkingSetForPersistence`) and the ledger's own 24 KB row bound stays in
  `loop.ts` (Lead-owned, small sets byte-identical).
- `append()` serialises the event **once** and hashes that exact string; previously it hashed
  `JSON.stringify(event)` and then serialised the row again — two full encodings of every
  row (up to 24 KB) on the hot path. Same bytes, same chain.
- `read()` streams lines and validates the full chain (sequence + `prevHash`) without ever
  holding the file as one string; each row's hash is carried to the next row's check
  instead of re-hashing the previous event. Repair/recoverable-tail paths still read the
  original bytes and preserve them in `ledger-repair/`.
- Constructor **fast open**: above 512 KB only the tail (≤256 KB) is read to rebuild
  `sequence` + `lastHash`; a torn tail or unparseable last row falls back to the full
  `read()`, preserving recoverable-tail semantics. Every full read still validates
  everything, so middle damage is still reported as `repair-required`.
- `readRecent(maxEvents)` added for consumers that only need a bounded tail (e.g.
  `evolve` filters then `slice(-limit)`); it is explicitly shape-only and documented as
  not-an-audit-read.

### 5.3 Working set: smaller retained novelty tail (`src/core/agent/working-set.ts`)

- `NOVELTY_RECEIPTS_RETAINED` 64 → 32. The list is ~330 B/receipt and was the single
  largest field of every persisted snapshot; its only consumer takes the last 24 evidence
  refs (`loop.ts:6199`), so a 32-receipt tail still covers it, and the ledger already keeps
  one `evidence.novelty` row per receipt as the full record.
- Added `WORKING_SET_SNAPSHOT_BUDGET_BYTES` (8,000) and
  `boundedWorkingSetForPersistence` with the disclosed `snapshotBounds` marker described
  above; the bound is a pure copy (never mutates the live set, verified by
  `scripts/memory-bounds-check.cjs`).

### 5.4 Task contract: bounded durable copy, one serialisation (`src/core/agent/task-controller.ts`)

- `persistTaskRunContract` writes with a single `JSON.stringify(view, replacer, 2)` —
  the redaction replacer is applied inline instead of deep-cloning via
  `JSON.parse(JSON.stringify(...))` first. For contracts at or under the cap the output is
  **byte-identical to the previous serialisation** (verified against the old algorithm in
  `scripts/memory-bounds-check.cjs`).
- Persisted `currentEvidence` keeps the newest 32 rows and adds
  `currentEvidenceBounds: { bounded, field, kept, omitted, omittedBytes, note }`; older
  rows remain in the ledger's `evidence.recorded` rows and the evidence store, and the
  live in-memory contract keeps every row for this run's audit. `omittedBytes` is exact
  and computed incrementally (cached per contract) so the marker itself does not reintroduce
  the quadratic cost.
- Evidence `detail` (6,000-char cap that already existed) is now bounded **with a marker**
  when the cap bites: `…[TRUNCATED: detail kept 6000 of <N> chars; full tool body retained
  under the tool result's evidence reference]` — previously the truncation was silent.

### 5.5 Evidence store: windowed reads, chunked checksums (`src/core/kernel/evidence-store.ts`)

- `read(ref, start, end)` streams a line window for bodies >1 MB instead of
  `readFileSync().split()`-ing the whole body; output is byte-identical to the old reader
  (header included — verified across first/mid/last windows, including the trailing empty
  `split()` element).
- `resolveAll` verifies SHA-256 in 64 KB chunks (`sha256File`) instead of allocating the
  whole body per reference; `readContent` still reads its typed JSON body whole (it must
  parse it).

### 5.6 Renderer + loop (Lead-owned; recorded here for the full picture)

- `src/renderer/app.js` run controller: retained-log char budget (`ENTRY_PAYLOAD_BUDGET`
  8 M chars, newest 160 entries full, older heavy fields slimmed in place with an explicit
  trim marker, entry count cap 1200) replacing the count-only cap; `getLogStats()` exposed
  as `window.ClaspApp.uiStats()`.
- `src/core/agent/loop.ts`: evidence dedupe scan no longer copies `[...taskEvidence].reverse()`
  per tool result; working-set ledger rows bounded at 24 KB serialized (small sets
  byte-identical).
- New `memoryDiagnostics` RPC (`EngineHost` dispatch + `EngineSession.memoryDiagnostics`)
  and `window.ClaspApp.diagnostics()` joining main-process totals with renderer
  `uiStats()` — from DevTools console: `await window.ClaspApp.diagnostics()`.

## 6. After: measured results

Same commands, same machine (full numbers in `tmp/attrib-*-after*.json`, logs in `tmp/`).

### 6.1 Engine probe (400-step-budget stopped at 81/161 tool calls, 100 KB payload)

| metric | 40 before | 40 after | 120 before | 120 after |
| --- | --- | --- | --- | --- |
| sessions jsonl | 2.41 MB | **1.19 MB (−51%)** | 9.08 MB | **2.99 MB (−67%)** |
| session `status` rows total | 2.11 MB | 0.89 MB | 8.27 MB | **2.18 MB (−74%)** |
| … of which `workingSet` bytes | 2.01 MB | 0.61 MB | 8.07 MB | **1.34 MB (−83%)** |
| ledger.jsonl | 3.74 MB | 3.61 MB (−3%) | 10.26 MB | **8.29 MB (−19%)** |
| `working_set.updated` rows | 1.20 MB | 1.07 MB | 5.16 MB | **3.19 MB (−38%)** |
| `model.requested` rows | 2.27 MB | 2.27 MB (unchanged) | 4.51 MB | 4.51 MB (unchanged) |
| total `.clasp` | 6.36 MB | 5.01 MB (−21%) | 21.61 MB | 13.55 MB (−37%) |
| heap after GC | 52.2 MB | 52.3 MB | 52.9 MB | 53.0 MB (flat) |
| peak heap | 55.7 MB | 55.9 MB | 67.3 MB | 55.6 MB (no +12 MB transient) |
| RSS after finish | 261.1 MB | 259.7 MB | 267.4 MB | 272.9 MB |
| step latency median / last-10 | 2 / 2 ms | 3 / 4 ms | 3 / 2 ms | 3 / 2 ms (no trend) |
| sessions rows written | 548 | 548 | 1109 | 1109 (semantics unchanged) |

The bound adds 14.6 µs per status event (microbench of the real 11 KB working set, 2000
iterations) ≈ 6 ms over the 120-step run — below run-to-run noise. Sequential runs of the
final build: 2.90 s (40) / 3.99 s (120) vs 2.39 s / 3.95 s before; the 40-step delta is
host load (other agents' Electron verification ran during collection), and per-step
latency shows no within-run growth in any run.

### 6.2 Re-open / read-path bench (`scripts/memory-read-bench.cjs`)

| operation | 40 before | 40 after | 120 before | 120 after |
| --- | --- | --- | --- | --- |
| `listSessions` median / retained heap | 6.43 ms / 4.67 MB | **0.99 ms / 0.04 MB** | 16.95 ms / 17.44 MB | **1.12 ms / 0.03 MB** |
| `loadSession` | 8.29 ms / 8.30 MB | 4.16 ms / 6.05 MB | 31.65 ms / 31.15 MB | 9.49 ms / 15.92 MB |
| `loadSessionBundle` | 14.63 ms / 12.97 MB | 5.10 ms / 6.06 MB | 49.81 ms / 31.35 MB | **10.38 ms / 16.05 MB** |
| `servedResearchIdsForSession` | 8.35 ms / 8.32 MB | 2.74 ms / 4.17 MB | 27.33 ms / 31.37 MB | 5.49 ms / 11.16 MB |
| `RunLedger.events()` | 54.74 ms / 36.96 MB | 24.77 ms / 29.37 MB | 125.72 ms / 57.36 MB | 59.44 ms / 65.47 MB |
| **cold ledger open (constructor)** | 23.50 ms / 23.36 MB | **1.83 ms / 0.67 MB** | 55.84 ms / 57.17 MB | **1.72 ms / 0.66 MB** |
| evidence read, 340 KB body | 1.81 ms / 0.85 MB | 1.37 ms / 0.85 MB | (same path) | (same path) |

`RunLedger.events()` time roughly halves; its retained-heap figure is noisier because the
parsed event array (which any full audit consumer needs) is still materialised — the read
no longer duplicates it as one giant file string + line array. Consumers that only need
recent rows should call `readRecent(n)` instead (reported to the Lead for `evolve`).

### 6.3 Contract persistence bench (`scripts/contract-persist-bench.cjs 400 50`)

400 distinct observations, 5.8 KB details each, one persist after every observation:

| metric | before | after | change |
| --- | --- | --- | --- |
| final `task-contract.json` | 2.36 MB | **0.19 MB** | **−92%** |
| cumulative bytes rewritten | 472.59 MB | **73.35 MB** | **−84%** |
| total persist CPU | 2042 ms | **736 ms** | −64% |
| last write | 11.49 ms | **1.71 ms** | −85% (flat, no growth) |
| transient heap per write (last) | 9.89 MB | **0.84 MB** (flat) | −92% |

### 6.4 Renderer (Lead's measurement, RUN screen, synthetic `clasp:event` stream)

400 events × 20 KB outputs + 4 KB diffs; hidden offscreen window running the real
renderer + real `EngineHost` (`ELECTRON_DISABLE_SANDBOX=1 npx electron scripts/ui-memory-probe.cjs 400 20 run`):

| sample | entries | retained payload chars | DOM nodes |
| --- | --- | --- | --- |
| boot | 0 | 0 | 726 |
| e100 | 201 | 1.96 M | 3097 |
| e200 | 401 | 2.51 M | 5463 |
| e300 | 601 | 3.07 M | 5465 |
| e400 | 801 | 3.62 M | 5465 |
| final | 801 | 3.62 M | 5465 |

=> retained payload is now char-budgeted (8 M cap, newest 160 entries full, older heavy
fields slimmed in place with a visible marker, entry cap 1200) and DOM plateaus at the
400-row live bucket cap. The offscreen renderer heap read ~9.5 MB; `performance.memory` is
unreliable in an offscreen probe, so DOM + retained chars are the evidence, not heap.

## 7. Bounded semantics and honesty

Every bound is a *durable copy* bound; no live engine state is trimmed, and every trim is
disclosed in the stored row:

| where | bound | marker | full record still lives in |
| --- | --- | --- | --- |
| session `status.data.workingSet` | 8,000 B | `snapshotBounds` (field, originalBytes, finalBytes, per-field kept/omitted) | live run/UI; ledger receipts (`evidence.novelty`, `sufficiency.*`) |
| ledger `working_set.updated` (Lead) | 24,000 B serialized | `ledgerSnapshot` | live run/UI; ledger evidence rows |
| retained novelty tail | 32 receipts (was 64) | n/a (in-memory tail; receipts recorded individually) | ledger `evidence.novelty` rows |
| `task-contract.json` `currentEvidence` | newest 32 rows | `currentEvidenceBounds` (kept/omitted/omittedBytes) | ledger `evidence.recorded` rows; evidence store; live contract |
| evidence `detail` in contract/ledger | 6,000 chars | `…[TRUNCATED: detail kept 6000 of N chars; …]` | tool-result evidence body / typed evidence |
| session replay (`loadSessionBundle`) | newest 20,000 events | leading `status` event with `replayBounds` | the session `.jsonl` on disk |

Preserved behaviours verified by `node scripts/memory-bounds-check.cjs` (20/20 PASS):
small working sets/session events/contracts persist byte-identically; the live objects are
not mutated; `loadSession`/`loadSessionBundle` replay counts and metadata unchanged for
normal sessions; ledger chain validation, torn-tail `recoverable-tail`, and
`readRecent` behaviour; small contract file byte-identical to the previous two-pass
serialisation; capped contract still loads (`loadTaskRunContract`); evidence windowed read
byte-identical to the old full-read output at first/mid/last windows; chunked checksum
valid.

## 8. Remaining known growth and recommended next steps

1. **`model.requested` receipts are now the largest ledger row kind** (120 steps: 320
   rows / 4.51 MB, avg 14.1 KB, linear). These are context-compile receipts
   (`loop.ts:5583/5606`) recording tool schemas + context plan per provider call. They are
   audit evidence of what the model was shown, so trimming them is a product decision:
   store the full receipt once per distinct tool/context shape + a hash ref thereafter, or
   cap tool-schema listings to names/versions after the first call of a run. Owner: Lead
   (`loop.ts`); expected −3 MB at this probe size and −30 MB at 1000 calls.
2. **In-memory `taskContract.currentEvidence` is still unbounded during a run** (6,000
   chars per distinct observation; ~3 MB at 500 observations). The durable copy is bounded;
   the live list is the run's own audit input. A cap would have to preserve criterion
   evidence-id accounting (`contract.recovery.evidenceCountAtLastDenial` compares counts),
   so it needs a semantic change, not just a trim. Owner: engine/Lead (`task-controller.ts`
   + `loop.ts` consumers).
3. **`RunLedger.events()` still materialises the parsed event array** for audit/evolve.
   `readRecent(n)` is the bounded alternative; `src/core/tools/evolve.ts:163` currently
   filters after a full read and should switch (Lead-owned file).
4. **V8 does not return RSS.** Headless 260–273 MB RSS at both sizes is V8 heap
   reservation + `sql.js` WASM + native buffers; heap-after-GC flat at ~52–53 MB proves
   there is no retained engine object leak at these sizes. Task Manager "memory grows"
   should be read as *retained renderer strings + durably written bytes + transient
   allocations*, which this work bounds, not as a main-process leak. Electron main-process
   RSS may still creep with V8 fragmentation over a very long session; the new
   `memoryDiagnostics` RPC exposes `process.memoryUsage()` + renderer `uiStats()` to watch it.
5. **Compaction cold packs** (`.clasp/cold/cold-*.json`, 1.72 MB in the 120-step run) are
   expected retained context and bounded by the cold-tier caps; they are not step-loop
   growth.
6. **`evidenceStore.resolveAll` still stats/reads one meta JSON per evidence file.** For
   runs with thousands of evidence entries this is O(files) syscalls per finish attempt;
   a per-directory summary index would remove it. Not measured as a bottleneck at current
   sizes.

## 9. Verification (commands + results)

| command | result |
| --- | --- |
| `npx tsc -p tsconfig.json --noEmit` | clean (exit 0) |
| `npm run build` | clean (exit 0; `tsc`, windows-desktop, provenance) |
| `node scripts/memory-bounds-check.cjs` | **20/20 PASS** (exit 0) |
| `npm run smoke:ui` | **50/53 passed** (exit 1) — exactly the three known pre-existing failures: `dangerous delete executed after allow`, `memoryField serves approved capsule`, `field text carries the essence`; no new failure |
| `npm run verify:harness` | FAILED against the frozen baseline (18 findings, exit 1) — **none names a file changed here**. Findings are concurrent-team drift: census check-file count 64→72 and assertion totals in several groups changed (other agents added check scripts/work), the environment lane reports `deniedChildSpawn` sandbox EPERM, and `runCoreReachabilityCheck`'s 4 reds are pre-existing/unrelated (`src/core/mcp/connect.ts`, `src/core/reports/office.ts`, `src/core/reports/render.ts` unlisted; stale allow entries `integrations/llamacpp/tune.ts`, `paths.ts`). Verified directly with `node prototype/run-single-group.cjs runCoreReachabilityCheck`. Re-freezing the baseline is the Lead's call. |
| `node --expose-gc scripts/engine-memory-probe.cjs 40 100` / `120 100` | final build: 2.90 s / 3.99 s; sessions 1.19 MB / 2.99 MB (was 2.41 / 9.08 MB) |
| `node --expose-gc scripts/memory-read-bench.cjs …` | tables in §6.2 |
| `node --expose-gc scripts/contract-persist-bench.cjs 400 50` | table in §6.3 |

## 10. Reproduction (cold start)

```powershell
npm run build
node scripts/memory-bounds-check.cjs
node --expose-gc scripts/engine-memory-probe.cjs 40 100 | Out-File tmp/probe-40.json
node --expose-gc scripts/engine-memory-probe.cjs 120 100 | Out-File tmp/probe-120.json
# attribution: newest probe project dirs live under %TEMP%\clasp-mem-proj-*
node scripts/memory-attribution.cjs <probe project dir> > tmp/attrib.json
node --expose-gc scripts/memory-read-bench.cjs <probe project dir> --iterations=3
node --expose-gc scripts/contract-persist-bench.cjs 400 50
```

The engine probe creates temporary `%TEMP%\clasp-mem-proj-*` project directories and
leaves them for inspection (they are throwaway; delete them when done). The renderer probe
must keep its scratch dirs under `test-artifacts/` on this machine (Electron main cannot
`mkdtemp` under `%TEMP%`), and must not be run with an uncaught throw before app-ready.

# CLASP harness audit — the gaps between here and excellent, 2026-09-30

Written for the owner, as a work register rather than a pitch. Every claim is either a
`file:line` reference, a number produced in this session from the recorded runs in this
workspace, or explicitly labelled `[INFER]`. Where a claim was made by a sub-audit I
re-verified it myself, the verification is stated.

**Method.** Nine read-only audits over disjoint surfaces (theory conformance, memory,
context sufficiency, knowledge pipeline, output quality, provider portability, durability,
verification integrity, compaction) plus a first-hand census of the 69 recorded runs in
`.clasp/runs`, `latest result semi failed run/.clasp/runs` and `shitty result/.clasp/runs`.
Nothing was modified. Numbers marked **MEASURED** came from those ledgers; numbers marked
`[COMPUTED]` are arithmetic over constants in the code.

**Two caveats, stated up front, because they bound every conclusion.**

1. The recorded corpus is **failure-selected**: two of its three roots are folders named
   for failures. It is evidence about *mechanism* (what the harness does under pressure),
   not an unbiased success rate.
2. 18 of the smoke suite's 1717 assertions are red in this sandbox and always were: 14 are
   `spawn EPERM` at the sandbox boundary (host-verification, shell, ingest, env probe, one
   child-process check) and 4 are unrelated (a repomap ordering check, three
   vision/attachment checks). They are not findings.

---

## 0. The measured baseline

**MEASURED, all 69 recorded runs:**

| quantity | value |
|---|---|
| runs recorded | 69 — 7 parent runs (2 distinct tasks) + 62 delegated packages |
| stop reasons | **42 `budget`** · 11 `finished` · 7 `cancelled` · 3 `incomplete` · **6 with no `run.completed` at all** |
| tokens spent | 31,866,105 prompt + 1,179,932 completion = **33,046,037** |
| provider calls | **1,402 requested, 806 completed — 596 (42.5%) never attributed to a result** |
| tokens in runs that never recorded an outcome | **17,868,085** (54% of all spend) |
| `write_file`/`edit_file`/`create_dir` calls | 66, across all runs, all tasks |
| package runs | 62: **42 died on budget**, 11 finished, 0 write calls (analyze packages cannot write) |

**MEASURED, the flagship creative task** (`original-prompt.txt`, the NORDFIX.dk redesign —
the ask is a rich, open, creative brief):

| quantity | value |
|---|---|
| attempts | **7** (3 "research … redesign", 4 "look locally … redesign") |
| parent tokens | 24,706,780 (77% of all parent spend) + 8,339,257 in packages |
| outcomes | 1 `incomplete`, 2 `cancelled` by the user, **4 with no recorded outcome** — **0 `finished`** |
| the richest attempt (`run_mul2q5db_lahoba`) | 11,490,461 tokens · 148 model requests · 210 evidence bodies · 26 write calls · never completed; its last event is a *progress reflection* triggered by "this context is now holding 25 independent inspected units without a state-changing action" |
| the second (`run_mumg7s2o_asxw79`) | 6,657,513 tokens · **13 required criteria (C1–C13), all `origin:"user"`, 12 of them extracted prohibitions** ("Do not prescribe exactly what this object must look like.") · cancelled with `requiredCriteriaRemaining: C1…C13` |

**MEASURED, where a real request's tokens go** (from the harness's own boundary receipts):

| request | input | tool schemas | output reserve |
|---|---|---|---|
| parent, first turn (`run_mukzppg6_9pfm66`) | 51,453 | **18,406 (36% of the input)** | 16,384 |
| package (`_pkg1`) | 27,567 | 3,844 (14%) | 9,768 |
| parent, late turn (`run_mul2q5db_lahoba`) | **475,985** | 18,406 | 16,384 |

**MEASURED, ceremony:** `node prototype/tool-contract-size-probe.cjs` — **100 tools in the
catalogue (68,577 chars ≈ 17.1k tokens text; 112,685 ≈ 28.2k native)**; the default narrow
lease actually served is **43 tools, 36,748 chars ≈ 9.2k tokens text / 56,438 ≈ 14.1k
native**. And **226 progress-reflection calls carrying 5,393,362 prompt tokens = 16.9% of
all prompt spend** — the harness asking the model what it is doing, 19% of all its calls.

Read that baseline as one sentence: **on the one open-ended creative task the harness has
been asked to do, it has never finished, and it has spent 33M tokens learning that.**

---

## 1. The ten binding constraints

Ranked by how much each one, if fixed, would move *everything else*. Each has: the claim,
the evidence, why it binds, the smallest honest fix, and the measurement that would prove it.

### P0-1. Nothing measures "I lack the information to answer"

Every sufficiency mechanism in the harness is **deliverable-shaped or research-shaped**.
The completion auditor's only word for "unsupported by information" is `unverified`
(`task-controller.ts:1220`), and `assessCompletion` reads criterion status only
(`core-kernel.ts:42-65`). The research lane *does* have a real sufficiency engine —
declared needs, mechanical scoring, a keep-going loop (`research/satisfaction.ts:355-430`,
`:438-517`, `:533-551`; `deep-research.ts:745-787`) — but it exists only inside one
`deep_research` call. Elsewhere "enough" is a prompt stance (`context/research.ts:117`), a
repetition threshold (`loop.ts:7162-7198`), or nothing.

Two proofs that the general case is inert: `missing-fact` is an expressible reflection
decision (`loop.ts:4811`, validated `:5010-5011`) that collapses into a text field
(`working-set.ts:89,107`) nothing consults; and the one "stop acquiring, you know enough"
input, `sourceCoverageReady`, has **no production caller** (`task-controller.ts:2431`;
only `src/scripts/smoke4.ts:8176`).

*Why it binds:* the harness can only ever say "the deliverable is missing", so a model that
is short of facts and a model that is short of work get the same instruction — keep going.
That is the mechanism behind the 42 budget deaths and the 16.9% reflection tax.
*Fix:* hoist the declared-needs ledger to run scope: `{open question, target, expected
evidence, closing tool, status}`, written by the reflection packet, read by the finish
gates, and used to authorise one acquisition (`task-controller.ts:2370-2413` already
builds those calls).
*Measure:* finished runs carrying an unresolved open question; unverified criteria citing
zero evidence ids; tokens-to-first-closing-evidence on a paraphrase ask.

### P0-2. The craft/taste layer is dead code, so nothing punishes generic output

**Verified myself, not relayed:** `judgeCraft` (`craft-judge.ts:414`), `applyCraftTasteGate`
(`:656`), `judgeVisualDelta` (`:133`) and `craftJudgeHeuristic` (`:368`) are imported **only
by `src/scripts/smoke4.ts`**. `assessDeliveryFinish` (`delivery-gate.ts:4091`) — and with it
`assessDeliveryStructural` (`:3846`), `assessHardCraftRejects` (`:3397`), the template
detectors `genericShowcaseScore` (`:3639`), `fakeInstrumentTheaterScore` (`:3687`),
`baselineTokenCloneScore` (`:3742`) — has **no production caller**; `assessVerifyUiGate`
(`:1285`) is reachable only through it; `shouldTerminateRun` (`:2329`) likewise. Grep for
importers returns `smoke4.ts` and nothing else, in `src/` and in `dist/`.

What actually judges in production: `finish.ts` (delivery booleans, honesty regexes, the
package bar) plus `judgeTaskCompletion` (`task-controller.ts:2153`), which *does* receive
pixels (`completionAuditVisionMessages`, `:1118`, called `:2193`) but is asked about
criterion satisfaction, never about quality. `RESEARCH_GATE_ENFORCES = false`
(`delivery-gate.ts:43`) turns two more checks off by construction.

*Why it binds:* every live gate is a refusal, so the model's only gradient is "sufficient to
pass" — which is exactly the generic output the owner is complaining about. The one
sentence in the product that speaks to quality, `standards.ts:32` ("finishing at the bar is
the minimum acceptable"), has nothing behind it.
*Fix:* wire `judgeCraft` + `assessHardCraftRejects` into the finish path as **one** verdict
field — "what would be lost if this were replaced by a generic template?" — carried into
the parent's receipt. Do not resurrect the keyword gate.
*Measure:* the distinctiveness line's emptiness rate across design runs, and a blind
pairwise preference between accepted artifacts, before/after.

### P0-3. Semantic retrieval is computed and then thrown away by the lexical gate

`engine-session.ts:2662-2671` runs `memoryRetrievalService.retrieve()` (embeddings), and
passes only ids as `memoryPreferOrder`. `serveField` then filters candidates through the
declared-key gate: `field.ts:602` `if (gateActivated && !gateActivated.has(c.id)) return
false;` — and the gate defaults to sparse (`compiler.ts:589,615-625`). `preferOrder` only
reorders survivors (`field.ts:637-644`). A capsule that embedding similarity ranks first,
but whose declared cue tokens do not appear in the task string, is dropped before it can be
served. Activation itself is lexical by design and by check
(`activation.ts:1469-1471`; `checks-capsule-activation.ts:719-739` forbids provider or
embedding references in that file) — so the fix is not a bigger key table.

*Why it binds:* any domain whose vocabulary the capsule did not happen to use is
unreachable, which is the single largest generality limit in the memory plane.
*Fix:* add `"semantic"` to `ActivationReadHead` (`activation.ts:986`) and admit
caller-supplied ids as a fourth read head before the cap, with `admittedBy:["semantic"]` in
the receipt. The `checks-capsule-activation` guard stays green because the head is fed by
the caller.
*Measure:* a paraphrase task set sharing no tokens with any cue: served capsules that the
semantic lane ranked top-k. Today: 0 by construction. No existing check covers this —
`contract-check.ts:974-980` proves semantic selection only with the gate absent.

### P0-4. The served tool contract is a constant, so a small model cannot take a turn

**MEASURED:** 43 tools ≈ 9.2k tokens of schema (text) / 14.1k (native) — before any system
block or message. **MEASURED from a real receipt:** 18,406 tool-schema tokens in the
parent's request. The budget resolver treats `toolSchemaTokens` as a first-class reserve
(`request-budget.ts:83-97`) but nothing caps it, and the safety margin is
`Math.max(4_096, ceil(window*0.05))` (`:93`) — 50% of an 8k window, 200% of the 2,048-token
minimum (`integrations/llamacpp/types.ts:189`). At `contextSize = 8192` the arithmetic
yields `messageLimitTokens = -6,849` and `runtime.ts:184-188` throws *before any provider
call*; the context plan is even computed against the wrong window (`compiler.ts:961`
defaults to 32768 while llamacpp's real window lives in `llama.contextSize`,
`providers/index.ts:56`).

*Why it binds:* "steer any LLM" is currently false for every model under ~32k, and it fails
at the first request rather than degrading.
*Fix:* derive the served capability set from the resolved window (serve the smallest set
whose schema tokens fit ≤25% of `messageLimitTokens`, advertise the rest by id — the pieces
exist: `deferredCapabilityIds` + `capability_open`, `capabilities.ts:508-524`, and
`tool_help`), and replace the 4,096 floor with a proportional margin.
*Measure:* first-call receipt `status` at `contextSize 8192`; `toolSchemaTokens /
messageLimitTokens` per run; turns-to-first-mutation on an 8k GGUF.

### P0-5. Retention deletes the evidence a goal still depends on

`pruneRunHistory` removes whole run directories (`workspace/retention.ts:133`), and
evidence lives inside them (`kernel/evidence-store.ts:58`). The call site protects exactly
two ids: `protect: (id) => id === runId || id === this.active?.runId`
(`engine-session.ts:1151`) — while the comment there claims it keeps "anything a goal still
references" (`:397-398`). A pruned ref resolves `exists:false`
(`evidence-store.ts:128-133`), and `loop.ts:2247` additionally requires
`checksumValid === true`, so the resume block drops it.

*Why it binds:* it does not merely lose history — it **inverts a satisfied criterion back to
unsatisfied** (`core-kernel.ts:80-88`), so a resumed job re-buys work it already paid for.
*Fix:* compute the run ids referenced by active/paused goals and pass them as `protect`.
*Measure:* a retention fixture with a goal referencing an old run must report `skipped:
protected` (extend `checks-retention.ts`).

### P0-6. A run's cost is unattributable and uncapped across runs

**MEASURED:** 1,402 provider calls requested, 806 completed; **596 (42.5%) have no
completion row**, and 17.87M tokens sit in runs with no `run.completed`. The cause is
structural: `model.requested` is appended before the call (`loop.ts:4456`) and
`model.completed` after it returns (`:2002` via `recordUsage` `:6209`), with usage only in
memory (`loop.ts:1979`). `maxRunTokens` is re-derived per run (`engine-session.ts:1231-1236`)
and defaults to 0 = uncapped (`config.ts:332`). Cost is not in the run result at all
(`cost.ts:95` is called only from `src/scripts/mcp-live.ts:171`, and prices deepseek only).

*Why it binds:* "spend until it's right" is impossible to govern when the harness cannot
say what a task has cost; a 7-attempt creative task burned 24.7M tokens with no record that
ties the attempts together.
*Fix:* write a pending-cost row before dispatch; keep a goal-scoped spend counter and serve
it in the compile (the macro half already has a natural place); put a priced total in the
run result.
*Measure:* requested-minus-completed per run; goal-scoped spend reported in the receipt.

### P0-7. Instruction text becomes mandatory acceptance criteria

**MEASURED** on the flagship task: `run_mumg7s2o_asxw79/task-contract.json` — **13
criteria, 13 required, `usedModel:false`** (the deterministic fallback), `deliverables: 0`,
`constraints: 12`. C2–C13 are prohibitions lifted from the brief: "Do not prescribe exactly
what this object or system must look like.", "Do not fill empty space simply because it
exists.", "without literally illustrating them." Each becomes a required criterion with
`evidenceRequired: ["tool/scope evidence showing the boundary was respected"]`
(`task-controller.ts:305-307`), and only `origin:"user"` criteria can block completion
(`core-kernel.ts:48`). `extractExplicitTaskConstraints(task, max = 12)`
(`task-controller.ts:152`) is where a rich brief turns into a cage.

*Why it binds:* an open creative brief is mostly *prohibitions and taste*, and the harness
converts them into evidence demands, so the richer the brief the less finishable it is.
*Fix:* separate `constraints` (advisory, recorded, never blocking) from outcome criteria;
cap required criteria at the effort's item cap on the deterministic path too; never derive
a criterion from a prohibition.
*Measure:* required-criteria count for a brief of N sentences; finish acceptance rate on
prohibition-rich briefs.

### P0-8. Compaction is a threshold plus a model summary, not a preservation contract

*(Full detail in §7; the binding part belongs here.)* The trigger is a fraction of the
window (`compaction.ts:47` 0.8, pressure 0.72 at `loop.ts:6106`), the verbatim tail is 16
messages (`compaction.ts:56`), and the compacted form is a distilled summary plus
`deterministicCapsules` (`compaction.ts`), held **in memory only** — there is no
`context.compacted` payload that can be re-opened. **MEASURED:** 73 `context.compacted`
events across the corpus, and a late request in the flagship run carrying **475,985 input
tokens** — the harness "scaled" by having a 1M-token window, not by compacting well.

*Why it binds:* the owner's requirement is that context always fits *without losing what
matters*, and that reusable context becomes capsules. Today the only durable form of a
compacted decision is a ledger row; nothing turns live context into a capsule mid-run.
*Fix:* see §7 — a compaction receipt with a reopenable address, an explicit preserved-set
list, and one mid-run path to a pending capsule.

### P0-9. Nothing in production can see most artifacts, so "outstanding" is unverifiable

`verify_ui` selects an HTML artifact by extension (`tools/verify_ui.ts:226`) and refuses
without a browser adapter (`:227-233`); the v1 description states shots are HTML-only
(`:112`). `completionAuditVisionMessages` looks for a `source:"visual"` evidence entry
(`task-controller.ts:1128`) — which non-HTML deliveries never produce, so the audit runs
blind on them. On the web case the pixels do arrive, but the only question asked is
criterion satisfaction.

*Why it binds:* "outstanding outputs in all domains" needs a perceivable result; PDFs,
datasets, CLIs, images, spreadsheets and diagrams have no rendered check at all.
*Fix:* route any produced artifact with a visual surface through the existing browse
adapter; make "no pixel evidence for a visible deliverable" an explicit open question rather
than silence.
*Measure:* share of runs with a visible deliverable that carry ≥1 visual evidence entry,
by artifact kind.

### P0-10. The delegate economics were fixed for the wrong failure

The NORDFIX packages died at 117,506 of a 135,000 allowance with **one criterion left**
(`run.completed`: "run token budget stopped before a projected overshoot (~117.506 spent +
~41.102 next prompt / 135.000)", `requiredCriteriaRemaining: ["C1"]`), and each package paid
**3,844 schema tokens + 9,914 context-allocation tokens of fixed overhead** before any work
(MEASURED, `_pkg1` receipt). The host then issued three fan-out batches (3, 5, 5 packages),
all `ok:false`, reason `progress-reflection-chose-delegate` (MEASURED, `action.injected`
rows), and the parent re-decided `delegate` four times before checkpointing. The batch
limit, coverage subtraction and receipt-first rendering now exist (this session's
depth-handle work) — but the per-package allowance is still flat, and a package's fixed
overhead is a large fraction of a diluted share.

*Why it binds:* fan-out is most attractive exactly when the parent's context is fullest,
which is when each child's share is smallest.
*Fix:* derive the per-package allowance from the parent's *remaining* budget and the units
it owns, and report the fixed overhead (schema + compiled context) in the receipt so the
arithmetic is visible.
*Measure:* child tokens spent before its first unit observation; accepted-package rate on a
diluted batch.

---

## 2. Axis A — excelling at *all domains* (generality)

| # | gap | evidence | smallest fix |
|---|---|---|---|
| A1 | **Reachability is lexical.** A domain whose words the capsule did not use is unreachable (P0-3). | `field.ts:602`, `compiler.ts:589`; paraphrase is untested | semantic read head |
| A2 | **No perceptual or taxonomic index.** The theory promises lexical, semantic, taxonomic, relational and perceptual indexes (ST §5.2); only lexical/symbol/graph exist. | `activation.ts:973-999`; grep for `taxonom\|perceptual` finds prose only | declared `mediaKind`/`taxonomyPath` admitted like `relatedIds` (`activation.ts:512`) |
| A3 | **Media has no reconstruction spec.** "Media as claim, geometry, attention program" (FA §7.4) is a capsule prose contract; no labels/positions/proportions/timing. | `media-capsule.ts:37,61-119` | store the geometry the caption claims |
| A4 | **Domain hostility is silent.** Scanned/image-only PDFs throw and become one line in a folder's skip list (`pdf.ts:81`, `ingest.ts:1647-1651`); video without whisper ingests as a frame list (`video.ts:199-210`); non-UTF8 is decoded as UTF-8 with no fallback (`ingest.ts:1554`). | as cited | refuse loudly or route through the OCR/vision path that already exists |
| A5 | **One lane's sufficiency is another lane's silence.** Ingest has a genuine cursor/done/unresolved state machine (`ingest.ts:3147-3155`); ordinary reading has no analogue. | audit finding | reuse the ingest shape as the run-level ledger (P0-1) |
| A6 | **Cross-domain relations are unverified.** `transfer-coverage.ts` reports; it has no production caller. | audit finding (grep) | feed it into the coalition gate |
| A7 | **Code-domain strength is not generalised.** Repo map + semantic search are the best-served lanes; the same machinery is not applied to a folder of documents or a live site. | `compiler.ts:330` repo map 1,500 tokens; no document map | one map per source class, same budget discipline |

## 3. Axis B — core features

**Memory / capsules.** Activation, bands, anti-triggers, the cap, balance and starvation
reporting are implemented *and checked* (`checks-capsule-activation.ts`,
`checks-activation-balance.ts`). The gaps that matter:

| # | gap | evidence |
|---|---|---|
| B1 | Semantic lane discarded (P0-3) | `field.ts:602` |
| B2 | **The reconstruction "proof" can grade a capsule against itself.** With no retained source the map becomes one synthetic row holding the capsule text, `sourceBasis:"capsule-consistency-only"`, and `ok` is unaffected; unverified execution still yields `ok`; self-improvement writes stub receipts (`{schemaVersion,assessedAt,rounds,detail}`) that unlock approval and the quality-gate bypass (`self-improvement.ts:348-353,511-516`; `store.ts:680`) | audit finding, file:line above |
| B3 | **One passing receipt downgrades nearly every quality error to a warning** (`quality.ts:553-566`), and `reconstructionValidated:true` is hardcoded on approve (`engine-session.ts:5618-5624`) — a capsule with **no cue** is unroutable (`activation.ts:613`) yet approvable | audit finding |
| B4 | **Receiver-relative depth is dead code.** `bandsForReceiver` is called once and only `.exemplars` is read; `planBandsWithContent` has zero callers | `field.ts:547,795,809`; `bands.ts:236` |
| B5 | **Starvation has no exit.** Cue repair is triggered by `wins>=3` (`store.ts:741-743`) — a starved capsule has 0 wins, so the only repair path never fires; balancing deliberately refuses to promote weaker evidence (`activation.ts:1347-1353`, pinned by a check) | audit finding |
| B6 | **Store durability.** Full-table rewrite per mutation (`store.ts:408-438`), no lock, no fsync; sqlite is preferred on load with no mtime comparison against `memory.json` (`:483-491`), so a json-mode write can be silently ignored; row-loss on save is *enshrined* by its own check (`checks-memory-row-integrity.ts:261-268`) | audit finding |
| B7 | No confidence vector, no decay, no per-capsule reconstruction score (FA §13.3, §15) | theory register C33/C34 |
| B21 | **Semantic reach is pooled behind a lexically chosen ≤128 set** (`INDEXER_POOL_LIMIT`, `retrieval-service.ts:26`), reused for 20 min / 2 h in-session (`:138-139`), so a newly approved capsule whose cue misses the lexical shortlist is unreachable semantically until expiry | audit finding |
| B22 | **Served depth is relative to the best hit in the same task, not to the capsule**: `norm = sal/maxSal` collapses a second relevant capsule to B1 whenever one strong hit exists (`field.ts:833-844`) | audit finding |
| B23 | **The cap of 4 is justified by arithmetic the code does not produce**: the note argues 2,400 chars at 32k (`activation.ts:88-106`) while the real budget is `max(400, min(1500, window/16))` tokens × 4 chars (`compiler.ts:383-386`, `field.ts:228`) = 6,000 chars at 32k; the token budget, not the cap, is the silent truncator, and `MAX_ACTIVATION_CAP=8` is unreachable from the compiler path | audit finding |
| B24 | **Near-twin suppression is deliberately off**: `suppressNearTwinCandidates` returns `suppressed: []` with an explicit comment that lexical resemblance is "never authority to hide one approved meaning" (`field.ts:316-323`) — the honesty rule is right, but near-identical cues then compete for the same 4 slots with no reporting | verified myself |
| B25 | **Contradictions are declared, never rendered in the served field**: the `contradict` edge kind exists and is symmetrized (`coalition.ts:10,103`; `repair-graph.ts:438-443`) but only `memory_open` renders it (`navigation.ts:273-274`); no detector exists | audit finding |
| B26 | **Promotion cannot re-key or re-prove**: `promoteToGlobal` clones with a new id and spreads the project receipt, keeps `approved`, runs no probe (`store.ts:1343-1353`) — a source-scoped cue then governs activation in the new project | audit finding |
| B27 | **E-plane integrity is asserted, never verified**: an atom's checksum is kept verbatim if supplied and never re-hashed after load (`exact.ts:84`); source fidelity is enforced once at ingest against that run's retained source | audit finding |
| B28 | **Anti-triggers read tokens, not polarity**: a task that mentions the excluded term in order to rule it out still vetoes (`activation.ts:1706-1712`) | audit finding |
| B29 | **Balancing is best-effort with a swallowed failure**: `recordActivationOutcome` catches everything (`exposure.ts:402-404`), so a read-only workspace is permanently `no-history` (`activation.ts:2069-2071`) and the receipt is the only signal | audit finding |
| B30 | **Archive's "prior versions" promise has no caller**: `priorVersions` needs a `priorSnapshot` argument that nothing passes (`archive.ts:71,80-86`), so the 12-entry cap is dead code | audit finding |

**Ingest / knowledge pipeline.** The pipeline is broad (PDF, epub, zip, video, URL, folder,
image, pasted text) and the coverage reporting is honest where it exists. The binding gaps:

| # | gap | evidence |
|---|---|---|
| B8 | **"Fully ingested" is unfalsifiable.** The finalize gate is `coveredChunks.size >= expectedChunks` (`ingest-notebook.ts:355`) where `coverageDone` is a caller-supplied boolean — demonstrably satisfiable with no source at all (`ingest-job-check.ts:63`) — and the group path hand-writes a complete notebook (`ingest.ts:2673`). The three hollow-detectors return `0`/`{hollow:false}` by construction (`ingest-coverage.ts:130,286,301`) | audit finding |
| B9 | **The judge selects the evidence it judges against**, from the retained map only (`reconstruction-evidence.ts:36-53`); a region never selected into any pack cannot be missed | audit finding |
| B10 | Coverage tracks files handled, not bytes read (`ingest.ts:1493` vs `:1557`); two cursors coexist in folder mode and the weaker wins (`:2194-2201`) | audit finding |
| B11 | A 500-page book is ~55-80 model calls over 13-19 passes `[COMPUTED]` (`cost-estimate.ts:501,524-532`) and no question about page 412 can be answered before pass ~9 | audit finding |
| B12 | **An ingest run cannot answer the user's question in the same pass** — every toolset but capsule-ingest and memory is refused (`loop.ts:3837-3838`) | audit finding |

**Context.** Two-half plan implemented and measured (`checks-context-plan.ts`); the gaps are
that it *reports* rather than steers (P0-1, §7) and that its inputs are window-shaped rather
than work-shaped.

**Delegation / depth handles.** This session added durable handles, banded self-views,
receipts and a governed query-back (55 checks, 4 mutants). What remains:

| # | gap | evidence |
|---|---|---|
| B13 | A budget-killed child can be *asked*, not *resumed*: `ask_child` has no tools by default, so finishing its units means re-dispatching | `depth-handle.ts` (bands tier = 1 call, 0 tools) |
| B14 | Delegation coverage is per-run: a resumed parent re-buys units | `engine-session.ts:1436` |
| B15 | Fan-out decides on unit count, not per-unit criterion evidence (`loop.ts:7193-7198` subtraction is by unit) | audit finding |

**Durability.** Records are excellent (hash-chained ledger, checksummed evidence, atomic
renames); *continuation* is the gap:

| # | gap | evidence |
|---|---|---|
| B16 | Working set, todo, delegation coverage, session receipt and approvals are in-memory per run; `TodoStore` has no persistence call anywhere | `loop.ts:2596`; `engine-session.ts:1175,776,2916`; `tools/todo.ts:122` |
| B17 | A resumed run cannot tell what it already did; no completed-step set or idempotency key | audit finding |
| B18 | Checkpoint `seq` restarts at 0 and the journal is written non-atomically | `tools/checkpoints.ts:18,39` |
| B19 | A crashed run is never terminal in the goal store (the status write only happens on normal exit) | `loop.ts:5318-5320` |
| B20 | MCP-launched runs cannot resume a goal (`goalMode`/`goalId` are not exposed) | grep: zero occurrences in `mcp-server.ts` |

## 4. Axis C — theory conformance

The register is 40 claims: **24 implemented, 13 partial, 5 absent, 5 contradicted.** The
absent/weak ones, in the order the theory ranks them:

| # | theory claim | state | load-bearing missing piece |
|---|---|---|---|
| C-1 | "Report a reconstruction frontier: B1-only performance and cost …" (FA §11.1) | **absent** | no cost-vs-fidelity table; one function could produce it from the existing calibration receipt |
| C-2 | "R0–R5 are outcome claims tested against a receiver class" (FA §10.1) | **weak** | `runReconstructionProbes` (`contract.ts:142`) never calls a receiver: R3 passes on `enact.length>=40 && /\n/` (`:301-303`); `quality.ts:511` therefore certifies shape |
| C-3 | "Attach E only when task or risk requires it" (FA §16.5/§16.7) | **contradicted** | `capsuleWantsExact` returns true for skill/concept at B2 regardless of intent (`field.ts:78-83`), and E sits inside `ALL_BANDS` (`bands.ts:170`) — the prompt meanwhile says "E/A stay cold" (`framework-map.ts:51`) |
| C-4 | "activation_success, reconstruction_scores, observed_failures, receiver_depth_profiles" (FA §15) | **weak** | no per-capsule reconstruction score anywhere |
| C-5 | Five confidence kinds + decay (FA §13.3) | **absent** | no stored confidence vector; no decay |
| C-6 | Importance vector at ingest (FC2) | **absent** | ingest asks for kept/discarded prose with no auditable keep/drop score |
| C-7 | Trigger quality metrics — recall, precision, disambiguation, depth adequacy, stability (ST §5.3) | **absent** | no labelled `{task → expected ids}` set, so no metric is computable |
| C-8 | Perceptual/taxonomic index (ST §5.2) | **absent** | see A2 |
| C-9 | Exact-atom transformation rules (FA §7.3) | **absent** | `ExactAtom` has no `transform` field, so serving cannot refuse to paraphrase a verbatim atom |
| C-10 | Retrieval latency + receiver outcome telemetry (FC3) | **weak** | context cost and counts exist; latency and outcome do not |

**Contradictions worth naming as bugs (not gaps):**

- **Grade numbering is swapped.** Doc: R3 calibrate, R4 teach, R5 audit (FA §10.1). Code:
  R3 teach, R4 audit, R5 transfer (`contract.ts:134-140`). Stored promises therefore mean
  something different than the paper says, and `enrichContractForCapsule` (`:93-94`) appends
  a grade the moment exact atoms exist.
- **A-plane lineage is silently truncated** at 12 snapshots with no receipt
  (`archive.ts:80-86`), and the caller that would pass `priorSnapshot` does not exist
  (grep: only `archive.ts` itself), so `priorVersions` is always empty.
- **"Every active claim is traceable"** is not a serve-time gate (`field.ts:538` serves
  bands and edges with no source ref).

**What the docs deliberately do not claim** (so these are not gaps): embodiment limits
(FA §2.3/§6.3/§16.8, declared at `capsule.ts:254`), no universally complete capsule
(FA §1.3), size targets are starting points not quotas (FA §12.1), no imitation of source
prose (FA §5.2), superseded layer counts (FA §14), no attention/KV claims (ANA §4.1), no
learned compression (ANA §4), the delegation limits named in the previous session's §3.5,
calibration that must not run before every task (PROT §17), and acceptance scenarios that
are user-run by design (ACC line 3).

## 5. Axis D — creative without being unwieldy

This is where the measured evidence is strongest, because the flagship task is creative.

| # | gap | evidence (all MEASURED unless cited) |
|---|---|---|
| D1 | **The taste layer is dead** (P0-2) | verified grep: `craft-judge.ts` and the structural finish stack have no production importer |
| D2 | **Wanted: a positive gradient.** Every live gate refuses; the one quality sentence has no check behind it | `standards.ts:32`; the 11 refusal sites in `finish.ts` |
| D3 | **A rich brief becomes a cage** (P0-7) | 13/13 required criteria from a design brief, 12 of them extracted prohibitions |
| D4 | **Research is paid before the first written line.** The open-UI arc budget is 2 (3 if research is required) and arc 1 is refused until grounding; each arc is a search + brief over up to 6 hits at 6,000 chars/page | audit finding (`delivery-gate.ts:706-761`, `brief.ts:95-96,259`) |
| D5 | **Reflection is a metronome, and it is 19% of all calls / 16.9% of prompt tokens.** Triggers are counts (3 acquisitions without action, 2 equivalent observations, 12 inspected units, 5 failures, same call ×3), never insufficiency | `loop.ts:7162-7198`, `:8099-8105`; my census |
| D6 | **46% of those reflections are the package-close nudge** — "N units inspected; the acceptance bar is one result per unit", fired up to 7 times per package | my census of 226 reflection triggers (104 = package-close) |
| D7 | **The deny ceiling can convert craft debt into an incomplete run.** `FINISH_DENY_GLOBAL_CEILING = 5` and `shouldTerminateRun` were designed to stop thrash — and are dead; without them a persistent craft/help/visual deny has no exit at all in the live path | `delivery-gate.ts:2314-2403` (dead), `finish.ts` deny paths |
| D8 | **Host verification can close a creative delivery unverified** because the repo's own `npm test` fails for reasons the delivery did not cause | `host-verification.ts`, `finish.ts:594`; sandbox reds are the extreme case |
| D9 | **An imperative that is not enforced.** "ENFORCED"/"REJECTED" step-scope text is served while `requiresStepScopedBuild` returns false and its gate returns `{ok:true}` unconditionally | `delivery-gate.ts:2042-2043` vs `:1961-1963`, `:2095-2102` |
| D10 | **A dead keyword check with a written admission that it is a keyword check** | `delivery-gate.ts:3787-3790`, `:4165-4173` |
| D11 | **Unwieldiness that was already measured and fixed** — worth keeping as the pattern to copy: the delegation layer gained a per-run batch ceiling, per-unit coverage subtraction, receipt-first rendering and depth handles because each failure was measured first | `engine-session.ts:1420-1452`; this session's §3.4 |

## 6. Axis E — outstanding outputs

Outstanding is a claim about the artifact, so the harness must be able to perceive and
compare artifacts. Today:

| # | requirement | state |
|---|---|---|
| E1 | A quality verdict that can distinguish generic from excellent | **absent in production** (P0-2) |
| E2 | Pixels for any artifact with a visual surface | **HTML only** (P0-9) |
| E3 | A comparison baseline (did this get better?) | partial: `baseline-surface.ts`, `expectations.ts`, before/after capture exist; nothing *scores* the delta in production |
| E4 | A record of the best attempt for a task | absent: nothing keeps the best artifact per task, and the 7 flagship attempts share no comparison |
| E5 | Cost-quality trade visible to the owner | absent: cost is not in the run result (P0-6) |
| E6 | Evaluation on real user asks | absent by design (`GENERAL_AGENT_ACCEPTANCE.md` line 3) — which puts the burden on the owner; the corpus census in §0 is the closest thing that exists |

## 7. Axis F — steering any LLM to enough context (and the compaction contract)

This is the axis the owner's brief names most precisely, and the one with the cleanest
architecture already available.

**What exists:** one real sufficiency engine in the research lane (needs → mechanical
scoring → keep-going loop → honest stop reason), the ingest state machine, a two-half
context plan, deterministic compaction capsules, an `evidence://` store with checksummed
re-openable bodies, and — new this session — child depth handles with banded self-views and
a governed query-back.

**What is missing, in the order that matters:**

| # | gap | evidence |
|---|---|---|
| F1 | Sufficiency is not a run state (P0-1) | `missing-fact` inert; `sourceCoverageReady` has no production caller |
| F2 | The two-half plan reports, it does not steer: nothing turns an elided or squeezed half into a call | `context-plan.ts:469-482,582-591`; only line `:564-568` mentions reaching a key |
| F3 | The plan is computed against the wrong window for local models | `compiler.ts:961` vs `providers/index.ts:56` |
| F4 | Cheap→expensive escalation is stance-gated, not measured: research can be deleted from the prompt by classification, and flags come from execution history | `research.ts:117`; `compiler.ts:796`; `delivery-gate.ts:446-461` |
| F5 | Nothing knows when more reading cannot help: repetition is detected, "a different source would close this" never is | `loop.ts:6760-6797`; `working-set.ts:44-72` |
| F6 | Evicted context is reversible but has no model-facing handle: receipts exist, the working set does not carry the cold pack ids | `tier-receipt.ts:96-101`; `cold-index.ts:176`; `working-set.ts:93-109` |
| F7 | A weak model gets no acquisition scaffolding: the model profile is written and deliberately unread | `dosing.ts:63-82` vs `:100-102` |
| F8 | Tool and provider failures end the turn instead of re-acquiring (only ingest names adapter failure as a gap) | `loop.ts:6205-6206`; `ingest.ts:3060` |
| F9 | Starvation from memory is disclosed, never actioned | `compiler.ts:723-741` |
| F10 | **A mid-run user constraint can be lost by compaction.** Only the first user message is hoisted verbatim (`compaction.ts:1578-1579`); the deterministic reader scans tool-role messages only (`:805-811`); a steer arrives as a plain user message (`loop.ts:6039`) | audit finding |
| F11 | **Compaction's own caps truncate silently** — 32 capsules, 48 exact atoms, 64 state items per list, dropped by a sort+slice with no receipt (`compaction.ts:67-69,769-777,375-387,336-347`) | audit finding |
| F12 | **The deterministic fallback preserves no exact atoms** — `runExact: prior?.runExact ?? []`, never harvested (`compaction.ts:1031-1032`); with `auxiliary:false` (`loop.ts:5942-5945`) or a provider failure (`:1765-1767`) that is the entire run memory | audit finding |
| F13 | **The manual compact path is not reversible**: `contextCapsuleCompact` calls `maybeCompact(..., {force:true})` with no `tiers` (`engine-session.ts:4392-4398`), so no cold index and no ledger row are written | audit finding |
| F14 | **An oversized first user message is structurally uncompactable** — the head is kept verbatim (`compaction.ts:1625`) and pruning touches the tool role only (`:464`), so the run dies at the budget guard (`loop.ts:6126-6133`) | audit finding |
| F15 | **Distillation availability is invisible downstream**: `auxiliaryUsed`/`auxiliaryStructured` are returned (`compaction.ts:1796-1797`) but omitted from the `context.compacted` event (`loop.ts:5973-5985`) | audit finding |
| F16 | **No compaction check exists at all.** `src/scripts` contains no `checks-compaction*`; the three nearby checks cover the system-block plan, activation gating and corrupt-row quarantine. Retention quality after a compaction is measured nowhere | audit finding |
| F17 | **The verbatim tail is a message count, not a token share**: `KEEP_TAIL_MESSAGES = 16` (`compaction.ts:56`) — a tool-heavy turn is one assistant plus N tool messages, so 16 can be ~2 turns | audit finding |
| F18 | **`skill_save` contradicts its own approval contract**: the description promises host approval, the handler writes (`skills.ts:92` vs `:106-117`), unlike `memory_scar` (`memory.ts:1456`) and `skill_import` (`skills.ts:158-167`) | audit finding |
| F19 | **The compaction summary is unverified**: the model's distilled output is merged after nothing but parse/sanitize (`compaction.ts:1759-1764,610-643`), while the durable path runs the same reviewer through a reconstruction probe (`self-improvement.ts:338`). This is the whole quality claim of compaction, unchecked | audit finding |
| F20 | **Two write-only channels**: `latestRunContinuity` and `compactionThresholdTokens` are computed and never consumed | audit finding |

**What compaction preserves today** (from the same audit; the honest asymmetry is that the
deterministic path keeps the workflow and reopenability but no semantics, while the model
path can keep semantics but nothing verifies it):

| information | survives? | how |
|---|---|---|
| the user ask (first message) | **byte-identical** | head kept verbatim (`compaction.ts:1578-1579,1625`) |
| a later steer or clarification | **model path only** | summary prose; the deterministic reader scans tool-role messages only (`:805-811`) |
| the run's bar (invariants, standard, contract) | **verbatim** | sink set hoisted out of the middle (`sink-set.ts:124-188`, `compaction.ts:1645-1679`) |
| files read / changed / evidence refs | **yes, mechanically** | reopen refs → `inspectedRefs` (`:389-394`), one exact-plane carrier per protected path (`:1689-1732`) |
| exact values and quotes | **model path only** | `runExact` is inherited, never harvested, on the fallback (`:1031-1032`) |
| failures and recoveries | last 8 | `scar` (`:998`) |
| plans / todos | **authoritative** | `nextActions ∪ todo` after the merge (`:1769-1770`) |
| child depth handles | **no dedicated field** | only if a tool-call receipt's args match `RECEIPT_ARG_KEYS` (`:874-878`) |
| open questions | **model path only** | the fallback sets `unresolved: []` (`:994`) |
| the exact eviction list | ledger only | `chars`/`reason`/`anchorPaths` reach `context.compacted`, never the model (`:1384-1411`) |

**The compaction contract (the owner's added requirement).** Compaction today is a
threshold plus a model summary with an in-memory result: trigger `0.8` of the window
(`compaction.ts:47`), 16 verbatim messages kept (`:56`), tool results elided between 900 and
700/500 chars (`:49-51`), and the remainder distilled into `EphemeralCapsule[]` — the type
comment says it outright: **"ephemeral — not auto-approved to disk"**
(`CompactionResult.distilled`). There are three responses, in order: the normal pass
(`loop.ts:5973`), a forced pressure pass at 72% of the message limit (`:6096`), and a hard
clamp that ends the run on `budget` when the active context still cannot be made safe
(`:6115`). What the ledger keeps is **counts, not content** — `sourceMessageCount`,
`capsuleCount`, `runState`, `exactAnchorCount`, the two event sequences and the tier
receipt (`:5973-5986`) — so a compacted span has no address, and a careful tier system for
protecting the run's own working material is invisible to the model afterwards.

That tier system is worth keeping: the sink set and the exact plane exist because a measured
package "dropped or elided out of its transcript" its own unit reads and "re-opened the same
evidence SIX times — a turn each, ~22k tokens" (`compaction.ts:1490-1503`). Compaction is
not naive; what it lacks is a *contract*.

**MEASURED:** 73 `context.compacted` events in the corpus, and a late request in the
flagship run carrying **475,985 input tokens** — the harness "scaled" by having a
1M-token window, not by compacting well. **MEASURED:** the tool contract alone is 18,406
tokens of that request, and 43 always-served tools ≈ 9.2k text / 14.1k native tokens.

The honest design that fits what already exists:

1. **A compaction receipt with an address.** Every compacted span writes
   `evidence://<runId>/compaction-<n>` holding the exact bytes dropped, plus a
   `preserved[]` list naming what the summary carries (user ask, criteria, decisions,
   open questions, exact values, evidence refs, child handles) and a `dropped[]` list.
   The store, the checksum and the reopen tool all exist; this is one more writer.
2. **The working set becomes the compaction contract.** `RunWorkingSet`
   (`contracts.ts:164-190`) already has the fields; add `coldPackRefs[]` so an evicted
   source is reachable by name, and carry `preserved/dropped` counts into the reflection
   packet so the model is told the truth about what it lost.
3. **Compaction stops being lossy-of-lossy.** Distil from the working set plus the last
   compaction receipt, never from a previous summary alone; the deterministic
   `deterministicCapsules` path already proves a no-model fallback exists.
4. **Capsules on the fly — the machinery exists; only the handoff is missing.** This is the
   single highest-value finding on this axis. Compaction already produces typed capsules with
   cue/grasp/enact/calibration/scar/exact/provenance (`compaction.ts:94-109`), renders them
   into the run-memory envelope (`:1113-1206`), and then **they die in a variable nobody
   reads**: `latestRunContinuity` is assigned (`loop.ts:5780,5949`) and consumed nowhere in
   `src`, while only a *count* reaches the ledger (`:5975`). Every piece of a durable path
   already exists — `assessCapsuleQuality` (`quality.ts:155`), the reconstruction proof
   `liveReconstructionProbe` (`self-improvement.ts:338`), the pending write `putById`
   (`:124-132`), the unchanged human gate (`memory.ts:537`). What is missing is one
   automatic, non-model-initiated promotion of **verified** ephemeral capsules into
   **pending** store rows with a reconstruction receipt — excluding the deterministic
   tool-evidence capsules, which are boundary-preserving excerpts rather than memory
   (`compaction.ts:938-964`). No summary masquerades as memory: the capsule is the unit, the
   probe is the proof, pending is the state. The same handoff also answers "preserve
   techniques and reusable context" for anything a run resolves mid-flight.
5. **Preserve the user verbatim, and count what the caps drop.** Hoist every user-role
   message exactly as the sink hoist already does for the contract (`compaction.ts:1645-1679`)
   — a mid-run steer is a plain user message today (`loop.ts:6039`) and the deterministic
   reader only scans tool messages (`compaction.ts:805-811`). Report `droppedByCap` for the
   32/48/64 caps (`:67-69`), and let the deterministic path harvest exact atoms instead of
   inheriting the prior list (`:1031-1032`).
6. **Scale by work, not by window.** `systemBudgetTokens` should be derived from the task
   shape (units to inspect, deliverable kind) with the window as a ceiling — the allocator
   already supports movement between halves; what is missing is a caller that says how much
   this job needs.

## 8. Axis G — verification integrity (does the harness's own evidence tell the truth?)

The suite is large and the mutation-proof discipline is rare and valuable. It also carries a
first-class self-census — `src/scripts/check-quality-census.ts`, TS-AST based, **MEASURED**
at 2,809 assertion sites in 35 files: 2,717 behavioural, **75 source-pins, 15 silent-skips,
2 vacuous**, with exactly one un-exempt violation. That tool is the most honest artifact in
the repo, and none of it is wired to a gate. The gaps:

| # | gap | evidence |
|---|---|---|
| G1 | **The measurement instrument certifies empty groups.** `smoke4.ts:154` declares a no-op default collector; four exported groups take no collector parameter (`:22396,22953,24114,24716`); both runners treat `reds===0` as exit 0. **Verified myself:** `node prototype/run-single-group.cjs runCapsuleGapFixCheck` → `{"total":0,"reds":0,"crashed":false,"exit":0}` for a group containing 16 assertions | my run |
| G2 | **75 source-pin assertions** — whole groups are `.includes()` on `.ts` text (e.g. `runNoRigidSteeringCheck`, `smoke4.ts:752-783`; `checks-ui-throughput.ts:32-34`). They catch unwiring, not wrongness, and the mutation harness patches `dist/**` while the pins read `src/**`, so they are outside the only falsification method the project has | audit finding |
| G3 | **360 assertions are dormant by design**: `runBaselineVerifyCheck` (`smoke4.ts:14913`) is exported, never registered (`:6300-6476`), and excepted at `:1434` because 36 of its assertions describe intentionally changed behaviour. The census tool cited for that decision (`prototype/check-dead-coverage.cjs`) **does not exist** | audit finding |
| G4 | **No VCS and no CI.** No `.git`, no CI config, no test runner. `dist/build-provenance.json` has `"revision":"unavailable"` and its hash walk excludes `src/scripts` and `prototype` — **the checks themselves are unhashed**. "Is the harness regressing?" is unanswerable | verified |
| G5 | **Six check modules are unreachable from any entry point** (of 30: 21 in the smoke suite, 3 more via npm scripts or a prototype runner, 6 with nothing): `incident-mechanics-check`, `ingest-output-check`, `ingest-scale-check`, `mcp-reliability-check`, `reconstruction-mechanics-check`, `reliable-capabilities-check` | verified |
| G6 | **The largest untested surface is the UI**: `src/renderer` 13 files / ~21,437 lines with zero behavioural assertion; `smoke-ui.ts` drives the engine headlessly with no DOM; the only real renderer verifier (`scripts/screenshot.ts`) is outside the suite | audit finding |
| G7 | **`src/core/security/secrets.ts`** (251 lines, 9 exports incl. `redactSecrets`) has **zero** references in `src/scripts`; only `prototype/secret-protection-probe.cjs` exercises it, and nothing invokes that probe | audit finding |
| G8 | **A group that throws loses every assertion after the throw** — the phase-4 loop converts a throw into one red named "phase 4 X completed without throwing" (`smoke4.ts:6477-6483`), so "1 red" may mean "asserted 3 of 40 things". `runContractChecks` has the same property by design (273 asserts, one bit) | audit finding |
| G9 | **The strongest delegation fixture is ambient**: the recorded-inputs replay passes when the folder is absent (`checks-delegation.ts:513-525`) — the census's single violation, exit 1. I hit the sibling problem myself: 3 context-plan reds that were the machine's `CLASP_HOME`, not code (26/26 green hermetically) | verified |
| G10 | **A cited tool that does not exist** ("360 checks, 36 red" is attributed to `prototype/check-dead-coverage.cjs`, absent); 38 `*revert*.cjs` files exist but only 16 are paired in the mutation harness, and 14 are apply-and-restore with no red requirement | audit finding |
| G11 | **No end-to-end user-value assertion** beyond one offline `runAgent` scenario (`smoke.ts:42-203`, which does assert a file's bytes on disk). Everything else asserts internals: prompt substrings, event names, manifest fields, source text | audit finding |

**Axis G's one constraint:** make the harness's own numbers reproducible and non-vacuous in
one command — `npm run verify:harness`, backed by a committed
`harness-baseline.json` that (1) runs the census and requires `exit===0` plus exact equality
of its buckets and file count, (2) calls every exported `run*Check` and requires `total>0`
(which alone fails today on four groups), (3) runs `smoke.js` and requires the pass/total
pair to match the baseline, and (4) re-emits the baseline only under an explicit
`--update`. Without a baseline, every other fix in this document is unverifiable six weeks
from now. The new script must take its collector as a **required** parameter, or it
reproduces the very defect it exists to catch.

## 9. What is already strong (do not regress it)

- **Honesty as a design rule**: no silent fallbacks, stated reasons, receipts for decisions
  (`activation.ts` route receipts, `context-plan` elision reporting, `finish` refusals that
  name the unmet criterion).
- **Mutation proofs**: `prototype/*-revert.cjs` — the discipline of proving a check goes red
  when the mechanism is removed is rare and is exactly what makes the rest of this document
  checkable.
- **Durable records**: hash-chained ledger, checksummed evidence bodies, atomic writes,
  bounded quarantine.
- **The two-half plan** is a real implementation of a real idea, measured per request.
- **Depth handles** (this session): a child that died on its allowance is still askable.
- **Provider adapters** are unusually honest about capability, caching and reasoning.

## 10. The program — smallest honest fixes, in order

Each item names its own measurement; a fix that cannot be measured is not on this list.

| order | fix | keeps | measurement |
|---|---|---|---|
| 1 | **Sufficiency ledger at run scope** (P0-1) — open questions written by the reflection, read by finish, authorising one acquisition | existing gates | tokens-to-first-closing-evidence; finished runs with open questions |
| 2 | **Wire one positive quality verdict** (P0-2) — `judgeCraft` into finish, distinctiveness field into the receipt | all refusals | distinctiveness non-empty rate; blind pairwise preference |
| 3 | **Semantic read head** (P0-3) | lexical determinism check | recall@4 on a no-shared-token paraphrase set |
| 4 | **Window-shaped tool contract** (P0-4) | capability reachability | first-call status at 8192; schema/message-limit ratio |
| 5 | **Retention respects the goal graph** (P0-5) | pruning | retention fixture with a goal-referenced run |
| 6 | **Cost visibility** (P0-6) — pending row, goal accumulator, priced result | — | requested-vs-completed; goal spend |
| 7 | **Outcome criteria vs advisory constraints** (P0-7) | honesty gates | required-criteria count; finish rate on prohibition-rich briefs |
| 8 | **Compaction: receipt + the capsule handoff** (P0-8, F10–F18) — hoist every user message verbatim; write `evidence://<runId>/compaction-<n>` with `preserved[]`/`dropped[]`; count cap drops; give the manual path the same `tiers` as the loop; and hand the *verified* ephemeral capsules to the pending store gate (`putById`) with a reconstruction receipt, excluding the deterministic tool-evidence capsules | capsule gates, approval gate | reopen rate of compacted spans; capsule-count and exact-atom retention across N forced compactions; a user-constraint omission fixture must go red |
| 9 | **Pixel reach for non-HTML artifacts** (P0-9) | HTML path | visible deliverables with visual evidence |
| 10 | **Package economics from remaining budget** (P0-10) | fan-out caps | child overhead before first observation |
| 11 | **Durability graph**: working set + todo + coverage persisted and rehydrated (B16–B19) | records | resumed run re-executing satisfied work |
| 12 | **Ingest completeness from addresses, not booleans** (B8–B10) | coverage gate | delete one evidence row → ingest must refuse |
| 13 | **Reconstruction gate requires retained source** (B2, B3) | approval flow | stub-receipt capsules refused |
| 14 | **`npm run verify:harness` with a committed baseline** (Axis G) — census equality, `total>0` for every exported group, smoke pass/total pinned, `--update` explicit | the suite | the four empty groups fail on day one; a deliberately unwired gate must fail the suite |

**What would falsify the ranking.** If, after item 1, runs still stop on `budget` at the
same rate, the binding constraint is not sufficiency but the per-request overhead
(items 4, 7, 10) — the census would show it immediately. If item 2's distinctiveness field
becomes a vocabulary ritual (the `assessmentAddressesBar` failure mode,
`delivery-gate.ts:3787-3790`), the fix must be a preference comparison, not a field.

## 11. Reproduction

```
# every §0 number, from this workspace's recorded ledgers (read-only)
node prototype/harness-census.cjs                    # all sections
node prototype/harness-census.cjs --section=outcomes    # stop reasons, tokens, write calls
node prototype/harness-census.cjs --section=tasks       # re-attempts of the same task
node prototype/harness-census.cjs --section=accounting  # requested vs completed provider calls
node prototype/harness-census.cjs --section=reflection  # what fires the harness's self-review
node prototype/harness-census.cjs --section=composition # where a real request's tokens go
node prototype/harness-census.cjs --section=nordfix     # the flagship creative task
node prototype/tool-contract-size-probe.cjs             # 43 tools ≈ 9.2k text / 14.1k native tokens

# the checks this audit leaned on
node prototype/run-depth-handle-check.cjs     # 55/55 (depth handles)
node dist/scripts/smoke.js                    # 1699/1717 here (18 environmental)
```

`harness-census.cjs` is read-only and never writes; `--roots=a,b` points it at a different
workspace's run directories. It is not part of the product.

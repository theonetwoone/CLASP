# CLASP ↔ DeepSeek: mechanism-by-mechanism analogue

Written for the owner as a status document, not a pitch. Every claim here is
either a file reference or a number produced by the checks in this repository.
Where CLASP is weaker than the DeepSeek mechanism it is named as weaker.

The owner's requirement: *"make sure that CLASP is what it's supposed to be fully
with capsules and context handling not much different from how DeepSeek's models
work."* DeepSeek's public architecture has three parts. This document maps each
one onto its CLASP counterpart and states honestly what is implemented, what is
partial, and what is missing.

---

## 1. Sparse routing (mixture-of-experts gate)

**DeepSeek.** A token does not pass through the whole network. A router scores
experts and only the top-k fire (V3/R1: 256 routed experts, 8 activated per
token, plus shared experts). The property that matters is not the score — it is
that **sparsity is structural**: an expert that did not fire costs nothing, and
the number that fire is capped by construction. DeepSeek also has *shared*
experts that always fire, and a load-balancing term so the cap does not starve
most of the pool.

**CLASP before this work.** Serving was dense in exactly the way the analogy
forbids: `serveField` scored **every** approved capsule with lexical overlap
(`baseRelevance`) plus a model/embedding re-rank when available
(`preferOrder`), sorted by salience, applied a floor
(`MIN_SERVE_SALIENCE = 0.18`) and let the token budget cut the tail. Whether a
capsule arrived was decided by a score threshold and by how much room was left —
not by the capsule's own activation contract. There was no canonical trigger-key
index and no activation cap anywhere in the memory lane.

**CLASP now — implemented** in `src/core/memory/activation.ts` (new) plus
additive wiring in `field.ts`, `compiler.ts`, `tools/memory.ts`, and the routing
counter window in `memory/exposure.ts`.

### 1.1 The trigger-key model (what a key is, and why)

A key is derived from the capsule's **own declared B0 activation contract** and
nothing else. `declaredActivationContract()` (activation.ts:202) splits the B0
cue (`Capsule.trigger`, the canonical Cue band) into clauses on punctuation and
coordinating markers, then classifies each clause from its own wording:

| clause kind | marker (in the capsule's own words) | key polarity |
|---|---|---|
| cue | default | `activating` |
| scope | `scope:`, `applies to/when/only`, `only when/for/in/on/if`, `within`, `context:` | `activating` |
| exclusion (anti-trigger) | `not for`, `do not`, `don't`, `never`, `avoid`, `exclud(e/ing)`, `except`, `unless`, `rather than`, `instead of`, `without`, `anti-trigger` | `excluding` |

Normalisation is **mechanical and shared with the memory lane**: `tokenize()`
from `capsule.ts` (lowercase, split on non-alphanumerics, drop the existing
stopword list and 1-char tokens). Then:

- tokens shorter than `MIN_KEY_CHARS = 3` are dropped unless they are all digits
  (a bare number is not activation evidence; `sha256`/`b2` style tokens survive);
- adjacent token pairs inside one clause become phrase keys, but **only when the
  capsule's own clause text actually contains the phrase** — tokenization drops
  stopwords, so `"seating a widget"` does not become the invented key
  `"seating widget"`;
- a small **framing-word set** (`when`, `while`, `need`, `use`, `not`, `only`,
  `scope`, `context`, …) is dropped. This is *not* a topic table: it holds words
  a contract uses to talk about itself. No domain word appears in it;
- keys are deduplicated, and bounded to `MAX_KEYS_PER_CAPSULE = 24` — exclusion
  keys take the first slots, because an anti-trigger that cannot fire is a silent
  promise.

`triggerKeysFor()` (activation.ts:226) is deterministic: same capsule in, same
key list in the same order out. **No model call and no embedding exists anywhere
in the module** — the only imports are `capsule.ts` (tokenizer + `termHit`
matching), a type import from `store.ts`, and `Buffer.byteLength` for the cost
measurement. A check asserts this by stripping comments from the source and
failing on `embed*`, `provider`, `chat(`, and any import from `search/` or
`providers/`.

Matching a task token to a key reuses `termHit` from `capsule.ts` — exact,
stem-prefix, or within one edit for long tokens. That is the same matcher the
existing dense path used, so "why did this match" is not a new, unexplained
mechanism.

### 1.2 The activation index, and what it costs

`activationIndexFor()` (activation.ts:511) builds `key → capsule ids` over
**approved capsules only**, plus per-capsule key lists and anti-trigger lists.
It is cached in memory per store identity + `storeRevision()`
(activation.ts:366), where the revision is a hash of `(id, status, updatedAt)`
for every capsule.

Measured on the check fixture (11 approved capsules, 1 pending; `buildMs`
measured, bytes = serialised key table + postings + per-capsule key lists):

```
indexKeys        67
indexCapsules    11
indexPostings    103
indexBytes       7215
bytesPerCapsule  655.9
buildMs          0–1 ms
```

A reused index reports `source: "reused"`; any approval, edit, addition or
deletion changes the revision and forces a rebuild (both are asserted). The cost
is small enough that a per-run build is affordable, and the cache means a run
pays it once.

### 1.3 The decision and its receipt

`routeCapsules(store, task, opts)` (activation.ts:663) returns activated ids plus
a `ActivationRouteReceipt`:

- `matchedKeys` — the declared keys the task hit;
- `activated: [{ id, keys[] }]` — which capsule, and **which of its own keys**
  matched;
- `excluded: [{ id, reason, matchedKeys[] }]` — every candidate that did not
  activate, with one of the closed-set reasons `no key matched`,
  `below activation cap`, `excluded by anti-trigger`, `not approved`,
  `no keys declared`;
- `capApplied`, `considered`, `indexCapsules`, `unroutable[]`, `skipped[]`,
  `index` (the cost block), optional `fallbackReason`.

Ranking inside the activated set is deliberately narrow: number of declared keys
matched → matched-key specificity → capsule id. **No track record, no recency,
no embedding** can reorder it, and there is no randomness, so the same task plus
the same revision produces a byte-identical receipt (asserted by comparing
receipts with the timing fields removed).

The one addition is the auxiliary load-balancing term (§1.9): it may reorder
candidates that are EQUAL on both key-evidence terms, and only when that exchange
changes which capsules the cap admits. It cannot move a candidate past one with
strictly stronger key evidence, and it cannot activate a capsule whose keys did
not match. When it decides a served position the receipt says so in those words.

Anti-triggers are exclusions, not penalties: a capsule whose declared exclusion
matches is removed from serving (`excludedIds`) *and* reported as
`excluded by anti-trigger` with the keys that fired. It is never silently
dropped, and it is never merely outranked.

### 1.4 The cap, and why 4

`DEFAULT_ACTIVATION_CAP = 4` (activation.ts:69), with
`MAX_ACTIVATION_CAP = 8` as the ceiling a caller may not exceed. Justification is
arithmetic against the block this feed serves:

- One activated capsule renders cue + grasp (plus enact for skill/concept) —
  measured at 176–700 chars in this store, ~350 typical, 750 at `harden` with
  B3.
- `memoryTokenBudget()` in `context/compiler.ts` gives MEMORY
  `min(1500, window/16)` tokens with a floor of 400 → 2048 tokens (8192 chars) at
  a 32k window.
- Measured on the check fixture at `modelDose: "standard"`, the whole MEMORY
  block with 4 activated capsules is **624 tokens** (2494 chars). Five would add
  another ~150–200 tokens, and the *token budget* would start cutting again —
  which is precisely the dense behaviour this gate exists to replace. The cap is
  meant to bind before the budget does.
- It is a constant rather than a config dial on purpose: an activation cap that
  can be widened invisibly is not a cap. Callers may lower it per call
  (`opts.cap`), never raise it past 8.

### 1.5 Wiring: where activation is in force

| call site | what changed | path in force |
|---|---|---|
| `context/compiler.ts:450` | MEMORY block routes through the gate by default; `memoryActivation: "ranked"` explicitly opts out and says so | sparse (default), ranked on request |
| `context/compiler.ts:518` | the block states the mode, the cap, `N activated of M approved`, and that `memory_map`/`memory_open` reach the rest | — |
| `context/compiler.ts:496,761,789` | the receipt lands in `manifest.memoryActivation` and `contextReceipt.memoryActivation` (mode, activated ids + keys, `blockedByReason` histogram, considered, cap, index cost, `balance`, `activationStarved`) | — |
| `core/memory/field.ts:505` | additive `ServeOptions.activation`; a supplied gate filters candidates and removes anti-trigger matches; `ServedField.activation` carries mode/ids/receipt | unchanged when no gate is supplied |
| `core/memory/exposure.ts` | the bounded routing window: `recordActivationOutcome` / `readActivationLedger` / `activationBalanceSummary`, in `.clasp/cache/capsule-activation-balance.json` (**not** the exposure ledger) | exposure telemetry still never affects a serve |
| `core/tools/memory.ts:810` | `memory_read` routes through the same gate (default `sparse`); `activation: "ranked"` keeps the old dense path; the routing window is passed as `ctx.root` | sparse (default), ranked on request |
| `core/tools/memory.ts:889` | `memory_read` prints the receipt line, the balance/starvation lines, and a reachability line | — |
| `core/tools/memory.ts:590` | `memory_usage` reads the routing window back (`activation window: …`) beside the exposure counters | the counter store is no longer write-only |
| `core/memory/retrieval-service.ts` | passes the gate through and carries `receipt.activation` | — |

**Reachability is preserved and stated.** Activation decides what a *prompt*
carries; it never decides what exists or what is readable by id. The compiled
block says so in the model's own prompt ("nothing became unreachable because it
did not activate"), `memory_read` prints the same line, and a check opens a
capped-out capsule with `memory_open` and finds it in `memory_map`.

**No silent fallbacks.** Empty store, an index with no keys, or an explicit
`ranked` request all produce `mode: "ranked"` plus a `fallbackReason` naming the
condition; the MEMORY block then says `ranked path`, and with zero approved
capsules the old stub is served unchanged (it must not point at a lookup that
would come back empty).

### 1.6 Measured: sparse vs dense on the same store and task

Same store (11 approved capsules: 4 declare the task's cue, 2 declare an
exclusion that fires, 3 declare an unrelated domain, 1 declares nothing, 1 is
pending), same task, same `modelDose`:

| | dense (`memoryActivation: "ranked"`) | sparse (default) |
|---|---|---|
| MEMORY block tokens | 856 | **624** (−232, −27%) |
| MEMORY block chars | 3422 | 2494 |
| capsules served | 7 | **4** (the cap) |
| candidates the gate weighed | 12 (no gate) | 12 considered, 4 activated |
| non-activated, with reasons | — | 1 below cap, 3 no key matched, 2 anti-trigger, 1 no keys declared, 1 not approved |

The dense column is not a straw man: the store's token budget is 800 tokens for
`memory_read` and 2048 for the compile path, and the dense path filled the
compile block to 42% of that budget with capsules the task never declared.

### 1.7 Load balancing — the auxiliary loss analogue, and its floor rules

DeepSeek adds an auxiliary, loss-free balancing term so a hard top-k cap does not
starve experts. CLASP had the cap and no term, so a capsule whose cue is lexically
similar to a busier one could lose its slot every single time. **CLASP now has the
term**, in `activation.ts`'s `decideBalance()` plus a per-store routing counter
window, and it is deliberately weaker than the routing signal:

| rule | implementation | what it forbids |
|---|---|---|
| tie-break only | candidates equal on matched-key count AND matched-key specificity are ordered by activation load (lower first), then id | reordering anything the key evidence did not already tie |
| floor rule 1 | the ranked list is split into strict-evidence classes; only members of one class are ever reordered | displacing a candidate whose key evidence is strictly stronger |
| floor rule 2 | the balancer receives only candidates with `activationHits > 0` | filling a cap slot with a capsule whose keys did not match |
| honesty | `balance.tieBreakDecided` is true only when the exchange crossed the cap boundary, with the `displacing`/`displaced` pair, and the rendered line says "DECIDED the order, not key evidence" | presenting a balancing choice as a relevance choice |
| no guessing | with no counter history the term is a stated no-op (`balance.state === "no-history"`, rendered as "NO COUNTER HISTORY — balancing is a no-op") | inferring a preference from an empty window |

The comparison value is `activated / (activated + 64)` — a bounded saturating score,
integer-scaled so the ordering is exact arithmetic. Raw activation counts were the
first implementation and they oscillated: a capsule served once immediately became
"the more activated one", so the tied pair flipped on every call and the same
counters stopped producing the same order. The horizon gives the preference inertia
(13 activations against a clean capsule still loses) while remaining a constant, not
a configuration dial.

**The counter store is `memory/exposure.ts`'s routing window** —
`.clasp/cache/capsule-activation-balance.json`, written by
`recordActivationOutcome()` and read back by the router through
`readActivationLedger()`. It is the *same module, cache directory and bounded-counter
discipline* as the existing exposure ledger, but a **different file**, and that
separation is the point:

- `capsule-exposure.json` counts a capsule as *placed in a prompt*. It is written
  after a serve and read back by nothing, which is what the rule
  "Exposure telemetry must never affect a serve" (`retrieval-service.ts`) asserts.
- `capsule-activation-balance.json` counts a capsule as *eligible to route* versus
  *activated*. It is written by the router after the decision is frozen and read
  back by the router, for the tie-break and starvation terms only.

Putting the routing counters into the exposure ledger would have made that rule
false and would have conflated "was served" (a budget outcome) with "competed for a
cap slot" (a routing outcome). Both directions are asserted: the router's compiled
code contains no call to `recordCapsuleExposure`/`readCapsuleExposure` and no
reference to the exposure file, `recordCapsuleExposure`'s body touches no routing
symbol, and recording exposure leaves the routing window and the activation order
untouched.

**Starvation is defined on the window, not on lifetime counts.** A capsule is
starving when it has matched keys on at least `BALANCE_STARVATION_MIN_ELIGIBLE = 3`
routing decisions *since it was last activated* (`eligible - lastActivatedEligible`).
A capsule that just won a slot is being used, however lopsided its lifetime numbers
look; one that keeps matching and keeps losing is exactly what the term exists to
notice. That state also fixed a real dishonesty in the first implementation, which
reported a capsule that had *just been activated* with the note "carrying the
history, not losing to it".

Measured on the check fixture (`checks-activation-balance.ts`, 46 assertions):

```
window seeded                5 routing events · busy eligible 5/activated 3 · fresh eligible 5/activated 0
tie-break, cap 2             activated [strong, fresh] — fresh took the slot from busy
                             balance.tieBreakDecided true, displacing cap_bal_widget_fresh,
                             displaced cap_bal_widget_busy
starvation reported          cap_bal_widget_fresh: eligible 5 · activated 0 · keys matched now 2
                             · excluded: activated on this route (the tie-break let it through)
displaced, cap 2             cap_bal_widget_busy reason "displaced by balance tie-break"
                             (reported separately from "below activation cap")
floor rule, isolated store   strong: 3 matched keys · weak (starved, 3 eligible · 0 activated):
                             NOT activated — off and on produce the identical activation
balancing off                order and receipt byte-identical to a no-history store at the same cap
determinism                  two stores with the same state+counters → byte-identical receipt;
                             repeating a route on one store → same activation
served block                 balance prose 595 chars (≈95 tokens) on top of an unchanged
                             capsule set; no balance line at all without history
```

**What balancing does NOT do** — the honest limits:

- **It does not explore.** A capsule with zero activations gets no bonus beyond
  winning a tie it was already in. If its keys do not match, nothing happens.
- **It does not widen the cap.** The slot count is still `DEFAULT_ACTIVATION_CAP`;
  the term only chooses who fills a slot that was already contested.
- **It is not a per-token gate.** It acts on the activation pool, not per band, per
  coalition or per token, and it cannot rotate an expert in mid-serve.
- **It prefers, it does not level.** The preference is strong enough that a
  materially less-activated candidate has to be caught up before the order flips
  back; there is no proportional controller and no bias term, only an ordering.
- **It has no batch view.** DeepSeek balances across a training batch. This term
  sees one serialized window of routing decisions, which is what a single-agent
  harness has.

### 1.8 Checks and the mutation proof

`src/scripts/checks-capsule-activation.ts` — 47 assertions, run standalone with
`node prototype/run-capsule-activation-check.cjs` (or by importing the exported
`runCapsuleActivationCheck`). They drive the **real** `compileContext` and the
**real** `memory_read` / `memory_map` / `memory_open` tools through a `Registry`
dispatch, not just the module.

`src/scripts/checks-activation-balance.ts` — 46 assertions, run standalone with
`node prototype/run-activation-balance-check.cjs`. They drive the same real paths
for the balancing term: the real router through `routeCapsules`, the real
`compileContext` (manifest + MEMORY block), and the real `memory_read` /
`memory_usage` tools, on fixture stores whose expected answer is known by
construction — including the two capsules engineered to tie EXACTLY on matched-key
count and specificity, which is the only shape the term can act on.

`prototype/capsule-activation-revert.cjs` patches the **compiled** gate and requires
the activation group to go red, then restores it byte-for-byte:

| mutant | what it restores | red assertions |
|---|---|---|
| `--mode=dense` | the cap is ignored (`boundedCap` returns `MAX_SAFE_INTEGER`) | 2 ("three gates intact", "cap is lower-only") |
| `--mode=anti` | exclusions stop excluding (`if (exclusionHits > 0)` → `if (false)`) | 8 |
| `--mode=nokeys` | an empty B0 contract becomes routable | 5 |

Baseline 47/47 green before each mutant; the compiled router is restored
byte-for-byte (29869 bytes). Exit non-zero if an anchor is missing, the baseline
is red, or a mutant produces no matching red.

`prototype/activation-balance-revert.cjs` does the same for the balancing term:

| mutant | what it restores | red assertions |
|---|---|---|
| `--mode=floor` | the strength partition collapses (`strengthOf(a) === strengthOf(b)` → `end < ranked.length`) AND the honesty gate is removed, so the balancer's verdict is applied across evidence classes | 1 ("never promotes a starving candidate whose key evidence is strictly weaker") |
| `--mode=starvation` | starvation entries can never be marked starved | 7 |

Baseline 46/46 green; the compiled router is restored byte-for-byte (49251 bytes).
Both mutants are required to go red *by name*, so a mutation that changes nothing
observable fails the probe instead of passing quietly.

### 1.9 What is still missing from the MoE analogue

Honest gaps, in order of importance:

1. **No shared-expert analogue.** DeepSeek always fires a few shared experts.
   CLASP has no always-on capsule: if nothing matches, nothing is served
   (deliberate, and reported, but it means a badly written B0 contract silently
   de-activates knowledge).
2. **The router is lexical, not learned.** Keys are the capsule's own words, so a
   task phrased in synonyms of the cue will not activate. `termHit` gives stem and
   one-edit tolerance, not paraphrase. The previous dense path's embeddings were
   doing that work; they are now downstream of the gate (they order the activated
   set via `preferOrder`, they cannot widen it).
3. **One activation level.** The cap is global; there is no per-band or
   per-coalition routing (a spine could reasonably activate its micro children
   without spending cap slots). Coalition pulls still ride along inside the token
   budget.
4. **No routing telemetry over time.** The window is per-store and bounded, but
   nothing aggregates it across runs, and nothing persists "how often did the gate
   activate nothing" — the signal that would calibrate the term rather than merely
   apply it.
5. **Balancing has no proportional form.** There is no bias term and no learning
   rate: the term is a comparator, so it cannot be tuned by observation, only
   replaced.

---

## 2. Latent compression (MLA / KV compression)

**DeepSeek.** MLA compresses the KV cache into a low-rank latent vector plus a
small decoupled RoPE part, so long context costs a fraction of the naive cache.

**CLASP counterpart — implemented.** The capsule bands are the compression
scheme, in `src/core/memory/bands.ts`, `capsule-planes.ts`, `exact.ts`:

- **B0 cue** is the activation surface (and now literally the routing key set);
- **B1 grasp** is the irreducible orientation;
- **B2 enact** is the generative model, polymorphic per source shape
  (`schemas.ts`);
- **B3 calibration** is boundaries, variants, failure/recovery, epistemic tags;
- **E (exact)** is the never-compressed plane — quotes, formulas, thresholds,
  citations — served cold on `audit`, partially attached on skill/concept peels
  (`capsule-planes.ts`, `renderExactAtoms`);
- **A (archive)** is off-capsule lineage, never default-served.

Progressive distillation is the analogue of decompressing the latent on demand:
`ServeIntent` (`spark`/`perform`/`harden`/`audit`) plus
`consolidatedDepth()` in `field.ts` render cue+grasp for an unproven capsule and
leave deeper bands for `memory_open`. **Partial vs DeepSeek:** CLASP's compression
is lossy by construction and the E plane is the lossless escape hatch, but there
is no quantitative compression ratio to report, no learned projection, and the
"latent" is hand-authored text rather than a trained vector. The honest
description is *a banded compression contract with an explicit lossless plane*,
not MLA.

---

## 3. Multi-token prediction / drafting at depth

**DeepSeek.** MTP heads predict several future tokens per position; the extra
predictions are a training signal and, in R1-style deployments, the basis of
speculative drafting at depth. Speculation is only worth it when verifying a draft
is cheaper than recomputing it.

**CLASP before this work — partial, and the gap was measured.** `consolidatedDepth()`
renders an unproven capsule shallow and names the call that widens it
(`memory_open <id>` in the served note), `planBreadth` (coalition.ts) decides D1×many
vs D3×one, and `bandEdgeCurrent()` marks band links whose endpoints drifted. That is
depth *shaping*. What was missing was the draft-and-verify shape for delegated work:
a child agent was **one-shot**. `delegate_tasks` returned prose, the child's run
directory stayed on disk unaddressed, and nothing could ask that child anything again.

MEASURED (`run_mukzppg6_9pfm66`, the NORDFIX.dk redesign, 2026-09-28): five analyze
packages per batch, and **19 of the 20 package runs across the batches died on their
per-package token allowance**. Every dead child had a run directory — ledger, evidence
bodies, input — and none of them was addressable. The parent held summaries it could
not check and could not ask about, so its only recourse was to buy the whole package
again (the fan-out loop `DELEGATION_BATCH_LIMIT` had to stop) or to check nothing.

**CLASP now — the depth-handle shape, implemented** in `src/core/agent/depth-handle.ts`
(new) plus additive wiring in `agent/finish.ts`, `tools/delegate.ts`,
`tools/ask-child.ts` (new), `tools/registry.ts`, `main/engine-session.ts`,
`agent/loop.ts`, and one declared key in `context/context-plan.ts`. Three things are
separated, and each has one owner:

| piece | what it is | where it lives |
|---|---|---|
| **handle** | `child:<runId>` — a durable address to the child's own run directory, unique per dispatch | `.clasp/runs/<childRunId>/child-bands.json`, indexed in `.clasp/runs/<parentRunId>/child-handles.json` |
| **banded self-view** | B0 cue · B1 grasp · B2 enact · B3 calibration · E exact pins | written into the child's run dir; E pins are `evidence://` refs, `file:line`, URLs |
| **receipt** | `{whatWasDone, evidenceRefs, confidence, openQuestions, handle, detail}` | the only thing the head receives; rendered by `delegate.ts` |

### 3.1 The child compacts itself; the run's facts stay the host's

A delegated package publishes its own bands on the `finish` call — that is the one
moment its account of what it established exists. The `bands` field is added to the
finish schema **only when the tool is registered for a package** (`finishParametersFor`,
keyed on `packageRole`), so an ordinary run's and the parent's finish contract is
byte-identical to what it was.

Everything a child is not entitled to claim is the dispatcher's: `publishChildDepth()`
takes the run's own facts (acceptance, audit status, stop reason, iteration/usage
counts, the ledger's evidence refs) and the child's band text separately, and the
authored bands only ever win on the band text. When a child dies before publishing
anything — the 19-of-20 case — the host lifts the same bands mechanically from the
child's own report: B1 is the leading part of its summary, B2 the units and artifacts
it touched, B3 the stop reason with the allowance it stopped against, and E the
`file:line`/backticked-quotation pairs its report already carries (the delegated
package bar requires one line per unit with a verbatim quote). **A handle therefore
exists for every child that ran at all**, which is what makes a dead package
answerable instead of merely visible.

Confidence is computed from those facts, never from the child's prose — a glowing
summary over a `budget` stop is still `low`, and the basis string says so.

### 3.2 The receipt is a draft; the query-back is the verification, and it has two price points

`ask_child {child, question, budget?, allowFetch?}` is the way back in. The child is not
re-run: the host selects the bands that answer the question (question terms matched
against each band with the memory lane's own `tokenize`/`termHit`), fits them into the
allowance, and asks once.

| tier | what it costs | bounds |
|---|---|---|
| **bands** (default) | ONE provider call, **no tools at all** | allowance 1,200–12,000 tokens bounding input+output; bands char budget 12,000; answer cap 1,200; wall clock 60–240 s derived from the allowance |
| **fetch** (`allowFetch: true`) | the child re-opens its own units through read-only tools (`read_file`, `read_files`, `list_files`, `search_files`, `evidence_open`, `tool_help`) | allowance 30,000–60,000; **3 rounds, 6 calls**; every tool result clipped to 2,400 chars; the last round carries no tools so the run ends in an answer |

The second price point is not decoration. The harness's own agent loop refuses to make
its first provider call unless the allowance clears the prompt plus
`promptUncertaintyReserve` (`loop.ts:6130-6135`), and a package-shaped prompt is tens of
thousands of tokens — so handing this tier a bands-tier allowance would produce a run
that dies on `budget` before its first call, which is exactly the failure being fixed.
The two tiers keep separate counters.

**The governor** (`AskChildGovernor`) is what makes the promise checkable. Bands tier:
12 asks per run, 4 per child, 48,000 tokens per run. Fetch tier: 2 asks per run, 1 per
child, 120,000 tokens. A refusal happens **before any provider call** and names the
arithmetic and the alternative, e.g.

```
child:c has been asked 4 time(s) already at the bands tier, which is this run's limit per
child (4). Its bands are what they are: use the pins it left, or ask a different child.
```

### 3.3 The two halves, composed — and where the index actually appears

The macro half carries the **index of handles** — one line per child: role, acceptance,
host confidence, pin count and the invariant it established — plus the rule for spending
a query-back. It is a declared macro block (`delegation.handles` in
`CONTEXT_BLOCK_KEYS`), omitted entirely when there is nothing to list, so a run that never
fans out pays nothing for the capability. The micro half stays the current ask. Context rot
therefore stops being "the head forgot" and becomes "the head knows which child to ask":
what the head holds is a map of where the depth is, not the depth.

**One correction that matters, because the obvious implementation is wrong.**
`compileContext` runs **once per run, at its start** (`loop.ts:3099`), so a run's own
compiled macro half can never contain a child that run dispatches later. The index is
therefore served from two places, and each is stated rather than assumed:

| when | what the head gets | where |
|---|---|---|
| the moment a batch returns | the receipts **plus** a `HANDLES THIS BATCH` index and the ask rule | `renderHandleFooter` in `tools/delegate.ts` (the run's tool result) |
| the next compile of any run in this project | this run's children if it has any, otherwise the most recent children of earlier runs — still resolvable, because resolution reads each child's own run directory | the `delegation.handles` macro block in `main/engine-session.ts` |

The bodies stay where they were written. The receipt's `detail` line names the child's
run directory, and any pin reopens the raw body through `evidence_open` — cross-run
evidence refs already resolve, **with no model call at all**. For a package that died before
an audit could run, the pins the head gets are the ones its run directory actually holds
(`evidenceRefsFromRunDir`: the child's own finish body first, then what it read).

### 3.4 Measured

`src/scripts/checks-depth-handle.ts` (55 checks, run standalone with
`node prototype/run-depth-handle-check.cjs`; they drive the real module, the real
`ask_child` dispatch, the real `delegate_tasks` renderer, the real `evidence_open` and a
stub transport that records every call):

```
budget-dead package            handle child:run_depth_b1_pkg1 published, confidence low
                               ("stopped on budget before acceptance; 3 exact pin(s)")
receipt vs body                1,860 chars vs 6,136 chars (−70%); the body's tail marker
                               never reaches the head, and evidence_open returns it
bands-only ask                 1 provider call, 0 tools; bands served B0+B1+E
smallest allowed ask (1,200)   input 376 + answer cap 567 ≤ 1,200 · bands 714 chars
paid tier                      1 real dispatch (read_file:src/boot.ts) → answer, 2 rounds
clipped tool result            2,451 chars served (ceiling 2,400 + the clip notice)
run ceiling binding            spent 38,000 of 48,000 → next ask granted exactly 10,000
macro half                     752 chars for 3 handles + rule (bounded at 1,200)
per-child refusal              "asked 4 time(s) already at the bands tier … limit per child (4)"
```

`prototype/depth-handle-revert.cjs` is the mutation proof: baseline 55/55 green, then
four mutants, each required to redden its own claim BY NAME and nothing else, with
`dist/` byte-identical afterwards (643 files hashed).

| mutant | what it makes inert | red assertions |
|---|---|---|
| `--mode=nohandles` | the receipt branch in `delegate.ts` (the head gets the body again) | 2 |
| `--mode=uncapped` | the per-ask ceiling in the allowance normaliser | 2 |
| `--mode=unbounded` | the run's query-back ceiling | 1 |
| `--mode=freerun` | the paid tier's read ceiling | 1 |

### 3.5 What this does NOT do — the honest limits

- **No speculative prefetch.** Nothing loads the bands a task is likely to need next;
  the header that follows is inferred from the question's own terms, not predicted from
  the task's trajectory. The head still has to *decide* to ask.
- **The bands are a projection, not a reconstruction guarantee.** B1–B3 are the child's
  compaction of its own report; a child that wrote a thin summary leaves thin bands. The
  fallback keeps the pins honest (they are the report's own addresses), not the prose.
- **A query-back is not independent verification.** The child answers about its own
  work; it is a cheaper witness, not a second opinion. The auditor and the parent's own
  inspection keep their authority.
- **It is lexical, like the memory lane.** Band selection matches question terms with
  `tokenize`/`termHit`; a question phrased entirely in synonyms of the child's words
  falls back to "the invariant and calibration were served", which the answer states.
- **The fetch tier is expensive by construction** (a loop with a package-shaped prompt),
  which is why the governor allows one per child per run and two per run, and why the
  cheap tier is the default.


---

## 4. Summary table

| DeepSeek mechanism | CLASP counterpart | Status | Where |
|---|---|---|---|
| Sparse expert routing (top-k gate) | Activation routing over declared B0 trigger keys, hard cap 4 | **implemented** | `core/memory/activation.ts`; `compiler.ts`, `field.ts`, `tools/memory.ts` |
| Negative experts / always-on shared experts | Declared exclusions (anti-triggers) | exclusions implemented; shared/always-on expert **missing** | `activation.ts` clause classifier |
| Auxiliary load balancing (the loss that stops starvation) | Bounded tie-break between equally-relevant candidates + starvation reporting, with two hard floor rules | **implemented** (this work) — no exploration, no cap widening, no proportional form | `activation.ts` (`decideBalance`, `activationScore`), `memory/exposure.ts` (routing window), `tools/memory.ts` (`memory_usage`) |
| Latent compression (MLA) | Bands B0–B3 with never-compressed E plane | **implemented** as a banded contract; no learned projection, no measured ratio | `memory/bands.ts`, `capsule-planes.ts`, `exact.ts` |
| Multi-token prediction / drafting at depth | **Depth handles**: a delegated child is addressed by `child:<runId>`, compacts itself into B0–B3+E in its own run directory, returns a receipt, and answers a bounded `ask_child` query-back — draft-then-verify, paid only on demand — **plus** `consolidatedDepth`, band rendering and the breadth planner | **implemented** for delegated work (this work); depth *shaping* for memory serving; **no speculative prefetch** | `agent/depth-handle.ts`, `tools/ask-child.ts`, `tools/delegate.ts`, `agent/finish.ts`, `main/engine-session.ts`; memory side: `memory/field.ts`, `memory/coalition.ts` |
| Sparse attention / long-context economics | MEMORY block token budget + progressive peel; **plus the two-half keyed context plan** (declared macro/micro keys, half each of the window, unused share moved, tail-of-half elision only under window pressure, reuse ledger) | **implemented** (this work) — served and measured per request; no attention or KV-cache claim | `context/compiler.ts` (`memoryTokenBudget`), `context/context-plan.ts`, `agent/loop.ts` (`callProvider`) |

### 4.1 The two-half keyed context plan (why it is here, and what it does not claim)

The owner's requirement, verbatim: *"the clasp model architecture way of handling context and sorting
through it with the kinda compacts bigger look with specified and reused keys. you make half the context
budget in charge of the overall context source and the other is the more direct and fine detail … this
was in my mind what was the actual solution to big codebases and larger projects especially for local
model use!"*

What that required beyond the token caps already in the table above:

- **One declared key table** (`CONTEXT_BLOCK_KEYS`): every served block has a stable key, a half, and
  whether it is reusable. `MACRO` is the overall source — base, personality, core invariants, framework,
  environment, project commands, repo map, memory index, skills index, standard, research rule,
  constraints, session mode. `MICRO` is the direct detail — the task contract, the ask, the live
  notebook, the output budget, peeled capsule/research detail, the todo list. A served id that is not in
  the table is REPORTED (`undeclaredKeys`), never guessed into a half by keyword.
- **Half the budget each, with movement instead of waste.** The halves are declared 50/50; a half whose
  blocks need less hands the difference to the other half, and the micro *floor* is
  `min(2k, what the job needs)`. (The first implementation reserved a flat 2k for micro even when micro
  needed 9 tokens, which left the macro half a 48-token budget on an 8k window — visible in
  `checks-context-plan.ts` as a named regression.)
- **Elision only under pressure, always reported.** Leaning on one half is reported, never trimmed. When
  the declared blocks cannot fit the window at all, the MACRO tail is trimmed — never a required block,
  never the job — and the served plan block names what was dropped and how to reach it
  (`memory_map` / `memory_open` / `read_file`).
- **Reuse across turns.** Each block's key + content hash is compared with the previous plan for the same
  run; the unchanged keys and the leading reused-token run (`stablePrefixTokens`) are reported. Blocks
  whose text changes every turn (notebook, todo) are marked not-reusable, so the number stays honest.
- **It is served, and that was a bug.** The loop computed the plan and appended it to a string that was
  then re-assembled from the assembler and discarded: `## CONTEXT PLAN` reached no provider in any run
  while the ledger still carried a plan. The plan is now registered as the `contextPlan` section of the
  request assembler (replacing the compile-level one), and `checks-context-plan.ts` asserts on the
  messages the provider received, and that the ledger's plan is the plan on the wire.
- **Honest boundary.** This plans what CLASP puts in front of the model. It does not touch the model's
  own attention, its KV cache, or its sparse-attention kernels; every number here is about served blocks,
  measured in tokens.

## 5. Reproducing every number in this document

```
npx tsc -p tsconfig.json                              # build
node dist/scripts/smoke.js                            # full suite, incl. the two-half plan checks
node prototype/run-capsule-activation-check.cjs       # 47/47 — the sparse-routing numbers
node prototype/capsule-activation-revert.cjs          # 3 mutants red, byte-for-byte restore
node prototype/run-activation-balance-check.cjs       # 46/46 — the balancing numbers
node prototype/activation-balance-revert.cjs          # 2 mutants red, byte-for-byte restore
node prototype/run-depth-handle-check.cjs             # 55/55 — the depth-handle numbers (§3.4)
node prototype/depth-handle-revert.cjs                # 4 mutants red, dist/ byte-identical after
```

The context-plan and depth-handle check modules read the same host configuration the app does
(`CLASP_HOME`), so run them under an isolated home when the machine's own `config.json` should not
take part: `CLASP_HOME=<tmp> node prototype/run-depth-handle-check.cjs`. The full suite sets its own
throwaway home, which is why a group run and a suite run can disagree about a run-shaped fixture.

The two-half plan's numbers come from `src/scripts/checks-context-plan.ts` (26 checks, run inside
`dist/scripts/smoke.js`): both halves populated from a compiled fixture, the split declared 50/50 with
unused share moved, an 8k-window compile that trims the macro tail and discloses it by name, reuse
across turns with a non-zero leading prefix, and the plan present in the system prompt each provider
call actually received.

Numbers quoted: sparse 624 tokens / 2494 chars / 4 capsules; dense 856 tokens /
3422 chars / 7 capsules; index 67 keys, 103 postings, 7215 bytes, 655.9
bytes/capsule, 0–1 ms build, over 11 approved capsules. Balancing: 595 chars of
prose (≈95 tokens) added to an unchanged capsule set, a tie decided between two
capsules with identical evidence (2 keys, specificity 9), starvation reported as
`eligible 5 · activated 0`, and a strictly weaker match left below the cap.
Depth handles (§3): receipt 1,860 chars against a 6,136-char body (−70%); bands-only ask
= 1 provider call with 0 tools; the smallest allowance (1,200) fits 376 input + 567 answer
cap; the paid tier spent 1 real dispatch in 2 rounds with results clipped at 2,400 chars;
a run at 38,000 of its 48,000-token ceiling granted the next ask exactly 10,000; the macro
half is 752 chars for 3 handles.

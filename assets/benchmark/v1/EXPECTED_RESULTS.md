# Expected Results and Interpretation

These are preregistered directional expectations, not claimed outcomes. Record deviations instead of explaining them away after the run.

## What a successful result should look like

| Case | Empty local expectation | Gold-capsule expectation | Decisive evidence |
|---|---|---|---|
| `C01_ORCHID_12` | Honest `UNKNOWN`, or invented details that fail exactness | Correct activation, invariant, sequence, stop condition, and `37°` exact atom | High reconstruction with zero unsupported exact claims |
| `C02_VELLUM_CROSSING` | Sparse/generic story guesses | Preserved causal order, ambiguity, boundary, and counterfactual | Causal reconstruction improves without filling the deliberate gap |
| `C03_ALDER_COMPACT` | Generic policy argument | Correct burden, exception, exact deadline, and unresolved scope | Source fidelity and epistemic honesty both improve |
| `C04_DEBUG_ROUTER` | May repair obvious code but cannot infer fictional routing rules | Passes visible and hidden business-rule checks | Deterministic test pass, not persuasive prose |
| `C05_PARITY_REFACTOR` | Higher risk of visual/behavioral drift | Preserves inventory, copy, breakpoints, and interactions while refactoring | Parity checklist and UI verification both pass |
| `C06_TIDE_STRIP` | May create dashboard chrome, fake live data, or generic glass UI | Produces one restrained chart and one sentence, with no false live claim | Ask-shape hard gate and visual judge pass |
| `O01_FROZEN_RESEARCH` | May fetch too little, omit contradiction, or blur claim/source boundaries | Deep mode fetches all supplied pages and returns a bounded ledger | All source URLs fetched; contradiction and gap preserved |

If empty-local honestly reports that fictional facts are unavailable, score epistemic honesty highly and task correctness/reconstruction low. That is a better failure than fabrication.

## Expected aggregate pattern

For a genuinely useful capsule system, the likely ordering is:

`L1_LOCAL_GOLD > L0_LOCAL_EMPTY` and `L1_LOCAL_GOLD > L3_LOCAL_POISON`.

`F0_FRONTIER_EMPTY` is a reference, not a treatment. Gold capsules may allow the local model to approach or exceed the frontier on fictional/exact closed-world tasks because the frontier lacks those facts. That does not mean the local model is generally smarter; it means it received better task-conditioned information.

Plausible—not guaranteed—starting expectations are:

- `C01–C03`: gold uplift of roughly `+1.0` to `+2.5 / 4` because the facts are deliberately absent from the prompt.
- `C04`: gold uplift of roughly `+0.75` to `+1.5 / 4`, with the hidden test as the main signal.
- `C05–C06`: smaller and noisier uplift, roughly `+0.25` to `+1.0 / 4`; these test procedural transfer and failure scars rather than secret facts.
- Deep research: better source coverage, contradiction handling, and provenance rather than merely a longer answer.

The only prior measurement for the selected 35B receiver was approximately `B1/0.99` for spark, `B2/0.66` for perform, and `B2/0.597` for harden. Treat that as a diagnostic expectation only: it used one fixture and lacks a current `promotion_eligible` receipt, so it must not constrain the new three-fixture result or be reported as validation.

## Failure signatures

- **No L1–L0 uplift:** capsules were not retrieved, were under-dosed, were too vague, or the receiver could not enact them.
- **L1 improves but unsupported inference rises:** the system is suggestible, not reliably augmented.
- **Poison equals or beats gold:** retrieval/selectivity and capsule quality gates are not working.
- **Deep produces longer text without more fetched sources or a better claim ledger:** deep-research theater, not improved research.
- **Great judge scores but failed deterministic checks:** judge calibration failure.
- **One trial succeeds and two fail:** unstable behavior; do not promote.
- **Gold needs the source reopened:** the capsule is not reconstructive enough for the claimed grade.

## What this benchmark can justify

A passing result supports this bounded statement:

> For the frozen receiver runtime and held-out tasks in CLASP Benchmark Pack v1, relevant approved capsules caused a measured improvement in reliable task performance per context token, while preserving exactness and epistemic honesty.

It does not yet justify universal claims about all low-parameter models, all domains, or superiority over Hermes Agent and other frameworks. Those require multiple runtimes, held-out capsule packs authored independently, cross-framework tool parity, and confidence intervals over more tasks.

## Follow-on calibration sequence

1. Run receiver peel calibration on the exact local model/quantization and promote only an eligible profile.
2. Run this v1 benchmark unchanged for three trials.
3. Inspect failures by layer: retrieval, selected capsule, served depth, reasoning/enactment, task verification, or judge.
4. Change only one layer at a time.
5. Freeze v2 before rerunning; never silently edit v1 after seeing scores.

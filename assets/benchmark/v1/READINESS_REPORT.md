# CLASP Benchmark and Calibration Readiness Report

Date: 2026-08-08  
Pack: `clasp-benchmark-v1` / `1.0.0`

## Verdict

**The benchmark protocol and tooling are ready. The empirical thesis result is not.**

The exact receiver, separate judge transport, three fixtures, and all 87 isolated run projects are configured and have passed a live transport preflight. Before collecting thesis scores, the receiver must still produce a promotion-eligible receiver-peel calibration receipt using three fixtures and three fresh trials per level. The 87 prepared blinded runs must then be executed and rated. Until those cells are filled, the generated aggregate report correctly says `NOT READY — incomplete or uncontrolled`.

Do not describe the capsule thesis as proven before that run.

## Gaps closed in this pass

- Corrected instruction-behavior acceptance from `3.0` to the Protocol v1 value `3.5`.
- Added full P1–P8 receiver-output contract validation, including probe uniqueness/completeness and typed overall fields.
- Added model revision and local GGUF quantization to calibration/serve fingerprints.
- Prevented one-trial, fewer-than-three-fixture, low-confidence, missing-judge, and same-runtime-judge diagnostics from silently persisting a live receiver profile.
- Preserved diagnostic receipts and surfaced explicit promotion blockers in the desktop UI.
- Made explicit-URL deep research a truly bounded corpus: it no longer expands remaining research lanes or follow-ups into live search.
- Separated capsule uplift, task-loop uplift, deep-research uplift, poison sensitivity, and frontier reference conditions.
- Added deterministic fixtures/checks, blinded run IDs, randomized condition order, token/runtime fields, preregistered thresholds, and an aggregate reporter.

## Verification performed

- TypeScript build: pass.
- Benchmark pack structural validation: pass (`7` cases, `7` conditions).
- Isolated-run preparation: pass (`87` runs for three trials).
- Empty-rating report: pass and correctly blocked a conclusion.
- Focused benchmark-readiness smoke: `24/24` pass, including a fully populated synthetic reporter run that reached the expected controlled verdict.
- Router visible fixture: pass.
- Original parity fixture deterministic check: pass.
- Live receiver/judge transport preflight: pass. The exact local Qwen GGUF and configured Gemini judge both returned final-channel `OK`; all three fixture packs resolved.
- Repository-wide smoke suite: `1008/1008` pass.

The previous 15 broad-suite failures were audited individually. Real regressions in research failure reporting, delivery-gate guidance, and imported-skill capsule quality were fixed; stale assertions were updated only where the intended task-grounding, UI-write, attachment-fidelity, and finding-check behavior had changed. The complete suite is now green rather than merely the benchmark subset.

## Required operator actions

1. Attest that the configured judge is sufficiently independent and stronger for this protocol; the tooling can prove separation/connectivity, not comparative strength.
2. Run the three-trial receiver peel calibration. Confirm `promotion_eligible: true` and archive the receipt.
3. Record the exact receiver fingerprint in every local rating row.
4. Run the randomized order in `benchmark-runs/1.0.0/ORDER.md` using fresh conversations/workspaces.
5. Blind the judge to `RUN.json`, memory contents, condition name, and expected result.
6. Fill `RATINGS.csv`; then regenerate `REPORT.md`.
7. Accept support for the thesis only if every preregistered reliability criterion passes.

## Interpretation boundary

A passing v1 result supports a bounded causal claim for the frozen receiver and held-out pack. It does not by itself establish universal superiority over Hermes Agent or other frameworks. That broader claim needs multiple local model sizes/quantizations, independently authored held-out capsule packs, comparable tool permissions/budgets, and cross-framework runs.

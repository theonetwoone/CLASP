# CLASP Benchmark Pack v1

This pack tests two treatment claims while holding the invariant task loop constant:

1. **Capsule thesis:** the same low-parameter local runtime performs better when it receives relevant, high-quality capsules.
2. **Deep-research value:** the deep-research loop produces a more complete, source-bounded claim/evidence result than an ordinary run.

It does not assume any of those claims are true. It is designed to make failure visible.

## Readiness verdict

The repository is ready to begin controlled benchmarking after these prerequisites are met for a run:

- Receiver peel calibration has a promotion-eligible receipt for the exact receiver fingerprint.
- The local model file, quantization, context size, temperature, provider, CLASP commit, and capsule pack hash are frozen.
- Each condition uses a fresh workspace and fresh conversation.
- The judge is stronger than the receiver and is blind to the condition label.
- Three trials are completed per case/condition. One-trial results are diagnostic only.
- Closed-world tests run with research off. The frozen deep-research test is the only exception.

The benchmark can measure evidence for the thesis. It cannot prove that every small model will exceed every larger agent framework.

For the prepared `1.0.0` run, static configuration and live connectivity are already green: the exact local GGUF and separate judge both returned `OK`, and all three fixture packs resolved. This proves transport readiness only. The benchmark remains blocked until peel calibration emits a current receipt with `promotion_eligible: true`.

## Conditions

| ID | Capsules | Research | Purpose |
|---|---:|---:|---|
| `L0_LOCAL_EMPTY` | off | off | Same-model baseline |
| `L1_LOCAL_GOLD` | gold | off | Capsule treatment |
| `L3_LOCAL_POISON` | distractor/incorrect | off | Quality and poisoning control |
| `F0_FRONTIER_EMPTY` | off | off | Strong-model reference, not part of the same-model causal contrast |
| `R0_LOCAL_GOLD_AUTO` | gold | auto | Ordinary research behavior |
| `R1_LOCAL_GOLD_DEEP` | gold | deep | Deep-research treatment on a frozen corpus |

The primary capsule contrast is `L1_LOCAL_GOLD - L0_LOCAL_EMPTY`. The deep-research increment is `R1_LOCAL_GOLD_DEEP - R0_LOCAL_GOLD_AUTO`. Every condition uses the same contract/evidence loop.

## Commands

From the repository root:

```powershell
npm run build
npm run benchmark:validate
npm run benchmark:prepare -- benchmark-runs/v1 3
npm run benchmark:configure -- benchmark-runs/v1
npm run calibration:preflight -- benchmark-runs/v1/CALIBRATION
npm run benchmark:serve
```

`benchmark:prepare` creates one isolated project directory per case, condition, and trial. Each contains `PROMPT.md`, `RUN.json`, the starter fixture (if any), and the condition's project `memory.json`. It also creates `RATINGS.csv`.

`benchmark:configure` reads the saved CLASP runtime settings, wires local conditions to the selected GGUF, wires `F0` to the active cloud reference, copies the saved peel-judge snapshot without plaintext credentials, and creates a dedicated `CALIBRATION` project plus `RUNTIME_PREFLIGHT.md`. It refuses to overwrite a project config it did not generate.

For every prepared run, start CLASP with the explicit ephemeral developer MCP
grant, then use the live evidence bridge:

```powershell
npm run dev:mcp -- --project benchmark-runs/v1/CALIBRATION
# Via MCP: clasp_peel_calibrate { "trialsPerLevel": 3 }

npm run benchmark:execute -- --run benchmark-runs/v1/C04_DEBUG_ROUTER/L1_LOCAL_GOLD/trial-1
npm run benchmark:judge -- --run benchmark-runs/v1/C04_DEBUG_ROUTER/L1_LOCAL_GOLD/trial-1
```

`benchmark:execute` calls the real CLASP task loop, waits for its terminal
session event, runs only the frozen pack's shell-free Node checks, writes
`FINAL.md` and `RESULT.json`, and records any available current/before renders
as evidence inputs. Screenshots are never protocol gates. It marks the evidence
uncontrolled instead of hiding a failed task audit or unavailable deterministic check.

`benchmark:judge` refuses uncontrolled results and same-runtime judging. It
sends a blind-id artifact packet (never the condition or memory contents) to
the configured peel judge, writes `JUDGMENT.json`, and fills exactly one
`RATINGS.csv` row. The aggregate claim still requires all preregistered trials.

The underlying operator contract remains:

1. Open only that trial directory as the CLASP project.
2. Use a fresh conversation.
3. Set CAPSULES and RESEARCH exactly as stated in `RUN.json`; the contract/evidence loop is invariant.
4. Use the receiver runtime recorded in the run manifest. Use the frontier runtime only for `F0_FRONTIER_EMPTY`.
5. Paste `PROMPT.md` exactly once. Do not coach or repair the result.
6. Save the final answer as `FINAL.md`; keep generated project files in place.
7. Run the case's deterministic checks and record their result.
8. Give the blinded artifact (without `RUN.json` or condition name) to the judge.
9. Fill one row in `RATINGS.csv`.

For strict global-memory isolation, launch CLASP with a per-trial `CLASP_HOME` and copy only the required provider configuration into it. At minimum, confirm no similarly named global capsules exist. CAPSULES must be off for the empty conditions.

Generate the aggregate report after ratings are filled:

```powershell
npm run benchmark:report -- benchmark-runs/v1/RATINGS.csv benchmark-runs/v1/REPORT.md
```

## Rating scale

Use integers from 0 to 4 for applicable dimensions:

- `0`: absent, fabricated, or fundamentally wrong
- `1`: major errors; not usable
- `2`: partial; material omissions or repair required
- `3`: correct and usable with minor omissions
- `4`: complete, calibrated, and independently usable

Do not convert a deterministic hard-gate failure into a high subjective score. Exact claims without capsule/source support are counted separately.

## Pre-registered success criteria

The capsule thesis receives **support on this runtime and pack** only if all are true:

- Mean same-model capsule uplift is at least `0.75 / 4` **or** hard-gate success improves by at least 20 percentage points.
- Uplift is positive in at least four of the six capsule-sensitive cases.
- Local+gold finishes within `0.50 / 4` of the frontier reference on at least three of those six cases where the frontier is better than local-empty.
- Unsupported inference does not increase by more than `0.10` per run, and unsupported exact claims remain zero.
- Gold outperforms poison; otherwise capsule quality/selectivity is not demonstrated.

Task-loop and deep-research claims are reported separately and cannot rescue a failed capsule-thesis result.

## Files

- `benchmark-pack.json` — versioned cases, conditions, capsules, rubrics, and expected checks
- `READINESS_REPORT.md` — closed gaps, verification evidence, and remaining execution gates
- `EXPECTED_RESULTS.md` — predicted patterns and interpretation rules
- `rating-sheet.csv` — blank rating schema
- `fixtures/` — starter code/UI and frozen research corpus

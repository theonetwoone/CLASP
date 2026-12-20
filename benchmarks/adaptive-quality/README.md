# First-turn creative choices on Windows

This is a small, local diagnostic for repeated website concepts. It compares a bare brief with the same brief in two builds of the Windows harness. The brief and follow-up question match the earlier concept probes. Each replay uses the same model for all arms.

## Capture

Keep the two compiled trees separate. In these examples `dist` is the saved 0.4.3 build and `.adaptive-check` is the candidate. Verify those paths before running. The capture records SHA-256 hashes of the relevant compiled modules. Use a fresh output directory outside the release.

```powershell
node benchmarks/adaptive-quality/capture.cjs dist ../quality-input/legacy.json
node benchmarks/adaptive-quality/capture.cjs .adaptive-check ../quality-input/current.json
```

The capture uses the provider serializer, registry, context compiler and agent loop from the requested tree. It follows `scripts/check-semantic-boundary.cjs` with an empty workspace, eager research mode, and a neutral open-ended contract without test canaries. Auxiliary calls, network traffic, shell commands and tool dispatch are disabled. Keep the captures private. They contain machine-specific temporary paths.

## Replay

The GPU variant needs a locally configured CLASP Runtime with the Qwen4 Abliterated Vision profile. Keep the desktop app closed. It checks memory and other workers before opening a short-lived authenticated loopback session on a private port. No GPU or memory tuning takes place. If a check fails, inspect the output directory for the reason. Never use an existing server for the benchmark.

```powershell
python -B benchmarks/adaptive-quality/replay.py ../quality-input ../quality-gpu gpu --runtime ../CLASP-Runtime
```

An optional CPU control uses an existing trusted Windows llama.cpp completion executable (tested with b12977) and the exact Qwen3.5 2B HauhauCS Aggressive Q4_K_M weights from the mobile catalog. It runs with two threads, 12,288 context, GPU layers disabled and below-normal process priority. This applies the **Windows** messages to a smaller local model. It does not measure phone performance.

```powershell
python -B benchmarks/adaptive-quality/replay.py ../quality-input ../quality-cpu cpu --exe $Runner --weights $Model
python -B benchmarks/adaptive-quality/replay.py ../quality-input ../quality-idea --grounding-only cpu --exe $Runner --weights $Model
python -B benchmarks/adaptive-quality/review.py ../quality-cpu ../quality-review.html --exploratory ../quality-idea
```

The second command is an exploratory follow-up for the archived pre-change capture. The private candidate now includes the visitor-purpose paragraph. Omit the swap and the --exploratory option when replaying a new capture of this version. It replaces exactly one paragraph in the candidate capture and records both versions in the settings file. Keep its results separate from the original three-way comparison. A file named `STOP` in the output directory ends a run between generations. Omit `--exploratory ../quality-idea` to review only the first three arms.

## Interpretation

The replay appends one identical concept question to each message sequence. It omits tool schemas for all arms, runs with thinking disabled and requests seeds 702–704 in cyclic order. Temperature is 0.8, top-p 0.9 and top-k 20. The quality being examined is the model's first creative choice under the captured instructions. This does not test the planning model, research loop, final rendered quality, tool behavior or interactive speed. Requested seeds do not guarantee identical backend sampling across runtimes.

Read each concept before revealing the arm. Record independently what visitors came to do, what changes when they interact, what dominates the first screen and how the palette supports that activity. Compare the same seed across arms. Then inspect recurrence within each arm and whether substituting an unrelated subject would leave the experience intact. Count incomplete replies separately. Avoid inferring a quality score from word overlap, screen colors or sample length.

Treat three trials on one brief as diagnostic. Confirm any proposed change on held-out briefs, including requests that explicitly call for similar themes or a minimal layout. Verify working interactions, layout and fidelity to the brief with a separate rendered comparison before making quality claims.

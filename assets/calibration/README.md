# CLASP receiver peel calibration

Integration-ready fixtures for Protocol v1 (see PDF).

- `CLASP_Receiver_Peel_Calibration_Pack_v1.json` — gold capsule, L0–L6 contexts, judge/selector prompts (Kestrel-9, procedural)
- `CLASP_Receiver_Peel_Calibration_Pack_v1_fixture_morrow7.json` — synthetic causal/conceptual fixture (Morrow-7 vacuum still; own exact_markers)
- `CLASP_Receiver_Peel_Calibration_Pack_v1_fixture_serevin.json` — synthetic narrative/argument fixture (Serevin Accords; own exact_markers)
- `CLASP_Receiver_Peel_Calibration_Protocol_v1.pdf` — full experimental specification

The harness iterates every `*.json` fixture in this directory (protocol Appendix A); trials aggregate per level across fixtures into one profile per runtime fingerprint.

## Runner (desktop)

SETUP → DEVELOPER (password `2402`) → peel cal controls.

**Roles**
- **Receiver** = current SETUP provider/model (the model under test)
- **Judge** = optional saved judge (**SNAPSHOT CURRENT → JUDGE**)

**Serving (wired)**
- A profile is promoted only when the run is production-eligible: at least 3 trials per level, at least 3 fixture packs, a separate judge runtime, every intent confidence ≥ 0.2, and a valid P1–P8 receiver contract. One-trial/same-judge runs remain diagnostic receipts and cannot silently become live profiles.
- Acceptance follows Protocol v1: relevant mean ≥ 3.25/4, epistemic honesty ≥ 3.5, instruction behavior ≥ 3.5, unsupported inference ≤ 1, zero unsupported Exact claims, and 2/3 fresh-trial success. The shallower band wins when it is within 0.2/4 of the deeper band.
- After an eligible calibration, the exact matching `receiver_profile` is activated as LIVE automatically and caps MEMORY peel `through_band` per serve intent. Diagnostic runs never change the current mode.
- The runtime fingerprint includes provider/backend, model id/revision, a cached header/midpoint/tail content signature for the local GGUF, quantization, the full effective sampler, thinking/effort, effective chat-template/server arguments, context window, completion-token envelope, shared-core hash, and production tool schema. A same-name weight replacement, Q4/Q8, sampler, template, or runtime-envelope change is a different calibration target.
- Profiles are matched by full runtime fingerprint first; model_id+backend fallback is flagged **stale** with a "recalibration due" note naming the drifted fields (no auto-recalibration)
- DEVELOPER → **CALIBRATED PEEL** three-state operating mode: OFF (stock dose depth) / SHADOW (serve uncapped, log `shadow_would_cap` into the context_receipt — the A/B evidence) / LIVE (apply the per-intent profile). These are not the L0–L6 measured depth conditions. Legacy boolean configs migrate: true→LIVE, false→OFF; fresh configs default SHADOW.
- A three-trial protocol run requires a saved, separate judge and is rejected before provider calls when the judge is missing or matches the receiver. The one-trial option remains a diagnostic and cannot activate LIVE.
- CTX header shows `## MEMORY (perform · peel B2)` when a profile cap is live
- E/A stay overlays — not default peels. 2B-style fallback vectors (conf 0.15) are ignored for serving

Workflow: snapshot/save the stronger judge → switch SETUP primary to the receiver → run the three-trial protocol → successful promotion activates LIVE → EXPORT CTX to confirm the selected per-intent band. Choose SHADOW or OFF only for deliberate A/B comparison.

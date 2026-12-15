# SKILL: state-sequence-evidence
description: Verify input outcomes

A claim about interaction, motion or a state change is unproven from a single frame.

## Procedure
1. Identify the observable result that matters to the user. Predict what an apparently successful but ineffective input would leave unchanged. Select a control observation that could distinguish those outcomes.
2. Capture the initial state, including the subject, target, viewport and relevant application data. Reach the outcome by the intended interaction. Use inspect_artifact actions and verify_states where supported. Preserve session continuity for a sequence and reload deliberately for persistence. Record failed, refused and missing actions.
3. Compare the affected subject with the expected result. Distinguish input submission, changed focus, navigation, rendered state, data mutation and durable save. A wait observes a condition. A changed pixel count can come from focus, cursor, scroll or unrelated animation. Inspect the state that would falsify the claim.
4. For a temporal claim, observe intermediate frames at meaningful times, interruption or reversal where relevant. Check the role of timing, input and content by varying one at a time. Compare matched sizes and record what was not sampled.
5. If the result is wrong, locate where the actual behavior first diverges. Correct that cause and repeat from a known starting point. Verify adjacent working behavior and describe any remaining uncertainty.

## What success proves
The observed steps reached the documented outcome in this environment.

## What it does NOT prove
Endpoints alone cannot establish continuous motion or causality. A DOM fallback does not verify physical pointer delivery.

## Failures that happen
An inspection reports a requested state label after an action failed. A screenshot is overwritten on the next step. A test goes directly to the target URL and bypasses the broken control.

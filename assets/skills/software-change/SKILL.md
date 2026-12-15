# SKILL: software-change
description: Trace bugs and test changes

## Approach
1. Establish the observable contract, working directory and the actual running build. Read relevant project guidance, manifests, recent changes and the public entry point. Identify user edits to preserve. For a packaged app, check which archive or executable actually supplies the running code.
2. Follow one representative input across the relevant boundaries. Check assumptions at each handoff, including serialization, cancellation, cached state and ownership of writes. Pick the smallest observation that distinguishes the leading explanations. Reproduce in a disposable workspace when state or side effects matter.
3. Design around the existing extension points. Keep the change cohesive. For a new flow, trace a real success and an error back to the user. For a migration, exercise old data, interrupted work and recovery before relying on a destructive transition.
4. Establish a test that would catch the reported problem. Run it against the earlier behavior where possible. After changing code, run the focused test, a neighboring control and the project's relevant checks. Separate an unavailable dependency, a pre-existing failure, a skipped test and a new regression.
5. Verify the surface that will be used. If a build is packaged, compare what is installed with the tested output and smoke-test through its entry point. For performance claims, keep inputs and settings comparable, separate cold start from steady state and check correctness and memory alongside timings. Review the diff and report residual risk.

## What a pass proves
The exercised request works across the actual boundaries tested.

## What it does NOT prove
A compile or a mocked provider alone cannot show that the user-facing workflow succeeded.

## Failures that happen
Tests read a source tree while the app loads stale generated output. Retry logic repeats a write after losing its acknowledgement. Cache reuse serves the prior workspace.

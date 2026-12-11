# SKILL: verify-before-finish
description: Establish the project's real check and baseline it

## Do (in this order)
1. Find the project's OWN check before choosing a command: `package.json` scripts, `Makefile`
   targets, `pyproject.toml`, `Cargo.toml`, `go.mod`, `tsconfig.json`. Name the file you read it from.
2. Run it on the UNCHANGED tree first and record the exact result. That is the baseline: a check
   that was already red is not evidence about your change.
3. Make the change, then run the SAME command and compare exit codes, not prose.
4. If no test script exists, run the project's build or lint instead and say which one you ran.
   Never report "tests pass" for a command that did not run.
5. Record: command, exit code, the first failing line, and what that command covers.

## A pass proves
That command, on this tree, ran and exited 0. The exit code is the evidence.

## A pass does NOT prove
Untested behaviour, the rendered result, or that you picked the right command. A skipped check is
not a pass.

## Failures that happen
- No test script: a runner reports success while executing nothing — run build/lint instead.
- A green result measured against a stale or already-red baseline.
- A long check truncated to its tail: keep the FIRST failure line.

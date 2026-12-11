# SKILL: rust-project-checks
description: cargo check → clippy → test, and target dir pitfall

## Order
1. `cargo check --all-targets` — type- and borrow-checks without codegen: the cheapest decisive step.
2. `cargo clippy --all-targets -- -D warnings` — lints (only if the project already denies warnings).
3. `cargo test` — compiles and runs the test targets.
4. `cargo build --release` only when the shipped artifact itself is the deliverable.

## A pass proves
1: the crate type-checks. 3: the tests that exist pass on this toolchain.

## A pass does NOT prove
check and clippy emit no binary — nothing ran. clippy is opinion, not behaviour. Tests prove only the
paths they execute.

## Failures that happen
- Stale `target/`: cargo reuses fingerprints, so a "pass" can describe an older source tree; force it
  with `cargo clean -p <crate>` or by touching the changed file.
- Blocked or offline network: a missing dependency fails at fetch, not at compile. Add `--offline`
  so the failure says which; never call it a passing build when the graph never resolved.
- Missing `--all-features` / `--all-targets`: feature- or test-gated code is skipped and reads green.

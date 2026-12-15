# SKILL: rust-project-checks
description: Cargo targets and features

## Match the crate, target and features
1. Locate the owning package, workspace defaults, toolchain pin, Cargo config and CI flags.
   Match the supported target, profile and feature combination. Some features exclude each
   other. Preserve the existing lockfile with `--locked` where applicable. Use `--offline`
   for a cached dependency graph when needed. Missing dependencies leave the check unrun.
2. For quick compiler feedback, use `cargo check -p app --all-targets` with the actual package
   name and flags. This includes test targets but does not exercise the program. Follow the
   project's Clippy policy, including `-D warnings` only if configured.
3. Reproduce the defect with a focused test. For a library, adapt
   `cargo test -p app --lib parser::tests::empty -- --exact` to the full case name. Use
   `--test` for a named integration target or `--doc` for doctests. Confirm a matching,
   non-ignored case actually ran. Repeat after the fix and widen to affected consumers.
4. If linking, runtime or distribution matters, build and exercise the actual binary or library
   in its shipping configuration. Check the target directory and active features before blaming
   stale output. For generated inputs, inspect build-script rerun rules. Keep shared caches intact.

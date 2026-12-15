# SKILL: verify-before-finish
description: Confirm delivery against intent

## Find evidence that could disprove the fix
1. Identify the observable outcome the user needs and a realistic input that would expose
   the defect. Read the owning project's scripts, manifests, CI or contributor guide. Choose
   a check that reaches the changed path with its real environment and dependencies.
2. When possible, reproduce the failure before editing. Preserve existing work. If edits
   already exist, use an available prior result or state that the baseline is unknown.
   Keep the input, environment and command comparable. Save the first useful diagnostic.
3. Rerun the focused case on the final revision. Confirm the intended assertions ran and the
   observed result changed as expected. Check a relevant boundary or unaffected path.
   Keep assertions meaningful. Investigate skipped tests, stale outputs and unexpected fixture
   or lockfile changes. A previously failing suite can still contain a new regression.
4. Expand checks in proportion to impact. Shared contracts merit consumer tests. For a UI,
   inspect the actual render and resulting state after input. For a packaged tool, run the
   produced artifact. Without a suite, use a small reproducible exercise and name its limits.
5. Tie claims to the command, exit status, scope and observed result. Distinguish failures,
   interruptions and checks left unrun. Build or lint success alone leaves behaviour open.

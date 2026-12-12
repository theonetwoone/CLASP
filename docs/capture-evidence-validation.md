# Capture evidence correction — 2026-09-14

Implemented: original document capture without random/clock/CSS overrides; bounded configurable real wait; preserved first and later dark frames; distinct evidence paths for repeat inspections; source hash; factual before/after action state; focus scroll without implicit click; neutral discrepancy assessment. New-goal ID behavior retained.

Verification: compilation only. Existing source-string guards are labelled structural, not behavioral proof. No rendering, provider or broad test suite executed.

User validation (not executed):

- JS/rAF boot completes naturally; a long entrance can use `settleMs` without page edits.
- Finite animations, infinite loops and random-dependent content are not altered by capture.
- A genuinely broken later revision is not dismissed because an older browse succeeded.
- An intentionally dark page produces observations, not a pass/fail judgment from brightness.
- Click-to-dismiss reports visible before and hidden/removed after; desired outcome remains model-assessed.
- Repeating an inspection preserves both sets of image files, including differing states of the same source hash.
- Focusing a button only scrolls; clicks require an explicit action.
- Conflicting same-revision frames are reconciled using timing/viewport/action evidence, without automatic edits or automatic completion.

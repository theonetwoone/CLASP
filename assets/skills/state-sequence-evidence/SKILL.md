# SKILL: state-sequence-evidence
description: Prove interaction claims with a labelled state sequence

A claim about interaction, motion or a state change is unproven from a single frame. Capture each
named state the criterion names, with the interaction that reaches it, and judge the sequence.

## Do
1. List the named states from the ask, in order (e.g. FIELD → BREAK → LATTICE → STRUCTURE → LINE).
   One shot per named state, labelled with that state's name.
2. Reach each state with `inspect_artifact` `actions` — ordered real interactions: `click`, `scroll`,
   `hover`, `type`, `press`, `select`, `waitFor`. Every step carries a `why`; `waitFor` takes a
   selector or `untilText`. Do not coerce `hover` into `click`.
3. Set `settleMs` from the known animation duration before capture (default 2600ms), and capture the
   viewports the criterion names (wide and/or narrow).
4. Save one shot per state as `<n>-<state>-<viewport>.png` so the order lives in the filename, and
   keep the returned action trace next to it.
5. Judge the sequence: what changed between frames, and which interaction caused it.

## What the sequence proves
Each labelled frame proves the rendered state at that step; the trace proves which interaction
produced it.

## What it does NOT prove
One frame cannot prove motion, transition, or that a user can reach the state; two frames prove the
endpoints, not the path between them. A step reported `pointer: "dom-fallback"` is weaker than a real
pointer step — read that field before claiming an interaction.

## Failures that happen
- Judging a scroll-0 shot against a five-state criterion: unfalsifiable — say the states were not
  captured instead of passing it.
- Reaching a state by editing the DOM or the URL rather than the interaction the user performs: the
  evidence then describes a different artifact.
- A `waitFor` with no condition times out, and the shot captures the PREVIOUS state under the new
  state's label.

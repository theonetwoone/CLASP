# SKILL: multi-viewport-judgment
description: One build judged across desktop, tablet and phone widths

A single screenshot is one width, one state and one section. Judging a deliverable covers the matrix,
and every cell is either captured or named as not captured.

## Do
1. Fix the widths before capturing: desktop (1440 or 1280), tablet (768 or 834), phone (390), plus any
   width the criterion names. Report the exact pixel widths used — "mobile" is not a width.
2. At every width, capture the sections the deliverable actually has — the full page top to bottom,
   not the first fold only. A hero shot cannot judge a footer, a long table or a form.
3. Capture the states at each width, at least at phone width: default, loading, empty, error,
   long-content, menu-open, focus-visible. The narrow layout is where an unhandled state shows.
4. Note what changes at each boundary, and whether the change is a decision or a collapse: navigation
   becomes a drawer, the table becomes cards or scrolls sideways, the two-column grid becomes one. A
   layout that merely squashes is a defect — say which width does it.
5. Check the mechanical facts per width: horizontal overflow
   (`document.documentElement.scrollWidth <= innerWidth + 1`); body inputs under 16px, which zoom on
   focus on iOS; tap targets ≥ 44px at phone width; sticky headers that eat the viewport; images
   rendered past their intrinsic size at 1440px.
6. Judge each width on its own terms — the phone view is not a damaged desktop view — then say which
   width is the weakest and why.
7. Order the filenames as the matrix (`<n>-<section>-<state>-<width>.png`) so the capture set is
   auditable, and report the cells you did NOT capture.

## What a pass proves
That at those named widths, those sections and those states were rendered and looked at, and that the
overflow, input-size and tap-target checks were run at each width.

## What a pass does NOT prove
One screenshot cannot prove: another width, another state, the section below the fold, hover or focus
behaviour, motion, or that the layout was judged rather than merely captured. A desktop-only capture
set says nothing about 390px; a 390px shot of the first fold says nothing about the footer.

## Failures that happen
- The breakpoint judged only at 1440px, where every layout looks deliberate.
- A full-page desktop capture read as "all viewports": the narrow layout is a different artifact.
- Overlap or clipping missed because the capture used a device scale that hid a 1px change.
- Phone width approved with 12px inputs and 20px tap targets, which are unusable in a real hand.
- States judged at one width and reported for all of them.

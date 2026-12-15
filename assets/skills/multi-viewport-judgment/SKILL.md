# SKILL: multi-viewport-judgment
description: Test reflow and input

## Select useful views
1. Derive the stress points from the user's devices, medium, content and actual layout
   constraints. Test near the width or height where a label wraps, scroll handoff changes or an
   important control disappears. If the target is broad and unknown, 1440, 768 and 390 CSS pixels
   are possible probes. They are neither required breakpoints nor a layout specification.
2. Hold the artifact revision, data and state constant when comparing sizes. Record which viewport
   and input method each capture represents. Exercise the defining task at the risky size and
   check relevant sections beyond the first view. Deliberate differences between sizes can improve
   the experience.
3. Check text growth, safe areas, orientation, tap targets, overlays, focus, scrollWidth and
   keyboard occlusion when relevant. Locate overflow at its source. Preserve purposeful internal
   scrolling. Inspect loading, empty, error or long-content states only where they exist or are
   part of the ask.
4. Diagnose a persistent defect by changing one constraint in a temporary view. Confirm the fix on
   both sides of the failure point and recheck an unaffected view for regressions.

## What a pass proves
The observed result holds for the recorded states and viewport sizes.

## What a pass does NOT prove
One screenshot cannot prove a second width works, and an emulated width leaves real device input,
performance and display behavior open.

## Failures that happen
The second capture shows a different state. A fixed overlay intercepts a target. A temporary
loading defect is misdiagnosed as permanent clipping. A wider layout conceals an inaccessible
action.

---
name: motion-animation
description: Use when website work requires Motion animation, React transitions, spring interactions, shared layouts, entry/exit sequences, scroll effects or animated SVG. Plan animation state, integrate with the existing stack, and verify accessibility and runtime performance.
---
# SKILL: motion-animation
description: Motion: gestures, layout, exits, scroll and SVG animation

## When
Website work involving coordinated transitions, spring interaction, shared layout, scroll-linked effects, animated SVG or Motion by name. Use animata-components when selecting a ready-made component; use this skill to implement its animation mechanics or compose custom ones.

## Do
1. Inspect the framework and existing animation dependencies. Use CSS for simple effects that it handles well. Preserve the installed stack unless a missing capability justifies a dependency. For a new Motion React integration the package is motion and the entry point is motion/react; consult the version actually installed.
2. Choose a mechanism before writing: gestures/entry/exit/layout -> react-patterns.md; scroll -> scroll-and-performance.md; non-React or SVG -> javascript-and-svg.md. Load the chosen file with skill_load using name=motion-animation and reference=<filename>.
3. Specify the trigger, initial/final values, duration or spring parameters, interruption behavior and reduced-motion outcome. Give each animation a role in orientation, hierarchy or feedback; keep essential information available immediately.
4. Implement stable keys, deterministic initial render and cleanup. Isolate React hooks/browser APIs behind the needed client boundary. Use Motion values rather than per-frame React state for continuous input.
5. Supply keyboard, touch and focus behavior independently of animation. Use reduced-motion preferences to remove large spatial movement and parallax while preserving visible state changes.
6. Build, exercise and inspect in the browser: entry, exit, rapid reversal, navigation, resize, narrow screens and reduced motion. Profile sustained scroll/drag when performance matters. A build proves integration; exercised transitions prove behavior.

## What a pass proves
The chosen mechanisms work in the tested states and respect the project's stack and motion preferences.

## What a pass does NOT prove
Every device maintains a particular frame rate, an animation is accessible without interaction checks, or every premium Motion+ example is available.

## Failures that happen
Unstable keys; unmounting the presence controller before exit; conflicting transform writers; state updates on each pointer frame; permanent compositor layers on every element; invisible reduced-motion content; adding gestures without equivalent controls.

Sources checked 2026-10-09: [Motion](https://motion.dev/), [React documentation](https://motion.dev/docs/react). References link targeted APIs. Recheck when the installed version differs; Motion+ material may require separate access.

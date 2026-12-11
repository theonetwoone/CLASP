# React animation decisions

For a new installation use the project's package manager to add motion, then import from motion/react. With an existing framer-motion setup, inspect compatibility before changing dependencies. Put hooks and browser-driven components behind an appropriate client boundary. [React entry](https://motion.dev/docs/react)

| Need | Mechanism and integration check |
| --- | --- |
| Entry or state change | motion element, initial/animate/transition; keep initial server output deterministic. |
| Hover or press feedback | whileHover/whileTap; preserve semantic button/link behavior and focus styling. |
| Coordinated descendants | Named variants; coordinate delay/timing deliberately and verify interrupted transitions. |
| Removal | AnimatePresence around keyed conditional children; keep the controller mounted until exit completes. |
| Geometry change | layout for measured layout transitions; avoid fighting an unrelated transform writer. |
| Shared selection indicator | layoutId with consistent identity; scope separate instances using LayoutGroup. |

Sources: [gestures](https://motion.dev/docs/react-gestures), [presence](https://motion.dev/docs/react-animate-presence), [layout](https://motion.dev/docs/react-layout-animations).

Presence notes: keys must identify the actual item, not its current array position. wait mode handles one child at a time; choose simultaneous transitions or an appropriate layout strategy for multi-item changes. Removing the parent controller prevents it from retaining exiting children. Dialog semantics, focus trapping and focus restoration still need an accessible primitive.

CLASP starting parameters, to tune to the page: 0.16-0.24s for feedback, 0.3-0.5s for section entry, 8-16px of entry offset, or a spring with stiffness 260 and damping 28 for a selection indicator. These are design starting points, not upstream defaults or guaranteed physical behavior. Verify rapid reversal before using them broadly.

Check useReducedMotion at the top level of a component. Remove large offsets, rotation and scale changes for users requesting less motion; keep the final state visible. Review preference changes during a session as well as first load. [Reduced motion](https://motion.dev/docs/react-use-reduced-motion)

For a draggable feature define bounds and settlement, then provide buttons or keyboard actions that accomplish the same task. Avoid stealing page scrolling on touch; apply touch-action narrowly where the interaction needs it. Gesture appearance must not be the only evidence of selected or disabled state.

Checked 2026-10-09. Consult the linked API for installed-version details before using less familiar props.

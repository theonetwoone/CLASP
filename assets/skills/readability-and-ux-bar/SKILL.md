# SKILL: readability-and-ux-bar
description: Assess reading and use

## Choose checks from the task
1. Follow the reader's intended path through actual content. Inspect hierarchy, wrapping, optical
   alignment, contrast, density and available space where they affect meaning or operation. Verify
   the font that rendered, including fallback, distinctive glyphs and localized text. An
   unexpected gap is worth investigating when it breaks a relationship.
2. Check the background actually under the text in relevant states. For ordinary web copy, use
   4.5:1 as a common contrast check. Measure difficult frames over moving content and check
   non-text controls separately. Apply the project's accessibility requirements. Body prose can be
   compared with a temporary max-width: 65ch to diagnose tiring line lengths. The right measure
   depends on the typeface, language and task.
3. Examine real hit boxes, spacing and feedback. A 44×44 CSS pixel region is a useful touch
   comparison where reach is important. Verify focus travel, keyboard and touch alternatives and
   the result of activation. Check reading and interaction order after reflow. Test larger text
   and zoom. Compare scrollWidth to the available width and locate the element causing unexpected
   overflow.
4. Trigger relevant loading, empty, error, disabled or unusually long states. Check whether a
   person can recover without losing work. Use representative content rather than lorem ipsum when
   length, trust or accuracy matters. Label synthetic data.
5. Where motion affects reading or control, test interruption, slower devices and
   prefers-reduced-motion. Preserve essential cause and effect. Choose duration and spacing to
   serve the interaction. Avoid applying arbitrary counts of sizes, intervals or animations.

## What a pass proves
The task can be read and operated in the tested conditions with the demonstrated content.

## What a pass does NOT prove
An automated score alone cannot establish comprehension or usability across devices.

## Failures that happen
Measurements use a fallback font, a flat color behind a translucent layer, or an inactive state. A
hit area exists geometrically while another layer intercepts it.

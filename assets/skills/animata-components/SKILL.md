---
name: animata-components
description: Use when website work needs Animata components, animated charts, bento widgets, interactive cards, tabs, text reveals, or other complex React and Tailwind visuals. Select and adapt components from the official catalog, integrate dependencies, and verify behavior.
---
# SKILL: animata-components
description: Animata charts, widgets, tabs and complex website components

## When
Website work involving animated charts, bento grids, interactive cards, tabs, image reveals, backgrounds or text effects; also when Animata is named. Load this before choosing the implementation. Use motion-animation for custom animation mechanics.

## Do
1. Inspect the website's framework, dependency versions, styling, aliases and existing primitives. Keep its visual language and actual content.
2. Load catalog.md with skill_load using name=animata-components and reference=catalog.md. Choose a component whose behavior serves the requested feature. Follow the linked official page for current source and imports; fetch only the selected page, not the whole site.
3. Load integration.md for importing components; load graphs.md for chart geometry, real data and edge cases. Reference files work through skill_load even outside the project directory.
4. Adapt a complete component, including sibling helpers. Install only dependencies its imports require, using the project's package manager. Animata supplies source components, not a universal npm package. Preserve attribution and applicable license when incorporating upstream code.
5. Define real props, state transitions and responsive behavior. Supply keyboard and touch behavior, focus styles and a reduced-motion outcome. Keep essential content visible if animation is disabled.
6. Build and exercise the result: narrow and wide viewports, loading/empty/error states, keyboard interaction, changed data and reduced motion. Record what was actually checked; inspect browser output before claiming visual completion.

## What a pass proves
The selected component integrates with this project's stack, renders meaningful content and works in the states exercised.

## What a pass does NOT prove
That every catalog component was tested, that a screenshot proves interaction, or that a small chart widget supports a full analytics application.

## Failures that happen
Invented imports; missing shared helper files; incompatible Tailwind configuration; hardcoded demo statistics; animated tabs without usable focus; hidden content when motion is disabled; adopting an elaborate effect with no role in the page.

Sources checked 2026-10-09: [Animata catalog](https://animata.design/docs/graphs), [setup](https://animata.design/docs/setup). References contain targeted source links; revisit the selected page when APIs or dependencies differ.

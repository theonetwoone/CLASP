# Integrate owned component source

Animata uses React and Tailwind components copied into the application. Reuse the project's existing cn helper and aliases. Inspect the component's actual imports before adding Motion, icon packages or other helpers; avoid blanket dependency installation. Follow the project's Tailwind version rather than overwriting its configuration. [Setup](https://animata.design/docs/setup)

The documented bar chart [registry JSON](https://animata.design/r/graphs/bar-chart.json) can be imported by a compatible project's shadcn CLI; otherwise retrieve the official manual source and place it in the existing component structure. Inspect generated changes, dependency versions and styles after installation. [Bar installation](https://animata.design/docs/graphs/bar-chart)

Fluid tabs also require the adjacent shared.ts helper and Motion/icon imports. A single pasted file can therefore leave unresolved imports. Read every referenced local helper; use real panel IDs, selected state and an explicit controlled/uncontrolled contract. [Fluid tabs](https://animata.design/docs/tabs/fluid-tabs)

Application guidance:

- Keep hooks and browser measurements in client components; in Next.js use a client boundary where needed, retaining server components around it.
- Keep initial HTML deterministic. Measure containers after mount, react to resizing and clean up observers, timers and subscriptions on unmount.
- Map color, radius, spacing and type to the project's tokens. Preserve focus indicators, readable contrast and semantic HTML when changing the visual treatment.
- Test tab arrows/Home/End, activation, panel relationships, touch operation and focus after removal. Decorative animation must not control the availability of content.
- If documentation is unreachable, implement only understood mechanisms from the project's stack and state the source limitation; do not invent a library export or registry URL.

Checked 2026-10-09. The listed pages are authoritative for current installation; these integration checks are CLASP's adaptation procedure.

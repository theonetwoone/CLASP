# SKILL: look-and-feel-transfer
description: Reproduce a source's look and feel on a different subject

"It should feel like X" is a request for MECHANISMS, not pixels. A look is welded to its content — the
photographs, the brand, the copy. A mechanism is not: a staggered line-mask reveal, a lerp-based
smooth scroll, a scrub-pinned section, a duotone video plane, a 12-column grid with a 40px gutter.
Those transfer to any subject. Copy the look and you get a pastiche; copy the mechanism and the
result is yours.

## Do
1. **Turn the ask into constraints before you search.** Five slots, written down: artifact kind
   (site / model / typeface / texture / dataset), register (quiet↔loud, editorial↔brutalist,
   institutional↔playful), motion appetite (none / hover only / scroll-driven / cinematic),
   weight budget (bytes, GPU, no-WebGL), and non-negotiables. Record POLARITY: "no webgl" is a
   constraint against 3D, not for it — an ask usually says what it does not want.
2. **Pick venues by kind and constraint, from more than one venue TYPE** (award gallery, curated
   gallery, directory, technique venue, primary case study, library). One gallery is a sample of that
   gallery, not of the field. A venue that returns nothing because it 403s or ships a JS-only listing
   is BLOCKED — never record that as "no candidates exist".
3. **Open the candidate; never judge the card.** A gallery listing (and its "Made with" tags) is a
   lead. It becomes evidence only when you read the artifact itself.
4. **Measure, do not describe.** From the source's own bytes or a live render, extract values:
   - type: families with the weights actually shipped, which face does which job, the size scale with
     real numbers (including `clamp()`), tracking, line-height, case
   - colour: literal values with the ROLE each plays (ground / ink / accent / hairline), not a mood
   - layout: grid definition, gutter, margin, container cap, the breakpoints actually declared
   - motion: easing + duration PAIRS, stagger values, the scroll model and its parameters
     (`lerp`, `scrub`, `wheelMultiplier`, `pin`), and the one signature mechanism
   - surface: blend modes, filters, masks, grain, radii, border widths — with values
   When the source is **only an image** (a screenshot, a Figma export, a photo of a poster), the
   instrument is `image-dna.cjs` and the rules change: measure palette/roles, margins, columns,
   section rhythm, the line ladder and contrast from the pixels, and treat motion, interaction, font
   family and every declared CSS value as unknown. Read `from-screenshots.md` before working from
   images — it lists what an image can and cannot establish, and how to close the loop by comparing
   a screenshot of the build against the reference at the same viewport width.
5. **Attribute every fact.** Mark it source (read from the artifact's own bytes), declared (a third
   party asserted it), reported (someone wrote about it), or unobserved (needs a live render: actual
   scroll feel, GPU output, video). Engine internals — three.js `EffectComposer`, PlayCanvas
   `pcFragColor*`, GSAP's own source — are LIBRARY code; report "the engine is present", never
   "the studio wrote this shader". A site-authored shader has names that match the effect.
6. **Distil into a transfer spec** — ordered, parameterised, executable: each mechanism with its
   values, its trigger, and what it costs. If a fact cannot be given a number or a call, it is not
   yet a spec; it is an impression.
   **Implement the SPEC, not the snippet.** A snippet is instance code — it works in the source's DOM,
   with the source's library versions, on the source's subject. The mechanism library
   (`mechanisms.json`, see `mechanisms.md`) holds the contracts underneath: the invariant that makes
   the effect read correctly, every parameter with its default and the effect of moving it, what must
   exist for it to run, what it conflicts with and how that is resolved, the init order
   (`initAfter`), when it is the WRONG answer for a subject (`avoidWhen`), and a portable
   implementation with no dependency on the source's stack. Compose from it rather than reassembling
   fragments:
   ```sh
   node "$DNA/compose.cjs" --want=<id,id> --stack=vanilla --intent="…"
   ```
   which writes a `REPORT.md` (per-mechanism contribution, dependency-ordered init, conflicts with
   their resolutions, injected guards, the verify list) plus `PORTABLE.md` and a scaffold whose tokens
   are the specs' parameter defaults. Read the report before writing code — `avoidWhen` exists so you
   REFUSE a mechanism that does not suit the task, and every combination the tool accepts has already
   had its conflicts resolved.
7. **Realise it, then check the delivery against the spec point by point.** Name the file and line
   where each committed mechanism actually lives in the build, and exercise the interaction rather
   than describing it.

## What a pass proves
That the source was opened and measured, that each transferred mechanism carries real values with
its attribution, and that the delivered artifact contains each committed mechanism at a locatable
place — on a different subject than the source.

## What a pass does NOT prove
That the result looks good; that it is appropriate to the subject (a cinematic WebGL treatment on a
council planning page is a transfer that should have been refused); that the source still renders as
measured (sites change); or that a screenshot equals a feel — scroll behaviour, cursor lag and GPU
effects can only be judged by using them.

## Failures that happen
- Copying the surface: palette and font lifted, mechanism absent — the pastiche tell.
- Adopting a gallery's tag as a measured property ("WebGL" on a card is a filing decision).
- Turning a negation into an instruction (the ask said no 3D; the build ships a scene).
- Attributing library internals to the studio, so a "signature shader" turns out to be three.js fog.
- Judging a JS-rendered site by its 600-byte HTML shell and calling it "minimal".
- Reporting a blocked venue (403/429) as an empty one.
- Spec-ing adjectives ("smooth", "premium", "modern") instead of numbers.
- Copying content across with the mechanism: somebody's photography, their copy, their 3D models.
- Claiming a scroll feel, hover timing or video treatment that was never exercised.

## Tells a reviewer can check
- Every mechanism in the spec has at least one literal value (`cubic-bezier(...)`, `1.5s`, `stagger`,
  `lerp: .125`, `clamp(...)`, a hex, a grid definition).
- Every fact carries a source tag; the unobserved list is non-empty and honest.
- The shortlist came from more than one venue, or the report says why it could not.
- Delete the source's name: is the delivered thing still distinguishable from a template? If the
  mechanism is really there, yes — it behaves, not just looks.

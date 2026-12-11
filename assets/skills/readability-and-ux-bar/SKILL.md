# SKILL: readability-and-ux-bar
description: Readability bar: measure, contrast, tap targets, states

"Readable" and "usable" are measurements on the rendered artifact, not impressions. Every line below
names the number, selector or state you read it from; "it looks clean" is not a result.

## Do
1. Type scale and hierarchy: list the rendered sizes actually in use (12 / 14 / 16 / 20 / 28 / 40 px).
   At most 5 distinct sizes, exactly one `h1`, and no skipped heading level (`h2` → `h4` is a defect).
   Read the computed size, never the class name, the design intent or the mockup.
2. Line measure: body copy 45–75 characters per line — `max-width: 65ch` on the prose column. A
   paragraph running the full 1440px viewport is ~150 characters and is a defect. Re-measure at
   1440px, 1024px and 390px, because a percentage width changes the measure.
3. Contrast, as a ratio: body text ≥ 4.5:1 on the background it ACTUALLY sits on; large text (≥ 24px,
   or ≥ 19px bold) ≥ 3:1; borders, icons and input outlines ≥ 3:1. Report the pair
   (`#111827` on `#f9fafb` = 16.1:1). A ratio computed against a colour the text never sits on — a
   card over a gradient — is not evidence.
4. Spacing rhythm: section, heading and list gaps come from one scale (4/8/12/16/24/32/48/64). Two
   gaps that differ by 3px is a defect, not a style choice.
5. Tap targets: interactive elements ≥ 44×44 CSS px on touch (24×24 floor for a mouse-only control),
   and ≥ 8px apart. Measure the hit box with its padding, not the glyph or the icon.
6. States that must be rendered and looked at: loading (skeleton or spinner, never a blank panel),
   empty (zero items — quote what it says), error (the message and the way out), long content (a
   200-character title, a 40-item list, 3-deep nesting), disabled, and focus-visible. Name the state
   you produced and the shot or DOM read that shows it.
7. Motion restraint: 120–300ms for a state change; at most one ambient loop; prefers-reduced-motion
   removes or shortens every non-essential transition. An entrance animation in front of the content
   is a defect.
8. Real copy: no lorem ipsum, no "Item 1 / Item 2", no initials standing in for a logo. Real labels,
   real numbers, real dates — and if the subject is unknown, say the copy is a placeholder.
9. Falsifying checks, each one run: JavaScript disabled — name what is missing; 200% zoom — no clipped
   or overlapping text; 390px width — `document.documentElement.scrollWidth <= innerWidth + 1`;
   Tab through — every control shows a focus ring.

## What a pass proves
One measurement, on one rendered artifact, at one width: the size, the measure, the ratio, the gap,
the hit box, or the state you produced and looked at. Numbers travel; adjectives do not.

## What a pass does NOT prove
A screenshot at one width under fixed content. It cannot show an empty, error or long-content state
you never produced; it cannot show loading, hover, focus or a transition; it cannot show what a
keyboard or screen-reader user receives. A stylesheet containing `max-width: 65ch` proves the rule
exists, not that it applies to the element holding the prose.

## Failures that happen
- Contrast measured against the page background while the text sits on a card or an image: the real
  ratio is lower and unmeasured.
- Measure judged from a mockup or a CSS variable instead of the rendered line box — a `ch` cap on an
  element the text never fills changes nothing.
- "Responsive" asserted from a desktop screenshot: 390px is the failure case, not the same page
  smaller.
- Loading, empty and error shipped as unhandled blanks, because only the success state was rendered.
- Readability claimed from the stylesheet while the shipped page still carries placeholder copy.

# Reverse-engineering a design from screenshots

When the only evidence is one or more images — no URL, no source, a Figma export, a competitor's
screenshot, a photo of a poster — the instrument changes but the discipline does not: measure what the
pixels can prove, hypothesise the rest, and label which is which.

A screenshot is a **single state at a single viewport**. Treat it as one observation, not as "the
design".

## What an image can and cannot establish

| Measurable from pixels (deterministic) | Only inferable (a hypothesis) | Zero information |
|---|---|---|
| Palette and its roles: ground, ink, accents, by area share | Font family (unless identified separately) | Motion: easing, duration, stagger, scroll model |
| Margins, container share of width, column count, gutters | Absolute type size (cap-height ≠ font-size) | Interaction: hover, focus, drag, transitions |
| Section rhythm: band heights, gaps, which bands are multi-column | The design's intent and hierarchy (a vision read) | Breakpoints and responsive behaviour |
| Text-line ladder: relative line heights, leading, line widths | Spacing scale (derived, not declared) | Sound, video, GPU effects |
| Contrast of measured text against its real background | Whether a face is variable / has a wider family | Anything off-screen or in a state not captured |
| Ink density, whitespace ratio, hairline rules | Which colours belong to photography vs UI | Loading, error, empty and long-content states |
| Which lines are multi-block (nav left+right, two-column body) | — | — |

State the viewport width with every measurement. **Compare only against screenshots of the same width
and device pixel ratio**: at a different width the columns, ladder and density all legitimately change.

## The protocol

1. **Collect deliberately.** Prefer several states at ONE width — default, menu open, a hover or focus
   state if the design shows one, plus a mobile width if you have it. Write down the width, the DPR,
   and the list of states you do NOT have. That list is part of the result, not an excuse.
2. **Measure.**
   ```sh
   node "$DNA/image-dna.cjs" reference.png [reference-2.png …]
   ```
   (`$DNA` is the tools folder the served handover names — see `instruments.md`. Run it from the project
   you are editing: measurements land in `<project>/.clasp/design-dna/shots/`.)
   This writes `<name>.dna.json` (every number, with the evidence) and `<name>.overlay.png` — the same
   picture with margins in cyan, gutters in green, section edges in magenta and every detected text
   line boxed in yellow.
3. **Check the overlay against the picture before you use the numbers.** If a box is not around a text
   line, or a magenta line is not at a section edge, the measurement is wrong on this image — say so
   and fall back to the vision read for that dimension. A measurement you did not verify is a guess
   with decimal places.
4. **Test a sizing hypothesis.** Record the original size, visible crop and likely device scale first. A margin observed at one width might be fixed, proportional, capped, or the remainder of a centered container. Compare a second width if available. Test representative text and content changes in the build. Check line wraps with the real face and weight, including fallback. A single screenshot cannot reveal responsive units.
5. **Identify type separately, and say how.** Measure the x-height/cap ratio, the width of a known
   string, and the terminals from the image; match candidates against a specimen source (Fonts In Use,
   the foundry's own specimen); then state confidence — *"consistent with X, not confirmed"*. A font is
   never "read" from a picture.
6. **Build, then close the loop.**
   ```sh
   node "$DNA/image-dna.cjs" build.png --compare=reference.png
   ```
   Fix OFF dimensions in this order, because each depends on the previous: **viewport width → margins
   and columns → type ladder → leading → density → palette → accents.** Re-run until MATCH. An OFF
   dimension is the tool's judgment, not the final word: state whether you agree and why.
7. **Report the gap list.** Motion, states, breakpoints, exact fonts, and anything the images did not
   show. Then, if the design must be reproduced faithfully, get a live source or more states — a
   screenshot loop converges on a *static* likeness only.

## Honest limits of the measurement

- **A measured gutter is an ink gap, not the CSS gutter.** It includes whatever trailing space a column
  leaves unfilled, so `measured ≥ design`. Same for margins when a glyph has side bearing.
- **Cap height is not font size**, and a line box is not a line-height: leading measured between line
  tops is right only when the text is the same size.
- **Anti-aliasing widens the palette.** A real screenshot yields hundreds of near-colours; the
  quantised top-24 answer names the roles but not every value.
- **Photography dominates the palette.** A full-bleed hero contributes most of the area, so read the
  palette together with the overlay: the ground colour may be a photograph's average, not the page's.
  Mask the image region (or read the UI region alone) before calling it the palette.
- **DPR changes pixels, not ratios.** At 2× every px doubles; compare ratios, or resample to the same
  width first.
- **One screenshot is one state.** A design read from a single frame will be right about that frame and
  silent about the rest.

## Failures that happen

- Claiming motion, cursor behaviour or scroll feel from a still image.
- Naming a font from its look and shipping it as fact.
- Comparing a 1440 build against a 1920 reference and "fixing" spacing that was never wrong.
- Treating a hero photograph's colours as the UI palette.
- Presenting derived CSS values (`7.5vw`, `24px`) as if the source had declared them.
- Building to the screenshot and stopping: the result matches one frame and breaks the moment anything
  moves, resizes, or has content longer than the picture.
- Ignoring the states you were not given, and therefore not asking for them.

## Tells a reviewer can check

- Every number in the spec carries either "measured at 1600px" or "estimated", never both blurred.
- The overlay PNG exists and its boxes agree with the picture.
- The comparison was run at a matched viewport width, and the OFF/MATCH verdict is quoted with the
  dimensions that disagreed.
- The gap list names motion, states and font confidence explicitly.

# Evidence and limits

## The evidence ladder — tag every fact you serve

| Tag | Means | Example |
|---|---|---|
| `[SOURCE]` | measured from the source's own bytes | the palette read out of a shipped stylesheet |
| `[DECLARED]` | the source itself says so | a spec, a README, a vendored token file |
| `[REPORTED]` | a third party says so | a gallery blurb, a screenshot site, a blog |
| `[UNOBSERVED]` | not checked | motion you never saw run |

A screenshot from a third-party site is `[REPORTED]` — an observation *of* the app by someone else,
never the app's own source. Do not upgrade a tag because two aggregators agree.

## The instrument ladder — do not claim a level you did not reach

1. **Read the shipped bytes** — markup, CSS, tokens. Proves declared values.
2. **Render it live** — computed styles, scroll, frames, asset inventory. Proves what the browser
   actually applies.
3. **Exercise it** — click, type, hover, observe the state change. Proves behaviour.

Level 1 cannot prove motion. Level 2 cannot prove an interaction you never triggered. Say which level
a finding came from, or say nothing about it.

## The traps

**Preview is not observation.** A card's thumbnail, its tag, its award and its blurb are filing
decisions by a curator. They are not measurements of a design.

**A gallery's CSS is not the design's CSS.** 176 KB of inline style on awwwards is *awwwards'* palette
and type scale. Read the candidate's CSS, one hop away.

**A 200 is not reachable.** 4 KB shell and 1.8 MB listing share the status code.

**A zero is not absence.** `thefwa` returns 200 with **zero anchors**; `land-book` 403; `refero` a 4 KB
shell. These are instrument limits. Recording "no candidates exist" from them is the one unrecoverable
error — record the class and the reason instead.

**Silence is not a finding.** If a venue could not be read, say so and name what blocked it. Finishing
`blocked=true` with the reason is an allowed, honest answer.

**Snippets are not on design venues.** Measured `pre` blocks across 41 venues: zero. MDN (1026
`<code>` on a plain fetch) and CSS-Tricks are where implementation truth lives; a design gallery will
never give you a working shader.

**Do not invent the unobserved.** Motion, hover/focus states, the exact typeface and breakpoints are
frequently invisible to every instrument you have. Mark them `[UNOBSERVED]` and move on.

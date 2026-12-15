# SKILL: find-and-read-references
description: Find the best design references and read them as evidence

A design or "make it feel like" ask has two failure modes, and both look like success: **finding
galleries instead of designs**, and **reading previews instead of sources**. This skill is the route
between the ask and a reference you actually measured.

**Use when** the ask is visual or experiential — redesign, look and feel, make it impressive, find
inspiration, match this style, build a portfolio/landing/homepage, or lift a technique (motion,
cursor, scroll, shader). **Not for** asks where "design" means a schema, an API or an architecture.

## The one rule

> A gallery is a **lead**. Only a candidate's own page is **evidence**.

A run whose only external reads are index pages has not done reference research, however many preview
cards it saw. This is enforced: finishing on listings alone is refused, with the candidates named.

## The four venue shapes — identify before you read

| Shape | How to recognise | What to do |
|---|---|---|
| **Link-led** (one hop) | many anchors, many **external** hosts | the outbound links are the candidates; open 2–4 of them |
| **Two-hop** | many anchors, **zero external** — it links to its own entry pages | the candidate link is one level deeper: open an entry page *first* |
| **Image-led** | many `<img>`, few usable links | there is nothing to crawl — inspect the visible image and describe only what it supports |
| **Nothing readable** | 200 but ~0 anchors, or 403/429 | record the limit and try another permitted source |

Shapes 1 and 2 are measured mechanically: `classifyResearchSource` reports `candidates` (off-site) and
`detailLinks` (its own entry pages), and `browse_page` hands you the notice for whichever applies.

## The route

1. **Frame before you search.** Turn the ask into selection constraints *first* — what the subject is,
   who it is for, what it must not look like. A search without constraints returns the most popular
   thing, not the right thing.
2. **Pick venues by artefact kind, not by habit.** Different asks need different venue *types*.
   Two galleries are not two types. See `references/venue-shapes.md`.
3. **Follow live leads.** Where allowed, call web_search with visualReferences=true. Follow
   the source labels to candidate sites. Inspect their own rendered pages with browse_page.
   Prefer useful differences in approach when results repeat. Keep the actual source URL.
4. **Read the experience.** Find what draws attention and why. Measure relevant proportions,
   alignments, type relationships and media cropping against the viewport. Compare widths,
   entry and settled states, scrolling or input where they matter. Check computed styles,
   code and current playback when available. Distinguish the effect from its likely cause.
5. **Transfer the mechanism.** Explain how a relationship shapes perception or use and how
   it could work with this content. For a fidelity task check against the reference. For
   inspiration, let the subject determine how far the result should depart. Shared patterns
   across examples may reflect the sample. They confer no obligation to use or avoid them.
6. **Test in context.** Compare the intended result with the actual render at the relevant
   scale and state. Isolate uncertain behavior by changing one input or disabling a layer.
   If a measurement contradicts the plan, revise the plan and repeat the comparison.

## Grade every fact

`[SOURCE]` measured from the source's own bytes · `[DECLARED]` the source says so ·
`[REPORTED]` a third party says so · `[UNOBSERVED]` not checked. A screenshot proves palette, layout
geometry, section rhythm, line ladder and contrast. It **cannot** prove motion, hover/focus states,
the exact typeface, or breakpoints — say those are unobserved rather than inventing them.

## What you can and cannot get

- **Candidates** — from link-led venues, plentifully.
- **CSS** — readable, but read the **candidate's** CSS, never the gallery's. 176 KB of inline style on
  awwwards is *awwwards'* palette; it says nothing about the designs it lists.
- **Snippets** — not from design venues. `pre` blocks: zero across all 41 measured. Use **MDN** for
  mechanism truth and **CSS-Tricks** for how-to; both read on a plain fetch.
- **Motion** — only from a rendered page or a clip. Never from markup.

## Read only what you need

- `references/venue-shapes.md` — the venue families per artefact kind, with measured reachability
- `references/evidence-and-limits.md` — the evidence ladder, the instrument ladder, and the traps

Machine-readable catalog and the capability probe:
`<clasp>/scripts/design-dna/venues.json` and `venue-capability.cjs` (writes
`research/design-dna/venue-capability.json`). Re-measure before trusting a snapshot.

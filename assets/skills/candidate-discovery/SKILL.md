# SKILL: candidate-discovery
description: Find the right candidates for any ask, in any domain

The best source is selected by the ask's constraints, never by habit. Any venue becomes a trap the
moment it is the only venue: a shortlist drawn from one gallery is a sample of that gallery, and an
answer drawn from one search engine is a sample of that engine. The work is to choose where to look,
look in more than one place, and be honest about where you did not get in.

## Do
1. **Classify the ask before searching.** Two independent axes:
   - **artifact kind** — what the answer IS: a website, a 3D model, a typeface, a texture, a dataset,
     a paper, a component, a technique with source. This decides the venue family.
   - **subject/register** — what it is ABOUT: finance, furniture, editorial, brutalist, playful.
     This decides the tags and the scoring.
   The artifact kind leads. A design-press article ABOUT furniture is not a source of 3D models.
2. **Extract polarity.** "No WebGL", "without video", "lightweight", "text-only" are exclusions.
   Carry them as negative constraints and score against them; a naive keyword match turns them into
   the opposite instruction.
3. **Choose venues across venue TYPES, not just across names:** award gallery, curated gallery,
   directory, technique/how-to venue, primary source (the maker's own case study, the spec, the
   repo), library/catalog, press. Aim for at least two types; cap any single venue's share of the
   shortlist and DISCLOSE the mix.
4. **Use each venue's native axis**: its tag path, its category path, its search endpoint, and plain
   keyword queries for asks its vocabulary does not cover. Harvest, normalise, dedupe.
5. **Resolve leads to primary sources.** Follow the listing to the actual artifact (the site's own
   URL, the repo, the paper) before spending judgment on it.
6. **Keep a ledger:** listed vs opened vs used; per venue what was searched and what came back. When
   a venue blocks you (403/429, JS-only listing, paywall), record BLOCKED with the reason — a zero
   from a blocked venue is not evidence of absence.
7. **Rank on stated reasons, then hand over.** Every ranked item carries why it matched, what
   conflicts with the ask, and what is still unverified. Judgment of quality stays with the reader
   (human or model) who opens it — the ranking narrows the field, it does not certify anything.

## What a pass proves
That the search was aimed by the ask's own constraints, that more than one venue type was
consulted, that candidates were resolved to their primary sources, and that the mix, the ranking
reasons and the blocked venues are all disclosed.

## What a pass does NOT prove
That the candidates are good, or that the ranking is right. A listing is not evidence: a gallery's
tag records that the gallery filed it there — not that the site does it well, or at all. Popularity,
award status and recency are weak signals about quality. Nothing here replaces opening the artifact.

## Failures that happen
- One venue, ranked by score: every ask quietly returns the same pool.
- A domain-locked default ("always start with <favourite site>") that makes unrelated asks converge.
- A tag treated as a measured property; "GSAP" on a card is not evidence of motion design.
- A blocked venue reported as empty.
- Substring matching that fires on the wrong word ("restrained" satisfying "AI").
- Exclusions ignored, so the shortlist is full of exactly what the ask ruled out.
- Candidates listed but never opened, then cited as if read.
- A shortlist padded to a round number when only two candidates cleared the bar.

## Tells a reviewer can check
- The venue list differs when the ask's artifact kind differs.
- The output names what each venue returned, and which venues were blocked and why.
- The shortlist cites a mix (or states that it is single-venue and why).
- Every ranked item has a reason tied to a stated constraint, and a conflict column that is sometimes
  non-empty.
- The ask's negations appear as exclusions in the output.

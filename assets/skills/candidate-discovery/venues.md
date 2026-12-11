# Venue selection by artifact kind

The venue list must change when the artifact kind changes. If every ask returns the same sites, the
search is domain-locked and the ask is not being answered. Full catalog with reachability notes:
`venues.json` in the design-DNA tools folder the served handover names (beside the app's
`assets/skills` if you don't have that line); run `find.cjs` from the project you are editing and its
shortlist lands in `<project>/.clasp/design-dna/candidates/`.

## Artifact kind → venue families

| Artifact kind | Venue families | Verified examples (2026-10) |
|---|---|---|
| **Website / web experience** | award gallery · curated gallery · directory · technique venue · primary case study | awwwards (static, tag paths work), minimal.gallery, httpster, brutalistwebsites, onepagelove, darkmodedesign, footer.design; siteinspire **429s** a plain fetch; land-book and godly.website are JS/403 — hand-open |
| **Technique / mechanism** | technique venue · library docs & demos · primary case study | Codrops (**403** to a plain fetch), three.js examples + forum showcase, GSAP showcase/docs, webgpu.com showcase (publishes breakdowns), studio case studies (Locomotive, Lusion, Active Theory, Resn) |
| **3D models** | CC0 library · marketplace with licence filter · generation | Poly Haven, ambientCG, Kenney (all CC0); Quaternius (QAL — free commercial, no redistribution); Sketchfab with downloadable+CC0 filters (JS); generation endpoints for bespoke shapes |
| **Textures / HDRI** | CC0 library | Poly Haven, ambientCG — both confirmed CC0, no attribution required |
| **Typefaces** | open foundry · catalog · reference DB | Google Fonts (OFL/Apache), Velvetyne, Collletttivo, Badass Libre Fonts; Fontshare (ITF licence — free commercial, **not** OFL); Future Fonts (paid); Fonts In Use / Typewolf to CLOSE an identification question |
| **Audio** | library with per-item licence | Freesound (licence varies per sound — filter mandatory), Pixabay |
| **Photo / video** | stock library | Unsplash, Pexels, Pixabay — check releases for commercial work |
| **Icons** | open icon set | Iconify, Lucide, Phosphor (pick ONE set) |
| **Data** | portal · repository · API | Our World in Data, Kaggle, data.gov |
| **Academic** | preprint server · index · publisher | arXiv, Semantic Scholar — preprints are not peer review |
| **Product / physical** | design press · maker docs · patents | Dezeen, Design Milk, Core77 |
| **Brand identity** | brand-standards directory · type reference · design press | **brandguidelines.net** (200, static — a directory pointing at brands' *own* standards documents; the linked document is what you measure, never the directory); Fonts In Use; Dezeen/Design Milk for brand coverage |
| **App UI (mobile / desktop)** | pattern library · screenshot gallery | **Mobbin** (200 but the pattern library is account-gated), **Refero** (200 = 4 KB shell, zero anchors), **Inspora** (200 shell), 60fps (static). All aggregators: their screenshots are third-party observations of shipped apps |
| **Motion / interaction** | motion gallery · award gallery (motion tags) | **60fps.design** (200, 1.8 MB, ~864 anchors — the only new venue that reads without a browser); awwwards / thefwa / cssdesignawards / godly motion tags |

## What each venue can actually GIVE (measured, 2026-10)

Reachability only says whether a venue opens. It does not say what it yields. Measured across all 41
catalog venues with `scripts/design-dna/venue-capability.cjs` (writes
`research/design-dna/venue-capability.json`), they fall into four shapes, and **each shape needs a
different extraction**:

| Shape | How to recognise it | What to extract | Measured examples |
|---|---|---|---|
| **Link-led** (one hop) | many anchors, many *external* hosts | the outbound links ARE the candidates — take them, then open one | brutalism 1557 ext hosts · awwwards 33 · minimal-gallery 24 · httpster 24 · brandguidelines 22 · darkmode 16 · footer.design 15 · gsap 14 · onepagelove 9 |
| **Two-hop** | many anchors, **0 external hosts** — it links to its OWN detail pages | open a detail page first; the candidate link lives there | godly (44 anchors, 0 ext) · inspora (27, 0) · recent.design |
| **Image-led** | many `<img>`, few usable links | screenshots → `image-dna.cjs`; do NOT try to scrape links | mobbin 295 img · 60fps 110 · fontsinuse 178 · reelfolio 72 · typewolf 42 · godly 49 |
| **Nothing on a plain fetch** | 200 but ~0 anchors, or 403/429 | hand-open or drive a browser; a zero is never "no candidates exist" | thefwa (200, **0 anchors**) · refero (4 KB) · google-fonts · fontshare · future-fonts · threejs-showcase · land-book 403 · codrops 403 · pixabay 403 · siteinspire 429 · unsplash 401 |

### The caution that matters most

**A gallery's own CSS is not the design's CSS.** 176 KB of inline style on awwwards, 211 KB on
brandguidelines, 150 KB on 60fps — that is the *gallery's* palette and type scale, and it says nothing
about the designs it lists. Read a venue's CSS only when the venue **is** the artefact (a foundry
specimen, a product page you are studying). For a candidate, the CSS to read is the candidate's, one
hop away.

### Where snippets come from

Measured: **not one of the 41 design venues returns a `<pre>` block** — `pre=0` on all of them. CSS is
plentiful; copyable code is not. The venues that should carry technique do not deliver it on a plain
fetch: Codrops 403, three.js examples js-shell, GSAP docs js-shell, CodePen 403, Shadertoy 403,
Uiverse 403.

**And the fix is in the catalog, not in a hope:** `pre` is the wrong signal — modern references use
`<code>`. Measured on a plain fetch:

| Venue | Result |
|---|---|
| **MDN Web Docs** | 200 · 320 KB · **1026 `<code>`** · 1495 links — the one reference yielding readable code without a browser |
| **CSS-Tricks** | 200 · 151 KB · 23 `<code>` blocks |
| web.dev/learn/css | 200 but `code=0` — needs a browser |
| three.js docs | 200, 1822 links, `code=0` |

Both are now in the catalog as `technique` venues: **MDN for mechanism truth** (what a property does,
what is supported) and **CSS-Tricks for how-to**. Neither is a design reference — they answer *how*,
never *what this design does*.

So when an ask needs implementation (a shader, a scroll recipe, a cursor), the honest route is MDN for
the primitive plus a candidate's own shipped CSS for the actual behaviour — and if neither yields it,
say so rather than inventing a snippet.

## Reachability classes (record one of these, never invent a zero)

- **OK** — fetched, candidates extracted.
- **JS-only** — the listing renders client-side; a plain fetch sees nothing. Use the site's API, a
  browser session, or hand-open. Never report as "no candidates exist".
- **BLOCKED** — HTTP 403/429 to a plain fetch. Pace it, use a browser, or hand-open. Same rule.
- **Sparse** — reachable but yields few candidates (small catalog, weak markup).

### Measured 2026-10 (re-measure before trusting; record what you see)

| Venue | Status | Reading |
|---|---|---|
| 60fps.design | 200 | 1.8 MB, ~864 anchors — genuinely fetchable |
| brandguidelines.net | 200 | 734 KB, 123 anchors, **all outbound and 0 internal entry pages** → hand-open; the generic extractor returns 0 here |
| reelfolio.io | 200 | 589 KB, ~248 anchors, several to real studio domains; also its own landing page |
| mobbin.com | 200 | 1 MB Next.js marketing shell — the pattern library needs an account |
| refero.design | 200 | 4 KB shell, **zero anchors** — fully client-rendered |
| inspora.design | 200 | 72 KB shell — candidates client-rendered |
| land-book.com | 403 | Cloudflare challenge — hand-open |

A 200 is not "reachable" on its own: a 4 KB shell and a 1.8 MB listing are the same status code and
opposite usefulness. Record the size and the anchor count, not just the code. And a directory whose
entries are all outbound documents (brandguidelines.net) needs a hand-open — the extractor's zero is
its own limit, not an empty field.

## Diversity rules

1. Prefer at least two venue TYPES per shortlist; a second gallery is not a second type.
2. Cap any single venue's share of the shortlist (≈60 %) and print the mix.
3. Report the mix, the distinct hosts, and the blocked venues with reasons.
4. Treat tags, awards and recency as ranking signals only — they never certify quality.

## Discovery-surface classes — and what they can close

| Surface | Can do | Cannot do |
|---|---|---|
| Gallery listing / card | give you a lead and a URL | prove anything about the design; a card tag is a filing decision |
| Gallery tag page | inherit a tag onto candidates found there (the URL is the signal) | measure the site |
| Search result / summary | point at a source | be the source |
| Directory page (e.g. Fonts In Use) | identify a fact (which typeface) with specimen evidence | certify suitability |
| Aggregator | widen the net | close a need — ever |

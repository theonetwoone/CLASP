# Venue shapes and what each yields

Reachability (200 vs 403) says whether a venue opens. It does **not** say what it gives. Measured
across 41 venues (2026-10) with `venue-capability.cjs`.

## Artifact kind → venue families

| Artifact kind | Venue families | Verified examples |
|---|---|---|
| **Website / web experience** | award gallery · curated gallery · directory · technique venue | awwwards, minimal.gallery, httpster, brutalistwebsites, onepagelove, darkmodedesign, footer.design |
| **Technique / mechanism** | reference · technique venue · library docs | **MDN**, **CSS-Tricks**, three.js examples, GSAP showcase, studio case studies |
| **Brand identity** | brand-standards directory · type reference · design press | **brandguidelines.net** (points at brands' own standards docs), Fonts In Use, Dezeen |
| **App UI** | pattern library · screenshot gallery | **Mobbin** (account-gated), **Refero** (js-shell), **Inspora** (js-shell), 60fps |
| **Motion / interaction** | motion gallery · award gallery | **60fps.design** (the one that reads without a browser), awwwards/thefwa/CSSDA motion tags |
| **3D models** | CC0 library · marketplace with licence filter | Poly Haven, ambientCG, Kenney (CC0); Quaternius (QAL — not CC0) |
| **Textures / HDRI** | CC0 library | Poly Haven, ambientCG |
| **Typefaces** | open foundry · catalog · reference DB | Google Fonts (OFL), Velvetyne, Collletttivo; Fontshare (ITF, not OFL); Fonts In Use to *close* an identification |
| **Audio / photo / video** | library with per-item licence | Freesound (varies per sound), Pixabay, Unsplash, Pexels |
| **Data / academic** | portal · repository · preprint | Our World in Data, Kaggle, data.gov, arXiv |

## What the page actually contains (measured 2026-10)

| Venue | Bytes | Anchors | External hosts | Products |
|---|---|---|---|---|
| brutalism websites | 422 KB | 2526 | **1557** | candidates, visual |
| awwwards | 590 KB | 597 | 33 | candidates, css, visual |
| minimal.gallery | 92 KB | 268 | 24 | candidates, visual |
| httpster | 20 KB | 101 | 24 | candidates, visual |
| brandguidelines.net | 734 KB | 123 | 22 | candidates, css, visual |
| darkmodedesign | 24 KB | 23 | 16 | candidates, visual, structured-data |
| footer.design | 38 KB | 61 | 15 | candidates, visual, structured-data |
| gsap demos | 52 KB | 103 | 14 | candidates |
| onepagelove | 71 KB | 229 | 9 | candidates |
| **godly** | 293 KB | 44 | **0** | two-hop |
| **inspora** | 72 KB | 27 | **0** | two-hop |
| mobbin | 1031 KB | 39 | 3 | visual, structured-data |
| 60fps | 1796 KB | 864 | 3 | visual, structured-data |
| fontsinuse | 207 KB | 370 | 1 | visual |
| **thefwa** | 57 KB | **0** | 0 | nothing readable |
| refero | 4 KB | 0 | 0 | nothing readable |
| land-book | 403 | — | — | blocked (Cloudflare) |
| codrops | 403 | — | — | blocked |
| pixabay | 403 | — | — | blocked |
| siteinspire | 429 | — | — | rate-limited |
| unsplash | 401 | — | — | needs a key |

## Reachability classes — record one, never invent a zero

- **OK** — fetched, candidates extracted.
- **JS-only** — renders client-side; a plain fetch sees nothing.
- **BLOCKED** — 403/429 to a plain fetch.
- **Sparse** — reachable but yields few candidates.

A **200 is not "reachable"**: a 4 KB shell and a 1.8 MB listing share the status code and have
opposite usefulness. Record the size and the anchor count, not just the code.

## Diversity rules

1. At least two venue **types** per shortlist; a second gallery is not a second type.
2. Cap any single venue's share at ≈60 % and print the mix.
3. Report the mix, the distinct hosts, and the blocked venues *with reasons*.
4. Tags, awards and recency are ranking signals — they never certify quality.

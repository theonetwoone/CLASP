# Where the instruments and the catalog live

## Tools — they ship with CLASP and operate on the project you are editing

The served `## DESIGN LANGUAGE` handover names the absolute path for this install ("Tools ship with
CLASP at …"). If you don't have that line, they sit beside the app's `assets/skills` in a `design-dna/`
folder. Throughout this file `$DNA` stands for that folder — **quote it**, the path usually contains
spaces.

Run them with `node` **from the project you are editing**. Results default to
`<project>/.clasp/design-dna/` (override with `--out=`) — never into the app's own tree. That default
matters: the tools used to write to their own repo root, so running them on another project either
failed or scattered output into the app's source.

**One command does the whole research pass** — ask in, evidence brief out:

```sh
node "$DNA/pipeline.cjs" --ask="warm editorial e-commerce for a ceramics studio, print-like typography, no webgl, calm"
```

It (1) turns the ask into constraints with polarity, (2) picks venues across venue *types* for the
inferred artefact kind, (3) harvests, scores, resolves and diversity-checks the candidates, (4) reads
each surviving candidate's own bytes, and (5) writes ONE brief to
`.clasp/design-dna/briefs/<ask>.md` holding the constraints, the venue table with blocked-venue
reasons, the shortlist, and per candidate the measured stack, typefaces, declared tokens (framework
plumbing filtered out), scale, easings, keyframes, motion parameters and asset inventory — plus a
**"Not distilled"** list naming every candidate that could not be read and why. A failed read is a gap
in the brief, never a fact about the site.

Then the pieces, when you need them individually:

```sh
# Find candidates for ANY ask. Infers the artefact kind, picks venues across venue types,
# applies the ask's exclusions, resolves leads to real URLs, and discloses the venue mix.
node "$DNA/find.cjs" --ask="…" --limit=12
node "$DNA/find.cjs" --ask="low-poly modular 3d models of furniture, glb" --kind=asset-3d
node "$DNA/find.cjs" --ask="…" --venues=awwwards,webgpu-showcase --no-resolve

# Level 1 measurement: read shipped bytes into a compact digest. `--from` closes the loop on a
# finder shortlist (provenance carried in); `--urls` takes explicit targets. Paths are relative to
# the project. A gallery page is never read as a source.
node "$DNA/read.cjs" --from=.clasp/design-dna/candidates/<ask>.json
node "$DNA/read.cjs" --urls=https://a.example/,https://b.example/

# Gallery metadata (LEADS ONLY — never evidence of a design)
node "$DNA/mine-awwwards.cjs"

# Compile transferable primitives out of teardowns (reads .clasp/design-dna/sites when present,
# otherwise --from=<dir>)
node "$DNA/build-snippets.cjs"

# Prove the built-in research skills still load through CLASP's own skill loader
node "$DNA/verify-skills.cjs"

# Prove CLASP will RUN all of this: classifies every documented command with the app's own shell
# classifier, checks the derived timeout, and confirms the skills index reaches the compiled context
node "$DNA/verify-integration.cjs"
```

**Shell budget.** `node …` commands get a derived timeout of ~120 s (longer for some shapes; check with
`verify-integration.cjs`). The pipeline with default settings finishes well inside it, but raising
`--limit`/`--pages` raises the network time — if you go large, run it in the background rather than
letting the shell kill it mid-read. Every documented command classifies as `safe` (no approval), and
the tools write only inside `<project>/.clasp/design-dna/`.

**Where the run still decides for itself.** The tools narrow the field; they do not certify anything.
The ranking is venue-tag based, so for venues without tags (asset libraries, foundries) it is
venue-level only, and quality judgment stays with whoever opens the candidate. A shortlist is a sample
unless the venue mix says otherwise — read the diversity line before trusting the order.

# Level 1b — screenshots (no URL, no source)

When the evidence is an IMAGE rather than a page, the instrument is `image-dna.cjs`. It measures what
pixels can prove and writes an annotated overlay so the read can be checked against the picture. The
protocol, the limits and the comparison loop are in `from-screenshots.md`.

```sh
node "$DNA/image-dna.cjs" shot.png [more.png …]                  # measurements + overlay PNG
node "$DNA/image-dna.cjs" build.png --compare=reference.png      # does the build match?
node "$DNA/make-test-fixture.cjs"                                # regression fixture with known truth
```

It reads PNG natively (Node zlib, no dependencies); run it under Electron to decode JPEG/WebP via
`nativeImage`. Measured: palette with roles, margins/container/columns/gutters, section rhythm,
text-line ladder and leading, contrast against the real background, ink density, hairline rules, and
which lines are multi-block. Not measurable: motion, interaction states, exact font families, declared
CSS values, breakpoints, anything off-screen — name those as gaps instead of inventing them.

# Level 2 — live render (computed styles, scroll pass, frames, asset inventory)

`extract.cjs` + `probe.js`, driven by the Electron the app already ships. **It needs a real desktop
session** — in a locked-down sandbox Chromium cannot start, so do not invoke it there and never as a
side effect of a read. The manifest defaults to the shipped site list; pass `--manifest=<your.json>` to
measure a set of your own:

```sh
node_modules/.bin/electron "$DNA/extract.cjs" --out=.clasp/design-dna/raw --only=slug
```

## Catalogs

| File | What it holds |
|---|---|
| `$DNA/venues.json` | Venues by SUBJECT KIND (website, technique, asset-3d, texture, typeface, audio, video, photo, icon, data, academic, product) with reachability notes — 429/403 and JS-only listings are recorded so a zero is never mistaken for absence |
| `$DNA/sites.json` | The shipped manifest of the corpus sites (for the level-2 renderer) |
| `research/design-dna/METHOD.md` | The full protocol: seven stages, evidence ladder, domain adaptation, instrument ladder, anti-lock checklist, and the scars from a real run |
| `research/design-dna/TEMPLATE.md` | The teardown contract every per-site report follows |
| `research/design-dna/SNIPPETS.md` | The cross-site primitive library, compiled from the teardowns |
| `assets/skills/asset-sourcing/sources.md` | Licence-verified asset sources (Poly Haven CC0, ambientCG CC0, Quaternius QAL — not CC0, Fontshare ITF, …) and the code-native alternatives |

## Digest fields that are SIGNALS, not facts

`read.cjs` is a level-1 reader, and three of its sections match library code as readily as site code:

- `webgl.shaderChunks`, `webgl.uniforms`, `webgl.noiseFns` — three.js/PlayCanvas/GSAP ship GLSL and
  uniforms of their own (`#ifdef USE_FOG`, `pcFragColor*`, `tEquirect`), and the noise heuristic fires
  on any `curl`/`simplex` token. Treat these as "an engine is present", never as the studio's shader.
- `motion.keyframes` from a JS bundle may be a UI library's (`[data-rk]`, `--toastify-*`).
- `colours` counts literals across HTML+CSS+JS, so a framework's palette appears alongside the site's.

Confirm any of them against the site's own authored CSS/JS before putting it in a transfer spec — and
where a fact could not be confirmed, say so instead of promoting it.

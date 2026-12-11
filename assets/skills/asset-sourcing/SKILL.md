# SKILL: asset-sourcing
description: Get the fonts, models and media a build needs, lawfully

Every look needs assets, and the two default failures are a stock look and a licence problem. Work
down this order and stop at the first option that serves the design: **procedural (code) → free with
a clear licence → cheap generated → paid**. Prefer the option you can regenerate, theme and cite —
an asset with no provenance is a liability, and a bespoke design built on recognisable stock is not
bespoke.

## Do
1. **Ask what the asset is FOR before sourcing it.** Noise, grain, gradient fields, patterns, ripples,
   displacement, duotone, halftone, particles, waves, grids: these are usually CODE (a shader, an SVG
   filter, a CSS gradient, a canvas loop). Procedural assets stay tiny, re-theme when the palette
   changes, and carry no licence. Reach for a file only when the thing must be photographed, scanned
   or modelled.
2. **Name the licence class before you download**, and write it down beside the asset: CC0 / OFL /
   Apache / CC-BY / CC-BY-NC / proprietary-free / generated-under-provider-terms. "Free" is not a
   licence. The licence text is the authority; NC (non-commercial) and ND (no-derivatives) clauses
   are violated by accident most often.
3. **Fonts.** Prefer OFL/CC0 (Google Fonts, Velvetyne, Collletttivo, Badass Libre Fonts); then
   free-commercial-not-OFL (Fontshare/ITF — free for commercial use, but not OFL, so redistribution
   rules differ); then paid (Future Fonts, foundries) when the face is the identity. Self-host and
   subset the files, keep the licence beside them, never hotlink a foundry's trial files, and confirm
   whether the licence covers webfont serving, app embedding and redistribution.
4. **3D.** CC0 libraries first: Poly Haven (models, HDRIs, textures — all CC0, verified: commercial
   use, no attribution required), ambientCG (textures/HDRIs/models — CC0, verified). Quaternius is
   **not** CC0: its QAL v1.0 grants free personal/educational/commercial use with no credit required
   but forbids reselling or redistributing the assets as assets. Kenney ships CC0 kits. Sketchfab is
   usable only with the downloadable + CC0/CC-BY filters on. When the shape must be bespoke, generate
   it (image→3D or text→3D endpoints) or model it — and then ship glTF/GLB with Draco or Meshopt
   compression plus KTX2 textures, stating the scale unit and the pivot.
5. **HDRI / texture / material.** Poly Haven and ambientCG (both CC0). Record the source and the
   download date anyway: provenance is what lets someone re-derive the look later.
6. **Video, photo, audio.** Check the licence AND the rights of what is depicted (model and property
   releases, identifiable people, trademarks, music sync). Prefer CC0/public-domain; where attribution
   is required, put it where the licence asks, not only in a README nobody ships.
7. **Generated media (image, video, 3D) via a hosted model.** Record model id, prompt (or the full
   input image), seed, date and provider terms next to the output. Keep the source inputs. Regenerate
   from the record rather than hand-editing the binary, and never present generated footage as
   documentary photography or as evidence that something exists.
8. **Verify at the end:** byte budget, format, dimensions/scale, licence file present beside the
   asset, and a regeneration path. An asset you cannot re-derive or legally ship fails the build,
   however good it looks.

## What a pass proves
That every asset in the deliverable is either procedural (code) or has a named licence and a
provenance line, that formats and sizes fit the stated budget, and that nothing recognisably stock
is carrying the design.

## What a pass does NOT prove
That the asset suits the subject, that the licence reading is right for the intended use and
jurisdiction, or that a generated asset is accurate. Licence terms change; re-check them at the
moment of shipping, and quote the terms you relied on.

## Failures that happen
- A "free" library assumed to be CC0 (Quaternius is QAL; Fontshare is not OFL).
- CC-BY-NC or trial fonts in a commercial build; required attribution never surfaced.
- Stock imagery so recognisable that the page reads as a template.
- A raw 40 MB `.glb` where Draco/Meshopt would ship 3 MB, or a model with no stated scale.
- Hotlinked fonts (breaks offline; some licences forbid it).
- Generated images presented as photography, or as proof that a place/product/person exists.
- Assets committed with no licence file and no record of where they came from.

## Tells a reviewer can check
- A licence/provenance table sits beside the assets, and each row names the source.
- Procedural effects are code and re-theme when the palette changes.
- Model files are compressed, named, and their scale is stated.
- Every generated asset carries model + prompt + date, so it can be regenerated.

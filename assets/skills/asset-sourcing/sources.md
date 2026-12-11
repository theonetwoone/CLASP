# Verified asset sources — checked 2026-10

Read the licence on the site, not this table, before shipping. Every row here was fetched and read;
the "verified" line is what the source itself states, not a summary of a summary.

## 3D models

| Source | Licence (as stated by the source) | Verified detail | Best for |
|---|---|---|---|
| [Poly Haven models](https://polyhaven.com/models) | **CC0** | "You can use our assets for any purpose, including commercial work… You do not need to give credit" — CC0 covers its HDRIs, textures and models | Photoreal props, scanned objects, environment pieces |
| [ambientCG](https://ambientcg.com/list?type=3d-model,terrain) | **CC0** | FAQ: "All assets are released under the Creative Commons CC0 license, making them free to use without attribution - even in commercial circumstances" | Surfaces, HDRIs, terrain, decals |
| [Quaternius](https://quaternius.com/) | **Quaternius Asset License (QAL) v1.0** — NOT CC0 | Free for personal/educational/commercial, **no credit required**; you may **not** resell or redistribute the assets themselves as assets | Low-poly, animated, stylised game kits |
| [Kenney](https://kenney.nl/assets) | **CC0** | Kits are CC0; deliberately plain scaffolding | Prototypes, UI kits, SFX, low-poly placeholders |
| [Sketchfab](https://sketchfab.com/3d-models?features=downloadable&licenses=322a749bcfa841b8a75b74b8e5a6ba3a) | **varies per model** | Only use with the *downloadable* + *CC0/CC-BY* filters on; convert to glTF | Scanned/odd objects when nothing else has it |

## Textures, HDRIs, materials

| Source | Licence | Note |
|---|---|---|
| [Poly Haven](https://polyhaven.com/hdris) | CC0 | Small curated catalog, very high quality; Blender add-on available |
| [ambientCG](https://ambientcg.com/list) | CC0 | Large volume, variable quality; listing is JS-rendered, use the API or hand-browse |

## Typefaces

| Source | Licence | Note |
|---|---|---|
| [Google Fonts](https://fonts.google.com/) | OFL / Apache (per family) | Self-hostable, huge, and therefore full of recognisable defaults |
| [Velvetyne](https://velvetyne.fr/) · [Collletttivo](https://www.collletttivo.it/) · [Badass Libre Fonts](https://www.badass-libre-fonts.xyz/) | mostly **OFL** | Free and genuinely unusual — the venue for type that does not read as a default |
| [Fontshare (ITF)](https://www.fontshare.com/) | ITF licence — free for commercial use, **not OFL** | Redistribution terms differ from OFL; re-read before embedding or shipping files |
| [Future Fonts](https://www.futurefonts.xyz/) | paid, per family | Work-in-progress releases; licence must be checked per family |

## Audio / photo / video

| Source | Licence | Note |
|---|---|---|
| [Freesound](https://freesound.org/browse/) | per-sound CC0 → CC-BY-NC | The licence filter is mandatory, not optional |
| [Pixabay](https://pixabay.com/music/) | Pixabay licence | Free commercial use with content restrictions (no redistribution as stock) |
| [Unsplash](https://unsplash.com/) · [Pexels](https://www.pexels.com/videos/) | Unsplash / Pexels licence | Heavily used — the recognisable-stock risk is real; check releases for commercial work |

## Generated media (hosted endpoints)

Generation is the right answer for **bespoke geometry or footage that no library has**, and the wrong
answer for anything that has to be true. Record model id + prompt/input + seed + date beside the
output so it can be regenerated.

| Need | Endpoint shape (verified reachable 2026-10) | Note |
|---|---|---|
| Image → 3D | `fal-ai/hunyuan3d-v3/sketch-to-3d` ([model page](https://fal.ai/models/fal-ai/hunyuan3d-v3/sketch-to-3d)) | Also `fal-ai/hunyuan3d/v2/multi-view`; output needs retopo/UV review before shipping |
| Text/image → video | fal hosts current video models (Veo 3.1, Kling 3.0, Seedance 2.5, MiniMax H3, Wan 3.0, LTX 2.3…) | Priced per generation; verify the model's terms for commercial use and provenance marking |
| Image → image / upscale | fal image endpoints (Flux 2, Nano Banana Pro, Seedream 5.0, Qwen Image 3, upscaler tools) | Useful for concept frames feeding a 3D or shader pipeline |

**Endpoints and prices change** — resolve the current id and the current price at call time rather
than trusting a list. Prefer a generation only when the alternative is "no asset at all"; prefer code
when the alternative is "a downloaded texture that does not match the palette".

## Code-native alternatives — what to reach for before downloading anything

| Wanted | Instead of a file, write |
|---|---|
| Grain / film noise | an SVG `feTurbulence` overlay or a canvas noise loop at low opacity |
| Gradient field / mesh gradient | CSS `radial-gradient` layers, `conic-gradient`, or a small GLSL fragment shader |
| Duotone imagery | `filter: grayscale(1)` + a `mix-blend-mode: color` layer, or a shader with two colour uniforms |
| Halftone / dither | CSS `radial-gradient` dot tiling or a one-pass shader |
| Ripples / waves | a sine-displaced plane in GLSL, or an SVG `feDisplacementMap` on live text |
| Particles / dust | instanced quads with a curl-noise offset — no authored asset |
| Paper / fabric texture | layered CSS gradients + `feTurbulence`, or a tiling shader |
| Icon set | one open-source set (Lucide/Phosphor/Iconify) used consistently, not mixed |

The test: if the palette or the crop changes tomorrow, does the effect follow without a new file? If
yes, it belongs in code.

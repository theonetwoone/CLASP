# SKILL: media-production
description: Images, audio, video and 3D

## Work from the intended viewer or player
1. Find the delivery constraints and inspect sources. `read_file` can return raster images or
   limited PSD/PSB, WAV, GLB and BLEND metadata. Check what it actually returned. Use an
   available editor or renderer for structural edits. For targeted techniques, query
   `tool_help` with `design:scene`, `design:edit` or `design:sound`.
2. Preserve editable layers, tracks, rigs and linked sources. Try an expensive operation
   on a crop, proxy or short interval. Relink originals and export separately from the master.
   Use hosted generation only when enabled and authorized for the input.
3. Choose tests for the medium.
   - Images and composites. Match the color profile and display aspect. Check detail at
     delivery size and alpha edges against both light and dark backgrounds.
   - Audio and video. Preserve timestamps and channel layout. Inspect cuts and fades in
     motion. Compare synchronization early and late. Measure peaks and loudness against the
     destination spec and audition the encoded mix when possible.
   - 3D. Set units and axes before detailing. Check silhouette and material response from a
     second angle. Reimport the export to check texture links, scale, rig and animation.

## What a delivery check proves
Where available, `ffprobe` reports stream properties. Decoding the export with `ffmpeg` can
reveal damaged frames or audio. Record which intervals, views and playback conditions you checked.

## What it does NOT prove
Sampled frames can miss a flash or dropped beat. A transcript leaves sound quality untested.

## Failures that happen
Stale proxies, an extra color conversion, mismatched timebases and missing external textures
can survive preview. Compare the decoded delivery file against the same moment in the master.

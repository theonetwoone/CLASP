// 5b — PIXELS FOR EVERY VISIBLE ARTIFACT (P0-9).
//
// WHY THIS EXISTS
//
// `completionAuditVisionMessages` (task-controller.ts) only ever looked at evidence whose
// `source` is "visual" and whose `artifactRefs` carry an `image` ref, and the ONLY producer of
// those refs was the screenshot branch in `loop.ts` — `inspect_artifact`, `verify_ui`, and
// `browse_page` with shots. So a run that delivered a PDF or an image produced a visible artifact
// and **no pixel evidence at all**: the auditor was never shown the thing the user would look at,
// and nothing in the run said so. HTML was covered; everything else was silent.
//
// WHAT THIS MODULE DOES, IN TWO HALVES, AND WHY THE SECOND HALF IS THE POINT
//
//  1. It decides whether a path has a VISUAL SURFACE (by extension alone — no vocabulary, no
//     content sniffing), and it can produce a raster image for one.
//  2. When it cannot produce a raster, it says so with a reason. That absence is what the caller
//     turns into an open question in the sufficiency ledger (phase 3a), because "we delivered a PDF
//     and never looked at it" is exactly the kind of fact this program refuses to leave silent.
//     MEASURED in this environment: ffmpeg has NO pdf demuxer (`ffmpeg -demuxers` lists image2 and
//     not pdf; every PDF fails with "Invalid data found when processing input"), so the honest path
//     for a PDF here is the gap, not a silent success.

import * as fs from "fs";
import * as path from "path";
import { canDownscaleForVision, downscaleImageFileForVision } from "../media/image-resize";

/** Raster formats a vision provider can accept directly. */
const RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

/** Formats that HAVE a visual surface but are not themselves a raster image. */
const VECTOR_OR_DOCUMENT_EXTS = new Set([
  ".pdf",
  ".svg",
  ".html",
  ".htm",
  ".xhtml",
]);

/**
 * Does this path name something a human would LOOK at?
 *
 * Extension only, deliberately: a content sniff would be a new judgement, and the gap this closes
 * is about artifacts the run itself produced. Unknown extensions are not visual, so the function
 * never claims a surface it cannot reason about.
 */
export function hasVisualSurface(relPath: string): boolean {
  const ext = path.extname(String(relPath || "").trim()).toLowerCase();
  return RASTER_EXTS.has(ext) || VECTOR_OR_DOCUMENT_EXTS.has(ext);
}

/** True when the file can be handed to vision as-is. */
export function isRasterImage(relPath: string): boolean {
  return RASTER_EXTS.has(path.extname(String(relPath || "").trim()).toLowerCase());
}

export interface RasterizedArtifact {
  /** Absolute path to a raster image a vision provider can read. */
  imagePath: string;
  /** How it was produced, for the receipt. */
  method: "downscaled" | "already-raster";
}

export interface RasterGap {
  /** Why no raster could be produced. Never empty — a skip must state its reason. */
  reason: string;
}

/** The seam: Electron/ffmpeg in production, a stub in tests. */
export type ArtifactRasterizer = (
  absPath: string,
  outDir: string,
) => Promise<{ imagePath?: string; reason?: string }>;

/**
 * The production rasterizer.
 *
 * A raster image is resized through the existing vision path (the same one screenshots use), so a
 * delivered image costs the same bounded 512px JPEG as a screenshot. Anything else — a PDF, a
 * drawing format — has no reader here and returns null WITH the reason, which the caller records.
 *
 * It does NOT throw: a rasterizer that throws would fail a run over a missing picture, and the
 * whole point of this half is that an absent picture is *evidence about the run*, not a crash.
 */
export async function rasterizeArtifact(
  absPath: string,
  outDir: string,
  budget?: import("../media/image-resize").VisionBudget,
): Promise<RasterizedArtifact | RasterGap> {
  const ext = path.extname(absPath).toLowerCase();
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    return { reason: `the delivered artifact is not on disk at ${absPath}` };
  }
  if (!isRasterImage(absPath)) {
    return {
      reason:
        `no rasterizer is available for ${ext || "this format"} ` +
        `(this build's ffmpeg has no ${ext.replace(/^\./, "")} demuxer), so the artifact was never ` +
        `looked at — the delivery's visual surface is unverified`,
    };
  }
  if (!canDownscaleForVision()) {
    return { reason: "ffmpeg is unavailable, so the delivered image could not be bounded for vision" };
  }
  try {
    const scaled = await downscaleImageFileForVision(absPath, outDir, budget);
    return { imagePath: scaled.path, method: "downscaled" };
  } catch (error) {
    return {
      reason: `the delivered image could not be prepared for vision: ${
        error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
      }`,
    };
  }
}

export interface VisualArtifactRefs {
  /** Refs a vision auditor can read, in `TaskEvidenceEntry.artifactRefs` shape. */
  refs: Array<{ kind: "image"; path: string; label: "current" }>;
  /** Set when a VISIBLE artifact yielded no ref: the absence the caller must not swallow. */
  gap?: { path: string; reason: string };
}

/**
 * The refs (and the honest absence) for one produced artifact.
 *
 * `rasterize` is injectable so a check can exercise both the deliverable path and the
 * no-rasterizer path without spawning a child process — the same seam `capturePage` uses.
 */
export async function visualArtifactRefs(
  absPath: string,
  outDir: string,
  rasterize?: ArtifactRasterizer,
  budget?: import("../media/image-resize").VisionBudget,
): Promise<VisualArtifactRefs> {
  // THE REVERT PROOF'S OWN EXIT — remove 5b's recording step and the checks that describe it go red.
  if (process.env.CLASP_REVERT_VISUAL_ARTIFACTS === "1") return { refs: [] };
  if (!hasVisualSurface(absPath)) return { refs: [] };
  const fallback: ArtifactRasterizer = async (file, dir) => {
    const result = await rasterizeArtifact(file, dir, budget);
    return "imagePath" in result ? { imagePath: result.imagePath } : { reason: result.reason };
  };
  const produced = await (rasterize ?? fallback)(absPath, outDir);
  if (produced.imagePath && fs.existsSync(produced.imagePath) && fs.statSync(produced.imagePath).size > 0) {
    return { refs: [{ kind: "image", path: produced.imagePath, label: "current" }] };
  }
  return {
    refs: [],
    gap: {
      path: absPath,
      // The rasterizer's own reason, never a re-derived guess: the caller records this verbatim.
      reason:
        String(produced.reason || "").trim() ||
        "the artifact could not be prepared for vision, so its visual surface is unverified",
    },
  };
}

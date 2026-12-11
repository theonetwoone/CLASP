// Downscale images to max 512px edge before vision API calls (token control).
// Also: attachment ingest resize (~0.5 MPx) so huge phone shots fit the 4MB gate.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { execFileAsync, requireBin, resolveBin } from "./bins";

export const VISION_MAX_EDGE = 512;
/** Target pixel budget for task attachments (~0.5 megapixels). */
export const ATTACH_TARGET_PIXELS = 500_000;

export interface ScaledVisionImage {
  /** Path to JPEG (or original if already small and copy preferred). */
  path: string;
  mime: "image/jpeg";
  scaled: boolean;
  maxEdge: number;
  bytes: number;
}

function outName(seed: string, tag: string): string {
  const h = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 10);
  return `vision_${h}_${tag}.jpg`;
}

/**
 * Resize so the longest side is ≤ VISION_MAX_EDGE. Always re-encodes JPEG for
 * vision payloads. Never upscale small images. Requires ffmpeg.
 */
export async function downscaleImageFileForVision(
  absPath: string,
  outDir: string,
): Promise<ScaledVisionImage> {
  if (!fs.existsSync(absPath)) throw new Error(`image not found: ${absPath}`);
  fs.mkdirSync(outDir, { recursive: true });
  const ffmpeg = requireBin("ffmpeg");
  const dest = path.join(
    outDir,
    outName(absPath + String(fs.statSync(absPath).mtimeMs), String(VISION_MAX_EDGE)),
  );
  const vf = `scale=w='min(${VISION_MAX_EDGE}\\,iw)':h='min(${VISION_MAX_EDGE}\\,ih)':force_original_aspect_ratio=decrease`;
  await execFileAsync(
    ffmpeg,
    ["-y", "-i", absPath, "-vf", vf, "-q:v", "3", dest],
    { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  if (!fs.existsSync(dest) || fs.statSync(dest).size <= 0) {
    throw new Error(`ffmpeg failed to write scaled vision image for ${absPath}`);
  }
  return {
    path: dest,
    mime: "image/jpeg",
    scaled: true,
    maxEdge: VISION_MAX_EDGE,
    bytes: fs.statSync(dest).size,
  };
}

/**
 * Downscale so width×height ≤ ATTACH_TARGET_PIXELS (~0.5 MPx), JPEG encode.
 * Used when a task attachment exceeds the byte budget before validation.
 */
export async function downscaleImageFileForAttach(
  absPath: string,
  outDir: string,
  targetPixels: number = ATTACH_TARGET_PIXELS,
): Promise<ScaledVisionImage> {
  if (!fs.existsSync(absPath)) throw new Error(`image not found: ${absPath}`);
  fs.mkdirSync(outDir, { recursive: true });
  const ffmpeg = requireBin("ffmpeg");
  const dest = path.join(
    outDir,
    outName(absPath + String(fs.statSync(absPath).mtimeMs), `p${targetPixels}`),
  );
  // Shrink area to targetPixels while keeping aspect ratio; no-op if already smaller.
  const vf =
    `scale=w='if(gt(iw*ih\\,${targetPixels})\\,` +
    `iw*sqrt(${targetPixels}/(iw*ih))\\,iw)':` +
    `h='if(gt(iw*ih\\,${targetPixels})\\,` +
    `ih*sqrt(${targetPixels}/(iw*ih))\\,ih)':` +
    `force_original_aspect_ratio=decrease`;
  await execFileAsync(
    ffmpeg,
    ["-y", "-i", absPath, "-vf", vf, "-q:v", "3", dest],
    { windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
  );
  if (!fs.existsSync(dest) || fs.statSync(dest).size <= 0) {
    throw new Error(`ffmpeg failed to write attach-scaled image for ${absPath}`);
  }
  return {
    path: dest,
    mime: "image/jpeg",
    scaled: true,
    maxEdge: 0,
    bytes: fs.statSync(dest).size,
  };
}

/** Write base64 bytes to temp, downscale, return scaled file + base64 for chat. */
export async function downscaleBase64ForVision(
  dataBase64: string,
  mime: string,
  outDir: string,
  nameHint?: string,
): Promise<ScaledVisionImage & { dataBase64: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  const ext =
    /png/i.test(mime) ? ".png" : /webp/i.test(mime) ? ".webp" : /gif/i.test(mime) ? ".gif" : ".jpg";
  const rawPath = path.join(
    outDir,
    `raw_${(nameHint || "attach").replace(/[^\w.\-]+/g, "_").slice(0, 40)}${ext}`,
  );
  fs.writeFileSync(rawPath, Buffer.from(dataBase64.replace(/\s/g, ""), "base64"));
  const scaled = await downscaleImageFileForVision(rawPath, outDir);
  return {
    ...scaled,
    dataBase64: fs.readFileSync(scaled.path).toString("base64"),
  };
}

/** Downscale oversized base64 attachment to ~0.5 MPx JPEG. */
export async function downscaleBase64ForAttach(
  dataBase64: string,
  mime: string,
  outDir: string,
  nameHint?: string,
): Promise<ScaledVisionImage & { dataBase64: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  const ext =
    /png/i.test(mime) ? ".png" : /webp/i.test(mime) ? ".webp" : /gif/i.test(mime) ? ".gif" : ".jpg";
  const rawPath = path.join(
    outDir,
    `attach_raw_${(nameHint || "attach").replace(/[^\w.\-]+/g, "_").slice(0, 40)}${ext}`,
  );
  fs.writeFileSync(rawPath, Buffer.from(dataBase64.replace(/\s/g, ""), "base64"));
  const scaled = await downscaleImageFileForAttach(rawPath, outDir);
  return {
    ...scaled,
    dataBase64: fs.readFileSync(scaled.path).toString("base64"),
  };
}

/** True when ffmpeg is available for vision resize. */
export function canDownscaleForVision(): boolean {
  return !!resolveBin("ffmpeg");
}

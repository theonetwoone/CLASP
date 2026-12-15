// Read-only detail from one verified image part. No filesystem input, URL,
// auto-export, model call, or reuse of the observation as the original.
import { execFile } from "node:child_process";
import type { ToolResultContent } from "../providers/types";
import { requireBin } from "./bins";
import { imageDimensions, withinVisionLimits, visionBudget, visionScaleFilter } from "./image-resize";

const decoders: Record<string, string> = {
  "image/jpeg": "mjpeg", "image/jpg": "mjpeg", "image/png": "png",
  "image/webp": "webp", "image/gif": "gif",
};

export async function inspectImageRegion(
  content: ToolResultContent, region: unknown, signal?: AbortSignal, budget = visionBudget(),
): Promise<ToolResultContent> {
  if (!Array.isArray(region) || region.length !== 4 ||
      !region.every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100)) {
    throw Error("region must be four percentages [left, top, right, bottom] from 0 to 100.");
  }
  const [l,t,r,b] = region.map(n => Math.round(n * 100));
  if (l >= r || t >= b) throw Error("region must have positive width and height at 0.01% precision.");
  const parts = content.parts.filter(p => p.type === "image");
  if (parts.length !== 1 || parts[0].type !== "image") throw Error("Select one retained image with partIndex.");
  const {mime, data} = parts[0].image;
  if (!Object.hasOwn(decoders, mime) || !data || data.length > 16 * 1024 * 1024) {
    throw Error("Detail view requires a supported retained PNG, JPEG, GIF or WebP of up to 12 MiB.");
  }
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || signal?.aborted) throw Error("No image data or inspection cancelled.");
  const x = "floor(iw*" + l + "/10000)", y = "floor(ih*" + t + "/10000)";
  const w = "ceil(iw*" + r + "/10000)-" + x, h = "ceil(ih*" + b + "/10000)-" + y;
  const edge = budget.maxEdge;
  // Crop at the retained resolution before applying the ordinary model budget.
  const vf = "crop=" + w + ":" + h + ":" + x + ":" + y + ":exact=1," +
    visionScaleFilter(budget);
  const png = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile(requireBin("ffmpeg"), [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "pipe",
      "-f", "image2pipe", "-c:v", decoders[mime], "-max_pixels", "32000000", "-threads", "1",
      "-i", "pipe:0", "-frames:v", "1", "-vf", vf, "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1",
    ], { windowsHide: true, timeout: 8000, maxBuffer: 9 * 1024 * 1024, encoding: "buffer", signal },
    (err, output) => {
      if (err || output.length < 24 || output.readUInt32BE(0) !== 0x89504e47) {
        reject(Error(signal?.aborted ? "Region inspection cancelled." : "Could not decode the selected image or region within the inspection limits."));
      } else resolve(output);
    });
    child.stdin?.on("error", () => { /* decoder exit handled above */ });
    child.stdin?.end(bytes);
  });
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || Math.max(width,height) > edge || width*height > budget.maxPixels) throw Error("Invalid detail size.");
  return {
    interpretation: "observation", evidenceRefs: content.evidenceRefs.slice(),
    parts: [
      {type:"text", text:"Detail from the retained image, first frame. Bounds [left, top, right, bottom] " +
        JSON.stringify([l,t,r,b].map(n=>n/100)) + "% of the full view. Output " + width + "×" + height +
        " px. This crop omits the surrounding context and cannot establish behavior."},
      {type:"image", image:{name:"detail.png", mime:"image/png", data:png.toString("base64")}},
    ],
  };
}

/** Only the provider-facing copy is transformed. The registry has already saved the
 * exact typed evidence. Avoid feeding an oversized raw read or reopened attachment. */
export async function boundedToolImages(content: ToolResultContent, budget: import("./image-resize").VisionBudget,
  signal?: AbortSignal): Promise<ToolResultContent> {
  const parts: ToolResultContent["parts"] = [];
  for (const [index,part] of content.parts.entries()) {
    if (part.type !== "image") {parts.push(part);continue;}
    const size = imageDimensions(Buffer.from(part.image.data.slice(0, 131072),"base64"));
    if (size && withinVisionLimits(size.width,size.height,budget)) {parts.push(part);continue;}
    try {
      const view = await inspectImageRegion({...content,parts:[part]},[0,0,100,100],signal,budget);
      const scaled = view.parts.find(item => item.type === "image");
      if (!scaled || scaled.type !== "image") throw Error("missing derivative");
      parts.push({...part,image:{...scaled.image,name:part.image.name}});
    } catch {
      parts.push({type:"text",text:"Image part "+index+" could not be fitted to this receiver. Pixels were not supplied. Use evidence_open with a smaller region for a needed detail."});
    }
  }
  return {...content,parts};
}

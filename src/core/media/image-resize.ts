// Still-image transport. Preserve the display ratio, never stretch to a square,
// and leave the full-size evidence separate from model-facing derivatives.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { ChatImageAttachment, ChatMessage, Provider } from "../providers/types";
import { observedParts, partText } from "../providers/content";
import { execFileAsync, requireBin, resolveBin } from "./bins";

export const VISION_MAX_EDGE = 512; // Existing video, ingest and unknown receivers.
export const ATTACH_TARGET_PIXELS = 1_000_000;
export interface VisionBudget { maxPixels: number; maxEdge: number; mergedGrid?: boolean }
const bounded = (n: unknown, fallback: number) =>
  typeof n === "number" && Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;

/** A ceiling on transmitted pixels, never a promise about a model's internal patch grid.
 * Reserve roughly 1/6 of the declared context for the entire still-image batch.
 * Unknown/nonvisual receivers keep the previous edge limit. Explicit smaller limits win. */
export function visionBudget(provider?: Pick<Provider,"name"|"capabilities">, imageCount = 1): VisionBudget {
  const cap = provider?.capabilities();
  if (!cap?.vision || cap.facts?.vision?.value === false) return {maxEdge:VISION_MAX_EDGE, maxPixels:VISION_MAX_EDGE**2};
  const context = Math.min(bounded(cap.contextWindow, 8192),
    bounded(cap.facts?.contextWindow?.value, Number.MAX_SAFE_INTEGER));
  const count = bounded(imageCount, 1);
  const headroom = Math.max(65536, Math.floor(context * 100 / count));
  return {
    maxPixels: Math.min(1_000_000, headroom, bounded(cap.maxImagePixels, 1_000_000)),
    maxEdge: Math.min(4096, bounded(cap.maxImageEdge, 4096)),
    // Both Clasped vision modes, direct NInfer and managed Qwen4 GGUF.
    // Keep transfer geometry separate from inference-time grounding floors.
    ...(provider?.name === "ninfer" || provider?.name === "clasp-runtime" ||
        ("mergedGrid" in cap && cap.mergedGrid === true) ? {mergedGrid:true} : {}),
  };
}

/** Read dimensions from a bounded header, without expanding pixels or trusting extensions. */
export function imageDimensions(buf: Buffer): {width:number;height:number}|null {
  const size = (width:number,height:number) => width>0 && height>0 && width<=1e6 && height<=1e6 ? {width,height} : null;
  if (buf.length < 10) return null;
  if (buf.length >= 24 && buf.readUInt32BE(0)===0x89504e47 && buf.toString("ascii",12,16)==="IHDR")
    return size(buf.readUInt32BE(16),buf.readUInt32BE(20));
  if (/^GIF8[79]a$/.test(buf.toString("ascii",0,6))) return size(buf.readUInt16LE(6),buf.readUInt16LE(8));
  if (buf.length>=30 && buf.toString("ascii",0,4)==="RIFF" && buf.toString("ascii",8,12)==="WEBP") {
    switch (buf.toString("ascii",12,16)) {
      case "VP8X": return size(1+buf.readUIntLE(24,3),1+buf.readUIntLE(27,3));
      case "VP8L": return size(1+(buf.readUInt32LE(21)&16383),1+((buf.readUInt32LE(21)>>>14)&16383));
      case "VP8 ": return size(buf.readUInt16LE(26)&16383,buf.readUInt16LE(28)&16383);
    }
  }
  if (buf.readUInt16BE(0)!==0xffd8) return null;
  for (let i=2;i+8<Math.min(buf.length,1048576);) {
    if (buf[i++]!==255) break;
    while (i<buf.length && buf[i]===255) i++;
    if (i+8>buf.length) break;
    const tag=buf[i++];
    if (tag===0xda || tag===0xd9) break;
    const length=buf.readUInt16BE(i);
    if(length<2 || i+length>buf.length)break;
    if (tag>=0xc0 && tag<=0xcf && ![0xc4,0xc8,0xcc].includes(tag) && length>=7)
      return size(buf.readUInt16BE(i+5),buf.readUInt16BE(i+3));
    i+=length;
  }
  return null;
}

export function withinVisionLimits(width:number,height:number,budget:VisionBudget): boolean {
  return width * height <= budget.maxPixels && Math.max(width,height) <= budget.maxEdge &&
    (!budget.mergedGrid || (Math.ceil(width/32)*Math.ceil(height/32)<=1024 &&
      Math.max(width,height) <= 200 * Math.min(width,height)));
}

export function visionScaleFilter(budget = visionBudget()): string {
  const pixels = Math.min(1_000_000, bounded(budget.maxPixels, VISION_MAX_EDGE**2));
  const edge = Math.min(4096, bounded(budget.maxEdge, VISION_MAX_EDGE));
  // One common scale. Bound both axes and area before integer rounding.
  // Account for display aspect ratio, including pixels with non-square SAR.
  const height = "min(min(ih,iw/dar),min(min("+edge+","+edge+"/dar),sqrt("+pixels+"/dar)))";
  // NInfer rejects an overfull grid rather than always rescaling internally.
  // Reserve the rounded-up cell count for the long axis and fit the short axis.
  // Choosing the best of the neighboring cell grids avoids stretching the image.
  const cellH = "max(1,ceil((" + height + ")/32))";
  const cellW = "max(1,ceil((" + height + ")*dar/32))";
  const safe = budget.mergedGrid
    ? "min("+height+",max(32*floor(1024/"+cellW+"),32*floor(1024/"+cellH+")/dar))" : height;
  // Qwen rejects aspect ratios over 200:1. Add margins only for that
  // exceptional case rather than squeezing symbols or discarding an edge.
  const margins = budget.mergedGrid
    ? ",format=rgba,pad=w='max(iw,ceil(ih/200))':h='max(ih,ceil(iw/200))':x='(ow-iw)/2':y='(oh-ih)/2':color=black"
    : "";
  return "scale=w='max(1,floor(("+safe+")*dar+0.000001))':h='max(1,floor("+safe+"+0.000001))':flags=lanczos,setsar=1" + margins;
}

// Keep a fitting still's encoded pixels unchanged. The decoder must still
// handle animation, orientation and non-square display pixels explicitly.
function originalStill(bytes: Buffer, budget: VisionBudget): ChatImageAttachment["mime"] | undefined {
  const size = imageDimensions(bytes);
  if (!size || !withinVisionLimits(size.width,size.height,budget) || bytes.length > 4*1024*1024) return;
  if (bytes.readUInt32BE(0) === 0x89504e47) {
    for (let i=8; i+12<=bytes.length;) {
      const length=bytes.readUInt32BE(i), type=bytes.toString("ascii",i+4,i+8);
      if (i+12+length>bytes.length) return;
      if (type==="acTL" || type==="eXIf") return;
      if (type==="pHYs" && (length!==9 || bytes.readUInt32BE(i+8)!==bytes.readUInt32BE(i+12))) return;
      if (type==="IDAT") return "image/png";
      i+=12+length;
    }
    return;
  }
  if (bytes.readUInt16BE(0)===0xffd8) {
    if (bytes.includes("Exif\0\0")) return;
    const jfif=bytes.indexOf("JFIF\0");
    if (jfif>=0 && jfif+12<=bytes.length && bytes.readUInt16BE(jfif+8)!==bytes.readUInt16BE(jfif+10)) return;
    return "image/jpeg";
  }
  if (bytes.toString("ascii",8,12)==="WEBP" &&
      !(bytes.toString("ascii",12,16)==="VP8X" && (bytes[20] & 0x0a))) return "image/webp";
  return;
}

/** Project actual user/tool media for this invocation only. This includes
 * cached turns, secondary review, direct research and distill calls. Original
 * pixels, message ordering, names, tool IDs and provider signatures survive. */
export async function fitRequestImages(messages: ChatMessage[], provider: Pick<Provider,"name"|"capabilities">,
    signal?: AbortSignal): Promise<ChatMessage[]> {
  const frames = new Map<string, ChatImageAttachment>();
  let count = 0;
  for (const message of messages) {
    if (message.role !== "tool" && message.role !== "user") continue;
    const present = new Set<string>();
    for (const part of message.parts || []) if (part.type==="image") {
      frames.set(part.image.data,part.image);
      present.add(part.image.data);
      count++;
    }
    for (const image of message.attachments || []) if (!present.has(image.data)) {
      frames.set(image.data,image);
      present.add(image.data);
      count++;
    }
  }
  if (!count) return messages;
  const caps=provider.capabilities();
  if (!caps.vision || caps.facts?.vision?.value===false) {
    // A cached vision turn may be replayed to a different, text-only model.
    // Keep references separately so the adapter emits each one exactly once.
    return messages.map(m => {
      if ((m.role!=="user" && m.role!=="tool") ||
          (!m.attachments?.length && !m.parts?.some(part=>part.type==="image"))) return m;
      const parts=observedParts({...m,evidenceRefs:undefined},false);
      return {...m,parts,attachments:undefined,content:parts.map(partText).filter(Boolean).join("\n")};
    });
  }
  const budget=visionBudget(provider,count);
  const derivatives=new Map<string, ChatImageAttachment>();
  for (const [data,image] of frames) {
    const fitted=await fitStill(image,budget,signal);
    if (fitted!==image) derivatives.set(data,fitted);
  }
  if (!derivatives.size) return messages;
  const project=(image: ChatImageAttachment) => {
    const fitted=derivatives.get(image.data);
    return fitted ? {...image,mime:fitted.mime,data:fitted.data} : image;
  };
  return messages.map(m => m.role==="user" || m.role==="tool" ? {
    ...m,
    ...(m.attachments ? {attachments:m.attachments.map(project)} : {}),
    ...(m.parts ? {parts:m.parts.map(p=>p.type==="image" ? {...p,image:project(p.image)} : p)} : {}),
  } : m);
}

function sniffStillMime(bytes: Buffer): string | undefined {
  if (!imageDimensions(bytes)) return;
  if (bytes.readUInt32BE(0)===0x89504e47) return "image/png";
  if (bytes.readUInt16BE(0)===0xffd8) return "image/jpeg";
  return bytes.toString("ascii",8,12)==="WEBP" ? "image/webp" : "image/gif";
}

async function fitStill(image:ChatImageAttachment,budget:VisionBudget,signal?:AbortSignal,
    source?:Buffer):Promise<ChatImageAttachment> {
  signal?.throwIfAborted();
  if (image.data.length>16*1024*1024) throw Error("Image exceeds the 12 MiB inline inspection limit.");
  const bytes=source || Buffer.from(image.data,"base64");
  const mime=originalStill(bytes,budget);
  if (mime) return mime===image.mime ? image : {...image,mime};
  // The evidence fitter uses a constrained decoder, one frame, the same
  // aspect-aware filter and a lossless PNG over private pipes.
  const {inspectImageRegion}=await import("./evidence-region");
  const decoded=sniffStillMime(bytes);
  const view=await inspectImageRegion({
    parts:[{type:"image",image:decoded ? {...image,mime:decoded} : image}], evidenceRefs:[], interpretation:"observation",
  }, [0,0,100,100],signal,budget);
  const fitted=view.parts.find(p=>p.type==="image");
  if (!fitted || fitted.type!=="image") throw Error("Image fitting did not produce pixels.");
  const size=imageDimensions(Buffer.from(fitted.image.data,"base64"));
  if (!size || !withinVisionLimits(size.width,size.height,budget)) throw Error("Fitted image exceeds receiver limits.");
  return {...image,mime:fitted.image.mime,data:fitted.image.data};
}

/** Match file ingestion to the same receiver as inline and replayed images.
 * The disk decoder remains available for large or other supported formats. */
export async function fileForVision(file:string, outDir:string, provider:Pick<Provider,"name"|"capabilities">,
    count=1, signal?:AbortSignal):Promise<ChatImageAttachment> {
  signal?.throwIfAborted();
  const caps=provider.capabilities();
  if (!caps.vision || caps.facts?.vision?.value===false) throw Error("Image input is disabled for this receiver.");
  const budget=visionBudget(provider,count);
  const name=path.basename(file);
  if (fs.statSync(file).size<=12*1024*1024) {
    const bytes=fs.readFileSync(file);
    const mime=sniffStillMime(bytes);
    const dims=imageDimensions(bytes);
    if (mime && dims && dims.width*dims.height<=32000000) {
      return fitStill({name,mime,data:bytes.toString("base64")},budget,signal,bytes);
    }
  }
  const fitted=await downscaleImageFileForVision(file,outDir,budget);
  return {name,mime:fitted.mime,data:fs.readFileSync(fitted.path).toString("base64")};
}

export interface ScaledVisionImage {
  path: string;
  mime: "image/jpeg";
  scaled: boolean;
  maxEdge: number;
  bytes: number;
}

function outName(seed: string, tag: string): string {
  return "vision_" + crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16) + "_" + tag + ".jpg";
}

export async function downscaleImageFileForVision(
  absPath: string, outDir: string, budget = visionBudget(),
): Promise<ScaledVisionImage> {
  const stat = fs.statSync(absPath);
  fs.mkdirSync(outDir, { recursive: true });
  const ffmpeg = requireBin("ffmpeg");
  const dest = path.join(outDir,outName(absPath+":"+stat.mtimeMs+":"+stat.size, "p"+budget.maxPixels+"e"+budget.maxEdge+(budget.mergedGrid?"g":"")));
  const temp = dest.slice(0,-4)+"-"+crypto.randomUUID()+".jpg";
  try {
    await execFileAsync(ffmpeg, ["-hide_banner","-loglevel","error","-nostdin","-y","-i",absPath,
      "-frames:v","1","-vf",visionScaleFilter(budget),"-q:v","2","-pix_fmt","yuvj444p",temp],
      {windowsHide:true,maxBuffer:2*1024*1024,timeout:20000});
    const bytes=fs.readFileSync(temp);
    const dims=imageDimensions(bytes);
    if(!dims || !withinVisionLimits(dims.width,dims.height,budget))
      throw Error("Image outside the receiver's size budget");
    fs.renameSync(temp,dest);
    return {path:dest,mime:"image/jpeg",scaled:true,maxEdge:budget.maxEdge,bytes:bytes.length};
  } finally { try {fs.unlinkSync(temp)} catch { /* renamed, or no output */ } }
}

export async function downscaleImageFileForAttach(
  absPath: string, outDir: string, targetPixels = ATTACH_TARGET_PIXELS,
): Promise<ScaledVisionImage> {
  return downscaleImageFileForVision(absPath, outDir, {maxPixels:Math.min(ATTACH_TARGET_PIXELS,bounded(targetPixels,ATTACH_TARGET_PIXELS)),maxEdge:4096});
}

/** Write base64 bytes to temp, downscale, return scaled file + base64 for chat. */
export async function downscaleBase64ForVision(
  dataBase64: string,
  mime: string,
  outDir: string,
  nameHint?: string,
  budget = visionBudget(),
): Promise<Omit<ScaledVisionImage,"mime"> & { mime: string; dataBase64: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  const ext =
    /png/i.test(mime) ? ".png" : /webp/i.test(mime) ? ".webp" : /gif/i.test(mime) ? ".gif" : ".jpg";
  const rawPath = path.join(
    outDir,
    `raw_${crypto.createHash("sha256").update(dataBase64).digest("hex").slice(0,12)}_${(nameHint || "attach").replace(/[^\w.\-]+/g, "_").slice(0, 40)}${ext}`,
  );
  const bytes=Buffer.from(dataBase64.replace(/\s/g, ""), "base64");
  fs.writeFileSync(rawPath, bytes);
  const original=originalStill(bytes,budget);
  if (original) return {path:rawPath,mime:original,scaled:false,maxEdge:budget.maxEdge,bytes:bytes.length,dataBase64};
  const scaled = await downscaleImageFileForVision(rawPath, outDir, budget);
  return {
    ...scaled,
    dataBase64: fs.readFileSync(scaled.path).toString("base64"),
  };
}

/** Downscale oversized base64 attachment to at most one megapixel. */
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
    `attach_raw_${crypto.createHash("sha256").update(dataBase64).digest("hex").slice(0,12)}_${(nameHint || "attach").replace(/[^\w.\-]+/g, "_").slice(0, 40)}${ext}`,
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

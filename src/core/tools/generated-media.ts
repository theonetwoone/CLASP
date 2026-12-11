// Explicitly gated generative-media tools. Definitions are registered so a
// run-scoped capability can mount them transactionally, but their schemas are
// never model-visible until the user toggles or @mentions that capability.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { resolveWithin } from "./fs";
import { Registry, ToolResult, type ToolContext } from "./registry";

const NANO_MODELS = [
  "gemini-3.1-flash-lite-image",
  "gemini-3.1-flash-image",
  "gemini-3-pro-image",
  "gemini-2.5-flash-image",
] as const;
const ASPECTS = ["1:1", "1:4", "4:1", "1:8", "8:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const IMAGE_SIZES = ["512", "1K", "2K", "4K"];
const FAL_SECRET = "fal.apiKey";

export const FAL_API_KEY_SECRET = FAL_SECRET;

export interface GeneratedMediaToolOptions {
  getGeminiApiKey: () => string | undefined;
  getFalApiKey: () => string | undefined;
}

function safeStem(value: string): string {
  return String(value || "generated")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/^[/\\]+/, "")
    .replace(/\.{2,}/g, ".")
    .slice(0, 180) || "generated";
}

function defaultOutput(kind: "nano" | "fal", extension: string): string {
  return `assets/generated/${kind}-${Date.now().toString(36)}.${extension}`;
}

function mimeExtension(mime: string, fallback: string): string {
  const normalized = String(mime || "").toLowerCase().split(";", 1)[0];
  if (normalized === "image/jpeg") return "jpg";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/gif") return "gif";
  if (normalized === "video/webm") return "webm";
  if (normalized === "video/quicktime") return "mov";
  if (normalized === "video/mp4") return "mp4";
  return normalized === "image/png" ? "png" : fallback;
}

function outputPath(root: string, requested: unknown, fallback: string, extension: string, index = 0): { abs: string; rel: string } {
  const raw = safeStem(String(requested || fallback));
  const parsed = path.posix.parse(raw.replace(/\\/g, "/"));
  const rel = `${parsed.dir ? `${parsed.dir}/` : ""}${parsed.name}${index ? `-${index + 1}` : ""}.${extension}`;
  const abs = resolveWithin(root, rel);
  return { abs, rel: path.relative(root, abs).split(path.sep).join("/") };
}

function writeGenerated(ctx: ToolContext, target: { abs: string; rel: string }, bytes: Buffer): void {
  ctx.checkpoints.snapshot(ctx.runId, target.abs);
  fs.mkdirSync(path.dirname(target.abs), { recursive: true });
  const tmp = `${target.abs}.clasp-${crypto.randomBytes(5).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, target.abs);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best effort */ }
  }
}

function referenceParts(root: string, raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const parts: Array<Record<string, unknown>> = [];
  for (const item of raw.slice(0, 14)) {
    const abs = resolveWithin(root, String(item));
    const bytes = fs.readFileSync(abs);
    if (bytes.length > 25 * 1024 * 1024) throw new Error(`reference image exceeds 25 MB: ${item}`);
    const ext = path.extname(abs).toLowerCase();
    const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
    parts.push({ inlineData: { mimeType: mime, data: bytes.toString("base64") } });
  }
  return parts;
}

function mediaContract(): string {
  return "Supplementary asset capability. Unless the user's requested primary deliverable is itself an image/video, generated pixels cannot replace required text, research, layout, code, document structure, accessibility, or PDF content. Use generated media only where it materially supports the task.";
}

async function nanoGenerate(args: Record<string, unknown>, ctx: ToolContext, key: string): Promise<ToolResult> {
  const prompt = String(args.prompt || "").trim();
  if (!prompt) return { ok: false, output: "", error: "prompt is required" };
  const model = NANO_MODELS.includes(args.model as typeof NANO_MODELS[number])
    ? String(args.model)
    : "gemini-3.1-flash-image";
  const aspectRatio = ASPECTS.includes(String(args.aspectRatio)) ? String(args.aspectRatio) : "1:1";
  const imageSize = IMAGE_SIZES.includes(String(args.imageSize)) ? String(args.imageSize) : "2K";
  const parts = [{ text: `${mediaContract()}\n\nAsset request:\n${prompt}` }, ...referenceParts(ctx.root, args.referencePaths)];
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: { aspectRatio, ...(model === "gemini-2.5-flash-image" ? {} : { imageSize }) },
        },
      }),
      signal: AbortSignal.any([ctx.signal || new AbortController().signal, AbortSignal.timeout(300_000)]),
    },
  );
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    const detail = JSON.stringify(body).slice(0, 2_000);
    return { ok: false, output: "", error: `Gemini image generation HTTP ${response.status}: ${detail}` };
  }
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const generated: Array<{ bytes: Buffer; mime: string }> = [];
  const notes: string[] = [];
  for (const candidate of candidates) {
    const content = candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>).content : undefined;
    const candidateParts = content && typeof content === "object" ? (content as Record<string, unknown>).parts : undefined;
    if (!Array.isArray(candidateParts)) continue;
    for (const part of candidateParts) {
      if (!part || typeof part !== "object") continue;
      const obj = part as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text.trim()) notes.push(obj.text.trim());
      const inline = obj.inlineData && typeof obj.inlineData === "object" ? obj.inlineData as Record<string, unknown> : undefined;
      if (inline && typeof inline.data === "string") {
        generated.push({ bytes: Buffer.from(inline.data, "base64"), mime: String(inline.mimeType || "image/png") });
      }
    }
  }
  if (!generated.length) return { ok: false, output: "", error: `Gemini returned no image${notes.length ? `: ${notes.join(" ").slice(0, 500)}` : ""}` };
  const files = generated.map((item, index) => {
    const ext = mimeExtension(item.mime, "png");
    const target = outputPath(ctx.root, args.outputPath, defaultOutput("nano", ext), ext, index);
    writeGenerated(ctx, target, item.bytes);
    return { path: target.rel, mime: item.mime, bytes: item.bytes.length, sha256: crypto.createHash("sha256").update(item.bytes).digest("hex") };
  });
  return {
    ok: true,
    output: `generated ${files.length} Nano Banana image(s):\n${files.map((file) => `- ${file.path} (${file.mime}, ${file.bytes} bytes, sha256 ${file.sha256})`).join("\n")}\nInterpretation: these are workspace assets, not evidence that any enclosing document/page criterion is complete.${notes.length ? `\nModel note: ${notes.join(" ").slice(0, 1_000)}` : ""}`,
    data: { model, aspectRatio, imageSize, files, supplementaryAsset: true },
  };
}

function parseExtraInput(value: unknown): Record<string, unknown> {
  if (!value) return {};
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("extraInputJson must decode to one JSON object");
  return parsed as Record<string, unknown>;
}

function falInput(args: Record<string, unknown>, root: string): Record<string, unknown> {
  const input: Record<string, unknown> = { ...parseExtraInput(args.extraInputJson) };
  for (const key of ["prompt", "negative_prompt", "aspect_ratio", "resolution", "duration", "seed", "num_images", "fps", "generate_audio"]) {
    if (args[key] !== undefined && args[key] !== "") input[key] = args[key];
  }
  if (Array.isArray(args.referencePaths) && args.referencePaths.length) {
    const urls = args.referencePaths.slice(0, 8).map((item) => {
      const abs = resolveWithin(root, String(item));
      const bytes = fs.readFileSync(abs);
      if (bytes.length > 25 * 1024 * 1024) throw new Error(`reference file exceeds 25 MB: ${item}`);
      const ext = path.extname(abs).toLowerCase();
      const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
      return `data:${mime};base64,${bytes.toString("base64")}`;
    });
    if (input.image_url === undefined && input.image_urls === undefined) {
      if (urls.length === 1) input.image_url = urls[0];
      else input.image_urls = urls;
    }
  }
  return input;
}

function collectFalFiles(value: unknown, out: Array<{ url: string; mime?: string; name?: string }> = []): Array<{ url: string; mime?: string; name?: string }> {
  if (Array.isArray(value)) {
    for (const item of value) collectFalFiles(item, out);
  } else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.url === "string" && /^https:\/\//i.test(obj.url)) {
      out.push({ url: obj.url, mime: typeof obj.content_type === "string" ? obj.content_type : undefined, name: typeof obj.file_name === "string" ? obj.file_name : undefined });
    } else {
      for (const child of Object.values(obj)) collectFalFiles(child, out);
    }
  }
  return out;
}

async function falGenerate(args: Record<string, unknown>, ctx: ToolContext, key: string): Promise<ToolResult> {
  const model = String(args.model || "").trim();
  if (!/^[a-zA-Z0-9._/-]{3,180}$/.test(model) || model.includes("..")) return { ok: false, output: "", error: "valid fal model endpoint is required (for example fal-ai/ltx-2.3/text-to-video)" };
  const input = falInput(args, ctx.root);
  if (typeof input.prompt === "string") input.prompt = `${mediaContract()}\n\nAsset request:\n${input.prompt}`;
  const submitted = await fetch(`https://queue.fal.run/${model}`, {
    method: "POST", headers: { authorization: `Key ${key}`, "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.any([ctx.signal || new AbortController().signal, AbortSignal.timeout(60_000)]),
  });
  const receipt = await submitted.json().catch(() => ({})) as Record<string, unknown>;
  if (!submitted.ok) return { ok: false, output: "", error: `fal submit HTTP ${submitted.status}: ${JSON.stringify(receipt).slice(0, 2_000)}` };
  const statusUrl = String(receipt.status_url || "");
  const responseUrl = String(receipt.response_url || "");
  if (!/^https:\/\/[^/]*fal\.run\//i.test(statusUrl) || !/^https:\/\/[^/]*fal\.run\//i.test(responseUrl)) {
    return { ok: false, output: "", error: "fal response omitted trusted queue status/result URLs" };
  }
  const deadline = Date.now() + 12 * 60_000;
  let status = "IN_QUEUE";
  while (Date.now() < deadline) {
    if (ctx.signal?.aborted) throw new Error("fal generation cancelled");
    const poll = await fetch(statusUrl, { headers: { authorization: `Key ${key}` }, signal: AbortSignal.timeout(30_000) });
    const state = await poll.json().catch(() => ({})) as Record<string, unknown>;
    if (!poll.ok) return { ok: false, output: "", error: `fal status HTTP ${poll.status}: ${JSON.stringify(state).slice(0, 1_000)}` };
    status = String(state.status || status).toUpperCase();
    if (status === "COMPLETED") break;
    if (["FAILED", "CANCELLED"].includes(status)) return { ok: false, output: "", error: `fal request ${status.toLowerCase()}: ${JSON.stringify(state).slice(0, 1_000)}` };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 1_500);
      ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("fal generation cancelled")); }, { once: true });
    });
  }
  if (status !== "COMPLETED") return { ok: false, output: "", error: "fal request timed out after 12 minutes; the provider request may still be visible in the fal dashboard" };
  const completed = await fetch(responseUrl, { headers: { authorization: `Key ${key}` }, signal: AbortSignal.timeout(60_000) });
  const result = await completed.json().catch(() => ({})) as Record<string, unknown>;
  if (!completed.ok) return { ok: false, output: "", error: `fal result HTTP ${completed.status}: ${JSON.stringify(result).slice(0, 2_000)}` };
  const assets = collectFalFiles(result).slice(0, 16);
  if (!assets.length) return { ok: false, output: "", error: `fal completed without a downloadable asset: ${JSON.stringify(result).slice(0, 1_500)}` };
  const files: Array<{ path: string; mime: string; bytes: number; sha256: string; sourceUrl: string }> = [];
  for (const [index, asset] of assets.entries()) {
    const remote = await fetch(asset.url, { signal: AbortSignal.any([ctx.signal || new AbortController().signal, AbortSignal.timeout(180_000)]) });
    if (!remote.ok) throw new Error(`fal asset download HTTP ${remote.status}`);
    const mime = asset.mime || remote.headers.get("content-type") || (String(args.mediaKind) === "video" ? "video/mp4" : "image/png");
    const fallbackExt = String(args.mediaKind) === "video" ? "mp4" : "png";
    const ext = mimeExtension(mime, path.extname(asset.name || "").slice(1) || fallbackExt);
    const bytes = Buffer.from(await remote.arrayBuffer());
    const target = outputPath(ctx.root, args.outputPath, defaultOutput("fal", ext), ext, index);
    writeGenerated(ctx, target, bytes);
    files.push({ path: target.rel, mime, bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), sourceUrl: asset.url });
  }
  return {
    ok: true,
    output: `fal request ${String(receipt.request_id || "completed")} produced ${files.length} workspace asset(s):\n${files.map((file) => `- ${file.path} (${file.mime}, ${file.bytes} bytes, sha256 ${file.sha256})`).join("\n")}\nInterpretation: these are supplementary assets, not evidence that any enclosing document/page criterion is complete.`,
    data: { requestId: receipt.request_id, model, files, supplementaryAsset: true },
  };
}

export function registerGeneratedMediaTools(registry: Registry, options: GeneratedMediaToolOptions): void {
  registry.register({
    name: "nano_banana_generate",
    description: `${mediaContract()} Generate or edit high-quality images with the user's stored Gemini key. Use referencePaths for workspace images; output is written inside the active workspace.`,
    parameters: { type: "object", properties: {
      prompt: { type: "string", description: "complete visual direction: subject, composition, style, lighting, constraints, and desired exclusions" },
      model: { type: "string", enum: [...NANO_MODELS], description: "default gemini-3.1-flash-image; choose gemini-3-pro-image for the hardest professional asset work" },
      aspectRatio: { type: "string", enum: ASPECTS }, imageSize: { type: "string", enum: IMAGE_SIZES },
      referencePaths: { type: "array", items: { type: "string" }, description: "project-relative input images for editing/style/identity reference" },
      outputPath: { type: "string", description: "optional project-relative destination; multiple outputs receive numeric suffixes" },
    }, required: ["prompt"] },
    availability: () => !!options.getGeminiApiKey(),
    handler: (args, ctx) => nanoGenerate(args, ctx, options.getGeminiApiKey() || ""),
    toolsets: ["web", "fs"], mutates: true, batchMutationKey: "outputPath", tier: "network",
    semantics: { purpose: "Generate or edit a supplementary workspace image through Gemini Nano Banana.", prerequisites: ["explicit @nano-banana mention or NANO toggle", "stored Gemini API key"], authority: ["read", "workspace-write", "network"], evidenceType: ["render", "tool"], sideEffects: ["network", "workspace-mutation"], resultShape: "workspace image path(s), MIME/byte/hash receipts, model controls, and stable evidenceRef" },
  });
  registry.register({
    name: "fal_media_generate",
    description: `${mediaContract()} Run an explicitly chosen fal.ai image or video endpoint. Common fields are typed; extraInputJson carries endpoint-specific settings. Downloads returned assets into the active workspace.`,
    parameters: { type: "object", properties: {
      model: { type: "string", description: "exact fal model endpoint, e.g. fal-ai/ltx-2.3/text-to-video" },
      mediaKind: { type: "string", enum: ["image", "video"] }, prompt: { type: "string" }, negative_prompt: { type: "string" },
      aspect_ratio: { type: "string" }, resolution: { type: "string" }, duration: { type: "number" }, seed: { type: "integer" },
      num_images: { type: "integer" }, fps: { type: "number" }, generate_audio: { type: "boolean" },
      referencePaths: { type: "array", items: { type: "string" }, description: "project-relative images supplied as data URIs; one maps to image_url, several to image_urls unless extraInputJson sets those fields" },
      extraInputJson: { type: "string", description: "optional endpoint-specific JSON object; typed common fields above override keys with the same name" },
      outputPath: { type: "string", description: "optional project-relative destination stem" },
    }, required: ["model", "mediaKind"] },
    availability: () => !!options.getFalApiKey(),
    handler: (args, ctx) => falGenerate(args, ctx, options.getFalApiKey() || ""),
    toolsets: ["web", "fs"], mutates: true, batchMutationKey: "outputPath", tier: "network",
    semantics: { purpose: "Generate supplementary image/video assets through a user-selected fal.ai endpoint and save them in the workspace.", prerequisites: ["explicit @fal-media mention or FAL toggle", "stored fal.ai API key", "endpoint-specific required inputs"], authority: ["read", "workspace-write", "network"], evidenceType: ["render", "tool"], sideEffects: ["network", "workspace-mutation"], resultShape: "fal request ID plus workspace asset path(s), MIME/byte/hash receipts, and stable evidenceRef" },
  });
}

/**
 * VISUAL EVIDENCE PASS — one vision-capable model call that turns selected baseline
 * images into transferable craft notes for the portable QUALITY survey.
 *
 * Owner request (2026-12-14): "i also think we need to see some of the images and stuff
 * if presented because this can by style referenced later so we can talk about visuals
 * in our actual style?? but without future build defaulting into the template bs like
 * before".
 *
 * The images are EVIDENCE, never a style/template to copy. The pass:
 *  - only runs when the provider advertises `capabilities().vision === true`;
 *  - reads png/jpg/webp files that are non-empty and within the byte cap, skips the
 *    rest (missing/unreadable/empty/oversized) without failing the survey;
 *  - sends ONE `provider.chat` call with the images as user-message attachments, no
 *    tools, a bounded timeout and a hard output-note cap;
 *  - never throws: any failure becomes `{ ok: false, reason }` so the caller can skip
 *    the visual pass and record an honest `imagePass`/`imageNote` in the report.
 *
 * Node-testable (fs + provider contract only; no Electron, no network of its own).
 */

import * as fs from "fs";
import * as path from "path";
import type { ChatImageAttachment, ChatMessage, ChatOpts, Provider, ToolSpec } from "../providers/types";
import { imageMimeForPath, MAX_IMAGE_BYTES } from "./baseline-sampling";

/** One image candidate with its absolute path for reading. Never persisted with pixels. */
export interface DistillImage {
  rel: string;
  abs: string;
  bytes: number;
  mime: string;
}

/** Hard cap on the returned visual notes (chars) so the survey prompt stays bounded. */
export const VISION_NOTE_CAP = 6000;

/** Default chat timeout (ms) for the single visual evidence call. */
const DEFAULT_VISION_TIMEOUT_MS = 150_000;

/** Result of the visual evidence pass. Never throws; `reason` explains a skip/failure. */
export interface VisionSurveyResult {
  ok: boolean;
  notes: string;
  usedModel: boolean;
  imagesSent: string[];
  reason?: string;
}

const VISION_SYSTEM_PROMPT = [
  "You are the VISUAL EVIDENCE pass of a portable QUALITY survey.",
  "You are shown images that were present in a baseline corpus. They are evidence of observable visual craft decisions — NOT a style, font, colour palette, layout, brand or template to copy.",
  "Describe ONLY what is observable in the images themselves: composition and focal hierarchy; typography roles and hierarchy; colour role discipline and contrast; spacing and density; imagery and illustration treatment; visible state or interaction cues; and what reads as intentional versus generic.",
  "Translate each observation into a transferable outcome and a criterion a reviewer can verify without seeing these images, and name the failure mode that criterion avoids.",
  "These images are evidence of craft, NOT a style/font/colour/layout/template to copy. Do not name brands, libraries, frameworks, sites, products, typefaces, colour hex values or pixel sizes.",
  "Style-specific choices (palette, typeface, layout, imagery treatment) are corpus-specific examples, never requirements; another brief may legitimately choose a different visual language.",
  "A still cannot prove interaction or behaviour: stills cannot prove hover, focus, loading, error, motion, scroll or flow states. Say only what the visible state shows.",
  "Do not include file paths, image names, identifiers, component names or project names. Do not describe the domain or product content.",
  "Output plain text bullets only (at most ~12 bullets), each one sentence: the observable craft decision → the portable criterion or outcome it evidences → the failure mode it avoids. No JSON, no tables, no markdown headings.",
].join("\n");

function buildUserPrompt(imagesSent: string[]): string {
  const lines: string[] = [`Images shown: ${imagesSent.length}`];
  imagesSent.forEach((rel, index) => {
    lines.push(`- image ${index + 1}: ${rel}`);
  });
  lines.push(
    "",
    "Survey these images for transferable visual craft evidence. Describe only what the pixels show, translate it into verifiable quality criteria and failure modes, and treat every image as evidence of craft — never a style, font, colour, layout or template to copy. Remember: stills cannot prove interaction or behaviour.",
  );
  return lines.join("\n");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error ?? "");
  return text || "vision survey failed";
}

/**
 * True only when the provider explicitly advertises vision support. A provider whose
 * `capabilities()` throws or omits `vision` is treated as non-vision (the visual pass
 * is optional and must never break the text survey).
 */
export function providerSupportsVision(provider: Provider): boolean {
  try {
    if (!provider || typeof provider.capabilities !== "function") return false;
    return provider.capabilities()?.vision === true;
  } catch {
    return false;
  }
}

/**
 * Run the one-call visual evidence survey over the selected baseline images.
 *
 * Success: `{ ok: true, notes: <trimmed, capped>, usedModel: true, imagesSent }`.
 * No images → `reason: "no images selected"`.
 * Non-vision provider → `reason: "provider does not advertise vision"`.
 * Nothing readable → `reason: "no readable images"`.
 * Empty model response → `reason: "empty vision notes"` (usedModel true: the call ran).
 * Any thrown provider/transport error → `{ ok: false, notes: "", usedModel: false,
 * imagesSent, reason: error.message }`; this function never rejects.
 */
export async function surveyBaselineImages(opts: {
  provider: Provider;
  images: DistillImage[];
  timeoutMs?: number;
}): Promise<VisionSurveyResult> {
  const imagesSent: string[] = [];
  try {
    const images = Array.isArray(opts?.images) ? opts.images : [];
    if (!images.length) {
      return { ok: false, notes: "", usedModel: false, imagesSent: [], reason: "no images selected" };
    }
    if (!providerSupportsVision(opts?.provider)) {
      return {
        ok: false,
        notes: "",
        usedModel: false,
        imagesSent: [],
        reason: "provider does not advertise vision",
      };
    }

    const requested = opts.timeoutMs;
    const timeoutMs =
      typeof requested === "number" && Number.isFinite(requested) && requested > 0
        ? Math.min(Math.floor(requested), 2_000_000_000)
        : DEFAULT_VISION_TIMEOUT_MS;

    const attachments: ChatImageAttachment[] = [];
    for (const image of images) {
      if (!image || typeof image.rel !== "string" || typeof image.abs !== "string") continue;
      const rel = image.rel;
      const abs = image.abs;
      if (!rel || !abs) continue;
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) continue;
        const bytes = fs.readFileSync(abs);
        if (!bytes || bytes.length <= 0 || bytes.length > MAX_IMAGE_BYTES) continue;
        const mime =
          typeof image.mime === "string" && image.mime.trim()
            ? image.mime.trim()
            : imageMimeForPath(rel);
        if (!mime) continue;
        attachments.push({
          mime,
          data: bytes.toString("base64"),
          name: path.basename(rel),
        });
        imagesSent.push(rel);
      } catch {
        // Missing/unreadable image: skip it and keep surveying the readable ones.
      }
    }
    if (!imagesSent.length) {
      return { ok: false, notes: "", usedModel: false, imagesSent: [], reason: "no readable images" };
    }

    const messages: ChatMessage[] = [
      { role: "system", content: VISION_SYSTEM_PROMPT },
      {
        role: "user",
        content: buildUserPrompt(imagesSent),
        attachments,
      },
    ];
    const tools: ToolSpec[] = [];
    const chatOpts: ChatOpts = {
      timeoutMs,
      signal: AbortSignal.timeout(timeoutMs + 5_000),
      /**
       * 16384, not 4096. MEASURED on the real corpus with deepseek-v4-flash (2026-12-14): a
       * 6-image survey at maxTokens 4096 returned EMPTY text after 32s because the model's
       * reasoning tokens consumed the whole budget (the same prompt + one image returned 751
       * chars of bullets at 8192 and 547 chars at 16384). Output notes are still capped at
       * VISION_NOTE_CAP, so the larger ceiling only lets the reasoning finish.
       */
      maxTokens: 16_384,
    };
    const result = await opts.provider.chat(messages, tools, chatOpts);
    const notes = String(result?.text ?? "")
      .trim()
      .slice(0, VISION_NOTE_CAP);
    if (!notes) {
      return {
        ok: false,
        notes: "",
        usedModel: true,
        imagesSent,
        reason: "empty vision notes",
      };
    }
    return { ok: true, notes, usedModel: true, imagesSent };
  } catch (error) {
    return {
      ok: false,
      notes: "",
      usedModel: false,
      imagesSent,
      reason: errorMessage(error),
    };
  }
}

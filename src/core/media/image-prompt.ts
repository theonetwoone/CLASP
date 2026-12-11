// Image → layered image-prompt distillation (detail by capsule band).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChatImageAttachment, Provider } from "../providers/types";
import { downscaleImageFileForVision } from "./image-resize";

export interface LayeredImagePrompt {
  /** B0 cue — shortest trigger phrase for when this visual applies. */
  B0_cue: string;
  /** B1 grasp — one-sentence essence / decision. */
  B1_grasp: string;
  /** B2 enact — detailed reconstructable image prompt (composition, light, type, palette). */
  B2_enact_prompt: string;
  /** Optional formal atoms (hex, ratios) when present. */
  E_exact?: string;
}

const LAYER_SYSTEM = [
  "You analyze one image and distill it into a layered IMAGE PROMPT capsule.",
  "Return ONLY JSON:",
  '{"B0_cue":"...","B1_grasp":"...","B2_enact_prompt":"...","E_exact":"...optional..."}',
  "",
  "Detail by layer (variated — do not repeat the same paragraph three times):",
  "- B0_cue: ≤12 words — when this visual/memory should fire",
  "- B1_grasp: 1–2 sentences — what you can now decide/reproduce at a glance",
  "- B2_enact_prompt: a full image-generation / recreation prompt — subject, composition,",
  "  camera/framing, lighting, materials, typography if any, palette (hex if clear), mood,",
  "  negative space, and craft tells. Dense enough to recreate without the pixels.",
  "- E_exact: only formulas, hex codes, counts, or quotes that need precision; else omit",
  "Anchor will be the file path — never claim to store pixels as knowledge.",
].join("\n");

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function analyzeImageToLayeredPrompt(
  provider: Provider,
  absPath: string,
  goal?: string,
): Promise<LayeredImagePrompt> {
  if (!provider.capabilities().vision) {
    throw new Error(
      "image distillation needs a vision-capable provider — enable vision in SETUP",
    );
  }
  if (!fs.existsSync(absPath)) throw new Error(`image not found: ${absPath}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-vision-"));
  let scaledPath = absPath;
  let mime = "image/jpeg";
  try {
    const scaled = await downscaleImageFileForVision(absPath, work);
    scaledPath = scaled.path;
    mime = scaled.mime;
  } catch (err) {
    fs.rmSync(work, { recursive: true, force: true });
    throw new Error(
      `vision downscale to 512px failed (${err instanceof Error ? err.message : String(err)}). ` +
        "Install ffmpeg (same as video ingest) so images are resized before vision.",
    );
  }
  try {
    const data = fs.readFileSync(scaledPath).toString("base64");
    const att: ChatImageAttachment = {
      mime,
      data,
      name: path.basename(absPath),
    };
    const user =
      (goal ? `Goal: ${goal}\n` : "") +
      `Distill this image into layered B0/B1/B2 image-prompt JSON. Path: ${absPath} ` +
      `(vision payload resized to max 512px).`;
    const result = await provider.chat(
      [
        { role: "system", content: LAYER_SYSTEM },
        { role: "user", content: user, attachments: [att] },
      ],
      [],
      { maxTokens: 1200 },
    );
    const parsed = parseJsonObject(result.text || "");
    if (!parsed) {
      throw new Error(
        "vision model did not return valid layered JSON — retry or check the model",
      );
    }
    const B0 = String(parsed.B0_cue ?? parsed.B0 ?? "").trim();
    const B1 = String(parsed.B1_grasp ?? parsed.B1 ?? "").trim();
    const B2 = String(parsed.B2_enact_prompt ?? parsed.B2 ?? "").trim();
    if (!B0 || !B1 || !B2) {
      throw new Error("layered image prompt missing B0/B1/B2 fields");
    }
    const E = String(parsed.E_exact ?? parsed.E ?? "").trim();
    return { B0_cue: B0, B1_grasp: B1, B2_enact_prompt: B2, ...(E ? { E_exact: E } : {}) };
  } finally {
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Render layered prompt into ingest brief body (+ store hints). */
export function renderImagePromptBrief(
  absPath: string,
  layered: LayeredImagePrompt,
): string {
  return [
    `IMAGE: ${absPath}`,
    "",
    "## Layered image prompt (capsule bands)",
    "Store as memory_write kind=concept (or skill if it's a reproducible craft recipe).",
    "trigger=B0 · essence=B1 · procedure=B2 image prompt · evidence=path only.",
    "",
    `### B0 Cue`,
    layered.B0_cue,
    "",
    `### B1 Grasp`,
    layered.B1_grasp,
    "",
    `### B2 Enact (image prompt)`,
    layered.B2_enact_prompt,
    "",
    layered.E_exact ? `### E Exact\n${layered.E_exact}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

/**
 * Sample up to `limit` evenly spaced frames from a list and analyze each.
 * Failures on individual frames are recorded; at least one success required if any frames.
 */
export async function analyzeFrameSamples(
  provider: Provider,
  framePaths: string[],
  limit = 8,
  goal?: string,
): Promise<Array<{ path: string; layered: LayeredImagePrompt }>> {
  if (!framePaths.length) return [];
  if (!provider.capabilities().vision) {
    return [];
  }
  const n = Math.min(limit, framePaths.length);
  const idxs: number[] = [];
  if (n === 1) idxs.push(0);
  else {
    for (let i = 0; i < n; i++) {
      idxs.push(Math.round((i * (framePaths.length - 1)) / (n - 1)));
    }
  }
  const unique = [...new Set(idxs)];
  const out: Array<{ path: string; layered: LayeredImagePrompt }> = [];
  for (const i of unique) {
    const p = framePaths[i];
    try {
      const layered = await analyzeImageToLayeredPrompt(provider, p, goal);
      out.push({ path: p, layered });
    } catch {
      /* skip failed frame; others may succeed */
    }
  }
  return out;
}

// Persist / look up vision-distilled layered image prompts by content hash.
// Used so media capsules can prefer real B2 when ingest already ran vision.

import * as fs from "fs";
import * as path from "path";
import type { LayeredImagePrompt } from "./image-prompt";
import { hashFile } from "./processed-registry";

function cacheDir(projectRoot: string): string {
  return path.join(projectRoot, ".clasp", "image-prompts");
}

export function layeredPromptPath(projectRoot: string, contentHash: string): string {
  return path.join(cacheDir(projectRoot), `${contentHash.slice(0, 64)}.json`);
}

export function saveLayeredPrompt(
  projectRoot: string,
  absPath: string,
  layered: LayeredImagePrompt,
): string | null {
  const hash = hashFile(absPath);
  if (!hash) return null;
  const dir = cacheDir(projectRoot);
  fs.mkdirSync(dir, { recursive: true });
  const out = layeredPromptPath(projectRoot, hash);
  fs.writeFileSync(
    out,
    JSON.stringify(
      {
        version: 1,
        sourcePath: path.resolve(absPath),
        contentHash: hash,
        at: Date.now(),
        layered,
      },
      null,
      2,
    ),
  );
  return out;
}

export function loadLayeredPromptByHash(
  projectRoot: string,
  contentHash: string,
): LayeredImagePrompt | null {
  if (!contentHash) return null;
  try {
    const raw = JSON.parse(
      fs.readFileSync(layeredPromptPath(projectRoot, contentHash), "utf8"),
    ) as { layered?: LayeredImagePrompt };
    const L = raw.layered;
    if (
      L &&
      String(L.B0_cue || "").trim() &&
      String(L.B1_grasp || "").trim() &&
      String(L.B2_enact_prompt || "").trim()
    ) {
      return L;
    }
  } catch {
    /* missing / corrupt — no silent invent */
  }
  return null;
}

/** Prefer disk cache keyed by file content hash (from ingest vision or prior distill). */
export function findLayeredPromptForPath(
  projectRoot: string,
  absPath: string,
): LayeredImagePrompt | null {
  const hash = hashFile(absPath);
  if (!hash) return null;
  return loadLayeredPromptByHash(projectRoot, hash);
}

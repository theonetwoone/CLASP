// Attachment → media reconstruction capsules (paper §7.4).
// Only vision-distilled layers are seeded. The legacy deterministic path-only
// draft remains readable for migration/audit but is not active knowledge.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  Capsule,
  newCapsuleId,
  normalizeCapsule,
} from "./capsule";
import { checksumAtom, ExactAtom } from "./exact";
import { MemoryBackend } from "./store";
import type { LayeredImagePrompt } from "../media/image-prompt";
import { findLayeredPromptForPath } from "../media/layered-cache";

export interface AttachmentMediaSeed {
  /** Absolute or project-relative path to the image. */
  filePath: string;
  /** Optional clasp-attach tag. */
  tag?: string;
  /** Optional vision-distilled layers. */
  layered?: LayeredImagePrompt;
}

function fileChecksum(abs: string): string {
  try {
    const buf = fs.readFileSync(abs);
    return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  } catch {
    return checksumAtom(abs);
  }
}

/**
 * Draft a media capsule: claim + geometry/attention program in B2, anchors in E.
 */
export function draftAttachmentMediaCapsule(seed: AttachmentMediaSeed): Capsule {
  const abs = path.resolve(seed.filePath);
  const base = path.basename(abs);
  const tag = (seed.tag || base).replace(/\s+/g, " ").trim();
  const chk = fileChecksum(abs);
  const layered = seed.layered;

  const trigger =
    layered?.B0_cue?.trim() ||
    `clone attached website screenshot clasp-attach ${tag} reference composition recreate`;
  const essence =
    layered?.B1_grasp?.trim() ||
    "Attachments are ground truth for clone/compose — recreate composition, hierarchy, palette, and centerpiece; never use the screenshot file as the hero image.";
  const procedure =
    layered?.B2_enact_prompt?.trim() ||
    [
      "1. Vision-read: sections, type hierarchy, palette, motion, what sits on screen.",
      "2. Map geometry: dominant plane, margins, focal mass, scroll rhythm.",
      "3. Attention program: hero → secondary → proof; match craft tells without stock CDN collage.",
      "4. Recreate the centerpiece (canvas/WebGL/SVG) — do not paste clasp-attach-* as the sculpture.",
    ].join("\n");

  const exactAtoms: ExactAtom[] = [
    {
      kind: "source_anchor",
      value: `sha256:${chk}`,
      label: tag,
      checksum: chk,
      sourceRef: tag,
    },
    {
      kind: "checksum",
      value: chk,
      label: "attachment-bytes",
      checksum: chk,
      sourceRef: tag,
    },
  ];
  if (layered?.E_exact?.trim()) {
    exactAtoms.push({
      kind: "constant",
      value: layered.E_exact.trim(),
      label: "vision_exact",
      checksum: checksumAtom(layered.E_exact.trim()),
      sourceRef: tag,
    });
  }

  return normalizeCapsule({
    id: newCapsuleId(),
    kind: "memory",
    title: layered
      ? `Media anchor: ${tag}`
      : `Media anchor (path only — vision distill optional): ${tag}`,
    trigger,
    essence: layered
      ? essence
      : "Path/checksum anchor only — pixels stay on disk. Recreate from attachments as ground truth; run vision distill later to enrich B2. Never use the screenshot file as the hero image.",
    procedure,
    context: "",
    experience: "",
    evidence: `attachment:${tag} · sha256:${chk}`,
    baseDependencies: [],
    relatedIds: [],
    confidence: layered ? 0.75 : 0.55,
    uses: 0,
    wins: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: "pending",
    sourceSchema: "procedure",
    role: "claim",
    sourceHash: chk,
    reconstructionContract: {
      receiver: "peer_agent",
      taskFamilies: ["compose", "execute"],
      promisedGrades: ["R0", "R1", "R2", "R4"],
      risk: "medium",
      note: "attachment media capsule — E holds checksum; pixels stay in A/files",
    },
    exactAtoms,
    b2: {
      shape: "procedure",
      body: procedure,
      steps: procedure
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim())
        .filter(Boolean),
      calibration: {
        source_supported: ["attachment bytes checksummed", "pixels remain on disk"],
        unresolved: ["full vision geometry until layered distill runs"],
      },
    },
  });
}

/**
 * Seed pending media capsules for attachments not already anchored in memory.
 * When projectRoot is set, prefers a real layered prompt from `.clasp/image-prompts/`
 * (written by vision ingest) — never invents layers.
 */
export function seedAttachmentMediaCapsules(
  store: MemoryBackend,
  seeds: AttachmentMediaSeed[],
  opts?: { projectRoot?: string; requireLayered?: boolean },
): { ids: string[]; created: number } {
  const ids: string[] = [];
  let created = 0;
  const root = opts?.projectRoot;
  for (const seed of seeds) {
    const abs = path.resolve(seed.filePath);
    const chk = fileChecksum(abs);
    const already = store.all().some((c) => {
      if (c.sourceHash === chk) return true;
      if (
        (c.exactAtoms || []).some(
          (a) =>
            a.checksum === chk ||
            a.value === abs ||
            a.value === `sha256:${chk}` ||
            a.value === chk,
        )
      ) {
        return true;
      }
      return String(c.evidence || "").includes(path.basename(abs)) ||
        String(c.evidence || "").includes(`sha256:${chk}`);
    });
    if (already) continue;
    let layered = seed.layered;
    if (!layered && root) {
      layered = findLayeredPromptForPath(root, abs) || undefined;
    }
    // Ingest attachments are evidence, not automatically meaningful memory.
    // A generic checksum/path fallback teaches no visual knowledge and can
    // poison later retrieval; only seed when vision produced real layers.
    if (!layered) continue;
    const draft = draftAttachmentMediaCapsule({ ...seed, filePath: abs, layered });
    const id = store.upsert(draft);
    ids.push(id);
    created += 1;
  }
  return { ids, created };
}

// A plane — archive lineage. Never default-served (not even on audit unless asked).
// Holds source refs, discarded spans + reasons, compile trace, approval history, prior versions.

import * as fs from "fs";
import * as path from "path";

export interface ArchiveDiscarded {
  summary: string;
  reason: string;
}

export interface ArchiveApproval {
  at: number;
  status: "approved" | "rejected" | "pending";
  by?: string;
  note?: string;
}

export interface CapsuleArchive {
  capsuleId: string;
  sourceRefs: string[];
  discarded: ArchiveDiscarded[];
  compileTrace: string[];
  approvals: ArchiveApproval[];
  priorVersions: Array<{ at: number; snapshot: Record<string, unknown> }>;
  updatedAt: number;
}

function archiveDir(root: string): string {
  return path.join(root, ".clasp", "archive");
}

function fileFor(root: string, capsuleId: string): string {
  return path.join(archiveDir(root), `${capsuleId}.json`);
}

export function loadArchive(root: string, capsuleId: string): CapsuleArchive | null {
  try {
    return JSON.parse(fs.readFileSync(fileFor(root, capsuleId), "utf8")) as CapsuleArchive;
  } catch {
    return null;
  }
}

export function saveArchive(root: string, archive: CapsuleArchive): void {
  fs.mkdirSync(archiveDir(root), { recursive: true });
  const file = fileFor(root, archive.capsuleId);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(archive, null, 2));
  fs.renameSync(tmp, file);
}

export function emptyArchive(capsuleId: string): CapsuleArchive {
  return {
    capsuleId,
    sourceRefs: [],
    discarded: [],
    compileTrace: [],
    approvals: [],
    priorVersions: [],
    updatedAt: Date.now(),
  };
}

/** Append lineage without ever putting A into the hot serve path. */
export function appendArchiveLineage(
  root: string,
  capsuleId: string,
  patch: Partial<
    Pick<CapsuleArchive, "sourceRefs" | "discarded" | "compileTrace" | "approvals">
  > & { priorSnapshot?: Record<string, unknown> },
): CapsuleArchive {
  const cur = loadArchive(root, capsuleId) ?? emptyArchive(capsuleId);
  if (patch.sourceRefs?.length) {
    cur.sourceRefs = [...new Set([...cur.sourceRefs, ...patch.sourceRefs])];
  }
  if (patch.discarded?.length) cur.discarded.push(...patch.discarded);
  if (patch.compileTrace?.length) cur.compileTrace.push(...patch.compileTrace);
  if (patch.approvals?.length) cur.approvals.push(...patch.approvals);
  if (patch.priorSnapshot) {
    cur.priorVersions.push({ at: Date.now(), snapshot: patch.priorSnapshot });
    // Cap history
    if (cur.priorVersions.length > 12) {
      cur.priorVersions = cur.priorVersions.slice(-12);
    }
  }
  cur.updatedAt = Date.now();
  saveArchive(root, cur);
  return cur;
}

/**
 * Explicit A-plane fetch for humans/tools — never called from serveField default path.
 */
export function serveArchive(root: string, capsuleId: string): string {
  const a = loadArchive(root, capsuleId);
  if (!a) return "";
  const lines = [
    `### Archive [${capsuleId}] (A plane — not default-served)`,
    a.sourceRefs.length ? `- sourceRefs: ${a.sourceRefs.join("; ")}` : null,
    a.discarded.length
      ? `- discarded: ${a.discarded.map((d) => `${d.summary} (${d.reason})`).join("; ")}`
      : null,
    a.compileTrace.length ? `- compileTrace: ${a.compileTrace.slice(-8).join(" → ")}` : null,
    a.approvals.length
      ? `- approvals: ${a.approvals.map((x) => `${x.status}@${x.at}`).join(", ")}`
      : null,
    a.priorVersions.length ? `- priorVersions: ${a.priorVersions.length}` : null,
  ].filter(Boolean);
  return lines.join("\n");
}

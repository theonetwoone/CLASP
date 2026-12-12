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

/**
 * Capsule ids are also file names. A bundle is an untrusted interchange file, so
 * never let its archive ids traverse out of .clasp/archive or address arbitrary
 * JSON on disk.
 */
export function isSafeArchiveId(capsuleId: unknown): capsuleId is string {
  const id = String(capsuleId ?? "");
  return (
    id.length > 0 &&
    id.length <= 200 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id) &&
    !id.includes("..")
  );
}

/** Normalize a parsed archive before it can reach append/save paths. */
export function normalizeArchive(raw: unknown, capsuleId?: string): CapsuleArchive | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = String(capsuleId ?? value.capsuleId ?? "");
  if (!isSafeArchiveId(id)) return null;
  const array = <T>(input: unknown): T[] => (Array.isArray(input) ? (input as T[]) : []);
  return {
    capsuleId: id,
    sourceRefs: array<string>(value.sourceRefs).map(String).filter(Boolean),
    discarded: array<ArchiveDiscarded>(value.discarded),
    compileTrace: array<string>(value.compileTrace).map(String).filter(Boolean),
    approvals: array<ArchiveApproval>(value.approvals),
    priorVersions: array<{ at: number; snapshot: Record<string, unknown> }>(value.priorVersions)
      .filter((item) => item && typeof item === "object" && item.snapshot && typeof item.snapshot === "object"),
    updatedAt: Number(value.updatedAt) || Date.now(),
  };
}

function fileFor(root: string, capsuleId: string): string {
  if (!isSafeArchiveId(capsuleId)) throw new Error(`unsafe capsule archive id: ${capsuleId}`);
  return path.join(archiveDir(root), `${capsuleId}.json`);
}

export function loadArchive(root: string, capsuleId: string): CapsuleArchive | null {
  if (!isSafeArchiveId(capsuleId)) return null;
  try {
    return normalizeArchive(JSON.parse(fs.readFileSync(fileFor(root, capsuleId), "utf8")), capsuleId);
  } catch {
    return null;
  }
}

export function saveArchive(root: string, archive: CapsuleArchive): void {
  const normalized = normalizeArchive(archive, archive?.capsuleId);
  if (!normalized) throw new Error("refusing to save a malformed capsule archive");
  fs.mkdirSync(archiveDir(root), { recursive: true });
  const file = fileFor(root, normalized.capsuleId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2));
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

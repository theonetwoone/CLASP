/**
 * Portable capsule bundle v1.
 *
 * This is the self-contained interchange form for capsule knowledge:
 *   - canonical capsules (all B0-B3/E/A references, relationships, receipts);
 *   - the A-plane archive records for those capsule ids;
 *   - a checksummed manifest that identifies the bundle.
 *
 * It intentionally does NOT replace memory.json / SQLite. Those remain the
 * working store. The bundle is additive: import merges by exact capsule id and
 * still goes through the normal store/upsert and coalition reconciliation.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { Capsule } from "./capsule";
import type { CapsuleArchive } from "./archive";
import { isSafeArchiveId, loadArchive, normalizeArchive } from "./archive";

export const PORTABLE_CAPSULE_SCHEMA = "clasp.capsules/v1";
export const PORTABLE_CAPSULE_EXT = ".clasp-capsules.json";

export interface PortableCapsuleBundle {
  schema: typeof PORTABLE_CAPSULE_SCHEMA;
  exportedAt: number;
  scope: "project" | "global";
  capsules: Capsule[];
  archives: CapsuleArchive[];
  manifest: {
    capsuleCount: number;
    archiveCount: number;
    capsuleIds: string[];
    archiveIds: string[];
    digest: string;
    /** Archive source refs are pointers; source files are not embedded. */
    sourceArchives: "A-plane pointers included; source files external";
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function digestOf(scope: "project" | "global", capsules: Capsule[], archives: CapsuleArchive[]): string {
  return crypto
    .createHash("sha256")
    .update(stableStringify({ schema: PORTABLE_CAPSULE_SCHEMA, scope, capsules, archives }), "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function buildPortableCapsuleBundle(input: {
  scope: "project" | "global";
  capsules: Capsule[];
  archiveRoot: string;
}): PortableCapsuleBundle {
  const capsules = (input.capsules || [])
    .filter((capsule) => capsule && typeof capsule === "object" && typeof capsule.id === "string" && capsule.id.trim())
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));
  const archives: CapsuleArchive[] = [];
  for (const capsule of capsules) {
    const archive = loadArchive(input.archiveRoot, capsule.id);
    if (archive && isSafeArchiveId(archive.capsuleId)) archives.push(archive);
  }
  archives.sort((a, b) => a.capsuleId.localeCompare(b.capsuleId));
  const capsuleIds = capsules.map((capsule) => capsule.id);
  const archiveIds = archives.map((archive) => archive.capsuleId);
  return {
    schema: PORTABLE_CAPSULE_SCHEMA,
    exportedAt: Date.now(),
    scope: input.scope,
    capsules,
    archives,
    manifest: {
      capsuleCount: capsules.length,
      archiveCount: archives.length,
      capsuleIds,
      archiveIds,
      digest: digestOf(input.scope, capsules, archives),
      sourceArchives: "A-plane pointers included; source files external",
    },
  };
}

export function writePortableCapsuleBundle(
  destPath: string,
  bundle: PortableCapsuleBundle,
): { ok: true; path: string; count: number; archiveCount: number; digest: string } {
  const requested = String(destPath || "").trim();
  if (!requested) throw new Error("bundle destination path required");
  const dest = path.resolve(requested);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(bundle, null, 2), "utf8");
    fs.renameSync(tmp, dest);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
  }
  return {
    ok: true,
    path: dest,
    count: bundle.manifest.capsuleCount,
    archiveCount: bundle.manifest.archiveCount,
    digest: bundle.manifest.digest,
  };
}

export interface LoadedPortableCapsuleBundle {
  ok: true;
  bundle: PortableCapsuleBundle;
  legacy: false;
}

/**
 * Read a bundle and verify its manifest digest. Legacy memory.json is rejected
 * here with a clear message; callers keep the existing JSON import path for it.
 */
export function readPortableCapsuleBundle(srcPath: string): LoadedPortableCapsuleBundle {
  const src = path.resolve(String(srcPath || "").trim());
  if (!src || !fs.existsSync(src)) throw new Error(`capsule bundle not found: ${srcPath}`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(src, "utf8"));
  } catch (error) {
    throw new Error(`capsule bundle is not valid JSON: ${String(error)}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("capsule bundle must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== PORTABLE_CAPSULE_SCHEMA) {
    throw new Error(
      `not a portable capsule bundle (schema=${String(obj.schema || "missing")}); use IMPORT JSON for legacy memory.json`,
    );
  }
  if (!Array.isArray(obj.capsules)) throw new Error("capsule bundle capsules must be an array");
  if (!Array.isArray(obj.archives)) throw new Error("capsule bundle archives must be an array");
  const capsules = (obj.capsules as unknown[]).filter(
    (item): item is Capsule =>
      !!item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" &&
      !!(item as { id: string }).id.trim(),
  );
  if (capsules.length !== obj.capsules.length) {
    throw new Error("capsule bundle contains a malformed capsule entry");
  }
  const archives = (obj.archives as unknown[])
    .map((item) => normalizeArchive(item))
    .filter((item): item is CapsuleArchive => !!item);
  if (archives.length !== obj.archives.length) {
    throw new Error("capsule bundle contains a malformed or unsafe archive entry");
  }
  const manifest = obj.manifest as PortableCapsuleBundle["manifest"] | undefined;
  if (!manifest || typeof manifest !== "object") throw new Error("capsule bundle manifest missing");
  if (typeof manifest.digest !== "string" || !manifest.digest.trim()) {
    throw new Error("capsule bundle manifest has no digest");
  }
  const scope = obj.scope === "global" ? "global" : obj.scope === "project" ? "project" : null;
  if (!scope) throw new Error("capsule bundle scope must be project or global");
  const digest = digestOf(scope, capsules, archives);
  if (manifest.digest !== digest) {
    throw new Error("capsule bundle digest does not match its payload; refusing a damaged or edited import");
  }
  const ids = capsules.map((capsule) => capsule.id).sort();
  const archiveIds = archives.map((archive) => archive.capsuleId).sort();
  const manifestCapsuleIds = Array.isArray(manifest.capsuleIds) ? [...manifest.capsuleIds].map(String).sort() : [];
  const manifestArchiveIds = Array.isArray(manifest.archiveIds) ? [...manifest.archiveIds].map(String).sort() : [];
  if (Number(manifest.capsuleCount) !== capsules.length || Number(manifest.archiveCount) !== archives.length) {
    throw new Error("capsule bundle manifest count does not match its payload");
  }
  if (JSON.stringify(ids) !== JSON.stringify(manifestCapsuleIds)) {
    throw new Error("capsule bundle manifest capsule ids do not match its payload");
  }
  if (JSON.stringify(archiveIds) !== JSON.stringify(manifestArchiveIds)) {
    throw new Error("capsule bundle manifest archive ids do not match its payload");
  }
  return {
    ok: true,
    legacy: false,
    bundle: {
      schema: PORTABLE_CAPSULE_SCHEMA,
      exportedAt: Number(obj.exportedAt) || Date.now(),
      scope,
      capsules,
      archives,
      manifest: {
        capsuleCount: capsules.length,
        archiveCount: archives.length,
        capsuleIds: capsules.map((capsule) => capsule.id),
        archiveIds: archives.map((archive) => archive.capsuleId),
        digest,
        sourceArchives: "A-plane pointers included; source files external",
      },
    },
  };
}

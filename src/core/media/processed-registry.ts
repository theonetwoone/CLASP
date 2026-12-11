// Processed registry — log what was digested (capsules) or benchmarked (baseline).
// Skip unchanged sources; detect orphans when files leave the folder; remember
// per-item "keep" so we never ask again about those specific missing sources.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { forgetSkill, listSkills, skillRoots } from "../context/skills";
import { CapsuleStore, MergedCapsuleStore, openProjectMemoryStore } from "../memory/store";
import { capsuleStatus } from "../memory/capsule";

export type ProcessedKind = "ingest" | "baseline";

export interface ProcessedEntry {
  kind: ProcessedKind;
  /** Absolute normalized path of the source file (or folder root for aggregate). */
  sourcePath: string;
  /** Path relative to corpus root when known. */
  relPath?: string;
  contentHash: string;
  at: number;
  bytes?: number;
  /** Corpus root (baseline dir or ingest folder) this entry belongs to. */
  corpusRoot?: string;
  capsuleIds?: string[];
  skillNames?: string[];
  proposalIds?: string[];
  note?: string;
}

export interface RetentionKeep {
  at: number;
  kind: ProcessedKind;
  sourcePath: string;
  contentHash?: string;
  /** User chose never-remove for this missing source. */
  remember: true;
}

export interface ProcessedRegistry {
  version: 1;
  entries: Record<string, ProcessedEntry>;
  /** Keys that must not prompt orphan-removal again. */
  retentionKeep: Record<string, RetentionKeep>;
}

export interface OrphanItem {
  key: string;
  entry: ProcessedEntry;
  reason: "missing_on_disk";
  linkedCapsuleIds: string[];
  linkedSkillNames: string[];
  rememberedKeep: boolean;
}

export type OrphanDecisionAction = "remove" | "keep_once" | "remember_keep";

export interface OrphanDecision {
  key: string;
  action: OrphanDecisionAction;
}

function registryPath(projectRoot: string): string {
  return path.join(projectRoot, ".clasp", "processed-registry.json");
}

export function entryKey(kind: ProcessedKind, sourcePath: string): string {
  const norm = normalizePath(sourcePath);
  return `${kind}:${norm}`;
}

export function normalizePath(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

export function hashBuffer(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function hashFile(absPath: string): string | null {
  try {
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return hashBuffer(fs.readFileSync(absPath));
  } catch {
    return null;
  }
}

export function loadProcessedRegistry(projectRoot: string): ProcessedRegistry {
  const empty: ProcessedRegistry = { version: 1, entries: {}, retentionKeep: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(registryPath(projectRoot), "utf8")) as ProcessedRegistry;
    return {
      version: 1,
      entries: raw.entries ?? {},
      retentionKeep: raw.retentionKeep ?? {},
    };
  } catch {
    // Migrate legacy ingest-ledger hashes as path-less markers (no orphan scan).
    try {
      const legacy = JSON.parse(
        fs.readFileSync(path.join(projectRoot, ".clasp", "ingest-ledger.json"), "utf8"),
      ) as { entries?: Record<string, { source?: string; at?: number }> };
      if (legacy.entries) {
        for (const [hash, e] of Object.entries(legacy.entries)) {
          const src = String(e.source ?? "");
          if (!src || !path.isAbsolute(src)) continue;
          const key = entryKey("ingest", src);
          empty.entries[key] = {
            kind: "ingest",
            sourcePath: path.resolve(src),
            contentHash: hash,
            at: e.at ?? Date.now(),
            note: "migrated from ingest-ledger",
          };
        }
      }
    } catch {
      /* no legacy */
    }
    return empty;
  }
}

export function saveProcessedRegistry(projectRoot: string, reg: ProcessedRegistry): void {
  const file = registryPath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, file);
}

export function recordProcessed(
  projectRoot: string,
  entry: Omit<ProcessedEntry, "at"> & { at?: number },
): ProcessedEntry {
  const reg = loadProcessedRegistry(projectRoot);
  const full: ProcessedEntry = {
    ...entry,
    sourcePath: path.resolve(entry.sourcePath),
    at: entry.at ?? Date.now(),
  };
  reg.entries[entryKey(full.kind, full.sourcePath)] = full;
  saveProcessedRegistry(projectRoot, reg);
  return full;
}

export function recordProcessedBatch(
  projectRoot: string,
  entries: Array<Omit<ProcessedEntry, "at"> & { at?: number }>,
): void {
  const reg = loadProcessedRegistry(projectRoot);
  const now = Date.now();
  for (const entry of entries) {
    const full: ProcessedEntry = {
      ...entry,
      sourcePath: path.resolve(entry.sourcePath),
      at: entry.at ?? now,
    };
    reg.entries[entryKey(full.kind, full.sourcePath)] = full;
  }
  saveProcessedRegistry(projectRoot, reg);
}

export type FileFreshness = "new" | "unchanged" | "changed" | "missing";

export function classifyFile(
  projectRoot: string,
  kind: ProcessedKind,
  absPath: string,
): { status: FileFreshness; entry?: ProcessedEntry; contentHash?: string } {
  const abs = path.resolve(absPath);
  const reg = loadProcessedRegistry(projectRoot);
  const key = entryKey(kind, abs);
  const entry = reg.entries[key];
  if (!fs.existsSync(abs)) {
    return { status: "missing", entry };
  }
  const contentHash = hashFile(abs) ?? undefined;
  if (!entry) return { status: "new", contentHash };
  if (contentHash && entry.contentHash === contentHash) {
    return { status: "unchanged", entry, contentHash };
  }
  return { status: "changed", entry, contentHash };
}

function pathUnderRoot(fileAbs: string, rootAbs: string): boolean {
  const rel = path.relative(path.resolve(rootAbs), path.resolve(fileAbs));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function linkedCapsules(
  store: CapsuleStore | MergedCapsuleStore | null | undefined,
  entry: ProcessedEntry,
): string[] {
  if (!store) return [...(entry.capsuleIds ?? [])];
  const ids = new Set<string>(entry.capsuleIds ?? []);
  const needles = [
    entry.sourcePath,
    normalizePath(entry.sourcePath),
    entry.relPath,
    entry.contentHash,
    entry.contentHash.slice(0, 12),
  ]
    .filter(Boolean)
    .map((s) => String(s).toLowerCase());
  for (const c of store.all()) {
    if (capsuleStatus(c) === "rejected") continue;
    const hay = [c.evidence, c.sourceHash, c.title, c.trigger]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    if (needles.some((n) => n && hay.includes(n))) ids.add(c.id);
  }
  return [...ids];
}

/**
 * True when skip/"already digested" is honest: at least one non-rejected capsule
 * links to this source. Open proposals alone are NOT enough (memory_read stays empty).
 */
export function hasUsableIngestCapsules(
  projectRoot: string,
  opts: {
    store?: CapsuleStore | MergedCapsuleStore | null;
    entry?: ProcessedEntry;
    contentHash?: string;
    sourcePath?: string;
    /** Require proof that a fresh capsule-only receiver reconstructed the source contract. */
    requireReconstructionReceipt?: boolean;
  },
): { ok: boolean; capsuleIds: string[] } {
  let store = opts.store;
  if (!store) {
    try {
      store = openProjectMemoryStore(projectRoot);
    } catch {
      store = null;
    }
  }
  const entry: ProcessedEntry =
    opts.entry ??
    ({
      kind: "ingest",
      sourcePath: opts.sourcePath || "",
      contentHash: opts.contentHash || "",
      at: 0,
      capsuleIds: [],
    } satisfies ProcessedEntry);

  const ids = linkedCapsules(store, entry);
  // Also match pure content-hash ledger skips (text/url) with no disk entry.
  if (opts.contentHash && store) {
    const h = opts.contentHash.toLowerCase();
    const short = h.slice(0, 12);
    for (const c of store.all()) {
      if (capsuleStatus(c) === "rejected") continue;
      const hay = [c.evidence, c.sourceHash].filter(Boolean).join("\n").toLowerCase();
      if (hay.includes(h) || hay.includes(short)) ids.push(c.id);
    }
  }
  const uniq = [...new Set(ids)].filter((id) => {
    if (!opts.requireReconstructionReceipt || !store) return true;
    return !!store.get(id)?.reconstructionReceipt;
  });
  return { ok: uniq.length > 0, capsuleIds: uniq };
}

/**
 * When a capsule is written/promoted, stamp its id onto matching ingest registry
 * rows (by content hash / source path found in evidence or sourceHash).
 */
export function attachCapsuleIdsToProcessed(
  projectRoot: string,
  capsuleIds: string[],
  hints: { sourceHash?: string; evidence?: string; sourceLabel?: string } = {},
): number {
  const ids = [...new Set(capsuleIds.map(String).filter(Boolean))];
  if (!ids.length) return 0;
  const hay = [hints.sourceHash, hints.evidence, hints.sourceLabel]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  if (!hay.trim()) return 0;
  const reg = loadProcessedRegistry(projectRoot);
  let linked = 0;
  for (const entry of Object.values(reg.entries)) {
    if (entry.kind !== "ingest") continue;
    const needles = [
      entry.contentHash,
      entry.contentHash?.slice(0, 12),
      entry.sourcePath,
      normalizePath(entry.sourcePath),
      entry.relPath,
      entry.relPath ? path.basename(entry.relPath) : "",
    ]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase());
    if (!needles.some((n) => n.length >= 8 && hay.includes(n))) continue;
    const set = new Set(entry.capsuleIds ?? []);
    let grew = false;
    for (const id of ids) {
      if (!set.has(id)) {
        set.add(id);
        grew = true;
      }
    }
    if (grew) {
      entry.capsuleIds = [...set];
      linked += 1;
    }
  }
  if (linked) saveProcessedRegistry(projectRoot, reg);
  return linked;
}

function linkedSkills(projectRoot: string, entry: ProcessedEntry): string[] {
  const names = new Set<string>(entry.skillNames ?? []);
  const needle = (entry.relPath || path.basename(entry.sourcePath) || "").toLowerCase();
  if (!needle) return [...names];
  try {
    for (const s of listSkills(skillRoots(projectRoot))) {
      const raw = fs.readFileSync(path.join(s.path, "SKILL.md"), "utf8").toLowerCase();
      if (raw.includes(needle) || raw.includes(normalizePath(entry.sourcePath))) {
        names.add(s.name);
      }
    }
  } catch {
    /* ignore */
  }
  return [...names];
}

/**
 * Orphans: processed sources under corpusRoot (or all) that are gone from disk
 * and not covered by a remembered keep.
 */
export function listOrphans(
  projectRoot: string,
  opts: {
    kind?: ProcessedKind | "all";
    corpusRoot?: string;
    store?: CapsuleStore | MergedCapsuleStore | null;
    includeRemembered?: boolean;
  } = {},
): OrphanItem[] {
  const reg = loadProcessedRegistry(projectRoot);
  const kindFilter = opts.kind ?? "all";
  const out: OrphanItem[] = [];
  for (const [key, entry] of Object.entries(reg.entries)) {
    if (kindFilter !== "all" && entry.kind !== kindFilter) continue;
    if (opts.corpusRoot && entry.corpusRoot) {
      if (normalizePath(entry.corpusRoot) !== normalizePath(opts.corpusRoot)) continue;
    } else if (opts.corpusRoot) {
      if (!pathUnderRoot(entry.sourcePath, opts.corpusRoot)) continue;
    }
    if (fs.existsSync(entry.sourcePath)) continue;
    const rememberedKeep = !!reg.retentionKeep[key];
    if (rememberedKeep && !opts.includeRemembered) continue;
    out.push({
      key,
      entry,
      reason: "missing_on_disk",
      linkedCapsuleIds: linkedCapsules(opts.store, entry),
      linkedSkillNames: linkedSkills(projectRoot, entry),
      rememberedKeep,
    });
  }
  return out.sort((a, b) => a.entry.sourcePath.localeCompare(b.entry.sourcePath));
}

export interface ReconcileResult {
  removedEntries: string[];
  deletedCapsules: string[];
  forgottenSkills: string[];
  rememberedKeep: string[];
  keptOnce: string[];
  errors: string[];
}

/** Apply user decisions for orphans. */
export function applyOrphanDecisions(
  projectRoot: string,
  decisions: OrphanDecision[],
  store?: CapsuleStore | MergedCapsuleStore | null,
): ReconcileResult {
  const reg = loadProcessedRegistry(projectRoot);
  const result: ReconcileResult = {
    removedEntries: [],
    deletedCapsules: [],
    forgottenSkills: [],
    rememberedKeep: [],
    keptOnce: [],
    errors: [],
  };

  for (const d of decisions) {
    const entry = reg.entries[d.key];
    if (!entry) {
      result.errors.push(`unknown key ${d.key}`);
      continue;
    }
    if (d.action === "keep_once") {
      result.keptOnce.push(d.key);
      continue;
    }
    if (d.action === "remember_keep") {
      reg.retentionKeep[d.key] = {
        at: Date.now(),
        kind: entry.kind,
        sourcePath: entry.sourcePath,
        contentHash: entry.contentHash,
        remember: true,
      };
      result.rememberedKeep.push(d.key);
      continue;
    }
    // remove
    const caps = linkedCapsules(store, entry);
    for (const id of caps) {
      try {
        if (store?.delete(id)) result.deletedCapsules.push(id);
      } catch (err) {
        result.errors.push(`capsule ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const skills = linkedSkills(projectRoot, entry);
    for (const name of skills) {
      try {
        const roots = skillRoots(projectRoot);
        for (const r of roots) {
          const archived = forgetSkill(r.dir, name);
          if (archived) {
            result.forgottenSkills.push(name);
            break;
          }
        }
      } catch (err) {
        result.errors.push(`skill ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    delete reg.entries[d.key];
    delete reg.retentionKeep[d.key];
    result.removedEntries.push(d.key);
  }

  saveProcessedRegistry(projectRoot, reg);
  return result;
}

export function formatOrphanBrief(orphans: OrphanItem[]): string {
  if (!orphans.length) return "No orphaned processed sources (or all remembered keep).";
  return orphans
    .map((o) => {
      const links = [
        o.linkedCapsuleIds.length ? `capsules=${o.linkedCapsuleIds.join(",")}` : null,
        o.linkedSkillNames.length ? `skills=${o.linkedSkillNames.join(",")}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return (
        `- [${o.entry.kind}] ${o.entry.sourcePath}` +
        (o.entry.relPath ? ` (${o.entry.relPath})` : "") +
        ` — missing on disk` +
        (links ? ` · linked ${links}` : "") +
        (o.rememberedKeep ? " · REMEMBERED KEEP" : "")
      );
    })
    .join("\n");
}

/** Summarize folder files for ingest skip/reprocess. */
export function classifyFolderFiles(
  projectRoot: string,
  kind: ProcessedKind,
  folderAbs: string,
  fileAbsPaths: string[],
): {
  newFiles: string[];
  changedFiles: string[];
  unchangedFiles: string[];
  toProcess: string[];
} {
  const newFiles: string[] = [];
  const changedFiles: string[] = [];
  const unchangedFiles: string[] = [];
  for (const f of fileAbsPaths) {
    const c = classifyFile(projectRoot, kind, f);
    if (c.status === "new") newFiles.push(f);
    else if (c.status === "changed") changedFiles.push(f);
    else if (c.status === "unchanged") unchangedFiles.push(f);
  }
  return {
    newFiles,
    changedFiles,
    unchangedFiles,
    toProcess: [...newFiles, ...changedFiles],
  };
}

import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { claspInstallRoot, inspectImplementation, readBuildProvenance } from "./build-provenance";

export interface SourcePatch {
  path: string;
  expectedSha256: string;
  oldText?: string;
  newText?: string;
  content?: string;
}

function posix(rel: string): string {
  return String(rel || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function sameResolvedPath(left: string, right: string): boolean {
  try {
    return path.resolve(left) === path.resolve(right);
  } catch {
    return false;
  }
}

export function isInsideRoot(root: string, abs: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(abs);
  if (resolved === resolvedRoot) return true;
  const rel = path.relative(resolvedRoot, resolved);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isClaspCoreRel(rel: string): boolean {
  const value = posix(rel).toLowerCase();
  return (
    value.startsWith("src/core/") ||
    value.startsWith("src/main/") ||
    value.startsWith("src/renderer/") ||
    value.startsWith("dist/")
  );
}

function sha256Bytes(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readEvolveFile(opts: {
  root: "install" | "workdir";
  workdir: string;
  rel: string;
  startLine?: number;
  count?: number;
}): {
  root: "install" | "workdir";
  path: string;
  sha256: string;
  from: number;
  end: number;
  totalLines: number;
  nextLine?: number;
  form: "source" | "compiled" | "workdir";
  status?: string;
  text: string;
} {
  const rel = posix(opts.rel);
  if (!rel || rel === ".") throw new Error("path is required");
  if (opts.root === "install") {
    const viewed = inspectImplementation(rel, opts.startLine || 1, opts.count || 120);
    if (viewed.status === "unavailable" || !("from" in viewed) || typeof viewed.from !== "number") {
      throw new Error(`install file unavailable: ${rel}`);
    }
    return {
      root: "install",
      path: rel,
      sha256: viewed.form === "source" ? viewed.module.sha256 : String(viewed.module.compiledSha256 || ""),
      from: viewed.from,
      end: viewed.end,
      totalLines: viewed.totalLines,
      nextLine: viewed.nextLine,
      form: viewed.form === "compiled" ? "compiled" : "source",
      status: viewed.status,
      text: viewed.text,
    };
  }
  const abs = path.resolve(opts.workdir, rel);
  if (!isInsideRoot(opts.workdir, abs)) throw new Error(`path escapes the workdir: ${rel}`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`workdir file not found: ${rel}`);
  const bytes = fs.readFileSync(abs);
  const lines = bytes.toString("utf8").split(/\r?\n/);
  const from = Math.max(1, Math.floor(opts.startLine || 1));
  const end = Math.min(lines.length, from + Math.min(200, Math.max(1, opts.count || 120)) - 1);
  return {
    root: "workdir",
    path: rel.replace(/\\/g, "/"),
    sha256: sha256Bytes(bytes),
    from,
    end,
    totalLines: lines.length,
    nextLine: end < lines.length ? end + 1 : undefined,
    form: "workdir",
    text: lines.slice(from - 1, end).join("\n"),
  };
}

/**
 * List one directory of the install tree or the workdir. Evolve Mode needs to
 * discover its own layout, not guess paths; this is the same tool and the same
 * root checks as self_read, not a second filesystem suite.
 */
export function listEvolveEntries(opts: {
  root: "install" | "workdir";
  workdir: string;
  rel: string;
  limit?: number;
}): {
  root: "install" | "workdir";
  path: string;
  kind: "directory";
  entries: Array<{ name: string; type: "dir" | "file"; bytes: number | null }>;
  total: number;
  truncated: boolean;
} {
  const base = opts.root === "install" ? claspInstallRoot() : path.resolve(opts.workdir);
  const rel = posix(opts.rel);
  const abs = rel && rel !== "." ? path.resolve(base, rel) : base;
  if (!isInsideRoot(base, abs)) throw new Error(`path escapes the ${opts.root} root: ${rel || "."}`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`not a directory: ${rel || "."}`);
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit || 200)));
  const dirents = fs.readdirSync(abs, { withFileTypes: true })
    .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
  const entries = dirents.slice(0, limit).map((entry) => {
    if (entry.isDirectory()) return { name: entry.name, type: "dir" as const, bytes: null };
    let bytes: number | null = null;
    try { bytes = fs.statSync(path.join(abs, entry.name)).size; } catch { bytes = null; }
    return { name: entry.name, type: "file" as const, bytes };
  });
  return { root: opts.root, path: rel || ".", kind: "directory", entries, total: dirents.length, truncated: dirents.length > entries.length };
}

export function searchInstallSource(opts: {
  pattern: string;
  pathPrefix?: string;
  limit?: number;
}): { hits: Array<{ path: string; line: number; text: string }>; scanned: number; truncated: boolean } {
  const raw = String(opts.pattern || "");
  if (!raw) throw new Error("pattern is required");
  let regex: RegExp;
  try {
    regex = new RegExp(raw, "i");
  } catch {
    throw new Error("pattern is not a valid regular expression");
  }
  const prefix = posix(opts.pathPrefix || "src/core").toLowerCase();
  const limit = Math.max(1, Math.min(80, Math.floor(opts.limit || 24)));
  const manifest = readBuildProvenance();
  if (!manifest) throw new Error("Build provenance unavailable; compile CLASP before searching install source.");
  const install = claspInstallRoot();
  const hits: Array<{ path: string; line: number; text: string }> = [];
  let scanned = 0;
  for (const module of manifest.modules) {
    if (!posix(module.path).toLowerCase().startsWith(prefix)) continue;
    const abs = path.resolve(install, module.path);
    if (!isInsideRoot(install, abs) || !fs.existsSync(abs)) continue;
    scanned += 1;
    let text = "";
    try {
      text = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (!regex.test(lines[index])) continue;
      hits.push({ path: module.path, line: index + 1, text: lines[index].slice(0, 240) });
      if (hits.length >= limit) return { hits, scanned, truncated: true };
    }
  }
  return { hits, scanned, truncated: false };
}

export interface SourcePatchReceipt {
  ok: boolean;
  applied: string[];
  files: Array<{ path: string; beforeSha256: string; afterSha256: string }>;
  rolledBack: string[];
  detail: string;
}

/**
 * Apply ALL approved install-source patches or NONE of them.
 *
 * Two contract points, both learned from a real failed apply:
 *
 * 1. Atomicity. The previous implementation wrote each file as it validated, so
 *    a failure on patch 3 of 5 left patches 1–2 on disk and returned
 *    "uncertain" — a half-applied install tree with no receipt saying which
 *    half. Every patch is now validated first; only then are files written
 *    (temp + rename). A write failure restores files already written here.
 *
 * 2. Chained hash binding for several patches to one file. A file's bytes
 *    change after its first patch, so a second patch carrying the *original*
 *    hash could never apply. Patches are grouped per file and applied in order
 *    against the evolving text: patch 1 must match the live bytes, patch N must
 *    match the output of patch N−1. The message names the hash to use.
 */
export function applyApprovedSourcePatches(patches: SourcePatch[]): SourcePatchReceipt {
  const manifest = readBuildProvenance();
  if (!manifest) throw new Error("Build provenance unavailable; compile before applying an install patch.");
  const install = claspInstallRoot();
  const known = new Set(manifest.modules.map((item) => posix(item.path)));
  const list = patches || [];
  if (!list.length) throw new Error("An install patch set must contain at least one patch.");

  // ---- Phase 1: validate everything against live bytes. Nothing is written. ----
  const byFile = new Map<string, { abs: string; steps: SourcePatch[] }>();
  for (const patch of list) {
    const rel = posix(patch.path);
    if (!known.has(rel)) throw new Error(`Unknown implementation owner: ${rel}`);
    if (!isClaspCoreRel(rel) && !rel.startsWith("src/")) {
      throw new Error(`Refusing to patch a non-source install path: ${rel}`);
    }
    const abs = path.resolve(install, rel);
    if (!isInsideRoot(install, abs)) throw new Error(`patch escapes install root: ${rel}`);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`install file missing: ${rel}`);
    const entry = byFile.get(rel) || { abs, steps: [] };
    entry.steps.push(patch);
    byFile.set(rel, entry);
  }
  const planned: Array<{ rel: string; abs: string; before: Buffer; next: string }> = [];
  for (const [rel, entry] of byFile) {
    const before = fs.readFileSync(entry.abs);
    const liveHash = sha256Bytes(before);
    let stageBytes = before;
    let stageText = before.toString("utf8");
    for (const [index, patch] of entry.steps.entries()) {
      const stageHash = sha256Bytes(stageBytes);
      const expected = String(patch.expectedSha256 || "").toLowerCase();
      if (expected !== stageHash) {
        throw new Error(
          index === 0
            ? `hash mismatch for ${rel}; nothing was written. Re-read it with self_read (sha256 ${liveHash}) and propose again.`
            : `patch ${index + 1} for ${rel} carries expectedSha256 ${expected} but the text after patch ${index} hashes ${stageHash}; ` +
              "nothing was written. Chain each patch's expectedSha256 to the previous patch's output, or use one `content` patch for that file.",
        );
      }
      let next = stageText;
      if (typeof patch.content === "string") {
        next = patch.content;
      } else {
        const oldText = String(patch.oldText || "");
        const newText = String(patch.newText ?? "");
        if (!oldText) throw new Error(`patch ${index + 1} for ${rel} needs unique oldText or full content`);
        const matches = stageText.split(oldText).length - 1;
        if (matches !== 1) throw new Error(`oldText for ${rel} (patch ${index + 1}) must match exactly once (matched ${matches})`);
        next = stageText.replace(oldText, newText);
      }
      if (next === stageText) throw new Error(`patch ${index + 1} for ${rel} would not change the file`);
      stageText = next;
      stageBytes = Buffer.from(next, "utf8");
    }
    planned.push({ rel, abs: entry.abs, before, next: stageText });
  }

  // ---- Phase 2: write, with rollback of this call's writes on failure. ----
  const files: SourcePatchReceipt["files"] = [];
  const rolledBack: string[] = [];
  for (const item of planned) {
    try {
      const temp = `${item.abs}.clasp-patch-${process.pid}.tmp`;
      fs.writeFileSync(temp, item.next);
      fs.renameSync(temp, item.abs);
    } catch (error) {
      for (const written of files) {
        try {
          fs.writeFileSync(written.path, planned.find((p) => p.rel === written.path)!.before);
          rolledBack.push(written.path);
        } catch {
          // A file we cannot restore stays on disk; the error below names it.
        }
      }
      const stuck = files.map((f) => f.path).filter((p) => !rolledBack.includes(p));
      throw new Error(
        `install patch failed at ${item.rel}: ${error instanceof Error ? error.message : String(error)}. ` +
          `Rolled back ${rolledBack.length}/${files.length} earlier write(s) in this set` +
          (stuck.length ? `; NOT restored: ${stuck.join(", ")} — inspect before rebuilding` : "; the install tree is unchanged"),
      );
    }
    files.push({
      path: item.rel,
      beforeSha256: sha256Bytes(item.before),
      afterSha256: sha256Bytes(item.next),
    });
  }

  return {
    ok: true,
    applied: files.map((file) => file.path),
    files,
    rolledBack,
    detail:
      `Wrote ${files.length} source file(s) under the install tree, atomically as one set. ` +
      "Compile (npx tsc) and restart CLASP before the running dist will match. Nothing was written to dist/. " +
      "Run self_build (approval) to compile and refresh build provenance.",
  };
}

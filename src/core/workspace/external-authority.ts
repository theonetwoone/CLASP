import * as fs from "fs";
import * as path from "path";

/**
 * Read-only external paths the user named EXPLICITLY in the task.
 *
 * Workspace file tools are rooted at the project, which is the right default:
 * a path in a file listing must never silently turn into a read of the user's
 * home directory. Reverse engineering breaks that default in a legitimate way —
 * the user points at an installed application outside the project
 * (`C:\Program Files (x86)\Vector Magic`), and the model then has no way to even
 * see which executable is there. The fix is not a broad escape: a path becomes
 * readable only when its exact text is present in the task the user typed.
 *
 * The extractor accepts:
 *   - a quoted absolute Windows path:  "C:\Program Files (x86)\Vector Magic"
 *   - an unquoted absolute path at the end of the task (the measured request)
 * It ignores relative paths, project-internal paths, and paths that do not exist.
 */
export function explicitExternalReadRoots(task: string, projectRoot: string): string[] {
  const text = String(task || "");
  if (!text.trim()) return [];
  const root = path.resolve(projectRoot || ".");
  const candidates: string[] = [];

  // Quoted paths may be followed by prose.
  for (const match of text.matchAll(/["'`]([A-Za-z]:[\\/][^"'`\r\n]+)["'`]/g)) {
    candidates.push(match[1]);
  }
  // Unquoted paths are accepted only at the end of the task (allowing sentence
  // punctuation), so `... C:\Program Files\Foo please reverse` cannot grant all
  // of `C:\Program Files`.
  for (const match of text.matchAll(/[A-Za-z]:[\\/]/g)) {
    const start = match.index ?? 0;
    const tail = text.slice(start).replace(/[\s"'`;,.!?]+$/, "").trim();
    if (tail) candidates.push(tail);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const cleaned = String(raw || "").trim().replace(/[\r\n]+/g, "");
    if (!path.isAbsolute(cleaned)) continue;
    const abs = path.resolve(cleaned);
    let exists = false;
    try {
      exists = fs.existsSync(abs);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    // Already inside the project: ordinary workspace rules apply.
    const rel = path.relative(root, abs);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) continue;
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

/** True when abs is root itself or lies under it (case-insensitive on Windows). */
export function pathWithinRoot(root: string, abs: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when abs is one of the explicit external read roots or under one. */
export function pathAllowedExternal(externalReadRoots: readonly string[] | undefined, abs: string): boolean {
  if (!externalReadRoots?.length) return false;
  const candidate = path.resolve(abs);
  const caseFold = process.platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value;
  const target = caseFold(candidate);
  return externalReadRoots.some((raw) => {
    if (!raw) return false;
    const root = caseFold(path.resolve(raw));
    return target === root || target.startsWith(root + path.sep);
  });
}

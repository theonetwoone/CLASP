// Baseline surface heuristics — code-first craft evidence.
// Screenshots / shot packs are not reconstructive B2; only mark a path
// "easily resolvable" when it is static HTML/CSS/JS without env bootstrap.

import * as fs from "fs";
import * as path from "path";

const SHOT_DIR_RE = /^(?:\.?benchmark[_-]?shots|shots|reference[_-]?shots)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico)$/i;
const ENV_BOOTSTRAP_RE = /\.env(\.|$)|supabase|VITE_[A-Z0-9_]+\s*=|process\.env\./i;
const HTML_DOC_RE = new RegExp("<html[\\s>]|<!doctype\\s+html", "i");

/** Inventory dirs/files that must not be treated as craft survey targets. */
export function shouldSkipBaselineInventoryName(name: string): boolean {
  const n = String(name ?? "").trim();
  if (!n) return true;
  if (n === "node_modules" || n === ".git" || n === "dist") return true;
  if (n.startsWith(".")) return true; // hidden: .benchmark_shots, .clasp, etc.
  if (SHOT_DIR_RE.test(n)) return true;
  return false;
}

export function isBaselineImagePath(relPath: string): boolean {
  return IMAGE_EXT_RE.test(String(relPath ?? "").replace(/\\/g, "/"));
}

export function isBaselineShotPackPath(relPath: string): boolean {
  const posix = String(relPath ?? "").replace(/\\/g, "/").toLowerCase();
  return (
    /(^|\/)\.?benchmark[_-]?shots(\/|$)/.test(posix) ||
    /(^|\/)reference[_-]?shots(\/|$)/.test(posix)
  );
}

/**
 * True only for static UI text sources that can be opened without install/env.
 * Does not run anything or invent screenshots.
 */
export function isEasilyResolvableBaselineSurface(
  root: string,
  relPath: string,
): boolean {
  const rel = String(relPath ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!rel || isBaselineImagePath(rel) || isBaselineShotPackPath(rel)) return false;
  if (!/\.(html?|css|js)$/i.test(rel)) return false;

  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  const escaped = path.relative(base, abs);
  if (escaped.startsWith("..") || path.isAbsolute(escaped)) return false;
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return false;

  // Sibling .env / package needing secrets => not "easy".
  const dir = path.dirname(abs);
  for (const name of [".env", ".env.local", ".env.example"]) {
    if (fs.existsSync(path.join(dir, name))) return false;
  }
  // Walk up a few levels for package.json with supabase-ish deps or required env docs.
  let cursor = dir;
  for (let i = 0; i < 4; i++) {
    const pkgPath = path.join(cursor, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const raw = fs.readFileSync(pkgPath, "utf8");
        if (/supabase|firebase|DATABASE_URL|requires?\s+env/i.test(raw)) return false;
      } catch {
        return false;
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor || path.relative(base, parent).startsWith("..")) break;
    cursor = parent;
  }

  if (/\.html?$/i.test(rel)) {
    try {
      const html = fs.readFileSync(abs, "utf8").slice(0, 12_000);
      if (ENV_BOOTSTRAP_RE.test(html)) return false;
      return HTML_DOC_RE.test(html);
    } catch {
      return false;
    }
  }
  // Plain CSS/JS under the baseline — readable craft, not a shot.
  return true;
}

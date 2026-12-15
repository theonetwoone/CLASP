// Read-only tools for the configured expectations/baseline directory.
// Paths resolve only under ctx.baselineDir — never the project sandbox writes.

import * as fs from "fs";
import * as path from "path";
import { resolveBaselineDir } from "../context/expectations";
import {
  isBaselineImagePath,
  isBaselineShotPackPath,
  shouldSkipBaselineInventoryName,
} from "../context/baseline-surface";
import { isSecretLikeBaselinePath, redactSecrets } from "../context/baseline-sampling";
import { Registry, ToolResult } from "./registry";

/** Hard cap — full-tree dumps burn context; STANDARD + narrow reads are the bar. */
const MAX_LIST = 40;
const MAX_READ_BYTES = 80 * 1024;
const MAX_READ_LINES = 800;
const MAX_SUGGEST = 8;
const SKIP = new Set(["node_modules", ".git", "dist"]);

const CRAFT_EXT = /\.(css|scss|tsx?|jsx?|vue|svelte)$/i;
const WEAK_EXT = /\.(md|txt|pdf|png|jpe?g|webp|gif|svg)$/i;

/** Finished product surfaces — brand/content/lazy inventory, not craft density. */
export function isProductShellBaselinePath(rel: string): boolean {
  const n = String(rel ?? "").replace(/\\/g, "/").toLowerCase();
  const underFmp = /(^|\/)fully made projects\//i.test(n);
  const underPublic = /(^|\/)(public|dist|build)\//i.test(n);

  // Marketing HTML shells under product trees.
  if (/(^|\/)index\.html?$/i.test(n) && (underFmp || underPublic)) return true;
  if (!underFmp) return false;

  // Allow craft-density samples even inside fully-made trees.
  if (/\.(css|scss)$/i.test(n)) return false;
  if (
    /(design-system|theme[-_.\/]|\/themes?\/|tokens?|variables|layout[-_]|motion|typography|shader|brutal|ai-design)/i.test(
      n,
    )
  ) {
    return false;
  }

  // Feature/product modules (package-label-designer, CryptoPayButton, …) poison
  // showcase craft review — they are inventory, not a QUALITY bar.
  if (/\.(tsx?|jsx?|vue|svelte)$/i.test(n)) return true;
  return false;
}

function craftListRank(name: string, isDir: boolean): number {
  if (isDir) {
    const n = name.toLowerCase();
    // Finished product trees are inventory noise for craft review.
    if (/fully made|handoff|compiled/.test(n)) return 3;
    if (/component|theme|style|shader|src|ui|design/.test(n)) return 0;
    return 1;
  }
  if (CRAFT_EXT.test(name)) return 0;
  if (/index\.html?$/i.test(name)) return 4;
  if (WEAK_EXT.test(name)) return 3;
  return 2;
}

function skipInventoryEntry(name: string): boolean {
  return SKIP.has(name) || shouldSkipBaselineInventoryName(name);
}

function baselineRoot(ctxBaseline?: string): string {
  const root = resolveBaselineDir(ctxBaseline);
  if (!root) throw new Error("no baselineDir configured — set it in SETUP");
  return root;
}

/** Resolve a relative path inside the baseline root; reject escapes. */
function resolveBaseline(root: string, rel: string): string {
  const cleaned = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(root, cleaned || ".");
  const base = path.resolve(root);
  const relative = path.relative(base, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`path escapes the baseline directory: ${rel}`);
  }
  return resolved;
}

function relPosix(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/") || ".";
}

/** Walk baseline for file paths (capped) — used for suggestions. */
function collectBaselineFiles(root: string, max = 800): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (out.length >= max || depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= max) break;
      if (SKIP.has(e.name) || skipInventoryEntry(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs, depth + 1);
      else if (e.isFile()) {
        const rel = relPosix(root, abs);
        // Never suggest env/key/credential/token files to the agent.
        if (isSecretLikeBaselinePath(rel)) continue;
        out.push(rel);
      }
    }
  };
  walk(root, 0);
  return out;
}

/**
 * If exact path missing: try case-insensitive segment match, then basename
 * suggestions so the model does not invent App.tsx and thrash.
 */
export function resolveBaselineReadPath(
  root: string,
  rel: string,
): { abs: string; rel: string } | { missing: true; suggestions: string[] } {
  const wanted = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!wanted) return { missing: true, suggestions: [] };
  // Secret-like files are never resolvable through the baseline tools (distill, baseline_read and
  // baseline_list share the same denylist: .env*, keys, certs, credential/token JSON/YAML, ...).
  if (isSecretLikeBaselinePath(wanted)) return { missing: true, suggestions: [] };

  try {
    const abs = resolveBaseline(root, wanted);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const resolvedRel = relPosix(root, abs);
      if (isSecretLikeBaselinePath(resolvedRel)) return { missing: true, suggestions: [] };
      return { abs, rel: resolvedRel };
    }
  } catch {
    // escape — fall through to suggestions
  }

  // Case-insensitive walk along segments.
  const parts = wanted.split("/").filter(Boolean);
  let cursor = root;
  let ok = true;
  for (const part of parts) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cursor, { withFileTypes: true });
    } catch {
      ok = false;
      break;
    }
    const hit = entries.find((e) => e.name.toLowerCase() === part.toLowerCase());
    if (!hit) {
      ok = false;
      break;
    }
    cursor = path.join(cursor, hit.name);
  }
  if (ok && fs.existsSync(cursor) && fs.statSync(cursor).isFile()) {
    return { abs: cursor, rel: relPosix(root, cursor) };
  }

  const base = path.basename(wanted).toLowerCase();
  const stem = base.replace(/\.[^.]+$/, "");
  const files = collectBaselineFiles(root);
  const dirHint = path.dirname(wanted).replace(/\\/g, "/").toLowerCase();
  const scored = files
    .map((f) => {
      const posix = f.replace(/\\/g, "/");
      const bn = path.basename(posix).toLowerCase();
      const parent = path.dirname(posix).replace(/\\/g, "/").toLowerCase();
      let score = 0;
      if (bn === base) score = 100;
      else if (stem.length >= 2 && bn.startsWith(stem)) score = 80;
      else if (stem.length >= 3 && bn.includes(stem)) score = 50;
      // Same folder as the miss — always useful (App.tsx → list real siblings).
      if (dirHint && dirHint !== "." && (parent === dirHint || parent.endsWith("/" + dirHint))) {
        score = Math.max(score, 60);
      }
      return { f: posix, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.f.localeCompare(b.f));

  const suggestions = scored.slice(0, MAX_SUGGEST).map((x) => x.f);
  // Prefer deep craft files next when the miss folder is empty of siblings.
  if (suggestions.length < 3) {
    const craft = files
      .map((f) => f.replace(/\\/g, "/"))
      .filter((f) => /\.(css|tsx?|jsx?|md)$/i.test(f))
      .slice(0, MAX_SUGGEST);
    for (const s of craft) {
      if (!suggestions.includes(s)) suggestions.push(s);
      if (suggestions.length >= MAX_SUGGEST) break;
    }
  }

  return { missing: true, suggestions: suggestions.slice(0, MAX_SUGGEST) };
}

export function registerBaselineTools(
  registry: Registry,
  opts?: { isAvailable?: () => boolean },
): void {
  registry.register({
    name: "baseline_list",
    availability: opts?.isAvailable,
    description:
      "Narrow listing under the baseline directory (SETUP / rebaseline only when ## STANDARD exists). " +
      "When ## STANDARD is already served, the loop REFUSES this tool unless the user asked to " +
      "rebaseline/re-distill — measure against STANDARD alone (no corpus raids). " +
      "Without STANDARD: use AFTER writing a delivery for a narrow quality REVIEW. Cap is small. " +
      "Shot packs hidden. Do not raid for a look before writing.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "relative path inside baseline (default '.')" },
        depth: { type: "integer", description: "max depth 0-2 (default 1); keep narrow" },
      },
      required: [],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      try {
        const root = baselineRoot(ctx.baselineDir);
        const start = resolveBaseline(root, String(args.path ?? "."));
        const startRel = relPosix(root, start);
        if (isSecretLikeBaselinePath(startRel)) {
          return {
            ok: false,
            output: "",
            error: `secret-like file is not listable through baseline tools: ${startRel}`,
          };
        }
        if (!fs.existsSync(start)) {
          const hint = resolveBaselineReadPath(root, String(args.path ?? "."));
          const sug =
            "missing" in hint && hint.suggestions.length
              ? ` Did you mean: ${hint.suggestions.join(", ")}`
              : " Use baseline_list on the parent folder.";
          return { ok: false, output: "", error: `not found: ${args.path ?? "."}.${sug}` };
        }
        const maxDepth = Math.max(0, Math.min(2, Number(args.depth ?? 1)));
        const out: string[] = [];
        let hitCap = false;
        const walk = (dir: string, depth: number): void => {
          if (out.length >= MAX_LIST) {
            hitCap = true;
            return;
          }
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          entries = entries
            .filter((e) => !skipInventoryEntry(e.name) && !isSecretLikeBaselinePath(e.name))
            .sort((a, b) => {
              const ra = craftListRank(a.name, a.isDirectory());
              const rb = craftListRank(b.name, b.isDirectory());
              return ra - rb || a.name.localeCompare(b.name);
            });
          for (const e of entries) {
            if (out.length >= MAX_LIST) {
              hitCap = true;
              break;
            }
            const abs = path.join(dir, e.name);
            const rel = relPosix(root, abs);
            if (e.isDirectory()) {
              out.push(`${rel}/`);
              if (depth < maxDepth) walk(abs, depth + 1);
            } else if (e.isFile()) {
              if (isProductShellBaselinePath(rel) || isSecretLikeBaselinePath(rel)) continue;
              out.push(rel);
            }
          }
        };
        if (fs.statSync(start).isDirectory()) walk(start, 0);
        else out.push(relPosix(root, start));
        const footer = hitCap
          ? `\n… capped at ${MAX_LIST} (craft-biased). Narrow path or use ## STANDARD — do not re-list the root.`
          : `\nHINT: if ## STANDARD is served, measure against it — sample ≤2 deep craft files; do not dump more of this tree.`;
        return {
          ok: true,
          output: `baseline ${root}\n${out.join("\n")}${footer}`,
          data: { root, count: out.length, capped: hitCap },
        };
      } catch (err) {
        return { ok: false, output: "", error: err instanceof Error ? err.message : String(err) };
      }
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "baseline_read",
    availability: opts?.isAvailable,
    description:
      "Read a text file from the baseline directory (SETUP / explicit rebaseline only when ## STANDARD exists). " +
      "When ## STANDARD is served, this tool is REFUSED unless the user asked to rebaseline/re-distill. " +
      "Without STANDARD: use AFTER write_file for a QUALITY REVIEW against craft density. " +
      "path must be exact from baseline_list. Prefer deep craft files (theme/design-system CSS, layout modules). " +
      "Refuse finished product shells and feature modules under fully made projects " +
      "(index.html, package-label tools, pay buttons, …) — those poison brand/content. " +
      "Prefer theme/design-system CSS or named layout/motion modules.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "relative file path inside baseline" },
        startLine: { type: "integer", description: "1-based start line" },
        endLine: { type: "integer", description: "1-based end line" },
      },
      required: ["path"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      try {
        const root = baselineRoot(ctx.baselineDir);
        const wanted = String(args.path ?? "");
        if (isBaselineImagePath(wanted) || isBaselineShotPackPath(wanted)) {
          return {
            ok: false,
            output: "",
            error:
              "screenshot / shot-pack paths are not craft evidence — " +
              "baseline_list apps and baseline_read deep CSS/TS/JS instead " +
              "(unless the user attached an image to match).",
          };
        }
        if (isProductShellBaselinePath(wanted)) {
          return {
            ok: false,
            output: "",
            error:
              "finished product / feature module is not a craft sample — it poisons brand/content. " +
              "Under fully made projects, baseline_read theme/design-system CSS or layout/motion modules only. " +
              "Do not open package-label tools, pay buttons, or other product feature TSX as a showcase bar. " +
              "Never republish corpus product names or marketing copy into a new delivery.",
          };
        }
        const resolved = resolveBaselineReadPath(root, wanted);
        if ("missing" in resolved) {
          const sug = resolved.suggestions.length
            ? ` Did you mean: ${resolved.suggestions.join(", ")}. ` +
              `Or baseline_list the parent folder — do not invent App.tsx / main files.`
            : " Use baseline_list on the parent folder first — do not invent filenames.";
          return {
            ok: false,
            output: "",
            error: `file not found: ${args.path}.${sug}`,
            data: { suggestions: resolved.suggestions },
          };
        }
        const abs = resolved.abs;
        if (isSecretLikeBaselinePath(resolved.rel)) {
          return {
            ok: false,
            output: "",
            error: `secret-like file is blocked from baseline_read: ${resolved.rel}`,
          };
        }
        const size = fs.statSync(abs).size;
        if (size > MAX_READ_BYTES) {
          return {
            ok: false,
            output: "",
            error: `file too large (${size} bytes, cap ${MAX_READ_BYTES})`,
          };
        }
        // Defense in depth: even a readable source/config/doc may embed a literal key/token or
        // connection string; redact before the agent (and its provider) sees it.
        let lines = redactSecrets(fs.readFileSync(abs, "utf8")).split("\n");
        const total = lines.length;
        const start = Math.max(1, Number(args.startLine ?? 1));
        const end = Math.min(total, Number(args.endLine ?? start + MAX_READ_LINES - 1));
        lines = lines.slice(start - 1, end);
        const trunc = end < total ? `\n… truncated (${total - end} more lines)` : "";
        const numbered = lines.map((l, i) => `${start + i}\t${l}`).join("\n");
        return {
          ok: true,
          output: `${resolved.rel} (${total} lines)\n${numbered}${trunc}`,
          data: { path: resolved.rel },
        };
      } catch (err) {
        return { ok: false, output: "", error: err instanceof Error ? err.message : String(err) };
      }
    },
    toolsets: ["core"],
  });
}

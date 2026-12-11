// Repository map — a light structural sketch of the project's source files:
// `path: symbols…` lines, ranked by query-keyword overlap + recency, capped
// to a token budget. Regex-extracted (no parser deps). Cached in
// .clasp/repomap.json keyed by root + a file path/mtime signature.

import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { tokenize } from "../memory/capsule";
import { defaultWorkspacePathPolicy } from "../workspace/path-policy";
const SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".cs",
  ".rb", ".php", ".swift", ".c", ".cc", ".cpp", ".h", ".hpp",
  ".vue", ".svelte", ".zig",
]);
const MAX_FILES = 5_000;
const MAX_SYMBOL_FILES = 900;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_SYMBOLS_PER_FILE = 12;
const DEFAULT_TOKEN_BUDGET = 1500;
const CHARS_PER_TOKEN = 4;
/** Bump when walk exclusions change so .clasp/repomap.json rebuilds. */
const CACHE_VERSION = 4 as const;

/** True when a directory should be excluded from the repo map walk. */
export function shouldSkipRepoDir(name: string, fullPath = ""): boolean {
  if (fullPath) {
    const inferredRoot = path.dirname(fullPath);
    if (defaultWorkspacePathPolicy.isExcluded(inferredRoot, fullPath)) return true;
  }
  const lowered = name.toLowerCase();
  if (lowered === ".clasp" || lowered.endsWith(" .clasp")) return true;
  if (lowered === ".git" || lowered.startsWith(".git")) return true;
  if (/^chrome[_-]?.*profile$/i.test(name)) return true;
  const norm = fullPath.split(/[/\\]/).join("/");
  if (/\/Default\/Extensions(\/|$)/i.test(norm)) return true;
  if (/\/(Local Storage|Session Storage|Code Cache|GPUCache)(\/|$)/i.test(norm)) return true;
  return false;
}

interface SymbolRule {
  exts: string[];
  patterns: RegExp[];
}

const SYMBOL_RULES: SymbolRule[] = [
  {
    exts: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
    patterns: [
      /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
      /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
    ],
  },
  {
    exts: [".py"],
    patterns: [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, /^\s*class\s+([A-Za-z_]\w*)/],
  },
  { exts: [".go"], patterns: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)\s+struct/] },
  {
    exts: [".rs"],
    patterns: [/^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)/, /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)/],
  },
  { exts: [".java"], patterns: [/^\s*(?:public\s+|private\s+|protected\s+)?(?:abstract\s+)?(?:class|interface|enum)\s+([A-Za-z_]\w*)/] },
  { exts: [".kt"], patterns: [/^\s*(?:fun|class|interface|object|data class)\s+([A-Za-z_]\w*)/] },
  { exts: [".cs"], patterns: [/^\s*(?:public\s+|private\s+|internal\s+|protected\s+)?(?:static\s+)?(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/] },
  { exts: [".rb"], patterns: [/^\s*(?:def|class|module)\s+([A-Za-z_]\w*)/] },
  { exts: [".php"], patterns: [/^\s*(?:function|class|interface|trait)\s+([A-Za-z_]\w*)/] },
  {
    exts: [".c", ".cc", ".cpp", ".h", ".hpp"],
    patterns: [
      /^\s*(?:[\w:\s\*]+)\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/,
      /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/,
    ],
  },
];

interface FileEntry {
  rel: string;
  abs: string;
  mtimeMs: number;
  size: number;
}

interface CacheFile {
  version: typeof CACHE_VERSION;
  root: string;
  signature: number;
  queryKey: string;
  tokenBudget: number;
  text: string;
}

function walk(root: string, dir: string, out: FileEntry[]): void {
  if (out.length >= MAX_FILES) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (defaultWorkspacePathPolicy.shouldDescend(root, full) && !shouldSkipRepoDir(entry.name, full)) {
        walk(root, full, out);
      }
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      try {
        const stat = fs.statSync(full);
        out.push({ rel: path.relative(root, full).split(path.sep).join("/"), abs: full, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // skip unreadable files
      }
    }
  }
}

/** Cheap FNV-1a hash over the path/size/mtime signature. */
function signature(files: FileEntry[]): number {
  let hash = 0x811c9dc5;
  const mix = (s: string): void => {
    for (let i = 0; i < s.length; i++) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  };
  for (const f of files.slice().sort((a, b) => a.rel.localeCompare(b.rel))) {
    mix(`${f.rel}:${f.size}:${Math.round(f.mtimeMs)};`);
  }
  return hash >>> 0;
}

function extractSymbols(file: FileEntry): string[] {
  try {
    if (file.size > MAX_FILE_BYTES) return [];
    const ext = path.extname(file.abs).toLowerCase();
    const rule = SYMBOL_RULES.find((r) => r.exts.includes(ext));
    if (!rule) return [];
    const lines = fs.readFileSync(file.abs, "utf8").split("\n");
    const symbols: string[] = [];
    for (const line of lines) {
      for (const pattern of rule.patterns) {
        const m = pattern.exec(line);
        if (m && !symbols.includes(m[1])) {
          symbols.push(m[1]);
          break;
        }
      }
      if (symbols.length >= MAX_SYMBOLS_PER_FILE) break;
    }
    return symbols;
  } catch {
    return [];
  }
}

function queryKey(terms: string[]): string {
  return terms.slice(0, 32).join("|");
}

function termOverlap(text: string, terms: string[]): number {
  const haystack = text.toLowerCase();
  let overlap = 0;
  for (const term of terms) if (haystack.includes(term)) overlap += 1;
  return overlap;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Bounded in-process content scan, used only when `rg` cannot run.
 *
 * An empty set from `queryContentHits` is indistinguishable from "no file contains the
 * query", and the map then falls back to recency/lexical order while looking completely
 * healthy — MEASURED: `map puts the file that contains the query term first, not a newer
 * path-only match` went red because `execFileSync("rg", …)` was denied in the sandbox,
 * the catch swallowed it, and the newer path-only match won on recency. The module
 * already records one silent loss of this same signal (Windows path separators). This is
 * the same rule as everywhere else here: a failure must not become an empty success.
 */
function queryContentHitsInProcess(terms: string[], known: Map<string, FileEntry>): Set<string> {
  const hits = new Set<string>();
  let pattern: RegExp;
  try {
    pattern = new RegExp(terms.map(escapeRegex).join("|"), "i");
  } catch {
    return hits;
  }
  const MAX_SCANNED = 600;
  const MAX_HITS = 400;
  const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
  const MAX_FILE_BYTES = 512 * 1024;
  let scanned = 0;
  let bytes = 0;
  for (const file of [...known.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (scanned >= MAX_SCANNED || hits.size >= MAX_HITS || bytes >= MAX_TOTAL_BYTES) break;
    if (file.size > MAX_FILE_BYTES) continue;
    scanned += 1;
    try {
      const text = fs.readFileSync(file.abs, "utf8");
      bytes += text.length;
      if (pattern.test(text)) hits.add(file.rel);
    } catch {
      // an unreadable file contributes nothing, and that is its own reason
    }
  }
  return hits;
}

/** Ask ripgrep which files contain query terms. This avoids reading every
 *  source file into JS while still finding an old symbol in a generic path. */
function queryContentHits(root: string, terms: string[], known: Map<string, FileEntry>): Set<string> {
  const useful = terms.filter((term) => term.length >= 3).slice(0, 12);
  if (!useful.length) return new Set();
  try {
    const pattern = useful.map(escapeRegex).join("|");
    const output = execFileSync(
      "rg",
      [
        "-l",
        "-i",
        "--no-messages",
        "--color",
        "never",
        "-g",
        "!node_modules/**",
        "-g",
        "!.git/**",
        "-g",
        "!dist/**",
        "-g",
        "!.clasp/**",
        "-g",
        "!* .clasp/**",
        "--",
        pattern,
        ".",
      ],
      { cwd: root, encoding: "utf8", timeout: 2_500, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
    );
    const hits = new Set<string>();
    for (const raw of output.split(/\r?\n/)) {
      // ripgrep prints "./src/x.ts" on POSIX but ".\src\x.ts" on Windows. Stripping
      // only "./" left a leading ".\\", every hit failed `known.has(rel)`, and the
      // map silently lost its strongest relevance signal (exact query terms found in
      // file content) on Windows — leaving the recency/lexical sample that follows.
      const rel = raw
        .trim()
        .replace(/^[.][\\/]+/, "")
        .split(/[\\/]+/)
        .join("/");
      if (rel && known.has(rel)) hits.add(rel);
      if (hits.size >= 400) break;
    }
    return hits;
  } catch {
    // ripgrep could not run at all: not installed, or a sandbox that denies spawning a
    // child with piped stdio. Scan in process instead of reporting "nothing matched".
    return queryContentHitsInProcess(useful, known);
  }
}

/** Bounded symbol-extraction sample: direct content hits first, then path
 *  matches, recent files, and a lexical spread for generic old filenames. */
function symbolCandidates(files: FileEntry[], terms: string[], contentHits: Set<string>): Set<string> {
  const selected = new Set<string>();
  const add = (file: FileEntry): void => {
    if (selected.size < MAX_SYMBOL_FILES) selected.add(file.rel);
  };
  const byPath = files
    .map((file) => ({ file, overlap: termOverlap(file.rel, terms) }))
    .sort((a, b) => b.overlap - a.overlap || b.file.mtimeMs - a.file.mtimeMs);
  for (const item of byPath) if (contentHits.has(item.file.rel)) add(item.file);
  for (const item of byPath.slice(0, 350)) add(item.file);
  for (const file of [...files].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 250)) add(file);
  const lexical = [...files].sort((a, b) => a.rel.localeCompare(b.rel));
  const slots = Math.max(1, MAX_SYMBOL_FILES - selected.size);
  const stride = Math.max(1, Math.floor(lexical.length / slots));
  for (let i = 0; i < lexical.length && selected.size < MAX_SYMBOL_FILES; i += stride) {
    add(lexical[i]);
  }
  return selected;
}

/** Build (or reuse the cached) repo map for a root, shaped toward a query. */
export function buildRepoMap(root: string, query: string, tokenBudget = DEFAULT_TOKEN_BUDGET): string {
  try {
    const files: FileEntry[] = [];
    walk(root, root, files);
    if (!files.length) return "";

    const queryTerms = tokenize(query);
    const qKey = queryKey(queryTerms);
    const sig = signature(files);
    const cacheFile = path.join(root, ".clasp", "repomap.json");
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as CacheFile;
      if (
        cached.version === CACHE_VERSION &&
        cached.root === path.resolve(root) &&
        cached.signature === sig &&
        cached.queryKey === qKey &&
        cached.tokenBudget === tokenBudget
      ) return cached.text;
    } catch {
      // no usable cache — rebuild
    }

    const knownFiles = new Map(files.map((file) => [file.rel, file]));
    const contentHits = queryContentHits(root, queryTerms, knownFiles);
    const extractFrom = symbolCandidates(files, queryTerms, contentHits);
    const ranked = files
      .map((f) => {
        const symbols = extractFrom.has(f.rel) ? extractSymbols(f) : [];
        const haystack = `${f.rel} ${symbols.join(" ")}`.toLowerCase();
        const overlap =
          termOverlap(haystack, queryTerms) +
          (contentHits.has(f.rel) ? Math.max(2, queryTerms.length + 1) : 0);
        return { f, symbols, overlap, contentHit: contentHits.has(f.rel) };
      })
      .sort(
        (a, b) =>
          Number(b.contentHit) - Number(a.contentHit) ||
          b.overlap - a.overlap ||
          b.f.mtimeMs - a.f.mtimeMs,
      );

    const budgetChars = tokenBudget * CHARS_PER_TOKEN;
    // One directory must not own the map. Without this, a folder of scratch or
    // generated files (or a single huge source folder) consumes the whole budget and
    // the "where am I working" hint stops describing the project. The cap is a share
    // of the map, and leftover budget is refilled in rank order afterwards, so no
    // space is wasted — only the monopoly is removed.
    const perDirChars = Math.max(400, Math.floor(budgetChars / 3));
    const dirKey = (rel: string): string => {
      const parts = rel.split("/");
      // Two segments, not one: real projects keep every source file under a single
      // root (`src/…`), so a one-segment key would cap the important tree itself
      // while leaving `src/scripts` free to monopolise the map with test fixtures.
      return parts.slice(0, Math.min(2, parts.length - 1)).join("/") || ".";
    };
    const title = (r: (typeof ranked)[number]): string =>
      r.symbols.length ? `${r.f.rel}: ${r.symbols.join(", ")}` : r.f.rel;
    const lines: string[] = [];
    const deferred: { line: string; dir: string }[] = [];
    const perDir = new Map<string, number>();
    let used = 0;
    for (const r of ranked) {
      const line = title(r);
      if (used + line.length > budgetChars) continue;
      const key = dirKey(r.f.rel);
      // A file that really contains a query term is evidence, so it is never
      // deferred: the share cap binds only the filler (path/recent/lexical spread),
      // which is what stops one scratch or generated directory from owning the map.
      if (!r.contentHit && (perDir.get(key) ?? 0) + line.length > perDirChars) {
        deferred.push({ line, dir: key });
        continue;
      }
      lines.push(line);
      perDir.set(key, (perDir.get(key) ?? 0) + line.length + 1);
      used += line.length + 1;
      if (used >= budgetChars) break;
    }
    if (used < budgetChars && deferred.length) {
      // Leftover space goes to the least-represented directories first, so a second
      // directory's files are not crowded out by the sheer file count of the first.
      // With a single directory this simply uses the space, so no budget is wasted.
      const fill = deferred
        .map((item, index) => ({ ...item, index, usage: perDir.get(item.dir) ?? 0 }))
        .sort((a, b) => a.usage - b.usage || a.index - b.index);
      for (const item of fill) {
        if (used + item.line.length > budgetChars) continue;
        lines.push(item.line);
        perDir.set(item.dir, (perDir.get(item.dir) ?? 0) + item.line.length + 1);
        used += item.line.length + 1;
        if (used >= budgetChars) break;
      }
    }
    const text = lines.join("\n");

    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(
        cacheFile,
        JSON.stringify({
          version: CACHE_VERSION,
          root: path.resolve(root),
          signature: sig,
          queryKey: qKey,
          tokenBudget,
          text,
        } satisfies CacheFile),
      );
    } catch {
      // cache write is best-effort
    }
    return text;
  } catch {
    return ""; // the map is a hint, never a failure mode
  }
}

/**
 * BASELINE LINK TREE — pass A of baseline distillation: ONE compact document that
 * lists the corpus's RELEVANT paths (plus recursive counts), with no file contents.
 *
 * Owner clarification (2026-12-14): "its just showing the simple link tree first to the ai so
 * it can tell where to focus this is just one document then its to look at the correct things
 * after no??" / "its not about the max caps its about showing and counting all the acutual
 * right htings". So this module is the map the focus call reads first: the AI names the
 * files/folders/images worth opening, and only those are read afterwards. Zero model tokens,
 * no content reads (readdir/dirent names only) and no secrets: eligibility is delegated to
 * `isSamplableBaselineText` (extension allowlist + secret/junk denylist) and `START_HERE.md`
 * is omitted so orientation notes never pose as evidence.
 *
 * TWO LAYOUTS (same line vocabulary; small corpora keep the classic nested tree):
 *
 * 1. CLASSIC TREE — when the whole depth-first listing fits `maxChars`, the document is the
 *    familiar single nested tree:
 *
 *      # Baseline tree — relevant paths only (no contents; env/keys/junk excluded; START_HERE omitted)
 *      Kinds: docs N · tests N · source N · ui N · styles N · data N · configs N · scripts N · other N · images N
 *
 *      README.md
 *      package.json
 *      docs/  (1 text)
 *        setup.md
 *      shots/  (2 images)
 *        hero.png
 *        preview.jpg
 *      src/  (11 text)
 *        app.ts
 *        utils/  (9 text)
 *          index.ts
 *          schema.ts
 *          … (+7 more files — pick this folder)
 *
 * 2. PROJECT-AWARE LAYOUT — measured on the real benchmark corpus (2,162 text / 346 images /
 *    440 dirs): a depth-first listing hit 18,000 chars inside the FIRST project
 *    (CyberSkullsFoundation), so the other projects never appeared and the focus call could not
 *    choose them. When the classic tree does not fit, the document becomes:
 *
 *      # Baseline tree — ...
 *      Kinds: ...
 *
 *      <OVERVIEW>  every project/area first:
 *        container headings + each project root heading with recursive counts + its direct
 *        ("next-level") child dir headings/counts + its key files (all files when <= 6, else up
 *        to 5 key files + `… (+N more files — pick this folder)`) + direct-image listing.
 *      # Deeper detail — under each area above (every area stays visible even if this section is cut)
 *      <DETAIL>    one contiguous block per area's remaining content (non-key direct files,
 *        next-level subtrees), so every block reads as its own tree. The remaining `maxChars`
 *        is shared fairly by water-filling: blocks whose continuation fits an equal share are
 *        shown in full and their unused share rolls over to the larger blocks; the rest are
 *        trimmed to an equal share. NO project is starved or hidden. Detail blocks open with
 *        the area's full path as a context line and do not repeat files/images the overview
 *        already listed.
 *
 *    Areas are: every non-container child of the corpus root, and every non-container child of
 *    a container directory (root and containers are grouping nodes). A container is a directory
 *    whose name matches a grouping word — projects, apps, websites, sites, works, cases,
 *    clients, corpus, baselines, examples — with at least one child directory, e.g.
 *    `apps and websites` / `fully made projects` / `website design examples [...]`. A
 *    container with no child directories is treated as an area so its files stay visible.
 *    In the benchmark this yields 17 areas: 5 projects under `apps and websites/fully made
 *    projects`, 10 under `apps and websites/website design examples [...]`,
 *    `apps and websites/wordpress theme and plugin` (child `diaetist/`), and
 *    `graphical formats and designs and images`.
 *
 *    Overview budget is reserved first: the richest overview tier that fits `maxChars` is used
 *    (tier 0: headings + keys + next-level dirs + images; then drop next-level dirs; then drop
 *    keys; then images only; then headings only). If even headings-only cannot fit, the
 *    headings prefix is listed and the classic truncation line is used. Otherwise every
 *    project/area is visible before ANY deep detail, and the truncation line says deeper
 *    detail was omitted — never that whole projects were dropped:
 *      `… (tree truncated at N entries; M more paths not shown — deeper detail omitted; all
 *      projects/areas above stay visible; pick a folder to inspect its best files)`.
 *
 * LINE VOCABULARY:
 *   - Per directory: direct text files first (sorted), then direct images (sorted), then child
 *     directories (sorted). Root files sit at column 0; each level indents by two spaces.
 *   - A directory heading shows RECURSIVE counts for its whole subtree: `(T text)`, `(I images)`,
 *     or `(T text, I images)`. Image-only directories show `(I images)` and no "text" part.
 *     The heading count is whole-subtree even when the listing below it is collapsed/truncated.
 *   - Direct text files: <= 6 direct text files are all listed. Above that, up to 5 KEY files
 *     (README*, package.json, tsconfig*, config.* / *.config.*, index.*, main.*, app.*,
 *     layout.*, page.*, route.*, schema.*, *.test.* / *.spec.*, Dockerfile/Makefile; ranked in
 *     that order, then name) and `… (+N more files — pick this folder)`.
 *   - Direct images: <= 3 list their filenames; more show `… (N images — pick this folder)`.
 *   - Junk/build/hidden directories are never listed and their files are never counted. A plain
 *     `shots/` directory is special: its text is excluded (shots are not text evidence) but its
 *     png/jpg/jpeg/webp images ARE visual candidates, so it appears as an image-only directory.
 *     `.benchmark_shots`, `benchmark_shots` and `reference_shots` are excluded entirely (images
 *     included); hidden directories are excluded by the directory rule.
 *   - Output is capped at `maxChars` (default 18,000, clamped to 4,000..40,000). `maxFiles`, when
 *     given, caps how many file/image entries the TEXT lists: the classic tree stops at the cap
 *     (same as maxChars) and the project-aware detail pass stops adding entries at the cap
 *     after the overview's file entries are counted. Arrays are ALWAYS complete: caps only
 *     affect the text.
 *   - `shownPaths` = unique file + image + directory entries the text actually lists; repeated
 *     context headings in the detail section are not counted twice, and collapse hints/headers
 *     are not entries. `treeChars` = text.length, within maxChars except for the single
 *     truncation line. `totalText`/`totalImages` and the arrays are always complete.
 *
 * Sorting is plain code-unit comparison (`<` / `>`), never localeCompare, so identical trees
 * produce identical text and arrays on every machine. Symlinks are not followed. Directory
 * read errors (missing root, unreadable dir) are treated as empty, never thrown.
 *
 * NOTE on hidden files: hidden DIRECTORIES are skipped (`shouldSkipBaselineInventoryName`);
 * files are gated only by `isSamplableBaselineText`, which refuses `.env*`, key/cert files and
 * secret-named data/config files. A benign hidden config such as `.eslintrc.json` can pass the
 * same gate the distiller's map uses, and is listed like any other eligible config.
 */

import * as fs from "fs";
import * as path from "path";
import { shouldSkipBaselineInventoryName } from "./baseline-surface";
import { isSamplableBaselineText, SAMPLING_IMAGE_EXT } from "./baseline-sampling";

/* ------------------------------------------------------------------------- *
 * Public API
 * ------------------------------------------------------------------------- */

export interface LinkTreeKinds {
  docs: number;
  tests: number;
  ui: number;
  styles: number;
  data: number;
  configs: number;
  scripts: number;
  source: number;
  other: number;
}

export interface LinkTreeResult {
  /** The one-document link tree sent to the model (paths and counts only; no contents). */
  text: string;
  /** All directory rel paths that hold eligible content (posix, no trailing slash, sorted). */
  dirs: string[];
  /** Recursive {text, images} counts per directory (same keys as `dirs`). */
  dirCounts: Record<string, { text: number; images: number }>;
  /** All eligible text paths, sorted posix rel paths (START_HERE excluded). */
  textPaths: string[];
  /** All samplable image paths (png/jpg/jpeg/webp), sorted posix rel paths. */
  imagePaths: string[];
  /** Counts of textPaths by kind (sum === textPaths.length). */
  kinds: LinkTreeKinds;
  totalText: number;
  totalImages: number;
  /** Unique file + image + directory entries the text actually lists. */
  shownPaths: number;
  truncated: boolean;
  treeChars: number;
}

/** Default character cap for the tree document. */
const DEFAULT_TREE_MAX_CHARS = 18_000;
/** Smallest / largest effective cap; requested values outside are clamped. */
const MIN_TREE_MAX_CHARS = 4_000;
const MAX_TREE_MAX_CHARS = 40_000;

/** Direct text files at or below this count are all listed. */
const LIST_ALL_TEXT_FILES = 6;
/** Key files listed for a directory above the threshold. */
const KEY_FILE_LIMIT = 5;
/** Direct images at or below this count are all listed. */
const LIST_ALL_IMAGES = 3;

/** Section label that opens the project-aware detail pass. */
const DETAIL_HEADER =
  "# Deeper detail — under each area above (every area stays visible even if this section is cut)";

/** Final line when the project-aware detail pass (only) was cut. */
function detailTruncationLine(shownPaths: number, remaining: number): string {
  return `… (tree truncated at ${shownPaths} entries; ${remaining} more paths not shown — deeper detail omitted; all projects/areas above stay visible; pick a folder to inspect its best files)`;
}

/** Final line when the classic/overview listing itself was cut (whole paths may be missing). */
function classicTruncationLine(shownPaths: number, remaining: number): string {
  return `… (tree truncated at ${shownPaths} entries; ${remaining} more paths not shown — pick a folder to inspect its best files)`;
}

/**
 * Generated/dependency trees beyond `shouldSkipBaselineInventoryName` (which already handles
 * node_modules, .git, dist, hidden dirs and shot packs). Mirrors distill's DISTILL_SKIP_TREE_RE
 * plus lcov-report so the tree, the corpus map and the sampler agree on what is junk.
 */
const EXTRA_SKIP_DIR_RE =
  /^(?:build|out|coverage|lcov-report|vendor|target|__pycache__|venv|\.venv|cache|caches|backup|backups|tmp|temp|logs?|junk|handoff|compiled-output)$/i;

/** Plain `shots/`: text stays out, png/jpg/jpeg/webp images are still visual candidates. */
const PLAIN_SHOTS_DIR_RE = /^shots$/i;

/** Orientation notes are optional and may be stale; they are never tree evidence. */
const START_HERE_BASENAME_RE = /^start_here\.md$/i;

/** Grouping directories whose non-container children are project/area roots. */
const CONTAINER_DIR_RE =
  /(?:^|[\s_-])(?:projects|apps|websites|sites|works|cases|clients|corpus|baselines|examples)(?:[\s_-]|$)/i;

const INDENT_UNIT = "  ";

/* ------------------------------------------------------------------------- *
 * Path helpers + classification
 * ------------------------------------------------------------------------- */

function comparePlain(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Posix, no leading `./` or `/`, no duplicate or trailing slashes. For classification only. */
function normalizeRelPath(rel: unknown): string {
  return String(rel ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function extensionOf(lowerBase: string): string {
  const dot = lowerBase.lastIndexOf(".");
  return dot > 0 ? lowerBase.slice(dot + 1) : "";
}

const TEST_DIR_RE = /^(?:tests?|__tests__|specs?|e2e)$/i;
const TEST_FILE_RE = /\.(?:test|spec)\.[^./]+$/i;
const DOC_DIR_RE = /^(?:docs?|documentation)$/i;
const DOC_NAME_RE = /^(?:changelog|contributing|security)$/i;
const DATA_DIR_RE = /^(?:migrations?|schemas?)$/i;
const DATA_STEM_RE = /^(?:migrations?|schemas?)$/i;
const README_RE = /^readme/i;
const TSCONFIG_RE = /^tsconfig/;
const CONFIG_PREFIX_RE = /^config\./;
const CONFIG_SUFFIX_RE = /\.config\.[^./]+$/;

const DOC_EXT = new Set(["md", "mdx", "markdown", "txt"]);
const UI_EXT = new Set(["tsx", "jsx", "vue", "svelte", "html", "htm"]);
const STYLE_EXT = new Set(["css", "scss", "sass", "less"]);
const DATA_EXT = new Set(["sql", "graphql", "gql", "proto"]);
const CONFIG_EXT = new Set([
  "json",
  "jsonc",
  "yml",
  "yaml",
  "toml",
  "xml",
  "ini",
  "cfg",
  "conf",
  "properties",
]);
const SCRIPT_EXT = new Set(["sh", "bash", "zsh", "ps1", "bat", "cmd"]);
const SOURCE_EXT = new Set([
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "cts",
  "py",
  "rb",
  "go",
  "rs",
  "php",
  "java",
  "kt",
  "kts",
  "swift",
]);

/**
 * Classify a relative path into ONE kind; first match wins:
 * tests → docs → ui → styles → data → configs → scripts → source → other.
 *
 *  - tests: a `tests?` / `__tests__` / `specs?` / `e2e` directory segment, or `*.test.*` /
 *    `*.spec.*` basename.
 *  - docs: md/mdx/markdown/txt, README*, `docs?` / `documentation` directory, or a
 *    CHANGELOG/CONTRIBUTING/SECURITY stem.
 *  - ui: tsx/jsx/vue/svelte/html/htm. styles: css/scss/sass/less.
 *  - data: sql/graphql/gql/proto, a `migrations?` / `schemas?` directory segment, or a
 *    schema/migration stem (`schema.ts`, `migrations/…`).
 *  - configs: json/jsonc/yml/yaml/toml/xml/ini/cfg/conf/properties, package.json, tsconfig*,
 *    `config.*`, or a tool config (`vite.config.ts`, `jest.config.js`, `eslint.config.mjs`…).
 *  - scripts: sh/bash/zsh/ps1/bat/cmd. source: other allowed code (js/ts/py/rb/go/rs/php/…).
 *  - other: anything else (LICENSE, CSV, binaries, unknown extensions).
 */
export function classifyTreePath(rel: string): keyof LinkTreeKinds {
  const p = normalizeRelPath(rel);
  if (!p) return "other";
  const segments = p.split("/");
  const base = segments[segments.length - 1];
  const dirs = segments.slice(0, -1);
  const lowerBase = base.toLowerCase();
  const ext = extensionOf(lowerBase);
  const stem = ext ? lowerBase.slice(0, lowerBase.length - ext.length - 1) : lowerBase;

  // 1. tests
  if (TEST_FILE_RE.test(lowerBase) || dirs.some((seg) => TEST_DIR_RE.test(seg))) return "tests";
  // 2. docs
  if (
    DOC_EXT.has(ext) ||
    README_RE.test(base) ||
    dirs.some((seg) => DOC_DIR_RE.test(seg)) ||
    DOC_NAME_RE.test(stem)
  ) {
    return "docs";
  }
  // 3. ui
  if (UI_EXT.has(ext)) return "ui";
  // 4. styles
  if (STYLE_EXT.has(ext)) return "styles";
  // 5. data
  if (DATA_EXT.has(ext) || dirs.some((seg) => DATA_DIR_RE.test(seg)) || DATA_STEM_RE.test(stem)) {
    return "data";
  }
  // 6. configs
  if (
    CONFIG_EXT.has(ext) ||
    lowerBase === "package.json" ||
    TSCONFIG_RE.test(lowerBase) ||
    CONFIG_PREFIX_RE.test(lowerBase) ||
    CONFIG_SUFFIX_RE.test(lowerBase)
  ) {
    return "configs";
  }
  // 7. scripts
  if (SCRIPT_EXT.has(ext)) return "scripts";
  // 8. source
  if (SOURCE_EXT.has(ext)) return "source";
  return "other";
}

/* ------------------------------------------------------------------------- *
 * Key-file ranking for collapsed directories
 * ------------------------------------------------------------------------- */

/**
 * Rank of a direct text filename as a "key" file, or -1 when it is not one. Follows the order
 * in the spec: README*, package.json, tsconfig*, config.* / tool `*.config.*`, then entry
 * points index/main/app/layout/page/route, schema.*, test files, and Dockerfile/Makefile.
 */
function keyFileRank(base: string): number {
  const b = base.toLowerCase();
  if (README_RE.test(b)) return 0;
  if (b === "package.json") return 1;
  if (TSCONFIG_RE.test(b)) return 2;
  if (CONFIG_PREFIX_RE.test(b) || CONFIG_SUFFIX_RE.test(b)) return 3;
  if (/^(?:index|main|app|layout|page|route|schema)\.[^./]+$/.test(b)) {
    if (b.startsWith("index.")) return 4;
    if (b.startsWith("main.")) return 5;
    if (b.startsWith("app.")) return 6;
    if (b.startsWith("layout.")) return 7;
    if (b.startsWith("page.")) return 8;
    if (b.startsWith("route.")) return 9;
    return 10; // schema.*
  }
  if (TEST_FILE_RE.test(b)) return 11;
  if (b === "dockerfile" || b === "makefile" || b.startsWith("dockerfile.") || b.startsWith("makefile.")) {
    return 12;
  }
  return -1;
}

/** Up to KEY_FILE_LIMIT key files, ranked by keyFileRank then name. Deterministic. */
function pickKeyFiles(names: string[]): string[] {
  return names
    .map((name) => ({ name, rank: keyFileRank(name) }))
    .filter((item) => item.rank >= 0)
    .sort((a, b) => a.rank - b.rank || comparePlain(a.name, b.name))
    .slice(0, KEY_FILE_LIMIT)
    .map((item) => item.name);
}

/* ------------------------------------------------------------------------- *
 * Budgeted line entries
 * ------------------------------------------------------------------------- */

interface TreeEntry {
  /** Complete rendered line, including indentation. */
  line: string;
  /** True when this entry is a unique file/image/dir path the text lists. */
  counts: boolean;
  /** True for file/image entries (subject to maxFiles). */
  fileLike: boolean;
}

/**
 * Accumulates rendered lines up to a character cap. Sticky: after the first line that does not
 * fit, every further push fails so callers can stop at a clean line boundary.
 */
class EntrySink {
  readonly entries: TreeEntry[] = [];
  chars = 0;
  aborted = false;

  constructor(private readonly charCap: number) {}

  push(line: string, opts?: { counts?: boolean; fileLike?: boolean }): boolean {
    if (this.aborted) return false;
    const added = (this.entries.length > 0 ? 1 : 0) + line.length;
    if (this.chars + added > this.charCap) {
      this.aborted = true;
      return false;
    }
    this.entries.push({
      line,
      counts: opts?.counts !== false,
      fileLike: opts?.fileLike === true,
    });
    this.chars += added;
    return true;
  }
}

/* ------------------------------------------------------------------------- *
 * Walk + build
 * ------------------------------------------------------------------------- */

function emptyKinds(): LinkTreeKinds {
  return { docs: 0, tests: 0, ui: 0, styles: 0, data: 0, configs: 0, scripts: 0, source: 0, other: 0 };
}

/** Overview richness tiers, richest first. */
const OVERVIEW_TIERS = [0, 1, 2, 3, 4] as const;
const TIER_ALL = 0; // keys + next-level dirs + images
const TIER_NO_NEXT = 1; // keys + images
const TIER_NO_KEYS = 2; // next-level dirs + images
const TIER_IMAGES_ONLY = 3; // images
const TIER_HEADINGS = 4; // headings only

interface OverviewResult {
  entries: TreeEntry[];
  chars: number;
  complete: boolean;
  fileCount: number;
  shownDirs: Set<string>;
  shownTextRels: Set<string>;
  listedImageDirs: Set<string>;
}

interface DetailBlock {
  entries: TreeEntry[];
  /** False when generation hit its own cap (more lines exist than were generated). */
  complete: boolean;
}

/**
 * Build the compact link tree for `root`.
 *
 * Walks once with readdir/dirents only (never opens a file), sorts deterministically, and
 * returns the text plus the complete path/dir arrays for the focus resolver. `opts.maxChars`
 * defaults to 18,000 and is clamped to 4,000..40,000; `opts.maxFiles` optionally caps how many
 * file/image entries the text lists. Both caps only change the text (`shownPaths`/`truncated`),
 * never the arrays.
 *
 * Small corpora get the classic nested tree. When the classic tree would not fit, a project-aware
 * overview lists every area first (with next-level dirs, recursive counts and key files), then a
 * round-robin detail pass spends the remaining characters fairly across all areas.
 */
export function buildLinkTree(
  root: string,
  opts?: { maxChars?: number; maxFiles?: number },
): LinkTreeResult {
  const requestedChars =
    typeof opts?.maxChars === "number" && Number.isFinite(opts.maxChars)
      ? Math.floor(opts.maxChars)
      : DEFAULT_TREE_MAX_CHARS;
  const maxChars = Math.max(MIN_TREE_MAX_CHARS, Math.min(MAX_TREE_MAX_CHARS, requestedChars));
  const requestedMaxFiles =
    typeof opts?.maxFiles === "number" && Number.isFinite(opts.maxFiles)
      ? Math.floor(opts.maxFiles)
      : Number.POSITIVE_INFINITY;
  const maxFiles = Math.max(0, requestedMaxFiles);

  const rootAbs = path.resolve(String(root ?? ""));
  const textPaths: string[] = [];
  const imagePaths: string[] = [];
  const kinds = emptyKinds();

  /**
   * Single deterministic walk. `imagesOnly` is true inside a plain `shots/` directory: only
   * samplable images are collected there (its text is excluded from evidence).
   */
  const walk = (absDir: string, relDir: string, imagesOnly: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return; // unreadable / missing: treat as empty, never throw
    }
    entries.sort((a, b) => comparePlain(a.name, b.name));
    for (const entry of entries) {
      const name = entry.name;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (entry.isDirectory()) {
        if (PLAIN_SHOTS_DIR_RE.test(name)) {
          // Plain shots/: images are visual candidates, text stays out.
          walk(path.join(absDir, name), rel, true);
          continue;
        }
        if (shouldSkipBaselineInventoryName(name) || EXTRA_SKIP_DIR_RE.test(name)) continue;
        walk(path.join(absDir, name), rel, imagesOnly);
        continue;
      }
      // Regular files only: symlinks, sockets, devices are never followed or counted.
      if (!entry.isFile()) continue;
      if (SAMPLING_IMAGE_EXT.test(name)) {
        imagePaths.push(rel);
        continue;
      }
      if (imagesOnly) continue;
      if (!isSamplableBaselineText(rel)) continue;
      if (START_HERE_BASENAME_RE.test(name)) continue;
      textPaths.push(rel);
      kinds[classifyTreePath(rel)] += 1;
    }
  };
  walk(rootAbs, "", false);

  textPaths.sort(comparePlain);
  imagePaths.sort(comparePlain);

  /* ---- per-directory direct lists + recursive counts (only dirs with eligible content) ---- */
  const dirTextCount = new Map<string, number>();
  const dirImageCount = new Map<string, number>();
  const directText = new Map<string, string[]>();
  const directImages = new Map<string, string[]>();
  const dirSet = new Set<string>();

  const addPath = (rel: string, isImage: boolean): void => {
    const parts = rel.split("/");
    const base = parts.pop() as string;
    const dir = parts.join("/");
    const direct = isImage ? directImages : directText;
    const list = direct.get(dir);
    if (list) list.push(base);
    else direct.set(dir, [base]);
    let acc = "";
    for (const segment of parts) {
      acc = acc ? `${acc}/${segment}` : segment;
      dirSet.add(acc);
      if (isImage) dirImageCount.set(acc, (dirImageCount.get(acc) ?? 0) + 1);
      else dirTextCount.set(acc, (dirTextCount.get(acc) ?? 0) + 1);
    }
  };
  for (const rel of textPaths) addPath(rel, false);
  for (const rel of imagePaths) addPath(rel, true);
  for (const list of directText.values()) list.sort(comparePlain);
  for (const list of directImages.values()) list.sort(comparePlain);

  const dirs = [...dirSet].sort(comparePlain);
  const dirCounts = Object.fromEntries(
    dirs.map((dir) => [dir, { text: dirTextCount.get(dir) ?? 0, images: dirImageCount.get(dir) ?? 0 }]),
  ) as Record<string, { text: number; images: number }>;

  /** Direct child directories per directory (root key is ""); sorted because `dirs` is sorted. */
  const childDirs = new Map<string, string[]>();
  for (const dir of dirs) {
    const cut = dir.lastIndexOf("/");
    const parent = cut >= 0 ? dir.slice(0, cut) : "";
    const list = childDirs.get(parent);
    if (list) list.push(dir);
    else childDirs.set(parent, [dir]);
  }

  /* ---- shared render helpers ---- */
  const totalText = textPaths.length;
  const totalImages = imagePaths.length;
  const totalEntries = totalText + totalImages + dirs.length;

  const header =
    "# Baseline tree — relevant paths only (no contents; env/keys/junk excluded; START_HERE omitted)\n" +
    `Kinds: docs ${kinds.docs} · tests ${kinds.tests} · source ${kinds.source} · ui ${kinds.ui} · styles ${kinds.styles}` +
    ` · data ${kinds.data} · configs ${kinds.configs} · scripts ${kinds.scripts} · other ${kinds.other} · images ${totalImages}`;

  const indentOf = (depth: number): string => INDENT_UNIT.repeat(depth);
  const joinRel = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);
  const countLabel = (dir: string): string => {
    const counts = dirCounts[dir] ?? { text: 0, images: 0 };
    if (counts.text > 0 && counts.images > 0) return `(${counts.text} text, ${counts.images} images)`;
    if (counts.text > 0) return `(${counts.text} text)`;
    return `(${counts.images} images)`;
  };

  /** List a directory's direct text files (optionally skipping rels already shown). */
  const emitTextListing = (
    sink: EntrySink,
    dir: string,
    depth: number,
    skip: Set<string> | null,
    onShown?: (rel: string) => void,
  ): boolean => {
    const all = directText.get(dir) ?? [];
    const texts = skip && skip.size > 0 ? all.filter((name) => !skip.has(joinRel(dir, name))) : all;
    const indent = indentOf(depth);
    if (texts.length <= LIST_ALL_TEXT_FILES) {
      for (const name of texts) {
        if (!sink.push(indent + name, { fileLike: true })) return false;
        onShown?.(joinRel(dir, name));
      }
      return true;
    }
    const keys = pickKeyFiles(texts);
    for (const name of keys) {
      if (!sink.push(indent + name, { fileLike: true })) return false;
      onShown?.(joinRel(dir, name));
    }
    return sink.push(`${indent}… (+${texts.length - keys.length} more files — pick this folder)`, {
      counts: false,
    });
  };

  /** List a directory's direct images (filenames when <= 3, otherwise a folder-pick hint). */
  const emitImageListing = (
    sink: EntrySink,
    dir: string,
    depth: number,
    onListed?: () => void,
  ): boolean => {
    const images = directImages.get(dir) ?? [];
    if (images.length === 0) return true;
    const indent = indentOf(depth);
    if (images.length <= LIST_ALL_IMAGES) {
      for (const name of images) {
        if (!sink.push(indent + name, { fileLike: true })) return false;
      }
      onListed?.();
      return true;
    }
    const ok = sink.push(`${indent}… (${images.length} images — pick this folder)`, { counts: false });
    if (ok) onListed?.();
    return ok;
  };

  /** Emit a directory heading. `counts` is false for detail context headings already shown. */
  const emitDirLine = (sink: EntrySink, dir: string, depth: number, counts: boolean): boolean => {
    const name = dir.slice(dir.lastIndexOf("/") + 1);
    return sink.push(`${indentOf(depth)}${name}/  ${countLabel(dir)}`, { counts });
  };

  /** Classic nested subtree (also used for detail child-dir subtrees). */
  const emitClassicSubtree = (
    sink: EntrySink,
    dir: string,
    depth: number,
    skipText: Set<string> | null,
    skipImagesHere: boolean,
  ): boolean => {
    if (!emitTextListing(sink, dir, depth, skipText)) return false;
    if (!skipImagesHere && !emitImageListing(sink, dir, depth)) return false;
    for (const child of childDirs.get(dir) ?? []) {
      if (!emitDirLine(sink, child, depth, true)) return false;
      if (!emitClassicSubtree(sink, child, depth + 1, null, false)) return false;
    }
    return true;
  };

  /** Result for a classic (depth-first) listing that could not be completed. */
  const buildClassicTruncatedResult = (entries: TreeEntry[]): LinkTreeResult => {
    const body = entries.map((entry) => entry.line).join("\n");
    let text = header;
    if (body) text += `\n\n${body}`;
    const shownPaths = entries.reduce((sum, entry) => sum + (entry.counts ? 1 : 0), 0);
    const remaining = Math.max(0, totalEntries - shownPaths);
    text += `\n${classicTruncationLine(shownPaths, remaining)}`;
    return {
      text,
      dirs,
      dirCounts,
      textPaths,
      imagePaths,
      kinds,
      totalText,
      totalImages,
      shownPaths,
      truncated: true,
      treeChars: text.length,
    };
  };

  /* ---- 1. classic depth-first tree (exact fit) ---- */
  const classicCap = Math.max(0, maxChars - header.length - 2);
  const classicSink = new EntrySink(classicCap);
  emitClassicSubtree(classicSink, "", 0, null, false);
  if (!classicSink.aborted) {
    const kept: TreeEntry[] = [];
    let keptFiles = 0;
    let truncated = false;
    for (const entry of classicSink.entries) {
      if (entry.fileLike) {
        if (keptFiles >= maxFiles) {
          truncated = true;
          break;
        }
        keptFiles += 1;
      }
      kept.push(entry);
    }
    let text = header;
    if (kept.length > 0) text += `\n\n${kept.map((entry) => entry.line).join("\n")}`;
    const shownPaths = kept.reduce((sum, entry) => sum + (entry.counts ? 1 : 0), 0);
    if (truncated) {
      const remaining = Math.max(0, totalEntries - shownPaths);
      text += `\n${classicTruncationLine(shownPaths, remaining)}`;
    }
    return {
      text,
      dirs,
      dirCounts,
      textPaths,
      imagePaths,
      kinds,
      totalText,
      totalImages,
      shownPaths,
      truncated,
      treeChars: text.length,
    };
  }

  /* ---- 2. project-aware layout: overview first, then fair detail ---- */
  const areaSet = new Set<string>();
  const containerSet = new Set<string>();
  const areas: string[] = [];
  const containers: string[] = [];
  const detectAreas = (dir: string): void => {
    for (const child of childDirs.get(dir) ?? []) {
      const name = child.slice(child.lastIndexOf("/") + 1);
      if (CONTAINER_DIR_RE.test(name) && (childDirs.get(child)?.length ?? 0) > 0) {
        containerSet.add(child);
        containers.push(child);
        detectAreas(child);
      } else {
        areaSet.add(child);
        areas.push(child);
      }
    }
  };
  detectAreas("");

  // No child dirs at all (flat root): nothing to make breadth-first; list the classic prefix.
  if (areas.length === 0) return buildClassicTruncatedResult(classicSink.entries);

  /** Every dir the overview may print: root, containers, areas and the areas' direct children. */
  const overviewSkeleton = new Set<string>([""]);
  for (const area of areas) {
    const parts = area.split("/");
    for (let i = 1; i <= parts.length; i += 1) overviewSkeleton.add(parts.slice(0, i).join("/"));
    for (const child of childDirs.get(area) ?? []) overviewSkeleton.add(child);
  }

  const overviewCap = Math.max(0, maxChars - header.length - 2);

  const buildOverview = (tier: number): OverviewResult => {
    const sink = new EntrySink(overviewCap);
    const allowKeys = tier <= TIER_NO_NEXT;
    const allowNext = tier === TIER_ALL || tier === TIER_NO_KEYS;
    const allowImages = tier <= TIER_IMAGES_ONLY;
    const shownDirs = new Set<string>();
    const shownTextRels = new Set<string>();
    const listedImageDirs = new Set<string>();

    const visit = (dir: string, depth: number): boolean => {
      const isArea = areaSet.has(dir);
      if (dir === "" || containerSet.has(dir) || isArea) {
        if (allowKeys && !emitTextListing(sink, dir, depth, null, (rel) => shownTextRels.add(rel))) {
          return false;
        }
        if (allowImages && !emitImageListing(sink, dir, depth, () => listedImageDirs.add(dir))) {
          return false;
        }
      }
      for (const child of childDirs.get(dir) ?? []) {
        if (!overviewSkeleton.has(child)) continue;
        if (isArea) {
          if (!allowNext) continue;
          if (!emitDirLine(sink, child, depth, true)) return false;
          shownDirs.add(child);
          continue;
        }
        if (!emitDirLine(sink, child, depth, true)) return false;
        shownDirs.add(child);
        if (!visit(child, depth + 1)) return false;
      }
      return true;
    };
    visit("", 0);
    return {
      entries: sink.entries,
      chars: sink.chars,
      complete: !sink.aborted,
      fileCount: sink.entries.reduce((sum, entry) => sum + (entry.fileLike ? 1 : 0), 0),
      shownDirs,
      shownTextRels,
      listedImageDirs,
    };
  };

  let overview: OverviewResult | null = null;
  for (const tier of OVERVIEW_TIERS) {
    const candidate = buildOverview(tier);
    if (!candidate.complete) continue;
    if (candidate.fileCount > maxFiles) continue;
    overview = candidate;
    break;
  }
  if (!overview) {
    // Even headings-only could not fit: list the heading prefix and say paths were dropped.
    return buildClassicTruncatedResult(buildOverview(TIER_HEADINGS).entries);
  }

  const overviewBody = overview.entries.map((entry) => entry.line).join("\n");
  const overviewShown = overview.entries.reduce((sum, entry) => sum + (entry.counts ? 1 : 0), 0);
  const overviewFileCount = overview.fileCount;
  const shownTextRels = overview.shownTextRels;
  const listedImageDirs = overview.listedImageDirs;

  const hasRemainingText = (dir: string): boolean => {
    for (const name of directText.get(dir) ?? []) {
      if (!shownTextRels.has(joinRel(dir, name))) return true;
    }
    return false;
  };
  const hasUnlistedImages = (dir: string): boolean =>
    (directImages.get(dir)?.length ?? 0) > 0 && !listedImageDirs.has(dir);
  const blockHasContent = (kind: "root" | "container" | "area", dir: string): boolean => {
    if (hasRemainingText(dir) || hasUnlistedImages(dir)) return true;
    return kind === "area" && (childDirs.get(dir)?.length ?? 0) > 0;
  };

  const overviewOnlyResult = (): LinkTreeResult => {
    const anyDetail = blockHasContent("root", "") || containers.some((dir) => blockHasContent("container", dir)) || areas.some((dir) => blockHasContent("area", dir));
    let text = `${header}\n\n${overviewBody}`;
    if (anyDetail) {
      const remaining = Math.max(0, totalEntries - overviewShown);
      text += `\n${detailTruncationLine(overviewShown, remaining)}`;
    }
    return {
      text,
      dirs,
      dirCounts,
      textPaths,
      imagePaths,
      kinds,
      totalText,
      totalImages,
      shownPaths: overviewShown,
      truncated: anyDetail,
      treeChars: text.length,
    };
  };

  // Detail body room after header + blank line + overview + blank line + detail heading + newline.
  const detailBudget =
    maxChars - (header.length + 2 + overviewBody.length + 2 + DETAIL_HEADER.length + 1);
  const detailFileBudget = maxFiles - overviewFileCount;
  if (detailBudget <= 0 || detailFileBudget <= 0) return overviewOnlyResult();

  /* ---- detail blocks (root / container leftovers, then one block per area) ---- */
  const detailCap = detailBudget + 64;
  const blocks: DetailBlock[] = [];
  const addBlock = (build: (sink: EntrySink) => void, content: boolean): void => {
    if (!content) return;
    const sink = new EntrySink(detailCap);
    build(sink);
    blocks.push({ entries: sink.entries, complete: !sink.aborted });
  };

  const buildRootBlock = (sink: EntrySink): void => {
    if (!hasRemainingText("") && !hasUnlistedImages("")) return;
    if (!sink.push("./", { counts: false })) return;
    if (hasRemainingText("") && !emitTextListing(sink, "", 1, shownTextRels)) return;
    if (hasUnlistedImages("")) emitImageListing(sink, "", 1);
  };
  const buildContainerBlock = (dir: string) => (sink: EntrySink): void => {
    if (!hasRemainingText(dir) && !hasUnlistedImages(dir)) return;
    if (!sink.push(`${dir}/`, { counts: false })) return;
    if (hasRemainingText(dir) && !emitTextListing(sink, dir, 1, shownTextRels)) return;
    if (hasUnlistedImages(dir)) emitImageListing(sink, dir, 1);
  };
  const buildAreaBlock = (dir: string) => (sink: EntrySink): void => {
    if (!sink.push(`${dir}/`, { counts: false })) return;
    if (hasRemainingText(dir) && !emitTextListing(sink, dir, 1, shownTextRels)) return;
    if (hasUnlistedImages(dir) && !emitImageListing(sink, dir, 1)) return;
    for (const child of childDirs.get(dir) ?? []) {
      const childShown = overview.shownDirs.has(child);
      if (!emitDirLine(sink, child, 1, !childShown)) return;
      if (!emitClassicSubtree(sink, child, 2, null, false)) return;
    }
  };

  addBlock(buildRootBlock, blockHasContent("root", ""));
  for (const dir of containers) addBlock(buildContainerBlock(dir), blockHasContent("container", dir));
  for (const dir of areas) addBlock(buildAreaBlock(dir), blockHasContent("area", dir));

  /*
   * Fair, CONTIGUOUS block allocation (water-filling): each area's detail lines stay together so
   * the section reads as one tree per area. Blocks whose full continuation fits an equal share
   * are shown in full; their unused share rolls over to the larger blocks. Every block that gets
   * a non-zero share is kept whole up to its share, so depth is spread across all projects
   * instead of being consumed by the first one.
   */
  const blockCost = (block: DetailBlock): number => {
    if (!block.complete) return Number.POSITIVE_INFINITY;
    let cost = 0;
    for (const entry of block.entries) cost += (cost > 0 ? 1 : 0) + entry.line.length;
    return cost;
  };
  const budgets = blocks.map(() => 0);
  let allocatable = detailBudget - Math.max(0, blocks.length - 1);
  let pending = blocks.map((_, index) => index);
  while (pending.length > 0 && allocatable > 0) {
    const share = Math.floor(allocatable / pending.length);
    const nextPending: number[] = [];
    let finalizedAny = false;
    for (const index of pending) {
      const cost = blockCost(blocks[index]);
      if (cost <= share) {
        budgets[index] = cost;
        allocatable -= cost;
        finalizedAny = true;
      } else {
        nextPending.push(index);
      }
    }
    if (!finalizedAny) {
      for (const index of pending) budgets[index] = share;
      allocatable -= share * pending.length;
      break;
    }
    pending = nextPending;
  }

  // maxFiles is shared across blocks with the same water-filling rule as characters, so a hard
  // file cap cannot hand every remaining file to the first project.
  const blockFileCounts = blocks.map((block) =>
    block.entries.reduce((sum, entry) => sum + (entry.fileLike ? 1 : 0), 0),
  );
  const fileBudgets = blocks.map(() => 0);
  let allocatableFiles = detailFileBudget;
  let pendingFiles = blocks.map((_, index) => index).filter((index) => blockFileCounts[index] > 0);
  while (pendingFiles.length > 0 && allocatableFiles > 0) {
    const share = Math.floor(allocatableFiles / pendingFiles.length);
    const nextPending: number[] = [];
    let finalizedAny = false;
    for (const index of pendingFiles) {
      if (blockFileCounts[index] <= share) {
        fileBudgets[index] = blockFileCounts[index];
        allocatableFiles -= blockFileCounts[index];
        finalizedAny = true;
      } else {
        nextPending.push(index);
      }
    }
    if (!finalizedAny) {
      for (const index of pendingFiles) fileBudgets[index] = share;
      allocatableFiles -= share * pendingFiles.length;
      break;
    }
    pendingFiles = nextPending;
  }

  const detailOrder: TreeEntry[] = [];
  let detailTruncated = false;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    const budget = budgets[index];
    const fileBudget = fileBudgets[index];
    const kept: TreeEntry[] = [];
    let keptChars = 0;
    let keptFiles = 0;
    for (const entry of block.entries) {
      const added = (kept.length > 0 ? 1 : 0) + entry.line.length;
      if (keptChars + added > budget) break;
      if (entry.fileLike && keptFiles >= fileBudget) break;
      kept.push(entry);
      keptChars += added;
      if (entry.fileLike) keptFiles += 1;
    }
    const usable = kept.some((entry) => entry.counts);
    if (block.complete && kept.length === block.entries.length) {
      // A fully rendered block with nothing but context/hint repeats the overview's folder hint;
      // drop it silently (that is collapse, not truncation).
      if (usable) detailOrder.push(...kept);
    } else {
      detailTruncated = true;
      // Never print a block that only has its context heading: it would be a dead path line.
      if (usable) detailOrder.push(...kept);
    }
  }

  let text = `${header}\n\n${overviewBody}`;
  if (detailOrder.length > 0) {
    text += `\n\n${DETAIL_HEADER}\n${detailOrder.map((entry) => entry.line).join("\n")}`;
  }
  const detailShown = detailOrder.reduce((sum, entry) => sum + (entry.counts ? 1 : 0), 0);
  const shownPaths = overviewShown + detailShown;
  if (detailTruncated) {
    const remaining = Math.max(0, totalEntries - shownPaths);
    text += `\n${detailTruncationLine(shownPaths, remaining)}`;
  }
  return {
    text,
    dirs,
    dirCounts,
    textPaths,
    imagePaths,
    kinds,
    totalText,
    totalImages,
    shownPaths,
    truncated: detailTruncated,
    treeChars: text.length,
  };
}

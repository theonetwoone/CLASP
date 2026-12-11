// Opt-in multi-pass baseline → STANDARD distillation.
// Map (free) → LLM path pick → sample → compile → gap amend.
// Never auto-runs on every agent loop.

import * as fs from "fs";
import * as path from "path";
import { Provider } from "../providers/types";
import { shouldSkipBaselineInventoryName } from "./baseline-surface";
import { resolveBaselineDir } from "./expectations";
import { normalizeStandardSectionHeadings } from "./standard-quality";
import { judgeStandardQuality } from "./quality-judge";
import { mergeStandardBodies, readPriorStandardForMerge, saveStandard } from "./standards";
import {
  normalizeTokenBudgets,
  resolveDistillCoverage,
  TokenBudgetSettings,
} from "./token-budgets";

const START_HERE_CAP = 8000;
const SAMPLE_FILE_CAP = 3500;
/** Hard cap across all coverage batches (large benchmarks need many samples). */
const MAX_SAMPLE_FILES = 120;
/** Per-batch sample size for family-note passes (keeps each LLM call bounded). */
const BATCH_SAMPLE_SIZE = 12;
/** Max family-note / coverage batches per distill — mega-analysis like ingest coverage. */
const MAX_COVERAGE_BATCHES = 12;
/** Safety only — real corpora can be 100k+; never pretend we mapped 1.5k of 125k. */
const MAX_TOTAL_ENTRIES = 500_000;
const RESPONSE_CAP = 256 * 1024;
const FAMILY_NOTE_CAP = 8_000;
const TEXT_EXT =
  /\.(md|txt|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|json|vue|svelte|py|rs|go|php|sql|yml|yaml|toml|xml|svg|csv|sh|bat|ps1)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|ico|avif)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|mkv|avi)$/i;
const PDF_EXT = /\.pdf$/i;

export interface BaselineProject {
  /** Relative project root (e.g. apps/chappie or cystyle). */
  root: string;
  files: number;
  textFiles: number;
  textBytes: number;
  /** Heuristic scale from size + craft signals. */
  ambition: "small" | "medium" | "large" | "massive";
  /** Markers: package.json, design-system, multi-view, docs, etc. */
  signals: string[];
  /** Suggested share of the sample budget (relative weight). */
  priorityWeight: number;
}

export interface DistillPathPriority {
  path: string;
  project?: string;
  reason?: string;
}

export interface CorpusMapStats {
  /** Craft / survey files (skipped trees excluded). */
  files: number;
  /** Craft dirs (skipped trees excluded). */
  dirs: number;
  /** Entire tree including node_modules / hidden / shot packs. */
  totalFiles: number;
  totalDirs: number;
  totalBytes: number;
  skippedFiles: number;
  skippedDirs: number;
  skippedBytes: number;
  textFiles: number;
  textBytes: number;
  imageFiles: number;
  videoFiles: number;
  pdfFiles: number;
  otherFiles: number;
  byExt: Record<string, number>;
  topDirs: string[];
  largestText: Array<{ rel: string; bytes: number }>;
  hasStartHere: boolean;
  hasApps: boolean;
  hasResearch: boolean;
  /** Detected domain axes present in the corpus (drives STANDARD sections). */
  domains: string[];
  /** Separated projects / apps sensed from tree structure. */
  projects: BaselineProject[];
  sampleBudget: number;
  coverageBatches: number;
  walkMs: number;
  truncated: boolean;
}

export interface DistillReport {
  at: number;
  baselineRoot: string;
  map: CorpusMapStats;
  pathsRead: string[];
  /** Why paths were chosen (from structure + brain prioritization). */
  pathPriorities?: DistillPathPriority[];
  themes?: string[];
  projects?: BaselineProject[];
  /** Human-readable priority notes from the path-pick brain. */
  priorityNotes?: string;
  budget?: {
    sampleBudget: number;
    coverageBatches: number;
    pathsRead: number;
    craftFiles: number;
    /** Approximate % of craft files opened this run. */
    coveragePct: number;
    mode?: "auto" | "manual";
  };
  passes: string[];
  chars: number;
  bullets: number;
  name: string;
  file?: string;
  gapNote?: string;
}

export interface DistillBaselineResult {
  ok: boolean;
  name: string;
  file?: string;
  draftFile?: string;
  chars?: number;
  bullets?: number;
  error?: string;
  contentPreview?: string;
  report?: DistillReport;
  map?: CorpusMapStats;
}

function reportPath(projectRoot: string): string {
  return path.join(projectRoot, ".clasp", "distill-last.json");
}

export function loadDistillReport(projectRoot: string): DistillReport | null {
  try {
    return JSON.parse(fs.readFileSync(reportPath(projectRoot), "utf8")) as DistillReport;
  } catch {
    return null;
  }
}

export type DistillFreshness =
  | { status: "no_baseline"; hint: string }
  | { status: "no_report"; hint: string }
  | { status: "fresh"; hint: string; mappedThen: number; mappedNow: number }
  | { status: "stale"; hint: string; mappedThen: number; mappedNow: number };

/**
 * Compare last distill snapshot to the live baseline map.
 * Used to nudge re-DISTILL when the user adds material — never auto-runs distill.
 */
export function assessDistillFreshness(
  projectRoot: string,
  baselineDir?: string,
): DistillFreshness {
  const root = resolveBaselineDir(baselineDir);
  if (!root) {
    return {
      status: "no_baseline",
      hint: "no baseline directory — set one in SETUP before distill/re-distill",
    };
  }
  const report = loadDistillReport(projectRoot);
  const now = mapCorpus(root, { includeSkippedTrees: false });
  if (!report?.map) {
    return {
      status: "no_report",
      hint:
        "no prior distill report — SETUP → DISTILL STANDARD (or ask RUN to distill) anytime; " +
        "re-run after you add baseline material",
    };
  }
  const thenFiles = report.map.files ?? 0;
  const sameRoot =
    path.resolve(report.baselineRoot || "") === path.resolve(root);
  const craftGrew =
    now.files >= thenFiles + 5 || (thenFiles > 0 && now.files >= Math.ceil(thenFiles * 1.15));
  if (!sameRoot || craftGrew) {
    return {
      status: "stale",
      mappedThen: thenFiles,
      mappedNow: now.files,
      hint: !sameRoot
        ? `baseline path changed since last distill — re-DISTILL STANDARD to refresh ## STANDARD`
        : `baseline grew since last distill (craft ${thenFiles} → ${now.files} files) — re-DISTILL STANDARD or ask RUN to re-distill`,
    };
  }
  return {
    status: "fresh",
    mappedThen: thenFiles,
    mappedNow: now.files,
    hint:
      `last distill still matches craft corpus size (~${now.files} files); re-DISTILL anytime to refresh`,
  };
}

function saveDistillReport(projectRoot: string, report: DistillReport): void {
  const file = reportPath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
}

function readCapped(file: string, cap: number): string {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (raw.length <= cap) return raw.trim();
    return `${raw.slice(0, cap).trimEnd()}\n… [truncated]`;
  } catch {
    return "";
  }
}

function safeRel(root: string, abs: string): string {
  return path.relative(root, abs).replace(/\\/g, "/");
}

function fileBytes(abs: string): number {
  try {
    return fs.statSync(abs).size;
  } catch {
    return 0;
  }
}

/** Count every file/dir/byte under a skipped tree (node_modules, .git, …). */
function countSkippedTree(dir: string, budget: { left: number }): {
  files: number;
  dirs: number;
  bytes: number;
  truncated: boolean;
} {
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let truncated = false;
  const walk = (d: string): void => {
    if (budget.left <= 0) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (budget.left <= 0) {
        truncated = true;
        return;
      }
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        dirs += 1;
        budget.left -= 1;
        walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      files += 1;
      budget.left -= 1;
      bytes += fileBytes(full);
    }
  };
  walk(dir);
  return { files, dirs, bytes, truncated };
}

/**
 * Full recursive inventory of the baseline tree — free, no LLM.
 * By default counts skipped trees (node_modules / hidden / shot packs) so
 * estimates match Explorer. Pass `includeSkippedTrees: false` for a craft-only
 * walk (freshness nudges) that still has no depth/file fake-caps.
 */
export function mapCorpus(
  baselineRoot: string,
  opts?: { includeSkippedTrees?: boolean },
): CorpusMapStats {
  const includeSkipped = opts?.includeSkippedTrees !== false;
  const t0 = Date.now();
  let files = 0;
  let dirs = 0;
  let totalFiles = 0;
  let totalDirs = 0;
  let totalBytes = 0;
  let skippedFiles = 0;
  let skippedDirs = 0;
  let skippedBytes = 0;
  let textFiles = 0;
  let textBytes = 0;
  let imageFiles = 0;
  let videoFiles = 0;
  let pdfFiles = 0;
  let otherFiles = 0;
  let truncated = false;
  const budget = { left: MAX_TOTAL_ENTRIES };
  const byExt: Record<string, number> = {};
  const dirCounts = new Map<string, number>();
  const largestCandidates: Array<{ rel: string; bytes: number }> = [];
  const projectBag = new Map<
    string,
    { files: number; textFiles: number; textBytes: number; signals: Set<string> }
  >();

  const walkCraft = (dir: string): void => {
    if (budget.left <= 0) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (budget.left <= 0) {
        truncated = true;
        return;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (shouldSkipBaselineInventoryName(e.name)) {
          if (includeSkipped) {
            skippedDirs += 1;
            totalDirs += 1;
            budget.left -= 1;
            const sk = countSkippedTree(full, budget);
            skippedFiles += sk.files;
            skippedDirs += sk.dirs;
            skippedBytes += sk.bytes;
            totalFiles += sk.files;
            totalDirs += sk.dirs;
            totalBytes += sk.bytes;
            if (sk.truncated) truncated = true;
          }
          continue;
        }
        dirs += 1;
        totalDirs += 1;
        budget.left -= 1;
        const top = safeRel(baselineRoot, full).split("/")[0] || e.name;
        dirCounts.set(top, (dirCounts.get(top) || 0) + 1);
        walkCraft(full);
        continue;
      }
      if (!e.isFile()) continue;
      const bytes = fileBytes(full);
      files += 1;
      totalFiles += 1;
      totalBytes += bytes;
      budget.left -= 1;
      const ext = path.extname(e.name).toLowerCase() || "(none)";
      byExt[ext] = (byExt[ext] || 0) + 1;
      const rel = safeRel(baselineRoot, full);
      if (TEXT_EXT.test(e.name)) {
        textFiles += 1;
        textBytes += bytes;
        noteProjectSignal(projectBag, rel, bytes, true);
        if (bytes > 0 && bytes <= 200_000) {
          largestCandidates.push({ rel, bytes });
        }
      } else if (IMAGE_EXT.test(e.name)) {
        imageFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
      } else if (VIDEO_EXT.test(e.name)) {
        videoFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
      } else if (PDF_EXT.test(e.name)) {
        pdfFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
        const p = projectBag.get(projectBucketKey(rel));
        p?.signals.add("papers");
      } else {
        otherFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
      }
    }
  };
  walkCraft(baselineRoot);

  largestCandidates.sort((a, b) => b.bytes - a.bytes);
  const topDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, n]) => `${name}/ (${n})`);

  const hasApps =
    dirCounts.has("apps") ||
    [...dirCounts.keys()].some((d) => /app|demo|example|website|site/i.test(d));
  const hasResearch = [...dirCounts.keys()].some((d) =>
    /research|paper|ref|benchmark|doc/i.test(d),
  );
  const hasImagery =
    imageFiles >= 20 ||
    [...dirCounts.keys()].some((d) => /image|graphical|design|shot|visual|art/i.test(d));
  const hasCodeSystems =
    (byExt[".ts"] || 0) + (byExt[".tsx"] || 0) + (byExt[".js"] || 0) + (byExt[".py"] || 0) >= 40;
  const hasDocs =
    pdfFiles >= 1 ||
    (byExt[".md"] || 0) >= 20 ||
    hasResearch;

  const domains: string[] = [];
  if (hasApps || (byExt[".css"] || 0) >= 5 || (byExt[".html"] || 0) >= 5) {
    domains.push("ui_craft");
  }
  if (hasCodeSystems) domains.push("code_systems");
  if (hasImagery) domains.push("imagery");
  if (hasDocs) domains.push("documents");
  if (files >= 200 || totalFiles >= 5000) domains.push("project_scale");
  if (!domains.length) domains.push("general_craft");

  const projects = finalizeProjects(projectBag);

  // Scale sample budget with craft size + domain diversity + project count (capped).
  const domainBoost = domains.length * 10;
  const dirBoost = Math.min(40, topDirs.length * 8);
  const projectBoost = Math.min(30, projects.length * 3);
  const sampleBudget = Math.min(
    MAX_SAMPLE_FILES,
    Math.max(
      12,
      Math.min(
        120,
        Math.ceil(Math.max(files, textFiles) / 24) +
          12 +
          domainBoost +
          Math.floor(dirBoost / 2) +
          projectBoost,
      ),
    ),
  );
  const coverageBatches = Math.min(
    MAX_COVERAGE_BATCHES,
    Math.max(1, Math.ceil(sampleBudget / BATCH_SAMPLE_SIZE)),
  );

  return {
    files,
    dirs,
    totalFiles,
    totalDirs,
    totalBytes,
    skippedFiles,
    skippedDirs,
    skippedBytes,
    textFiles,
    textBytes,
    imageFiles,
    videoFiles,
    pdfFiles,
    otherFiles,
    byExt,
    topDirs,
    largestText: largestCandidates.slice(0, 80),
    hasStartHere: fs.existsSync(path.join(baselineRoot, "START_HERE.md")),
    hasApps,
    hasResearch,
    domains,
    projects,
    sampleBudget,
    coverageBatches,
    walkMs: Date.now() - t0,
    truncated,
  };
}

/** Apply SETUP token-budget overrides onto a live corpus map. */
export function applyDistillBudgetOverrides(
  map: CorpusMapStats,
  budgets?: Partial<TokenBudgetSettings> | null,
): CorpusMapStats {
  const b = normalizeTokenBudgets(budgets);
  const resolved = resolveDistillCoverage(map.sampleBudget, map.coverageBatches, b);
  return {
    ...map,
    sampleBudget: resolved.sampleBudget,
    coverageBatches: resolved.coverageBatches,
  };
}

export function formatBytesShort(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1000) return `${Math.round(n)} B`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)} KB`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(2)} MB`;
  return `${(n / 1_000_000_000).toFixed(2)} GB`;
}

function projectBucketKey(rel: string): string {
  const parts = String(rel || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  if (!parts.length) return "(root)";
  const top = parts[0];
  if (
    parts.length >= 2 &&
    /^(apps|packages|projects|examples|sites|websites|demos|benchmarks|games|labs)$/i.test(top)
  ) {
    return `${top}/${parts[1]}`;
  }
  return top;
}

function ambitionFor(files: number, textBytes: number, signals: string[]): BaselineProject["ambition"] {
  const score = files + Math.floor(textBytes / 8000) + signals.length * 8;
  if (score >= 220) return "massive";
  if (score >= 90) return "large";
  if (score >= 28) return "medium";
  return "small";
}

function finalizeProjects(
  raw: Map<
    string,
    {
      files: number;
      textFiles: number;
      textBytes: number;
      signals: Set<string>;
    }
  >,
): BaselineProject[] {
  const out: BaselineProject[] = [];
  for (const [root, s] of raw.entries()) {
    if (s.files < 2 && s.textFiles < 1) continue;
    const signals = [...s.signals].sort();
    const ambition = ambitionFor(s.files, s.textBytes, signals);
    const priorityWeight =
      ambition === "massive" ? 5 : ambition === "large" ? 4 : ambition === "medium" ? 2 : 1;
    out.push({
      root,
      files: s.files,
      textFiles: s.textFiles,
      textBytes: s.textBytes,
      ambition,
      signals,
      priorityWeight,
    });
  }
  out.sort(
    (a, b) =>
      b.priorityWeight - a.priorityWeight ||
      b.files - a.files ||
      a.root.localeCompare(b.root),
  );
  return out.slice(0, 48);
}

function noteProjectSignal(
  bag: Map<string, { files: number; textFiles: number; textBytes: number; signals: Set<string> }>,
  rel: string,
  bytes: number,
  isText: boolean,
): void {
  const key = projectBucketKey(rel);
  let row = bag.get(key);
  if (!row) {
    row = { files: 0, textFiles: 0, textBytes: 0, signals: new Set() };
    bag.set(key, row);
  }
  row.files += 1;
  if (isText) {
    row.textFiles += 1;
    row.textBytes += bytes;
  }
  const base = path.basename(rel).toLowerCase();
  const full = rel.toLowerCase();
  if (base === "package.json" || base === "pnpm-workspace.yaml") row.signals.add("node-package");
  if (base === "cargo.toml" || base === "go.mod" || base === "pyproject.toml") {
    row.signals.add("systems-lang");
  }
  if (/\.(tsx|jsx|vue|svelte)$/i.test(base)) row.signals.add("ui-components");
  if (/\.(css|scss)$/i.test(base)) row.signals.add("styles");
  if (/design.?system|theme|tokens/i.test(full)) row.signals.add("design-system");
  if (/readme\.md$/i.test(base)) row.signals.add("docs");
  if (/\.pdf$/i.test(base)) row.signals.add("papers");
  if (/shader|webgl|three/i.test(full)) row.signals.add("graphics");
  if (/admin|dashboard|auth|billing/i.test(full)) row.signals.add("product-surface");
}

function inventorySummary(map: CorpusMapStats, startHere: string): string {
  const extLines = Object.entries(map.byExt)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(([k, v]) => `${k}: ${v}`);
  const largest = map.largestText
    .slice(0, 24)
    .map((f) => `- ${f.rel} (${f.bytes} bytes)`);
  const projectLines = (map.projects || []).slice(0, 24).map(
    (p) =>
      `- ${p.root} · ${p.ambition} · ${p.files} files · weight ${p.priorityWeight}` +
      (p.signals.length ? ` · ${p.signals.join(",")}` : ""),
  );
  return [
    `Tree: ${map.totalFiles} files · ${map.totalDirs} dirs · ${formatBytesShort(map.totalBytes)}` +
      (map.truncated ? " · TRUNCATED" : "") +
      ` · walked ${map.walkMs}ms`,
    `Craft survey: ${map.files} files · ${map.dirs} dirs` +
      ` · text ${map.textFiles} (${formatBytesShort(map.textBytes)})` +
      ` · images ${map.imageFiles} · videos ${map.videoFiles} · pdfs ${map.pdfFiles} · other ${map.otherFiles}`,
    `Skipped trees (node_modules / hidden / shot packs): ${map.skippedFiles} files · ` +
      `${map.skippedDirs} dirs · ${formatBytesShort(map.skippedBytes)}`,
    `Flags: START_HERE=${map.hasStartHere} appsish=${map.hasApps} researchish=${map.hasResearch} (heuristic only — layout is not a template)`,
    `Domains detected: ${map.domains.join(", ") || "general_craft"}`,
    `Sample budget: ${map.sampleBudget} files across ~${map.coverageBatches} coverage batches ` +
      `(structure-first: separate projects, then prioritize deep craft files)`,
    `Top dirs: ${map.topDirs.join(", ") || "(none)"}`,
    `Extensions (craft): ${extLines.join(", ")}`,
    `Media: images ${map.imageFiles} · videos ${map.videoFiles} · pdfs ${map.pdfFiles}`,
    "",
    "### PROJECT MAP (separate apps/sites/packages — sense scale & ambition before sampling)",
    ...(projectLines.length ? projectLines : ["- (flat tree — treat top dirs as projects)"]),
    "",
    "Largest text-like files:",
    ...largest,
    startHere
      ? `\n### START_HERE.md (optional orientation — may be stale; not the bar)\n${startHere}`
      : "\n(no START_HERE.md — fine; survey craft files from the inventory)",
  ].join("\n");
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const raw = String(text ?? "").trim();
  const fenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stripFence(text: string): string {
  return String(text ?? "")
    .trim()
    .replace(/^```(?:markdown|md)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function countBullets(md: string): number {
  return (md.match(/^\s*[-*]\s+\S/gm) || []).length;
}

function minFloor(map: CorpusMapStats): { chars: number; bullets: number } {
  // Scale with corpus size + domains — refuse START_HERE-echo for large trees.
  const domainExtra = Math.max(0, (map.domains?.length || 1) - 1) * 400;
  if (map.files >= 800) return { chars: 9000 + domainExtra, bullets: 36 };
  if (map.files >= 200) return { chars: 6500 + domainExtra, bullets: 28 };
  if (map.files >= 80) return { chars: 4200 + domainExtra, bullets: 18 };
  if (map.files >= 20) return { chars: 2200, bullets: 12 };
  return { chars: 600, bullets: 6 };
}

/** Required STANDARD sections — core always; domain sections when corpus has them. */
export function requiredStandardSections(map: CorpusMapStats): string[] {
  const sections = [
    "### Domains & scale",
    "### Style families",
    "### Systems & methods",
    "### Cross-cutting craft",
    "### Anti-patterns",
  ];
  if (map.domains.includes("imagery") || map.imageFiles >= 20) {
    sections.splice(3, 0, "### Imagery & composition");
  }
  if (map.domains.includes("documents") || map.pdfFiles >= 1 || map.hasResearch) {
    sections.splice(3, 0, "### Documents & research quality");
  }
  return sections;
}

function sectionsPromptList(map: CorpusMapStats): string {
  return requiredStandardSections(map)
    .map((s) => s.replace(/^###\s*/, ""))
    .join("; ");
}

function resolveReadable(baselineRoot: string, rel: string): string | null {
  const cleaned = rel.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("..")) return null;
  const abs = path.resolve(baselineRoot, cleaned);
  if (!abs.startsWith(path.resolve(baselineRoot))) return null;
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    if (!TEXT_EXT.test(abs)) return null;
    return abs;
  } catch {
    return null;
  }
}

function isJunkSamplePath(rel: string): boolean {
  const p = rel.replace(/\\/g, "/").toLowerCase();
  return (
    /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(p) ||
    /(^|\/)(node_modules|coverage|lcov-report|intermediates|build\/outputs|\.git)(\/|$)/i.test(p) ||
    /\/backups\//i.test(p) ||
    /android\/.*\/(R\.txt|stableIds\.txt|baseline-prof)/i.test(p) ||
    /\.min\.(js|css)$/i.test(p)
  );
}

/** Prefer theme/shader/component craft over mega admin pages / lockfiles. */
function craftSampleScore(rel: string): number {
  const p = rel.replace(/\\/g, "/").toLowerCase();
  if (isJunkSamplePath(p)) return -100;
  let score = 0;
  if (/\.(css|scss)$/i.test(p)) score += 40;
  if (/\.(tsx|jsx)$/i.test(p)) score += 30;
  if (/\.(ts|js)$/i.test(p) && !/\.d\.ts$/i.test(p)) score += 20;
  if (/(theme|shader|overlay|design-system|style|hud|thermal|liquid|zen|token)/i.test(p)) score += 35;
  if (/(component|ui\/|pages\/)/i.test(p)) score += 10;
  if (/(admin|billing|payment|gemini|ai-design-engine)/i.test(p)) score -= 15;
  if (/app\.tsx$/i.test(p) || /main\.tsx$/i.test(p) || /index\.css$/i.test(p)) score -= 8;
  // Prefer mid-sized craft over huge dumps (score boost applied by caller via bytes).
  return score;
}

/** Coarse family bucket for diversity (product/style subtree). */
export function sampleFamilyBucket(rel: string): string {
  const p = rel.replace(/\\/g, "/");
  const parts = p.split("/").filter(Boolean);
  // fully made projects/<name>/...
  const fmp = parts.findIndex((x) => /fully made projects/i.test(x));
  if (fmp >= 0 && parts[fmp + 1]) return parts[fmp + 1].toLowerCase();
  if (parts[0]) return parts[0].toLowerCase();
  return "other";
}

function pickFallbackPaths(map: CorpusMapStats, budget: number): string[] {
  const ranked = [...map.largestText]
    .filter((f) => !/^start_here\.md$/i.test(path.basename(f.rel)))
    .filter((f) => !isJunkSamplePath(f.rel))
    .map((f) => ({
      rel: f.rel,
      score: craftSampleScore(f.rel) + Math.min(10, Math.log10(Math.max(1000, f.bytes))),
      fam: sampleFamilyBucket(f.rel),
    }))
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));

  const out: string[] = [];
  const seenFam = new Set<string>();
  // Pass 1: one high-score file per family (up to 3+ families)
  for (const f of ranked) {
    if (out.length >= budget) break;
    if (seenFam.has(f.fam)) continue;
    out.push(f.rel);
    seenFam.add(f.fam);
  }
  // Pass 2: fill by score
  for (const f of ranked) {
    if (out.length >= budget) break;
    if (!out.includes(f.rel)) out.push(f.rel);
  }
  return out;
}

/** Ensure path list spans multiple product/style buckets when available. */
function diversifyPaths(paths: string[], map: CorpusMapStats, budget: number): string[] {
  const merged = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
  const have = new Set(merged.map((p) => sampleFamilyBucket(p)));
  if (have.size >= 3 || budget < 6) {
    return diversifyPathsFill(merged, map, budget);
  }
  for (const rel of pickFallbackPaths(map, budget * 2)) {
    if (merged.length >= budget) break;
    const fam = sampleFamilyBucket(rel);
    if (have.has(fam)) continue;
    merged.push(rel);
    have.add(fam);
    if (have.size >= 3) break;
  }
  return diversifyPathsFill(merged, map, budget);
}

function diversifyPathsFill(paths: string[], map: CorpusMapStats, budget: number): string[] {
  const merged = [...paths];
  if (merged.length < budget) {
    for (const rel of pickFallbackPaths(map, budget)) {
      if (merged.length >= budget) break;
      if (!merged.includes(rel)) merged.push(rel);
    }
  }
  return merged.slice(0, budget);
}

async function chatText(
  provider: Provider,
  system: string,
  user: string,
  timeoutMs = 180_000,
): Promise<string> {
  const result = await provider.chat(
    [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    [],
    {
      // Prefer provider timeoutMs so HTTP layer matches; keep AbortSignal as backup.
      timeoutMs,
      signal: AbortSignal.timeout(timeoutMs + 5_000),
      maxTokens: 65536,
    },
  );
  return String(result.text ?? "").trim();
}

function isTransportFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /fetch failed|timed out|timeout|ECONNRESET|ETIMEDOUT|socket|network|aborted/i.test(
    msg,
  );
}

/** Cap coverage notes so Gemini/OpenAI compile calls stay under practical body limits. */
function cappedFamilyNotes(notes: string[], maxChars = 36_000): string {
  if (!notes.length) return "";
  const joined = notes.join("\n\n");
  if (joined.length <= maxChars) return joined;
  // Prefer later batches (often denser) but keep head for domain spread.
  let out = "";
  for (const n of notes) {
    if (out.length + n.length + 2 > maxChars) break;
    out += (out ? "\n\n" : "") + n;
  }
  if (out.length < maxChars * 0.5) {
    out = joined.slice(0, maxChars);
  }
  return out + "\n\n…[coverage notes truncated for provider request size]";
}

const COMPILE_SYSTEM =
  "You distill a project QUALITY + COMPLEXITY STANDARD from a surveyed baseline corpus. " +
  "Treat this like a mega-capsule analysis: the STANDARD must be reconstructable craft context " +
  "so a FRESH agent instance — with ZERO access to the baseline folder — can judge and meet the bar. " +
  "Never tell future agents to reopen baseline files. Never cite filenames as requirements. " +
  "The STANDARD must be good enough that a FRESH agent instance understands what complexity and quality " +
  "the user expects across EVERY domain the corpus trains (UI craft, code systems/skills/methods, " +
  "imagery/composition, documents/research quality, and project-level scale when present). " +
  "Output ONLY markdown with these sections when relevant (omit a domain section only if " +
  "the survey notes say that domain is absent):\n" +
  "### Domains & scale — which domains this bar covers; project/codebase complexity floors " +
  "(multi-package, multi-view, depth of systems) stated as measurable LEVELS\n" +
  "### Style families — conditional bars (when the ask is style X, meet X's depth; " +
  "do NOT make the majority look the default for every ask)\n" +
  "### Systems & methods — portable skills, patterns, workflows, and engineering methods " +
  "observed (how serious systems are built — not a file inventory)\n" +
  "### Imagery & composition — visual/reference composition quality, hierarchy, atmosphere, " +
  "format seriousness when the corpus includes design/image material\n" +
  "### Documents & research quality — paper/doc rigor, structure, citation honesty when " +
  "docs/PDFs/research are part of the corpus\n" +
  "### Cross-cutting craft — density, interaction depth, type/layout discipline, " +
  "motion seriousness, state/error honesty — measurable LEVELS\n" +
  "### Anti-patterns — stock showcase, CDN-demo slop, token-cloning, feature-checklist theater, " +
  "thin demos, shallow docs, decorative-only imagery, monoculture restyles, reopening the corpus instead of using this bar\n" +
  "Use concrete, measurable bullets under each section. " +
  "No preamble, no path dump, no paraphrase of START_HERE. " +
  "CRITICAL: Self-contained BAR for future ORIGINAL work — never 'rebuild app X', never cite " +
  "baseline filenames, never mandate copying sample fonts/hex/component names. " +
  "FORBIDDEN: product capability lists (Implement quotas, Expose AbortSignal, Architect admin " +
  "consoles, billing markup ratios, WebGL manager APIs as requirements). " +
  "FORBIDDEN: locking data-* CSS contracts or --token maps as mandatory APIs. " +
  "Ground rules in observed QUALITY and COMPLEXITY LEVELS — cover all present domains, " +
  "not only CSS/UI theater.";

const FAMILY_NOTE_SYSTEM =
  "You write dense FAMILY NOTES for one slice of a quality baseline corpus — like depth capsules " +
  "for a quality bar, not a file index. For each evident craft family extract:\n" +
  "- When this family applies (situation cue)\n" +
  "- Governing quality invariants (grasp)\n" +
  "- Measurable complexity/density/interaction/motion/honesty LEVELS (enactable checks)\n" +
  "- Exact pins: concrete signals (layout density, type discipline, state honesty) — NOT filenames\n" +
  "- Anti-patterns observed in this slice\n" +
  "Do NOT write the final STANDARD yet. Do NOT list filenames as requirements. " +
  "Do NOT invent domains not evidenced in the samples. Output markdown bullets only.";

/**
 * Multi-pass distill of the configured baseline into .clasp/standard.md.
 * Uses the caller's provider (SETUP model). Does not start a full agent run.
 */
export async function distillBaselineToStandard(opts: {
  projectRoot: string;
  baselineDir?: string;
  provider: Provider;
  name?: string;
  onProgress?: (line: string) => void;
  /** SETUP token budgets — 0 fields = auto. */
  tokenBudgets?: Partial<TokenBudgetSettings> | null;
  /** replace = overwrite checklist; merge = keep prior + new distill. */
  mode?: "replace" | "merge";
}): Promise<DistillBaselineResult> {
  const name = (opts.name || "standard").trim() || "standard";
  const mode = opts.mode === "merge" ? "merge" : "replace";
  const progress = opts.onProgress ?? (() => undefined);
  const baselineRoot = resolveBaselineDir(opts.baselineDir);
  if (!baselineRoot) {
    return {
      ok: false,
      name,
      error: "no baseline directory set or path missing — set it in SETUP first",
    };
  }

  const passes: string[] = [];
  progress("pass 0 — full tree inventory (counts skipped dirs too)…");
  let map = mapCorpus(baselineRoot);
  map = applyDistillBudgetOverrides(map, opts.tokenBudgets);
  passes.push("map");
  progress(
    `inventoried ${map.totalFiles} files (${formatBytesShort(map.totalBytes)}) · ` +
      `${map.files} craft · ${map.skippedFiles} skipped · sample budget ${map.sampleBudget} · ` +
      `${map.coverageBatches} batches · ${map.walkMs}ms`,
  );

  if (map.files < 1) {
    return { ok: false, name, error: "baseline corpus looks empty", map };
  }

  const startHere = readCapped(path.join(baselineRoot, "START_HERE.md"), START_HERE_CAP);
  const inventory = inventorySummary(map, startHere);

  // Pass A — structure-aware prioritization: separate projects, then pick files.
  progress("pass A — structure map → prioritize projects/files…");
  let paths: string[] = [];
  let themes: string[] = [];
  let priorityNotes = "";
  const pathPriorities: DistillPathPriority[] = [];
  try {
    const mapReply = await chatText(
      opts.provider,
      "You plan a baseline QUALITY survey. FIRST understand the PROJECT MAP: separate apps/sites/packages, " +
        "sense each project's scale and ambition (small demo vs large product), then spend the sample budget " +
        "where it teaches the most about quality/complexity — not only the biggest folder. " +
        "Return ONLY JSON: {" +
        "\"projects\":[{\"id\":\"rel/root\",\"ambition\":\"small|medium|large|massive\",\"priority\":1-5,\"why\":\"…\"}]," +
        "\"paths\":[\"rel/path\",...]," +
        "\"themes\":[\"craft axis\",...]," +
        "\"priorityNotes\":\"2-4 sentences: what you prioritized and what budget may have skipped\"}." +
        ` Pick up to ${map.sampleBudget} existing relative paths that maximize coverage across HIGH-priority projects ` +
        "AND diverse style/product families. Prefer design-system / theme / engine .css/.ts/.tsx/.js and serious .md. " +
        "Do NOT pick *.png/*.jpg/*.webp or *shots* folders. Do NOT write the standard yet.",
      inventory,
    );
    const parsed = parseJsonObject(mapReply);
    if (parsed) {
      if (Array.isArray(parsed.paths)) {
        paths = parsed.paths
          .map(String)
          .map((p) => p.trim())
          .filter(Boolean)
          .filter(
            (p) =>
              !/\.(png|jpe?g|webp|gif)$/i.test(p) &&
              !/(^|\/)\.?benchmark[_-]?shots(\/|$)/i.test(p.replace(/\\/g, "/")) &&
              !/(^|\/).*shots(\/|$)/i.test(p.replace(/\\/g, "/")),
          );
      }
      if (Array.isArray(parsed.themes)) {
        themes = parsed.themes.map(String).map((t) => t.trim()).filter(Boolean);
      }
      if (typeof parsed.priorityNotes === "string") {
        priorityNotes = parsed.priorityNotes.trim().slice(0, 1200);
      }
      if (Array.isArray(parsed.projects)) {
        for (const row of parsed.projects) {
          if (!row || typeof row !== "object") continue;
          const o = row as Record<string, unknown>;
          const id = String(o.id || "").trim();
          if (!id) continue;
          pathPriorities.push({
            path: id,
            project: id,
            reason: `priority ${o.priority ?? "?"} · ${String(o.why || o.ambition || "").slice(0, 160)}`,
          });
        }
      }
    }
    passes.push("structure_prioritize");
  } catch (err) {
    progress(`pass A failed (${err instanceof Error ? err.message : String(err)}) — using size fallback`);
  }

  if (paths.length < Math.min(6, map.sampleBudget)) {
    paths = [...new Set([...paths, ...pickFallbackPaths(map, map.sampleBudget)])];
  }
  paths = diversifyPaths(paths, map, map.sampleBudget);
  // Prefer fallback ranking when LLM under-picked diversity on large corpora.
  if (map.files >= 80) {
    paths = diversifyPaths(
      [...paths, ...pickFallbackPaths(map, map.sampleBudget)],
      map,
      map.sampleBudget,
    );
  }

  // Pass B — read samples up to budget (stratified).
  progress(`pass B — reading up to ${map.sampleBudget} files across ${map.coverageBatches} batches…`);
  const samples: Array<{ rel: string; text: string }> = [];
  const pathsRead: string[] = [];
  const tryRead = (rel: string): void => {
    if (samples.length >= map.sampleBudget) return;
    if (pathsRead.includes(rel)) return;
    const abs = resolveReadable(baselineRoot, rel);
    if (!abs) return;
    const text = readCapped(abs, SAMPLE_FILE_CAP);
    if (!text) return;
    const safe = safeRel(baselineRoot, abs);
    samples.push({ rel: safe, text });
    pathsRead.push(safe);
  };
  for (const rel of paths) tryRead(rel);
  for (const rel of pickFallbackPaths(map, map.sampleBudget * 2)) tryRead(rel);
  passes.push("sample");
  progress(`sampled ${samples.length} files across ${(map.projects || []).length} sensed projects`);

  // Record which files were opened and which project they belong to.
  for (const rel of pathsRead) {
    if (pathPriorities.some((p) => p.path === rel)) continue;
    pathPriorities.push({
      path: rel,
      project: projectBucketKey(rel),
      reason: "opened for coverage",
    });
  }

  // Pass B2 — coverage batches → compact family notes (scales beyond one context dump).
  const familyNotes: string[] = [];
  const batches = Math.min(
    map.coverageBatches,
    Math.max(1, Math.ceil(samples.length / BATCH_SAMPLE_SIZE)),
  );
  if (samples.length > 0) {
    for (let i = 0; i < batches; i++) {
      const slice = samples.slice(i * BATCH_SAMPLE_SIZE, (i + 1) * BATCH_SAMPLE_SIZE);
      if (!slice.length) break;
      const fams = [...new Set(slice.map((s) => sampleFamilyBucket(s.rel)))].join(", ");
      progress(`pass B2 — family notes batch ${i + 1}/${batches} (${fams})…`);
      try {
        const note = stripFence(
          await chatText(
            opts.provider,
            FAMILY_NOTE_SYSTEM +
              ` Domains in corpus: ${map.domains.join(", ")}. ` +
              `Focus axes for this batch: ${sectionsPromptList(map)}.`,
            [
              `Batch ${i + 1}/${batches} · families: ${fams}`,
              `Media context: images=${map.imageFiles} pdfs=${map.pdfFiles} videos=${map.videoFiles}`,
              "",
              ...slice.map((s) => `### Sample: ${s.rel}\n${s.text}`),
            ].join("\n"),
            80_000,
          ),
        );
        if (note.length > 40) {
          familyNotes.push(
            `## Family notes batch ${i + 1} (${fams})\n` +
              note.slice(0, FAMILY_NOTE_CAP),
          );
        }
        passes.push(`family_notes_${i + 1}`);
      } catch (err) {
        progress(
          `family notes batch ${i + 1} skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  passes.push("coverage");

  // Persist coverage notes so SETUP can inspect mega-analysis intermediate (not served to RUN).
  try {
    const notesPath = path.join(opts.projectRoot, ".clasp", "distill-family-notes.md");
    fs.mkdirSync(path.dirname(notesPath), { recursive: true });
    fs.writeFileSync(
      notesPath,
      [
        `# Distill family notes — intermediate mega-analysis`,
        `Generated for STANDARD compile. Not served to the working agent.`,
        `Corpus craft files≈${map.files} · samples=${samples.length} · batches=${familyNotes.length}`,
        `Domains: ${map.domains.join(", ")}`,
        "",
        ...familyNotes,
      ].join("\n\n"),
      "utf8",
    );
    progress(`wrote intermediate family notes → .clasp/distill-family-notes.md`);
  } catch {
    /* non-fatal */
  }

  // Keep a short raw sample reminder for amend passes (not the whole dump).
  const sampleBody = samples
    .slice(0, Math.min(8, samples.length))
    .map((s) => `### Sample: ${s.rel}\n${s.text.slice(0, 2000)}`)
    .join("\n\n");

  const themeLine = themes.length
    ? `Themes to cover: ${themes.join("; ")}`
    : `Themes to cover: ${sectionsPromptList(map)}.`;
  const domainLine =
    `Mechanically observed source/media families: ${map.domains.join(", ")}. ` +
    "These are coverage hints, not mandatory sections; organize the standard around the source's actual governing quality model.";

  // Pass C — compile standard from inventory + family notes (not raw 96-file dump).
  progress("pass C — compiling STANDARD from coverage notes…");
  let content = "";
  let gapNote = "";
  const coveragePrimary = cappedFamilyNotes(familyNotes);
  const compileUser = (notes: string) =>
    [
      `Corpus map: craft ${map.files} files · tree ${map.totalFiles} · dirs ${map.dirs}.`,
      domainLine,
      themeLine,
      `Samples digested: ${samples.length} files · family-note batches: ${familyNotes.length}.`,
      "",
      "### Inventory (abbrev — DO NOT list these paths in the STANDARD)",
      inventory.slice(0, 4_000),
      "",
      "### Coverage family notes (PRIMARY evidence — distill the BAR from these)",
      notes ||
        sampleBody.slice(0, 12_000) ||
        "(no samples — survey inventory themes carefully; START_HERE is not required)",
    ].join("\n");

  try {
    content = stripFence(
      await chatText(
        opts.provider,
        COMPILE_SYSTEM +
          " Preserve every decision-relevant relationship, boundary, exception, and quality distinction needed by a fresh receiver. " +
          "Choose structure and length from the evidence; do not pad to counts or force one section per file type.",
        compileUser(coveragePrimary),
        300_000,
      ),
    );
    passes.push("compile");
  } catch (err) {
    const firstMsg = err instanceof Error ? err.message : String(err);
    if (isTransportFailure(err) && familyNotes.length > 1) {
      progress(
        `pass C transport failed (${firstMsg.slice(0, 120)}) — retrying with smaller notes…`,
      );
      try {
        content = stripFence(
          await chatText(
            opts.provider,
            COMPILE_SYSTEM +
              " Preserve every decision-relevant relationship, boundary, exception, and quality distinction needed by a fresh receiver. " +
              "Choose structure and length from the evidence; do not pad to counts or force one section per file type.",
            compileUser(cappedFamilyNotes(familyNotes, 18_000)),
            300_000,
          ),
        );
        passes.push("compile_retry");
        gapNote = `compile retried after transport error: ${firstMsg.slice(0, 160)}`;
      } catch (err2) {
        return {
          ok: false,
          name,
          map,
          error:
            `compile pass failed: ${err2 instanceof Error ? err2.message : String(err2)}. ` +
            `First error: ${firstMsg}. ` +
            `Tips: check Gemini API key / model id in SETUP, try a flash model, or lower DISTILL sample budget.`,
        };
      }
    } else {
      return {
        ok: false,
        name,
        map,
        error:
          `compile pass failed: ${firstMsg}. ` +
          `Tips: check provider API key / model in SETUP; Gemini often needs a longer timeout or smaller distill budget.`,
      };
    }
  }

  if (Buffer.byteLength(content, "utf8") > RESPONSE_CAP) {
    return {
      ok: false,
      name,
      map,
      error:
        "compiled standard exceeds the 256 KiB transport boundary; ask the architect to split it into linked reconstructable sections rather than truncating it",
    };
  }

  const amendSystem =
    "Rewrite the STANDARD below so a fresh agent can reconstruct and apply the source's actual quality model without reopening the corpus. " +
    "Output the FULL revised markdown only. Repair the semantic gap named by the judge while preserving grounded distinctions, exceptions, provenance, and domain-specific meaning. " +
    "Do not pad, shorten, impose a universal recipe, or turn a source inventory into rules.";

  if (!content.trim()) {
    return {
      ok: false,
      name,
      map,
      error: "model returned an empty or tiny standard — try a stronger model or richer baseline",
    };
  }

  content = normalizeStandardSectionHeadings(content);

  let quality = await judgeStandardQuality({
    provider: opts.provider,
    mode: "on",
    content,
  });
  if (!quality.ok) {
    progress(`pass E — quality amend (${quality.reason?.slice(0, 80) || "failed"}…)`);
    try {
      const amended = stripFence(
        await chatText(
          opts.provider,
          amendSystem + " Fix the quality failure described by the user message.",
          [
            `Quality gate: ${quality.reason}`,
            themeLine,
            domainLine,
            `Paths read count: ${pathsRead.length}`,
            "",
            "### Current STANDARD (reject this shape)",
            content,
            "",
            "### Coverage notes reminder",
            familyNotes.join("\n\n").slice(0, 12_000) || sampleBody.slice(0, 10_000),
          ].join("\n"),
          200_000,
        ),
      );
      if (amended.trim()) {
        if (Buffer.byteLength(amended, "utf8") > RESPONSE_CAP) {
          throw new Error("semantic repair exceeded the 256 KiB transport boundary; split into linked sections");
        }
        content = normalizeStandardSectionHeadings(amended);
        gapNote = (gapNote ? gapNote + " · " : "") + "quality amend applied";
      }
      passes.push("quality_amend");
      quality = await judgeStandardQuality({
        provider: opts.provider,
        mode: "on",
        content,
      });
    } catch (err) {
      gapNote =
        (gapNote ? gapNote + " · " : "") +
        `quality amend skipped: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (!quality.ok) {
    // Keep work product — family notes already on disk; write a draft so the run is not "nothing".
    let draftFile: string | undefined;
    try {
      const draftPath = path.join(opts.projectRoot, ".clasp", "standard.draft.md");
      fs.mkdirSync(path.dirname(draftPath), { recursive: true });
      fs.writeFileSync(
        draftPath,
        `${content.trim()}\n\n---\n_Draft — quality gate refused to promote this to standard.md: ${quality.reason}_\n`,
      );
      draftFile = draftPath;
      progress(`draft kept → .clasp/standard.draft.md (prior standard.md untouched if present)`);
    } catch {
      /* non-fatal */
    }
    const prior = readPriorStandardForMerge(opts.projectRoot, name);
    return {
      ok: false,
      name,
      map,
      draftFile,
      error:
        (quality.reason || "standard failed quality check") +
        (draftFile
          ? " · draft saved to .clasp/standard.draft.md; family notes in .clasp/distill-family-notes.md"
          : " · family notes may still be in .clasp/distill-family-notes.md") +
        (prior
          ? " · previous checklist still in place"
          : ""),
      contentPreview: content.slice(0, 500),
    };
  }

  let body =
    `${content.trim()}\n\n---\n` +
    `_Source: multi-pass distill from ${baselineRoot} · portable QUALITY+COMPLEXITY bar ` +
    `for fresh instances · tree ${map.totalFiles} · craft ${map.files} · ` +
    `domains ${map.domains.join("+")} · read ${pathsRead.length} · batches ${familyNotes.length} · ` +
    `passes ${passes.join(",")}_\n`;
  if (mode === "merge") {
    const prior = readPriorStandardForMerge(opts.projectRoot, name);
    if (prior.trim()) {
      body = mergeStandardBodies(prior, body, new Date().toISOString().slice(0, 10));
      progress("merged new distill with prior checklist (replace skipped)");
      passes.push("merge_prior");
    }
  }
  const file = saveStandard(opts.projectRoot, name, body);
  try {
    const { hashFile, recordProcessedBatch, listOrphans, formatOrphanBrief } = await import(
      "../media/processed-registry"
    );
    const batch = pathsRead
      .map((rel) => {
        const abs = path.resolve(baselineRoot, rel);
        const h = hashFile(abs);
        if (!h) return null;
        return {
          kind: "baseline" as const,
          sourcePath: abs,
          relPath: rel,
          contentHash: h,
          corpusRoot: baselineRoot,
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
    if (batch.length) recordProcessedBatch(opts.projectRoot, batch);
    const orphans = listOrphans(opts.projectRoot, {
      kind: "baseline",
      corpusRoot: baselineRoot,
    });
    if (orphans.length) {
      gapNote = (gapNote ? gapNote + " · " : "") +
        `ORPHANS: ${orphans.length} benchmarked files missing — ask user remove/keep_once/remember_keep via processed_reconcile. ` +
        formatOrphanBrief(orphans).slice(0, 800);
    }
  } catch {
    /* registry additive */
  }
  const budgetMode =
    (opts.tokenBudgets?.distillSampleBudget ?? 0) > 0 ||
    (opts.tokenBudgets?.distillMaxBatches ?? 0) > 0
      ? "manual"
      : "auto";
  const report: DistillReport = {
    at: Date.now(),
    baselineRoot,
    map,
    pathsRead,
    pathPriorities: pathPriorities.slice(0, 160),
    themes,
    projects: map.projects,
    priorityNotes: priorityNotes || undefined,
    budget: {
      sampleBudget: map.sampleBudget,
      coverageBatches: map.coverageBatches,
      pathsRead: pathsRead.length,
      craftFiles: map.files,
      coveragePct:
        map.files > 0
          ? Math.round((pathsRead.length / map.files) * 1000) / 10
          : 0,
      mode: budgetMode,
    },
    passes,
    chars: body.length,
    bullets: countBullets(body),
    name,
    file,
    gapNote: gapNote || undefined,
  };
  saveDistillReport(opts.projectRoot, report);
  progress(
    `done — ${report.chars} chars · ${report.bullets} bullets · ${pathsRead.length}/${map.sampleBudget} budget · ` +
      `~${report.budget?.coveragePct}% of craft files · ${(map.projects || []).length} projects`,
  );

  return {
    ok: true,
    name,
    file,
    chars: body.length,
    bullets: report.bullets,
    contentPreview: body.slice(0, 500),
    report,
    map,
  };
}

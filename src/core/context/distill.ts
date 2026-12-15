// Opt-in multi-pass baseline → STANDARD distillation.
// Map (free) → LLM path pick → sample → compile → gap amend.
// Never auto-runs on every agent loop.

import * as fs from "fs";
import * as path from "path";
import { Provider } from "../providers/types";
import { shouldSkipBaselineInventoryName } from "./baseline-surface";
import { resolveBaselineDir } from "./expectations";
import {
  assessStandardQuality,
  formatStyleLeaks,
  normalizeStandardSectionHeadings,
  normalizeStandardTitle,
  STANDARD_REQUIRED_SECTIONS,
  STANDARD_TITLE,
  standardBarBody,
  styleLeakSummary,
  type StyleLeak,
} from "./standard-quality";
import { judgeStandardQuality } from "./quality-judge";
import {
  imageMimeForPath,
  isJunkBaselinePath,
  isSamplableBaselineText,
  isSecretLikeBaselinePath,
  pickBaselineImages,
  redactSecrets,
  SAMPLING_IMAGE_EXT,
} from "./baseline-sampling";
import { providerSupportsVision, surveyBaselineImages } from "./distill-vision";
import { buildLinkTree, type LinkTreeKinds, type LinkTreeResult } from "./baseline-tree";
import { mergeStandardBodies, readPriorStandardForMerge, saveStandard } from "./standards";
import {
  normalizeTokenBudgets,
  resolveDistillCoverage,
  TokenBudgetSettings,
} from "./token-budgets";

const START_HERE_CAP = 8000;
/**
 * FOCUS-FIRST SAMPLING (owner, 2026-12-14: "its just showing the simple link tree first to the ai
 * so it can tell where to focus this is just one document then its to look at the correct things
 * after no??").
 *
 * The survey no longer dumps the corpus into the model. It:
 *  1. builds ONE compact LINK TREE of relevant paths (no contents; env/keys/junk excluded;
 *     START_HERE omitted) — baseline-tree.ts;
 *  2. asks the model once, from that tree alone, WHERE to look: focus files/folders (and a few
 *     images for visual craft);
 *  3. opens ONLY what the focus call picked (folders expand to their best files within the
 *     sample budget) — each chosen file is read up to 2,500 chars, with a 90,000-char total guard
 *     so a runaway selection cannot turn back into "show everything";
 *  4. extracts family notes from those focused files, runs the ≤4-image visual pass, and compiles
 *     the bar from the focus rationale + notes + visual-craft criteria.
 *
 * Budgets still exist as guards (auto ≤36 files, manual ≤48; family notes ≤3,500 chars/batch and
 * ≤14,000 into the compile; ≤4 images), but the SELECTION is the focus call's, not an automatic
 * flood. The pre-flight estimator uses the same numbers (exported).
 */
const SAMPLE_FILE_CAP = 2500;
export const DISTILL_SAMPLE_FILE_CAP = SAMPLE_FILE_CAP;
export const DISTILL_SAMPLE_TOTAL_CHAR_CAP = 90_000;
const AUTO_SAMPLE_FILES = 36;
/** Hard cap across all coverage batches (manual budget ceiling). */
const MAX_SAMPLE_FILES = 48;
/** Per-batch sample size for family-note passes (keeps each LLM call bounded). */
const BATCH_SAMPLE_SIZE = 12;
/** Max family-note / coverage batches per distill. */
const MAX_COVERAGE_BATCHES = 12;
/** Safety only — real corpora can be 100k+; never pretend we mapped 1.5k of 125k. */
const MAX_TOTAL_ENTRIES = 500_000;
const RESPONSE_CAP = 256 * 1024;
const FAMILY_NOTE_CAP = 3_500;
export const DISTILL_FAMILY_NOTE_CAP = FAMILY_NOTE_CAP;
export const DISTILL_COMPILE_NOTES_CAP = 14_000;
/** Images the vision pass may send in one survey (picker supports up to 6). */
export const DISTILL_VISION_IMAGES = 4;
/**
 * Build/cache/dependency tree names that are not craft evidence even when the
 * corpus was not pruned. `shouldSkipBaselineInventoryName` already covers
 * node_modules/.git/dist/hidden dirs; these are the additional generated trees
 * seen in unpruned app corpora (measured: the old benchmark held ~38k dist +
 * build files, vendor dirs, coverage, caches). They are counted as skipped so
 * freshness/coverage stay honest.
 */
const DISTILL_SKIP_TREE_RE =
  /^(?:build|out|coverage|vendor|target|__pycache__|venv|\.venv|cache|caches|backup|backups|tmp|temp|logs?|junk|handoff|compiled-output)$/i;
/**
 * Cap per evidence bucket so a flattened corpus cannot balloon the map. High
 * enough that a project with many deep docs (measured: CyberSkullsFoundation's
 * docs/ alone) cannot fill the bucket before the other projects' READMEs are
 * seen — otherwise the evidence seed would only cover the first project.
 */
const MAX_EVIDENCE_CANDIDATES = 200;
/**
 * Cap image candidates carried in the map. The map only stores rel/bytes (never pixels); the
 * optional pass B3 vision survey picks at most MAX_IMAGE_SAMPLES from these.
 */
const MAX_IMAGE_CANDIDATES = 500;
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
  /**
   * Files the first-pass filter refused to treat as craft text because they are secret-like
   * (env/key/credential/token files). They are never opened or sampled; counted so coverage and
   * the report stay honest.
   */
  secretFiles?: number;
  /** Image candidates (rel + bytes only; no pixels) for the optional visual-evidence pass. */
  imagePaths?: Array<{ rel: string; bytes: number }>;
  /**
   * Images found inside plain `shots/` dirs (still excluded from text/craft sampling and from
   * baseline_list). They are carried only as visual-evidence candidates, so a project's own
   * screenshots can inform visual craft without turning a shot pack into text evidence.
   */
  shotImages?: number;
  byExt: Record<string, number>;
  topDirs: string[];
  largestText: Array<{ rel: string; bytes: number }>;
  /**
   * Evidence-first sampling candidates (orientation docs, tests, configs).
   * Optional so older report/map fixtures stay valid.
   */
  docPaths?: string[];
  testPaths?: string[];
  configPaths?: string[];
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
    /** Characters of sampled excerpts actually sent to the family-note passes. */
    sampledChars?: number;
    /** Hard per-run sampled-character budget. */
    sampleCharCap?: number;
  };
  passes: string[];
  chars: number;
  bullets: number;
  name: string;
  file?: string;
  gapNote?: string;
  /** Images shown to the optional visual-evidence pass (rel paths; never contents). */
  imagesRead?: string[];
  /** Result of the visual evidence pass: done | none | no-vision | failed. */
  imagePass?: "done" | "none" | "no-vision" | "failed";
  /** Short explanation when images were skipped or the pass failed. */
  imageNote?: string;
  /** Secret-like files the first-pass filter blocked from reading/sampling. */
  secretFilesBlocked?: number;
  /** The compact link tree shown to the focus call (counts only; no contents). */
  tree?: {
    textFiles: number;
    images: number;
    kinds: LinkTreeKinds;
    chars: number;
    truncated: boolean;
    shownPaths: number;
    /** Docs that look like reasoning/decision evidence (design, brief, ADR, changelog, notes, …). */
    reasoningDocs?: number;
  };
  /** What the focus call chose from the tree and what was actually opened. */
  focus?: {
    source: "ai" | "fallback";
    notes?: string;
    items: Array<{
      path: string;
      kind: "file" | "folder" | "image";
      why?: string;
      files: string[];
      images?: string[];
    }>;
  };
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
  let secretFiles = 0;
  let shotImages = 0;
  let truncated = false;
  const budget = { left: MAX_TOTAL_ENTRIES };
  const byExt: Record<string, number> = {};
  const dirCounts = new Map<string, number>();
  const largestCandidates: Array<{ rel: string; bytes: number }> = [];
  const imageCandidates: Array<{ rel: string; bytes: number }> = [];
  const evidence = { docs: [] as string[], tests: [] as string[], configs: [] as string[] };
  const projectBag = new Map<
    string,
    { files: number; textFiles: number; textBytes: number; signals: Set<string> }
  >();

  /**
   * Collect visual-evidence candidates from a plain `shots/` dir (project screenshots). Such dirs
   * stay excluded from craft text sampling and from baseline_list; only the optional vision pass
   * may look at a bounded selection. `.benchmark_shots` / `reference_shots` remain hidden.
   */
  const collectShotImages = (dir: string, depth: number): void => {
    if (depth > 5 || imageCandidates.length >= MAX_IMAGE_CANDIDATES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (imageCandidates.length >= MAX_IMAGE_CANDIDATES) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (shouldSkipBaselineInventoryName(e.name) || DISTILL_SKIP_TREE_RE.test(e.name)) continue;
        collectShotImages(full, depth + 1);
      } else if (e.isFile() && SAMPLING_IMAGE_EXT.test(e.name)) {
        const bytes = fileBytes(full);
        const rel = safeRel(baselineRoot, full);
        imageCandidates.push({ rel, bytes });
        shotImages += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
      }
    }
  };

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
        if (shouldSkipBaselineInventoryName(e.name) || DISTILL_SKIP_TREE_RE.test(e.name)) {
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
          if (/^shots$/i.test(e.name)) collectShotImages(full, 0);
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
      /*
       * FIRST-PASS FILE FILTER (sample selection): only relevant text/code/doc/config
       * extensions are craft evidence; secret-like names (.env*, keys, credentials, tokens…) are
       * refused here and counted as `secretFiles` so they are never opened, sampled or listed as
       * evidence, whatever the sampling plan later asks for. Images are counted (never read as
       * text) and carried as candidates for the optional visual pass only.
       */
      if (isSamplableBaselineText(rel)) {
        textFiles += 1;
        textBytes += bytes;
        noteProjectSignal(projectBag, rel, bytes, true);
        noteEvidenceCandidate(evidence, rel, e.name);
        if (bytes > 0 && bytes <= 200_000) {
          largestCandidates.push({ rel, bytes });
        }
      } else if (IMAGE_EXT.test(e.name)) {
        imageFiles += 1;
        // Only vision-samplable formats enter the candidate list (gif/ico/bmp/avif cannot crowd
        // out png/jpg/webp).
        if (SAMPLING_IMAGE_EXT.test(e.name) && imageCandidates.length < MAX_IMAGE_CANDIDATES) {
          imageCandidates.push({ rel, bytes });
        }
        noteProjectSignal(projectBag, rel, bytes, false);
      } else if (VIDEO_EXT.test(e.name)) {
        videoFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
      } else if (PDF_EXT.test(e.name)) {
        pdfFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
        const p = projectBag.get(projectBucketKey(rel));
        p?.signals.add("papers");
      } else if (isSecretLikeBaselinePath(rel)) {
        secretFiles += 1;
        noteProjectSignal(projectBag, rel, bytes, false);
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
    imageFiles + shotImages >= 20 ||
    shotImages >= 3 ||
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
        AUTO_SAMPLE_FILES,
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
    secretFiles,
    imagePaths: imageCandidates,
    shotImages,
    byExt,
    topDirs,
    largestText: largestCandidates.slice(0, 80),
    docPaths: evidence.docs,
    testPaths: evidence.tests,
    configPaths: evidence.configs,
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
  // "apps and websites/fully made projects/<name>/…" is one project per <name>;
  // without this the whole collection collapses into one PROJECT MAP bucket
  // (measured on the refreshed corpus: 5 projects reported as "apps and
  // websites (2640)"), and project weighting/coverage cannot see them.
  const fmp = parts.findIndex((x) => /^fully made projects$/i.test(x));
  if (fmp >= 0 && parts[fmp + 1]) return parts.slice(0, fmp + 2).join("/");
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

// Sample relevant documentation, tests, configuration and source before inferring quality
// criteria.
function noteEvidenceCandidate(
  bag: { docs: string[]; tests: string[]; configs: string[] },
  rel: string,
  name: string,
): void {
  const base = name.toLowerCase();
  const posix = rel.replace(/\\/g, "/").toLowerCase();
  if (
    bag.docs.length < MAX_EVIDENCE_CANDIDATES &&
    (/^readme(?:\.[a-z0-9]+)?\.(?:md|mdx|txt)$/.test(base) ||
      /^start_here\.md$/.test(base) ||
      /(^|\/)(?:docs?|documentation)\/[^/]+\.(?:md|mdx|txt)$/.test(posix) ||
      /^(?:architecture|contributing|testing|design|security)\.md$/.test(base))
  ) {
    bag.docs.push(rel);
  }
  if (
    bag.tests.length < MAX_EVIDENCE_CANDIDATES &&
    (/(^|\/)(?:tests?|__tests__|specs?|e2e)\//.test(posix) ||
      /\.(?:test|spec)\.[a-z0-9]+$/.test(base))
  ) {
    bag.tests.push(rel);
  }
  if (
    bag.configs.length < MAX_EVIDENCE_CANDIDATES &&
    (base === "package.json" ||
      base === "tsconfig.json" ||
      base === "pyproject.toml" ||
      base === "cargo.toml" ||
      base === "go.mod" ||
      base === "composer.json" ||
      /^(?:vite|next|astro|nuxt|webpack|rollup|tailwind|postcss|playwright|vitest|jest|eslint|prettier)\.config\.[a-z0-9]+$/.test(
        base,
      ))
  ) {
    bag.configs.push(rel);
  }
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
      ` · images ${map.imageFiles} · videos ${map.videoFiles} · pdfs ${map.pdfFiles} · other ${map.otherFiles}` +
      ` · secret-like blocked ${map.secretFiles ?? 0}` +
      ((map.shotImages ?? 0) ? ` · shots/ images ${map.shotImages} (visual candidates only)` : ""),
    `Skipped trees (node_modules / hidden / shot packs): ${map.skippedFiles} files · ` +
      `${map.skippedDirs} dirs · ${formatBytesShort(map.skippedBytes)}`,
    `First-pass file filter: only relevant text/code/doc/config extensions are craft evidence ` +
      `(no env/key/cert/credential/token files, lockfiles, maps, minified bundles or generated junk); ` +
      `secret-like files blocked: ${map.secretFiles ?? 0}; ` +
      `images are never read as text (a few may be shown to the visual pass when the model supports vision)`,
    `Flags: START_HERE=${map.hasStartHere} appsish=${map.hasApps} researchish=${map.hasResearch} (heuristic only — layout is not a template)`,
    `Source/media families detected (coverage hints ONLY — the bar must stay style-agnostic; these are not standard sections): ${map.domains.join(", ") || "general_craft"}`,
    `Sample budget: ${map.sampleBudget} files across ~${map.coverageBatches} coverage batches ` +
      `(structure-first: separate projects/domains, then evidence-first sampling)`,
    `Survey goal: outcome quality, craft and verification — NOT styles, stacks, tokens, components or complexity levels.`,
    `Top dirs: ${map.topDirs.join(", ") || "(none)"}`,
    `Extensions (craft): ${extLines.join(", ")}`,
    `Media: images ${map.imageFiles}${(map.shotImages ?? 0) ? ` (+${map.shotImages} in shots/ dirs, visual candidates only)` : ""} · videos ${map.videoFiles} · pdfs ${map.pdfFiles}`,
    "",
    "### PROJECT MAP (separate apps/sites/packages — sense scale & ambition before sampling)",
    ...(projectLines.length ? projectLines : ["- (flat tree — treat top dirs as projects)"]),
    "",
    "### EVIDENCE CANDIDATES — prefer these (READMEs/docs, tests, configs); never dependencies, lockfiles, builds, maps or generated junk",
    `Docs: ${(map.docPaths || []).slice(0, 12).join(", ") || "(none sensed)"}`,
    `Tests: ${(map.testPaths || []).slice(0, 12).join(", ") || "(none sensed)"}`,
    `Configs: ${(map.configPaths || []).slice(0, 12).join(", ") || "(none sensed)"}`,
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

// A quality standard should transfer across implementations. Source-specific styling and
// identifiers are contextual evidence.
export function requiredStandardSections(_map: CorpusMapStats): string[] {
  return [...STANDARD_REQUIRED_SECTIONS];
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
  const rootAbs = path.resolve(baselineRoot);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return null;
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    // Same first-pass gate as the map: extension allowlist + junk/secret denylist. This is the
    // authoritative guard for anything the path-pick model names (it cannot talk us into reading
    // .env, a key, a credential JSON, a lockfile or a binary).
    if (!isSamplableBaselineText(cleaned)) return null;
    return abs;
  } catch {
    return null;
  }
}

/** Resolve an image candidate to an existing file inside the baseline (for the visual pass). */
function resolveBaselineImage(baselineRoot: string, rel: string): string | null {
  const cleaned = rel.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("..")) return null;
  const abs = path.resolve(baselineRoot, cleaned);
  const rootAbs = path.resolve(baselineRoot);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return null;
  try {
    if (!fs.statSync(abs).isFile()) return null;
    return abs;
  } catch {
    return null;
  }
}

/**
 * Junk that must never be sampled as evidence: dependency/build output, caches,
 * VCS/runtime dirs, lockfiles, source maps, minified bundles, snapshots,
 * backups, logs, type declarations, secrets and temp/archive files. Readability
 * is not relevance — a 2 MB minified bundle is "text" but teaches nothing about
 * quality.
 */
function isJunkSamplePath(rel: string): boolean {
  // Single definition shared with the map, the read gate, the visual pass and the checks.
  return isJunkBaselinePath(rel);
}

/**
 * Evidence-first sampling score.
 *
 * MEASURED (old distiller, 2026-12-14): this scored CSS/theme/shader files
 * highest (+40/+35) and penalised admin/billing/intake code (-15), which
 * biased the survey toward the corpus's *look* and away from docs, tests,
 * verification and data/error handling. Now it ranks what teaches outcomes and
 * craft: READMEs/docs, tests, configs, representative source; junk is negative.
 * Project-specific names ("gemini", "ai-design-engine", "hud", "thermal") are
 * deliberately gone — generic sampling must not chase one corpus's styles.
 */
function craftSampleScore(rel: string): number {
  const p = rel.replace(/\\/g, "/").toLowerCase();
  if (isJunkSamplePath(p)) return -100;
  const base = path.posix.basename(p);
  let score = 0;
  if (/^readme(?:\.[a-z0-9]+)?\.(?:md|mdx|txt)$/.test(base)) score += 45;
  if (/(^|\/)(?:docs?|documentation)\/[^/]+\.(?:md|mdx|txt)$/.test(p)) score += 35;
  if (/^(?:architecture|contributing|testing|design|security)\.md$/.test(base)) score += 30;
  if (/\.(?:md|mdx)$/.test(p)) score += 20;
  if (/(^|\/)(?:tests?|__tests__|specs?|e2e)\//.test(p) || /\.(?:test|spec)\.[a-z0-9]+$/.test(base)) {
    score += 30;
  }
  if (
    /^(?:package\.json|tsconfig\.json|pyproject\.toml|cargo\.toml|go\.mod|composer\.json)$/.test(
      base,
    )
  ) {
    score += 15;
  }
  if (
    /^(?:vite|next|astro|nuxt|webpack|rollup|tailwind|postcss|playwright|vitest|jest|eslint|prettier)\.config\.[a-z0-9]+$/.test(
      base,
    )
  ) {
    score += 10;
  }
  if (/\.(?:tsx|jsx|vue|svelte)$/.test(p)) score += 24;
  if (/\.(?:ts|js|mjs|cjs)$/.test(p)) score += 22;
  if (/\.(?:py|rb|go|rs|php|java|kt|swift)$/.test(p)) score += 22;
  if (/\.(?:css|scss|sass|less)$/.test(p)) score += 12;
  if (/\.html?$/.test(p)) score += 12;
  if (/(^|\/)(?:src|lib|app|apps|core|components|pages|routes|server|api|hooks|utils|store|state|services)\//.test(p)) {
    score += 10;
  }
  if (/(?:error|fail|validat|accessib|a11y|i18n|security|auth|state|store|test|spec|config|schema|limit|guard)/i.test(p)) {
    score += 8;
  }
  // Entrypoints are usually thin wiring; domain code teaches more.
  if (/(^|\/)(?:index|main|app)\.[a-z]+$/.test(p)) score -= 5;
  return score;
}

/**
 * Pick a small, project-diverse set of orientation docs / tests / configs to
 * read before (or alongside) model-picked source. Model path-pick only sees the
 * inventory summary; this guarantees the bar is distilled from evidence of
 * outcomes and verification, not only from whichever source files were ranked
 * largest.
 */
function pickEvidencePaths(map: CorpusMapStats, budget: number): string[] {
  const out: string[] = [];
  const add = (rel: string | undefined): void => {
    if (!rel || out.length >= budget) return;
    if (out.includes(rel) || isJunkSamplePath(rel)) return;
    if (/^start_here\.md$/i.test(path.basename(rel))) return;
    out.push(rel);
  };
  const depthOf = (rel: string) => rel.replace(/\\/g, "/").split("/").length;
  const rankFirst = (rank: (rel: string) => number) => (a: string, b: string) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : depthOf(a) - depthOf(b);
  };
  const docs = (map.docPaths || [])
    .filter((rel) => !isJunkSamplePath(rel))
    // README/orientation docs first, shallowest first: each project's evidence
    // seed should be the project's own overview, not a nested package's README
    // (measured dry run: first-per-family picked by-n/by-n/README and
    // CyberSkullsFoundation/packages/downbad-embed/README over the project roots).
    .sort(rankFirst((rel) => (/^readme/i.test(path.basename(rel)) ? 0 : 1)));
  const tests = (map.testPaths || [])
    .filter((rel) => !isJunkSamplePath(rel))
    .sort(rankFirst((rel) => (/\.(?:test|spec)\.[a-z0-9]+$/i.test(rel) ? 0 : 1)));
  const configs = (map.configPaths || [])
    .filter((rel) => !isJunkSamplePath(rel))
    .sort(
      rankFirst((rel) => {
        const base = path.basename(rel).toLowerCase();
        return base === "package.json" ? 0 : base === "tsconfig.json" ? 1 : 2;
      }),
    );
  const addDiverse = (list: string[], limit: number): void => {
    const seenFam = new Set<string>();
    let added = 0;
    for (const rel of list) {
      if (added >= limit || out.length >= budget) break;
      const fam = sampleFamilyBucket(rel);
      if (seenFam.has(fam)) continue;
      seenFam.add(fam);
      const before = out.length;
      add(rel);
      if (out.length > before) added += 1;
    }
  };
  // Reserve shares so a corpus with many READMEs still samples tests and
  // configs (verification evidence) and not only prose.
  addDiverse(docs, Math.min(6, Math.max(1, Math.ceil(budget / 2))));
  addDiverse(tests, Math.min(3, Math.max(1, Math.floor(budget / 3))));
  addDiverse(configs, 2);
  for (const rel of docs) add(rel);
  for (const rel of tests) add(rel);
  for (const rel of configs) add(rel);
  return out;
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

/**
 * Balance/quota exhaustion is definitive: unlike a timeout or a one-off network error, every
 * later provider call will fail the same way. MEASURED 2026-12-14 14:32 (deepseek-v4-flash):
 * after family-note batch 3, DeepSeek answered HTTP 402 "Insufficient Balance" for the remaining
 * 7 batches, the visual pass and the compile — the run burned minutes retrying, overwrote the
 * intermediate notes with a partial set, and reported the generic "check provider API key / model
 * id" tip instead of naming the empty balance. Such failures now stop the survey at the first
 * confirmed balance/quota error, keep the previous standard untouched, and say what to do.
 */
function isProviderBalanceFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /insufficient[_\s-]?balance|insufficient[_\s-]?quota|HTTP\s*402\b|exceeded your current quota|billing (?:hard )?limit/i.test(
    msg,
  );
}

/** Cap coverage notes so Gemini/OpenAI compile calls stay under practical body limits. */
function cappedFamilyNotes(notes: string[], maxChars = DISTILL_COMPILE_NOTES_CAP): string {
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

// The compile contract asks for observable quality criteria across media without prescribing a
// single style.
const COMPILE_SYSTEM = [
  "You distill a portable QUALITY standard from a surveyed baseline corpus.",
  "The corpus is EVIDENCE of outcomes and craft — not a style, stack, component inventory, domain, or complexity level to reproduce.",
  "A FRESH agent instance with ZERO access to the baseline folder must be able to judge and meet the bar from this text alone. Never tell future agents to reopen baseline files. Never cite baseline filenames.",
  "A strong solution fits its own brief: different briefs may legitimately choose different visual languages, stacks, structures and feature sets; more effects, libraries or complexity is not better; the corpus is never a template or a required feature set.",
  "Output ONLY markdown: the single H1 title `# Portable QUALITY Standard`, then EXACTLY these five ### sections in this order, each with concrete, observable, verifiable bullets:",
  "### Outcome bar — open with ONE short 'how to use this bar' bullet (apply the sections that fit the brief, use it as a floor and exceed it where the brief allows, never treat the corpus as a template), then what a delivery must demonstrate to meet the bar across four levels: correctness (does it work), completeness (does it solve the whole relevant problem and journey, including interruption/failure/recovery), craftsmanship (how well designed and executed), and product maturity/perceived quality (does it feel coherent, considered and ready for its intended use). Include product intelligence: understand the purpose, audience and underlying problem; exercise judgment within scope (surface friction, contradictions, overlooked requirements and better solutions) without silently expanding scope; every substantial element serves a legitimate purpose, and atmosphere, character and delight can be legitimate purposes. Not features, not styles.",
  "### Craft principles — transferable craft criteria across fit-to-brief, hierarchy, composition, typography, motion/interaction fit, responsiveness, accessibility, performance, content honesty, maintainability, coherence and product maturity. Positively define creative direction: intentional composition, distinctive character where appropriate, controlled visual rhythm, coherent art direction, attention to micro-details and a clear form–function–identity relationship; neither decoration nor minimalism is inherently better, and avoid forced novelty or generic corporate polish. Include resource awareness and ownership (runtime/hardware cost, dependencies, lock-in, maintenance, portability, inspectability, extensibility) as deliberate trade-offs rather than absolute restrictions. Where the corpus is software-heavy, state which criteria transfer to visual/creative work, documents, AI systems and protocols/data, and keep domain-specific mechanisms contextual. Say what quality looks like and how to verify it; at most short generic examples.",
  "### Verification & honesty — how results are checked (tests/checks/behaviour/review), independent review against the original purpose and observable results, distinguishing implementation from verification and assumptions from facts, error and limit reporting, security and data integrity, no unverified claims, honest scope/provenance limits, artifact hygiene; checklist completion, familiar structures, recurring patterns and test counts are not substitutes for demonstrated quality.",
  "### Anti-patterns — concrete failure modes: template smell, style cosplay, effect-without-purpose, copying a reference or the baseline's look, over-engineering/complexity for its own sake, unverified claims, secrets, junk/generated artifacts; checklist/rubric compliance used as proof of quality, convergence toward one house style/structure/workflow across different briefs, frequency mistaken for quality, promoting a recurring defect into a requirement, generic corporate 'professional finish', forced novelty, premature simplification, premature abstraction/reuse, and secondary qualities optimized in isolation.",
  "### Range & non-repetition — outcome-based judgment; no style/stack/domain lock-in; inspect relevant source/docs/configs rather than dependencies/generated files; different briefs may choose different visual languages, stacks and structures; the corpus is not a template or a required feature set. Include the Quality Preservation & Non-Convergence guard: the bar describes desirable qualities of outcomes, not mandatory implementation/style/architecture/feature/process; form each solution independently; preserve the full range (intentional asymmetry, contrast, variation, expressiveness, experimentation, atmosphere/character are legitimate); do not optimize secondary qualities in isolation; the baseline is a floor not an ambition ceiling; evidence over conformity; do not confuse frequency with quality or consistency with excellence; preserve conditions, reasoning and trade-offs; do not promote defects or accidental patterns; keep exceptional solutions even when unrepeated; judge revisions by output quality and diversity (anti-regression).",
  "Keep examples of specific solutions in the source evidence, including examples to avoid. In the portable bar, state what failure they reveal, when that failure matters and how a reviewer could detect it across unrelated solutions. Avoid style inventories and ingredient counts even in negative instructions.",
  "HOW TO DISTILL: extract transferable, verifiable quality criteria and concrete failure modes from the evidence. Describe what quality looks like and how to verify it; at most short generic examples. Never write 'the baseline does X, so do X'.",
  "PREVIOUS-BAR REVIEW (owner's review of the previous standard): preserve its strengths — engineering integrity, verification/evidence, operational maturity, interface craft, scope/complexity discipline — and cover its gaps: product intelligence, creative direction, perceived quality, resource efficiency/ownership, cross-medium applicability and anti-convergence. The review also warned that prescriptive wording can cause convergence; write criteria as desirable outcomes and judgment, not mandatory implementation.",
  "AVOID CONVERGENCE-INDUCING PRESCRIPTIONS. Instead of 'shared visual and interaction systems', say systems should reuse established treatments where appropriate while allowing intentional exceptions and new compositions; instead of 'smallest coherent solution', prefer the solution that best balances quality, capability, simplicity and long-term cost; instead of 'every element must serve a purpose', acknowledge atmosphere, character and emotion; instead of 'centralized rules and reusable components', structure responsibilities by actual cohesion, complexity and maintenance, and evaluate abstractions by their actual benefits; instead of 'complete user journeys for every project', require the journeys the brief and its risks warrant; instead of a fixed architecture/documentation template, require the architecture and documentation the work needs to be understood, maintained and recovered; instead of 'comprehensive verification' as checklist completion, require verification proportional to risk and evidence over conformity; treat 'professional finish' as considered and appropriate to the audience, not generic corporate polish; allow distinctive creative direction without forced novelty; do not demand independent reproducibility to the point of conservatism; no scoring rubrics.",
  "JUDGMENT EXTRACTION: where the focused evidence includes reasoning, rejected or revised alternatives, changelogs, postmortems or trade-off notes, extract the judgment — conditions, trade-offs and causes of quality — rather than prescribing the pattern. If the corpus only shows finished artefacts, infer only what the artefact supports and keep those bullets conditional; say what could not be judged.",
  "CROSS-MEDIUM: the bar should hold for software/systems, UI/UX & web, AI & inference, visual & creative work, documents/content and protocols/data. Do not force one medium's mechanisms onto another; where evidence is thin for a medium, keep the principle general rather than inventing specifics.",
  "FORBIDDEN in the standard (the corpus may show these — translate them into outcomes): concrete color/px/size/easing/timing/token values; font names; library/framework/brand/product/stack names; project, folder, file, component, hook, symbol, selector or API names; corpus-specific layouts, component inventories, feature checklists, or numeric complexity/density levels; domain jargon.",
  "Also forbidden: treating the corpus's domains, styles, stacks or complexity/density as requirements; 'more complexity/density is better'; a file inventory; a product capability list; mandatory CSS contracts or token maps; a numeric self-grading level scheme.",
  "Prefer plain craft vocabulary (HTML, CSS, TypeScript, accessibility, responsive, animation, grid, motion, contrast, hierarchy) over concrete implementation values.",
  "Even as short illustrations, never name a concrete color/px/ms value, font, library, brand, framework, file or component: write the criterion abstractly (e.g. 'large enough to tap reliably', not a pixel size; 'the strongest available check', not a tool name).",
  "Self-contained BAR for future ORIGINAL work: every bullet must be applicable to a fresh brief without reopening the corpus.",
].join("\n");

const FAMILY_NOTE_SYSTEM = [
  "You write dense FAMILY NOTES for one slice of a quality baseline corpus — evidence for a portable QUALITY standard, not a style guide or file index.",
  "Each sample below was picked by the survey's focus call; its 'Focus' line says what it is meant to show. Extract evidence, not a file summary.",
  "The previous bar captured engineering integrity, verification, operations and interface craft well, but under-captured product intelligence, creative direction, perceived quality, resource efficiency/ownership, cross-medium range and anti-convergence. Watch for those too.",
  "For each evident craft family in the samples extract:",
  "- Outcome demonstrated: what good looks like here, observable and verifiable, and how it fits the brief",
  "- Product judgment / reasoning: the purpose and audience, the problem or friction addressed, contradictions resolved, trade-offs and rejected or revised alternatives (only when the samples actually show them)",
  "- Creative direction & perceived quality: positive evidence of intentional composition, character where appropriate, visual rhythm, art direction, micro-details, coherence and a considered finish — not just the absence of flaws, and not generic polish",
  "- Resource efficiency & ownership: cost, dependencies, hardware, lock-in, maintenance, portability and inspectability as deliberate trade-offs (when evidenced)",
  "- Coherence, maturity and cross-medium applicability: what makes the result feel finished for its intended use, and which criteria would transfer to other media",
  "- Transferable quality criteria and how to verify them (tests/checks/behaviours/review)",
  "- Concrete failure modes / anti-patterns observed in this slice",
  "- Honesty & verification signals (error/limit reporting, data integrity, unverified claims, junk artifacts)",
  "- Range limits: what is specific to this brief/style/stack and must NOT become a universal requirement",
  "Translate concrete evidence into outcomes. Do NOT carry over colors, sizes, easing/timing values, tokens, font names, library/framework/brand/product names, project/file/component/symbol/API identifiers, corpus-specific layouts, feature checklists or domain jargon.",
  "Do NOT write the final STANDARD yet. Do NOT list filenames as requirements. Do NOT write 'the baseline does X, so do X'. Do NOT invent domains not evidenced in the samples. Output markdown bullets only.",
].join("\n");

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

  // The map is bookkeeping for the report; the model's FIRST and only selection document is a
  // compact LINK TREE of relevant paths (no contents; env/keys/junk and START_HERE omitted).
  // Pass A — compact link tree → one AI focus call: WHERE should the survey look?
  progress("pass A — building the link tree (relevant paths only; no contents)…");
  const tree = buildLinkTree(baselineRoot);
  // Count reasoning/decision docs separately: the review of the previous bar asked for judgment
  // evidence (design/product briefs, ADRs, rejected/revised work, changelogs, postmortems,
  // research notes, reviews), not only finished artefacts. They are ordinary docs in the tree;
  // counting them makes the evidence legible to the survey and the report.
  const reasoningDocs = tree.textPaths.filter(
    (p) =>
      /\.(md|mdx|markdown|txt)$/i.test(p) &&
      /(^|\/)(?:readme|design|product|brief|adr|decision|decisions|research|postmortem|retro|retrospective|changelog|changes|roadmap|notes|case[-_]?study|review|principles|manifesto|rationale)/i.test(
        p,
      ),
  ).length;
  passes.push("focus_tree");
  progress(
    `pass A — link tree: ${tree.totalText} relevant text files (docs ${tree.kinds.docs} · tests ${tree.kinds.tests} · ui ${tree.kinds.ui} · ` +
      `source ${tree.kinds.source} · styles ${tree.kinds.styles} · data ${tree.kinds.data} · configs ${tree.kinds.configs} · scripts ${tree.kinds.scripts}) · ` +
      `${tree.totalImages} images · ${tree.text.length.toLocaleString()} chars${tree.truncated ? " · truncated (pick folders)" : ""}`,
  );
  if (tree.totalText + tree.totalImages < 1) {
    return {
      ok: false,
      name,
      map,
      error: "baseline corpus has no relevant text or image files after the filter",
    };
  }

  type FocusItem = {
    path: string;
    kind: "file" | "folder" | "image";
    why: string;
    files: string[];
    images: string[];
  };
  let focusSource: "ai" | "fallback" = "ai";
  let focusItems: FocusItem[] = [];
  let focusNotes = "";
  let themes: string[] = [];
  let priorityNotes = "";
  const pathPriorities: DistillPathPriority[] = [];
  const textSet = new Set(tree.textPaths);
  const dirSet = new Set(tree.dirs);
  const imageSet = new Set(tree.imagePaths);
  const normalizePick = (raw: string): string =>
    raw
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .trim();

  const imagesUnder = (prefix: string, take: number): string[] => {
    if (take <= 0) return [];
    const cands = tree.imagePaths
      .filter((p) => p === prefix || p.startsWith(prefix + "/"))
      .map((rel) => {
        try {
          return { rel, bytes: fs.statSync(path.resolve(baselineRoot, rel)).size };
        } catch {
          return null;
        }
      })
      .filter((x): x is { rel: string; bytes: number } => !!x);
    return pickBaselineImages(cands, take).map((x) => x.rel);
  };

  /**
   * Resolve the AI's focus picks against the tree. Files must exist in the tree (so secrets, junk,
   * generated output or invented paths are impossible to read). A picked folder is opened as its
   * most relevant files within the remaining sample budget; a picked image file/folder feeds the
   * visual pass (≤DISTILL_VISION_IMAGES). Only these picks are read — no automatic flood.
   */
  const planFocus = (rawItems: Array<{ path: string; kind: string; why: string }>): FocusItem[] => {
    const items: FocusItem[] = [];
    const chosenFiles = new Set<string>();
    const chosenImages = new Set<string>();
    const addFile = (rel: string): boolean => {
      if (!textSet.has(rel) || chosenFiles.has(rel) || chosenFiles.size >= map.sampleBudget) return false;
      chosenFiles.add(rel);
      return true;
    };
    const addImage = (rel: string): boolean => {
      if (!imageSet.has(rel) || chosenImages.has(rel) || chosenImages.size >= DISTILL_VISION_IMAGES) return false;
      chosenImages.add(rel);
      return true;
    };
    const resolvedText = (p: string): boolean =>
      textSet.has(p) || dirSet.has(p) || tree.textPaths.some((x) => x.startsWith(p + "/"));
    for (let idx = 0; idx < rawItems.length; idx++) {
      const raw = rawItems[idx];
      const rel = normalizePick(raw.path);
      if (!rel) continue;
      const why = String(raw.why || "").trim().slice(0, 240);
      if (imageSet.has(rel)) {
        if (addImage(rel)) items.push({ path: rel, kind: "image", why, files: [], images: [rel] });
        continue;
      }
      const isFolder =
        dirSet.has(rel) ||
        tree.textPaths.some((p) => p.startsWith(rel + "/")) ||
        tree.imagePaths.some((p) => p.startsWith(rel + "/"));
      if (isFolder) {
        // Do not let one folder pick swallow the whole budget: share remaining slots fairly with
        // the other folder/file entries the focus call listed after it.
        const laterEntries = rawItems.slice(idx + 1).filter((r) => resolvedText(normalizePick(r.path))).length;
        const slotsLeft = Math.max(0, map.sampleBudget - chosenFiles.size);
        const fairShare = Math.max(2, Math.ceil(slotsLeft / Math.max(1, laterEntries + 1)));
        const folderCap = Math.min(slotsLeft, fairShare);
        const under = tree.textPaths.filter((p) => p === rel || p.startsWith(rel + "/"));
        const ranked = under
          .slice()
          .sort((a, b) => craftSampleScore(b) - craftSampleScore(a) || a.localeCompare(b));
        const files: string[] = [];
        for (const f of ranked) {
          if (files.length >= folderCap) break;
          if (addFile(f)) files.push(f);
        }
        const imgs = imagesUnder(rel, DISTILL_VISION_IMAGES - chosenImages.size);
        for (const img of imgs) addImage(img);
        if (files.length || imgs.length) {
          items.push({ path: rel, kind: "folder", why, files, images: imgs });
        }
        continue;
      }
      if (textSet.has(rel) && addFile(rel)) {
        items.push({ path: rel, kind: "file", why, files: [rel], images: [] });
      }
      // Not in the tree → ignore (secret / junk / generated / nonexistent): never read it.
    }
    return items;
  };

  try {
    const focusReply = await chatText(
      opts.provider,
      "You plan a baseline QUALITY survey. You are shown ONE document: a compact LINK TREE of the relevant paths in a corpus " +
        "(only relevant text/code/doc/config files and images; no contents; env/keys/junk and START_HERE are omitted). " +
        "Your job is to decide WHERE the survey should look — not to judge yet; I will open ONLY the files, folders and images you pick. " +
        "Pick what best shows the ACTUAL QUALITY OF THE WORK and the judgment behind it, in every dimension a quality bar must cover: " +
        "(1) outcomes, scope and product intelligence — what it does, for whom and why, the underlying problem, friction/contradictions resolved, " +
        "trade-offs chosen (README/docs, product/design briefs, decision logs/ADRs, research notes, roadmaps, postmortems); " +
        "(2) verification and honesty — tests/checks/assertions, CI, error handling, validation, auth/permissions, limits/retry, security; " +
        "(3) craft and creative direction — accessibility, keyboard/focus, interaction states, responsiveness, motion, composition, typography, " +
        "art direction and how considered/refined the result feels; (4) state/data/APIs and operability — state model, schemas/migrations, " +
        "API boundaries, setup/run/build/deploy/config docs; (5) efficiency & ownership — dependencies, runtime/hardware cost, lock-in, " +
        "maintenance burden, inspectability; (6) coherence, product maturity and perceived quality; (7) cross-medium range. " +
        "Where the tree contains evidence of judgment — design/product/creative-direction notes, changelogs, what was rejected, revised or " +
        "replaced, alternatives, postmortems, review notes — pick it: corrections and rejections reveal the bar better than finished artefacts alone. " +
        "Pick 1–4 image files or image folders that show visual craft and creative direction, so the visual standard can be judged from real work. " +
        "Balance across projects and kinds; do not pick dozens of near-identical files; do not pick generated/dependency/junk paths. Pick at most " +
        `${map.sampleBudget} entries (a folder counts as one entry; I will open its most relevant files inside the budget). ` +
        "Return ONLY JSON: " +
        `{"focus":[{"path":"rel/path","kind":"file|folder|image","why":"what this proves about quality"}],` +
        `"themes":["quality axis",...],"notes":"1-3 sentences: what you focused on and what you deliberately left out"}.`,
      tree.text,
    );
    const parsed = parseJsonObject(focusReply);
    if (parsed) {
      const rawFocus: Array<{ path: string; kind: string; why: string }> = [];
      if (Array.isArray(parsed.focus)) {
        for (const row of parsed.focus) {
          if (typeof row === "string") {
            rawFocus.push({ path: row.trim(), kind: "auto", why: "" });
          } else if (row && typeof row === "object") {
            const o = row as Record<string, unknown>;
            rawFocus.push({
              path: String(o.path || o.file || o.dir || "").trim(),
              kind: String(o.kind || "auto").toLowerCase(),
              why: String(o.why || "").trim(),
            });
          }
        }
      }
      // Back-compat: older prompt shape { paths: [...] }.
      if (Array.isArray(parsed.paths)) {
        for (const p of parsed.paths) rawFocus.push({ path: String(p).trim(), kind: "auto", why: "" });
      }
      focusItems = planFocus(rawFocus);
      if (Array.isArray(parsed.themes)) {
        themes = parsed.themes.map(String).map((t) => t.trim()).filter(Boolean).slice(0, 12);
      }
      const notes = typeof parsed.notes === "string" ? parsed.notes : typeof parsed.priorityNotes === "string" ? parsed.priorityNotes : "";
      focusNotes = notes.trim().slice(0, 800);
      priorityNotes = focusNotes;
      passes.push("focus");
    }
  } catch (err) {
    progress(`pass A focus call failed (${err instanceof Error ? err.message : String(err)}) — falling back to evidence-first picks`);
  }

  if (!focusItems.some((i) => i.files.length || i.images.length)) {
    // Fallback only when the focus call failed or returned no usable path in the tree.
    focusSource = "fallback";
    const fbPaths = [
      ...(map.files >= 3 ? pickEvidencePaths(map, Math.min(12, Math.max(3, Math.ceil(map.sampleBudget / 4)))) : []),
      ...pickFallbackPaths(map, map.sampleBudget),
    ]
      .filter((p, i, arr) => arr.indexOf(p) === i && textSet.has(p))
      .slice(0, map.sampleBudget);
    progress(
      `focus fallback — evidence-first picks (README/docs/tests/configs + top source): ${fbPaths.length} file(s)`,
    );
    focusItems = fbPaths.length
      ? [
          {
            path: "(fallback selection)",
            kind: "folder",
            why: "focus call returned no usable paths; evidence-first fallback",
            files: fbPaths,
            images: [],
          },
        ]
      : [];
    if (!themes.length) themes = ["outcomes", "verification", "robustness", "craft", "state", "operability"];
    if (!priorityNotes) priorityNotes = "Focus call returned no usable paths; selected evidence-first fallback files.";
    pathPriorities.push({
      path: "(fallback selection)",
      project: "(fallback)",
      reason: "focus fallback: README/docs/tests/configs + top source",
    });
  }
  if (!focusItems.some((i) => i.files.length || i.images.length)) {
    return {
      ok: false,
      name,
      map,
      error: "no readable baseline files were selected (focus call returned nothing usable and the fallback found none)",
    };
  }

  // Record the focus decisions (what was chosen, why, what it resolved to).
  for (const item of focusItems) {
    const anchor = item.files[0] || item.images[0] || item.path;
    pathPriorities.push({
      path: item.path,
      project: projectBucketKey(anchor),
      reason:
        `${item.kind} · ${item.why || "focus"} → ${item.files.length} file(s)` +
        (item.images.length ? `, ${item.images.length} image(s)` : ""),
    });
  }

  // Pass B — open ONLY the focused files (each ≤2,500 chars; total ≤90,000 chars guard).
  progress(
    `pass B — reading ${focusItems.reduce((n, i) => n + i.files.length, 0)} focused file(s) from the ` +
      `${focusSource === "ai" ? "AI focus" : "fallback"} selection (≤${DISTILL_SAMPLE_TOTAL_CHAR_CAP.toLocaleString()} chars, ≤${SAMPLE_FILE_CAP}/file)…`,
  );
  const samples: Array<{ rel: string; text: string; why: string }> = [];
  const pathsRead: string[] = [];
  let sampledChars = 0;
  const perFileCap = Math.max(
    800,
    Math.min(
      SAMPLE_FILE_CAP,
      Math.floor(DISTILL_SAMPLE_TOTAL_CHAR_CAP / Math.max(1, map.sampleBudget)),
    ),
  );
  const tryRead = (rel: string, why: string): void => {
    if (samples.length >= map.sampleBudget) return;
    if (sampledChars >= DISTILL_SAMPLE_TOTAL_CHAR_CAP) return;
    if (pathsRead.includes(rel)) return;
    const abs = resolveReadable(baselineRoot, rel);
    if (!abs) return;
    const remaining = DISTILL_SAMPLE_TOTAL_CHAR_CAP - sampledChars;
    if (remaining < 120) return;
    // Defense in depth: even an allowed source/config/doc file may embed a key, token or
    // connection string. Redact before the text ever leaves the machine for a provider.
    // readCapped appends a truncation marker beyond its cap; slice after redaction so the
    // per-run character budget and the per-file excerpt cap are both exact.
    const limit = Math.min(perFileCap, remaining);
    const text = redactSecrets(readCapped(abs, limit)).slice(0, limit);
    if (!text) return;
    const safe = safeRel(baselineRoot, abs);
    samples.push({ rel: safe, text, why: why.slice(0, 200) });
    pathsRead.push(safe);
    sampledChars += text.length;
  };
  for (const item of focusItems) {
    for (const rel of item.files) tryRead(rel, item.why || item.path);
  }
  passes.push("focus_read");
  progress(
    `read ${samples.length} focused file(s) · ${sampledChars.toLocaleString()} chars (cap ${DISTILL_SAMPLE_TOTAL_CHAR_CAP.toLocaleString()}, ≤${perFileCap}/file) · ` +
      `${pathPriorities.length} focus entr${pathPriorities.length === 1 ? "y" : "ies"}`,
  );

  // Focus images for the visual pass (AI-picked; fallback auto-pick below if none).
  const focusImagePaths: string[] = [
    ...new Set(focusItems.flatMap((i) => i.images)),
  ].slice(0, DISTILL_VISION_IMAGES);

  // Pass B2 — coverage batches → compact family notes (scales beyond one context dump).
  const familyNotes: string[] = [];
  /** Set on a confirmed provider balance/quota failure; stops the survey before compile. */
  let providerBalanceError = "";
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
              ` Source/media families covered (coverage hints only): ${map.domains.join(", ")}. ` +
              `Outcome axes for this batch: ${sectionsPromptList(map)}.`,
            [
              `Batch ${i + 1}/${batches} · families: ${fams}`,
              `Media context: images=${map.imageFiles} pdfs=${map.pdfFiles} videos=${map.videoFiles}`,
              "",
              ...slice.map(
                (s) => `### Focused sample: ${s.rel}${s.why ? ` — focus: ${s.why}` : ""}\n${s.text}`,
              ),
            ].join("\n"),
            /**
             * 150s, not 80s: the first real DeepSeek distill on the refreshed corpus (2026-12-14,
             * deepseek-v4-flash, 50 files / 5 family batches) timed out batches 3 and 4 at 80s
             * while the other three answered inside it — two of five family-note passes were
             * skipped on latency alone, not on content. The compile pass keeps 180s.
             */
            150_000,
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
        const msg = err instanceof Error ? err.message : String(err);
        if (isProviderBalanceFailure(err)) {
          providerBalanceError = msg;
          progress(
            `family notes batch ${i + 1}/${batches} stopped — provider balance/quota exhausted: ${msg.slice(0, 160)}`,
          );
          break;
        }
        progress(`family notes batch ${i + 1} skipped: ${msg}`);
      }
    }
  }
  passes.push("coverage");

  /*
   * Pass B3 — optional VISUAL evidence (sample selection): a few images from the corpus
   * are shown to a vision model so the bar can speak about visual craft (composition, hierarchy,
   * colour/typography roles, density, imagery treatment) instead of being blind to it. The notes
   * are explicitly translated into transferable criteria and the compile prompt + style-leak gate
   * still forbid copying the corpus's look: images are evidence of craft, never a template.
   * Images are never read as text and never block the distill: no vision model / no suitable
   * images / a failed pass simply skip with a note.
   */
  // Images the focus call chose from the tree win; only if it chose none do we auto-pick a few
  // (anti-copy rules apply either way).
  const imageCandidates = focusImagePaths.length
    ? focusImagePaths.map((rel) => ({ rel, bytes: 0 }))
    : pickBaselineImages(map.imagePaths || [], DISTILL_VISION_IMAGES);
  const imagesRead: string[] = [];
  let imagePass: DistillReport["imagePass"] = "none";
  let imageNote = "";
  let visualNotesBlock = "";
  if (providerBalanceError) {
    imagePass = "failed";
    imageNote = "provider balance/quota exhausted";
  } else if (imageCandidates.length && providerSupportsVision(opts.provider)) {
    const images = imageCandidates
      .map((c) => {
        const abs = resolveBaselineImage(baselineRoot, c.rel);
        const mime = imageMimeForPath(c.rel);
        return abs && mime ? { rel: c.rel, abs, bytes: c.bytes, mime } : null;
      })
      .filter((x): x is { rel: string; abs: string; bytes: number; mime: string } => !!x);
    if (images.length) {
      progress(
        `pass B3 — visual evidence: ${images.length} image(s) (` +
          images.map((i) => path.basename(i.rel)).join(", ").slice(0, 200) +
          ")…",
      );
      try {
        const vision = await surveyBaselineImages({ provider: opts.provider, images, timeoutMs: 150_000 });
        if (vision.ok && vision.notes) {
          imagesRead.push(...vision.imagesSent);
          imagePass = "done";
          visualNotesBlock =
            `## Visual evidence notes (${vision.imagesSent.length} image(s): ${vision.imagesSent.join(", ")})\n` +
            "These notes record observable visual craft in corpus images. They are evidence of quality criteria only " +
            "— never a style, palette, typography, layout or asset to copy; the STANDARD must translate them into " +
            "outcomes and failure modes that fit each brief.\n" +
            vision.notes;
          passes.push("visual_notes");
          progress(`pass B3 — visual notes from ${vision.imagesSent.length} image(s)`);
        } else {
          imagePass = "failed";
          imageNote = vision.reason || "vision pass returned no notes";
          if (isProviderBalanceFailure(imageNote)) providerBalanceError = imageNote;
          progress(`pass B3 — images skipped (${imageNote})`);
        }
      } catch (err) {
        imagePass = "failed";
        imageNote = err instanceof Error ? err.message : String(err);
        if (isProviderBalanceFailure(err)) providerBalanceError = imageNote;
        progress(`pass B3 — images skipped (${imageNote})`);
      }
    } else {
      imagePass = "none";
      imageNote = "no eligible image files";
    }
  } else if (imageCandidates.length) {
    imagePass = "no-vision";
    imageNote = "provider model has no vision input";
    progress(`pass B3 — ${imageCandidates.length} image(s) available but the provider has no vision input — skipped`);
  } else {
    imagePass = "none";
    imageNote = tree.totalImages > 0 ? "no eligible image candidates" : "corpus has no images";
  }

  // Persist coverage notes so SETUP can inspect mega-analysis intermediate (not served to RUN).
  try {
    const notesPath = path.join(opts.projectRoot, ".clasp", "distill-family-notes.md");
    fs.mkdirSync(path.dirname(notesPath), { recursive: true });
    fs.writeFileSync(
      notesPath,
      [
        `# Distill family notes — intermediate mega-analysis`,
        `Generated for STANDARD compile. Not served to the working agent.`,
        `Corpus craft files≈${map.files} · samples=${samples.length} · batches=${familyNotes.length} · ` +
          `images=${imagesRead.length}${imagePass !== "done" ? ` (${imagePass}${imageNote ? `: ${imageNote}` : ""})` : ""} · ` +
          `secret-like blocked=${map.secretFiles ?? 0}`,
        `Domains: ${map.domains.join(", ")}`,
        "",
        ...familyNotes,
        ...(visualNotesBlock ? ["", visualNotesBlock] : []),
      ].join("\n\n"),
      "utf8",
    );
    progress(`wrote intermediate family notes → .clasp/distill-family-notes.md`);
  } catch {
    /* non-fatal */
  }

  // Stop early on a confirmed provider balance/quota failure: the compile (and any repair) would
  // fail with the same HTTP 402; the previous standard stays in place and the message says why.
  if (providerBalanceError) {
    const prior = readPriorStandardForMerge(opts.projectRoot, name);
    return {
      ok: false,
      name,
      map,
      error:
        `provider balance/quota exhausted — ${providerBalanceError.slice(0, 240)}. ` +
        `Every later pass would fail the same way, so the survey stopped early. ` +
        `Top up the provider account or switch provider/model in SETUP → RUN, then press Write checklist again. ` +
        `No standard was written${prior.trim() ? " (previous checklist still in place)" : ""}; ` +
        `intermediate notes are in .clasp/distill-family-notes.md.`,
    };
  }

  // Keep a short raw sample reminder for amend passes (not the whole dump).
  const sampleBody = samples
    .slice(0, Math.min(8, samples.length))
    .map((s) => `### Sample: ${s.rel}\n${s.text.slice(0, 2000)}`)
    .join("\n\n");

  const themeLine = themes.length
    ? `Quality axes to cover: ${themes.join("; ")}`
    : `Quality axes to cover: ${sectionsPromptList(map)}.`;
  const corpusLine =
    `Corpus: ${(map.projects || []).length} sensed projects · full tree ${map.totalFiles} files (${map.files} craft) · ` +
    `relevant text by kind: docs ${tree.kinds.docs} · tests ${tree.kinds.tests} · ui ${tree.kinds.ui} · source ${tree.kinds.source} · ` +
    `styles ${tree.kinds.styles} · data ${tree.kinds.data} · configs ${tree.kinds.configs} · scripts ${tree.kinds.scripts} · ` +
    `other ${tree.kinds.other} · images ${tree.totalImages} · reasoning/decision docs ${reasoningDocs}` +
    ((map.secretFiles ?? 0) ? ` · ${map.secretFiles} secret-like files blocked` : "") +
    `. The link tree (${tree.text.length.toLocaleString()} chars${tree.truncated ? ", truncated" : ""}) was the one document used to choose where to look.`;
  const focusBlock = focusItems.map(
    (item) =>
      `- ${item.kind}${item.why ? ` — ${item.why}` : ""} → ${item.files.length} file(s)` +
      (item.images.length ? `, ${item.images.length} image(s)` : ""),
  );
  const coverageLine =
    `Evidence opened: ${samples.length} focused file(s) (${focusSource === "ai" ? "AI focus from the tree" : "evidence-first fallback"})` +
    ` · ${familyNotes.length} family-note batch(es) · ${imagesRead.length} image(s) shown${imagePass !== "done" ? ` (${imagePass})` : ""}` +
    ` · ${tree.totalImages} image(s) available in the tree.`;
  const groundRules = [
    "### How to ground the bar in this evidence",
    "- Outcome bar ← what the work demonstrably does and claims (outcomes/docs/feature evidence actually read), plus product intelligence: purpose/audience/underlying problem, friction or contradictions resolved, within-scope judgment and trade-offs. Cover correctness, completeness, craftsmanship and product maturity/perceived quality.",
    "- Craft principles ← craft/interaction/accessibility/responsiveness/motion evidence read + the visual evidence notes; include positive creative direction (intentional composition, character where appropriate, visual rhythm, art direction, micro-details, form–function–identity), coherence, resource efficiency/ownership trade-offs, and cross-medium applicability where the evidence allows.",
    "- Verification & honesty ← tests/checks, error handling, validation, security and honesty evidence actually read; independent review against purpose and observable results; evidence over checklist compliance.",
    "- Anti-patterns ← concrete failure modes observed or clearly implied by the focused evidence — including convergence/checklist-compliance/frequency-as-quality/generic-polish failure modes; do not invent generic filler.",
    "- Range & non-repetition ← the diversity of projects and kinds actually focused, plus the Quality Preservation & Non-Convergence guard (judgment not implementation, independent solutions, full range, baseline is a floor not a ceiling, preserve conditions/trade-offs, anti-regression); the corpus is evidence, never a template.",
    "- If a section's evidence is thin or absent (e.g. no tests were available/focused, or only finished artefacts were present), say what could not be judged and keep the rule conditional — do not invent evidence. Where reasoning/rejection/revision/trade-off evidence was focused, extract the judgment behind it, not just the pattern.",
    "- None of the focused paths, project names, image names, people, brands, libraries or concrete style values may appear in the STANDARD.",
  ];

  // Pass C — compile standard from the focus rationale + family notes + visual evidence.
  progress("pass C — compiling STANDARD from focused evidence…");
  let content = "";
  let gapNote = "";
  const coverageAll = familyNotes;
  const coveragePrimary = cappedFamilyNotes(familyNotes);
  // Repair/amend reminder: family notes (capped) + visual notes, so a rewrite keeps the visual
  // craft criteria instead of silently dropping them.
  const coverageReminder =
    [familyNotes.join("\n\n").slice(0, 6_000), visualNotesBlock].filter(Boolean).join("\n\n").slice(0, 12_000) ||
    sampleBody.slice(0, 10_000);
  const compileUser = (notes: string) =>
    [
      corpusLine,
      themeLine,
      coverageLine,
      "",
      "### Where the survey looked (focus chosen from the link tree — do NOT cite these paths or names in the STANDARD)",
      ...(focusBlock.length ? focusBlock : ["- (no focus rationale recorded)"]),
      "",
      "### Coverage family notes (PRIMARY evidence — distill the BAR from these; translate any concrete names/values into outcomes)",
      notes ||
        sampleBody.slice(0, 12_000) ||
        "(no notes — use the focus rationale and visual evidence; keep unsupported rules conditional)",
      "",
      // Visual notes sit OUTSIDE the family-note character cap on purpose: with several family
      // batches the capped family notes can fill the budget, so appending visual notes at the end
      // would drop them. They are PRIMARY evidence for the visual-craft bullets and always reach
      // the compile.
      ...(visualNotesBlock
        ? [
            "### Visual evidence notes (PRIMARY evidence for visual craft — image craft ONLY; evidence, never a style/template to copy)",
            visualNotesBlock.slice(0, 4_500),
            "",
            "### Visual evidence rule",
            "Visual evidence notes describe image craft only. Translate them into outcome/craft criteria and failure modes; " +
              "never prescribe copying any palette, typography, layout, composition or asset from the corpus — a fresh brief gets its own visual language. " +
              "Do NOT name fonts, colours, pixel sizes, brands, products, sites or image/file names from those notes.",
            "",
          ]
        : []),
      ...groundRules,
      "",
      "Reminder: the STANDARD must contain NONE of the colors, sizes, easing/timing values, fonts, " +
        "libraries/brands/stacks, file/folder/component/symbol/API names or numeric levels that may " +
        "appear in the notes. State outcomes and how to verify them instead.",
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
            compileUser(cappedFamilyNotes(coverageAll, 8_000)),
            300_000,
          ),
        );
        passes.push("compile_retry");
        gapNote = `compile retried after transport error: ${firstMsg.slice(0, 160)}`;
      } catch (err2) {
        const msg2 = err2 instanceof Error ? err2.message : String(err2);
        return {
          ok: false,
          name,
          map,
          error:
            `compile pass failed: ${msg2}. ` +
            `First error: ${firstMsg}. ` +
            (isProviderBalanceFailure(err2) || isProviderBalanceFailure(err)
              ? `Provider balance/quota is exhausted — top up the account or switch provider/model in SETUP → RUN, then press Write checklist again. No standard was written; the previous checklist is still in place.`
              : `Tips: check provider API key / model in SETUP, try a flash model, or lower DISTILL sample budget.`),
        };
      }
    } else {
      return {
        ok: false,
        name,
        map,
        error:
          `compile pass failed: ${firstMsg}. ` +
          (isProviderBalanceFailure(err)
            ? `Provider balance/quota is exhausted — top up the account or switch provider/model in SETUP → RUN, then press Write checklist again. No standard was written; the previous checklist is still in place.`
            : `Tips: check provider API key / model in SETUP; large corpora may need a longer timeout or a smaller distill budget.`),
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

  const amendSystem = [
    "Rewrite the STANDARD below as a style-agnostic PORTABLE QUALITY standard so a fresh agent can apply it without reopening the corpus.",
    "Output the FULL revised markdown only: start with the H1 title `# Portable QUALITY Standard`, then EXACTLY these five ### sections in this order: ### Outcome bar, ### Craft principles, ### Verification & honesty, ### Anti-patterns, ### Range & non-repetition.",
    "The corpus is evidence of outcomes and craft — not a style, stack, component inventory, domain, or complexity level to reproduce. A strong solution fits its own brief; more effects, libraries or complexity is not better; the corpus is never a template or a required feature set.",
    "Remove every style-lock leak named in the user message and translate it into an outcome criterion or a failure mode: no concrete colors/sizes/easing/timings/tokens, no font names, no library/framework/brand/stack names, no file paths or component/hook/API identifiers, no numeric levels, no legacy style/domain/system sections, no 'the baseline does X, so do X'. Leaks still count when they appear as examples or inside anti-patterns — describe the behavior to avoid instead.",
    "Fix the quality/shape failure named by the user message; give each section concrete, observable, verifiable bullets and keep the evidence's real distinctions. Open ### Outcome bar with one short 'how to use this bar' bullet (apply the sections that fit the brief, use the bar as a floor and exceed it where the brief allows, never treat the corpus as a template).",
    "Do not pad, impose one visual style or stack, or turn a source inventory or feature list into rules.",
  ].join(" ");

  if (!content.trim()) {
    return {
      ok: false,
      name,
      map,
      error: "model returned an empty or tiny standard — try a stronger model or richer baseline",
    };
  }

  content = normalizeStandardTitle(normalizeStandardSectionHeadings(content));

  /**
   * Deterministic style-agnostic gate: shape (five outcome sections, no
   * feature/recipe inventory, measurable criteria) + style-leak scan. This runs
   * in addition to the semantic judge so a generous model cannot pass the old
   * style-locked shape through.
   */
  const scanDraft = (text: string): { ok: boolean; reason: string; leaks: StyleLeak[] } => {
    const shape = assessStandardQuality(text);
    return { ok: shape.ok, reason: shape.reason || "", leaks: shape.leaks || [] };
  };
  let gate = scanDraft(content);
  if (gate.leaks.length) {
    progress(
      `pass D — style-leak scan: ${gate.leaks.length} finding(s) — ${styleLeakSummary(gate.leaks, 4)}`,
    );
  } else if (!gate.ok) {
    progress(`pass D — shape gate: ${gate.reason.slice(0, 140)}`);
  }

  let quality = await judgeStandardQuality({
    provider: opts.provider,
    mode: "on",
    content,
  });

  // Review the complete standard. A short prefix can hide criteria or qualifications near the end.
  const MAX_REPAIR_PASSES = 2;
  let repairAttempts = 0;
  while ((!quality.ok || !gate.ok) && repairAttempts < MAX_REPAIR_PASSES) {
    repairAttempts += 1;
    const leadReason = !quality.ok
      ? quality.reason || "quality gate failed"
      : gate.reason || "shape gate failed";
    progress(
      repairAttempts === 1
        ? `pass E — style-agnostic repair (${leadReason.slice(0, 90)}…)`
        : `pass E2 — second style-agnostic repair (${leadReason.slice(0, 90)}…)`,
    );
    try {
      const amended = stripFence(
        await chatText(
          opts.provider,
          amendSystem,
          [
            `Repair attempt ${repairAttempts} of ${MAX_REPAIR_PASSES}.`,
            ...(repairAttempts > 1
              ? [
                  `The previous rewrite still failed: ${leadReason}`,
                  "Output the COMPLETE standard now — every required heading, every bullet finished; keep bullets concise so nothing is truncated.",
                ]
              : []),
            `Quality gate: ${quality.ok ? "passed (semantic)" : quality.reason || "failed"}`,
            ...(gate.ok ? [] : [`Shape/style gate: ${gate.reason}`]),
            ...(gate.leaks.length
              ? [
                  "",
                  "### Style-leak findings (remove ALL of these — translate each into an outcome or failure mode)",
                  formatStyleLeaks(gate.leaks, 24),
                ]
              : []),
            `Required headings (exact): ${STANDARD_REQUIRED_SECTIONS.join(" | ")}`,
            `Title line: ${STANDARD_TITLE}`,
            corpusLine,
            themeLine,
            ...focusBlock,
            `Focused files read: ${pathsRead.length}`,
            "",
            "### Current STANDARD (reject this shape)",
            content,
            "",
            "### Coverage notes reminder",
            coverageReminder,
          ]
            .filter(Boolean)
            .join("\n"),
          200_000,
        ),
      );
      if (amended.trim()) {
        if (Buffer.byteLength(amended, "utf8") > RESPONSE_CAP) {
          throw new Error("semantic repair exceeded the 256 KiB transport boundary; split into linked sections");
        }
        content = normalizeStandardTitle(normalizeStandardSectionHeadings(amended));
        gapNote =
          (gapNote ? gapNote + " · " : "") +
          (gate.leaks.length ? "style-leak repair applied" : "quality amend applied");
      } else {
        gapNote =
          (gapNote ? gapNote + " · " : "") +
          `repair attempt ${repairAttempts} returned nothing`;
      }
      passes.push(gate.leaks.length ? "style_leak_repair" : "quality_amend");
      gate = scanDraft(content);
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

  const failureReason = !quality.ok
    ? quality.reason || "standard failed quality check"
    : !gate.ok
      ? gate.reason || "standard failed the style-agnostic shape gate"
      : "";
  if (failureReason) {
    // Keep work product — family notes already on disk; write a draft so the run is not "nothing".
    let draftFile: string | undefined;
    try {
      const draftPath = path.join(opts.projectRoot, ".clasp", "standard.draft.md");
      fs.mkdirSync(path.dirname(draftPath), { recursive: true });
      fs.writeFileSync(
        draftPath,
        `${content.trim()}\n\n---\n_Draft — quality gate refused to promote this to standard.md: ${failureReason}_\n`,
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
        failureReason +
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
    `_Source: multi-pass distill from ${baselineRoot} · portable QUALITY standard ` +
    `(style-agnostic, outcome-based) for fresh instances · tree ${map.totalFiles} · craft ${map.files} · ` +
    `families ${map.domains.join("+")} · focus ${focusItems.length} (${focusSource}) · read ${pathsRead.length} · ` +
    `sampled ${sampledChars} chars · images ${imagesRead.length} · batches ${familyNotes.length} · passes ${passes.join(",")}_\n`;
  if (mode === "merge") {
    const prior = readPriorStandardForMerge(opts.projectRoot, name);
    if (prior.trim()) {
      // Only merge a prior bar that is itself style-agnostic. Merging an old
      // style-locked standard would put the corpus's tokens/brands/styles back
      // into the saved file — the exact lock-in this distill exists to remove.
      const priorGate = assessStandardQuality(standardBarBody(prior));
      if (priorGate.ok) {
        // Keep the prior bar + lived lessons, but drop the prior provenance
        // footer: the merged file gets the new footer below, and an old
        // "QUALITY+COMPLEXITY" footer should not ride along.
        const priorForMerge = prior
          .replace(/\n+---\n+_Source:[^\n]*_\s*/gi, "\n")
          .trim();
        body = mergeStandardBodies(priorForMerge, body, new Date().toISOString().slice(0, 10));
        progress("merged new distill with prior checklist (replace skipped)");
        passes.push("merge_prior");
      } else {
        const why = (priorGate.reason || "legacy or leaky shape").slice(0, 160);
        gapNote = (gapNote ? gapNote + " · " : "") + `merge skipped: prior standard is not style-agnostic (${why})`;
        progress(
          "merge skipped — prior standard is not style-agnostic; use replace to promote the new bar",
        );
      }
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
      sampledChars: sampledChars,
      sampleCharCap: DISTILL_SAMPLE_TOTAL_CHAR_CAP,
    },
    passes,
    chars: body.length,
    bullets: countBullets(body),
    name,
    file,
    gapNote: gapNote || undefined,
    imagesRead: imagesRead.length ? imagesRead : undefined,
    imagePass,
    imageNote: imageNote || undefined,
    secretFilesBlocked: map.secretFiles ?? 0,
    tree: {
      textFiles: tree.totalText,
      images: tree.totalImages,
      kinds: tree.kinds,
      chars: tree.text.length,
      truncated: tree.truncated,
      shownPaths: tree.shownPaths,
      reasoningDocs,
    },
    focus: {
      source: focusSource,
      notes: focusNotes || undefined,
      items: focusItems.map((item) => ({
        path: item.path,
        kind: item.kind,
        why: item.why || undefined,
        files: item.files,
        ...(item.images.length ? { images: item.images } : {}),
      })),
    },
  };
  saveDistillReport(opts.projectRoot, report);
  progress(
    `done — ${report.chars} chars · ${report.bullets} bullets · focus ${focusItems.length} entr${focusItems.length === 1 ? "y" : "ies"} ` +
      `(${focusSource}) · read ${pathsRead.length}/${map.sampleBudget} files · ${sampledChars.toLocaleString()} chars · ` +
      `${(map.projects || []).length} projects` +
      (imagesRead.length ? ` · ${imagesRead.length} image(s) visual` : "") +
      ((map.secretFiles ?? 0) ? ` · ${map.secretFiles} secret-like file(s) blocked` : ""),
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

// Pre-flight token estimates for ingest / baseline distill — real file counts
// and video duration probes. No USD; tokens only. Not a dummy placeholder.

import * as fs from "fs";
import * as path from "path";
import { execFileAsync, resolveBin } from "./bins";
import { IMAGE_EXTS as IMAGE_EXTS_CANONICAL, TEXT_EXTS as TEXT_EXTS_CANONICAL } from "./source-formats";
import {
  applyDistillBudgetOverrides,
  DISTILL_COMPILE_NOTES_CAP,
  DISTILL_FAMILY_NOTE_CAP,
  DISTILL_SAMPLE_FILE_CAP,
  DISTILL_SAMPLE_TOTAL_CHAR_CAP,
  DISTILL_VISION_IMAGES,
  formatBytesShort,
  mapCorpus,
} from "../context/distill";
import { resolveBaselineDir } from "../context/expectations";
import {
  DistillBudgetTier,
  normalizeTokenBudgets,
  resolveIngestPassChars,
  senseBudgetScale,
  TokenBudgetSettings,
} from "../context/token-budgets";
import { VISION_MAX_EDGE } from "./image-resize";
import { isVideoPath, isYoutubeUrl } from "./video";
import {
  readCoverageState,
  suggestIngestIterationBudget,
} from "./ingest-coverage";

/** Vision tokens per ≤512px image (Gemini-style small-image / OpenAI-ish tile ballpark). */
export const VISION_TOKENS_PER_512_IMAGE = 258;
/** Layered image-prompt completion per image (B0/B1/B2 JSON). */
export const VISION_COMPLETION_PER_IMAGE = 400;
/** Video frame sample budget sent to vision (matches prepare.ts analyzeFrameSamples). */
export const VIDEO_VISION_SAMPLES = 8;
/** Matches video.ts extract fps / caps. */
export const VIDEO_FPS = 2;
export const VIDEO_MAX_FRAMES = 1200;
/** Spoken English ≈12 chars/sec → tokens ≈ duration * 3 after /4. */
export const TRANSCRIPT_TOKENS_PER_SEC = 3;
/** Distill editor pass over brief ≈ 30% of input as completion. */
export const DISTILL_COMPLETION_RATIO = 0.3;

const IMAGE_EXTS = IMAGE_EXTS_CANONICAL;
const PDF_EXT = ".pdf";
// Same policy the ingest lanes read: an estimate that disagrees with what ingest
// actually opens is a wrong estimate (subtitle files, EPUBs and .log files used to be
// priced as "unknown" while ingest read them).
const TEXT_EXTS = TEXT_EXTS_CANONICAL;

export interface CostLine {
  label: string;
  tokens: number;
  detail: string;
}

export interface IngestCostEstimate {
  source: string;
  kind: "text" | "url" | "file" | "folder" | "image" | "video" | "pdf" | "youtube" | "unknown";
  lines: CostLine[];
  /** Sum of line tokens (input-side + expected vision/completion for this pipeline). */
  estimatedTokens: number;
  /** Human-readable summary — no USD. */
  summary: string;
  inventory: {
    images: number;
    videos: number;
    pdfs: number;
    textFiles: number;
    textChars: number;
    videoDurationSec?: number;
    videoFramesCap?: number;
    visionCalls?: number;
  };
  warnings: string[];
  assumptions: string[];
  /** Suggested agent STEPS for sequential ingest of this source. */
  suggestedIterations?: number;
  suggestedIterationsReason?: string;
}

export interface BaselineDistillCostEstimate {
  baselineRoot: string;
  estimatedTokens: number;
  summary: string;
  lines: CostLine[];
  map: {
    files: number;
    dirs: number;
    sampleBudget: number;
    coverageBatches: number;
    domains: string[];
    projects?: Array<{ root: string; ambition: string; files: number }>;
    totalFiles: number;
    totalDirs: number;
    totalBytes: number;
    skippedFiles: number;
    textFiles: number;
    imageFiles: number;
    pdfFiles: number;
    walkMs: number;
    truncated: boolean;
  };
  /** lean / current / deep — scale vs token budget. */
  tiers: DistillBudgetTier[];
  /** Fit of current estimate vs provider context window. */
  scale: { fit: string; ratio: number; label: string };
  budgetMode: "auto" | "manual";
  assumptions: string[];
}

export interface ResearchCapsuleCostEstimate {
  estimatedTokens: number;
  summary: string;
  lines: CostLine[];
  scale: { fit: string; ratio: number; label: string };
  settings: {
    researchBriefMaxPages: number;
    researchServeTokens: number;
    researchCapsuleEnactChars: number;
  };
  assumptions: string[];
}

/**
 * Token estimate for the focus-first distiller.
 *
 * Mirrors the real pipeline: compact LINK TREE (paths only, ~3–20k chars) → one focus call that
 * says where to look → focused file excerpts (≤2,500 chars each, ≤90,000 sampled chars total)
 * across family-note batches (notes ≤3,500 chars/batch, ≤14,000 chars into the compile) →
 * optional vision pass (≤4 images) → compile → semantic judge. A repair pass is exceptional and
 * not counted.
 */
function distillTokensForCoverage(opts: {
  sampleBudget: number;
  coverageBatches: number;
  files: number;
  totalFiles: number;
  largestText: Array<{ bytes: number }>;
  byExtKeys: number;
}): { estimatedTokens: number; detail: string } {
  const batches = Math.max(1, opts.coverageBatches);
  const sampleChars = Math.min(
    DISTILL_SAMPLE_TOTAL_CHAR_CAP,
    opts.largestText
      .slice(0, opts.sampleBudget)
      .reduce((s, f) => s + Math.min(f.bytes, DISTILL_SAMPLE_FILE_CAP), 0),
  );
  // One compact link tree is the only selection document; the focus reply is a short JSON list.
  const treeChars = Math.min(
    20_000,
    2_000 + opts.files * 4 + opts.byExtKeys * 24 + opts.largestText.length * 32,
  );
  const familyNoteIn = tokensFromChars(Math.ceil(sampleChars / batches) + 1_200);
  const familyNotesInput = familyNoteIn * batches;
  const familyNotesStoredChars = Math.min(
    DISTILL_COMPILE_NOTES_CAP,
    batches * (DISTILL_FAMILY_NOTE_CAP + 2),
  );
  const familyNotesOutput = tokensFromChars(batches * DISTILL_FAMILY_NOTE_CAP);
  const compileIn = tokensFromChars(2_500 + familyNotesStoredChars + 4_500 + 3_500);
  const compileOut = Math.max(1_500, Math.round(compileIn * 0.8));
  const judgeIn = tokensFromChars(6_000 + compileOut * 4);
  const focusIn = tokensFromChars(treeChars + 1_500) + 800;
  const visionIn = 600 + DISTILL_VISION_IMAGES * 1_000;
  const visionOut = 3_500;
  const input = focusIn + familyNotesInput + compileIn + judgeIn + visionIn;
  const output = familyNotesOutput + compileOut + visionOut + 400;
  const estimatedTokens = input + output;
  return {
    estimatedTokens,
    detail:
      `link tree (~${treeChars.toLocaleString()} chars) → focus + ${batches} family-note batches + compile + judge + ≤${DISTILL_VISION_IMAGES} image(s) · ` +
      `${opts.sampleBudget} focused file(s) · ~${sampleChars.toLocaleString()} sampled chars (cap ${DISTILL_SAMPLE_TOTAL_CHAR_CAP.toLocaleString()})`,
  };
}

/** Estimate multi-pass DISTILL STANDARD cost from a full live baseline inventory. */
export function estimateBaselineDistillCost(
  baselineDir?: string,
  opts?: {
    tokenBudgets?: Partial<TokenBudgetSettings> | null;
    contextWindow?: number;
  },
): BaselineDistillCostEstimate {
  const budgets = normalizeTokenBudgets(opts?.tokenBudgets);
  const contextWindow = opts?.contextWindow ?? 32768;
  const emptyTiers: DistillBudgetTier[] = [];
  const root = resolveBaselineDir(baselineDir);
  if (!root) {
    return {
      baselineRoot: "",
      estimatedTokens: 0,
      summary: "no baseline set",
      lines: [],
      map: {
        files: 0,
        dirs: 0,
        sampleBudget: 0,
        coverageBatches: 0,
        domains: [],
        projects: [],
        totalFiles: 0,
        totalDirs: 0,
        totalBytes: 0,
        skippedFiles: 0,
        textFiles: 0,
        imageFiles: 0,
        pdfFiles: 0,
        walkMs: 0,
        truncated: false,
      },
      tiers: emptyTiers,
      scale: senseBudgetScale(0, contextWindow),
      budgetMode: "auto",
      assumptions: [],
    };
  }
  const rawMap = mapCorpus(root);
  const map = applyDistillBudgetOverrides(rawMap, budgets);
  const budgetMode =
    budgets.distillSampleBudget > 0 || budgets.distillMaxBatches > 0 ? "manual" : "auto";

  const current = distillTokensForCoverage({
    sampleBudget: map.sampleBudget,
    coverageBatches: map.coverageBatches,
    files: map.files,
    totalFiles: map.totalFiles,
    largestText: map.largestText,
    byExtKeys: Object.keys(map.byExt).length,
  });

  const leanSamples = Math.max(8, Math.min(16, Math.ceil(map.sampleBudget / 3)));
  const leanBatches = Math.max(1, Math.min(2, map.coverageBatches));
  const lean = distillTokensForCoverage({
    sampleBudget: leanSamples,
    coverageBatches: leanBatches,
    files: map.files,
    totalFiles: map.totalFiles,
    largestText: map.largestText,
    byExtKeys: Object.keys(map.byExt).length,
  });
  const deepSamples = Math.min(48, Math.max(map.sampleBudget, Math.ceil(map.sampleBudget * 1.5)));
  const deepBatches = Math.min(8, Math.max(map.coverageBatches, Math.ceil(deepSamples / 12)));
  const deep = distillTokensForCoverage({
    sampleBudget: deepSamples,
    coverageBatches: deepBatches,
    files: map.files,
    totalFiles: map.totalFiles,
    largestText: map.largestText,
    byExtKeys: Object.keys(map.byExt).length,
  });

  const tiers: DistillBudgetTier[] = [
    {
      id: "lean",
      label: "Lean",
      sampleBudget: leanSamples,
      coverageBatches: leanBatches,
      estimatedTokens: lean.estimatedTokens,
    },
    {
      id: "current",
      label: budgetMode === "manual" ? "Your budget" : "Auto (recommended)",
      sampleBudget: map.sampleBudget,
      coverageBatches: map.coverageBatches,
      estimatedTokens: current.estimatedTokens,
    },
    {
      id: "deep",
      label: "Deep",
      sampleBudget: deepSamples,
      coverageBatches: deepBatches,
      estimatedTokens: deep.estimatedTokens,
    },
  ];

  const scale = senseBudgetScale(current.estimatedTokens, contextWindow);
  const lines: CostLine[] = [
    {
      label: "full tree inventory",
      tokens: 0,
      detail:
        `${map.totalFiles.toLocaleString()} files · ${map.totalDirs.toLocaleString()} dirs · ` +
        `${formatBytesShort(map.totalBytes)} · ${map.walkMs}ms` +
        (map.truncated ? " · TRUNCATED at safety cap" : ""),
    },
    {
      label: "craft vs skipped · domains",
      tokens: 0,
      detail:
        `${map.files.toLocaleString()} craft · ${map.textFiles.toLocaleString()} text · ` +
        `${map.imageFiles.toLocaleString()} images · ${map.pdfFiles.toLocaleString()} pdfs · ` +
        `${map.skippedFiles.toLocaleString()} skipped · domains=[${map.domains.join(", ")}]`,
    },
    {
      label: "distill LLM (current budget)",
      tokens: current.estimatedTokens,
      detail: current.detail,
    },
    {
      label: "scale ladder",
      tokens: 0,
      detail: tiers
        .map(
          (t) =>
            `${t.label}: ${t.sampleBudget} samples × ${t.coverageBatches} batches ≈ ${t.estimatedTokens.toLocaleString()} tok`,
        )
        .join(" · "),
    },
    {
      label: "window fit",
      tokens: 0,
      detail: scale.label,
    },
  ];

  return {
    baselineRoot: root,
    estimatedTokens: current.estimatedTokens,
    summary:
      `~${current.estimatedTokens.toLocaleString()} distill tokens (${budgetMode}) · ` +
      `${map.sampleBudget} samples · ${map.coverageBatches} batches · ` +
      `${(map.projects || []).length} projects · ` +
      `tree ${map.totalFiles.toLocaleString()} · craft ${map.files.toLocaleString()} · ` +
      scale.fit +
      (map.truncated ? " · TRUNCATED" : ""),
    lines,
    map: {
      files: map.files,
      dirs: map.dirs,
      sampleBudget: map.sampleBudget,
      coverageBatches: map.coverageBatches,
      domains: map.domains,
      projects: (map.projects || []).slice(0, 24).map((p) => ({
        root: p.root,
        ambition: p.ambition,
        files: p.files,
      })),
      totalFiles: map.totalFiles,
      totalDirs: map.totalDirs,
      totalBytes: map.totalBytes,
      skippedFiles: map.skippedFiles,
      textFiles: map.textFiles,
      imageFiles: map.imageFiles,
      pdfFiles: map.pdfFiles,
      walkMs: map.walkMs,
      truncated: map.truncated,
    },
    tiers,
    scale,
    budgetMode,
    assumptions: [
      "Pass 0 maps the tree; the only selection document the model sees is one compact LINK TREE of relevant paths (no contents; env/keys/junk excluded)",
      "The focus call reads the tree once and says where to look; only the files/folders/images it picks are opened (folders expand to their best files inside the budget)",
      "The model sees evidence chosen to judge quality, not the whole corpus: relevant extensions only, focused excerpts ≤2,500 chars each, ≤90,000 sampled chars per run, concise family notes, ≤4 images (when the model has vision)",
      "Sample budget is auto ≤36 entries (manual ceiling 48); folder picks expand within that budget",
      "High-value craft files are prioritized across projects — not only the biggest folder",
      "Lean/current/deep ladder shows how raising samples/batches scales tokens",
      "Adjust DISTILL SAMPLES/BATCHES under SETUP → ① QUALITY EXAMPLES (0 = auto)",
      "No USD — token volume only",
    ],
  };
}

/** Estimate a typical research → capsule cycle (search + brief pages + write + peel). */
export function estimateResearchCapsuleCost(opts?: {
  tokenBudgets?: Partial<TokenBudgetSettings> | null;
  contextWindow?: number;
  pages?: number;
}): ResearchCapsuleCostEstimate {
  const budgets = normalizeTokenBudgets(opts?.tokenBudgets);
  const contextWindow = opts?.contextWindow ?? 32768;
  const pages = Math.max(
    1,
    Math.min(8, opts?.pages ?? budgets.researchBriefMaxPages),
  );
  const searchIn = 800;
  const searchOut = 600;
  const pageChars = 6_000;
  const briefIn = tokensFromChars(pages * pageChars) + 400;
  const briefOut = Math.ceil(briefIn * 0.25);
  const capsuleIn = tokensFromChars(budgets.researchCapsuleEnactChars) + 500;
  const capsuleOut = 700;
  const servePeel = budgets.researchServeTokens;
  const estimatedTokens =
    searchIn + searchOut + briefIn + briefOut + capsuleIn + capsuleOut + servePeel;
  const scale = senseBudgetScale(estimatedTokens, contextWindow);
  const lines: CostLine[] = [
    {
      label: "web_search",
      tokens: searchIn + searchOut,
      detail: "query + ranked hits (~ballpark)",
    },
    {
      label: `research_brief (${pages} pages)`,
      tokens: briefIn + briefOut,
      detail: `~${pageChars.toLocaleString()} chars/page fetch + structured brief`,
    },
    {
      label: "research_capsule_write",
      tokens: capsuleIn + capsuleOut,
      detail: `cue/grasp/enact (~${budgets.researchCapsuleEnactChars.toLocaleString()} enact chars)`,
    },
    {
      label: "RESEARCH MEMORY peel / run",
      tokens: servePeel,
      detail: `served hologram peel budget ${budgets.researchServeTokens} tokens`,
    },
    {
      label: "window fit (one cycle)",
      tokens: 0,
      detail: scale.label,
    },
  ];
  return {
    estimatedTokens,
    summary:
      `~${estimatedTokens.toLocaleString()} tokens per research→capsule cycle · ` +
      `${pages} pages · serve ${budgets.researchServeTokens} · ${scale.fit}`,
    lines,
    scale,
    settings: {
      researchBriefMaxPages: pages,
      researchServeTokens: budgets.researchServeTokens,
      researchCapsuleEnactChars: budgets.researchCapsuleEnactChars,
    },
    assumptions: [
      "One cycle = search + brief + capsule write + serve peel (not continuous browsing)",
      "Gated mode adds approval steps but similar fetch tokens once approved",
      "Raise researchBriefMaxPages / researchServeTokens in SETUP → TOKEN BUDGETS",
      "No USD — token volume only",
    ],
  };
}

async function probeLocalDuration(videoPath: string): Promise<number | null> {
  const ffprobe = resolveBin("ffprobe");
  if (!ffprobe) return null;
  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        videoPath,
      ],
      { windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
    );
    const n = Number(String(stdout).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function probeYoutubeDuration(url: string): Promise<number | null> {
  const ytdlp =
    process.env.CLASP_YTDLP?.trim() ||
    ((): string | null => {
      const pathEnv = process.env.PATH || "";
      for (const dir of pathEnv.split(path.delimiter)) {
        if (!dir) continue;
        for (const name of process.platform === "win32" ? ["yt-dlp.exe", "yt-dlp"] : ["yt-dlp"]) {
          const c = path.join(dir, name);
          try {
            if (fs.existsSync(c)) return c;
          } catch {
            /* continue */
          }
        }
      }
      return null;
    })();
  if (!ytdlp) return null;
  try {
    const { stdout } = await execFileAsync(
      ytdlp,
      ["--print", "%(duration)s", "--no-playlist", "--skip-download", url],
      { windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
    );
    const n = Number(String(stdout).trim().split(/\s+/)[0]);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function videoTokenLines(durationSec: number): {
  lines: CostLine[];
  frames: number;
  visionCalls: number;
  tokens: number;
} {
  const frames = Math.min(VIDEO_MAX_FRAMES, Math.max(1, Math.floor(durationSec * VIDEO_FPS)));
  const visionCalls = Math.min(VIDEO_VISION_SAMPLES, frames);
  const visionIn = visionCalls * VISION_TOKENS_PER_512_IMAGE;
  const visionOut = visionCalls * VISION_COMPLETION_PER_IMAGE;
  const transcriptTok = Math.ceil(durationSec * TRANSCRIPT_TOKENS_PER_SEC);
  const distillIn = transcriptTok + Math.ceil(frames * 8); // frame path lines in brief
  const distillOut = Math.ceil(distillIn * DISTILL_COMPLETION_RATIO);
  const lines: CostLine[] = [
    {
      label: "video vision samples",
      tokens: visionIn + visionOut,
      detail:
        `${visionCalls} frames @ ${VISION_MAX_EDGE}px × (~${VISION_TOKENS_PER_512_IMAGE} in + ~${VISION_COMPLETION_PER_IMAGE} out)`,
    },
    {
      label: "transcript → distill brief",
      tokens: distillIn + distillOut,
      detail:
        `${durationSec.toFixed(1)}s · ~${transcriptTok} transcript tokens + brief distill ` +
        `(${frames} frames listed @ ${VIDEO_FPS}fps, cap ${VIDEO_MAX_FRAMES})`,
    },
  ];
  return {
    lines,
    frames,
    visionCalls,
    tokens: lines.reduce((s, l) => s + l.tokens, 0),
  };
}

/** Default PDF coverage pass body budget (matches resolveIngestPassChars auto). */
export const INGEST_BRIEF_BUDGET_CHARS = 72_000;
/** Folder ingest text share before PDFs (ingest.ts MAX_SOURCE_CHARS). */
export const INGEST_FOLDER_TEXT_BUDGET = 100_000;

/** Token estimate from char count without allocating a giant string. */
export function tokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

function distillTokensFromChars(chars: number): { inTok: number; outTok: number; total: number } {
  const inTok = tokensFromChars(chars);
  const outTok = Math.ceil(inTok * DISTILL_COMPLETION_RATIO);
  return { inTok, outTok, total: inTok + outTok };
}

/** Multi-pass PDF/book cost: each coverage pass feeds up to briefBudget chars. */
export function coveragePassTokenLines(
  extractedChars: number,
  opts?: { label?: string; briefBudget?: number },
): { lines: CostLine[]; passes: number; tokens: number } {
  const budget = opts?.briefBudget ?? INGEST_BRIEF_BUDGET_CHARS;
  const label = opts?.label ?? "PDF/text coverage";
  const chars = Math.max(0, extractedChars);
  const passes = Math.max(1, Math.ceil(chars / Math.max(1, budget)));
  const perPassChars = Math.min(chars, budget);
  const per = distillTokensFromChars(perPassChars);
  // Later passes may be smaller; use average remaining for a tighter total.
  const totalIn = tokensFromChars(chars);
  const totalOut = Math.ceil(totalIn * DISTILL_COMPLETION_RATIO);
  // Model also sees the brief wrapper / TOC each pass (~2k tokens overhead).
  const overhead = passes * 2_000;
  const tokens = totalIn + totalOut + overhead;
  return {
    passes,
    tokens,
    lines: [
      {
        label: `${label} · full extract`,
        tokens: totalIn + totalOut,
        detail:
          `${chars.toLocaleString()} chars ≈ ${totalIn.toLocaleString()} in + ` +
          `${totalOut.toLocaleString()} distill out (chars÷4)`,
      },
      {
        label: `${label} · coverage passes`,
        tokens: overhead,
        detail:
          `${passes} pass(es) × ≤${budget.toLocaleString()} chars/brief` +
          (passes > 1
            ? ` · first pass ~${per.total.toLocaleString()} tok; continue until COMPLETE`
            : " · single pass fits budget"),
      },
    ],
  };
}

async function probePdfExtractChars(
  absPath: string,
): Promise<{ chars: number; pages: number; method: "extract" | "size-heuristic" }> {
  try {
    const { extractPdfText } = await import("./pdf");
    const { text, pages } = await extractPdfText(absPath);
    return { chars: text.length, pages, method: "extract" };
  } catch {
    const bytes = fs.statSync(absPath).size;
    // Fallback only — binary PDF size ≠ extracted text.
    return {
      chars: Math.ceil(Math.min(bytes, 8_000_000) * 0.35),
      pages: 0,
      method: "size-heuristic",
    };
  }
}

async function walkFolder(abs: string, projectRoot: string) {
  const { inventoryFolder, inventoryHash } = await import("../memory/ingest-inventory");
  const images: string[] = [], videos: string[] = [], pdfs: string[] = [];
  const textFiles: Array<{ path: string; bytes: number }> = [];
  const gaps: string[] = [];
  const seen = new Set<string>();
  const directory = path.join(projectRoot, ".clasp", "ingest-estimates", inventoryHash(abs + ":" + Date.now()));
  await inventoryFolder(abs, directory, async entries => {
    for (const entry of entries) {
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      if (entry.state !== "queued") { gaps.push(entry.path + ": " + entry.reason); continue; }
      if (entry.kind === "image") images.push(entry.path);
      else if (entry.kind === "video") videos.push(entry.path);
      else if (entry.kind === "pdf") pdfs.push(entry.path);
      else if (entry.kind === "text") textFiles.push({ path: entry.path, bytes: entry.bytes || 0 });
      else gaps.push(entry.path + ": " + entry.kind + " extraction adapter required");
    }
  });
  return { images, videos, pdfs, textFiles, textChars: textFiles.reduce((total, file) => total + file.bytes, 0), gaps, directory };
}

function finishEstimate(partial: Omit<IngestCostEstimate, "estimatedTokens" | "summary">): IngestCostEstimate {
  const estimatedTokens = partial.lines.reduce((s, l) => s + l.tokens, 0);
  const inv = partial.inventory;
  const bits = [
    `~${estimatedTokens.toLocaleString()} tokens (est.)`,
    inv.images ? `${inv.images} image(s)` : null,
    inv.videos ? `${inv.videos} video(s)` : null,
    inv.videoDurationSec != null ? `${inv.videoDurationSec.toFixed(1)}s video` : null,
    inv.visionCalls != null ? `${inv.visionCalls} vision call(s)` : null,
    inv.textFiles ? `${inv.textFiles} text file(s)` : null,
    inv.pdfs ? `${inv.pdfs} PDF(s)` : null,
    partial.suggestedIterations
      ? `suggest ${partial.suggestedIterations} STEPS`
      : null,
  ].filter(Boolean);
  return {
    ...partial,
    estimatedTokens,
    summary: bits.join(" · "),
  };
}

/** Attach source-aware STEPS suggestion (coverage cursor preferred over char passes). */
function withIngestStepSuggestion(
  est: Omit<IngestCostEstimate, "estimatedTokens" | "summary">,
  opts: { projectRoot?: string; coveragePasses?: number },
): Omit<IngestCostEstimate, "estimatedTokens" | "summary"> {
  const cov = opts.projectRoot ? readCoverageState(opts.projectRoot) : null;
  const sug = suggestIngestIterationBudget(
    cov && cov.totalChunks > 0
      ? {
          totalChunks: cov.totalChunks,
          nextIndex: cov.nextIndex,
          done: cov.done,
        }
      : { coveragePasses: opts.coveragePasses },
  );
  if (!sug.remainingPasses && !opts.coveragePasses && !(cov && cov.totalChunks > 0)) {
    return est;
  }
  return {
    ...est,
    suggestedIterations: sug.suggested,
    suggestedIterationsReason: sug.reason,
    assumptions: [
      ...(est.assumptions || []),
      `Agent STEPS: ${sug.reason}`,
    ],
    warnings:
      sug.suggested >= 300
        ? [
            ...(est.warnings || []),
            `Long source — set RUN STEPS ≥ ${sug.suggested} (or continue after budget stop).`,
          ]
        : est.warnings || [],
  };
}

/**
 * Estimate API tokens for ingesting a source — inventory + duration probe.
 * Does not run whisper/vision. Fail visibly on missing path.
 */
export async function estimateIngestCost(opts: {
  source: string;
  projectRoot?: string;
  tokenBudgets?: Partial<TokenBudgetSettings> | null;
}): Promise<IngestCostEstimate> {
  const source = opts.source.trim();
  const passBudget = resolveIngestPassChars(opts.tokenBudgets);
  const warnings: string[] = [];
  const assumptions = [
    `Images/frames vision-resized to max ${VISION_MAX_EDGE}px before send`,
    `~${VISION_TOKENS_PER_512_IMAGE} input tokens per vision image + ~${VISION_COMPLETION_PER_IMAGE} completion`,
    `Video: ${VIDEO_FPS} fps extract, ≤${VIDEO_VISION_SAMPLES} vision samples, ≤${VIDEO_MAX_FRAMES} frames on disk`,
    `Text/PDF tokens = extracted_chars÷4 (+ ~30% distill completion); PDF chars from real extract when possible`,
    `Large PDFs: multi-pass coverage ≤${passBudget.toLocaleString()} chars/brief (SETUP → ingest pass)`,
    `No USD — provider $/token varies; this is token volume only`,
  ];

  if (!source) {
    return finishEstimate({
      source,
      kind: "unknown",
      lines: [],
      inventory: { images: 0, videos: 0, pdfs: 0, textFiles: 0, textChars: 0 },
      warnings: ["empty source"],
      assumptions,
    });
  }

  if (isYoutubeUrl(source)) {
    const durationSec = await probeYoutubeDuration(source);
    if (durationSec == null) {
      warnings.push(
        "could not probe YouTube duration (need yt-dlp) — estimate unavailable until download",
      );
      return finishEstimate({
        source,
        kind: "youtube",
        lines: [],
        inventory: { images: 0, videos: 1, pdfs: 0, textFiles: 0, textChars: 0 },
        warnings,
        assumptions,
      });
    }
    const v = videoTokenLines(durationSec);
    return finishEstimate({
      source,
      kind: "youtube",
      lines: v.lines,
      inventory: {
        images: 0,
        videos: 1,
        pdfs: 0,
        textFiles: 0,
        textChars: 0,
        videoDurationSec: durationSec,
        videoFramesCap: v.frames,
        visionCalls: v.visionCalls,
      },
      warnings,
      assumptions,
    });
  }

  if (/^https?:\/\//i.test(source) && !/\.(mp4|webm|mov|mkv)(\?|$)/i.test(source)) {
    // Generic URL — text fetch unknown size; rough placeholder from typical page.
    warnings.push("remote HTML size unknown until fetch — estimate is a soft lower bound (~8k chars)");
    const chars = 8_000;
    const { total: tok } = distillTokensFromChars(chars);
    return finishEstimate({
      source,
      kind: "url",
      lines: [
        {
          label: "url text distill",
          tokens: tok,
          detail: `assumed ~${chars} chars until fetched (chars÷4 + distill)`,
        },
      ],
      inventory: { images: 0, videos: 0, pdfs: 0, textFiles: 0, textChars: chars },
      warnings,
      assumptions,
    });
  }

  // Local path
  let abs = source;
  if (!path.isAbsolute(source) && opts.projectRoot) {
    abs = path.resolve(opts.projectRoot, source);
  } else {
    abs = path.resolve(source);
  }
  if (!fs.existsSync(abs)) {
    // Literal text ingest
    const { total: tok } = distillTokensFromChars(source.length);
    return finishEstimate({
      source: `literal text (${source.length} chars)`,
      kind: "text",
      lines: [
        {
          label: "literal text distill",
          tokens: tok,
          detail: `${source.length} chars → ${tokensFromChars(source.length)} in + distill`,
        },
      ],
      inventory: { images: 0, videos: 0, pdfs: 0, textFiles: 0, textChars: source.length },
      warnings,
      assumptions,
    });
  }

  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    const inv = await walkFolder(abs, opts.projectRoot || abs);
    const textCharsCounted = inv.textChars;
    const lines: CostLine[] = inv.textFiles.map((file) => ({
      label: path.basename(file.path) || file.path,
      tokens: tokensFromChars(file.bytes),
      detail: `${file.bytes} bytes → ${tokensFromChars(file.bytes)} in`,
    }));
    if (inv.gaps.length) warnings.push(`${inv.gaps.length} excluded/inaccessible/unsupported inventory entries are recorded at ${inv.directory}; they are not counted as processed.`);
    assumptions.push("Inventory covers all regular files without a file/PDF/depth cap. Text byte counts approximate tokens; media extraction and semantic review costs remain estimates.");
    if (inv.images.length) {
      const n = inv.images.length;
      lines.push({
        label: "images (if ingested as files)",
        tokens: n * (VISION_TOKENS_PER_512_IMAGE + VISION_COMPLETION_PER_IMAGE),
        detail:
          `${n} image(s) @ ${VISION_MAX_EDGE}px — each has a separate durable source work item`,
      });
      warnings.push(
        `${n} image(s) in folder — usable vision adapter required; acquisition failures remain explicit gaps`,
      );
    }
    let totalVideoDur = 0;
    let visionCalls = 0;
    let framesCap = 0;
    for (const vid of inv.videos.slice(0, 20)) {
      const d = await probeLocalDuration(vid);
      if (d == null) {
        warnings.push(`could not probe duration: ${path.basename(vid)}`);
        continue;
      }
      totalVideoDur += d;
      const v = videoTokenLines(d);
      lines.push({
        label: `video ${path.basename(vid)}`,
        tokens: v.tokens,
        detail: `${d.toFixed(1)}s · ${v.visionCalls} vision samples · ${v.frames} frames @ ${VIDEO_FPS}fps`,
      });
      visionCalls += v.visionCalls;
      framesCap += v.frames;
    }
    if (inv.videos.length > 20) {
      warnings.push(`${inv.videos.length - 20} videos were inventoried but not duration-probed in this quick estimate. Their cost is unknown, not zero. Ingest queues them all.`);
    }
    let pdfCharsTotal = 0;
    for (const p of inv.pdfs.slice(0, 3)) {
      const probed = await probePdfExtractChars(p);
      pdfCharsTotal += probed.chars;
      const cov = coveragePassTokenLines(probed.chars, {
        label: `PDF ${path.basename(p)}`,
        briefBudget: passBudget,
      });
      lines.push(...cov.lines);
      if (probed.method === "size-heuristic") {
        warnings.push(
          `${path.basename(p)}: PDF extract failed — used size heuristic (~${probed.chars.toLocaleString()} chars)`,
        );
      } else {
        assumptions.push(
          `${path.basename(p)}: measured ${probed.chars.toLocaleString()} extracted chars` +
            (probed.pages ? ` · ~${probed.pages} pages` : ""),
        );
      }
    }
    if (inv.pdfs.length > 3) {
      warnings.push(
        `${inv.pdfs.length - 3} PDFs were inventoried but not extracted for this quick estimate. Their cost is unknown, not zero. Ingest queues them all without a PDF cap.`,
      );
    }
    return finishEstimate(
      withIngestStepSuggestion(
        {
          source: abs,
          kind: "folder",
          lines,
          inventory: {
            images: inv.images.length,
            videos: inv.videos.length,
            pdfs: inv.pdfs.length,
            textFiles: inv.textFiles.length,
            textChars: textCharsCounted + pdfCharsTotal,
            videoDurationSec: totalVideoDur || undefined,
            videoFramesCap: framesCap || undefined,
            visionCalls: visionCalls || undefined,
          },
          warnings,
          assumptions,
        },
        {
          projectRoot: opts.projectRoot,
          coveragePasses: inv.pdfs.length
            ? Math.max(
                1,
                Math.ceil((pdfCharsTotal || 1) / Math.max(1, passBudget)),
              )
            : undefined,
        },
      ),
    );
  }

  // Single file
  const ext = path.extname(abs).toLowerCase();
  if (IMAGE_EXTS.has(ext)) {
    const tokens = VISION_TOKENS_PER_512_IMAGE + VISION_COMPLETION_PER_IMAGE;
    return finishEstimate({
      source: abs,
      kind: "image",
      lines: [
        {
          label: "image vision → layered prompt",
          tokens,
          detail: `1 image downscaled to ${VISION_MAX_EDGE}px max edge`,
        },
      ],
      inventory: {
        images: 1,
        videos: 0,
        pdfs: 0,
        textFiles: 0,
        textChars: 0,
        visionCalls: 1,
      },
      warnings,
      assumptions,
    });
  }
  if (isVideoPath(abs) || /\.(mp4|webm|mov|mkv)(\?|$)/i.test(source)) {
    const durationSec = await probeLocalDuration(abs);
    if (durationSec == null) {
      warnings.push("ffprobe missing or failed — install ffmpeg/ffprobe to estimate video tokens");
      return finishEstimate({
        source: abs,
        kind: "video",
        lines: [],
        inventory: { images: 0, videos: 1, pdfs: 0, textFiles: 0, textChars: 0 },
        warnings,
        assumptions,
      });
    }
    const v = videoTokenLines(durationSec);
    return finishEstimate({
      source: abs,
      kind: "video",
      lines: v.lines,
      inventory: {
        images: 0,
        videos: 1,
        pdfs: 0,
        textFiles: 0,
        textChars: 0,
        videoDurationSec: durationSec,
        videoFramesCap: v.frames,
        visionCalls: v.visionCalls,
      },
      warnings,
      assumptions,
    });
  }
  if (ext === PDF_EXT) {
    const probed = await probePdfExtractChars(abs);
    if (probed.method === "size-heuristic") {
      warnings.push("PDF text extract failed — estimate uses compressed-size heuristic (less accurate)");
    }
    const cov = coveragePassTokenLines(probed.chars, {
      label: "PDF",
      briefBudget: passBudget,
    });
    return finishEstimate(
      withIngestStepSuggestion(
        {
          source: abs,
          kind: "pdf",
          lines: cov.lines,
          inventory: {
            images: 0,
            videos: 0,
            pdfs: 1,
            textFiles: 0,
            textChars: probed.chars,
          },
          warnings,
          assumptions: [
            ...assumptions,
            probed.method === "extract"
              ? `Measured extract: ${probed.chars.toLocaleString()} chars` +
                (probed.pages ? ` · ~${probed.pages} pages` : "")
              : `Heuristic chars from file size (${st.size.toLocaleString()} bytes)`,
            `Est. ${cov.passes} coverage pass(es) at ≤${passBudget.toLocaleString()} chars/brief`,
          ],
        },
        { projectRoot: opts.projectRoot, coveragePasses: cov.passes },
      ),
    );
  }

  const chars = st.size;
  const { total: tok, inTok } = distillTokensFromChars(chars);
  return finishEstimate({
    source: abs,
    kind: "file",
    lines: [
      {
        label: "file text distill",
        tokens: tok,
        detail: `${chars.toLocaleString()} bytes ≈ ${inTok.toLocaleString()} tokens in + distill (chars÷4)`,
      },
    ],
    inventory: { images: 0, videos: 0, pdfs: 0, textFiles: 1, textChars: chars },
    warnings,
    assumptions,
  });
}


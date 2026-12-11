// Route a source path/URL into a media-aware ingest payload for the distillation brief.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Provider } from "../providers/types";
import { materializeRemoteFile, materializeVideoSource } from "./download";
import {
  analyzeFrameSamples,
  analyzeImageToLayeredPrompt,
  renderImagePromptBrief,
} from "./image-prompt";
import { preparePdfIngest } from "./pdf";
import { prepareEpubIngest } from "./ebook";
import { isVideoPath, isYoutubeUrl, prepareVideoIngest } from "./video";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
/** Spine-ordered publication containers. */
const EBOOK_EXTS = new Set([".epub"]);

export type MediaKind = "pdf" | "ebook" | "video" | "image" | null;

export function detectMediaKind(source: string, absPath?: string): MediaKind {
  if (isYoutubeUrl(source)) return "video";
  const p = absPath || source;
  const ext = path.extname(p).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (EBOOK_EXTS.has(ext)) return "ebook";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (isVideoPath(p)) return "video";
  if (/^https?:\/\//i.test(source) && /\.(mp4|webm|mov|mkv)(\?|$)/i.test(source)) return "video";
  return null;
}

export interface PreparedMedia {
  kind: MediaKind;
  label: string;
  content: string;
  workDir?: string;
  meta?: Record<string, unknown>;
}

function workRoot(projectRoot: string, seed: string): string {
  const hash = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 12);
  const dir = path.join(projectRoot, ".clasp", "ingest-media", hash);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A media lane needs a local path. A remote source is downloaded into this run's
 * media work dir first — the same treatment the video lane always had — so that
 * "ingest this PDF URL" works instead of falling through to the text fetch and
 * handing the model the file's compressed bytes.
 */
async function localSourceFor(
  opts: { projectRoot: string; source: string; absPath?: string },
  label: string,
): Promise<string> {
  if (opts.absPath) return opts.absPath;
  if (!/^https?:\/\//i.test(opts.source)) {
    throw new Error(`${label} ingest needs a local file path or an http(s) URL, got: ${opts.source}`);
  }
  const dir = workRoot(opts.projectRoot, opts.source);
  const materialized = await materializeRemoteFile(opts.source, dir);
  return materialized.localPath;
}

export async function prepareMediaSource(opts: {
  projectRoot: string;
  source: string;
  absPath?: string;
  goal?: string;
  provider?: Provider | null;
  /** Sequential coverage resume (PDF hybrid digest). */
  chunkFrom?: number;
  coverageMode?: "sequential" | "stratified";
  budgetChars?: number;
}): Promise<PreparedMedia | null> {
  const kind = detectMediaKind(opts.source, opts.absPath);
  if (!kind) return null;
  const goal = opts.goal?.trim() || undefined;

  if (kind === "pdf") {
    const abs = await localSourceFor(opts, "PDF");
    const pdf = await preparePdfIngest(abs, {
      projectRoot: opts.projectRoot,
      chunkFrom: opts.chunkFrom ?? 0,
      coverageMode: opts.coverageMode,
      budgetChars: opts.budgetChars,
    });
    return {
      kind: "pdf",
      label: abs,
      content: pdf.briefBody,
      meta: {
        pages: pdf.pages,
        chars: pdf.chars,
        chunks: pdf.chunkCount,
        corpusHash: pdf.corpusHash,
        corpusPath: pdf.corpusPath,
        nextIndex: pdf.coverage.nextIndex,
        done: pdf.coverage.done,
        mode: pdf.coverage.mode,
        coverage: {
          pass: pdf.coverage.pass,
          totalPasses: pdf.coverage.totalPasses,
          nextIndex: pdf.coverage.nextIndex,
          done: pdf.coverage.done,
          selected: pdf.coverage.selected.length,
          mode: pdf.coverage.mode,
        },
      },
    };
  }

  if (kind === "ebook") {
    const abs = await localSourceFor(opts, "EPUB");
    const book = prepareEpubIngest(abs, {
      projectRoot: opts.projectRoot,
      chunkFrom: opts.chunkFrom ?? 0,
      coverageMode: opts.coverageMode,
      budgetChars: opts.budgetChars,
    });
    const notes = [
      book.skippedNonLinear ? `${book.skippedNonLinear} non-linear spine document(s) skipped` : "",
      book.emptyDocuments.length ? `${book.emptyDocuments.length} empty/missing spine document(s): ${book.emptyDocuments.slice(0, 3).join(", ")}` : "",
    ].filter(Boolean);
    return {
      kind: "ebook",
      label: abs,
      content: notes.length ? `${book.briefBody}\n\n_EPUB notes: ${notes.join("; ")}._` : book.briefBody,
      meta: {
        title: book.title,
        authors: book.creators,
        chapters: book.chapters ?? book.pages,
        chars: book.chars,
        chunks: book.chunkCount,
        corpusHash: book.corpusHash,
        corpusPath: book.corpusPath,
        nextIndex: book.coverage.nextIndex,
        done: book.coverage.done,
        mode: book.coverage.mode,
        coverage: {
          pass: book.coverage.pass,
          totalPasses: book.coverage.totalPasses,
          nextIndex: book.coverage.nextIndex,
          done: book.coverage.done,
          selected: book.coverage.selected.length,
          mode: book.coverage.mode,
        },
      },
    };
  }

  if (kind === "image") {
    const abs = await localSourceFor(opts, "image");
    if (!opts.provider) {
      return {
        kind: "image",
        label: abs,
        content: [
          `IMAGE: ${abs}`,
          "",
          "Vision provider not available in this tool context.",
          "Open/attach the image in a RUN with a vision model, then memory_write layered prompts:",
          "B0 cue (short) · B1 grasp · B2 full image-generation prompt · evidence=path only.",
        ].join("\n"),
        meta: { vision: false },
      };
    }
    const layered = await analyzeImageToLayeredPrompt(opts.provider, abs, goal);
    try {
      const { saveLayeredPrompt } = await import("./layered-cache");
      saveLayeredPrompt(opts.projectRoot, abs, layered);
    } catch {
      /* cache write is best-effort; brief still returns real layers */
    }
    return {
      kind: "image",
      label: abs,
      content: renderImagePromptBrief(abs, layered),
      meta: { vision: true, layered },
    };
  }

  if (kind === "video") {
    const dir = workRoot(opts.projectRoot, opts.source);
    let localPath = opts.absPath;
    let note = "local file";
    if (!localPath || isYoutubeUrl(opts.source) || /^https?:\/\//i.test(opts.source)) {
      const mat = await materializeVideoSource(opts.source, path.join(dir, "download"));
      localPath = mat.localPath;
      note = mat.note;
    }
    const video = await prepareVideoIngest(localPath, dir);
    let visionBlock = "";
    if (opts.provider?.capabilities().vision) {
      const samples = await analyzeFrameSamples(
        opts.provider,
        video.frames.map((f) => f.path),
        8,
        goal,
      );
      if (samples.length) {
        visionBlock = [
          "",
          "## SAMPLED FRAME IMAGE-PROMPTS (layered B0/B1/B2)",
          "Evenly spaced frames analyzed for visual craft. Detail increases B0→B2.",
          ...samples.map((s, i) =>
            [
              `### Sample ${i + 1}: ${s.path}`,
              `B0: ${s.layered.B0_cue}`,
              `B1: ${s.layered.B1_grasp}`,
              `B2: ${s.layered.B2_enact_prompt}`,
              s.layered.E_exact ? `E: ${s.layered.E_exact}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          ),
        ].join("\n");
      }
    } else {
      visionBlock =
        "\n\n## Frame vision\n(no vision provider — use transcript + frame paths; " +
        "re-run with vision enabled to auto-distill layered image prompts from samples.)";
    }
    return {
      kind: "video",
      label: opts.source,
      content: `${video.briefBody}${visionBlock}\n\n_source note: ${note}_`,
      workDir: video.workDir,
      meta: {
        durationSec: video.durationSec,
        frames: video.frames.length,
        transcriptSegs: video.transcript.length,
      },
    };
  }

  return null;
}

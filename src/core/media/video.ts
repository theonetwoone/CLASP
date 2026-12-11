// Video ingest: 2 fps frames resized to 512px + timestamped whisper transcript.

import * as fs from "fs";
import * as path from "path";
import { execFileAsync, requireBin } from "./bins";

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface VideoFrame {
  index: number;
  timeSec: number;
  path: string;
}

export interface VideoIngestResult {
  workDir: string;
  durationSec: number;
  frames: VideoFrame[];
  transcript: TranscriptSegment[];
  transcriptPath: string;
  audioPath: string;
  briefBody: string;
}

const FPS = 2;
const MAX_EDGE = 512;
/** Hard cap so a 2h dump cannot explode disk (≈10 min @ 2fps). */
const MAX_FRAMES = 1200;

function formatTs(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${String(m).padStart(2, "0")}:${r.toFixed(2).padStart(5, "0")}`;
}

async function probeDuration(ffprobe: string, videoPath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      videoPath,
    ],
    { windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
  );
  const n = Number(String(stdout).trim());
  if (!Number.isFinite(n) || n <= 0) throw new Error("could not probe video duration");
  return n;
}

async function extractAudio(ffmpeg: string, videoPath: string, wavPath: string): Promise<void> {
  await execFileAsync(
    ffmpeg,
    ["-y", "-i", videoPath, "-vn", "-acodec", "pcm_s16le", "-ar", "16000", "-ac", "1", wavPath],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
}

async function extractFrames(
  ffmpeg: string,
  videoPath: string,
  framesDir: string,
): Promise<VideoFrame[]> {
  fs.mkdirSync(framesDir, { recursive: true });
  const pattern = path.join(framesDir, "frame_%05d.jpg");
  // fps=2, scale so longest side is 512, keep aspect
  const vf = `fps=${FPS},scale=${MAX_EDGE}:${MAX_EDGE}:force_original_aspect_ratio=decrease`;
  await execFileAsync(
    ffmpeg,
    ["-y", "-i", videoPath, "-vf", vf, "-q:v", "3", pattern],
    { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  const names = fs
    .readdirSync(framesDir)
    .filter((n) => /^frame_\d+\.jpg$/i.test(n))
    .sort();
  if (!names.length) throw new Error("ffmpeg produced no frames");
  const limited = names.slice(0, MAX_FRAMES);
  if (names.length > MAX_FRAMES) {
    // Keep first MAX_FRAMES; remove extras to save disk.
    for (const extra of names.slice(MAX_FRAMES)) {
      try {
        fs.unlinkSync(path.join(framesDir, extra));
      } catch {
        /* ignore */
      }
    }
  }
  return limited.map((name, i) => ({
    index: i,
    timeSec: i / FPS,
    path: path.join(framesDir, name),
  }));
}

async function transcribeWhisper(
  whisper: string,
  wavPath: string,
  outDir: string,
): Promise<TranscriptSegment[]> {
  const model = (process.env.CLASP_WHISPER_MODEL || "base").trim() || "base";
  if (process.env.CLASP_SKIP_WHISPER === "1") {
    return [];
  }
  await execFileAsync(
    whisper,
    [
      wavPath,
      "--model",
      model,
      "--output_dir",
      outDir,
      "--output_format",
      "json",
      "--verbose",
      "False",
    ],
    { windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
  );
  const base = path.basename(wavPath, path.extname(wavPath));
  const jsonPath = path.join(outDir, `${base}.json`);
  if (!fs.existsSync(jsonPath)) {
    // whisper sometimes uses full stem differently
    const alt = fs.readdirSync(outDir).find((n) => n.endsWith(".json"));
    if (!alt) throw new Error(`whisper produced no JSON transcript in ${outDir}`);
    return parseWhisperJson(path.join(outDir, alt));
  }
  return parseWhisperJson(jsonPath);
}

function parseWhisperJson(jsonPath: string): TranscriptSegment[] {
  const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
    segments?: Array<{ start?: number; end?: number; text?: string }>;
    text?: string;
  };
  if (Array.isArray(raw.segments) && raw.segments.length) {
    return raw.segments.map((s) => ({
      start: Number(s.start ?? 0),
      end: Number(s.end ?? 0),
      text: String(s.text ?? "").trim(),
    })).filter((s) => s.text);
  }
  const text = String(raw.text ?? "").trim();
  return text ? [{ start: 0, end: 0, text }] : [];
}

function renderVideoBrief(
  videoPath: string,
  durationSec: number,
  frames: VideoFrame[],
  transcript: TranscriptSegment[],
  workDir: string,
): string {
  const lines: string[] = [
    `VIDEO: ${videoPath}`,
    `duration: ${durationSec.toFixed(2)}s · extract: ${FPS} fps · resize: max ${MAX_EDGE}px · frames: ${frames.length}`,
    `workDir: ${workDir}`,
    "",
    "## How to distill",
    "Use the timestamped transcript as the spine (dialogue/narration).",
    "Use frames as visual evidence at matching times — craft, UI, diagrams, gestures.",
    "Build capsules that fuse audio+visual context; Anchor = video path + time ranges.",
    "Do NOT invent speech not in the transcript. Frame paths are on disk for verify.",
    "",
    "## TRANSCRIPT (timestamped)",
  ];
  if (!transcript.length) {
    lines.push("(no speech detected or whisper skipped)");
  } else {
    for (const seg of transcript) {
      lines.push(`[${formatTs(seg.start)} → ${formatTs(seg.end)}] ${seg.text}`);
    }
  }
  lines.push("", "## FRAMES (2 fps, 512px max edge)");
  for (const f of frames) {
    lines.push(`[${formatTs(f.timeSec)}] frame ${f.index + 1}/${frames.length} → ${f.path}`);
  }
  return lines.join("\n");
}

/**
 * Prepare a local video file for ingest. Writes under workDir.
 */
export async function prepareVideoIngest(
  videoPath: string,
  workDir: string,
): Promise<VideoIngestResult> {
  const ffmpeg = requireBin("ffmpeg");
  const ffprobe = requireBin("ffprobe");
  const skipWhisper = process.env.CLASP_SKIP_WHISPER === "1";
  const whisper = skipWhisper ? null : requireBin("whisper");
  fs.mkdirSync(workDir, { recursive: true });
  const durationSec = await probeDuration(ffprobe, videoPath);
  const audioPath = path.join(workDir, "audio.wav");
  const framesDir = path.join(workDir, "frames");
  await extractAudio(ffmpeg, videoPath, audioPath);
  const frames = await extractFrames(ffmpeg, videoPath, framesDir);
  const transcript =
    whisper && !skipWhisper
      ? await transcribeWhisper(whisper, audioPath, workDir)
      : [];
  const transcriptPath = path.join(workDir, "transcript.json");
  fs.writeFileSync(transcriptPath, JSON.stringify({ segments: transcript }, null, 2));
  const briefBody = renderVideoBrief(videoPath, durationSec, frames, transcript, workDir);
  return {
    workDir,
    durationSec,
    frames,
    transcript,
    transcriptPath,
    audioPath,
    briefBody,
  };
}

export const VIDEO_EXTS = new Set([
  ".mp4",
  ".mov",
  ".mkv",
  ".webm",
  ".avi",
  ".m4v",
  ".wmv",
]);

export function isVideoPath(p: string): boolean {
  return VIDEO_EXTS.has(path.extname(p).toLowerCase());
}

export function isYoutubeUrl(url: string): boolean {
  return /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\//i.test(url.trim());
}

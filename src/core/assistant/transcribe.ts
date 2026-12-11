// Assistant mic fallback — Whisper CLI when Web Speech is unavailable.

import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { resolveBin } from "../media/bins";

const execFileAsync = promisify(execFile);

function mimeToExt(mime?: string): string {
  const m = String(mime || "").toLowerCase();
  if (m.includes("wav")) return ".wav";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("ogg")) return ".ogg";
  if (m.includes("mp4") || m.includes("m4a")) return ".m4a";
  return ".webm";
}

function readWhisperText(jsonPath: string): string {
  const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
    text?: string;
    segments?: Array<{ text?: string }>;
  };
  const direct = String(raw.text || "").trim();
  if (direct) return direct;
  if (Array.isArray(raw.segments) && raw.segments.length) {
    return raw.segments
      .map((s) => String(s.text || "").trim())
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  return "";
}

/**
 * Transcribe mic audio via local Whisper (reuse media toolchain bins).
 * Fail visibly when whisper/ffmpeg missing — never invent a transcript.
 */
export async function transcribeAssistantAudio(opts: {
  bytes: Buffer;
  mimeType?: string;
}): Promise<{ ok: boolean; text?: string; error?: string }> {
  const whisper = resolveBin("whisper");
  if (!whisper) {
    return {
      ok: false,
      error:
        "Web Speech unavailable and managed Whisper is not installed — install Media helpers in Tools / Models or use TXT",
    };
  }
  const bytes = opts.bytes;
  if (!bytes?.length) {
    return { ok: false, error: "empty audio" };
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-asst-asr-"));
  try {
    const ext = mimeToExt(opts.mimeType);
    const rawPath = path.join(dir, `clip${ext}`);
    fs.writeFileSync(rawPath, bytes);

    let wavPath = rawPath;
    if (ext !== ".wav") {
      const ffmpeg = resolveBin("ffmpeg");
      if (!ffmpeg) {
        return {
          ok: false,
          error: "ffmpeg needed to convert mic audio for whisper — install media toolchain or use TXT",
        };
      }
      wavPath = path.join(dir, "clip.wav");
      await execFileAsync(
        ffmpeg,
        ["-y", "-i", rawPath, "-ar", "16000", "-ac", "1", wavPath],
        { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
    }

    if (process.env.CLASP_SKIP_WHISPER === "1") {
      return { ok: false, error: "CLASP_SKIP_WHISPER=1 — transcription skipped" };
    }

    const model = (process.env.CLASP_WHISPER_MODEL || "base").trim() || "base";
    await execFileAsync(
      whisper,
      [
        wavPath,
        "--model",
        model,
        "--output_dir",
        dir,
        "--output_format",
        "json",
        "--verbose",
        "False",
      ],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
    );

    const base = path.basename(wavPath, path.extname(wavPath));
    let jsonPath = path.join(dir, `${base}.json`);
    if (!fs.existsSync(jsonPath)) {
      const alt = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
      if (!alt) {
        return { ok: false, error: "whisper produced no JSON transcript" };
      }
      jsonPath = path.join(dir, alt);
    }
    const text = readWhisperText(jsonPath);
    if (!text) {
      return { ok: false, error: "no speech detected" };
    }
    return { ok: true, text };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

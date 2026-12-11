// Locate ffmpeg / ffprobe / whisper for media ingest. Fail visibly when missing.
// Also reads ~/.clasp/media-bins.json + ~/.clasp/bin from Settings installs.

import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { claspHome } from "../paths";

export const execFileAsync = promisify(execFile);

export function claspBinDir(): string {
  return path.join(claspHome(), "integrations", "media-helpers", "managed-v1", "bin");
}

interface BinOverrides {
  ffmpeg?: string;
  ffprobe?: string;
  whisper?: string;
  ytdlp?: string;
}

function overridesPath(): string {
  return path.join(claspHome(), "media-bins.json");
}

export function loadBinOverrides(): BinOverrides {
  try {
    return JSON.parse(fs.readFileSync(overridesPath(), "utf8")) as BinOverrides;
  } catch {
    return {};
  }
}

export function saveBinOverrides(patch: BinOverrides): BinOverrides {
  const next = { ...loadBinOverrides(), ...patch };
  fs.mkdirSync(claspHome(), { recursive: true });
  fs.writeFileSync(overridesPath(), JSON.stringify(next, null, 2));
  return next;
}

const WIN_FALLBACKS: Record<string, string[]> = {
  ffmpeg: ["C:\\ffmpeg\\bin\\ffmpeg.exe"],
  ffprobe: ["C:\\ffmpeg\\bin\\ffprobe.exe"],
  whisper: [
    path.join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "Python",
      "Python312",
      "Scripts",
      "whisper.exe",
    ),
  ],
};

function whichSync(name: string): string | null {
  const pathEnv = process.env.PATH || "";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    if (process.platform === "win32") {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {
          /* continue */
        }
      }
    } else {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* continue */
      }
    }
  }
  return null;
}

function localBin(name: string): string {
  return path.join(
    claspBinDir(),
    process.platform === "win32" ? `${name}.exe` : name,
  );
}

function resolveFromClaspStore(name: "ffmpeg" | "ffprobe" | "whisper"): string | null {
  const ov = loadBinOverrides();
  const fromOv = ov[name];
  if (fromOv && fs.existsSync(fromOv)) return fromOv;
  const local = localBin(name);
  if (fs.existsSync(local)) return local;
  return null;
}

export function resolveBin(name: "ffmpeg" | "ffprobe" | "whisper"): string | null {
  const envKey =
    name === "ffmpeg"
      ? "CLASP_FFMPEG"
      : name === "ffprobe"
        ? "CLASP_FFPROBE"
        : "CLASP_WHISPER";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const fromStore = resolveFromClaspStore(name);
  if (fromStore) return fromStore;
  const onPath = whichSync(name);
  if (onPath) return onPath;
  for (const fb of WIN_FALLBACKS[name] || []) {
    if (fb && fs.existsSync(fb)) return fb;
  }
  return null;
}

export function requireBin(name: "ffmpeg" | "ffprobe" | "whisper"): string {
  const bin = resolveBin(name);
  if (!bin) {
    throw new Error(
      `${name} not found — install it in SETUP → MEDIA TOOLCHAIN (or put it on PATH / set ` +
        (name === "ffmpeg"
          ? "CLASP_FFMPEG"
          : name === "ffprobe"
            ? "CLASP_FFPROBE"
            : "CLASP_WHISPER") +
        `). Video ingest needs ffmpeg + whisper.`,
    );
  }
  return bin;
}

export { whichSync, localBin };

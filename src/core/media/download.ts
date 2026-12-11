// Download remote video (direct URL) or YouTube via yt-dlp when available.

import { execFile } from "child_process";
import * as fs from "fs";
import * as https from "https";
import * as http from "http";
import * as path from "path";
import { promisify } from "util";
import { isYoutubeUrl } from "./video";

const execFileAsync = promisify(execFile);

function whichYtDlp(): string | null {
  const env = process.env.CLASP_YTDLP?.trim();
  if (env && fs.existsSync(env)) return env;
  return tryWhich("yt-dlp");
}

function tryWhich(name: string): string | null {
  const pathEnv = process.env.PATH || "";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of process.platform === "win32" ? exts : [""]) {
      const c = path.join(dir, name + ext);
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
      } catch {
        /* continue */
      }
    }
  }
  return null;
}

function downloadHttp(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    const file = fs.createWriteStream(dest);
    const req = mod.get(url, { headers: { "User-Agent": "CLASP-ingest/0.1" } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        try {
          fs.unlinkSync(dest);
        } catch {
          /* ignore */
        }
        downloadHttp(res.headers.location, dest).then(resolve, reject);
        return;
      }
      if (!res.statusCode || res.statusCode >= 400) {
        reject(new Error(`download failed HTTP ${res.statusCode}`));
        res.resume();
        return;
      }
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve()));
    });
    req.on("error", reject);
  });
}

/**
 * Download a remote document to workDir so the media lanes can open it.
 *
 * PDF/EPUB/image sources reach the media pipeline by path; a URL has to be
 * materialised first, exactly like the video lane already does. The extension is
 * taken from the URL path so the readers recognise the format.
 */
export async function materializeRemoteFile(
  source: string,
  workDir: string,
): Promise<{ localPath: string; note: string }> {
  if (!/^https?:\/\//i.test(source)) throw new Error(`not a remote URL: ${source}`);
  fs.mkdirSync(workDir, { recursive: true });
  let ext = ".bin";
  try {
    const pathname = new URL(source).pathname;
    const candidate = path.extname(pathname).toLowerCase();
    if (/^\.[a-z0-9]{1,5}$/.test(candidate)) ext = candidate;
  } catch {
    /* keep .bin when the URL cannot be parsed */
  }
  const dest = path.join(workDir, `source${ext}`);
  await downloadHttp(source, dest);
  const size = fs.statSync(dest).size;
  if (!size) throw new Error(`download produced an empty file: ${source}`);
  return { localPath: dest, note: `direct URL download (${path.basename(dest)})` };
}

/**
 * Resolve a video URL to a local file path under workDir.
 * YouTube requires yt-dlp on PATH (or CLASP_YTDLP).
 */
export async function materializeVideoSource(
  source: string,
  workDir: string,
): Promise<{ localPath: string; note: string }> {
  fs.mkdirSync(workDir, { recursive: true });
  if (isYoutubeUrl(source)) {
    const ytdlp = whichYtDlp();
    if (!ytdlp) {
      throw new Error(
        "YouTube URL ingest needs yt-dlp — install in SETUP → MEDIA TOOLCHAIN " +
          "(or put yt-dlp on PATH / set CLASP_YTDLP). " +
          "Install yt-dlp, then retry — or download the file and ingest the local path.",
      );
    }
    const outTpl = path.join(workDir, "source.%(ext)s");
    await execFileAsync(
      ytdlp,
      ["-f", "bv*[height<=720]+ba/b[height<=720]/b", "-o", outTpl, "--no-playlist", source],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
    const found = fs.readdirSync(workDir).find((n) => /^source\./i.test(n));
    if (!found) throw new Error("yt-dlp finished but no source file found");
    return { localPath: path.join(workDir, found), note: `youtube via yt-dlp` };
  }
  if (/^https?:\/\//i.test(source)) {
    const dest = path.join(workDir, "source-download.bin");
    await downloadHttp(source, dest);
    // Guess extension from content is hard; leave as bin — ffmpeg still opens many containers.
    return { localPath: dest, note: "direct URL download" };
  }
  throw new Error(`not a remote video URL: ${source}`);
}

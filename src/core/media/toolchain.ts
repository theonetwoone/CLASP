// Media helper status/install facade. All framework-owned binaries and Python
// environments are delegated to IntegrationManager; never winget/brew/global pip.

import * as fs from "fs";
import * as path from "path";
import { integrationManager } from "../integrations/manager";
import { claspBinDir, loadBinOverrides, localBin, resolveBin, whichSync } from "./bins";

export type MediaToolId = "ffmpeg" | "whisper" | "ytdlp";

export interface MediaToolStatus {
  id: MediaToolId;
  label: string;
  found: boolean;
  path: string | null;
  detail: string;
  installable: boolean;
  needs: string[];
}

export interface MediaToolchainStatus {
  claspBin: string;
  tools: MediaToolStatus[];
  visionNote: string;
  restartRecommended: boolean;
}

export interface MediaInstallResult {
  ok: boolean;
  tool: MediaToolId;
  summary: string;
  detail?: string;
  restartRequired: boolean;
  error?: string;
}

export function resolveYtdlp(): string | null {
  const configured = process.env.CLASP_YTDLP?.trim() || loadBinOverrides().ytdlp;
  if (configured && fs.existsSync(configured)) return configured;
  const managed = localBin("yt-dlp");
  if (fs.existsSync(managed)) return managed;
  // PATH is allowed for user-owned project tooling, but CLASP never installs there.
  return whichSync("yt-dlp") || whichSync("yt-dlp.exe");
}

export function getMediaToolchainStatus(): MediaToolchainStatus {
  const ffmpeg = resolveBin("ffmpeg");
  const ffprobe = resolveBin("ffprobe");
  const whisper = resolveBin("whisper");
  const ytdlp = resolveYtdlp();
  const managed = integrationManager.status("media-helpers");
  const row = (id: MediaToolId, label: string, foundPath: string | null, needs: string[]): MediaToolStatus => ({
    id, label, found: !!foundPath, path: foundPath,
    detail: foundPath || managed.repair || `not found in ${path.join(managed.installDir, "bin")}`,
    installable: !managed.installed && !managed.repair,
    needs,
  });
  return {
    claspBin: claspBinDir(),
    tools: [
      row("ffmpeg", "ffmpeg + ffprobe", ffmpeg && ffprobe ? ffmpeg : null, ["video ingest", "image resize for vision"]),
      row("whisper", "Whisper (local ASR)", whisper, ["video / YouTube transcript"]),
      row("ytdlp", "yt-dlp", ytdlp, ["YouTube URL ingest"]),
    ],
    visionNote: "Managed components live under CLASP_HOME/integrations; user workspaces receive references and outputs only.",
    restartRecommended: false,
  };
}

export async function installMediaTool(tool: MediaToolId): Promise<MediaInstallResult> {
  try {
    const status = await integrationManager.install("media-helpers");
    return { ok: status.installed, tool, summary: `media helpers ${status.version} installed in the CLASP-managed store`, detail: status.installDir, restartRequired: false };
  } catch (error) {
    return { ok: false, tool, summary: "managed media component unavailable", restartRequired: false, error: error instanceof Error ? error.message : String(error) };
  }
}

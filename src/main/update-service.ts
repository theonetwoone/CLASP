import { app } from "electron";
import * as https from "https";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { loadConfig, saveGlobalConfig } from "../core/config";

/**
 * GitHub Releases updater.
 *
 * The app is distributed as a per-user NSIS installer. We intentionally avoid
 * electron-updater/electron's Squirrel updater: the NSIS installer already owns
 * shell integration, CLI/PATH, optional components, and update-vs-fresh
 * detection. This service only discovers a newer release, downloads the
 * published installer, and hands control to that installer.
 */
const REPO = "theonetwoone/CLASP";
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const CACHE_MS = 5 * 60_000;

export interface UpdateAsset {
  name: string;
  url: string;
  size: number;
}

export interface UpdateInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  available: boolean;
  releaseUrl: string;
  notes: string;
  publishedAt: string;
  assetName: string;
  assetUrl: string;
  assetSize: number;
  checkedAt: string;
  error?: string;
}

let cached: { at: number; info: UpdateInfo } | null = null;

function compareVersions(left: string, right: string): number {
  const a = String(left || "").replace(/^v/i, "").split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const b = String(right || "").replace(/^v/i, "").split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

function requestText(url: string, redirects = 0): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        "User-Agent": "CLASP-update-check",
        Accept: "application/vnd.github+json",
      },
      timeout: 15_000,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) {
          reject(new Error("too many redirects"));
          return;
        }
        requestText(res.headers.location, redirects + 1).then(resolve, reject);
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        // GitHub release notes are small; refuse a runaway response.
        if (chunks.reduce((n, part) => n + part.length, 0) > 2_000_000) req.destroy(new Error("response too large"));
      });
      res.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("update check timed out")));
    req.on("error", reject);
  });
}

function chooseAsset(assets: unknown): UpdateAsset | null {
  if (!Array.isArray(assets)) return null;
  const candidates = assets
    .map((item) => item as { name?: string; browser_download_url?: string; size?: number })
    .filter((item) => /\.exe$/i.test(String(item.name || "")))
    .filter((item) => /CLASP[ ._-]*Setup/i.test(String(item.name || "")));
  const chosen = candidates[0];
  if (!chosen || !chosen.browser_download_url) return null;
  return {
    name: String(chosen.name || "CLASP-Setup.exe"),
    url: String(chosen.browser_download_url),
    size: Number(chosen.size) || 0,
  };
}

export function getUpdateSettings(): { autoCheck: boolean } {
  const cfg = loadConfig() as { autoUpdateCheck?: boolean };
  return { autoCheck: cfg.autoUpdateCheck !== false };
}

export function saveUpdateSettings(input: unknown): { autoCheck: boolean } {
  const raw = (input || {}) as { autoCheck?: unknown };
  saveGlobalConfig({ autoUpdateCheck: raw.autoCheck !== false });
  return getUpdateSettings();
}

export async function checkForUpdates(force = false): Promise<UpdateInfo> {
  const currentVersion = app.getVersion();
  const now = Date.now();
  if (!force && cached && now - cached.at < CACHE_MS) return cached.info;
  const base: UpdateInfo = {
    ok: true,
    currentVersion,
    latestVersion: currentVersion,
    available: false,
    releaseUrl: `https://github.com/${REPO}/releases`,
    notes: "",
    publishedAt: "",
    assetName: "",
    assetUrl: "",
    assetSize: 0,
    checkedAt: new Date(now).toISOString(),
  };
  try {
    const response = await requestText(API_LATEST);
    if (response.status !== 200) {
      const result = { ...base, ok: false, error: response.status === 403 ? "GitHub rate limit reached; try again later" : `GitHub returned HTTP ${response.status}` };
      cached = { at: now, info: result };
      return result;
    }
    const release = JSON.parse(response.body) as {
      tag_name?: string;
      html_url?: string;
      body?: string;
      published_at?: string;
      assets?: unknown;
    };
    const latestVersion = String(release.tag_name || "").replace(/^v/i, "").trim() || currentVersion;
    const asset = chooseAsset(release.assets);
    const result: UpdateInfo = {
      ...base,
      ok: true,
      latestVersion,
      available: compareVersions(latestVersion, currentVersion) > 0,
      releaseUrl: String(release.html_url || base.releaseUrl),
      notes: String(release.body || "").slice(0, 12_000),
      publishedAt: String(release.published_at || ""),
      assetName: asset?.name || "",
      assetUrl: asset?.url || "",
      assetSize: asset?.size || 0,
      checkedAt: new Date().toISOString(),
    };
    cached = { at: now, info: result };
    return result;
  } catch (error) {
    const result = { ...base, ok: false, error: error instanceof Error ? error.message : String(error) };
    cached = { at: now, info: result };
    return result;
  }
}

function downloadFile(url: string, destination: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destination);
    const req = https.get(url, { headers: { "User-Agent": "CLASP-updater" }, timeout: 60_000 }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        file.close();
        fs.rmSync(destination, { force: true });
        res.resume();
        downloadFile(res.headers.location, destination).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        file.close();
        fs.rmSync(destination, { force: true });
        res.resume();
        reject(new Error(`installer download failed with HTTP ${status}`));
        return;
      }
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve()));
      file.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("installer download timed out")));
    req.on("error", reject);
  });
}

export async function downloadAndInstallUpdate(): Promise<{ ok: boolean; message: string }> {
  const info = await checkForUpdates(true);
  if (!info.ok) return { ok: false, message: info.error || "could not check for updates" };
  if (!info.available) return { ok: false, message: `CLASP ${info.currentVersion} is already up to date` };
  if (!info.assetUrl || !/^https:\/\//i.test(info.assetUrl)) {
    return { ok: false, message: "the release does not publish a downloadable CLASP Setup .exe" };
  }
  const dir = path.join(os.tmpdir(), "CLASP-update");
  fs.mkdirSync(dir, { recursive: true });
  const safeName = info.assetName.replace(/[^a-z0-9._ -]/gi, "_");
  const installer = path.join(dir, safeName || `CLASP-Setup-${info.latestVersion}.exe`);
  await downloadFile(info.assetUrl, installer);
  const stat = fs.statSync(installer);
  if (!stat.size || (info.assetSize > 0 && stat.size !== info.assetSize)) {
    fs.rmSync(installer, { force: true });
    return { ok: false, message: "downloaded installer failed its published size check" };
  }
  // Start a tiny detached waiter instead of the installer directly: CLASP may
  // still be closing its windows/child engines, and Windows cannot replace a
  // running CLASP.exe. The waiter gives the app time to exit, then starts the
  // NSIS installer, which detects the registered install location and updates
  // it in place while preserving user data outside the install directory.
  const comspec = process.env.ComSpec || "cmd.exe";
  const runner = `timeout /t 8 /nobreak >nul & "${installer}"`;
  const child = spawn(comspec, ["/d", "/c", runner], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  setTimeout(() => app.quit(), 1_200);
  return {
    ok: true,
    message: `Downloaded CLASP ${info.latestVersion}; the installer will update the existing installation.`,
  };
}

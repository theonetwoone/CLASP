import { app } from "electron";
import * as https from "https";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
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
  digest: string;
  name: string;
  url: string;
  size: number;
}

export interface UpdateInfo {
  sha256?: string;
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

function trusted(url: string, api = false) {
  const u = new URL(url);
  const ok = api ? u.hostname === "api.github.com" :
    ["github.com","release-assets.githubusercontent.com","objects.githubusercontent.com","github-releases.githubusercontent.com"].includes(u.hostname);
  if (!ok || u.protocol !== "https:" || u.port || u.username || u.password) throw Error("Unexpected update origin");
  return u.href;
}

function requestText(url: string, redirects = 0): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(trusted(url,true), {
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

function chooseAsset(assets: unknown, version: string): UpdateAsset | null {
  if (!Array.isArray(assets)) return null;
  const candidates = assets
    .map((item) => item as { name?: string; browser_download_url?: string; size?: number; digest?: string })
    .filter(item => item && item.name === `CLASP.Setup.${version}.exe`
      && item.browser_download_url === `https://github.com/${REPO}/releases/download/v${version}/${item.name}`
      && Number.isSafeInteger(item.size) && Number(item.size)>0 && Number(item.size)<=1_073_741_824
      && /^sha256:[0-9a-f]{64}$/.test(String(item.digest)));
  const chosen = candidates[0];
  if (!chosen || !chosen.browser_download_url) return null;
  return {
    digest: String(chosen.digest).slice(7),
    name: String(chosen.name || "CLASP-Setup.exe"),
    url: String(chosen.browser_download_url),
    size: Number(chosen.size) || 0,
  };
}

export function getUpdateSettings(): { autoCheck: boolean; currentVersion: string } {
  const cfg = loadConfig() as { autoUpdateCheck?: boolean };
  return { autoCheck: cfg.autoUpdateCheck !== false, currentVersion: app.getVersion() };
}

export function saveUpdateSettings(input: unknown): ReturnType<typeof getUpdateSettings> {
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
      draft?: boolean;
      prerelease?: boolean;
      body?: string;
      published_at?: string;
      assets?: unknown;
    };
    const latestVersion = String(release.tag_name || "").replace(/^v/i, "").trim();
    if (release.draft || release.prerelease || !/^\d+\.\d+\.\d+$/.test(latestVersion)) throw Error("Expected a stable CLASP release");
    const asset = chooseAsset(release.assets,latestVersion);
    if (!asset && compareVersions(latestVersion,currentVersion)>0) throw Error("Release installer or SHA-256 is missing. Check again later.");
    const result: UpdateInfo = {
      ...base,
      ok: true,
      latestVersion,
      available: compareVersions(latestVersion, currentVersion) > 0,
      releaseUrl: `https://github.com/${REPO}/releases/tag/v${latestVersion}`,
      notes: String(release.body || "").slice(0, 12_000),
      publishedAt: String(release.published_at || ""),
      assetName: asset?.name || "",
      assetUrl: asset?.url || "",
      assetSize: asset?.size || 0,
      sha256: asset?.digest,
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

async function downloadFile(url:string, destination:string, info:UpdateInfo, task:Download, redirects=0):Promise<void> {
  const signal = task.controller.signal;
  signal.throwIfAborted();
  const response=await new Promise<import("node:http").IncomingMessage>((resolve,reject)=>{
    const req=https.get(trusted(url),{headers:{"User-Agent":"CLASP-updater"},timeout:60000,signal},resolve);
    req.on("timeout",()=>req.destroy(new Error("installer download timed out")));
    req.on("error",reject);
  });
  const status=response.statusCode||0;
  if (status>=300 && status<400 && response.headers.location) {
    response.resume();
    if (redirects>=5) throw Error("Too many installer redirects");
    return downloadFile(new URL(response.headers.location,url).href,destination,info,task,redirects+1);
  }
  if (status!==200) { response.resume(); throw Error("Installer download failed (HTTP "+status+")"); }
  let bytes=0;
  const hash=createHash("sha256");
  await pipeline(response,new Transform({transform(chunk:Buffer,_,next){
    bytes+=chunk.length;
    if (bytes>info.assetSize) return next(Error("Installer exceeds published size"));
    task.bytes = bytes;
    hash.update(chunk);
    next(null,chunk);
  }}),fs.createWriteStream(destination,{flags:"wx"}),{signal});
  if (bytes!==info.assetSize || hash.digest("hex")!==info.sha256)
    throw Error("Installer does not match the published size and SHA-256");
}

interface Download {
  version: string;
  bytes: number;
  controller: AbortController;
}
interface Prepared {
  info: UpdateInfo;
  dir: string;
}

let downloading: Download | null = null;
let prepared: Prepared | null = null;
let installing = false;

export function updateProgress() {
  return {
    version: downloading?.version || prepared?.info.latestVersion || "",
    sha256: prepared?.info.sha256,
    location: path.dirname(process.execPath),
    bytes: downloading?.bytes ?? prepared?.info.assetSize ?? 0,
    ready: !!prepared, downloading: !!downloading, installing,
  };
}

function discard(dir: string) {
  // Only directories returned by mkdtemp in this process can reach this path.
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); }
  catch { /* A scanner can temporarily lock a downloaded file. */ }
}

function discardPrepared() {
  if (prepared) discard(prepared.dir);
  prepared = null;
}

app.on("will-quit", () => {
  downloading?.controller.abort();
  if (!installing) discardPrepared();
});

export function cancelUpdate(version: unknown) {
  if (installing) return false;
  if (downloading && downloading.version === version) downloading.controller.abort();
  if (prepared?.info.latestVersion === version) discardPrepared();
  return true;
}

export async function downloadUpdate(version: unknown, digest: unknown) {
  if (installing || downloading) throw Error("Another update is in progress.");
  if (typeof version !== "string" || typeof digest !== "string") throw Error("Select an available update first.");
  const task = { version, bytes: 0, controller: new AbortController() };
  downloading = task;
  let dir = "";
  try {
    const info = await checkForUpdates(true);
    task.controller.signal.throwIfAborted();
    if (!info.ok) throw Error(info.error || "Update check failed.");
    if (!info.available || !info.assetUrl || !info.sha256 ||
        info.latestVersion !== version || info.sha256 !== digest)
      throw Error("The release changed. Check for updates again.");
    discardPrepared();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "CLASP-update-"));
    await downloadFile(info.assetUrl, path.join(dir, info.assetName), info, task);
    task.controller.signal.throwIfAborted();
    prepared = { info, dir };
    return { ready: true };
  } catch (error) {
    if (dir) discard(dir);
    if (task.controller.signal.aborted) return { ready: false };
    throw error;
  } finally { downloading = null; }
}

function copyHelper(dir: string) {
  const bundle = path.join(app.getAppPath(), "dist", "native", "windows-update");
  const file = "clasp-update.exe";
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8"));
  const bytes = fs.readFileSync(path.join(bundle, file));
  if (manifest.executable !== file || manifest.sha256 !== createHash("sha256").update(bytes).digest("hex"))
    throw Error("The installed update helper failed verification. Download Setup from the release page.");
  const helper = path.join(dir, file);
  fs.writeFileSync(helper, bytes, { flag: "wx" });
  return helper;
}

export async function installUpdate(version: unknown, digest: unknown, busy: () => boolean) {
  if (installing || downloading) throw Error("Another update is in progress.");
  if (!prepared || prepared.info.latestVersion !== version || !prepared.info.sha256 || prepared.info.sha256 !== digest)
    throw Error("Download the selected update first.");
  if (process.platform !== "win32" || !app.isPackaged || path.basename(process.execPath).toLowerCase() !== "clasp.exe")
    throw Error("Use the release page to install CLASP for Windows.");
  if (busy()) throw Error("Wait for the current run to finish, then try again.");
  installing = true;
  const { dir, info } = prepared;
  let canRetry = false;
  try {
    const sha = createHash("sha256");
    for await (const chunk of fs.createReadStream(path.join(dir, info.assetName))) sha.update(chunk);
    if (sha.digest("hex") !== info.sha256) throw Error("The installer changed. Download it again.");
    const helper = copyHelper(dir);
    const ready = path.join(dir, "ready"), confirmed = path.join(dir, "confirmed"), blocked = path.join(dir, "blocked");
    if ([ready, confirmed, blocked].some(file => fs.existsSync(file))) throw Error("Stale update state. Download the update again.");
    // The preflight must not confuse Electron's renderer, utility or GPU
    // processes with a second instance. These exceptions end at owner exit.
    const owned = app.getAppMetrics().map(item => item.pid).join(",");
    // The GUI handoff waits for this process and checks the installer again
    // under a read lock. Never quit on a spawn event alone.
    const child = spawn(helper, [String(process.pid), info.latestVersion, String(info.sha256), process.execPath], {
      detached: true, stdio: "ignore", cwd: dir, windowsHide: false,
      env: { ...process.env, CLASP_UPDATE_OWNED_PIDS: owned },
    });
    await new Promise<void>((resolve, reject) => {
      const stop = () => { clearInterval(poll); clearTimeout(timeout); };
      const failed = () => { stop(); reject(Error("The Windows update window could not open. Try again or use the release page.")); };
      const timeout = setTimeout(failed, 15_000);
      const poll = setInterval(() => {
        if (fs.existsSync(ready)) { stop(); resolve(); }
      }, 100);
      child.once("error", failed);
      child.once("exit", () => {
        stop();
        // Only a helper which declined the handoff before creating ready can
        // leave this download available. Recheck both digests on each retry.
        try {
          if (!fs.existsSync(ready) && !fs.existsSync(confirmed) && fs.existsSync(blocked)) {
            const reason = fs.readFileSync(blocked, "utf8").trim().slice(0, 400);
            fs.unlinkSync(helper);
            fs.unlinkSync(blocked);
            canRetry = true;
            reject(Error(reason || "The installation is busy. Close CLASP Link and try again."));
            return;
          }
        } catch { /* Leave a damaged handoff for normal cleanup. */ }
        failed();
      });
    });
    child.unref();
    if (busy()) throw Error("Another run started. Wait for it to finish before installing.");
    fs.writeFileSync(confirmed, info.latestVersion, { flag: "wx" });
    setTimeout(() => app.quit(), 350);
    return { ok: true };
  } catch (error) {
    installing = false;
    if (!canRetry) discardPrepared();
    throw error;
  }
}

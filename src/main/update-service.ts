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
    if (!/^\d+\.\d+\.\d+$/.test(latestVersion)) throw Error("Expected a stable CLASP release");
    const asset = chooseAsset(release.assets,latestVersion);
    if (!asset && compareVersions(latestVersion,currentVersion)>0) throw Error("Release installer or SHA-256 is missing. Check again later.");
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

async function downloadFile(url:string, destination:string, info:UpdateInfo, redirects=0):Promise<void> {
  const response=await new Promise<import("node:http").IncomingMessage>((resolve,reject)=>{
    const req=https.get(trusted(url),{headers:{"User-Agent":"CLASP-updater"},timeout:60000},resolve);
    req.on("timeout",()=>req.destroy(new Error("installer download timed out")));
    req.on("error",reject);
  });
  const status=response.statusCode||0;
  if (status>=300 && status<400 && response.headers.location) {
    response.resume();
    if (redirects>=5) throw Error("Too many installer redirects");
    return downloadFile(new URL(response.headers.location,url).href,destination,info,redirects+1);
  }
  if (status!==200) { response.resume(); throw Error("Installer download failed (HTTP "+status+")"); }
  let bytes=0;
  const hash=createHash("sha256");
  await pipeline(response,new Transform({transform(chunk:Buffer,_,next){
    bytes+=chunk.length;
    if (bytes>info.assetSize) return next(Error("Installer exceeds published size"));
    hash.update(chunk);
    next(null,chunk);
  }}),fs.createWriteStream(destination,{flags:"wx"}));
  if (bytes!==info.assetSize || hash.digest("hex")!==info.sha256)
    throw Error("Installer does not match the published size and SHA-256");
}

let installing=false;
export async function downloadAndInstallUpdate():Promise<{ok:boolean;message:string}> {
  if (installing) return {ok:false,message:"An update is already in progress"};
  installing=true;
  let dir="";
  let launched=false;
  try {
    const info=await checkForUpdates(true);
    if (!info.ok) throw Error(info.error||"Update check failed");
    if (!info.available) return {ok:false,message:"Already up to date"};
    if (!info.assetUrl||!info.sha256) throw Error("No verified installer available");
    dir=fs.mkdtempSync(path.join(os.tmpdir(),"CLASP-update-"));
    const installer=path.join(dir,info.assetName);
    await downloadFile(info.assetUrl,installer,info);
    // Keep paths out of command syntax and recheck after all app shutdown hooks finish.
    const ps=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    const code=[
      "$ErrorActionPreference='Stop'",
      "$owner=Get-Process -Id ([int]$env:CLASP_PID) -ErrorAction SilentlyContinue",
      "if($owner -and !$owner.WaitForExit(120000)){exit 2}",
      "if((Get-FileHash -LiteralPath $env:CLASP_SETUP -Algorithm SHA256).Hash -ne $env:CLASP_SHA){exit 3}",
      "Start-Process -FilePath $env:CLASP_SETUP -ArgumentList '--updated'"
    ].join("\n");
    const child=spawn(ps,["-NoProfile","-NonInteractive","-Command",code],{detached:true,stdio:"ignore",windowsHide:true,
      env:{...process.env,CLASP_PID:String(process.pid),CLASP_SETUP:installer,CLASP_SHA:info.sha256}});
    await new Promise<void>((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});
    child.unref();
    launched=true;
    setTimeout(()=>app.quit(),1200);
    return {ok:true,message:"Verified CLASP "+info.latestVersion+". Setup will open when CLASP closes."};
  } catch(e) {
    return {ok:false,message:e instanceof Error?e.message:String(e)};
  } finally {
    if (!launched) {
      installing=false;
      if (dir) fs.rmSync(dir,{recursive:true,force:true,maxRetries:2});
    }
  }
}

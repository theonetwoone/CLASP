// Hugging Face Hub helpers — real network only; never invent files.

import * as fs from "fs";
import * as https from "https";
import * as http from "http";
import * as path from "path";
import * as crypto from "crypto";
import { llamaModelsDir } from "./paths";

export interface HfFileEntry {
  path: string;
  size?: number;
  type?: string;
}

/**
 * Safe, user-facing guidance for gated Hugging Face downloads. Contains no
 * credential and never echoes the token; the renderer/logs only ever show this
 * text.
 */
export const HF_TOKEN_GUIDANCE = {
  create:
    "Create a read-only or fine-grained token at https://huggingface.co/settings/tokens, then paste it in " +
    "CLASP (SETUP → llama.cpp / MODELS). It is stored encrypted on this machine and is never shown again or written to config.",
  missing:
    "This download needs a Hugging Face token and none is configured. " +
    "Create a read-only or fine-grained token at https://huggingface.co/settings/tokens and paste it in CLASP — it is stored encrypted locally.",
  rejected:
    "The stored Hugging Face token was rejected (HTTP 401/403). Replace it with a valid token from " +
    "https://huggingface.co/settings/tokens — CLASP stores it encrypted and never echoes it.",
  rejectedButPublic:
    "Hugging Face returned HTTP 401/403. The repository may be gated/private; add a read-only or fine-grained token from " +
    "https://huggingface.co/settings/tokens in CLASP (stored encrypted locally).",
  unavailable:
    "The token could not be validated right now. The download will try it; if it fails, check the token at https://huggingface.co/settings/tokens.",
  encryption:
    "The Hugging Face token was not saved because OS-encrypted storage is unavailable. No plaintext token was written. Run the desktop app to store it securely.",
} as const;

/** Remove anything that looks like an HF token / bearer header from text that may reach a log or the UI. */
export function redactHfSecrets(text: unknown): string {
  return String(text ?? "")
    .replace(/hf_[A-Za-z0-9]{8,}/g, "hf_[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, "$1[redacted]")
    .replace(/\b(authorization["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, "$1[redacted]");
}

/** Authorization is only sent to Hugging Face hosts, never to the CDN a redirect points at. */
function hfAuthHeaders(url: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": "clasp-llamacpp/0.1" };
  const value = String(token || "").trim();
  if (!value) return headers;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "huggingface.co" || host.endsWith(".huggingface.co")) {
      headers.authorization = `Bearer ${value}`;
    }
  } catch {
    /* an unparsable URL is rejected by the caller, not sent anywhere */
  }
  return headers;
}

export type HfDownloadErrorClass =
  | "auth-missing-token"
  | "auth-invalid-token"
  | "not-found"
  | "network"
  | "disk"
  | "integrity"
  | "http";

/** One classification used by downloads and the guided plan, with safe guidance. */
export function classifyHfHttpFailure(status: number, hadToken: boolean): {
  errorClass: HfDownloadErrorClass;
  message: string;
} {
  if (status === 401 || status === 403) {
    return {
      errorClass: hadToken ? "auth-invalid-token" : "auth-missing-token",
      message: hadToken ? HF_TOKEN_GUIDANCE.rejected : HF_TOKEN_GUIDANCE.rejectedButPublic,
    };
  }
  if (status === 404) {
    return { errorClass: "not-found", message: "Hugging Face returned HTTP 404 — the file or repository name is wrong or it was removed." };
  }
  return { errorClass: "http", message: `Hugging Face returned HTTP ${status}.` };
}

export function hfHeaders(token?: string): Record<string, string> {
  const h: Record<string, string> = {
    "user-agent": "clasp-llamacpp/0.1",
    accept: "application/json",
  };
  if (token?.trim()) h.authorization = `Bearer ${token.trim()}`;
  return h;
}

function fetchJson(url: string, token?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.get(url, { headers: hfHeaders(token), timeout: 60_000 }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        fetchJson(res.headers.location, token).then(resolve, reject);
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (!res.statusCode || res.statusCode >= 400) {
          if (res.statusCode === 401 || res.statusCode === 403) {
            reject(new Error(classifyHfHttpFailure(res.statusCode, !!String(token || "").trim()).message));
            return;
          }
          reject(
            new Error(
              redactHfSecrets(`HF HTTP ${res.statusCode}: ${body.slice(0, 200) || url}`),
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(
            new Error(
              `HF JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });
    req.on("error", (error) => reject(new Error(redactHfSecrets(error.message))));
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("HF request timed out"));
    });
  });
}

/** List files in a model repo (tree). */
export async function listRepoGgufs(
  repo: string,
  token?: string,
): Promise<Array<{ filename: string; sizeBytes: number }>> {
  const id = repo.replace(/^https?:\/\/huggingface\.co\//i, "").replace(/\/$/, "");
  const url = `https://huggingface.co/api/models/${encodeURIComponent(id).replace(/%2F/g, "/")}/tree/main`;
  // encodeURIComponent breaks slash — fix:
  const api = `https://huggingface.co/api/models/${id}/tree/main`;
  const data = await fetchJson(api, token);
  if (!Array.isArray(data)) {
    throw new Error(`HF tree unexpected shape for ${id}`);
  }
  const out: Array<{ filename: string; sizeBytes: number }> = [];
  for (const item of data as HfFileEntry[]) {
    const p = String(item.path || "");
    if (!/\.gguf$/i.test(p)) continue;
    if (String(item.type || "file") === "directory") continue;
    out.push({
      filename: p.split("/").pop() || p,
      sizeBytes: typeof item.size === "number" ? item.size : 0,
    });
  }
  return out;
}

/** Search HF models tagged/filter gguf. */
export async function searchHfModels(
  query: string,
  token?: string,
): Promise<Array<{ id: string; downloads?: number }>> {
  const q = encodeURIComponent(query.trim());
  const url = `https://huggingface.co/api/models?search=${q}&filter=gguf&limit=12&sort=downloads&direction=-1`;
  const data = await fetchJson(url, token);
  if (!Array.isArray(data)) return [];
  return (data as Array<{ id?: string; modelId?: string; downloads?: number }>)
    .map((m) => ({
      id: String(m.id || m.modelId || ""),
      downloads: typeof m.downloads === "number" ? m.downloads : undefined,
    }))
    .filter((m) => m.id);
}

export function ggufDownloadUrl(repo: string, filename: string): string {
  const id = repo.replace(/^https?:\/\/huggingface\.co\//i, "").replace(/\/$/, "");
  const file = filename.replace(/^\/+/, "");
  return `https://huggingface.co/${id}/resolve/main/${file}`;
}

export interface DownloadProgress {
  bytes: number;
  total: number | null;
  path: string;
}

/**
 * Stream a GGUF to models dir. Fails visibly — never claims success without file.
 * Delegates the transfer to downloadHfFile so BOTH paths share one redirect /
 * auth / error-classification implementation (`hfToken` never reaches a CDN).
 */
export async function downloadGguf(opts: {
  repo: string;
  filename: string;
  token?: string;
  /** Absolute models folder override. */
  modelsDir?: string;
  /**
   * Optional relative subdirectory under modelsDir. Used for LM Studio layout
   * (`publisher/model/file.gguf`) without changing the existing flat default.
   */
  subdir?: string;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<{ ok: boolean; path: string; message: string; errorClass?: HfDownloadErrorClass }> {
  const file = opts.filename.trim();
  if (!/\.gguf$/i.test(file)) {
    return { ok: false, path: "", message: "only .gguf files can be downloaded" };
  }
  const modelsDir =
    opts.modelsDir && path.isAbsolute(opts.modelsDir)
      ? opts.modelsDir
      : llamaModelsDir();
  const destDir = opts.subdir ? path.join(modelsDir, opts.subdir) : modelsDir;
    const relative=path.relative(modelsDir,destDir);
    if(path.isAbsolute(relative)||relative===".."||relative.startsWith(".."+path.sep)){
      return {ok:false,path:"",message:"Model destination must be inside the selected library."};
    }
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, path.basename(file));
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) {
    return { ok: true, path: dest, message: `already present: ${dest}` };
  }
  // Pre-existing flat installs (the old download layout) must not be duplicated
  // just because the new layout is publisher/model.
  const flat = path.join(modelsDir, path.basename(file));
  if (flat !== dest && fs.existsSync(flat) && fs.statSync(flat).size > 1000) {
    return { ok: true, path: flat, message: `already present: ${flat}` };
  }
  const downloaded = await downloadHfFile({
    url: ggufDownloadUrl(opts.repo, file),
    destPath: dest,
    token: opts.token,
    onProgress: opts.onProgress,
  });
  if (!downloaded.ok) {
    return {
      ok: false,
      path: "",
      message: downloaded.message,
      ...(downloaded.errorClass ? { errorClass: downloaded.errorClass } : {}),
    };
  }
  return { ok: true, path: dest, message: `downloaded ${dest}` };
}

export interface HfFileDownloadResult {
  ok: boolean;
  path: string;
  message: string;
  errorClass?: HfDownloadErrorClass;
}

class HfDownloadFailure extends Error {
  readonly errorClass: HfDownloadErrorClass;
  constructor(errorClass: HfDownloadErrorClass, message: string) {
    super(message);
    this.name = "HfDownloadFailure";
    this.errorClass = errorClass;
  }
}

function streamToFile(
  res: http.IncomingMessage,
  tmp: string,
  onProgress: ((p: DownloadProgress) => void) | undefined,
  dest: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const total = Number(res.headers["content-length"]) || null;
    let bytes = 0;
    const out = fs.createWriteStream(tmp);
    res.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      onProgress?.({ bytes, total, path: dest });
    });
    res.on("error", (error) => reject(new HfDownloadFailure("network", redactHfSecrets(error.message))));
    res.pipe(out);
    out.on("finish", () => resolve());
    out.on("error", (error) => reject(new HfDownloadFailure("disk", redactHfSecrets(error.message))));
  });
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Download one Hugging Face file to an exact destination.
 *
 * Used by the guided-download backend for artifacts that are not GGUFs (the
 * NInfer loop adapter is a `.ninfer` overlay). The token is attached only to
 * huggingface.co requests — never to the CDN host a redirect points at — and
 * every failure message is redacted before it can reach a log or the UI.
 */
export async function downloadHfFile(opts: {
  url: string;
  destPath: string;
  token?: string;
  sha256?: string;
  sizeBytes?: number;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<HfFileDownloadResult> {
  const dest = path.resolve(String(opts.destPath || "").trim());
  if (!dest || !/^https?:\/\//i.test(String(opts.url || ""))) {
    return { ok: false, path: "", message: "download URL and destination are required", errorClass: "http" };
  }
  const token = String(opts.token || "").trim();
  const hadToken = !!token;
  const tmp = `${dest}.partial`;
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.rmSync(tmp, { force: true }); } catch { /* stale partial */ }

    await new Promise<void>((resolve, reject) => {
      const visit = (target: string, redirects: number): void => {
        if (redirects > 5) {
          reject(new HfDownloadFailure("network", "too many Hugging Face download redirects"));
          return;
        }
        const lib = target.startsWith("https") ? https : http;
        const req = lib.get(
          target,
          { headers: { ...hfAuthHeaders(target, token), accept: "*/*" }, timeout: 600_000 },
          (res) => {
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location) {
              res.resume();
              let next: string;
              try {
                next = new URL(res.headers.location, target).toString();
              } catch {
                reject(new HfDownloadFailure("network", "Hugging Face redirect target is invalid"));
                return;
              }
              visit(next, redirects + 1);
              return;
            }
            if (status >= 400) {
              res.resume();
              const failure = classifyHfHttpFailure(status, hadToken);
              reject(new HfDownloadFailure(failure.errorClass, failure.message));
              return;
            }
            streamToFile(res, tmp, opts.onProgress, dest).then(resolve, reject);
          },
        );
        req.on("error", (error) =>
          reject(new HfDownloadFailure("network", redactHfSecrets(error.message))),
        );
        req.on("timeout", () => {
          req.destroy();
          reject(new HfDownloadFailure("network", "download timed out"));
        });
      };
      visit(opts.url, 0);
    });
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    const failure =
      error instanceof HfDownloadFailure
        ? error
        : new HfDownloadFailure("http", redactHfSecrets(error instanceof Error ? error.message : String(error)));
    return { ok: false, path: "", message: failure.message, errorClass: failure.errorClass };
  }

  try {
    const actualSize = fs.statSync(tmp).size;
    if (typeof opts.sizeBytes === "number" && opts.sizeBytes > 0 && actualSize !== opts.sizeBytes) {
      fs.rmSync(tmp, { force: true });
      return {
        ok: false,
        path: "",
        message: `download is incomplete (${actualSize} bytes downloaded, expected ${opts.sizeBytes})`,
        errorClass: "integrity",
      };
    }
    if (opts.sha256) {
      const actual = await sha256File(tmp);
      if (actual.toLowerCase() !== String(opts.sha256).toLowerCase()) {
        fs.rmSync(tmp, { force: true });
        return {
          ok: false,
          path: "",
          message: `download failed its SHA-256 check (expected ${String(opts.sha256).toLowerCase()}, got ${actual})`,
          errorClass: "integrity",
        };
      }
    }
    fs.renameSync(tmp, dest);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    return {
      ok: false,
      path: "",
      message: redactHfSecrets(error instanceof Error ? error.message : String(error)),
      errorClass: "disk",
    };
  }
  return { ok: true, path: dest, message: `downloaded ${dest}` };
}

export type HfTokenValidationState = "valid" | "invalid" | "missing" | "unverified";

export interface HfTokenValidation {
  state: HfTokenValidationState;
  name?: string;
  /** Safe, user-facing guidance — never contains the token. */
  message: string;
}

/** Validate a token against Hugging Face without ever returning the token. */
export async function validateHfToken(token?: string): Promise<HfTokenValidation> {
  const value = String(token || "").trim();
  if (!value) return { state: "missing", message: HF_TOKEN_GUIDANCE.missing };
  try {
    const data = (await fetchJson("https://huggingface.co/api/whoami-v2", value)) as Record<string, unknown>;
    const name = String(
      data?.name ||
        data?.user ||
        (data?.auth as Record<string, unknown> | undefined)?.["accessToken"] ||
        "",
    ).trim();
    return {
      state: "valid",
      ...(name ? { name } : {}),
      message: name ? `Hugging Face token accepted for ${name}.` : "Hugging Face token accepted.",
    };
  } catch (error) {
    const message = redactHfSecrets(error instanceof Error ? error.message : String(error));
    if (/rejected|HTTP (401|403)/i.test(message)) {
      return { state: "invalid", message: HF_TOKEN_GUIDANCE.rejected };
    }
    return { state: "unverified", message: HF_TOKEN_GUIDANCE.unavailable };
  }
}

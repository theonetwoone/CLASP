// Hugging Face Hub helpers — real network only; never invent files.

import * as fs from "fs";
import * as https from "https";
import * as http from "http";
import * as path from "path";
import { llamaModelsDir } from "./paths";

export interface HfFileEntry {
  path: string;
  size?: number;
  type?: string;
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
          reject(
            new Error(
              `HF HTTP ${res.statusCode}: ${body.slice(0, 200) || url}`,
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
    req.on("error", reject);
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
}): Promise<{ ok: boolean; path: string; message: string }> {
  const file = opts.filename.trim();
  if (!/\.gguf$/i.test(file)) {
    return { ok: false, path: "", message: "only .gguf files can be downloaded" };
  }
  const modelsDir =
    opts.modelsDir && path.isAbsolute(opts.modelsDir)
      ? opts.modelsDir
      : llamaModelsDir();
  const destDir = opts.subdir ? path.join(modelsDir, opts.subdir) : modelsDir;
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
  const url = ggufDownloadUrl(opts.repo, file);
  const tmp = `${dest}.partial`;

  try {
    await new Promise<void>((resolve, reject) => {
      const lib = https;
      const req = lib.get(
        url,
        {
          headers: {
            ...hfHeaders(opts.token),
            accept: "*/*",
          },
          timeout: 120_000,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            // follow redirect manually via recursive get
            lib
              .get(
                res.headers.location,
                { headers: hfHeaders(opts.token), timeout: 600_000 },
                (res2) => writeStream(res2, tmp, dest, opts.onProgress, resolve, reject),
              )
              .on("error", reject);
            return;
          }
          writeStream(res, tmp, dest, opts.onProgress, resolve, reject);
        },
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("download timed out"));
      });
    });
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ok */
    }
    return {
      ok: false,
      path: "",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (!fs.existsSync(dest) || fs.statSync(dest).size < 1000) {
    return { ok: false, path: "", message: "download finished but file missing/too small" };
  }
  return { ok: true, path: dest, message: `downloaded ${dest}` };
}

function writeStream(
  res: http.IncomingMessage,
  tmp: string,
  dest: string,
  onProgress: ((p: DownloadProgress) => void) | undefined,
  resolve: () => void,
  reject: (e: Error) => void,
): void {
  if (!res.statusCode || res.statusCode >= 400) {
    reject(new Error(`download HTTP ${res.statusCode}`));
    return;
  }
  const total = Number(res.headers["content-length"]) || null;
  let bytes = 0;
  const out = fs.createWriteStream(tmp);
  res.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    onProgress?.({ bytes, total, path: dest });
  });
  res.pipe(out);
  out.on("finish", () => {
    try {
      fs.renameSync(tmp, dest);
      resolve();
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
  out.on("error", reject);
  res.on("error", reject);
}

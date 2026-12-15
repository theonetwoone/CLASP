// open_preview — open an existing project file (or a local HTTP URL) so the
// user can see it. Prefer this over artifact inspection when the ask is
// "run / show / open index.html".

import { execFile } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { promisify } from "util";
import { resolveWithin } from "./fs";
import { Registry, ToolContext, ToolResult } from "./registry";

const execFileAsync = promisify(execFile);

/** Keep one static server per project directory so repeated previews reuse it. */
const previewServers = new Map<string, { server: http.Server; port: number; root: string }>();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xhtml": "application/xhtml+xml",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

const SKIP_PRESENTABLE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".clasp", ".next", "coverage",
  "__pycache__", ".venv", "venv", ".cursor", ".vscode",
]);

export type PresentableKind = "page" | "image" | "document";

// Only URLs actually observed during this process are used for framework
// rendering. Source files are never treated as rendered application pages.
const projectAppUrls = new Map<string, string>();
export function getProjectAppUrl(root: string): string | null {
  return projectAppUrls.get(path.resolve(root)) || null;
}
export function rememberProjectAppUrl(root: string, url: string): void {
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol)) return;
  projectAppUrls.set(path.resolve(root), parsed.origin);
}

export function frameworkRouteForFile(relativePath: string): string | null {
  const rel = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const app = /^(?:src\/)?app\/(.*\/)?page\.[jt]sx?$/.exec(rel);
  const pages = /^(?:src\/)?pages\/(.+)\.[jt]sx?$/.exec(rel);
  if (/(^|\/)\(\.{1,3}\)/.test(rel)) return null;
  let route: string;
  if (app) route = (app[1] || "").split("/").filter(part => part && !/^\(.*\)$/.test(part)).join("/");
  else if (pages && !/^(_|api\/)/.test(pages[1])) route = pages[1].replace(/(^|\/)index$/, "");
  else return null;
  // Dynamic/parallel/intercepted routes require an observed concrete URL.
  if (/[\[\]@]/.test(route)) return null;
  return "/" + route.replace(/\/$/, "");
}

export function projectAppUrlForFile(root: string, absolutePath: string): string | null {
  const origin = projectAppUrls.get(path.resolve(root));
  const route = frameworkRouteForFile(path.relative(root, absolutePath));
  return origin && route !== null ? new URL(route, origin).toString() : null;
}

/** HTML / SVG / raster / PDF — files the Live sandbox can actually show. */
export function isVisualLivePath(p: string): boolean {
  return /\.(html?|xhtml|svg|png|jpe?g|gif|webp|pdf)$/i.test(String(p || ""));
}

export function isHtmlLivePath(p: string): boolean {
  return /\.(html?|xhtml)$/i.test(String(p || ""));
}

export function presentableKind(rel: string): PresentableKind | null {
  if (isHtmlLivePath(rel)) return "page";
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(rel)) return "image";
  if (/\.pdf$/i.test(rel)) return "document";
  return null;
}

/** Workspace files the user (or model) can open in Live. Skips deps/cache. */
export function listPresentableFiles(
  projectRoot: string,
  limit = 80,
): Array<{ path: string; kind: PresentableKind }> {
  const root = path.resolve(projectRoot);
  const out: Array<{ path: string; kind: PresentableKind }> = [];
  const walk = (dir: string, depth: number): void => {
    if (out.length >= limit || depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_PRESENTABLE_DIRS.has(entry.name)) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const kind = presentableKind(rel);
      if (kind) out.push({ path: rel, kind });
    }
  };
  walk(root, 0);
  const rank = (kind: PresentableKind) => (kind === "page" ? 0 : kind === "image" ? 1 : 2);
  out.sort((a, b) => rank(a.kind) - rank(b.kind) || a.path.localeCompare(b.path));
  return out;
}

function contentType(filePath: string): string {
  return MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

async function openTarget(target: string, ctx: ToolContext): Promise<void> {
  if (ctx.openPath) {
    const err = await ctx.openPath(target);
    if (err) throw new Error(err);
    return;
  }
  if (process.platform === "win32") {
    // `start` is a cmd builtin; empty title arg required when the path is quoted.
    await execFileAsync("cmd", ["/c", "start", "", target], { windowsHide: true });
    return;
  }
  if (process.platform === "darwin") {
    await execFileAsync("open", [target]);
    return;
  }
  await execFileAsync("xdg-open", [target]);
}

function ensureStaticServer(dirAbs: string, projectRoot: string): Promise<number> {
  const key = path.resolve(dirAbs);
  const existing = previewServers.get(key);
  if (existing) return Promise.resolve(existing.port);

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const urlPath = decodeURIComponent((req.url || "/").split("?")[0] || "/");
        const rel = urlPath.replace(/^\/+/, "") || "index.html";
        const abs = path.resolve(dirAbs, rel);
        const rootRel = path.relative(projectRoot, abs);
        if (rootRel.startsWith("..") || path.isAbsolute(rootRel)) {
          res.writeHead(403).end("forbidden");
          return;
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          res.writeHead(404).end("not found");
          return;
        }
        // Preview files are living workspace artifacts. Chromium otherwise
        // may reuse a cached pre-edit body when browse_page revisits the same
        // URL in its persistent run session.
        res.writeHead(200, {
          "Content-Type": contentType(abs),
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        });
        fs.createReadStream(abs).pipe(res);
      } catch (err) {
        res.writeHead(500).end(err instanceof Error ? err.message : String(err));
      }
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind preview server"));
        return;
      }
      previewServers.set(key, { server, port: addr.port, root: dirAbs });
      resolve(addr.port);
    });
  });
}

/**
 * Close preview servers whose root is outside every kept root.
 *
 * The Live sandbox is meant to stay reachable while its project is active, so
 * servers inside the kept roots — the active project above all — are never
 * touched; servers left behind by an earlier project are closed here. Without
 * this, every previewed directory in the session holds a bound port and its
 * listening socket for the process lifetime.
 *
 * Returns how many servers were closed.
 */
export function closePreviewServersOutside(keepRoots: string[] = []): number {
  const kept = keepRoots.filter(Boolean).map((root) => path.resolve(root));
  const inside = (candidate: string): boolean =>
    kept.some((root) => {
      const rel = path.relative(root, path.resolve(candidate));
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  let closed = 0;
  for (const key of projectAppUrls.keys()) if (!inside(key)) projectAppUrls.delete(key);
  for (const [key, entry] of [...previewServers.entries()]) {
    if (inside(entry.root)) continue;
    try {
      entry.server.close();
    } catch {
      /* already closed */
    }
    previewServers.delete(key);
    closed += 1;
  }
  return closed;
}

/** Diagnostic: how many preview servers this process is holding open. */
export function openPreviewServerCount(): number {
  return previewServers.size;
}

/**
 * Local HTTP URL for any project file (HTML, images, PDF, CSS/JS assets).
 * Used by open_preview, browse_page, inspect, and host auto-open → Live.
 */
export async function httpUrlForProjectFile(
  absFile: string,
  projectRoot: string,
  fromProjectRoot = false,
): Promise<string | null> {
  const abs = path.resolve(absFile);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  const rootRel = path.relative(path.resolve(projectRoot), abs);
  if (rootRel.startsWith("..") || path.isAbsolute(rootRel)) return null;
  const dir = fromProjectRoot ? path.resolve(projectRoot) : path.dirname(abs);
  const port = await ensureStaticServer(dir, path.resolve(projectRoot));
  const relative = path.relative(dir,abs).split(path.sep).map(encodeURIComponent).join("/");
  return `http://127.0.0.1:${port}/${relative}`;
}

/** Local HTTP URL for a project HTML file (assets/modules work). */
export async function httpUrlForProjectHtml(
  absFile: string,
  projectRoot: string,
): Promise<string | null> {
  const abs = path.resolve(absFile);
  if (!/\.html?$/i.test(abs)) return null;
  return httpUrlForProjectFile(abs, projectRoot);
}

export function registerOpenPreviewTool(registry: Registry, opts?: { isAvailable?: () => boolean }): void {
  registry.register({
    name: "open_preview",
    availability: opts?.isAvailable,
    description:
      "Show/open an existing project file for the USER in CLASP Live sandbox (local HTTP for HTML). " +
      "Use to switch which file Live is showing when several exist. HTML writes also auto-open Live; " +
      "you still call this to change the file. For YOUR layout/link/shot evidence use browse_page or " +
      "inspect_artifact (those also mirror Live). NOT Chrome/Edge via run_command.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "project-relative file path (default index.html)",
        },
        serve: {
          type: "boolean",
          description:
            "Force local HTTP (true) or raw file open (false). Default for .html is HTTP so assets/modules work.",
        },
      },
      required: [],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const rel = String(args.path ?? "index.html").trim() || "index.html";
      let abs: string;
      try {
        abs = resolveWithin(ctx.root, rel);
      } catch (err) {
        return { ok: false, output: "", error: err instanceof Error ? err.message : String(err) };
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { ok: false, output: "", error: `file not found: ${rel}` };
      }

      const explicitServe = args.serve === true || args.serve === "true";
      const explicitFile = args.serve === false || args.serve === "false";
      const wantServe = explicitServe || (!explicitFile && isVisualLivePath(abs));

      try {
        if (wantServe) {
          const url = await httpUrlForProjectFile(abs, ctx.root);
          if (!url) {
            return {
              ok: false,
              output: "",
              error: `could not start local preview for ${rel}`,
            };
          }
          await openTarget(url, ctx);
          return {
            ok: true,
            output:
              `Opened in CLASP Live sandbox: ${url}\n` +
              `(static preview of ${path.relative(ctx.root, path.dirname(abs)) || "."} — use VIEW / FILES in Live, not an external browser)`,
            data: { url, path: rel, serve: true },
          };
        }
        await openTarget(abs, ctx);
        return {
          ok: true,
          output: `Opened in CLASP / OS handler: ${rel}`,
          data: { path: rel, abs, serve: false },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    toolsets: ["core"],
  });
}

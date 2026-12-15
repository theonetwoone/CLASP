// Obtain quality evidence from a Git source, with the same corpus semantics as a local directory.

import { execFile, execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { claspHome } from "../paths";
import { resolveBaselineDir } from "./expectations";

const MAX_URL_LENGTH = 500;
const MAX_REF_LENGTH = 200;
const MAX_SUBDIR_LENGTH = 512;
const CACHE_DIR_NAME = "baseline-cache";
const META_FILE_NAME = "meta.json";
const CLONE_DIR_NAME = "repo";

/** Default git operation timeout; override the whole sync with this env (clamped 10s–600s). */
const GIT_TIMEOUT_ENV = "CLASP_BASELINE_GIT_TIMEOUT_MS";
const DEFAULT_GIT_TIMEOUT_MS = 240_000;
const MIN_GIT_TIMEOUT_MS = 10_000;
const MAX_GIT_TIMEOUT_MS = 600_000;

/** The message the SETUP screen and DISTILL show when no usable clone exists yet. */
export const BASELINE_NOT_CLONED_MESSAGE = "repository not cloned yet — press SYNC REPO";

export type BaselineSourceKind = "local" | "git";

/**
 * The slice of ClaspConfig this module reads. `baselineSource` stays a plain string so a
 * ClaspConfig (whose field is "local" | "git") is assignable without a cast; anything other
 * than the exact value "git" behaves as a local folder.
 */
export interface BaselineSourceConfig {
  baselineSource?: string;
  baselineDir?: string;
  baselineGitUrl?: string;
  baselineGitRef?: string;
  baselineGitSubdir?: string;
}

/** State of one git baseline: requested source + what is actually in the cache right now. */
export interface GitBaselineInfo {
  /** Normalized repository URL (never raw user input). */
  url: string;
  /** Normalized ref ("" = remote default branch). */
  ref: string;
  /** Normalized subfolder inside the repo ("" = repo root). */
  subdir: string;
  /** Cache location of the shallow clone: <claspHome>/baseline-cache/<slug>-<sha1-8>/repo. */
  cloneDir: string;
  /** Effective corpus folder (cloneDir or cloneDir/subdir), or null when not usable. */
  path: string | null;
  /** HEAD commit of the cached clone ("" when it could not be read). */
  commit: string;
  /** ISO timestamp of the last successful sync ("" when unknown). */
  fetchedAt: string;
  /** True when the info describes an existing, usable cached clone. */
  cached: boolean;
  warning?: string;
  error?: string;
}

/** Result of baselineStatus(): synchronous, no network, safe to call from any RPC. */
export interface BaselineStatus {
  ok: boolean;
  source: BaselineSourceKind;
  /** Local folder (local source) or the cached effective corpus path (git source, "" → null). */
  baselineDir: string | null;
  exists: boolean;
  /** Resolved local corpus folder for a local source (null for git). */
  localDir: string | null;
  git: GitBaselineInfo | null;
  error?: string;
  warning?: string;
}

// ────────────────────────────────────────────────────────────────────────────── normalizers

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const CONTROL_OR_WHITESPACE = /[\s\u0000-\u001f\u007f]/;
const ALLOWED_URL_SCHEMES = new Set(["https", "http", "ssh", "git", "file"]);
const URL_SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
/** scp-like syntax: user@host:path (user@ required so "C:..." drive paths can never match). */
const SCP_LIKE_URL = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([^\s]+)$/;
/** GitHub shorthand: owner/repo(.git). */
const SHORTHAND_REPO = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)$/;
/** git remote-helper syntax (ext::sh -c ..., fd::, ...) — a command, not a repository. */
const REMOTE_HELPER_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*::/;

/** A git ref allowed after validation: branch, tag or commit hash. */
const VALID_REF = /^[A-Za-z0-9._/-]+$/;

/** A ref that looks like a commit SHA (7–40 hex characters). */
export function looksLikeCommitSha(ref: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(ref);
}

/**
 * Normalize a user-supplied repository URL, or return null when it is not something we will
 * hand to git. Accepted: https://, http://, ssh://, git:// and file:// URLs; scp-like
 * `git@host:owner/repo(.git)`; and `owner/repo` shorthand → `https://github.com/owner/repo`.
 * Rejected: empty/non-string, leading `-` (would read as a git option), whitespace or control
 * characters anywhere, >500 chars, unknown schemes (`ftp://`, `ext::...`), Windows local paths,
 * backslash-containing values, bare hosts, GitHub URLs shorter than owner/repo, and anything
 * that is not one of the accepted shapes.
 */
export function normalizeGitRepoUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_URL_LENGTH) return null;
  if (value.startsWith("-")) return null;
  if (CONTROL_OR_WHITESPACE.test(value)) return null;
  // Local folders are not repositories; UNC paths are rejected below as well.
  if (WINDOWS_DRIVE_PATH.test(value) || value.startsWith("\\\\")) return null;
  // Remote URLs use forward slashes only; a backslash is a Windows path separator.
  if (value.includes("\\")) return null;

  const scheme = URL_SCHEME_PREFIX.exec(value);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    if (!ALLOWED_URL_SCHEMES.has(name)) return null;
    const rest = value.slice(scheme[0].length);
    if (name === "file") {
      // file:///abs/path or file://host/share/path; a bare "file://" or "file:///" is not a repo.
      if (/^\/.+/.test(rest) || /^[^/]+\/.+/.test(rest)) return value;
      return null;
    }
    // host/path — a bare host, or a path with nothing after its last "/", is not a repository.
    const slash = rest.indexOf("/");
    if (slash <= 0) return null;
    const host = rest.slice(0, slash).replace(/^.*@/, "").replace(/:\d+$/, "").toLowerCase();
    const repoPath = rest.slice(slash + 1).replace(/\/+$/, "");
    if (!repoPath) return null;
    // GitHub URLs always carry owner/repo; "https://github.com/owner" is a user page, not a repo.
    if ((host === "github.com" || host === "www.github.com") && repoPath.split("/").filter(Boolean).length < 2) {
      return null;
    }
    return value;
  }

  if (REMOTE_HELPER_SCHEME.test(value)) return null;

  // scp-like git@host:owner/repo(.git) — pass through; git understands the syntax.
  if (SCP_LIKE_URL.test(value)) return value;

  const shorthand = SHORTHAND_REPO.exec(value);
  if (shorthand) {
    const owner = shorthand[1];
    const repo = shorthand[2];
    if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
    return `https://github.com/${owner}/${repo}`;
  }
  return null;
}

/**
 * Normalize a branch / tag / commit ref. Blank (undefined, null, "" or whitespace) means
 * "remote default branch" and returns "". A valid ref uses only [A-Za-z0-9._/-], does not start
 * with "-" or "/", does not end with "/", contains no "..", "@{", "//" or ".lock" segment, has
 * no segment that starts or ends with ".", and is at most 200 characters. Anything else → null.
 */
export function normalizeGitRef(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return "";
  if (value.length > MAX_REF_LENGTH) return null;
  if (!VALID_REF.test(value)) return null;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/")) return null;
  if (value.includes("..") || value.includes("@{") || value.includes("//")) return null;
  for (const segment of value.split("/")) {
    if (!segment || segment === "." || segment === "..") return null;
    if (segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(".lock")) return null;
  }
  return value;
}

const SUBDIR_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f<>:"|?*]/;
const SUBDIR_ABSOLUTE = /^(?:\\\\|\/\/|[A-Za-z]:[\\/]|[A-Za-z]:$)/;

/**
 * Normalize a repository subfolder to a repo-relative path, or null when it is invalid.
 * Blank → "". Backslashes become "/", leading "./" and "/" are stripped, repeated slashes and
 * "." segments collapse, trailing "/" is dropped. Rejected: ".." segments (path escape),
 * absolute Windows/UNC paths (drive letters, \\server\share, //server/share), control chars and
 * characters Windows cannot use in a path (< > : " | ? *), segments ending in "." or " ", and
 * paths over 512 chars. Spaces and brackets are allowed — corpus folders can be named
 * "apps and websites" or "website design examples [DONT BE STYLE BIAST]".
 */
export function normalizeGitSubdir(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return "";
  if (value.length > MAX_SUBDIR_LENGTH) return null;
  if (SUBDIR_ABSOLUTE.test(value)) return null;
  value = value.replace(/\\/g, "/");
  // Users paste "./apps/x" or "/apps/x"; both mean the same repo-relative subfolder.
  while (/^(?:\.\/|\/)/.test(value)) value = value.replace(/^(?:\.\/|\/)+/, "");
  value = value.replace(/\/+/g, "/").replace(/\/+$/, "");
  if (!value || value === ".") return "";
  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    if (SUBDIR_FORBIDDEN_CHARS.test(segment)) return null;
    if (/[. ]$/.test(segment)) return null;
    segments.push(segment);
  }
  return segments.length ? segments.join("/") : "";
}

// ─────────────────────────────────────────────────────────────────────────── cache locations

export interface GitBaselinePaths {
  /** <claspHome>/baseline-cache/<slug>-<sha1(url).slice(0,8)> */
  cacheDir: string;
  /** cacheDir/repo — the shallow clone. */
  cloneDir: string;
  /** cacheDir/meta.json — { url, ref, subdir, commit, fetchedAt, path } of the last good sync. */
  metaFile: string;
}

/** Safe, lowercase repo name for the cache folder (max 32 chars, fallback "repo"). */
function cacheSlug(url: string): string {
  let tail = String(url || "").trim().replace(/\/+$/, "");
  tail = tail.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, ""); // drop scheme://
  tail = tail.replace(/^[^/@]+@[^/:]+:/, ""); // drop scp-like user@host:
  tail = tail.replace(/\.git$/i, "");
  const segments = tail.split("/").filter(Boolean);
  const name = segments.length ? segments[segments.length - 1] : "";
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 32)
    .replace(/[-.]+$/g, "");
  return slug || "repo";
}

/**
 * Cache paths for a repository URL. Only the normalized URL is hashed, so `owner/repo` and
 * `https://github.com/owner/repo` (and any surrounding whitespace) resolve to the same cache.
 * claspHome() is read per call so tests and smokes can point CLASP_HOME at a temp directory.
 */
export function gitBaselinePaths(url: string): GitBaselinePaths {
  const normalized = normalizeGitRepoUrl(url) ?? (typeof url === "string" ? url.trim() : "");
  const hash = crypto.createHash("sha1").update(normalized).digest("hex").slice(0, 8);
  const cacheDir = path.join(claspHome(), CACHE_DIR_NAME, `${cacheSlug(normalized)}-${hash}`);
  return {
    cacheDir,
    cloneDir: path.join(cacheDir, CLONE_DIR_NAME),
    metaFile: path.join(cacheDir, META_FILE_NAME),
  };
}

// ────────────────────────────────────────────────────────────────────────────── git helpers

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  /** Set when git could not even be spawned (e.g. not installed / not on PATH). */
  spawnError: string;
}

/** Env for every git child: never prompt, never hang on credentials, never smudge LFS. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    GCM_INTERACTIVE: "never",
    // If no credential helper can answer, fail instead of opening an interactive askpass dialog.
    GIT_ASKPASS: "echo",
  };
}

/** Run `git <args>` with no shell; resolves (never rejects) with captured output or an error. */
function runGit(args: string[], timeoutMs: number): Promise<GitExecResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        args,
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          env: gitEnv(),
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
          const err = typeof stderr === "string" ? stderr : String(stderr ?? "");
          if (!error) {
            resolve({ ok: true, stdout: out, stderr: err, code: 0, timedOut: false, spawnError: "" });
            return;
          }
          const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          const killed = e.killed === true || e.signal === "SIGTERM" || e.signal === "SIGKILL";
          const code = typeof e.code === "number" ? e.code : null;
          const spawnError =
            typeof e.code === "string"
              ? e.code === "ENOENT"
                ? "git is not installed or not on PATH"
                : `${e.code}: ${e.message}`
              : "";
          resolve({ ok: false, stdout: out, stderr: err, code, timedOut: killed && !spawnError, spawnError });
        },
      );
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: "",
        code: null,
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/** Strip userinfo from URL-like tokens so a token embedded in a remote URL never reaches logs. */
function redactUrlCredentials(text: string): string {
  return String(text || "").replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s@]+)@/g, "$1***@");
}

/** One-line diagnostic for a failed git call: spawn error, timeout, or the useful stderr lines. */
function summarizeGitFailure(result: GitExecResult, prefix: string, timeoutMs: number): string {
  if (result.spawnError) return `${prefix} — ${result.spawnError}`;
  if (result.timedOut) return `${prefix} — timed out after ${Math.round(timeoutMs / 1000)}s`;
  const lines = (result.stderr || result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !/^hint:/i.test(line));
  const detail = redactUrlCredentials(lines.slice(0, 3).join(" | ")).slice(0, 360);
  return detail ? `${prefix} — ${detail}` : `${prefix} — git exited with code ${result.code ?? "?"}`;
}

/** Resolve the git timeout: explicit arg → CLASP_BASELINE_GIT_TIMEOUT_MS → 240s, clamped 10s–600s. */
function resolveGitTimeoutMs(override?: number): number {
  const fromEnv = Number(process.env[GIT_TIMEOUT_ENV]);
  const raw =
    typeof override === "number" && Number.isFinite(override) && override > 0
      ? override
      : Number.isFinite(fromEnv) && fromEnv > 0
        ? fromEnv
        : DEFAULT_GIT_TIMEOUT_MS;
  return Math.min(MAX_GIT_TIMEOUT_MS, Math.max(MIN_GIT_TIMEOUT_MS, Math.round(raw)));
}

/** A clone is "existing" when its work tree has a .git entry (directory, or file for worktrees). */
function isGitClone(cloneDir: string): boolean {
  try {
    if (!fs.statSync(cloneDir).isDirectory()) return false;
  } catch {
    return false;
  }
  return fs.existsSync(path.join(cloneDir, ".git"));
}

/** rm -rf that tolerates Windows file locks; only ever called on our own cache cloneDir. */
function removeDirSafe(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  } catch {
    // Best effort: cloneFresh() removes a leftover non-repo directory before retrying.
  }
}

/**
 * Effective corpus folder inside the clone: cloneDir itself for "", otherwise cloneDir/subdir.
 * Returns null when the subfolder does not exist as a directory or would escape cloneDir.
 */
function resolveSubdirPath(cloneDir: string, subdir: string): string | null {
  const root = path.resolve(cloneDir);
  if (!subdir) return root;
  const target = path.resolve(root, ...subdir.split("/"));
  const rel = path.relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  try {
    return fs.statSync(target).isDirectory() ? target : null;
  } catch {
    return null;
  }
}

/** Top-level entries of the clone (without .git), for "subfolder not found" diagnostics. */
function describeTopLevel(cloneDir: string, limit = 12): string {
  try {
    const entries = fs
      .readdirSync(cloneDir, { withFileTypes: true })
      .filter((entry) => entry.name !== ".git")
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) return "(empty)";
    const shown = entries.slice(0, limit).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    const more = entries.length > limit ? `, … (+${entries.length - limit} more)` : "";
    return `${shown.join(", ")}${more}`;
  } catch {
    return "(unable to list)";
  }
}

/** Sanitized, length-capped preview of a raw user value for an error message. */
function previewRaw(raw: unknown, cap = 60): string {
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return clean.length > cap ? `${clean.slice(0, cap)}…` : clean;
}

// ────────────────────────────────────────────────────────────────────────────── metadata

interface GitBaselineMeta {
  url: string;
  ref: string;
  subdir: string;
  commit: string;
  fetchedAt: string;
  path: string;
}

function readMetaFile(metaFile: string): GitBaselineMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Partial<GitBaselineMeta> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.url !== "string" || typeof parsed.ref !== "string" || typeof parsed.commit !== "string") return null;
    return {
      url: parsed.url,
      ref: parsed.ref,
      subdir: typeof parsed.subdir === "string" ? parsed.subdir : "",
      commit: parsed.commit,
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : "",
      path: typeof parsed.path === "string" ? parsed.path : "",
    };
  } catch {
    return null;
  }
}

function writeMetaFile(metaFile: string, meta: GitBaselineMeta): void {
  try {
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    const tmp = `${metaFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), "utf8");
    fs.renameSync(tmp, metaFile);
  } catch {
    // Metadata only carries fetchedAt/last-ref hints; failing to write it must not undo a good clone.
  }
}

// ──────────────────────────────────────────────────────────────────────────────── status

/** HEAD commit of a cached clone, read synchronously without network ("" when unreadable). */
function revParseHeadSync(cloneDir: string): string {
  try {
    const out = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 8_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: gitEnv(),
    });
    const sha = String(out || "").trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : "";
  } catch {
    return "";
  }
}

async function revParseHead(cloneDir: string, timeoutMs: number): Promise<string> {
  const res = await runGit(["-C", cloneDir, "rev-parse", "HEAD"], Math.min(timeoutMs, 15_000));
  const sha = res.ok ? res.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : "";
}

type CachedLookup =
  | { hit: true; info: GitBaselineInfo }
  | { hit: false; reason: "no-clone" | "no-meta" | "ref-mismatch" | "missing-subdir"; meta: GitBaselineMeta | null };

/**
 * Is there a usable cached clone for exactly this request (url + ref + subfolder)?
 * The cache is keyed by URL, so the checked-out ref is tracked in meta.json: a clone last
 * synced for a different ref is NOT a hit (serving it would silently show the wrong commit).
 */
function inspectCachedClone(url: string, ref: string, subdir: string, paths: GitBaselinePaths): CachedLookup {
  if (!isGitClone(paths.cloneDir)) return { hit: false, reason: "no-clone", meta: null };
  const meta = readMetaFile(paths.metaFile);
  if (!meta || meta.url !== url) return { hit: false, reason: "no-meta", meta: null };
  if (meta.ref !== ref) return { hit: false, reason: "ref-mismatch", meta };
  const effective = resolveSubdirPath(paths.cloneDir, subdir);
  if (!effective) return { hit: false, reason: "missing-subdir", meta };
  const commit = revParseHeadSync(paths.cloneDir) || meta.commit;
  return {
    hit: true,
    info: {
      url,
      ref,
      subdir,
      cloneDir: paths.cloneDir,
      path: effective,
      commit,
      fetchedAt: meta.fetchedAt,
      cached: true,
    },
  };
}

/** Human-readable explanation for a cache miss on a git baseline. */
function cacheMissMessage(
  lookup: Extract<CachedLookup, { hit: false }>,
  ref: string,
  subdir: string,
  cloneDir: string,
): string {
  if (lookup.reason === "no-clone") return BASELINE_NOT_CLONED_MESSAGE;
  if (lookup.reason === "no-meta") return "cached clone is missing its sync record — press SYNC REPO";
  if (lookup.reason === "ref-mismatch") {
    const haveThem = lookup.meta?.ref ? `ref "${lookup.meta.ref}"` : "the default branch";
    const commit = lookup.meta?.commit ? ` (commit ${lookup.meta.commit.slice(0, 8)})` : "";
    const want = ref ? `ref "${ref}"` : "the default branch";
    return `cached clone is at ${haveThem}${commit} — press SYNC REPO to switch to ${want}`;
  }
  return `cached clone has no subfolder "${subdir}" (top level: ${describeTopLevel(cloneDir)}) — press SYNC REPO`;
}

function invalidUrlMessage(cfg: BaselineSourceConfig): string {
  const raw = typeof cfg.baselineGitUrl === "string" ? cfg.baselineGitUrl.trim() : "";
  if (!raw) return "no git repository URL configured — enter https://host/owner/repo, git@host:owner/repo or owner/repo";
  // Never echo the raw value: it may embed a credential (https://user:token@host/repo).
  return "invalid git repository URL — use https://host/owner/repo, git@host:owner/repo or owner/repo";
}

function invalidRefMessage(raw: unknown): string {
  return `invalid git ref "${previewRaw(raw)}" — use a branch, tag or commit hash`;
}

function invalidSubdirMessage(raw: unknown): string {
  return `invalid git subfolder "${previewRaw(raw)}" — use a relative path inside the repository`;
}

/**
 * Current baseline status. Synchronous and offline: it only inspects the configured values and
 * the local cache. For a git source it never clones or fetches — press SYNC REPO (or let
 * DISTILL/estimate sync via resolveBaselineSource) for that.
 */
export function baselineStatus(cfg: BaselineSourceConfig): BaselineStatus {
  const config: BaselineSourceConfig = cfg && typeof cfg === "object" ? cfg : {};
  const source: BaselineSourceKind = config.baselineSource === "git" ? "git" : "local";

  if (source === "local") {
    const rawDir = typeof config.baselineDir === "string" ? config.baselineDir.trim() : "";
    const localDir = resolveBaselineDir(rawDir);
    return {
      ok: true,
      source,
      baselineDir: rawDir || null,
      exists: !!localDir,
      localDir,
      git: null,
    };
  }

  const rawUrl = config.baselineGitUrl;
  const url = normalizeGitRepoUrl(rawUrl);
  if (!url) {
    return {
      ok: false,
      source: "git",
      baselineDir: null,
      exists: false,
      localDir: null,
      git: null,
      error: invalidUrlMessage(config),
    };
  }
  const ref = normalizeGitRef(config.baselineGitRef);
  if (ref === null) {
    return {
      ok: false,
      source: "git",
      baselineDir: null,
      exists: false,
      localDir: null,
      git: null,
      error: invalidRefMessage(config.baselineGitRef),
    };
  }
  const subdir = normalizeGitSubdir(config.baselineGitSubdir);
  if (subdir === null) {
    return {
      ok: false,
      source: "git",
      baselineDir: null,
      exists: false,
      localDir: null,
      git: null,
      error: invalidSubdirMessage(config.baselineGitSubdir),
    };
  }

  const paths = gitBaselinePaths(url);
  const lookup = inspectCachedClone(url, ref, subdir, paths);
  if (lookup.hit) {
    return {
      ok: true,
      source: "git",
      baselineDir: lookup.info.path,
      exists: true,
      localDir: null,
      git: lookup.info,
    };
  }
  return {
    ok: true,
    source: "git",
    baselineDir: null,
    exists: false,
    localDir: null,
    git: {
      url,
      ref,
      subdir,
      cloneDir: paths.cloneDir,
      path: null,
      commit: "",
      fetchedAt: "",
      cached: false,
    },
    error: cacheMissMessage(lookup, ref, subdir, paths.cloneDir),
  };
}

// ──────────────────────────────────────────────────────────────────────────────── sync

export interface SyncGitBaselineInput {
  url: string;
  /** Branch, tag or commit SHA; "" / omitted = remote default branch. */
  ref?: string;
  /** Repo-relative subfolder to use as the corpus root; "" / omitted = repo root. */
  subdir?: string;
  /** false = never touch the network; serve the existing cache as-is. Default true. */
  fetch?: boolean;
  /** false = fail when a fetch/checkout fails instead of falling back to a matching cache. Default true. */
  allowStale?: boolean;
  /** Per-operation timeout override (clamped 10s–600s; default 240s / env override). */
  timeoutMs?: number;
}

export interface SyncGitBaselineResult {
  ok: boolean;
  cloneDir?: string;
  /** Effective corpus folder (cloneDir or cloneDir/subdir) — present when ok. */
  path?: string;
  commit?: string;
  fetchedAt?: string;
  warning?: string;
  error?: string;
  cached?: boolean;
}

type UpdateResult = { ok: true } | { ok: false; error: string };

/** Existing cache: point origin at the URL, fetch one commit for the ref, detach at FETCH_HEAD. */
async function updateExistingClone(url: string, ref: string, cloneDir: string, timeoutMs: number): Promise<UpdateResult> {
  // Best effort: a cache whose origin was edited/deleted still gets the configured remote back.
  await runGit(["-C", cloneDir, "remote", "set-url", "origin", url], timeoutMs);
  // `fetch origin HEAD` follows the remote's default branch; a named ref is fetched explicitly.
  // The ref was validated (no leading "-", [A-Za-z0-9._/-] only), so it cannot be read as an option.
  const target = ref || "HEAD";
  const fetched = await runGit(["-C", cloneDir, "fetch", "--depth", "1", "--no-tags", "origin", target], timeoutMs);
  if (!fetched.ok) {
    return {
      ok: false,
      error: summarizeGitFailure(
        fetched,
        ref ? `git fetch failed for ref "${ref}"` : "git fetch failed for the default branch",
        timeoutMs,
      ),
    };
  }
  const checkout = await runGit(["-C", cloneDir, "checkout", "--detach", "--force", "FETCH_HEAD"], timeoutMs);
  if (!checkout.ok) {
    return { ok: false, error: summarizeGitFailure(checkout, "git checkout failed", timeoutMs) };
  }
  return { ok: true };
}

/**
 * Fresh shallow clone into cloneDir. Tries `--branch <ref>` first. A commit SHA is not a clone
 * target, so when the ref looks like a SHA and that fails, the default branch is cloned and the
 * commit is fetched by SHA (`fetch --depth 1 origin <sha>` + `checkout --detach FETCH_HEAD`);
 * if the requested commit IS the default HEAD, the default clone already satisfies it.
 * A failed clone never leaves a partial cloneDir behind.
 */
async function cloneFresh(
  url: string,
  ref: string,
  cloneDir: string,
  timeoutMs: number,
): Promise<{ ok: boolean; error?: string }> {
  // A crash or kill mid-clone can leave a partial directory; git clone refuses a non-empty target.
  if (fs.existsSync(cloneDir)) {
    if (isGitClone(cloneDir)) return { ok: true };
    removeDirSafe(cloneDir);
  }
  const baseArgs = ["clone", "--depth", "1", "--no-tags", "--single-branch"];
  const primary = await runGit([...baseArgs, ...(ref ? ["--branch", ref] : []), "--", url, cloneDir], timeoutMs);
  if (primary.ok && isGitClone(cloneDir)) return { ok: true };
  const primaryError = summarizeGitFailure(
    primary,
    ref ? `git clone failed for ref "${ref}"` : "git clone failed",
    timeoutMs,
  );
  removeDirSafe(cloneDir);

  if (!ref || !looksLikeCommitSha(ref)) {
    return { ok: false, error: primaryError };
  }

  // Commit-SHA ref: clone the default branch, then fetch the exact commit.
  const fallback = await runGit([...baseArgs, "--", url, cloneDir], timeoutMs);
  if (!fallback.ok || !isGitClone(cloneDir)) {
    removeDirSafe(cloneDir);
    return { ok: false, error: summarizeGitFailure(fallback, "git clone failed", timeoutMs) };
  }
  const head = await revParseHead(cloneDir, timeoutMs);
  const wanted = ref.toLowerCase();
  if (head && (head.toLowerCase() === wanted || (wanted.length >= 7 && head.toLowerCase().startsWith(wanted)))) {
    return { ok: true };
  }
  const fetched = await runGit(["-C", cloneDir, "fetch", "--depth", "1", "--no-tags", "origin", ref], timeoutMs);
  if (!fetched.ok) {
    removeDirSafe(cloneDir);
    return {
      ok: false,
      error: summarizeGitFailure(
        fetched,
        `could not fetch commit ${ref} (it may not be reachable from the default branch, or the server does not allow fetching a raw commit)`,
        timeoutMs,
      ),
    };
  }
  const checkout = await runGit(["-C", cloneDir, "checkout", "--detach", "--force", "FETCH_HEAD"], timeoutMs);
  if (!checkout.ok) {
    removeDirSafe(cloneDir);
    return { ok: false, error: summarizeGitFailure(checkout, `could not check out commit ${ref}`, timeoutMs) };
  }
  return { ok: true };
}

/** Serializes async tasks per key (cache dir) within this process, keeping FIFO order. */
const syncLocks = new Map<string, Promise<unknown>>();

function withSyncLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = syncLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  syncLocks.set(key, run);
  return run.finally(() => {
    if (syncLocks.get(key) === run) syncLocks.delete(key);
  });
}

/**
 * Clone or refresh the git baseline cache and return the effective corpus path.
 *
 *   - fresh URL: `git clone --depth 1 --no-tags --single-branch [--branch ref] -- <url> <cloneDir>`
 *     (SHA refs fall back to default clone + `fetch --depth 1 origin <sha>` + detached checkout);
 *   - existing clone: `remote set-url origin <url>` (best effort), `fetch --depth 1 --no-tags
 *     origin <ref||HEAD>`, `checkout --detach --force FETCH_HEAD`; then `rev-parse HEAD` and
 *     meta.json { url, ref, subdir, commit, fetchedAt, path } are written;
 *   - fetch/checkout failure with allowStale !== false: when the cache holds the REQUESTED ref
 *     (meta.url/meta.ref match) and a valid subfolder, return ok:true, cached:true + warning;
 *     otherwise fail with the git error (a different cached ref is never silently served);
 *   - fetch:false: serve the existing cache as-is (warn when it holds another ref), no network;
 *   - a missing subfolder is an error that names the clone's top-level entries. When the ref
 *     changed, the cache is detached back to the last good commit and meta.json is left intact
 *     (a failed ref/subfolder change never breaks a previously working baseline); a same-ref
 *     subfolder miss or a fresh clone with a bad subfolder records the real state so status
 *     reports the missing subfolder instead of a stale ref or a missing clone;
 *   - a failed fresh clone removes its partial cloneDir.
 *
 * Never fetches submodules and never uses a shell.
 */
export async function syncGitBaseline(input: SyncGitBaselineInput): Promise<SyncGitBaselineResult> {
  const request: SyncGitBaselineInput = input && typeof input === "object" ? input : ({} as SyncGitBaselineInput);
  const url = normalizeGitRepoUrl(request.url);
  if (!url) {
    return {
      ok: false,
      error:
        typeof request.url === "string" && request.url.trim()
          ? "invalid git repository URL — use https://host/owner/repo, git@host:owner/repo or owner/repo"
          : "no git repository URL given",
    };
  }
  const ref = normalizeGitRef(request.ref);
  if (ref === null) return { ok: false, error: invalidRefMessage(request.ref) };
  const subdir = normalizeGitSubdir(request.subdir);
  if (subdir === null) return { ok: false, error: invalidSubdirMessage(request.subdir) };

  const paths = gitBaselinePaths(url);
  // One sync at a time per cache directory. Two RPCs (e.g. ESTIMATE cloning a repo while SYNC
  // REPO is pressed) must not clone into — or clean up — the same cloneDir concurrently.
  return withSyncLock(paths.cacheDir, () => syncGitBaselineLocked(request, url, ref, subdir, paths));
}

/** The body of syncGitBaseline; runs inside the per-cache-dir lock with validated input. */
async function syncGitBaselineLocked(
  request: SyncGitBaselineInput,
  url: string,
  ref: string,
  subdir: string,
  paths: GitBaselinePaths,
): Promise<SyncGitBaselineResult> {
  const doFetch = request.fetch !== false;
  const allowStale = request.allowStale !== false;
  const timeoutMs = resolveGitTimeoutMs(request.timeoutMs);
  const { cloneDir, metaFile } = paths;

  // fetch:false — the caller explicitly asked for no network: use the cache as-is.
  if (!doFetch) {
    if (!isGitClone(cloneDir)) {
      return { ok: false, cloneDir, error: BASELINE_NOT_CLONED_MESSAGE };
    }
    const effective = resolveSubdirPath(cloneDir, subdir);
    if (!effective) {
      return {
        ok: false,
        cloneDir,
        error: `subfolder "${subdir}" not found in the cached repository (top level: ${describeTopLevel(cloneDir)})`,
      };
    }
    const meta = readMetaFile(metaFile);
    const commit = (await revParseHead(cloneDir, timeoutMs)) || meta?.commit || "";
    const fetchedAt = meta?.fetchedAt || "";
    const warning =
      meta && meta.ref !== ref
        ? `using the cached clone fetched for ${meta.ref ? `ref "${meta.ref}"` : "the default branch"} (fetch disabled)`
        : undefined;
    return {
      ok: true,
      cloneDir,
      path: effective,
      commit,
      fetchedAt,
      cached: true,
      ...(warning ? { warning } : {}),
    };
  }

  // Existing cache → fetch the requested ref and detach at it.
  if (isGitClone(cloneDir)) {
    const meta = readMetaFile(metaFile);
    const update = await updateExistingClone(url, ref, cloneDir, timeoutMs);
    if (update.ok) {
      const effective = resolveSubdirPath(cloneDir, subdir);
      if (!effective) {
        // The fetch+checkout succeeded but the requested subfolder is not in this tree.
        const topLevel = describeTopLevel(cloneDir);
        const missingError = `subfolder "${subdir}" not found in the cloned repository (top level: ${topLevel})`;
        const sameRefAsCache = !!meta && meta.url === url && meta.ref === ref;
        // A failed ref/subdir change must not replace a previously working cache: when the ref
        // changed and we know the last good commit, detach back to it and keep meta as it was.
        if (!sameRefAsCache && meta && meta.url === url && /^[0-9a-f]{7,64}$/i.test(meta.commit)) {
          const rollback = await runGit(["-C", cloneDir, "checkout", "--detach", "--force", meta.commit], timeoutMs);
          if (rollback.ok) {
            return {
              ok: false,
              cloneDir,
              error: `${missingError} — kept the previously cached commit ${meta.commit.slice(0, 8)}`,
            };
          }
        }
        // Same ref (only the subfolder is wrong) or no rollback target: HEAD now really is at the
        // requested ref, so record that — never leave meta claiming a ref the tree is not on.
        if (!sameRefAsCache) {
          const commit = await revParseHead(cloneDir, timeoutMs);
          if (commit) writeMetaFile(metaFile, { url, ref, subdir, commit, fetchedAt: new Date().toISOString(), path: "" });
        }
        return { ok: false, cloneDir, error: missingError };
      }
      const commit = await revParseHead(cloneDir, timeoutMs);
      if (!commit) {
        return { ok: false, cloneDir, error: "the repository was fetched but its HEAD commit could not be read" };
      }
      const fetchedAt = new Date().toISOString();
      writeMetaFile(metaFile, { url, ref, subdir, commit, fetchedAt, path: effective });
      return { ok: true, cloneDir, path: effective, commit, fetchedAt, cached: false };
    }

    // Fetch/checkout failed: serve the cache ONLY when it holds exactly the requested ref.
    const metaMatchesRequest = !!meta && meta.url === url && meta.ref === ref;
    if (allowStale && metaMatchesRequest) {
      const effective = resolveSubdirPath(cloneDir, subdir);
      if (effective) {
        const commit = (await revParseHead(cloneDir, timeoutMs)) || meta.commit;
        return {
          ok: true,
          cloneDir,
          path: effective,
          commit,
          fetchedAt: meta.fetchedAt,
          cached: true,
          warning: `using the cached clone — ${update.error}`,
        };
      }
    }
    const have = meta?.ref ? `ref "${meta.ref}"` : "the default branch";
    const want = ref ? `ref "${ref}"` : "the default branch";
    const mismatchNote =
      meta && meta.url === url && meta.ref !== ref
        ? ` — the cached clone is at ${have}, not ${want} (press SYNC REPO when the repository is reachable)`
        : "";
    return { ok: false, cloneDir, error: `${update.error}${mismatchNote}` };
  }

  // No cache yet → fresh shallow clone.
  try {
    fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
  } catch (error) {
    return {
      ok: false,
      cloneDir,
      error: `could not create the baseline cache folder — ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const cloned = await cloneFresh(url, ref, cloneDir, timeoutMs);
  if (!cloned.ok) return { ok: false, cloneDir, error: cloned.error || "git clone failed" };
  const effective = resolveSubdirPath(cloneDir, subdir);
  if (!effective) {
    const error = `subfolder "${subdir}" not found in the cloned repository (top level: ${describeTopLevel(cloneDir)})`;
    // Record what was actually cloned (path "") so status explains the missing subfolder
    // instead of claiming the cache has no sync record.
    const headCommit = await revParseHead(cloneDir, timeoutMs);
    if (headCommit) {
      writeMetaFile(metaFile, { url, ref, subdir, commit: headCommit, fetchedAt: new Date().toISOString(), path: "" });
    }
    return { ok: false, cloneDir, error };
  }
  const commit = await revParseHead(cloneDir, timeoutMs);
  if (!commit) {
    return { ok: false, cloneDir, error: "the repository was cloned but its HEAD commit could not be read" };
  }
  const fetchedAt = new Date().toISOString();
  writeMetaFile(metaFile, { url, ref, subdir, commit, fetchedAt, path: effective });
  return { ok: true, cloneDir, path: effective, commit, fetchedAt, cached: false };
}

// ───────────────────────────────────────────────────────────────────────────── resolve

export interface ResolveBaselineSourceOptions {
  /**
   * never     — cache only, no network (baselineStatus has the same rule);
   * if-missing — cached clone if it holds the configured ref, otherwise sync (default);
   * always    — sync before use (fetch the current ref; falls back to a matching cache on failure).
   */
  sync?: "never" | "if-missing" | "always";
  timeoutMs?: number;
}

export interface ResolvedBaselineSource {
  ok: boolean;
  source: BaselineSourceKind;
  /** Effective local corpus folder; "" when not resolved (check `ok`). */
  path: string;
  commit?: string;
  warning?: string;
  error?: string;
  git?: GitBaselineInfo | null;
}

/**
 * Resolve the configured baseline to a local corpus folder for DISTILL / the size estimate.
 * Local source → resolveBaselineDir(cfg.baselineDir). Git source → the cached clone (or its
 * subfolder), syncing first according to opts.sync (see ResolveBaselineSourceOptions).
 * `path` is always a string ("") so callers can pass it straight to config/paths; `ok` says
 * whether it is usable.
 */
export async function resolveBaselineSource(
  cfg: BaselineSourceConfig,
  opts: ResolveBaselineSourceOptions = {},
): Promise<ResolvedBaselineSource> {
  const config: BaselineSourceConfig = cfg && typeof cfg === "object" ? cfg : {};
  const source: BaselineSourceKind = config.baselineSource === "git" ? "git" : "local";

  if (source === "local") {
    const rawDir = typeof config.baselineDir === "string" ? config.baselineDir.trim() : "";
    const localDir = resolveBaselineDir(rawDir);
    if (!localDir) {
      return {
        ok: false,
        source,
        path: "",
        git: null,
        error: rawDir ? `baseline folder not found: ${rawDir}` : "no baseline folder configured",
      };
    }
    return { ok: true, source, path: localDir, git: null };
  }

  const status = baselineStatus(config);
  if (!status.ok || !status.git) {
    return {
      ok: false,
      source: "git",
      path: "",
      git: status.git,
      error: status.error || "invalid git baseline configuration",
    };
  }
  const { url, ref, subdir } = status.git;
  const mode: "never" | "if-missing" | "always" =
    opts?.sync === "never" || opts?.sync === "always" ? opts.sync : "if-missing";

  if (mode === "never") {
    if (status.exists && status.git.path) {
      return {
        ok: true,
        source: "git",
        path: status.git.path,
        commit: status.git.commit,
        git: status.git,
      };
    }
    return {
      ok: false,
      source: "git",
      path: "",
      error: status.error || BASELINE_NOT_CLONED_MESSAGE,
      git: status.git,
    };
  }
  if (mode === "if-missing" && status.exists && status.git.path) {
    return {
      ok: true,
      source: "git",
      path: status.git.path,
      commit: status.git.commit,
      git: status.git,
    };
  }

  const synced = await syncGitBaseline({
    url,
    ref,
    subdir,
    // `always` is called from DISTILL/SYNC REPO: a transient offline state must not destroy a
    // cache that already matches the requested ref.
    allowStale: true,
    timeoutMs: opts?.timeoutMs,
  });
  const git: GitBaselineInfo = {
    url,
    ref,
    subdir,
    cloneDir: synced.cloneDir || gitBaselinePaths(url).cloneDir,
    path: synced.ok && synced.path ? synced.path : null,
    commit: synced.commit || "",
    fetchedAt: synced.fetchedAt || "",
    cached: synced.cached === true,
    ...(synced.warning ? { warning: synced.warning } : {}),
    ...(synced.error ? { error: synced.error } : {}),
  };
  if (!synced.ok || !synced.path) {
    return {
      ok: false,
      source: "git",
      path: "",
      ...(synced.warning ? { warning: synced.warning } : {}),
      error: synced.error || "baseline repository sync failed",
      git,
    };
  }
  return {
    ok: true,
    source: "git",
    path: synced.path,
    commit: synced.commit,
    ...(synced.warning ? { warning: synced.warning } : {}),
    git,
  };
}

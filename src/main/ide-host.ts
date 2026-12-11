// IDE mode backend — main-process services behind `window.clasp.ideRpc`.
//
// One `IdeHost` instance is owned by EngineHost (src/main/engine-host.ts) and
// exposes `handle(method, params)` for the RPC surface in
// docs/IDE-MODE-CONTRACT.md §7, plus push events (`fs`, `git`, `terminal:*`,
// `watch`) through the injected `emit` sink (§9).
//
// Checkpoint RPCs (IDE extension, same `handle` dispatch, contract §7 style):
//   ideCheckpoints        — list per-run shadow checkpoint journals
//   ideCheckpointEntry    — saved pre-run bytes of one journaled path
//   ideRestoreCheckpoint  — safety-snapshot, then roll a run's file tools back
//   (backed by src/core/tools/checkpoints.ts; never touches .git)
//
// Design rules:
//   * every renderer path is a workspace-relative POSIX string, root-clamped;
//   * mutating operations are refused inside `.git` and `.clasp/checkpoints`;
//   * nothing here may crash the main process — failures become thrown Errors
//     with readable messages (EngineHost maps them to `{ ok: false, error }`);
//   * all expensive work (watcher, file index, terminals) is lazy.
//
// This module must stay usable from plain Node (`node` probe requires
// dist/main/ide-host.js), so Electron is only required lazily for revealPath.

import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "child_process";
import { CheckpointStore, type JournalEntry } from "../core/tools/checkpoints";

/** Event payloads pushed to the renderer through `clasp:ide-event`. */
export type IdeEventPayload = Record<string, unknown>;

export interface IdeHostOptions {
  /** Current workspace root (absolute). Returns "" when none is open. */
  getRoot: () => string;
  /** Push an event to the renderer; a no-op sink is fine in headless mode. */
  emit: (event: IdeEventPayload) => void;
}

type IdeParams = Record<string, unknown>;

interface ResolvedTarget {
  /** Absolute path inside the workspace root. */
  abs: string;
  /** Workspace-relative POSIX path ("" for the root itself). */
  rel: string;
}

interface GitStatusEntry {
  path: string;
  index: string;
  worktree: string;
  status: string;
  staged: boolean;
  origPath?: string;
}

interface GitStatusResult {
  isRepo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  files: GitStatusEntry[];
  error?: string;
}

interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface SearchMatch {
  line: number;
  col: number;
  lineText: string;
  start: number;
  end: number;
}

interface SearchFileResult {
  path: string;
  matches: SearchMatch[];
}

interface SearchResult {
  results: SearchFileResult[];
  totalMatches: number;
  files: number;
  truncated: boolean;
  engine: "rg" | "js";
}

interface SearchOptions {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  include: string;
  exclude: string;
  maxResults: number;
}

/** One JSON line of `rg --json` output (only the fields we consume). */
interface RgJsonLine {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: Array<{ start?: number; end?: number }>;
  };
}

interface CheckpointFileInfo {
  path: string;
  existed: boolean;
  seq: number;
  time: number;
}

interface CheckpointSummary {
  runId: string;
  updatedAt: number;
  fileCount: number;
  restoreCount: number;
  createCount: number;
  bytes: number;
  restorable: boolean;
  files: CheckpointFileInfo[];
}

interface TerminalSession {
  id: string;
  child: ChildProcessWithoutNullStreams;
  shell: string;
  cwd: string;
  running: boolean;
  commandId: string | null;
  token: string | null;
  stdoutBuf: string;
  outputBytes: number;
  truncated: boolean;
  seq: number;
}

// --- constants ---------------------------------------------------------------

const IDE_VERSION = 1;

/** Default ignore set (§9). Compared case-insensitively. */
const IGNORE_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "release",
  "dist",
  "dist-lead",
  "_dist",
  "build",
  "coverage",
  ".clasp",
  ".next",
  "target",
  "obj",
  "bin",
  "vendor",
]);

/** CLASP-owned per-project state (`.clasp/…`). The IDE filters it out of the
 *  source-control view: sessions/repomap/environment bookkeeping is not the
 *  user's change. */
const CLASP_STATE_DIR = ".clasp";

function isClaspOwnState(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return norm === CLASP_STATE_DIR || norm.startsWith(`${CLASP_STATE_DIR}/`);
}

const WATCH_DEBOUNCE_MS = 140;const WATCH_RESTART_MS = 1500;
const MAX_LIST_ENTRIES = 5000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_BYTES = 12 * 1024 * 1024;
const RG_TIMEOUT_MS = 8000;
const RG_MAX_PER_FILE = 1000;
const MAX_SEARCH_RESULTS = 5000;
const JS_SEARCH_FILE_BUDGET = 2000;
const JS_SEARCH_MAX_MATCHES = 500;
const JS_SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
const FILE_INDEX_LIMIT = 20000;
const GIT_TIMEOUT_MS = 15000;
const MAX_TERMINALS = 4;
const TERMINAL_OUTPUT_CAP = 2 * 1024 * 1024;
const TERMINAL_SPAWN_TIMEOUT_MS = 5000;
/** Maximum checkpoint runs returned by ideCheckpoints (newest first). */
const CHECKPOINT_LIST_LIMIT = 50;
/** Text read cap for one saved pre-run version in ideCheckpointEntry. */
const CHECKPOINT_ENTRY_MAX_BYTES = 256 * 1024;

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ...IMAGE_MIME,
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

// --- small helpers -----------------------------------------------------------

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isEnoent(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || /ENOENT|not found/i.test(errorMessage(err));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

function normalizeRel(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function basenamePosix(rel: string): string {
  const idx = rel.lastIndexOf("/");
  return idx >= 0 ? rel.slice(idx + 1) : rel;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Minimal glob → RegExp (** across separators, * within one segment, ? one char). */
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`, "i");
}

/** Compile a comma/space separated include-or-exclude glob list. */
function globTokens(raw: string): string[] {
  const out: string[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    let glob = token.trim();
    if (!glob) continue;
    if (glob.startsWith("!")) glob = glob.slice(1);
    if (!glob) continue;
    if (!glob.includes("/")) glob = `**/${glob}`;
    out.push(glob);
  }
  return out;
}

function compileGlobs(raw: string): RegExp[] {
  const out: RegExp[] = [];
  for (const glob of globTokens(raw)) {
    try {
      out.push(globToRegExp(glob));
    } catch {
      /* an unparsable glob must not kill the search */
    }
  }
  return out;
}

function matchesAny(rel: string, matchers: readonly RegExp[]): boolean {
  for (const re of matchers) if (re.test(rel)) return true;
  return false;
}

/** rg reports byte offsets; the editor needs UTF-16 string indices. */
function byteToCharIndex(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const buf = Buffer.from(text, "utf8");
  if (byteOffset >= buf.length) return text.length;
  return buf.subarray(0, byteOffset).toString("utf8").length;
}

function looksBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function fuzzyScore(rel: string, rawQuery: string): number | null {
  const query = rawQuery.toLowerCase();
  if (!query) return 0;
  const relLower = rel.toLowerCase();
  const nameLower = basenamePosix(rel).toLowerCase();
  const isBoundary = (index: number): boolean => {
    if (index <= 0) return true;
    const prev = relLower[index - 1];
    return prev === "/" || prev === "-" || prev === "_" || prev === "." || prev === " ";
  };
  const nameAt = nameLower.indexOf(query);
  if (nameAt === 0) return 10000 - rel.length;
  if (nameAt > 0) return 8000 - nameAt - rel.length;
  const pathAt = relLower.indexOf(query);
  if (pathAt >= 0) return (isBoundary(pathAt) ? 6000 : 5000) - pathAt - rel.length / 4;
  // Subsequence match with a bonus for consecutive runs and word boundaries.
  let cursor = 0;
  let score = 0;
  let streak = 0;
  let first = -1;
  for (let qi = 0; qi < query.length; qi++) {
    let found = -1;
    for (let i = cursor; i < relLower.length; i++) {
      if (relLower[i] === query[qi]) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    if (first < 0) first = found;
    if (found === cursor) streak++;
    else streak = 0;
    score += 10 + streak * 5 + (isBoundary(found) ? 8 : 0);
    cursor = found + 1;
  }
  return 2000 + score - first * 2 - rel.length / 8;
}

function shellSpec(): { command: string; args: string[]; label: string } {
  if (process.platform === "win32") {
    const bases = [process.env.ProgramFiles, process.env.ProgramW6432, "C:\\Program Files"].filter(
      (base): base is string => typeof base === "string" && base.length > 0,
    );
    for (const base of bases) {
      const pwsh = path.join(base, "PowerShell", "7", "pwsh.exe");
      try {
        if (fs.existsSync(pwsh)) {
          return {
            command: pwsh,
            args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"],
            label: "pwsh.exe",
          };
        }
      } catch {
        /* keep looking */
      }
    }
    return {
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"],
      label: "powershell.exe",
    };
  }
  const shell = process.env.SHELL || "/bin/bash";
  return { command: shell, args: ["-s"], label: path.basename(shell) || "sh" };
}

function shellEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TERM: "dumb",
    PAGER: "cat",
    GIT_PAGER: "cat",
    CLASP_IDE_TERM: "1",
  };
}

// --- IdeHost ----------------------------------------------------------------

export class IdeHost {
  private readonly getRoot: () => string;
  private readonly emit: (event: IdeEventPayload) => void;

  /** Cache of the real (symlink-resolved) workspace root. */
  private rootCache: { root: string; real: string } | null = null;

  private watcher: fs.FSWatcher | null = null;
  private watcherRoot = "";
  private watchWanted = false;
  private watchRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchDebounce: ReturnType<typeof setTimeout> | null = null;
  private pendingChanges = new Map<string, "add" | "change" | "unlink">();
  private pendingGitReason = "";

  private fileIndex: { root: string; files: string[] } | null = null;

  private terminals = new Map<string, TerminalSession>();
  private termSeq = 0;

  constructor(options: IdeHostOptions) {
    this.getRoot = options.getRoot;
    this.emit = options.emit;
  }

  // --- public surface -------------------------------------------------------

  /** Dispatch one IDE RPC. Throws readable Errors for bad input/failures. */
  async handle(method: string, params: IdeParams = {}): Promise<unknown> {
    const name = typeof method === "string" ? method : "";
    const p: IdeParams = params && typeof params === "object" ? params : {};
    switch (name) {
      case "ping":
        return this.ping();
      case "workspace":
        return this.workspace();
      case "listDir":
        return this.listDir(p);
      case "readFile":
        return this.readFile(p);
      case "writeFile":
        return this.writeFile(p);
      case "createFile":
        return this.createFile(p);
      case "createDir":
        return this.createDir(p);
      case "rename":
        return this.renameEntry(p);
      case "delete":
        return this.deleteEntry(p);
      case "stat":
        return this.statEntry(p);
      case "revealPath":
        return this.revealPath(p);
      case "search":
        return this.search(p);
      case "searchFiles":
        return this.searchFiles(p);
      case "gitStatus":
        return this.gitStatus();
      case "gitDiff":
        return this.gitDiff(p);
      case "gitStage":
        return this.gitStage(p);
      case "gitUnstage":
        return this.gitUnstage(p);
      case "gitDiscard":
        return this.gitDiscard(p);
      case "gitCommit":
        return this.gitCommit(p);
      case "gitLog":
        return this.gitLog(p);
      case "gitBranches":
        return this.gitBranches();
      case "gitCheckout":
        return this.gitCheckout(p);
      case "gitInit":
        return this.gitInit();
      case "terminalStart":
        return this.terminalStart(p);
      case "terminalExec":
        return this.terminalExec(p);
      case "terminalKill":
        return this.terminalKill(p);
      case "watch":
        return this.watchRpc(p);
      case "ideCheckpoints":
        return this.ideCheckpoints();
      case "ideCheckpointEntry":
        return this.ideCheckpointEntry(p);
      case "ideRestoreCheckpoint":
        return this.ideRestoreCheckpoint(p);
      case "workspaceChanges":
        return this.workspaceChanges();
      case "fileDiff":
        return this.fileDiff(p);
      default:
        throw new Error(`unknown IDE method "${name}"`);
    }
  }

  /** The workspace root changed: move the watcher and drop path-derived caches. */
  rootChanged(): void {
    const wasWanted = this.watchWanted;
    this.stopWatcher(false);
    this.rootCache = null;
    this.fileIndex = null;
    if (wasWanted) this.startWatcher();
  }

  /** Kill watchers and terminal children. Safe to call repeatedly. */
  dispose(): void {
    this.watchWanted = false;
    this.stopWatcher(false);
    if (this.watchRetryTimer) {
      clearTimeout(this.watchRetryTimer);
      this.watchRetryTimer = null;
    }
    for (const session of Array.from(this.terminals.values())) {
      this.terminals.delete(session.id);
      this.sendEvent({ type: "terminal:exit", id: session.id, code: null });
      this.killChildTree(session.child);
    }
    this.terminals.clear();
  }

  // --- root / path clamping --------------------------------------------------

  private safeRoot(): string {
    try {
      const raw = String(this.getRoot() ?? "").trim();
      if (!raw) return "";
      return path.resolve(raw);
    } catch {
      return "";
    }
  }

  private requireRoot(): string {
    const root = this.safeRoot();
    if (!root) throw new Error("no workspace root is open");
    return root;
  }

  private realRoot(root: string): string {
    if (this.rootCache && this.rootCache.root === root) return this.rootCache.real;
    let real = root;
    try {
      real = fs.realpathSync.native(root);
    } catch {
      try {
        real = fs.realpathSync(root);
      } catch {
        real = root;
      }
    }
    if (process.platform === "win32" && real.startsWith("\\\\?\\")) real = real.slice(4);
    this.rootCache = { root, real };
    return real;
  }

  /**
   * Resolve a renderer-supplied workspace-relative path. Rejects absolute
   * paths, NUL bytes, traversal, and (for writes) `.git` / `.clasp/checkpoints`.
   */
  private resolveRel(
    value: unknown,
    opts: { allowRoot?: boolean; forWrite?: boolean; label?: string } = {},
  ): ResolvedTarget {
    const root = this.requireRoot();
    const label = opts.label ?? "path";
    const raw = typeof value === "string" ? value : "";
    if (!raw) {
      if (opts.allowRoot) return { abs: root, rel: "" };
      throw new Error(`${label} is required`);
    }
    if (raw.includes("\0")) throw new Error(`${label} contains a NUL byte`);
    const slashed = raw.replace(/\\/g, "/");
    if (slashed.startsWith("/")) throw new Error(`${label} must be workspace-relative: ${raw}`);
    if (/^[A-Za-z]:/.test(slashed)) throw new Error(`${label} must be workspace-relative: ${raw}`);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) throw new Error(`${label} must be workspace-relative: ${raw}`);
    const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.some((part) => part === "..")) {
      throw new Error(`${label} escapes the workspace root: ${raw}`);
    }
    if (!opts.allowRoot && parts.length === 0) throw new Error(`${label} must not be the workspace root`);
    const rel = parts.join("/");
    const abs = parts.length ? path.join(root, ...parts) : root;
    const bound = root.endsWith(path.sep) ? root : root + path.sep;
    if (abs !== root && !abs.startsWith(bound)) {
      throw new Error(`${label} escapes the workspace root: ${raw}`);
    }
    if (opts.forWrite) this.assertWritableRel(rel);
    return { abs, rel };
  }

  private assertWritableRel(rel: string): void {
    const segments = rel.toLowerCase().split("/");
    if (segments[0] === ".git") throw new Error("writing inside .git is not allowed");
    if (segments[0] === ".clasp" && segments[1] === "checkpoints") {
      throw new Error("writing inside .clasp/checkpoints is not allowed");
    }
  }

  /** Best-effort symlink escape guard: realpath the nearest existing ancestor. */
  private assertRealInsideRoot(abs: string): void {
    const root = this.requireRoot();
    const realRoot = this.realRoot(root);
    const bound = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    let probe = abs;
    for (let depth = 0; depth < 64; depth++) {
      let exists = false;
      try {
        exists = fs.existsSync(probe);
      } catch {
        exists = false;
      }
      if (exists) {
        let real = probe;
        try {
          real = fs.realpathSync.native(probe);
        } catch {
          try {
            real = fs.realpathSync(probe);
          } catch {
            real = probe;
          }
        }
        if (process.platform === "win32" && real.startsWith("\\\\?\\")) real = real.slice(4);
        if (real !== realRoot && !real.startsWith(bound)) {
          throw new Error("path escapes the workspace root through a symlink");
        }
        return;
      }
      const parent = path.dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }

  private resolveReadTarget(
    value: unknown,
    opts: { allowRoot?: boolean; label?: string } = {},
  ): ResolvedTarget {
    const target = this.resolveRel(value, opts);
    this.assertRealInsideRoot(target.abs);
    return target;
  }

  private resolveWriteTarget(
    value: unknown,
    opts: { allowRoot?: boolean; label?: string } = {},
  ): ResolvedTarget {
    const target = this.resolveRel(value, { ...opts, forWrite: true });
    this.assertRealInsideRoot(target.abs);
    return target;
  }

  private requirePaths(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error("paths must be a non-empty array");
    }
    const out: string[] = [];
    for (const raw of value) {
      const target = this.resolveRel(raw, { label: "path" });
      if (!target.rel) throw new Error("path must not be the workspace root");
      this.assertRealInsideRoot(target.abs);
      out.push(target.rel);
    }
    return out;
  }

  // --- basic RPCs -----------------------------------------------------------

  private ping(): unknown {
    return { ok: true, version: IDE_VERSION, root: this.safeRoot() };
  }

  private workspace(): unknown {
    this.lazyStartWatcher();
    const root = this.safeRoot();
    return { root, name: root ? path.basename(root) || root : "" };
  }

  // --- directory listing ----------------------------------------------------

  private async listDir(p: IdeParams): Promise<unknown> {
    this.lazyStartWatcher();
    const dir = this.resolveReadTarget(p.dir === undefined ? "" : p.dir, {
      allowRoot: true,
      label: "dir",
    });
    const showHidden = p.showHidden === true;
    const includeIgnored = p.includeIgnored === true;
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(dir.abs, { withFileTypes: true });
    } catch (err) {
      throw new Error(`cannot list ${dir.rel || "."}: ${errorMessage(err)}`);
    }
    const visible = dirents.filter((entry) => {
      if (!showHidden && entry.name.startsWith(".")) return false;
      if (!includeIgnored && entry.isDirectory() && IGNORE_DIRS.has(entry.name.toLowerCase())) {
        return false;
      }
      return true;
    });
    const truncated = visible.length > MAX_LIST_ENTRIES;
    const limited = visible.slice(0, MAX_LIST_ENTRIES);
    const entries = await Promise.all(
      limited.map(async (entry) => {
        const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
        let size = 0;
        let mtimeMs = 0;
        let kind: "dir" | "file" = entry.isDirectory() ? "dir" : "file";
        try {
          const stat = await fsp.stat(path.join(dir.abs, entry.name));
          size = stat.size;
          mtimeMs = stat.mtimeMs;
          kind = stat.isDirectory() ? "dir" : "file";
        } catch {
          /* broken symlink / raced deletion: report the dirent kind with zeros */
        }
        return { name: entry.name, path: rel, kind, size, mtimeMs };
      }),
    );
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return { entries, truncated };
  }

  // --- file read / write ----------------------------------------------------

  private async readFile(p: IdeParams): Promise<unknown> {
    const file = this.resolveReadTarget(p.path, { label: "path" });
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(file.abs);
    } catch (err) {
      throw new Error(`cannot read ${file.rel}: ${errorMessage(err)}`);
    }
    if (stat.isDirectory()) throw new Error(`cannot read a directory: ${file.rel}`);
    const size = stat.size;
    const mtimeMs = stat.mtimeMs;
    const ext = path.extname(file.abs).toLowerCase();
    const imageMime = IMAGE_MIME[ext];
    if (imageMime) {
      if (size > MAX_BINARY_BYTES) return { path: file.rel, tooLarge: true, size };
      const buffer = await fsp.readFile(file.abs);
      return {
        path: file.rel,
        binary: true,
        mime: imageMime,
        dataUrl: `data:${imageMime};base64,${buffer.toString("base64")}`,
        size: buffer.length,
      };
    }
    if (size > MAX_TEXT_BYTES) return { path: file.rel, tooLarge: true, size };
    const buffer = await fsp.readFile(file.abs);
    if (looksBinary(buffer)) {
      const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
      return {
        path: file.rel,
        binary: true,
        mime,
        dataUrl: `data:${mime};base64,${buffer.toString("base64")}`,
        size: buffer.length,
      };
    }
    // Preserve a UTF-8 BOM char in the returned text (editor writes it back).
    return { path: file.rel, text: buffer.toString("utf8"), size: buffer.length, mtimeMs };
  }

  private async writeFile(p: IdeParams): Promise<unknown> {
    const file = this.resolveWriteTarget(p.path, { label: "path" });
    if (typeof p.text !== "string") throw new Error("text must be a string");
    const text = p.text;
    let expected: number | null = null;
    if (p.expectedMtimeMs !== undefined && p.expectedMtimeMs !== null) {
      expected = Number(p.expectedMtimeMs);
      if (!Number.isFinite(expected)) throw new Error("expectedMtimeMs must be a number");
    }
    let current: fs.Stats | null = null;
    try {
      current = await fsp.stat(file.abs);
    } catch {
      current = null;
    }
    if (current && current.isDirectory()) throw new Error(`cannot write a directory: ${file.rel}`);
    if (current && expected !== null && Math.abs(current.mtimeMs - expected) > 1) {
      return {
        ok: false,
        conflict: true,
        path: file.rel,
        mtimeMs: current.mtimeMs,
        size: current.size,
      };
    }
    await this.ensureParentDir(file.abs, file.rel);
    try {
      await fsp.writeFile(file.abs, Buffer.from(text, "utf8"));
    } catch (err) {
      throw new Error(`cannot write ${file.rel}: ${errorMessage(err)}`);
    }
    this.invalidateFileIndex();
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(file.abs);
    } catch (err) {
      throw new Error(`wrote ${file.rel} but cannot stat it: ${errorMessage(err)}`);
    }
    return { ok: true, path: file.rel, mtimeMs: stat.mtimeMs, size: stat.size };
  }

  private async ensureParentDir(abs: string, rel: string): Promise<void> {
    const parent = path.dirname(abs);
    try {
      await fsp.mkdir(parent, { recursive: true });
    } catch (err) {
      throw new Error(`cannot create parent directory for ${rel}: ${errorMessage(err)}`);
    }
  }

  private async createFile(p: IdeParams): Promise<unknown> {
    const file = this.resolveWriteTarget(p.path, { label: "path" });
    const text = p.text === undefined ? "" : p.text;
    if (typeof text !== "string") throw new Error("text must be a string");
    await this.ensureParentDir(file.abs, file.rel);
    try {
      await fsp.writeFile(file.abs, Buffer.from(text, "utf8"), { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`file already exists: ${file.rel}`);
      }
      throw new Error(`cannot create ${file.rel}: ${errorMessage(err)}`);
    }
    this.invalidateFileIndex();
    const stat = await fsp.stat(file.abs);
    return { ok: true, path: file.rel, mtimeMs: stat.mtimeMs };
  }

  private async createDir(p: IdeParams): Promise<unknown> {
    const dir = this.resolveWriteTarget(p.path, { label: "path" });
    try {
      await fsp.mkdir(dir.abs, { recursive: true });
    } catch (err) {
      throw new Error(`cannot create directory ${dir.rel}: ${errorMessage(err)}`);
    }
    this.invalidateFileIndex();
    return { ok: true, path: dir.rel };
  }

  private async renameEntry(p: IdeParams): Promise<unknown> {
    const from = this.resolveWriteTarget(p.from, { label: "from" });
    const to = this.resolveWriteTarget(p.to, { label: "to" });
    let exists = true;
    try {
      await fsp.lstat(from.abs);
    } catch {
      exists = false;
    }
    if (!exists) throw new Error(`cannot rename, source does not exist: ${from.rel}`);
    const samePath = from.rel.toLowerCase() === to.rel.toLowerCase();
    if (!samePath && fs.existsSync(to.abs)) throw new Error(`target already exists: ${to.rel}`);
    await this.ensureParentDir(to.abs, to.rel);
    try {
      await fsp.rename(from.abs, to.abs);
    } catch (err) {
      throw new Error(`cannot rename ${from.rel} to ${to.rel}: ${errorMessage(err)}`);
    }
    this.invalidateFileIndex();
    return { ok: true, path: to.rel };
  }

  private async deleteEntry(p: IdeParams): Promise<unknown> {
    const target = this.resolveWriteTarget(p.path, { label: "path" });
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(target.abs);
    } catch {
      throw new Error(`does not exist: ${target.rel}`);
    }
    try {
      if (stat.isDirectory()) {
        if (p.recursive === true) await fsp.rm(target.abs, { recursive: true, force: true });
        else await fsp.rmdir(target.abs);
      } else {
        await fsp.unlink(target.abs);
      }
    } catch (err) {
      throw new Error(`cannot delete ${target.rel}: ${errorMessage(err)}`);
    }
    this.invalidateFileIndex();
    return { ok: true };
  }

  private async statEntry(p: IdeParams): Promise<unknown> {
    const target = this.resolveReadTarget(p.path, { allowRoot: true, label: "path" });
    try {
      const stat = await fsp.stat(target.abs);
      return { exists: true, dir: stat.isDirectory(), size: stat.size, mtimeMs: stat.mtimeMs };
    } catch {
      return { exists: false, dir: false, size: 0, mtimeMs: 0 };
    }
  }

  private revealPath(p: IdeParams): unknown {
    const target = this.resolveReadTarget(p.path, { allowRoot: true, label: "path" });
    if (!fs.existsSync(target.abs)) throw new Error(`does not exist: ${target.rel || "."}`);
    let electronShell: { showItemInFolder?: (fullPath: string) => void } | undefined;
    try {
      const electron = require("electron") as {
        shell?: { showItemInFolder?: (fullPath: string) => void };
      };
      electronShell = electron?.shell;
    } catch {
      electronShell = undefined;
    }
    if (!electronShell || typeof electronShell.showItemInFolder !== "function") {
      throw new Error("revealPath is only available inside the desktop app");
    }
    electronShell.showItemInFolder(target.abs);
    return { ok: true };
  }

  // --- file watcher ---------------------------------------------------------

  private lazyStartWatcher(): void {
    if (this.watcher) return;
    this.watchWanted = true;
    this.startWatcher();
  }

  private startWatcher(): void {
    if (this.watcher || this.watchRetryTimer) return;
    const root = this.safeRoot();
    if (!root) return;
    let exists = false;
    try {
      exists = fs.existsSync(root);
    } catch {
      exists = false;
    }
    if (!exists) {
      this.sendEvent({ type: "watch", watching: false, error: "workspace root does not exist" });
      this.scheduleWatchRestart();
      return;
    }
    const listener = (eventType: string, filename: string | Buffer | null): void => {
      this.onWatchEvent(eventType, filename);
    };
    try {
      const watcher = fs.watch(root, { recursive: true, persistent: true }, listener);
      this.attachWatcher(root, watcher);
      this.sendEvent({ type: "watch", watching: true });
      return;
    } catch (err) {
      const message = errorMessage(err);
      const recursiveUnsupported = /recursive/i.test(message) || /ERR_FEATURE_UNAVAILABLE/i.test(message);
      if (recursiveUnsupported) {
        // Linux without recursive inotify support: degrade to a top-level watch.
        try {
          const watcher = fs.watch(root, { persistent: true }, listener);
          this.attachWatcher(root, watcher);
          this.sendEvent({
            type: "watch",
            watching: true,
            error: "recursive watch unavailable; watching the workspace root only",
          });
          return;
        } catch (fallbackErr) {
          this.sendEvent({ type: "watch", watching: false, error: errorMessage(fallbackErr) });
          this.scheduleWatchRestart();
          return;
        }
      }
      this.sendEvent({ type: "watch", watching: false, error: message });
      this.scheduleWatchRestart();
    }
  }

  private attachWatcher(root: string, watcher: fs.FSWatcher): void {
    this.watcher = watcher;
    this.watcherRoot = root;
    watcher.on("error", (err: Error) => this.onWatcherError(err));
    watcher.on("close", () => {
      if (this.watcher !== watcher) return; // intentional stop already detached it
      this.watcher = null;
      this.watcherRoot = "";
      if (this.watchWanted) this.scheduleWatchRestart();
    });
  }

  private onWatcherError(err: Error): void {
    this.sendEvent({ type: "watch", watching: false, error: errorMessage(err) });
    const watcher = this.watcher;
    this.watcher = null;
    try {
      watcher?.close();
    } catch {
      /* already closed */
    }
    if (this.watchWanted) this.scheduleWatchRestart();
  }

  private scheduleWatchRestart(): void {
    if (this.watchRetryTimer) return;
    this.watchRetryTimer = setTimeout(() => {
      this.watchRetryTimer = null;
      if (this.watchWanted && !this.watcher) this.startWatcher();
    }, WATCH_RESTART_MS);
    this.watchRetryTimer.unref?.();
  }

  private stopWatcher(notify: boolean): void {
    const wasWatching = this.watcher !== null;
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = null;
    }
    this.pendingChanges.clear();
    this.pendingGitReason = "";
    const watcher = this.watcher;
    this.watcher = null;
    this.watcherRoot = "";
    try {
      watcher?.close();
    } catch {
      /* already closed */
    }
    if (this.watchRetryTimer) {
      clearTimeout(this.watchRetryTimer);
      this.watchRetryTimer = null;
    }
    if (notify && wasWatching) this.sendEvent({ type: "watch", watching: false });
  }

  private watchRpc(p: IdeParams): unknown {
    const enabled = p.enabled !== false;
    if (!enabled) {
      this.watchWanted = false;
      this.stopWatcher(true);
      return { watching: false };
    }
    const root = this.requireRoot();
    if (!fs.existsSync(root)) throw new Error("workspace root does not exist");
    this.watchWanted = true;
    this.startWatcher();
    return { watching: this.watcher !== null };
  }

  private onWatchEvent(eventType: string, filename: string | Buffer | null): void {
    const root = this.watcherRoot || this.safeRoot();
    if (!root) return;
    const rawName = filename === null ? "" : String(filename);
    const rel = normalizeRel(rawName);
    if (!rel) {
      this.queueChange("", "change");
      this.scheduleWatchFlush();
      return;
    }
    const segments = rel.split("/");
    const first = segments[0].toLowerCase();
    if (first === ".git") {
      if (!this.pendingGitReason) {
        const lower = rel.toLowerCase();
        this.pendingGitReason = /(^|\/)(index|head|merge_head|cherry-pick_head)$/.test(lower)
          ? "index"
          : /(^|\/)(head|refs)\//.test(lower)
            ? "refs"
            : "fs";
      }
      this.scheduleWatchFlush();
      return;
    }
    if (segments.length === 1 && IGNORE_DIRS.has(first)) return;
    const parentSegments = segments.slice(0, -1);
    if (parentSegments.some((segment) => IGNORE_DIRS.has(segment.toLowerCase()))) return;
    const abs = path.join(root, ...segments);
    let kind: "add" | "change" | "unlink";
    if (eventType === "rename") {
      let exists = false;
      try {
        exists = fs.existsSync(abs);
      } catch {
        exists = false;
      }
      kind = exists ? "add" : "unlink";
    } else {
      kind = "change";
    }
    this.queueChange(rel, kind);
    this.scheduleWatchFlush();
  }

  private queueChange(rel: string, kind: "add" | "change" | "unlink"): void {
    const previous = this.pendingChanges.get(rel);
    if (!previous) this.pendingChanges.set(rel, kind);
    else if (previous !== kind) this.pendingChanges.set(rel, "change");
    if (this.pendingChanges.size > 500) {
      this.pendingChanges.clear();
      this.pendingChanges.set("", "change");
    }
  }

  private scheduleWatchFlush(): void {
    if (this.watchDebounce) return;
    this.watchDebounce = setTimeout(() => this.flushWatch(), WATCH_DEBOUNCE_MS);
    this.watchDebounce.unref?.();
  }

  private flushWatch(): void {
    this.watchDebounce = null;
    const root = this.watcherRoot || this.safeRoot();
    const changes = Array.from(this.pendingChanges, ([rel, kind]) => ({ path: rel, kind }));
    this.pendingChanges.clear();
    const gitReason = this.pendingGitReason;
    this.pendingGitReason = "";
    if (changes.length) {
      this.invalidateFileIndex();
      this.sendEvent({ type: "fs", root, changes });
    }
    if (gitReason) this.sendEvent({ type: "git", reason: gitReason });
  }

  private sendEvent(event: IdeEventPayload): void {
    try {
      this.emit(event);
    } catch {
      /* the renderer may be gone; never let an emit failure crash the host */
    }
  }

  // --- search ---------------------------------------------------------------

  private async search(p: IdeParams): Promise<unknown> {
    const started = Date.now();
    const query = typeof p.query === "string" ? p.query : "";
    if (!query) throw new Error("search query is required");
    const options: SearchOptions = {
      query,
      regex: p.regex === true,
      caseSensitive: p.caseSensitive === true,
      wholeWord: p.wholeWord === true,
      include: typeof p.include === "string" ? p.include : "",
      exclude: typeof p.exclude === "string" ? p.exclude : "",
      maxResults: clampInt(p.maxResults, 500, 1, MAX_SEARCH_RESULTS),
    };
    const rgResult = await this.searchWithRg(options);
    const result = rgResult ?? (await this.searchWithJs(options));
    return { ...result, elapsedMs: Date.now() - started };
  }

  private buildRgArgs(options: SearchOptions): string[] {
    const args = [
      "--json",
      "--no-messages",
      "--max-count",
      String(Math.min(options.maxResults, RG_MAX_PER_FILE)),
      "--max-filesize",
      "2M",
    ];
    args.push(options.caseSensitive ? "-s" : "-i");
    if (options.wholeWord) args.push("-w");
    if (!options.regex) args.push("-F");
    for (const dir of IGNORE_DIRS) {
      args.push("-g", `!${dir}`);
      args.push("-g", `!${dir}/**`);
    }
    for (const glob of globTokens(options.include)) args.push("-g", glob);
    for (const glob of globTokens(options.exclude)) args.push("-g", `!${glob}`);
    // The explicit "." matters: with a piped stdin and no path, rg would read
    // paths from stdin instead of walking the workspace.
    args.push("-e", options.query, ".");
    return args;
  }

  private searchWithRg(options: SearchOptions): Promise<SearchResult | null> {
    const root = this.requireRoot();
    return new Promise<SearchResult | null>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn("rg", this.buildRgArgs(options), { cwd: root, windowsHide: true });
      } catch {
        resolve(null);
        return;
      }
      const results = new Map<string, SearchMatch[]>();
      let totalMatches = 0;
      let truncated = false;
      let stdoutBuffer = "";
      let stderrBuffer = "";
      let settled = false;
      const snapshot = (): SearchResult => ({
        results: Array.from(results, ([rel, matches]) => ({ path: rel, matches })),
        totalMatches,
        files: results.size,
        truncated,
        engine: "rg",
      });
      const finish = (value: SearchResult | null, fatal?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (!child.killed) child.kill();
        } catch {
          /* already gone */
        }
        if (fatal) reject(fatal);
        else resolve(value);
      };
      const timer = setTimeout(() => {
        truncated = true;
        finish(snapshot());
      }, RG_TIMEOUT_MS);
      timer.unref?.();
      // We never feed rg stdin; close it so it can never block on input.
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (settled) return;
        stdoutBuffer += chunk;
        let newline = stdoutBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          newline = stdoutBuffer.indexOf("\n");
          if (!line) continue;
          const remaining = options.maxResults - totalMatches;
          totalMatches += this.consumeRgLine(line, results, remaining);
          if (totalMatches >= options.maxResults) {
            truncated = true;
            finish(snapshot());
            return;
          }
        }
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderrBuffer.length < 65536) stderrBuffer += chunk;
      });
      child.on("error", () => finish(null));
      child.on("close", (code) => {
        if (settled) return;
        if (code === 2 && totalMatches === 0 && stderrBuffer.trim()) {
          const firstLine = stderrBuffer.trim().split(/\r?\n/)[0];
          finish(null, new Error(`search failed: ${firstLine}`));
          return;
        }
        finish(snapshot());
      });
    });
  }

  private consumeRgLine(
    line: string,
    results: Map<string, SearchMatch[]>,
    capacity: number,
  ): number {
    if (capacity <= 0) return 0;
    let parsed: RgJsonLine;
    try {
      parsed = JSON.parse(line) as RgJsonLine;
    } catch {
      return 0; // non-JSON noise must not break the search
    }
    if (parsed.type !== "match" || !parsed.data) return 0;
    const data = parsed.data;
    const rel = normalizeRel(String(data.path?.text ?? ""));
    if (!rel) return 0;
    const lineText = String(data.lines?.text ?? "").replace(/\r?\n$/, "");
    const lineNumber = Number(data.line_number) || 0;
    const submatches = Array.isArray(data.submatches) ? data.submatches : [];
    if (!submatches.length) return 0;
    const ascii = !/[^\x00-\x7F]/.test(lineText);
    let bucket = results.get(rel);
    if (!bucket) {
      bucket = [];
      results.set(rel, bucket);
    }
    let added = 0;
    for (const sub of submatches) {
      if (added >= capacity) break;
      let start = Number(sub.start);
      let end = Number(sub.end);
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end < start) end = start;
      if (!ascii) {
        start = byteToCharIndex(lineText, start);
        end = byteToCharIndex(lineText, end);
      }
      bucket.push({ line: lineNumber, col: start + 1, lineText, start, end });
      added++;
    }
    return added;
  }

  private async searchWithJs(options: SearchOptions): Promise<SearchResult> {
    const root = this.requireRoot();
    let lineRegex: RegExp;
    try {
      const source = options.regex ? options.query : escapeRegExp(options.query);
      lineRegex = new RegExp(
        options.wholeWord ? `\\b(?:${source})\\b` : source,
        options.caseSensitive ? "g" : "gi",
      );
    } catch (err) {
      throw new Error(`invalid search pattern: ${errorMessage(err)}`);
    }
    const includeMatchers = compileGlobs(options.include);
    const excludeMatchers = compileGlobs(options.exclude);
    const maxMatches = Math.min(options.maxResults, JS_SEARCH_MAX_MATCHES);
    const results = new Map<string, SearchMatch[]>();
    let totalMatches = 0;
    let truncated = false;
    let scanned = 0;
    const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }];
    outer: while (stack.length > 0) {
      if (totalMatches >= maxMatches || scanned >= JS_SEARCH_FILE_BUDGET) {
        truncated = true;
        break;
      }
      const dir = stack.pop();
      if (!dir) break;
      let dirents: fs.Dirent[];
      try {
        dirents = await fsp.readdir(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: Array<{ abs: string; rel: string }> = [];
      for (const entry of dirents) {
        const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
        if (entry.name.startsWith(".")) continue;
        if (entry.isSymbolicLink()) continue; // avoid cycles / escapes in the walker
        if (entry.isDirectory()) {
          if (!IGNORE_DIRS.has(entry.name.toLowerCase())) {
            subdirs.push({ abs: path.join(dir.abs, entry.name), rel });
          }
          continue;
        }
        if (includeMatchers.length > 0 && !matchesAny(rel, includeMatchers)) continue;
        if (matchesAny(rel, excludeMatchers)) continue;
        if (scanned >= JS_SEARCH_FILE_BUDGET) {
          truncated = true;
          break outer;
        }
        scanned++;
        let stat: fs.Stats;
        try {
          stat = await fsp.stat(path.join(dir.abs, entry.name));
        } catch {
          continue;
        }
        if (stat.size > JS_SEARCH_MAX_FILE_BYTES) continue;
        let buffer: Buffer;
        try {
          buffer = await fsp.readFile(path.join(dir.abs, entry.name));
        } catch {
          continue;
        }
        if (looksBinary(buffer)) continue;
        const lines = buffer.toString("utf8").split(/\r?\n/);
        for (let index = 0; index < lines.length; index++) {
          const lineText = lines[index];
          if (!lineText) continue;
          lineRegex.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = lineRegex.exec(lineText)) !== null) {
            const text = match[0];
            if (!text) {
              lineRegex.lastIndex++;
              continue;
            }
            let bucket = results.get(rel);
            if (!bucket) {
              bucket = [];
              results.set(rel, bucket);
            }
            bucket.push({
              line: index + 1,
              col: match.index + 1,
              lineText,
              start: match.index,
              end: match.index + text.length,
            });
            totalMatches++;
            if (totalMatches >= maxMatches) {
              truncated = true;
              break outer;
            }
          }
        }
      }
      for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
    }
    return {
      results: Array.from(results, ([rel, matches]) => ({ path: rel, matches })),
      totalMatches,
      files: results.size,
      truncated,
      engine: "js",
    };
  }

  private async searchFiles(p: IdeParams): Promise<unknown> {
    const rawQuery = typeof p.query === "string" ? p.query.trim() : "";
    const limit = clampInt(p.limit, 100, 1, 500);
    const files = await this.getFileIndex();
    type Scored = { path: string; name: string; score: number };
    const matched: Scored[] = [];
    for (const rel of files) {
      const score = fuzzyScore(rel, rawQuery);
      if (score === null) continue;
      matched.push({ path: rel, name: basenamePosix(rel), score });
    }
    matched.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.path.length !== b.path.length) return a.path.length - b.path.length;
      return a.path.localeCompare(b.path);
    });
    const total = matched.length;
    const truncated = total > limit;
    return {
      files: matched.slice(0, limit).map((entry) => ({ path: entry.path, name: entry.name })),
      total,
      truncated,
    };
  }

  private async getFileIndex(): Promise<string[]> {
    const root = this.requireRoot();
    if (this.fileIndex && this.fileIndex.root === root) return this.fileIndex.files;
    const files: string[] = [];
    const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }];
    while (stack.length > 0 && files.length < FILE_INDEX_LIMIT) {
      const dir = stack.pop();
      if (!dir) break;
      let dirents: fs.Dirent[];
      try {
        dirents = await fsp.readdir(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: Array<{ abs: string; rel: string }> = [];
      for (const entry of dirents) {
        if (entry.isDirectory() && entry.name.startsWith(".")) continue;
        if (entry.isSymbolicLink()) continue;
        const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!IGNORE_DIRS.has(entry.name.toLowerCase())) {
            subdirs.push({ abs: path.join(dir.abs, entry.name), rel });
          }
          continue;
        }
        files.push(rel);
        if (files.length >= FILE_INDEX_LIMIT) break;
      }
      for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
    }
    this.fileIndex = { root, files };
    return files;
  }

  private invalidateFileIndex(): void {
    this.fileIndex = null;
  }

  // --- git ------------------------------------------------------------------

  private isRepo(): boolean {
    try {
      return fs.existsSync(path.join(this.requireRoot(), ".git"));
    } catch {
      return false;
    }
  }

  private runGit(args: string[]): Promise<GitResult> {
    const cwd = this.requireRoot();
    return new Promise<GitResult>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn("git", args, { cwd, windowsHide: true });
      } catch (err) {
        reject(err);
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }, GIT_TIMEOUT_MS);
      timer.unref?.();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < 32 * 1024 * 1024) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 256 * 1024) stderr += chunk;
      });
      child.on("error", (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });
  }

  private gitError(label: string, result: GitResult): Error {
    if (result.timedOut) return new Error(`git ${label} timed out after ${GIT_TIMEOUT_MS / 1000}s`);
    const text = result.stderr.trim().split(/\r?\n/).filter(Boolean).slice(0, 3).join(" ");
    return new Error(`git ${label} failed${text ? `: ${text}` : ` with exit code ${result.code ?? "?"}`}`);
  }

  private async gitOrThrow(args: string[], label?: string): Promise<GitResult> {
    const name = label ?? args.find((arg) => !arg.startsWith("-")) ?? "git";
    let result: GitResult;
    try {
      result = await this.runGit(args);
    } catch (err) {
      if (isEnoent(err)) throw new Error("git not installed");
      throw new Error(`git ${name} failed: ${errorMessage(err)}`);
    }
    if (result.code !== 0 || result.timedOut) throw this.gitError(name, result);
    return result;
  }

  private async gitStatusData(): Promise<GitStatusResult> {
    const empty: GitStatusResult = { isRepo: false, branch: "", ahead: 0, behind: 0, files: [] };
    if (!this.isRepo()) return empty;
    let result: GitResult;
    try {
      result = await this.runGit([
        "-c",
        "core.quotepath=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
      ]);
    } catch (err) {
      if (isEnoent(err)) return { ...empty, error: "git not installed" };
      throw new Error(`git status failed: ${errorMessage(err)}`);
    }
    if (result.timedOut) throw new Error("git status timed out");
    if (result.code !== 0) {
      return {
        ...empty,
        error: result.stderr.trim().split(/\r?\n/)[0] || `git status exited with code ${result.code ?? "?"}`,
      };
    }
    return this.parsePorcelainStatus(result.stdout);
  }

  private parsePorcelainStatus(stdout: string): GitStatusResult {
    const parsed: GitStatusResult = { isRepo: true, branch: "", ahead: 0, behind: 0, files: [] };
    const tokens = stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      if (token.startsWith("## ")) {
        this.parseBranchHeader(token.slice(3), parsed);
        continue;
      }
      if (token.length < 4) continue;
      const indexChar = token[0];
      const worktreeChar = token[1];
      const rel = normalizeRel(token.slice(3));
      if (!rel) continue;
      let origPath: string | undefined;
      if (indexChar === "R" || indexChar === "C" || worktreeChar === "R" || worktreeChar === "C") {
        const next = tokens[i + 1];
        if (next && next.length > 0) {
          origPath = normalizeRel(next);
          i++;
        }
      }
      // CLASP's own per-project state (sessions, repomap, environment probes,
      // run artifacts) is bookkeeping, not the user's change: the IDE source
      // control view must not drown real edits in .clasp noise.
      if (isClaspOwnState(rel) && (!origPath || isClaspOwnState(origPath))) continue;
      let statusChar: string;
      if (indexChar === "?" && worktreeChar === "?") statusChar = "?";
      else if (indexChar === "U" || worktreeChar === "U") statusChar = "U";
      else if (indexChar !== " " && indexChar !== "?") statusChar = indexChar;
      else statusChar = worktreeChar !== " " ? worktreeChar : indexChar;
      parsed.files.push({
        path: rel,
        index: indexChar,
        worktree: worktreeChar,
        status: statusChar,
        staged: indexChar !== " " && indexChar !== "?" && indexChar !== "!",
        ...(origPath ? { origPath } : {}),
      });
    }
    return parsed;
  }

  private parseBranchHeader(header: string, parsed: GitStatusResult): void {
    let rest = header.trim();
    let bracket = "";
    const match = /\[([^\]]*)\]$/.exec(rest);
    if (match) {
      bracket = match[1];
      rest = rest.slice(0, rest.length - match[0].length).trim();
    }
    const ahead = /ahead (\d+)/.exec(bracket);
    const behind = /behind (\d+)/.exec(bracket);
    if (ahead) parsed.ahead = Number(ahead[1]);
    if (behind) parsed.behind = Number(behind[1]);
    if (rest.startsWith("No commits yet on ")) parsed.branch = rest.slice("No commits yet on ".length);
    else if (rest.startsWith("HEAD (no branch)")) parsed.branch = "HEAD";
    else {
      const dots = rest.indexOf("...");
      parsed.branch = dots >= 0 ? rest.slice(0, dots) : rest;
    }
  }

  private async gitStatus(): Promise<unknown> {
    return this.gitStatusData();
  }

  private async gitDiff(p: IdeParams): Promise<unknown> {
    if (!this.isRepo()) throw new Error("not a git repository");
    const file = this.resolveReadTarget(p.path, { label: "path" });
    const staged = p.staged === true;
    if (!staged) {
      let others: GitResult | null = null;
      try {
        others = await this.runGit(["ls-files", "--others", "--exclude-standard", "--", file.rel]);
      } catch {
        others = null;
      }
      if (others && others.code === 0 && others.stdout.trim() !== "") {
        return this.syntheticAddedDiff(file);
      }
    }
    const args = ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff"];
    if (staged) args.push("--cached");
    args.push("--", file.rel);
    const result = await this.gitOrThrow(args, "diff");
    const diff = result.stdout;
    const isBinary = /^Binary files /m.test(diff) || /^GIT binary patch$/m.test(diff);
    return isBinary ? { diff, binary: true } : { diff };
  }

  private async syntheticAddedDiff(file: ResolvedTarget): Promise<{ diff: string; binary?: boolean }> {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(file.abs);
    } catch (err) {
      throw new Error(`cannot read ${file.rel}: ${errorMessage(err)}`);
    }
    if (!stat.isFile()) throw new Error(`not a file: ${file.rel}`);
    if (stat.size > MAX_TEXT_BYTES) {
      return { diff: `diff --git a/${file.rel} b/${file.rel}\nBinary file ${file.rel} (${stat.size} bytes)\n`, binary: true };
    }
    let buffer: Buffer;
    try {
      buffer = await fsp.readFile(file.abs);
    } catch (err) {
      throw new Error(`cannot read ${file.rel}: ${errorMessage(err)}`);
    }
    if (looksBinary(buffer)) {
      return { diff: `diff --git a/${file.rel} b/${file.rel}\nBinary file ${file.rel} (${stat.size} bytes)\n`, binary: true };
    }
    let lines = buffer.toString("utf8").split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines = lines.slice(0, -1);
    let truncated = false;
    if (lines.length > 4000) {
      lines = lines.slice(0, 4000);
      truncated = true;
    }
    const body = lines.map((line) => `+${line}`).join("\n");
    const header = [
      `diff --git a/${file.rel} b/${file.rel}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${file.rel}`,
      `@@ -0,0 +1,${lines.length} @@`,
    ].join("\n");
    const tail = truncated ? "\n+… diff truncated at 4000 lines\n" : "";
    return { diff: `${header}\n${body}${tail}` };
  }

  private async gitStage(p: IdeParams): Promise<unknown> {
    const paths = this.requirePaths(p.paths);
    await this.gitOrThrow(["add", "--", ...paths], "add");
    return { ok: true, changed: paths.length };
  }

  private async gitUnstage(p: IdeParams): Promise<unknown> {
    const paths = this.requirePaths(p.paths);
    let result: GitResult;
    try {
      result = await this.runGit(["reset", "-q", "--", ...paths]);
    } catch (err) {
      if (isEnoent(err)) throw new Error("git not installed");
      throw new Error(`git reset failed: ${errorMessage(err)}`);
    }
    if (result.code !== 0 || result.timedOut) {
      // Repositories with no HEAD (initial commit) cannot reset: drop from index.
      let fallback: GitResult;
      try {
        fallback = await this.runGit(["rm", "--cached", "-r", "--quiet", "--", ...paths]);
      } catch (err) {
        if (isEnoent(err)) throw new Error("git not installed");
        throw new Error(`git unstage failed: ${errorMessage(err)}`);
      }
      if (fallback.code !== 0 || fallback.timedOut) {
        throw this.gitError("unstage", fallback);
      }
    }
    return { ok: true, changed: paths.length };
  }

  private async gitDiscard(p: IdeParams): Promise<unknown> {
    const paths = this.requirePaths(p.paths);
    const includeUntracked = p.includeUntracked === true;
    if (!this.isRepo()) throw new Error("not a git repository");
    const status = await this.gitStatusData();
    const byPath = new Map<string, GitStatusEntry>();
    for (const entry of status.files) byPath.set(entry.path, entry);
    const restoreHead: string[] = [];
    const restoreWorktree: string[] = [];
    const added: string[] = [];
    const untracked: string[] = [];
    const seen = new Set<string>();
    const push = (bucket: string[], rel: string): void => {
      if (!rel || seen.has(rel)) return;
      seen.add(rel);
      bucket.push(rel);
    };
    for (const rel of paths) {
      const entry = byPath.get(rel);
      if (!entry) {
        push(restoreWorktree, rel);
        continue;
      }
      if (entry.status === "?") {
        push(untracked, rel);
      } else if (entry.index === "A" || entry.index === "R" || entry.index === "C") {
        push(added, rel);
        if (entry.origPath) push(restoreHead, entry.origPath);
      } else if (entry.index !== " " && entry.index !== "?") {
        push(restoreHead, rel);
      } else {
        push(restoreWorktree, rel);
      }
    }
    if (restoreHead.length) {
      await this.gitOrThrow(["checkout", "HEAD", "--", ...restoreHead], "checkout");
    }
    if (added.length) {
      try {
        await this.runGit(["rm", "--cached", "-r", "--quiet", "--", ...added]);
      } catch {
        /* best effort — the unlink below still discards the worktree file */
      }
      for (const rel of added) await this.removeWorktreePath(rel);
    }
    if (restoreWorktree.length) {
      await this.gitOrThrow(["checkout", "--", ...restoreWorktree], "checkout");
    }
    if (untracked.length && includeUntracked) {
      for (const rel of untracked) await this.removeWorktreePath(rel);
    }
    this.invalidateFileIndex();
    return { ok: true };
  }

  private async removeWorktreePath(rel: string): Promise<void> {
    const target = this.resolveWriteTarget(rel, { label: "path" });
    try {
      await fsp.rm(target.abs, { recursive: true, force: true });
    } catch (err) {
      throw new Error(`cannot discard ${rel}: ${errorMessage(err)}`);
    }
  }

  private async gitCommit(p: IdeParams): Promise<unknown> {
    const message = typeof p.message === "string" ? p.message : "";
    if (!message.trim()) throw new Error("commit message is required");
    if (!this.isRepo()) throw new Error("not a git repository");
    await this.gitOrThrow(["commit", "-m", message], "commit");
    let commit = "";
    try {
      const head = await this.runGit(["rev-parse", "--short", "HEAD"]);
      if (head.code === 0) commit = head.stdout.trim();
    } catch {
      /* commit succeeded; the hash is a nicety */
    }
    return { ok: true, commit };
  }

  private async gitLog(p: IdeParams): Promise<unknown> {
    const limit = clampInt(p.limit, 20, 1, 100);
    if (!this.isRepo()) return { commits: [] };
    let result: GitResult;
    try {
      result = await this.runGit([
        "-c",
        "core.quotepath=false",
        "log",
        `--max-count=${limit}`,
        "--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%aI",
      ]);
    } catch {
      return { commits: [] };
    }
    if (result.code !== 0 || result.timedOut) return { commits: [] };
    const commits = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const fields = line.split("\x1f");
        return {
          hash: fields[0] ?? "",
          short: fields[1] ?? "",
          subject: fields[2] ?? "",
          author: fields[3] ?? "",
          date: fields[4] ?? "",
        };
      });
    return { commits };
  }

  private async gitBranches(): Promise<unknown> {
    if (!this.isRepo()) return { current: "", branches: [] };
    let current = "";
    try {
      const head = await this.runGit(["symbolic-ref", "--short", "-q", "HEAD"]);
      if (head.code === 0) current = head.stdout.trim();
    } catch {
      /* detached HEAD / git missing */
    }
    let branches: string[] = [];
    try {
      const list = await this.runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
      if (list.code === 0) {
        branches = list.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
      }
    } catch {
      branches = [];
    }
    return { current, branches };
  }

  private async gitCheckout(p: IdeParams): Promise<unknown> {
    const branch = typeof p.branch === "string" ? p.branch.trim() : "";
    if (!branch) throw new Error("branch is required");
    if (branch.startsWith("-") || /[\0-\x1f]/.test(branch) || branch.includes("..")) {
      throw new Error(`invalid branch name: ${branch}`);
    }
    if (!this.isRepo()) throw new Error("not a git repository");
    const create = p.create === true;
    await this.gitOrThrow(create ? ["checkout", "-b", branch] : ["checkout", branch], "checkout");
    return { ok: true, branch };
  }

  private async gitInit(): Promise<unknown> {
    if (this.isRepo()) return { ok: true };
    let result: GitResult;
    try {
      result = await this.runGit(["init"]);
    } catch (err) {
      if (isEnoent(err)) throw new Error("git not installed");
      throw new Error(`git init failed: ${errorMessage(err)}`);
    }
    if (result.timedOut) throw new Error("git init timed out");
    if (result.code !== 0) throw this.gitError("init", result);
    this.invalidateFileIndex();
    return { ok: true };
  }

  // --- run shadow checkpoints (IDE extension) --------------------------------
  //
  // The engine snapshots the pre-edit version of every file an agent file tool
  // mutates under `.clasp/checkpoints/<runId>/` (see
  // src/core/tools/checkpoints.ts). These RPCs let IDE mode list those saved run
  // versions, preview one saved file, and roll a run back — always taking a
  // safety snapshot first so even the rollback can be rolled back. `.git` is
  // never touched: journals that reference it are refused.

  private checkpointRunId(value: unknown): string {
    const runId = typeof value === "string" ? value : "";
    if (!runId) throw new Error("runId is required");
    if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId === "." || runId === ".." || runId.includes("..")) {
      throw new Error(`invalid checkpoint runId: ${runId}`);
    }
    return runId;
  }

  /** Journal paths are workspace-relative POSIX; reject absolute paths, drive
   *  letters, URLs, NUL bytes, and anything that could escape the root. */
  private checkpointRelPath(value: unknown): string {
    if (typeof value !== "string" || !value) throw new Error("checkpoint path is required");
    if (value.includes("\0")) throw new Error("checkpoint path contains a NUL byte");
    const slashed = value.replace(/\\/g, "/");
    if (
      slashed.startsWith("/") ||
      /^[A-Za-z]:/.test(slashed) ||
      /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)
    ) {
      throw new Error(`checkpoint path must be workspace-relative: ${value}`);
    }
    const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
    if (!parts.length) throw new Error("checkpoint path is empty");
    if (parts.some((part) => part === "..")) {
      throw new Error(`checkpoint path escapes the workspace root: ${value}`);
    }
    const rel = parts.join("/");
    const root = this.requireRoot();
    const abs = path.join(root, ...parts);
    const bound = root.endsWith(path.sep) ? root : root + path.sep;
    if (!abs.startsWith(bound)) {
      throw new Error(`checkpoint path escapes the workspace root: ${value}`);
    }
    return rel;
  }

  /** Saved-copy paths in a journal must stay inside that run's directory. */
  private checkpointSavedPath(value: unknown, runDir: string): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string" || !value) {
      throw new Error("checkpoint journal entry has an invalid saved-copy path");
    }
    const resolved = path.resolve(value);
    const bound = runDir.endsWith(path.sep) ? runDir : runDir + path.sep;
    if (!resolved.startsWith(bound)) {
      throw new Error("checkpoint journal entry points outside its run directory");
    }
    return resolved;
  }

  private isGitRelPath(rel: string): boolean {
    return rel.split("/").some((segment) => segment.toLowerCase() === ".git");
  }

  private readCheckpointJournal(runId: string): {
    entries: JournalEntry[];
    mtimeMs: number;
    runDir: string;
  } {
    const root = this.requireRoot();
    const runDir = path.join(root, ".clasp", "checkpoints", runId);
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(runDir);
    } catch {
      throw new Error(`checkpoint run not found: ${runId}`);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`checkpoint run is not a directory: ${runId}`);
    }
    const journalPath = path.join(runDir, "journal.json");
    let journalStat: fs.Stats;
    try {
      journalStat = fs.lstatSync(journalPath);
    } catch {
      throw new Error(`checkpoint run has no journal: ${runId}`);
    }
    if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
      throw new Error(`checkpoint journal is not a regular file: ${runId}`);
    }
    this.assertRealInsideRoot(journalPath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    } catch (err) {
      throw new Error(`checkpoint journal is unreadable: ${runId} (${errorMessage(err)})`);
    }
    if (!Array.isArray(parsed)) throw new Error(`checkpoint journal is invalid: ${runId}`);
    const entries: JournalEntry[] = [];
    for (const row of parsed) {
      if (row && typeof row === "object") entries.push(row as JournalEntry);
    }
    return { entries, mtimeMs: journalStat.mtimeMs, runDir };
  }

  private async ideCheckpoints(): Promise<unknown> {
    const root = this.requireRoot();
    const base = path.join(root, ".clasp", "checkpoints");
    let dirents: fs.Dirent[] = [];
    try {
      dirents = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      dirents = [];
    }
    const summaries: CheckpointSummary[] = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const runId = dirent.name;
      if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId === "." || runId === ".." || runId.includes("..")) {
        continue;
      }
      const runDir = path.join(base, runId);
      const journalPath = path.join(runDir, "journal.json");
      let journalStat: fs.Stats;
      let parsed: unknown;
      try {
        journalStat = fs.lstatSync(journalPath);
        if (journalStat.isSymbolicLink() || !journalStat.isFile()) continue;
        parsed = JSON.parse(fs.readFileSync(journalPath, "utf8"));
      } catch {
        continue; // unreadable/half-written journal: skip this run
      }
      if (!Array.isArray(parsed)) continue;
      const first = new Map<string, { seq: number; time: number; checkpoint: string | null }>();
      let invalid = false;
      let latestEntryTime = 0;
      for (const raw of parsed) {
        if (!raw || typeof raw !== "object") {
          invalid = true;
          continue;
        }
        const row = raw as Partial<JournalEntry>;
        try {
          const rel = this.checkpointRelPath(row.relPath);
          const seq = Number(row.seq);
          const time = Number(row.time);
          if (!Number.isFinite(seq) || seq <= 0 || !Number.isFinite(time) || time <= 0) {
            invalid = true;
            continue;
          }
          const checkpoint = this.checkpointSavedPath(row.checkpoint, runDir);
          if (time > latestEntryTime) latestEntryTime = time;
          if (!first.has(rel)) first.set(rel, { seq, time, checkpoint });
        } catch {
          invalid = true;
        }
      }
      const files: CheckpointFileInfo[] = [];
      let restoreCount = 0;
      let createCount = 0;
      let bytes = 0;
      let hasGitPath = false;
      for (const [rel, info] of first) {
        if (this.isGitRelPath(rel)) hasGitPath = true;
        const existed = info.checkpoint !== null;
        if (existed) restoreCount++;
        else createCount++;
        if (info.checkpoint !== null) {
          try {
            const copyStat = fs.lstatSync(info.checkpoint);
            if (copyStat.isFile()) bytes += copyStat.size;
            else invalid = true; // saved copy vanished/replaced: rollback is incomplete
          } catch {
            invalid = true;
          }
        }
        files.push({ path: rel, existed, seq: info.seq, time: info.time });
      }
      summaries.push({
        runId,
        updatedAt: Math.max(journalStat.mtimeMs, latestEntryTime),
        fileCount: first.size,
        restoreCount,
        createCount,
        bytes,
        restorable: first.size > 0 && !invalid && !hasGitPath,
        files,
      });
    }
    summaries.sort((a, b) => b.updatedAt - a.updatedAt || a.runId.localeCompare(b.runId));
    const total = summaries.length;
    const entries = summaries.slice(0, CHECKPOINT_LIST_LIMIT);
    return { root, entries, total, truncated: total > entries.length };
  }

  private async ideCheckpointEntry(p: IdeParams): Promise<unknown> {
    const runId = this.checkpointRunId(p.runId);
    const relPath = this.checkpointRelPath(p.path);
    const { entries, runDir } = this.readCheckpointJournal(runId);
    let match: JournalEntry | null = null;
    for (const row of entries) {
      try {
        if (this.checkpointRelPath(row.relPath) === relPath) {
          match = row;
          break;
        }
      } catch {
        /* skip malformed rows */
      }
    }
    if (!match) throw new Error(`path is not part of checkpoint ${runId}: ${relPath}`);
    const base: {
      runId: string;
      path: string;
      beforeText: string | null;
      exists: boolean;
      truncated: boolean;
    } = { runId, path: relPath, beforeText: null, exists: false, truncated: false };
    const saved = this.checkpointSavedPath(match.checkpoint, runDir);
    if (!saved) return base; // file created by the run: no pre-run version
    let savedStat: fs.Stats;
    try {
      savedStat = fs.lstatSync(saved);
    } catch {
      return base; // saved copy missing
    }
    if (savedStat.isSymbolicLink() || !savedStat.isFile()) return base;
    this.assertRealInsideRoot(saved);
    const ext = path.extname(relPath).toLowerCase();
    const imageMime = IMAGE_MIME[ext];
    if (imageMime) {
      return { ...base, exists: true, binary: true, mime: imageMime, size: savedStat.size };
    }
    const readSize = Math.min(savedStat.size, CHECKPOINT_ENTRY_MAX_BYTES);
    const buffer = Buffer.alloc(readSize);
    const handle = await fsp.open(saved, "r");
    try {
      await handle.read(buffer, 0, readSize, 0);
    } finally {
      await handle.close();
    }
    const truncated = savedStat.size > readSize;
    if (looksBinary(buffer)) {
      return {
        ...base,
        exists: true,
        truncated,
        binary: true,
        mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
        size: savedStat.size,
      };
    }
    return { ...base, beforeText: buffer.toString("utf8"), exists: true, truncated };
  }

  private async ideRestoreCheckpoint(p: IdeParams): Promise<unknown> {
    const runId = this.checkpointRunId(p.runId);
    const root = this.requireRoot();
    const { entries, runDir } = this.readCheckpointJournal(runId);
    if (!entries.length) throw new Error(`checkpoint ${runId} has no journal entries to restore`);
    // Validate the whole journal BEFORE touching the workspace: one entry that
    // escapes the root, references .git, or points outside its run directory
    // refuses the whole restore.
    const unique = new Map<string, { rel: string; abs: string; checkpoint: string | null }>();
    for (const row of entries) {
      const rel = this.checkpointRelPath(row.relPath);
      if (this.isGitRelPath(rel)) {
        throw new Error(`refusing to restore checkpoint ${runId}: it journals a .git path (${rel})`);
      }
      const seq = Number(row.seq);
      if (!Number.isFinite(seq) || seq <= 0) {
        throw new Error(`checkpoint journal is invalid: ${runId} (bad sequence)`);
      }
      const abs = path.join(root, ...rel.split("/"));
      this.assertRealInsideRoot(abs);
      const checkpoint = this.checkpointSavedPath(row.checkpoint, runDir);
      if (checkpoint !== null && fs.existsSync(checkpoint)) {
        this.assertRealInsideRoot(checkpoint);
        if (!fs.lstatSync(checkpoint).isFile()) {
          throw new Error(`checkpoint journal is invalid: ${runId} (saved copy is not a file)`);
        }
      }
      if (!unique.has(rel)) unique.set(rel, { rel, abs, checkpoint });
    }
    // SAFETY FIRST: snapshot the CURRENT version of every journaled path, so
    // this rollback can itself be rolled back via the returned safetyRunId.
    const safetyRunId = `restore-safety-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const safetyStore = new CheckpointStore(root);
    for (const info of unique.values()) {
      let current: fs.Stats | null = null;
      try {
        current = fs.lstatSync(info.abs);
      } catch {
        current = null;
      }
      if (current) {
        let followed: fs.Stats | null = null;
        try {
          followed = fs.statSync(info.abs);
        } catch {
          followed = null; // broken symlink
        }
        if (followed && followed.isDirectory()) {
          throw new Error(`cannot safely restore ${info.rel}: the current path is a directory`);
        }
      }
      safetyStore.snapshot(safetyRunId, info.abs);
    }
    // Roll back through the engine's own store (first snapshot per path is the
    // pre-run state; null checkpoints delete files the run created).
    const store = new CheckpointStore(root);
    const changed = store.restore(runId);
    const removedRel = new Set(
      Array.from(unique.values())
        .filter((info) => info.checkpoint === null)
        .map((info) => info.rel),
    );
    const restored = changed.filter((rel) => !removedRel.has(rel));
    const removed = changed.filter((rel) => removedRel.has(rel));
    this.invalidateFileIndex();
    const note =
      `Safety snapshot of the current versions was saved as "${safetyRunId}" in .clasp/checkpoints — ` +
      `call ideRestoreCheckpoint with that runId to undo this rollback. ` +
      `This reverts file changes captured by CLASP agent file tools during run ${runId}; ` +
      `files touched only through the terminal/shell or edited manually after the run are not in the journal. ` +
      `git history is untouched.`;
    return { ok: true, runId, restored, removed, safetyRunId, note };
  }

  // --- terminal -------------------------------------------------------------

  // --- run diffs (IDE extension) -------------------------------------------
  /** Newest checkpoint run directory with its journal, if any. */
  private latestCheckpointRun(): { runId: string; runDir: string; entries: JournalEntry[] } | null {
    const root = this.requireRoot();
    const base = path.join(root, ".clasp", "checkpoints");
    let dirents: fs.Dirent[] = [];
    try { dirents = fs.readdirSync(base, { withFileTypes: true }); } catch { return null; }
    let best: { runId: string; mtimeMs: number } | null = null;
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const runId = dirent.name;
      if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..")) continue;
      try {
        const stat = fs.statSync(path.join(base, runId, "journal.json"));
        if (!best || stat.mtimeMs > best.mtimeMs) best = { runId, mtimeMs: stat.mtimeMs };
      } catch { /* skip */ }
    }
    if (!best) return null;
    const journal = this.readCheckpointJournal(best.runId);
    return { runId: best.runId, runDir: journal.runDir, entries: journal.entries };
  }

  /** First-seen pre-run snapshot per path for the newest run (run-to-run diff base). */
  private runBaseline(): { runId: string; files: Map<string, string | null> } | null {
    const latest = this.latestCheckpointRun();
    if (!latest) return null;
    const files = new Map<string, string | null>();
    for (const entry of latest.entries) {
      let rel: string;
      let saved: string | null;
      try {
        rel = this.checkpointRelPath(entry.relPath);
        saved = this.checkpointSavedPath(entry.checkpoint, latest.runDir);
      } catch { continue; }
      if (!files.has(rel)) files.set(rel, saved);
    }
    return { runId: latest.runId, files };
  }

  private readRunSnapshot(saved: string | null): Buffer | null {
    if (!saved) return null;
    try { return fs.readFileSync(saved); } catch { return null; }
  }

  private diskBytes(rel: string): Buffer | null {
    try {
      const target = this.resolveRel(rel, { label: "path" });
      const stat = fs.statSync(target.abs);
      if (!stat.isFile() || stat.size > 2_000_000) return null;
      return fs.readFileSync(target.abs);
    } catch { return null; }
  }

  /** Per-file status vs the newest run's pre-run baseline (new/modified/deleted + line stats). */
  private async workspaceChanges(): Promise<unknown> {
    const baseline = this.runBaseline();
    const empty = { new: 0, modified: 0, deleted: 0, addedLines: 0, removedLines: 0 };
    if (!baseline) return { runId: null, files: [], totals: empty };
    const files: Array<{ path: string; status: "new" | "modified" | "deleted"; added: number; removed: number }> = [];
    for (const [rel, saved] of baseline.files) {
      if (this.isGitRelPath(rel) || rel.startsWith(".clasp/") || rel.startsWith("node_modules/")) continue;
      const before = this.readRunSnapshot(saved);
      const after = this.diskBytes(rel);
      if (!before && !after) continue;
      let status: "new" | "modified" | "deleted";
      if (!before) status = "new";
      else if (!after) status = "deleted";
      else if (before.equals(after)) continue;
      else status = "modified";
      const stats = diffLineStats(before ? before.toString("utf8") : "", after ? after.toString("utf8") : "");
      files.push({ path: rel, status, added: stats.added, removed: stats.removed });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    const totals = files.reduce((acc, file) => {
      acc[file.status] += 1;
      acc.addedLines += file.added;
      acc.removedLines += file.removed;
      return acc;
    }, { ...empty });
    return { runId: baseline.runId, files, totals };
  }

  /** Unified diff of one file against the newest run's pre-run baseline. */
  private async fileDiff(p: IdeParams): Promise<unknown> {
    const target = this.resolveRel(p.path, { label: "path" });
    const baseline = this.runBaseline();
    if (!baseline) throw new Error("no run checkpoints for this workspace yet");
    if (!baseline.files.has(target.rel)) throw new Error(`no recorded change for ${target.rel} in run ${baseline.runId}`);
    const before = this.readRunSnapshot(baseline.files.get(target.rel) ?? null);
    const after = this.diskBytes(target.rel);
    const beforeText = before ? before.toString("utf8") : "";
    const afterText = after ? after.toString("utf8") : "";
    const status = !before ? "new" : !after ? "deleted" : before.equals(after) ? "unchanged" : "modified";
    const stats = diffLineStats(beforeText, afterText);
    return { path: target.rel, runId: baseline.runId, status, added: stats.added, removed: stats.removed, diff: unifiedDiffFor(target.rel, beforeText, afterText) };
  }
  private async terminalStart(p: IdeParams): Promise<unknown> {
    if (this.terminals.size >= MAX_TERMINALS) {
      throw new Error(`too many terminals (max ${MAX_TERMINALS})`);
    }
    const root = this.requireRoot();
    let cwd = root;
    if (typeof p.cwd === "string" && p.cwd.trim()) {
      const target = this.resolveReadTarget(p.cwd, { allowRoot: true, label: "cwd" });
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(target.abs);
      } catch {
        throw new Error(`terminal cwd does not exist: ${p.cwd}`);
      }
      if (!stat.isDirectory()) throw new Error(`terminal cwd is not a directory: ${p.cwd}`);
      cwd = target.abs;
    }
    const spec = shellSpec();
    const id = `term${++this.termSeq}`;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(spec.command, spec.args, {
        cwd,
        env: shellEnvironment(),
        windowsHide: true,
        ...(process.platform === "win32" ? {} : { detached: true }),
      });
    } catch (err) {
      throw new Error(`failed to start ${spec.label}: ${errorMessage(err)}`);
    }
    const session: TerminalSession = {
      id,
      child,
      shell: spec.label,
      cwd,
      running: false,
      commandId: null,
      token: null,
      stdoutBuf: "",
      outputBytes: 0,
      truncated: false,
      seq: 0,
    };
    this.terminals.set(id, session);
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const done = (err?: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.off("spawn", onSpawn);
          child.off("error", onFirstError);
          if (err) reject(err);
          else resolve();
        };
        const onSpawn = (): void => done();
        const onFirstError = (err: Error): void =>
          done(new Error(`failed to start ${spec.label}: ${err.message}`));
        const timer = setTimeout(
          () => done(new Error(`timed out starting ${spec.label}`)),
          TERMINAL_SPAWN_TIMEOUT_MS,
        );
        timer.unref?.();
        child.once("spawn", onSpawn);
        child.once("error", onFirstError);
      });
    } catch (err) {
      this.terminals.delete(id);
      try {
        child.kill();
      } catch {
        /* never started */
      }
      throw err instanceof Error ? err : new Error(errorMessage(err));
    }
    // Swallow stdin EPIPE after the shell dies; the exit event reports that.
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => this.onTerminalStdout(session, chunk));
    child.stderr.on("data", (chunk: Buffer) => this.onTerminalStderr(session, chunk));
    child.on("error", () => undefined);
    child.on("exit", (code, signal) => this.onTerminalExit(session, code, signal));
    return { id, shell: spec.label, cwd };
  }

  private terminalExec(p: IdeParams): unknown {
    const id = typeof p.id === "string" ? p.id : "";
    if (!id) throw new Error("terminal id is required");
    const session = this.terminals.get(id);
    if (!session) throw new Error(`unknown terminal: ${id}`);
    if (session.running) throw new Error("terminal is busy: wait for the running command to finish");
    if (session.child.exitCode !== null || session.child.killed) {
      this.terminals.delete(id);
      throw new Error(
        `terminal has exited${session.child.exitCode !== null ? ` (exit code ${session.child.exitCode})` : ""}`,
      );
    }
    const command = typeof p.command === "string" ? p.command : "";
    if (!command.trim()) throw new Error("command is required");
    const commandId = `c${++session.seq}`;
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    session.running = true;
    session.commandId = commandId;
    session.token = token;
    session.stdoutBuf = "";
    session.outputBytes = 0;
    session.truncated = false;
    let script: string;
    if (process.platform === "win32") {
      script = `${command}\nWrite-Output ("__CLASP_END__${token}|" + $LASTEXITCODE + "|" + $PWD.Path)\n`;
    } else {
      script = `${command}\nprintf '__CLASP_END__${token}|%s|%s\\n' "$?" "$PWD"\n`;
    }
    try {
      session.child.stdin.write(script);
    } catch (err) {
      session.running = false;
      session.commandId = null;
      session.token = null;
      throw new Error(`cannot write to terminal: ${errorMessage(err)}`);
    }
    return { commandId };
  }

  private onTerminalStdout(session: TerminalSession, chunk: Buffer): void {
    session.stdoutBuf += chunk.toString("utf8");
    if (session.stdoutBuf.length > 4 * 1024 * 1024) {
      // Pathological output with no newline: flush rather than grow forever.
      this.emitTerminalData(session, "out", session.stdoutBuf);
      session.stdoutBuf = "";
      return;
    }
    let newline = session.stdoutBuf.indexOf("\n");
    while (newline >= 0) {
      const line = session.stdoutBuf.slice(0, newline).replace(/\r$/, "");
      session.stdoutBuf = session.stdoutBuf.slice(newline + 1);
      newline = session.stdoutBuf.indexOf("\n");
      this.handleTerminalStdoutLine(session, line);
    }
  }

  private handleTerminalStdoutLine(session: TerminalSession, line: string): void {
    const token = session.token;
    if (token) {
      const marker = `__CLASP_END__${token}|`;
      const at = line.indexOf(marker);
      if (at >= 0) {
        // A command that ended without a trailing newline leaves its last
        // characters on the sentinel line; deliver them before completing.
        if (at > 0) this.emitTerminalData(session, "out", line.slice(0, at));
        const rest = line.slice(at + marker.length);
        const separator = rest.indexOf("|");
        const exitRaw = separator >= 0 ? rest.slice(0, separator) : rest;
        const cwdRaw = separator >= 0 ? rest.slice(separator + 1) : "";
        this.completeTerminalCommand(session, exitRaw, cwdRaw);
        return;
      }
    }
    this.emitTerminalData(session, "out", `${line}\n`);
  }

  private completeTerminalCommand(session: TerminalSession, exitRaw: string, cwdRaw: string): void {
    if (!session.running) return;
    const commandId = session.commandId ?? "";
    const parsedExit = Number.parseInt(exitRaw.trim(), 10);
    const exitCode = Number.isFinite(parsedExit) ? parsedExit : 0;
    const reportedCwd = cwdRaw.trim();
    if (reportedCwd) session.cwd = reportedCwd;
    session.running = false;
    session.commandId = null;
    session.token = null;
    if (session.stdoutBuf) {
      const rest = session.stdoutBuf;
      session.stdoutBuf = "";
      if (rest.trim()) this.emitTerminalData(session, "out", `${rest}\n`);
    }
    this.sendEvent({
      type: "terminal:command-end",
      id: session.id,
      commandId,
      exitCode,
      cwd: session.cwd,
      truncated: session.truncated,
    });
  }

  private onTerminalStderr(session: TerminalSession, chunk: Buffer): void {
    this.emitTerminalData(session, "err", chunk.toString("utf8"));
  }

  private emitTerminalData(session: TerminalSession, stream: "out" | "err", text: string): void {
    if (!text) return;
    const remaining = TERMINAL_OUTPUT_CAP - session.outputBytes;
    if (remaining <= 0) {
      session.truncated = true;
      return;
    }
    let out = text;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > remaining) {
      out = Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8");
      session.truncated = true;
    }
    session.outputBytes += Buffer.byteLength(out, "utf8");
    if (!out) return;
    this.sendEvent({ type: "terminal:data", id: session.id, stream, chunk: out });
  }

  private onTerminalExit(
    session: TerminalSession,
    code: number | null,
    _signal: NodeJS.Signals | null,
  ): void {
    const tracked = this.terminals.get(session.id) === session;
    if (!tracked) return; // already killed/disposed; do not double-report
    if (session.running && session.commandId) {
      this.sendEvent({
        type: "terminal:command-end",
        id: session.id,
        commandId: session.commandId,
        exitCode: code ?? -1,
        cwd: session.cwd,
        truncated: session.truncated,
      });
    }
    session.running = false;
    session.commandId = null;
    session.token = null;
    this.terminals.delete(session.id);
    this.sendEvent({ type: "terminal:exit", id: session.id, code: code ?? null });
  }

  private terminalKill(p: IdeParams): unknown {
    const id = typeof p.id === "string" ? p.id : "";
    if (!id) throw new Error("terminal id is required");
    const session = this.terminals.get(id);
    if (!session) return { ok: true };
    this.terminals.delete(id);
    this.killChildTree(session.child);
    this.sendEvent({ type: "terminal:exit", id: session.id, code: null });
    return { ok: true };
  }

  private killChildTree(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      return;
    }
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill.exe", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        });
      } catch {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
      return;
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
}

// --- run-diff helpers (IDE extension) -------------------------------------
interface DiffOp { type: "equal" | "add" | "del"; text: string }

function splitDiffLines(text: string): string[] {
  return String(text).split(/\r?\n/);
}

function diffOps(before: string[], after: string[]): DiffOp[] {
  const ops: DiffOp[] = [];
  let start = 0;
  const minLen = Math.min(before.length, after.length);
  while (start < minLen && before[start] === after[start]) start += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  for (let i = 0; i < start; i += 1) ops.push({ type: "equal", text: before[i] });
  const bMid = before.slice(start, beforeEnd);
  const aMid = after.slice(start, afterEnd);
  const MAX_DP = 400;
  if (bMid.length <= MAX_DP && aMid.length <= MAX_DP) {
    const n = bMid.length;
    const m = aMid.length;
    const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = bMid[i] === aMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && bMid[i] === aMid[j]) { ops.push({ type: "equal", text: bMid[i] }); i += 1; j += 1; }
      else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { ops.push({ type: "add", text: aMid[j] }); j += 1; }
      else { ops.push({ type: "del", text: bMid[i] }); i += 1; }
    }
  } else {
    for (const line of bMid) ops.push({ type: "del", text: line });
    for (const line of aMid) ops.push({ type: "add", text: line });
  }
  for (let i = beforeEnd; i < before.length; i += 1) ops.push({ type: "equal", text: before[i] });
  return ops;
}

function diffLineStats(beforeText: string, afterText: string): { added: number; removed: number } {
  const ops = diffOps(splitDiffLines(beforeText), splitDiffLines(afterText));
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "add") added += 1;
    else if (op.type === "del") removed += 1;
  }
  return { added, removed };
}

function unifiedDiffFor(rel: string, beforeText: string, afterText: string): string {
  const before = splitDiffLines(beforeText);
  const after = splitDiffLines(afterText);
  const ops = diffOps(before, after);
  const changed: number[] = [];
  for (let i = 0; i < ops.length; i += 1) if (ops[i].type !== "equal") changed.push(i);
  const header = [`--- a/${rel}`, `+++ b/${rel}`];
  if (!changed.length) return [...header, "(no line changes)"].join("\n");
  const CONTEXT = 3;
  const groups: Array<{ from: number; to: number }> = [];
  for (const index of changed) {
    const last = groups[groups.length - 1];
    if (last && index - last.to <= CONTEXT * 2) last.to = index;
    else groups.push({ from: index, to: index });
  }
  const lines: string[] = [...header];
  let beforeLine = 0;
  let afterLine = 0;
  let opIndex = 0;
  const advanceCounts = (op: DiffOp) => {
    if (op.type !== "add") beforeLine += 1;
    if (op.type !== "del") afterLine += 1;
  };
  for (const group of groups) {
    const from = Math.max(0, group.from - CONTEXT);
    const to = Math.min(ops.length - 1, group.to + CONTEXT);
    while (opIndex < from) { advanceCounts(ops[opIndex]); opIndex += 1; }
    const bStart = beforeLine;
    const aStart = afterLine;
    let bCount = 0;
    let aCount = 0;
    const body: string[] = [];
    for (let i = from; i <= to; i += 1) {
      const op = ops[i];
      if (op.type === "equal") { body.push(" " + op.text); bCount += 1; aCount += 1; }
      else if (op.type === "add") { body.push("+" + op.text); aCount += 1; }
      else { body.push("-" + op.text); bCount += 1; }
    }
    lines.push(`@@ -${bStart + 1},${bCount} +${aStart + 1},${aCount} @@`);
    lines.push(...body);
    while (opIndex <= to) { advanceCounts(ops[opIndex]); opIndex += 1; }
  }
  const text = lines.join("\n");
  return text.length > 120_000 ? text.slice(0, 120_000) + "\n… [diff truncated]" : text;
}

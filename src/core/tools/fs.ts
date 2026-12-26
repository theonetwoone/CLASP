// Filesystem tools, all confined to the project root. Mutating tools snapshot
// via checkpoints before touching disk and return unified diffs.

import { execFile } from "child_process";
import { readTaskInputSegment } from "../agent/task-input";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { promisify } from "util";
import { pathToFileURL } from "url";
import { EvidenceStore } from "../kernel/evidence-store";
import { CheckpointStore } from "./checkpoints";
import { boundedUnifiedDiff } from "./diff";
import { Registry, ToolResult } from "./registry";
import { isSecretPath, SECRET_PATH_REFUSAL } from "../security/secrets";
import { defaultWorkspacePathPolicy, workspacePathExclusion, workspaceExclusionRoute, renderExclusionRoute } from "../workspace/path-policy";
import { pathAllowedExternal, pathWithinRoot } from "../workspace/external-authority";
import type { PayloadBudget } from "../context/request-budget";
import { cssSemanticIssues } from "./css-semantics";
import { nativeFileMetadata } from "./native-file-metadata";

/** Context slice the mutating fs handlers need. */
interface MutationCtx {
  root: string;
  runId: string;
  checkpoints: CheckpointStore;
  workspaceScope?: string[];
  hiddenPaths?: string[];
  readOnlyPaths?: string[];
  /** Managed local llama.cpp run: enables the destructive-shrink refusal. */
  localProvider?: boolean;
}

const execFileAsync = promisify(execFile);

const MAX_LIST_ENTRIES = 500;
const MAX_ROOT_OVERVIEW_ENTRIES = 220;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_CANDIDATES = 2000;
/** Default inspect window when no request payload budget is attached. */
const DEFAULT_UNBUDGETED_READ_BYTES = 24 * 1024;

/**
 * Normalize model-supplied paths: strip whitespace/newlines; if the value is an
 * absolute path under root, rewrite to a relative path (avoids root+absolute nest).
 */
export function normalizeProjectPath(root: string, p: string): string {
  let s = String(p ?? "").replace(/^\uFEFF/, "");
  // Collapse accidental multiline / padded path args (llama thrash: "\n\nglass-ab.html\n").
  s = s.replace(/[\r\n\u2028\u2029]+/g, "").replace(/[\t\v\f]+/g, "").trim();
  // Strip accidental quotes models wrap around paths.
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (!s) throw new Error("path is required");
  const resolvedRoot = path.resolve(root);
  // If the model pasted "root\nrel" or "root/rel" as one string, peel to relative.
  const rootPosix = resolvedRoot.split(path.sep).join("/").toLowerCase();
  const sPosix = s.split(path.sep).join("/");
  if (sPosix.toLowerCase().startsWith(rootPosix + "/") || sPosix.toLowerCase() === rootPosix) {
    const relFromPaste = sPosix.slice(rootPosix.length).replace(/^[/\\]+/, "");
    s = relFromPaste || ".";
  }
  if (path.isAbsolute(s)) {
    const abs = path.resolve(s);
    const rel = path.relative(resolvedRoot, abs);
    if (rel === "") return ".";
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
    throw new Error(`path escapes the project root: ${p}`);
  }
  // Reject empty / dot-dot after cleanup.
  const cleaned = s.replace(/^[.][/\\]+/, "");
  if (!cleaned || cleaned === ".") return cleaned || ".";
  return cleaned;
}

/** Resolve a user-supplied path inside the root; reject escapes (.., absolute
 *  paths outside root, other drive letters on Windows). Throws on escape. */
export function resolveWithin(root: string, p: string): string {
  if (!p || typeof p !== "string") throw new Error("path is required");
  const cleaned = normalizeProjectPath(root, p);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, cleaned);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel === "") return resolvedRoot;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path escapes the project root: ${p}`);
  }
  return resolved;
}

/**
 * Read-only resolver used by read_file/read_files/list_files.
 *
 * An absolute path outside the project is readable only when the task text
 * named it explicitly (see explicitExternalReadRoots). Mutation tools keep using
 * resolveWithin / resolveMutationWithin: external authority is reads only.
 */
export function resolveReadWithin(root: string, p: string, externalReadRoots?: readonly string[]): string {
  const input = String(p ?? "")
    .replace(/[\r\n\u2028\u2029]+/g, "")
    .trim()
    .replace(/^["'`]|["'`]$/g, "")
    .trim();
  if (!input) throw new Error("path is required");
  if (!path.isAbsolute(input)) return resolveWithin(root, input);
  const abs = path.resolve(input);
  if (pathWithinRoot(root, abs)) return abs;
  if (!pathAllowedExternal(externalReadRoots, abs)) {
    throw new Error(
      `path escapes the project root: ${p}. For a reverse-engineering target outside the project, name its absolute path in the task first.`,
    );
  }
  if (isSecretPath(abs)) throw new Error(SECRET_PATH_REFUSAL);
  return abs;
}

/** Resolve a mutation and, for delegated implementation packages, enforce the
 *  explicit file/directory boundary mechanically rather than trusting prose. */
export function resolveMutationWithin(
  root: string,
  p: string,
  workspaceScope?: string[],
): string {
  const resolved = resolveWithin(root, p);
  if (!workspaceScope?.length) return resolved;
  const resolvedRoot = path.resolve(root);
  const allowed = workspaceScope.some((rawScope) => {
    let scopeAbs: string;
    try {
      scopeAbs = resolveWithin(resolvedRoot, String(rawScope));
    } catch {
      return false;
    }
    if (resolved === scopeAbs) return true;
    // Existing files are exact targets; directories include descendants.
    if (fs.existsSync(scopeAbs) && !fs.statSync(scopeAbs).isDirectory()) return false;
    const rel = path.relative(scopeAbs, resolved);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
  if (!allowed) {
    throw new Error(
      `mutation path is outside delegated scope: ${p} (allowed: ${workspaceScope.join(", ")})`,
    );
  }
  return resolved;
}

function relPosix(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function hiddenPath(root: string, abs: string, hiddenPaths?: string[]): boolean {
  const rel = relPosix(root, abs).replace(/^\.\//, "").toLowerCase();
  return (hiddenPaths || []).some((raw) => {
    const hidden = String(raw || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "").toLowerCase();
    return !!hidden && (rel === hidden || rel.startsWith(`${hidden}/`));
  });
}

/** Session stores are never ordinary workspace source. Copies such as
 * "gemini run .clasp" are excluded as well as the live `.clasp` directory;
 * explicit history/import tools own access to those records. */
function frameworkSessionPath(root: string, abs: string): boolean {
  return workspacePathExclusion(root, abs) === "clasp-store";
}

/** Current-run screenshot evidence is readable as pixels; it is never project source. */
function currentRunShotPath(root: string, abs: string, runId?: string): boolean {
  if (!runId) return false;
  const rel = relPosix(root, abs).replace(/^\.\//, "").toLowerCase();
  const prefix = `.clasp/shots/${String(runId).toLowerCase()}/`;
  return rel.startsWith(prefix) && /\.(?:png|jpe?g|webp|gif)$/i.test(rel);
}

function assertVisible(root: string, abs: string, hiddenPaths?: string[], allowRunShot?: string): void {
  // SECRET FILES FIRST, and before every other consideration: this is the one
  // choke point list_files, read_file/read_files, search_files, find_references,
  // edit_file, write_file and delete_file all pass through, so a single check here
  // covers every way a value could be read or rewritten — including search, which
  // would otherwise leak a value one match at a time. The keys remain USABLE: they
  // reach the process through the configuration path, not through a file tool.
  if (isSecretPath(relPosix(root, abs))) {
    throw new Error(SECRET_PATH_REFUSAL);
  }
  if (frameworkSessionPath(root, abs) && !currentRunShotPath(root, abs, allowRunShot)) {
    // A dead-end refusal is why the same wrong tool was tried in three separate
    // runs. Name what this is and which tool does reach it, from the same
    // policy switch that refused it.
    const route = workspaceExclusionRoute(root, abs);
    const rel = relPosix(root, abs) || abs;
    throw new Error(
      `workspace file tools cannot reach ${rel}: ${route ? renderExclusionRoute(route) : "this path is out of scope for project source."} ` +
        "Run project_info for the full routing map.",
    );
  }
  if (hiddenPath(root, abs, hiddenPaths)) throw new Error("path is unavailable in this controlled run");
}

function assertMutable(root: string, abs: string, readOnlyPaths?: string[]): void {
  if (hiddenPath(root, abs, readOnlyPaths)) {
    throw new Error("path is read-only in this controlled run");
  }
}

/** Generated artifacts obey the same workspace, hidden/secret and immutable
 * fixture boundaries as ordinary file tools. Validate every destination before
 * a multi-file producer writes any of them. */
export function resolveArtifactPath(ctx: import("./registry").ToolContext, value: string, mutation = false): string {
  const abs = mutation ? resolveMutationWithin(ctx.root, value, ctx.workspaceScope) : resolveWithin(ctx.root, value);
  assertVisible(ctx.root, abs, ctx.hiddenPaths);
  if (mutation) assertMutable(ctx.root, abs, ctx.readOnlyPaths);
  return abs;
}

/** A completed mkdir can be followed by a fresh sibling at the workspace
 * root. Keep this narrower than a path mutation key: no edits, aliases,
 * nested paths, existing entries (including dangling links), or stale guards.
 * The caller must pin omitted write modes to create before dispatch. */
export function freshSiblingAfterMkdir(
  ctx: import("./registry").ToolContext,
  made: unknown,
  pending: { name: string; arguments?: Record<string, unknown> },
): boolean {
  const args = pending.arguments;
  if (!args || (pending.name !== "create_dir" && pending.name !== "write_file")) return false;
  if (pending.name === "write_file" && ((args.mode !== undefined && args.mode !== "create") ||
      args.expectedSha256 !== undefined || args.expectedBytes !== undefined || args.allowShrink === true)) return false;
  const plain = (value: unknown): value is string =>
    typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,239}$/u.test(value) &&
    !/[. ]$/.test(value) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(value);
  if (!plain(made) || !plain(args.path) || made.toLowerCase() === args.path.toLowerCase()) return false;
  try {
    const dir = resolveArtifactPath(ctx, made, true);
    const target = resolveArtifactPath(ctx, args.path, true);
    return fs.lstatSync(ctx.root).isDirectory() && fs.lstatSync(dir).isDirectory() &&
      fs.lstatSync(target, { throwIfNoEntry: false }) === undefined;
  } catch {
    // Unknown scope, visibility or file status requires a fresh turn.
    return false;
  }
}

async function sha256File(abs: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(abs);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function finiteInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Number.isInteger(parsed) ? parsed : null;
}

/** Read an exact, resumable byte window. Offsets are zero-based and endByte is exclusive. */
async function readFileBytes(
  abs: string,
  rel: string,
  args: Record<string, unknown>,
  payloadBudget?: PayloadBudget,
): Promise<ToolResult> {
  const stat = await fs.promises.stat(abs);
  const totalBytes = stat.size;
  const startRaw = finiteInteger(args.startByte);
  const endRaw = finiteInteger(args.endByte);
  const requestedStart = Math.max(0, startRaw ?? 0);
  if (requestedStart > totalBytes) {
    return { ok: false, output: "", error: `startByte ${requestedStart} exceeds file size ${totalBytes}` };
  }
  const maxReadBytes = Math.max(
    0,
    Math.floor(payloadBudget?.maxReadBytes ?? (startRaw == null && endRaw == null ? DEFAULT_UNBUDGETED_READ_BYTES : totalBytes)),
  );
  const requestedEnd = endRaw ?? Math.min(totalBytes, requestedStart + maxReadBytes);
  if (requestedEnd < requestedStart) {
    return { ok: false, output: "", error: "endByte must be greater than or equal to startByte" };
  }
  const cappedEnd = Math.min(totalBytes, requestedEnd, requestedStart + maxReadBytes);
  // Read at most three extra bytes so an end boundary can include the rest of
  // a UTF-8 code point. If an arbitrary start lands on a continuation byte,
  // advance to the next complete character and report the actual offset.
  const readLength = Math.min(totalBytes - requestedStart, cappedEnd - requestedStart + 3);
  const handle = await fs.promises.open(abs, "r");
  let buffer = Buffer.alloc(Math.max(0, readLength));
  try {
    if (buffer.length) {
      const read = await handle.read(buffer, 0, buffer.length, requestedStart);
      buffer = buffer.subarray(0, read.bytesRead);
    }
  } finally {
    await handle.close();
  }
  let localStart = 0;
  while (localStart < buffer.length && (buffer[localStart] & 0xc0) === 0x80) localStart += 1;
  let localEnd = Math.min(buffer.length, cappedEnd - requestedStart);
  while (localEnd < buffer.length && (buffer[localEnd] & 0xc0) === 0x80) localEnd += 1;
  if (localEnd < localStart) localEnd = localStart;
  const actualStart = requestedStart + localStart;
  const actualEnd = requestedStart + localEnd;
  const content = buffer.subarray(localStart, localEnd).toString("utf8");
  const sha256 = await sha256File(abs);
  const hasMore = actualEnd < totalBytes;
  const continuation = hasMore
    ? `CONTINUE: read_file path=${JSON.stringify(rel)} startByte=${actualEnd} (endByte is exclusive).`
    : "BYTE WINDOW COMPLETE: the end of the file was reached.";
  return {
    ok: true,
    output:
      `${rel} (bytes ${actualStart}-${actualEnd} of ${totalBytes}; end exclusive; sha256 ${sha256})\n` +
      content +
      `\n… ${continuation}`,
    data: {
      path: rel,
      mode: "bytes",
      totalBytes,
      startByte: actualStart,
      endByte: actualEnd,
      hasMore,
      ...(hasMore ? { nextStartByte: actualEnd } : {}),
      sha256,
    },
  };
}

// ---------------------------------------------------------------------------
// Individual handlers
// ---------------------------------------------------------------------------

/** Compact structural map for a large file. This is deliberately cheap: the
 *  model gets line anchors for the few regions it is likely to edit, without a
 *  second full read. Sections are heuristic hints, never content claims. */
function outlineEntry(lineNumber: number, line: string): string | null {
  const text = String(line || "");
  const trim = text.trim();
  if (!trim) return null;
  let label = "";
  const html = /^<(header|main|footer|nav|section|article|aside|form|script|style)\b([^>]*)>/i.exec(trim);
  if (html) {
    const attrs = String(html[2] || "");
    const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const cls = /\bclass\s*=\s*["']([^"']+)["']/i.exec(attrs);
    label = `<${html[1].toLowerCase()}${id ? `#${id[1]}` : ""}${cls ? `.${cls[1].split(/\s+/).slice(0, 2).join(".")}` : ""}>`;
  } else if (/^<!--/.test(trim)) {
    label = `<!-- ${trim.replace(/^<!--\s*/, "").replace(/-->$/, "").slice(0, 70)}`;
  } else if (/^\s*\/\*/.test(text)) {
    label = `/* ${trim.replace(/^\/\*\s*/, "").replace(/\*\/$/, "").slice(0, 70)}`;
  } else if (/^#{1,4}\s+/.test(trim)) {
    label = trim;
  } else {
    const js = /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(trim)
      || /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(trim)
      || /^\/\/\s*[-=]{2,}\s*(.+?)\s*[-=]{2,}$/.exec(trim)
      || /^@media\b/.exec(trim);
    if (js) label = js[1] ? `${js[0].includes("function") ? "function" : js[0].includes("class") ? "class" : "binding"} ${js[1]}` : trim.slice(0, 70);
  }
  if (!label) return null;
  return `${lineNumber}\t${label.slice(0, 100)}`;
}
async function readFile(
  args: Record<string, unknown>,
  root: string,
  hiddenPaths?: string[],
  payloadBudget?: PayloadBudget,
  externalReadRoots?: readonly string[],
  runId?: string,
): Promise<ToolResult> {
  const abs = resolveReadWithin(root, String(args.path), externalReadRoots);
  assertVisible(root, abs, hiddenPaths, runId);
  if (!fs.existsSync(abs)) return { ok: false, output: "", error: `file not found: ${args.path}` };
  if (!fs.statSync(abs).isFile()) return { ok: false, output: "", error: `not a file: ${args.path}` };
  const byteMode = args.startByte != null || args.endByte != null;
  if (byteMode && (args.startLine != null || args.endLine != null)) {
    return { ok: false, output: "", error: "choose either byte offsets or line ranges, not both" };
  }
  const rel = pathWithinRoot(root, abs) ? relPosix(root, abs) : abs;
  const imageMime: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };
  const mime = imageMime[path.extname(abs).toLowerCase()];
  if (mime) {
    const sha256 = await sha256File(abs);
    const bytes = fs.statSync(abs).size;
    const output = `${rel}: image (${mime}, ${bytes} bytes), original sha256 ${sha256}. This is image evidence, not text. Compare this identity with the attachment manifest; no text decoding or re-hashing is needed.`;
    // The normal typed-result allocator handles provider modality support and
    // omissions. Do not decode binary images into replacement-character prose.
    const fits = currentRunShotPath(root, abs, runId) || bytes * 4 / 3 <= (payloadBudget?.maxReadBytes ?? DEFAULT_UNBUDGETED_READ_BYTES);
    const receipt = output + (fits ? "" : " Image payload exceeds this request's allocation; pixels were not supplied in this result. Original remains available at the resource reference.");
    return { ok: true, output: receipt,
      content: { interpretation: "observation", evidenceRefs: [], parts: [
        { type: "text", text: receipt },
        { type: "resource", uri: pathToFileURL(abs).href, mime, name: rel },
        ...(fits ? [{ type: "image" as const, image: { mime, name: rel, data: fs.readFileSync(abs).toString("base64") } }] : []),
      ] } };
  }
  if (byteMode) return await readFileBytes(abs, rel, args, payloadBudget);
  if (args.startLine == null && args.endLine == null) {
    const native = await nativeFileMetadata(abs, rel);
    if (native) return native;
  }
  const finiteLine = (value: unknown, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
  };
  const start = Math.max(1, finiteLine(args.startLine, 1));
  const requestedEnd = args.endLine == null
    ? Number.MAX_SAFE_INTEGER
    : Math.max(start, finiteLine(args.endLine, start));
  const explicitRange = args.startLine != null || args.endLine != null;
  const maxReadBytes = Math.max(
    0,
    Math.floor(
      payloadBudget?.maxReadBytes ??
        (explicitRange ? Number.MAX_SAFE_INTEGER : DEFAULT_UNBUDGETED_READ_BYTES),
    ),
  );
  const selected: string[] = [];
  let selectedBytes = 0;
  let total = 0;
  let byteCapped = false;
  const outline: string[] = [];

  // Stream to preserve complete lines and learn the true extent without
  // loading a large file into memory. The allowance comes from the active
  // provider request rather than a fixed CLASP chunk size.
  const input = fs.createReadStream(abs, { encoding: "utf8" });
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      total += 1;
      if (outline.length < 18) {
        const entry = outlineEntry(total, line);
        if (entry) outline.push(entry);
      }
      if (total < start || total > requestedEnd || byteCapped) continue;
      const prefix = `${total}\t`;
      const lineBytes = Buffer.byteLength(`${prefix}${line}\n`, "utf8");
      if (selectedBytes + lineBytes <= maxReadBytes) {
        selected.push(line);
        selectedBytes += lineBytes;
        continue;
      }
      byteCapped = true;
    }
  } finally {
    reader.close();
  }
  // Preserve the historical empty-file shape (one numbered empty line).
  if (total === 0) total = 1;
  const actualEnd = selected.length ? start + selected.length - 1 : Math.min(start - 1, total);
  const suffixes: string[] = [];
  if (byteCapped) {
    suffixes.push(
      `request-aware output allowance reached at ${maxReadBytes} bytes; complete lines were preserved`,
    );
  }
  if (actualEnd < total) suffixes.push(`truncated (${total - actualEnd} more lines; use startLine/endLine)`);
  const numbered = selected.length
    ? selected.map((line, index) => `${start + index}\t${line}`).join("\n")
    : `${start}\t`;
  const suffix = suffixes.length ? `\n… ${suffixes.join("; ")}` : "";
  const sha256 = await sha256File(abs);
  const totalBytes = fs.statSync(abs).size;
  const requestedRangeComplete = requestedEnd < Number.MAX_SAFE_INTEGER && requestedEnd <= total;
  const nextStartLine = Math.max(start, actualEnd + 1);
  const hasMore = byteCapped || (!requestedRangeComplete && actualEnd < total);
  const continuation = hasMore
    ? `CONTINUE: read_file path=${JSON.stringify(rel)} startLine=${nextStartLine}.`
    : requestedRangeComplete && requestedEnd < total
      ? `REQUESTED SECTION COMPLETE: lines ${start}-${requestedEnd} were returned; the file continues through line ${total}.`
      : "READ COMPLETE: the end of the file was reached.";
  return {
    ok: true,
    output:
      `${rel} (${total} lines, ${totalBytes} bytes) sha256 ${sha256}` +
      (outline.length && total > 260
        ? `\nOUTLINE (line anchors; use startLine/endLine for focused reads):\n${outline.join("\n")}`
        : "") +
      `\n${numbered}${suffix}\n… ${continuation}`,
    data: {
      path: rel,
      mode: "lines",
      totalLines: total,
      totalBytes,
      startLine: start,
      endLine: actualEnd,
      hasMore,
      ...(hasMore ? { nextStartLine } : {}),
      sha256,
      ...(outline.length && total > 260 ? { outline } : {}),
    },
  };
}

async function readFiles(
  args: Record<string, unknown>,
  root: string,
  hiddenPaths?: string[],
  payloadBudget?: PayloadBudget,
  externalReadRoots?: readonly string[],
  runId?: string,
): Promise<ToolResult> {
  const requested = Array.isArray(args.files) ? args.files : [];
  if (!requested.length) {
    return { ok: false, output: "", error: "files must contain at least one read request" };
  }
  const reads: Array<{
    path: string;
    ok: boolean;
    output: string;
    error?: string;
    data?: Record<string, unknown>;
  }> = [];
  let remainingBytes = Math.max(
    0,
    Math.floor(payloadBudget?.maxBatchBytes ?? Number.MAX_SAFE_INTEGER),
  );
  for (let requestIndex = 0; requestIndex < requested.length; requestIndex += 1) {
    const raw = requested[requestIndex];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      reads.push({ path: "", ok: false, output: "", error: "each files item must be an object" });
      continue;
    }
    const item = raw as Record<string, unknown>;
    const filePath = typeof item.path === "string" ? item.path.trim() : "";
    if (!filePath) {
      reads.push({ path: "", ok: false, output: "", error: "each files item requires a non-empty path" });
      continue;
    }
    // A BATCHED read must refuse a secret path exactly as a single read does. This is
    // an explicit check rather than a delegated one because the batch path assembles
    // its own per-file result, and the secret probe measured the difference: the
    // single read refused while this one returned the file's contents.
    if (isSecretPath(relPosix(root, resolveReadWithin(root, filePath, externalReadRoots)))) {
      reads.push({ path: filePath, ok: false, output: "", error: SECRET_PATH_REFUSAL });
      continue;
    }
    let result: ToolResult;
    try {
      const remainingFiles = requested.length - requestIndex;
      const perFileBytes = Math.max(
        0,
        Math.min(
          Math.floor(payloadBudget?.maxReadBytes ?? Number.MAX_SAFE_INTEGER),
          Math.floor(remainingBytes / Math.max(1, remainingFiles)),
        ),
      );
      result = await readFile(
        {
          path: filePath,
          ...(item.startLine != null ? { startLine: item.startLine } : {}),
          ...(item.endLine != null ? { endLine: item.endLine } : {}),
          ...(item.startByte != null ? { startByte: item.startByte } : {}),
          ...(item.endByte != null ? { endByte: item.endByte } : {}),
        },
        root,
        hiddenPaths,
        payloadBudget
          ? { ...payloadBudget, maxReadBytes: perFileBytes, maxInlineChars: perFileBytes }
          : undefined,
        externalReadRoots,
        runId,
      );
    } catch (error) {
      result = {
        ok: false,
        output: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    reads.push({
      path: filePath,
      ok: result.ok,
      // Do not silently elide the middle of a focused read. The shared
      // model-envelope guard can bound the aggregate while every individual
      // source result retains its explicit continuation receipt.
      output: result.ok ? result.output : "",
      ...(result.data ? { data: { ...result.data } } : {}),
      ...(result.ok ? {} : { error: result.error || result.output || "read failed" }),
    });
    remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(result.output || "", "utf8"));
  }
  const output = reads
    .map((item, index) =>
      [
        `## READ ${index + 1}/${reads.length}: ${item.path || "(invalid request)"}`,
        item.ok ? item.output : `error: ${item.error || "read failed"}`,
      ].join("\n"),
    )
    .join("\n\n");
  const ok = reads.every((item) => item.ok);
  return {
    ok,
    output,
    data: { reads },
    ...(ok ? {} : { error: "one or more batch reads failed; successful reads remain available in the output" }),
  };
}

/** Glob-ish matcher: * within a segment, ** across segments, ? one char. */
function globToRegex(glob: string): RegExp {
  const re = glob
    .split("/")
    .map((seg) =>
      seg
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "__DSTAR__")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/__DSTAR__/g, ".*"),
    )
    .join("/");
  return new RegExp(`^${re}$`);
}

export function expandBraceGlobs(glob: string, max = 16): string[] {
  let expanded = [String(glob || "")];
  for (;;) {
    let changed = false;
    const next: string[] = [];
    for (const value of expanded) {
      const match = /\{([^{}]+)\}/.exec(value);
      if (!match) {
        next.push(value);
        continue;
      }
      const alternatives = match[1]
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (alternatives.length < 2) {
        next.push(value);
        continue;
      }
      changed = true;
      for (const alternative of alternatives) {
        next.push(`${value.slice(0, match.index)}${alternative}${value.slice(match.index + match[0].length)}`);
        if (next.length >= max) break;
      }
      if (next.length >= max) break;
    }
    expanded = [...new Set(next)].slice(0, max);
    if (!changed || expanded.length >= max) return expanded;
  }
}

export function projectPathPriority(filePath: string): number {
  const file = String(filePath || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (file === "src" || file === "src/main" || file.startsWith("src/main/")) return 0;
  if (file === "src/renderer" || file.startsWith("src/renderer/") || file === "src/core" || file.startsWith("src/core/")) return 10;
  if (file === "packages" || file.startsWith("packages/") || file === "apps" || file.startsWith("apps/")) return 20;
  if (file === "scripts" || file.startsWith("scripts/")) return 40;
  if (file.startsWith("src/scripts/") || /(^|\/)(?:test|tests|__tests__|fixtures)(\/|$)/.test(file)) return 100;
  if (file === "tmp" || file.startsWith("tmp/") || /(^|\/)tmp(\/|$)/.test(file)) return 500;
  if (file === "benchmark-runs" || file.startsWith("benchmark-runs/") || file.startsWith("benchmark-results/")) return 600;
  if (file.startsWith(".")) return 300;
  return 150;
}

/** List cache/test-output copies at low rank; still hide dependencies, generated trees, and stores. */
function listableWorkspacePath(root: string, candidate: string): boolean {
  const exclusion = workspacePathExclusion(root, candidate);
  if (!exclusion) return true;
  return exclusion === "cache" || exclusion === "test-output";
}

async function* walk(dir: string, root: string): AsyncGenerator<string> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => {
    const left = relPosix(root, path.join(dir, a.name));
    const right = relPosix(root, path.join(dir, b.name));
    return projectPathPriority(left) - projectPathPriority(right) || a.name.localeCompare(b.name);
  });
  for (const e of entries) {
    // The path policy classifies .git as a cache, and discovery deliberately
    // includes some caches. Keep both Git directories and worktree pointer
    // files out of broad listings. Explicit paths and .github remain available.
    if (e.name.toLowerCase() === ".git") continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (listableWorkspacePath(root, abs)) yield* walk(abs, root);
    } else {
      yield abs;
    }
  }
}

/**
 * Read-only listing for a user-named external path. Kept separate from `walk`
 * because workspace discovery intentionally stops at outside-root; here the
 * user's explicit path IS the scope, and we return absolute paths so the model
 * can hand the executable to the REA MCP tools without another path translation.
 */
export function listExternalFiles(base: string, args: Record<string, unknown>): ToolResult {
  if (!fs.existsSync(base)) return { ok: false, output: "", error: `path not found: ${args.path}` };
  const patternValue = args.pattern ? String(args.pattern).replace(/\\/g, "/") : "";
  const expanded = patternValue ? expandBraceGlobs(patternValue) : [];
  const patterns = expanded.map((value) => globToRegex(value));
  const basenamePatterns = expanded.filter((value) => !value.includes("/")).map((value) => globToRegex(value));
  const matches = (abs: string): boolean => {
    if (!patterns.length) return true;
    const rel = path.relative(base, abs).split(path.sep).join("/");
    return patterns.some((pattern) => pattern.test(rel)) || basenamePatterns.some((pattern) => pattern.test(path.basename(abs)));
  };
  if (fs.statSync(base).isFile()) {
    return { ok: true, output: isSecretPath(base) ? "" : base };
  }
  const out: string[] = [];
  const limit = 200;
  const pending = [base];
  while (pending.length && out.length < limit) {
    const dir = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(abs);
      else if (!isSecretPath(abs) && matches(abs)) out.push(abs);
      if (out.length >= limit) break;
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  const suffix = out.length >= limit ? `\n… capped at ${limit} entries` : "";
  return { ok: true, output: out.join("\n") + suffix || "(no files)" };
}

async function listFiles(
  args: Record<string, unknown>,
  root: string,
  hiddenPaths?: string[],
  externalReadRoots?: readonly string[],
): Promise<ToolResult> {
  const base = resolveReadWithin(root, String(args.path || "."), externalReadRoots);
  if (!pathWithinRoot(root, base)) {
    return listExternalFiles(base, args);
  }
  assertVisible(root, base, hiddenPaths);
  if (!fs.existsSync(base)) return { ok: false, output: "", error: `path not found: ${args.path}` };
  const patternValue = args.pattern ? String(args.pattern).replace(/\\/g, "/") : "";
  const expandedPatterns = patternValue ? expandBraceGlobs(patternValue) : [];
  const patterns = expandedPatterns.map((value) => globToRegex(value));
  // A single-segment glob such as `*.html` is conventionally understood as
  // "find these beneath the listed directory". Match it against basenames as
  // well as full project-relative paths; slash-bearing globs keep their exact
  // scoped semantics. This avoids a false `(no files)` followed by expensive
  // tree enumeration merely because the caller omitted `**/`.
  const basenamePatterns = expandedPatterns
    .filter((value) => !value.includes("/"))
    .map((value) => globToRegex(value));
  const out: string[] = [];
  const rootListing = path.resolve(base) === path.resolve(root);
  const entryLimit = rootListing && !patternValue
    ? MAX_ROOT_OVERVIEW_ENTRIES
    : MAX_LIST_ENTRIES;
  if (fs.statSync(base).isFile()) {
    if (!hiddenPath(root, base, hiddenPaths)) out.push(relPosix(root, base));
  } else {
    for await (const abs of walk(base, root)) {
      if (hiddenPath(root, abs, hiddenPaths)) continue;
      const rel = relPosix(root, abs);
      if (
        patterns.length &&
        !patterns.some((pattern) => pattern.test(rel)) &&
        !basenamePatterns.some((pattern) => pattern.test(path.basename(rel)))
      ) continue;
      out.push(rel);
      if (out.length >= entryLimit) break;
    }
  }
  out.sort((a, b) =>
    rootListing
      ? projectPathPriority(a) - projectPathPriority(b) || a.localeCompare(b)
      : a.localeCompare(b),
  );
  const suffix = out.length >= entryLimit ? `\n… capped at ${entryLimit} entries` : "";
  return { ok: true, output: out.join("\n") + suffix || "(no files)" };
}

export interface SearchHit {
  file: string;
  line: number;
  text: string;
}

/** Prefer living project sources over copied audits, benchmark corpora, and
 * fixtures for an unscoped root search. Lower-priority hits are not hidden;
 * an explicit search path bypasses this ranking entirely. */
export function rankRootSearchHits(hits: SearchHit[]): SearchHit[] {
  return hits
    .map((hit, index) => ({ hit, index, rank: projectPathPriority(hit.file) }))
    .sort((a, b) => a.rank - b.rank || a.hit.file.localeCompare(b.hit.file) || a.hit.line - b.hit.line || a.index - b.index)
    .map((item) => item.hit);
}

export function filenameSearchHint(pattern: string): string | null {
  const value = String(pattern || "").trim();
  if (!/(?:\\?\.)[a-z0-9]{1,8}\$$/i.test(value)) return null;
  const extension = value.match(/(?:\\?\.)([a-z0-9]{1,8})\$$/i)?.[1] || "*";
  return `NOTE: search_files searches file CONTENT, not filenames. To find matching paths use list_files with pattern=**/*.${extension}.`;
}

export function filenameOnlySearchExtensions(pattern: string): string[] {
  const value = String(pattern || "").trim();
  const matches = [...value.matchAll(/\\?\.([a-z0-9]{1,8})\$/gi)];
  if (!matches.length) return [];
  const remainder = value
    .replace(/\\?\.[a-z0-9]{1,8}\$/gi, "")
    .replace(/\(\?:/g, "(")
    .replace(/[|()\s]/g, "");
  if (remainder) return [];
  return [...new Set(matches.map((match) => String(match[1] || "").toLowerCase()).filter(Boolean))];
}

async function filenameFallbackPaths(
  root: string,
  base: string,
  extensions: string[],
  hiddenPaths?: string[],
  max = 100,
): Promise<string[]> {
  const wanted = new Set(extensions.map((extension) => `.${extension.toLowerCase()}`));
  const paths: string[] = [];
  if (!fs.existsSync(base)) return paths;
  if (fs.statSync(base).isFile()) {
    if (!hiddenPath(root, base, hiddenPaths) && !isSecretPath(relPosix(root, base)) && wanted.has(path.extname(base).toLowerCase())) {
      paths.push(relPosix(root, base));
    }
  } else {
    for await (const abs of walk(base, root)) {
      if (hiddenPath(root, abs, hiddenPaths)) continue;
      // A NAME listing is a read too: a secret file must not appear here either.
      if (isSecretPath(relPosix(root, abs))) continue;
      if (!wanted.has(path.extname(abs).toLowerCase())) continue;
      paths.push(relPosix(root, abs));
      if (paths.length >= max) break;
    }
  }
  const rootListing = path.resolve(base) === path.resolve(root);
  paths.sort((a, b) =>
    rootListing
      ? projectPathPriority(a) - projectPathPriority(b) || a.localeCompare(b)
      : a.localeCompare(b),
  );
  return paths;
}

let rgAvailable: boolean | null = null;
async function hasRg(): Promise<boolean> {
  if (rgAvailable !== null) return rgAvailable;
  try {
    await execFileAsync("rg", ["--version"]);
    rgAvailable = true;
  } catch {
    rgAvailable = false;
  }
  return rgAvailable;
}

async function searchWithRg(root: string, pattern: string, subPath?: string): Promise<SearchHit[] | null> {
  try {
    const rgArgs = [
      "--line-number", "--with-filename", "--no-heading", "--color", "never", "--sort", "path",
      "--max-count", String(subPath ? MAX_SEARCH_RESULTS : 50),
      "-g", "!node_modules", "-g", "!.git", "-g", "!dist", "-g", "!.clasp",
      "-g", "!build", "-g", "!release", "-g", "!out", "-g", "!coverage",
      "-g", "!.cache", "-g", "!cache", "-g", "!tmp", "-g", "!temp",
      "-g", "!test-results", "-g", "!test-output", "-g", "!benchmark-runs",
      pattern, subPath ?? ".",
    ];
    const { stdout } = await execFileAsync("rg", rgArgs, {
      cwd: root,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    const hits: SearchHit[] = [];
    // ripgrep emits CRLF on Windows. Leaving the trailing CR makes `.*` stop
    // before the line ending, so valid hits silently fail this parser and are
    // reported as "(no matches)".
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^([^:]+):(\d+):(.*)$/.exec(line);
      if (m) hits.push({ file: m[1].split(path.sep).join("/"), line: Number(m[2]), text: m[3] });
      if (hits.length >= MAX_SEARCH_CANDIDATES) break;
    }
    return hits;
  } catch (err) {
    // rg exits 1 for "no matches" — that's a valid empty result.
    if ((err as { code?: number }).code === 1) return [];
    return null;
  }
}

async function searchFallback(
  root: string,
  pattern: string,
  base: string,
  hiddenPaths?: string[],
): Promise<SearchHit[]> {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")); // literal
  }
  const hits: SearchHit[] = [];
  const stat = fs.statSync(base);
  const files: string[] = [];
  if (stat.isFile()) {
    files.push(base);
  } else {
    for await (const abs of walk(base, root)) files.push(abs);
  }
  for (const abs of files) {
    if (hiddenPath(root, abs, hiddenPaths)) continue;
    if (hits.length >= MAX_SEARCH_CANDIDATES) break;
    if (fs.statSync(abs).size > 1024 * 1024) continue;
    let content: string;
    try {
      content = await fs.promises.readFile(abs, "utf8");
    } catch {
      continue; // binary / unreadable
    }
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push({ file: relPosix(root, abs), line: i + 1, text: lines[i] });
        if (hits.length >= MAX_SEARCH_CANDIDATES) break;
      }
    }
  }
  return hits;
}

async function searchFiles(
  args: Record<string, unknown>,
  root: string,
  hiddenPaths?: string[],
): Promise<ToolResult> {
  const pattern = String(args.pattern ?? "");
  if (!pattern) return { ok: false, output: "", error: "pattern is required" };
  const subPath = args.path ? String(args.path) : undefined;
  if (subPath) assertVisible(root, resolveWithin(root, subPath), hiddenPaths);
  let hits: SearchHit[] | null = null;
  if (await hasRg()) hits = await searchWithRg(root, pattern, subPath);
  if (hits === null) {
    hits = await searchFallback(root, pattern, resolveWithin(root, subPath ?? "."), hiddenPaths);
  }
  hits = hits.filter((hit) => {
    const abs = resolveWithin(root, hit.file);
    // Secret files are filtered out of SEARCH RESULTS as well as out of direct reads.
    // A content search is the one tool that surfaces a value without ever being asked
    // for the file, and the secret probe caught exactly that leak before this line
    // existed. `searchFallback` carries the same rule for the non-ripgrep path.
    if (isSecretPath(relPosix(root, abs))) return false;
    return !(subPath ? frameworkSessionPath(root, abs) : defaultWorkspacePathPolicy.isExcluded(root, abs)) && !hiddenPath(root, abs, hiddenPaths);
  });
  if (!subPath) hits = rankRootSearchHits(hits);
  hits = hits.slice(0, MAX_SEARCH_RESULTS);
  const output = hits.map((h) => `${h.file}:${h.line}: ${h.text.trimEnd()}`).join("\n");
  const hint = filenameSearchHint(pattern);
  const filenameExtensions = filenameOnlySearchExtensions(pattern);
  const filenameFallback = !hits.length && filenameExtensions.length
    ? await filenameFallbackPaths(
        root,
        resolveWithin(root, subPath ?? "."),
        filenameExtensions,
        hiddenPaths,
      )
    : [];
  return {
    ok: true,
    output:
      (hint ? `${hint}\n` : "") +
      (hits.length
        ? output + (hits.length >= MAX_SEARCH_RESULTS ? `\n… capped at ${MAX_SEARCH_RESULTS} results` : "")
        : filenameFallback.length
          ? `(no content matches)\nFILENAME FALLBACK (observed paths; contents not read):\n${filenameFallback.join("\n")}`
          : "(no matches)"),
    data: {
      engine: (await hasRg()) ? "rg" : "fallback",
      count: hits.length,
      filenameFallbackCount: filenameFallback.length,
    },
  };
}

// ---------------------------------------------------------------------------
// find_references — relation mapping for a change ("who is affected?")
// ---------------------------------------------------------------------------

export interface ReferenceSite {
  file: string;
  line: number;
  text: string;
}

export interface ReferenceGroup {
  file: string;
  /** defines = the declaration lives here; imports = this file's own import line
   *  resolves to the defining file; mentions-only = the symbol appears here but no
   *  import edge resolved (aliased, dynamic, or indirect), reported as such. */
  role: "defines" | "imports" | "mentions-only";
  importers: string[];
  sites: ReferenceSite[];
  moreSites: number;
}

export interface ReferenceReport {
  symbol: string;
  scope: string;
  definer: string | null;
  groups: ReferenceGroup[];
  fileCount: number;
  importerCount: number;
  mentionsOnlyCount: number;
  truncated: boolean;
  engine: "rg" | "fallback";
}

const MAX_REFERENCE_FILES = 40;
const MAX_REFERENCE_SITES_PER_FILE = 3;
const MAX_REFERENCE_HITS = 4000;
const MAX_REFERENCE_FILE_BYTES = 2 * 1024 * 1024;

/** Declaration forms per language family. These are grammar, not intent matching:
 *  a line is a definition only when it *declares* the symbol, which is what makes
 *  the definition/usage split mechanical instead of guessed. */
const DEFINITION_FORMS: { exts: string[]; pattern: string }[] = [
  {
    exts: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    pattern:
      "(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+SYM\\b" +
      "|(?:export\\s+)?(?:abstract\\s+)?class\\s+SYM\\b" +
      "|(?:export\\s+)?interface\\s+SYM\\b" +
      "|(?:export\\s+)?type\\s+SYM\\b" +
      "|(?:export\\s+)?enum\\s+SYM\\b" +
      "|(?:export\\s+)?(?:const|let|var)\\s+SYM\\b",
  },
  { exts: [".py"], pattern: "^\\s*(?:async\\s+)?def\\s+SYM\\b|^\\s*class\\s+SYM\\b" },
  { exts: [".rb"], pattern: "^\\s*def\\s+SYM\\b|^\\s*class\\s+SYM\\b|^\\s*module\\s+SYM\\b" },
  { exts: [".go"], pattern: "^func\\s+(?:\\([^)]*\\)\\s*)?SYM\\b|^type\\s+SYM\\b|^var\\s+SYM\\b|^const\\s+SYM\\b" },
  { exts: [".rs"], pattern: "(?:pub\\s+)?(?:async\\s+)?fn\\s+SYM\\b|(?:pub\\s+)?(?:struct|enum|trait|impl)\\s+SYM\\b" },
  { exts: [".java", ".kt", ".kts", ".cs", ".swift", ".scala"], pattern: "(?:class|interface|enum|record|object)\\s+SYM\\b|SYM\\s*\\(" },
  { exts: [".c", ".h", ".cc", ".cpp", ".hpp", ".cxx", ".m", ".mm"], pattern: "^[\\w\\s*&:<>,]*\\bSYM\\s*\\(" },
  { exts: [".php"], pattern: "function\\s+SYM\\b|class\\s+SYM\\b" },
  { exts: [".sh", ".bash", ".zsh"], pattern: "^\\s*(?:function\\s+)?SYM\\s*\\(\\)" },
];

/** Import/require forms whose specifier can be resolved against the project tree.
 *  A file is only reported as an importer when one of these *resolves* to the
 *  defining file — an unresolved specifier is never counted as a relation.
 *  `bareNamesAreRelative` marks the languages whose unquoted form names a sibling
 *  module (`from calc import x`, `using Calc;`, `#include "calc.h"`), so those are
 *  resolved beside the importing file; quoted JS-style specifiers never are. */
const IMPORT_FORMS: { pattern: RegExp; bareNamesAreRelative: boolean }[] = [
  { pattern: /\bfrom\s+["']([^"']+)["']/g, bareNamesAreRelative: false },
  { pattern: /\bimport\s+["']([^"']+)["']/g, bareNamesAreRelative: false },
  { pattern: /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, bareNamesAreRelative: false },
  { pattern: /^\s*from\s+([\w.$]+)\s+import\s/gm, bareNamesAreRelative: true },
  { pattern: /^\s*import\s+([\w.$]+)\s*$/gm, bareNamesAreRelative: true },
  { pattern: /^\s*using\s+([\w.]+)\s*;/gm, bareNamesAreRelative: true },
  { pattern: /^\s*#include\s+["<]([^">]+)[">]/gm, bareNamesAreRelative: true },
];

const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs", ".java", ".cs", ".php"];

function definitionMatcher(symbol: string, filePath: string): RegExp | null {
  const ext = path.extname(filePath).toLowerCase();
  const form = DEFINITION_FORMS.find((entry) => entry.exts.includes(ext));
  if (!form) return null;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(form.pattern.replace(/SYM/g, escaped));
}

/** Resolve an import specifier to a real file, or null when it cannot be resolved
 *  (bare package, alias, or a path shape this project does not use). */
function resolveImportSpecifier(
  root: string,
  fromFile: string,
  specifier: string,
  bareNamesAreRelative = false,
): string | null {
  const raw = String(specifier || "").trim();
  if (!raw) return null;
  const candidates: string[] = [];
  const withExtensions = (base: string): void => {
    candidates.push(base);
    for (const ext of MODULE_EXTENSIONS) candidates.push(`${base}${ext}`);
    for (const ext of MODULE_EXTENSIONS) candidates.push(path.join(base, `index${ext}`));
  };
  if (raw.startsWith(".")) {
    withExtensions(path.resolve(root, path.dirname(fromFile), raw));
  } else if (raw.startsWith("/")) {
    withExtensions(path.resolve(root, `.${raw}`));
  } else if (/^\w+(\.\w+)+$/.test(raw)) {
    // Dotted module path (python/java style): relative to the project root or the
    // importing file's directory, claimed only when that file exists.
    const dotted = raw.replace(/\./g, "/");
    withExtensions(path.resolve(root, dotted));
    withExtensions(path.resolve(root, path.dirname(fromFile), dotted));
  } else if (bareNamesAreRelative && /^[\w.-]+$/.test(raw)) {
    withExtensions(path.resolve(root, path.dirname(fromFile), raw));
    withExtensions(path.resolve(root, raw));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return relPosix(root, candidate);
      }
    } catch {
      // unreadable candidate — keep looking, never guess
    }
  }
  return null;
}

function importerSpecifiers(content: string): { specifier: string; bareNamesAreRelative: boolean }[] {
  const specs: { specifier: string; bareNamesAreRelative: boolean }[] = [];
  for (const form of IMPORT_FORMS) {
    const re = new RegExp(form.pattern.source, form.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      if (match[1]) specs.push({ specifier: match[1], bareNamesAreRelative: form.bareNamesAreRelative });
      if (specs.length > 200) return specs;
    }
  }
  return specs;
}

/** All symbol mentions. rg -w -F keeps this an exact-name search; the fallback
 *  walk keeps the tool usable when ripgrep is absent. */
async function referenceHits(
  root: string,
  symbol: string,
  scope: string,
  hiddenPaths?: string[],
  scopeProvided = false,
): Promise<{ hits: SearchHit[]; engine: "rg" | "fallback" } | null> {
  // Same visibility contract as search_files: an unscoped lookup must not report
  // build output, caches or generated trees as call sites; an explicit scope means
  // the caller asked for that subtree.
  const admitted = (file: string): boolean => {
    const abs = path.resolve(root, file);
    if (hiddenPath(root, abs, hiddenPaths)) return false;
    return scopeProvided ? !frameworkSessionPath(root, abs) : !defaultWorkspacePathPolicy.isExcluded(root, abs);
  };
  if (await hasRg()) {
    try {
      const { stdout } = await execFileAsync(
        "rg",
        [
          "--line-number", "--with-filename", "--no-heading", "--color", "never", "--sort", "path",
          "--fixed-strings", "--word-regexp", "--max-count", "80",
          "-g", "!node_modules", "-g", "!.git", "-g", "!dist", "-g", "!.clasp",
          "-g", "!build", "-g", "!release", "-g", "!out", "-g", "!coverage",
          "--", symbol, scope,
        ],
        { cwd: root, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      );
      const hits: SearchHit[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^([^:]+):(\d+):(.*)$/.exec(line);
        if (m) {
          const file = m[1].split(path.sep).join("/");
          if (admitted(file)) hits.push({ file, line: Number(m[2]), text: m[3] });
        }
        if (hits.length >= MAX_REFERENCE_HITS) break;
      }
      return { hits, engine: "rg" };
    } catch (err) {
      if ((err as { code?: number }).code === 1) return { hits: [], engine: "rg" };
      // fall through to the walk
    }
  }
  const base = resolveWithin(root, scope);
  const files: string[] = [];
  if (fs.existsSync(base) && fs.statSync(base).isFile()) files.push(base);
  else for await (const abs of walk(base, root)) files.push(abs);
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`);
  const hits: SearchHit[] = [];
  for (const abs of files) {
    if (!admitted(relPosix(root, abs))) continue;
    if (hits.length >= MAX_REFERENCE_HITS) break;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_REFERENCE_FILE_BYTES) continue;
    let content: string;
    try {
      content = await fs.promises.readFile(abs, "utf8");
    } catch {
      continue;
    }
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push({ file: relPosix(root, abs), line: i + 1, text: lines[i] });
        if (hits.length >= MAX_REFERENCE_HITS) break;
      }
    }
  }
  return { hits, engine: "fallback" };
}

/** Group mentions by file and attribute each file's relation to the definer. */
export async function buildReferenceReport(
  root: string,
  symbol: string,
  scope = ".",
  hiddenPaths?: string[],
  scopeProvided = false,
): Promise<ReferenceReport | null> {
  const found = await referenceHits(root, symbol, scope, hiddenPaths, scopeProvided);
  if (!found) return null;
  const byFile = new Map<string, ReferenceSite[]>();
  for (const hit of found.hits) {
    // Report project-relative paths, so the model can hand them straight to
    // read_file/edit_file without a leading "./".
    const file = hit.file.replace(/^\.\/+/, "");
    const list = byFile.get(file) || [];
    list.push({ file, line: hit.line, text: hit.text.trimEnd().slice(0, 200) });
    byFile.set(file, list);
  }

  const definitions = new Map<string, ReferenceSite>();
  for (const [file, sites] of byFile) {
    const matcher = definitionMatcher(symbol, file);
    if (!matcher) continue;
    for (const site of sites) {
      if (matcher.test(site.text)) {
        definitions.set(file, site);
        break;
      }
    }
  }
  const definer = [...definitions.keys()].sort((a, b) => projectPathPriority(a) - projectPathPriority(b))[0] || null;
  const definerAbs = definer ? path.resolve(root, definer) : null;

  const groups: ReferenceGroup[] = [];
  for (const [file, sites] of byFile) {
    let role: ReferenceGroup["role"] = "mentions-only";
    const importers: string[] = [];
    if (file === definer) {
      role = "defines";
    } else if (definerAbs) {
      let content = "";
      try {
        const stat = fs.statSync(path.resolve(root, file));
        if (stat.size <= MAX_REFERENCE_FILE_BYTES) content = fs.readFileSync(path.resolve(root, file), "utf8");
      } catch {
        content = "";
      }
      for (const spec of importerSpecifiers(content)) {
        const resolved = resolveImportSpecifier(root, file, spec.specifier, spec.bareNamesAreRelative);
        if (!resolved) continue;
        if (path.resolve(root, resolved) === definerAbs) {
          role = "imports";
          if (!importers.includes(spec.specifier)) importers.push(spec.specifier);
        }
      }
    }
    const sorted = sites.sort((a, b) => a.line - b.line);
    const ordered = role === "defines" && definer ? [definitions.get(file) as ReferenceSite, ...sorted.filter((s) => s !== definitions.get(file))] : sorted;
    groups.push({
      file,
      role,
      importers,
      sites: ordered.filter(Boolean).slice(0, MAX_REFERENCE_SITES_PER_FILE),
      moreSites: Math.max(0, sorted.length - MAX_REFERENCE_SITES_PER_FILE),
    });
  }
  const roleRank = { defines: 0, imports: 1, "mentions-only": 2 } as const;
  groups.sort(
    (a, b) =>
      roleRank[a.role] - roleRank[b.role] ||
      projectPathPriority(a.file) - projectPathPriority(b.file) ||
      a.file.localeCompare(b.file),
  );
  const shown = groups.slice(0, MAX_REFERENCE_FILES);
  return {
    symbol,
    scope,
    definer,
    groups: shown,
    fileCount: groups.length,
    importerCount: groups.filter((g) => g.role === "imports").length,
    mentionsOnlyCount: groups.filter((g) => g.role === "mentions-only").length,
    truncated: groups.length > MAX_REFERENCE_FILES,
    engine: found.engine,
  };
}

export function renderReferenceReport(report: ReferenceReport): string {
  const lines: string[] = [
    `REFERENCES: ${report.symbol}   (scope ${report.scope} · engine ${report.engine} · ${report.fileCount} file(s) mention it)`,
  ];
  if (!report.definer) {
    lines.push(
      `definition: NONE found in this scope — the name may be declared elsewhere, provided by a dependency, or spelled differently. ` +
        `Mentions below are locations only; use search_files for a pattern search.`,
    );
  } else {
    const def = report.groups.find((g) => g.role === "defines");
    const site = def?.sites[0];
    lines.push(`definition: ${site ? `${site.file}:${site.line}  ${site.text}` : report.definer}`);
  }
  const render = (label: string, group: ReferenceGroup[]): void => {
    if (!group.length) return;
    lines.push(`${label} (${group.length} file(s)):`);
    for (const g of group) {
      const edge = g.importers.length ? `  ← imports ${g.importers.map((s) => JSON.stringify(s)).join(", ")}` : "";
      lines.push(`  ${g.file}${edge}`);
      for (const site of g.sites) lines.push(`      ${site.line}: ${site.text.slice(0, 150)}`);
      if (g.moreSites) lines.push(`      … ${g.moreSites} more mention(s) in this file`);
    }
  };
  render("definition site", report.groups.filter((g) => g.role === "defines"));
  render("imports the defining module — changing its shape affects these", report.groups.filter((g) => g.role === "imports"));
  render(
    "mentions with no import edge resolved (aliased, dynamic, or indirect — verify before ruling out)",
    report.groups.filter((g) => g.role === "mentions-only"),
  );
  if (report.truncated) lines.push(`… ${report.fileCount - report.groups.length} more file(s) mention this symbol`);
  if (!report.groups.length) lines.push("(no mentions found)");
  lines.push(
    `change impact: ${report.importerCount} file(s) import the defining module and use this symbol, ` +
      `${report.mentionsOnlyCount} more mention it without a resolved edge.`,
  );
  return lines.join("\n");
}

async function findReferences(
  args: Record<string, unknown>,
  root: string,
  hiddenPaths?: string[],
): Promise<ToolResult> {
  const symbol = String(args.symbol ?? "").trim();
  if (!symbol) return { ok: false, output: "", error: "symbol is required" };
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(symbol)) {
    return {
      ok: false,
      output: "",
      error:
        `find_references resolves ONE plain identifier, not a pattern or member path ("${symbol}"). ` +
        "Use search_files for a regex, dotted member access, or a quoted string.",
    };
  }
  const scope = String(args.path ?? ".").replace(/\\/g, "/") || ".";
  const base = resolveWithin(root, scope);
  assertVisible(root, base, hiddenPaths);
  if (!fs.existsSync(base)) return { ok: false, output: "", error: `path not found: ${args.path}` };
  const report = await buildReferenceReport(root, symbol, scope, hiddenPaths, args.path !== undefined);
  if (!report) {
    return { ok: false, output: "", error: "reference lookup failed; use search_files with the symbol name" };
  }
  return {
    ok: true,
    output: renderReferenceReport(report),
    data: {
      symbol,
      definer: report.definer,
      files: report.fileCount,
      importers: report.importerCount,
      mentionsOnly: report.mentionsOnlyCount,
      truncated: report.truncated,
      engine: report.engine,
    },
  };
}

// ---------------------------------------------------------------------------
// Mutating handlers (checkpoint first, diff after)
// ---------------------------------------------------------------------------

function snapshot(ctx: MutationCtx, abs: string): string | null {
  return ctx.checkpoints.snapshot(ctx.runId, abs).checkpoint;
}

/** Model-facing refusal for semantically corrupted CSS (local runs only). */
function cssCorruptionError(issues: ReturnType<typeof cssSemanticIssues>, previousCount: number): string {
  return (
    `not applied: this content would introduce/make worse ${issues.length} corrupted CSS token(s)` +
    (previousCount ? ` (the file already has ${previousCount}; write only an improvement)` : "") +
    ". Nothing was written. Fix these exact lines before resending:\n" +
    issues
      .slice(0, 6)
      .map((issue) => `- line ${issue.line}: ${issue.detail}`)
      .join("\n") +
    "\nRecovery options (all available): (1) edit only the affected lines with edit_file line-range — a partial edit that does not add corruption is always allowed; " +
    "(2) if you cannot produce the whole stylesheet cleanly, delete the broken declarations with edit_file line-range and rebuild them one at a time; " +
    '(3) if you are certain this non-standard CSS is intended, resend with "allowCorruption": true (it is recorded as a warning, not silently accepted). ' +
    "Never resend the same corrupted text."
  );
}

/**
 * CSS SEMANTIC GUARD (local runs only): balanced braces are not enough. The measured
 * corruption (`rgba(25592260.18)`, `#0a0c1`, `radial-g(`, `transp60%`) is structurally
 * valid, so it needs a token-level gate before it reaches disk.
 *
 * NEVER A DEAD END: only content that makes corruption WORSE (or introduces it into a
 * clean file) is refused. Equal or lower counts are allowed, so a small edit on an
 * already-corrupted file, or a repair rewrite that removes some damage, always works.
 * `allowCorruption:true` is the documented escape hatch and is recorded as a warning.
 */
function cssCorruptionRefusal(
  nextContent: string,
  previousContent: string | null,
  allowCorruption: boolean,
): string | null {
  if (allowCorruption) return null;
  const next = cssSemanticIssues(nextContent);
  if (!next.length) return null;
  const previousCount = previousContent ? cssSemanticIssues(previousContent).length : 0;
  if (next.length <= previousCount) return null; // equal (partial edit) or improvement: allowed
  return cssCorruptionError(next, previousCount);
}

async function writeFile(
  args: Record<string, unknown>,
  ctx: MutationCtx,
): Promise<ToolResult> {
  const abs = resolveMutationWithin(ctx.root, String(args.path), ctx.workspaceScope);
  assertVisible(ctx.root, abs, ctx.hiddenPaths);
  assertMutable(ctx.root, abs, ctx.readOnlyPaths);
  const ref = args.contentRef as { segmentId: string; sha256: string } | undefined;
  let content = ref ? readTaskInputSegment(ctx.root, ctx.runId, ref.segmentId, ref.sha256) : String(args.content ?? "");
  const modeRaw = String(args.mode ?? "replace").trim().toLowerCase();
  if (!new Set(["replace", "create", "append"]).has(modeRaw)) {
    return {
      ok: false,
      output: "",
      error: `unsupported write_file mode ${JSON.stringify(modeRaw)}; use replace, create, or append`,
    };
  }
  const mode: "replace" | "create" | "append" =
    modeRaw === "create" || modeRaw === "append" ? modeRaw : "replace";
  if (args.format !== undefined && args.format !== "text") {
    if (args.format !== "imprint" || ref || mode === "append") {
      return {ok:false, output:"", error:"Use format=imprint only with scene JSON content and mode create or replace. Omit format for literal writes."};
    }
    try {
      const {compileImprint}: typeof import("./imprint") = require("./imprint");
      content = compileImprint(content, abs);
    } catch (e) {
      return {ok:false, output:"", error:"Imprint wrote nothing. " + (e as Error).message + ". See tool_help design:imprint."};
    }
  }
  // Refuse existing names before reading any contents, including links.
  const existed = mode === "create" ? !!fs.lstatSync(abs, { throwIfNoEntry: false }) : fs.existsSync(abs);
  if (mode === "create" && existed) {
    return {
      ok: false,
      output: "",
      error: `file already exists: ${args.path}; use edit_file for a focused correction or write_file mode=replace with expectedSha256`,
    };
  }
  const oldText = existed ? fs.readFileSync(abs, "utf8") : "";
  const oldHash = crypto.createHash("sha256").update(oldText, "utf8").digest("hex");
  const expected = String(args.expectedSha256 ?? "").trim().toLowerCase();
  const expectedBytes = finiteInteger(args.expectedBytes);
  /**
   * CSS STRUCTURAL GUARD (local runs only): a complete-file rewrite that leaves an
   * unbalanced stylesheet is refused before anything is replaced. Measured corruption
   * (`hero.css` missing an opening brace) was exactly this shape.
   */
  if (ctx.localProvider === true && mode !== "append" && /\.css$/i.test(abs)) {
    const cssError = cssStructuralError(content);
    if (cssError) {
      return {
        ok: false,
        output: "",
        error:
          `write_file not applied: this stylesheet would be structurally broken (${cssError}) — nothing was written. ` +
          "Every brace and parenthesis must close; send the COMPLETE balanced stylesheet, or use edit_file with the line-range form for a smaller change.",
      };
    }
    const corruption = cssCorruptionRefusal(content, existed ? oldText : null, args.allowCorruption === true);
    if (corruption) return { ok: false, output: "", error: `write_file ${corruption}` };
  }
  /**
   * DESTRUCTIVE-SHRINK GUARD.
   *
   * MEASURED (`run_example_f73e04`, 2026-11-25): after two failed edit_file
   * attempts a local 27B called write_file mode=replace on src/styles/main.css with
   * only 177 bytes, replacing the user's 11 KB stylesheet (+1 −513 lines), then
   * resent near-identical 173-176 byte contents twenty more times while the project
   * was broken. A complete-file rewrite must not silently discard >66% of an
   * existing file: that is either a truncated generation or a wrong file. Refuse
   * correctively (ok:true, changed:false, like a finish denial), tell the model how
   * to proceed, and let an intentional shrink pass with allowShrink:true.
   */
  if (mode === "replace" && existed && !expected && args.allowShrink !== true && ctx.localProvider === true) {
    const oldBytes = Buffer.byteLength(oldText, "utf8");
    const newBytes = Buffer.byteLength(content, "utf8");
    if (oldBytes >= 1_500 && newBytes < Math.floor(oldBytes * 0.34)) {
      return {
        ok: true,
        output:
          `write_file not applied: it would replace ${oldBytes} bytes of ${String(args.path).trim()} with ` +
          `${newBytes} bytes (${Math.round((newBytes / oldBytes) * 100)}%) — that is a truncated or wrong ` +
          "complete-file rewrite. Nothing was written. Read the file again and send the COMPLETE content, use " +
          "mode=append for a chunk, use edit_file for a focused change, or pass allowShrink:true if the shrink is intended.",
        data: { changed: false, refused: true, diff: "", checkpoint: null, mode, bytes: oldBytes, sha256: oldHash },
      };
    }
  }
  if (mode === "append" && !existed) {
    return {
      ok: false,
      output: "",
      error: `file not found: ${args.path}; create it with write_file mode=create and the complete available content`,
    };
  }
  if ((mode === "append" || expected) &&
      (!expected || (expected !== oldHash && expected !== oldHash.slice(0, expected.length)))) {
    const contentBytes = Buffer.byteLength(content, "utf8");
    const currentBytes = Buffer.byteLength(oldText, "utf8");
    // If transport was interrupted after a successful append, a replay arrives
    // with the preceding hash. Recognize that exact state when the caller also
    // carries the preceding byte count, and never duplicate the chunk.
    if (
      mode === "append" &&
      expectedBytes !== null &&
      expectedBytes >= 0 &&
      currentBytes === expectedBytes + contentBytes &&
      oldText.endsWith(content)
    ) {
      return {
        ok: true,
        output:
          `append already present in ${relPosix(ctx.root, abs)}; no bytes written (idempotent recovery) ` +
          `sha256 ${oldHash}\nNEXT: continue with expectedSha256=${oldHash} expectedBytes=${currentBytes}, or verify the completed file with a focused read/check.`,
        data: {
          diff: "",
          checkpoint: null,
          mode,
          bytes: currentBytes,
          appendedBytes: 0,
          sha256: oldHash,
          alreadyApplied: true,
          changed: false,
        },
      };
    }
    return {
      ok: false,
      output: "",
      error: expected
        ? `file changed since the preceding chunk/read (expected sha256 ${expected.slice(0, 12)}, actual ${oldHash.slice(0, 12)}); ` +
          "read the file tail again, then continue with the returned sha256 and byte count"
        : "expectedSha256 is required for mode=append so an interrupted or replayed tool call cannot duplicate content",
    };
  }
  const updated = mode === "append" ? oldText + content : content;
  if (existed && updated === oldText) return {
    ok: true, output: `unchanged ${relPosix(ctx.root, abs)}; no bytes written sha256 ${oldHash}`,
    data: { changed: false, diff: "", checkpoint: null, mode, bytes: Buffer.byteLength(oldText, "utf8"), appendedBytes: 0, sha256: oldHash },
  };
  let checkpoint: string | null = null;
  let checkpointSeq: number;
  if (mode === "create") {
    checkpointSeq = ctx.checkpoints.createExclusive(ctx.runId, abs, updated).seq;
  } else {
    const entry = ctx.checkpoints.snapshot(ctx.runId, abs);
    checkpoint = entry.checkpoint;
    checkpointSeq = entry.seq;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, updated);
  }
  const rel = relPosix(ctx.root, abs);
  const diffReceipt = existed
    ? boundedUnifiedDiff(oldText, updated, rel)
    : boundedUnifiedDiff("", updated, rel);
  /**
   * A write receipt is not a re-read of the file. Measured 2026-12-09
   * (`run_example_f4c9e7`): each large single-file write echoed the entire
   * artifact back as a unified diff, so four writes added ~80k prompt tokens and
   * the run died of context pressure before it could finish. Keep a small diff
   * for a focused change; for a large rewrite point at the on-disk artifact and
   * cap the result so the next turn starts with room to work.
   */
  const writeDiff = diffReceipt.diff.length <= 4_000
    ? diffReceipt.diff
    : `[diff omitted: ${diffReceipt.diff.length.toLocaleString()} chars across ${diffReceipt.addedLines} added / ${diffReceipt.deletedLines} deleted line(s). The file is on disk at ${rel}; read only the changed region if you need the exact text again.]`;
  const updatedHash = crypto.createHash("sha256").update(updated, "utf8").digest("hex");
  const updatedBytes = Buffer.byteLength(updated, "utf8");
  const next = `For a continuation use mode=append, expectedSha256=${updatedHash}, expectedBytes=${updatedBytes} and only the new content. The same hash guards a range edit.`;
  // MEASURED (`run_example_02260c`): rewriting HeroSection.tsx dropped `siteCopy`/`Locale` (the
  // DA/EN i18n the site depends on) and `HeroCanvas` (its background effect), and nothing said so —
  // the diff was there, but a 132-line replace is not something a reader scans for absences.
  const dropped =
    existed && mode !== "append"
      ? importSignals(oldText).filter((signal) => !updated.includes(signal)).slice(0, 12)
      : [];
  const preservation = dropped.length
    ? `\nPRESERVATION: this replace no longer references ${dropped.length} import(s)/name(s) the previous file used: ${dropped.join(", ")}. ` +
      "If any of those carried behaviour the user relies on — locale support, a data source, an effect — restore it, " +
      "or state plainly in your next message that you dropped it deliberately and why."
    : "";
  const cssRemaining =
    ctx.localProvider === true && mode !== "append" && /\.css$/i.test(abs)
      ? cssSemanticIssues(updated).length
      : 0;
  const cssWarning = cssRemaining
    ? `\nCSS CORRUPTION REMAINS: ${cssRemaining} corrupted token(s) are now on disk. Fix them with edit_file line-range (small partial edits are always allowed); ` +
      "a full rewrite that removes some of them is also allowed. Do not finish while corrupted declarations remain."
    : "";
  return {
    ok: true,
    output:
      `wrote ${rel} (${updatedBytes} bytes total; ${mode}` +
      (mode === "append" ? `, appended ${Buffer.byteLength(content, "utf8")} bytes` : "") +
      `) sha256 ${updatedHash}\n` +
      (writeDiff || "(no textual change)") +
      `\n${next}${preservation}${cssWarning}`,
    data: {
      diff: diffReceipt.diff,
      changed: true,
      diffChars: diffReceipt.fullChars,
      diffTruncated: diffReceipt.truncated,
      addedLines: diffReceipt.addedLines,
      deletedLines: diffReceipt.deletedLines,
      checkpoint,
      checkpointSeq,
      mode,
      bytes: updatedBytes,
      appendedBytes: mode === "append" ? Buffer.byteLength(content, "utf8") : 0,
      sha256: updatedHash,
      ...(cssRemaining ? { cssCorruption: cssRemaining } : {}),
    },
  };
}

/**
 * Replace `oldText` in `content`, tolerant of CRLF/LF differences.
 *
 * This is not a convenience. `read_file` streams through
 * `readline({ crlfDelay: Infinity })`, which strips the `\r` from a CRLF file,
 * while `edit_file` matched `oldText` byte-for-byte against the raw file. So on
 * Windows a model that copies exactly what the reader showed it can never match
 * its own read — the edit is guaranteed to fail no matter how faithful the copy.
 * Normalize both sides to LF for the search, then re-apply the file's own line
 * endings so the untouched parts of the file keep their original bytes.
 *
 * Returns null when the text is genuinely absent, `{ error }` when it is
 * ambiguous, and `{ updated }` when exactly one region matched.
 */
function replaceTolerant(
  content: string,
  oldText: string,
  newText: string,
): { updated: string } | { error: string } | null {
  const crlfCount = (content.match(/\r\n/g) || []).length;
  const lfCount = (content.match(/\n/g) || []).length;
  // Only round-trip endings when the file is uniformly CRLF; a mixed file keeps
  // whatever endings it has rather than spreading one convention over it.
  const crlf = crlfCount > 0 && crlfCount === lfCount;
  const hay = crlf ? content.replace(/\r\n/g, "\n") : content;
  const rawNeedle = crlf ? oldText.replace(/\r\n/g, "\n") : oldText;
  const needle = stripEdgePadding(rawNeedle) || rawNeedle;
  if (!needle) return null;
  const occurrences = hay.split(needle).length - 1;
  if (occurrences === 0) return null;
  if (occurrences > 1) {
    return {
      error: `oldText matches ${occurrences} times — include more surrounding context to make it unique`,
    };
  }
  const at = hay.indexOf(needle);
  const replacement = crlf ? newText.replace(/\r\n/g, "\n") : newText;
  const joined = hay.slice(0, at) + replacement + hay.slice(at + needle.length);
  return { updated: crlf ? joined.replace(/\n/g, "\r\n") : joined };
}

/** Whitespace-tolerant per-line fallback: find the run of lines in haystack
 *  whose trimmed contents match needle's trimmed lines. All matches are counted
 *  so whitespace tolerance cannot silently choose among duplicate blocks. */
function findTrimmedRuns(haystack: string[], needle: string[]): number[] {
  const trimmed = needle.map((l) => l.trim());
  if (!trimmed.length || trimmed.every((t) => !t)) return [];
  const matches: number[] = [];
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j].trim() !== trimmed[j]) continue outer;
    }
    matches.push(i);
  }
  return matches;
}

/** Nearby context to help the model self-correct after a no-match. */
function nearbyText(content: string, oldText: string): string {
  const lines = content.split("\n");
  const anchor = oldText.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
  const idx = anchor ? lines.findIndex((l) => l.includes(anchor)) : -1;
  if (idx < 0) return `(file has ${lines.length} lines; no similar text found)`;
  const from = Math.max(0, idx - 4);
  const to = Math.min(lines.length, idx + 5);
  return lines
    .slice(from, to)
    .map((l, i) => `${from + i + 1}\t${l}`)
    .join("\n");
}

/**
 * Strip blank-line padding from the edges of a match needle.
 *
 * MEASURED (`run_example_02260c`, 2026-10-07): this local model wraps every string argument in
 * literal newlines, and the padding grows call by call (observed on `path`: 1, 3, 5, 9, 14, then 24
 * leading newlines). It sent `oldText = "\n\n{copy.services.map((service, i) => {\n\n"` for a line
 * that exists in the target file as `        {copy.services.map((service, i) => {`. The anchor was
 * correct and had exactly one occurrence once the padding was removed — so a faithful edit was
 * refused and the run moved on to rewriting whole files. Padding is transport noise, never part of
 * the text being matched, so it is stripped and the match retried.
 */
function stripEdgePadding(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");
}

/**
 * CHEAP CSS STRUCTURAL VALIDATION — local runs only, before bytes hit disk.
 *
 * MEASURED (`run_example_9f6b8f` + repair pass, 2026-11-25): local edits left
 * `hero.css` with `@keyframes hero-glow` missing its opening brace and
 * `sections.css` with an unclosed bracket; Vite then served a page with no styling.
 * A full parser is not available inside the core, but comments and strings can be
 * stripped and brace/paren balance checked exactly — the measured corruption is
 * unbalanced, so this catches it before the project is broken.
 */
export function cssStructuralError(content: string): string | null {
  const stripped = String(content || "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
  const pairs: Array<[string, string, string]> = [
    ["{", "}", "brace"],
    ["(", ")", "paren"],
  ];
  for (const [open, close, name] of pairs) {
    let depth = 0;
    for (let i = 0; i < stripped.length; i += 1) {
      const ch = stripped[i];
      if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth < 0) return `an unmatched closing ${name} "${close}"`;
      }
    }
    if (depth !== 0) {
      return depth > 0
        ? `${depth} unclosed ${name} (${open} without ${close})`
        : `${-depth} extra closing ${name} (${close})`;
    }
  }
  return null;
}

/** All whitespace removed — whitespace drift is transport noise, not a changed line. */
function squashWhitespace(line: string): string {
  return String(line || "").replace(/[\s\u00a0]+/g, "");
}

/**
 * WHITESPACE-DRIFT FALLBACK (local runs only).
 *
 * MEASURED (`run_example_de0bbc`, 2026-11-25): the local 27B sent
 * `background: radial-gradient(ellipse at50% 40%…` for a file that contains
 * `at 50% 40%`, so a faithful region was rejected and the model replayed the call
 * until the edit-failure breaker fired. Comparing lines with ALL whitespace removed
 * matches this class exactly. Safety: a UNIQUE best window is required, at least
 * 90% of non-empty oldText lines must match in order, and the applied range is
 * reported in the tool result so the diff is auditable.
 */
function fuzzyWhitespaceReplace(
  content: string,
  oldText: string,
  newText: string,
): { updated: string; startLine: number; endLine: number; similarity: number } | null {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const hayLines = content.split(/\r?\n/);
  const needleLines = (stripEdgePadding(oldText) || oldText).split(/\r?\n/);
  const needleNorm = needleLines.map(squashWhitespace).filter(Boolean);
  if (!needleNorm.length || hayLines.length < needleNorm.length) return null;
  // O(n·m·w) is acceptable here: edits are per-file and bounded by the model's payload.
  if (hayLines.length > 12_000) return null;
  const candidates: Array<{ start: number; size: number; sim: number }> = [];
  for (let size = Math.max(1, needleNorm.length - 2); size <= Math.min(hayLines.length, needleNorm.length + 2); size += 1) {
    for (let start = 0; start + size <= hayLines.length; start += 1) {
      const windowNorm = hayLines.slice(start, start + size).map(squashWhitespace).filter(Boolean);
      let matched = 0;
      let j = 0;
      for (const line of needleNorm) {
        while (j < windowNorm.length && windowNorm[j] !== line) j += 1;
        if (j < windowNorm.length) {
          matched += 1;
          j += 1;
        }
      }
      const sim = matched / needleNorm.length;
      if (sim >= 0.9) candidates.push({ start, size, sim });
    }
  }
  if (!candidates.length) return null;
  const bestSim = Math.max(...candidates.map((candidate) => candidate.sim));
  const bestStarts = new Set(
    candidates.filter((candidate) => candidate.sim === bestSim).map((candidate) => candidate.start),
  );
  if (bestStarts.size !== 1) return null; // ambiguous fuzzy match is not safe to apply
  const start = [...bestStarts][0];
  const sized = candidates
    .filter((candidate) => candidate.start === start && candidate.sim === bestSim)
    .sort((a, b) => Math.abs(a.size - needleNorm.length) - Math.abs(b.size - needleNorm.length));
  const best = sized[0];
  const replacementLines = newText.split(/\r?\n/);
  return {
    updated: [
      ...hayLines.slice(0, start),
      ...replacementLines,
      ...hayLines.slice(start + best.size),
    ].join(eol),
    startLine: start + 1,
    endLine: start + best.size,
    similarity: best.sim,
  };
}

/** Find `needle` in `hay` with exactly one occurrence, tolerating transport padding.
 *  Returns the matched needle and index, or a count when the text is absent or ambiguous. */
function locate(
  hay: string,
  needle: string,
): { at: number; needle: string } | { absent: true } | { ambiguous: number } {
  let ambiguous = 0;
  for (const candidate of needle === stripEdgePadding(needle) ? [needle] : [needle, stripEdgePadding(needle)]) {
    if (!candidate) continue;
    const count = hay.split(candidate).length - 1;
    if (count === 1) return { at: hay.indexOf(candidate), needle: candidate };
    if (count > 1) ambiguous = count;
  }
  return ambiguous ? { ambiguous } : { absent: true };
}

/** 1-based line holding oldText's first non-empty line, or -1 when there is none.
 *  Used to hand the model a ready line-range edit instead of a retry. */
/** 1-based start lines for every exact occurrence of a patch anchor. */
function occurrenceLines(content: string, needle: string): number[] {
  const candidates = needle === stripEdgePadding(needle) ? [needle] : [needle, stripEdgePadding(needle)];
  const chosen = candidates.find((candidate) => candidate && content.split(candidate).length > 2) || candidates[0];
  if (!chosen) return [];
  const lines: number[] = [];
  let from = 0;
  while (lines.length < 12) {
    const at = content.indexOf(chosen, from);
    if (at < 0) break;
    lines.push(content.slice(0, at).split("\n").length);
    from = at + Math.max(1, chosen.length);
  }
  return lines;
}
function anchorLine(content: string, oldText: string): number {
  const lines = content.split("\n");
  const anchor = oldText.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
  if (!anchor) return -1;
  const idx = lines.findIndex((l) => l.includes(anchor));
  return idx < 0 ? -1 : idx + 1;
}

/**
 * How much of `oldText` exists anywhere in the file.
 *
 * MEASURED (`run_example_818155` and `run_example_02260c`): a model asked to change an existing
 * component sent an `oldText` describing a file that has never existed — once an older design, once
 * the imports it was about to write (`@studio-freight/react-lenis`, `react-intersection-observer`).
 * A near-miss and a wholly invented anchor need different corrections, and the line-level count is
 * what separates them without guessing.
 */
function anchorOverlap(content: string, oldText: string): { found: number; total: number } {
  const hay = new Set(content.split("\n").map((l) => l.trim()));
  const needle = oldText.split("\n").map((l) => l.trim()).filter(Boolean);
  let found = 0;
  for (const line of needle) if (hay.has(line)) found += 1;
  return { found, total: needle.length };
}

/**
 * Import specifiers and imported names a module depends on. Used to report what a whole-file
 * replace dropped, because a rewrite that silently loses `siteCopy`/`HeroCanvas` is a regression
 * the diff shows but nothing names.
 */
function importSignals(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(/import\s+([^;]*?)\s+from\s+["']([^"']+)["']/g)) {
    const modulePath = match[2];
    if (modulePath.startsWith(".") || modulePath.startsWith("@/")) found.add(modulePath);
    for (const word of match[1].matchAll(/[A-Za-z_$][\w$]*/g)) {
      const name = word[0];
      if (name === "type" || name === "as") continue;
      found.add(name);
    }
  }
  return [...found];
}

async function editFile(
  args: Record<string, unknown>,
  ctx: MutationCtx,
): Promise<ToolResult> {
  const abs = resolveMutationWithin(ctx.root, String(args.path), ctx.workspaceScope);
  assertVisible(ctx.root, abs, ctx.hiddenPaths);
  assertMutable(ctx.root, abs, ctx.readOnlyPaths);
  if (!fs.existsSync(abs)) {
    return {
      ok: false,
      output: "",
      error: `file not found: ${args.path}. Use write_file with the complete new file content.`,
    };
  }
  // Accept camelCase (schema) and snake_case / Cursor-style aliases.
  const oldText = String(
    args.oldText ?? args.old_string ?? args.oldString ?? "",
  );
  const newText = String(
    args.newText ?? args.new_string ?? args.newString ?? "",
  );
  /** Set when the whitespace-drift fallback applied this edit (reported to the model). */
  let fuzzyReceipt: { startLine: number; endLine: number; similarity: number } | null = null;
  const startLineRaw = Number(args.startLine);
  const endLineRaw = Number(args.endLine);
  const lineRangeEdit = Number.isInteger(startLineRaw) && Number.isInteger(endLineRaw);
  const startByteRaw = finiteInteger(args.startByte);
  const endByteRaw = finiteInteger(args.endByte);
  const byteRangeEdit = startByteRaw !== null && endByteRaw !== null;
  const patchSet = Array.isArray(args.patches)
    ? args.patches.filter((item): item is Record<string, unknown> =>
        !!item && typeof item === "object" && !Array.isArray(item),
      )
    : [];
  if ([!!oldText, lineRangeEdit, byteRangeEdit, patchSet.length > 0].filter(Boolean).length > 1) {
    return { ok: false, output: "", error: "choose one edit selector: oldText, patches, line range, or byte range" };
  }
  if (!patchSet.length && ![args.newText, args.new_string, args.newString].some(value => typeof value === "string")) {
    /**
     * MEASURED (`run_example_ac4c67`, 2026-11-25, task = "fix the website app so it
     * renders properly, then improve impressiveness"): five calls arrived as complete
     * JSON carrying only {"path","oldText"} with short CSS anchors. Direct llama-server
     * probes return complete arguments, and an earlier run on the same build sent 8/8
     * complete edit_file calls — so this is the model asking to REMOVE a broken rule and
     * omitting the deletion convention, not a transport truncation. Give it the exact
     * corrected shape instead of a rule it has to infer.
     */
    const anchor = String(args.oldText ?? args.old_string ?? args.oldString ?? "").trim();
    const example = anchor
      ? ` Corrected shape for deleting exactly that text: {"path":${JSON.stringify(String(args.path || ""))},"oldText":<the same exact oldText bytes>,"newText":""} — or for a replacement, put the new CSS in newText.`
      : "";
    return {
      ok: false,
      output: "",
      error:
        "newText is required and your argument JSON arrived without it. Send BOTH oldText and newText in one complete call. " +
        'To DELETE the selected text pass an explicit empty string: "newText":"".' +
        example +
        " If you intended a replacement, read the exact lines again and include the full replacement in newText.",
    };
  }
  if (!oldText && !lineRangeEdit && !byteRangeEdit && !patchSet.length) {
    return {
      ok: false,
      output: "",
      error:
        "supply one unique oldText replacement, a patches array, or a complete line/byte range. " +
        "Line/byte ranges require expectedSha256 so the complete change is applied atomically to the observed file.",
    };
  }
  const contentBuffer = fs.readFileSync(abs);
  const content = contentBuffer.toString("utf8");
  const expectedHash = String(args.expectedSha256 || "").trim().toLowerCase();
  const currentHash = crypto.createHash("sha256").update(contentBuffer).digest("hex");
  if (expectedHash && !currentHash.startsWith(expectedHash)) {
    return { ok: false, output: "", error: `file changed since read (expected sha256 ${expectedHash.slice(0, 12)}, actual ${currentHash.slice(0, 12)}); read the target range again` };
  }
  const uniformCrlf = content.includes("\r\n") && (content.match(/\r\n/g) || []).length === (content.match(/\n/g) || []).length;
  const replacementText = uniformCrlf ? newText.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : newText;

  let updated: string | null = null;
  let updatedBuffer: Buffer | null = null;
  if (patchSet.length) {
    const expected = String(args.expectedSha256 || "").trim().toLowerCase();
    const actual = crypto.createHash("sha256").update(content, "utf8").digest("hex");
    if (expected && expected !== actual && expected !== actual.slice(0, expected.length)) {
      return {
        ok: false,
        output: "",
        error: `file changed since read (expected sha256 ${expected.slice(0, 12)}, actual ${actual.slice(0, 12)}); reopen the affected source`,
      };
    }
    let next = content;
    for (let index = 0; index < patchSet.length; index += 1) {
      const patch = patchSet[index];
      const from = String(patch.oldText ?? "");
      const to = String(patch.newText ?? "");
      if (!from) {
        return { ok: false, output: "", error: `patches[${index}].oldText must be non-empty` };
      }
      const patched = replaceTolerant(next, from, to);
      if (!patched) {
        return {
          ok: false,
          output: "",
          error:
            `patches[${index}].oldText was not found; no patch was written. ` +
            "Copy the bytes a fresh read_file returns rather than retyping them, then resend the patch.",
        };
      }
      if ("error" in patched) {
        return { ok: false, output: "", error: `patches[${index}].${patched.error}` };
      }
      next = patched.updated;
    }
    updated = next;
  } else if (byteRangeEdit) {
    const expected = String(args.expectedSha256 || "").trim().toLowerCase();
    const actual = crypto.createHash("sha256").update(contentBuffer).digest("hex");
    if (!expected || (expected !== actual && expected !== actual.slice(0, expected.length))) {
      return {
        ok: false,
        output: "",
        error: expected
          ? `file changed since byte-window read (expected sha256 ${expected.slice(0, 12)}, actual ${actual.slice(0, 12)}); reopen the target byte window`
          : "expectedSha256 is required for a byte-range edit; use the hash returned by read_file",
      };
    }
    const startByte = startByteRaw as number;
    const endByte = endByteRaw as number;
    if (startByte < 0 || endByte < startByte || endByte > contentBuffer.length) {
      return {
        ok: false,
        output: "",
        error: `invalid byte range ${startByte}-${endByte} (end exclusive); file has ${contentBuffer.length} bytes`,
      };
    }
    updatedBuffer = Buffer.concat([
      contentBuffer.subarray(0, startByte),
      Buffer.from(newText, "utf8"),
      contentBuffer.subarray(endByte),
    ]);
    updated = updatedBuffer.toString("utf8");
  } else if (lineRangeEdit) {
    const expected = String(args.expectedSha256 || "").trim().toLowerCase();
    // read_file advertises the hash of the raw file bytes; this guard used to
    // compare against the re-encoded utf8 string only. Any file that does not
    // survive a decode/encode round trip (stray invalid bytes) then had an
    // expectedSha256 that could never validate, making the copy-free edit path
    // permanently unusable. Accept either identity, full or prefix.
    const actualUtf8 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
    const actualBytes = crypto.createHash("sha256").update(contentBuffer).digest("hex");
    const matchesIdentity = (value: string): boolean =>
      [actualUtf8, actualBytes].some(
        (candidate) => value === candidate || value === candidate.slice(0, value.length),
      );
    /**
     * LOCAL LINE-RANGE LENIENCY.
     *
     * MEASURED (`run_example_ac4c67`, 2026-11-25): the local 27B read hero.css,
     * received its sha256, then sent a startLine/endLine edit WITHOUT expectedSha256
     * and repeated the omission — the error told it to use the hash but a small model
     * does not carry that argument reliably. The line range is explicit, bounds are
     * validated below, and the whole edit is applied atomically from the bytes read
     * here, so for local runs the hash is optional; hosted models keep the guard.
     */
    const localLineRange = !expected && ctx.localProvider === true;
    if (!localLineRange && (!expected || !matchesIdentity(expected))) {
      return {
        ok: false,
        output: "",
        error: expected
          ? `file changed since read (expected sha256 ${expected.slice(0, 12)}, actual ${actualBytes.slice(0, 12)}); read the target range again`
          : `expectedSha256 is required for a line-range edit; the current file sha256 is ${actualBytes.slice(0, 64)} — pass it, or use oldText+newText instead`,
      };
    }
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const startLine = Math.trunc(startLineRaw);
    const endLine = Math.trunc(endLineRaw);
    if (startLine < 1 || endLine < startLine || endLine > lines.length) {
      return {
        ok: false,
        output: "",
        error: `invalid line range ${startLine}-${endLine}; file has ${lines.length} lines`,
      };
    }
    updated = [
      ...lines.slice(0, startLine - 1),
      ...(newText === "" ? [] : newText.split(/\r?\n/)),
      ...lines.slice(endLine),
    ].join(eol);
  } else {
    const located = locate(content, oldText);
    if ("at" in located) {
      updated = content.slice(0, located.at) + replacementText + content.slice(located.at + located.needle.length);
    } else if ("ambiguous" in located) {
      const lines = occurrenceLines(content, oldText);
      return {
        ok: false,
        output: "",
        error:
          `oldText matches ${located.ambiguous} times${lines.length ? ` at line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}` : ""} — include unique surrounding context, or use a line-range edit: startLine/endLine with expectedSha256 ${currentHash.slice(0, 64)} and only the changed region as newText`,
      };
    } else {
      // Line-ending-tolerant match: the reader hands back LF even for a CRLF
      // file, so an exact copy of a read result misses on Windows. Try this
      // before the lossier whitespace fallback, which can only align whole lines.
      const tolerant = replaceTolerant(content, oldText, newText);
      if (tolerant && "updated" in tolerant) updated = tolerant.updated;
      else if (tolerant && "error" in tolerant) {
        return { ok: false, output: "", error: tolerant.error };
      }
    }
    if (updated === null) {
      // Whitespace-tolerant fallback, on the de-padded needle: a needle whose
      // first or last line is blank can never align with a line run.
      const dePaddedNeedle = stripEdgePadding(oldText);
      const hay = content.split("\n");
      const needle = (dePaddedNeedle || oldText).split("\n");
      const matches = findTrimmedRuns(hay, needle);
      if (matches.length > 1) return { ok: false, output: "", error: `oldText matches ${matches.length} times after whitespace normalization at line(s) ${matches.map((index) => index + 1).join(", ")} — include unique context, or use a line-range edit with startLine/endLine and expectedSha256 ${currentHash.slice(0, 64)}` };
      const at = matches[0] ?? -1;
      if (at >= 0) {
        const from = hay.slice(0, at).reduce((offset, line) => offset + line.length + 1, 0);
        const lastLine = hay[at + needle.length - 1];
        const length = hay.slice(at, at + needle.length).join("\n").length - (lastLine.endsWith("\r") ? 1 : 0);
        // Splice the region, keeping every untouched byte and the closing line
        // ending. Joining whole lines used to introduce mixed endings here.
        updated = content.slice(0, from) + replacementText + content.slice(from + length);
      }
    }
  }
  if (updated === null && ctx.localProvider === true && oldText) {
    // Local-model whitespace drift: `at50% 40%` for `at 50% 40%` etc. Exact and
    // CRLF-tolerant matching already failed; a unique whitespace-insensitive window
    // is still a faithful edit, and the receipt names the lines it applied to.
    const fuzzy = fuzzyWhitespaceReplace(content, oldText, newText);
    if (fuzzy) {
      updated = fuzzy.updated;
      fuzzyReceipt = { startLine: fuzzy.startLine, endLine: fuzzy.endLine, similarity: fuzzy.similarity };
    }
  }
  if (updated === null) {
    // A no-match is only useful if it says what to send instead. The measured
    // local run replayed the identical failing oldText six times because the
    // reply named the miss but never named a reachable alternative.
    const totalLines = content.split("\n").length;
    const anchor = anchorLine(content, oldText);
    const fileHash = await sha256File(abs);
    // The model pads `path` with newlines too; echoing that padding back inside a
    // ready-to-send JSON snippet invites it to be copied forward.
    const pathArg = JSON.stringify(String(args.path).trim());
    const endings = (content.includes("\r\n") ? " This file contains CRLF endings." : "") +
      " Line-ending differences are already tolerated; the selected content differs from the current file.";
    const rangeHint =
      `\nBetter: replace a known line range, which needs NO copy of the existing text at all — ` +
      `{"path":${pathArg},"startLine":${anchor > 0 ? anchor : "<first line>"},` +
      `"endLine":<last line to replace>,` +
      (ctx.localProvider === true
        ? `"newText":"<the replacement>"} (no expectedSha256 needed on a local run).`
        : `"expectedSha256":${JSON.stringify(fileHash)},"newText":"<the replacement>"}.`);
    // A near-miss and an invented anchor need opposite corrections: the first is a copy that
    // drifted, the second is the model sending the content it means to CREATE as if it were the
    // content on disk. Saying which one this is costs one line and prevents the retry loop.
    const overlap = anchorOverlap(content, oldText);
    const looksInvented = overlap.total >= 6 && overlap.found / overlap.total < 0.35;
    const inventedHint = looksInvented
      ? `\nThis looks like the content you intend to CREATE, not the content that exists: only ` +
        `${overlap.found} of ${overlap.total} lines of your oldText appear anywhere in this file. ` +
        `oldText must be a copy of what is already on disk. If you mean to replace the WHOLE file, ` +
        `call write_file with the complete new content instead. If you mean to change one region, ` +
        `use the line-range form below.`
      : "";
    return {
      ok: false,
      output: "",
      error:
        `oldText not found in ${String(args.path).trim()} — nothing was written and the file is unchanged ` +
        `(${totalLines} lines, ${contentBuffer.length} bytes, sha256 ${fileHash}). ` +
        `Do NOT send this oldText again: it does not occur in the file, so repeating it cannot match.${endings}` +
        `\nNearby text:\n${nearbyText(content, oldText)}\n` +
        `Either (a) reopen that region with read_file and copy the bytes it returns, or (b) use the line-range form.` +
        `${inventedHint}${rangeHint}` +
        (ctx.localProvider === true
          ? "\nLOCAL RUN: do NOT resend this oldText. read_file the exact lines, then send ONE edit_file with startLine/endLine from that read and newText — no oldText copy and no hash needed; or rewrite the whole file with write_file if it is small enough."
          : ""),
    };
  }
  /**
   * CSS STRUCTURAL GUARD (local runs only): the measured hero.css corruption was a
   * missing `{` / unclosed bracket, which this balance check catches before the file
   * lands on disk. Nothing is written and the model gets the specific imbalance.
   */
  if (ctx.localProvider === true && /\.css$/i.test(abs)) {
    const cssError = cssStructuralError(updated);
    if (cssError) {
      return {
        ok: false,
        output: "",
        error:
          `edit_file not applied: the resulting stylesheet would be structurally broken (${cssError}). ` +
          "Nothing was written and the file is unchanged. Fix the newText so every brace and parenthesis closes; " +
          "for a large region prefer the line-range form with exact startLine/endLine.",
      };
    }
    const corruption = cssCorruptionRefusal(updated, content, args.allowCorruption === true);
    if (corruption) return { ok: false, output: "", error: `edit_file ${corruption}` };
  }
  const finalBytes = updatedBuffer ?? Buffer.from(updated, "utf8");
  if (contentBuffer.equals(finalBytes)) return {
    ok: true, output: `unchanged ${relPosix(ctx.root, abs)}; no bytes written sha256 ${await sha256File(abs)}`,
    data: { changed: false, diff: "", checkpoint: null, bytes: finalBytes.length, sha256: await sha256File(abs) },
  };
  const { checkpoint, seq: checkpointSeq } = ctx.checkpoints.snapshot(ctx.runId, abs);
  fs.writeFileSync(abs, finalBytes);
  const rel = relPosix(ctx.root, abs);
  const diffReceipt = boundedUnifiedDiff(content, updated, rel);
  const editDiff = diffReceipt.diff.length <= 6_000
    ? diffReceipt.diff
    : `[diff omitted: ${diffReceipt.diff.length.toLocaleString()} chars. ${rel} is on disk with sha256 ${crypto.createHash("sha256").update(updatedBuffer ?? Buffer.from(updated, "utf8")).digest("hex")}; reopen only the affected line range if the exact text matters.]`;
  const finalBuffer = updatedBuffer ?? Buffer.from(updated, "utf8");
  const updatedHash = crypto.createHash("sha256").update(finalBuffer).digest("hex");
  const bytes = finalBuffer.length;
  const fuzzyNote = fuzzyReceipt
    ? `\nFUZZY WHITESPACE MATCH: oldText differed only by whitespace from lines ${fuzzyReceipt.startLine}–${fuzzyReceipt.endLine} ` +
      `(${Math.round(fuzzyReceipt.similarity * 100)}% of lines matched). The edit was applied to exactly those lines — verify the diff before the next step.`
    : "";
  const cssRemaining =
    ctx.localProvider === true && /\.css$/i.test(abs) ? cssSemanticIssues(updated).length : 0;
  const cssWarning = cssRemaining
    ? `\nCSS CORRUPTION REMAINS: ${cssRemaining} corrupted token(s) are still in this stylesheet. ` +
      "Fix them with edit_file line-range (partial edits are always allowed) or a rewrite that removes some of them; do not finish while they remain."
    : "";
  return {
    ok: true,
    output:
      `edited ${rel} (${bytes} bytes total) sha256 ${updatedHash}\n${editDiff}\n` +
      (fuzzyNote ? `${fuzzyNote}\n` : "") +
      (cssWarning ? `${cssWarning}\n` : "") +
      `NEXT: use sha256 ${updatedHash} for the next dependent range edit; offsets/line numbers may have shifted, so reopen the next affected region rather than replaying this edit.`,
    data: {
      diff: diffReceipt.diff,
      changed: true,
      diffChars: diffReceipt.fullChars,
      diffTruncated: diffReceipt.truncated,
      addedLines: diffReceipt.addedLines,
      deletedLines: diffReceipt.deletedLines,
      checkpoint,
      checkpointSeq,
      bytes,
      sha256: updatedHash,
      ...(fuzzyReceipt ? { fuzzyMatch: fuzzyReceipt } : {}),
      ...(cssRemaining ? { cssCorruption: cssRemaining } : {}),
    },
  };
}

async function createDir(
  args: Record<string, unknown>,
  ctx: { root: string; workspaceScope?: string[]; hiddenPaths?: string[]; readOnlyPaths?: string[] },
): Promise<ToolResult> {
  const abs = resolveMutationWithin(ctx.root, String(args.path), ctx.workspaceScope);
  assertVisible(ctx.root, abs, ctx.hiddenPaths);
  assertMutable(ctx.root, abs, ctx.readOnlyPaths);
  fs.mkdirSync(abs, { recursive: true });
  return { ok: true, output: `created ${relPosix(ctx.root, abs)}/` };
}

async function deleteFile(
  args: Record<string, unknown>,
  ctx: MutationCtx,
): Promise<ToolResult> {
  const abs = resolveMutationWithin(ctx.root, String(args.path), ctx.workspaceScope);
  assertVisible(ctx.root, abs, ctx.hiddenPaths);
  assertMutable(ctx.root, abs, ctx.readOnlyPaths);
  if (!fs.existsSync(abs)) return { ok: false, output: "", error: `file not found: ${args.path}` };
  const checkpoint = snapshot(ctx, abs);
  fs.unlinkSync(abs);
  return {
    ok: true,
    output: `deleted ${relPosix(ctx.root, abs)} (checkpoint: ${checkpoint ?? "none"})`,
    data: { checkpoint },
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const STR = (description: string) => ({ type: "string", description });
const INT = (description: string) => ({ type: "integer", description });

export function registerFsTools(registry: Registry): void {
  registry.register({
    name: "run_notes", description: "Read or replace the current-run working notebook: observations, decisions, uncertainties and next steps. Notes are not instructions or approved capsule memory. Use a compact current summary, not repeated source dumps. Empty arguments read it; text replaces it. Survives context compaction without exposing other runs.",
    parameters: { type: "object", properties: { text: STR("complete updated notebook; omit to read") }, additionalProperties: false },
    handler: async (args, ctx) => ctx.runNotes ? ctx.runNotes(typeof args.text === "string" ? args.text : undefined) : { ok: false, output: "", error: "current-run notebook unavailable in this entrypoint" },
    availability: undefined, toolsets: ["fs"],
  });
  registry.register({
    name: "attachment_export", description: "Export an original current-run image attachment to a new project asset path. Only use when the deliverable needs an asset on disk; attachment inspection uses evidence_open. Preserves bytes, refuses overwrites and obeys workspace mutation permissions.",
    parameters: { type: "object", properties: { ref: STR("current-run attachment evidence reference"), path: STR("new project-relative destination") }, required: ["ref", "path"], additionalProperties: false },
    toolsets: ["fs"], mutates: true, batchMutationKey: "path",
    handler: async (args, ctx) => {
      const ref = String(args.ref);
      if (!ref.startsWith(`evidence://${ctx.runId}/typed-attachment-`)) return { ok: false, output: "", error: "only current-run attachment references may be exported" };
      const content = new EvidenceStore(ctx.root, ctx.runId).readContent(ref);
      const part = content?.parts.find(p => p.type === "image");
      if (!part || part.type !== "image") return { ok: false, output: "", error: "attachment image unavailable" };
      const dest = resolveMutationWithin(ctx.root, String(args.path), ctx.workspaceScope);
      assertVisible(ctx.root, dest, ctx.hiddenPaths);
      assertMutable(ctx.root, dest, ctx.readOnlyPaths);
      const bytes = Buffer.from(part.image.data, "base64");
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      if (fs.existsSync(dest)) {
        if (await sha256File(dest) === sha256) return { ok: true, output: `unchanged attachment already exported: ${args.path}; sha256=${sha256}` };
        return { ok: false, output: "", error: "destination exists; choose a new asset path" };
      }
      const checkpoint = snapshot(ctx, dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes, { flag: "wx" });
      return {
        ok: true,
        output: `exported ${args.path} (${bytes.length} bytes), sha256=${sha256}`,
        data: {
          path: String(args.path),
          sha256,
          checkpoint,
          // The RUN transcript can preview the exported asset without guessing a
          // path out of prose. The imageDataUrl RPC resolves this project-relative
          // path through the session root.
          images: [{ path: String(args.path), label: path.basename(String(args.path)) }],
        },
      };
    },
  });
  registry.register({
    name: "read_file",
    description:
      "Read one project file. GLB, PSD/PSB, WAV and BLEND return static metadata without launching apps. Raster images return native image content and a byte-identity receipt (not binary text); payload omissions are explicit. The complete text file is returned when it fits the active model request; larger files return complete " +
      "line sections, the full sha256, byte size, line count, and an exact continuation. Optional line or byte ranges select a known section. " +
      "Read the affected range if its current contents are unknown. A recent write receipt already supplies the guards for an append. " +
      "That receipt is the file identity proof — do not re-hash or line-count the same path with run_command.",
    parameters: {
      type: "object",
      properties: {
        path: STR("project-relative file path"),
        startLine: INT("first line to read (1-based, default 1)"),
        endLine: INT("optional last line; omitted means through end of file when it fits"),
        startByte: INT("optional zero-based byte offset; use instead of line range for long single-line files"),
        endByte: INT("optional exclusive byte offset; response is capped and returns nextStartByte"),
      },
      required: ["path"],
    },
    handler: (args, ctx) => readFile(args, ctx.root, ctx.hiddenPaths, ctx.getPayloadBudget?.(), ctx.externalReadRoots, ctx.runId),
    toolsets: ["fs"],
  });

  registry.register({
    name: "read_files",
    description:
      "Read multiple known project files or selected ranges in one evidence batch. The active request budget is shared across " +
      "the files; complete files are returned when they fit and larger members include resumable section receipts.",
    parameters: {
      type: "object",
      properties: {
        files: {
          type: "array",
          description: "one or more known files or focused sections",
          items: {
            type: "object",
            properties: {
              path: STR("project-relative file path"),
              startLine: INT("first line to read (1-based, default 1)"),
              endLine: INT("optional last line; omitted means through end of file when it fits"),
              startByte: INT("optional zero-based byte offset; mutually exclusive with line range"),
              endByte: INT("optional exclusive byte offset"),
            },
            required: ["path"],
          },
        },
      },
      required: ["files"],
    },
    handler: (args, ctx) => readFiles(args, ctx.root, ctx.hiddenPaths, ctx.getPayloadBudget?.(), ctx.externalReadRoots, ctx.runId),
    toolsets: ["fs"],
  });

  registry.register({
    name: "list_files",
    description:
      "List project files under a path (skips sessions, generated artifacts, dependencies, caches, builds, and test output). Use to map dirs in a large repo " +
      "before diving in. Omit path or pass '.' for the project root; an empty path is also treated as root. Optional glob-ish pattern; supports braces such as **/*.{ts,js} and a single-segment glob like *.html matches recursively beneath path. " +
      "A read-only absolute path outside the project is accepted only when the user explicitly named it in the task (e.g. a reverse-engineering target); it returns absolute file paths.",
    parameters: {
      type: "object",
      properties: {
        path: STR("subdirectory to list (default: project root)"),
        pattern: STR("glob-ish filter, e.g. **/*.ts"),
      },
    },
    handler: (args, ctx) => listFiles(args, ctx.root, ctx.hiddenPaths, ctx.externalReadRoots),
    toolsets: ["fs"],
  });

  registry.register({
    name: "search_files",
    description:
      "Regex CONTENT search across the project (ripgrep when available; it does not find filenames—use list_files for paths). Primary tool for multi-file " +
      "debugging: find error strings, symbols, call sites, config keys across directories. Prefer this " +
      "over reading whole trees.",
    parameters: {
      type: "object",
      properties: {
        pattern: STR("regular expression to search for"),
        path: STR("subdirectory or file to search (default: project root)"),
      },
      required: ["pattern"],
    },
    handler: (args, ctx) => searchFiles(args, ctx.root, ctx.hiddenPaths),
    toolsets: ["fs"],
  });

  registry.register({
    name: "find_references",
    description:
      "Map the relations around ONE symbol before a fix or change: where it is declared, which files import the declaring " +
      "module (these are the files a shape change affects), and which files merely mention it. An import edge is reported " +
      "only when that file's own import line resolves to the declaring file; anything else is listed as a mention with no " +
      "resolved edge (aliased, dynamic, or indirect) instead of being silently counted. Takes a plain identifier — for a " +
      "regex, member path, or string use search_files.",
    parameters: {
      type: "object",
      properties: {
        symbol: STR("exact declared name, e.g. corpusSliceAddress (one plain identifier)"),
        path: STR("optional subdirectory or file to scope the search (default: project root)"),
      },
      required: ["symbol"],
    },
    handler: (args, ctx) => findReferences(args, ctx.root, ctx.hiddenPaths),
    toolsets: ["fs"],
  });

  registry.register({
    name: "write_file",
    description:
      "Write one path with content or contentRef. Large complete writes are supported. To build a file in sections, create the first section, " +
      "then append only new content using expectedSha256 and expectedBytes from the latest receipt. Use edit_file for focused changes. Returns a diff and new hash. Optional custom graphics compiler via tool_help design:imprint.",
    parameters: {
      type: "object",
      properties: {
        path: STR("project-relative file path"),
        content: STR("complete replacement/create content, or intentional appended content"),
        format: { type:"string", enum:["text","imprint"], description:"Optional scene JSON compiler for custom canvas artwork. See tool_help design:imprint. Omit for literal writes." },
        contentRef: { type: "object", properties: {
          segmentId: { type: "string", pattern: "^input-[0-9]+$" },
          sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        }, required: ["segmentId", "sha256"], additionalProperties: false,
          description: "Copy an exact current-run input segment without retyping it. Use the segment id/hash in task input metadata." },
        mode: STR("replace (default) | create (must not exist) | append (must exist and requires expectedSha256)"),
        expectedSha256: STR("required for append; optional stale-write guard for replace; full or prefix hash returned by read_file/write_file"),
        expectedBytes: INT("recommended for append; preceding total byte count enables idempotent recovery after a lost response"),
        allowShrink: {
          type: "boolean",
          description:
            "Set true only when you intentionally replace an existing file with much less content. By default a replace that drops more than ~66% of a file >=1500 bytes is refused as a truncated/wrong rewrite.",
        },
        allowCorruption: {
          type: "boolean",
          description:
            "Escape hatch for the local CSS-corruption gate: set true only when this non-standard CSS is intended. It is recorded as a warning and remaining corrupted tokens are reported; a write that makes an existing file worse is otherwise refused.",
        },
      },
      required: ["path"],
      oneOf: [{ required: ["content"], not: { required: ["contentRef"] } }, { required: ["contentRef"], not: { required: ["content"] } }],
    },
    handler: (args, ctx) => writeFile(args, ctx),
    toolsets: ["fs"],
    mutates: true,
    /**
     * One file per mutation, and the file IS the isolation: two `write_file`
     * calls in one batch with different `path` values cannot have planned
     * against each other's content, so the loop may keep both instead of
     * dropping the second for a fresh turn. Both are still executed
     * sequentially, in order, through this same handler — nothing is
     * parallelised, and the tool's own guards (mode=create, expectedSha256,
     * contentRef) still refuse a write that is stale on arrival.
     */
    batchMutationKey: "path",
  });

  registry.register({
    name: "edit_file",
    description:
      "Patch an existing file. For a file longer than ~80 lines, PREFER the line-range form: read_file returns numbered lines, then pass " +
      "startLine+endLine+newText — no oldText copy and no hash needed on a local run; newText may add lines, and newText:\"\" deletes the range. " +
      "Otherwise read_file the range you will change when you need exact text and use one unique oldText/newText, unique patches[], " +
      "or a hash-guarded line/byte range. Each call must be complete JSON that fits this turn — do not send the whole file as newText. " +
      "A single unique replacement needs no hash; unique patches[] apply to the current file without a hash. expectedSha256 is a stale-write " +
      "guard when you already have a read hash; it is required for line/byte ranges. Validated in memory before write. Returns a diff and hash.",
    parameters: {
      type: "object",
      properties: {
        path: STR("project-relative file path"),
        oldText: STR("exact text to replace (non-empty; must exist in the file once)"),
        newText: STR("replacement text"),
        patches: {
          type: "array",
          description: "atomic ordered replacements; unique oldText in the current file. expectedSha256 is optional stale-write guard",
          items: {
            type: "object",
            properties: {
              oldText: STR("unique exact existing text"),
              newText: STR("replacement text"),
            },
            required: ["oldText", "newText"],
          },
        },
        startLine: INT("first line to replace, 1-based; the preferred form for a file you have read — use with endLine and newText (no hash needed on a local run)"),
        endLine: INT("optional last line to replace, inclusive"),
        startByte: INT("optional first byte to replace, zero-based; use with endByte + expectedSha256 instead of oldText/lines"),
        endByte: INT("optional exclusive byte offset"),
        expectedSha256: STR("optional stale-write guard for patches; required for line/byte-range edits; full or prefix sha256 returned by read_file"),
        allowCorruption: {
          type: "boolean",
          description:
            "Escape hatch for the local CSS-corruption gate: set true only when this non-standard CSS is intended. Recorded as a warning; an edit that makes an existing stylesheet worse is otherwise refused.",
        },
      },
      required: ["path"],
    },
    handler: (args, ctx) => editFile(args, ctx),
    toolsets: ["fs"],
    mutates: true,
    /**
     * Same declaration as `write_file`, under the SAME argument name on
     * purpose: the loop may only keep a pair when both calls declare their key
     * under one shared name, so `edit_file a` + `write_file b` on different
     * paths stays one batch while `edit_file a` + `write_file a` (the same
     * value) is deferred exactly as before.
     *
     * The stale-anchor risk this does NOT drop: the tool itself still refuses an
     * edit whose `patches[N].oldText` no longer matches (`patches[0].oldText
     * matches 0 times; no patch was written` is recorded in the run corpus), and
     * `expectedSha256` still refuses a write against a hash that moved.
     */
    batchMutationKey: "path",
  });

  registry.register({
    name: "create_dir",
    description: "Create a directory (and parents).",
    parameters: { type: "object", properties: { path: STR("project-relative path") }, required: ["path"] },
    handler: (args, ctx) => createDir(args, ctx),
    toolsets: ["fs"],
    mutates: true,
  });

  registry.register({
    name: "delete_file",
    description:
      "Delete one existing file (snapshot first). Requires approval. Use this to remove a path; do not empty it with write_file.",
    parameters: { type: "object", properties: { path: STR("project-relative file path") }, required: ["path"] },
    handler: (args, ctx) => deleteFile(args, ctx),
    toolsets: ["fs"],
    mutates: true,
    dangerous: true,
  });
}

// Root-locked live MCP orchestration for CLASP's supervised evaluation runs.
// The ordinary MCP client runtime connects CLASP to third-party servers; this
// module does the inverse: an evaluator connects to CLASP itself and records a
// bounded, secret-redacted evidence bundle. Mutating bridge calls are refused
// unless the caller explicitly opts in and a fresh exact-root attestation passes.

import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const REQUIRED_LIVE_MCP_TOOLS = [
  "clasp_project_info",
  "clasp_runtime_info",
  "clasp_run_task",
  "clasp_run_status",
  "clasp_run_cancel",
  "clasp_session_read",
] as const;

const MUTATING_BRIDGE_TOOLS = new Set([
  "clasp_memory_set_status",
  "clasp_memory_propose",
  "clasp_research_capsule_write",
  "clasp_peel_calibrate",
  "clasp_peel_abort",
  "clasp_benchmark_run",
  "clasp_run_task",
  "clasp_run_cancel",
  // The nested tool name determines its real effect, so conservatively require
  // mutation authority for every generic dispatch.
  "clasp_tool_call",
]);

const SECRET_KEY = /^(?:api[-_]?key|authorization|proxy[-_]?authorization|password|passwd|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|auth[-_]?token|bearer|cookie|set[-_]?cookie|git[-_]?token|hf[-_]?token|credential|private[-_]?key)$/i;
const REDACTED = "[REDACTED]";

export interface LiveMcpAttestation {
  version: 1;
  attestationId: string;
  observedAt: string;
  endpoint: string;
  expectedProjectRoot: string;
  projectRoot: string;
  bridge: string;
  fullControl: boolean;
  tools: string[];
  missingRequiredTools: string[];
  runtime: Record<string, unknown>;
  runStatus: Record<string, unknown>;
}

export interface LiveTaskResult {
  preflight: LiveMcpAttestation;
  started: Record<string, any>;
  finalStatus: Record<string, any>;
  session: Record<string, any>;
  runId: string;
  timedOut: boolean;
  cancelRequested: boolean;
}

export interface LiveEvidenceBundleInput {
  projectRoot: string;
  phase: string;
  runId: string;
  preflight: LiveMcpAttestation;
  taskContract: unknown;
  session?: Record<string, any>;
  finalStatus?: Record<string, any>;
  checks?: unknown[];
  artifacts?: unknown[];
  audit?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  runReceipt?: Record<string, unknown>;
}

export interface LiveEvidenceBundle {
  directory: string;
  files: Record<string, string>;
}

function boundedText(value: string, limit = 8_000): string {
  if (value.length <= limit) return value;
  const head = Math.floor(limit * 0.65);
  const tail = Math.floor(limit * 0.25);
  return `${value.slice(0, head)}\n... [${value.length - head - tail} chars elided] ...\n${value.slice(-tail)}`;
}

/** Redact secrets embedded in otherwise opaque log/session strings. */
export function redactLiveText(input: string): string {
  return String(input || "")
    .replace(/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, REDACTED)
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,})\b/g, REDACTED)
    .replace(/((?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer\s+)?)[^\s,;"']+/gi, `$1${REDACTED}`)
    .replace(/([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password)=)[^&#\s]+/gi, `$1${REDACTED}`)
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|git[_-]?token|hf[_-]?token|client[_-]?secret|password|token|secret)["']?\s*[=:]\s*["']?)[^\s,"'}]+/gi, `$1${REDACTED}`);
}

/** Bound and redact any value before it crosses into an evaluation receipt. */
export function sanitizeLiveReceiptValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return boundedText(redactLiveText(value));
  if (value == null || typeof value !== "object") return value;
  if (depth >= 7) return "[nested value elided]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 200).map((item) => sanitizeLiveReceiptValue(item, depth + 1));
    if (value.length > 200) items.push(`[... ${value.length - 200} more items]`);
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 240)) {
    out[key] = SECRET_KEY.test(key)
      ? item == null || item === "" || item === false ? item : REDACTED
      : sanitizeLiveReceiptValue(item, depth + 1);
  }
  return out;
}

function jsonFromText(text: string): Record<string, any> {
  const trimmed = String(text || "").trim();
  try {
    return JSON.parse(trimmed) as Record<string, any>;
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
    if (fenced) return JSON.parse(fenced) as Record<string, any>;
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, any>;
    }
    throw new Error(`expected MCP JSON object, received: ${boundedText(trimmed, 600)}`);
  }
}

function mcpText(result: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }): string {
  const body = (result.content || [])
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text || ""))
    .join("\n")
    .trim();
  if (result.isError) throw new Error(body || "MCP tool failed");
  return body;
}

/** One bounded raw bridge call. Higher-level callers should use ClaspLiveMcp. */
export async function callLiveMcpJson(
  endpoint: string,
  name: string,
  args: Record<string, unknown> = {},
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const client = new Client({ name: "clasp-live-control", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint));
  let timer: NodeJS.Timeout | null = null;
  try {
    const operation = (async () => {
      await client.connect(transport);
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: timeoutMs, maxTotalTimeout: timeoutMs },
      );
      return jsonFromText(mcpText(result as {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      }));
    })();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`MCP ${name} exceeded ${timeoutMs}ms transport deadline`)), timeoutMs);
    });
    return await Promise.race([operation, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
    try { await transport.close(); } catch { /* ignore */ }
    try { await client.close(); } catch { /* ignore */ }
  }
}

function canonicalRoot(root: string): string {
  const resolved = path.resolve(String(root || ""));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function sameLiveProjectRoot(left: string, right: string): boolean {
  if (!String(left || "").trim() || !String(right || "").trim()) return false;
  const a = canonicalRoot(left);
  const b = canonicalRoot(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function attestationHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class ClaspLiveMcp {
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(
    readonly endpoint: string,
    readonly expectedProjectRoot: string,
    readonly allowMutation = false,
    readonly timeoutMs = 120_000,
  ) {}

  private async guardedCall(name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
    if (Date.now() < this.circuitOpenUntil) {
      throw new Error(`MCP circuit is open after repeated transport failures until ${new Date(this.circuitOpenUntil).toISOString()}`);
    }
    try {
      const result = await callLiveMcpJson(this.endpoint, name, args, this.timeoutMs);
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
      return result;
    } catch (error) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= 3) this.circuitOpenUntil = Date.now() + 30_000;
      throw error;
    }
  }

  async attest(opts: { requireFullControl?: boolean } = {}): Promise<LiveMcpAttestation> {
    const info = await this.guardedCall("clasp_project_info");
    const tools = Array.isArray(info.tools) ? info.tools.map(String).sort() : [];
    const missingRequiredTools = REQUIRED_LIVE_MCP_TOOLS.filter((name) => !tools.includes(name));
    const observedRoot = String(info.projectRoot || "");
    if (!sameLiveProjectRoot(this.expectedProjectRoot, observedRoot)) {
      throw new Error(
        `MCP exact-root attestation failed: expected ${canonicalRoot(this.expectedProjectRoot)}, observed ${canonicalRoot(observedRoot)}`,
      );
    }
    if (String(info.bridge || "") !== "clasp-mcp") {
      throw new Error(`unexpected MCP bridge identity: ${String(info.bridge || "(missing)")}`);
    }
    if (missingRequiredTools.length) {
      throw new Error(`CLASP MCP bridge is missing required tools: ${missingRequiredTools.join(", ")}`);
    }
    if (opts.requireFullControl && info.fullControl !== true) {
      throw new Error("CLASP MCP DEV PROJECT CONTROL is not active");
    }
    const runtime = await this.guardedCall("clasp_runtime_info");
    const runStatus = await this.guardedCall("clasp_run_status");
    if (!sameLiveProjectRoot(this.expectedProjectRoot, String(runStatus.projectRoot || ""))) {
      throw new Error("MCP run-status root changed during attestation");
    }
    const observedAt = new Date().toISOString();
    const core = {
      observedAt,
      endpoint: redactLiveText(this.endpoint),
      expectedProjectRoot: canonicalRoot(this.expectedProjectRoot),
      projectRoot: canonicalRoot(observedRoot),
      bridge: String(info.bridge),
      fullControl: info.fullControl === true,
      tools,
      missingRequiredTools,
      runtime: sanitizeLiveReceiptValue(runtime) as Record<string, unknown>,
      runStatus: sanitizeLiveReceiptValue(runStatus) as Record<string, unknown>,
    };
    return { version: 1, attestationId: attestationHash(core), ...core };
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
    if (MUTATING_BRIDGE_TOOLS.has(name)) {
      if (!this.allowMutation) {
        throw new Error(`${name} requires explicit live MCP mutation authority`);
      }
      // Never rely on a cached root: benchmark launch may intentionally switch
      // roots and project changes clear the server's control grant.
      await this.attest({ requireFullControl: true });
    }
    return this.guardedCall(name, args);
  }

  async runTask(opts: {
    task: string;
    readOnly?: boolean;
    maxIterations?: number;
    maxRunTokens?: number;
    effort?: "auto" | "compact" | "standard" | "detailed";
    researchStance?: "auto" | "eager" | "deep" | "off";
    timeoutMs?: number;
    pollMs?: number;
    cancelAfterMs?: number;
    sessionTail?: number;
  }): Promise<LiveTaskResult> {
    const preflight = await this.attest({ requireFullControl: true });
    if (preflight.runStatus.running === true) {
      throw new Error(`CLASP already has an active run (${String(preflight.runStatus.runId || "unknown")})`);
    }
    const startedAt = Date.now();
    const started = await this.call("clasp_run_task", {
      task: opts.task,
      readOnly: opts.readOnly !== false,
      maxIterations: opts.maxIterations ?? 8,
      maxRunTokens: opts.maxRunTokens ?? 20_000,
      effort: opts.effort ?? "compact",
      researchStance: opts.researchStance ?? "off",
      adaptiveTaskLoop: true,
      intentClarify: "off",
      brainJudgment: "auto",
      serveMemory: true,
    });
    const runId = String(started.runId || "");
    if (!runId) throw new Error("clasp_run_task returned no runId");
    const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 120_000);
    const pollMs = Math.max(100, Math.min(5_000, opts.pollMs ?? 750));
    const deadline = startedAt + timeoutMs;
    let timedOut = false;
    let cancelRequested = false;
    let finalStatus: Record<string, any> = {};
    for (;;) {
      finalStatus = await this.guardedCall("clasp_run_status");
      const observedRunId = String(finalStatus.runId || "");
      if (finalStatus.running !== true) break;
      if (observedRunId && observedRunId !== runId) {
        throw new Error(`MCP run identity changed: expected ${runId}, observed ${observedRunId}`);
      }
      const elapsed = Date.now() - startedAt;
      if (opts.cancelAfterMs != null && elapsed >= Math.max(0, opts.cancelAfterMs)) {
        await this.call("clasp_run_cancel");
        cancelRequested = true;
      }
      if (Date.now() >= deadline) {
        if (!cancelRequested) await this.call("clasp_run_cancel");
        cancelRequested = true;
        timedOut = true;
      }
      if (cancelRequested) {
        const cancelDeadline = Date.now() + Math.min(10_000, timeoutMs);
        while (Date.now() < cancelDeadline) {
          finalStatus = await this.guardedCall("clasp_run_status");
          if (finalStatus.running !== true) break;
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    let session: Record<string, any> = { meta: null, events: [] };
    try {
      session = await this.guardedCall("clasp_session_read", {
        runId,
        tail: Math.max(1, Math.min(200, opts.sessionTail ?? 80)),
        includeToolOutput: false,
      });
    } catch (error) {
      session = {
        meta: null,
        events: [],
        sessionReadError: error instanceof Error ? error.message : String(error),
      };
    }
    return { preflight, started, finalStatus, session, runId, timedOut, cancelRequested };
  }
}

function sha256File(file: string): string | null {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

/** Derive the restoration boundary from the write tools' existing shadow journal. */
export function buildLiveRollbackManifest(projectRoot: string, runId: string): Record<string, unknown> {
  const root = canonicalRoot(projectRoot);
  const journalPath = path.join(root, ".clasp", "checkpoints", runId, "journal.json");
  let journal: Array<{ relPath?: string; checkpoint?: string | null; time?: number }> = [];
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as typeof journal;
  } catch {
    // A truly read-only run has no checkpoint journal.
  }
  const firstByPath = new Map<string, typeof journal[number]>();
  for (const entry of journal) {
    const rel = String(entry.relPath || "").replace(/\\/g, "/");
    if (!rel || firstByPath.has(rel)) continue;
    const target = path.resolve(root, rel);
    const boundary = path.relative(root, target);
    if (boundary.startsWith("..") || path.isAbsolute(boundary)) continue;
    firstByPath.set(rel, entry);
  }
  const files = [...firstByPath.entries()].map(([relPath, entry]) => {
    const current = path.resolve(root, relPath);
    const beforeExists = typeof entry.checkpoint === "string" && fs.existsSync(entry.checkpoint);
    const afterExists = fs.existsSync(current) && fs.statSync(current).isFile();
    const beforeSha256 = beforeExists ? sha256File(String(entry.checkpoint)) : null;
    const afterSha256 = afterExists ? sha256File(current) : null;
    const state = !beforeExists && afterExists ? "created"
      : beforeExists && !afterExists ? "deleted"
      : beforeSha256 === afterSha256 ? "unchanged" : "modified";
    return { relPath, state, beforeSha256, afterSha256, checkpoint: entry.checkpoint || null };
  });
  return {
    version: 1,
    runId,
    projectRoot: root,
    checkpointJournal: fs.existsSync(journalPath) ? journalPath : null,
    restoreCommand: files.length ? `CheckpointStore.restore(${JSON.stringify(runId)})` : null,
    touchedFiles: files,
    recoverable: files.every((file) => file.state === "created" || !!file.checkpoint),
  };
}

function safeReceiptSegment(value: string, fallback: string): string {
  const clean = String(value || "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean.slice(0, 100) || fallback;
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, `${JSON.stringify(sanitizeLiveReceiptValue(value), null, 2)}\n`);
}

export function writeLiveEvidenceBundle(input: LiveEvidenceBundleInput): LiveEvidenceBundle {
  const root = canonicalRoot(input.projectRoot);
  const directory = path.join(
    root,
    ".clasp",
    "evals",
    "core-loop",
    safeReceiptSegment(input.phase, "phase"),
    safeReceiptSegment(input.runId, `run-${Date.now()}`),
  );
  fs.mkdirSync(directory, { recursive: true });
  const files: Record<string, string> = {};
  const add = (name: string, value: unknown): void => {
    const file = path.join(directory, name);
    writeJson(file, value);
    files[name] = file;
  };
  add("preflight.json", input.preflight);
  add("task-contract.json", input.taskContract);
  const events = Array.isArray(input.session?.events) ? input.session!.events : [];
  const eventFile = path.join(directory, "events.jsonl");
  fs.writeFileSync(
    eventFile,
    events.map((event) => JSON.stringify(sanitizeLiveReceiptValue(event))).join("\n") + (events.length ? "\n" : ""),
  );
  files["events.jsonl"] = eventFile;
  add("evidence.json", input.evidence ?? {
    version: 1,
    observations: [],
    unresolved: ["phase-specific evidence mapping was not supplied"],
  });
  add("artifacts.json", { version: 1, artifacts: input.artifacts ?? [] });
  add("checks.json", { version: 1, checks: input.checks ?? [] });
  add("audit.json", input.audit ?? {
    version: 1,
    status: "not-run",
    contradictions: [],
    unresolved: ["fresh semantic audit was not supplied"],
  });
  add("run-receipt.json", {
    version: 1,
    runId: input.runId,
    recordedAt: new Date().toISOString(),
    finalStatus: input.finalStatus ?? null,
    sessionMeta: input.session?.meta ?? null,
    ...(input.runReceipt ?? {}),
  });
  add("rollback.json", buildLiveRollbackManifest(root, input.runId));
  return { directory, files };
}

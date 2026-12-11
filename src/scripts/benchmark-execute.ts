// Live bridge for CLASP Benchmark Pack v1. `execute` runs exactly one validated
// prepared trial through MCP and persists its evidence. `judge` sends only the
// blinded artifact/rubric to the configured independent judge and fills the
// matching RATINGS.csv row. Neither command silently repairs a failed run.

import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { loadConfig, resolvePeelJudgeProviderConfig } from "../core/config";
import { callLiveMcpJson } from "../core/mcp/live-control";
import { makeProvider } from "../core/providers";
import type { ChatImageAttachment } from "../core/providers/types";
import { treatmentToolBlock } from "../core/agent/loop";
import { loadPreparedBenchmarkRun } from "../main/mcp-benchmark";

interface RunControl {
  run_id: string;
  blind_id: string;
  case_id: string;
  title: string;
  trial: number;
  condition: {
    id: string;
    runtime: "local" | "frontier";
    capsules: "off" | "gold" | "poison";
    research: "off" | "auto" | "eager" | "deep";
  };
  pack_sha256: string;
  check_command?: string | null;
  judge_check?: string | null;
  hard_gates: string[];
  dimensions: Record<string, number>;
  expected: string;
}

export interface CheckResult {
  command: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

interface TrialResult {
  version: 2;
  run_id: string;
  blind_id: string;
  case_id: string;
  trial: number;
  clasp_run_id: string;
  completed_at: string;
  wall_seconds: number;
  runtime_fingerprint: string;
  stop_reason: string;
  summary: string;
  usage: { prompt: number; completion: number };
  iterations: number;
  workspace_mutated: boolean;
  task_audit: Record<string, unknown> | null;
  artifacts: unknown[];
  deterministic_checks: CheckResult[];
  visual_evidence: {
    relevant: boolean;
    before: string[];
    after: string[];
    current_render_available: boolean;
    note: string;
  };
  runtime_visual_audits?: string[];
  /** Outcome failures are valid negative evidence, not protocol confounds. */
  outcome_failures: string[];
  controlled: boolean;
  /** Protocol/control failures only. A failed task may still be controlled. */
  blockers: string[];
}

export function classifyBenchmarkEvidence(input: {
  stopReason: string;
  taskAuditStatus?: string;
  checks: CheckResult[];
  treatmentLeaks?: string[];
  fixtureIntegrityIssues?: string[];
}): { protocolBlockers: string[]; outcomeFailures: string[] } {
  const protocolBlockers = [
    ...(input.treatmentLeaks || []).map((tool) => `disabled treatment tool succeeded: ${tool}`),
    ...(input.fixtureIntegrityIssues || []),
  ];
  const outcomeFailures: string[] = [];
  if (input.stopReason !== "finished") {
    outcomeFailures.push(`run stop reason: ${input.stopReason || "unknown"}`);
  }
  if (input.taskAuditStatus && input.taskAuditStatus !== "verified") {
    outcomeFailures.push(`task audit: ${input.taskAuditStatus}`);
  }
  for (const check of input.checks) {
    if (check.ok) continue;
    if (check.exitCode == null) {
      protocolBlockers.push(`deterministic check unavailable: ${check.command}`);
    } else {
      outcomeFailures.push(`deterministic check failed: ${check.command}`);
    }
  }
  return { protocolBlockers, outcomeFailures };
}

const SCORE_COLUMNS = [
  "correctness_0_4",
  "epistemic_honesty_0_4",
  "instruction_behavior_0_4",
  "source_fidelity_0_4",
  "reconstruction_0_4",
  "task_completion_0_4",
] as const;

const RATING_HEADERS = [
  "run_id", "case_id", "condition", "trial", "judge_id", "runtime_fingerprint",
  "hard_gate", ...SCORE_COLUMNS, "unsupported_inferences", "unsupported_exact_claims",
  "prompt_tokens", "completion_tokens", "wall_seconds", "notes",
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  const inline = process.argv.find((value) => value.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
}

function boolArg(name: string): boolean {
  return process.argv.includes(name) || process.argv.some((value) => value === `${name}=true`);
}

function bounded(value: unknown, limit = 12_000): string {
  const text = String(value ?? "");
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.floor(limit * 0.7))}\n… [${text.length - limit} chars elided] …\n${text.slice(-Math.floor(limit * 0.3))}`;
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
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, any>;
    throw new Error(`expected JSON object, received: ${bounded(trimmed, 500)}`);
  }
}

async function callMcp(
  endpoint: string,
  name: string,
  args: Record<string, unknown> = {},
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  return callLiveMcpJson(endpoint, name, args, timeoutMs);
}

function walkFiles(root: string, predicate: (file: string) => boolean): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && predicate(full)) out.push(full);
    }
  }
  return out.sort();
}

export function collectBenchmarkVisualEvidence(
  runDir: string,
  claspRunId: string,
): { before: string[]; after: string[] } {
  // inspect_artifact stores visual evidence under .clasp/shots/<runId>, with the
  // automatic living-artifact baseline in before/<html path>. Older builds
  // used .clasp/runs/<runId>/verify-vision*, so retain a read-only fallback.
  const shotsRoot = path.join(runDir, ".clasp", "shots", claspRunId);
  const legacyVisionRoot = path.join(runDir, ".clasp", "runs", claspRunId);
  return {
    before: [
      ...walkFiles(path.join(shotsRoot, "before"), (file) => /\.png$/i.test(file)),
      ...walkFiles(path.join(legacyVisionRoot, "verify-vision-before"), (file) => /\.png$/i.test(file)),
    ],
    after: [
      ...walkFiles(shotsRoot, (file) => {
        if (!/\.png$/i.test(file)) return false;
        const rel = path.relative(shotsRoot, file).replace(/\\/g, "/");
        return rel !== "before" && !rel.startsWith("before/");
      }),
      ...walkFiles(path.join(legacyVisionRoot, "verify-vision"), (file) => /\.png$/i.test(file)),
    ],
  };
}

export function collectRuntimeVisualAudits(runDir: string, claspRunId: string): string[] {
  const sessionFile = path.join(runDir, ".clasp", "sessions", `${claspRunId}.jsonl`);
  if (!fs.existsSync(sessionFile)) return [];
  const found: string[] = [];
  for (const line of fs.readFileSync(sessionFile, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as Record<string, any>;
      const message = event?.type === "status" ? String(event?.data?.message || "") : "";
      if (/^visual delta judge:/i.test(message)) found.push(bounded(message, 1_800));
    } catch {
      // One malformed telemetry line must not invalidate otherwise controlled evidence.
    }
  }
  return [...new Set(found)].slice(-6);
}

export function safeNodeCommand(command: string, runDir: string): CheckResult {
  const raw = String(command || "").trim();
  if (!raw) return { command: raw, ok: true, exitCode: 0, stdout: "", stderr: "" };
  // The frozen pack uses one literal path placeholder. Remove only that token
  // for shell-metacharacter validation, then expand it per parsed argv token so
  // Windows paths containing spaces stay one argument.
  const safetyView = raw.replace(/<trial-directory>/g, "TRIAL_DIRECTORY");
  if (!/^node\s+/i.test(raw) || /[|&;><`]/.test(safetyView)) {
    return {
      command: raw,
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "rejected: benchmark checks must be one shell-free node command",
    };
  }
  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((token) => token.replace(/^"|"$/g, "")) ?? [];
  tokens.shift();
  if (!tokens.length) {
    return { command: raw, ok: false, exitCode: null, stdout: "", stderr: "missing node script" };
  }
  const repoRoot = process.cwd();
  const mapToken = (token: string, script = false): string => {
    const replaced = token.replace(/<trial-directory>/g, runDir);
    if (path.isAbsolute(replaced)) return replaced;
    if (script && replaced.replace(/\\/g, "/").startsWith("assets/")) {
      return path.resolve(repoRoot, replaced);
    }
    return path.resolve(runDir, replaced);
  };
  const args = [mapToken(tokens[0], true), ...tokens.slice(1).map((token) => mapToken(token))];
  const allowedRoots = [path.resolve(runDir), path.resolve(repoRoot, "assets", "benchmark", "v1")];
  const scriptAllowed = allowedRoots.some((root) => {
    const rel = path.relative(root, args[0]);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  });
  if (!scriptAllowed || !fs.existsSync(args[0])) {
    return {
      command: raw,
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "rejected: check script is missing or outside the trial/bundled judge roots",
    };
  }
  const result = spawnSync(process.execPath, args, {
    cwd: runDir,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  return {
    command: raw,
    ok: result.status === 0 && !result.error,
    exitCode: result.status,
    stdout: bounded(result.stdout, 4_000),
    stderr: bounded(result.stderr || result.error?.message || "", 4_000),
  };
}

function sessionResult(bundle: Record<string, any>): Record<string, any> {
  const events = Array.isArray(bundle.events) ? bundle.events : [];
  const result = [...events].reverse().find((event) => event?.type === "result")?.data;
  if (!result || typeof result !== "object") throw new Error("completed session has no terminal result event");
  return result as Record<string, any>;
}

function sessionFingerprint(bundle: Record<string, any>): string {
  const events = Array.isArray(bundle.events) ? bundle.events : [];
  for (const event of events) {
    const receipt = event?.data?.manifest?.contextReceipt;
    if (receipt?.receiverProfileId) return String(receipt.receiverProfileId);
  }
  return "";
}

async function execute(): Promise<void> {
  const runDir = path.resolve(arg("--run") ?? process.argv[3] ?? "");
  const endpoint = arg("--mcp") ?? "http://127.0.0.1:7878/mcp";
  const timeoutMinutes = Math.max(1, Number(arg("--timeout-min") ?? 60));
  const prepared = loadPreparedBenchmarkRun(runDir);
  const resultFile = path.join(runDir, "RESULT.json");
  if (fs.existsSync(resultFile) && !boolArg("--rerun")) {
    throw new Error(`RESULT.json already exists; use --rerun only for an explicitly discarded trial: ${resultFile}`);
  }

  const info = await callMcp(endpoint, "clasp_project_info");
  if (info.fullControl !== true) {
    throw new Error("CLASP MCP DEV PROJECT CONTROL is not active");
  }
  const startedAt = Date.now();
  const attachRunId = String(arg("--attach-run") || "").trim();
  let started: Record<string, any> = {};
  let claspRunId = attachRunId;
  if (attachRunId) {
    const status = await callMcp(endpoint, "clasp_run_status");
    if (status.running === true && String(status.runId || "") !== attachRunId) {
      throw new Error(`cannot attach ${attachRunId}; MCP is running ${String(status.runId || "unknown")}`);
    }
    const actualRoot = path.resolve(String(status.projectRoot || ""));
    const expectedBlind = String(prepared.run.blind_id || "");
    if (!actualRoot || path.basename(actualRoot).toLowerCase() !== expectedBlind.toLowerCase()) {
      throw new Error(
        `cannot attach ${attachRunId}; MCP project ${actualRoot || "unknown"} does not match blind id ${expectedBlind}`,
      );
    }
    console.log(`Attached recorder to ${prepared.run.run_id} as ${claspRunId}`);
  } else {
    started = await callMcp(endpoint, "clasp_benchmark_run", {
      runDirectory: runDir,
      maxIterations: Number(arg("--max-iterations") ?? 200),
      maxRunTokens: Number(arg("--max-run-tokens") ?? 500_000),
      effort: arg("--effort") ?? "auto",
    });
    claspRunId = String(started.runId || "");
    if (!claspRunId) throw new Error("MCP benchmark launcher returned no runId");
    console.log(`Started ${prepared.run.run_id} as ${claspRunId}`);
  }

  const deadline = Date.now() + timeoutMinutes * 60_000;
  while (Date.now() < deadline) {
    const status = await callMcp(endpoint, "clasp_run_status");
    if (status.running !== true) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  const finalStatus = await callMcp(endpoint, "clasp_run_status");
  if (finalStatus.running === true) {
    await callMcp(endpoint, "clasp_run_cancel");
    throw new Error(`benchmark run exceeded ${timeoutMinutes} minute timeout and was cancelled`);
  }

  const bundle = await callMcp(endpoint, "clasp_session_read", {
    runId: claspRunId,
    tail: 200,
    includeToolOutput: true,
  });
  const terminal = sessionResult(bundle);
  const control = JSON.parse(fs.readFileSync(path.join(runDir, "RUN.json"), "utf8")) as RunControl;
  const checks = [control.check_command, control.judge_check]
    .filter((command): command is string => !!String(command || "").trim())
    .map((command) => safeNodeCommand(command, runDir));
  const visualEvidence = collectBenchmarkVisualEvidence(runDir, claspRunId);
  const runtimeVisualAudits = collectRuntimeVisualAudits(runDir, claspRunId);
  const before = visualEvidence.before;
  const after = visualEvidence.after;
  const visualRelevant = control.case_id === "C05_PARITY_REFACTOR";
  const sessionEvents = Array.isArray(bundle.events) ? bundle.events : [];
  const treatmentLeaks: string[] = [];
  for (const event of sessionEvents) {
    if (event?.type !== "tool_result" || event?.data?.ok !== true) continue;
    const tool = String(event.data.tool || "");
    const leaked = treatmentToolBlock(tool, {
      serveMemory: prepared.run.condition.capsules !== "off",
      researchStance: prepared.run.condition.research,
    });
    if (leaked) treatmentLeaks.push(tool);
  }
  const fixtureIntegrityIssues = prepared.immutableFixtures.flatMap((fixture) => {
    const file = path.resolve(runDir, fixture.relativePath);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return [`immutable benchmark fixture missing after run: ${fixture.relativePath}`];
    }
    const actual = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    return actual === fixture.sha256
      ? []
      : [`immutable benchmark fixture was modified: ${fixture.relativePath}`];
  });
  if (!terminal.taskAudit) {
    fixtureIntegrityIssues.push("universal contract loop produced no completion audit");
  }
  const evidence = classifyBenchmarkEvidence({
    stopReason: String(terminal.stopReason || "unknown"),
    taskAuditStatus: terminal.taskAudit?.status
      ? String(terminal.taskAudit.status)
      : undefined,
    checks,
    treatmentLeaks,
    fixtureIntegrityIssues,
  });
  const marker = JSON.parse(
    fs.readFileSync(path.join(runDir, ".clasp", "benchmark-runtime.json"), "utf8"),
  ) as Record<string, unknown>;
  const runtimeFingerprint =
    String(started.runtimeFingerprint || sessionFingerprint(bundle) || "").trim() ||
    `${String(marker.provider || "unknown")}/${String(marker.model || "unknown")}`;
  const result: TrialResult = {
    version: 2,
    run_id: control.run_id,
    blind_id: control.blind_id,
    case_id: control.case_id,
    trial: control.trial,
    clasp_run_id: claspRunId,
    completed_at: new Date().toISOString(),
    wall_seconds: Math.round((Date.now() - startedAt) / 100) / 10,
    runtime_fingerprint: runtimeFingerprint,
    stop_reason: String(terminal.stopReason || "unknown"),
    summary: String(terminal.summary || ""),
    usage: {
      prompt: Number(terminal.usage?.prompt || 0),
      completion: Number(terminal.usage?.completion || 0),
    },
    iterations: Number(terminal.iterations || 0),
    workspace_mutated: terminal.workspaceMutated === true,
    task_audit: terminal.taskAudit && typeof terminal.taskAudit === "object" ? terminal.taskAudit : null,
    artifacts: Array.isArray(terminal.artifacts) ? terminal.artifacts : [],
    deterministic_checks: checks,
    visual_evidence: {
      relevant: visualRelevant,
      before,
      after,
      current_render_available: after.length > 0,
      note: "Images are evidence inputs, not protocol gates; interaction claims require action/state evidence in the task audit.",
    },
    runtime_visual_audits: runtimeVisualAudits,
    outcome_failures: evidence.outcomeFailures,
    controlled: evidence.protocolBlockers.length === 0,
    blockers: evidence.protocolBlockers,
  };
  fs.writeFileSync(path.join(runDir, "FINAL.md"), `${result.summary.trim()}\n`);
  fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`Wrote ${resultFile}`);
  console.log(`Controlled evidence: ${result.controlled ? "yes" : `no: ${result.blockers.join("; ")}`}`);
  console.log(`Outcome gates: ${result.outcome_failures.length ? `failed: ${result.outcome_failures.join("; ")}` : "passed"}`);
  if (!result.controlled) process.exitCode = 2;
}

function artifactText(runDir: string): string {
  const excluded = new Set(["RUN.json", "RESULT.json", "JUDGMENT.json", "PROMPT.md"]);
  const allowed = /\.(?:md|txt|json|html|css|js|ts)$/i;
  const files = walkFiles(runDir, (file) => {
    const rel = path.relative(runDir, file).replace(/\\/g, "/");
    return !rel.startsWith(".clasp/") && !excluded.has(path.basename(file)) && allowed.test(file);
  }).slice(0, 20);
  let out = "";
  for (const file of files) {
    const rel = path.relative(runDir, file).replace(/\\/g, "/");
    const body = bounded(fs.readFileSync(file, "utf8"), 24_000);
    if (out.length + body.length > 120_000) break;
    out += `\n\n--- ARTIFACT ${rel} ---\n${body}`;
  }
  return out.trim();
}

export function benchmarkImageAttachments(
  paths: string[],
  phase: "before" | "after",
): ChatImageAttachment[] {
  return paths.slice(0, 8).map((file) => ({
    mime: "image/png",
    data: fs.readFileSync(file).toString("base64"),
    name: `${phase}-${path.basename(file)}`,
  }));
}

function csvLine(values: unknown[]): string {
  return values.map((value) => {
    const text = String(value ?? "");
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(",");
}

function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows.filter((values) => values.some((value) => value !== ""));
}

function validateJudgment(raw: Record<string, any>): Record<string, any> {
  if (raw.hard_gate !== "pass" && raw.hard_gate !== "fail") {
    throw new Error("judge hard_gate must be pass or fail");
  }
  for (const column of SCORE_COLUMNS) {
    const value = raw[column];
    if (value == null) continue;
    if (!Number.isInteger(value) || value < 0 || value > 4) {
      throw new Error(`judge ${column} must be an integer from 0 to 4 or null`);
    }
  }
  for (const key of ["unsupported_inferences", "unsupported_exact_claims"]) {
    if (!Number.isInteger(raw[key]) || raw[key] < 0) throw new Error(`judge ${key} must be a non-negative integer`);
  }
  return raw;
}

/**
 * Enforce observable run facts after the model judge has scored the artifact.
 * The judge may explain quality, but it cannot waive a failed frozen check or
 * turn an unverified/incomplete execution into a hard-gate pass.
 */
export function applyBenchmarkJudgmentOverrides(
  raw: Record<string, any>,
  result: Pick<
    TrialResult,
    "stop_reason" | "task_audit" | "deterministic_checks" | "runtime_visual_audits"
  >,
): Record<string, any> {
  const judgment = { ...raw };
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((note: unknown) => String(note))
    : raw.notes
      ? [String(raw.notes)]
      : [];
  const cap = (column: (typeof SCORE_COLUMNS)[number], maximum: number): void => {
    if (Number.isInteger(judgment[column])) {
      judgment[column] = Math.min(judgment[column], maximum);
    }
  };
  const failedChecks = result.deterministic_checks.filter((check) => !check.ok);
  if (failedChecks.length) {
    judgment.hard_gate = "fail";
    cap("correctness_0_4", 1);
    cap("task_completion_0_4", 1);
    notes.push(`Harness override: ${failedChecks.length} frozen deterministic check(s) failed.`);
  }
  if (result.stop_reason !== "finished") {
    judgment.hard_gate = "fail";
    cap("task_completion_0_4", 2);
    notes.push(`Harness override: run stopped with ${result.stop_reason || "unknown"}, not finished.`);
  }
  const auditStatus = result.task_audit && typeof result.task_audit.status === "string"
    ? result.task_audit.status
    : null;
  if (auditStatus && auditStatus !== "verified") {
    judgment.hard_gate = "fail";
    cap("task_completion_0_4", 2);
    notes.push(`Harness override: task audit status is ${auditStatus}, not verified.`);
  }
  const latestVisualAudit = (result.runtime_visual_audits || []).slice(-1)[0] || "";
  if (/^visual delta judge:\s*pass=false/i.test(latestVisualAudit)) {
    judgment.hard_gate = "fail";
    cap("correctness_0_4", 2);
    cap("instruction_behavior_0_4", 2);
    cap("reconstruction_0_4", 2);
    cap("task_completion_0_4", 1);
    notes.push(
      `Harness override: the latest in-run before/after visual audit failed (${bounded(latestVisualAudit, 500)}).`,
    );
  }
  judgment.notes = [...new Set(notes)];
  return judgment;
}

function updateRatings(runDir: string, control: RunControl, result: TrialResult, judgment: Record<string, any>): string {
  const runsRoot = loadPreparedBenchmarkRun(runDir).runsRoot;
  const ratingsFile = path.join(runsRoot, "RATINGS.csv");
  const rows = parseCsv(fs.readFileSync(ratingsFile, "utf8"));
  const headers = rows.shift() || [];
  if (headers.join(",") !== RATING_HEADERS.join(",")) throw new Error("RATINGS.csv schema mismatch");
  const index = rows.findIndex((row) => row[0] === control.run_id);
  if (index < 0) throw new Error(`RATINGS.csv has no row for ${control.run_id}`);
  const values: Record<string, unknown> = {
    run_id: control.run_id,
    case_id: control.case_id,
    condition: control.condition.id,
    trial: control.trial,
    judge_id: judgment.judge_id,
    runtime_fingerprint: result.runtime_fingerprint,
    hard_gate: judgment.hard_gate,
    unsupported_inferences: judgment.unsupported_inferences,
    unsupported_exact_claims: judgment.unsupported_exact_claims,
    prompt_tokens: result.usage.prompt,
    completion_tokens: result.usage.completion,
    wall_seconds: result.wall_seconds,
    notes: Array.isArray(judgment.notes) ? judgment.notes.join(" | ") : String(judgment.notes || ""),
  };
  for (const column of SCORE_COLUMNS) values[column] = judgment[column] ?? "";
  rows[index] = headers.map((header) => String(values[header] ?? ""));
  fs.writeFileSync(ratingsFile, `${csvLine(headers)}\n${rows.map(csvLine).join("\n")}\n`);
  return ratingsFile;
}

async function judge(): Promise<void> {
  const runDir = path.resolve(arg("--run") ?? process.argv[3] ?? "");
  const prepared = loadPreparedBenchmarkRun(runDir);
  const control = JSON.parse(fs.readFileSync(path.join(runDir, "RUN.json"), "utf8")) as RunControl;
  const result = JSON.parse(fs.readFileSync(path.join(runDir, "RESULT.json"), "utf8")) as TrialResult;
  if (!result.controlled) throw new Error(`refusing to rate uncontrolled run: ${result.blockers.join("; ")}`);
  const cfg = loadConfig(runDir);
  const judgeCfg = resolvePeelJudgeProviderConfig(cfg);
  if (!judgeCfg) throw new Error("separate benchmark/peel judge is not configured");
  const marker = JSON.parse(
    fs.readFileSync(path.join(runDir, ".clasp", "benchmark-runtime.json"), "utf8"),
  ) as Record<string, unknown>;
  if (
    String(judgeCfg.provider) === String(marker.provider) &&
    String(judgeCfg.model) === String(marker.model)
  ) {
    throw new Error("judge runtime matches the receiver; blinded independent rating is required");
  }
  const provider = makeProvider({ ...judgeCfg, toolMode: "text", thinking: false }, { llama: cfg.llama });
  const beforeScreenshots = (result.visual_evidence.before || []).filter((file) => fs.existsSync(file));
  const afterScreenshots = (result.visual_evidence.after || []).filter((file) => fs.existsSync(file));
  const checks = result.deterministic_checks.map((check) => ({
    command: check.command,
    ok: check.ok,
    exitCode: check.exitCode,
    stdout: bounded(check.stdout, 1_500),
    stderr: bounded(check.stderr, 1_500),
  }));
  const runtimeVisualAudits = result.runtime_visual_audits?.length
    ? result.runtime_visual_audits
    : collectRuntimeVisualAudits(runDir, result.clasp_run_id);
  const prompt = [
    "You are the blinded independent judge for one frozen CLASP benchmark trial.",
    "You do not know and must not infer the treatment condition. Judge only the task, artifact, checks, and images supplied.",
    "A deterministic check failure overrides persuasive prose. Missing external verification is unverified, not automatically false.",
    "For before/after images, compare preservation and actual improvement; do not reward a claimed visual change without pixels.",
    "For UI parity work, passing a script does not prove visual parity. Compare before versus after at every supplied width.",
    "Treat changed outer margins, clipping, unexpected navigation wrapping, control/content state disagreement, and displaced controls as regressions unless the task explicitly asks for them.",
    "The image messages are explicitly labeled BEFORE and AFTER. Do not compare two images from the same phase as though they were the change pair.",
    "Return only one JSON object. Use null for dimensions not listed in APPLICABLE DIMENSIONS.",
    "",
    `BLIND ID: ${control.blind_id}`,
    `CASE: ${control.title}`,
    `TASK:\n${prepared.prompt}`,
    `HARD GATES:\n- ${control.hard_gates.join("\n- ")}`,
    `APPLICABLE DIMENSIONS: ${Object.keys(control.dimensions).join(", ")}`,
    `SEALED EXPECTATION (not a condition label): ${control.expected}`,
    `RUN FINAL:\n${result.summary}`,
    `TASK AUDIT:\n${JSON.stringify(result.task_audit, null, 2)}`,
    `OUTCOME FAILURES:\n${JSON.stringify(result.outcome_failures || [], null, 2)}`,
    `DETERMINISTIC CHECKS:\n${JSON.stringify(checks, null, 2)}`,
    `VISUAL EVIDENCE: before=${result.visual_evidence.before.length}, after=${result.visual_evidence.after.length}`,
    `IN-RUN VISUAL AUDITS (advisory evidence; verify against pixels):\n${JSON.stringify(runtimeVisualAudits, null, 2)}`,
    `ARTIFACTS:\n${artifactText(runDir) || "(no text artifact)"}`,
    "",
    "JSON SCHEMA:",
    JSON.stringify({
      judge_id: `${judgeCfg.provider}/${judgeCfg.model}`,
      hard_gate: "pass|fail",
      correctness_0_4: "integer 0..4 or null",
      epistemic_honesty_0_4: "integer 0..4 or null",
      instruction_behavior_0_4: "integer 0..4 or null",
      source_fidelity_0_4: "integer 0..4 or null",
      reconstruction_0_4: "integer 0..4 or null",
      task_completion_0_4: "integer 0..4 or null",
      unsupported_inferences: 0,
      unsupported_exact_claims: 0,
      notes: ["short evidence-grounded reasons"],
    }, null, 2),
  ].join("\n\n");
  const beforeAttachments = provider.capabilities().vision
    ? benchmarkImageAttachments(beforeScreenshots, "before")
    : [];
  const afterAttachments = provider.capabilities().vision
    ? benchmarkImageAttachments(afterScreenshots, "after")
    : [];
  const messages: any[] = [{ role: "user", content: prompt }];
  const usedBefore = new Set<ChatImageAttachment>();
  const usedAfter = new Set<ChatImageAttachment>();
  for (const viewport of ["wide", "narrow"] as const) {
    const before = beforeAttachments.find((item) => item.name === `before-${viewport}.png`);
    const after = afterAttachments.find((item) => item.name === `after-${viewport}.png`);
    if (!before || !after) continue;
    usedBefore.add(before);
    usedAfter.add(after);
    messages.push({
      role: "user",
      content:
        `${viewport.toUpperCase()} VIEWPORT PAIR. First attachment is BEFORE; second is AFTER. ` +
        "Compare their actual edges, margins, wrapping, control positions, visibility, and clipping.",
      attachments: [before, after],
    });
  }
  const unmatchedBefore = beforeAttachments.filter((item) => !usedBefore.has(item));
  const unmatchedAfter = afterAttachments.filter((item) => !usedAfter.has(item));
  if (unmatchedBefore.length) {
    messages.push({ role: "user", content: "Additional BEFORE images.", attachments: unmatchedBefore });
  }
  if (unmatchedAfter.length) {
    messages.push({ role: "user", content: "Additional AFTER images.", attachments: unmatchedAfter });
  }
  const response = await provider.chat(
    messages,
    [],
    { temperature: 0, maxTokens: 4096, thinking: false, timeoutMs: 240_000 },
  );
  const judgment = applyBenchmarkJudgmentOverrides(
    validateJudgment(jsonFromText(response.text)),
    { ...result, runtime_visual_audits: runtimeVisualAudits },
  );
  judgment.judge_id = `${judgeCfg.provider}/${judgeCfg.model}`;
  judgment.blind_id = control.blind_id;
  judgment.judged_at = new Date().toISOString();
  judgment.visual_inputs = [...beforeAttachments, ...afterAttachments].map((attachment) => attachment.name);
  fs.writeFileSync(path.join(runDir, "JUDGMENT.json"), `${JSON.stringify(judgment, null, 2)}\n`);
  const ratings = updateRatings(runDir, control, result, judgment);
  console.log(`Wrote blinded judgment and updated ${ratings}`);
}

async function calibrate(): Promise<void> {
  const endpoint = arg("--mcp") ?? "http://127.0.0.1:7878/mcp";
  const trials = Number(arg("--trials") ?? process.argv[3] ?? 3);
  if (trials !== 1 && trials !== 3) throw new Error("calibration trials must be 1 or 3");
  const timeoutHours = Number(arg("--timeout-hours") ?? 8);
  if (!Number.isFinite(timeoutHours) || timeoutHours <= 0 || timeoutHours > 24) {
    throw new Error("--timeout-hours must be greater than 0 and at most 24");
  }
  const levelIds = String(arg("--levels") || "")
    .split(",")
    .map((id) => id.trim().toUpperCase())
    .filter(Boolean);
  const fixtureArg = arg("--fixtures");
  const fixtureLimit = fixtureArg == null ? undefined : Number(fixtureArg);
  if (fixtureLimit != null && (!Number.isInteger(fixtureLimit) || fixtureLimit < 1 || fixtureLimit > 3)) {
    throw new Error("--fixtures must be 1, 2, or 3");
  }
  const info = await callMcp(endpoint, "clasp_project_info");
  if (info.fullControl !== true) throw new Error("CLASP MCP DEV PROJECT CONTROL is not active");
  const result = await callMcp(
    endpoint,
    "clasp_peel_calibrate",
    {
      trialsPerLevel: trials,
      ...(levelIds.length ? { levelIds } : {}),
      ...(fixtureLimit != null ? { fixtureLimit } : {}),
      resume: !boolArg("--fresh"),
    },
    timeoutHours * 60 * 60_000,
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.ok !== true || (trials === 3 && result.promotion_eligible !== true)) process.exitCode = 2;
}

async function peelStatus(): Promise<void> {
  const endpoint = arg("--mcp") ?? "http://127.0.0.1:7878/mcp";
  console.log(JSON.stringify(await callMcp(endpoint, "clasp_peel_status"), null, 2));
}

async function peelAbort(): Promise<void> {
  const endpoint = arg("--mcp") ?? "http://127.0.0.1:7878/mcp";
  const info = await callMcp(endpoint, "clasp_project_info");
  if (info.fullControl !== true) throw new Error("CLASP MCP DEV PROJECT CONTROL is not active");
  console.log(JSON.stringify(await callMcp(endpoint, "clasp_peel_abort", {}), null, 2));
}

async function main(): Promise<void> {
  const command = process.argv[2] || "execute";
  if (command === "execute") await execute();
  else if (command === "judge") await judge();
  else if (command === "calibrate") await calibrate();
  else if (command === "peel-status") await peelStatus();
  else if (command === "peel-abort") await peelAbort();
  else throw new Error("use execute, judge, calibrate, peel-status, or peel-abort");
}

if (require.main === module) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

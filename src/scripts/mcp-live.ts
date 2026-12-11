// Supervised live CLASP MCP probe/task runner. `probe` is read-only. `run` and
// `cancel` require --allow-task; workspace writes additionally require the
// separate --allow-workspace-write flag. Every run writes a bounded receipt.

import * as path from "path";
import {
  ClaspLiveMcp,
  sanitizeLiveReceiptValue,
  writeLiveEvidenceBundle,
} from "../core/mcp/live-control";
import { loadTaskRunContract } from "../core/agent/task-controller";
import { estimateRunCost } from "../core/providers/cost";

/**
 * Default run budget for a supervised live run.
 *
 * Measured, in order, on the same three-file bug-fix task (workdir session
 * traces under "workdir for clasp actual testing"):
 *   20 000 (previous default) - paid for one iteration and nothing else; the
 *      allowed 10 000 floor could not start a run at all ("~0 spent + ~14.978
 *      next prompt / 15.000") because the first prompt alone was ~14 978 tokens
 *      (~12 016 of it the served tool lease).
 *   60 000 - the loop fixed the defect (project test passed on disk) but the
 *      guard stopped it at "~51.594 spent + ~17.326 next prompt / 60.000" before
 *      it could call finish, so the completed work scored as budget/unverified
 *      and the host project check never ran.
 *   120 000 - reached stopReason "finished" and ran the host project check.
 *
 * The cost is not one prompt: history grows, so each iteration asks for ~17 000
 * tokens by the third turn. A budget must therefore cover the finish path, not
 * just the first call. The 10 000 floor is deliberately kept - a caller may want
 * a budget small enough to prove the pre-flight refusal fires without spending.
 */
export const DEFAULT_MAX_RUN_TOKENS = 120_000;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  const inline = process.argv.find((value) => value.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
}

function boolArg(name: string): boolean {
  return process.argv.includes(name) || process.argv.some((value) => value === `${name}=true`);
}

function numberArg(name: string, fallback: number, min: number, max: number): number {
  const raw = arg(name);
  if (raw == null) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function print(value: unknown): void {
  console.log(JSON.stringify(sanitizeLiveReceiptValue(value), null, 2));
}

function common(): {
  endpoint: string;
  root: string;
  timeoutMs: number;
} {
  return {
    endpoint: arg("--mcp") ?? "http://127.0.0.1:7878/mcp",
    root: path.resolve(arg("--root") ?? process.cwd()),
    timeoutMs: numberArg("--transport-timeout-ms", 120_000, 1_000, 3_600_000),
  };
}

/**
 * THE TRANSPORT WAIT MUST OUTLAST THE RUN IT IS WAITING FOR.
 *
 * MEASURED (owner's session, 2026-09-23): `mcp-live run --timeout-ms 300000` polled the bridge with a
 * transport timeout of a flat **120 s**, so the client's own wait for the run result was shorter than
 * the run's declared budget. A wait that expires before the thing being waited on is not a timeout,
 * it is a wrong answer — the same class of defect as a build given 120 s: the number was chosen for
 * the transport, not for what is being waited on.
 *
 * So the transport wait is DERIVED from the run's own timeout, plus a bounded margin so the closing
 * receipt can arrive and be read. The margin is CAPPED rather than proportional: a flat +60 s would
 * make a short run wait 1.5× its budget, which is its own waste. The 120 s floor is kept for the
 * short commands (probe/status), and an explicit --transport-timeout-ms still wins.
 */
export const TRANSPORT_WAIT_MARGIN_MS = 30_000;

export function transportTimeoutForRun(runTimeoutMs: number): number {
  const run = Math.max(1_000, Number(runTimeoutMs) || 0);
  return Math.max(120_000, run + Math.min(TRANSPORT_WAIT_MARGIN_MS, Math.ceil(run * 0.1)));
}

async function probe(): Promise<void> {
  const opts = common();
  const client = new ClaspLiveMcp(opts.endpoint, opts.root, false, opts.timeoutMs);
  const preflight = await client.attest({ requireFullControl: boolArg("--require-full-control") });
  const runId = `probe-${stamp()}`;
  const bundle = writeLiveEvidenceBundle({
    projectRoot: opts.root,
    phase: arg("--phase") ?? "phase-0",
    runId,
    preflight,
    taskContract: {
      version: 1,
      objective: "Read-only exact-root CLASP MCP preflight",
      authority: "No task or project mutation authorized",
      criteria: [
        "bridge identity is clasp-mcp",
        "project-info and run-status roots exactly match the requested root",
        "required control-plane tools are present",
      ],
    },
    evidence: {
      version: 1,
      observations: [
        { kind: "observed_fact", claim: "exact-root attestation passed", provenance: "clasp_project_info + clasp_run_status" },
        { kind: "observed_fact", claim: "runtime summary received", provenance: "clasp_runtime_info" },
      ],
      unresolved: [],
    },
    audit: { version: 1, status: "verified", contradictions: [], unresolved: [] },
    runReceipt: { stopReason: "read-only-probe", providerCalls: 0 },
  });
  print({ ok: true, preflight, receiptDirectory: bundle.directory });
}

async function run(): Promise<void> {
  if (!boolArg("--allow-task")) {
    throw new Error("run requires --allow-task; probe is the read-only default command");
  }
  const task = String(arg("--task") || "").trim();
  if (!task) throw new Error("run requires --task");
  const opts = common();
  const allowWorkspaceWrite = boolArg("--allow-workspace-write");
  // The run's own wait decides how long the client waits; an explicit --transport-timeout-ms wins.
  const runTimeoutMs = numberArg("--timeout-ms", 120_000, 1_000, 86_400_000);
  const transportTimeoutMs = arg("--transport-timeout-ms") == null
    ? transportTimeoutForRun(runTimeoutMs)
    : opts.timeoutMs;
  const client = new ClaspLiveMcp(opts.endpoint, opts.root, true, transportTimeoutMs);
  const cancelRaw = arg("--cancel-after-ms");
  const cancelAfterMs = cancelRaw == null
    ? undefined
    : numberArg("--cancel-after-ms", 0, 0, 3_600_000);
  const result = await client.runTask({
    task,
    readOnly: !allowWorkspaceWrite,
    maxIterations: Math.floor(numberArg("--max-iterations", 8, 5, 500)),
    maxRunTokens: Math.floor(numberArg("--max-run-tokens", DEFAULT_MAX_RUN_TOKENS, 10_000, 5_000_000)),
    effort: (arg("--effort") as "auto" | "compact" | "standard" | "detailed" | undefined) ?? "compact",
    researchStance: (arg("--research") as "auto" | "eager" | "deep" | "off" | undefined) ?? "off",
    timeoutMs: runTimeoutMs,
    pollMs: numberArg("--poll-ms", 750, 100, 5_000),
    cancelAfterMs,
    sessionTail: Math.floor(numberArg("--session-tail", 80, 1, 200)),
  });
  const terminal = Array.isArray(result.session.events)
    ? [...result.session.events].reverse().find((event: any) => event?.type === "result")?.data
    : null;
  const persistedContract = loadTaskRunContract(opts.root, result.runId);
  const protocolOk = result.finalStatus.running !== true && !result.timedOut;
  const outcomeOk = terminal?.stopReason === "finished" && terminal?.taskAudit?.status === "verified";
  // What the run cost. CLASP recorded tokens and could not state a price; an
  // unknown model is reported as unpriced rather than guessed.
  const providerInfo = (result.preflight as any)?.runtime?.provider ?? (result.finalStatus as any)?.provider ?? {};
  const runCost = estimateRunCost({
    provider: String(providerInfo.provider || ""),
    model: String(providerInfo.model || ""),
    usage: (terminal?.usage as any) ?? {},
    at: new Date(),
  });
  runCost.notes.push("the peak/off-peak window was classified at run completion time");
  const bundle = writeLiveEvidenceBundle({
    projectRoot: opts.root,
    phase: arg("--phase") ?? "phase-0",
    runId: result.runId,
    preflight: result.preflight,
    taskContract: persistedContract ?? {
      version: 1,
      objective: task,
      authority: allowWorkspaceWrite
        ? "Explicit supervised project-scoped workspace mutation"
        : "Read-only plan/inspection mode; no workspace mutation",
      budgets: {
        maxIterations: Math.floor(numberArg("--max-iterations", 8, 5, 500)),
        maxRunTokens: Math.floor(numberArg("--max-run-tokens", DEFAULT_MAX_RUN_TOKENS, 10_000, 5_000_000)),
      },
      stopRules: ["terminal CLASP result", "bounded timeout", "supervisor cancellation"],
    },
    session: result.session,
    finalStatus: result.finalStatus,
    evidence: {
      version: 1,
      criteria: persistedContract?.criteria ?? terminal?.taskAudit?.contract?.criteria ?? [],
      observations: [
        { kind: "observed_fact", claim: `CLASP returned run id ${result.runId}`, provenance: "clasp_run_task" },
        { kind: "observed_fact", claim: `bounded session contained ${Array.isArray(result.session.events) ? result.session.events.length : 0} events`, provenance: "clasp_session_read" },
      ],
      unresolved: terminal ? [] : ["no terminal result event was present in the bounded session tail"],
    },
    audit: terminal?.taskAudit
      ? { version: 1, ...terminal.taskAudit }
      : {
          version: 1,
          status: result.cancelRequested ? "cancelled-protocol-probe" : "not-run",
          contradictions: [],
          unresolved: ["no fresh completion audit was recorded"],
        },
    runReceipt: {
      stopReason: terminal?.stopReason ?? (result.cancelRequested ? "cancelled" : result.timedOut ? "timeout" : "unknown"),
      summary: terminal?.summary ?? "",
      usage: terminal?.usage ?? null,
      iterations: terminal?.iterations ?? null,
      timedOut: result.timedOut,
      cancelRequested: result.cancelRequested,
      readOnly: !allowWorkspaceWrite,
      protocolOk,
      outcomeOk,
    },
  });
  print({
    ok: result.cancelRequested ? protocolOk : protocolOk && outcomeOk,
    protocolOk,
    outcomeOk: result.cancelRequested ? null : outcomeOk,
    runId: result.runId,
    timedOut: result.timedOut,
    cancelRequested: result.cancelRequested,
    running: result.finalStatus.running === true,
    terminal: terminal ? {
      stopReason: terminal.stopReason,
      summary: terminal.summary,
      taskAudit: terminal.taskAudit?.status ?? null,
    } : null,
    cost: runCost,
    receiptDirectory: bundle.directory,
  });
  if (!protocolOk || (!result.cancelRequested && !outcomeOk)) process.exitCode = 2;
}

async function cancel(): Promise<void> {
  if (!boolArg("--allow-task")) throw new Error("cancel requires --allow-task");
  const opts = common();
  const client = new ClaspLiveMcp(opts.endpoint, opts.root, true, opts.timeoutMs);
  const before = await client.attest({ requireFullControl: true });
  const result = await client.call("clasp_run_cancel");
  const after = await client.attest({ requireFullControl: true });
  print({ ok: result.ok === true, before: before.runStatus, result, after: after.runStatus });
}

async function main(): Promise<void> {
  const command = String(process.argv[2] || "probe").toLowerCase();
  if (command === "probe") await probe();
  else if (command === "run") await run();
  else if (command === "cancel") await cancel();
  else throw new Error("use probe, run, or cancel");
}

if (require.main === module) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

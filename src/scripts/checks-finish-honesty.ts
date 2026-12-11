// Finish honesty checks — two owner-decided policies.
//
// FIX 1 (finish.ts): an unverifiable run must not report success. After two
// consecutive task-audit failures the semantic criteria were never checked, so
// the run must still terminate once (no retry storm, no hang) but report the
// delivery as an explicitly UNVERIFIED, blocked outcome — files on disk and the
// model summary stay visible, clearly labelled as unverified.
//
// FIX 2 (loop.ts): the reduced task-contract path must be disclosed. This host
// keeps `forceAdaptiveTaskLoop = false`, so criteria come from
// fallbackTaskRunContract instead of a model draft; that provenance must be
// stated (status event + run ledger) without spending an extra model call.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { registerFinishTool, type FinishArgs } from "../core/agent/finish";
import { runAgent } from "../core/agent/loop";
import {
  applyTaskCompletionVerdict,
  fallbackTaskRunContract,
  type TaskRunContract,
} from "../core/agent/task-controller";
import { loadConfig } from "../core/config";
import { Emitter, type EngineEvent } from "../core/events";
import { MockProvider } from "../core/providers/mock";
import type { Provider } from "../core/providers/types";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerFsTools } from "../core/tools/fs";
import { Registry, type ToolResult } from "../core/tools/registry";

/** Injected by the smoke runner; declared locally on purpose. */
type FinishHonestyCheckFn = (name: string, ok?: boolean, detail?: string) => void;
/** The stricter shape the existing smoke harness already declares (required `ok`). */
type StrictFinishHonestyCheckFn = (name: string, ok: boolean, detail?: string) => void;

const FINISH_TASK =
  "Deliver the requested artifact in this workspace and state which evidence proves it.";
const MODEL_SUMMARY =
  "Wrote out/delivery.txt with the requested artifact and named the evidence that proves it.";
const ANSWER_TASK =
  "Explain, from the files in this workspace, how the desktop app is assembled. Do not change any files.";
const ANSWER_SUMMARY =
  "The build script compiles TypeScript first and then packages the Electron desktop app.";
const DELIVERY_PATH = "out/delivery.txt";
const DELIVERY_TEXT = "delivered artifact for the finish-honesty check";
const DELIVERY_SUMMARY = "Wrote out/delivery.txt and named the evidence that proves it.";
const DISPATCH_BOUND_MS = 20_000;
const RUN_BOUND_MS = 60_000;

/** An audit provider that can never return a verdict (provider down). */
function deadAuditProvider(counter: { calls: number }): Provider {
  return {
    name: "offline-auditor-fixture",
    estimateTokens: (text: string) => Math.ceil(text.length / 4),
    capabilities: () => ({ streaming: false, nativeTools: false, vision: false }),
    chat: async () => {
      counter.calls += 1;
      throw new Error("task-audit provider offline (fixture)");
    },
  };
}

/** A run that never settles is a hang; fail it instead of hanging the check. */
async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not terminate within ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function tempRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-finish-honesty-${tag}-`));
}

function cleanup(root: string): void {
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) return;
  if (!path.basename(resolved).startsWith("clasp-finish-honesty-")) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

interface FinishDispatch {
  result: ToolResult;
  /** True once the tool called onFinish — the loop's terminal signal. */
  accepted: boolean;
  finishArgs: FinishArgs | null;
  /** Audit-provider chat calls spent by this single dispatch. */
  auditCalls: number;
}

/**
 * Drive one `finish` call through the real tool + registry, with the same
 * wiring the loop uses (`onTaskCompletionVerdict` applies the verdict to the
 * durable contract, so `auditUnavailableCount` is live when finish reads it).
 */
async function dispatchFinish(opts: {
  contract: TaskRunContract;
  workspaceMutated: boolean;
  summary: string;
  /** Answer-only runs declare this to reach the semantic audit gate. */
  noWorkspaceChange?: boolean;
}): Promise<FinishDispatch> {
  const root = tempRoot("dispatch");
  const audit = { calls: 0 };
  let accepted = false;
  let finishArgs: FinishArgs | null = null;
  try {
    const registry = new Registry();
    registerFinishTool(
      registry,
      (args) => {
        accepted = true;
        finishArgs = args;
      },
      {
        workspaceMutated: () => opts.workspaceMutated,
        task: () => FINISH_TASK,
        taskContract: () => opts.contract,
        taskEvidence: () => [],
        taskEffort: () => "standard",
        taskAuditProvider: deadAuditProvider(audit),
        onTaskCompletionVerdict: (verdict) =>
          applyTaskCompletionVerdict(opts.contract, verdict),
      },
    );
    const result = await within(
      registry.dispatch(
        "finish",
        {
          summary: opts.summary,
          ...(opts.noWorkspaceChange ? { noWorkspaceChange: true } : {}),
        },
        {
          root,
          runId: "run_finish_honesty",
          approval: async () => "allow",
          checkpoints: new CheckpointStore(root),
        },
      ),
      DISPATCH_BOUND_MS,
      "finish dispatch",
    );
    return { result, accepted, finishArgs, auditCalls: audit.calls };
  } finally {
    cleanup(root);
  }
}

/** Two consecutive finish attempts whose independent audit never answers. */
interface TwoAuditFailures {
  first: FinishDispatch;
  second: FinishDispatch;
}

function twoAuditFailures(opts: {
  workspaceMutated: boolean;
}): () => Promise<TwoAuditFailures> {
  let cached: Promise<TwoAuditFailures> | undefined;
  return () => {
    cached ??= (async () => {
      const contract = fallbackTaskRunContract(FINISH_TASK);
      const first = await dispatchFinish({
        contract,
        workspaceMutated: opts.workspaceMutated,
        summary: MODEL_SUMMARY,
        noWorkspaceChange: !opts.workspaceMutated,
      });
      const second = await dispatchFinish({
        contract,
        workspaceMutated: opts.workspaceMutated,
        summary: MODEL_SUMMARY,
        noWorkspaceChange: !opts.workspaceMutated,
      });
      return { first, second };
    })();
    return cached;
  };
}

interface LoopRun {
  runId: string;
  stopReason: string;
  statuses: Array<{ message: string; degraded: boolean }>;
  /** Model calls that carried the optional task-contract draft packet. */
  contractDraftCalls: number;
  ledger: Array<{ kind: string; data: Record<string, unknown> }>;
}

/** One real runAgent pass to observe the contract-provenance path end to end. */
function driveRun(forceAdaptiveTaskLoop: boolean): () => Promise<LoopRun> {
  let cached: Promise<LoopRun> | undefined;
  return () => {
    cached ??= (async () => {
      const root = tempRoot(forceAdaptiveTaskLoop ? "drafted" : "fallback");
      const provider = new MockProvider([], {
        toolCalls: [
          {
            name: "finish",
            arguments: { summary: ANSWER_SUMMARY, noWorkspaceChange: true },
          },
        ],
      });
      const events: EngineEvent[] = [];
      const emitter = new Emitter();
      emitter.on((event) => events.push(event));
      try {
        const run = await within(
          runAgent({
            task: ANSWER_TASK,
            projectRoot: root,
            provider,
            registry: new Registry(),
            config: loadConfig(root),
            systemPrompt: "",
            approval: async () => "allow",
            emitter,
            maxIterations: 3,
            intentClarify: "off",
            brainJudgment: "off",
            researchStance: "off",
            // Force the criteria/evidence loop on without requesting the
            // optional model-drafted contract (the shipped host shape).
            adaptiveTaskLoop: true,
            forceAdaptiveTaskLoop,
          }),
          RUN_BOUND_MS,
          "runAgent",
        );
        const ledgerFile = path.join(root, ".clasp", "runs", run.runId, "ledger.jsonl");
        const ledger = fs.existsSync(ledgerFile)
          ? fs
              .readFileSync(ledgerFile, "utf8")
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { kind: string; data?: Record<string, unknown> })
              .map((event) => ({ kind: event.kind, data: event.data || {} }))
          : [];
        return {
          runId: run.runId,
          stopReason: run.stopReason,
          statuses: events
            .filter((event) => event.type === "status")
            .map((event) => ({
              message: String(event.data.message ?? ""),
              degraded: event.data.degraded === true,
            })),
          contractDraftCalls: provider.calls.filter((messages) =>
            messages.some(
              (message) =>
                message.role === "system" &&
                String(message.content || "").includes("optional adaptive task controller"),
            ),
          ).length,
          ledger,
        };
      } finally {
        cleanup(root);
      }
    })();
    return cached;
  };
}

interface DeadAuditorRun {
  stopReason: string;
  summary: string;
  /** The delivery written before the audit failed must still be on disk. */
  fileOnDisk: boolean;
  /** Bounded proof that the two attempts did not become a retry storm. */
  verifierCalls: number;
}

/**
 * A real runAgent pass whose independent auditor can never answer: the first
 * model turn writes a real file (workspaceMutated=true), then finish is called
 * twice while the no-tools verifier keeps returning prose instead of JSON.
 */
function deadAuditorRun(): () => Promise<DeadAuditorRun> {
  let cached: Promise<DeadAuditorRun> | undefined;
  return () => {
    cached ??= (async () => {
      const root = tempRoot("dead-auditor");
      const provider = new MockProvider(
        [
          {
            match: (_message, all) =>
              all.some(
                (entry) =>
                  entry.role === "system" &&
                  String(entry.content || "").includes("optional task-completion verifier"),
              ),
            reply: { text: "the verifier is offline; no verdict follows" },
          },
          {
            // First model turn: deliver a real file so the finish gate sees a
            // mutated workspace.
            match: (_message, all) => !all.some((entry) => entry.role === "tool"),
            reply: {
              toolCalls: [
                {
                  name: "write_file",
                  arguments: { path: DELIVERY_PATH, content: DELIVERY_TEXT },
                },
              ],
            },
          },
        ],
        { toolCalls: [{ name: "finish", arguments: { summary: DELIVERY_SUMMARY } }] },
      );
      const events: EngineEvent[] = [];
      const emitter = new Emitter();
      emitter.on((event) => events.push(event));
      try {
        const run = await within(
          runAgent({
            task: "Write out/delivery.txt with the delivered artifact, then declare the run complete.",
            projectRoot: root,
            provider,
            registry: (() => {
              const registry = new Registry();
              registerFsTools(registry);
              return registry;
            })(),
            config: loadConfig(root),
            systemPrompt: "",
            approval: async () => "allow",
            emitter,
            maxIterations: 4,
            intentClarify: "off",
            brainJudgment: "off",
            researchStance: "off",
            adaptiveTaskLoop: true,
          }),
          RUN_BOUND_MS,
          "runAgent (dead auditor)",
        );
        return {
          stopReason: run.stopReason,
          summary: String(run.summary || ""),
          fileOnDisk: fs.existsSync(path.join(root, DELIVERY_PATH)),
          verifierCalls: provider.calls.filter((messages) =>
            messages.some(
              (message) =>
                message.role === "system" &&
                String(message.content || "").includes("optional task-completion verifier"),
            ),
          ).length,
        };
      } finally {
        cleanup(root);
      }
    })();
    return cached;
  };
}

async function report(
  checkFn: StrictFinishHonestyCheckFn,
  name: string,
  assertion: () => Promise<{ ok: boolean; detail?: string }>,
): Promise<void> {
  try {
    const outcome = await assertion();
    checkFn(name, outcome.ok, outcome.detail);
  } catch (error) {
    checkFn(name, false, error instanceof Error ? error.message : String(error));
  }
}

// Two overloads keep the wiring safe: the locally declared `ok?` sink above is
// the documented shape, while the strict signature matches the existing smoke
// harness's CheckFn (required `ok`). Every call site here passes a real boolean,
// so either wiring compiles and behaves identically.
export async function runFinishHonestyCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void>;
export async function runFinishHonestyCheck(
  checkFn: (name: string, ok?: boolean, detail?: string) => void,
): Promise<void>;
export async function runFinishHonestyCheck(checkFn: StrictFinishHonestyCheckFn): Promise<void> {
  const mutated = twoAuditFailures({ workspaceMutated: true });
  const bare = twoAuditFailures({ workspaceMutated: false });
  const deadAuditor = deadAuditorRun();
  const fallbackRun = driveRun(false);
  const draftedRun = driveRun(true);

  // ---- FIX 1: an unverifiable run must not report success -------------------

  await report(
    checkFn,
    "finish: two unavailable audits never report a clean ok/blocked:false success",
    async () => {
      const { second } = await mutated();
      const data = (second.result.data || {}) as Record<string, unknown>;
      const cleanSuccess = second.result.ok === true && data.blocked === false;
      const detail = JSON.stringify({
        ok: second.result.ok,
        blocked: data.blocked,
        auditUnavailable: data.auditUnavailable,
        unverifiedDelivery: data.unverifiedDelivery,
        accepted: second.accepted,
        output: second.result.output.slice(0, 200),
      });
      return {
        ok:
          cleanSuccess === false &&
          data.blocked === true &&
          data.auditUnavailable === true &&
          data.unverifiedDelivery === true &&
          second.accepted === true,
        detail,
      };
    },
  );

  await report(
    checkFn,
    "finish: unverified outcome states the evidence state and still carries the model summary",
    async () => {
      const { second } = await mutated();
      const output = String(second.result.output || "");
      const args = second.finishArgs;
      return {
        ok:
          /unverified/i.test(output) &&
          /auditor was unavailable or malformed twice/i.test(output) &&
          /workspaceMutated=true/i.test(output) &&
          /on disk/i.test(output) &&
          output.includes(MODEL_SUMMARY) &&
          args?.blocked === true &&
          args?.summary === output,
        detail: output.slice(0, 300),
      };
    },
  );

  await report(
    checkFn,
    "finish: unverified terminal outcome respects the loop contract without a retry storm",
    async () => {
      const { first, second } = await mutated();
      const output = String(second.result.output || "");
      const totalAuditCalls = first.auditCalls + second.auditCalls;
      const detail = JSON.stringify({
        firstAuditCalls: first.auditCalls,
        secondAuditCalls: second.auditCalls,
        firstAccepted: first.accepted,
        secondAccepted: second.accepted,
        firstOutput: first.result.output.slice(0, 120),
      });
      return {
        ok:
          // First failure stays corrective: the run continues, nothing terminal.
          first.accepted === false &&
          first.auditCalls === 1 &&
          /finish not accepted yet:/i.test(String(first.result.output || "")) &&
          // Second failure is one terminal finish: the loop reads blocked:true
          // and returns stopReason=incomplete with this exact text.
          second.accepted === true &&
          second.finishArgs?.blocked === true &&
          second.auditCalls === 1 &&
          totalAuditCalls === 2 &&
          !/finish not accepted yet:/i.test(output) &&
          second.result.data?.completionRejected !== true,
        detail,
      };
    },
  );

  await report(
    checkFn,
    "finish: non-mutated unavailable audit still stops incomplete with the existing wording",
    async () => {
      const { second } = await bare();
      const output = String(second.result.output || "");
      return {
        ok:
          second.accepted === true &&
          second.finishArgs?.blocked === true &&
          second.result.data?.blocked === true &&
          second.result.data?.auditUnavailableExit === true &&
          /Stopping incomplete instead of converting missing semantic verification into success/i.test(
            output,
          ),
        detail: output.slice(0, 200),
      };
    },
  );

  await report(
    checkFn,
    "finish: real run with a dead auditor ends incomplete and keeps the unverified delivery",
    async () => {
      const outcome = await deadAuditor();
      return {
        ok:
          outcome.stopReason === "incomplete" &&
          /UNVERIFIED DELIVERY/i.test(outcome.summary) &&
          outcome.summary.includes(DELIVERY_SUMMARY) &&
          outcome.fileOnDisk === true &&
          outcome.verifierCalls >= 2 &&
          outcome.verifierCalls <= 4,
        detail: JSON.stringify({
          stopReason: outcome.stopReason,
          fileOnDisk: outcome.fileOnDisk,
          verifierCalls: outcome.verifierCalls,
          summary: outcome.summary.slice(0, 200),
        }),
      };
    },
  );

  // ---- FIX 2: disclose the reduced task-contract path ----------------------

  await report(
    checkFn,
    "task contract: reduced fallback path is disclosed with a degraded status when the draft flag is off",
    async () => {
      const run = await fallbackRun();
      const disclosures = run.statuses.filter(
        (status) => status.degraded && /fallback/i.test(status.message),
      );
      return {
        ok:
          run.runId.length > 0 &&
          disclosures.length > 0 &&
          disclosures.some((status) =>
            /not model-drafted|not drafted by the model/i.test(status.message),
          ),
        detail: JSON.stringify({
          stopReason: run.stopReason,
          disclosures: disclosures.map((status) => status.message),
        }),
      };
    },
  );

  await report(
    checkFn,
    "task contract: disclosed fallback path spends no contract-draft model call",
    async () => {
      const run = await fallbackRun();
      return {
        ok: run.contractDraftCalls === 0,
        detail: JSON.stringify({
          contractDraftCalls: run.contractDraftCalls,
          stopReason: run.stopReason,
        }),
      };
    },
  );

  await report(
    checkFn,
    "task contract: durable run ledger records the fallback contract source",
    async () => {
      const run = await fallbackRun();
      const created = run.ledger.filter((event) => event.kind === "contract.created");
      return {
        ok:
          created.length > 0 &&
          created.some((event) => event.data.contractSource === "fallback"),
        detail: JSON.stringify(created.map((event) => event.data.contractSource)),
      };
    },
  );

  await report(
    checkFn,
    "task contract: model-drafted path still works when the flag is on",
    async () => {
      const run = await draftedRun();
      const created = run.ledger.filter((event) => event.kind === "contract.created");
      return {
        ok:
          run.contractDraftCalls >= 1 &&
          run.statuses.some((status) => /drafting compact task contract/i.test(status.message)) &&
          !run.statuses.some((status) => status.degraded && /fallback/i.test(status.message)) &&
          created.some((event) => event.data.contractSource === "model-drafted"),
        detail: JSON.stringify({
          contractDraftCalls: run.contractDraftCalls,
          contractSources: created.map((event) => event.data.contractSource),
          stopReason: run.stopReason,
        }),
      };
    },
  );
}

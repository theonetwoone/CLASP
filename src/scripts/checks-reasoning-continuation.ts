// Exercise reasoning-only responses and output-limit recovery, including bounded continuation and
// safe failure.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { runAgent } from "../core/agent/loop";
import { loadConfig } from "../core/config";
import { Emitter } from "../core/events";
import { agentCompletionMaxTokens } from "../core/providers/reasoning";
import { MockProvider } from "../core/providers/mock";
import { registerFsTools } from "../core/tools/fs";
import { Registry } from "../core/tools/registry";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const RUN_BOUND_MS = 60_000;

async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not terminate within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface LedgerRow {
  kind: string;
  data: Record<string, unknown>;
}

function readLedger(root: string, runId: string): LedgerRow[] {
  const file = path.join(root, ".clasp", "runs", runId, "ledger.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as LedgerRow;
      } catch {
        return { kind: "", data: {} };
      }
    });
}

const CONTINUATION_MARKER = "REASONING-ONLY / OUTPUT-CEILING CONTINUATION";

async function runFixture(mode: "recover" | "exhausted"): Promise<{
  stopReason: string;
  summary: string;
  rows: LedgerRow[];
  agentAllowances: number[];
  sawContinuationInstruction: boolean;
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `clasp-reasoning-${mode}-`));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  fs.writeFileSync(path.join(root, "unit-0.ts"), 'export const payload = "observed unit text";\n', "utf8");
  let agentTurns = 0;
  const provider = new MockProvider([
    // Once the ceiling recovery is in flight, answer with a real action: read the unit file.
    ...(mode === "recover"
      ? [{
          toolBound: "any" as const,
          match: (_message: unknown, all: Array<{ role?: string; content?: unknown }>) => {
            const continuationShown = all.some((entry) => String(entry.content || "").includes(CONTINUATION_MARKER));
            if (!continuationShown) return false;
            const last = all[all.length - 1];
            return last?.role === "user" && String(last.content || "").includes(CONTINUATION_MARKER);
          },
          reply: { toolCalls: [{ name: "read_file", arguments: { path: "unit-0.ts" } }] },
        }]
      : []),
    ...(mode === "recover"
      ? [{
          toolBound: "any" as const,
          match: (_message: unknown, all: Array<{ role?: string; name?: string }>) => {
            const last = all[all.length - 1];
            return last?.role === "tool" && last?.name === "read_file";
          },
          reply: {
            toolCalls: [{
              name: "finish",
              arguments: {
                summary: "unit-0.ts exports payload, an observed unit text string.",
                verified: "Read unit-0.ts and observed the exported payload literal.",
                noWorkspaceChange: true,
              },
            }],
          },
        }]
      : []),
    {
      toolBound: "any" as const,
      match: () => {
        agentTurns += 1;
        return true;
      },
      reply: {
        reasoningText:
          "I am planning the deliverable: first map the workspace, then inspect the target file, then write the result. ".repeat(40),
        usage: { completion: 16_384 },
        raw: { choices: [{ finish_reason: "length" }] },
      },
    },
  ]);

  const emitter = new Emitter();
  try {
    const registry = new Registry();
    registerFsTools(registry);
    const run = await within(
      runAgent({
        task: "Read unit-0.ts and report what it exports.",
        projectRoot: root,
        provider,
        registry,
        config: loadConfig(root),
        systemPrompt: "",
        approval: async () => "allow",
        emitter,
        maxIterations: 12,
        intentClarify: "off",
        brainJudgment: "off",
        researchStance: "off",
      }),
      RUN_BOUND_MS,
      `runAgent (reasoning-${mode})`,
    );
    const rows = readLedger(root, run.runId);
    const agentAllowances = provider.allowances.filter((_value, index) =>
      provider.offeredTools[index]?.length > 0);
    return {
      stopReason: String(run.stopReason || ""),
      summary: String(run.summary || ""),
      rows,
      agentAllowances,
      sawContinuationInstruction: provider.calls.some((messages) =>
        messages.some((message) => String(message.content || "").includes(CONTINUATION_MARKER))),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
  }
}

export async function runReasoningContinuationCheck(checkFn: CheckFn): Promise<void> {
  const check = (name: string, ok: boolean, detail = ""): void => checkFn(name, ok === true, detail);

  check(
    "high thinking asks for more than the old 16,384-token ceiling",
    agentCompletionMaxTokens({ thinking: true, effort: "high", provider: "deepseek" }) === 32_768 &&
      agentCompletionMaxTokens({ thinking: true, effort: "medium", provider: "deepseek" }) === 16_384,
    `high=${agentCompletionMaxTokens({ thinking: true, effort: "high", provider: "deepseek" })}, medium=${agentCompletionMaxTokens({ thinking: true, effort: "medium", provider: "deepseek" })}`,
  );

  const recovered = await runFixture("recover");
  const continuationRows = recovered.rows.filter((row) => row.kind === "context.reasoning-continuation");
  check(
    "a reasoning-only / ceiling-truncated turn is continued, not checkpointed as no progress",
    continuationRows.length >= 1 &&
      continuationRows[0].data.attempt === 1 &&
      continuationRows[0].data.hitOutputCeiling === true &&
      recovered.sawContinuationInstruction &&
      !/no actionable progress/i.test(recovered.summary),
    `continuations=${continuationRows.length}, instruction=${recovered.sawContinuationInstruction}, stop=${recovered.stopReason}, summary=${recovered.summary.slice(0, 160)}`,
  );

  const firstAgentAllowance = recovered.agentAllowances[0] || 0;
  const secondAgentAllowance = recovered.agentAllowances[1] || 0;
  check(
    "the continuation request gets a larger output allowance (65,536 asked; provider cap applies)",
    firstAgentAllowance > 0 &&
      secondAgentAllowance > firstAgentAllowance &&
      Number(continuationRows[0]?.data?.nextAllowance || 0) >= 65_536,
    `agent allowances=${JSON.stringify(recovered.agentAllowances.slice(0, 4))}, nextAllowance=${continuationRows[0]?.data?.nextAllowance}`,
  );

  check(
    "after the action the run completes and the recovery resets (no terminal false stop)",
    recovered.stopReason === "finished" &&
      !/reasoning-only output for/i.test(recovered.summary) &&
      !/no actionable progress/i.test(recovered.summary),
    `stop=${recovered.stopReason}, summary=${recovered.summary.slice(0, 180)}`,
  );

  const exhausted = await runFixture("exhausted");
  const exhaustedRows = exhausted.rows.filter((row) => row.kind === "context.reasoning-continuation");
  check(
    "six consecutive reasoning-only turns without any action reach an honest terminal",
    exhausted.stopReason === "incomplete" &&
      /reasoning-only output for 6 consecutive turns without an action/i.test(exhausted.summary) &&
      exhaustedRows.length === 5 &&
      !/no actionable progress/i.test(exhausted.summary),
    `stop=${exhausted.stopReason}, continuations=${exhaustedRows.length}, summary=${exhausted.summary.slice(0, 220)}`,
  );
}

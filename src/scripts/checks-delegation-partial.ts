// DELEGATION-PARTIAL — the two coordinated fixes for the live `run_muranob0_q2rz6x` failure,
// driven by REAL `runAgent` runs against a scripted MockProvider.
//
// MEASURED FAILURE THIS GROUP EXISTS FOR (live user session `Ny mappe (16)\Ny mappe\nordfix-1`,
// run `run_muranob0_q2rz6x`, batch 1, 2026-10-02T18:28:48Z):
//
//   · `…_b1_pkg2` FINISHED and was verified — 113,481 tokens of real work.
//   · `…_b1_pkg1` asked to finish, its own completion audit answered "not yet" (C1 unmet: "no
//     loader/source reads show @react-three/fiber, three, gsap, lenis … actually used"), and the
//     run ended `incomplete` holding **148,658 of its 240,000-token allowance UNSPENT** (91,342
//     spent). The branch is `loop.ts` `terminal()`: `if (!completion.accepted || gateBlock)`
//     rewrites a `finished` stop into `incomplete` and builds "Required user criteria remain: …".
//   · `delegate_tasks` therefore returned `ok:false` with the single sentence "one or more
//     delegated packages did not finish verified", and the parent — able to see neither which
//     package was usable nor why the other stopped — re-bought the WHOLE batch 34 seconds later
//     (`host_delegate_2`, 309,290 further child tokens).
//
// THE TWO FIXES, AND WHY EACH IS SHAPED THE WAY IT IS
//
//   A. A partially-accepted batch stays USABLE. The batch settlement names the accepted receipts
//      and the units they cover, names every unfinished package with its own stop reason, and says
//      that a partial batch is not a complete one. `ok` stays false (a partial batch did not do
//      what was asked; `ok:true` would make the host route report it "verified"), and the model
//      decides what to do with the half that worked. The loop's coverage accounting reads
//      acceptance PER PACKAGE, so an accepted sibling's units are covered and the next fan-out
//      does not re-buy them.
//   B. A finish that leaves a REQUIRED criterion unmet does not end a run that can still afford to
//      work. `assessUnmetCriterionContinuation` refuses that finish ONCE MORE, naming the criterion
//      and the allowance that remains, inside per-run ceilings — a bounded continuation of the
//      host-verification gate's refusal family, never a new terminal reason.
//
// Switches: `CLASP_REVERT_PARTIAL_BATCH_ACCEPTANCE` and
// `CLASP_REVERT_UNMET_CRITERION_CONTINUATION`, both read INSIDE the production functions.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { runAgent, tokenBudgetRefusal } from "../core/agent/loop";
import { delegatedResultAccepted } from "../core/tools/delegate";
import {
  assessUnmetCriterionContinuation,
  continuationCanAffordAnotherTurn,
  DELEGATE_CHILD_CONCLUSION_RESERVE,
  MIN_TURN_PROMPT_TOKENS,
  newUnmetCriterionContinuationState,
  REVERT_UNMET_CRITERION_CONTINUATION_ENV,
  UNMET_CRITERION_CONTINUATION_ALLOWANCE_FACTOR,
  UNMET_CRITERION_CONTINUATION_DENY_CEILING,
  UNMET_CRITERION_CONTINUATION_TOTAL_DENY_CEILING,
} from "../core/agent/continuation";
import { loadConfig } from "../core/config";
import { Emitter, type EngineEvent } from "../core/events";
import { resolveSufficiencyForDelegatedBatch } from "../core/agent/sufficiency";
import {
  buildResearchDelegationPacket,
  isResearchDelegationPacket,
  REVERT_RESEARCH_DELEGATION_PACKET_ENV,
} from "../core/agent/delegation-packets";
import { MockProvider } from "../core/providers/mock";
import { CheckpointStore } from "../core/tools/checkpoints";
import {
  batchSettlement,
  renderBatchSettlement,
  registerDelegateTools,
  REVERT_PARTIAL_BATCH_ACCEPTANCE_ENV,
  type DelegatedBatchSettlement,
} from "../core/tools/delegate";
import { registerFsTools } from "../core/tools/fs";
import { Registry, type DelegatedTaskResult } from "../core/tools/registry";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const RUN_BOUND_MS = 90_000;

/** A run that never settles is a hang; fail it instead of hanging the check. */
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

function tempRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-delegation-partial-${tag}-`));
}

function cleanup(root: string): void {
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) return;
  if (!path.basename(resolved).startsWith("clasp-delegation-partial-")) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

/** The same switch hygiene the neighbouring groups use: restore what was there, including "unset". */
function withSwitch<T>(name: string, value: string, fn: () => T): T {
  const prior = process.env[name];
  process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  }
}

async function withSwitchAsync<T>(name: string, value: string, fn: () => Promise<T>): Promise<T> {
  const prior = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  }
}

// ---------------------------------------------------------------------------
// The live batch 1, verbatim: one verified package beside one that gave up
// ---------------------------------------------------------------------------

/**
 * The two packages of the measured batch, with the host facts each child's ledger recorded. The
 * numbers are the live run's own (`prompt + completion` summed from each child's `model.completed`
 * rows), so the fixture cannot drift away from the failure it is named for.
 */
const LIVE_BATCH: {
  requests: Array<{ goal: string; role: "analyze"; scope: string[] }>;
  results: DelegatedTaskResult[];
} = {
  requests: [
    {
      goal: "Analyze the inspected units package.json, README.md for criterion C1.",
      role: "analyze",
      scope: ["package.json", "README.md"],
    },
    {
      goal: "Analyze the inspected units src/lib/site-content.ts for criterion C1.",
      role: "analyze",
      scope: ["src/lib/site-content.ts"],
    },
  ],
  results: [
    {
      // `…_b1_pkg1`: 91,342 tokens of its 240,000 allowance spent, 148,658 unspent.
      index: 0,
      role: "analyze",
      stopReason: "incomplete",
      summary:
        "Required user criteria remain: C1: S4 characterizes the dependency group as an intended " +
        "3D/WebGL layer, motion stack, backend client, fonts, and UI helpers; evidence E1 lists " +
        "package names and versions only, and no loader/source reads show @react-three/fiber, three, " +
        "gsap, lenis, or @supabase/supabase-js actually used in the project.",
      workspaceMutated: false,
      auditStatus: "unverified",
      handle: "child:run_muranob0_q2rz6x_b1_pkg1",
      iterations: 6,
      usage: { prompt: 77_322, completion: 14_020 },
    },
    {
      // `…_b1_pkg2`: finished and verified, 113,481 tokens.
      index: 1,
      role: "analyze",
      stopReason: "finished",
      summary:
        "This package delivered one result per unit for exactly the two units in scope — " +
        "`package.json` and `src/lib/site-content.ts` — each naming its unit, its full-file hash, " +
        "and quoting observed text verbatim.",
      workspaceMutated: false,
      auditStatus: "verified",
      handle: "child:run_muranob0_q2rz6x_b1_pkg2",
      iterations: 8,
      usage: { prompt: 98_955, completion: 14_526 },
    },
  ],
};

/** One dispatch of `delegate_tasks` with the scripted host result. */
async function dispatchBatch(
  requests: Array<{ goal: string; role: "analyze"; scope: string[] }>,
  results: DelegatedTaskResult[],
): Promise<{ ok: boolean; output: string; error?: string; data?: Record<string, unknown> }> {
  const root = tempRoot("dispatch");
  try {
    const registry = new Registry();
    registerDelegateTools(registry);
    const dispatched = await within(
      registry.dispatch("delegate_tasks", { tasks: requests }, {
        root,
        runId: "run_delegation_partial_dispatch",
        approval: async () => "allow",
        checkpoints: new CheckpointStore(root),
        delegateTasks: async () => results,
      }),
      RUN_BOUND_MS,
      "delegate_tasks dispatch",
    );
    return {
      ok: dispatched.ok,
      output: dispatched.output,
      ...(dispatched.error ? { error: dispatched.error } : {}),
      ...(dispatched.data ? { data: dispatched.data as Record<string, unknown> } : {}),
    };
  } finally {
    cleanup(root);
  }
}

// ---------------------------------------------------------------------------
// A real run that fans a batch out through delegate_tasks and reads the settlement
// ---------------------------------------------------------------------------

interface FanoutRun {
  runId: string;
  stopReason: string;
  summary: string;
  /** The tool result the model saw, as the loop wrote it into the transcript. */
  delegateToolOutput: string;
  delegateToolError: string;
  /** The structured settlement the tool result carried. */
  settlement: DelegatedBatchSettlement | null;
  /** `sufficiency.closed` / `sufficiency.narrowed` rows — the coverage consequence, measured. */
  sufficiencyRows: Array<Record<string, unknown>>;
  /** Working-set open questions at the end of the run, as the run's own ledger recorded them. */
  openQuestions: Array<{ id?: string; status?: string; question?: string }>;
  /** True when the transcript carried the "BATCH SETTLEMENT" header. */
  sawSettlementHeader: boolean;
  /** True when the transcript carried the accepted-usable sentence. */
  sawAcceptedUsable: boolean;
  /** True when the transcript named the unfinished package by index and stop reason. */
  sawUnfinishedNamed: boolean;
  /** How many `delegate_tasks` calls the transcript carried. */
  delegateCalls: number;
  /** Every distinct tool name the host dispatched, in first-appearance order. */
  toolNames: string[];
}

/**
 * One real `runAgent` run whose FIRST model turn calls `delegate_tasks`, whose host double returns
 * the live batch, and which then finishes. This is the shape `checks-delegation.ts` already uses for
 * the tool double; the difference is that here the batch is PARTIALLY accepted and the run's own
 * coverage bookkeeping is read back.
 */
async function runFanoutFixture(opts: {
  tag: string;
  results: DelegatedTaskResult[];
  /** Extra model turns after the batch returns, so a refusal loop can be driven. */
  afterBatch?: Array<{ toolCalls?: Array<{ name: string; arguments?: Record<string, unknown> }>; text?: string }>;
}): Promise<FanoutRun> {
  const root = tempRoot(opts.tag);
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture" }, null, 2));
  fs.writeFileSync(path.join(root, "README.md"), "# fixture\n\nObserved unit text.\n");
  fs.mkdirSync(path.join(root, "src", "lib"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "lib", "site-content.ts"), "export const copy = 1;\n");
  let delegateCalls = 0;
  let afterIndex = 0;
  const after = opts.afterBatch ?? [];
  const provider = new MockProvider([
    {
      // The `workspace` capability is deferred in the narrow lease, and `delegate_tasks` belongs to
      // it: the run opens it the ordinary way first, exactly as the refusal text instructs. This is
      // not a harness convenience — it is the same two turns the live parent took.
      match: (_message, all) => all.filter((entry) => entry.role === "tool").length === 0,
      reply: { toolCalls: [{ name: "capability_open", arguments: { id: "workspace" } }] },
    },
    {
      match: (_message, all) =>
        all.filter((entry) => entry.role === "tool").length === 1 &&
        !all.some((entry) => entry.role === "tool" && entry.name === "delegate_tasks"),
      reply: {
        toolCalls: [
          {
            name: "delegate_tasks",
            arguments: {
              tasks: LIVE_BATCH.requests,
            },
          },
        ],
      },
    },
    {
      match: (message) => message.role === "tool" && message.name === "delegate_tasks",
      reply: () => {
        delegateCalls += 1;
        const next = after[afterIndex];
        afterIndex += 1;
        return next ?? { toolCalls: [{ name: "finish", arguments: { summary: "fixture fallback", noWorkspaceChange: true } }] };
      },
    },
    {
      match: () => true,
      reply: { toolCalls: [{ name: "finish", arguments: { summary: "fixture fallback", noWorkspaceChange: true } }] },
    },
  ]);
  const events: EngineEvent[] = [];
  const emitter = new Emitter();
  emitter.on((event) => events.push(event));
  let rows: Array<{ kind: string; data: Record<string, unknown> }> = [];
  try {
    const registry = new Registry();
    registerFsTools(registry);
    registerDelegateTools(registry);
    const run = await within(
      runAgent({
        task:
          "Analyze every inspected unit in this project and report one result per unit for criterion C1.",
        projectRoot: root,
        provider,
        registry,
        config: loadConfig(root),
        systemPrompt: "",
        approval: async () => "allow",
        emitter,
        maxIterations: 12,
        // Generous, because this arm is about WHICH action ran, not about the allowance: the loop's
        // own `tokenBudgetRefusal` would otherwise end the run before the finish turn.
        maxRunTokens: 400_000,
        intentClarify: "off",
        brainJudgment: "off",
        researchStance: "off",
        adaptiveTaskLoop: true,
        // NOT `delegatedRole`: a package's lease is read-only, so `delegate_tasks` itself is not
        // served inside one (engine-session denies it to children by construction). This arm needs
        // the PARENT's lease, which is also the only side that can receive a batch at all.
        delegateTasks: async () => opts.results,
      }),
      RUN_BOUND_MS,
      `runAgent (${opts.tag})`,
    );
    rows = readLedger(root, run.runId);
    const transcript = provider.calls
      .flatMap((messages) => messages.map((message) => String(message.content || "")))
      .join("\n");
    const delegateToolOutput = provider.calls
      .flatMap((messages) =>
        messages
          .filter((message) => message.role === "tool" && message.name === "delegate_tasks")
          .map((message) => String(message.content || "")),
      )
      .join("\n");
    const lastWorkingSet = rows.filter((row) => row.kind === "working_set.updated").pop()?.data
      ?.workingSet as { openQuestions?: Array<{ id?: string; status?: string; question?: string }> } | undefined;
    const settlement = extractSettlementFromOutput(delegateToolOutput);
    return {
      runId: run.runId,
      stopReason: String(run.stopReason || ""),
      summary: String(run.summary || ""),
      delegateToolOutput,
      delegateToolError: "",
      settlement,
      sufficiencyRows: rows.filter((row) => row.kind.startsWith("sufficiency.")).map((row) => row.data),
      openQuestions: lastWorkingSet?.openQuestions ?? [],
      sawSettlementHeader: /BATCH SETTLEMENT: \d+ of \d+ package\(s\) accepted/.test(transcript),
      sawAcceptedUsable: /The accepted receipts ARE usable and their units count as covered/.test(transcript),
      sawUnfinishedNamed: /Unfinished: package 1 \[analyze\] — .*\(stopReason incomplete\)/.test(transcript),
      delegateCalls,
      toolNames: [
        ...new Set(
          rows
            .filter((row) => row.kind === "tool.prepared")
            .map((row) => String(row.data.tool || "")),
        ),
      ],
    };
  } finally {
    cleanup(root);
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
  }
}

function readLedger(root: string, runId: string): Array<{ kind: string; data: Record<string, unknown> }> {
  const file = path.join(root, ".clasp", "runs", runId, "ledger.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as { kind?: unknown; data?: unknown };
        return [{ kind: String(parsed.kind || ""), data: (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown> }];
      } catch {
        return [];
      }
    });
}

/**
 * The settlement as it travelled: read back out of the model's own tool result, so the assertion is
 * about what the PARENT saw rather than about the object the tool built.
 */
function extractSettlementFromOutput(output: string): DelegatedBatchSettlement | null {
  const header = output.match(/BATCH SETTLEMENT: (\d+) of (\d+) package\(s\) accepted/);
  if (!header) return null;
  const accepted = Number(header[1]);
  const requested = Number(header[2]);
  const unfinished = [...output.matchAll(/Unfinished: package (\d+) \[(\w+)\] — (.+?) \(stopReason ([^)]+)\)(?: · handle (\S+))?(?: · its own reason: (.*))?$/gm)].map(
    (match) => ({
      index: Number(match[1]) - 1,
      role: match[2] as DelegatedTaskResult["role"],
      cause: match[3],
      stopReason: match[4],
      ...(match[5] ? { handle: match[5] } : {}),
      ...(match[6] ? { reason: match[6] } : {}),
    }),
  );
  const units = output.match(/\((\d+) unit\(s\): ([^)]*)\)/);
  return {
    accepted,
    requested,
    complete: accepted === requested,
    acceptedUnits: units ? units[2].split(", ").filter(Boolean) : [],
    unfinished: unfinished as DelegatedBatchSettlement["unfinished"],
  };
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

export async function runDelegationPartialCheck(checkFn: CheckFn): Promise<void> {
  /**
   * The loop's own source, read ONCE for the structural arms below: the coverage accounting's
   * single implementation and its two gates are facts about the loop, and reading them here keeps
   * those arms independent of whether a scripted run reached the coverage path.
   */
  const loopSource = fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  const loopLines = loopSource.split("\n");
  const deploymentCallLines: number[] = loopLines
    .map((line: string, index: number) => ({ line: line.trim(), index }))
    .filter((entry: { line: string; index: number }) => entry.line === "resolveDelegatedBatchCoverage();")
    .map((entry: { index: number }) => entry.index);
  const deploymentCallIndent = (position: number): number => {
    const index = deploymentCallLines[position];
    return index === undefined ? -1 : (loopLines[index].match(/^\s*/) || [""])[0].length;
  };

  // ---- 1. THE SETTLEMENT, FROM THE LIVE BATCH'S OWN FACTS ------------------
  const settlement = batchSettlement(LIVE_BATCH.results, LIVE_BATCH.requests.map((request) => request.scope));
  checkFn(
    "(A1) the live batch's settlement is exact: one of two accepted, one unfinished, named by index and stop reason",
    settlement.accepted === 1 &&
      settlement.requested === 2 &&
      settlement.complete === false &&
      settlement.unfinished.length === 1 &&
      settlement.unfinished[0].index === 0 &&
      settlement.unfinished[0].role === "analyze" &&
      settlement.unfinished[0].stopReason === "incomplete" &&
      settlement.acceptedUnits.join(",") === "src/lib/site-content.ts",
    JSON.stringify(settlement),
  );
  checkFn(
    "(A1) the unfinished package carries the CHILD'S OWN reason, not just its stop reason",
    /no loader\/source reads show @react-three\/fiber/.test(settlement.unfinished[0]?.reason || "") &&
      /stopped incomplete/.test(settlement.unfinished[0]?.cause || ""),
    JSON.stringify({ cause: settlement.unfinished[0]?.cause, reason: (settlement.unfinished[0]?.reason || "").slice(0, 120) }),
  );

  const rendered = withSwitch(REVERT_PARTIAL_BATCH_ACCEPTANCE_ENV, "", () => renderBatchSettlement(settlement));
  checkFn(
    "(A2) the rendered settlement states the counts, names the unfinished package, and says the accepted receipts ARE usable",
    /BATCH SETTLEMENT: 1 of 2 package\(s\) accepted/.test(rendered) &&
      /this batch is INCOMPLETE/.test(rendered) &&
      /Unfinished: package 1 \[analyze\]/.test(rendered) &&
      /stopReason incomplete/.test(rendered) &&
      /The accepted receipts ARE usable and their units count as covered \(1 unit\(s\): src\/lib\/site-content\.ts\)/.test(rendered) &&
      /The unfinished package\(s\) above are NOT covered/.test(rendered) &&
      /A partial batch is not a complete one/.test(rendered),
    rendered.split("\n").slice(0, 4).join(" | "),
  );

  // ---- 2. THROUGH THE REAL TOOL: output, error and structured data ---------
  const liveDispatch = await dispatchBatch(LIVE_BATCH.requests, LIVE_BATCH.results);
  checkFn(
    "(A3) a partial batch is still ok:false — the call did not do what was asked — and the error SAYS what happened",
    liveDispatch.ok === false &&
      /1 of 2 delegated package\(s\) finished verified and their receipts below ARE usable/.test(liveDispatch.error || "") &&
      /package 1 \[analyze\] stopped incomplete \(stopReason incomplete\)/.test(liveDispatch.error || ""),
    JSON.stringify({ ok: liveDispatch.ok, error: (liveDispatch.error || "").slice(0, 220) }),
  );
  checkFn(
    "(A3) the same settlement is in the STRUCTURED data, not only in prose",
    !!liveDispatch.data?.settlement &&
      (liveDispatch.data.settlement as DelegatedBatchSettlement).accepted === 1 &&
      (liveDispatch.data.settlement as DelegatedBatchSettlement).requested === 2 &&
      ((liveDispatch.data.settlement as DelegatedBatchSettlement).unfinished[0]?.stopReason === "incomplete"),
    JSON.stringify(liveDispatch.data?.settlement),
  );
  checkFn(
    "(A3) the output leads with the settlement, so a partial batch cannot be mistaken for a complete one",
    liveDispatch.output.startsWith("BATCH SETTLEMENT: 1 of 2 package(s) accepted"),
    liveDispatch.output.split("\n")[0],
  );

  const completeDispatch = await dispatchBatch(LIVE_BATCH.requests, [
    { ...LIVE_BATCH.results[1], index: 0 },
    LIVE_BATCH.results[1],
  ]);
  checkFn(
    "(A3) a COMPLETE batch still says so, and remains ok:true",
    completeDispatch.ok === true &&
      /BATCH SETTLEMENT: 2 of 2 package\(s\) accepted/.test(completeDispatch.output) &&
      /the batch is complete and every receipt below is verified work/.test(completeDispatch.output) &&
      !/not a complete one/.test(completeDispatch.output),
    completeDispatch.output.split("\n")[0],
  );

  // ---- 3. THE SWITCH: today's receipt, byte for byte ----------------------
  const revertedDispatch = await withSwitchAsync(REVERT_PARTIAL_BATCH_ACCEPTANCE_ENV, "1", () =>
    dispatchBatch(LIVE_BATCH.requests, LIVE_BATCH.results),
  );
  checkFn(
    "(A4) under CLASP_REVERT_PARTIAL_BATCH_ACCEPTANCE the receipt is today's: no header, no settlement, the original error",
    revertedDispatch.ok === false &&
      !/BATCH SETTLEMENT/.test(revertedDispatch.output) &&
      revertedDispatch.data?.settlement === undefined &&
      revertedDispatch.error ===
        "one or more delegated packages did not finish verified. Preserve the partial evidence; " +
          "if the parent ask capped delegation calls, finish blocked instead of violating that cap.",
    JSON.stringify({ outputHead: revertedDispatch.output.split("\n")[0], error: revertedDispatch.error }),
  );
  const revertedSettlement = withSwitch(REVERT_PARTIAL_BATCH_ACCEPTANCE_ENV, "1", () => batchSettlement(LIVE_BATCH.results, []));
  checkFn(
    "(A4) under the switch the settlement itself is the old all-or-nothing reading: nothing accepted, no units",
    revertedSettlement.accepted === 0 && revertedSettlement.complete === false && revertedSettlement.acceptedUnits.length === 0,
    JSON.stringify(revertedSettlement),
  );

  // ---- 4. THE COVERAGE CONSEQUENCE, MEASURED THROUGH A REAL RUN -----------
  const fanout = await runFanoutFixture({ tag: "fanout", results: LIVE_BATCH.results });
  checkFn(
    "(A5) a real run's transcript carries the settlement after the batch returns",
    fanout.sawSettlementHeader && fanout.sawAcceptedUsable && fanout.sawUnfinishedNamed,
    JSON.stringify({
      sawSettlementHeader: fanout.sawSettlementHeader,
      sawAcceptedUsable: fanout.sawAcceptedUsable,
      sawUnfinishedNamed: fanout.sawUnfinishedNamed,
      delegateCalls: fanout.delegateCalls,
      stopReason: fanout.stopReason,
      summary: fanout.summary.slice(0, 200),
      toolNames: fanout.toolNames,
      settleHead: fanout.delegateToolOutput.split("\n")[0],
    }),
  );
  const innerCallIndent = deploymentCallIndent(0);
  const outerCallIndent = deploymentCallIndent(1);
  checkFn(
    "(A5) the run's own coverage accounting has a single implementation with BOTH gates, so a batch that moved nothing is accounted for",
    deploymentCallLines.length === 2 &&
      innerCallIndent > outerCallIndent &&
      outerCallIndent > 0 &&
      /const resolveDelegatedBatchCoverage = \(\): void => \{/.test(loopSource) &&
      /resolveSufficiencyForDelegatedBatch\(workingSet\.openQuestions/.test(loopSource) &&
      /DELEGATE_TOOL_NAME/.test(loopSource) &&
      // …and the service-role test that identifies "this batch returned packages" still exists.
      /packages \|\| \[\]\)\.length > 0/.test(loopSource),
    JSON.stringify({
      note: "one closure, two gates (inner = stateChangingCall, outer = packages returned), one resolver call",
      probe: {
        calls: deploymentCallLines.map((index: number, position: number) => ({
          line: index + 1,
          indent: deploymentCallIndent(position),
        })),
        innerCallIndent,
        outerCallIndent,
      },
      runArms: {
        stopReason: fanout.stopReason,
        delegateCalls: fanout.delegateCalls,
        sufficiencyRows: fanout.sufficiencyRows.length,
        openQuestions: fanout.openQuestions.length,
      },
    }),
  );

  /**
   * THE COVERAGE CONSEQUENCE, MEASURED DIRECTLY.
   *
   * The run arm above proves the settlement reached the parent; this arm proves the ACCEPTED units
   * left the need. It is the deterministic half of the same fact and it is stated with the three
   * outcomes the resolver can produce, because "the accepted sibling's units are covered" is only
   * honest if the rejected sibling's units are NOT.
   */
  const fanoutNeed = [
    {
      id: "q1",
      question: "3 unit(s) have no per-unit result in this context",
      openedBy: "fanout" as const,
      status: "open" as const,
      openedAt: "2026-10-02T18:28:00.000Z",
    },
  ];
  const needAfterAccepted = resolveSufficiencyForDelegatedBatch(fanoutNeed, {
    units: ["package.json", "README.md", "src/lib/site-content.ts"],
    batch: {
      acceptedUnits: ["src/lib/site-content.ts"],
      rejectedUnits: ["package.json", "README.md"],
      reason: "1 of 2 package(s) returned without verification (incomplete)",
      at: "2026-10-02T18:28:48.000Z",
    },
  });
  checkFn(
    "(A5) an accepted sibling's units leave the need, and the rejected sibling's units are closed BLOCKED with the reason",
    needAfterAccepted.covered.join(",") === "package.json,readme.md,src/lib/site-content.ts" &&
      needAfterAccepted.entries[0].status === "closed" &&
      /^blocked:/.test(String(needAfterAccepted.entries[0].closedBy)) &&
      /returned without verification/.test(String(needAfterAccepted.entries[0].closedBy)) &&
      needAfterAccepted.resolved.length === 1 &&
      needAfterAccepted.blocked === true,
    JSON.stringify({ closedBy: needAfterAccepted.entries[0].closedBy, resolved: needAfterAccepted.resolved.length }),
  );
  const needFullyAccepted = resolveSufficiencyForDelegatedBatch(fanoutNeed, {
    units: ["package.json", "src/lib/site-content.ts"],
    batch: { acceptedUnits: ["package.json", "src/lib/site-content.ts"], rejectedUnits: [], at: "2026-10-02T18:28:48.000Z" },
  });
  checkFn(
    "(A5) when every package is accepted the need is RESOLVED, and the two readings are distinguishable",
    needFullyAccepted.entries[0].status === "closed" &&
      /^resolved:/.test(String(needFullyAccepted.entries[0].closedBy)) &&
      needFullyAccepted.blocked === false,
    String(needFullyAccepted.entries[0].closedBy),
  );
  const needPartial = resolveSufficiencyForDelegatedBatch(fanoutNeed, {
    units: ["package.json", "README.md", "src/lib/site-content.ts"],
    batch: { acceptedUnits: ["src/lib/site-content.ts"], rejectedUnits: [], at: "2026-10-02T18:28:48.000Z" },
  });
  checkFn(
    "(A5) a batch that covers only PART of the need narrows it to the rest instead of resolving it",
    needPartial.entries[0].status === "open" &&
      /^2 unit\(s\)/.test(String(needPartial.entries[0].question)) &&
      needPartial.narrowed.length === 1 &&
      needPartial.resolved.length === 0,
    JSON.stringify({ question: needPartial.entries[0].question, narrowed: needPartial.narrowed.length }),
  );

  // ---- 5. THE CONTINUATION'S ARITHMETIC, AGAINST THE LIVE NUMBERS ---------
  const live = {
    packageAllowance: 240_000,
    spent: 91_342,
    unspent: 240_000 - 91_342,
    siblingTokens: 113_481,
  };
  checkFn(
    "(B1) the live package's own arithmetic: the child had 148,658 unspent when the run ended incomplete",
    live.unspent === 148_658 && live.spent + live.unspent === live.packageAllowance,
    JSON.stringify(live),
  );
  const floor = DELEGATE_CHILD_CONCLUSION_RESERVE * UNMET_CRITERION_CONTINUATION_ALLOWANCE_FACTOR;
  checkFn(
    "(B1) the allowance floor is DERIVED from the reserve the repo already measured, and the live case is above it",
    floor === 120_000 &&
      live.unspent > floor &&
      // …and the floor is not a second constant: reverting the reserve takes it to zero with it, so
      // the same run stays affordable rather than being refused on a number nothing measured.
      withSwitch("CLASP_REVERT_CHILD_CONCLUSION_RESERVE", "1", () =>
        continuationCanAffordAnotherTurn({ remainingTokens: live.unspent, spentTokens: live.spent, maxRunTokens: live.packageAllowance }),
      ) === true,
    JSON.stringify({ floor, unspent: live.unspent, reserve: DELEGATE_CHILD_CONCLUSION_RESERVE, factor: UNMET_CRITERION_CONTINUATION_ALLOWANCE_FACTOR }),
  );
  checkFn(
    "(B1) the affordability test is the LOOP's own predicate: at the live numbers a turn fits, one token below the floor it does not",
    continuationCanAffordAnotherTurn({ remainingTokens: live.unspent, spentTokens: live.spent, maxRunTokens: live.packageAllowance }) === true &&
      continuationCanAffordAnotherTurn({ remainingTokens: floor - 1, spentTokens: live.packageAllowance - (floor - 1), maxRunTokens: live.packageAllowance }) === false &&
      // The loop's predicate agrees, so the two cannot drift.
      tokenBudgetRefusal(live.spent, MIN_TURN_PROMPT_TOKENS, live.packageAllowance) === false,
    JSON.stringify({
      atLive: continuationCanAffordAnotherTurn({ remainingTokens: live.unspent, spentTokens: live.spent, maxRunTokens: live.packageAllowance }),
      belowFloor: continuationCanAffordAnotherTurn({ remainingTokens: floor - 1, spentTokens: live.packageAllowance - (floor - 1), maxRunTokens: live.packageAllowance }),
      minTurnPrompt: MIN_TURN_PROMPT_TOKENS,
    }),
  );
  checkFn(
    "(B1) an UNCAPPED run is never refused: there is no allowance arithmetic to be comfortable about",
    continuationCanAffordAnotherTurn({ remainingTokens: -1, spentTokens: 0, maxRunTokens: 0 }) === false,
  );

  const unmetC1 = [{ id: "C1", status: "unverified", rationale: "no loader/source reads show @react-three/fiber actually used" }];
  const firstAsk = assessUnmetCriterionContinuation({
    blocked: false,
    unmet: unmetC1,
    nextAction: "read the loader files",
    remainingTokens: live.unspent,
    spentTokens: live.spent,
    maxRunTokens: live.packageAllowance,
    state: newUnmetCriterionContinuationState(),
  });
  // `toLocaleString()` follows the host locale, so the assertion is built with the same rendering
  // rather than a hardcoded separator (the neighbouring groups do the same).
  const size = (value: number): string => value.toLocaleString();
  checkFn(
    "(B2) the live finish is REFUSED, with the criterion named and the remaining allowance stated",
    !!firstAsk.denial &&
      /1 REQUIRED criterion/.test(firstAsk.denial) &&
      /C1 \(unverified\)/.test(firstAsk.denial) &&
      firstAsk.denial.includes(`${size(live.unspent)} tokens of this run's allowance left`) &&
      /blocked: true/.test(firstAsk.denial) &&
      /this is refusal 1 of 2/.test(firstAsk.denial) &&
      firstAsk.state.total === 1 &&
      firstAsk.state.streak === 1,
    String(firstAsk.denial).slice(0, 320),
  );

  // ---- 6. THE CEILING IS REAL, AND IT IS WHAT MAKES IT SAFE ---------------
  let state = newUnmetCriterionContinuationState();
  const denials: string[] = [];
  for (let turn = 0; turn < 8; turn += 1) {
    const assessment = assessUnmetCriterionContinuation({
      blocked: false,
      unmet: unmetC1,
      remainingTokens: live.unspent,
      spentTokens: live.spent,
      maxRunTokens: live.packageAllowance,
      state,
    });
    state = assessment.state;
    if (!assessment.denial) break;
    denials.push(assessment.denial);
  }
  checkFn(
    "(B3) a run that keeps asking to finish is refused at most DENY_CEILING times and then ends exactly as today",
    denials.length === UNMET_CRITERION_CONTINUATION_DENY_CEILING &&
      state.total === UNMET_CRITERION_CONTINUATION_DENY_CEILING &&
      // The streak may stand one higher than the totals: the ask that was REFUSED is counted before
      // the ceiling is read on the next one, which is what makes "2 refusals, then today's ending"
      // true rather than "1 refusal, then the ceiling".
      state.streak >= UNMET_CRITERION_CONTINUATION_DENY_CEILING &&
      state.streak <= UNMET_CRITERION_CONTINUATION_DENY_CEILING + 1,
    JSON.stringify({ denials: denials.length, ceiling: UNMET_CRITERION_CONTINUATION_DENY_CEILING, state }),
  );
  const totalCeilingProbe = (() => {
    // Different unmet sets each time: the STREAK resets, the TOTAL does not, so the total ceiling is
    // the one that stops a run which keeps finding a new criterion to be short of.
    let s = newUnmetCriterionContinuationState();
    let refused = 0;
    for (let index = 0; index < 8; index += 1) {
      const assessment = assessUnmetCriterionContinuation({
        blocked: false,
        unmet: [{ id: `C${index + 1}`, status: "unverified", rationale: "unmet" }],
        remainingTokens: live.unspent,
        spentTokens: live.spent,
        maxRunTokens: live.packageAllowance,
        state: s,
      });
      s = assessment.state;
      if (!assessment.denial) break;
      refused += 1;
    }
    return { refused, state: s };
  })();
  checkFn(
    "(B3) the TOTAL ceiling also holds: a run that keeps finding a NEW unmet criterion is still bounded",
    totalCeilingProbe.refused === UNMET_CRITERION_CONTINUATION_TOTAL_DENY_CEILING &&
      totalCeilingProbe.state.total === UNMET_CRITERION_CONTINUATION_TOTAL_DENY_CEILING,
    JSON.stringify(totalCeilingProbe),
  );
  checkFn(
    "(B3) worst case in turns is refusals + 1, so the ceiling can never become an unbounded token sink",
    UNMET_CRITERION_CONTINUATION_DENY_CEILING + 1 === 3 &&
      // At the live numbers that is at most the run's own remaining allowance, twice over.
      denials.length * live.unspent <= 2 * live.unspent,
    JSON.stringify({ addedTurnsMax: UNMET_CRITERION_CONTINUATION_DENY_CEILING + 1, worstTokens: denials.length * live.unspent }),
  );

  // ---- 7. THE DYNAMIC HALF: A RUN THAT CANNOT AFFORD IT IS NOT REFUSED ----
  const smallAllowance = floor - 1;
  const poor = assessUnmetCriterionContinuation({
    blocked: false,
    unmet: unmetC1,
    remainingTokens: smallAllowance,
    spentTokens: live.packageAllowance - smallAllowance,
    maxRunTokens: live.packageAllowance,
    state: newUnmetCriterionContinuationState(),
  });
  checkFn(
    "(B4) a run with a SMALL remaining allowance is not refused at all — the run ends exactly as today",
    poor.denial === undefined && poor.exhausted === false && poor.state.total === 0,
    JSON.stringify({ remaining: smallAllowance, floor, state: poor.state }),
  );
  const blockedFinish = assessUnmetCriterionContinuation({
    blocked: true,
    unmet: unmetC1,
    remainingTokens: live.unspent,
    spentTokens: live.spent,
    maxRunTokens: live.packageAllowance,
    state: newUnmetCriterionContinuationState(),
  });
  checkFn(
    "(B4) a finish the model declared BLOCKED is never refused, however much allowance is left",
    blockedFinish.denial === undefined && blockedFinish.state.total === 0,
    JSON.stringify(blockedFinish.state),
  );
  const optionalOnly = assessUnmetCriterionContinuation({
    blocked: false,
    unmet: [],
    remainingTokens: live.unspent,
    spentTokens: live.spent,
    maxRunTokens: live.packageAllowance,
    state: newUnmetCriterionContinuationState(),
  });
  checkFn(
    "(B4) no unmet REQUIRED criterion means no refusal — this is not a gate on finishing in general",
    optionalOnly.denial === undefined && optionalOnly.state.total === 0,
  );

  // ---- 8. THE SWITCH: today's ending, byte for byte -----------------------
  const revertedFirstAsk = withSwitch(REVERT_UNMET_CRITERION_CONTINUATION_ENV, "1", () =>
    assessUnmetCriterionContinuation({
      blocked: false,
      unmet: unmetC1,
      remainingTokens: live.unspent,
      spentTokens: live.spent,
      maxRunTokens: live.packageAllowance,
      state: newUnmetCriterionContinuationState(),
    }),
  );
  checkFn(
    "(B5) under CLASP_REVERT_UNMET_CRITERION_CONTINUATION the same finish is not refused and no turn is added",
    revertedFirstAsk.denial === undefined &&
      revertedFirstAsk.exhausted === false &&
      revertedFirstAsk.state.total === 0 &&
      withSwitch(REVERT_UNMET_CRITERION_CONTINUATION_ENV, "1", () =>
        continuationCanAffordAnotherTurn({ remainingTokens: live.unspent, spentTokens: live.spent, maxRunTokens: live.packageAllowance }),
      ) === false,
    JSON.stringify(revertedFirstAsk.state),
  );

  /**
   * (C) A TARGET THAT IS NOT ONE OF THE UNITS IS NOT A UNIT PACKET.
   *
   * MEASURED — live user run `run_murejt47_hbk8i1`, 2026-10-02T20:15:46Z: the record chose `delegate` with
   * `target = portfolio-inspiration-research` and an evidence requirement about award-winning EXTERNAL
   * sites, and the host bought two `analyze` packets over the five units the run had INSPECTED
   * (`src/app/page.tsx, package.json` and `src/components/HomePage.tsx, http://localhost:4323/,
   * src/app/globals.css`). No child was ever asked to open a source, so no child could satisfy the need it
   * was bought for: pkg1 stopped `incomplete`, pkg2 finished with its own criterion satisfied yet was
   * stamped unverified, `delegate_tasks` answered `ok:false` with 2 of 2 unusable, and the parent then
   * said so itself — "the packages I formed targeted local files I've already inspected rather than the
   * real open gap (external award-design research)".
   */
  const LIVE_TARGET = "portfolio-inspiration-research";
  const LIVE_EVIDENCE =
    "Per-unit briefs: award-winning technical/portfolio sites (e.g. Awwwards SOTD winners) that match the " +
    "asked criteria — brutalist editorial layout, extreme restraint, strong guided flow, clear commercial " +
    "UX — with specific interaction mechanisms NordFix could adopt, each cited to the source site.";
  const liveUnits = [
    "src/app/page.tsx",
    "package.json",
    "src/components/HomePage.tsx",
    "http://localhost:4323/",
    "src/app/globals.css",
  ];
  checkFn(
    "(C1) the live decision is recognised as a RESEARCH delegation: its target is not one of the units and its evidence asks for sources",
    isResearchDelegationPacket({ target: LIVE_TARGET, units: liveUnits, evidence: LIVE_EVIDENCE }) === true,
    JSON.stringify({ target: LIVE_TARGET }),
  );
  checkFn(
    "(C2) a UNIT target is never rerouted, however the wording reads: the target IS a unit, or names no research at all",
    isResearchDelegationPacket({ target: "src/app/page.tsx", units: liveUnits, evidence: LIVE_EVIDENCE }) === false &&
      isResearchDelegationPacket({ target: "C1", units: liveUnits, evidence: "one result per unit" }) === false,
    JSON.stringify({
      unitTarget: isResearchDelegationPacket({ target: "src/app/page.tsx", units: liveUnits, evidence: LIVE_EVIDENCE }),
      criterionTarget: isResearchDelegationPacket({ target: "C1", units: liveUnits, evidence: "one result per unit" }),
    }),
  );
  const livePacket = buildResearchDelegationPacket({
    target: LIVE_TARGET,
    decision: {
      criterionId: "C1",
      expectedEvidence: LIVE_EVIDENCE,
      rationale: "the user explicitly asked to research award-winning portfolio designs",
      nextCheckpoint: "portfolio-inspiration-research",
    },
    units: liveUnits,
  });
  checkFn(
    "(C3) the packet's bar is per SOURCE and names the URL it was read from — not a per-file result",
    /one brief per source, each naming the URL you read it from/.test(livePacket.goal) &&
      new RegExp(LIVE_TARGET).test(livePacket.goal) &&
      /criterion C1/.test(livePacket.goal) &&
      livePacket.role === "analyze" &&
      livePacket.scope.length === 0 &&
      livePacket.goal.length <= 3_600,
    JSON.stringify({ goal: livePacket.goal.slice(0, 180), scope: livePacket.scope }),
  );
  checkFn(
    "(C4) the parent's own requirement rides as LABELLED CONTEXT, and the packet says plainly that the inspected units are not its scope",
    /PARENT-LEVEL CONTEXT — NOT THIS PACKAGE'S ACCEPTANCE BAR\./.test(livePacket.context) &&
      livePacket.context.includes(LIVE_EVIDENCE) &&
      /SOURCES YOU OPEN, not files in the project/.test(livePacket.context) &&
      /are NOT this packet's scope/.test(livePacket.context) &&
      livePacket.context.includes("src/app/page.tsx"),
    JSON.stringify({ context: livePacket.context.slice(0, 200) }),
  );
  checkFn(
    "(C5) THE REVERT ARM: under CLASP_REVERT_RESEARCH_DELEGATION_PACKET the live decision is NOT recognised, so the unit-only builder runs exactly as before",
    withSwitch(REVERT_RESEARCH_DELEGATION_PACKET_ENV, "1", () =>
      isResearchDelegationPacket({ target: LIVE_TARGET, units: liveUnits, evidence: LIVE_EVIDENCE }),
    ) === false,
  );
  const loopSourceForPackets = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
    } catch {
      return "";
    }
  })();
  /**
   * (E) THE PACKET'S BAR AND THE AUDIT MUST AGREE ON WHAT A RESULT IS.
   *
   * MEASURED — live `run_murejt47_hbk8i1` batch 2: five packets, **792,732 child tokens, zero usable**.
   * Every one stopped `incomplete` on `source claim without verified quoted support for semantic
   * anchor(s) …` — the completion audit (`task-controller.ts`) verifies each claim against a VERBATIM QUOTE
   * carrying the claim's own semantic anchors. The bar asked only for "citing its own observed evidence",
   * so the producer wrote prose and the auditor refused it. Source contracts, because what must be true is
   * that the two texts exist IN PRODUCTION and say the same thing — the packet builder is a closure inside
   * `runAgent`, and the rules block is built at the host seam.
   */
  const loopSourceForBar = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, "../../src/core/agent/loop.ts"), "utf8");
    } catch {
      return "";
    }
  })();
  const sessionSourceForBar = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, "../../src/main/engine-session.ts"), "utf8");
    } catch {
      return "";
    }
  })();
  checkFn(
    "(E1) the packet's bar demands a VERBATIM quote from the unit — the standard the completion audit enforces",
    /Acceptance bar: one result per unit for exactly those \$\{scope\.length\}/.test(loopSourceForBar) &&
      /quoting VERBATIM the line\(s\) of that unit that support the statement/.test(loopSourceForBar) &&
      /a result whose statements carry no verbatim quote from its own unit does not satisfy it/.test(loopSourceForBar) &&
      !/each naming its unit and citing its own observed evidence/.test(loopSourceForBar),
    JSON.stringify({ hasQuoteBar: /quoting VERBATIM/.test(loopSourceForBar) }),
  );
  checkFn(
    "(E2) and the reporting standard reaches the CHILD, in the rules block the contract compiler never reads",
    /Report each unit as a statement plus, directly beneath it, the exact line\(s\) you read that support that statement, quoted VERBATIM\./.test(
      sessionSourceForBar,
    ) &&
      /is recorded as unsupported and the package does not close/.test(sessionSourceForBar) &&
      /a claim about a framework's behaviour is not a claim about the unit/.test(sessionSourceForBar),
    JSON.stringify({ chars: sessionSourceForBar.length }),
  );

  /**
   * (D) THE BREAKER'S REFUSAL IS A NAMED OUTCOME, NOT AN ERROR.
   *
   * MEASURED (live `run_murejt47_hbk8i1` batch 3): the delegation circuit breaker fired correctly on all
   * five packages — "the last 2 delegated batches added no unit that was not already covered" — and every
   * result carried `stopReason: "error"`. The parent read `stopped error (stopReason error)` five times,
   * indistinguishable from five crashed children, and narrated "Delegation is dead (3 attempts, no
   * receipts)". No child ever ran, so there was no error to report.
   */
  const breakerSettlement = batchSettlement(
    [
      {
        index: 0,
        role: "analyze",
        stopReason: "blocked",
        summary:
          "the last 2 delegated batches added no unit that was not already covered; delegation is exhausted " +
          "for this run — synthesize from the accepted results, do the remaining work in this context, or finish blocked",
        blocked: true,
        workspaceMutated: false,
        iterations: 0,
        usage: { prompt: 0, completion: 0 },
      },
      {
        index: 1,
        role: "analyze",
        stopReason: "blocked",
        summary: "this run has already issued 3 delegated batches; further fan-out is refused",
        blocked: true,
        workspaceMutated: false,
        iterations: 0,
        usage: { prompt: 0, completion: 0 },
      },
    ],
    [["src/app/page.tsx"], ["package.json"]],
  );
  checkFn(
    "(D1) a batch the breaker refused is named as a refusal that never ran — never as a child error",
    breakerSettlement.accepted === 0 &&
      breakerSettlement.complete === false &&
      breakerSettlement.unfinished.length === 2 &&
      breakerSettlement.unfinished.every((entry) => /^delegation refused before it ran: /.test(entry.cause)) &&
      /delegation is exhausted/.test(breakerSettlement.unfinished[0].cause) &&
      !/stopped error/.test(breakerSettlement.unfinished.map((entry) => entry.cause).join(" ")),
    JSON.stringify(breakerSettlement.unfinished.map((entry) => entry.cause.slice(0, 90))),
  );
  checkFn(
    "(D2) and it is still NOT accepted work: the same refusal keeps the batch unusable, so nothing is credited",
    !delegatedResultAccepted({
      index: 0,
      role: "analyze",
      stopReason: "blocked",
      summary: "delegation is exhausted",
      blocked: true,
      workspaceMutated: false,
      iterations: 0,
      usage: { prompt: 0, completion: 0 },
    }),
  );
}

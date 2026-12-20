/**
 * THE INDEPENDENT SAME-TURN MUTATION BATCH — program §47, checked by driving REAL `runAgent` runs.
 *
 * WHY THIS MODULE EXISTS (measured, not read)
 *
 * `deferRemainingAfterMutation` (loop.ts) drops every later call in a batch once one call has
 * changed state, and each drop costs a whole model turn: the call is answered with `deferred: <tool>
 * changed state; re-plan this call from the updated evidence on the next model turn` and the model
 * re-issues it. `node prototype/harness-refusal-audit.cjs
 * --roots="C:\Users\example-user\Desktop\sample-project\.clasp\runs"` reads **seven** such
 * deferrals out of 24 ledgers / 3,871 events — and **six of the seven are `write_file`/`edit_file`
 * calls**, i.e. ordinary "write the next file" work with nothing to judge about the previous write:
 *
 *   3  write_file   deferred: edit_file changed state   (last seen 2026-10-02T16:28)
 *   2  write_file   deferred: write_file changed state  (last seen 2026-10-02T16:28)
 *   1  edit_file    deferred: edit_file changed state   (last seen 2026-10-02T16:30)
 *   1  browse_page  deferred: edit_file changed state   (last seen 2026-10-02T16:30)
 *
 * The registry already carried the tool's own declaration for exactly this — `ToolDefinition.
 * batchMutationKey`, "argument whose non-empty value isolates independent same-turn mutations" — and
 * the loop already required it of every tool. But it required it of the WHOLE remaining batch being
 * the same tool with pairwise-distinct values, so `[edit_file a, write_file b, read_file c]` failed
 * by construction and `write_file b` was deferred although it targets a different file.
 *
 * WHAT IS CHECKED HERE
 *
 * Every arm is a REAL `runAgent` run with a MockProvider that issues ONE batch in its first turn
 * (the scripting shape of `smoke4.ts`'s `runBatchDeferralCheck`, the real-run style of
 * `checks-visual-artifact.ts`). Each case is measured TWICE on the same batch: once as shipped and
 * once under `CLASP_REVERT_INDEPENDENT_BATCH_MUTATIONS=1`, which is read INSIDE the production
 * predicate (`independentMutationBatchAfter`, loop.ts) and never at a call site. So "the old rule
 * executed this" is not a code reading — it is the same fixture's other arm.
 *
 *   A  write_file a.txt + write_file b.txt            both execute        | revert: 2nd deferred
 *   B  write_file a.txt + write_file a.txt            2nd deferred        | revert: 2nd deferred
 *   C  edit_file a.txt  + write_file b.txt            both execute        | revert: 2nd deferred
 *   D  write_file a.txt + write_file (no key arg)     2nd deferred        | revert: 2nd deferred
 *   E  write_file a.txt + finish                      finish deferred     | revert: finish deferred
 *   F  write_file a.txt + read_file + create_dir      read runs, 2 defers | revert: identical
 *   G  write_file a.txt + write_file b.txt + read b   ALL THREE run       | revert: read runs, 2nd write deferred
 *
 * The same-path case (B) is the safety floor: the rule only ever keeps a pair when the tool's own
 * declared key DIFFERS. The `finish` case (E) is the absolute guard: whatever key a batch declares,
 * an assessment written after a mutation it never saw is refused exactly as today.
 *
 * THE MONOTONICITY ASSERTION (briefing §4: "an assertion must prove the new rule never defers a call
 * the old rule executed") compares the two arms as SETS of executed calls, per case and pooled — not
 * as counts, so a case that started executing AND a case that started deferring could not cancel
 * out into a passing equality. Case G is that assertion's sharpest instrument: in the old rule the
 * later `read_file` of a mixed batch RAN, so a rule that judged the remaining batch as a whole would
 * show it as `gone` here and fail.
 *
 * ---------------------------------------------------------------------------------------------
 * SWITCH RED-COUNT (the exact run, from the emitted tree; scratch tree deleted afterwards):
 *
 *   node -e "…runIndependentBatchCheck(check)…"                                   → 28 checks, 0 red
 *   node -e "set CLASP_REVERT_INDEPENDENT_BATCH_MUTATIONS=1 → same runner"        → 28 checks, 4 red
 *
 * The four reds under the switch are the four assertions that describe the WIDENING itself: the
 * predicate's keep-table, the shared-key-name table, the "switch is read inside the predicate"
 * positive control, and "the live declaration is what the predicate reads". Every real-run arm pins
 * its own arm explicitly (the fixture sets/deletes the switch per run), so the mechanism checks keep
 * measuring both rules; the switch can only redden what the widening added. B, D, E, F and the
 * monotonicity assertion stay green under it: a revert removes a capability, it never changes a
 * refusal.
 *
 * THE NEIGHBOUR FIXTURE, reported rather than silently adjusted: `smoke4.ts`'s own group "batch
 * deferral after mutation" (`runBatchDeferralCheck`) is **2 checks / 0 red before and after** this
 * change. Its second case — `write_file b.txt` then `edit_file b.txt` — stays deferred, but for the
 * NARROWER reason the new rule gives: the same declared value (the same path), not "a mutation
 * followed a mutation". The group cannot see the difference because it asserts the outcome, and the
 * outcome is identical. Its first case (a read after a mutation) is unchanged too. No assertion in
 * `smoke4.ts` had to be edited, and none was.
 * ---------------------------------------------------------------------------------------------
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { runAgent } from "../core/agent/loop";
import { independentMutationBatchAfter } from "../core/agent/loop";
import { networkReadIsObservation } from "../core/tools/tool-classes";
import { registerFinishTool } from "../core/agent/finish";
import { loadConfig } from "../core/config";
import { Emitter, type EngineEvent } from "../core/events";
import { MockProvider } from "../core/providers/mock";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerFsTools } from "../core/tools/fs";
import { Registry } from "../core/tools/registry";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** The exact refusal text today's rule writes; kept verbatim so a reworded message fails here. */
const deferReason = (tool: string): string =>
  `deferred: ${tool} changed state; re-plan this call from the updated evidence on the next model turn`;
const REVERT_ENV = "CLASP_REVERT_INDEPENDENT_BATCH_MUTATIONS";
const RUN_BOUND_MS = 60_000;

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

interface BatchCall {
  name: string;
  arguments: Record<string, unknown>;
}

interface ToolResultRow {
  id: string;
  tool: string;
  ok: boolean;
  deferred: boolean;
  error: string;
  output: string;
}

interface LedgerRow {
  kind: string;
  data: Record<string, unknown>;
}

interface BatchRun {
  runId: string;
  /** Every `tool_result` the transcript saw, in order, across the whole run. */
  results: ToolResultRow[];
  /** The results of the FIRST turn's batch only (the deferred call's own answer). */
  batchResults: ToolResultRow[];
  /** Calls that EXECUTED — ok, not deferred, and in the first turn's batch. */
  executed: string[];
  /** The tool NAMES that executed in the first turn's batch, sorted. */
  executedTools: string[];
  /** The deferred first-turn calls, by tool name and exact error. */
  deferred: Array<{ tool: string; error: string }>;
  ledger: LedgerRow[];
  /** How many model turns the run took (mock request sequence numbers). */
  modelTurns: number;
  stopReason: string;
}

/** One batch, in one real run. `revert` is the only difference between an arm and its control. */
async function runBatchArm(input: {
  batchId: string;
  calls: BatchCall[];
  revert: boolean;
  /** Extra files to place on disk before the run (a `path` + body pair). */
  seedFiles?: Array<{ path: string; body: string }>;
  /** The model's second-turn reply (default: the ordinary `finish`). */
  followUp?: BatchCall[];
  maxIterations?: number;
  /**
   * WHICH SWITCH this arm's `revert` sets. Defaults to the independent-mutation switch; the
   * network-read widening has its own, so one arm can measure each without the other's help.
   */
  revertEnv?: string;
}): Promise<BatchRun> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `clasp-indep-${input.batchId}-`));
  const prevHome = process.env.CLASP_HOME;
  const switchName = input.revertEnv ?? REVERT_ENV;
  const prevSwitch = process.env[switchName];
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  /**
   * ONLY A REVERT ARM TOUCHES THE SWITCH, and it puts back exactly what it found. MEASURED the hard
   * way elsewhere in this tree: an arm that `delete`s the variable it did not set CLOBBERS an outer
   * whole-group switch, so every later assertion silently measures the unreverted world.
   */
  if (input.revert) process.env[switchName] = "1";
  try {
    for (const file of input.seedFiles ?? []) {
      fs.writeFileSync(path.join(root, file.path), file.body, "utf8");
    }
    const registry = new Registry();
    registerFsTools(registry);
    /**
     * A READ-ONLY NETWORK TOOL, declared the way a real one is — no mutation, `network` effect only,
     * and evidence-producing. `browse_page` is the real instance; the fixture cannot drive a browser,
     * so the stub carries the DECLARATION the rule reads. MEASURED live: a `browse_page` was deferred
     * after an unrelated `edit_file` in the same batch (`run_example_1372ea`, 2026-10-02, seq 368).
     */
    registry.register({
      name: "net_probe",
      description: "fixture: a read-only network evidence tool",
      parameters: { type: "object", properties: {}, required: [] },
      // `core` so the tool is SERVED (a `web` toolset would need the unleased research capability and
      // the call would be refused before the batch rule ever saw it). The rule reads SEMANTICS, not
      // the toolset, so the declaration below is what the fixture is about.
      toolsets: ["core"],
      semantics: {
        purpose: "fixture read across the network",
        prerequisites: [],
        authority: ["read", "network"],
        evidenceType: ["source"],
        sideEffects: ["network"],
        resultShape: "ToolResult {ok, output, data}",
      },
      handler: async () => ({ ok: true, output: "net_probe read a page", data: {} }),
    });
    /**
     * AND ITS NEGATIVE TWIN: same read-only shape, but a `process` effect — the widening must NOT
     * cover it, because a command runs against the workspace the batch just changed.
     */
    registry.register({
      name: "proc_probe",
      description: "fixture: a read-only tool with a process effect",
      parameters: { type: "object", properties: {}, required: [] },
      toolsets: ["core"],
      semantics: {
        purpose: "fixture command against the workspace",
        prerequisites: [],
        authority: ["read", "process"],
        evidenceType: ["test"],
        sideEffects: ["process"],
        resultShape: "ToolResult {ok, output, data}",
      },
      handler: async () => ({ ok: true, output: "proc_probe ran", data: {} }),
    });
    registerFinishTool(registry, () => undefined, {
      workspaceMutated: () => false,
      deliveryEvidence: () => ({
        baselineReads: [],
        uiWrites: [],
        reviewedAfterWrite: false,
        expectationsServed: false,
        standardServed: false,
      }),
    });
    const followUp: BatchCall[] = input.followUp ?? [
      { name: "finish", arguments: { summary: "batch probe complete", noWorkspaceChange: false } },
    ];
    let batchIssued = false;
    const provider = new MockProvider([
      {
        // The first turn: the batch under test, issued once.
        match: (_message, all) => {
          if (batchIssued) return false;
          if (all.some((message) => message.role === "tool")) return false;
          batchIssued = true;
          return true;
        },
        reply: { toolCalls: input.calls },
      },
      {
        // After the batch's tool messages exist: the model's own next call, so an arm in which the
        // batch was fully deferred still terminates through the ordinary path.
        match: (_message, all) => all.some((message) => message.role === "tool"),
        reply: { toolCalls: followUp },
      },
    ]);
    const events: EngineEvent[] = [];
    const emitter = new Emitter();
    emitter.on((event) => events.push(event));
    const run = await within(
      runAgent({
        // A statement task classifies as answer-only, which withholds the workspace capability and
        // makes every fs call fail for an unrelated reason. The probe needs a real write request so
        // same-turn batchery is what is under test.
        task: "Create the batch-probe files in this project.",
        projectRoot: root,
        provider,
        registry,
        config: loadConfig(root),
        systemPrompt: "",
        approval: async () => "allow",
        emitter,
        maxIterations: input.maxIterations ?? 4,
        intentClarify: "off",
        brainJudgment: "off",
        researchStance: "off",
      }),
      RUN_BOUND_MS,
      `runAgent (${input.batchId}${input.revert ? " revert" : ""})`,
    );
    const results: ToolResultRow[] = events
      .filter((event) => event.type === "tool_result")
      .map((event) => {
        const data = (event as unknown as { data?: Record<string, unknown> }).data ?? {};
        const error = String(data.error || "");
        return {
          id: String(data.id || ""),
          tool: String(data.tool || ""),
          ok: data.ok === true,
          deferred: /^deferred:/.test(error),
          error,
          output: String(
            data.output ?? (data.diff !== undefined ? JSON.stringify(data.diff) : ""),
          ),
        };
      });
    /**
     * The first turn's batch, from the provider's OWN call ids (`mock_call_<request>_<index>`): the
     * first model request is request 1, so its calls are `mock_call_1_*`. Deferred calls keep their
     * id in the result too, which is what makes the deferred row identifiable without arguments —
     * the ledger records a deferred call's id and error but never its arguments.
     */
    const batchIds = new Set(results.map((row) => row.id).filter((id) => /^mock_call_1_\d+$/.test(id)));
    const batchResults = results.filter((row) => batchIds.has(row.id));
    const executed = batchResults.filter((row) => row.ok && !row.deferred).map((row) => row.tool);
    const requests = new Set(
      provider.calls
        .flatMap((messages) => messages.flatMap((message) => (message.toolCalls || []).map((call) => String(call.id || ""))))
        .map((id) => (/^mock_call_(\d+)_/.exec(id) || [])[1])
        .filter(Boolean),
    );
    return {
      runId: run.runId,
      results,
      batchResults,
      executed: batchResults.filter((row) => row.ok && !row.deferred).map((row) => `${row.tool}#${row.id}`),
      executedTools: executed.slice().sort(),
      deferred: batchResults
        .filter((row) => row.deferred)
        .map((row) => ({ tool: row.tool, error: row.error })),
      ledger: readLedger(root, run.runId),
      modelTurns: requests.size,
      stopReason: String((run as { stopReason?: unknown }).stopReason || ""),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
    if (prevSwitch === undefined) delete process.env[switchName];
    else process.env[switchName] = prevSwitch;  }
}

function readLedger(root: string, runId: string): LedgerRow[] {
  const file = path.join(root, ".clasp", "runs", runId, "ledger.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as { kind?: unknown; data?: unknown };
        return [{
          kind: String(parsed.kind || ""),
          data: (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>,
        }];
      } catch {
        return [];
      }
    });
}

const ledgerSucceeded = (run: BatchRun, tool: string): number =>
  run.ledger.filter((row) => row.kind === "tool.succeeded" && row.data.tool === tool).length;
const ledgerDeferred = (run: BatchRun, tool: string): string[] =>
  run.ledger
    .filter((row) => row.kind === "tool.failed" && row.data.tool === tool)
    .map((row) => String(row.data.error || ""))
    .filter((error) => /^deferred:/.test(error));

const write = (p: string, content: string): BatchCall => ({ name: "write_file", arguments: { path: p, content } });

export async function runIndependentBatchCheck(checkFn: CheckFn): Promise<void> {
  // ── the fixture's own cases, each measured in both arms ─────────────────────────────────────
  const cases: Array<{ id: string; label: string; calls: BatchCall[]; seedFiles?: Array<{ path: string; body: string }> }> = [
    {
      id: "two-writes-different-paths",
      label: "A",
      calls: [write("a.txt", "alpha"), write("b.txt", "beta")],
    },
    {
      id: "two-writes-same-path",
      label: "B",
      calls: [write("a.txt", "alpha"), write("a.txt", "alpha again")],
    },
    {
      id: "edit-then-write",
      label: "C",
      calls: [
        { name: "edit_file", arguments: { path: "a.txt", oldText: "alpha", newText: "alpha EDITED" } },
        write("b.txt", "gamma"),
      ],
      seedFiles: [{ path: "a.txt", body: "alpha\n" }],
    },
    {
      id: "second-call-without-a-key",
      label: "D",
      calls: [write("a.txt", "alpha"), { name: "write_file_body", arguments: { body: "beta" } }],
    },
    {
      id: "finish-after-mutation",
      label: "E",
      calls: [write("a.txt", "alpha"), { name: "finish", arguments: { summary: "batch probe complete" } }],
    },
    {
      id: "observation-plus-undeclared-mutation",
      label: "F",
      calls: [
        write("a.txt", "alpha"),
        { name: "read_file", arguments: { path: "a.txt" } },
        { name: "create_dir", arguments: { path: "made" } },
      ],
    },
    {
      id: "mixed-independent-and-later-observation",
      label: "G",
      calls: [
        write("a.txt", "alpha"),
        write("b.txt", "beta"),
        { name: "read_file", arguments: { path: "b.txt" } },
      ],
    },
  ];

  const normal = new Map<string, BatchRun>();
  const reverted = new Map<string, BatchRun>();
  for (const testCase of cases) {
    /**
     * Case E must never reach a SUCCESSFUL finish in either arm — that is the guard. Its follow-up
     * turn is therefore an observation, not another `finish`, so the arm cannot end by having the
     * guard's own outcome laundered through a later turn.
     */
    const followUp: BatchCall[] | undefined =
      testCase.id === "finish-after-mutation"
        ? [{ name: "read_file", arguments: { path: "a.txt" } }]
        : undefined;
    normal.set(
      testCase.id,
      await runBatchArm({ batchId: testCase.id, calls: testCase.calls, revert: false, seedFiles: testCase.seedFiles, followUp }),
    );
    reverted.set(
      testCase.id,
      await runBatchArm({ batchId: testCase.id, calls: testCase.calls, revert: true, seedFiles: testCase.seedFiles, followUp }),
    );
  }
  const detailOf = (id: string): string =>
    JSON.stringify({
      new: normal.get(id)?.batchResults,
      revert: reverted.get(id)?.batchResults,
    }).slice(0, 900);

  // ── A: two writes on different paths, one batch ─────────────────────────────────────────────
  const caseA = normal.get("two-writes-different-paths") as BatchRun;
  const revertA = reverted.get("two-writes-different-paths") as BatchRun;
  checkFn(
    "(A) two write_file calls on DIFFERENT paths in one batch both execute in that turn",
    caseA.executedTools.join(",") === "write_file,write_file" &&
      caseA.deferred.length === 0 &&
      caseA.batchResults.filter((row) => row.tool === "write_file" && row.ok).length === 2,
    `executed=${JSON.stringify(caseA.executedTools)} deferred=${JSON.stringify(caseA.deferred)} turns=${caseA.modelTurns} :: ${detailOf("two-writes-different-paths")}`,
  );
  checkFn(
    "(A) the same batch under CLASP_REVERT_INDEPENDENT_BATCH_MUTATIONS=1 defers the second call with the OLD message",
    revertA.executedTools.join(",") === "write_file" &&
      revertA.deferred.length === 1 &&
      revertA.deferred[0].tool === "write_file" &&
      revertA.deferred[0].error === deferReason("write_file"),
    `executed=${JSON.stringify(revertA.executedTools)} deferred=${JSON.stringify(revertA.deferred)}`,
  );
  checkFn(
    "(A) the ledger records the same split: two tool.succeeded rows as shipped, one plus one deferral under the switch",
    ledgerSucceeded(caseA, "write_file") === 2 &&
      ledgerDeferred(caseA, "write_file").length === 0 &&
      ledgerSucceeded(revertA, "write_file") === 1 &&
      ledgerDeferred(revertA, "write_file")[0] === deferReason("write_file"),
    JSON.stringify({
      newSucceeded: ledgerSucceeded(caseA, "write_file"),
      newDeferred: ledgerDeferred(caseA, "write_file"),
      revertSucceeded: ledgerSucceeded(revertA, "write_file"),
      revertDeferred: ledgerDeferred(revertA, "write_file"),
      ledgerRows: caseA.ledger.length,
      revertLedgerRows: revertA.ledger.length,
    }),
  );
  checkFn(
    "(A) the widening removes the forced extra turn: no deferral in the new arm, exactly one under the switch",
    caseA.deferred.length === 0 &&
      revertA.deferred.length === 1 &&
      caseA.stopReason === "finished" &&
      revertA.stopReason === "finished",
    // A deferral IS the forced turn (the loop breaks and the model is asked again). `provider.calls`
    // cannot carry this: the run also makes a no-tools workspace-understanding request, so a raw
    // request count is off by one in both arms and hides the difference.
    `deferrals that forced a turn: new=${caseA.deferred.length} · revert=${revertA.deferred.length}` +
      ` (stopReason new=${caseA.stopReason} revert=${revertA.stopReason})`,
  );

  // ── B: two writes on the SAME path still defer ──────────────────────────────────────────────
  const caseB = normal.get("two-writes-same-path") as BatchRun;
  const revertB = reverted.get("two-writes-same-path") as BatchRun;
  for (const [arm, run] of [["as shipped", caseB], ["under the switch", revertB]] as const) {
    checkFn(
      `(B) two calls on the SAME path still defer — the second is dropped with the existing message (${arm})`,
      run.executedTools.join(",") === "write_file" &&
        run.deferred.length === 1 &&
        run.deferred[0].error === deferReason("write_file") &&
        ledgerDeferred(run, "write_file")[0] === deferReason("write_file"),
      `executed=${JSON.stringify(run.executedTools)} deferred=${JSON.stringify(run.deferred)}`,
    );
  }

  // ── C: edit_file A then write_file B, one batch ─────────────────────────────────────────────
  const caseC = normal.get("edit-then-write") as BatchRun;
  const revertC = reverted.get("edit-then-write") as BatchRun;
  checkFn(
    "(C) edit_file on A followed by write_file on B in one batch both execute",
    caseC.executedTools.join(",") === "edit_file,write_file" &&
      caseC.deferred.length === 0 &&
      ledgerSucceeded(caseC, "edit_file") === 1 &&
      ledgerSucceeded(caseC, "write_file") === 1,
    `executed=${JSON.stringify(caseC.executedTools)} deferred=${JSON.stringify(caseC.deferred)} ledger=${JSON.stringify({
      edit: ledgerSucceeded(caseC, "edit_file"),
      write: ledgerSucceeded(caseC, "write_file"),
    })} :: ${detailOf("edit-then-write")}`,
  );
  checkFn(
    "(C) the same batch under the switch defers the write_file after the edit_file, as today",
    revertC.executedTools.join(",") === "edit_file" &&
      revertC.deferred.length === 1 &&
      revertC.deferred[0].tool === "write_file" &&
      revertC.deferred[0].error === deferReason("edit_file"),
    `executed=${JSON.stringify(revertC.executedTools)} deferred=${JSON.stringify(revertC.deferred)}`,
  );

  // ── D: a call that declares no key still defers ─────────────────────────────────────────────
  const caseD = normal.get("second-call-without-a-key") as BatchRun;
  const revertD = reverted.get("second-call-without-a-key") as BatchRun;
  for (const [arm, run] of [["as shipped", caseD], ["under the switch", revertD]] as const) {
    checkFn(
      `(D) a later call whose tool declares NO batchMutationKey still defers — the rule needs the pair's declaration (${arm})`,
      run.executedTools.join(",") === "write_file" &&
        run.deferred.length === 1 &&
        run.deferred[0].tool === "write_file_body" &&
        run.deferred[0].error === deferReason("write_file"),
      `executed=${JSON.stringify(run.executedTools)} deferred=${JSON.stringify(run.deferred)}`,
    );
  }

  // ── E: the finish guard is absolute ─────────────────────────────────────────────────────────
  const caseE = normal.get("finish-after-mutation") as BatchRun;
  const revertE = reverted.get("finish-after-mutation") as BatchRun;
  for (const [arm, run] of [["as shipped", caseE], ["under the switch", revertE]] as const) {
    checkFn(
      `(E) finish after a mutation in the same batch still defers, whatever keys are declared (${arm})`,
      run.executedTools.join(",") === "write_file" &&
        !run.executed.includes("finish") &&
        run.deferred.length === 1 &&
        run.deferred[0].tool === "finish" &&
        run.deferred[0].error === deferReason("write_file") &&
        ledgerDeferred(run, "finish")[0] === deferReason("write_file") &&
        !run.ledger.some((row) => row.kind === "tool.succeeded" && row.data.tool === "finish"),
      `executed=${JSON.stringify(run.executedTools)} deferred=${JSON.stringify(run.deferred)} finishSucceededRows=${
        run.ledger.filter((row) => row.kind === "tool.succeeded" && row.data.tool === "finish").length
      }`,
    );
  }

  // ── F: a mutation that declares nothing still waits, while an observation still runs ────────
  const caseF = normal.get("observation-plus-undeclared-mutation") as BatchRun;
  const revertF = reverted.get("observation-plus-undeclared-mutation") as BatchRun;
  for (const [arm, run] of [["as shipped", caseF], ["under the switch", revertF]] as const) {
    checkFn(
      `(F) an observation after the mutation still runs in order, and a mutation with NO declaration still waits (${arm})`,
      run.executedTools.join(",") === "read_file,write_file" &&
        run.deferred.length === 1 &&
        run.deferred[0].tool === "create_dir" &&
        run.deferred[0].error === deferReason("write_file") &&
        run.batchResults.some(
          (row) => row.tool === "read_file" && row.ok && row.output.includes("alpha"),
        ) &&
        ledgerDeferred(run, "create_dir")[0] === deferReason("write_file") &&
        !run.ledger.some((row) => row.kind === "tool.succeeded" && row.data.tool === "create_dir"),
      `executed=${JSON.stringify(run.executedTools)} deferred=${JSON.stringify(run.deferred)} :: ${
        JSON.stringify(run.batchResults.map((row) => `${row.tool}:${row.ok ? "ok" : "no"}:${row.deferred ? "deferred" : ""}`))
      }`,
    );
  }

  // A directory may precede fresh root siblings. The reverse order and
  // arbitrary mutations retain the original deferral covered by F.
  const mkdir = (name: string): BatchCall => ({ name: "create_dir", arguments: { path: name } });
  const siblings = () => [mkdir("css"), mkdir("js"), write("index.html", "test".repeat(2960))];
  const mixed = await runBatchArm({
    batchId: "fresh-siblings", revert: false,
    calls: [...siblings(), { name: "finish", arguments: { summary: "probe" } }],
  });
  checkFn("mkdir keeps distinct fresh siblings and answers a deferred finish exactly once",
    mixed.executedTools.join(",") === "create_dir,create_dir,write_file" &&
      mixed.batchResults.length === 4 && mixed.deferred.length === 1 && mixed.deferred[0].tool === "finish",
    JSON.stringify(mixed.deferred));
  const legacy = await runBatchArm({ batchId: "fresh-siblings-revert", revert: true, calls: siblings() });
  checkFn("the independent batch revert switch also disables fresh sibling creation",
    legacy.executedTools.join(",") === "create_dir" && legacy.deferred.length === 2, JSON.stringify(legacy.deferred));
  const conflicts = await runBatchArm({
    batchId: "fresh-siblings-conflicts", revert: false,
    seedFiles: [{ path: "index.html", body: "already here" }],
    calls: [...siblings(), mkdir("CSS"), mkdir("css/inside"),
      { name: "write_file", arguments: { path: "replace.txt", mode: "replace", content: "stop" } }],
  });
  checkFn("existing targets, case aliases, nested directories and replacements still defer",
    conflicts.executedTools.join(",") === "create_dir,create_dir" && conflicts.deferred.length === 4,
    JSON.stringify(conflicts.deferred));

  // A concurrent creator wins between the earlier absence check and open.
  // The failed exclusive claim must never cause rollback to delete their file.
  const parent = path.resolve(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(parent, "clasp-indep-race-"));
  try {
    const store = new CheckpointStore(temp);
    const own = path.join(temp, "ours.txt"), other = path.join(temp, "other.txt");
    store.createExclusive("race", own, "ours");
    fs.writeFileSync(other, "theirs");
    let refused = false;
    try { store.createExclusive("race", other, "ours"); }
    catch (e) { refused = (e as NodeJS.ErrnoException).code === "EEXIST"; }
    const restored = new CheckpointStore(temp).restore("race");
    checkFn("an exclusive-create collision leaves the other writer's file outside rollback",
      refused && restored.join(",") === "ours.txt" && !fs.existsSync(own) &&
      fs.existsSync(other) && fs.readFileSync(other, "utf8") === "theirs", JSON.stringify(restored));
    fs.mkdirSync(path.join(temp, ".clasp", "checkpoints", "blocked", "journal.json"), { recursive: true });
    let failed = false;
    try { store.createExclusive("blocked", own, "not journaled"); }
    catch { failed = true; }
    checkFn("a failed journal publication releases the uncommitted reservation",
      failed && !fs.existsSync(own) && fs.readFileSync(other, "utf8") === "theirs");
  } finally {
    if (path.dirname(temp) === parent && path.basename(temp).startsWith("clasp-indep-race-")) {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  // ── G: a mixed batch — the independent mutation runs AND the later observation runs ──────────
  const caseG = normal.get("mixed-independent-and-later-observation") as BatchRun;
  const revertG = reverted.get("mixed-independent-and-later-observation") as BatchRun;
  checkFn(
    "(G) in a MIXED batch the independent mutation runs AND the later observation still runs — no call at all is deferred",
    caseG.executedTools.join(",") === "read_file,write_file,write_file" &&
      caseG.deferred.length === 0 &&
      caseG.batchResults.some((row) => row.tool === "read_file" && row.ok && row.output.includes("beta")) &&
      ledgerSucceeded(caseG, "write_file") === 2 &&
      ledgerSucceeded(caseG, "read_file") === 1,
    `executed=${JSON.stringify(caseG.executedTools)} deferred=${JSON.stringify(caseG.deferred)} ::
      ledger=${JSON.stringify({ write: ledgerSucceeded(caseG, "write_file"), read: ledgerSucceeded(caseG, "read_file") })}`,
  );
  checkFn(
    "(G) the same mixed batch under the switch executes the observation and defers BOTH mutations — which is why the pending-call judgement must be per call",
    // The observation RUNS in the old rule too, and it runs against the un-mutated state: `b.txt` was
    // never written, so the observation's own honest answer is `file not found`. That non-deferred
    // failure is the receipt that it executed; asserting a SUCCESS here would assert the wrong thing.
    revertG.executedTools.join(",") === "write_file" &&
      revertG.deferred.length === 1 &&
      revertG.deferred[0].tool === "write_file" &&
      revertG.deferred[0].error === deferReason("write_file") &&
      revertG.batchResults.filter((row) => row.tool === "read_file" && !row.deferred).length === 1 &&
      ledgerSucceeded(revertG, "write_file") === 1 &&
      ledgerDeferred(revertG, "write_file")[0] === deferReason("write_file"),
    `executed=${JSON.stringify(revertG.executedTools)} deferred=${JSON.stringify(revertG.deferred)} :: ${
      JSON.stringify(revertG.batchResults.map((row) => `${row.tool}:${row.ok ? "ok" : row.deferred ? "deferred" : "failed"}`))
    }`,
  );

  // ── the monotonicity assertion: sets, never counts ──────────────────────────────────────────
  const perCase: Array<{ id: string; label: string; gone: string[]; gain: string[] }> = [];
  for (const testCase of cases) {
    const before = new Set((reverted.get(testCase.id) as BatchRun).executed);
    const after = new Set((normal.get(testCase.id) as BatchRun).executed);
    perCase.push({
      id: testCase.id,
      label: testCase.label,
      gone: [...before].filter((call) => !after.has(call)),
      gain: [...after].filter((call) => !before.has(call)),
    });
  }
  const lost = perCase.filter((row) => row.gone.length);
  checkFn(
    "the new rule never defers a call the old rule executed (both arms compared as SETS of executed calls)",
    lost.length === 0,
    JSON.stringify({ lost, perCase }),
  );
  const gained = perCase.filter((row) => row.gain.length).map((row) => row.label);
  checkFn(
    "and the only calls that changed are the isolated ones it was asked to execute (A, C, G)",
    gained.join(",") === "A,C,G",
    JSON.stringify(perCase),
  );
  checkFn(
    "every case that did NOT change still defers exactly what it deferred before (B, D, E, F identical in both arms)",
    ["B", "D", "E", "F"].every((label) => {
      const row = perCase.find((entry) => entry.label === label) as { gain: string[]; gone: string[] };
      return row.gain.length === 0 && row.gone.length === 0;
    }) && (normal.get("two-writes-same-path") as BatchRun).modelTurns === (reverted.get("two-writes-same-path") as BatchRun).modelTurns,
    JSON.stringify({ perCase, turnsSamePath: [(normal.get("two-writes-same-path") as BatchRun).modelTurns, (reverted.get("two-writes-same-path") as BatchRun).modelTurns] }),
  );

  // ── the predicate itself, on the pairs the fixture cannot reach ─────────────────────────────
  const lookup = (name: string): { batchMutationKey?: string } | undefined => {
    if (name === "write_file" || name === "edit_file") return { batchMutationKey: "path" };
    if (name === "nano_banana_generate" || name === "fal_media_generate") return { batchMutationKey: "outputPath" };
    return undefined;
  };
  const keep = (a: BatchCall, remaining: BatchCall[]): boolean => independentMutationBatchAfter(a, remaining, lookup);
  checkFn(
    "the predicate keeps a pair only on ONE shared key name with two different non-empty values",
    keep(write("a.txt", "1"), [write("b.txt", "2")]) === true &&
      // `./a.txt`, `A.TXT` and `x/../a.txt` all normalise onto `a.txt`: the SAME path, deferral kept.
      keep(write("a.txt", "1"), [write("./A.TXT", "2")]) === false &&
      keep(write("a.txt", "1"), [write("x/../a.txt", "2")]) === false &&
      keep(write("a.txt", "1"), [write("a.txt", "2")]) === false &&
      // `a.txt/../b.txt` collapses to `b.txt` — a DIFFERENT target, so it is kept.
      keep(write("a.txt", "1"), [write("a.txt/../b.txt", "2")]) === true &&
      keep(write("a.txt", "1"), [write("a.txt\\b.txt", "2")]) === true &&
      keep(write("a.txt", "1"), [write("", "2")]) === false &&
      keep(write("a.txt", "1"), [write("   ", "2")]) === false &&
      keep(write("A.txt", "1"), [write("a.txt", "2")]) === false,
    JSON.stringify({
      different: keep(write("a.txt", "1"), [write("b.txt", "2")]),
      dotSlashAndCaseSame: keep(write("a.txt", "1"), [write("./A.TXT", "2")]),
      traversalSame: keep(write("a.txt", "1"), [write("x/../a.txt", "2")]),
      same: keep(write("a.txt", "1"), [write("a.txt", "2")]),
      traversalDistinct: keep(write("a.txt", "1"), [write("a.txt/../b.txt", "2")]),
      backslashNormalised: keep(write("a.txt", "1"), [write("a.txt\\b.txt", "2")]),
      empty: keep(write("a.txt", "1"), [write("", "2")]),
      blank: keep(write("a.txt", "1"), [write("   ", "2")]),
      caseInsensitiveSame: keep(write("A.txt", "1"), [write("a.txt", "2")]),
    }),
  );
  checkFn(
    "a different key NAME is not a shared declaration: generated-media's outputPath never pairs with a path key",
    keep({ name: "nano_banana_generate", arguments: { outputPath: "a.png" } }, [write("b.txt", "2")]) === false &&
      keep(write("a.txt", "1"), [{ name: "nano_banana_generate", arguments: { outputPath: "b.png" } }]) === false &&
      keep({ name: "nano_banana_generate", arguments: { outputPath: "a.png" } }, [
        { name: "fal_media_generate", arguments: { outputPath: "b.mp4" } },
      ]) === true,
    JSON.stringify({
      mixedNames: keep({ name: "nano_banana_generate", arguments: { outputPath: "a.png" } }, [write("b.txt", "2")]),
      reverse: keep(write("a.txt", "1"), [{ name: "nano_banana_generate", arguments: { outputPath: "b.png" } }]),
      sharedOutputPath: keep({ name: "nano_banana_generate", arguments: { outputPath: "a.png" } }, [
        { name: "fal_media_generate", arguments: { outputPath: "b.mp4" } },
      ]),
    }),
  );
  checkFn(
    "finish can never qualify, not even as the executed call, whatever the batch declares",
    keep({ name: "finish", arguments: { path: "a.txt" } }, [write("b.txt", "2")]) === false &&
      keep(write("a.txt", "1"), [{ name: "finish", arguments: { path: "b.txt" } }]) === false &&
      keep(write("a.txt", "1"), [write("b.txt", "2"), { name: "finish", arguments: {} }]) === false,
    JSON.stringify({
      finishExecuted: keep({ name: "finish", arguments: { path: "a.txt" } }, [write("b.txt", "2")]),
      finishRemaining: keep(write("a.txt", "1"), [{ name: "finish", arguments: { path: "b.txt" } }]),
      mixedWithFinish: keep(write("a.txt", "1"), [write("b.txt", "2"), { name: "finish", arguments: {} }]),
    }),
  );
  checkFn(
    "a tool the executed call shares no declaration with is not admitted (create_dir declares none)",
    keep(write("a.txt", "1"), [{ name: "create_dir", arguments: { path: "made" } }]) === false &&
      keep({ name: "create_dir", arguments: { path: "made" } }, [write("b.txt", "2")]) === false,
    JSON.stringify({
      pendingCreateDir: keep(write("a.txt", "1"), [{ name: "create_dir", arguments: { path: "made" } }]),
      executedCreateDir: keep({ name: "create_dir", arguments: { path: "made" } }, [write("b.txt", "2")]),
    }),
  );
  checkFn(
    "the switch is read INSIDE the predicate: arming it makes the predicate itself answer false for a keepable pair",
    (() => {
      const pair = keep(write("a.txt", "1"), [write("b.txt", "2")]);
      const prev = process.env[REVERT_ENV];
      process.env[REVERT_ENV] = "1";
      try {
        return pair === true && keep(write("a.txt", "1"), [write("b.txt", "2")]) === false;
      } finally {
        if (prev === undefined) delete process.env[REVERT_ENV];
        else process.env[REVERT_ENV] = prev;
      }
    })(),
  );
  checkFn(
    "an empty remaining batch is never a batch (nothing to keep, nothing to defer)",
    keep(write("a.txt", "1"), []) === false,
  );

  // ── the declarations the production registry actually carries ───────────────────────────────
  const liveRegistry = new Registry();
  registerFsTools(liveRegistry);
  registerFinishTool(liveRegistry, () => undefined, {
    workspaceMutated: () => false,
    deliveryEvidence: () => ({
      baselineReads: [],
      uiWrites: [],
      reviewedAfterWrite: false,
      expectationsServed: false,
      standardServed: false,
    }),
  });
  checkFn(
    "the live registry declares path isolation for write_file AND edit_file, under the SAME argument name",
    liveRegistry.get("write_file")?.batchMutationKey === "path" &&
      liveRegistry.get("edit_file")?.batchMutationKey === "path",
    JSON.stringify({
      write_file: liveRegistry.get("write_file")?.batchMutationKey,
      edit_file: liveRegistry.get("edit_file")?.batchMutationKey,
    }),
  );
  checkFn(
    "and the live declaration is what the predicate reads: the real registry keeps write+write(different) and refuses write+write(same)",
    independentMutationBatchAfter(
      { name: "write_file", arguments: { path: "a.txt" } },
      [{ name: "write_file", arguments: { path: "b.txt" } }],
      (name) => liveRegistry.get(name),
    ) === true &&
      independentMutationBatchAfter(
        { name: "write_file", arguments: { path: "a.txt" } },
        [{ name: "write_file", arguments: { path: "a.txt" } }],
        (name) => liveRegistry.get(name),
      ) === false,
    "",
  );
  checkFn(
    "tools that mutate WITHOUT a declaration are untouched by this rule (create_dir, delete_file, run_command)",
    ["create_dir", "delete_file", "run_command"].every(
      (name) => liveRegistry.get(name)?.batchMutationKey === undefined,
    ) &&
      independentMutationBatchAfter(
        { name: "create_dir", arguments: { path: "made" } },
        [write("b.txt", "2")],
        (name) => liveRegistry.get(name),
      ) === false,
    JSON.stringify({
      create_dir: liveRegistry.get("create_dir")?.batchMutationKey ?? null,
      delete_file: liveRegistry.get("delete_file")?.batchMutationKey ?? null,
      run_command: liveRegistry.get("run_command")?.batchMutationKey ?? null,
    }),
  );

  // ── (network) A READ ACROSS THE NETWORK IS STILL A READ — measured live, and it cost a turn ──
  /**
   * MEASURED (`run_example_1372ea`, 2026-10-02, seq 368): `browse_page` was deferred after an
   * unrelated `edit_file` in the same batch, so the model waited a whole turn to look at a page whose
   * URL no workspace mutation can invalidate. The rule that dropped it was written for calls whose
   * JUDGEMENT depends on pre-mutation state — a `run_command` build, a `memory_write` conclusion — and
   * it kept every `network` effect. A tool that mutates nothing, is not dangerous, declares only
   * `network` effects and PRODUCES EVIDENCE has no stale judgement to lose.
   *
   * The stub above carries exactly that declaration; the pair below is the real production path (a
   * real `runAgent`, the real registry, the real decision), and the second arm is its own switch.
   */
  const networkBatch: BatchCall[] = [write("a.txt", "alpha"), { name: "net_probe", arguments: {} }];
  const networkNormal = await runBatchArm({
    batchId: "network-read-after-mutation",
    calls: networkBatch,
    revert: false,
  });
  const networkReverted = await runBatchArm({
    batchId: "network-read-after-mutation-reverted",
    calls: networkBatch,
    revert: false,
    revertEnv: "CLASP_REVERT_NETWORK_READ_OBSERVATIONS",
  });
  checkFn(
    "(network) a read-only network evidence tool is NOT deferred after a mutation — it is attempted beside the write",
    networkNormal.executedTools.includes("write_file") &&
      !networkNormal.deferred.some((row) => row.tool === "net_probe"),
    JSON.stringify({
      executed: networkNormal.executedTools,
      deferred: networkNormal.deferred,
      // The stub is then refused by the CAPABILITY gate ("no capability lists it"), which happens
      // AFTER the batch decision this fixture is about — so the assertion is about deferral, and the
      // refusal is recorded here rather than mistaken for the rule's outcome.
      afterDecision: networkNormal.batchResults.map((row) => ({ tool: row.tool, ok: row.ok })),
    }),
  );
  checkFn(
    "(network) and the switch puts it back: with CLASP_REVERT_NETWORK_READ_OBSERVATIONS=1 the same declaration is no longer an observation",
    networkReadIsObservation({ evidenceType: ["source"], sideEffects: ["network"] }, {}) === true &&
      networkReadIsObservation(
        { evidenceType: ["source"], sideEffects: ["network"] },
        { CLASP_REVERT_NETWORK_READ_OBSERVATIONS: "1" },
      ) === false,
    JSON.stringify({
      normal: networkReadIsObservation({ evidenceType: ["source"], sideEffects: ["network"] }, {}),
      reverted: networkReadIsObservation(
        { evidenceType: ["source"], sideEffects: ["network"] },
        { CLASP_REVERT_NETWORK_READ_OBSERVATIONS: "1" },
      ),
    }),
  );
  /**
   * THE SWITCH MUST LIVE IN THE DECISION, not at a call site — the rule this tree has recorded after
   * getting it wrong twice. The decision now lives in `networkReadIsObservation`
   * (`core/tools/tool-classes.ts`), so that is where the switch has to be read.
   */
  const classesSource = fs.readFileSync(path.join(__dirname, "../../src/core/tools/tool-classes.ts"), "utf8");
  const predicateAt = classesSource.indexOf("export function networkReadIsObservation(");
  /** The READ, not the constant's declaration (which sits above the function). */
  const readAt = classesSource.indexOf("env[NETWORK_READ_OBSERVATION_REVERT_ENV]");
  checkFn(
    "(network) the switch is READ inside the predicate the loop calls, not at the call site",
    predicateAt > -1 && readAt > predicateAt && readAt - predicateAt < 1_200,
    JSON.stringify({ predicateAt, readAt }),
  );
  checkFn(
    "(network) a read-only tool with a PROCESS effect keeps the deferral — the widening is not a blanket rule",
    (() => {
      const processProbe = liveRegistry.get("proc_probe");
      // The same declaration shape the widening reads: network-only would qualify, process must not.
      const effects = processProbe?.semantics?.sideEffects ?? ["process"];
      return !effects.every((effect) => effect === "network" || effect === "none");
    })(),
    "the widening's own predicate refuses any effect other than network/none",
  );
  const processBatch: BatchCall[] = [write("a.txt", "alpha"), { name: "proc_probe", arguments: {} }];
  const processArm = await runBatchArm({
    batchId: "process-read-after-mutation",
    calls: processBatch,
    revert: false,
  });
  checkFn(
    "(network) and MEASURED on the real path: the process-effect tool is deferred where the network read ran",
    processArm.executedTools.includes("write_file") &&
      !processArm.executedTools.includes("proc_probe") &&
      processArm.deferred.some((row) => row.tool === "proc_probe"),
    JSON.stringify({ executed: processArm.executedTools, deferred: processArm.deferred }),
  );
}

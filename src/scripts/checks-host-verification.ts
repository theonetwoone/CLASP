// Host verification checks — the project's own check gates a mutating finish.
//
// Fixtures are REAL temp projects with a real, fast, deterministic command
// (`npm test` → `node check.js`), so nothing here asserts wording alone:
//   passing project  → exits 0 and prints FIXTURE-CHECK-PASSED
//   failing project  → exits 1 and prints FIXTURE-CHECK-FAILED-42
//   hanging project  → never exits (bounded by the verification timeout)
//   noisy project    → prints far more output than the tail cap
//   bare project     → no detectable project command at all
// Every fixture's check script appends to its own ran.log, so "the check did not
// run at all" is a mechanical fact on disk, not an inference from wording.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { registerFinishTool, type FinishArgs } from "../core/agent/finish";
import {
  HOST_VERIFICATION_UNVERIFIED_MARKER,
  verifyWorkspace,
} from "../core/agent/host-verification";
import { runAgent } from "../core/agent/loop";
import { loadConfig } from "../core/config";
import { Emitter, type EngineEvent } from "../core/events";
import { MockProvider } from "../core/providers/mock";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerFsTools } from "../core/tools/fs";
import { Registry, type ToolContext, type ToolResult } from "../core/tools/registry";

/** Injected by the standalone runner; declared locally on purpose. */
type HostVerificationCheckFn = (name: string, ok?: boolean, detail?: string) => void;
/** The stricter shape the smoke harness declares (required `ok`). */
type StrictHostVerificationCheckFn = (name: string, ok: boolean, detail?: string) => void;

const DEFAULT_SUMMARY =
  "Delivered the requested artifact in this workspace and recorded what proves it.";
const DISPATCH_BOUND_MS = 30_000;
const HANGING_CHECK_TIMEOUT_MS = 1_500;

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

type FixtureKind = "passing" | "failing" | "hanging" | "noisy" | "bare";

interface Fixture {
  kind: FixtureKind;
  root: string;
  runId: string;
  /** Absolute path of the marker the fixture's own check appends to. */
  ranLog: string;
  /** Mechanical proof the project's command really executed. */
  ran(): boolean;
}

function fixtureRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-host-verification-${tag}-`));
}

function cleanup(root: string): void {
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) return;
  if (!path.basename(resolved).startsWith("clasp-host-verification-")) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

function scriptBody(kind: FixtureKind): string {
  const header = [
    'const fs = require("fs");',
    'const path = require("path");',
    'fs.appendFileSync(path.join(__dirname, "ran.log"), "ran\\n");',
  ];
  if (kind === "passing") {
    return [...header, 'console.log("FIXTURE-CHECK-PASSED");', "process.exit(0);"].join("\n");
  }
  if (kind === "failing") {
    return [
      ...header,
      'console.log("FIXTURE-CHECK-FAILED-42");',
      'console.error("fixture assertion: expected 2, received 1");',
      "process.exit(1);",
    ].join("\n");
  }
  if (kind === "hanging") {
    return [
      ...header,
      'console.log("FIXTURE-CHECK-HANGING");',
      "setInterval(() => undefined, 1000);",
    ].join("\n");
  }
  return [
    ...header,
    "for (let i = 0; i < 200; i += 1) console.log(`FIXTURE-NOISE-${i} ${'x'.repeat(40)}`);",
    "process.exit(0);",
  ].join("\n");
}

/** A real, fast, deterministic mini-project plus the run's delivered file. */
function makeFixture(kind: FixtureKind, tag: string): Fixture {
  const root = fixtureRoot(tag);
  const ranLog = path.join(root, "ran.log");
  if (kind !== "bare") {
    fs.writeFileSync(path.join(root, "check.js"), `${scriptBody(kind)}\n`, "utf8");
    fs.writeFileSync(
      path.join(root, "package.json"),
      `${JSON.stringify(
        {
          name: `clasp-host-verification-${kind}`,
          version: "1.0.0",
          private: true,
          scripts: { test: "node check.js" },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  // The delivery a mutating run produced in this workspace.
  fs.writeFileSync(path.join(root, "delivered.txt"), "fixture delivery\n", "utf8");
  return { kind, root, runId: `run_host_verification_${tag}`, ranLog, ran: () => fs.existsSync(ranLog) };
}

interface FinishDispatch {
  result: ToolResult;
  /** True once the tool called onFinish — the loop's terminal signal. */
  accepted: boolean;
  finishArgs: FinishArgs | null;
  /** Wall clock of the dispatch, to prove the check is bounded. */
  elapsedMs: number;
}

/**
 * One run's finish tool: a single registration, so per-run denial ceilings
 * behave exactly as they do in the loop (several finish attempts, one closure).
 */
interface FinishHarness {
  dispatch(args?: { summary?: string; noWorkspaceChange?: boolean }): Promise<FinishDispatch>;
}

function makeFinishHarness(opts: {
  root: string;
  runId: string;
  workspaceMutated: boolean;
  hostVerificationEnabled?: boolean;
  hostVerificationTimeoutMs?: number;
}): FinishHarness {
  const registry = new Registry();
  let accepted = false;
  let finishArgs: FinishArgs | null = null;
  registerFinishTool(
    registry,
    (args) => {
      accepted = true;
      finishArgs = args;
    },
    {
      workspaceMutated: () => opts.workspaceMutated,
      ...(opts.hostVerificationEnabled === undefined
        ? {}
        : { hostVerificationEnabled: opts.hostVerificationEnabled }),
      ...(opts.hostVerificationTimeoutMs === undefined
        ? {}
        : { hostVerificationTimeoutMs: opts.hostVerificationTimeoutMs }),
    },
  );
  const ctx: ToolContext = {
    root: opts.root,
    runId: opts.runId,
    approval: async () => "allow",
    checkpoints: new CheckpointStore(opts.root),
  };
  return {
    async dispatch(args) {
      const started = Date.now();
      const result = await within(
        registry.dispatch(
          "finish",
          {
            summary: args?.summary ?? DEFAULT_SUMMARY,
            ...(args?.noWorkspaceChange ? { noWorkspaceChange: true } : {}),
          },
          ctx,
        ),
        DISPATCH_BOUND_MS,
        "finish dispatch",
      );
      return { result, accepted, finishArgs, elapsedMs: Date.now() - started };
    },
  };
}

/** Drive one `finish` call through the real tool + registry. */
async function dispatchFinish(opts: {
  root: string;
  runId: string;
  workspaceMutated: boolean;
  summary?: string;
  noWorkspaceChange?: boolean;
  hostVerificationEnabled?: boolean;
  hostVerificationTimeoutMs?: number;
}): Promise<FinishDispatch> {
  const harness = makeFinishHarness(opts);
  return harness.dispatch({
    ...(opts.summary === undefined ? {} : { summary: opts.summary }),
    ...(opts.noWorkspaceChange === undefined ? {} : { noWorkspaceChange: opts.noWorkspaceChange }),
  });
}

function verificationData(dispatch: FinishDispatch): Record<string, unknown> {
  const data = (dispatch.result.data || {}) as Record<string, unknown>;
  return (data.hostVerification || {}) as Record<string, unknown>;
}

function firstCommand(dispatch: FinishDispatch): Record<string, unknown> {
  const commands = verificationData(dispatch).commands;
  return Array.isArray(commands) && commands.length
    ? (commands[0] as Record<string, unknown>)
    : {};
}

function ledgerEvents(fixture: Fixture): Array<{ kind: string; data: Record<string, unknown> }> {
  return ledgerEventsFor(fixture.root, fixture.runId);
}

function ledgerEventsFor(
  root: string,
  runId: string,
): Array<{ kind: string; data: Record<string, unknown> }> {
  const file = path.join(root, ".clasp", "runs", runId, "ledger.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; data?: Record<string, unknown> })
    .map((event) => ({ kind: event.kind, data: event.data || {} }));
}

function verificationReceipts(
  events: Array<{ kind: string; data: Record<string, unknown> }>,
): Array<Record<string, unknown>> {
  return events
    .filter((event) => event.kind === "evidence.recorded" && event.data.kind === "host-verification")
    .map((event) => event.data);
}

// ---- end-to-end: the gate inside a real runAgent loop ----------------------

const LOOP_TASK =
  "Write out/delivery.txt with the delivered artifact, then declare the run complete.";
const LOOP_SUMMARY =
  "Wrote out/delivery.txt with the delivered artifact and recorded what proves it.";
const LOOP_DELIVERY = "out/delivery.txt";
const LOOP_BOUND_MS = 60_000;

interface LoopRunOutcome {
  stopReason: string;
  summary: string;
  /** Model-facing output of every finish call, in order (from the event stream). */
  finishOutputs: string[];
  /** host-verification receipts written to this run's ledger. */
  receipts: Array<Record<string, unknown>>;
  deliveryOnDisk: boolean;
}

/** One real run: deliver a file, then finish (repeatedly if denied). */
async function driveLoop(fixture: Fixture): Promise<LoopRunOutcome> {
  const provider = new MockProvider(
    [
      {
        // First model turn: deliver a real file so the run mutated the workspace.
        match: (_message, all) => !all.some((entry) => entry.role === "tool"),
        reply: {
          toolCalls: [
            {
              name: "write_file",
              arguments: {
                path: LOOP_DELIVERY,
                content: "delivered artifact for the host-verification loop check\n",
              },
            },
          ],
        },
      },
    ],
    // Every later turn: declare the run complete.
    { toolCalls: [{ name: "finish", arguments: { summary: LOOP_SUMMARY } }] },
  );
  const events: EngineEvent[] = [];
  const emitter = new Emitter();
  emitter.on((event) => events.push(event));
  const registry = new Registry();
  registerFsTools(registry);
  const run = await within(
    runAgent({
      task: LOOP_TASK,
      projectRoot: fixture.root,
      provider,
      registry,
      config: loadConfig(fixture.root),
      systemPrompt: "",
      approval: async () => "allow",
      emitter,
      maxIterations: 6,
      intentClarify: "off",
      brainJudgment: "off",
      researchStance: "off",
    }),
    LOOP_BOUND_MS,
    "runAgent (host verification)",
  );
  return {
    stopReason: String(run.stopReason),
    summary: String(run.summary || ""),
    finishOutputs: events
      .filter((event) => event.type === "tool_result" && event.data.tool === "finish")
      .map((event) => String(event.data.output || "")),
    receipts: verificationReceipts(ledgerEventsFor(fixture.root, run.runId)),
    deliveryOnDisk: fs.existsSync(path.join(fixture.root, LOOP_DELIVERY)),
  };
}

function memo<T>(work: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    cached ??= work();
    return cached;
  };
}

async function report(
  checkFn: StrictHostVerificationCheckFn,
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

// Two overloads keep the wiring safe: the locally declared `ok?` sink is the
// documented shape, while the strict signature matches the existing smoke
// harness's check function (required `ok`). Every call site passes a real
// boolean, so either wiring compiles and behaves identically.
export async function runHostVerificationCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void>;
export async function runHostVerificationCheck(
  checkFn: (name: string, ok?: boolean, detail?: string) => void,
): Promise<void>;
export async function runHostVerificationCheck(checkFn: StrictHostVerificationCheckFn): Promise<void> {
  // A fixture per scenario. Roots are removed in `finally`, so a failing
  // assertion cannot leak temp projects.
  const fixtures: Fixture[] = [];
  const fixture = (kind: FixtureKind, tag: string): Fixture => {
    const made = makeFixture(kind, tag);
    fixtures.push(made);
    return made;
  };

  const passing = fixture("passing", "passing");
  const failing = fixture("failing", "failing");
  const ceiling = fixture("failing", "ceiling");
  const hanging = fixture("hanging", "hanging");
  const bare = fixture("bare", "bare");
  const disabled = fixture("passing", "disabled");
  const readOnly = fixture("passing", "readonly");
  const unit = fixture("passing", "unit");
  const noisy = fixture("noisy", "noisy");
  const loopBare = fixture("bare", "loop-bare");
  const loopFailing = fixture("failing", "loop-failing");

  try {
    // ---- a passing check lets the finish through, with a receipt ----------
    const passingRun = memo(() =>
      dispatchFinish({ root: passing.root, runId: passing.runId, workspaceMutated: true }),
    );

    await report(
      checkFn,
      "host verification: a passing project check lets the finish through with the command and exit code",
      async () => {
        const run = await passingRun();
        const data = verificationData(run);
        const command = firstCommand(run);
        return {
          ok:
            run.accepted === true &&
            run.result.ok === true &&
            run.finishArgs?.blocked !== true &&
            /run finished/.test(String(run.result.output)) &&
            data.ran === true &&
            data.ok === true &&
            data.verified === true &&
            command.command === "npm test" &&
            command.exitCode === 0 &&
            command.timedOut === false &&
            command.cwd === path.resolve(passing.root) &&
            typeof command.durationMs === "number" &&
            String(command.outputTail).includes("FIXTURE-CHECK-PASSED") &&
            passing.ran() === true,
          detail: JSON.stringify({
            accepted: run.accepted,
            output: String(run.result.output).slice(0, 200),
            data,
          }),
        };
      },
    );

    await report(
      checkFn,
      "host verification: the run ledger keeps the project check receipt",
      async () => {
        await passingRun();
        const receipts = verificationReceipts(ledgerEvents(passing));
        const receipt = receipts[receipts.length - 1] || {};
        const commands = receipt.commands as Array<Record<string, unknown>> | undefined;
        const command = commands?.[0] || {};
        return {
          ok:
            receipts.length >= 1 &&
            receipt.ran === true &&
            receipt.ok === true &&
            receipt.verified === true &&
            typeof receipt.startedAt === "string" &&
            typeof receipt.finishedAt === "string" &&
            command.command === "npm test" &&
            command.exitCode === 0 &&
            String(command.outputTail).includes("FIXTURE-CHECK-PASSED"),
          detail: JSON.stringify(receipts.slice(-1)),
        };
      },
    );

    // ---- a failing check denies the finish, naming the evidence ------------
    await report(
      checkFn,
      "host verification: a failing project check denies the finish with the command and its output tail",
      async () => {
        const run = await dispatchFinish({
          root: failing.root,
          runId: failing.runId,
          workspaceMutated: true,
        });
        const output = String(run.result.output);
        const data = run.result.data || {};
        const command = firstCommand(run);
        return {
          ok:
            run.accepted === false &&
            run.finishArgs === null &&
            /finish not accepted yet:/.test(output) &&
            output.includes("npm test") &&
            /exit code 1/.test(output) &&
            output.includes("FIXTURE-CHECK-FAILED-42") &&
            data.hostVerificationDenied === true &&
            command.ran !== false &&
            (verificationData(run).ran as boolean) === true &&
            (verificationData(run).ok as boolean) === false &&
            command.exitCode === 1,
          detail: output.slice(0, 400),
        };
      },
    );

    // ---- a read-only run never starts the check ---------------------------
    await report(
      checkFn,
      "host verification: a read-only run never starts the project check",
      async () => {
        const run = await dispatchFinish({
          root: readOnly.root,
          runId: readOnly.runId,
          workspaceMutated: false,
          noWorkspaceChange: true,
        });
        const data = verificationData(run);
        return {
          ok:
            run.accepted === true &&
            data.ran === false &&
            data.reason === "nothing mutated" &&
            data.verified === false &&
            readOnly.ran() === false,
          detail: JSON.stringify({
            accepted: run.accepted,
            reason: data.reason,
            ranLog: readOnly.ran(),
            output: String(run.result.output).slice(0, 160),
          }),
        };
      },
    );

    // ---- nothing detected is reported, never a verified pass --------------
    await report(
      checkFn,
      "host verification: no project check available is reported, never passed off as verified",
      async () => {
        const run = await dispatchFinish({
          root: bare.root,
          runId: bare.runId,
          workspaceMutated: true,
        });
        const output = String(run.result.output);
        const data = verificationData(run);
        const raw = run.result.data || {};
        return {
          ok:
            run.accepted === true &&
            output.includes(HOST_VERIFICATION_UNVERIFIED_MARKER) &&
            /unverified: no project check available/.test(output) &&
            data.ran === false &&
            data.reason === "no project command detected" &&
            data.verified === false &&
            typeof raw.hostVerificationUnverified === "string" &&
            String(raw.hostVerificationUnverified).includes("no project check available") &&
            raw.hostVerificationVerified !== true,
          detail: JSON.stringify({ output: output.slice(0, 200), data }),
        };
      },
    );

    // ---- a hanging check is bounded, reported, and never hangs the run ----
    await report(
      checkFn,
      "host verification: a hanging project check times out, is reported, and never hangs the run",
      async () => {
        const run = await dispatchFinish({
          root: hanging.root,
          runId: hanging.runId,
          workspaceMutated: true,
          hostVerificationTimeoutMs: HANGING_CHECK_TIMEOUT_MS,
        });
        const output = String(run.result.output);
        const command = firstCommand(run);
        return {
          ok:
            // Bounded: a hanging command must never hang the run.
            run.elapsedMs < 20_000 &&
            run.accepted === false &&
            run.finishArgs === null &&
            /timed out after \d+s/.test(output) &&
            output.includes("npm test") &&
            (verificationData(run).ran as boolean) === true &&
            command.timedOut === true &&
            command.ok === false &&
            // The receipt never claims a successful exit for a killed command.
            command.exitCode !== 0,
          detail: JSON.stringify({
            elapsedMs: run.elapsedMs,
            output: output.slice(0, 300),
            command,
          }),
        };
      },
    );

    // ---- the deny ceiling closes the loop as blocked/unverified -----------
    await report(
      checkFn,
      "host verification: the deny ceiling stops the loop and closes the run blocked and unverified",
      async () => {
        // One run, several finish attempts: the deny ceiling is per-run state.
        const harness = makeFinishHarness({
          root: ceiling.root,
          runId: ceiling.runId,
          workspaceMutated: true,
        });
        const first = await harness.dispatch();
        const second = await harness.dispatch();
        const output = String(second.result.output);
        const data = second.result.data || {};
        return {
          ok:
            // Attempt 1: corrective, the model gets a real chance to fix it.
            first.accepted === false &&
            first.finishArgs === null &&
            /finish not accepted yet:/.test(String(first.result.output)) &&
            /exit code 1/.test(String(first.result.output)) &&
            // Attempt 2: the same failure repeats → one terminal close-out.
            second.accepted === true &&
            second.finishArgs?.blocked === true &&
            data.blocked === true &&
            data.hostVerificationExhausted === true &&
            data.unverifiedDelivery === true &&
            /UNVERIFIED DELIVERY/.test(output) &&
            output.includes("npm test") &&
            /exit code 1/.test(output) &&
            output.includes("FIXTURE-CHECK-FAILED-42") &&
            output.includes(DEFAULT_SUMMARY) &&
            second.finishArgs?.summary === output,
          detail: JSON.stringify({
            first: String(first.result.output).slice(0, 120),
            second: output.slice(0, 300),
            accepted: second.accepted,
            blocked: data.blocked,
          }),
        };
      },
    );

    // ---- policy off is reported, never a silent pass ----------------------
    await report(
      checkFn,
      "host verification: disabled by policy is reported as unverified, not silently passed",
      async () => {
        const run = await dispatchFinish({
          root: disabled.root,
          runId: disabled.runId,
          workspaceMutated: true,
          hostVerificationEnabled: false,
        });
        const output = String(run.result.output);
        const data = verificationData(run);
        return {
          ok:
            run.accepted === true &&
            data.ran === false &&
            data.reason === "disabled by policy" &&
            data.verified === false &&
            output.includes(HOST_VERIFICATION_UNVERIFIED_MARKER) &&
            disabled.ran() === false,
          detail: JSON.stringify({ output: output.slice(0, 200), data, ranLog: disabled.ran() }),
        };
      },
    );

    // ---- the runner itself: mutation gate, budget, detection, bounds ------
    await report(
      checkFn,
      "host verification: an empty changedPaths list is skipped as nothing mutated",
      async () => {
        const result = await verifyWorkspace({
          root: unit.root,
          runId: "run_unit_only_mutated",
          onlyIfMutated: true,
          changedPaths: [],
        });
        return {
          ok:
            result.ran === false &&
            result.verified === false &&
            result.reason === "nothing mutated" &&
            result.commands.length === 0 &&
            unit.ran() === false,
          detail: JSON.stringify({ reason: result.reason, reasonText: result.reasonText, ran: unit.ran() }),
        };
      },
    );

    await report(
      checkFn,
      "host verification: no budget and an aborted run are reported as no time left, and nothing runs",
      async () => {
        const noBudget = await verifyWorkspace({
          root: unit.root,
          runId: "run_unit_no_budget",
          timeoutMs: 0,
        });
        const aborted = await verifyWorkspace({
          root: unit.root,
          runId: "run_unit_aborted",
          signal: AbortSignal.abort(),
        });
        return {
          ok:
            noBudget.ran === false &&
            noBudget.reason === "no time left" &&
            aborted.ran === false &&
            aborted.reason === "no time left" &&
            unit.ran() === false,
          detail: JSON.stringify({
            noBudget: noBudget.reasonText,
            aborted: aborted.reasonText,
            ran: unit.ran(),
          }),
        };
      },
    );

    await report(
      checkFn,
      "host verification: a mutated workspace runs the project's own detected command",
      async () => {
        const result = await verifyWorkspace({
          root: unit.root,
          runId: "run_unit_mutated",
          onlyIfMutated: true,
          changedPaths: ["delivered.txt"],
          timeoutMs: 60_000,
        });
        return {
          ok:
            result.ran === true &&
            result.ok === true &&
            result.verified === true &&
            result.commands.length === 1 &&
            result.commands[0].command === "npm test" &&
            result.commands[0].exitCode === 0 &&
            result.commands[0].cwd === path.resolve(unit.root) &&
            result.commands[0].outputTail.includes("FIXTURE-CHECK-PASSED") &&
            result.changedPaths?.includes("delivered.txt") === true &&
            unit.ran() === true,
          detail: JSON.stringify({ reasonText: result.reasonText, commands: result.commands }),
        };
      },
    );

    await report(
      checkFn,
      "host verification: command output is capped to a bounded tail",
      async () => {
        const result = await verifyWorkspace({
          root: noisy.root,
          runId: "run_unit_noisy",
          onlyIfMutated: true,
          changedPaths: ["delivered.txt"],
          timeoutMs: 60_000,
        });
        const command = result.commands[0];
        return {
          ok:
            result.ran === true &&
            result.ok === true &&
            !!command &&
            command.outputChars > 2_000 &&
            command.outputTail.length < 1_500 &&
            command.outputTail.includes("chars omitted"),
          detail: JSON.stringify({
            outputChars: command?.outputChars,
            tailChars: command?.outputTail.length,
          }),
        };
      },
    );

    // ---- the gate inside a real runAgent loop -----------------------------
    const loopBareRun = memo(() => driveLoop(loopBare));
    const loopFailingRun = memo(() => driveLoop(loopFailing));

    await report(
      checkFn,
      "host verification: a real run with no project check finishes, keeps its summary, and records the skip",
      async () => {
        const run = await loopBareRun();
        const receipt = run.receipts[run.receipts.length - 1] || {};
        const finishOutput = run.finishOutputs[0] || "";
        return {
          ok:
            run.stopReason === "finished" &&
            run.summary === LOOP_SUMMARY &&
            run.deliveryOnDisk === true &&
            run.receipts.length >= 1 &&
            receipt.ran === false &&
            receipt.reason === "no project command detected" &&
            finishOutput.includes(HOST_VERIFICATION_UNVERIFIED_MARKER),
          detail: JSON.stringify({
            stopReason: run.stopReason,
            summary: run.summary.slice(0, 120),
            receipts: run.receipts.length,
            finishOutput: finishOutput.slice(0, 200),
          }),
        };
      },
    );

    await report(
      checkFn,
      "host verification: a real run against a failing project check continues, then closes blocked and unverified",
      async () => {
        const run = await loopFailingRun();
        const secondCommands =
          (run.receipts[1]?.commands as Array<Record<string, unknown>> | undefined) || [];
        return {
          ok:
            run.stopReason === "incomplete" &&
            /^UNVERIFIED DELIVERY/.test(run.summary) &&
            run.summary.includes(LOOP_SUMMARY) &&
            run.deliveryOnDisk === true &&
            // The model got a real chance to fix it: the first finish was denied,
            // the loop continued, and only the repeated failure ended the run.
            run.finishOutputs.length === 2 &&
            /finish not accepted yet:/.test(run.finishOutputs[0]) &&
            run.finishOutputs[0].includes("npm test") &&
            /exit code 1/.test(run.finishOutputs[0]) &&
            run.receipts.length === 2 &&
            run.receipts.every((receipt) => receipt.ok === false) &&
            secondCommands[0]?.exitCode === 1,
          detail: JSON.stringify({
            stopReason: run.stopReason,
            finishCalls: run.finishOutputs.length,
            receipts: run.receipts.length,
            summary: run.summary.slice(0, 160),
          }),
        };
      },
    );
  } finally {
    for (const made of fixtures) cleanup(made.root);
  }
}

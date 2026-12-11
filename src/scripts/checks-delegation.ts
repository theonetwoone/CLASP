// Delegated-package checks — the transport and the package bar, driven by the
// failure they were written from.
//
// WHY THIS MODULE EXISTS
//
// `run_mukzppg6_9pfm66` (NORDFIX.dk redesign, uncapped parent run, 2026-09-28) is the
// measured failure every check here names:
//
//  1. All five analyze packages inherited the PARENT'S delivery bar. Their task text
//     quotes the parent's redesign ask as labelled context, the delivery detectors read
//     the whole text, and `requiresWorkspaceDelivery` therefore came back true for a role
//     whose registry denies `write_file`/`edit_file`/`create_dir`. `_pkg1` and `_pkg5`
//     completed their per-unit results, called finish with noWorkspaceChange=true (the bar
//     engine-session's own package rules state) and were refused with "write_file a new or
//     fully rewritten page". Each then spent its remaining allowance and stopped on
//     `budget` with the criterion unclosed, so every batch returned ok:false.
//
//  2. A second `delegate_tasks` call in the same run reused the first call's run
//     directories (`${runId}_pkg${index}`), and a run's `original.txt` is append-once, so
//     batch 2 lost packages 1-3 to "run input conflict: original input preserved" and batch
//     3 lost all five. Delegation was unsatisfiable after its first attempt.
//
//  3. The allowance a package was given was reported as "1/N of the run" even when it was
//     derived from the package's own units and the run had no cap at all. The parent read
//     that as the run's budget, recorded "the run token budget already stopped three
//     delegated packages … fan-out is not available", and checkpointed the run incomplete
//     after ~408k uncapped tokens.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  isFreshBuildAsk,
  isOpenUiAsk,
  isRevisionAsk,
  requiresWorkspaceDelivery,
  WORKSPACE_DELIVERY_REQUIRED_MESSAGE,
  type DeliveryEvidence,
} from "../core/agent/delivery-gate";
import { runAgent, tokenBudgetRefusal, promptUncertaintyReserve } from "../core/agent/loop";
import { registerFinishTool, type FinishArgs } from "../core/agent/finish";
import { persistTaskInput } from "../core/agent/task-input";
import {
  applyTaskCompletionVerdict,
  fallbackTaskRunContract,
} from "../core/agent/task-controller";
import { loadConfig } from "../core/config";
import { Emitter, type EngineEvent } from "../core/events";
import { MockProvider } from "../core/providers/mock";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerDelegateTools } from "../core/tools/delegate";
import { registerFsTools } from "../core/tools/fs";
import { Registry, type DelegatedTaskResult, type ToolResult } from "../core/tools/registry";
import {
  DELEGATE_CHILD_MAX_TOKENS,
  DELEGATE_CHILD_MIN_TOKENS,
  DELEGATE_CHILD_CONCLUSION_RESERVE,
  delegateChildBudget,
  delegatedChildRunId,
  delegatedDilutionNote,
} from "../main/engine-session";
import { isDelegatableFileUnit } from "../core/agent/reflection-payload";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const RUN_BOUND_MS = 60_000;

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
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-delegation-${tag}-`));
}

function cleanup(root: string): void {
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) return;
  if (!path.basename(resolved).startsWith("clasp-delegation-")) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

/**
 * A delegated analyze package's own dispatch text, condensed from the recorded
 * `run_mukzppg6_9pfm66_pkg1` input: its goal, then the parent's evidence requirement
 * quoted verbatim under the label engine-session writes. The wording that trips the
 * delivery detectors ("Awwwards/editorial-brutalist reference findings", "rewrite
 * proposals for HeroSection", "the redesign: a many-section interactive build") is the
 * recorded text, not an invention — the first check fails if the fixture stops tripping
 * the gate, so it cannot rot into a test of nothing.
 */
const ANALYZE_PACKAGE_TASK = [
  "Analyze the inspected units README.md for criterion C1. Acceptance bar: one result per unit " +
    "for exactly those 1 unit — each naming its unit and citing its own observed evidence — and the " +
    "package is complete when every one of them has its own result; a single summary covering several " +
    "units does not satisfy it, and units outside this scope belong to other packages.",
  "Package context:\nPARENT-LEVEL CONTEXT — NOT THIS PACKAGE'S ACCEPTANCE BAR. Everything below " +
    "describes the parent's own deliverable across all 7 inspected units, which the parent assembles " +
    "from every package; it concerns the units named in the goal only where they are named. Parent's " +
    "evidence requirement, verbatim: Per-unit results returned to this context: (a) " +
    "Awwwards/editorial-brutalist reference findings with cited sites and the interaction patterns " +
    "worth adapting; (b) implementations or rewrite proposals for HeroSection + hero shader, " +
    "ProblemSection, CapabilitiesSection, PortfolioSection, ContactSection/CTA, and EN locale parity — " +
    "each accompanied by the source file touched and a note on which real NordFix fact justifies the " +
    "interaction. Why the parent routed this work to fresh child contexts: the redesign: a " +
    "many-section interactive build over independent component scopes plus independent Awwwards " +
    "reference research. Parent decision target: nordfix.",
].join("\n\n");

/** The fixture text is the run's own package input; this asserts it still bites. */
const PACKAGE_TASK_TEXT = "Analyze the inspected units README.md for criterion C1.";

/** The flags loop.ts computes for a run that is NOT a read-only analyze package. */
interface DeliveryFlags {
  taskText: string;
  freshBuildAsk: boolean;
  openUiAsk: boolean;
  revisionAsk: boolean;
  attachmentComposeAsk: boolean;
  cloneFromReference: boolean;
}

function deliveryFlagsFor(taskText: string): DeliveryFlags {
  return {
    taskText,
    freshBuildAsk: isFreshBuildAsk(taskText),
    openUiAsk: isOpenUiAsk(taskText),
    revisionAsk: isRevisionAsk(taskText),
    attachmentComposeAsk: false,
    cloneFromReference: false,
  };
}

interface ObserveRun {
  stopReason: string;
  /** True when the workspace-delivery refusal reached the transcript. */
  sawDeliveryRefusal: boolean;
  finishAccepted: boolean;
}

/**
 * Drive one real runAgent pass and observe how finish was treated. The registry is the
 * shape a delegated analyze package gets — read tools only — and the run records one real
 * observation first, so the completion authority has evidence to judge.
 */
async function observeRun(opts: {
  tag: string;
  delegatedRole?: "analyze" | "implement";
}): Promise<ObserveRun> {
  const root = tempRoot(opts.tag);
  fs.writeFileSync(path.join(root, "README.md"), "# fixture\n\nObserved unit text.\n");
  const provider = new MockProvider(
    [
      {
        // First model turn: make one real observation, exactly as the live package did.
        match: (_message, all) => !all.some((entry) => entry.role === "tool"),
        reply: {
          toolCalls: [{ name: "read_files", arguments: { paths: ["README.md"] } }],
        },
      },
    ],
    {
      toolCalls: [
        {
          name: "finish",
          arguments: {
            summary:
              "README.md (3 lines): read in full. Its own text — `# fixture` and `Observed unit " +
              "text.` — is the package's per-unit result for this scope.",
            noWorkspaceChange: true,
          },
        },
      ],
    },
  );
  const events: EngineEvent[] = [];
  const emitter = new Emitter();
  emitter.on((event) => events.push(event));
  try {
    const run = await within(
      runAgent({
        task: ANALYZE_PACKAGE_TASK,
        projectRoot: root,
        provider,
        registry: (() => {
          const registry = new Registry();
          registerFsTools(registry);
          // A delegated analyze package's schema has no write tool at all.
          registry.setPolicy({
            ...registry.getPolicy(),
            denyTools: [...(registry.getPolicy().denyTools || []), "write_file", "edit_file", "create_dir"],
          });
          return registry;
        })(),
        config: loadConfig(root),
        systemPrompt: "",
        approval: async () => "allow",
        emitter,
        maxIterations: 3,
        intentClarify: "off",
        brainJudgment: "off",
        researchStance: "off",
        adaptiveTaskLoop: true,
        // The drafted contract path is the one the live child took: it states
        // `workspaceDelivery: "unknown"`, so finish falls through to the detectors.
        forceAdaptiveTaskLoop: true,
        ...(opts.delegatedRole
          ? { delegatedRole: opts.delegatedRole, workspaceScope: ["README.md"] }
          : {}),
      }),
      RUN_BOUND_MS,
      `runAgent (${opts.tag})`,
    );
    return {
      stopReason: run.stopReason,
      sawDeliveryRefusal: provider.calls.some((messages) =>
        messages.some((message) =>
          String(message.content || "").includes(
            WORKSPACE_DELIVERY_REQUIRED_MESSAGE.slice(0, 60),
          ),
        ),
      ),
      finishAccepted: events.some(
        (event) =>
          event.type === "status" &&
          /finish accepted|completed/i.test(String(event.data.message || "")),
      ),
    };
  } finally {
    cleanup(root);
  }
}

/** One dispatch of delegate_tasks with a scripted host result. */
async function renderDelegatedResult(result: DelegatedTaskResult): Promise<string> {
  const root = tempRoot("render");
  try {
    const registry = new Registry();
    registerDelegateTools(registry);
    const dispatched = await registry.dispatch(
      "delegate_tasks",
      { tasks: [{ goal: "Analyze the inspected units for criterion C1.", role: "analyze" }] },
      {
        root,
        runId: "run_delegation_render",
        approval: async () => "allow",
        checkpoints: new CheckpointStore(root),
        delegateTasks: async () => [result],
      },
    );
    return dispatched.output;
  } finally {
    cleanup(root);
  }
}

/**
 * One direct `finish` dispatch with the package's real delivery evidence: the flags the
 * live packages tripped, the contract they were judged against, and the package role the
 * host passes. Only the gate's own decision is observed — the criterion audit is scripted
 * and the host completion authority is stubbed, so a refusal here can only come from the
 * delivery gate.
 */
async function dispatchPackageFinish(opts: {
  packageRole?: "analyze" | "implement";
  task?: string;
}): Promise<{ result: ToolResult; accepted: boolean }> {
  const task = opts.task ?? ANALYZE_PACKAGE_TASK;
  const root = tempRoot("finish-gate");
  fs.writeFileSync(path.join(root, "README.md"), "# fixture\n\nObserved unit text.\n");
  let accepted = false;
  let finishArgs: FinishArgs | null = null;
  try {
    const registry = new Registry();
    const contract = fallbackTaskRunContract(task);
    const audit = new MockProvider();
    registerFinishTool(
      registry,
      (args) => {
        accepted = true;
        finishArgs = args;
      },
      {
        workspaceMutated: () => false,
        task: () => task,
        taskContract: () => contract,
        packageScope: ["README.md"],
        ...(opts.packageRole ? { packageRole: opts.packageRole } : {}),
        taskEvidence: () => [],
        taskEffort: () => "standard",
        deliveryEvidence: () => deliveryFlagsFor(task) as unknown as DeliveryEvidence,
        taskAuditProvider: audit,
        onTaskCompletionVerdict: (verdict) => applyTaskCompletionVerdict(contract, verdict),
        assessCompletion: () => ({ accepted: true, remaining: [] }),
      },
    );
    const result = await within(
      registry.dispatch(
        "finish",
        {
          summary:
            "README.md: its own text — `# fixture` and `Observed unit text.` — is this package's " +
            "per-unit result for the unit in scope.",
          noWorkspaceChange: true,
        },
        {
          root,
          runId: "run_delegation_finish_gate",
          approval: async () => "allow",
          checkpoints: new CheckpointStore(root),
        },
      ),
      RUN_BOUND_MS,
      "finish dispatch",
    );
    // `accepted` is the observable side effect of the tool calling onFinish.
    void finishArgs;
    return { result, accepted };
  } finally {
    cleanup(root);
  }
}

export async function runDelegationHonestyCheck(check: CheckFn): Promise<void> {
  // ---- 1. THE FIXTURE IS LIVE ------------------------------------------------
  const flags = deliveryFlagsFor(ANALYZE_PACKAGE_TASK);
  check(
    "delegated analyze package fixture still trips the workspace-delivery detectors",
    requiresWorkspaceDelivery(flags as unknown as DeliveryEvidence) &&
      (flags.openUiAsk === true || flags.revisionAsk === true || flags.freshBuildAsk === true),
    JSON.stringify({
      openUiAsk: flags.openUiAsk,
      revisionAsk: flags.revisionAsk,
      freshBuildAsk: flags.freshBuildAsk,
    }),
  );

  // ---- 2. THE PACKAGE BAR: an analyze package is never asked to write --------
  const analyzeFinish = await dispatchPackageFinish({ packageRole: "analyze" });
  check(
    "an analyze package's finish is accepted with noWorkspaceChange instead of a write demand",
    analyzeFinish.accepted === true &&
      !String(analyzeFinish.result.output || "").includes(
        WORKSPACE_DELIVERY_REQUIRED_MESSAGE.slice(0, 40),
      ),
    String(analyzeFinish.result.output || "").slice(0, 240),
  );
  const unroledFinish = await dispatchPackageFinish({});
  check(
    "the same delivery evidence outside an analyze package still demands a real write",
    unroledFinish.accepted === false &&
      String(unroledFinish.result.output || "").includes(
        WORKSPACE_DELIVERY_REQUIRED_MESSAGE.slice(0, 40),
      ),
    String(unroledFinish.result.output || "").slice(0, 240),
  );

  // …and the same decision in a real run, where the flags are computed by the loop.
  const analyze = await observeRun({ tag: "analyze-package", delegatedRole: "analyze" });
  check(
    "a real analyze package run never receives the workspace-delivery demand",
    analyze.sawDeliveryRefusal === false,
    JSON.stringify(analyze),
  );
  const control = await observeRun({ tag: "non-package" });
  check(
    "the same task text outside a delegated package still owes workspace delivery",
    control.sawDeliveryRefusal === true,
    JSON.stringify(control),
  );

  // ---- 3. A SECOND BATCH GETS ITS OWN RUN DIRECTORIES -----------------------
  const idRoot = tempRoot("child-run-id");
  try {
    // `index` is the 0-based package index runOne passes.
    const firstBatch = delegatedChildRunId("run_x", 1, 0);
    const secondBatch = delegatedChildRunId("run_x", 2, 0);
    check(
      "delegated child run ids are unique per dispatch, not per batch position",
      firstBatch !== secondBatch &&
        firstBatch === "run_x_b1_pkg1" &&
        secondBatch === "run_x_b2_pkg1",
      JSON.stringify({ firstBatch, secondBatch }),
    );
    check(
      "every package in one batch still gets its own run id",
      delegatedChildRunId("run_x", 1, 1) === "run_x_b1_pkg2" &&
        new Set([0, 1, 2, 3, 4].map((index) => delegatedChildRunId("run_x", 1, index))).size === 5,
      JSON.stringify([0, 1, 2, 3, 4].map((index) => delegatedChildRunId("run_x", 1, index))),
    );
    let secondDispatchOk = false;
    try {
      persistTaskInput(idRoot, firstBatch, "package one task text");
      persistTaskInput(idRoot, secondBatch, "package one task text, second batch");
      secondDispatchOk = true;
    } catch {
      secondDispatchOk = false;
    }
    check("a second delegated batch can persist its own run input", secondDispatchOk);
    // The guard itself must stay: a single run's original input is append-once.
    let reusedRefused = false;
    try {
      persistTaskInput(idRoot, "run_x_pkg1", "first text for this run");
      persistTaskInput(idRoot, "run_x_pkg1", "different text for the same run");
    } catch (error) {
      reusedRefused = /run input conflict/i.test(String((error as Error)?.message || ""));
    }
    check("a reused run id still refuses to overwrite the run's original input", reusedRefused);
    check(
      "the package fixture text is the recorded package ask",
      ANALYZE_PACKAGE_TASK.startsWith(PACKAGE_TASK_TEXT),
      ANALYZE_PACKAGE_TASK.slice(0, 60),
    );
  } finally {
    cleanup(idRoot);
  }

  // ---- 4. THE ALLOWANCE IS REPORTED WITH ITS REAL PROVENANCE ----------------
  // `toLocaleString()` follows the host locale, so the assertions accept either separator.
  const size = (value: number): string => value.toLocaleString();
  const unitsNeedRender = await renderDelegatedResult({
    index: 0,
    role: "analyze",
    stopReason: "budget",
    summary: "package token allowance stopped before a projected overshoot",
    workspaceMutated: false,
    auditStatus: "unverified",
    tokenBudget: 180_000,
    budgetNeed: 180_000,
    budgetFromRunShare: false,
    parallelPackages: 3,
    budgetUnits: 3,
    iterations: 9,
    usage: { prompt: 100_000, completion: 2_000 },
  });
  check(
    "a units-derived allowance is reported as the package's need, never as a share of the run",
    unitsNeedRender.includes(
      `allowance ${size(180_000)} (the measured need for 3 unit(s) this package owns)`,
    ) && !/of the run/.test(unitsNeedRender),
    unitsNeedRender.split("\n")[0],
  );

  const runShareRender = await renderDelegatedResult({
    index: 1,
    role: "analyze",
    stopReason: "budget",
    summary: "package token allowance stopped before a projected overshoot",
    workspaceMutated: false,
    auditStatus: "unverified",
    tokenBudget: 27_000,
    budgetNeed: 180_000,
    budgetFromRunShare: true,
    parallelPackages: 5,
    budgetUnits: 3,
    budgetNote:
      `share reduced to ${size(27_000)} tokens: 5 package(s) × 3 unit(s) need 900,000 and the run had 135,000.`,
    iterations: 4,
    usage: { prompt: 25_000, completion: 500 },
  });
  check(
    "an allowance the run's budget forced is named as the run's share, with the need it fell short of",
    runShareRender.includes("the run's remaining allowance split 5 ways") &&
      runShareRender.includes("this package's own need of " + size(180_000)) &&
      runShareRender.includes(`Budget note: share reduced to ${size(27_000)} tokens`),
    runShareRender.split("\n").slice(0, 2).join(" | "),
  );

  // ---- 5. THE MEASURED PER-PACKAGE NEED IS RESTORED -------------------------
  const uncapped = delegateChildBudget(0, 3, [2, 2, 3]);
  check(
    "an uncapped run gives a 2-3 unit batch the measured per-package ceiling",
    uncapped.perPackage === DELEGATE_CHILD_MAX_TOKENS + DELEGATE_CHILD_CONCLUSION_RESERVE &&
      uncapped.need === DELEGATE_CHILD_MAX_TOKENS + DELEGATE_CHILD_CONCLUSION_RESERVE &&
      uncapped.workNeed === DELEGATE_CHILD_MAX_TOKENS &&
      uncapped.conclusionReserve === DELEGATE_CHILD_CONCLUSION_RESERVE &&
      uncapped.diluted === false,
    JSON.stringify(uncapped),
  );
  const diluted = delegateChildBudget(135_000, 5, [3, 3, 3, 2, 2]);
  check(
    "a capped run still dilutes the share and marks it as the run's decision",
    diluted.diluted === true &&
      diluted.perPackage === 27_000 &&
      diluted.need === DELEGATE_CHILD_MAX_TOKENS + DELEGATE_CHILD_CONCLUSION_RESERVE,
    JSON.stringify(diluted),
  );
  const singleUnit = delegateChildBudget(0, 1, [1]);
  check(
    "a single-unit package is not reduced below its own measured need",
    singleUnit.perPackage === 90_000 + DELEGATE_CHILD_CONCLUSION_RESERVE &&
      singleUnit.workNeed === 90_000 &&
      singleUnit.diluted === false,
    JSON.stringify(singleUnit),
  );

  /**
   * ---- 5a. SUCCESSIVE BATCHES CANNOT EACH SPEND THE WHOLE CAP ------------------
   *
   * MEASURED (owner's run `run_mus2zgiw_kjzeyo`, the NORDFIX redesign): three batches of three
   * packages were each sized against the run's CONFIGURED allowance, because `delegateChildBudget`
   * was handed `maxRunTokens` and nothing subtracted what earlier batches had been granted. The
   * children drew 1,740,587 tokens while the parent drew 4,432,475 — the two reported as separate
   * figures against a cap the operator reads as per-run.
   *
   * The fourth argument is the remaining allowance. Omitting it reproduces the old arithmetic exactly,
   * which is why every assertion above is unchanged.
   */
  const cap = 720_000;
  const engineSrcForBudget = fs.readFileSync(
    path.resolve(__dirname, "../../src/main/engine-session.ts"),
    "utf8",
  );
  const firstBatch = delegateChildBudget(cap, 3, [2, 2, 2], cap);
  const secondBatch = delegateChildBudget(cap, 3, [2, 2, 2], Math.max(0, cap - firstBatch.total));
  const thirdBatch = delegateChildBudget(
    cap,
    3,
    [2, 2, 2],
    Math.max(0, cap - firstBatch.total - secondBatch.total),
  );
  check(
    "(5a) a second batch is sized from what the first one already reserved",
    // First batch: 3 × 240,000 = 720,000, which is the whole cap.
    firstBatch.perPackage === 240_000 &&
      firstBatch.total === cap &&
      firstBatch.diluted === false &&
      // Nothing is left. The share is ZERO, not the floor: `min(FLOOR, available)` is what keeps a
      // grant from exceeding what the run has, which is the whole point of passing the remainder.
      secondBatch.perPackage === 0 &&
      secondBatch.diluted === true,
    JSON.stringify({
      cap,
      first: firstBatch.perPackage,
      second: secondBatch.perPackage,
      spentAfterFirst: firstBatch.total,
    }),
  );
  check(
    "(5a) an exhausted run grants nothing again, and the host refuses the batch instead of starting it",
    thirdBatch.perPackage === 0 &&
      thirdBatch.diluted === true &&
      // The old arithmetic would have handed this batch 240,000 each — the multiplication being fixed.
      delegateChildBudget(cap, 3, [2, 2, 2]).perPackage === 240_000 &&
      // The refusal is wired in the host, before any child is started.
      /perPackage <= 0/.test(engineSrcForBudget) &&
      /no delegation allowance left/.test(engineSrcForBudget) &&
      /delegation refused: \$\{reason\}/.test(engineSrcForBudget),
    JSON.stringify({
      third: thirdBatch.perPackage,
      old: delegateChildBudget(cap, 3, [2, 2, 2]).perPackage,
      refusalWired: /no delegation allowance left/.test(engineSrcForBudget),
    }),
  );
  check(
    "(5a) omitting the remaining allowance keeps the historical arithmetic byte-identical",
    delegateChildBudget(135_000, 5, [3, 3, 3, 2, 2]).perPackage ===
      delegateChildBudget(135_000, 5, [3, 3, 3, 2, 2], 135_000).perPackage &&
      delegateChildBudget(0, 3, [2, 2, 3]).perPackage ===
        delegateChildBudget(0, 3, [2, 2, 3], 0).perPackage,
    JSON.stringify({
      capped: delegateChildBudget(135_000, 5, [3, 3, 3, 2, 2]).perPackage,
      uncapped: delegateChildBudget(0, 3, [2, 2, 3]).perPackage,
    }),
  );

  // ---- 5b. THE CLOSING TURN, REPLAYED FROM THE TWO RECORDED RUNS ------------
  /**
   * The strongest fixture this group can have: the ACTUAL arithmetic each child wrote into its own
   * `run.completed` row in `latest result semi failed run/newest`. Ten of eleven children stopped on
   * `budget`, every one of them one turn short, and because `delegatedResultAccepted` requires
   * `stopReason === "finished"` the whole fan-out was refused in both runs.
   *
   * These numbers are the defect. The assertion is that the granted allowance now covers
   * `spent + the child's own projected prompt` with room for the closing output — and that the
   * reserve is at least the worst overrun, so it is not chosen by taste.
   */
  const measuredStops = [
    { run: "mupe·b1p1", spent: 144_489, prompt: 38_077 },
    { run: "mupe·b1p2", spent: 164_502, prompt: 40_453 },
    { run: "mupe·b1p3", spent: 152_147, prompt: 36_852 },
    { run: "mupe·b1p4", spent: 147_393, prompt: 32_769 },
    { run: "mupe·b2p1", spent: 156_155, prompt: 36_784 },
    { run: "mupe·b2p3", spent: 174_949, prompt: 24_401 },
    { run: "mups·b1p1", spent: 150_983, prompt: 67_726 },
    { run: "mups·b1p2", spent: 166_610, prompt: 27_840 },
    { run: "mups·b1p3", spent: 157_086, prompt: 35_220 },
    { run: "mups·b1p4", spent: 153_102, prompt: 42_436 },
  ];
  const granted = DELEGATE_CHILD_MAX_TOKENS + DELEGATE_CHILD_CONCLUSION_RESERVE;
  /**
   * THE LOOP'S OWN PREDICATE, not a restatement of it.
   *
   * The first version of this check asserted `spent + prompt <= granted` and thereby UNDER-SIZED the
   * reserve by 10,671 tokens: the loop also charges `promptUncertaintyReserve(prompt)` and 512, so the
   * worst child (mups·b1p1) needs 229,380 against what was then a 225,000 grant and would still have
   * been refused. `tokenBudgetRefusal` is now exported from `loop.ts` and called from BOTH the guard and
   * here, so the two can never drift again.
   */
  const needed = measuredStops.map((stop) => ({
    ...stop,
    need: (() => {
      // Walk the charged amount up until the loop's own predicate stops refusing, so the number is
      // the predicate's answer rather than a copy of its arithmetic.
      let candidate = stop.spent + stop.prompt;
      for (let step = 0; step < 200_000 && tokenBudgetRefusal(stop.spent, stop.prompt, candidate); step += 1) {
        candidate += 1;
      }
      return candidate;
    })(),
  }));
  const overruns = needed.map((stop) => stop.need - DELEGATE_CHILD_MAX_TOKENS);
  const worstOverrun = Math.max(...overruns);
  check(
    "the closing reserve covers EVERY measured stop from the two recorded runs — and the reserve is sized by the worst of them",
    // Each row is asked of the LOOP's predicate under the granted allowance: none may still refuse.
    needed.every((stop) => !tokenBudgetRefusal(stop.spent, stop.prompt, granted)) &&
      DELEGATE_CHILD_CONCLUSION_RESERVE >= worstOverrun &&
      // Every one of these was previously refused, so the replay is a real change of outcome and not
      // a restatement of the old arithmetic.
      needed.every((stop) => tokenBudgetRefusal(stop.spent, stop.prompt, DELEGATE_CHILD_MAX_TOKENS)),
    JSON.stringify({
      granted,
      worstOverrun,
      reserve: DELEGATE_CHILD_CONCLUSION_RESERVE,
      headroom: granted - Math.max(...needed.map((stop) => stop.need)),
      overruns,
    }),
  );
  /**
   * SET A SWITCH FOR A FIXTURE, AND PUT BACK WHAT WAS THERE.
   *
   * MEASURED, and it cost a real measurement: the two revert fixtures below used to end with
   * `delete process.env.<switch>`. When the SAME switch is set in the environment for the whole group
   * (which is how a revert proof is often re-run), that `delete` silently turns the switch OFF for
   * every assertion after it — so §40.3's closing-only assertion measured the UNREVERTED world and
   * read green under a reverted switch. Restoring the prior value (including "it was not set") keeps
   * an outer setting intact, and the difference is visible in the group's own arithmetic.
   */
  const withSwitch = <T>(name: string, value: string, fn: () => T): T => {
    const prior = process.env[name];
    process.env[name] = value;
    try {
      return fn();
    } finally {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  };
  /**
   * The same, for an ASYNC fixture — and it is a separate function because the synchronous one is
   * WRONG for a promise: `try { return fn(); } finally { … }` restores the switch the moment the
   * callback hands back a promise, so the run happened with the switch OFF. MEASURED: with the
   * synchronous helper the reverted allowance arm recorded `allowanceRecovery` rows exactly like the
   * fixed arm (1 red in the group), and the outer-environment form of the same switch reddened the
   * other arm's assertion — the giveaway that the restore ran too early.
   */
  const withSwitchAsync = async <T>(name: string, value: string, fn: () => Promise<T>): Promise<T> => {
    const prior = process.env[name];
    process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  };

  const revertedReserve = withSwitch("CLASP_REVERT_CHILD_CONCLUSION_RESERVE", "1", () =>
    delegateChildBudget(0, 3, [2, 2, 3]),
  );
  check(
    "the reserve is what changed: with it reverted the same package is one closing turn short again",
    revertedReserve.conclusionReserve === 0 &&
      revertedReserve.perPackage === DELEGATE_CHILD_MAX_TOKENS &&
      measuredStops.some((stop) => tokenBudgetRefusal(stop.spent, stop.prompt, revertedReserve.perPackage)) &&
      // …and the granted allowance is what stops refusing them.
      measuredStops.every((stop) => !tokenBudgetRefusal(stop.spent, stop.prompt, granted)),
    JSON.stringify({ reverted: revertedReserve, granted }),
  );

  // ---- 5b-ii. §37 findings 3 AND 4: THE RECEIPT NAMES THE TWO PARTS, AND THE LOSS ITS OWN PART ---
  /**
   * `budgetNeed` is work + closing turn. Two things were wrong with how it was reported, both
   * measured: the receipt called the SUM "the measured need for N unit(s)" (which reads as if the
   * closing reserve were work for the units), and a diluted share said "Some units may not get their
   * own result" even when every unit was funded and only the closing turn had been cut.
   */
  const closingOnly = delegateChildBudget(200_000, 1, [3]);
  const closingOnlyNote = delegatedDilutionNote({
    childBudget: closingOnly,
    perPackage: closingOnly.perPackage,
    maxRunTokens: 200_000,
    packageCount: 1,
  });
  check(
    "a share that funds every unit and cuts only the closing turn says exactly that",
    closingOnly.diluted === true &&
      closingOnly.perPackage >= closingOnly.workNeed &&
      closingOnly.perPackage < closingOnly.need &&
      /falls on the closing turn/.test(closingOnlyNote) &&
      !/some units may not get their own result/.test(closingOnlyNote) &&
      closingOnlyNote.includes(size(closingOnly.workNeed)) &&
      closingOnlyNote.includes(size(closingOnly.conclusionReserve)),
    closingOnlyNote,
  );
  const workShort = delegateChildBudget(100_000, 1, [3]);
  const workShortNote = delegatedDilutionNote({
    childBudget: workShort,
    perPackage: workShort.perPackage,
    maxRunTokens: 100_000,
    packageCount: 1,
  });
  check(
    "a share that is short of the UNITS' need still says the units may go without a result",
    workShort.perPackage < workShort.workNeed &&
      /short of the work need, so some units may not get their own result/.test(workShortNote),
    workShortNote,
  );
  const revertedNote = withSwitch("CLASP_REVERT_CHILD_CONCLUSION_RESERVE", "1", () => {
    const budget = delegateChildBudget(120_000, 1, [3]);
    return {
      budget,
      note: delegatedDilutionNote({
        childBudget: budget,
        perPackage: budget.perPackage,
        maxRunTokens: 120_000,
        packageCount: 1,
      }),
    };
  });
  check(
    "with the reserve reverted the same note claims no closing turn, because there is none to cut",
    revertedNote.budget.conclusionReserve === 0 &&
      !/closing turn/.test(revertedNote.note) &&
      revertedNote.note.includes(size(revertedNote.budget.need)),
    revertedNote.note,
  );
  const partsRender = await renderDelegatedResult({
    index: 0,
    role: "analyze",
    stopReason: "budget",
    summary: "package token allowance stopped before a projected overshoot",
    workspaceMutated: false,
    auditStatus: "unverified",
    tokenBudget: granted,
    budgetNeed: granted,
    workNeed: DELEGATE_CHILD_MAX_TOKENS,
    conclusionReserve: DELEGATE_CHILD_CONCLUSION_RESERVE,
    budgetFromRunShare: false,
    parallelPackages: 3,
    budgetUnits: 3,
    iterations: 9,
    usage: { prompt: 100_000, completion: 2_000 },
  });
  const legacyRender = await renderDelegatedResult({
    index: 1,
    role: "analyze",
    stopReason: "budget",
    summary: "package token allowance stopped before a projected overshoot",
    workspaceMutated: false,
    auditStatus: "unverified",
    tokenBudget: DELEGATE_CHILD_MAX_TOKENS,
    budgetNeed: DELEGATE_CHILD_MAX_TOKENS,
    budgetFromRunShare: false,
    parallelPackages: 3,
    budgetUnits: 3,
    iterations: 9,
    usage: { prompt: 100_000, completion: 2_000 },
  });
  check(
    "the receipt splits the need into work + closing turn, and says nothing it was not told",
    partsRender.includes(
      `Budget parts: ${size(DELEGATE_CHILD_MAX_TOKENS)} for the units + ` +
        `${size(DELEGATE_CHILD_CONCLUSION_RESERVE)} for the closing turn = ${size(granted)}.`,
    ) &&
      !/Budget parts:/.test(legacyRender) &&
      // The allowance line itself is unchanged, so a reader that only ever saw that line sees no drift.
      partsRender.includes(`allowance ${size(granted)} (the measured need for 3 unit(s) this package owns)`),
    partsRender.split("\n").find((line) => /Budget parts:/.test(line)) || "(no parts line)",
  );

  // ---- 5c. THE ALLOWANCE IS DYNAMIC: COMPACT TO WHAT IS LEFT, THEN CONCLUDE ---------------
  /**
   * MEASURED on the second real run (`nordfix-1/.clasp`, run_mupvh8g8_7b4ep8) AFTER the closing reserve
   * landed: 3 of 5 packages finished (against 1 of 11 before it), but two still died —
   * **191,168 spent + 65,969 next prompt** and **200,006 + 64,497** against the 240,000 allowance —
   * because their context had grown to ~65k and a FIXED reserve can always be outgrown.
   *
   * This fixture builds that shape: a run that reads enough files to grow its context, with an allowance
   * its closing turn would not fit. The fix compacts once to a target derived from the remaining
   * allowance and re-tests, so the run concludes instead of dying one turn short.
   */
  const dynamicAllowanceRun = async (): Promise<{
    stopReason: string;
    summary: string;
    recoveryRows: number;
    remaining: number | null;
    targetPrompt: number | null;
    spent: number | null;
  }> => {
    const { MockProvider } = await import("../core/providers/mock");
    const { Emitter } = await import("../core/events");
    const { loadConfig } = await import("../core/config");
    const { CapsuleStore } = await import("../core/memory/store");
    const { compileContext } = await import("../core/context/compiler");
    const { RunLedger } = await import("../core/kernel/run-ledger");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-allowance-"));
    const prevHome = process.env.CLASP_HOME;
    process.env.CLASP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-allowance-home-"));
    try {
      // Enough bulk that the closing turn is large relative to what is left, in the same PROPORTION as
      // the measured run: ~40-49k remaining against a ~65k prompt on a 240k allowance. Five reads of
      // ~40 KB put the prompt near 60k while leaving the allowance able to cover a compacted close.
      const unitBody = `export const payload = "${"lorem ipsum dolor sit amet ".repeat(120)}";\n`;
      for (let index = 0; index < 12; index += 1) {
        fs.writeFileSync(path.join(root, `unit-${index}.ts`), unitBody, "utf8");
      }
      const config = loadConfig(root);
      const store = new CapsuleStore(root);
      const registry = new Registry();
      registerFsTools(registry);
      let stage = 0;
      const provider = new MockProvider([
        {
          match: () => stage < 12,
          reply: {
            toolCalls: [
              { name: "read_file", arguments: { path: `unit-${stage++}.ts` } },
            ],
          },
        },
        {
          match: (message: { role?: string; name?: string }) =>
            message.role === "tool" && message.name === "read_file",
          reply: {
            toolCalls: [
              {
                name: "finish",
                arguments: {
                  summary: "Analyze-only package complete: one result per in-scope unit.",
                  verified: "each unit was read in full",
                  noWorkspaceChange: true,
                },
              },
            ],
          },
        },
      ]);
      const run = await runAgent({
        task: "Analyze every unit file in this project and report one result per unit.",
        projectRoot: root,
        provider,
        registry,
        config,
        systemPrompt: "",
        compileContext: (task: string) => compileContext({ root, task, store, config }),
        approval: async () => "allow",
        emitter: new Emitter(),
        maxIterations: 30,
        intentClarify: "off",
        // A thin package allowance in the MEASURED range: the real stops had ~40-49k left against a
        // ~65k closing prompt. Below the run's fixed prompt floor (~11k of system+tools+tail) no
        // compaction can help, and that case is asserted separately.
        maxRunTokens: 40_000,
        delegatedRole: "analyze" as never,
      });
      const read = RunLedger.forRun(root, run.runId).read();
      const events = "events" in read ? (read.events as Array<{ kind?: string; data?: Record<string, unknown> }>) : [];
      const recovery = events.filter(
        (event) => event.kind === "context.compacted" && event.data?.allowanceRecovery === true,
      );
      return {
        stopReason: String(run.stopReason || ""),
        summary: String(run.summary || ""),
        recoveryRows: recovery.length,
        remaining: recovery[0] ? Number(recovery[0].data?.remainingAllowance) : null,
        targetPrompt: recovery[0] ? Number(recovery[0].data?.targetPrompt) : null,
        spent: recovery[0] ? Number(recovery[0].data?.spentBeforeCall) : null,
      };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      if (process.env.CLASP_HOME) fs.rmSync(String(process.env.CLASP_HOME), { recursive: true, force: true });
      if (prevHome === undefined) delete process.env.CLASP_HOME;
      else process.env.CLASP_HOME = prevHome;
    }
  };

  const dynamic = await dynamicAllowanceRun();
  check(
    "the delegated allowance recovers dynamically: it compacts to what is LEFT, and says so when that is still not enough",
    dynamic.recoveryRows === 1 &&
      // The target is derived from the remaining allowance, not a constant.
      dynamic.remaining !== null &&
      dynamic.targetPrompt !== null &&
      dynamic.targetPrompt === Math.max(4_096, Math.floor((dynamic.remaining as number) * 0.6)) &&
      // In THIS fixture the remainder (~7.5k) is below the run's fixed prompt floor (system + tool
      // schema + tail ≈ 11k), so no compaction can save the close. MEASURED on the real runs the
      // remainder was 40-49k, which is why the reserve fixed most packages; the honest assertion here
      // is that the recovery RAN and that the failure names it, instead of the harness dying silently.
      (dynamic.stopReason !== "budget"
        ? true
        : /a closing compaction already ran/.test(dynamic.summary)),
    JSON.stringify(dynamic),
  );
  const revertedDynamic = await withSwitchAsync("CLASP_REVERT_ALLOWANCE_RECOVERY", "1", () =>
    dynamicAllowanceRun(),
  );
  check(
    "and that recovery is the difference: reverted, nothing compacts and the failure claims no attempt",
    revertedDynamic.recoveryRows === 0 &&
      revertedDynamic.stopReason === "budget" &&
      !/a closing compaction already ran/.test(revertedDynamic.summary),
    JSON.stringify({ reverted: revertedDynamic, withFix: dynamic }),
  );
  /**
   * THE LIVE RUN'S OWN FIVE STOPS, REPLAYED — the strongest fixture this group can have.
   *
   * MEASURED in `Ny mappe (16)/Ny mappe/nordfix-1/.clasp`, run_mupvh8g8_7b4ep8 (the user's second
   * attempt, taken WITH the closing reserve in effect: allowance 240,000). Nine packages ran, four
   * finished, and these five stopped on the allowance. Each had **already compacted twice** during its
   * work (`context.compacted` count 2) and its prompt was still 52-66k.
   *
   * The point of the replay: the old code refused, but the REMAINING allowance was 23k-69k — far above
   * the run's fixed prompt floor (~11k) — so a compaction to `remaining × 0.6` would have fit every one
   * of them. That is what makes the recovery dynamic rather than another constant: the target tracks
   * what is actually left.
   */
  const liveStops = [
    { child: "b1_pkg2", spent: 191_168, prompt: 65_969 },
    { child: "b1_pkg4", spent: 200_006, prompt: 64_497 },
    { child: "b2_pkg2", spent: 214_056, prompt: 54_429 },
    { child: "b2_pkg4", spent: 216_430, prompt: 52_353 },
    { child: "b2_pkg5", spent: 170_554, prompt: 60_411 },
  ];
  const LIVE_ALLOWANCE = 240_000;
  const replay = liveStops.map((stop) => {
    const remaining = LIVE_ALLOWANCE - stop.spent;
    const target = Math.max(4_096, Math.floor(remaining * 0.6));
    const fitsAfterCompaction =
      target + promptUncertaintyReserve(target) + 512 <= remaining;
    return {
      ...stop,
      remaining,
      target,
      fitsAfterCompaction,
      refusedBefore: tokenBudgetRefusal(stop.spent, stop.prompt, LIVE_ALLOWANCE),
    };
  });
  check(
    "every one of the live run's five allowance stops had room to close after a compaction to what was left",
    replay.every((row) => row.refusedBefore) &&
      replay.every((row) => row.fitsAfterCompaction) &&
      // The floor is why the earlier constant-reserve attempt could not help these: they are far above it.
      replay.every((row) => row.remaining > 11_000),
    JSON.stringify({ replay: replay.map((row) => ({ child: row.child, remaining: row.remaining, target: row.target })) }),
  );

  // The recorded run's own package inputs are the strongest fixture this check group
  // can have, so they are replayed verbatim from the committed copy under
  // `test-artifacts/delegation-recorded-package-inputs/` (provenance and sha256 per
  // file in that folder's README and manifest.json).
  //
  // They used to be read out of the recorded workspace path and, when that folder was
  // absent, the whole block reported PASS with a `skipped:` detail. A workspace copy or
  // a cleanup therefore turned a real replay into a green no-op — the single
  // SILENT-SKIP/env-guard violation `check-quality-census.js` reported against this
  // repo. The fixture is committed, the expected count is part of every assertion's
  // condition, and a missing input is now a red check, not a skip.
  const fixtureDir = path.resolve(
    __dirname,
    "../../test-artifacts/delegation-recorded-package-inputs",
  );
  const recordedInputs = fs.existsSync(fixtureDir)
    ? fs
        .readdirSync(fixtureDir)
        .filter((name) => /^run_mukzppg6_9pfm66_pkg\d+\.txt$/.test(name))
        .sort()
        .map((name) => path.join(fixtureDir, name))
    : [];
  const RECORDED_PACKAGE_INPUTS = 5;
  const fixtureNote = `fixture=${path.relative(process.cwd(), fixtureDir)} inputs=${recordedInputs.length}/${RECORDED_PACKAGE_INPUTS}`;
  check(
    "the recorded delegated package inputs are committed to the repo, not found by luck",
    recordedInputs.length === RECORDED_PACKAGE_INPUTS,
    fixtureNote,
  );
  const stillBiting: string[] = [];
  const stillRefused: string[] = [];
  for (const file of recordedInputs) {
    const text = fs.readFileSync(file, "utf8");
    if (!requiresWorkspaceDelivery(deliveryFlagsFor(text) as unknown as DeliveryEvidence)) {
      stillBiting.push(path.basename(file, ".txt"));
    }
    const dispatched = await dispatchPackageFinish({ packageRole: "analyze", task: text });
    if (!dispatched.accepted) stillRefused.push(path.basename(file, ".txt"));
  }
  check(
    "every recorded package input still reads as a workspace-delivery ask",
    recordedInputs.length === RECORDED_PACKAGE_INPUTS && stillBiting.length === 0,
    `${fixtureNote}${stillBiting.length ? ` not biting: ${stillBiting.join(", ")}` : ""}`,
  );
  check(
    "every recorded package input finishes as an analyze package instead of demanding a write",
    recordedInputs.length === RECORDED_PACKAGE_INPUTS && stillRefused.length === 0,
    `${fixtureNote}${stillRefused.length ? ` still refused: ${stillRefused.join(", ")}` : ""}`,
  );
  const ownResearch = await dispatchPackageFinish({
    packageRole: "analyze", task: "Research primary sources for the assigned README.md findings.",
  });
  check("analysis packages retain research required by their own goal",
    !ownResearch.accepted && /research is required/i.test(ownResearch.result.output), ownResearch.result.output.slice(0, 240));

  // ---- 7. A CHILD CANNOT HOLD THE BATCH ON AN UNANSWERED APPROVAL -----------
  // MEASURED (`run_mul2q5db_lahoba`, 2026-09-28): package `_b3_pkg1` asked to browse a remote host,
  // nobody answered, and the request sat pending for the child's ENTIRE 720-second clock — 12 of the
  // run's 39 minutes while the parent awaited `Promise.all` over the batch. Children now inherit a
  // session "always" grant for the same key and otherwise get a bounded wait.
  const sessionSrc = fs.readFileSync(
    path.resolve(__dirname, "../../src/main/engine-session.ts"),
    "utf8",
  );
  check(
    "a delegated child's approval is inherited or bounded, never open-ended",
    /CHILD_APPROVAL_WAIT_MS\s*=\s*90_000/.test(sessionSrc) &&
      /resolveApproval\(req, "child"/.test(sessionSrc) &&
      /resolveApproval\(req, "parent"/.test(sessionSrc) &&
      /approvalAlways\.has\(key\)/.test(sessionSrc) &&
      /Promise\.race\(\[/.test(sessionSrc),
    "CHILD_APPROVAL_WAIT_MS + child/parent wiring + inherited always-grant",
  );

  // ---- 8. FAN-OUT CANNOT RE-BUY THE SAME UNITS ------------------------------
  // MEASURED (`run_mumb00z1_wl8m9a`, 2026-09-29): SEVEN host batches re-delegating the same unit
  // groups — 28 packages, 3.97M child tokens, zero files written in 16 minutes — because accepted
  // packages' units stayed in the partition and one chronically failing package kept ok:false alive.
  const loopSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/loop.ts"), "utf8");
  check(
    "the host fan-out subtracts units an accepted package already covered",
    /hostDelegatedCoverage/.test(loopSrc) &&
      /const uncoveredUnits = readableUnits\.filter\(\(unit\) => !hostDelegatedCoverage\.has\(unit\)\)/.test(
        loopSrc,
      ) &&
      /hostDelegatedCoverage\.set\(unit, callId\)/.test(loopSrc) &&
      /const packages = buildAnalyzePackages\(uncoveredUnits, target, decision\)/.test(loopSrc),
    "coverage map + subtraction + recording from accepted summaries",
  );
  check(
    "delegation is bounded per run on every path, and a re-covered batch is refused unstarted",
    /DELEGATION_BATCH_LIMIT = 4/.test(sessionSrc) &&
      /delegationBatch >= DELEGATION_BATCH_LIMIT/.test(sessionSrc) &&
      /delegatedCoverage\.set\(unit, \{/.test(sessionSrc) &&
      /reuse those results instead of re-delegating/.test(sessionSrc) &&
      /fan-out is refused/.test(sessionSrc),
    "engine-side cap + covered-only refusal + coverage recording",
  );

  // A unit a child can be handed is a file or a URL: a directory invites unbounded exploration.
  const unitRoot = tempRoot("unit-shape");
  try {
    fs.mkdirSync(path.join(unitRoot, "src", "components"), { recursive: true });
    fs.writeFileSync(path.join(unitRoot, "README.md"), "# readme\n");
    fs.writeFileSync(path.join(unitRoot, "src", "components", "Hero.tsx"), "export const Hero = 1;\n");
    check(
      "a directory is not a delegatable unit; files and URLs are",
      isDelegatableFileUnit(unitRoot, "src") === false &&
        isDelegatableFileUnit(unitRoot, "src/components") === false &&
        isDelegatableFileUnit(unitRoot, "README.md") === true &&
        isDelegatableFileUnit(unitRoot, "src/components/Hero.tsx") === true &&
        isDelegatableFileUnit(unitRoot, "https://nordfix.dk") === true &&
        isDelegatableFileUnit(unitRoot, "does/not/exist.ts") === false,
      JSON.stringify([
        isDelegatableFileUnit(unitRoot, "src"),
        isDelegatableFileUnit(unitRoot, "README.md"),
        isDelegatableFileUnit(unitRoot, "https://nordfix.dk"),
      ]),
    );
  } finally {
    cleanup(unitRoot);
  }
}

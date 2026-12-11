// A RECORDED `finish` DECISION EXECUTES — program §43, checked by driving REAL runs.
//
// WHY THIS MODULE EXISTS
//
// MEASURED (`run_mupvh8g8_7b4ep8`, the user's second live run): `mups·b1_pkg1` decided `finish` at
// ledger seq 78 with **113,649 tokens spent**, then burned **37,334 more — 25 % of its allowance**
// re-opening evidence it already had. Read from the code: `applyProgressDecision` stored the
// decision as `workingSet.lastDecision` and rendered it as ONE LINE of the working set (advice),
// and the only reader of `lastDecision` in the loop reacts to `decision === "edit"`. A recorded
// `finish` was read by nothing.
//
// WHAT IS CHECKED HERE, AND WHAT CANNOT BE
//
// Every arm below is a REAL `runAgent` run with a MockProvider that answers the progress-reflection
// packet; the finish itself goes through the ordinary registry entry, the ordinary delivery gate
// and the ordinary terminal. The one thing a mock CANNOT measure is a real model's behaviour on the
// new fields, so what is asserted is the MECHANISM (the words travel, the gate decides, the run
// ends or continues) and not "the model will now write good summaries".
//
// THE TWO KINDS OF FIELD, kept apart on purpose (this is the whole honesty argument of the design):
//   * MODEL-AUTHORED — `summary`, `verified`, and a package's `bands`. They ride the decision and
//     are carried unchanged into the finish call. The host never writes them, because `finish`'s
//     own gate reads `summary`/`verified` as claims about the work.
//   * HOST FACTS — `workspaceMutated`, `knowledgeMutated`, `deliveryEvidence`, `taskEvidence`. Read
//     from run state inside the registered tool. `noWorkspaceChange` is NOT set by the host: it is
//     the model's claim in `finish`, or nothing.
//
// THE REVERT PROOF is `CLASP_REVERT_FINISH_EXECUTION=1`, read INSIDE `executeFinishDecision` and
// inside `finishExecutionWithheldReason` (both production functions), never at a call site.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { runAgent } from "../core/agent/loop";
import { loadConfig } from "../core/config";
import { Emitter, type EngineEvent } from "../core/events";
import {
  executeFinishDecision,
  finishExecutionWithheldReason,
  FINISH_PARAMETERS,
  finishParametersFor,
  parseFinishArgs,
  REVERT_FINISH_EXECUTION_ENV,
} from "../core/agent/finish";
import { extractProgressDecisionBands, renderRunWorkingSet } from "../core/agent/working-set";
import { ProgressDecisionSchema } from "../core/kernel/contracts";
import { MockProvider } from "../core/providers/mock";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerFsTools } from "../core/tools/fs";
import { Registry } from "../core/tools/registry";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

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

// ---------------------------------------------------------------------------
// Switch hygiene — a fixture that sets a switch RESTORES the prior value
// ---------------------------------------------------------------------------

function withSwitch<T>(name: string, value: string, fn: () => T): T {
  const prev = process.env[name];
  process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

async function withSwitchAsync<T>(name: string, value: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

// ---------------------------------------------------------------------------
// The ledger, as the receipt a reader actually gets
// ---------------------------------------------------------------------------

interface LedgerRow {
  kind: string;
  data: Record<string, unknown>;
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

/** The reflection's own decision exactly as the ledger recorded it. */
function reviewedRow(rows: LedgerRow[]): Record<string, unknown> | null {
  const row = [...rows].reverse().find((entry) => entry.kind === "progress.reviewed");
  const decision = row?.data?.decision;
  return decision && typeof decision === "object" ? (decision as Record<string, unknown>) : null;
}

function readJsonFile(file: string | null): Record<string, unknown> | null {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The last persisted working set this run wrote (`persistWorkingSet` → `working_set.updated`). */
function lastWorkingSet(rows: LedgerRow[]): Record<string, unknown> {
  const row = rows.filter((entry) => entry.kind === "working_set.updated").pop();
  const workingSet = row?.data?.workingSet;
  return workingSet && typeof workingSet === "object" ? (workingSet as Record<string, unknown>) : {};
}

// ---------------------------------------------------------------------------
// The fixture: one real run whose reflection is scripted
// ---------------------------------------------------------------------------

interface FinishRunInput {
  tag: string;
  /** The exact JSON object the reflection packet is answered with. */
  reflection: Record<string, unknown>;
  /** How many files the run reads before the reflection trigger fires. */
  reads?: number;
  /** After the host's finish is DENIED, the model's own call — proving the run continued. */
  modelFinishAfter?: Record<string, unknown>;
  delegatedRole?: "analyze" | "implement";
  workspaceScope?: string[];
  maxIterations?: number;
}

interface FinishRun {
  runId: string;
  stopReason: string;
  summary: string;
  kinds: string[];
  /** Every `finish` tool call the transcript saw, host-issued and model-issued alike. */
  finishToolCalls: number;
  /** The host-issued finish calls, by their own `host_finish_<n>` call ids. */
  hostFinishCalls: string[];
  /** The `action.injected` rows, in order — what the host did with the decision. */
  injected: Array<Record<string, unknown>>;
  /** Tokens spent when the host acted on the decision (0 when it never did). */
  spentAtDecision: number;
  /** Tokens the run spent AFTER that decision was acted on. */
  spentAfterDecision: number;
  /** The denial text, when the finish was refused. */
  denial: string;
  /** The reflection's decision in the ledger's own `progress.reviewed` row. */
  progressReviewed: Record<string, unknown> | null;
  /** `workingSet.nextAction` at the LAST persisted write — the advice line the model was shown. */
  nextAction: string;
  /** The working-set block as the run's own renderer wrote it (`[CLASP_RUN_WORKING_SET_V1]`). */
  renderedWorkingSet: string;
  /** A package's durable self-view, when this run was a package. */
  bands: Record<string, unknown> | null;
}

async function runFinishFixture(input: FinishRunInput): Promise<FinishRun> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `clasp-finish-exec-${input.tag}-`));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  // LONG ENOUGH THAT THE PACKAGE BAR BITES (EXACT_EVIDENCE_MIN_CHARS = 200 in finish.ts): that is
  // what makes the paired deny arm deterministic — a summary that names the unit but quotes
  // nothing is refused by the finish tool's OWN rule, not by anything added here.
  const unitBody = `export const payload = "${"observed unit text ".repeat(20)}";\n`;
  for (let index = 0; index < 6; index += 1) {
    fs.writeFileSync(path.join(root, `unit-${index}.ts`), unitBody, "utf8");
  }
  let reflectionAnswered = false;
  const provider = new MockProvider([
    {
      // The reflection packet is the only call with an empty tool list, and its system message
      // carries this marker (the same matcher checks-sufficiency.ts uses).
      match: (_message, all) => {
        if (!all.some((entry) =>
          String(entry.content || "").includes("You maintain CLASP's public evidence-backed working record"),
        )) {
          return false;
        }
        if (reflectionAnswered) return false;
        reflectionAnswered = true;
        return true;
      },
      reply: { text: JSON.stringify(input.reflection) },
    },
    // A run whose host-issued finish was DENIED: the transcript now carries the ordinary denial
    // text, and the MODEL — not the host — issues the next call. That is what "the run continues
    // exactly as today" means, so the fixture has to be able to take that step.
    {
      match: (message) =>
        message.role === "tool" &&
        message.name === "finish" &&
        /finish not accepted yet:/i.test(String(message.content || "")),
      reply: input.modelFinishAfter
        ? { toolCalls: [{ name: "finish", arguments: input.modelFinishAfter }] }
        : { text: "acknowledged" },
    },
    ...Array.from({ length: input.reads ?? 3 }, (_unused, index) => ({
      match: (_message: unknown, all: Array<{ role?: string; name?: string }>) =>
        all.filter((entry) => entry.role === "tool" && entry.name === "read_file").length === index,
      reply: { toolCalls: [{ name: "read_file", arguments: { path: `unit-${index}.ts` } }] },
    })),
    {
      // Nothing else to do: the model ends the run the ordinary way, so an arm in which the host
      // executes nothing still TERMINATES and the check reads an honest outcome.
      match: () => true,
      reply: {
        toolCalls: [{
          name: "finish",
          arguments: {
            summary: "fixture fallback: the model's own finish",
            noWorkspaceChange: true,
          },
        }],
      },
    },
  ]);
  const events: EngineEvent[] = [];
  const emitter = new Emitter();
  emitter.on((event) => events.push(event));
  try {
    const registry = new Registry();
    registerFsTools(registry);
    const run = await within(
      runAgent({
        task: "Analyze the unit files in this project and report one result per unit.",
        projectRoot: root,
        provider,
        registry,
        config: loadConfig(root),
        systemPrompt: "",
        approval: async () => "allow",
        emitter,
        maxIterations: input.maxIterations ?? 8,
        intentClarify: "off",
        brainJudgment: "off",
        researchStance: "off",
        // Progress reflection is criterion-oriented and is skipped outright without a task
        // contract, and that contract comes from the adaptive task brain (checks-sufficiency.ts).
        adaptiveTaskLoop: true,
        ...(input.delegatedRole
          ? { delegatedRole: input.delegatedRole, workspaceScope: input.workspaceScope ?? ["unit-0.ts"] }
          : {}),
      }),
      RUN_BOUND_MS,
      `runAgent (${input.tag})`,
    );
    const rows = readLedger(root, run.runId);
    const injected = rows
      .filter((row) => row.kind === "action.injected" && row.data.action === "finish")
      .map((row) => row.data);
    const spentAtDecision = injected.length ? Number(injected[0].spentTokens || 0) : 0;
    const totalSpent = Number(run.usage?.prompt || 0) + Number(run.usage?.completion || 0);
    return {
      runId: run.runId,
      stopReason: String(run.stopReason || ""),
      summary: String(run.summary || ""),
      kinds: [...new Set(rows.map((row) => row.kind))],
      finishToolCalls: provider.calls.reduce(
        (count, messages) =>
          count +
          messages.filter((message) =>
            (message.toolCalls || []).some((call) => call.name === "finish"),
          ).length,
        0,
      ),
      hostFinishCalls: [
        ...new Set(
          provider.calls.flatMap((messages) =>
            messages.flatMap((message) =>
              (message.toolCalls || [])
                .map((call) => String(call.id || ""))
                .filter((id) => id.startsWith("host_finish_")),
            ),
          ),
        ),
      ],
      injected,
      spentAtDecision,
      spentAfterDecision: spentAtDecision ? Math.max(0, totalSpent - spentAtDecision) : 0,
      denial: (provider.calls
        .flatMap((messages) => messages.map((message) => String(message.content || "")))
        .join("\n")
        .match(/finish not accepted yet:[^\n]{0,320}/) || [""])[0],
      progressReviewed: reviewedRow(rows),
      nextAction: String(lastWorkingSet(rows).nextAction || ""),
      renderedWorkingSet: renderRunWorkingSet(
        lastWorkingSet(rows) as unknown as Parameters<typeof renderRunWorkingSet>[0],
      ),
      bands: readJsonFile(path.join(root, ".clasp", "runs", run.runId, "child-bands.json")),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
  }
}

/** The same decision with the finishing words removed — the honest half of an optional field. */
function withoutFinishWords(reflection: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...reflection };
  delete copy.summary;
  delete copy.verified;
  return copy;
}

/** The same decision without the `noWorkspaceChange` DECLARATION — the words, without the claim. */
function withoutWorkspaceDeclaration(reflection: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...reflection };
  delete copy.noWorkspaceChange;
  return copy;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

export async function runFinishExecutionCheck(checkFn: CheckFn): Promise<void> {
  const MODEL_SUMMARY =
    "unit-0.ts (1 line): its own text — `export const payload = \"observed unit text " +
    "observed unit text observed unit text observed unit text observed unit text " +
    "observed unit text observed unit text observed unit text observed unit text " +
    "observed unit text observed unit text observed unit text observed unit text " +
    "observed unit text observed unit text observed unit text observed unit text " +
    "observed unit text ` — is this run's result for the one unit in scope.";
  const MODEL_VERIFIED = "read_file unit-0.ts returned the line quoted above, in full, once.";
  const ACCEPT_REFLECTION = {
    criterionId: "C1",
    decision: "finish",
    rationale: "the one unit in scope has its result and nothing else was asked",
    evidenceRefs: [],
    summary: MODEL_SUMMARY,
    verified: MODEL_VERIFIED,
    // The model's OWN declaration, carried through unchanged: MEASURED while building this, every
    // arm was refused by the delivery gate ("no project files were changed in this run") until the
    // claim travelled with the decision. The host never writes it.
    noWorkspaceChange: true,
    findings: [],
  };

  // ── 1 + 6: the decision executes, and the receipt says so ─────────────────
  const accepted = await runFinishFixture({ tag: "accept", reflection: ACCEPT_REFLECTION });
  checkFn(
    "(1) a reflection that decides `finish` WITH the finishing words ends `finished`, on the model's own summary",
    accepted.stopReason === "finished" && accepted.summary === MODEL_SUMMARY,
    JSON.stringify({
      stopReason: accepted.stopReason,
      modelWrote: MODEL_SUMMARY.slice(0, 160),
      receiptSummary: accepted.summary.slice(0, 160),
      identical: accepted.summary === MODEL_SUMMARY,
    }),
  );
  checkFn(
    "(1) it goes through the ORDINARY finish path: one accepted dispatch, the model's words, the ordinary tool ledger rows",
    accepted.injected.length === 1 &&
      accepted.injected[0].accepted === true &&
      accepted.injected[0].authoredWords === "model" &&
      accepted.injected[0].summaryChars === MODEL_SUMMARY.length &&
      accepted.kinds.includes("tool.prepared") &&
      accepted.kinds.includes("tool.succeeded"),
    JSON.stringify({
      injected: accepted.injected,
      toolKinds: accepted.kinds.filter((kind) => kind.startsWith("tool.")),
      finishToolCalls: accepted.finishToolCalls,
    }),
  );
  checkFn(
    "(6) the working set / ledger names the decision AND its execution, with what the run had spent when it decided",
    accepted.progressReviewed?.decision === "finish" &&
      String(accepted.progressReviewed?.summary || "") === MODEL_SUMMARY &&
      // `applyProgressDecision` writes the advice line the model sees; `renderRunWorkingSet` is
      // where it is rendered. Both are still written — the difference is that something reads it.
      accepted.nextAction.startsWith("finish") &&
      accepted.spentAtDecision > 0,
    JSON.stringify({
      decision: accepted.progressReviewed,
      nextAction: accepted.nextAction,
      renderedWorkingSet: accepted.renderedWorkingSet.slice(0, 400),
      spentAtDecision: accepted.spentAtDecision,
      spentAfterDecision: accepted.spentAfterDecision,
      note:
        "spentAtDecision is the run's spend the moment its own record chose finish; spentAfterDecision " +
        "is the tail it paid for the closing bookkeeping instead of the 37,334 it used to pay for re-reading",
    }),
  );

  // ── 4: a finish decision WITHOUT the words is today's behaviour ───────────
  const noWords = await runFinishFixture({
    tag: "no-words",
    reflection: withoutFinishWords(ACCEPT_REFLECTION),
  });
  checkFn(
    "(4) a finish decision WITHOUT the words falls back to today's behaviour, and says so",
    noWords.injected.length === 1 &&
      noWords.injected[0].executed === false &&
      // WHICH reason is recorded is asserted by the check below (the switch's own); here the
      // property is that a reason EXISTS and nothing was dispatched. MEASURED: naming the absent-
      // words text here reddened this check under the revert switch, which conflates the optional
      // field's honest half with the mechanism the switch reverts.
      String(noWords.injected[0].notExecutedBecause || "").length > 0 &&
      noWords.stopReason === "finished" &&
      noWords.summary.includes("fixture fallback") &&
      // The decision itself is untouched: still recorded, still rendered as the next action.
      noWords.progressReviewed?.decision === "finish" &&
      noWords.nextAction.startsWith("finish"),
    JSON.stringify({
      stopReason: noWords.stopReason,
      summary: noWords.summary.slice(0, 120),
      injected: noWords.injected,
      nextAction: noWords.nextAction,
      decision: noWords.progressReviewed,
    }),
  );

  // ── 3: every other decision executes nothing ─────────────────────────────
  const otherDecisions = await Promise.all(
    (["missing-fact", "edit", "delegate", "checkpoint"] as const).map(async (decision) =>
      runFinishFixture({
        tag: `nothing-${decision}`,
        reflection: {
          criterionId: "C1",
          decision,
          rationale: `scripted ${decision} decision`,
          evidenceRefs: [],
          findings: [],
          // Filled ON PURPOSE: even with the words present, a decision that is not `finish`
          // executes nothing, so the mechanism cannot be reached through another decision value.
          summary: MODEL_SUMMARY,
          verified: MODEL_VERIFIED,
          ...(decision === "missing-fact"
            ? { missingFact: "the port configured in this project", target: "read_file unit-0.ts" }
            : {}),
          ...(decision === "checkpoint"
            ? { nextCheckpoint: "resume from the durable working set" }
            : {}),
          ...(decision === "delegate" ? { target: "the remaining units" } : {}),
        },
      }),
    ),
  );
  checkFn(
    "(3) `missing-fact` / `edit` / `delegate` / `checkpoint` decisions execute NOTHING: no host finish, no injected row, no extra tool turn",
    otherDecisions.every(
      (arm) =>
        arm.injected.length === 0 &&
        arm.finishToolCalls <= 1 &&
        !arm.kinds.includes("action.injected"),
    ),
    JSON.stringify(
      otherDecisions.map((arm, index) => ({
        decision: ["missing-fact", "edit", "delegate", "checkpoint"][index],
        stopReason: arm.stopReason,
        injectedRows: arm.injected.length,
        actionRows: arm.kinds.includes("action.injected") ? 1 : 0,
        finishToolCalls: arm.finishToolCalls,
        decisionRecorded: arm.progressReviewed?.decision ?? null,
      })),
    ),
  );

  // ── 2: the PAIRED arm — the gate DENIES, and the run continues ────────────
  //
  // DENIED BY THE FINISH TOOL'S OWN PRE-EXISTING DELIVERY RULE, MEASURED with direct dispatches
  // before this fixture was written: the reflection's words carry no `noWorkspaceChange` and this
  // run changed no project file, so `finish` answers with `DELIVERY_REQUIRED_MESSAGE` — the SAME
  // text a model-issued call gets in that state. Nothing about the gate is changed by this
  // increment; the fixture only arranges for the gate to say no. The model then recovers the
  // ordinary way, with its OWN finish call carrying the declaration.
  const deniedReflection = withoutWorkspaceDeclaration({
    ...ACCEPT_REFLECTION,
    // Everything a finish decision needs except the declaration — the words, without the claim.
    summary: MODEL_SUMMARY,
    verified: MODEL_VERIFIED,
  });
  const denied = await runFinishFixture({
    tag: "deny",
    reflection: deniedReflection,
    modelFinishAfter: {
      summary: MODEL_SUMMARY,
      verified: MODEL_VERIFIED,
      noWorkspaceChange: true,
    },
  });
  checkFn(
    "(2) the PAIRED arm: the delivery gate DENIES the host-issued finish, and the run does NOT end there",
    denied.injected.length === 1 &&
      denied.injected[0].accepted === false &&
      denied.hostFinishCalls.length === 1 &&
      denied.stopReason === "finished" &&
      denied.summary === MODEL_SUMMARY,
    JSON.stringify({
      injected: denied.injected,
      hostFinishCalls: denied.hostFinishCalls,
      stopReason: denied.stopReason,
      summary: denied.summary.slice(0, 140),
      denial: denied.denial.slice(0, 240),
      note:
        "the second, ACCEPTED finish is the model's own — which is why the transcript counts one " +
        "finish call (the host's) and the receipt carries the same summary the model wrote",
    }),
  );
  checkFn(
    "(2) no new terminal reason appears: the ending is one this tree already had",
    ["finished", "incomplete", "budget", "error", "cancelled", "under-informed", "handoff"]
      .includes(denied.stopReason),
    JSON.stringify({ stopReason: denied.stopReason }),
  );
  checkFn(
    "(2) the denial is recorded exactly as a MODEL-ISSUED denial is: the same `finish not accepted yet` text, the same ledger kinds",
    denied.denial.startsWith("finish not accepted yet: no project files were changed in this run") &&
      denied.injected[0].denial === denied.denial &&
      denied.kinds.includes("tool.prepared") &&
      denied.kinds.includes("tool.succeeded"),
    JSON.stringify({
      denial: denied.denial.slice(0, 320),
      injectedDenial: String(denied.injected[0].denial || "").slice(0, 320),
      identical: denied.injected[0].denial === denied.denial,
      toolKinds: denied.kinds.filter((kind) => kind.startsWith("tool.")),
    }),
  );

  // ── 5: the revert switch ─────────────────────────────────────────────────
  //
  // Read INSIDE the production functions the checks drive (executeFinishDecision and
  // finishExecutionWithheldReason, finish.ts), never at the loop's call site.
  const reverted = await withSwitchAsync(REVERT_FINISH_EXECUTION_ENV, "1", () =>
    runFinishFixture({ tag: "reverted", reflection: ACCEPT_REFLECTION }),
  );
  checkFn(
    `(5) \`${REVERT_FINISH_EXECUTION_ENV}=1\` restores today's behaviour: the decision is recorded, nothing executes, the model finishes`,
    reverted.injected.length === 1 &&
      reverted.injected[0].executed === false &&
      // THE SWITCH'S OWN REASON, not the absent-words one: the switch is read INSIDE the
      // production function and this is where a reader can see that it was.
      reverted.injected[0].notExecutedBecause === `${REVERT_FINISH_EXECUTION_ENV}=1` &&
      reverted.stopReason === "finished" &&
      reverted.summary.includes("fixture fallback") &&
      reverted.progressReviewed?.decision === "finish" &&
      String(reverted.progressReviewed?.summary || "") === MODEL_SUMMARY &&
      reverted.hostFinishCalls.length === 0,
    JSON.stringify({
      stopReason: reverted.stopReason,
      summary: reverted.summary.slice(0, 120),
      injected: reverted.injected,
      decision: reverted.progressReviewed,
      hostFinishCalls: reverted.hostFinishCalls,
    }),
  );
  const revertedDenied = await withSwitchAsync(REVERT_FINISH_EXECUTION_ENV, "1", () =>
    runFinishFixture({
      tag: "reverted-deny",
      reflection: deniedReflection,
      modelFinishAfter: { summary: MODEL_SUMMARY, verified: MODEL_VERIFIED, noWorkspaceChange: true },
    }),
  );
  checkFn(
    "(5) and the switch changes nothing about what the gate refuses: with it set the host issues no call at all",
    revertedDenied.hostFinishCalls.length === 0 &&
      revertedDenied.injected.every((row) => row.executed !== true) &&
      revertedDenied.injected.every((row) => row.accepted !== false) &&
      revertedDenied.denial === "" &&
      revertedDenied.stopReason === "finished",
    JSON.stringify({
      injected: revertedDenied.injected,
      hostFinishCalls: revertedDenied.hostFinishCalls,
      denial: revertedDenied.denial.slice(0, 160),
      stopReason: revertedDenied.stopReason,
    }),
  );
  checkFn(
    "(5) the only ledger difference the mechanism makes, reverted against not: the `action.injected` row",
    (() => {
      const withoutActionRows = (run: FinishRun): string =>
        [...run.kinds].filter((kind) => kind !== "action.injected").sort().join(",");
      return withoutActionRows(accepted) === withoutActionRows(reverted);
    })(),
    JSON.stringify({
      acceptedOnly: accepted.kinds.filter((kind) => !reverted.kinds.includes(kind)),
      revertedOnly: reverted.kinds.filter((kind) => !accepted.kinds.includes(kind)),
      accepted: accepted.kinds,
    }),
  );

  // ── The schema: the words are OPTIONAL ───────────────────────────────────
  const parsedWith = ProgressDecisionSchema.safeParse({
    criterionId: "C1",
    decision: "finish",
    rationale: "done",
    evidenceRefs: [],
    decidedAt: new Date().toISOString(),
    summary: "the answer",
    verified: "read_file unit-0.ts",
  });
  const parsedWithout = ProgressDecisionSchema.safeParse({
    criterionId: "C1",
    decision: "finish",
    rationale: "done",
    evidenceRefs: [],
    decidedAt: new Date().toISOString(),
  });
  const parsedUnknown = ProgressDecisionSchema.safeParse({
    criterionId: "C1",
    decision: "finish",
    rationale: "done",
    evidenceRefs: [],
    decidedAt: new Date().toISOString(),
    inventedField: "x",
  });
  checkFn(
    "the schema takes a finish decision with AND without the two fields, and still rejects an unknown one (`.strict()`)",
    parsedWith.success &&
      parsedWithout.success &&
      parsedWith.data?.summary === "the answer" &&
      parsedWithout.data?.summary === undefined &&
      !parsedUnknown.success,
    JSON.stringify({ with: parsedWith.success, without: parsedWithout.success, unknownRejected: !parsedUnknown.success }),
  );

  // ── The package / `bands` decision ───────────────────────────────────────
  const packageRun = await runFinishFixture({
    tag: "package",
    reflection: {
      ...ACCEPT_REFLECTION,
      bands: {
        B0: "one unit, unit-0.ts, for criterion C1",
        B1: "unit-0.ts exports a payload string; its own text is the result",
        B2: "read_file unit-0.ts, one read, quoted in the summary",
        B3: "verified by the read; nothing about this package remains unverified",
        exact: [{ ref: "unit-0.ts:1", note: "the payload export", quote: "export const payload" }],
        openQuestions: [],
      },
    },
    delegatedRole: "analyze",
    workspaceScope: ["unit-0.ts"],
    maxIterations: 10,
  });
  checkFn(
    "(a) a delegated package's reflection authors `bands`: the durable self-view is the MODEL's text, `writtenBy: child`",
    packageRun.stopReason === "finished" &&
      packageRun.injected[0]?.authoredBands === "model" &&
      packageRun.bands?.writtenBy === "child" &&
      packageRun.bands?.B0 === "one unit, unit-0.ts, for criterion C1" &&
      String(packageRun.bands?.B1 || "").includes("payload string") &&
      (packageRun.bands?.exact as Array<{ ref?: string }> | undefined)?.[0]?.ref === "unit-0.ts:1",    JSON.stringify({
      stopReason: packageRun.stopReason,
      injected: packageRun.injected,
      bands: packageRun.bands,
    }),
  );
  const packageNoBands = await runFinishFixture({
    tag: "package-no-bands",
    reflection: ACCEPT_REFLECTION,
    delegatedRole: "analyze",
    workspaceScope: ["unit-0.ts"],
    maxIterations: 10,
  });
  checkFn(
    "(b) a package that offers none is recorded as ABSENT, and the host fills in NO text of its own",
    packageNoBands.injected[0]?.authoredBands === "absent" &&
      // `publishPackageBands` (pre-existing) derives the handle's STRUCTURE from run state and
      // lifts `B1` out of the model's own summary — so every band is either the model's words or
      // a run fact, and `writtenBy: "host"` is the artifact's own flag saying the child did not
      // author the bands. Nothing here is invented by this increment.
      packageNoBands.bands?.writtenBy === "host" &&
      String(packageNoBands.bands?.B1 || "").startsWith(MODEL_SUMMARY.slice(0, 40)),
    JSON.stringify({ injected: packageNoBands.injected, bands: packageNoBands.bands }),
  );
  checkFn(
    "`bands` is a PACKAGE's field only: it is on a package's finish schema and on no other run's",
    !Object.prototype.hasOwnProperty.call(
      (finishParametersFor({}).properties as Record<string, unknown>) || {},
      "bands",
    ) &&
      Object.prototype.hasOwnProperty.call(
        (finishParametersFor({ packageRole: "analyze" }).properties as Record<string, unknown>) || {},
        "bands",
      ) &&
      packageRun.injected[0]?.authoredBands === "model" &&
      accepted.injected[0]?.authoredBands === "absent",
    JSON.stringify({
      parentHasBands: Object.prototype.hasOwnProperty.call(
        (finishParametersFor({}).properties as Record<string, unknown>) || {},
        "bands",
      ),
      packageHasBands: Object.prototype.hasOwnProperty.call(
        (finishParametersFor({ packageRole: "analyze" }).properties as Record<string, unknown>) || {},
        "bands",
      ),
      ordinaryRunBands: accepted.injected[0]?.authoredBands ?? null,
    }),
  );
  checkFn(
    "extractProgressDecisionBands narrows to the shape the ONE parser reads, and returns nothing for a non-finish decision",
    (() => {
      const offered = extractProgressDecisionBands(
        ProgressDecisionSchema.parse({
          criterionId: "C1",
          decision: "finish",
          rationale: "done",
          evidenceRefs: [],
          decidedAt: new Date().toISOString(),
          bands: {
            B0: " cue ",
            B1: "grasp",
            exact: [{ ref: "a.ts:1", note: "n" }, { note: "no ref, dropped" }],
            openQuestions: ["q"],
            notABandField: "x",
          },
        }),
      );
      const notFinish = extractProgressDecisionBands(
        ProgressDecisionSchema.parse({
          criterionId: "C1",
          decision: "edit",
          rationale: "done",
          evidenceRefs: [],
          decidedAt: new Date().toISOString(),
          bands: { B0: "cue" },
        }),
      );
      return (
        offered?.B0 === " cue " &&
        offered?.B1 === "grasp" &&
        (offered?.exact || []).length === 1 &&
        offered?.exact?.[0]?.ref === "a.ts:1" &&
        !Object.prototype.hasOwnProperty.call(offered || {}, "notABandField") &&
        notFinish === undefined
      );
    })(),
    JSON.stringify({
      offered: extractProgressDecisionBands(
        ProgressDecisionSchema.parse({
          criterionId: "C1",
          decision: "finish",
          rationale: "done",
          evidenceRefs: [],
          decidedAt: new Date().toISOString(),
          bands: { B0: " cue ", B1: "grasp", exact: [{ ref: "a.ts:1" }, { note: "x" }], openQuestions: ["q"] },
        }),
      ) ?? null,
      notFinish: extractProgressDecisionBands(
        ProgressDecisionSchema.parse({
          criterionId: "C1",
          decision: "edit",
          rationale: "done",
          evidenceRefs: [],
          decidedAt: new Date().toISOString(),
          bands: { B0: "cue" },
        }),
      ) ?? null,
    }),
  );

  // ── The switch, read where the checks can reach it ───────────────────────
  const fixtureFinishRegistry = (): Registry => {
    const registry = new Registry();
    registry.register({
      name: "finish",
      description: "fixture",
      // THE REAL finish SCHEMA, so the fixture's dispatch validates exactly what a real one does
      // (MEASURED: a hand-written two-field schema made `registry.dispatch` refuse BOTH
      // `verified` and `noWorkspaceChange` as additional properties, which looked like the host
      // inventing an argument and was only the fixture's own contract being narrower than the
      // tool's).
      parameters: FINISH_PARAMETERS,
      handler: async () => ({ ok: true, output: "run finished" }),
      toolsets: ["core"],
    });
    return registry;
  };
  checkFn(
    "the revert switch is read INSIDE the production function, not at a call site — and the two facts that withhold a host finish are the switch and an absent summary",
    withSwitch(REVERT_FINISH_EXECUTION_ENV, "1", () =>
      finishExecutionWithheldReason({ decision: { summary: "a summary" }, registry: fixtureFinishRegistry() }),
    ) === `${REVERT_FINISH_EXECUTION_ENV}=1` &&
      finishExecutionWithheldReason({ decision: {}, registry: fixtureFinishRegistry() }) ===
        "the recorded finish decision carried no summary text" &&
      finishExecutionWithheldReason({ decision: { summary: "x" }, registry: fixtureFinishRegistry() }) === null &&
      finishExecutionWithheldReason({ decision: { summary: "x" }, registry: new Registry() }) ===
        "no finish tool is registered for this run",
    JSON.stringify({
      withSwitch: withSwitch(REVERT_FINISH_EXECUTION_ENV, "1", () =>
        finishExecutionWithheldReason({ decision: { summary: "x" }, registry: fixtureFinishRegistry() }),
      ),
      noWords: finishExecutionWithheldReason({ decision: {}, registry: fixtureFinishRegistry() }),
      noTool: finishExecutionWithheldReason({ decision: { summary: "x" }, registry: new Registry() }),
      nothingWithheld: finishExecutionWithheldReason({ decision: { summary: "x" }, registry: fixtureFinishRegistry() }),
    }),
  );

  // ── A direct dispatch: the execute path without a run ────────────────────
  //
  // ISOLATED CLASP_HOME: `registry.dispatch` consults the incident index, which lives under
  // `claspHome()` — an incident from an earlier run of this very check would annotate the output
  // with "[Matching operational observations…]" and make the assertion below measure the probe's
  // own history instead of this dispatch. MEASURED: that is exactly what the first version did.
  const directHome = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-finish-exec-home-"));
  const direct = await withSwitchAsync("CLASP_HOME", directHome, () =>
    executeFinishDecision({
      decision: { summary: "direct summary", verified: "direct verified" },
      registry: fixtureFinishRegistry(),
      ctx: {
        root: directHome,
        runId: "run_finish_exec_direct",
        approval: async () => "allow",
        checkpoints: new CheckpointStore(directHome),
      },
      callId: "host_finish_direct",
    }),
  );
  fs.rmSync(directHome, { recursive: true, force: true });
  checkFn(
    "a direct execute carries the words verbatim through the ordinary dispatch, and names who wrote what",
    direct.executed &&
      direct.denied === false &&
      direct.callId === "host_finish_direct" &&
      direct.args.summary === "direct summary" &&
      direct.args.verified === "direct verified" &&
      // HOST-FACT FIELDS ARE NOT INVENTED: the host sets no `blocked` and no `noWorkspaceChange`.
      direct.args.blocked === undefined &&
      direct.args.noWorkspaceChange === undefined &&
      direct.output === "run finished" &&
      direct.authored.words === "model" &&
      direct.authored.bands === "absent" &&
      direct.authored.hostFacts.includes("workspaceMutated"),
    JSON.stringify({ callId: direct.callId, args: direct.args, authored: direct.authored, output: direct.output }),
  );
  checkFn(
    "the bands a decision offers are read by the finish tool's OWN parser (caps, pins, whitespace) — not by a second one here",
    (() => {
      const parsed = parseFinishArgs({
        summary: "s",
        bands: {
          B0: "  spaced   out  ",
          B1: "x".repeat(4_000),
          exact: Array.from({ length: 20 }, (_unused, index) => ({ ref: `f.ts:${index}` })),
          openQuestions: ["q1"],
        },
      });
      return (
        parsed.bands?.B0 === "spaced out" &&
        String(parsed.bands?.B1 || "").length === 1_600 &&
        (parsed.bands?.exact || []).length === 12 &&
        parsed.bands?.openQuestions?.[0] === "q1"
      );
    })(),
    JSON.stringify({
      parsed: parseFinishArgs({
        summary: "s",
        bands: {
          B0: "  spaced   out  ",
          B1: "x".repeat(4_000),
          exact: Array.from({ length: 20 }, (_unused, index) => ({ ref: `f.ts:${index}` })),
          openQuestions: ["q1"],
        },
      }).bands,
    }),
  );
  checkFn(
    "the run's own record keeps the words and NOT the self-view: `lastDecision` carries no unbounded band object",
    accepted.progressReviewed?.bands === undefined &&
      accepted.progressReviewed?.summary === MODEL_SUMMARY &&
      packageRun.progressReviewed?.bands === undefined &&
      packageRun.bands?.writtenBy === "child",
    JSON.stringify({
      ordinaryDecision: accepted.progressReviewed,
      packageDecisionSummary: packageRun.progressReviewed?.summary === MODEL_SUMMARY,
      packageDecisionBands: packageRun.progressReviewed?.bands ?? null,
      packageArtifactBands: packageRun.bands?.B0 ?? null,
    }),
  );
  checkFn(
    "the fixtures ran in isolated temp roots: no run was left behind in this repository",
    !fs.existsSync(path.join(process.cwd(), ".clasp", "runs", accepted.runId)) &&
      !fs.existsSync(path.join(process.cwd(), ".clasp", "runs", denied.runId)),
    JSON.stringify({ acceptedRun: accepted.runId, deniedRun: denied.runId, cwd: process.cwd() }),
  );
}

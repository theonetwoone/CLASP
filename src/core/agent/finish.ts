// The finish tool — how the model declares the run complete. Its argument
// schema is defined exactly once here. Phase 4 adds the standard
// self-assessment: `assessment` (how the work measures against the served
// ## STANDARD block, point by point) and `verified` (what the model actually
// ran/observed). Both are optional in the schema — the LOOP makes assessment
// required when a standard was served (see registerFinishTool options), so
// the same schema serves standard and non-standard runs.
//
// Honesty gate: finish is rejected (corrective) unless the run mutated the
// workspace, or the model explicitly declares noWorkspaceChange / blocked.

import { Registry, ToolResult } from "../tools/registry";
import type { ToolContext } from "../tools/registry";
import { validateReportHandover } from "../tools/reports";
import {
  assessDesignLanguageGate,
  assessHostVerificationGate,
  assessResearchHonestyGate,
  assessReskinGate,
  DeliveryEvidence,
  hostVerificationCloseOutMessage,
  hostVerificationEvidence,
  hostVerificationFingerprint,
  requiresWorkspaceDelivery,
  WORKSPACE_DELIVERY_REQUIRED_MESSAGE,
} from "./delivery-gate";
import {
  assessUnmetCriterionContinuation,
  newUnmetCriterionContinuationState,
  type UnmetCriterionContinuationState,
} from "./continuation";
import {
  HOST_VERIFICATION_DEFAULT_TIMEOUT_MS,
  hostVerificationSkipped,
  verifyWorkspace,
  type HostVerificationResult,
} from "./host-verification";
import { RunLedger } from "../kernel/run-ledger";
import { assessResearchBreadthGate } from "./research-breadth";
import { assessDesignDirectionGate } from "./design-direction";
import { delegatedGoalText } from "./task-input";
import {
  BrainJudgmentMode,
} from "./brain-judgment";
import {
  claimsCompleteIngest,
  INGEST_COVERAGE_INCOMPLETE_MESSAGE,
  INGEST_PARTIAL_ACK_DISHONEST_MESSAGE,
  INGEST_PARTIAL_ACK_TOO_EARLY_MESSAGE,
  looksLikePartialIngestAck,
} from "../media/ingest-coverage";
import type { Provider } from "../providers/types";
import type { ProgressDecisionBands, ReasoningConfig } from "../kernel/contracts";
import type { ModelDose } from "../memory/field";
import { deriveChildBandView, parentRunIdOf, readChildBandView, writeChildBandView } from "./depth-handle";
import {
  judgeTaskCompletion,
  assessTaskVerdict,
  type TaskEvidenceEntry,
  type TaskCompletionVerdict,
  type TaskRunContract,
} from "./task-controller";

export const FINISH_TOOL_NAME = "finish";
/**
 * Below this many characters of this run's own evidence for a unit, a quotation cannot fairly
 * be demanded — there is nothing substantial to quote. Set from the shape that failed: the
 * packages whose claims the source-claim audit refused had read their units in full.
 */
const EXACT_EVIDENCE_MIN_CHARS = 200;

export interface FinishArgs {
  summary: string;
  /** Point-by-point self-assessment against the served standard. */
  assessment?: string;
  /** What the model actually ran/observed to confirm the work. */
  verified?: string;
  /** Cannot complete — user must intervene. Ends as incomplete, not success. */
  blocked?: boolean;
  /** Intentional answer-only / nothing to edit in the sandbox. */
  noWorkspaceChange?: boolean;
  /** Explicit ack that ingest coverage is still partial (survey/pass N). */
  coveragePartialAck?: boolean;
  /**
   * A DELEGATED PACKAGE'S OWN COMPACTED SELF-VIEW (depth-handle.ts). Present only in a
   * package's schema. It is what a later follow-up question is answered from, so the
   * child does not have to re-read everything it already read — see `packageRole` below.
   */
  bands?: FinishBands;
}

export interface FinishBands {
  B0?: string;
  B1?: string;
  B2?: string;
  B3?: string;
  exact?: Array<{ ref?: string; note?: string; quote?: string }>;
  openQuestions?: string[];
}

const BAND_CHARS = { B0: 600, B1: 1_600, B2: 1_600, B3: 1_200 };
const MAX_BAND_PINS = 12;

/**
 * The package's band schema. Added to the finish schema ONLY for a delegated child
 * (`opts.packageRole`), so the parent's and every ordinary run's tool contract is
 * byte-identical to what it was: this field is a package's job, not a run's.
 */
export const FINISH_PACKAGE_BANDS_SCHEMA: Record<string, unknown> = {
  type: "object",
  description:
    "Your own compacted self-view, published with your result. A follow-up question about this " +
    "package is answered from these bands, so write them as the thing a reader who never saw your " +
    "transcript needs: what you were asked (B0), what you established (B1), how (B2), how far to " +
    "trust it (B3), and the exact addresses that prove each claim (E). Keep them dense; you are not " +
    "repeating your summary, you are compacting it.",
  properties: {
    B0: { type: "string", description: "cue: what this package was asked, one line" },
    B1: {
      type: "string",
      description:
        "grasp: the result itself — one line per unit in scope if you own several, each naming what " +
        "was observed and where",
    },
    B2: {
      type: "string",
      description: "enact: how the result was produced — the units read and the move that answered them",
    },
    B3: {
      type: "string",
      description:
        "calibration: how far to trust this — what you verified, what remains unverified, and where " +
        "your evidence stops",
    },
    exact: {
      type: "array",
      description:
        "exact pins: file:line, evidence references, URLs — the addresses a later reader reopens to " +
        "check a claim. Add `quote` only for text you actually read.",
      items: {
        type: "object",
        properties: {
          ref: { type: "string" },
          note: { type: "string" },
          quote: { type: "string" },
        },
        required: ["ref"],
      },
    },
    openQuestions: {
      type: "array",
      items: { type: "string" },
      description: "what this package could not settle and the parent may have to",
    },
  },
};

export function finishParametersFor(opts: FinishToolOptions): Record<string, unknown> {
  if (opts.packageRole !== "analyze" && opts.packageRole !== "implement") return FINISH_PARAMETERS;
  return {
    ...FINISH_PARAMETERS,
    properties: {
      ...(FINISH_PARAMETERS.properties as Record<string, unknown>),
      bands: FINISH_PACKAGE_BANDS_SCHEMA,
    },
  };
}

function parseFinishBands(raw: unknown): FinishBands | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: FinishBands = {};
  const take = (key: "B0" | "B1" | "B2" | "B3"): void => {
    const value = String(obj[key] ?? "").replace(/\s+/g, " ").trim();
    if (value) out[key] = value.slice(0, BAND_CHARS[key]);
  };
  take("B0");
  take("B1");
  take("B2");
  take("B3");
  if (Array.isArray(obj.exact)) {
    const pins: NonNullable<FinishBands["exact"]> = [];
    for (const item of obj.exact) {
      if (!item || typeof item !== "object") continue;
      const pin = item as Record<string, unknown>;
      const ref = String(pin.ref ?? "").trim().slice(0, 500);
      if (!ref) continue;
      const note = String(pin.note ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      const quote = String(pin.quote ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
      pins.push({ ref, ...(note ? { note } : {}), ...(quote ? { quote } : {}) });
      if (pins.length >= MAX_BAND_PINS) break;
    }
    if (pins.length) out.exact = pins;
  }
  if (Array.isArray(obj.openQuestions)) {
    const questions = obj.openQuestions
      .map((item) => String(item ?? "").replace(/\s+/g, " ").trim().slice(0, 400))
      .filter(Boolean)
      .slice(0, 8);
    if (questions.length) out.openQuestions = questions;
  }
  return Object.keys(out).length ? out : undefined;
}

export const FINISH_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description:
        "User-facing answer or delivery text shown as ANSWER/RESULT in the UI. " +
        "Put the actual answer here (e.g. describe the image / answer the ask) — " +
        "not meta lines like 'analyzed the image accurately'. " +
        "Also note what remains unverified, if anything.",
    },
    assessment: {
      type: "string",
      description:
        "Self-assessment against served ## STANDARD and/or ## EXPECTATIONS, " +
        "addressed point by point. REQUIRED whenever those blocks were shown. " +
        "Not a substitute for summary.",
    },
    verified: {
      type: "string",
      description:
        "Evidence checklist: tools/observations that confirm the work. " +
        "This must be evidence text, not true/false; omit it if no evidence was observed. " +
        "Do not put the primary user-facing answer only here — that belongs in summary.",
    },
    blocked: {
      type: "boolean",
      description:
        "Set true when you cannot complete the task and the user must intervene. " +
        "Ends the run as incomplete (not a successful delivery).",
    },
    noWorkspaceChange: {
      type: "boolean",
      description:
        "Set true when no project files needed changing (answer-only, inspect-only, or " +
        "you only opened/previewed an existing file). Required to finish successfully if " +
        "you never wrote/edited/deleted files.",
    },
    coveragePartialAck: {
      type: "boolean",
      description:
        "Set true only when ingest coverage is still PARTIAL and your summary honestly says so " +
        "(survey / pass N — not whole-book COMPLETE). Required to finish while coverage is incomplete.",
    },
  },
  required: ["summary"],
};

function truthyFlag(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "true" || s === "1" || s === "yes" || s === "on";
  }
  return false;
}

export function parseFinishArgs(args: Record<string, unknown>): FinishArgs {
  const assessment = typeof args.assessment === "string" ? args.assessment.trim() : "";
  const verified = typeof args.verified === "string" ? args.verified.trim() : "";
  const blocked = truthyFlag(args.blocked);
  const noWorkspaceChange = truthyFlag(args.noWorkspaceChange);
  const coveragePartialAck = truthyFlag(args.coveragePartialAck);
  const bands = parseFinishBands(args.bands);
  return {
    summary: String(args.summary ?? ""),
    ...(assessment ? { assessment } : {}),
    ...(verified ? { verified } : {}),
    ...(blocked ? { blocked: true } : {}),
    ...(noWorkspaceChange ? { noWorkspaceChange: true } : {}),
    ...(coveragePartialAck ? { coveragePartialAck: true } : {}),
    ...(bands ? { bands } : {}),
  };
}

export interface FinishToolOptions {
  /** Set by the loop when a ## STANDARD block was served: finish calls
   *  without an assessment are corrected (not failed) and the run continues.
   *  May be a getter so mid-run UI writes can flip craft delivery on. */
  requireAssessment?: boolean | (() => boolean);
  /** Returns true once any successful mutates:true tool ran this run. */
  workspaceMutated?: () => boolean;
  /**
   * Host support text appended to the workspace-delivery refusal — the place where
   * the loop says what the model could not know. When the window-shaped lease
   * deferred `workspace`, this refusal names `write_file` (a tool that is not on
   * the model's schema), which is a loop generator rather than a correction.
   * MEASURED (`run_example_05f243`, 2026-11-25): lease served
   * base/research/artifact-inspection/baseline, deferred `workspace`; the model
   * looped read_file/run_notes/todo for 20+ turns while this exact refusal kept
   * demanding a write no served tool could perform. The callback may also open
   * the capability; an empty string means there is nothing to add.
   */
  deliveryBarrierRemedy?: () => string;
  /**
   * Returns true when memory_write / research_capsule_write / skill_save
   * succeeded this run. Satisfies delivery only when workspace delivery is NOT required.
   */
  knowledgeMutated?: () => boolean;
  /** Baseline/UI evidence for expectations-conditioned delivery honesty. */
  deliveryEvidence?: () => DeliveryEvidence;
  /** Contents of UI files written this run (path → text) for template-smell check. */
  uiContents?: () => Map<string, string>;
  /**
   * Last quality check while finish is still refusable. Runs after the process,
   * evidence and host-verification gates, immediately before `onFinish`; a
   * refusal returns the corrective message to the model and keeps the run open.
   * Used for the pre-finish craft/visual self-review measured on run
   * `run_example_77dfc7` (the terminal-only craft verdict could not be acted on).
   */
  preFinishReview?: (args: FinishArgs) => Promise<
    { ok: true; limitation?: string } | { ok: false; message: string; exhausted?: boolean }
  >;
  /** When true, reject thin meta summaries that hide the real answer. */
  requireSubstantiveSummary?: () => boolean;
  isMetaSummary?: (summary: string) => boolean;
  /** True when .clasp/ingest-coverage.json exists and done=false. */
  ingestCoverageIncomplete?: () => boolean;
  /**
   * When false, coveragePartialAck cannot replace complete-source coverage.
   * Explicit survey/sample asks and an operator override remain valid.
   */
  ingestPartialAckAllowed?: () => boolean;
  /** Skill-from-result capture: finish requires skill_save (+ capsule). */
  skillCaptureRequired?: () => boolean;
  skillSavedThisRun?: () => boolean;
  skillCapsuleThisRun?: () => boolean;
  skillCaptureMessage?: string;
  /** Ingest/digest ask: finish requires a reconstruction-tested proposal unless skip had usable capsules. */
  ingestMemoryRequired?: () => boolean;
  ingestMemorySatisfied?: () => boolean;
  ingestMemoryMessage?: string;
  /** PLAN MODE: finish requires plan_write this run. */
  planModeActive?: () => boolean;
  planWrittenThisRun?: () => boolean;
  planFinishMessage?: string;
  /** Provider used for the independent criterion audit. */
  provider?: Provider;
  /** Optional provider used only for the fresh, no-tools completion audit. */
  taskAuditProvider?: Provider;
  brainJudgment?: BrainJudgmentMode;
  /** Working task text for criterion-auditor context. */
  task?: () => string;
  /** Actual served ## STANDARD body for the finish judge. */
  standardText?: () => string | undefined;
  /** Invariant task contract and bounded view over the durable evidence ledger. */
  taskContract?: () => TaskRunContract | null;
  taskEvidence?: () => TaskEvidenceEntry[];
  taskEffort?: () => ModelDose;
  taskReasoning?: () => ReasoningConfig;
  /** Observe the model verifier so memory credit can require real completion evidence. */
  onTaskCompletionVerdict?: (verdict: TaskCompletionVerdict) => void;
  /**
   * The verifier produced no verdict (provider or parse failure). Recorded so a run
   * whose criteria all read "unknown" has a stated cause in its own traces; the
   * verifier stays additive either way.
   */
  onVerifierFailure?: (message: string) => void;
  /** Assess the fresh proposed criteria before publishing the unified verdict. */
  assessCompletion?: (draft: TaskRunContract) => {
    accepted: boolean;
    remaining: Array<{ id: string; status: string; rationale: string }>;
    nextAction?: { criterionId: string; action: string };
  };
  /** Record deterministic semantic detectors as evidence, never authority. */
  recordTaskSensor?: (entry: TaskEvidenceEntry) => void;
  /**
   * Present ONLY for a delegated work package: the units in its scope. A package's
   * deliverable is one result per unit, and the summary is where those results leave the
   * package, so a multi-unit package whose summary omits a unit is refused with the missing
   * units named (see the DELEGATED PACKAGE BAR block).
   */
  packageScope?: string[];
  /**
   * The role this delegated package was dispatched with. An `analyze` package is
   * read-only by construction — engine-session's delegated deny list removes
   * `write_file` / `edit_file` / `create_dir` from its registry — so the
   * workspace-delivery requirement below can never be satisfied by it, and
   * demanding it turns the package's only legal finish (noWorkspaceChange) into a
   * loop that burns the package's allowance.
   *
   * MEASURED (`run_example_75b74c_pkg1`/`_pkg5`, 2026-09-28): both packages
   * completed their per-unit results, called finish with noWorkspaceChange=true,
   * and were refused with "this ask requires delivering files this run … write_file
   * a new or fully rewritten page" — a write their own schema denied. They then
   * spent their remaining allowance (pkg1 had ~60k of its 135k left at the refusal)
   * and ended on `budget` with the criterion unclosed, so `delegate_tasks` returned
   * ok:false for every batch and the parent checkpointed the run as incomplete.
   */
  packageRole?: "analyze" | "implement";
  taskRemainingIterations?: () => number;
  taskRemainingTokens?: () => number;
  taskRemainingToolCalls?: () => number;
  /**
   * This run's token cap (0 = uncapped), from the loop's own `maxRunTokens`. Read together with
   * `taskRemainingTokens` by the unmet-criterion continuation, so its affordability test is the
   * LOOP's inequality (`tokenBudgetRefusal`) against the run's real cap rather than a guess.
   */
  taskMaxTokens?: () => number;
  signal?: AbortSignal;
  /** Optional: distill finish denials into pending failure capsules. */
  onFinishDenied?: (reason: string, denyCount: number) => void;
  /**
   * Instruct front-door: refuse finish(blocked) — hand_to_main instead —
   * and keep finish limited to light noWorkspaceChange answers.
   */
  instructFront?: boolean;
  /**
   * The project's own end-of-run check (tsc/tests/lint) gates a mutating
   * finish. Set false ONLY for a host that deliberately has no project-check
   * capability; a skipped check is then reported as `disabled by policy`, never
   * as a verified success. Default: enabled.
   */
  hostVerificationEnabled?: boolean | (() => boolean);
  /** Per-check wall-clock budget. Default HOST_VERIFICATION_DEFAULT_TIMEOUT_MS. */
  hostVerificationTimeoutMs?: number;
  /** Observe the verification result (diagnostics / host UI). Additive only. */
  onHostVerification?: (result: HostVerificationResult) => void;
}

/** The corrective message returned when assessment is required but missing. */
export const ASSESSMENT_REQUIRED_MESSAGE =
  "finish not accepted yet: a STANDARD and/or EXPECTATIONS block was served. " +
  "Call finish again with the `assessment` field addressing the bar point by " +
  "point — how does the delivered work measure against each point (and what " +
  "you learned from the baseline corpus, if any)?";

/** Corrective when finish claims done without delivery evidence or an explicit flag. */
export const DELIVERY_REQUIRED_MESSAGE =
  "finish not accepted yet: no project files were changed in this run. " +
  "Either write/edit/create/delete files to deliver the work, or call finish again with " +
  "`noWorkspaceChange: true` (intentional answer-only / nothing to edit) or " +
  "`blocked: true` (cannot proceed — user must intervene), plus an honest summary.";

function finishNeedsAssessment(opts: FinishToolOptions): boolean {
  const raw = opts.requireAssessment;
  if (typeof raw === "function") return raw() === true;
  return raw === true;
}

/**
 * PUBLISH THE PACKAGE'S BANDS WHILE THE CHILD IS STILL THE ONE HOLDING THEM.
 *
 * A delegated package compacts itself here, at the moment it declares itself done, because
 * this is the only point in the run where the child's own account of what it established is
 * in hand. The dispatcher finalizes the view afterwards (stopReason, acceptance, audit
 * status, usage and the evidence references are facts about the RUN, not claims the child
 * gets to make), so what is written here is deliberately provisional on every factual field
 * and authoritative only on the bands.
 *
 * A write failure never changes the finish decision: the packaging is additive, and the
 * dispatcher can always lift bands mechanically from the child's own report.
 */
function publishPackageBands(
  parsed: FinishArgs,
  ctx: { root: string; runId: string },
  opts: FinishToolOptions,
): { path?: string; writtenBy?: "child" | "host"; error?: string } {
  if (!opts.packageRole) return {};
  try {
    const existing = readChildBandView(ctx.root, ctx.runId);
    const authored: FinishBands | undefined =
      parsed.bands ??
      (existing && existing.writtenBy === "child"
        ? {
            B0: existing.B0,
            B1: existing.B1,
            B2: existing.B2,
            B3: existing.B3,
            ...(existing.exact.length ? { exact: existing.exact } : {}),
            ...(existing.openQuestions.length ? { openQuestions: existing.openQuestions } : {}),
          }
        : undefined);
    const evidenceRefs = (opts.taskEvidence?.() || [])
      .map((entry) => String(entry.evidenceRef || "").trim() || (entry.id ? `evidence://${ctx.runId}/${entry.id}` : ""))
      .filter(Boolean);
    const view = deriveChildBandView({
      parentRunId: parentRunIdOf(ctx.runId),
      runId: ctx.runId,
      role: opts.packageRole,
      goal: String(opts.task?.() || "").split(/\r?\n/)[0] || "",
      units: opts.packageScope || [],
      stopReason: parsed.blocked ? "incomplete" : "finished",
      accepted: parsed.blocked !== true,
      blocked: parsed.blocked === true,
      summary: parsed.summary,
      ...(parsed.verified ? { verified: parsed.verified } : {}),
      ...(parsed.assessment ? { assessment: parsed.assessment } : {}),
      evidenceRefs,
      ...(authored ? { authored } : {}),
    });
    return writeChildBandView(ctx.root, view)
      ? { path: `${ctx.runId}/child-bands.json`, writtenBy: view.writtenBy }
      : { error: "the run directory refused the banded self-view" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function hostVerificationEnabled(opts: FinishToolOptions): boolean {
  const raw = opts.hostVerificationEnabled;
  if (typeof raw === "function") return raw() !== false;
  return raw !== false;
}

// ---------------------------------------------------------------------------
// Host verification gate (the project's own check)
//
// The last thing between a mutating finish and an accepted success. It runs the
// project's own detected command (never a command derived from model output)
// and gates the finish on the result. See src/core/agent/host-verification.ts
// for the bounded runner and delivery-gate.ts for the deny/close-out policy.
// ---------------------------------------------------------------------------

/** Per-run accounting for the host-verification deny ceiling. */
interface HostVerificationState {
  /** Consecutive denials for the SAME failing verification. */
  streak: number;
  /** Total denials this run, across fingerprints. */
  total: number;
  /** Fingerprint of the last failing verification. */
  fingerprint: string;
}

function newHostVerificationState(): HostVerificationState {
  return { streak: 0, total: 0, fingerprint: "" };
}

/**
 * Durable receipt in the run ledger, so a failing check is attributable after
 * the run. A ledger fault must never decide whether the check gates the finish,
 * but it must not be hidden either: the outcome travels back into the finish
 * data instead of being swallowed.
 */
function recordHostVerificationReceipt(
  root: string,
  runId: string,
  result: HostVerificationResult,
): { recorded: boolean; error?: string } {
  try {
    RunLedger.forRun(root, runId).append("evidence.recorded", {
      kind: "host-verification",
      ...hostVerificationEvidence(result),
    });
    return { recorded: true };
  } catch (error) {
    return { recorded: false, error: error instanceof Error ? error.message : String(error) };
  }
}

interface HostVerificationGateOutcome {
  /** Corrective denial: return the tool result and do NOT call onFinish. */
  denied: boolean;
  /** Ceiling hit: call onFinish(blocked/unverified) with `message`. */
  terminal: boolean;
  /** Model-facing denial / close-out text. */
  message: string;
  /** Appended to an accepted finish output so a skip is never a silent pass. */
  suffix: string;
  data?: Record<string, unknown>;
}

/**
 * Run the project's own verification for a finish that would otherwise be
 * accepted, and decide whether it gates that finish.
 */
async function gateFinishOnHostVerification(input: {
  parsed: FinishArgs;
  root: string;
  runId: string;
  workspaceMutated: boolean;
  changedPaths?: string[];
  enabled: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  state: HostVerificationState;
  onResult?: (result: HostVerificationResult) => void;
}): Promise<HostVerificationGateOutcome> {
  // A blocked finish makes no success claim, so there is nothing to gate.
  if (input.parsed.blocked) {
    return { denied: false, terminal: false, message: "", suffix: "" };
  }

  let result: HostVerificationResult;
  if (input.enabled) {
    result = await verifyWorkspace({
      root: input.root,
      runId: input.runId,
      onlyIfMutated: true,
      // A mutated run may not itemise every path it touched; an EMPTY list is
      // this caller's explicit "nothing mutated" signal.
      ...(input.workspaceMutated
        ? input.changedPaths?.length
          ? { changedPaths: input.changedPaths }
          : {}
        : { changedPaths: [] }),
      ...(input.timeoutMs === undefined
        ? { timeoutMs: HOST_VERIFICATION_DEFAULT_TIMEOUT_MS }
        : { timeoutMs: input.timeoutMs }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } else {
    result = hostVerificationSkipped("disabled by policy", {
      root: input.root,
      runId: input.runId,
      detail: "this host turns the project's own end-of-run check off",
    });
  }

  const receipt = recordHostVerificationReceipt(input.root, input.runId, result);
  try {
    input.onResult?.(result);
  } catch {
    // Observers are additive; the gate decision never depends on them.
  }

  if (result.ran && !result.ok) {
    const fingerprint = hostVerificationFingerprint(result);
    input.state.streak =
      fingerprint === input.state.fingerprint ? input.state.streak + 1 : 1;
    input.state.fingerprint = fingerprint;
    input.state.total += 1;
  } else {
    // A passing or un-runnable check ends the failing streak: the next failure
    // is a new fact, not a repeat.
    input.state.streak = 0;
    input.state.fingerprint = "";
  }

  const assessment = assessHostVerificationGate(result, {
    streak: input.state.streak,
    total: input.state.total,
  });
  const data: Record<string, unknown> = {
    hostVerification: hostVerificationEvidence(result),
    hostVerificationReceipt: receipt,
    ...(result.unverified ? { hostVerificationUnverified: result.unverified } : {}),
  };

  if (assessment.denial) {
    return {
      denied: true,
      terminal: false,
      message: assessment.denial,
      suffix: "",
      data,
    };
  }
  if (result.ran && !result.ok) {
    // Deny ceiling reached: one terminal finish, explicitly unverified.
    return {
      denied: false,
      terminal: true,
      message: hostVerificationCloseOutMessage(result, input.parsed.summary, {
        denials: input.state.streak,
        total: input.state.total,
      }),
      suffix: "",
      data,
    };
  }
  return {
    denied: false,
    terminal: false,
    message: "",
    suffix: assessment.outputSuffix,
    data,
  };
}

/** Register finish bound to this run's completion callback (same-owner rebind). */
export function registerFinishTool(
  registry: Registry,
  onFinish: (args: FinishArgs) => void,
  opts: FinishToolOptions = {},
): void {
  let researchHonestyRepeats = 0;
  // Deny ceilings for the project's own check are per-run, like the auditor's.
  const hostVerificationState = newHostVerificationState();
  /**
   * Per-run accounting for the unmet-criterion continuation's own deny ceiling — the same shape and
   * the same lifetime as `hostVerificationState` above, because it is the same kind of rule: a
   * refusal that a run may only repeat a bounded number of times.
   */
  let unmetContinuationState: UnmetCriterionContinuationState = newUnmetCriterionContinuationState();
  /**
   * The run's spend and cap, as the loop reports them. `taskRemainingTokens` is a cap minus the
   * spend the loop maintains, so `spent = cap - remaining` and the arithmetic the continuation
   * checks is the LOOP's own — no second accounting of tokens exists here.
   */
  const runTokenCap = (): number => Math.max(0, Math.floor(Number(opts.taskMaxTokens?.()) || 0));
  const runTokensSpent = (): number => {
    const cap = runTokenCap();
    if (!(cap > 0)) return 0;
    const remaining = Number(opts.taskRemainingTokens?.());
    return Number.isFinite(remaining) && remaining >= 0 ? Math.max(0, cap - remaining) : 0;
  };
  registry.register(
    {
      name: FINISH_TOOL_NAME,
      description:
        "Declare the task complete. Call this ONLY when the work is done and " +
        "verified, or when you are blocked and the user must intervene. " +
        "Plain prose does not end a run. If you never changed project files, you " +
        "must set noWorkspaceChange=true or blocked=true." +
        (opts.packageRole
          ? " Publish your own compacted `bands` with this call: they are what a follow-up " +
            "question about this package is answered from, so the parent never has to re-run you."
          : "") +
        (finishNeedsAssessment(opts)
          ? " A STANDARD and/or EXPECTATIONS block was served: the assessment " +
            "field is required and must address the bar point by point."
          : ""),
      parameters: finishParametersFor(opts),
      handler: async (args, ctx): Promise<ToolResult> => {
        const parsed = parseFinishArgs(args);
        if (!parsed.blocked) {
          for (const reportPath of ctx.nativeReportPaths?.() || []) {
            const checked = validateReportHandover(ctx, reportPath);
            if (!checked.ok) return { ok: false, output: "", error: `finish not accepted yet: native report handover failed for ${reportPath}: ${checked.error}. Repair the report with present_report before claiming completion.`, data: { completionRejected: true } };
          }
        }
        /**
         * Every terminal finish publishes the package's bands first — the accepted one and
         * the host close-outs alike — so an addressable self-view exists for ANY child that
         * ended, including one that ended blocked or unverified. A publish failure is
         * recorded in the child's own ledger and never changes the finish decision.
         */
        const finishNow = (final: FinishArgs): void => {
          if (!final.blocked) {
            const reports = (ctx.nativeReportPaths?.() || []).map(reportPath => validateReportHandover(ctx, reportPath)).filter(result => result.ok && result.receipt);
            if (reports.length) {
              const links = reports.map(result => result.receipt!.exports.map(item => `[${item.format === "html" ? "Interactive HTML" : item.format.toUpperCase()}](<${item.path}>)`).join(" · "));
              final = { ...final, summary: final.summary + "\n\nNative report files:\n\n" + links.map(line => "- " + line).join("\n") + "\n\nThe HTML is interactive. Saved PDF, Office and data exports are snapshots of the saved scenario." };
            }
          }
          const published = publishPackageBands(final, ctx, opts);
          if (published.error) {
            try {
              // The run-ledger kinds are a closed set; this is recorded as evidence with its
              // own kind label, exactly as the host-verification receipt does.
              RunLedger.forRun(ctx.root, ctx.runId).append("evidence.recorded", {
                kind: "child-bands-failed",
                error: published.error,
              });
            } catch {
              // The receipt still names the child; only the self-view is missing.
            }
          }
          onFinish(final);
        };
        if (opts.instructFront === true && parsed.blocked) {
          return {
            ok: true,
            output:
              "finish not accepted yet: instruct front-door must not end with blocked=true. " +
              "Call hand_to_main with enhancedTask (and findings) so the main model continues, " +
              "or finish with noWorkspaceChange=true and a real user-facing summary for a light ask you fully answered.",
          };
        }
        const adaptiveTaskContract = opts.taskContract?.() ?? null;
        const planMode =
          opts.planModeActive?.() === true && opts.planWrittenThisRun?.() === true;
        // PLAN MODE with a saved plan = intentional non-mutating delivery.
        if (planMode) {
          parsed.noWorkspaceChange = true;
        }
        if (
          finishNeedsAssessment(opts) &&
          !adaptiveTaskContract &&
          !parsed.assessment &&
          !parsed.blocked &&
          !(opts.planModeActive?.() === true)
        ) {
          // Corrective, not a failure: ok stays true so the run keeps its
          // clean-failure accounting; the loop continues because onFinish
          // never fires. noWorkspaceChange skips the *delivery* sampling gate
          // below, not the assessment field when craft STANDARD/EXPECTATIONS apply.
          // PLAN MODE is exempt — the plan artifact is the deliverable, not craft taste.
          return { ok: true, output: ASSESSMENT_REQUIRED_MESSAGE };
        }
        // PLAN MODE: must persist a structured plan before finish.
        if (
          !parsed.blocked &&
          opts.planModeActive?.() === true &&
          opts.planWrittenThisRun?.() !== true
        ) {
          return {
            ok: true,
            output:
              opts.planFinishMessage ||
              "finish not accepted yet: PLAN MODE requires plan_write this run before finish.",
          };
        }
        const workspaceOk = opts.workspaceMutated?.() === true;
        const knowledgeOk = opts.knowledgeMutated?.() === true;
        const ev = opts.deliveryEvidence?.();
        // A read-only analyze package owns no workspace delivery: the parent does the
        // writing and assembles this package's report. The requirement is unsatisfiable
        // here by construction (see `packageRole`), so it must not be evaluated at all —
        // a package whose task text quotes the parent's redesign ask otherwise inherits
        // the parent's build bar and can never close.
        const analyzePackage = opts.packageRole === "analyze";
        const needsWorkspace = analyzePackage
          ? false
          : adaptiveTaskContract?.workspaceDelivery === "required"
            ? true
            : adaptiveTaskContract?.workspaceDelivery === "not_needed"
              ? false
              : ev ? requiresWorkspaceDelivery(ev) : false;
        // Knowledge writes count as delivery only for non-workspace asks (ingest/answer).
        const mutated = workspaceOk || (!needsWorkspace && knowledgeOk);
        if (!mutated && !parsed.blocked && !parsed.noWorkspaceChange) {
          return { ok: true, output: DELIVERY_REQUIRED_MESSAGE + (opts.deliveryBarrierRemedy?.() || "") };
        }
        // Make/showcase/compose/fresh-build: cannot "finish" by only previewing old files.
        // Plan mode with plan_write is exempt (scoping only).
        if (
          !planMode &&
          !workspaceOk &&
          !parsed.blocked &&
          parsed.noWorkspaceChange &&
          opts.deliveryEvidence &&
          needsWorkspace
        ) {
          return { ok: true, output: WORKSPACE_DELIVERY_REQUIRED_MESSAGE + (opts.deliveryBarrierRemedy?.() || "") };
        }
        /**
         * The research honesty gate applies to CONTRACTED runs too.
         *
         * It used to be skipped whenever an adaptive task contract existed — i.e. on exactly the
         * long, "worthy" asks that do the research. MEASURED (`run_example_5b3e66`, 2026-10-07): a
         * contracted redesign run spent its whole research step inside five galleries (awwwards 21,
         * bestwebsite.gallery 17, benhowdle.im 16, siteinspire 13, godly.website 3 URL mentions) and
         * never opened one candidate design; nothing refused it. The `research-listing-only` rule in
         * delivery-gate.ts was written for this exact failure and could not fire.
         */
        if (!parsed.blocked && ev) {
          const researchEvidence = opts.packageRole
            ? { ...ev, taskText: delegatedGoalText(ev.taskText || "") }
            : ev;
          const research = assessResearchHonestyGate(researchEvidence, parsed.assessment, parsed.summary);
          if (!research.ok) {
            researchHonestyRepeats += 1;
            /**
             * Count the corrective passes on OPEN RESEARCH NEEDS. The gate allows two, so an unmet need
             * that cannot be closed becomes a stated limitation of the delivery instead of an endless
             * loop — the same bounded-deny shape the rest of this gate uses.
             */
            if (research.code === "research-needs-open") {
              ev.researchNeedsAttempts = (ev.researchNeedsAttempts ?? 0) + 1;
            }

            const repeatedInsufficient =
              ((ev.deepResearchAttempts || 0) >= 2 && ev.deepResearchSufficient !== true) ||
              ((ev.researchWalkAttempts || 0) >= 2 && ev.researchWalkSufficient !== true);
            /**
             * Bound the listing-only refusal too. It is not covered by `repeatedInsufficient` (which
             * tracks deep_research/research_walk attempts), so without this a run that keeps finishing
             * on galleries would be refused forever. Three corrective passes, then the gap becomes a
             * stated limitation — the same bounded shape the rest of this gate uses.
             */
            const listingOnly = research.code === "research-listing-only";
            if ((repeatedInsufficient || listingOnly) && researchHonestyRepeats >= 3) {
              const reason =
                "Resumable checkpoint: research evidence remained insufficient after repeated finish attempts, so the run is stopping incomplete instead of burning more tokens.";
              finishNow({ ...parsed, summary: reason, blocked: true });
              return {
                ok: true,
                output: reason,
                data: {
                  assessment: parsed.assessment,
                  verified: parsed.verified,
                  blocked: true,
                  noWorkspaceChange: parsed.noWorkspaceChange,
                },
              };
            }
            return { ok: true, output: research.message || "finish not accepted yet: research evidence is insufficient." };
          }
          // Check whether a requested survey includes independent observations.
          const breadth = assessResearchBreadthGate(researchEvidence);
          if (!breadth.ok) {
            ev.researchBreadthAttempts = (ev.researchBreadthAttempts ?? 0) + 1;
            return {
              ok: true,
              output: breadth.message || "finish not accepted yet: research breadth is not met.",
            };
          }
          const direction = assessDesignDirectionGate(researchEvidence, parsed.assessment, parsed.summary);
          if (!direction.ok) {
            ev.directionAttempts = (ev.directionAttempts ?? 0) + 1;
            return {
              ok: true,
              output:
                direction.message ||
                "finish not accepted yet: name the observed design source(s) that informed the delivery.",
            };
          }
        }
        // Record signature hints without forcing a font, grid or animation count onto a new brief.
        if (!parsed.blocked && ev?.designLanguage && opts.uiContents) {
          try {
            const files = opts.uiContents();
            if (files.size) assessDesignLanguageGate(ev, files);
          } catch { /* Optional comparison, never fabricate a finding. */ }
        }
        // A fresh artifact can reproduce the previous structure under a new filename.
        if (!parsed.blocked && ev?.freshBuildAsk && ev.priorDeliveryFingerprint && opts.uiContents) {
          try {
            const reskin = assessReskinGate(ev, opts.uiContents());
            if (!reskin.ok) {
              ev.reskinAttempts = (ev.reskinAttempts ?? 0) + 1;
              return {
                ok: true,
                output: reskin.message || "finish not accepted yet: the delivery repeats the prior page's structure.",
              };
            }
          } catch { /* Optional comparison, never fabricate a finding. */ }
        }
        // Incomplete PDF/book coverage: cannot claim full ingest done.
        if (!parsed.blocked && opts.ingestCoverageIncomplete?.() === true) {
          if (!parsed.coveragePartialAck) {
            return { ok: true, output: INGEST_COVERAGE_INCOMPLETE_MESSAGE };
          }
          if (!adaptiveTaskContract && opts.ingestPartialAckAllowed?.() === false) {
            return { ok: true, output: INGEST_PARTIAL_ACK_TOO_EARLY_MESSAGE };
          }
          // Ack flag alone is not enough — summary must admit partial, not celebrate full success.
          if (
            !adaptiveTaskContract &&
            (!looksLikePartialIngestAck(parsed.summary) || claimsCompleteIngest(parsed.summary))
          ) {
            return { ok: true, output: INGEST_PARTIAL_ACK_DISHONEST_MESSAGE };
          }
        }
        // Skill capture from result: must skill_save + pending capsule.
        if (
          !parsed.blocked &&
          !adaptiveTaskContract &&
          opts.skillCaptureRequired?.() === true &&
          (!opts.skillSavedThisRun?.() || !opts.skillCapsuleThisRun?.())
        ) {
          return {
            ok: true,
            output:
              opts.skillCaptureMessage ||
              "finish not accepted yet: skill capture requires skill_save and a pending skill capsule.",
          };
        }
        // Ingest/digest ask: must leave usable memory — not hollow "already digested".
        if (
          !parsed.blocked &&
          !adaptiveTaskContract &&
          opts.ingestMemoryRequired?.() === true &&
          opts.ingestMemorySatisfied?.() !== true
        ) {
          return {
            ok: true,
            output:
              opts.ingestMemoryMessage ||
              "finish not accepted yet: ingest ask requires a reconstruction-tested memory_propose result from the finalized current-run notebook.",
          };
        }
        if (!String(parsed.summary ?? "").trim()) {
          return {
            ok: true,
            output:
              "finish not accepted yet: summary is required and must be non-empty.",
          };
        }
        if (
          !adaptiveTaskContract &&
          opts.requireSubstantiveSummary?.() &&
          opts.isMetaSummary?.(parsed.summary)
        ) {
          return {
            ok: true,
            output:
              "finish not accepted yet: summary is meta theater (" +
              JSON.stringify(parsed.summary.slice(0, 120)) +
              "). Put the FULL user-facing answer in summary " +
              "(e.g. what you see in the image). " +
              "Do not write 'answered the question' / 'analyzed the image' / 'terminated the run'.",
          };
        }
        // ---- DELEGATED PACKAGE BAR ---------------------------------------
        // A package's deliverable IS its report. One result per unit is the bar, and the
        // per-unit results reach the parent through THIS summary: the fresh auditor is
        // given `summary` + `assessment`, never the child's transcript.
        //
        // MEASURED (live children run_example_441ef5_pkg2): the package observed all three
        // of its units, reflected `finish` four times, ended a turn on "Package bar is met —
        // I'll close with the three results", called finish with a one-line summary, and the
        // auditor refused it — correctly, because the results were not in the summary. The
        // child then looped finish → refusal until its budget died with the criterion
        // unclosed. The bar is therefore checked mechanically here, and the refusal names
        // the units that are missing so the next turn can fix exactly that.
        const packageScope = (opts.packageScope || [])
          .map((unit) => String(unit || "").replace(/\\/g, "/").trim())
          .filter(Boolean);
        if (!parsed.blocked && packageScope.length >= 2) {
          const claimText = [parsed.summary, parsed.assessment, parsed.verified]
            .filter(Boolean)
            .join("\n")
            .toLowerCase();
          const missing = packageScope.filter((unit) => {
            const full = unit.toLowerCase();
            const base = full.split("/").pop() || full;
            return !(claimText.includes(full) || (base.length >= 3 && claimText.includes(base)));
          });
          if (missing.length) {
            const denial =
              `finish not accepted yet: this package's acceptance bar is one result per unit, and the summary ` +
              `carries no result for ${missing.length} of its ${packageScope.length} unit(s): ${missing.join(", ")}. ` +
              "Write one line per unit in the summary — its path, what you observed there (line or symbol), and the " +
              "evidence — then finish again.";
            return {
              ok: true,
              output: denial,
              data: { completionRejected: true, missingUnits: missing, nextAction: denial },
            };
          }
          // AND THE RESULT MUST BE CHECKABLE. The fresh source-claim audit requires any claim
          // it marks `supported` to carry a quote that appears VERBATIM in the cited evidence
          // — a real anti-fabrication rule. MEASURED (live children run_example_226bab_pkg2/
          // pkg4): packages reported "modules/m01.js:93 — returns the value unchanged", which
          // is true and grounded, but carried no quotation, so the audit turned the criterion
          // `unknown` with "S14 supported source claim without verified quoted support" and
          // the package died on budget. The producer is aligned here instead of the rule being
          // weakened: each unit's result must quote the observation, and the quote is checked
          // against THIS RUN'S OWN evidence, so a fabricated quote is refused too.
          const evidenceTextByUnit = (unit: string): string => {
            const needle = unit.toLowerCase();
            const base = needle.split("/").pop() || needle;
            const entries = (opts.taskEvidence?.() || []).filter((entry) => {
              const detail = String(entry.detail || "").toLowerCase();
              return detail.includes(needle) || (base.length >= 3 && detail.includes(base));
            });
            return entries.map((entry) => String(entry.detail || "")).join("\n");
          };
          const quoted = [...String(parsed.summary || "").matchAll(/`([^`\r\n]{6,200})`/g)].map(
            (match) => match[1],
          );
          const normalize = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
          const unquoted: string[] = [];
          const fabricated: string[] = [];
          for (const unit of packageScope) {
            const evidence = normalize(evidenceTextByUnit(unit));
            // Nothing observed for this unit means there is nothing to quote; the unit-naming
            // rule above already covers it.
            if (evidence.length < EXACT_EVIDENCE_MIN_CHARS) continue;
            const supported = quoted.some((fragment) => evidence.includes(normalize(fragment)));
            if (supported) continue;
            if (quoted.length) fabricated.push(unit);
            else unquoted.push(unit);
          }
          if (unquoted.length) {
            const denial =
              `finish not accepted yet: this package's results are not checkable — ${unquoted.length} unit(s) carry no ` +
              `quotation of what was observed: ${unquoted.join(", ")}. Quote the line you actually read, verbatim, in ` +
              "backticks, on that unit's line (for example: `return value;`), then finish again.";
            return {
              ok: true,
              output: denial,
              data: { completionRejected: true, unquotedUnits: unquoted, nextAction: denial },
            };
          }
          if (fabricated.length) {
            const denial =
              `finish not accepted yet: the quotation given for ${fabricated.length} unit(s) does not appear in this ` +
              `run's own evidence for them: ${fabricated.join(", ")}. Quote only text you actually observed, exactly ` +
              "as the tool returned it, then finish again.";
            return {
              ok: true,
              output: denial,
              data: { completionRejected: true, fabricatedQuotes: fabricated, nextAction: denial },
            };
          }
        }
        // All production entrypoints provide a TaskRunContract. Legacy
        // screenshot quotas, style regexes, mutation counts, fixed navigation
        // rituals, and retry gates were deliberately removed from finish: the
        // fresh criterion auditor below is the sole semantic completion owner.
        const taskContract = adaptiveTaskContract;
        const taskAuditProvider = opts.taskAuditProvider ?? opts.provider;
        if (!parsed.blocked && taskContract && taskAuditProvider) {
          try {
            opts.recordTaskSensor?.({
              tool: "sensor:mutation_state",
              ok: true,
              detail:
                `workspaceMutated=${workspaceOk}; knowledgeMutated=${knowledgeOk}; ` +
                `workspaceDelivery=${taskContract.workspaceDelivery}`,
              source: "sensor",
            });
          } catch {
            // Fact sensor is additive; the verifier can still judge other evidence.
          }
          const proposal = await judgeTaskCompletion({
            provider: taskAuditProvider,
            task: opts.task?.() ?? "",
            designLanguage: ev?.designLanguage,
            contract: taskContract,
            evidence: opts.taskEvidence?.() ?? [],
            summary: parsed.summary,
            assessment: parsed.assessment,
            verified: parsed.verified,
            effort: opts.taskEffort?.() ?? "standard",
            reasoning: opts.taskReasoning?.(),
            signal: opts.signal,
            onVerifierFailure: (message) => opts.onVerifierFailure?.(message),
          });
          const { verdict: taskVerdict, completion } = opts.assessCompletion
            ? assessTaskVerdict(taskContract, proposal, opts.assessCompletion)
            : { verdict: proposal, completion: undefined };
          try {
            opts.onTaskCompletionVerdict?.(taskVerdict);
          } catch {
            // Observability/credit is additive; never block the finish gate.
          }
          if (!taskVerdict.usedModel) {
            /**
             * THE ABORTED-AUDIT CASE, NAMED — see `judgeTaskCompletion`'s catch.
             *
             * MEASURED (`run_example_fc2f75`, 2026-10-27): the audit was cut by the run's abort
             * signal, and this branch told the model "retry finish once" while the same signal was
             * still aborted. The denial is honest either way, but the sentence must not claim a
             * control failure: nothing about the delivery was judged, and the run is ending for the
             * host's reason, not the auditor's.
             */
            const auditAborted =
              opts.signal?.aborted === true ||
              /stopped while the completion audit|aborted before it produced a verdict/i.test(
                String(taskVerdict.rationale || ""),
              );
            if (auditAborted) {
              return {
                ok: true,
                output:
                  "finish not accepted yet: the run was stopped while the completion audit was running, so no completion claim was verified. " +
                  "If the run continues, call finish again for a fresh audit; if it does not, the delivery stays unverified — do not report it as success.",
                data: { completionRejected: true },
              };
            }
            if (taskContract.recovery.auditUnavailableCount >= 2) {
              if (workspaceOk) {
                // Files are on disk, but the sidecar verifier failed to parse
                // twice: semantic completion was never checked. That is not
                // proof the delivery is missing, and it is also not a verified
                // success. Report the delivery as explicitly UNVERIFIED. The run
                // still closes here — one terminal finish, no retry storm.
                const reason =
                  "UNVERIFIED DELIVERY: the independent task-completion auditor was unavailable or malformed twice, " +
                  "so the criteria for this ask were never semantically checked. Workspace files were changed and are " +
                  "on disk (workspaceMutated=true); the model summary below is reported as an unverified claim, not as " +
                  "a verified finish.\n\nUNVERIFIED MODEL SUMMARY:\n" +
                  String(parsed.summary ?? "");
                finishNow({ ...parsed, summary: reason, blocked: true });
                return {
                  ok: true,
                  output: reason,
                  data: {
                    assessment: parsed.assessment,
                    verified: parsed.verified,
                    blocked: true,
                    noWorkspaceChange: parsed.noWorkspaceChange,
                    auditUnavailable: true,
                    unverifiedDelivery: true,
                  },
                };
              }
              const reason =
                "The independent task-completion auditor was unavailable or malformed twice. " +
                "Stopping incomplete instead of converting missing semantic verification into success or retrying forever.";
              finishNow({ ...parsed, summary: reason, blocked: true });
              return {
                ok: true,
                output: reason,
                data: {
                  assessment: parsed.assessment,
                  verified: parsed.verified,
                  blocked: true,
                  noWorkspaceChange: parsed.noWorkspaceChange,
                  auditUnavailableExit: true,
                },
              };
            }
            return {
              ok: true,
              output:
                "finish not accepted yet: the independent task-completion audit was unavailable or malformed. " +
                "Retry finish once so a fresh no-tools verifier can judge the actual artifact/tool evidence; " +
                "do not convert an unavailable audit into success.",
            };
          }
          if (completion ? !completion.accepted : !taskVerdict.pass) {
            const unmet = completion?.remaining || taskVerdict.criteria
              .filter((item) => item.status !== "met")
              .map((item) => ({ id: item.id, status: item.status, rationale: item.rationale }));
            const nextAction = (taskVerdict.pass ? completion?.nextAction?.action : taskVerdict.nextAction) || completion?.nextAction?.action ||
              "produce or inspect evidence for the first unmet user criterion";
            const denial =
              `finish not accepted yet: ${unmet.map((item) => `${item.id} (${item.status}): ${item.rationale}`).join(" | ") || "required user evidence is incomplete"}. ` +
              `Next useful action: ${nextAction}`;
            try {
              opts.onFinishDenied?.(
                denial,
                taskContract.recovery.denialCount || 1,
              );
            } catch {
              // Failure learning is optional; never change the correction path.
            }
            /**
             * THE ONE PLACE THIS INCREMENT MAY REFUSE, AND WHY IT IS THIS ONE.
             *
             * MEASURED (live `run_example_283da0_b1_pkg1`): the refusal below is handed to the
             * model, and the loop's `terminal()` then accepts the SAME un-blocked finish as a
             * terminal `incomplete` — so the run ended holding 148,658 of its 240,000-token
             * allowance, having been told exactly what was missing and never given the turn in
             * which to act on it. `assessUnmetCriterionContinuation` (core/agent/continuation.ts)
             * closes exactly that one-turn gap, and only when every one of its conditions holds:
             * a REQUIRED criterion is unmet, the model did not declare itself blocked, the run can
             * still afford another turn by the LOOP's own predicate, and this run has not spent
             * its per-run refusal ceiling. It is a bounded continuation of the host-verification
             * gate's refusal family — same two-ceiling shape, same "the model gets a real chance
             * to fix it, then the ceiling ends the run" contract — and NOT a new terminal reason:
             * when it stops refusing, the three branches below run byte-for-byte as they do today.
             */
            const continuation = assessUnmetCriterionContinuation({
              /**
               * A finish the model declared BLOCKED never reaches here — the branch below is guarded
               * by `!parsed.blocked` — and this field states that fact rather than re-deriving it.
               */
              blocked: false,
              unmet,
              nextAction,
              // The run's own remaining-allowance notion (`taskRemainingTokens`): a cap minus what
              // this run has spent, -1 when the run has no cap at all.
              remainingTokens: opts.taskRemainingTokens?.(),
              spentTokens: runTokensSpent(),
              maxRunTokens: runTokenCap(),
              state: unmetContinuationState,
            });
            unmetContinuationState = continuation.state;
            if (taskContract.recovery.repeatedFingerprintCount >= 2) {
              const failed = unmet.map((item) => item.id).join(", ") || "unmapped criteria";
              const reason =
                `Resumable checkpoint after the same completion failure repeated without new evidence (${failed}). ` +
                `Next useful action: ${nextAction}`;
              finishNow({ ...parsed, summary: reason, blocked: true });
              return {
                ok: true,
                output: reason,
                data: {
                  assessment: parsed.assessment,
                  verified: parsed.verified,
                  blocked: true,
                  noWorkspaceChange: parsed.noWorkspaceChange,
                  criterionLoopExit: true,
                  unmet,
                  nextAction,
                },
              };
            }
            if (continuation.denial) {
              return {
                ok: true,
                output: continuation.denial,
                data: {
                  completionRejected: true,
                  unmetCriterionContinuation: true,
                  refusals: unmetContinuationState.streak,
                  refusalsTotal: unmetContinuationState.total,
                  remainingTokens: opts.taskRemainingTokens?.(),
                  unmet,
                  nextAction,
                },
              };
            }
            return { ok: true, output: denial, data: { completionRejected: true, unmet, nextAction } };
          }
        }

        // ---- HOST VERIFICATION GATE -------------------------------------
        // A mutating delivery is not a verified success until the project's
        // own check accepts the workspace it produced. A failing check denies
        // (the model gets a real chance to fix it) and, at the deny ceiling,
        // closes the run blocked/unverified with the failing command, exit
        // code and output tail named. A check that cannot run is stated in the
        // result — it is never silently converted into a verified pass.
        const host = await gateFinishOnHostVerification({
          parsed,
          root: ctx.root,
          runId: ctx.runId,
          workspaceMutated: workspaceOk,
          changedPaths: opts.deliveryEvidence?.().uiWrites,
          enabled: hostVerificationEnabled(opts),
          timeoutMs: opts.hostVerificationTimeoutMs,
          signal: opts.signal,
          state: hostVerificationState,
          onResult: opts.onHostVerification,
        });
        if (host.terminal) {
          // One terminal finish: the loop reads blocked:true and ends the run
          // incomplete, exactly like the unavailable-auditor branch above.
          finishNow({ ...parsed, summary: host.message, blocked: true });
          return {
            ok: true,
            output: host.message,
            data: {
              assessment: parsed.assessment,
              verified: parsed.verified,
              blocked: true,
              noWorkspaceChange: parsed.noWorkspaceChange,
              hostVerificationExhausted: true,
              unverifiedDelivery: true,
              ...(host.data || {}),
            },
          };
        }
        if (host.denied) {
          try {
            opts.onFinishDenied?.(
              host.message,
              hostVerificationState.total,
            );
          } catch {
            // Failure learning is optional; never change the correction path.
          }
          return {
            ok: true,
            output: host.message,
            data: { hostVerificationDenied: true, ...(host.data || {}) },
          };
        }
        if (!parsed.blocked && opts.preFinishReview) {
          const review = await opts.preFinishReview(parsed);
          if (!review.ok) {
            if (review.exhausted) {
              const summary = "Work remains unverified. " + review.message;
              finishNow({ ...parsed, summary, blocked: true, verified: undefined });
              return { ok:true, output:summary, data:{ blocked:true, preFinishCraft:true,
                unverifiedDelivery:true, craftReviewExhausted:true } };
            }
            return {
              ok: true,
              output: review.message,
              data: { completionRejected: true, preFinishCraft: true },
            };
          }
          if (review.limitation) {
            parsed.summary += "\n\n" + review.limitation;
            parsed.verified = [parsed.verified,review.limitation].filter(Boolean).join(" ");
          }
        }
        finishNow(parsed);
        return {
          ok: true,
          output:
            (parsed.blocked
              ? "run ended incomplete: blocked"
              : "run finished") + host.suffix,
          data: {
            assessment: parsed.assessment,
            verified: parsed.verified,
            blocked: parsed.blocked,
            noWorkspaceChange: parsed.noWorkspaceChange,
            ...(host.data || {}),
          },
        };
      },
      toolsets: ["core"],
    },
    { owner: "finish" },
  );
}

// ---------------------------------------------------------------------------
// A RECORDED `finish` DECISION, EXECUTED THROUGH THE ORDINARY FINISH PATH
// ---------------------------------------------------------------------------

/**
 * THE REVERT PROOF'S OWN EXIT, read HERE rather than at the loop's call site — so the switch
 * is inside the production function the checks drive, and `CLASP_REVERT_FINISH_EXECUTION=1`
 * restores today's behaviour (the decision is recorded and rendered as advice, and nothing
 * reads it) for exactly the checks that describe the execution.
 */
export const REVERT_FINISH_EXECUTION_ENV = "CLASP_REVERT_FINISH_EXECUTION";

/**
 * What a recorded `finish` decision did when the host tried to execute it.
 *
 * `executed: true` means the ORDINARY finish tool ran and the run is over: `denied` says
 * whether the gate accepted (`false`) or corrected the call (`true`), and `output` is the tool
 * result the transcript would carry. `executed: false` means nothing was dispatched and the run
 * continues exactly as it did before this mechanism existed — with `reason` naming which fact
 * withheld it.
 */
export interface FinishExecutionOutcome {
  executed: boolean;
  denied: boolean;
  callId: string;
  output: string;
  data: Record<string, unknown> | null;
  args: FinishArgs;
  /** Which facts were the model's and which the host's — recorded, never inferred later. */
  authored: { words: "model"; bands: "model" | "absent"; hostFacts: string[] };
  reason?: string;
}

/** The finishing words a reflection may carry. Absent is the honest half of an optional field. */
export interface FinishDecisionWords {
  summary?: string;
  verified?: string;
  /** `finish.noWorkspaceChange`, as the MODEL declared it — never derived here. */
  noWorkspaceChange?: boolean;
}

export interface ExecuteFinishDecisionInput {
  decision: FinishDecisionWords;
  /** A delegated package's own self-view, straight from the reflection (never host-authored). */
  bands?: ProgressDecisionBands;
  registry: Registry;
  ctx: ToolContext;
  /** The run's role; bands are part of a package's schema and of nobody else's. */
  packageRole?: "analyze" | "implement";
  /**
   * The call id the LOOP assigned this host action (`host_finish_<n>`), owned per run as
   * `hostDelegationSequence` is, so two host-issued finishes in one run are distinguishable in a
   * trace and no module-global state crosses runs. The loop emits `tool_call` with this id before
   * dispatching, exactly as the `delegate_tasks` and `open_preview` host actions do.
   */
  callId: string;
}

/**
 * Execute a recorded `finish` decision, using the MODEL'S OWN WORDS, through the ORDINARY
 * finish path: the same registry entry, the same argument parsing, the same delivery gate,
 * the same `onFinish` bookkeeping. Nothing here decides anything the gate decides today.
 *
 * WHY THE HOST MAY NOT WRITE THE WORDS (program §43). `finish`'s gate reads `summary` and
 * `verified` as honest claims about the work, so a host that invented them would be putting a
 * claim nobody made in front of the gate — the line this tree has held since §5c. The words
 * therefore travel with the reflection's decision, and this function only CARRIES them.
 *
 * WHAT IS THE HOST'S (a fact about the run, read from run state, never authored here):
 *   * `workspaceMutated` — read by the registered tool from the loop's own counter. The host
 *     never sets `noWorkspaceChange`; it is the model's claim in `finish`, or nothing.
 *   * `blocked` — likewise absent: a host-issued call is never a `blocked` declaration.
 *   * the call id, the ledger row naming the injection, and the `spentTokens` at decision time.
 *
 * The one shape difference from a model-issued call is the dispatch flag: the loop dispatches
 * the model's calls with `internal = false`, and `open_preview`/`delegate_tasks` host actions
 * use the same plain dispatch. A recorded decision must be executable even on a turn that does
 * not carry `finish` on the schema (a narrowed lease, plan mode), so this dispatches with
 * `internal = true` — the gate, the handler and the bookkeeping are identical either way, and
 * the flag only skips the "is this tool served this turn" test that belongs to the model's
 * menu rather than to the host acting on the run's own recorded decision.
 */
export async function executeFinishDecision(
  input: ExecuteFinishDecisionInput,
): Promise<FinishExecutionOutcome> {
  const empty: FinishArgs = { summary: "" };
  const withheld = finishExecutionWithheldReason({ decision: input.decision, registry: input.registry });
  if (withheld) {
    return {
      executed: false, denied: false, callId: "", output: "", data: null, args: empty,
      authored: { words: "model", bands: "absent", hostFacts: [] },
      reason: withheld,
    };
  }
  const summary = String(input.decision.summary || "").trim();
  const bandsForRun = input.packageRole ? input.bands : undefined;
  const verified = String(input.decision.verified || "").trim();
  const args: Record<string, unknown> = {
    summary,
    ...(verified ? { verified } : {}),
    // The model's own claim, carried unchanged. The host does NOT derive it from
    // `workspaceMutated`: that is a fact, and this is a declaration about the work.
    ...(input.decision.noWorkspaceChange === true ? { noWorkspaceChange: true } : {}),
    ...(bandsForRun ? { bands: bandsForRun } : {}),
  };
  const id = input.callId;
  const dispatched = await input.registry.dispatch(FINISH_TOOL_NAME, args, input.ctx, true);
  return {
    executed: true,
    denied: !dispatched.ok || dispatched.data?.completionRejected === true ||
      dispatched.data?.hostVerificationDenied === true || /^finish (?:not accepted yet|refused):/i.test(dispatched.output.trim()),
    callId: id,
    output: dispatched.output || dispatched.error || "",
    data: (dispatched.data as Record<string, unknown> | undefined) ?? null,
    args: parseFinishArgs(args),
    authored: {
      words: "model",
      bands: bandsForRun ? "model" : "absent",
      hostFacts: ["workspaceMutated", "knowledgeMutated", "deliveryEvidence", "taskEvidence"],
    },
  };
}

/**
 * WHY NOTHING WAS DISPATCHED, or `null` when the decision IS executable. Read by the loop BEFORE
 * it assigns a call id or emits `tool_call`, so a withheld decision produces no tool event at all
 * (a `tool_call` with no dispatch would be a fabricated receipt), and read again inside
 * `executeFinishDecision`, which is where the revert switch has to live.
 *
 * The two facts it names, in order, are the whole of the mechanism's preconditions:
 *   * `CLASP_REVERT_FINISH_EXECUTION=1` → today's behaviour, and nothing else changes.
 *   * no `summary` → the honest half of an optional field: a finish decision without the
 *     finishing words is recorded and rendered as advice exactly as it was before.
 */
export function finishExecutionWithheldReason(input: {
  decision: FinishDecisionWords;
  registry: Registry;
}): string | null {
  if (process.env[REVERT_FINISH_EXECUTION_ENV] === "1") return `${REVERT_FINISH_EXECUTION_ENV}=1`;
  if (!String(input.decision.summary || "").trim()) {
    return "the recorded finish decision carried no summary text";
  }
  if (!input.registry.get(FINISH_TOOL_NAME)) return "no finish tool is registered for this run";
  return null;
}

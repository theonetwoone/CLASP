// HERMES-style self-registering tool registry with toolsets, availability
// checks (TTL-cached), policy gating, and schema-validated dispatch that
// never throws into the agent loop.

import * as crypto from "crypto";
import { CheckpointStore } from "./checkpoints";
import { ToolSpec } from "../providers/types";
import type { ToolResultContent } from "../providers/types";
import { contentText } from "../providers/content";
import type { ModelDose } from "../memory/field";
import type { ChildReceipt } from "../agent/depth-handle";
import { EvidenceStore, evidenceKindForTool } from "../kernel/evidence-store";
import { IncidentIndex, captureIncident } from "../kernel/incidents";
import type { PayloadBudget, ToolResultEnvelope } from "../context/request-budget";
import { estimateMessageEnvelopeTokens } from "../context/request-budget";
import {
  BUILTIN_TOOL_TIERS,
  DEFAULT_TOOL_POLICY,
  ToolPolicy,
  ToolTier,
  normalizeToolPolicy,
  toolAllowedByPolicy,
} from "./policy";
import {
  compileToolSchema,
  summarizeIssues,
  validateWith,
  type ToolInputRejection,
} from "./schema-validator";
import type { ValidateFunction } from "ajv";
import { declaredEvidenceKindsOf } from "./tool-classes";
import { unnamedToolTier } from "./tool-tiers";

export type { ToolInputIssue, ToolInputRejection } from "./schema-validator";

/** allow/deny/always, or a custom choice id from ApprovalRequest.choices. */
export type ApprovalDecision = "allow" | "deny" | "always" | (string & {});

export interface ApprovalRequest {
  tool: string;
  args?: Record<string, unknown>;
  /** One-line human summary, e.g. the exact shell command. */
  summary: string;
  reason?: string;
  /**
   * When set, the permission UI shows these choices instead of Allow/Deny/Always.
   * Decision resolves to the chosen option id (or "deny" on cancel).
   */
  choices?: Array<{
    id: string;
    label: string;
    primary?: boolean;
    danger?: boolean;
  }>;
  /**
   * Heading for the permission dialog. Defaults by kind
   * ("CAPSULE CONFLICT" for choices, "PERMISSION GATE" otherwise).
   */
  title?: string;
  /**
   * The full explanation a human needs to consent: what will change, the
   * observed facts, hypotheses, unknowns, affected modules, expected delta,
   * validation and rollback. Rendered verbatim above the buttons.
   */
  detail?: string;
  /**
   * This action always needs one explicit human decision:
   *   - a per-run "Full Access" grant never auto-approves it, and
   *   - "Always allow (this run)" is not offered (consent binds this exact
   *     request, never a remembered class of future requests).
   * Use it for content-hash-bound self-modification (self_apply) and
   * authority-granting activations (gate_activate).
   */
  explicit?: boolean;
}

export interface CaptureShot {
  viewport: string;
  path: string;
  width: number;
  height: number;
  /** Optional note (e.g. after click/scroll reveal). */
  note?: string;
  /** True when the frame spans the whole document rather than the first viewport. */
  fullPage?: boolean;
  /** The document's own measured height at capture time (px). */
  documentHeight?: number;
  /** The frame was capped: the document is taller than this shot reaches. */
  truncated?: boolean;
  /** Position relative to the action sequence, separate from a requested label. */
  phase?: "before-actions" | "after-actions";
}

/** One browser interaction. The vocabulary is deliberately real control, not a
 *  poking surface: observation was already good (outline + text), while the model
 *  could only click, scroll or hover — so forms, keyboards, native controls and
 *  any stateful flow were unreachable. */
export type CaptureActionType =
  | "click"
  | "scroll"
  | "hover"
  | "type"
  | "press"
  | "select"
  | "waitFor";

export interface CaptureAction {
  type: CaptureActionType;
  /** Target element. Required for click/scroll/hover/type/select; optional for
   *  press (a page-level key) and for waitFor when `text` is given instead. */
  selector?: string;
  why?: string;
  /** type: the text to enter (set value + dispatch input/change, like a user). */
  text?: string;
  /** press: the key to send, e.g. "Enter", "Escape", "Tab", "ArrowDown", "a". */
  key?: string;
  /** select: the option value to choose. */
  value?: string;
  /** waitFor: wait until the page text contains this (alternative to selector). */
  untilText?: string;
  /** How long the action may take, default 5000 ms. */
  timeoutMs?: number;
}

export interface CaptureCoverage {
  gap: boolean;
  notes: string[];
  suggestions: CaptureAction[];
  /**
   * THE PAGE'S OWN SHAPE, measured by the capture beside the coverage probe: how tall the document is
   * against the viewport, and where its own anchors sit. Optional because a probe that could not run
   * reports nothing rather than a zero map, and because every existing caller and check predates it.
   *
   * Declared structurally here rather than imported from `main/capture-html` so the tool contract stays
   * in `core` — the same reason the rest of this interface is spelled out.
   */
  scrollMap?: {
    documentHeight: number;
    viewportHeight: number;
    stops: Array<{ selector: string; label: string; y: number }>;
  };
}

export interface CaptureActionEvidence {
  type: CaptureActionType;
  selector: string;
  ok: boolean;
  state?: Record<string, unknown>;
  error?: string;
}

export interface InteractionPair {
  viewport: string;
  beforePath: string;
  afterPath: string;
  width: number;
  height: number;
  pixelsChanged?: boolean;
  changedFraction?: number;
}

/** Transport, observation and the user's intended result are three different questions. */
export function interactionEvidence(
  actions: CaptureAction[], trace: CaptureActionEvidence[] = [], refused: string[] = [],
  pairs: InteractionPair[] = [], viewports?: string[],
) {
  const steps = actions.filter(a => a.type !== "waitFor");
  const seen = trace.filter(a => a.type !== "waitFor");
  const result = {
    requested: 0, submitted: 0, failed: 0, missing: 0, unaligned: 0, observedChanges: 0,
    refused: refused.length, verdict: "unassessed" as const, pairs,
  };
  const grouped = viewports?.length && (viewports.length > 1 || seen.some(t => !!t.state?.viewport));
  const groups = grouped ? viewports! : [""];
  for (const viewport of groups) {
    const actual = grouped ? seen.filter(t => t.state?.viewport === viewport) : seen;
    result.requested += steps.length;
    result.missing += Math.max(0, steps.length - actual.length);
    result.unaligned += Math.max(0, actual.length - steps.length);
    for (let i = 0; i < Math.min(steps.length, actual.length); i++) {
      const step = steps[i], entry = actual[i];
      if (step.type !== entry.type || String(step.selector || "").trim() !== String(entry.selector || "").trim()) {
        result.unaligned++;
      } else if (entry.ok !== true || entry.state?.actionSubmitted === false || entry.state?.outcome === "refused") {
        result.failed++;
      } else {
        result.submitted++;
        if (entry.state?.observation === "changed" && Array.isArray(entry.state.changedFields) &&
            entry.state.changedFields.length && entry.state.before && entry.state.after) result.observedChanges++;
      }
    }
  }
  if (grouped) result.unaligned += seen.filter(t => !groups.includes(String(t.state?.viewport))).length;
  return result;
}

export type DelegatedTaskRole = "analyze" | "implement";

/** One bounded child-agent work package. The host owns execution/isolation. */
export interface DelegatedTaskRequest {
  goal: string;
  context?: string;
  role: DelegatedTaskRole;
  /** Project-relative files/directories the child may mutate (implement only). */
  scope: string[];
  maxIterations?: number;
}

/**
 * What a head receives instead of a body: the child's durable address plus the four
 * things a receipt is for. The bodies stay in the child's own run directory, which the
 * handle names. See `agent/depth-handle.ts`.
 */
export type ChildReceiptConfidence = "high" | "medium" | "low";

export interface DelegatedTaskResult {
  index: number;
  role: DelegatedTaskRole;
  /**
   * `blocked` is the DELEGATION CIRCUIT BREAKER's own outcome: the host refused the batch before any child
   * ran, so there is no error, no budget and no partial work to report — only the refusal's reason, which
   * travels in `summary`. MEASURED (live `run_example_1355cf` batch 3): reporting this as `error` made a
   * designed refusal read as five crashed children.
   */
  stopReason: "finished" | "cancelled" | "error" | "budget" | "incomplete" | "under-informed" | "handoff" | "blocked";
  summary: string;
  blocked?: boolean;
  /**
   * `child:<childRunId>` — the durable handle to this child, present whenever its run
   * directory carries a banded self-view (which every child that started does).
   */
  handle?: string;
  /** Exact pins (evidence:// refs, path:line, URLs) lifted from the child's own report. */
  evidenceRefs?: string[];
  /** Host-computed from the child's acceptance and its exact pins, never from its prose. */
  confidence?: ChildReceiptConfidence;
  /** What the child could not settle — the honest shape of a partial package. */
  openQuestions?: string[];
  /** Project-relative path of the child's banded self-view. */
  bandsPath?: string;
  /**
   * The receipt the HEAD sees in place of the body: what was done, the evidence refs that
   * prove it, the host's confidence in it, and what the child left open. Present whenever
   * the child's run directory carries a banded self-view; the body stays on disk and is
   * named by `handle`. Rendered by delegate.ts; the body (`summary`) remains in structured
   * data for host consumers.
   */
  receipt?: ChildReceipt;
  workspaceMutated?: boolean;
  verified?: string;
  auditStatus?: "verified" | "unverified";
  artifacts?: Array<{
    path: string;
    url?: string;
    source: "write" | "edit" | "preview";
  }>;
  /** Paths restored to their pre-child state after an unverified implementation. */
  rolledBack?: string[];
  /**
   * The token allowance this child was GIVEN. Its provenance is recorded next to it
   * and must be stated with it: an allowance is EITHER the measured need of the units
   * this package owns (when the run is uncapped or can afford them) OR a share the
   * run's remaining allowance forced (`budgetFromRunShare`). Reporting the first as if
   * it were "a share of the run" told a parent run its budget was exhausted when the
   * run had no cap at all (see delegate.ts renderResult).
   */
  tokenBudget?: number;
  /** What this package's units need before the run's allowance is applied. */
  budgetNeed?: number;
  /**
   * The two parts of `budgetNeed`, so a receipt can say WHICH of them a reduced share cut:
   * the units' own work (`workNeed`) and the closing-turn reserve granted on top of it. Absent on
   * results produced before the reserve existed, which is why neither field is required.
   */
  workNeed?: number;
  /** The closing turn's allowance, on top of `workNeed` (0 when the reserve is reverted). */
  conclusionReserve?: number;
  /** True only when the run's remaining allowance, split across the batch, forced the share. */
  budgetFromRunShare?: boolean;
  /** How many packages shared the run's budget in this batch. */
  parallelPackages?: number;
  /** Units this package owned (present when the caller sent a scope). */
  budgetUnits?: number;
  /** Set when the run could not afford what this package's units need; names the arithmetic. */
  budgetNote?: string;
  iterations: number;
  usage: { prompt: number; completion: number };
}

/**
 * One query-back into a delegated child's own compacted bands. The child is addressed by
 * the handle its receipt carried; nothing else about it is needed, and nothing about the
 * parent's request is re-sent to it. See `agent/depth-handle.ts` for the bounds.
 */
export interface AskChildRequest {
  /** `child:<runId>`, a bare run id, a unique suffix, or `latest`. */
  child: string;
  question: string;
  /** Caller's allowance; clamped per tier by the host's governor. */
  budget?: number;
  /** Grant the read-only re-fetch tier (a different, higher price point). */
  allowFetch?: boolean;
}

export interface AskChildResult {
  ok: boolean;
  handle: string;
  answer: string;
  /** Host-computed from the child's own acceptance and pins, never from its prose. */
  confidence: ChildReceiptConfidence;
  confidenceBasis: string;
  /** Bands actually served to this answer. */
  bandsUsed: string[];
  /** Bands the child holds but this ask did not serve (the drill-down that is still there). */
  bandsAvailable: string[];
  evidenceRefs: string[];
  openQuestions: string[];
  tokens: number;
  tier: "bands" | "fetch";
  toolCalls?: number;
  /** Why the reading stopped, when the fetch tier ran out of allowance or calls. */
  stoppedReading?: string;
  /** Set when the governor or the host refused before any provider call. */
  refused?: string;
  /** A reduction the governor applied to the requested allowance, stated. */
  note?: string;
  error?: string;
}

export interface CapturePageResult {
  shots: CaptureShot[];
  actionPairs?: InteractionPair[];
  designObservation?: string;
  coverage?: CaptureCoverage;
  actionTrace?: CaptureActionEvidence[];
  runtime?: {
    consoleCount: number;
    exceptionCount: number;
    failedLoadCount: number;
    messages: Array<{
      kind: "console" | "exception" | "failed_load";
      level?: number;
      text: string;
      source?: string;
    }>;
  };
  /** Which state the primary viewport started from (live page vs fresh load). */
  session?: {
    reused: boolean;
    reason: string;
    note: string;
    viewportsFresh?: string[];
  };
}

export interface ToolContext {
  getVisionBudget?: () => import("../media/image-resize").VisionBudget;
  /**
   * True when this run is served by the managed local llama.cpp provider.
   *
   * PROVIDER-SCOPED SAFEGUARDS ONLY. Measured 2026-11-25: a local 27B truncated an
   * 11 KB stylesheet to 174 bytes and looped on it, so write_file carries a
   * destructive-shrink refusal and the loop carries a no-effect circuit breaker —
   * both for local models only. The DeepSeek/hosted loop already works well and must
   * not pay for local-model guards; tools read this flag and leave `undefined`
   * (hosted behaviour) unchanged.
   */
  localProvider?: boolean;
  /** Run local write validation before storing a receipt or reporting success. */
  validateFileMutation?: (name: string, args: Record<string, unknown>, result: ToolResult) => Promise<ToolResult>;
  runNotes?: (text?: string) => Promise<ToolResult>;
  desktopEnabled?: boolean;
  desktopFullAccess?: boolean;
  root: string;
  runId: string;
  /**
   * Read-only absolute paths the user named explicitly in the task (typically an
   * installed application for reverse engineering). Ordinary workspace tools
   * remain rooted at `root`; only these paths may be listed/read outside it.
   */
  externalReadRoots?: string[];
  /** User granted the hidden elevated system-control capability for this run. */
  elevatedControl?: boolean;
  /** Hidden developer setting: allow the arbitrary UAC shell tool. */
  elevatedShellAllowed?: boolean;
  approval: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  checkpoints: CheckpointStore;
  sessionMemory?: unknown;
  /** Absolute expectations/baseline dir (read-only tools). */
  baselineDir?: string;
  /** Live task text for research brain / delivery gates. */
  getTask?: () => string;
  /** Resolved same-session visual brief, local discovery ranking only. */
  getDesignBrief?: () => string;
  /** Opaque identity of the receiver for this run, including per-turn user settings. */
  getReceiverFingerprint?: () => string | undefined;
  /** Host-resolved workflow authority. Source text cannot enable it. */
  canIngestFromTask?: () => boolean;
  /** Resolved RUN effort for effort-scaled tools. */
  getEffort?: () => ModelDose;
  /** True once a mutates:true tool succeeded this run. */
  workspaceMutated?: () => boolean;
  /**
   * Automatic pre-edit visual reference for the living UI, when one existed.
   * verify_ui uses this to report a labelled before/after evidence pair.
   */
  getUiBeforeComparison?: () => {
    path?: string;
    shotPaths: string[];
  } | undefined;
  /** Electron (or test) HTML screenshot capture for verify_ui. */
  capturePage?: (opts: {
    observeDesign?: boolean;
    settleMs?: number;
    htmlPath: string;
    /** Hash/query from the inspect locator (e.g. #/models). Loaded with the file URL. */
    hash?: string;
    search?: string;
    outDir: string;
    viewports: string[];
    actions?: CaptureAction[];
    taskTerms?: string[];
    autoReveal?: boolean;
    /** Run-scoped live page: the primary viewport continues it instead of reloading. */
    sessionId?: string;
    /** Force a fresh load even when the live page still matches. */
    reload?: boolean;
  }) => Promise<CaptureShot[] | CapturePageResult>;
  /**
   * Electron (or test) browse: navigate URL/file, extract text/outline, optional PNGs.
   */
  browsePage?: (opts: {
    settleMs?: number;
    url: string;
    outDir: string;
    viewports: string[];
    /** Run-scoped persistent browser identity. */
    sessionId?: string;
    /** Skip PNG capture (text/outline only). */
    captureShots?: boolean;
    observeDesign?: boolean;
    /** Capture the whole document rather than the first viewport (default true). */
    fullPage?: boolean;
    /** Scroll matching region into view before shot. */
    focus?: string;
    /** Exact observed label of a tightly allowlisted read-only control to activate after load. */
    controlLabel?: string;
    /** CSS selector — pull matching outerHTML slices. */
    select?: string;
    /** Literal substring search across tags, text, and source panes. */
    grep?: string;
    /** Ordered interactions after load — the same verbs as inspect_artifact. */
    actions?: CaptureAction[];
    /** Force a fresh load instead of continuing this run's live page. */
    reload?: boolean;
    /** Visible user-assisted element inspect on this page. */
    assisted?: boolean;
    /** How long to wait for the user in assisted mode. */
    assistedTimeoutMs?: number;
  }) => Promise<{
    url: string;
    finalUrl: string;
    title: string;
    text: string;
    shots: CaptureShot[];
    outline?: string;
    tags?: string;
    /** Measured motion/scroll experience. */
    experience?: string;
    /** User-selected elements from assisted inspect. */
    assisted?: string;
    focusHit?: boolean;
    controlHit?: boolean;
    /** Observed rendered navigation/section affordances; never guessed URLs. */
    actions?: Array<{
      kind: "link" | "section" | "control";
      label: string;
      href?: string;
      sameOrigin?: boolean;
    }>;
    /** What each declared interaction did (real pointer vs DOM fallback, refusals). */
    actionTrace?: CaptureActionEvidence[];
    actionPairs?: InteractionPair[];
    /** Declared interactions that were refused, with the reason. */
    refusedActions?: string[];
    /** Whether this call continued the run's live page or loaded fresh, and why. */
    session?: { reused: boolean; reason: string; note: string };
    panes?: Array<{
      key: string;
      label: string;
      path?: string;
      chars: number;
      preview: string;
    }>;
    selectHits?: Array<{
      selector: string;
      path?: string;
      chars: number;
      preview: string;
    }>;
    grepHits?: Array<{ where: string; snippet: string }>;
    runtime?: CapturePageResult["runtime"];
    documentPath?: string;
    documentBlocksPath?: string;
    /** Measured design values from the live document (CSS-declaration shaped), when any were found. */
    designProbe?: string;
    designObservation?: string;
    designPending?: string;
    statusCode?: number;
    documentSections?: Array<{ id: string; heading: string; kind: string; chars: number }>;
    extractionQuality?: { quality: "good" | "degraded" | "blocked"; diagnostics: string[]; relevantLinks: string[] };
  }>;
  /**
   * Local Chromium SERP for web_search (Electron). Prefer over bare fetch —
   * real browser fingerprint, no API key.
   */
  webSearchBrowser?: (opts: {
    query: string;
    engine: "duckduckgo" | "bing";
  }) => Promise<{
    engine: "duckduckgo" | "bing";
    html: string;
    finalUrl?: string;
    title?: string;
  }>;
  /**
   * Open a local path or http(s) URL for the user (OS default app / browser).
   * Return an empty string on success, or an error message string on failure
   * (matches Electron shell.openPath).
   */
  openPath?: (target: string) => Promise<string>;
  /** Host-owned native report render/print. Core and CLI remain Electron-free. */
  renderReport?: (options: { htmlPath: string; outDir: string; pdfPath?: string }) => Promise<{
    ok: boolean; issues: string[]; sectionShots: Record<string,string>; viewports: string[];
  }>;
  trackNativeReport?: (path: string) => void;
  nativeReportPaths?: () => string[];
  /** Abort the current run's long-lived tool work when the parent run stops. */
  signal?: AbortSignal;
  /** Current provider-aware allowance for model-visible tool output. */
  getPayloadBudget?: () => PayloadBudget | undefined;
  /** Remaining run token allowance; -1/undefined means uncapped. Compound
   * jobs use it only to checkpoint before another semantic provider step. */
  getRemainingTokens?: () => number | undefined;
  /**
   * The run's remaining allowance INCLUDING what an in-flight child batch has already reserved.
   *
   * `getRemainingTokens` is the parent's own arithmetic and does not know about children, because child
   * usage is reported to the host rather than added to the parent's `usage`. This accessor is what the
   * host asks before it buys the NEXT batch, so successive batches cannot each be sized against the
   * whole cap (see `RunOptions.getRemainingRunTokens`). -1/undefined means uncapped.
   */
  getRemainingRunTokens?: () => number | undefined;
  /** Internal compound-job provider with shared cancellation/budget accounting. */
  ingestProvider?: import("../providers/types").Provider;
  ingestJudgeProvider?: import("../providers/types").Provider;
  runtimeFingerprint?: string;
  onIngestStream?: (event: import("../providers/types").StreamEvent) => void;
  getIngestJobId?: () => string | undefined;
  /**
   * True when the host started this run as Memory-section Capsule Ingest
   * (direct mode). Chat cancel-and-unlock is refused.
   */
  directCapsuleIngest?: boolean;
  recordRunEvent?: (kind:
    | "ingest.job.created"
    | "ingest.job.progress"
    | "ingest.source.updated"
    | "ingest.source.discovery-surface"
    | "ingest.group.updated"
    | "ingest.job.checkpointed"
    | "ingest.job.completed"
    | "capsule.patch.applied",
    data: Record<string, unknown>) => void;
  /** Optional mutation boundary used by a scoped delegated implementation. */
  workspaceScope?: string[];
  /** Host-owned paths hidden from read/list/search and protected from mutation. */
  hiddenPaths?: string[];
  /** Host-owned files readable for diagnosis but immutable during the run. */
  readOnlyPaths?: string[];
  /** When present, run_command may execute only these exact project checks. */
  commandAllowlist?: string[];
  /** Host-owned isolated child-run executor. Absent in unsupported hosts/children. */
  delegateTasks?: (tasks: DelegatedTaskRequest[]) => Promise<DelegatedTaskResult[]>;
  /**
   * Host-owned query-back into a delegated child's own compacted bands. Absent in
   * unsupported hosts and in every child (a package cannot ask another package).
   */
  askChild?: (req: AskChildRequest) => Promise<AskChildResult>;
  /**
   * Fast instruct scout: read-only recon → structured findings for the main model.
   * Absent when scout is disabled / not llamacpp / nested child.
   */
  scoutRecon?: (req: ScoutReconRequest) => Promise<ScoutReconResult>;
}

export interface ScoutReconRequest {
  goal: string;
  paths?: string[];
  queries?: string[];
  needVision?: boolean;
  /** Focused system instructions from main for this scout run. */
  systemPrompt?: string;
  /** dual | swap | auto (VRAM fit). */
  mode?: "dual" | "swap" | "auto";
  maxIterations?: number;
  temperature?: number;
  topP?: number;
}

export interface ScoutReconResult {
  ok: boolean;
  mode: "dual" | "swap" | "off";
  summary: string;
  findings: string[];
  gaps: string[];
  error?: string;
}

export interface ToolResult {
  /** Classification of the host result, independent of inline excerpt size. */
  evidenceKind?: ReturnType<typeof evidenceKindForTool>;
  content?: ToolResultContent;
  ok: boolean;
  /** Model-facing text (kept concise; the model reads this verbatim). */
  output: string;
  error?: string;
  /** Structured extras (diffs, checkpoint paths) for events/sessions. */
  data?: Record<string, unknown>;
  /** Stable description of complete/sectioned/reference-only transport. */
  envelope?: ToolResultEnvelope;
  /** Present when dispatch refused the call before the handler ran. */
  rejection?: ToolInputRejection;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolResult>;

export type ToolAuthority =
  | "read"
  | "workspace-write"
  | "process"
  | "network"
  | "persistent-memory"
  | "approval";
export type ToolEvidenceType =
  | "source"
  | "code"
  | "test"
  | "render"
  | "browser-state"
  | "document"
  | "semantic-audit"
  | "tool";
export type ToolSideEffect =
  | "none"
  | "workspace-mutation"
  | "process"
  | "network"
  | "persistent-memory"
  | "destructive";

/** Authoritative, provider-neutral meaning of one tool. Provider adapters
 * translate its schema but never add a competing workflow description. */
export interface ToolSemantics {
  purpose: string;
  prerequisites: string[];
  authority: ToolAuthority[];
  evidenceType: ToolEvidenceType[];
  sideEffects: ToolSideEffect[];
  resultShape: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON schema for the arguments object (type: "object"). */
  parameters: Record<string, unknown>;
  handler: ToolHandler;
  toolsets: string[];
  availability?: () => boolean | Promise<boolean>;
  /** Always requires human approval before dispatch. */
  dangerous?: boolean;
  /** Mutates the workspace — handlers should snapshot via checkpoints. */
  mutates?: boolean;
  /**
   * Argument whose non-empty value isolates independent same-turn mutations.
   * Calls are still executed sequentially. The loop may keep a batch only when
   * every call uses this same tool and supplies a distinct key value.
   */
  batchMutationKey?: string;
  /** Access-policy tier (defaults from BUILTIN_TOOL_TIERS or workspace). */
  tier?: ToolTier;
  /** Optional explicit semantics. Missing fields are normalized at registration
   * so every live tool still has one complete authoritative record. */
  semantics?: Partial<ToolSemantics>;
}

/** The declared-class helpers live in `tool-classes.ts` (imported, never re-implemented here) so that
 *  the evidence store can read a tool's own declaration without a kernel -> tools -> kernel cycle. */
export {
  DECLARED_TOOL_CLASSES_REVERT_ENV,
  RENDER_PROOF_TOOL_NAMES,
  RENDER_SHOT_TOOL_NAMES,
  declaredEvidenceKindsOf,
  isDeclaredToolClassesReverted,
  resultShapeCarriesShots,
  toolDeclaresCaptureKinds,
  toolDeclaresRenderProof,
  toolDeclaresRenderProofByName,
  toolDeclaresVerification,
} from "./tool-classes";

/** The declared-TIER helpers live in `tool-tiers.ts` (imported, never re-implemented here): the same
 *  doctrine as the declared classes, applied to the access tier `resolveTier` falls back to. */
export {
  AUTHORITY_PRECEDENCE,
  AUTHORITY_TIER,
  CUSTOM_TOOL_FAMILY_TIER,
  DECLARED_TOOL_TIERS_REVERT_ENV,
  UNNAMED_TOOL_DEFAULT_TIER,
  declaredTierWouldBroaden,
  isDeclaredToolTiersReverted,
  tierForDeclaredAuthority,
  unnamedToolTier,
} from "./tool-tiers";

export interface RegisteredToolDefinition extends ToolDefinition {
  semantics: ToolSemantics;
  registrationId: string;
  owner: string;
  validate: ValidateFunction;
}

export type ToolDisposer = (() => void) & { registrationId: string };

/**
 * Where an unserved tool call should go: which capability manifest(s) list the
 * tool, and whether one of them is leased right now.
 */
export interface ToolCapabilityRoute {
  /** Capability ids that list this tool, in catalog order. */
  capabilityIds: string[];
  /** True when one of them is leased, so opening is not the fix. */
  active: boolean;
  lazy?: { id: string; description: string };
}

/** How the live composition answers "which capability serves this tool?". */
export type ToolCapabilityRouter = (toolName: string) => ToolCapabilityRoute | undefined;

export interface RegisterOpts {
  /** Identity of the subsystem that owns this tool. Same-owner re-register rebinds. */
  owner?: string;
}

/** Toolsets: 'core' always on; others group capabilities. */
export type Toolset = "core" | "fs" | "shell" | "memory" | "web" | "skills" | "git" | "custom";

const AVAILABILITY_TTL_MS = 60_000;
function coherentExcerpt(text: string, maxChars: number): {
  text: string;
  omittedSections: string[];
} {
  if (text.length <= maxChars) return { text, omittedSections: [] };
  const lines = text.split(/(?<=\n)/);
  const markerReserve = 420;
  const usable = Math.max(0, maxChars - markerReserve);
  const headBudget = Math.floor(usable * 0.68);
  const tailBudget = usable - headBudget;
  const head: string[] = [];
  const tail: string[] = [];
  let headChars = 0;
  let tailChars = 0;
  let firstOmittedLine = 1;
  let lastOmittedLine = lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length > headBudget && !head.length) break;
    if (headChars + line.length > headBudget) break;
    head.push(line);
    headChars += line.length;
    firstOmittedLine = index + 2;
  }
  for (let index = lines.length - 1; index >= head.length; index -= 1) {
    const line = lines[index];
    if (line.length > tailBudget && !tail.length) break;
    if (tailChars + line.length > tailBudget) break;
    tail.unshift(line);
    tailChars += line.length;
    lastOmittedLine = index;
  }
  // A minified/single-line body cannot be split honestly at a semantic
  // boundary. Return only its durable reference marker rather than fragments.
  if (!head.length && !tail.length) {
    return {
      text: "",
      omittedSections: [`complete body (${text.length.toLocaleString()} characters)`],
    };
  }
  return {
    text: `${head.join("")}\n\n[... coherent middle omitted; reopen the exact evidence reference ...]\n\n${tail.join("")}`,
    omittedSections: [`lines ${firstOmittedLine}-${Math.max(firstOmittedLine, lastOmittedLine)}`],
  };
}

/**
 * The tier a tool is served and dispatched under.
 *
 * The order is a fact about the tool, not a list someone must remember to edit:
 *   1. the tool's OWN `tier` declaration — unchanged;
 *   2. the explicit map — unchanged, byte for byte, for every name it carries;
 *   3. for a name the map does not carry, the DERIVATION from the tool's declared authority, clamped to
 *      today's default (see `tool-tiers.ts`). `CLASP_REVERT_DECLARED_TIERS=1` restores step 3's
 *      pre-change answer exactly.
 *
 * MEASURED BEFORE THE CHANGE: six registered tools declared read-shaped authority and resolved to
 * `workspace`; `verify_states`, the row this increment was briefed about, already resolved to `read`
 * because it declares `tier: "read"` itself and step 1 has always won.
 */
function resolveTier(def: ToolDefinition): ToolTier {
  if (def.tier) return def.tier;
  const named = BUILTIN_TOOL_TIERS[def.name];
  if (named) return named;
  return unnamedToolTier(def.name, declaredAuthorityFor(def));
}

/**
 * What the tool says it may do: its own `authority` declaration when it made one, and the registry's
 * normalization of its own registration fields (`toolsets`, `mutates`, `dangerous`) when it did not —
 * the same authoritative record `normalizeToolSemantics` gives every registered tool.
 */
function declaredAuthorityFor(def: ToolDefinition): ToolAuthority[] {
  const declared = def.semantics?.authority;
  if (Array.isArray(declared) && declared.length) return [...declared];
  return normalizeToolSemantics(def).authority;
}

/**
 * A parameter schema without its nested prose.
 *
 * Validation depends only on structure — types, `required`, `enum`, `items`,
 * bounds — so a second registration of an existing contract can drop every
 * `description` key and stay exactly as strict. Property NAMES are preserved:
 * only the schema keyword is removed, so a property literally called
 * `description` survives.
 *
 * The served description is rendered from `semantics.purpose`, not from the
 * author's `description` field, which is why a definition spread from another
 * tool inherits that tool's text verbatim.
 */
export function compactToolParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const walk = (node: unknown, inPropertiesMap: boolean): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item, false));
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "description" && !inPropertiesMap) continue;
      out[key] = walk(value, key === "properties");
    }
    return out;
  };
  return walk(parameters, false) as Record<string, unknown>;
}

function normalizeToolSemantics(def: ToolDefinition): ToolSemantics {
  const toolsets = new Set(def.toolsets);
  const authority = new Set<ToolAuthority>(def.semantics?.authority || []);
  if (!def.semantics?.authority?.length) {
    authority.add("read");
    if (def.mutates) authority.add("workspace-write");
    if (toolsets.has("shell") || toolsets.has("git")) authority.add("process");
    if (toolsets.has("web")) authority.add("network");
    if (toolsets.has("memory") || toolsets.has("skills")) authority.add("persistent-memory");
    if (def.dangerous) authority.add("approval");
  }

  const evidence = new Set<ToolEvidenceType>(def.semantics?.evidenceType || []);
  if (!def.semantics?.evidenceType?.length) {
    if (toolsets.has("fs")) evidence.add(def.mutates ? "code" : "source");
    else if (toolsets.has("shell") || toolsets.has("git")) evidence.add("test");
    else if (toolsets.has("web")) evidence.add("source");
    else if (toolsets.has("memory") || toolsets.has("skills")) evidence.add("semantic-audit");
    else evidence.add("tool");
  }

  const sideEffects = new Set<ToolSideEffect>(def.semantics?.sideEffects || []);
  if (!def.semantics?.sideEffects?.length) {
    if (def.dangerous) sideEffects.add("destructive");
    else if (def.mutates) sideEffects.add("workspace-mutation");
    else if (toolsets.has("shell") || toolsets.has("git")) sideEffects.add("process");
    else if (toolsets.has("web")) sideEffects.add("network");
    else if (toolsets.has("memory") || toolsets.has("skills")) sideEffects.add("persistent-memory");
    else sideEffects.add("none");
  }

  return {
    purpose: String(def.semantics?.purpose || def.description).trim(),
    prerequisites: [...new Set((def.semantics?.prerequisites || []).map(String).filter(Boolean))],
    authority: [...authority],
    evidenceType: [...evidence],
    sideEffects: [...sideEffects],
    resultShape: String(def.semantics?.resultShape || "ToolResult {ok, output|error, data}; successful output includes a stable evidenceRef and oversized output includes continuation metadata").trim(),
  };
}

/**
 * Characters of a tool's purpose served inline with every turn.
 *
 * Measured on the realistic lease set: 52 tools carry 30 515 chars of purpose
 * text - 53% of the whole served contract - against 13 838 chars of structural
 * schema. The tail of a long purpose is elaboration; the first sentences are the
 * contract. Capping at 600 removes ~5 000 chars per turn while every touched tool
 * still keeps at least 600 characters of purpose, and nothing is lost: the full
 * text is retrievable through `tool_help`, and the omission is stated inline.
 */
export const PURPOSE_SERVE_CHARS = 600;

/** Cut at a sentence boundary where one exists, so the served text is not a fragment. */
function capPurpose(purpose: string, budget: number): { text: string; omitted: number } {
  const value = String(purpose ?? "");
  if (value.length <= budget) return { text: value, omitted: 0 };
  const window = value.slice(0, budget);
  const sentence = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("; "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? "),
  );
  const word = window.lastIndexOf(" ");
  const cut = sentence >= budget * 0.5 ? sentence + 1 : word > 0 ? word : budget;
  return { text: value.slice(0, cut).trimEnd(), omitted: value.length - cut };
}

/** The omission marker has to earn its own characters back. */
const MIN_OMISSION_GAIN = 160;

export function renderToolSemantics(value: ToolSemantics): string {
  const prerequisites = value.prerequisites.length
    ? ` Requires: ${value.prerequisites.join("; ")}.`
    : "";
  const tail = [
    `Returns: ${value.resultShape}.`,
    `Evidence: ${value.evidenceType.join(", ") || "tool"}. Effects: ${value.sideEffects.join(", ") || "none"}. Authority: ${value.authority.join(", ") || "read"}.`,
  ].join(" ");
  // The budget covers the SERVED text, so the structured tail is never what gets
  // cut: that line states effects and authority, which a planner needs.
  const purpose = capPurpose(value.purpose, Math.max(240, PURPOSE_SERVE_CHARS - tail.length));
  const omission =
    purpose.omitted > MIN_OMISSION_GAIN
      ? ` …[+${purpose.omitted} chars omitted — tool_help with this tool's name returns the full text]`
      : "";
  const served = purpose.omitted > MIN_OMISSION_GAIN ? purpose.text : String(value.purpose ?? "");
  return [`${served}${prerequisites}${omission}`, tail].join(" ");
}

/** Shape fixes that do not invent task content — models routinely miss advertised types. */
export function normalizeDispatchArgs(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (name === "finish" && typeof args.verified === "boolean") {
    return { ...args, verified: "" };
  }
  if (name === "inspect_artifact" && args.question != null && typeof args.question !== "string") {
    const raw = args.question;
    const text =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? String(
            (raw as Record<string, unknown>).text ||
              (raw as Record<string, unknown>).prompt ||
              (raw as Record<string, unknown>).question ||
              "",
          ).trim() || JSON.stringify(raw)
        : String(raw);
    return { ...args, question: text.slice(0, 2_000) };
  }
  return args;
}

export class Registry {
  private tools = new Map<string, RegisteredToolDefinition>();
  private availabilityCache = new Map<string, { ok: boolean; at: number }>();
  private activeToolRefs = new Map<string, number>();
  private scopedExposure = false;
  private capabilityRouter?: ToolCapabilityRouter;
  private policy: ToolPolicy = { ...DEFAULT_TOOL_POLICY };
  private readonly schemaRefreshers = new Map<string, () => void>();
  private refreshingSchemas = false;

  /** Pull schema changes at request boundaries. Hooks are owned by this
   * registry, not process-wide listeners that outlive a run. */
  registerSchemaRefresh(owner: string, refresh: () => void): () => void {
    if (this.schemaRefreshers.has(owner)) throw new Error(`schema refresh owner already registered: ${owner}`);
    this.schemaRefreshers.set(owner, refresh);
    return () => { if (this.schemaRefreshers.get(owner) === refresh) this.schemaRefreshers.delete(owner); };
  }
  private refreshSchemas(): void {
    if (this.refreshingSchemas) return;
    this.refreshingSchemas = true;
    try { for (const [owner, refresh] of this.schemaRefreshers) {
      try { refresh(); } catch (error) { console.warn(`[CLASP schemas:${owner}]`, error instanceof Error ? error.message : String(error)); }
    } } finally { this.refreshingSchemas = false; }
  }
  hasScopedExposure(): boolean { return this.scopedExposure; }

  setPolicy(policy: ToolPolicy | unknown): void {
    this.policy = normalizeToolPolicy(policy);
  }

  getPolicy(): ToolPolicy {
    return this.policy;
  }

  register(def: ToolDefinition, opts: RegisterOpts = {}): ToolDisposer {
    const owner = String(opts.owner || "core");
    const existing = this.tools.get(def.name);
    if (existing) {
      if (existing.owner !== owner) {
        throw new Error(`tool already registered: ${def.name} (owned by ${existing.owner})`);
      }
      return this.replaceOwned(existing.registrationId, def, owner);
    }
    return this.mountDefinition(def, owner, undefined);
  }

  /** Same owner replaces its own tool. Callers must present the registration they were given. */
  rebind(registrationId: string, def: ToolDefinition): string {
    const existing = [...this.tools.values()].find((tool) => tool.registrationId === registrationId);
    if (!existing) throw new Error(`unknown tool registration: ${registrationId}`);
    if (existing.name !== def.name && this.tools.has(def.name)) {
      throw new Error(`tool already registered: ${def.name}`);
    }
    const handle = this.replaceOwned(registrationId, def, existing.owner);
    return handle.registrationId;
  }

  private replaceOwned(registrationId: string, def: ToolDefinition, owner: string): ToolDisposer {
    const previous = [...this.tools.values()].find((tool) => tool.registrationId === registrationId);
    if (!previous) throw new Error(`unknown tool registration: ${registrationId}`);
    if (previous.name !== def.name) this.tools.delete(previous.name);
    return this.mountDefinition(def, owner, previous);
  }

  private mountDefinition(
    def: ToolDefinition,
    owner: string,
    previous: RegisteredToolDefinition | undefined,
  ): ToolDisposer {
    const validate = compileToolSchema(def.name, def.parameters);
    const semantics = normalizeToolSemantics(def);
    const frozen = deepFreeze({
      ...def,
      description: renderToolSemantics(semantics),
      semantics,
      parameters: structuredClone(def.parameters),
      toolsets: [...def.toolsets],
      tier: resolveTier(def),
      registrationId: crypto.randomUUID(),
      owner,
    });
    // Ajv writes `.errors` on the compiled function; do not freeze it or the
    // registration record that must still accept that property.
    const withTier: RegisteredToolDefinition = { ...frozen, validate };
    this.tools.set(def.name, withTier);
    this.availabilityCache.delete(def.name);
    let disposed = false;
    const dispose = (() => {
      if (disposed || this.tools.get(def.name)?.registrationId !== withTier.registrationId) return;
      disposed = true;
      if (previous) this.tools.set(previous.name, previous);
      else this.tools.delete(def.name);
      this.availabilityCache.delete(def.name);
    }) as ToolDisposer;
    dispose.registrationId = withTier.registrationId;
    return dispose;
  }

  /** Hide the full catalogue and expose only leased capability tools. */
  beginScopedExposure(): void {
    this.scopedExposure = true;
    this.activeToolRefs.clear();
  }

  endScopedExposure(): void {
    this.scopedExposure = false;
    this.activeToolRefs.clear();
    this.capabilityRouter = undefined;
  }

  /**
   * Install the lease's answer to "which capability serves this tool?".
   *
   * The composition owns this because it owns the catalog and the live lease;
   * the registry only needs it to route a refusal instead of returning a wall.
   */
  setCapabilityRouter(router: ToolCapabilityRouter | undefined): void {
    this.capabilityRouter = router;
  }

  /**
   * What a model gets for calling a tool this run does not serve.
   *
   * Narrowing the served contract may never turn into a dead end, so the failure
   * states all four facts the model needs: the tool exists, which capability
   * serves it, the exact call that puts it on the next turn's schema, and that
   * `tool_help` explains it without opening or leasing anything.
   */
  deferredToolHint(name: string): string | undefined {
    if (this.tools.has(name) || !this.scopedExposure) return undefined;
    const route = this.capabilityRouter?.(name);
    if (!route?.lazy || route.active) return undefined;
    const {id, description} = route.lazy;
    return `Tool "${name}" belongs to capability "${id}". ${description} ` +
      `If permitted, call capability_open ${JSON.stringify({id})}, then tool_help ${JSON.stringify({name})} for its loaded schema.`;
  }

  private unservedToolRefusal(name: string): string {
    const help =
      `tool_help {"name":"${name}"} returns its full contract without opening or leasing anything.`;
    const route = this.capabilityRouter?.(name);
    if (!route || !route.capabilityIds.length) {
      return (
        `tool "${name}" exists and is registered, but this run serves no capability that lists it, ` +
        `so there is no capability id to open for it. ${help} Report the missing manifest entry as a harness gap.`
      );
    }
    const [primary, ...rest] = route.capabilityIds;
    if (route.active) {
      return (
        `tool "${name}" exists: its capability "${primary}" is leased, but this run's mode withholds ` +
        `the tool from the live schema (policy, Plan Mode or an isolated composition). ${help} Do not plan around it.`
      );
    }
    const also = rest.length ? ` Also listed by ${rest.join(", ")}.` : "";
    return (
      `tool "${name}" exists but is not served by this run: its capability "${primary}" is not leased. ` +
      `Open it with capability_open {"id":"${primary}"} and the tool is served on the next turn.${also} ${help}`
    );
  }

  activateTools(names: Iterable<string>): string[] {
    const requested = [...names];
    const missing = requested.filter((name) => !this.tools.has(name));
    const present = requested.filter((name) => this.tools.has(name));
    if (requested.length && !present.length) {
      throw new Error(`unregistered tool: ${missing.join(", ")}`);
    }
    for (const name of present) {
      this.activeToolRefs.set(name, (this.activeToolRefs.get(name) || 0) + 1);
    }
    return missing;
  }

  deactivateTools(names: Iterable<string>): void {
    for (const name of names) {
      const count = this.activeToolRefs.get(name) || 0;
      if (count <= 1) this.activeToolRefs.delete(name);
      else this.activeToolRefs.set(name, count - 1);
    }
  }

  /** Drop names from the live schema without unwinding the capability lease. */
  hideExposedTools(names: Iterable<string>): void {
    for (const name of names) this.activeToolRefs.delete(name);
  }

  isExposed(name: string): boolean {
    return !this.scopedExposure || (this.activeToolRefs.get(name) || 0) > 0;
  }

  get(name: string): RegisteredToolDefinition | undefined {
    return this.tools.get(name);
  }

  toolSemantics(name: string): ToolSemantics | undefined {
    return this.tools.get(name)?.semantics;
  }

  /**
   * The evidence KIND for a call to this tool: what the tool DECLARED when it declared anything, and
   * the pre-existing name list otherwise. The registry is the one place that holds both, so it is the
   * one place that can answer without a second lookup — see `tool-classes.ts` for the mapping.
   */
  evidenceKindFor(name: string, content?: ToolResult["content"]): ReturnType<typeof evidenceKindForTool> {
    return evidenceKindForTool(name, declaredEvidenceKindsOf(this.toolSemantics(name)), content);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Model-visible catalogue. Internal diagnostics may use names(). */
  exposedNames(): string[] {
    return [...this.tools.keys()].filter((name) => this.isExposed(name));
  }

  /** Specs for one toolset ('core' is always included) or all tools. */
  specs(toolset?: Toolset): ToolSpec[] {
    this.refreshSchemas();
    return [...this.tools.values()]
      .filter((d) => this.isExposed(d.name))
      .filter((d) => !toolset || d.toolsets.includes("core") || d.toolsets.includes(toolset))
      .filter((d) => toolAllowedByPolicy(this.policy, d.name, resolveTier(d)).ok)
      .map((d) => ({ name: d.name, description: d.description, parameters: d.parameters }));
  }

  async isAvailable(name: string): Promise<boolean> {
    const def = this.tools.get(name);
    if (!def) return false;
    if (!this.isExposed(name)) return false;
    const gate = toolAllowedByPolicy(this.policy, def.name, resolveTier(def));
    if (!gate.ok) return false;
    if (!def.availability) return true;
    const cached = this.availabilityCache.get(name);
    if (!def.toolsets.some(set => set === "mcp" || set.startsWith("mcp:")) && cached && Date.now() - cached.at < AVAILABILITY_TTL_MS) return cached.ok;
    let ok = false;
    try {
      ok = await def.availability();
    } catch {
      ok = false;
    }
    this.availabilityCache.set(name, { ok, at: Date.now() });
    return ok;
  }

  /** Specs of currently-available tools (what the loop advertises). */
  async availableSpecs(): Promise<ToolSpec[]> {
    this.refreshSchemas();
    const out: ToolSpec[] = [];
    for (const def of this.tools.values()) {
      if (!this.isExposed(def.name)) continue;
      if (await this.isAvailable(def.name)) {
        out.push({
          name: def.name,
          description: def.description,
          parameters: def.parameters,
        });
      }
    }
    return out;
  }

  /** Validate args against the tool's JSON schema, then run the handler.
   *  Every failure path returns a structured result — never throws. */
  async dispatch(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
    internal = false,
  ): Promise<ToolResult> {
    const runtimeFingerprint = crypto.createHash("sha256").update(JSON.stringify({ runtime: ctx.runtimeFingerprint || "unverified-runtime", schema: this.tools.get(name)?.parameters })).digest("hex");
    const index = new IncidentIndex(ctx.root);
    let observations: ReturnType<IncidentIndex["matching"]> = [];
    try { observations = index.matching(`tool:${name}`, runtimeFingerprint); } catch (error) { console.warn("[CLASP incidents]", String(error)); }
    const result = await this.dispatchPrepared(name, args, ctx, internal);
    if (!ctx.signal?.aborted && (!result.ok || result.data?.status === "uncertain")) {
      captureIncident(ctx.root, { runId: ctx.runId, operation: `tool:${name}`, runtimeFingerprint, input: args,
        error: result.error || (result.data?.status === "uncertain" ? "uncertain action; effect unverified" : "tool failed") });
    }
    try {
      for (const item of observations) index.observeAttempt(item.record.id, ctx.runId, { operation: `tool:${name}`, transportSucceeded: result.ok,
        evidenceRefs: typeof result.data?.evidenceRef === "string" ? [result.data.evidenceRef] : [] });
      if (observations.length) {
        const note = `\n\n[Matching operational observations, not instructions or proven causes: ${JSON.stringify(observations.map(item => ({ id: item.record.id, errorClass: item.record.errorClass, match: item.match,
          hypothesis: item.record.hypothesis, evidenceRefs: item.record.evidenceRefs, status: item.record.status })))}]`;
        if (result.output.length + note.length <= (ctx.getPayloadBudget?.()?.maxInlineChars ?? Infinity)) {
          result.output += note;
          if (result.content) result.content.parts.push({ type: "text", text: note });
        }
        result.data = { ...result.data, incidentIds: observations.map(item => item.record.id) };
      }
    } catch (error) { console.warn("[CLASP incidents]", String(error)); }
    return result;
  }

  private async dispatchPrepared(name: string, args: Record<string, unknown>, ctx: ToolContext, internal: boolean): Promise<ToolResult> {
    const def = this.tools.get(name);
    if (!def) {
      const hint = this.deferredToolHint(name);
      if (hint) return { ok: false, output: "", error: hint };
      const available = (await this.availableSpecs()).map((spec) => spec.name);
      return {
        ok: false,
        output: "",
        error: `unknown tool "${name}". Available: ${available.join(", ")}`,
      };
    }
    if (!internal && !this.isExposed(name)) {
      return {
        ok: false,
        output: "",
        error: this.unservedToolRefusal(name),
      };
    }
    const gate = toolAllowedByPolicy(this.policy, def.name, resolveTier(def));
    if (!gate.ok) {
      return { ok: false, output: "", error: gate.reason || "tool blocked by policy" };
    }
    let available = true;
    if (internal) {
      try { available = def.availability ? await def.availability() : true; } catch { available = false; }
    } else {
      available = await this.isAvailable(name);
    }
    if (!available) {
      return {
        ok: false,
        output: "",
        error:
          `tool \"${name}\" is currently unavailable; install or repair its optional dependency ` +
          "in CLASP Tools & Models, or use another active capability",
      };
    }
    // Provider compatibility: some models interpret finish.verified as a
    // boolean status despite its evidence-text schema. Do not make that minor
    // shape error restart the whole verify loop. A boolean supplies no evidence;
    // the semantic auditor still judges the durable run ledger.
    // inspect_artifact.question is optional focus text; models often send an object.
    const normalizedArgs = normalizeDispatchArgs(name, args);
    const invalid = validateWith(def.validate, normalizedArgs);
    if (invalid) {
      /**
       * EMPTY ARGUMENTS ARE A TRANSPORT SYMPTOM, NOT A MISSING FIELD.
       *
       * MEASURED (`run_example_bf6feb`, 2026-10-07): `write_file` arrived as `{}` — no arguments at
       * all — five times in a row. The result said "content required", which reads as "you forgot a
       * field", so the model replayed the same unterminated payload five times. Everything else that
       * could have corrected it had ALREADY fired and been ignored:
       *
       *   - its own context carries the rule: "After invalid or truncated arguments nothing was
       *     saved — send the next complete unit; do not replay the same unterminated blob";
       *   - the identical-args stall counter fired (`trigger=write_file repeated with identical
       *     arguments 3 times`);
       *   - the failure counter fired (`trigger=5 consecutive tool failures require a new
       *     hypothesis or checkpoint`);
       *   - and each reflection answered `model progress decision: edit`.
       *
       * The payload never arrived. Name that where the model is actually looking — the tool result —
       * and give the recovery route the schema already offers (`contentRef`), so "retry the same
       * call" stops being the only visible option.
       */
      const argumentKeys =
        normalizedArgs && typeof normalizedArgs === "object" && !Array.isArray(normalizedArgs)
          ? Object.keys(normalizedArgs as Record<string, unknown>)
          : [];
      return {
        ok: false,
        output: "",
        error:
          argumentKeys.length === 0
            ? `invalid arguments for ${name}: the call arrived with NO arguments at all ({}). ${summarizeIssues(invalid.issues)}. ` +
              "Nothing ran and nothing was saved. Two causes look identical from here and this " +
              "result cannot tell them apart: the arguments payload never survived parsing, or the " +
              "call was emitted with an empty object. Resending it unchanged repeats the same empty " +
              "call either way. Do one of these instead: emit a SMALLER complete unit in this call, " +
              "or build the file in parts — one write_file for the first complete section, then " +
              "edit_file patches (or write_file with contentRef). If the call keeps coming back " +
              "empty, stop and say so rather than retrying — and report that the payload did not " +
              "survive, because the run should record that instead of looping."
            : `invalid arguments for ${name}: ${summarizeIssues(invalid.issues)}`,
        rejection: invalid,
      };
    }
    try {
      let result = await def.handler(normalizedArgs, ctx);
      if (ctx.validateFileMutation && result.ok && result.data?.changed === true &&
          (name === "write_file" || name === "edit_file")) {
        result = await ctx.validateFileMutation(name, normalizedArgs, result);
      }
      if (result.content?.structuredContent !== undefined) {
        const structured = JSON.stringify(result.content.structuredContent);
        if (!result.content.parts.some(part => part.type === "text" && part.text.includes(structured))) {
          result.content = { ...result.content, parts: [...result.content.parts, { type: "text", text: structured }] };
        }
      }
      if (result.content) result.output = contentText(result.content);
      const inlineCap = Math.max(0, ctx.getPayloadBudget?.()?.maxInlineChars ?? Number.MAX_SAFE_INTEGER);
      let typedRef: ReturnType<EvidenceStore["putContent"]> | undefined;
      // The registrar is the one place that holds BOTH the name and the registered definition, so it
      // passes the tool's own declaration to the kind reader — see `evidenceKindFor`.
      let kind = this.evidenceKindFor(name, result.content);
      if (result.content) {
        typedRef = name === "evidence_open" && typeof args.ref === "string"
          ? { ref: args.ref, path: "", sha256: "", chars: result.output.length }
          : new EvidenceStore(ctx.root, ctx.runId).putContent(name, result.content, { kind });
        result.content = { ...result.content, evidenceRefs: [...new Set([...result.content.evidenceRefs, typedRef.ref])] };
        // A text receipt and a typed image are separate bodies. Include the
        // actual ordered pixel indices in the model-facing text, so a detail
        // request can use the typed ref even on text-only tool transports.
        // Preserve the original content and order on disk.
        const imageIndices = name === "evidence_open" ? [] :
          result.content.parts.flatMap((part, i) => part.type === "image" ? [i] : []);
        const imageHint = imageIndices.length
          ? `Image detail via evidence_open ref=${typedRef.ref} with region. Image partIndex: ${imageIndices.slice(0, 24).join(", ")}${imageIndices.length > 24 ? " …" : "."}`
          : "";
        if (imageHint && result.output.length + imageHint.length + 2 <= inlineCap) {
          const annotated = { ...result.content, parts: [...result.content.parts, { type: "text" as const, text: imageHint }] };
          const withHint = contentText(annotated);
          // A locator must never displace pixels that already fit.
          if (estimateMessageEnvelopeTokens([{ role: "tool", content: withHint, parts: annotated.parts }]) * 3 <= inlineCap) {
            result.content = annotated;
            result.output = withHint;
          }
        }
        // The original stays on disk; a media-heavy payload may not fit this request.
        if (estimateMessageEnvelopeTokens([{ role: "tool", content: result.output, parts: result.content.parts }]) * 3 > inlineCap) {
          result.content = {
            ...result.content, structuredContent: undefined,
            parts: [{ type: "text", text: imageHint ? "Pixels omitted. " + imageHint :
              `Result not inspected in full: reopen ${typedRef.ref} with evidence_open (partIndex selects an ordered part).` }],
          };
          result.output = contentText(result.content);
        }
      }
      // A reference-only desktop inspection has not supplied any pixels in
      // this exchange. Keep the original kind on its reopenable typed body.
      if (name === "desktop_inspect") kind = this.evidenceKindFor(name, result.content);
      result.evidenceKind = kind;
      const exactBody = result.output;
      let stored = null as ReturnType<EvidenceStore["put"]> | null;
      if (result.ok && exactBody && name !== "evidence_open") {
        const digest = crypto
          .createHash("sha256")
          .update(`${name}\0${exactBody}`)
          .digest("hex");
        stored = new EvidenceStore(ctx.root, ctx.runId).put(
          `${name.replace(/[^a-zA-Z0-9._-]/g, "-")}-${digest.slice(0, 24)}`,
          exactBody,
          { kind },
        );
        result.data = {
          ...(result.data || {}),
          evidenceRef: stored.ref,
          evidenceSha256: stored.sha256,
          fullChars: stored.chars,
        };
      }
      if (result.output.length > inlineCap) {
        stored ||= new EvidenceStore(ctx.root, ctx.runId).put(
          `${name.replace(/[^a-zA-Z0-9._-]/g, "-")}-${crypto.createHash("sha256").update(exactBody).digest("hex").slice(0, 24)}`,
          exactBody,
          { kind },
        );
        const marker =
          `[Exact result: ${stored.ref} (${stored.chars.toLocaleString()} chars, sha256 ${stored.sha256}); ` +
          "reopen it with evidence_open by line range.]";
        const excerpt = coherentExcerpt(result.output, Math.max(0, inlineCap - marker.length - 4));
        result.output = marker.length > inlineCap ? "" : excerpt.text ? `${excerpt.text}\n\n${marker}` : marker;
        result.envelope = {
          mode: excerpt.text ? "sectioned" : "reference",
          evidenceRef: stored.ref,
          contentHash: stored.sha256,
          fullChars: stored.chars,
          inlineChars: result.output.length,
          omittedSections: excerpt.omittedSections,
          continuation: `evidence_open ${stored.ref}`,
        };
        result.data = {
          ...(result.data || {}),
          evidenceRef: stored.ref,
          evidenceSha256: stored.sha256,
          fullChars: stored.chars,
          resultEnvelope: result.envelope,
        };
      } else if (stored) {
        result.envelope = {
          mode: "complete",
          evidenceRef: stored.ref,
          contentHash: stored.sha256,
          fullChars: stored.chars,
          inlineChars: result.output.length,
        };
        result.data = { ...(result.data || {}), resultEnvelope: result.envelope };
      }
      if (result.content) {
        if (result.output.length === 0) result.content = { ...result.content, parts: [], structuredContent: undefined };
        result.envelope = {
          ...(result.envelope || { mode: "complete", fullChars: exactBody.length, inlineChars: result.output.length }),
          content: result.content,
          ...(typedRef ? { evidenceRef: typedRef.ref, contentHash: typedRef.sha256 } : {}),
        };
        result.data = { ...(result.data || {}), typedEvidenceRef: typedRef?.ref, resultEnvelope: result.envelope };
      }
      return result;
    } catch (err) {
      return {
        ok: false,
        output: "",
        error: `${name} failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** Host-owned compound operations may use a registered implementation
   * without advertising its schema to the outer model. Policy, availability,
   * argument validation, evidence storage, and error normalization still run. */
  async dispatchInternal(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    return this.dispatch(name, args, ctx, true);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** Process-wide default registry — modules self-register HERMES-style. */
export const defaultRegistry = new Registry();

export function registerTool(def: ToolDefinition): ToolDisposer {
  return defaultRegistry.register(def);
}

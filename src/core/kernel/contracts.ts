import { z } from "zod";

/**
 * Invariant run contracts. These schemas are the single validation source for
 * persisted run state and host/renderer payloads. Same-process code uses the
 * inferred TypeScript types directly.
 */

export const ReasoningLevelSchema = z.enum(["off", "low", "mid", "xhigh"]);
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;

export const ReasoningConfigSchema = z.object({
  level: ReasoningLevelSchema.default("mid"),
  guidance: z.string().trim().max(500).default(""),
});
export type ReasoningConfig = z.infer<typeof ReasoningConfigSchema>;

export const DEFAULT_REASONING_CONFIG: ReasoningConfig = {
  level: "mid",
  guidance: "",
};

export interface ReasoningResolution {
  requested: ReasoningLevel;
  resolved: string;
  provider: string;
  model: string;
  transport: "native" | "guidance-only";
  field?: string;
  note?: string;
}

export const EvidenceKindSchema = z.enum([
  "source",
  "code",
  "tool",
  "test",
  "render",
  "browser-action",
  "browser-state",
  "document",
  "semantic-audit",
  "user",
]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const TaskCriterionSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["deliverable","preserve","constraint","verification"]).optional(),
  sourceQuote: z.string().max(500).optional(),
  statement: z.string().min(1),
  origin: z.enum(["user", "inferred", "benchmark"]),
  required: z.boolean(),
  acceptableEvidence: z.array(EvidenceKindSchema).default([]),
  status: z.enum(["unknown", "satisfied", "unsatisfied"]),
  rationale: z.string().default(""),
  evidenceRefs: z.array(z.string()).default([]),
});
export type TaskCriterion = z.infer<typeof TaskCriterionSchema>;

export const TaskContractSchema = z.object({
  version: z.literal(1),
  // Optional to keep existing goals readable. A saved objective is a summary,
  // never a replacement for the user's original authority or source scope.
  originalTask: z.string().optional(),
  visualIntent: z.enum(["open","reference","revision","constrained","nonvisual","unknown"]).optional(),
  visualNeed: z.enum(["explore","locked","unknown"]).optional(),
  researchNeed: z.enum(["required","optional","not_needed","unknown"]).optional(),
  workspaceDelivery: z.enum(["required","not_needed","unknown"]).optional(),
  usedModel: z.boolean().optional(),
  objective: z.string().min(1),
  deliverables: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  exclusions: z.array(z.string()).default([]),
  sourceReferences: z.array(z.string()).default([]),
  artifactTargets: z.array(z.string()).default([]),
  criteria: z.array(TaskCriterionSchema).default([]),
  /** Explicit no-deliverable contract. Empty required user criteria then accept. */
  noDeliverable: z.boolean().default(false),
});
export type TaskContract = z.infer<typeof TaskContractSchema>;

export const GoalEvidenceSchema = z.object({
  evidenceRef: z.string().optional(),
  id: z.string().min(1),
  tool: z.string().min(1),
  ok: z.boolean(),
  detail: z.string(),
  source: z.enum(["tool", "sensor", "visual", "audit"]).default("tool"),
  observedAt: z.string().optional(),
  artifactRefs: z.array(z.object({
    kind: z.literal("image"),
    path: z.string().min(1),
    label: z.enum(["before", "current", "evidence"]).optional(),
  })).default([]),
});
export type GoalEvidence = z.infer<typeof GoalEvidenceSchema>;

export const GoalRecordSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  projectRoot: z.string().min(1),
  status: z.enum(["active", "paused", "complete", "abandoned"]),
  contract: TaskContractSchema,
  checkpoints: z.array(z.string()).default([]),
  remainingCriteria: z.array(z.string()).default([]),
  nextActions: z.array(z.string()).default([]),
  evidenceRefs: z.array(z.string()).default([]),
  /** Bounded evidence bodies needed to make evidenceRefs meaningful after a
   * resume. Legacy records default to none and therefore cannot claim that a
   * bare E-id proves anything. */
  evidence: z.array(GoalEvidenceSchema).max(64).default([]),
  /**
   * Spend accumulated across every run of this goal.
   *
   * A goal is the one durable object that spans several runs, and it carried no
   * accounting at all: a resumed goal started blind to what it had already cost, and
   * `maxRunTokens` is per RUN, so a goal could buy a fresh uncapped allowance on every
   * resume. `usd` is present only when EVERY run so far had a published price — one
   * unpriced run makes the total unpriced rather than silently partial.
   */
  spend: z
    .object({
      runs: z.number().int().nonnegative().default(0),
      prompt: z.number().nonnegative().default(0),
      completion: z.number().nonnegative().default(0),
      usd: z.number().nonnegative().optional(),
      unpriced: z.boolean().default(false),
      updatedAt: z.string().default(""),
    })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * 7e — WHAT THIS GOAL ALREADY INSPECTED, carried across sessions.
   *
   * The run's own working set records every path it read with its ranges and digest, and it starts
   * EMPTY for every run: a resumed session had no way to know a path was already acquired, so nothing
   * in the tree would notice a second read of the same file — which is the phase-7 acceptance's "must
   * re-execute zero satisfied units", unmeasurable rather than merely unmet. Persisting a bounded,
   * path-level list on the goal is what makes the re-acquisition COUNTABLE; the run marks a read of a
   * carried path as a re-acquisition instead of silently merging it as new.
   *
   * Paths and digests only: no file contents (they are evidence bodies, and the goal already carries a
   * bounded set of those separately).
   */
  inspected: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
      }),
    )
    .max(128)
    // OPTIONAL, not defaulted: a default makes the inferred type REQUIRED and every existing
    // construction site of a GoalRecord (the store's own `create`, and the fixtures) would have to
    // carry a field that only one writer fills. Absent reads as "this goal has recorded none".
    .optional(),
});
export type GoalRecord = z.infer<typeof GoalRecordSchema>;

export const GoalIdSchema = z.string().min(1).max(160).regex(/^[a-zA-Z0-9._-]+$/);

export const RunOptionsSchema = z.object({
  windowsDesktop: z.boolean().default(false),
  fullAccessForRun: z.boolean().default(false),
  elevatedControl: z.boolean().default(false),
  goalMode: z.boolean().default(false),
  goalId: GoalIdSchema.optional(),
  evolveMode: z.boolean().default(false),
  reasoning: ReasoningConfigSchema.default(DEFAULT_REASONING_CONFIG),
  allowHistoryImport: z.boolean().default(false),
  nanoBanana: z.boolean().default(false),
  falMedia: z.boolean().default(false),
});
export type RunOptions = z.infer<typeof RunOptionsSchema>;

export const ToolCallStateSchema = z.enum([
  "prepared",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type ToolCallState = z.infer<typeof ToolCallStateSchema>;

export const CurrentArtifactRefSchema = z.object({
  path: z.string().min(1),
  url: z.string().optional(),
  source: z.enum(["live-sandbox", "contract", "tool"]),
  observedAt: z.string(),
  /** Exact disk identity after the latest write/edit. The initial environment snapshot may be older. */
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  bytes: z.number().int().nonnegative().optional(),
  lineCount: z.number().int().positive().optional(),
  /** Small line-numbered landmark map (CSS sections, ids, functions) to avoid full-file rereads. */
  outline: z.array(z.string().max(240)).max(80).optional(),
}).strict();
export type CurrentArtifactRef = z.infer<typeof CurrentArtifactRefSchema>;

export const EvidenceNoveltyReceiptSchema = z.object({
  id: z.string().min(1),
  tool: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
  novel: z.boolean(),
  reason: z.string().min(1),
  evidenceRefs: z.array(z.string()).max(16).default([]),
  observedAt: z.string(),
}).strict();
export type EvidenceNoveltyReceipt = z.infer<typeof EvidenceNoveltyReceiptSchema>;

export const ProgressDecisionSchema = z.object({
  criterionId: z.string().optional(),
  decision: z.enum(["missing-fact", "edit", "verify", "finish", "checkpoint", "delegate"]),
  target: z.string().max(1000).optional(),
  missingFact: z.string().max(2000).optional(),
  expectedEvidence: z.string().max(2000).optional(),
  nextCheckpoint: z.string().max(2000).optional(),
  rationale: z.string().min(1).max(3000),
  evidenceRefs: z.array(z.string()).max(24).default([]),
  decidedAt: z.string(),
  /**
   * THE FINISHING WORDS — AND THEY ARE THE MODEL'S, ALWAYS.
   *
   * MEASURED (`run_example_748eca`): `mups·b1_pkg1` decided `finish` at ledger seq 78 with
   * 113,649 tokens spent and then burned **37,334 more** (25 % of its allowance) re-opening
   * evidence it already had, because a recorded decision was rendered as advice and read by
   * nothing. The obvious repair — the host issuing the `finish` call itself — was refused for
   * the right reason: `finish`'s own gate reads `summary`/`verified` as honest claims about the
   * work, so a host that wrote them would be putting a claim nobody made in front of the gate.
   *
   * So the WORDS travel with the decision instead. Filled ONLY when `decision === "finish"`;
   * absent for every other decision, which is what makes this an optional field with an honest
   * half rather than a new required shape (a finish decision without them executes nothing and
   * behaves exactly as it did before — see `hostExecuteFinishDecision` in loop.ts).
   */
  summary: z.string().max(12_000).optional(),
  /** What the run actually ran/observed — `finish.verified`'s own meaning, same author. */
  verified: z.string().max(8_000).optional(),
  /**
   * `finish.noWorkspaceChange`, WHEN IT IS THE MODEL'S OWN DECLARATION.
   *
   * MEASURED while building this: a host-issued finish whose words omitted this flag was refused
   * by the delivery gate ("no project files were changed in this run") on EVERY arm, because the
   * flag is a CLAIM about the run — a model-issued finish carries it when the ask needed no
   * writes, and the gate is doing exactly its job when a call arrives without it. So it travels
   * the same route as the words: asked for alongside them, carried unchanged (or not at all), and
   * never written by the host. `workspaceMutated` stays a host fact; this stays the model's claim.
   */
  noWorkspaceChange: z.boolean().optional(),
  /**
   * A DELEGATED PACKAGE'S OWN COMPACTED SELF-VIEW, OFFERED WITH THE DECISION.
   *
   * Deliberately loose (`.catchall`): the ONE parser with the bounds and the pin caps is the
   * finish tool's own `parseFinishBands`, and a second schema here could disagree with it. The
   * host passes whatever the reflection wrote straight into the ordinary `finish` dispatch, so
   * the durable artifact is `child-bands.json` written by `publishPackageBands` — the same
   * writer, the same caps, `writtenBy: "child"`. Nothing here reaches `lastDecision`: the loop
   * strips it before `applyProgressDecision` so a self-view is not duplicated into the working
   * set. Absent is honest absence — the host never authors bands.
   */
  bands: z.object({}).catchall(z.unknown()).optional(),
}).strict();
export type ProgressDecision = z.infer<typeof ProgressDecisionSchema>;

/** One band pin as a reflection may offer it — the shape `parseFinishBands` reads. */
export interface ProgressDecisionBandPin {
  ref?: string;
  note?: string;
  quote?: string;
}

/**
 * The self-view a reflection offered with its `finish` decision, narrowed to what
 * `parseFinishBands` (finish.ts) actually reads. Extracted in working-set.ts, next to the
 * decision it belongs to, so the durable band artifact has exactly ONE writer.
 */
export interface ProgressDecisionBands {
  B0?: string;
  B1?: string;
  B2?: string;
  B3?: string;
  exact?: ProgressDecisionBandPin[];
  openQuestions?: string[];
}

/**
 * ONE OPEN QUESTION, AS A RUN STATE RATHER THAN A SENTENCE.
 *
 * `missing-fact` was already an expressible reflection decision, and it collapsed into the
 * working set's `nextAction` text — so a run that knew exactly what it was missing recorded
 * it as prose, nothing read it, and the finish gates never saw it. This is the same fact
 * with a name, the acquisition that can close it, and the evidence that actually did.
 */
export const SufficiencyEntrySchema = z.object({
  id: z.string().min(1).max(64),
  /** The precise unknown, as the run stated it. */
  question: z.string().min(1).max(1000),
  /** The criterion or artifact it serves, when the writer knew. */
  target: z.string().max(400).optional(),
  /** What the run expects to see when the question is answered. */
  expectedEvidence: z.string().max(600).optional(),
  /**
   * The ONE tool whose recorded result closes this entry. Absent means the host knows no
   * acquisition for it — such an entry is recorded and judged but never blocks a finish
   * (program §3 rule 1: a detector that cannot name the acquisition must not refuse).
   */
  closingTool: z.string().max(100).optional(),
  /**
   * The LOCATION the acquisition names, when the run's own wording named one ("read_file
   * src/config/llama.json"). Recorded so a read of a different file cannot be stamped as the
   * evidence that answered this question: the ledger's whole claim is that `closedBy` is the
   * observation that bears on the question, and a call to the right tool at the wrong place
   * does not. Absent means the wording named no location, and the entry closes on its tool.
   */
  acquisitionLocator: z.string().max(400).optional(),
  openedBy: z.enum(["reflection", "fanout", "compiler", "research", "visual"]),
  /** Exact delivered revision. Never infer this from prose, a basename or the render's own hash. */
  visualArtifact: z.object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict().optional(),
  status: z.enum(["open", "closed"]),
  openedAt: z.string(),
  /** The EVIDENCE id that closed it — never a claim that it was closed. */
  closedBy: z.string().max(200).optional(),
  closedAt: z.string().optional(),
}).strict();
export type SufficiencyEntry = z.infer<typeof SufficiencyEntrySchema>;

// The registry issues one text receipt per successful, non-empty tool result.
export const InspectionEvidenceRefSchema = z.string().max(512)
  .regex(/^evidence:\/\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+-[a-f0-9]{24}$/);

export const RunWorkingSetSchema = z.object({
  notebook: z.string().default(""),
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  activeCriterionId: z.string().optional(),
  currentArtifact: CurrentArtifactRefSchema.optional(),
  /**
   * AUTHORITATIVE USER CORRECTIONS / STEERS for this run.
   * Exact user-authored corrections, not model summary; re-rendered every request
   * and carried across compaction so a steer cannot disappear from context.
   */
  steers: z.array(z.string().min(1).max(4_000)).max(16).default([]),
  /**
   * DURABLE EXACT-EDIT SCRATCHPAD.
   *
   * Compaction keeps summaries and line ranges but drops source bytes; a local model then
   * reconstructs `oldText` from memory and exact edits fail. This bounded excerpt is the
   * exact target range last read from disk, carried across compaction so a line-range edit
   * can be made without re-reading the whole file. Cleared on mutation (the bytes changed).
   */
  editScratchpad: z.object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    text: z.string().max(6000),
    createdAt: z.string(),
  }).strict().optional(),
  inspected: z.array(z.object({
    path: z.string().min(1),
    ranges: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])).max(64).default([]),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
    evidenceRef: InspectionEvidenceRefSchema.optional(),
  }).strict()).max(128).default([]),
  findings: z.array(z.object({
    statement: z.string().min(1).max(3000),
    evidenceRefs: z.array(z.string()).max(16).default([]),
  }).strict()).max(64).default([]),
  hypothesis: z.string().max(3000).default(""),
  unresolvedRelationship: z.string().max(3000).default(""),
  expectedEvidence: z.string().max(3000).default(""),
  nextCheckpoint: z.string().max(3000).default(""),
  nextAction: z.string().max(3000).default(""),
  lastDecision: ProgressDecisionSchema.optional(),
  /** What this run knows it does not yet know; see SufficiencyEntrySchema. */
  openQuestions: z.array(SufficiencyEntrySchema).max(32).default([]),
  /**
   * 6a target (ii) — COLD PACK REFS: the cold-tier packs compaction evicted, as reachable handles.
   *
   * The cold index already resolves any eviction by id, and `report()` already answers "every
   * eviction reversible" — but only the pass that built it could ask, because nothing carried the
   * handles past that call. A later turn holding this list can name what left the prompt and reopen
   * it, which is what makes M11's claim checkable DURING a run rather than only in a receipt.
   *
   * Only packs the index can actually resolve are recorded, and `keys` are the trigger keys that
   * reach the pack's postings — so a reader has both the handle and the way back to it.
   */
  coldPackRefs: z.array(z.object({
    /** Cold pack id, resolvable through the pass's cold index. */
    id: z.string().min(1).max(200),
    /** Trigger keys whose postings reach this pack. */
    keys: z.array(z.string()).max(12).default([]),
    /** Original bytes the pack holds. */
    bytes: z.number().int().nonnegative().default(0),
    /** Which compaction pass evicted it (the receipt is `compaction-<pass>`). */
    pass: z.number().int().positive(),
  }).strict()).max(32).default([]),
  novelty: z.array(EvidenceNoveltyReceiptSchema).max(64).default([]),
  completedEventSequence: z.number().int().nonnegative().default(0),
  compactedEventSequence: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
}).strict();
export type RunWorkingSet = z.infer<typeof RunWorkingSetSchema>;

export const RUN_EVENT_KINDS = [
  "contract.created",
  "capability.lease",
  "sufficiency.opened",
  "sufficiency.closed",
  /**
   * D6: the question was narrowed DOWN to the units a delegated batch did not cover, rather than
   * closed. Distinct from `sufficiency.closed` because the need is still open and the entry the
   * model reads is a different (smaller) one — recording a narrowing as a close would claim a
   * resolved need that is not resolved.
   */
  "sufficiency.narrowed",
  "sufficiency.escalated",
  /** The positive verdict (§5a): the answer to "what would be lost if this were a template?". */
  "craft.distinctiveness",
  /**
   * 5a's second half: the visible-artifact reviewer's verdict on this delivery, as recorded rather
   * than as enforced. `reviewed: false` means the reviewer never produced one — a fact about the
   * reviewer, never a negative craft verdict (see `CraftVerdict`).
   */
  "craft.verdict",
  /**
   * Vision frames released from a request because the history held more than `MAX_REQUEST_IMAGES`.
   *
   * MEASURED (`run_example_7c0b7c`, a redesign task): requests grew 26,942 → 183,249 estimated
   * input tokens as the image count went 0 → 9, because attachments were copied into the history and
   * nothing evicted them. This row makes the release a fact the ledger can show — the files stay on
   * disk, so "released from the request" must never read as "deleted".
   */
  "context.images-released",
  "context.images-observed",
  "context.prefix-reuse",
  "context.stall-recovery",
  "context.bookkeeping-paused",
  "context.failure-recovery",
  // A reasoning-only or output-limited turn can require controlled continuation before
  // checkpointing.
  "context.reasoning-continuation",
  /**
   * D2's terminus half: WHICH pixels the craft reviewer was actually given, and which places a
   * screenshot should have come from and did not. Recorded because the measured failure was a
   * verdict that reported blindness while the shots sat on disk — the receipt has to be able to
   * show what the judge was handed, not only what it concluded.
   */
  "craft.render-evidence",
  /**
   * THE CANDIDATE LEDGER at the run terminus (`research/candidate-ledger.ts`): how many candidates the
   * run was SHOWN, how many it actually OPENED, and which ones it never opened. Its own kind because
   * the measured gap was exactly this difference being absent — `externalResearchDone` is a boolean and
   * a per-tool count, so a run that took eight candidates from one search, opened two and finished
   * recorded the same thing as a run that opened eight. Recorded, never enforced: no branch reads it.
   */
  "research.candidates",
  "capability.activated",
  "capability.rejected",
  "capability.rollback",
  "capability.released",
  "framework.snapshot",
  "gate.proposed",
  "gate.approved",
  "gate.activated",
  "gate.evaluated",
  "gate.released",
  "model.requested",
  "model.completed",
  "assistant.chunk",
  "tool.prepared",
  "tool.running",
  "tool.succeeded",
  /** A tool call that ran and was REFUSED by a gate, with its reason. Distinct from both
   *  `tool.succeeded` (which used to swallow finish-gate denials) and `tool.failed` (which
   *  feeds model-reliability dosing, so a denial must not be counted as a model failure). */
  "tool.denied",
  "tool.failed",
  "tool.cancelled",
  "evidence.recorded",
  "evidence.novelty",
  "progress.reviewed",
  /** A host-issued action on the run's own behalf (e.g. executing a recorded
   *  delegate decision through the same dispatch path a model call uses). */
  "action.injected",
  /** Spec §1's second capsule injection stage: what the gate serves for what the
   *  RUN has inspected, recorded whether or not it carried anything. */
  "capsules.reread",
  "working_set.updated",
  "criterion.updated",
  "context.compacted",
  "goal.checkpointed",
  "ingest.job.created",
  "ingest.job.progress",
  "improvement.proposed",
  "improvement.started",
  "improvement.result",
  "ingest.source.updated",
  "ingest.source.discovery-surface",
  "ingest.group.updated",
  "ingest.job.checkpointed",
  "ingest.job.completed",
  "capsule.patch.applied",
  "integration.acquired",
  "integration.released",
  "run.error",
  "run.completed",
] as const;

export const RunEventKindSchema = z.enum(RUN_EVENT_KINDS);
export type RunEventKind = z.infer<typeof RunEventKindSchema>;

export const RunEventSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  runId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  at: z.string(),
  kind: RunEventKindSchema,
  data: z.record(z.string(), z.unknown()),
  prevHash: z.string().optional(),
});
export type RunEvent = z.infer<typeof RunEventSchema>;

export const CapabilityAuthoritySchema = z.enum([
  "read",
  "workspace-write",
  "process",
  "network",
  "persistent-memory",
]);

export const CapabilityIntegrationRequirementSchema = z.object({
  id: z.string().min(1),
  mode: z.enum(["required", "optional"]).default("optional"),
  exports: z.array(z.string().min(1)).default([]),
}).strict();
export type CapabilityIntegrationRequirement = z.infer<typeof CapabilityIntegrationRequirementSchema>;

export const CapabilityManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z][a-z0-9._-]*$/),
  version: z.string().min(1),
  description: z.string().min(1),
  triggers: z.array(z.string()).default([]),
  tools: z.array(z.string()).default([]),
  contextProviders: z.array(z.string()).default([]),
  promptFragments: z.array(z.string()).default([]),
  evidenceAdapters: z.array(z.string()).default([]),
  integrations: z.array(z.union([
    z.string().min(1).transform((id) => ({ id, mode: "optional" as const, exports: [] as string[] })),
    CapabilityIntegrationRequirementSchema,
  ])).default([]),
  authority: z.array(CapabilityAuthoritySchema).default(["read"]),
  scope: z.enum(["run", "goal", "application"]),
});
export type CapabilityManifest = z.infer<typeof CapabilityManifestSchema>;

export const PromptSectionSchema = z.object({
  id: z.string().min(1),
  owner: z.string().min(1),
  authority: z.enum(["core", "user", "task", "capability", "evidence", "benchmark"]),
  activationReason: z.string().min(1),
  text: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  tokens: z.number().int().nonnegative(),
}).strict();
export type PromptSection = z.infer<typeof PromptSectionSchema>;

export const ModelRequestReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string(),
  requestedReasoning: ReasoningLevelSchema,
  resolvedReasoning: z.string().min(1),
  sections: z.array(PromptSectionSchema),
  toolSchemaHashes: z.record(z.string(), z.string()),
  contextTokens: z.number().int().nonnegative(),
  omittedOptionalContext: z.array(z.string()).default([]),
  opaqueFieldNames: z.array(z.string()).default([]),
}).strict();
export type ModelRequestReceipt = z.infer<typeof ModelRequestReceiptSchema>;

export const EmbeddingModelRefSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("managed"), integrationId: z.string().min(1), modelPath: z.string().optional() }).strict(),
  z.object({ source: z.literal("local"), path: z.string().min(1), label: z.string().min(1), pooling: z.enum(["mean", "last", "cls"]).default("mean") }).strict(),
  z.object({
    source: z.literal("provider"),
    provider: z.enum(["openai", "gemini"]),
    model: z.string().min(1),
    dimensions: z.number().int().min(128).max(3072),
  }).strict(),
]);
export type EmbeddingModelRef = z.infer<typeof EmbeddingModelRefSchema>;

export const EmbeddingConfigSchema = z.object({
  mode: z.enum(["off", "auto", "selected"]).default("auto"),
  selected: EmbeddingModelRefSchema.optional(),
}).strict();
export type EmbeddingConfig = z.infer<typeof EmbeddingConfigSchema>;

export const EmbeddingFingerprintSchema = z.object({
  providerId: z.string().min(1),
  integrationVersion: z.string().min(1),
  modelSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  pooling: z.enum(["mean", "last", "cls"]),
  templateVersion: z.string().min(1),
  dimension: z.number().int().positive(),
}).strict();
export type EmbeddingFingerprint = z.infer<typeof EmbeddingFingerprintSchema>;

export const CapsuleRefSchema = z.object({
  scope: z.enum(["project", "global"]),
  id: z.string().min(1),
  /** Omitted means the whole capsule; present targets one holographic band. */
  band: z.enum(["B0", "B1", "B2", "B3", "E"]).optional(),
}).strict();
export type CapsuleRef = z.infer<typeof CapsuleRefSchema>;

export const ThroughBandSchema = z.enum(["B0", "B1", "B2", "B3", "E"]);
export type ThroughBand = z.infer<typeof ThroughBandSchema>;

export const SourceRelationSchema = z.object({
  id: z.string().min(1),
  from: CapsuleRefSchema,
  to: CapsuleRefSchema,
  relation: z.enum(["same", "complementary", "conflicting", "specializes", "implements", "constrains"]),
  statement: z.string().min(1),
  evidenceRefs: z.array(z.string()).default([]),
  origin: z.enum(["user", "semantic-judge", "source-map"]),
  status: z.enum(["proposed", "accepted", "rejected", "stale"]),
  hashVersion: z.literal(2).optional(),
  staleReason: z.string().optional(),
  createdAt: z.string(),
  fromHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  toHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  reconstructionReceipt: z.object({
    assessedAt: z.string(),
    rationale: z.string(),
  }).strict().optional(),
}).strict();
export type SourceRelation = z.infer<typeof SourceRelationSchema>;

export const GateHookSchema = z.enum([
  "capability.beforeActivate",
  "tool.beforeExecute",
  "evidence.afterRecord",
  "criterion.beforeAssess",
  "completion.beforeAccept",
]);
export type GateHook = z.infer<typeof GateHookSchema>;

type GatePredicate =
  | { op: "all" | "any"; items: GatePredicate[] }
  | { op: "not"; item: GatePredicate }
  | { op: "eq"; path: string; value: string | number | boolean | null }
  | { op: "in"; path: string; values: Array<string | number | boolean | null> }
  | { op: "exists" | "path-within"; path: string; value?: string }
  | { op: "number"; path: string; compare: "lt" | "lte" | "gt" | "gte"; value: number };

export const GatePredicateSchema: z.ZodType<GatePredicate> = z.lazy(() => z.union([
  z.object({ op: z.enum(["all", "any"]), items: z.array(GatePredicateSchema).min(1).max(16) }).strict(),
  z.object({ op: z.literal("not"), item: GatePredicateSchema }).strict(),
  z.object({ op: z.literal("eq"), path: z.string().min(1).max(160), value: z.union([z.string().max(500), z.number(), z.boolean(), z.null()]) }).strict(),
  z.object({ op: z.literal("in"), path: z.string().min(1).max(160), values: z.array(z.union([z.string().max(500), z.number(), z.boolean(), z.null()])).max(32) }).strict(),
  z.object({ op: z.enum(["exists", "path-within"]), path: z.string().min(1).max(160), value: z.string().max(1000).optional() }).strict(),
  z.object({ op: z.literal("number"), path: z.string().min(1).max(160), compare: z.enum(["lt", "lte", "gt", "gte"]), value: z.number() }).strict(),
]));

export const GateModuleManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^user\.gate\.[a-z0-9._-]+$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  kernelApi: z.literal("1"),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
  scope: z.enum(["run", "goal", "project", "global"]),
  hook: GateHookSchema,
  predicate: GatePredicateSchema,
  effect: z.object({
    kind: z.enum(["deny", "requireApproval", "requireEvidence", "checkpoint", "redact", "limit"]),
    message: z.string().min(1).max(1000),
    evidenceKinds: z.array(EvidenceKindSchema).max(16).optional(),
    limit: z.number().nonnegative().optional(),
  }).strict(),
  limits: z.object({ maxDepth: z.number().int().min(1).max(8).default(6), maxRules: z.number().int().min(1).max(64).default(32) }).strict(),
  provenance: z.object({ sourceRunId: z.string().min(1), userRequest: z.string().min(1).max(2000), createdAt: z.string() }).strict(),
  approvedHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
}).strict();
export type GateModuleManifest = z.infer<typeof GateModuleManifestSchema>;

export const FrameworkSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string(),
  build: z.object({ version: z.string(), revision: z.string(), sourceHash: z.string(), provenance: z.enum(["available", "unavailable"]), limitation: z.string().optional() }).strict(),
  implementation: z.array(z.object({ path: z.string(), owner: z.string(), sha256: z.string(), compiledPath: z.string() }).strict()),
  schemaOwners: z.record(z.string(), z.object({ module: z.string(), line: z.number(), sha256: z.string() }).strict()),
  rpcOwners: z.record(z.string(), z.object({ module: z.string(), line: z.number(), sha256: z.string() }).strict()),
  runtime: z.object({ provider: z.string(), fingerprint: z.string(), facts: z.record(z.string(), z.object({ value: z.union([z.number(), z.boolean(), z.string()]).optional(), knowledge: z.enum(["declared", "verified", "unknown"]), source: z.enum(["runtime", "model-descriptor", "user", "fallback"]), observedAt: z.string().optional() }).strict()) }).strict().optional(),
  contributionProviders: z.array(z.object({ id: z.string(), kind: z.string(), owner: z.string(), apiVersion: z.string() }).strict()),
  liveContributions: z.record(z.string(), z.array(z.string())),
  incidentRefs: z.array(z.object({ id: z.string(), operation: z.string(), status: z.string(), runtimeFingerprint: z.string(), evidenceRefs: z.array(z.string()) }).strict()),
  invariants: z.array(z.object({ id: z.string(), owner: z.literal("core") }).strict()),
  capabilities: z.array(z.object({ id: z.string(), version: z.string(), active: z.boolean(), scope: z.string() }).strict()),
  tools: z.array(z.object({ id: z.string(), owner: z.string(), exposed: z.boolean(), schemaHash: z.string(), semanticsHash: z.string(), implementation: z.array(z.object({ module: z.string(), line: z.number(), sha256: z.string() }).strict()) }).strict()),
  promptSections: z.array(z.object({ id: z.string(), owner: z.string(), authority: z.string(), sha256: z.string(), tokens: z.number() }).strict()),
  integrations: z.array(z.object({ id: z.string(), version: z.string(), installed: z.boolean(), healthy: z.boolean(), running: z.boolean(), leases: z.number() }).strict()),
  activeGates: z.array(z.object({ id: z.string(), version: z.string(), scope: z.string(), hook: z.string() }).strict()),
}).strict();
export type FrameworkSnapshot = z.infer<typeof FrameworkSnapshotSchema>;

export const ManagedIntegrationManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z][a-z0-9._-]*$/),
  displayName: z.string().min(1),
  version: z.string().min(1),
  optional: z.boolean(),
  recommended: z.boolean().default(false),
  license: z.string().min(1),
  licenseUrl: z.string().url().optional(),
  sizeBytes: z.number().int().positive().optional(),
  dependencies: z.array(z.string().regex(/^[a-z][a-z0-9._-]*$/)).default([]),
  artifacts: z.array(z.object({
    platform: z.string().min(1),
    arch: z.string().min(1),
    url: z.string().url(),
    sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
    executable: z.string().optional(),
    format: z.enum(["file", "zip", "tar.gz", "inno", "nsis"]).default("file"),
    destination: z.string().optional(),
  })).default([]),
  /** Files that must exist after install and on every health/status check. */
  expectedFiles: z.array(z.string().min(1)).default([]),
  service: z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    healthUrl: z.string().min(1).optional(),
    idleTimeoutMs: z.number().int().positive().default(300_000),
    shutdownTimeoutMs: z.number().int().positive().default(5_000),
  }).optional(),
  capabilityExports: z.array(z.string()).default([]),
  resourceLimits: z.object({
    memoryMb: z.number().int().positive().optional(),
    cpuPercent: z.number().int().min(1).max(100).optional(),
  }).default({}),
});
export type ManagedIntegrationManifest = z.infer<typeof ManagedIntegrationManifestSchema>;

export const ManagedIntegrationIdSchema = z.string().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/);
export const IntegrationRpcRequestSchema = z.object({
  id: ManagedIntegrationIdSchema,
  version: z.string().min(1).max(120).regex(/^[a-zA-Z0-9._-]+$/).optional(),
}).strict();

export function normalizeReasoningConfig(
  value: unknown,
  legacy?: { thinking?: boolean; reasoningEffort?: string },
): ReasoningConfig {
  const parsed = ReasoningConfigSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (legacy?.thinking === false) return { level: "off", guidance: "" };
  const old = String(legacy?.reasoningEffort || "").toLowerCase();
  const level: ReasoningLevel =
    old === "minimal" || old === "low" ? "low" :
      old === "high" ? "xhigh" : "mid";
  return { level, guidance: "" };
}

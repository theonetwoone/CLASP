// Conservative closed-learning loop.
//
// The model owns the semantic judgment about what was actually learned. Code
// only enforces evidence/status boundaries: a completed, non-trivial run may
// create a PENDING proposal, but it may never rewrite approved/global memory.
// A separate macro pass can propose one spine after several approved capsules
// have actually been served. Human approval remains the permanence gate.

import { asBool, parseJsonObject } from "./brain-judgment";
import type { StopReason } from "./loop";
import type { TaskEvidenceEntry } from "./task-controller";
import {
  Capsule,
  CapsuleKind,
  CapsuleRole,
  capsuleStatus,
  newCapsuleId,
  normalizeCapsule,
} from "../memory/capsule";
import {
  assessCapsuleQuality,
  initialConfidenceFromQuality,
} from "../memory/quality";
import type { MemoryBackend } from "../memory/store";
import type { Provider } from "../providers/types";
import { liveReconstructionProbe } from "../memory/live-probe";

export type SelfImproveMode = "auto" | "on" | "off";

export interface LearningProposalResult {
  reviewed: boolean;
  decision: "none" | "new" | "amend" | "spine";
  /** Approved capsule ids whose contribution is specifically supported by this run's evidence. */
  helpfulIds?: string[];
  /** Served ids that were irrelevant, misleading, or contradicted by the observed result. */
  unhelpfulIds?: string[];
  attributionRationale?: string;
  proposalId?: string;
  targetId?: string;
  skippedReason?: string;
  qualityIssues?: string[];
}

export interface SelfImprovementResult {
  micro: LearningProposalResult;
  macro: LearningProposalResult;
}

interface WritableMemoryBackend extends MemoryBackend {
  putById?: (capsule: Capsule, scope?: "project" | "global") => string;
}

const MICRO_REVIEW_SYSTEM = [
  "You are CLASP's post-run learning reviewer.",
  "Return ONLY JSON with:",
  "decision: none|new|amend",
  "resolved: bool",
  "targetId: string (only for amend; must be one of SERVED CAPSULES)",
  "kind: skill|concept|memory",
  "role: micro|depth",
  "title: string",
  "trigger: string",
  "essence: string",
  "steps: string[]",
  "sourceSupported: string[]",
  "unresolved: string[]",
  "calibration: string",
  "scar: string",
  "helpfulIds: string[] — only ids from SERVED CAPSULES that materially helped the evidenced outcome",
  "unhelpfulIds: string[] — only served ids shown irrelevant, misleading, or contradicted",
  "attributionRationale: string",
  "rationale: string",
  "",
  "Propose learning only when the run evidence proves a reusable capability delta.",
  "A clean finish is not proof. Do not reward confidence, prose, or mere tool use.",
  "Do not mark a capsule helpful merely because it was served. Attribute help only when its actual content connects to an action or decision supported by the tool evidence and accepted outcome. When causation is unclear, return no attribution.",
  "Use amend only when evidence shows a served capsule was materially incomplete or wrong.",
  "Use new only for a distinct reusable method that is not already in served memory.",
  "Set resolved=false and decision=none for transient, unresolved, or speculative failures.",
  "For a skill, preserve the minimum generative structure a fresh receiver needs; never pad to a step or length quota.",
  "calibration holds source-supported boundaries, variants, failure modes, and uncertainty. scar is only an actually lived failure and evidenced recovery from this run.",
  "Do not invent external facts, test results, paths, thresholds, or user preferences.",
  "Prefer none over generic advice or a transcript summary.",
].join("\n");

const MACRO_REVIEW_SYSTEM = [
  "You are CLASP's macro capsule curator.",
  "Return ONLY JSON with:",
  "decision: none|spine",
  "memberIds: string[]",
  "title: string",
  "trigger: string",
  "essence: string",
  "steps: string[]",
  "rationale: string",
  "",
  "A spine is a useful decision map across a naturally coherent set of approved capsules, not a generic umbrella or a count target.",
  "Select only ids from CANDIDATES. Each step should name a family/stage and when a child matters.",
  "Return none when the candidates do not form one coherent transferable map.",
  "Do not merge unrelated topics merely because they were popular or used together once.",
  "The spine will be pending for human approval; never claim that it is already active.",
].join("\n");

function compact(value: unknown, max: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function stringList(value: unknown, maxItems: number, maxChars = 500): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => compact(item, maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
}

function none(reason: string, reviewed = false): LearningProposalResult {
  return {
    reviewed,
    decision: "none",
    skippedReason: reason,
  };
}

function writePending(
  store: WritableMemoryBackend,
  capsule: Capsule,
): string | null {
  // upsert() may merge a near-duplicate directly into an approved capsule.
  // Pending learning therefore requires the explicit by-id write path.
  if (typeof store.putById !== "function") return null;
  return store.putById(capsule, "project");
}

function evidencePacket(entries: TaskEvidenceEntry[]): string {
  if (!entries.length) return "(no tool evidence recorded)";
  return entries
    .slice(-40)
    .map(
      (entry, index) =>
        `${index + 1}. ${entry.ok ? "OK" : "FAIL"} ${entry.tool}: ${compact(entry.detail, 650)}`,
    )
    .join("\n")
    .slice(0, 64_000);
}

function servedPacket(store: MemoryBackend, ids: string[]): string {
  const rows = ids
    .map((id) => store.get(id))
    .filter((capsule): capsule is Capsule => !!capsule)
    .slice(0, 12)
    .map((capsule) => ({
      id: capsule.id,
      title: capsule.title,
      cue: capsule.trigger,
      grasp: capsule.essence,
      role: capsule.role,
      status: capsuleStatus(capsule),
    }));
  return rows.length ? JSON.stringify(rows, null, 2) : "[]";
}

export async function reviewRunLearning(opts: {
  mode: SelfImproveMode;
  provider: Provider;
  store: MemoryBackend;
  runId: string;
  task: string;
  stopReason: StopReason;
  summary: string;
  assessment?: string;
  verified?: string;
  evidence: TaskEvidenceEntry[];
  servedIds: string[];
  iterations: number;
  workspaceMutated: boolean;
  knowledgeMutated: boolean;
  hadToolFailure: boolean;
  planMode: boolean;
  signal?: AbortSignal;
}): Promise<LearningProposalResult> {
  if (opts.mode === "off") return none("self-improvement is off");
  if (opts.stopReason !== "finished") {
    return none("unresolved/incomplete runs cannot write learning proposals");
  }
  if (opts.planMode) return none("plan-only runs do not establish lived outcomes");
  if (opts.knowledgeMutated) {
    return none("the run already wrote a knowledge proposal; avoid a duplicate review");
  }
  // A count cannot establish whether a short run contained a durable insight.
  // The evidence-aware reviewer decides; clean/unsupported runs still resolve
  // to `none` under MICRO_REVIEW_SYSTEM.
  const writable = opts.store as WritableMemoryBackend;
  if (typeof writable.putById !== "function") {
    return none("memory backend lacks safe pending-by-id writes");
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const response = await opts.provider.chat(
      [
        { role: "system", content: MICRO_REVIEW_SYSTEM },
        {
          role: "user",
          content: [
            `RUN ID: ${opts.runId}`,
            `USER TASK:\n${String(opts.task || "").slice(0, 10_000)}`,
            `OUTCOME: ${opts.stopReason}; workspaceMutated=${opts.workspaceMutated}; hadToolFailure=${opts.hadToolFailure}`,
            `FINISH SUMMARY:\n${String(opts.summary || "").slice(0, 5_000)}`,
            `VERIFIED CLAIM:\n${String(opts.verified || "(none)").slice(0, 2_500)}`,
            `ASSESSMENT:\n${String(opts.assessment || "(none)").slice(0, 3_500)}`,
            `TOOL EVIDENCE:\n${evidencePacket(opts.evidence)}`,
            `SERVED CAPSULES:\n${servedPacket(opts.store, opts.servedIds)}`,
          ].join("\n\n"),
        },
      ],
      [],
      {
        signal: opts.signal,
        maxTokens: 1_200,
        reasoning: { level: "mid", guidance: "" },
      },
    );
    parsed = parseJsonObject(response.text);
  } catch {
    return none("learning reviewer unavailable", true);
  }
  if (!parsed) return none("learning reviewer returned no JSON", true);
  const servedIdSet = new Set(opts.servedIds);
  const helpfulIds = [...new Set(stringList(parsed.helpfulIds, opts.servedIds.length, 180))]
    .filter((id) => servedIdSet.has(id));
  const helpfulIdSet = new Set(helpfulIds);
  const unhelpfulIds = [...new Set(stringList(parsed.unhelpfulIds, opts.servedIds.length, 180))]
    .filter((id) => servedIdSet.has(id) && !helpfulIdSet.has(id));
  const attributionRationale = compact(parsed.attributionRationale, 1_200);
  const attribution = {
    ...(helpfulIds.length ? { helpfulIds } : {}),
    ...(unhelpfulIds.length ? { unhelpfulIds } : {}),
    ...(attributionRationale ? { attributionRationale } : {}),
  };
  const decisionRaw = compact(parsed.decision, 16).toLowerCase();
  const decision = decisionRaw === "new" || decisionRaw === "amend"
    ? decisionRaw
    : "none";
  if (decision === "none") return { ...none("review found no durable delta", true), ...attribution };
  if (!asBool(parsed.resolved)) {
    return { ...none("reviewed outcome was not resolved; proposal suppressed", true), ...attribution };
  }

  const targetId = compact(parsed.targetId, 160);
  const target = targetId ? opts.store.get(targetId) : undefined;
  if (
    decision === "amend" &&
    (!target || !opts.servedIds.includes(targetId) || capsuleStatus(target) !== "approved")
  ) {
    return { ...none("amend target was not an approved served capsule", true), ...attribution };
  }
  const kindRaw = compact(parsed.kind, 20).toLowerCase();
  const kind: CapsuleKind =
    kindRaw === "skill" || kindRaw === "concept" || kindRaw === "memory"
      ? kindRaw
      : "memory";
  const roleRaw = compact(parsed.role, 20).toLowerCase();
  const role: CapsuleRole = roleRaw === "depth" ? "depth" : "micro";
  const steps = stringList(parsed.steps, 32, 4_000);
  const sourceSupported = stringList(parsed.sourceSupported, 32, 2_000);
  const unresolved = stringList(parsed.unresolved, 24, 2_000);
  const calibration = compact(parsed.calibration, 8_000);
  const livedScar = opts.hadToolFailure ? compact(parsed.scar, 6_000) : "";
  const now = Date.now();
  const capsule = normalizeCapsule({
    id: newCapsuleId(),
    kind,
    title: compact(parsed.title, 240),
    trigger: compact(parsed.trigger, 2_000),
    essence: compact(parsed.essence, 6_000),
    procedure: "",
    context: "",
    experience: livedScar,
    evidence: `title: CLASP run ${opts.runId}`,
    baseDependencies: [],
    relatedIds: target ? [target.id] : [],
    confidence: 0.6,
    uses: 0,
    wins: 0,
    createdAt: now,
    updatedAt: now,
    status: "pending",
    capsuleHint:
      decision === "amend"
        ? `self-improve:amend:${targetId}`
        : "self-improve:micro",
    role,
    sourceSchema: kind === "skill" ? "skill" : "concept",
    exactAtoms: [],
    b2: steps.length
      ? {
          shape: "procedure",
          body: "",
          steps,
          calibration: {
            source_supported: sourceSupported.length
              ? sourceSupported
              : ["Observed in the bounded tool-evidence ledger for this run"],
            unresolved,
          },
        }
      : undefined,
    b3:
      calibration || livedScar || sourceSupported.length || unresolved.length
        ? {
            body: [calibration, livedScar].filter(Boolean).join("\n"),
            sourceSupported,
            unresolved,
            epistemicTags: [
              ...sourceSupported.map((claim) => ({ claim, status: "observed" as const })),
              ...unresolved.map((claim) => ({ claim, status: "uncertain" as const })),
              ...(livedScar ? [{ claim: livedScar, status: "lived" as const }] : []),
            ],
          }
        : undefined,
  });
  const quality = assessCapsuleQuality(capsule, {
    allowScar: !!livedScar,
    deferKeywordTaste: true,
  });
  if (!quality.ok) {
    return {
      reviewed: true,
      decision: "none",
      ...attribution,
      skippedReason: "learning proposal failed reconstructability quality",
      qualityIssues: quality.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) => `${issue.code}: ${issue.message}`),
    };
  }
  capsule.confidence = initialConfidenceFromQuality(quality);
  const probe = await liveReconstructionProbe(opts.provider, capsule);
  if (!probe.ok) {
    return {
      reviewed: true,
      decision: "none",
      ...attribution,
      skippedReason: "fresh receiver could not reconstruct the learning proposal",
      qualityIssues: [probe.detail],
    };
  }
  /**
   * The receipt from the PROBE, never a hand-built stub (final-push §4b).
   *
   * This used to write `{schemaVersion: 1, assessedAt, rounds: 1, detail}` by hand while
   * `liveReconstructionProbe` was returning a factory-built receipt (with `assessmentVersion:
   * 2` and the `sourceBasis` the probe actually used) that was then thrown away. The quality
   * gate read `!!receipt` as proof, so the discard turned a real assessment into an unreadable
   * stub that still cleared every recoverability error.
   */
  if (!probe.receipt) {
    return {
      reviewed: true,
      decision: "none",
      ...attribution,
      skippedReason: "reconstruction probe returned no durable receipt",
      qualityIssues: [probe.detail],
    };
  }
  capsule.reconstructionReceipt = probe.receipt;
  const proposalId = writePending(writable, capsule);
  if (!proposalId) return { ...none("safe pending write was unavailable", true), ...attribution };
  return {
    reviewed: true,
    decision,
    ...attribution,
    proposalId,
    ...(target ? { targetId: target.id } : {}),
  };
}

function macroCandidates(
  store: MemoryBackend,
  mode: SelfImproveMode,
): Capsule[] {
  return store
    .all()
    .filter(
      (capsule) =>
        capsuleStatus(capsule) === "approved" &&
        capsule.role !== "spine" &&
        (mode === "on" || capsule.uses > 0),
    )
    .sort(
      (a, b) =>
        (b.wins * 5 + b.uses * 2 + b.confidence) -
          (a.wins * 5 + a.uses * 2 + a.confidence) ||
        b.updatedAt - a.updatedAt,
    )
    .slice(0, 24);
}

export async function reviewMacroLearning(opts: {
  mode: SelfImproveMode;
  provider: Provider;
  store: MemoryBackend;
  signal?: AbortSignal;
}): Promise<LearningProposalResult> {
  if (opts.mode === "off") return none("self-improvement is off");
  if (opts.mode === "auto" && opts.provider.name === "mock") {
    return none("mock provider is skipped in auto mode");
  }
  const writable = opts.store as WritableMemoryBackend;
  if (typeof writable.putById !== "function") {
    return none("memory backend lacks safe pending-by-id writes");
  }
  const openCurator = opts.store.all().find(
    (capsule) =>
      capsuleStatus(capsule) === "pending" &&
      capsule.role === "spine" &&
      String(capsule.capsuleHint || "").startsWith("self-improve:macro"),
  );
  if (openCurator) {
    return none(`macro proposal ${openCurator.id} already awaits review`);
  }
  const candidates = macroCandidates(opts.store, opts.mode);
  if (!candidates.length) {
    return none("no approved capsules are eligible for semantic synthesis");
  }
  const packet = candidates.map((capsule) => ({
    id: capsule.id,
    kind: capsule.kind,
    role: capsule.role,
    title: capsule.title,
    cue: capsule.trigger,
    grasp: capsule.essence,
    uses: capsule.uses,
    wins: capsule.wins,
  }));
  let parsed: Record<string, unknown> | null = null;
  try {
    const response = await opts.provider.chat(
      [
        { role: "system", content: MACRO_REVIEW_SYSTEM },
        {
          role: "user",
          content: `CANDIDATES:\n${JSON.stringify(packet, null, 2).slice(0, 28_000)}`,
        },
      ],
      [],
      {
        signal: opts.signal,
        maxTokens: 1_100,
        reasoning: { level: "mid", guidance: "" },
      },
    );
    parsed = parseJsonObject(response.text);
  } catch {
    return none("macro curator unavailable", true);
  }
  if (!parsed || compact(parsed.decision, 16).toLowerCase() !== "spine") {
    return none("curator found no coherent macro family", true);
  }
  const allowed = new Map(candidates.map((capsule) => [capsule.id, capsule]));
  const memberIds = [
    ...new Set(stringList(parsed.memberIds, 8, 180).filter((id) => allowed.has(id))),
  ];
  if (!memberIds.length) {
    return none("macro proposal did not select a valid semantic member set", true);
  }
  const steps = stringList(parsed.steps, 32, 4_000);
  if (!steps.length) {
    return none("macro proposal lacked a reconstructive family map", true);
  }
  const now = Date.now();
  const capsule = normalizeCapsule({
    id: newCapsuleId(),
    kind: "concept",
    title: compact(parsed.title, 240),
    trigger: compact(parsed.trigger, 2_000),
    essence: compact(parsed.essence, 6_000),
    procedure: "",
    context: "",
    experience: "",
    evidence: "title: CLASP lived capsule synthesis",
    baseDependencies: [],
    relatedIds: memberIds,
    confidence: 0.6,
    uses: 0,
    wins: 0,
    createdAt: now,
    updatedAt: now,
    status: "pending",
    capsuleHint: "self-improve:macro",
    role: "spine",
    sourceSchema: "concept",
    exactAtoms: [],
    b2: {
      shape: "procedure",
      body: "",
      steps,
    },
    graph: { microChildren: memberIds },
  });
  const quality = assessCapsuleQuality(capsule, {
    deferKeywordTaste: true,
  });
  if (!quality.ok) {
    return {
      reviewed: true,
      decision: "none",
      skippedReason: "macro proposal failed reconstructability quality",
      qualityIssues: quality.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) => `${issue.code}: ${issue.message}`),
    };
  }
  capsule.confidence = initialConfidenceFromQuality(quality);
  const probe = await liveReconstructionProbe(opts.provider, capsule);
  if (!probe.ok) {
    return {
      reviewed: true,
      decision: "none",
      skippedReason: "fresh receiver could not reconstruct the macro proposal",
      qualityIssues: [probe.detail],
    };
  }
  // The probe's own factory-built receipt, not a hand-written stub (§4b) — see the micro path.
  if (!probe.receipt) return none("reconstruction probe returned no durable receipt", true);
  capsule.reconstructionReceipt = probe.receipt;
  const proposalId = writePending(writable, capsule);
  if (!proposalId) return none("safe pending write was unavailable", true);
  return { reviewed: true, decision: "spine", proposalId };
}

export async function runSelfImprovementReview(opts: Parameters<typeof reviewRunLearning>[0]): Promise<SelfImprovementResult> {
  const micro = await reviewRunLearning(opts);
  const macro = await reviewMacroLearning({
    mode: opts.mode,
    provider: opts.provider,
    store: opts.store,
    signal: opts.signal,
  });
  return { micro, macro };
}

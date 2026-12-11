import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { EvidenceStore } from "./evidence-store";
import { IncidentIndex, redactIncidentText, frameworkIncidentIndex } from "./incidents";
import { readBuildProvenance } from "./build-provenance";
import { RunLedger } from "./run-ledger";

const text = z.string().trim().min(1);
export const ImprovementActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("integration-restart"), id: text }).strict(),
  z.object({ kind: z.literal("mcp-reconnect"), id: text }).strict(),
  z.object({ kind: z.literal("memory-reindex"), scope: z.enum(["project", "global"]), capsuleIds: z.array(text).min(1) }).strict(),
  // The owning capsule_repair schema is additionally checked during preparation
  // and dispatch; this object is never a generic RPC or arbitrary tool call.
  z.object({ kind: z.literal("memory-patch"), patch: z.record(z.string(), z.unknown()) }).strict(),
  z.object({
    kind: z.literal("source-development"),
    brief: text,
    patches: z.array(z.object({
      path: text,
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      content: z.string().optional(),
    }).strict().refine((patch) => typeof patch.content === "string" || typeof patch.oldText === "string", {
      message: "each source patch needs unique oldText or full content",
    })).min(1).max(24).optional(),
  }).strict(),
]);
export type ImprovementAction = z.infer<typeof ImprovementActionSchema>;
export const ImprovementDraftSchema = z.object({
  incidentId: text.optional(), title: text, observedFacts: z.array(text).min(1), hypotheses: z.array(text), unknowns: z.array(text),
  evidenceRefs: z.array(text).default([]), affectedModules: z.array(text).min(1), expectedCapabilityDelta: text,
  validationStrategy: text, compatibility: text, rollback: text, action: ImprovementActionSchema,
}).strict().superRefine((value, ctx) => {
  if (!value.incidentId && value.action.kind !== "source-development") {
    ctx.addIssue({ code: "custom", message: "incidentId is required unless this is an Evolve source-development proposal" });
  }
  if (value.action.kind !== "source-development" && !value.evidenceRefs.length) {
    ctx.addIssue({ code: "custom", message: "evidenceRefs are required for operational repairs" });
  }
  if (value.action.kind === "source-development") {
    const facts = value.observedFacts.join(" ");
    const delta = value.expectedCapabilityDelta;
    if (facts.trim().length < 40 || delta.trim().length < 40) {
      ctx.addIssue({ code: "custom", message: "source-development needs a full explanation: observedFacts and expectedCapabilityDelta must each be substantive" });
    }
    if (!value.action.patches?.length && !value.evidenceRefs.length) {
      ctx.addIssue({ code: "custom", message: "brief-only source-development still needs evidenceRefs; hash-bound patches can stand in for evidence" });
    }
  }
});
const ProposalSchema = ImprovementDraftSchema.extend({ schemaVersion: z.literal(1), id: text, runId: text,
  createdAt: text, buildHash: text, runtimeFingerprint: text, baselineOccurrences: z.number(), target: z.record(z.string(), z.unknown()),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const RecordSchema = z.object({ proposal: ProposalSchema,
  state: z.enum(["proposed", "running", "applied-unverified", "failed", "uncertain", "development-required", "dismissed"]),
  executionOutcome: z.enum(["not-dispatched", "succeeded", "failed", "uncertain"]).optional(),
  recordingOutcome: z.enum(["complete", "needs-repair"]).optional(),
  recordingRepair: z.string().optional(),
  evidenceRefs: z.array(text), approvedHash: z.string().optional(),
  outcomes: z.array(z.object({ at: text, outcome: z.enum(["helped", "failed", "unknown"]), note: text, evidenceRef: text, source: z.literal("user") }).strict()),
}).strict();
export type ImprovementRecord = z.infer<typeof RecordSchema>;
export type ImprovementHost = {
  prepare(action: ImprovementAction): Promise<Record<string, unknown>>;
  execute(action: ImprovementAction, signal?: AbortSignal): Promise<{ ok: boolean; detail: unknown; evidenceRefs?: string[] }>;
};
export const ImprovementUiSchema = z.object({ action: z.enum(["list", "inspect", "apply", "dismiss", "outcome", "cancel"]), id: z.string().optional(),
  contentHash: z.string().optional(), offset: z.number().int().nonnegative().default(0),
  outcome: z.enum(["helped", "failed", "unknown"]).optional(), note: z.string().optional(),
}).strict();
export const improvementHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const active = new Set<string>();

const PREVIEW_LIMIT = 2_400;

function preview(text: string, limit = PREVIEW_LIMIT): string {
  const value = String(text ?? "");
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [${value.length - limit} more characters]`;
}

/**
 * The complete explanation a human must read before approving one exact
 * proposal. This is rendered verbatim in the permission dialog so consent is
 * given to the change itself (including the patch text), not to a hash.
 */
export function renderImprovementApprovalDetail(record: ImprovementRecord): string {
  const p = record.proposal;
  const lines: string[] = [
    `PROPOSAL  ${p.id}`,
    `TITLE     ${p.title}`,
    `ACTION    ${p.action.kind}`,
    `BUILD     ${p.buildHash}`,
    `HASH      ${p.contentHash}`,
    ...(p.incidentId ? [`INCIDENT  ${p.incidentId}  (seen ${p.baselineOccurrences}×)`] : []),
    `TARGET    ${JSON.stringify(record.proposal.target, null, 2)}`,
    "",
    "OBSERVED FACTS",
    ...p.observedFacts.map((line) => `  - ${line}`),
    "",
    "HYPOTHESES",
    ...(p.hypotheses.length ? p.hypotheses.map((line) => `  - ${line}`) : ["  (none stated)"]),
    "",
    "UNKNOWNS",
    ...(p.unknowns.length ? p.unknowns.map((line) => `  - ${line}`) : ["  (none stated)"]),
    "",
    "AFFECTED MODULES",
    ...p.affectedModules.map((line) => `  - ${line}`),
    "",
    `EXPECTED DELTA\n  ${p.expectedCapabilityDelta}`,
    "",
    `VALIDATION\n  ${p.validationStrategy}`,
    "",
    `COMPATIBILITY\n  ${p.compatibility}`,
    "",
    `ROLLBACK\n  ${p.rollback}`,
  ];
  if (p.evidenceRefs.length) {
    lines.push("", "EVIDENCE REFS", ...p.evidenceRefs.map((ref) => `  - ${ref}`));
  }
  if (p.action.kind === "source-development") {
    lines.push("", `BRIEF\n  ${p.action.brief}`);
    const patches = p.action.patches ?? [];
    if (!patches.length) {
      lines.push(
        "",
        "PATCHES   none — this stays development-required and writes nothing.",
      );
    }
    for (const [index, patch] of patches.entries()) {
      lines.push(
        "",
        `PATCH ${index + 1}/${patches.length}  ${patch.path}`,
        `  expected sha256 ${patch.expectedSha256}`,
      );
      if (typeof patch.content === "string") {
        lines.push(`  mode: full file replacement (${patch.content.length} chars)`, preview(patch.content));
      } else {
        lines.push("  --- old ---", preview(String(patch.oldText ?? "")), "  --- new ---", preview(String(patch.newText ?? "")));
      }
    }
  }
  return lines.join("\n");
}

/** One-line dialog heading for an improvement approval. */
export function improvementApprovalTitle(record: ImprovementRecord): string {
  return record.proposal.action.kind === "source-development"
    ? " EVOLVE — APPROVE SOURCE CHANGE"
    : " EVOLVE — APPROVE REPAIR";
}

/** The index contains immutable approval-bound plans and evidence references.
 * Results live in the existing run evidence store, never in approved memory. */
export class ImprovementStore {
  constructor(readonly root: string, private readonly ports?: { incidents?: IncidentIndex }) {}
  private incidents(): IncidentIndex { return this.ports?.incidents || new IncidentIndex(this.root); }
  private recordingQueue(): string { return path.join(this.root, ".clasp", "improvements", "recording-repairs.json"); }
  private queueRecordingRepair(id: string, step: string): void {
    const file = this.recordingQueue();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let rows: Array<{ id: string; step: string; at: string }> = [];
    try { rows = JSON.parse(fs.readFileSync(file, "utf8")); } catch { rows = []; }
    rows.push({ id, step, at: new Date().toISOString() });
    fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  }
  private dir() { return path.join(this.root, ".clasp", "improvements"); }
  private file(id: string) { if (!/^improvement-[a-z0-9-]+$/.test(id)) throw new Error("invalid improvement ID"); return path.join(this.dir(), id + ".json"); }
  get(id: string): ImprovementRecord {
    const record = RecordSchema.parse(JSON.parse(fs.readFileSync(this.file(id), "utf8")));
    const { contentHash, ...body } = record.proposal;
    if (record.proposal.id !== id || improvementHash(body) !== contentHash) throw new Error("Improvement approval hash mismatch; original preserved. Propose a new reviewed version.");
    if (record.state === "running" && !active.has(this.file(id))) return { ...record, state: "uncertain" };
    return record;
  }
  list() { return fs.existsSync(this.dir()) ? fs.readdirSync(this.dir()).filter(name => /^improvement-[a-z0-9-]+\.json$/.test(name)).map(name => this.get(name.slice(0, -5))).sort((a, b) => b.proposal.createdAt.localeCompare(a.proposal.createdAt)) : []; }
  private save(record: ImprovementRecord) {
    const validated = RecordSchema.parse(record), file = this.file(validated.proposal.id);
    fs.mkdirSync(this.dir(), { recursive: true }); const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(validated, null, 2)); fs.renameSync(tmp, file);
  }
  async propose(input: unknown, runId: string, host: ImprovementHost): Promise<ImprovementRecord> {
    const draft = ImprovementDraftSchema.parse(input);
    const incidents = this.incidents();
    let incidentId = draft.incidentId;
    if (!incidentId) {
      const fingerprint = readBuildProvenance()?.sourceHash || "unavailable";
      const captured = frameworkIncidentIndex().capture({
        runId,
        operation: "evolve:source-development",
        runtimeFingerprint: fingerprint,
        error: draft.title,
        scope: "framework",
      });
      incidentId = captured.id;
    }
    const incident = incidentId.startsWith("incident-") && incidents.list().some((row) => row.id === incidentId)
      ? incidents.get(incidentId)
      : (() => {
          try { return incidents.get(incidentId!); }
          catch {
            return frameworkIncidentIndex().get(incidentId!);
          }
        })();
    const incidentIndex = incident.scope === "framework" ? frameworkIncidentIndex() : incidents;
    incidentIndex.update(incident.id, (row) => {
      for (const ref of draft.evidenceRefs) {
        if (!row.evidenceRefs.includes(ref)) row.evidenceRefs.push(ref);
      }
    });
    const build = readBuildProvenance();
    if (!build) throw new Error("Build provenance is unavailable; compile before proposing an implementation repair.");
    for (const module of draft.affectedModules) if (!build.modules.some(item => item.path === module)) throw new Error(`Unknown implementation owner: ${module}`);
    if (draft.action.kind === "source-development") {
      for (const patch of draft.action.patches || []) {
        if (!draft.affectedModules.includes(patch.path)) {
          throw new Error(`patch path must be listed in affectedModules: ${patch.path}`);
        }
      }
    }
    const evidence = new EvidenceStore(this.root, runId);
    for (const ref of draft.evidenceRefs) evidence.read(ref, 1, 1);
    const target = await host.prepare(draft.action);
    const placeholder = "0".repeat(64);
    const parsed = ProposalSchema.parse({
      ...draft,
      incidentId: incident.id,
      schemaVersion: 1 as const,
      id: `improvement-${randomUUID()}`,
      runId,
      createdAt: new Date().toISOString(),
      buildHash: build.sourceHash,
      runtimeFingerprint: incident.runtimeFingerprint,
      baselineOccurrences: incident.occurrences,
      target,
      contentHash: placeholder,
    });
    const { contentHash: _ignored, ...canonical } = parsed;
    const record: ImprovementRecord = {
      proposal: { ...canonical, contentHash: improvementHash(canonical) },
      state: "proposed",
      evidenceRefs: [],
      outcomes: [],
    };
    this.save(record); RunLedger.forRun(this.root, runId).append("improvement.proposed", { id: canonical.id, contentHash: record.proposal.contentHash, incidentId: incident.id });
    return record;
  }
  async apply(id: string, hash: string, runId: string, host: ImprovementHost,
    approve: (record: ImprovementRecord) => Promise<boolean>, signal?: AbortSignal): Promise<ImprovementRecord> {
    const key = this.file(id);
    if (active.has(key)) throw new Error("This improvement already has an active operation.");
    active.add(key);
    let executionCommitted = false;
    try {
      const record = this.get(id), proposal = record.proposal;
      record.executionOutcome = "not-dispatched";
      if (hash !== proposal.contentHash || record.state !== "proposed") throw new Error("Only an unapplied proposal with its exact hash may execute; failed or uncertain actions are never replayed automatically.");
      if (proposal.action.kind === "source-development" && !proposal.action.patches?.length) {
        record.state = "development-required"; this.save(record);
        return record;
      }
      const preflight = async () => {
        if (signal?.aborted) throw signal.reason || new Error("repair cancelled");
        if (readBuildProvenance()?.sourceHash !== proposal.buildHash) throw new Error("Build changed since proposal; request a fresh diagnosis and approval.");
        if (improvementHash(await host.prepare(proposal.action)) !== improvementHash(proposal.target)) throw new Error("Repair target changed; approval no longer applies. Propose a new revision.");
      };
      await preflight();
      if (!await approve(record)) throw new Error("Improvement was not approved; nothing executed.");
      await preflight();
      record.approvedHash = hash; record.state = "running"; this.save(record);
      try { RunLedger.forRun(this.root, runId).append("improvement.started", { id, contentHash: hash }); }
      catch (error) { this.queueRecordingRepair(id, `ledger.started: ${error instanceof Error ? error.message : String(error)}`); }
      let result: { ok: boolean; detail: unknown; evidenceRefs?: string[] };
      try {
        result = await host.execute(proposal.action, signal);
      } catch (error) {
        record.executionOutcome = "uncertain";
        record.state = "uncertain";
        record.recordingOutcome = "complete";
        const ref = new EvidenceStore(this.root, runId).put(`${id}-uncertain`, redactIncidentText(String(error))).ref;
        record.evidenceRefs.push(ref);
        this.save(record);
        executionCommitted = true;
        throw error;
      }
      record.executionOutcome = signal?.aborted ? "uncertain" : result.ok ? "succeeded" : "failed";
      record.state = record.executionOutcome === "succeeded" ? "applied-unverified" : record.executionOutcome === "failed" ? "failed" : "uncertain";
      record.recordingOutcome = "complete";
      this.save(record);
      executionCommitted = true;
      const detail = redactIncidentText(JSON.stringify({ result, limitation: "Operational completion is not proof of a capability improvement; validate against the original incident." }));
      try {
        const ref = new EvidenceStore(this.root, runId).put(`${id}-result`, detail).ref;
        record.evidenceRefs.push(ref, ...(result.evidenceRefs || []));
        this.save(record);
      } catch (error) {
        record.recordingOutcome = "needs-repair";
        record.recordingRepair = `evidence: ${error instanceof Error ? error.message : String(error)}`;
        this.save(record);
        this.queueRecordingRepair(id, record.recordingRepair);
      }
      try {
        try {
          const incidentId = String(proposal.incidentId || "");
          this.incidents().observeAttempt(incidentId, runId, { operation: `improvement:${id}`, transportSucceeded: result.ok, evidenceRefs: record.evidenceRefs });
        } catch {
          frameworkIncidentIndex().observeAttempt(String(proposal.incidentId || ""), runId, { operation: `improvement:${id}`, transportSucceeded: result.ok, evidenceRefs: record.evidenceRefs });
        }
      } catch (error) {
        record.recordingOutcome = "needs-repair";
        record.recordingRepair = `incident: ${error instanceof Error ? error.message : String(error)}`;
        this.save(record);
        this.queueRecordingRepair(id, record.recordingRepair);
      }
      try {
        RunLedger.forRun(this.root, runId).append("improvement.result", { id, state: record.state, executionOutcome: record.executionOutcome, recordingOutcome: record.recordingOutcome, evidenceRefs: record.evidenceRefs });
      } catch (error) {
        record.recordingOutcome = "needs-repair";
        record.recordingRepair = `ledger: ${error instanceof Error ? error.message : String(error)}`;
        this.save(record);
        this.queueRecordingRepair(id, record.recordingRepair);
      }
      return this.get(id);
    } catch (error) {
      if (!executionCommitted) {
        try {
          const record = this.get(id);
          if (record.state === "running" && record.executionOutcome !== "succeeded" && record.executionOutcome !== "failed") {
            record.executionOutcome = record.executionOutcome || "not-dispatched";
            record.state = record.executionOutcome === "not-dispatched" ? "proposed" : record.state;
            this.save(record);
          }
        } catch { /* preserve whatever is on disk */ }
      }
      throw error;
    } finally { active.delete(key); }
  }
  dismiss(id: string) { if (active.has(this.file(id))) throw new Error("Wait for the active repair before dismissing it."); const record = this.get(id); record.state = "dismissed"; this.save(record); return record; }
  outcome(id: string, outcome: "helped" | "failed" | "unknown", note: string): ImprovementRecord {
    if (!note.trim()) throw new Error("Describe the observed outcome before recording it.");
    const record = this.get(id);
    if (!["applied-unverified", "failed", "uncertain", "development-required"].includes(record.state)) throw new Error("No repair attempt to assess yet.");
    const incidentId = String(record.proposal.incidentId || "");
    let index = this.incidents();
    let current;
    try {
      current = index.get(incidentId);
    } catch {
      index = frameworkIncidentIndex();
      current = index.get(incidentId);
    }
    const observation = { at: new Date().toISOString(), outcome, note: redactIncidentText(note), source: "user" as const };
    const ref = new EvidenceStore(this.root, record.proposal.runId).put(`${id}-outcome-${randomUUID()}`, JSON.stringify({ ...observation,
      baselineOccurrences: record.proposal.baselineOccurrences, currentOccurrences: current.occurrences,
      limitation: "User-reported outcome is an observation, not causal proof that the harness improved." })).ref;
    record.outcomes.push({ ...observation, evidenceRef: ref }); this.save(record);
    index.update(current.id, row => { row.attempts.push({ actionRef: ref, outcome, evidenceRefs: [...record.evidenceRefs, ref] }); });
    return record;
  }
}

import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { EvidenceStore } from "./evidence-store";
import { claspHome } from "../paths";

const attemptSchema = z.object({ actionRef: z.string(), outcome: z.enum(["helped", "failed", "unknown"]), evidenceRefs: z.array(z.string()) }).strict();
export const IncidentRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), fingerprint: z.string(),
  scope: z.enum(["project", "framework"]), runtimeFingerprint: z.string(), operation: z.string(), errorClass: z.string(),
  status: z.enum(["open", "mitigated", "resolved", "obsolete"]), evidenceRefs: z.array(z.string()),
  hypothesis: z.object({ statement: z.string(), evidenceRefs: z.array(z.string()) }).strict().optional(),
  attempts: z.array(attemptSchema), occurrences: z.number(), updatedAt: z.string(), lastReviewHash: z.string().optional(),
  reviewState: z.enum(["pending", "complete"]).optional(), proposalId: z.string().optional(),
  adapterVersion: z.string().optional(),
  runtimeIdentity: z.string().optional(),
}).strict();
export type IncidentRecord = z.infer<typeof IncidentRecordSchema>;
export type IncidentMatch = { record: IncidentRecord; match: "confirmed" | "hypothesis" };
export const IncidentActionSchema = z.object({ action: z.enum(["list", "inspect", "dismiss", "review", "retry-review", "resolve"]), id: z.string().optional(),
  offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(25) }).strict();
const indexSchema = z.object({ schemaVersion: z.literal(1), records: z.array(IncidentRecordSchema) }).strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function redactIncidentText(text: string): string {
  return text.replace(/\b(?:Bearer|Basic)\s+[^\s"']+/gi, "[redacted auth]")
    .replace(/((?:api[-_ ]?key|authorization|password|secret|access[-_]?token|refresh[-_]?token)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/https?:\/\/[^\s<>"']+/g, value => { try { const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString(); } catch { return "[url]"; } })
    .replace(/\b(?:sk-|AIza)[a-zA-Z0-9_-]{16,}\b/g, "[redacted credential]");
}

function stripPaths(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "[path]")
    .replace(/\/(?:Users|home)\/[^\s"'<>]+/g, "[path]");
}

export function inputShape(value: unknown, depth = 0): unknown {
  if (depth > 8) return "nested";
  if (Array.isArray(value)) return { array: [...new Set(value.map(item => JSON.stringify(inputShape(item, depth + 1))))].sort() };
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, /secret|password|token|authorization|reasoning/i.test(key) ? "redacted" : inputShape(item, depth + 1)]));
  return value === null ? "null" : typeof value;
}
function errorClass(message: string): string {
  const status = /(?:HTTP|status)[ :]*(\d{3})/i.exec(message)?.[1];
  if (status) return `http-${status}`;
  if (/invalid arguments|schema|invalid JSON/i.test(message)) return "schema";
  if (/unavailable|not installed|unregistered|unknown tool/i.test(message)) return "unavailable";
  if (/context|token budget|allowance|no usable semantic output/i.test(message)) return "budget-or-output";
  if (/timeout|timed out/i.test(message)) return "timeout";
  if (/uncertain/i.test(message)) return "uncertain-action";
  if (/permission|denied|approval/i.test(message)) return "permission";
  return `error-${digest(message.replace(/\d+/g, "#")).slice(0, 12)}`;
}

function versionRank(value?: string): number {
  const n = Number(String(value || "").replace(/[^\d.]/g, "").split(".")[0]);
  return Number.isFinite(n) ? n : 0;
}

export function frameworkIncidentIndex(): IncidentIndex {
  return new IncidentIndex(claspHome(), { file: path.join(claspHome(), "incidents", "index.json") });
}

export class IncidentIndex {
  readonly file: string;
  constructor(readonly root: string, opts?: { file?: string }) {
    this.file = opts?.file || path.join(root, ".clasp", "incidents", "index.json");
  }
  list(): IncidentRecord[] {
    if (!fs.existsSync(this.file)) return [];
    try { return indexSchema.parse(JSON.parse(fs.readFileSync(this.file, "utf8"))).records; }
    catch { throw new Error("Incident index needs repair; original retained and not replaced with an empty store."); }
  }
  private save(records: IncidentRecord[]): void {
    const value = indexSchema.parse({ schemaVersion: 1, records });
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2)); fs.renameSync(tmp, this.file);
  }
  get(id: string): IncidentRecord { const value = this.list().find(item => item.id === id); if (!value) throw new Error("incident not found"); return value; }
  update(id: string, change: (record: IncidentRecord) => void): IncidentRecord {
    const rows = this.list(), record = rows.find(item => item.id === id); if (!record) throw new Error("incident not found");
    change(record); record.updatedAt = new Date().toISOString(); this.save(rows); return record;
  }
  capture(opts: {
    runId: string; operation: string; runtimeFingerprint: string; input?: unknown; error: string;
    scope?: IncidentRecord["scope"]; adapterVersion?: string; runtimeIdentity?: string;
  }): IncidentRecord {
    const framework = (opts.scope || "project") === "framework";
    const message = framework ? stripPaths(redactIncidentText(opts.error)) : redactIncidentText(opts.error);
    const shape = inputShape(opts.input);
    const kind = errorClass(message), scope = opts.scope || "project";
    const identity = opts.runtimeIdentity || opts.runtimeFingerprint;
    const fingerprint = digest({ operation: opts.operation, runtime: identity, kind, shape, scope });
    const evidenceRoot = framework ? claspHome() : this.root;
    const evidenceRun = framework ? "framework" : opts.runId;
    const body = JSON.stringify({ schemaVersion: 1, observation: message, operation: opts.operation, inputShape: shape, runtimeFingerprint: identity });
    const ref = new EvidenceStore(evidenceRoot, evidenceRun).put(`incident-${fingerprint.slice(0, 16)}-${digest(body).slice(0, 16)}`, body).ref;
    const rows = this.list();
    let record = rows.find(item => item.fingerprint === fingerprint);
    for (const row of rows) {
      if (row === record || row.operation !== opts.operation || row.status === "resolved") continue;
      const rowIdentity = row.runtimeIdentity || row.runtimeFingerprint;
      if (rowIdentity === identity && versionRank(opts.adapterVersion) > versionRank(row.adapterVersion)) {
        row.status = "obsolete";
      }
    }
    if (!record) {
      record = {
        schemaVersion: 1, id: `incident-${randomUUID()}`, fingerprint, scope, runtimeFingerprint: opts.runtimeFingerprint,
        operation: opts.operation, errorClass: kind, status: "open", evidenceRefs: [], attempts: [], occurrences: 0,
        updatedAt: new Date().toISOString(), adapterVersion: opts.adapterVersion, runtimeIdentity: identity,
      };
      rows.push(record);
    }
    record.occurrences++; record.status = "open"; record.updatedAt = new Date().toISOString();
    if (!record.evidenceRefs.some(existing => existing.split("/").pop() === ref.split("/").pop())) record.evidenceRefs.push(ref);
    this.save(rows); return record;
  }
  matching(operation: string, runtimeFingerprint: string): IncidentMatch[] {
    const identity = runtimeFingerprint;
    const open = this.list().filter(item => item.operation === operation && item.status !== "obsolete" && item.status !== "resolved");
    const confirmed = open.filter(item => (item.runtimeIdentity || item.runtimeFingerprint) === identity)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const hypothesis = open.filter(item => (item.runtimeIdentity || item.runtimeFingerprint) !== identity)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return [
      ...confirmed.slice(0, 4).map((record) => ({ record, match: "confirmed" as const })),
      ...hypothesis.slice(0, 4).map((record) => ({ record, match: "hypothesis" as const })),
    ];
  }
  observeAttempt(id: string, runId: string, observation: { operation: string; transportSucceeded: boolean; evidenceRefs: string[] }): void {
    const content = JSON.stringify({ ...observation, limitation: "Transport success is not proof that the task effect occurred or that a remedy caused recovery." });
    const ref = new EvidenceStore(this.root, runId).put(`incident-attempt-${digest(content).slice(0, 24)}`, content).ref;
    this.update(id, record => {
      if (!record.attempts.some(item => item.actionRef.split("/").pop() === ref.split("/").pop())) record.attempts.push({ actionRef: ref, outcome: observation.transportSucceeded ? "unknown" : "failed", evidenceRefs: [ref, ...observation.evidenceRefs] });
    });
  }
  evidence(id: string): { record: IncidentRecord; bodies: Array<{ ref: string; body: string }> } {
    const record = this.get(id);
    const refs = [...new Set([...record.evidenceRefs, ...record.attempts.flatMap(item => item.evidenceRefs)])];
    return { record, bodies: refs.map(ref => ({ ref, body: new EvidenceStore(this.root, "incident-review").read(ref, 1, Number.MAX_SAFE_INTEGER) })) };
  }
}

export function captureIncident(root: string, opts: Parameters<IncidentIndex["capture"]>[0]): IncidentRecord | undefined {
  try {
    const index = opts.scope === "framework" ? frameworkIncidentIndex() : new IncidentIndex(root);
    return index.capture(opts);
  } catch (error) { console.warn("[CLASP incidents]", error instanceof Error ? error.message : String(error)); return undefined; }
}

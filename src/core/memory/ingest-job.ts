import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { z } from "zod";

export type IngestMemoryScope = "project" | "global";
export type IngestSourceState =
  | "queued"
  | "acquiring"
  | "canonicalized"
  | "analyzing"
  | "auditing"
  | "finalized"
  | "unresolved"
  | "inventoried"
  | "excluded"
  | "deferred"
  | "failed";

export interface CapsuleIngestRequest {
  goal: string;
  suppliedUrls: string[];
  suppliedPaths: string[];
  attachmentRefs: string[];
  discoveryTopics: string[];
  memoryScope: IngestMemoryScope;
  networkPolicy: "existing";
}

export interface CanonicalSourceSection {
  id: string;
  heading: string;
  kind: "heading" | "paragraph" | "list" | "table" | "code" | "formula" | "caption" | "disclosure" | "media";
  text: string;
  hash: string;
}

export interface CanonicalSourceDocument {
  schemaVersion: 1;
  sourceId: string;
  source: string;
  finalSource?: string;
  title: string;
  contentPath: string;
  blocksPath: string;
  contentHash: string;
  byteLength: number;
  headings: string[];
  codeBlocks: number;
  tables: number;
  mediaEvidence: string[];
  relevantLinks: string[];
  sections: CanonicalSourceSection[];
  /** Full blocks live separately; legacy inline sections remain readable. */
  sectionCount?: number;
  sectionIndexPath?: string;
  extraction: {
    route: "chromium" | "direct" | "file" | "attachment";
    quality: "good" | "degraded" | "blocked";
    diagnostics: string[];
    completeOnDisk: boolean;
  };
}

export interface SourceCoverageReceipt {
  schemaVersion: 1;
  body: { expectedSections: number; coveredSections: number; complete: boolean };
  documentationTree: { expectedPages: number; coveredPages: number; plannedLinks: string[]; complete: boolean };
  inaccessible: Array<{ source: string; reason: string }>;
  excluded: Array<{ source: string; reason: string }>;
  /**
   * Set when this source is a DISCOVERY SURFACE (an index/gallery/round-up that lists other sites)
   * rather than a documentation site. Such a page has no internal tree to certify: its value is the
   * candidate sites it names, and treating it as a docs root either exploded into mandatory child
   * pages or blocked the job on links it could not assess. The candidates are recorded here so the
   * next ingest can be aimed at the specific site the operator chose.
   */
  discoverySurface?: { kind: "listing"; reason: string; candidates: string[] };
  assessedAt: string;
}

export interface CapsulePlacementReceipt {
  schemaVersion: 1;
  sourceSchema: string;
  domainFacets: string[];
  sourceSlices: string[];
  groupKey: string;
  groupTitle?: string;
  coalitionRole: string;
  responsibilities: Partial<Record<"B0" | "B1" | "B2" | "B3" | "E", string>>;
  relationships: Array<{ from: string; to: string; relation: string; statement: string }>;
  assessedAt: string;
}

export interface IngestSourceRecord {
  id: string;
  ordinal: number;
  source: string;
  sourceType: "url" | "file" | "attachment" | "discovered";
  authoritative: boolean;
  discoveredFrom?: string;
  state: IngestSourceState;
  attempts: number;
  canonical?: CanonicalSourceDocument;
  coverage?: SourceCoverageReceipt;
  placement?: CapsulePlacementReceipt;
  notebookHash?: string;
  nextChunk?: number;
  acquisitionDone?: boolean;
  proposalIds: string[];
  unresolvedGap?: string;
  error?: string;
  updatedAt: string;
  inventory?: { directory: string; complete: boolean; pages: number };
  modality?: import("./ingest-inventory").InventoryEntry["kind"];
  acquisitionRef?: string;
}

export interface IngestSliceRef { id: string; sourceId: string; evidenceId: string; hash: string }
export interface IngestSourceGroup {
  id: string;
  key: string;
  title: string;
  sourceIds: string[];
  domainFacets: string[];
  status: "collecting" | "ready" | "drafting" | "validated" | "unresolved" | "partitioned";
  proposalIds: string[];
  unresolved: string[];
  updatedAt: string;
  revision?: number;
  contract?: string;
  sliceRefs?: IngestSliceRef[];
  parentId?: string;
  partitionReceipt?: string;
  deferredSlices?: Array<{ sliceId: string; reason: string }>;
  crossGroupRelations?: Array<{ from: string; to: string; statement: string }>;
}

export interface IngestJob {
  schemaVersion: 1;
  id: string;
  runId: string;
  request: CapsuleIngestRequest;
  status: "queued" | "running" | "paused" | "completed" | "cancelled" | "blocked" | "failed";
  phase: "discover" | "acquire" | "canonicalize" | "analyze" | "audit" | "group" | "draft" | "reconstruct" | "repair" | "proposal" | "done";
  sources: IngestSourceRecord[];
  groups: IngestSourceGroup[];
  confirmedFindings: string[];
  unresolvedGap?: string;
  nextAction: string;
  createdAt: string;
  updatedAt: string;
  checkpointReason?: string;
  budgetAtStart?: number;
  /** Lifetime cost. Monotonic; never reset on resume/retry. */
  lifetimeTokensUsed?: number;
  /** Tokens charged against the current resume budget. */
  budgetTokensUsed?: number;
  /** Alias of lifetime cost for older readers. */
  estimatedTokensUsed?: number;
  evidenceLedgerPath?: string;
  retryGeneration?: number;
  failedResponseHashes?: string[];
  reasoningOutputReserve?: Record<string, Record<string, number> | number>;
}

export interface IngestJobReceipt {
  schemaVersion: 1;
  /** Durable evidence/coverage identity; retries, timestamps and phase labels do not count as progress. */
  progressHash?: string;
  jobId: string;
  /**
   * 8c — THE QUESTION THIS JOB WAS ASKED, on the receipt.
   *
   * `request.goal` already persists it, but a receipt is what a reader (the model, the Memory UI, a
   * later session) actually sees: without it, a completed ingest reports findings and proposal ids
   * with no statement of what they were supposed to answer. Taken verbatim from the request.
   */
  question: string;
  /**
   * 8c — THE ANSWER, AND WHETHER IT IS GROUNDED.
   *
   * Present only for a COMPLETED job: an answer to a job still running would be a claim about work
   * that has not happened. `grounded` is true only when there is both a confirmed finding AND at least
   * one source the job read to the end (`finalized`) — the two halves that make a finding answerable.
   * When either is missing the receipt says so in `note` instead of returning an empty success, and
   * nothing is synthesized: the findings are the job's own confirmed statements.
   */
  answer?: {
    grounded: boolean;
    findings: string[];
    evidenceRefs: string[];
    note: string;
  };
  status: IngestJob["status"];
  phase: IngestJob["phase"];
  totals: { all: number; queued: number; finalized: number; unresolved: number; failed: number; inventoried: number; excluded: number; deferred: number };
  currentSource?: { id: string; source: string; state: IngestSourceState };
  currentGroup?: { id: string; title: string; status: IngestSourceGroup["status"] };
  confirmedFindings: string[];
  unresolvedGap?: string;
  nextAction: string;
  proposalIds: string[];
  resumable: boolean;
  sources: Array<{ id: string; ordinal: number; source: string; state: IngestSourceState; gap?: string }>;
  sourcesTruncated?: boolean;
  page?: { sourceOffset: number; groupOffset: number; limit: number; sourceTotal: number; groupTotal: number };
  groups: Array<{ id: string; title: string; status: IngestSourceGroup["status"]; proposalIds: string[]; gaps: string[] }>;
  repairTargets?: Array<{ proposalId: string; itemTitle: string; baseHash: string; deficientBands: string[]; reason: string }>;
}

export interface CapsuleBandPatch {
  schemaVersion: 1;
  target: { proposalId?: string; capsuleId?: string; itemTitle?: string };
  baseRevision?: string;
  baseHash: string;
  changedBands: Partial<Record<"B0" | "B1" | "B2" | "B3" | "E", unknown>>;
  changedEdges?: unknown[];
  retainedFields: string[];
  evidenceRefs: string[];
  reason: string;
  beforeReconstruction?: unknown;
  afterReconstruction?: unknown;
}

function safe(value: string): string {
  return String(value || "job").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 140) || "job";
}

function jobsDir(root: string): string {
  return path.join(root, ".clasp", "ingest-jobs");
}

export function ingestJobPath(root: string, id: string): string {
  return path.join(jobsDir(root), `${safe(id)}.json`);
}

/** Memory UI Capsule Ingest starts a host-owned job with this run-id prefix. */
export const MEMORY_SECTION_INGEST_RUN_PREFIX = "ingest_ui_";

export function isMemorySectionCapsuleIngestRun(runId: string): boolean {
  return String(runId || "").startsWith(MEMORY_SECTION_INGEST_RUN_PREFIX);
}

/** Durable jobs created for one agent/host run. Skips unreadable files. */
export function listIngestJobsForRun(root: string, runId: string): IngestJob[] {
  const dir = jobsDir(root);
  const wanted = String(runId || "");
  if (!wanted || !fs.existsSync(dir)) return [];
  const out: IngestJob[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json") || name === "current.json" || name.endsWith(".tmp.json")) continue;
    try {
      const job = loadIngestJob(root, name.slice(0, -".json".length));
      if (job?.runId === wanted) out.push(job);
    } catch {
      // A damaged sibling job must not block cancel of this run's jobs.
    }
  }
  return out;
}

export function saveIngestJob(root: string, job: IngestJob): void {
  const file = ingestJobPath(root, job.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  job.updatedAt = new Date().toISOString();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  fs.writeFileSync(path.join(jobsDir(root), "current.json"), `${JSON.stringify({ jobId: job.id })}\n`, "utf8");
}

export function loadIngestJob(root: string, id?: string): IngestJob | undefined {
  let jobId = String(id || "").trim();
  if (!jobId) {
    try { jobId = String(JSON.parse(fs.readFileSync(path.join(jobsDir(root), "current.json"), "utf8")).jobId || ""); } catch { return undefined; }
  }
  const file = ingestJobPath(root, jobId);
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as IngestJob;
    if (parsed?.schemaVersion !== 1 || parsed.id !== jobId || !Array.isArray(parsed.sources) ||
      !Array.isArray(parsed.groups) || !parsed.request || !parsed.runId) throw new Error("invalid job schema or identity");
    return parsed;
  } catch (error) {
    throw new Error(`ingest job needs repair; original file preserved at ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function parseCapsuleIngestRequest(input: string, goal = "", memoryScope: IngestMemoryScope = "project"): CapsuleIngestRequest {
  const raw = String(input || "").trim();
  const urls = [...new Set(raw.match(/https?:\/\/[^\s)\]}>'\"]+/gi) || [])];
  const withoutUrls = urls.reduce((value, url) => value.replace(url, " "), raw);
  const candidates = withoutUrls.split(/\r?\n|\s*[;,]\s*/).map((value) => value.trim()).filter(Boolean);
  const suppliedPaths = candidates.filter((value) => /^(?:[a-z]:[\\/]|\\\\|\.{0,2}[\\/])/i.test(value));
  const attachmentRefs = candidates.filter((value) => /^(?:attachment:|clasp-attach-)/i.test(value));
  const discoveryTopics = candidates.filter((value) => !suppliedPaths.includes(value) && !attachmentRefs.includes(value));
  return {
    goal: String(goal || discoveryTopics.join(" ") || "preserve the supplied source for reusable reconstruction").trim(),
    suppliedUrls: urls,
    suppliedPaths,
    attachmentRefs,
    discoveryTopics: urls.length || suppliedPaths.length || attachmentRefs.length ? [] : discoveryTopics,
    memoryScope,
    networkPolicy: "existing",
  };
}

export function createIngestJob(runId: string, request: CapsuleIngestRequest): IngestJob {
  const now = new Date().toISOString();
  const rawSources = [
    ...request.suppliedUrls.map((source) => ({ source, sourceType: "url" as const })),
    ...request.suppliedPaths.map((source) => ({ source, sourceType: "file" as const })),
    ...request.attachmentRefs.map((source) => ({ source, sourceType: "attachment" as const })),
  ];
  const seen = new Set<string>();
  const sources = rawSources.flatMap((entry, ordinal) => {
    const key = entry.source.trim();
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{
      id: `src_${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}`,
      ordinal,
      source: key,
      sourceType: entry.sourceType,
      authoritative: true,
      state: "queued" as const,
      attempts: 0,
      proposalIds: [],
      updatedAt: now,
    }];
  });
  return {
    schemaVersion: 1,
    id: `ing_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
    runId,
    request,
    status: "queued",
    phase: request.discoveryTopics.length ? "discover" : "acquire",
    sources,
    groups: [],
    confirmedFindings: [],
    nextAction: request.discoveryTopics.length ? "discover authoritative and complementary sources" : "acquire the first queued source",
    createdAt: now,
    updatedAt: now,
  };
}

export const IngestPageSchema = z.object({ sourceOffset: z.number().int().nonnegative().default(0), groupOffset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(25) }).strict();
export function ingestJobReceipt(job: IngestJob, pageInput?: z.input<typeof IngestPageSchema>): IngestJobReceipt {
  const page = pageInput ? IngestPageSchema.parse(pageInput) : undefined;
  const count = (states: IngestSourceState[]): number => job.sources.filter((item) => states.includes(item.state)).length;
  const current = job.sources.find((item) => !["finalized", "unresolved", "failed", "inventoried", "excluded", "deferred"].includes(item.state));
  const group = job.groups.find((item) => !["validated", "partitioned"].includes(item.status));
  const question = String(job.request?.goal || "").trim();
  /**
   * 8c — THE GROUNDED ANSWER, built from what the job itself confirmed.
   *
   * `finalized` sources are the ones whose coverage reached the end, so they are the retained evidence
   * a finding can rest on; proposal ids are the memory written from them. Neither is synthesized here.
   * `CLASP_REVERT_INGEST_ANSWER=1` (inside this function, so the checks can falsify it) restores the
   * pre-8 receipt, which carried findings and ids but never said what they answered or whether they
   * answered anything at all.
   */
  const finalized = job.sources.filter((item) => item.state === "finalized");
  const proposalIds = [...new Set(job.groups.flatMap((item) => item.proposalIds).concat(job.sources.flatMap((item) => item.proposalIds)))];
  const findings = job.confirmedFindings.slice(-12);
  const answer = (() => {
    if (process.env.CLASP_REVERT_INGEST_ANSWER === "1") return undefined;
    if (job.status !== "completed") return undefined;
    const evidenceRefs = [...finalized.map((item) => item.id), ...proposalIds].slice(0, 24);
    const grounded = findings.length > 0 && finalized.length > 0;
    return {
      grounded,
      findings,
      evidenceRefs,
      note: grounded
        ? `answered from ${findings.length} confirmed finding(s) over ${finalized.length} fully-read source(s); evidence refs are those sources and the proposals drafted from them`
        : findings.length === 0
          ? "completed with NO confirmed finding, so nothing in the sources was verified to answer this question — the answer is unresolved, not empty"
          : "completed with findings but no source was read to the end, so the findings are not anchored to a fully-covered source",
    };
  })();
  return {
    schemaVersion: 1,
    jobId: job.id,
    question,
    ...(answer ? { answer } : {}),
    progressHash: crypto.createHash("sha256").update(JSON.stringify({
      sources: job.sources.map(item => ({ id: item.id, contentHash: item.canonical?.contentHash, notebookHash: item.notebookHash,
        nextChunk: item.nextChunk, acquired: item.acquisitionDone, finalized: item.state === "finalized", inventoryPages: item.inventory?.pages,
        coveredSections: item.coverage?.body.coveredSections, coveredPages: item.coverage?.documentationTree.coveredPages, proposals: item.proposalIds })),
      groups: job.groups.map(item => ({ id: item.id, slices: item.sliceRefs, partitionReceipt: item.partitionReceipt, validated: item.status === "validated", proposals: item.proposalIds })),
      findings: job.confirmedFindings,
    })).digest("hex"),
    status: job.status,
    phase: job.phase,
    totals: { all: job.sources.length, queued: count(["queued", "acquiring", "canonicalized", "analyzing", "auditing"]), finalized: count(["finalized"]), unresolved: count(["unresolved"]), failed: count(["failed"]), inventoried: count(["inventoried"]), excluded: count(["excluded"]), deferred: count(["deferred"]) },
    ...(current ? { currentSource: { id: current.id, source: current.source, state: current.state } } : {}),
    ...(group ? { currentGroup: { id: group.id, title: group.title, status: group.status } } : {}),
    confirmedFindings: job.confirmedFindings.slice(-12),
    ...(job.unresolvedGap ? { unresolvedGap: job.unresolvedGap } : {}),
    nextAction: job.nextAction,
    proposalIds,
    resumable: job.status === "paused" || job.status === "blocked" || job.status === "failed",
    ...(page ? { page: { ...page, sourceTotal: job.sources.length, groupTotal: job.groups.length }, sourcesTruncated: job.sources.length > page.limit } : {}),
    sources: (page ? job.sources.slice(page.sourceOffset, page.sourceOffset + page.limit) : job.sources).map((item) => ({ id: item.id, ordinal: item.ordinal, source: item.source, state: item.state, ...(item.unresolvedGap || item.error ? { gap: item.unresolvedGap || item.error } : {}) })),
    groups: (page ? job.groups.slice(page.groupOffset, page.groupOffset + page.limit) : job.groups).map((item) => ({ id: item.id, title: item.title, status: item.status, proposalIds: item.proposalIds, gaps: item.unresolved })),
  };
}

/** Compact model view; the Memory UI reads the complete durable receipt. */
export function compactIngestJobReceipt(job: IngestJob): IngestJobReceipt {
  const receipt = ingestJobReceipt(job);
  const relevant = receipt.sources.filter(item => item.state !== "finalized").slice(0, 6);
  return { ...receipt, sources: relevant, sourcesTruncated: relevant.length < receipt.sources.length,
    groups: receipt.groups.filter(group => group.status !== "validated").slice(0, 6) };
}

export type IngestRetryScope = "all" | { sourceId: string } | { gapId: string };

export function setIngestJobControl(
  root: string,
  id: string,
  action: "pause" | "resume" | "cancel" | "retry",
  opts?: { scope?: IngestRetryScope },
): IngestJob {
  if (!["pause", "resume", "cancel", "retry"].includes(action)) throw new Error("invalid ingest job control action");
  const job = loadIngestJob(root, id);
  if (!job) throw new Error(`ingest job not found: ${id}`);
  if (action === "cancel") { job.status = "cancelled"; job.nextAction = "job cancelled"; }
  else if (action === "pause") { job.status = "paused"; job.checkpointReason = "paused by user"; job.nextAction = "resume the durable ingest job"; }
  else {
    job.status = "queued";
    job.checkpointReason = undefined;
    job.budgetAtStart = undefined;
    if (job.lifetimeTokensUsed == null) job.lifetimeTokensUsed = job.estimatedTokensUsed || 0;
    job.budgetTokensUsed = 0;
    job.estimatedTokensUsed = job.lifetimeTokensUsed;
    if (action === "retry") {
      job.retryGeneration = (job.retryGeneration || 0) + 1;
      const scope = opts?.scope ?? "all";
      const requeueSource = (source: IngestJob["sources"][number]) => {
        if (!["failed", "unresolved", "deferred"].includes(source.state)) return;
        source.state = "queued";
        source.error = undefined;
        source.unresolvedGap = undefined;
      };
      if (scope === "all") {
        for (const source of job.sources) requeueSource(source);
        for (const group of job.groups) if (group.status === "unresolved") { group.status = "collecting"; group.unresolved = []; }
      } else if ("sourceId" in scope) {
        const source = job.sources.find((item) => item.id === scope.sourceId);
        if (source) requeueSource(source);
      } else {
        for (const source of job.sources) {
          if (source.id === scope.gapId || source.unresolvedGap === scope.gapId) requeueSource(source);
        }
        for (const group of job.groups) {
          if (group.id === scope.gapId || group.unresolved.includes(scope.gapId)) {
            group.status = "collecting";
            group.unresolved = [];
          }
        }
      }
    }
    job.nextAction = "continue from the first unfinished source without reacquiring finalized hashes";
  }
  saveIngestJob(root, job);
  return job;
}

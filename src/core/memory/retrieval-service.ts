/**
 * Memory retrieve: cheap lexical candidate pool, then optional semantic
 * fusion (RRF). Receipts name that shape so Evolve can inspect it without
 * inventing a second memory stack. Ranking math stays here.
 */
import * as fs from "fs";
import * as path from "path";
import { capsuleStatus, type Capsule, type ServeIntent } from "./capsule";
import { recordCapsuleExposure } from "./exposure";
import type { ActivationRouteReceipt } from "./activation";
import { listFieldCandidates, serveField, type ServeActivationInput, type ServedField } from "./field";
import type { MemoryBackend } from "./store";
import { rankCapsulesSemantically } from "../search/capsule-embedding";
import type { EmbeddingProvider, VectorPlane } from "../search/hybrid";
import type { ThroughBand } from "../kernel/contracts";

/**
 * CSA2-style hierarchical sparse indexer for capsule memory.
 * The lexical lane is the cheap indexer; a Full pass scores every eligible
 * capsule and writes a shared candidate pool (blocks = capsuleHint /
 * macroParent families, ranked by max indexer score). Later reads in the same
 * run are Reindex passes: the semantic lane is restricted to the pool union
 * the current lexical top, so later "layers" do not re-scan the whole store.
 * Receipts are best-effort JSONL evidence, never a hard dependency of a read.
 */
const INDEXER_POOL_LIMIT = 128;
const INDEXER_BLOCK_SIZE = 8;
const INDEXER_MAX_BLOCKS = 16;
const INDEXER_POOL_TTL_MS = 20 * 60 * 1000;
const INDEXER_RECEIPT_MAX_BYTES = 512 * 1024;
const INDEXER_RECEIPT_KEEP_LINES = 400;

export interface IndexPoolReceipt {
  mode: "full" | "reindex";
  size: number;
  blocks: number;
  candidateScanned: number;
  reused: boolean;
  ageMs?: number;
  omitted?: number;
  rebuilt?: boolean;
}

interface IndexPoolFile {
  schemaVersion: 1;
  builtAt: number;
  sessionId?: string;
  ids: string[];
  blocks: number;
}

function indexCacheDir(projectRoot: string): string {
  return path.join(projectRoot, ".clasp", "cache");
}

function indexPoolPath(projectRoot: string): string {
  return path.join(indexCacheDir(projectRoot), "index-pool.json");
}

function indexReceiptPath(projectRoot: string): string {
  return path.join(indexCacheDir(projectRoot), "index-receipts.jsonl");
}

function safeReadJson<T>(file: string): T | null {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function readIndexPool(projectRoot: string): IndexPoolFile | null {
  const raw = safeReadJson<Partial<IndexPoolFile>>(indexPoolPath(projectRoot));
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.ids)) return null;
  return {
    schemaVersion: 1,
    builtAt: Number(raw.builtAt || 0),
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : undefined,
    ids: raw.ids.map(String).filter(Boolean).slice(0, 4096),
    blocks: Math.max(0, Number(raw.blocks || 0)),
  };
}

function writeIndexPool(projectRoot: string, pool: IndexPoolFile): void {
  try {
    fs.mkdirSync(indexCacheDir(projectRoot), { recursive: true });
    fs.writeFileSync(indexPoolPath(projectRoot), JSON.stringify(pool), "utf8");
  } catch {
    // Best-effort: a missing pool just means the next read is a Full pass.
  }
}

function appendIndexReceipt(projectRoot: string, line: Record<string, unknown>): void {
  try {
    fs.mkdirSync(indexCacheDir(projectRoot), { recursive: true });
    const file = indexReceiptPath(projectRoot);
    let before = 0;
    try {
      before = fs.statSync(file).size;
    } catch {
      before = 0;
    }
    fs.appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
    if (before > INDEXER_RECEIPT_MAX_BYTES) {
      const kept = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).slice(-INDEXER_RECEIPT_KEEP_LINES);
      fs.writeFileSync(file, kept.join("\n") + "\n", "utf8");
    }
  } catch {
    // Receipts are evidence, never a hard dependency of a read.
  }
}

/** FNV-1a over the query — receipts keep a join key, not the raw query text. */
function queryFingerprint(query: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < query.length; index += 1) {
    hash ^= query.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function countEligibleCapsules(store: MemoryBackend): number {
  return store
    .all()
    .filter((capsule) => capsuleStatus(capsule) === "approved" && capsule.kind !== "failure").length;
}

function poolUsable(
  pool: IndexPoolFile | null,
  store: MemoryBackend,
  sessionId?: string,
): { ids: string[]; blocks: number; ageMs: number } | null {
  if (!pool || !pool.ids.length) return null;
  const ageMs = Math.max(0, Date.now() - pool.builtAt);
  const sameSession = !!sessionId && pool.sessionId === sessionId;
  if (!sameSession && ageMs > INDEXER_POOL_TTL_MS) return null;
  if (sameSession && ageMs > INDEXER_POOL_TTL_MS * 6) return null;
  const ids = pool.ids.filter((id) => !!store.get(id));
  if (ids.length < INDEXER_BLOCK_SIZE) return null;
  return { ids, blocks: pool.blocks, ageMs };
}

/**
 * Block selection mirrors the report: blocks (capsuleHint / macroParent
 * families) rank by their max indexer score, and admitted blocks keep the
 * members near the block peak so siblings travel with their kin.
 */
function selectIndexPool(
  store: MemoryBackend,
  indexHits: Array<{ id: string; sal: number }>,
): { ids: string[]; blocks: number } {
  const top = indexHits.slice(0, INDEXER_POOL_LIMIT);
  if (top.length <= INDEXER_BLOCK_SIZE * INDEXER_MAX_BLOCKS) {
    return { ids: top.map((hit) => hit.id), blocks: 0 };
  }
  const blocks = new Map<string, Array<{ id: string; sal: number }>>();
  for (const hit of top) {
    const capsule = store.get(hit.id);
    if (!capsule) continue;
    const key = String(capsule.capsuleHint || capsule.graph?.macroParent || capsule.id).trim() || capsule.id;
    const members = blocks.get(key);
    if (members) members.push(hit);
    else blocks.set(key, [hit]);
  }
  const admitted = [...blocks.values()]
    .map((members) => ({ members, peak: Math.max(...members.map((member) => member.sal)) }))
    .sort((left, right) => right.peak - left.peak)
    .slice(0, INDEXER_MAX_BLOCKS);
  const ids: string[] = [];
  for (const block of admitted) {
    const chosen = block.members
      .filter((member) => member.sal >= block.peak * 0.35)
      .slice(0, INDEXER_BLOCK_SIZE);
    for (const member of chosen) ids.push(member.id);
  }
  return { ids, blocks: admitted.length };
}

export interface SemanticMemoryHit {
  id: string;
  fusedScore: number;
  lexicalScore: number;
  semanticScore: number;
  bandScores: Partial<Record<VectorPlane, number>>;
  matchedBands: VectorPlane[];
}

/**
 * What the semantic lane actually contributed to this retrieve call.
 *
 * The lane only READS pre-computed vectors from `.clasp/cache/memory-vectors.sqlite`
 * (see `rankCapsulesSemantically`), so a healthy provider is not evidence that the
 * lane did anything: a freshly approved capsule, or an embedding-fingerprint
 * change, leaves the index empty for that fingerprint until `memory_reindex` runs.
 * These counters are the evidence that separates "active" from "reduced".
 */
export interface SemanticLaneCounts {
  /** Rows the lane found in the vector index for this fingerprint. */
  indexedVectors: number;
  /** Distinct capsules those rows belong to. */
  indexedCapsules: number;
  /** Capsules eligible for semantic ranking (approved, non-failure). */
  eligibleCapsules: number;
  /** Candidates the semantic lane actually returned to the fusion. */
  semanticCandidates: number;
}

/** The receipt a broken/degraded semantic lane carries, never a bare flag. */
export const SEMANTIC_LANE_ERROR_KIND = "semantic-lane-error";

/**
 * Honest one-line coverage state, derived from the receipt (the same source the
 * `memory_read` header prints). `active` claims the lane ranked something.
 */
export function describeSemanticCoverage(
  receipt: Pick<MemoryRetrievalReceipt, "semanticCoverage" | "fallbackReason" | "providerId" | "semantic">,
): string {
  if (receipt.semanticCoverage === "active") {
    return `active (${receipt.providerId}; B0/B1/B2/B3/evidence/metadata planes)`;
  }
  if (receipt.semanticCoverage === "off") return "off";
  const reason = receipt.fallbackReason
    || (receipt.semantic ? "semantic lane contributed no candidates for this query" : "lexical/structural fallback");
  return `reduced — ${reason}; ${formatSemanticCounts(receipt.semantic)}`;
}

/** Counters rendered as a join key the model can check without reading a receipt file. */
export function formatSemanticCounts(counts?: Partial<SemanticLaneCounts>): string {
  if (!counts) return "semantic lane counts unavailable";
  return `semantic lane counts: indexed ${Number(counts.indexedVectors ?? 0)} vectors/${Number(counts.indexedCapsules ?? 0)} capsules, eligible ${Number(counts.eligibleCapsules ?? 0)}, semantic candidates ${Number(counts.semanticCandidates ?? 0)}`;
}

/**
 * Coverage is a RECEIPT, not a ranking signal and not persisted memory.
 *
 * It answers the question the activation counters already contain: did the
 * task's own declared keys reach any approved knowledge, and if so did that
 * knowledge actually reach the served field? It never creates, merges, or
 * promotes a capsule; residual learning remains a separate, explicit action.
 */
export type MemoryCoverageStatus = "covered" | "partial" | "gap";

export interface MemoryCoverageReceipt {
  status: MemoryCoverageStatus;
  reason: string;
  taskTokenCount: number;
  matchedKeyCount: number;
  activatedCount: number;
  servedCount: number;
  /** Activated candidates the serve step did not carry (budget/dedup). */
  activatedNotServed: string[];
  /** Candidate ids that matched keys but were excluded before serving. */
  excluded: Array<{ id: string; reason: string }>;
  /** Approved capsules with no usable declared B0 key. */
  unroutableCount: number;
}

export function memoryCoverageFrom(
  activation: Pick<ActivationRouteReceipt, "taskTokens" | "matchedKeys" | "activated" | "excluded" | "unroutable">,
  servedIds: string[],
): MemoryCoverageReceipt {
  const served = new Set(servedIds);
  const activated = activation.activated.map((entry) => entry.id);
  const activatedNotServed = activated.filter((id) => !served.has(id));
  const excluded = activation.excluded.map((entry) => ({ id: entry.id, reason: String(entry.reason) }));
  const base = {
    taskTokenCount: activation.taskTokens.length,
    matchedKeyCount: activation.matchedKeys.length,
    activatedCount: activated.length,
    servedCount: servedIds.length,
    activatedNotServed,
    excluded,
    unroutableCount: activation.unroutable.length,
  };
  if (!activated.length) {
    return {
      ...base,
      status: "gap",
      reason: activation.matchedKeys.length
        ? "declared keys matched, but no capsule survived the activation decision"
        : "no approved capsule declared a key that matched this task",
    };
  }
  if (activatedNotServed.length) {
    return {
      ...base,
      status: "partial",
      reason: "activated knowledge did not all reach the served field (budget, duplicate suppression, or rendering)",
    };
  }
  return {
    ...base,
    status: "covered",
    reason: "every activated capsule reached the served field",
  };
}

export function renderMemoryCoverage(coverage: MemoryCoverageReceipt): string {
  return `memory coverage: ${coverage.status} — ${coverage.reason} ` +
    `(task tokens ${coverage.taskTokenCount}, matched keys ${coverage.matchedKeyCount}, ` +
    `activated ${coverage.activatedCount}, served ${coverage.servedCount})`;
}

/** Bounded: a head that can be handed a thousand ids is a head nothing can reason about. */
const MAX_SEMANTIC_ADMISSIONS = 32;

/**
 * The semantic head's input, taken from the lane's OWN scores.
 *
 * A hit with `semanticScore <= 0` is a capsule the lexical lane found and the
 * embedding lane said nothing about — admitting it as "semantic" would be a claim
 * this service cannot support. Order is the receipt's order (fused, deterministic),
 * and the score travels with the id so the activation receipt can state it.
 */
export function semanticAdmissionsFrom(
  retrieval: Pick<MemoryRetrievalResult, "receipt">,
): Array<{ id: string; score: number; source: string }> {
  const stage = retrieval.receipt?.stage || "unknown-stage";
  const seen = new Set<string>();
  const admissions: Array<{ id: string; score: number; source: string }> = [];
  for (const hit of retrieval.receipt?.hits || []) {
    const id = String(hit?.id || "").trim();
    const score = Number(hit?.semanticScore ?? 0);
    if (!id || seen.has(id) || !(score > 0)) continue;
    seen.add(id);
    admissions.push({ id, score, source: `${stage}:semantic` });
    if (admissions.length >= MAX_SEMANTIC_ADMISSIONS) break;
  }
  return admissions;
}

export interface MemoryRetrievalReceipt {
  schemaVersion: 1;
  query: string;
  providerId?: string;
  fingerprint?: string;
  semanticCoverage: "active" | "reduced" | "off";
  fallbackReason?: string;
  /** Machine-readable tag for `fallbackReason`; absent only when coverage is active. */
  fallbackKind?: "semantic-index-missing" | typeof SEMANTIC_LANE_ERROR_KIND;
  /** Live semantic-lane evidence behind `semanticCoverage`. */
  semantic?: SemanticLaneCounts;
  includePending: false;
  hits: SemanticMemoryHit[];
  serveIntent?: ServeIntent;
  throughBand?: ThroughBand;
  renderedBands?: ThroughBand[];
  /** Host label only — does not change ranking. */
  stage?: "lexical-indexer" | "routed-fusion" | "pooled-reindex";
  fusion?: "none" | "rrf-lexical-semantic";
  /** Shared candidate-pool state for this retrieve call (CSA2-style). */
  pool?: IndexPoolReceipt;
  /**
   * Sparse activation decision when a gate was supplied: which capsules the
   * task's declared B0 keys activated, and why each other candidate did not.
   */
  activation?: ActivationRouteReceipt;
}

export interface MemoryRetrievalResult {
  ids: string[];
  capsules: Capsule[];
  receipt: MemoryRetrievalReceipt;
}

export class MemoryRetrievalService {
  lexical(store: MemoryBackend, query: string, limit = 16): MemoryRetrievalResult {
    const lexical = listFieldCandidates(store, query, limit, { includePending: false });
    const hits = lexical.map((candidate) => ({
      id: candidate.id,
      fusedScore: candidate.sal,
      lexicalScore: candidate.sal,
      semanticScore: 0,
      bandScores: {},
      matchedBands: [],
    }));
    return {
      ids: hits.map((hit) => hit.id),
      capsules: hits.map((hit) => store.get(hit.id)).filter((capsule): capsule is Capsule => !!capsule && capsuleStatus(capsule) === "approved"),
      receipt: { schemaVersion: 1, query, semanticCoverage: "off", includePending: false, hits, stage: "lexical-indexer", fusion: "none" },
    };
  }

  async retrieve(opts: {
    store: MemoryBackend;
    projectRoot: string;
    query: string;
    embedding?: EmbeddingProvider;
    limit?: number;
    /** Run id — scopes the shared candidate pool to this run's later reads. */
    sessionId?: string;
  }): Promise<MemoryRetrievalResult> {
    const base = this.lexical(opts.store, opts.query, Math.max(16, opts.limit || 16));
    if (!opts.embedding?.healthy) {
      // Honest degraded receipt: name the provider (or its absence) AND the lane
      // counts, so "reduced" carries the same evidence shape as every other path.
      base.receipt.semanticCoverage = "reduced";
      base.receipt.fallbackReason = "no healthy embedding provider; lexical/structural retrieval active";
      base.receipt.semantic = {
        indexedVectors: 0,
        indexedCapsules: 0,
        eligibleCapsules: countEligibleCapsules(opts.store),
        semanticCandidates: 0,
      };
      return base;
    }
    const limit = Math.max(1, opts.limit || 16);
    const eligible = countEligibleCapsules(opts.store);
    const reuse = poolUsable(readIndexPool(opts.projectRoot), opts.store, opts.sessionId);
    const indexCandidateIds =
      reuse && eligible > INDEXER_POOL_LIMIT ? [...new Set([...reuse.ids, ...base.ids])] : null;
    try {
      let semantic = await rankCapsulesSemantically({
        store: opts.store,
        query: opts.query,
        provider: opts.embedding,
        includePending: false,
        limit,
        projectRoot: opts.projectRoot,
        ...(indexCandidateIds ? { capsuleIds: indexCandidateIds } : {}),
      });
      let rebuiltFull = false;
      if (indexCandidateIds && !semantic.ids.length) {
        // Reindex pass answered nothing — rebuild through one Full pass.
        semantic = await rankCapsulesSemantically({
          store: opts.store,
          query: opts.query,
          provider: opts.embedding,
          includePending: false,
          limit,
          projectRoot: opts.projectRoot,
        });
        rebuiltFull = true;
      }
      const lexicalScores = new Map(base.receipt.hits.map((hit) => [hit.id, hit.lexicalScore]));
      const semanticRank = new Map(semantic.ids.map((id, index) => [id, index + 1]));
      const lexicalRank = new Map(base.ids.map((id, index) => [id, index + 1]));
      const ids = [...new Set([...semantic.ids, ...base.ids])];
      const hits = ids.map((id) => {
        const lexicalScore = lexicalScores.get(id) || 0;
        const semanticScore = semantic.scores[id] || 0;
        const bandScores = semantic.bandScores[id] || {};
        const rrf = (1 / (60 + (semanticRank.get(id) || 1000))) + (1 / (60 + (lexicalRank.get(id) || 1000)));
        return {
          id,
          lexicalScore,
          semanticScore,
          fusedScore: rrf,
          bandScores,
          matchedBands: Object.entries(bandScores).filter(([, score]) => Number(score) > 0).map(([band]) => band as VectorPlane),
        };
      }).sort((left, right) => right.fusedScore - left.fusedScore || left.id.localeCompare(right.id)).slice(0, opts.limit || 16);
      let poolReceipt: IndexPoolReceipt;
      if (indexCandidateIds && reuse && !rebuiltFull) {
        poolReceipt = {
          mode: "reindex",
          size: reuse.ids.length,
          blocks: reuse.blocks,
          candidateScanned: eligible,
          reused: true,
          ageMs: reuse.ageMs,
          omitted: Math.max(0, eligible - indexCandidateIds.length),
        };
      } else {
        const deep = this.lexical(opts.store, opts.query, Math.max(INDEXER_POOL_LIMIT, limit));
        const selected = selectIndexPool(
          opts.store,
          deep.receipt.hits.map((hit) => ({ id: hit.id, sal: hit.lexicalScore })),
        );
        const poolIds = [...new Set([...selected.ids, ...semantic.ids])];
        writeIndexPool(opts.projectRoot, {
          schemaVersion: 1,
          builtAt: Date.now(),
          sessionId: opts.sessionId,
          ids: poolIds,
          blocks: selected.blocks,
        });
        poolReceipt = {
          mode: "full",
          size: poolIds.length,
          blocks: selected.blocks,
          candidateScanned: eligible,
          reused: false,
          rebuilt: rebuiltFull || undefined,
        };
      }
      appendIndexReceipt(opts.projectRoot, {
        schemaVersion: 1,
        kind: "retrieve",
        ts: Date.now(),
        runId: opts.sessionId || "",
        stage: poolReceipt.mode === "reindex" ? "pooled-reindex" : "routed-fusion",
        query: { length: opts.query.length, fp: queryFingerprint(opts.query) },
        eligible,
        pool: poolReceipt,
        topIds: hits.slice(0, 8).map((hit) => hit.id),
      });
      // The lane reads cached vectors only; these numbers are what it found.
      // Zero vectors (or zero candidates) means this call's coverage is reduced,
      // whatever the provider's health says.
      const semanticCounts: SemanticLaneCounts = {
        indexedVectors: Math.max(0, Number(semantic.indexedVectors) || 0),
        indexedCapsules: Math.max(0, Number(semantic.indexedCapsules) || 0),
        eligibleCapsules: eligible,
        semanticCandidates: semantic.ids.length,
      };
      // "active" requires BOTH: an indexed fingerprint and candidates the lane
      // actually contributed. Ranking order is untouched by any of this.
      const laneActive = semanticCounts.indexedVectors > 0 && semanticCounts.semanticCandidates > 0;
      const indexEmpty = semanticCounts.indexedVectors === 0 && semanticCounts.eligibleCapsules > 0;
      return {
        ids: hits.map((hit) => hit.id),
        capsules: hits.map((hit) => opts.store.get(hit.id)).filter((capsule): capsule is Capsule => !!capsule && capsuleStatus(capsule) === "approved"),
        receipt: {
          schemaVersion: 1,
          query: opts.query,
          providerId: semantic.providerId,
          fingerprint: semantic.fingerprint,
          semanticCoverage: laneActive ? "active" : "reduced",
          fallbackReason: laneActive
            ? undefined
            : indexEmpty
              ? `semantic index empty for this fingerprint — memory_reindex has not run (${semanticCounts.indexedVectors} indexed vectors for ${semanticCounts.eligibleCapsules} eligible capsules)`
              : semanticCounts.eligibleCapsules === 0
                ? "no eligible capsules for this fingerprint; lexical/structural retrieval active"
                : "semantic lane ranked no candidate above zero similarity for this query. Run memory_reindex for this fingerprint to refresh the index",
          fallbackKind: laneActive ? undefined : "semantic-index-missing",
          semantic: semanticCounts,
          includePending: false,
          hits,
          stage: poolReceipt.mode === "reindex" ? "pooled-reindex" : "routed-fusion",
          fusion: "rrf-lexical-semantic",
          pool: poolReceipt,
        },
      };
    } catch (error) {
      base.receipt.semanticCoverage = "reduced";
      base.receipt.fallbackReason = error instanceof Error ? error.message : String(error);
      base.receipt.fallbackKind = SEMANTIC_LANE_ERROR_KIND;
      base.receipt.semantic = {
        indexedVectors: 0,
        indexedCapsules: 0,
        eligibleCapsules: countEligibleCapsules(opts.store),
        semanticCandidates: 0,
      };
      return base;
    }
  }

  serve(store: MemoryBackend, query: string, retrieval: MemoryRetrievalResult, opts: {
    tokenBudget: number;
    serveIntent: ServeIntent;
    throughBand?: ThroughBand;
    preferOrder?: string[];
    depthHint?: number;
    maxLayerCap?: number;
    /**
     * Sparse activation gate (memory/activation.ts). Supplying it is what makes
     * this serve sparse; omitting it leaves the ranked path untouched.
     */
    activation?: ServeActivationInput;
    /** When set, a best-effort serve receipt is appended. */
    projectRoot?: string;
    sessionId?: string;
  }): { field: ServedField; receipt: MemoryRetrievalReceipt } {
    const field = serveField(store, query, {
      tokenBudget: opts.tokenBudget,
      serveIntent: opts.serveIntent,
      throughBand: opts.throughBand,
      depthHint: opts.depthHint,
      maxLayerCap: opts.maxLayerCap,
      includePending: false,
      preferOrder: opts.preferOrder ?? retrieval.ids,
      ...(opts.activation
        ? {
            activation:
              "route" in opts.activation && opts.activation.route
                ? // A gate decision the caller already made: the heads have run, so there is
                  // nothing left for this service to feed and the route's own receipt says so.
                  opts.activation
                : {
                    ...opts.activation,
                    // THE SEMANTIC HEAD, FED FROM HERE. This service is the only place that
                    // holds the lane's own similarity — the activation router performs no
                    // embedding and must not. `preferOrder` reorders what the gate already
                    // admitted; these ids can PUT a capsule in front of the cap that no
                    // declared key matched, which is what a paraphrase task needs.
                    semanticAdmissions: semanticAdmissionsFrom(retrieval),
                  },
          }
        : {}),
    });
    const rendered = [...new Set(field.served.flatMap((node) => node.renderedBands))];
    if (opts.projectRoot) {
      appendIndexReceipt(opts.projectRoot, {
        schemaVersion: 1,
        kind: "serve",
        ts: Date.now(),
        runId: opts.sessionId || "",
        stage: retrieval.receipt.stage,
        serveIntent: opts.serveIntent,
        throughBand: field.served[0]?.throughBand || opts.throughBand,
        renderedBands: rendered,
        served: field.served.map((node) => ({ id: node.id, depth: node.depth })),
        suppressed: field.suppressed.length,
        chars: field.text.length,
        pool: retrieval.receipt.pool,
      });
      // P0 exposure telemetry: serve counts + the starvation denominator.
      // Additive and best-effort; nothing in this path reads it back.
      try {
        recordCapsuleExposure(opts.projectRoot, {
          eligible: store.all().filter((capsule) => capsuleStatus(capsule) === "approved").length,
          servedIds: field.served.map((node) => node.id),
          intent: opts.serveIntent,
        });
      } catch {
        // Exposure telemetry must never affect a serve.
      }
    }
    return {
      field,
      receipt: {
        ...retrieval.receipt,
        serveIntent: opts.serveIntent,
        throughBand: field.served[0]?.throughBand || opts.throughBand,
        renderedBands: rendered,
        ...(field.activation ? { activation: field.activation.receipt } : {}),
      },
    };
  }
}

export const memoryRetrievalService = new MemoryRetrievalService();

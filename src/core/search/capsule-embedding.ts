import { capsuleStatus, type Capsule } from "../memory/capsule";
import { capsulePlaneContent } from "../memory/capsule-planes";
import type { MemoryBackend } from "../memory/store";
import type { EmbeddingProvider, VectorPlane } from "./hybrid";
import { MemoryVectorIndex, type MemoryVectorScope } from "./memory-vector-index";

export interface CapsuleSemanticRanking {
  ids: string[];
  scores: Record<string, number>;
  bandScores: Record<string, Partial<Record<VectorPlane, number>>>;
  providerId: string;
  fingerprint: string;
  indexedCapsules: number;
  indexedVectors: number;
}

export const CAPSULE_VECTOR_PLANES: Array<{
  id: VectorPlane;
  weight: number;
  text: (capsule: Capsule) => string;
}> = [
  {
    id: "capsule",
    weight: 1,
    text: (capsule) => [
      capsule.title,
      `B0 ${capsule.trigger}`,
      `B1 ${capsule.essence}`,
      `B2 ${capsule.procedure}`,
      `B3 ${capsule.experience}`,
      `E ${capsule.evidence}`,
      ...(capsule.exactAtoms || []).map((atom) => `${atom.kind}: ${atom.value}`),
    ].filter(Boolean).join("\n"),
  },
  { id: "B0", weight: 1, text: (capsule) => capsule.trigger },
  { id: "B1", weight: 1, text: (capsule) => capsule.essence },
  { id: "B2", weight: 0.82, text: (capsule) => capsule.procedure },
  { id: "B3", weight: 0.74, text: (capsule) => capsule.experience },
  {
    id: "E",
    weight: 0.58,
    text: (capsule) => [
      capsule.evidence,
      ...(capsule.exactAtoms || []).map((atom) => `${atom.kind}: ${atom.value}`),
    ].filter(Boolean).join("\n"),
  },
  {
    id: "metadata",
    weight: 0.9,
    text: (capsule) => [capsule.title, capsule.kind, capsule.sourceSchema, capsule.role]
      .filter(Boolean)
      .join("\n"),
  },
];

export function cosineSimilarity(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length) return 0;
  const size = left.length;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < size; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] ** 2;
    rightNorm += right[index] ** 2;
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

export function capsulePlaneText(capsule: Capsule, plane: VectorPlane): string {
  return capsulePlaneContent(capsule, plane).trim();
}

/**
 * Rank capsules without flattening their holographic bands into one blob.
 * Every plane is embedded independently so a procedure match cannot erase a
 * contradictory calibration or a precise activation match. Embeddings only
 * propose candidates; the model selector and normal serve graph remain the
 * semantic/relationship owners.
 */
/**
 * Ensure every eligible capsule plane has a current vector. Querying never
 * embeds documents; missing vectors are an indexing gap.
 */
export async function indexCapsuleVectors(opts: {
  store: MemoryBackend;
  provider: EmbeddingProvider;
  includePending?: boolean;
  includeFailures?: boolean;
  projectRoot?: string;
  scopeOverride?: MemoryVectorScope;
  capsuleIds?: Iterable<string>;
  signal?: AbortSignal;
}): Promise<{ indexedCapsules: number; indexedVectors: number; fingerprint: string; providerId: string }> {
  const capsuleIds = opts.capsuleIds ? new Set([...opts.capsuleIds].map(String)) : null;
  const capsules = opts.store
    .all()
    .filter((capsule) => {
      if (capsuleIds && !capsuleIds.has(capsule.id)) return false;
      const status = capsuleStatus(capsule);
      if (status === "rejected") return false;
      if (status === "pending" && !opts.includePending) return false;
      if (capsule.kind === "failure" && !opts.includeFailures) return false;
      return true;
    });
  if (!opts.provider.healthy || !capsules.length) {
    return { indexedCapsules: 0, indexedVectors: 0, fingerprint: opts.provider.id, providerId: opts.provider.id };
  }
  const fingerprint = opts.provider.fingerprint ? await opts.provider.fingerprint() : opts.provider.id;
  const scopeOf = (id: string): MemoryVectorScope => {
    if (opts.scopeOverride) return opts.scopeOverride;
    const scoped = opts.store as MemoryBackend & { scopeOf?: (capsuleId: string) => MemoryVectorScope | null };
    return scoped.scopeOf?.(id) || "project";
  };
  let indexedVectors = 0;
  for (const plane of CAPSULE_VECTOR_PLANES) {
    if (opts.signal?.aborted) throw opts.signal.reason;
    const missing: Array<{ text: string; capsuleId: string; scope: MemoryVectorScope; hash: string; cache?: MemoryVectorIndex }> = [];
    for (const capsule of capsules) {
      const text = capsulePlaneText(capsule, plane.id);
      if (!text) continue;
      indexedVectors += 1;
      const scope = scopeOf(capsule.id);
      const hash = MemoryVectorIndex.contentHash(text);
      const cache = opts.projectRoot ? MemoryVectorIndex.open(opts.projectRoot, scope) : undefined;
      if (cache?.get(scope, capsule.id, plane.id, hash, fingerprint)) continue;
      missing.push({ text, capsuleId: capsule.id, scope, hash, cache });
    }
    if (!missing.length) continue;
    const embedded = await opts.provider.embed(missing.map((entry) => entry.text), plane.id, "document");
    missing.forEach((entry, index) => {
      const vector = embedded[index] || [];
      if (vector.length) entry.cache?.put({
        scope: entry.scope, capsuleId: entry.capsuleId, band: plane.id, contentHash: entry.hash,
        fingerprint, dimension: vector.length, vector, indexedAt: Date.now(),
      });
    });
    for (const cache of new Set(missing.map((entry) => entry.cache).filter((item): item is MemoryVectorIndex => !!item))) cache.flush();
  }
  return { indexedCapsules: capsules.length, indexedVectors, fingerprint, providerId: opts.provider.id };
}

export async function rankCapsulesSemantically(opts: {
  store: MemoryBackend;
  query: string;
  provider: EmbeddingProvider;
  includePending?: boolean;
  includeFailures?: boolean;
  limit?: number;
  projectRoot?: string;
  scopeOverride?: MemoryVectorScope;
  maxCandidates?: number;
  capsuleIds?: Iterable<string>;
  signal?: AbortSignal;
}): Promise<CapsuleSemanticRanking> {
  const query = String(opts.query || "").trim();
  if (opts.signal?.aborted) throw opts.signal.reason;
  if (!query || !opts.provider.healthy) {
    return { ids: [], scores: {}, bandScores: {}, providerId: opts.provider.id, fingerprint: opts.provider.id, indexedCapsules: 0, indexedVectors: 0 };
  }
  const capsuleIds = opts.capsuleIds ? new Set([...opts.capsuleIds].map(String)) : null;
  const eligible = new Map(opts.store.all().flatMap((capsule) => {
    if (capsuleIds && !capsuleIds.has(capsule.id)) return [];
    const status = capsuleStatus(capsule);
    if (status === "rejected") return [];
    if (status === "pending" && !opts.includePending) return [];
    if (capsule.kind === "failure" && !opts.includeFailures) return [];
    return [[capsule.id, capsule] as const];
  }));
  const fingerprint = opts.provider.fingerprint ? await opts.provider.fingerprint() : opts.provider.id;
  const scopeOf = (id: string): MemoryVectorScope => {
    if (opts.scopeOverride) return opts.scopeOverride;
    const scoped = opts.store as MemoryBackend & { scopeOf?: (capsuleId: string) => MemoryVectorScope | null };
    return scoped.scopeOf?.(id) || "project";
  };
  const totals = new Map<string, { score: number; weight: number; peak: number }>();
  const bandScores: Record<string, Partial<Record<VectorPlane, number>>> = {};
  let queryVector: number[] | undefined;
  let indexedVectors = 0;
  const reuseQuery = opts.provider.queryEmbeddingReusableAcrossPlanes === true;
  for (const plane of CAPSULE_VECTOR_PLANES) {
    if (opts.signal?.aborted) throw opts.signal.reason;
    if (!reuseQuery || !queryVector) {
      const [next] = await opts.provider.embed([query], plane.id, "query");
      queryVector = next;
    }
    const scopes = opts.scopeOverride ? [opts.scopeOverride] : [...new Set([...eligible.keys()].map((id) => scopeOf(id)))];
    for (const scope of scopes) {
      const cache = opts.projectRoot ? MemoryVectorIndex.open(opts.projectRoot, scope) : undefined;
      const rows = cache?.listPlane(scope, plane.id, fingerprint) || [];
      indexedVectors += rows.length;
      for (const row of rows) {
        if (!eligible.has(row.capsuleId)) continue;
        const similarity = Math.max(0, cosineSimilarity(queryVector || [], row.vector));
        (bandScores[row.capsuleId] ||= {})[plane.id] = similarity;
        const current = totals.get(row.capsuleId) || { score: 0, weight: 0, peak: 0 };
        current.score += similarity * plane.weight;
        current.weight += plane.weight;
        current.peak = Math.max(current.peak, similarity);
        totals.set(row.capsuleId, current);
      }
    }
  }

  const ranked = [...totals.entries()]
    .map(([id, total]) => {
      const mean = total.weight ? total.score / total.weight : 0;
      const score = Math.max(mean, total.peak * 0.92);
      return { id, score };
    })
    .filter((entry) => Number.isFinite(entry.score) && entry.score > 0)
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .slice(0, Math.max(1, Math.min(32, opts.limit ?? 16)));
  return {
    ids: ranked.map((entry) => entry.id),
    scores: Object.fromEntries(ranked.map((entry) => [entry.id, entry.score])),
    bandScores,
    providerId: opts.provider.id,
    fingerprint,
    indexedCapsules: totals.size,
    indexedVectors,
  };
}

/** Compare chosen whole/band planes using the configured embedding transport.
 * Similarity proposes a candidate only; a semantic judge or user still owns
 * the typed meaning relation. */
export async function compareCapsulePlanes(opts: {
  left: Capsule;
  leftPlane: VectorPlane;
  right: Capsule;
  rightPlane: VectorPlane;
  provider: EmbeddingProvider;
  projectRoot?: string;
  leftScope?: MemoryVectorScope;
  rightScope?: MemoryVectorScope;
}): Promise<{ similarity: number; providerId: string; fingerprint: string }> {
  const left = capsulePlaneText(opts.left, opts.leftPlane);
  const right = capsulePlaneText(opts.right, opts.rightPlane);
  if (!left || !right) throw new Error(`cannot embed an empty ${!left ? opts.leftPlane : opts.rightPlane} plane`);
  const fingerprint = opts.provider.fingerprint ? await opts.provider.fingerprint() : opts.provider.id;
  const get = async (capsule: Capsule, plane: VectorPlane, text: string, scope: MemoryVectorScope) => {
    const index = opts.projectRoot ? MemoryVectorIndex.open(opts.projectRoot, scope) : undefined;
    const hash = MemoryVectorIndex.contentHash(text);
    const prior = index?.get(scope, capsule.id, plane, hash, fingerprint);
    if (prior) return prior;
    const [vector] = await opts.provider.embed([text], plane, "document");
    if (!vector?.length || vector.some(value => !Number.isFinite(value)) || !vector.some(value => value !== 0)) throw new Error("invalid embedding vector; mapping deferred");
    index?.put({ scope, capsuleId: capsule.id, band: plane, contentHash: hash, fingerprint, dimension: vector.length, vector, indexedAt: Date.now() });
    index?.flush();
    return vector;
  };
  const vectors = [await get(opts.left, opts.leftPlane, left, opts.leftScope || "project"), await get(opts.right, opts.rightPlane, right, opts.rightScope || "project")];
  return {
    similarity: cosineSimilarity(vectors[0] || [], vectors[1] || []),
    providerId: opts.provider.id,
    fingerprint,
  };
}

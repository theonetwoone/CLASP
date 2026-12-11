/**
 * Semantic-coverage honesty: a healthy embedding provider is not coverage.
 *
 * The semantic lane only READS pre-computed vectors from
 * `.clasp/cache/memory-vectors.sqlite` (`rankCapsulesSemantically`), and the only
 * writer is the manual `memoryReindex`. Before this fix `retrieve()` set
 * `semanticCoverage: "active"` whenever the provider was healthy and nothing
 * threw, so the read path reported full semantic fusion while contributing zero
 * candidates — exactly the state after any approval (new capsule, no vector row)
 * or any embedding-fingerprint change (rows are keyed by fingerprint).
 *
 * These checks pin the honest receipt and the printed `memory_read` header to the
 * same evidence: indexed vectors for the fingerprint, eligible capsules, and the
 * candidates the lane actually contributed.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { Capsule } from "../core/memory/capsule";
import type { EmbeddingProvider } from "../core/search/hybrid";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

/** One probe context: a throwaway root, a store with fixed approved capsules, a provider stub. */
interface CoverageProbe {
  root: string;
  store: import("../core/memory/store").CapsuleStore;
  provider: EmbeddingProvider;
  /** Document-plane embeddings requested — the read path must never add any. */
  documentEmbeds: () => number;
  queryEmbeds: () => number;
}
function fixtureCapsule(
  partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">,
): Capsule {
  const now = Date.now();
  return {
    procedure: "",
    context: "",
    experience: "",
    evidence: "",
    baseDependencies: [],
    relatedIds: [],
    confidence: 0.6,
    uses: 0,
    wins: 0,
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

/** Two approved capsules whose every plane carries text, so indexing produces vectors. */
function approvedCapsules(): Capsule[] {
  return [
    fixtureCapsule({
      id: "cap_sem_cov_alpha",
      kind: "memory",
      title: "semantic coverage alpha",
      trigger: "when checking whether the semantic lane carried evidence",
      essence: "coverage claims must name the vectors they ranked",
      procedure: "read the receipt counts before trusting the header",
      experience: "an empty index still printed active before this fix",
      evidence: "receipt: semantic lane counts indexed 0 vectors",
      status: "approved",
    }),
    fixtureCapsule({
      id: "cap_sem_cov_beta",
      kind: "memory",
      title: "semantic coverage beta",
      trigger: "when a provider is healthy but no vector row exists",
      essence: "provider health is not index coverage",
      procedure: "index the fingerprint, then re-read the receipt",
      experience: "fingerprint-keyed rows go stale on model change",
      evidence: "receipt: semantic candidates 0 after approval",
      status: "approved",
    }),
  ];
}

const FINGERPRINT = "fp-semantic-coverage";

async function probe(root: string, healthy: boolean): Promise<CoverageProbe> {
  const { CapsuleStore } = await import("../core/memory/store");
  const store = new CapsuleStore(root, { file: path.join(root, "memory.json") });
  for (const capsule of approvedCapsules()) store.putById(capsule);
  let documents = 0;
  let queries = 0;
  const provider: EmbeddingProvider = {
    id: "stub-semantic-coverage",
    healthy,
    // One query embedding answers every plane: cheaper, same coverage semantics.
    queryEmbeddingReusableAcrossPlanes: true,
    fingerprint: async () => FINGERPRINT,
    embed: async (texts, _plane, role) => {
      if (role === "query") {
        queries += texts.length;
        return texts.map(() => [1, 0, 0]);
      }
      documents += texts.length;
      return texts.map((text) => (text.includes("alpha") ? [1, 0, 0] : [0, 1, 0]));
    },
  };
  return { root, store, provider, documentEmbeds: () => documents, queryEmbeds: () => queries };
}

/**
 * Standalone semantic-coverage checks (semantic lane honesty).
 *
 * Caller supplies the assertion sink so this module never imports smoke4.
 */
export async function runSemanticCoverageCheck(checkFn: CheckFn): Promise<void> {
  // Never a silent no-op sink: a caller that forgets the reporter still gets
  // every assertion printed instead of an all-green empty run.
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };
  const { bootSqlJs } = await import("../core/sqljs");
  const { pruneMemoryStores, CapsuleStore } = await import("../core/memory/store");
  const { pruneMemoryVectorIndexes } = await import("../core/search/memory-vector-index");
  const { indexCapsuleVectors } = await import("../core/search/capsule-embedding");
  const { describeSemanticCoverage, formatSemanticCounts, memoryRetrievalService } =
    await import("../core/memory/retrieval-service");
  const { registerMemoryTools } = await import("../core/tools/memory");
  const { Registry } = await import("../core/tools/registry");
  const { CheckpointStore } = await import("../core/tools/checkpoints");

  await bootSqlJs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-semantic-coverage-"));
  const missingProviderRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-semantic-coverage-noprov-"));
  const QUERY = "how many vectors did the semantic lane actually rank";
  try {
    const healthy = await probe(root, true);
    check("a healthy stub embedding provider is available for the coverage probe", healthy.provider.healthy === true);

    // --- (a) approved capsules, EMPTY vector index ---------------------------
    const empty = await memoryRetrievalService.retrieve({
      store: healthy.store,
      projectRoot: root,
      query: QUERY,
      embedding: healthy.provider,
      limit: 16,
      sessionId: "semantic-coverage-empty",
    });
    const emptyCounts = empty.receipt.semantic;
    const emptyReason = String(empty.receipt.fallbackReason || "");
    check(
      "an empty vector index for the fingerprint reports reduced coverage, not active",
      empty.receipt.semanticCoverage === "reduced",
      JSON.stringify({ semanticCoverage: empty.receipt.semanticCoverage, reason: emptyReason, counts: emptyCounts }),
    );
    check(
      "the reduced reason names the missing index and memory_reindex",
      /semantic index empty/i.test(emptyReason) && /memory_reindex/.test(emptyReason),
      emptyReason || "<no fallbackReason>",
    );
    check(
      "the reduced receipt carries zero indexed vectors with eligible capsules present",
      emptyCounts?.indexedVectors === 0 &&
        emptyCounts?.semanticCandidates === 0 &&
        emptyCounts?.eligibleCapsules === 2,
      JSON.stringify(emptyCounts),
    );

    // --- printed header must agree with the receipt --------------------------
    const emptyRegistry = new Registry();
    registerMemoryTools(emptyRegistry, healthy.store, { getEmbeddingProvider: () => healthy.provider });
    const emptyCtx = {
      root,
      runId: "semantic-coverage-empty",
      approval: async () => "allow" as const,
      checkpoints: new CheckpointStore(root),
    };
    const emptyRead = await emptyRegistry.dispatch("memory_read", { query: QUERY, intent: "perform" }, emptyCtx);
    const emptyOutput = String(emptyRead.output || "");
    check(
      "memory_read never claims active coverage when the lane contributed nothing",
      emptyRead.ok === true && /^semantic coverage: reduced\b/m.test(emptyOutput) && !/semantic coverage: active/.test(emptyOutput),
      emptyOutput.split("\n").slice(0, 3).join(" | "),
    );
    check(
      "memory_read names the missing index and prints the live lane counts",
      /memory_reindex has not run/.test(emptyOutput) &&
        /semantic lane counts: indexed 0 vectors\/0 capsules, eligible 2, semantic candidates 0/.test(emptyOutput),
      emptyOutput.split("\n").slice(0, 2).join(" | "),
    );
    check(
      "the read path adds no document embeddings (no model call, no new latency)",
      healthy.documentEmbeds() === 0 && healthy.queryEmbeds() > 0,
      JSON.stringify({ documentEmbeds: healthy.documentEmbeds(), queryEmbeds: healthy.queryEmbeds() }),
    );

    // --- (b) after indexing vectors for that fingerprint ---------------------
    const indexed = await indexCapsuleVectors({
      store: healthy.store,
      provider: healthy.provider,
      projectRoot: root,
    });
    check(
      "indexing the fingerprint writes vectors for both approved capsules",
      indexed.indexedVectors > 0 && indexed.fingerprint === FINGERPRINT,
      JSON.stringify(indexed),
    );
    healthy.documentEmbeds(); // not reset: the read assertions below own the counter
    const beforeReadDocuments = healthy.documentEmbeds();

    const covered = await memoryRetrievalService.retrieve({
      store: healthy.store,
      projectRoot: root,
      query: QUERY,
      embedding: healthy.provider,
      limit: 16,
      sessionId: "semantic-coverage-indexed",
    });
    const coveredCounts = covered.receipt.semantic;
    check(
      "an indexed fingerprint with semantic candidates reports active coverage",
      covered.receipt.semanticCoverage === "active" && !covered.receipt.fallbackReason,
      JSON.stringify({ semanticCoverage: covered.receipt.semanticCoverage, reason: covered.receipt.fallbackReason, counts: coveredCounts }),
    );
    check(
      "the active receipt counts are non-zero (indexed / eligible / semantic candidates)",
      (coveredCounts?.indexedVectors ?? 0) > 0 &&
        (coveredCounts?.indexedCapsules ?? 0) > 0 &&
        coveredCounts?.eligibleCapsules === 2 &&
        (coveredCounts?.semanticCandidates ?? 0) > 0,
      JSON.stringify(coveredCounts),
    );
    check(
      "the semantic lane really contributed the candidates it counts",
      covered.receipt.hits.some((hit) => hit.semanticScore > 0 && hit.matchedBands.length > 0) &&
        coveredCounts?.semanticCandidates === covered.receipt.hits.filter((hit) => hit.semanticScore > 0).length,
      JSON.stringify(covered.receipt.hits.map((hit) => ({ id: hit.id, sem: hit.semanticScore, bands: hit.matchedBands }))),
    );
    const coveredRegistry = new Registry();
    registerMemoryTools(coveredRegistry, healthy.store, { getEmbeddingProvider: () => healthy.provider });
    const coveredRead = await coveredRegistry.dispatch(
      "memory_read",
      { query: QUERY, intent: "perform" },
      { ...emptyCtx, runId: "semantic-coverage-indexed" },
    );
    const coveredOutput = String(coveredRead.output || "");
    check(
      "memory_read prints active coverage exactly when the receipt says active",
      coveredRead.ok === true &&
        coveredOutput.startsWith(`semantic coverage: ${describeSemanticCoverage(covered.receipt)}`) &&
        /semantic coverage: active \(stub-semantic-coverage;/.test(coveredOutput),
      coveredOutput.split("\n").slice(0, 3).join(" | "),
    );
    check(
      "the printed counts line matches the receipt data field by field",
      coveredOutput.includes(formatSemanticCounts(coveredCounts)) &&
        coveredOutput.includes(
          `semantic lane counts: indexed ${coveredCounts?.indexedVectors} vectors/${coveredCounts?.indexedCapsules} capsules, eligible ${coveredCounts?.eligibleCapsules}, semantic candidates ${coveredCounts?.semanticCandidates}`,
        ),
      coveredOutput.split("\n").slice(0, 2).join(" | "),
    );
    check(
      "reading an indexed corpus still embeds no documents",
      healthy.documentEmbeds() === beforeReadDocuments,
      JSON.stringify({ before: beforeReadDocuments, after: healthy.documentEmbeds() }),
    );

    // --- (b2) the pooled-reindex read path (later reads in a run) ------------
    // Production reuses the persisted index pool once more than INDEXER_POOL_LIMIT
    // capsules are eligible, restricting the semantic lane to that pool. Those
    // counts must stay honest on that path too.
    const bulkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-semantic-coverage-bulk-"));
    const bulkStore = new CapsuleStore(bulkRoot, { file: path.join(bulkRoot, "memory.json") });
    for (let index = 0; index < 140; index += 1) {
      bulkStore.putById(fixtureCapsule({
        id: `cap_sem_cov_bulk_${String(index).padStart(3, "0")}`,
        kind: "memory",
        title: `bulk semantic coverage ${index}`,
        trigger: `recall cue about the semantic lane coverage ${index}`,
        essence: "bulk filler essence for the pooled reindex path",
        procedure: "step",
        experience: "note",
        evidence: "evidence",
        status: "approved",
      }));
    }
    const bulkProvider: EmbeddingProvider = {
      id: "stub-semantic-coverage-bulk",
      healthy: true,
      queryEmbeddingReusableAcrossPlanes: true,
      fingerprint: async () => "fp-semantic-coverage-bulk",
      embed: async (texts, _plane, role) =>
        texts.map((text) => (role === "query" ? [1, 0, 0] : text.includes("semantic lane coverage") ? [1, 0, 0] : [0, 1, 0])),
    };
    const bulkQuery = "recall cue about the semantic lane coverage";
    const bulkFirst = await memoryRetrievalService.retrieve({
      store: bulkStore,
      projectRoot: bulkRoot,
      query: bulkQuery,
      embedding: bulkProvider,
      limit: 16,
      sessionId: "semantic-coverage-bulk",
    });
    const bulkSecond = await memoryRetrievalService.retrieve({
      store: bulkStore,
      projectRoot: bulkRoot,
      query: bulkQuery,
      embedding: bulkProvider,
      limit: 16,
      sessionId: "semantic-coverage-bulk",
    });
    check(
      "an unindexed bulk store reports reduced on the pooled-reindex read path too",
      bulkFirst.receipt.pool?.mode === "full" &&
        bulkFirst.receipt.pool?.size === 128 &&
        // An empty semantic lane makes the pooled pass answer nothing, so the
        // second read rebuilds through one Full pass instead of claiming reindex.
        (bulkSecond.receipt.pool?.mode === "reindex" || bulkSecond.receipt.pool?.rebuilt === true) &&
        bulkSecond.receipt.semanticCoverage === "reduced" &&
        /semantic index empty/.test(String(bulkSecond.receipt.fallbackReason || "")) &&
        bulkSecond.receipt.semantic?.indexedVectors === 0 &&
        (bulkSecond.receipt.semantic?.eligibleCapsules ?? 0) > 128,
      JSON.stringify({
        poolModes: [bulkFirst.receipt.pool?.mode, bulkSecond.receipt.pool?.mode],
        rebuilt: bulkSecond.receipt.pool?.rebuilt,
        semanticCoverage: bulkSecond.receipt.semanticCoverage,
        reason: bulkSecond.receipt.fallbackReason,
        counts: bulkSecond.receipt.semantic,
      }),
    );
    const bulkIndexed = await indexCapsuleVectors({ store: bulkStore, provider: bulkProvider, projectRoot: bulkRoot });
    const bulkThird = await memoryRetrievalService.retrieve({
      store: bulkStore,
      projectRoot: bulkRoot,
      query: bulkQuery,
      embedding: bulkProvider,
      limit: 16,
      sessionId: "semantic-coverage-bulk",
    });
    check(
      "the pooled-reindex read path reports active with real counts once the pool has vectors",
      bulkIndexed.indexedVectors > 0 &&
        bulkThird.receipt.pool?.mode === "reindex" &&
        bulkThird.receipt.pool.reused === true &&
        bulkThird.receipt.semanticCoverage === "active" &&
        (bulkThird.receipt.semantic?.semanticCandidates ?? 0) > 0 &&
        (bulkThird.receipt.semantic?.indexedVectors ?? 0) > 0,
      JSON.stringify({ indexed: bulkIndexed.indexedVectors, pool: bulkThird.receipt.pool, counts: bulkThird.receipt.semantic }),
    );
    fs.rmSync(bulkRoot, { recursive: true, force: true });

    // --- (c) regression guard: unhealthy provider keeps its honest reason ----
    const unhealthy = await probe(fs.mkdtempSync(path.join(os.tmpdir(), "clasp-semantic-coverage-unhealthy-")), false);
    const degraded = await memoryRetrievalService.retrieve({
      store: unhealthy.store,
      projectRoot: unhealthy.root,
      query: QUERY,
      embedding: unhealthy.provider,
      limit: 16,
      sessionId: "semantic-coverage-unhealthy",
    });
    const degradedReason = String(degraded.receipt.fallbackReason || "");
    check(
      "an unhealthy provider still reports reduced with the provider reason",
      degraded.receipt.semanticCoverage === "reduced" &&
        /no healthy embedding provider/.test(degradedReason) &&
        !/semantic index empty/.test(degradedReason) &&
        degraded.receipt.semantic?.eligibleCapsules === 2 &&
        degraded.receipt.semantic?.indexedVectors === 0,
      JSON.stringify({ semanticCoverage: degraded.receipt.semanticCoverage, reason: degradedReason, counts: degraded.receipt.semantic }),
    );

    // --- (c2) absent provider (undefined) keeps its honest reason ------------
    const absentStore = new CapsuleStore(missingProviderRoot, { file: path.join(missingProviderRoot, "memory.json") });
    for (const capsule of approvedCapsules()) absentStore.putById(capsule);
    const absent = await memoryRetrievalService.retrieve({
      store: absentStore,
      projectRoot: missingProviderRoot,
      query: QUERY,
      limit: 16,
      sessionId: "semantic-coverage-absent",
    });
    check(
      "an absent provider (undefined) reports reduced with the provider reason",
      absent.receipt.semanticCoverage === "reduced" &&
        /no healthy embedding provider/.test(String(absent.receipt.fallbackReason || "")) &&
        describeSemanticCoverage(absent.receipt).startsWith("reduced — no healthy embedding provider"),
      JSON.stringify({ semanticCoverage: absent.receipt.semanticCoverage, reason: absent.receipt.fallbackReason }),
    );

    // --- (d) the counts live in the receipt data -----------------------------
    check(
      "the receipt data carries indexed / eligible / semantic-candidate counts as numbers",
      typeof coveredCounts?.indexedVectors === "number" &&
        typeof coveredCounts?.indexedCapsules === "number" &&
        typeof coveredCounts?.eligibleCapsules === "number" &&
        typeof coveredCounts?.semanticCandidates === "number" &&
        typeof emptyRead.data === "object" &&
        emptyRead.data !== null &&
        (emptyRead.data as { semantic?: { indexedVectors?: unknown } }).semantic?.indexedVectors === 0 &&
        (emptyRead.data as { retrievalReceipt?: { semantic?: { eligibleCapsules?: unknown } } }).retrievalReceipt?.semantic
          ?.eligibleCapsules === 2,
      JSON.stringify({
        receipt: coveredCounts,
        data: (emptyRead.data as { semantic?: unknown } | undefined)?.semantic,
      }),
    );

    fs.rmSync(unhealthy.root, { recursive: true, force: true });
  } finally {
    pruneMemoryStores([]);
    pruneMemoryVectorIndexes([]);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(missingProviderRoot, { recursive: true, force: true });
  }
}

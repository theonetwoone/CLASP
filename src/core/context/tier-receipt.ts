/**
 * TIER RECEIPT — what the tiered pass actually did, with the numbers it measured.
 *
 * Owner's standing rule: no unproven claim. Every field here is either MEASURED in
 * the pass that produced it or explicitly marked unknown/absent. Nothing in this
 * file computes a rate it did not observe:
 *   - `cold.reconstruction.rate` is `"unknown"` when nothing was evicted;
 *   - `indexer.costRatio` is `"unknown"` when the corpus or the query was empty;
 *   - a key or tier that was not exercised is ABSENT rather than reported as zero
 *     work done.
 */
import type { ColdIndexReceipt, ColdReconstructionReport, ColdEvictionReason } from "./cold-index";
import type { SinkCarrier, SinkKind } from "./sink-set";
import type { SharedWarmReceipt } from "./shared-warm";
import type { IndexLevelCost } from "./block-indexer";

export interface TierEvictionReceipt {
  sourceId: string;
  messageIndex: number;
  role: string;
  tool?: string;
  chars: number;
  reason: ColdEvictionReason;
  anchorKinds: string[];
  anchorPaths: string[];
  entryIds: string[];
}

export interface CompactionTierReceipt {
  hot: {
    tailMessages: number;
    defaultTailMessages: number;
    tuned: boolean;
    /** Pre-compaction message indexes that stayed verbatim as the hot window. */
    tailIndexes: number[];
  };
  warm: {
    capsules: number;
    artifactChars: number;
    shared?: SharedWarmReceipt;
  };
  cold?: {
    index: ColdIndexReceipt;
    reconstruction: ColdReconstructionReport;
    /**
     * Whether the index outlives this process. `false` (or absent, for a pass with no project root)
     * means the eviction is reversible for THIS run only — the receipt must not imply otherwise,
     * because "zero lost anchors" across a restart is exactly what the cold tier is for.
     */
    persisted?: boolean;
    indexPath?: string;
    indexBytes?: number;
    persistNote?: string;
  };
  sink: {
    labels: string[];
    kinds: SinkKind[];
    carriers: SinkCarrier[];
    exemptMessages: number;
    exemptChars: number;
    /** Sink bodies that survived inside the hot tail/head rather than being hoisted. */
    inPlaceMessages: number;
  };
  evicted: TierEvictionReceipt[];
  repair: { droppedMessages: number; chars: number };
  rematerialised: { count: number; ids: string[]; chars: number };
  indexer?: {
    queryTokens: number;
    order: string[];
    levels: IndexLevelCost[];
    selectedIds: string[];
    scoredChars: number;
    corpusChars: number;
    costRatio: number | "unknown";
    method: string;
    scoringMs: number;
    fullReadMs: number;
    skipped?: string;
  };
  honesty: string[];
}

/** One-line-per-tier text form for logs. Never invents a number. */
export function renderTierReceipt(receipt: CompactionTierReceipt): string {
  const lines = [
    `[tiers] hot tail=${receipt.hot.tailMessages}/${receipt.hot.defaultTailMessages}${receipt.hot.tuned ? " (tuned)" : " (default)"}`,
    `[tiers] warm capsules=${receipt.warm.capsules} artifact=${receipt.warm.artifactChars}c` +
      (receipt.warm.shared
        ? ` shared key=${receipt.warm.shared.key.slice(-8)} writes=${receipt.warm.shared.writes} reuses=${receipt.warm.shared.reuses} consumers=${receipt.warm.shared.consumers.join(",")}`
        : " (not shared)"),
    `[tiers] sink ${receipt.sink.labels.length ? receipt.sink.labels.join(" · ") : "empty"} exempt=${receipt.sink.exemptMessages} (${receipt.sink.exemptChars}c)`,
    `[tiers] evicted ${receipt.evicted.length} block(s); repair dropped ${receipt.repair.droppedMessages}`,
  ];
  if (receipt.cold) {
    const reconstruction = receipt.cold.reconstruction;
    lines.push(
      `[tiers] cold blocks=${receipt.cold.index.cost.blocks} anchors(path=${receipt.cold.index.anchors.withPath} range=${receipt.cold.index.anchors.withRange} sha=${receipt.cold.index.anchors.withDeclaredSha256}) keys=${receipt.cold.index.triggerKeys.distinct}`,
      `[tiers] reconstruction ${reconstruction.resolvableBlocks}/${reconstruction.evictedBlocks} rate=${
        reconstruction.rate === "unknown" ? "unknown" : reconstruction.rate.toFixed(4)
      } zeroLostAnchors=${reconstruction.zeroLostAnchors}`,
    );
  } else {
    lines.push("[tiers] cold tier off (not requested for this pass)");
  }
  if (receipt.indexer) {
    lines.push(
      `[tiers] indexer ${receipt.indexer.order.join(" → ")} tokens=${receipt.indexer.queryTokens} selected=${receipt.indexer.selectedIds.length} cost=${receipt.indexer.scoredChars}/${receipt.indexer.corpusChars} chars ratio=${
        receipt.indexer.costRatio === "unknown" ? "unknown" : receipt.indexer.costRatio.toFixed(4)
      }`,
    );
  }
  for (const note of receipt.honesty) lines.push(`[tiers][honesty] ${note}`);
  return lines.join("\n");
}

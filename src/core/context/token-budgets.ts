// Adjustable token / coverage budgets for DISTILL STANDARD and research capsuling.
// Estimates stay token-only (no USD). 0 = auto from corpus scale.

export interface TokenBudgetSettings {
  /**
   * Max craft files DISTILL will sample. 0 = auto from corpus size (8–36); manual ceiling 48.
   * The per-run sampled-character budget (40,000 chars) still bounds total input when raised.
   */
  distillSampleBudget: number;
  /**
   * Max family-note coverage batches. 0 = auto from sample budget (1–8).
   */
  distillMaxBatches: number;
  /**
   * ## RESEARCH MEMORY peel size in tokens (chars≈tokens×4). Default 700.
   */
  researchServeTokens: number;
  /**
   * research_brief max pages to fetch. Default 5.
   */
  researchBriefMaxPages: number;
  /**
   * Typical enact length when estimating research_capsule_write cost. Default 2500 chars.
   */
  researchCapsuleEnactChars: number;
  /**
   * Chars of PDF/book body per ingest coverage pass. 0 = auto (72k).
   * Smaller passes → more sequential rounds → more technique capsules (less mega-skill collapse).
   */
  ingestPassChars: number;
}

/** Default PDF/book body budget per coverage pass (chars). */
export const DEFAULT_INGEST_PASS_CHARS = 48_000;

export const DEFAULT_TOKEN_BUDGETS: TokenBudgetSettings = {
  distillSampleBudget: 0,
  distillMaxBatches: 0,
  researchServeTokens: 700,
  researchBriefMaxPages: 5,
  researchCapsuleEnactChars: 2500,
  ingestPassChars: 0,
};

const clamp = (n: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, n));

export function normalizeTokenBudgets(raw?: unknown): TokenBudgetSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const num = (k: string, fallback: number): number => {
    const v = Number(o[k]);
    return Number.isFinite(v) ? v : fallback;
  };
  return {
    distillSampleBudget: clamp(Math.floor(num("distillSampleBudget", 0)), 0, 48),
    distillMaxBatches: clamp(Math.floor(num("distillMaxBatches", 0)), 0, 8),
    researchServeTokens: clamp(Math.floor(num("researchServeTokens", 700)), 200, 4000),
    researchBriefMaxPages: clamp(Math.floor(num("researchBriefMaxPages", 5)), 1, 8),
    researchCapsuleEnactChars: clamp(
      Math.floor(num("researchCapsuleEnactChars", 2500)),
      400,
      12_000,
    ),
    ingestPassChars: clamp(Math.floor(num("ingestPassChars", 0)), 0, 300_000),
  };
}

/**
 * Resolve PDF/book chars per ingest coverage pass.
 * 0 / unset → DEFAULT_INGEST_PASS_CHARS (48k). Manual floor 24k.
 */
export function resolveIngestPassChars(budgets?: Partial<TokenBudgetSettings> | null): number {
  const n = Math.floor(Number(budgets?.ingestPassChars ?? 0));
  if (Number.isFinite(n) && n > 0) return clamp(n, 24_000, 300_000);
  return DEFAULT_INGEST_PASS_CHARS;
}

/** Apply user overrides onto auto sample/batch counts from mapCorpus. */
export function resolveDistillCoverage(
  autoSampleBudget: number,
  autoBatches: number,
  budgets: TokenBudgetSettings,
): { sampleBudget: number; coverageBatches: number; mode: "auto" | "manual" } {
  const sampleBudget =
    budgets.distillSampleBudget > 0
      ? clamp(budgets.distillSampleBudget, 8, 48)
      : clamp(autoSampleBudget, 8, 48);
  const coverageBatches =
    budgets.distillMaxBatches > 0
      ? clamp(budgets.distillMaxBatches, 1, 8)
      : clamp(autoBatches, 1, 8);
  const mode =
    budgets.distillSampleBudget > 0 || budgets.distillMaxBatches > 0 ? "manual" : "auto";
  return { sampleBudget, coverageBatches, mode };
}

export type BudgetFit = "comfortable" | "tight" | "over";

/** Compare estimated job tokens to the provider context window. */
export function senseBudgetScale(
  estimatedTokens: number,
  contextWindow: number,
): { fit: BudgetFit; ratio: number; label: string } {
  const window = Math.max(2048, contextWindow || 32768);
  const ratio = estimatedTokens / window;
  if (ratio <= 0.35) {
    return {
      fit: "comfortable",
      ratio,
      label: `comfortable (~${Math.round(ratio * 100)}% of ${window.toLocaleString()}-token window)`,
    };
  }
  if (ratio <= 0.85) {
    return {
      fit: "tight",
      ratio,
      label: `tight (~${Math.round(ratio * 100)}% of ${window.toLocaleString()}-token window — multi-pass OK)`,
    };
  }
  return {
    fit: "over",
    ratio,
    label: `over window (~${Math.round(ratio * 100)}% of ${window.toLocaleString()}) — raise window or lower sample/batch budget`,
  };
}

export interface DistillBudgetTier {
  id: "lean" | "current" | "deep";
  label: string;
  sampleBudget: number;
  coverageBatches: number;
  estimatedTokens: number;
}

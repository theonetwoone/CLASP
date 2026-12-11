// Run cost estimation for supervised runs.
//
// CLASP recorded tokens but could not answer "what did this run cost", which is
// the one column every leaderboard reports and a prerequisite for comparing a
// local model against a frontier one. This module prices a run from the usage
// CLASP already records.
//
// Doctrine: no silent fallback. An unknown provider or model returns
// priced:false with a reason instead of a guessed number, and every assumption
// the arithmetic makes is named in the returned breakdown.
//
// Source (fetched 2026-09-19): https://api-docs.deepseek.com/quick_start/pricing/
//   deepseek-flash: cache hit $0.003 off-peak / $0.006 peak per 1M
//                   cache miss $0.15 off-peak / $0.30 peak per 1M
//                   output     $0.60 off-peak / $1.20 peak per 1M
//   deepseek-v4-pro: hit $0.022/$0.044, miss $0.66/$1.32, output $1.98/$3.96
//   Peak hours are 01:00-04:00 and 06:00-10:00 UTC Mon-Fri; everything else is
//   off-peak at half rate. The legacy names deepseek-v4-flash and
//   deepseek-v4-flash-vision-exp are still accepted, are retired, and are billed
//   at the Flash price - hence the alias rows below.

export interface TokenPrice {
  cacheHit: { offPeak: number; peak: number };
  cacheMiss: { offPeak: number; peak: number };
  output: { offPeak: number; peak: number };
}

export interface CostUsage {
  prompt?: number;
  completion?: number;
  cacheHit?: number;
  cacheMiss?: number;
  reasoning?: number;
}

export interface RunCostEstimate {
  priced: boolean;
  provider: string;
  model: string;
  /** Cost for the window actually used, or undefined when unpriced. */
  usd?: number;
  window: "peak" | "off-peak" | "unknown";
  /** Both bounds, so a caller can see the range instead of a false precision. */
  usdOffPeak?: number;
  usdPeak?: number;
  breakdown?: {
    cacheHitTokens: number;
    cacheMissTokens: number;
    outputTokens: number;
    cacheSplit: "reported" | "assumed-cache-miss";
    /** Completion tokens already include reasoning tokens (OpenAI-compatible
     *  usage convention), so reasoning is reported but never billed twice. */
    reasoningTokens: number;
    reasoningBilledSeparately: false;
  };
  /** Named assumptions and caveats; never empty when a number was produced. */
  notes: string[];
  reason?: string;
}

const FLASH: TokenPrice = {
  cacheHit: { offPeak: 0.003, peak: 0.006 },
  cacheMiss: { offPeak: 0.15, peak: 0.3 },
  output: { offPeak: 0.6, peak: 1.2 },
};

const V4_PRO: TokenPrice = {
  cacheHit: { offPeak: 0.022, peak: 0.044 },
  cacheMiss: { offPeak: 0.66, peak: 1.32 },
  output: { offPeak: 1.98, peak: 3.96 },
};

const PRICES: Record<string, Record<string, TokenPrice>> = {
  deepseek: {
    "deepseek-flash": FLASH,
    "deepseek-v4-flash": FLASH,
    "deepseek-v4-flash-vision-exp": FLASH,
    "deepseek-v4-pro": V4_PRO,
    "deepseek-chat": FLASH,
  },
};

/** Peak windows in UTC: 01:00-04:00 and 06:00-10:00, Monday through Friday. */
export function pricingWindow(at?: string | number | Date): "peak" | "off-peak" | "unknown" {
  if (at === undefined) return "unknown";
  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) return "unknown";
  const day = when.getUTCDay();
  if (day === 0 || day === 6) return "off-peak";
  const hour = when.getUTCHours();
  const peak = (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
  return peak ? "peak" : "off-peak";
}

export function estimateRunCost(input: {
  provider: string;
  model: string;
  usage: CostUsage;
  at?: string | number | Date;
}): RunCostEstimate {
  const provider = String(input.provider || "").trim().toLowerCase();
  const model = String(input.model || "").trim().toLowerCase();
  const window = pricingWindow(input.at);
  const notes: string[] = [];

  const price = PRICES[provider]?.[model];
  if (!price) {
    return {
      priced: false,
      provider,
      model,
      window,
      notes,
      reason:
        `no published price for ${provider || "(no provider)"} / ${model || "(no model)"}; ` +
        `cost is unknown rather than estimated`,
    };
  }

  const asCount = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const prompt = asCount(input.usage.prompt);
  const completion = asCount(input.usage.completion);
  const reasoning = asCount(input.usage.reasoning);
  const reportedHit = asCount(input.usage.cacheHit);
  const reportedMiss = asCount(input.usage.cacheMiss);

  let cacheHitTokens = reportedHit;
  let cacheMissTokens = reportedMiss;
  let cacheSplit: "reported" | "assumed-cache-miss" = "reported";
  if (reportedHit === 0 && reportedMiss === 0 && prompt > 0) {
    // No cache split was recorded: bill the whole prompt as a cache miss, which
    // is the expensive direction, and say so rather than quietly assuming a hit.
    cacheHitTokens = 0;
    cacheMissTokens = prompt;
    cacheSplit = "assumed-cache-miss";
    notes.push("usage carried no cache split; the whole prompt was billed as a cache miss (conservative)");
  } else if (cacheHitTokens + cacheMissTokens !== prompt && prompt > 0) {
    notes.push(
      `cache split (${cacheHitTokens} hit + ${cacheMissTokens} miss) does not equal the reported prompt total ${prompt}; ` +
        `the split was billed as reported`,
    );
  }
  if (reasoning > 0) {
    notes.push("reasoning tokens are already included in completion tokens and were not billed twice");
  }
  notes.push("peak/off-peak is computed from the UTC clock and does not know Chinese public holidays");
  notes.push("prices are the published rates at fetch time; a later price change makes this an estimate");

  const per = (tokens: number, rate: { offPeak: number; peak: number }, which: "offPeak" | "peak") =>
    (tokens / 1_000_000) * rate[which];

  const total = (which: "offPeak" | "peak") =>
    per(cacheHitTokens, price.cacheHit, which) +
    per(cacheMissTokens, price.cacheMiss, which) +
    per(completion, price.output, which);

  const usdOffPeak = total("offPeak");
  const usdPeak = total("peak");
  const round6 = (value: number) => Number(value.toFixed(6));

  const estimate: RunCostEstimate = {
    priced: true,
    provider,
    model,
    window,
    usdOffPeak: round6(usdOffPeak),
    usdPeak: round6(usdPeak),
    breakdown: {
      cacheHitTokens,
      cacheMissTokens,
      outputTokens: completion,
      cacheSplit,
      reasoningTokens: reasoning,
      reasoningBilledSeparately: false,
    },
    notes,
  };
  if (window !== "unknown") estimate.usd = window === "peak" ? estimate.usdPeak : estimate.usdOffPeak;
  return estimate;
}

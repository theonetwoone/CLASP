/**
 * RUNTIME PROFILE — the declarative local/hosted policy layer.
 *
 * WHY THIS EXISTS (measured 2026-11-25): the local 27B needed ~two dozen behavioural
 * changes (context factors, output reserve, tool surface, image caps, guard selection,
 * verification cadence, stall accounting, step pressure, finish truthfulness). They
 * accumulated as `provider.name === "llamacpp"` branches scattered through the loop,
 * request budget and tool layer. That works for one model but does not scale: a
 * different local family, a smaller DeepSeek, or a fixed local model would need new
 * branches in many files, with no single place that says what the runtime is allowed
 * or expected to do.
 *
 * This module is the single source of truth for those decisions. The loop, the request
 * budget and the tool boundary read flags from a profile instead of testing a provider
 * name. Adding a new runtime (e.g. a different local family) is a new factory + profile
 * object, not edits across the harness. Hosted/DeepSeek behaviour is byte-identical to
 * before: the hosted profile keeps every flag at its previous value.
 */

export interface RuntimeContextPolicy {
  /** Local: reserve scales with the model window; hosted keeps its existing math. */
  localOutputReserve: boolean;
  /** Share of the window used as the local output reserve (0.125 = 12.5%). */
  outputReserveWindowRatio: number;
  outputReserveMin: number;
  outputReserveMax: number;
  /** Compaction trigger as a share of the message limit. */
  compactionThresholdRatio: number;
  /** Hard-prune recoveries allowed after a failed pressure compact. */
  hardPruneAttempts: number;
  /** Hard-prune target as a share of the usable history budget. */
  hardPruneTargetRatio: number;
  /** Keep the model/template/tool prefix stable and inject run state as its own message. */
  stablePrefixSplit: boolean;
}

export interface RuntimeToolPolicy {
  /** Defer research tools on a coding turn that does not ask for research. */
  trimResearchTools: boolean;
  /** Images allowed per request. */
  maxImagesPerRequest: number;
  /** Local runs get a tighter evidence-character budget in the prompt. */
  localEvidenceCharBudget: boolean;
}

export interface RuntimeLoopPolicy {
  /** Per-turn stall counting (local batches duplicate calls in one turn). */
  perTurnStallCounting: boolean;
  /** One turn-budget warning when 25% of the iteration budget remains. */
  stepPressure: boolean;
  /** Corrective instruction at 3 failed edits, checkpoint at 6. */
  editFailureBreaker: boolean;
  /** Corrective instruction at 3 no-effect writes, checkpoint at 6. */
  noEffectBreaker: boolean;
  /** Corrective instruction at 3 verification captures without mutation, checkpoint at 5. */
  verificationBreaker: boolean;
  /** Turn runtime/dev-server errors into a corrective host instruction. */
  runtimeBrokenSteer: boolean;
  /** Steer a render-proof finish denial to the server+inspect steps. */
  renderProofDenySteer: boolean;
  /** Observation reviews are tuned for local runs. */
  localObservationReviews: boolean;
  /** Steer a look/feel ask that edits before opening vetted inspiration sources. */
  designResearchSteer: boolean;
}

export interface RuntimeVerificationPolicy {
  /** Capture the running app after local UI mutations, in the loop. */
  autoVerifyAfterUiMutation: boolean;
  /** Start a declared dev server once when it is missing. */
  autoStartDevServer: boolean;
  /** A finish call is refused while the app is known broken. */
  finishRequiresCleanRender: boolean;
}

export interface RuntimeEditPolicy {
  /** Same-turn `node --check` verdict for edited JS, with checkpoint revert. */
  syntaxCheck: boolean;
  /** Whitespace-drift fuzzy matching for local copied anchors. */
  fuzzyWhitespace: boolean;
  /** Structural (brace/paren balance) + semantic CSS gates. */
  cssGuards: boolean;
  /** Explicit line-range edits do not require a hash on this runtime. */
  lineRangeWithoutHash: boolean;
}

export interface RuntimeGuidancePolicy {
  /** Render the local-model tool/step guidance block. */
  localGuidance: boolean;
  /** Bounded reflection output for local runs. */
  reflectionOutputTokens: boolean;
  /** Notebook/progress record form used by the local loop. */
  progressRecordLocal: boolean;
}

export interface RuntimeProfile {
  id: "local" | "hosted";
  providerName: string;
  isLocal: boolean;
  context: RuntimeContextPolicy;
  tools: RuntimeToolPolicy;
  edits: RuntimeEditPolicy;
  loop: RuntimeLoopPolicy;
  verification: RuntimeVerificationPolicy;
  guidance: RuntimeGuidancePolicy;
}

const LOCAL_CONTEXT: RuntimeContextPolicy = {
  localOutputReserve: true,
  outputReserveWindowRatio: 0.125,
  outputReserveMin: 8_192,
  outputReserveMax: 16_384,
  compactionThresholdRatio: 0.75,
  hardPruneAttempts: 2,
  hardPruneTargetRatio: 0.35,
  stablePrefixSplit: true,
};

const HOSTED_CONTEXT: RuntimeContextPolicy = {
  localOutputReserve: false,
  outputReserveWindowRatio: 0.25,
  outputReserveMin: 0,
  outputReserveMax: Number.POSITIVE_INFINITY,
  compactionThresholdRatio: 0.9,
  hardPruneAttempts: 2,
  hardPruneTargetRatio: 0.35,
  stablePrefixSplit: false,
};

const LOCAL_EDITS: RuntimeEditPolicy = {
  syntaxCheck: true,
  fuzzyWhitespace: true,
  cssGuards: true,
  lineRangeWithoutHash: true,
};

const HOSTED_EDITS: RuntimeEditPolicy = {
  syntaxCheck: false,
  fuzzyWhitespace: false,
  cssGuards: false,
  lineRangeWithoutHash: false,
};

const LOCAL_TOOLS: RuntimeToolPolicy = {
  trimResearchTools: true,
  maxImagesPerRequest: 3,
  localEvidenceCharBudget: true,
};

const HOSTED_TOOLS: RuntimeToolPolicy = {
  trimResearchTools: false,
  maxImagesPerRequest: Number.POSITIVE_INFINITY,
  localEvidenceCharBudget: false,
};

const LOCAL_LOOP: RuntimeLoopPolicy = {
  perTurnStallCounting: true,
  stepPressure: true,
  editFailureBreaker: true,
  noEffectBreaker: true,
  verificationBreaker: true,
  runtimeBrokenSteer: true,
  renderProofDenySteer: true,
  localObservationReviews: true,
  designResearchSteer: true,
};

const HOSTED_LOOP: RuntimeLoopPolicy = {
  // Hosted providers keep the per-call stall accounting and the original loop.
  perTurnStallCounting: false,
  stepPressure: false,
  editFailureBreaker: false,
  noEffectBreaker: false,
  verificationBreaker: false,
  runtimeBrokenSteer: false,
  renderProofDenySteer: false,
  localObservationReviews: false,
  designResearchSteer: true,
};

const GUARDED_VERIFICATION: RuntimeVerificationPolicy = {
  autoVerifyAfterUiMutation: true,
  autoStartDevServer: true,
  finishRequiresCleanRender: true,
};

const PLAIN_VERIFICATION: RuntimeVerificationPolicy = {
  autoVerifyAfterUiMutation: false,
  autoStartDevServer: false,
  finishRequiresCleanRender: false,
};

const LOCAL_GUIDANCE: RuntimeGuidancePolicy = {
  localGuidance: true,
  reflectionOutputTokens: true,
  progressRecordLocal: true,
};

const HOSTED_GUIDANCE: RuntimeGuidancePolicy = {
  localGuidance: false,
  reflectionOutputTokens: false,
  progressRecordLocal: false,
};

const LOCAL_PROFILE: RuntimeProfile = {
  id: "local",
  providerName: "llamacpp",
  isLocal: true,
  context: LOCAL_CONTEXT,
  tools: LOCAL_TOOLS,
  edits: LOCAL_EDITS,
  loop: LOCAL_LOOP,
  verification: GUARDED_VERIFICATION,
  guidance: LOCAL_GUIDANCE,
};

const HOSTED_PROFILE: RuntimeProfile = {
  id: "hosted",
  providerName: "openai-compatible",
  isLocal: false,
  context: HOSTED_CONTEXT,
  tools: HOSTED_TOOLS,
  edits: HOSTED_EDITS,
  loop: HOSTED_LOOP,
  verification: PLAIN_VERIFICATION,
  guidance: HOSTED_GUIDANCE,
};

/**
 * Derive the profile for a provider. This is the ONLY place a provider name selects
 * runtime behaviour; everything downstream reads flags.
 */
export function runtimeProfileFor(providerName: string): RuntimeProfile {
  const name = String(providerName || "").toLowerCase();
  if (name === "llamacpp" || name === "ninfer" || name === "clasp-runtime") return { ...LOCAL_PROFILE, providerName: name };
  return {
    ...HOSTED_PROFILE,
    providerName: name || HOSTED_PROFILE.providerName,
  };
}

/** True when the profile should render the local-model guidance block. */
export function profileUsesLocalGuidance(profile: RuntimeProfile): boolean {
  return profile.guidance.localGuidance;
}

// Split the served context budget between shared source information and the active task.

import { createHash } from "node:crypto";

export type ContextHalf = "macro" | "micro";

export interface ContextBlockKeySpec {
  /** The half this block belongs to. */
  half: ContextHalf;
  /**
   * Never elided to make room. The invariants, the task and the ask are the floor of "understand the
   * job"; everything else in a half is trimmable from its tail, and every elision is reported.
   */
  required?: boolean;
  /**
   * True when an unchanged copy may be re-served as-is (the prefix-cache case). False for blocks whose
   * text is expected to change every turn (the todo list, the live notebook) — those are simply never
   * counted as reuse, so `stablePrefixTokens` stays honest.
   */
  reusable: boolean;
}

/**
 * THE DECLARED TABLE. Keys are the compiler's own block names (stable, already part of every receipt),
 * so a reader can go from a plan line to the block that produced it. A block whose name is missing here
 * is treated as `micro` + not reusable and is REPORTED as undeclared rather than silently classified.
 */
export const CONTEXT_BLOCK_KEYS: Record<string, ContextBlockKeySpec> = {
  // ---- MACRO: the overall context source --------------------------------------
  /** The host-provided invariant base (always the first block). */
  base: { half: "macro", required: true, reusable: true },
  /** Who the agent is, and how it works. Stable per mode. */
  personality: { half: "macro", required: true, reusable: true },
  /** Non-negotiable invariants (instruction precedence, honesty). */
  core: { half: "macro", required: true, reusable: true },
  /** The framework map: the shape of a job in this harness. */
  framework: { half: "macro", required: true, reusable: true },
  ingestMode: { half: "macro", required: true, reusable: true },
  /** Transport facts for a local model (native tools vs text). */
  localModel: { half: "macro", required: true, reusable: true },
  /** Workspace facts: stack, versions, top-level shape. */
  environment: { half: "macro", reusable: true },
  /** The project's OWN commands — the biggest measured save of a run. */
  projectCommands: { half: "macro", reusable: true },
  /** The repo map: files and symbols, the "bigger look" at a large codebase. */
  repomap: { half: "macro", reusable: true },
  /** Where the rest of memory lives and how to reach it (keys → ids). */
  memory: { half: "macro", reusable: true },
  /** Index of skills by name+description; bodies load on demand. */
  skills: { half: "macro", reusable: true },
  /**
   * The know-how TOP LAYER — the shipped, cross-domain nudge the router matched to this task
   * (`agent/know-how-router.ts`, pushed by the compiler immediately after `skills`).
   *
   * MACRO, because it is the map of which shipped entry applies rather than the entry itself: the
   * bands and the linked entries' notches load on demand through `knowhow_open`. Declared here for
   * a reason that was MEASURED, not assumed: an undeclared key is classified `micro` + not reusable,
   * so the first version of this block was served AFTER `constraints` and outside the cacheable
   * prefix — a "not a checklist" nudge reads as part of the constraints when it lands there.
   * REUSABLE, because it changes only when the task wording does, exactly like `skills`.
   */
  knowHow: { half: "macro", reusable: true },
  /** The shown standard / expectations the delivery is measured against. */
  standard: { half: "macro", reusable: true },
  expectations: { half: "macro", reusable: true },
  baseline: { half: "macro", reusable: true },
  /** How to research here, and the discovery-surface rule. */
  research: { half: "macro", reusable: true },
  /** Optional user-selected Pinterest inspiration references (local crops only). */
  inspiration: { half: "macro", reusable: true },
  /** Domain-specific evaluation lens (web, systems, data, security, ...). */
  domainEval: { half: "macro", reusable: true },
  /** Standing constraints. */
  constraints: { half: "macro", reusable: true },
  /** Which session this is (new vs continuation). */
  sessionMode: { half: "macro", reusable: true },
  /**
   * The index of delegated-child handles (`child:<runId>` → invariant, acceptance,
   * confidence, pin count). Macro, because it is the head's map of where the depth is
   * rather than any of the depth itself: the bodies stay in each child's run directory
   * until `ask_child` is actually spent. Reusable, because it changes only when a
   * delegation batch finishes.
   */
  "delegation.handles": { half: "macro", reusable: true },

  // ---- MICRO: direct, fine detail ---------------------------------------------
  /** The acceptance bar for THIS ask. Required: the job must always fit. */
  "task.contract": { half: "micro", required: true, reusable: false },
  /** The ask itself, verbatim. */
  task: { half: "micro", required: true, reusable: false },
  /** The agent's own working notebook for this run. */
  "runtime.current-notebook": { half: "micro", reusable: false },
  "runtime.design-observations": { half: "micro", reusable: false },
  "runtime.design-methods": { half: "micro", reusable: false },
  "runtime.visual-comparison": { half: "micro", reusable: false },
  "runtime.reference-comparison": { half: "micro", reusable: false },
  "host.local-step-budget": { half: "micro", reusable: false },
  /** The DIRECTION requirement served once a design source observation exists (design-direction.ts). */
  "runtime.design-direction": { half: "micro", reusable: false },
  "runtime.capsule-recall": { half: "micro", reusable: false },
  "runtime.durable-scratchpad": { half: "micro", reusable: false },
  "runtime.output-budget": { half: "micro", reusable: false },
  /** A system message the run controller pushed for this turn only. */
  "runtime.system": { half: "micro", reusable: false },
  /** A durable ingest notebook carried into this run as evidence. */
  "runtime.ingest-notebook": { half: "micro", reusable: false },
  /** Capsule bodies peeled for this turn (the fine detail behind the macro index). */
  memoryDetail: { half: "micro", reusable: true },
  deferredExamples: { half: "micro", reusable: false },
  /** Research capsules peeled for this turn. */
  researchMemory: { half: "micro", reusable: true },
  /** Prior-run pointers and repeat-task history. */
  continuationTask: { half: "micro", reusable: true },
  repeatTask: { half: "micro", reusable: true },
  /** Current project state is evidence that can be retired or replaced while a run is active. */
  "session.continuity": { half: "micro", reusable: false },
  "artifact.live-sandbox": { half: "micro", reusable: false },
  "artifact.workdir": { half: "micro", reusable: false },
  "artifact.prior-run": { half: "micro", reusable: false },
  /** Structural fingerprint of the prior delivery on a fresh-build ask (never its source). */
  "artifact.prior-delivery": { half: "micro", reusable: false },
  "artifact.disk-snapshot": { half: "micro", reusable: false },
  "legacy.existing-project": { half: "micro", reusable: false },
  /** The live todo list. */
  todo: { half: "micro", reusable: false },
  /** The loop's own host notes: delegation pointers, reflection packets, injected hosts. */
  "host.delegation-indicated": { half: "micro", reusable: true },
  "host.steer": { half: "micro", reusable: false },
  "host.live-view": { half: "micro", reusable: false },
  "host.render-proof-required": { half: "micro", reusable: false },
  "host.context-checkpoint": { half: "micro", reusable: false },
  "host.empty-reply-recovery": { half: "micro", reusable: false },
  "progress-reflection.core": { half: "micro", reusable: false },
  /** Standing notes the user pinned. */
  stickyNotes: { half: "micro", reusable: false },
  modelHandoff: { half: "micro", reusable: false },
  /** Delegation/package rules for a delegated child. */
  "delegation.package": { half: "micro", required: true, reusable: true },
  plan: { half: "micro", reusable: true },
  capabilities: { half: "micro", reusable: true },
  vision: { half: "micro", reusable: true },
};

export interface PlannedContextBlock {
  name: string;
  /** The declared key, or the block name when it is not in the table (reported as undeclared). */
  key: string;
  half: ContextHalf;
  required: boolean;
  reusable: boolean;
  tokens: number;
  /** Content hash, so "unchanged" is a fact rather than an assumption. */
  hash: string;
  /** Same key + same hash as the previous plan for this run. */
  reused: boolean;
  /** In the declared table (a false value is reported, never guessed at). */
  declared: boolean;
  /** Beyond this half's share. Served anyway unless the caller allowed elision. */
  over?: boolean;
  /** Removed because the half was over its share AND `allowElision` was true. */
  elided?: boolean;
}

export interface ContextHalfReport {
  /** The allowance that actually governed this half, after unused share moved to the other half. */
  budgetTokens: number;
  /** The declared share of the window for this half (the target split, before any movement). */
  declaredBudgetTokens: number;
  /** Tokens actually served in this half. */
  servedTokens: number;
  /** What this half's blocks needed, whether or not they fit. */
  needTokens: number;
  keys: string[];
  elided: string[];
  /** Blocks served beyond this half's share (reported, never silently dropped). */
  over: string[];
}

/**
 * THE ALLOCATOR, stated once because both the split and the receipts derive from it:
 *
 *  1. DECLARE the shares: macro gets `macroShare` of the window, micro the rest.
 *  2. MOVE WHAT IS NOT NEEDED. A half whose blocks need less than its share hands the difference to the
 *     other half. Nothing is wasted, and nothing is trimmed while the other half is leaving budget on
 *     the table — the earlier version reserved a fixed 2k for micro even when micro needed 9 tokens,
 *     which left the macro half a 48-token budget and read as nonsense in the served plan.
 *  3. FLOOR THE JOB, IN PROPORTION TO WHAT IT NEEDS. If micro still has less than the micro floor, it
 *     takes from macro — but the floor is `min(floor, what micro actually needs)`, because reserving
 *     for a job that is not in the prompt is exactly how the map gets dropped for nothing.
 *  4. TRIM ONLY UNDER PRESSURE, from the tail of a half, never a required block, never the job. With
 *     elision off, an over-budget half is reported instead.
 */
function allocateHalves(input: {
  macroNeed: number;
  microNeed: number;
  macroRequiredNeed: number;
  totalBudget: number;
  macroShare: number;
}): {
  macroBudget: number;
  microBudget: number;
  declaredMacroBudget: number;
  declaredMicroBudget: number;
  /** Net tokens moved between the halves. Positive: macro borrowed from micro. */
  reallocatedToMacro: number;
  squeezed: ContextHalf | "both" | null;
} {
  const declaredMacroBudget = Math.floor(input.totalBudget * input.macroShare);
  const declaredMicroBudget = input.totalBudget - declaredMacroBudget;
  let macroBudget = declaredMacroBudget;
  let microBudget = declaredMicroBudget;
  let reallocatedToMacro = 0;
  if (input.macroNeed <= macroBudget) {
    const unused = macroBudget - input.macroNeed;
    macroBudget = input.macroNeed;
    microBudget += unused;
    reallocatedToMacro -= unused;
  } else if (input.microNeed <= microBudget) {
    const unused = microBudget - input.microNeed;
    microBudget = input.microNeed;
    macroBudget += unused;
    reallocatedToMacro += unused;
  }
  const microFloor = Math.min(CONTEXT_MICRO_FLOOR_TOKENS, input.microNeed);
  if (microBudget < microFloor) {
    const moved = Math.min(macroBudget, microFloor - microBudget);
    macroBudget -= moved;
    microBudget += moved;
    reallocatedToMacro -= moved;
  }
  // A half is SQUEEZED when even its floor cannot be met: micro's floor is the job, macro's is the
  // invariants. Reported, never silently absorbed.
  const microSqueezed = microBudget < microFloor;
  const macroSqueezed = input.macroRequiredNeed > macroBudget;
  return {
    macroBudget,
    microBudget,
    declaredMacroBudget,
    declaredMicroBudget,
    reallocatedToMacro,
    squeezed: microSqueezed && macroSqueezed ? "both" : microSqueezed ? "micro" : macroSqueezed ? "macro" : null,
  };
}

/**
 * WHAT THIS JOB NEEDS, as a share of what the window allows.
 *
 * WHY THIS EXISTS. The two-half allocator moves unused share between the halves, but nothing
 * ever told it how much the JOB needed — the total was purely a function of the window. So a
 * single-answer run on a 1M window was planned as if it were a multi-unit redesign, and a
 * redesign on a 24k window was planned as if it were a question. The shape below is derived
 * from mechanical facts the caller already has (unit count, delivery kind, research need,
 * ingest) — never from keywords in the ask.
 */
export type SystemBudgetShape =
  /** Ingest reads a corpus; the source IS the job. */
  | "ingest"
  /** Several deliverables in scope, or a visible artifact to build. */
  | "multi-unit-delivery"
  /** One artifact to write or change. */
  | "delivery"
  /** An answer that has to be grounded in external evidence. */
  | "research"
  /** A bounded answer about what is already here. */
  | "single-answer";

export interface SystemBudgetDerivation {
  /** What the plan may spend. */
  tokens: number;
  /** The ceiling this was derived under — the window's own number. */
  ceilingTokens: number;
  shape: SystemBudgetShape;
  /** Every clause that moved the number, in the order it applied. */
  reasons: string[];
}

/** Share of the window ceiling each shape may plan for. */
const SYSTEM_BUDGET_SHARE: Record<SystemBudgetShape, number> = {
  ingest: 1,
  "multi-unit-delivery": 0.8,
  delivery: 0.65,
  research: 0.65,
  "single-answer": 0.35,
};

export function deriveSystemBudget(input: {
  /** The window-derived budget this is fitted under (never exceeded). */
  ceilingTokens: number;
  /** Deliverables/artifacts in scope, when the caller knows. */
  unitsInScope?: number;
  workspaceDelivery?: "required" | "not_needed" | "unknown" | null;
  researchNeed?: "required" | "optional" | "not_needed" | "unknown" | null;
  visibleOutcome?: boolean;
  ingestLike?: boolean;
  /** What the blocks that may never be elided already cost. */
  requiredTokens?: number;
}): SystemBudgetDerivation {
  const ceilingTokens = Math.max(0, Math.floor(Number(input.ceilingTokens) || 0));
  const units = Math.max(0, Math.floor(Number(input.unitsInScope) || 0));
  const reasons: string[] = [];
  let shape: SystemBudgetShape;
  if (input.ingestLike) {
    shape = "ingest";
    reasons.push("ingest: the retained source is the job, so the plan may spend the whole ceiling");
  } else if (units >= 3 || (input.workspaceDelivery === "required" && input.visibleOutcome)) {
    shape = "multi-unit-delivery";
    reasons.push(
      units >= 3
        ? `${units} units in scope, so the plan carries a map as well as the job`
        : "a visible artifact is required, so the plan carries the map as well as the job",
    );
  } else if (input.workspaceDelivery === "required") {
    shape = "delivery";
    reasons.push("one artifact to write or change");
  } else if (input.researchNeed === "required") {
    shape = "research";
    reasons.push("the ask requires external evidence");
  } else {
    shape = "single-answer";
    reasons.push("a bounded answer about what is already here");
  }
  const share = SYSTEM_BUDGET_SHARE[shape];
  let tokens = Math.floor(ceilingTokens * share);
  reasons.push(`shape ${shape} → ${Math.round(share * 100)}% of the ${ceilingTokens.toLocaleString()}-token ceiling`);
  // The required blocks (personality, core invariants, the job) are never elided, so a budget
  // below them would be a number the plan could not honour.
  const requiredTokens = Math.max(0, Math.floor(Number(input.requiredTokens) || 0));
  const floor = requiredTokens > 0 ? requiredTokens + 256 : 0;
  if (floor > tokens) {
    tokens = floor;
    reasons.push(
      `raised to ${floor.toLocaleString()} so the blocks that may never be elided (${requiredTokens.toLocaleString()}) fit`,
    );
  }
  if (ceilingTokens > 0 && tokens > ceilingTokens) {
    tokens = ceilingTokens;
    reasons.push("capped by the window ceiling — the required blocks do not fit it");
  }
  return { tokens: Math.max(0, tokens), ceilingTokens, shape, reasons };
}

export interface ContextPlanReport {
  macroShare: number;
  totalBudgetTokens: number;
  halves: { macro: ContextHalfReport; micro: ContextHalfReport };
  /** Tokens of the blocks this plan measured and that were served (the plan block itself excluded). */
  servedSystemTokens: number;
  /**
   * WHAT THE SPLIT ACTUALLY WAS, not just what it was allowed to be. `halves.*.budgetTokens` are
   * allowances; this is the served ratio, so "half the context is the overall source" is checkable
   * against the prompt that was really sent instead of against a ceiling nothing reached.
   */
  balance: {
    /** The macro half's declared share of the served context. */
    target: number;
    macroServedShare: number;
    microServedShare: number;
    /** |macroServedShare − target| within CONTEXT_BALANCE_TOLERANCE. */
    balanced: boolean;
  };
  /** Keys served unchanged from the previous plan, in order. */
  reusedKeys: string[];
  /**
   * Tokens in the LEADING run of reused, reusable blocks — the prefix a provider's context cache can
   * hit. Reported in tokens, not claimed as a cache result: the provider's own usage numbers say
   * whether it hit.
   */
  stablePrefixTokens: number;
  /** Blocks this harness served without a declared key. */
  undeclaredKeys: string[];
  /**
   * True when a half could not fit even its floor; the receipt states it. `both` when neither half
   * could — the window is too small for the invariants AND the job, and that is worth saying plainly.
   */
  squeezed: ContextHalf | "both" | null;
  /**
   * Net tokens the allocator moved between the halves because one half did not need its share.
   * Positive: macro borrowed from micro. Reported so "half each" stays checkable against what happened.
   */
  reallocatedToMacro: number;
  /** True when nothing was elided and both halves fit. */
  fits: boolean;
  /**
   * How this plan's total budget was derived from the window and the work shape. Present
   * when the caller supplied it; rendered in the plan block so the number is auditable
   * rather than implied.
   */
  budgetDerivation?: SystemBudgetDerivation;
}

export interface ContextPlanState {
  /** Unique block name → text digest, from the previous plan of the same run. */
  hashes: Record<string, string>;
  /** Earlier receipts only recorded membership. They cannot establish a leading run. */
  order?: Array<{ name: string; key: string }>;
}

export interface ContextPlanResult {
  blocks: PlannedContextBlock[];
  report: ContextPlanReport;
  /** Pass back on the next compile of the same run to make reuse (and the prefix) measurable. */
  state: ContextPlanState;
}

export const CONTEXT_MACRO_SHARE = 0.5;
/**
 * How far the served macro share may drift from the target before the plan says the window leans one
 * way. Reported, never corrected by dropping content: a repo map that is genuinely the biggest thing
 * in the prompt is a fact about the project, not a planning failure.
 */
export const CONTEXT_BALANCE_TOLERANCE = 0.15;
/**
 * The smallest micro half worth serving: the task contract plus the ask. Macro is trimmed first, so a
 * small window (a local GGUF at 8–32k) keeps the job and its evidence instead of a map of a codebase
 * it can no longer be asked about.
 */
export const CONTEXT_MICRO_FLOOR_TOKENS = 2_000;

/**
 * The declared key for a prompt section id.
 *
 * The loop re-pushes compiled sections as `context.<name>.<n>` and its own as `<name>.<n>`, so one
 * normalisation turns any served id into the single table key: drop the ordinal, drop a leading
 * `context.`. A key that is still missing from the table is REPORTED (`undeclaredKeys`), never guessed.
 */
export function planKeyForSectionId(id: string): string {
  const base = String(id || "section").replace(/\.\d+$/, "").trim() || "section";
  // `context.<name>` (compiled blocks) and `run.<name>` (the host base) normalise to the table key.
  // `runtime.*` is untouched on purpose: the dot after `run` is what distinguishes them.
  return base.replace(/^(?:context|run)\./, "");
}

/**
 * Explicit local-only split for transient observations, accounting and reminders.
 * User steering, task contracts, constraints and enforcement stay authoritative
 * in the system prompt. Unknown sections stay there too.
 */
export function isCurrentRunTailSection(id: string): boolean {
  return id === "runtime.current-notebook" || id === "runtime.design-observations" || id === "runtime.design-methods" ||
    id === "runtime.reference-intent" || id === "runtime.output-budget" || id === "host.design-inspiration" ||
    id === "runtime.discovery-question" || id === "runtime.design-discovery-links" ||
    id === "runtime.visual-research-gap" || id === "runtime.design-direction" ||
    id === "runtime.capsule-recall" || id === "runtime.visual-comparison" || id === "contextPlan" ||
    id === "runtime.reference-comparison" || id === "host.local-step-budget" ||
    id === "host.live-view" || id === "host.context-checkpoint";
}

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf16le").digest("hex");
}

function servedState(blocks: PlannedContextBlock[]): ContextPlanState {
  return {
    hashes: Object.fromEntries(blocks.map(block => [block.name, block.hash])),
    order: blocks.map(({ name, key }) => ({ name, key })),
  };
}

/** Several served blocks may share one declared key; the plan talks about keys, so it de-duplicates. */
function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** The served ratio, so the plan reports what the window IS as well as what it may spend. */
function balanceOf(blocks: PlannedContextBlock[], target: number): ContextPlanReport["balance"] {
  const macroTokens = blocks.filter((b) => b.half === "macro").reduce((n, b) => n + b.tokens, 0);
  const total = blocks.reduce((n, b) => n + b.tokens, 0);
  const macroServedShare = total > 0 ? macroTokens / total : target;
  return {
    target,
    macroServedShare,
    microServedShare: 1 - macroServedShare,
    balanced: total === 0 || Math.abs(macroServedShare - target) <= CONTEXT_BALANCE_TOLERANCE,
  };
}

/**
 * Assign every served block to a half, apply the two-half budget, and report reuse.
 *
 * Ordering contract: the returned list is the SERVE ORDER. Macro blocks keep their declared relative
 * order first (cacheable prefix), then micro blocks keep theirs. Elision only ever removes tail blocks
 * of a half, never a required one, and never reorders what remains.
 */
export function planContext(input: {
  /** The budget this plan may spend on system blocks (message budget, tool schemas already reserved). */
  systemBudgetTokens: number;
  /**
   * The served blocks. `name` must be UNIQUE (it is the reuse identity across turns); `key` is the
   * declared table key and may repeat — several runtime system messages are all `runtime.system`, and
   * they are one key in the plan, not three undeclared ones. `key` defaults to `name`.
   */
  blocks: Array<{ name: string; key?: string; text: string; tokens: number }>;
  previous?: ContextPlanState;
  macroShare?: number;
  /**
   * Remove tail blocks of an over-budget half. OFF by default and deliberately so: dropping served
   * context is a semantic change, and a planner that silently elides the repo map or the standard to
   * hit a ratio would be trading correctness for an accounting line. With it off, an over-budget half
   * is REPORTED (`halves.*.over`, `fits: false`) and every block is still served.
   */
  allowElision?: boolean;
  /** How the caller derived `systemBudgetTokens`; copied into the report and rendered. */
  budgetDerivation?: SystemBudgetDerivation;
}): ContextPlanResult {
  const macroShare =
    Number.isFinite(input.macroShare) && (input.macroShare as number) > 0 && (input.macroShare as number) < 1
      ? (input.macroShare as number)
      : CONTEXT_MACRO_SHARE;
  const totalBudget = Math.max(0, Math.floor(input.systemBudgetTokens));
  const previous = input.previous?.hashes ?? {};
  const previousKeys = input.previous?.order && new Map(input.previous.order.map(({ name, key }) => [name, key]));

  /**
   * No budget known → plan NOTHING and elide NOTHING. A planner that treats "unknown" as "zero" would
   * drop the prompt, which is the one failure a serving planner must never cause.
   */
  if (totalBudget <= 0) {
    const blocks = input.blocks.map((block) => ({
      name: block.name,
      key: block.key || block.name,
      half: (CONTEXT_BLOCK_KEYS[block.key || block.name]?.half === "macro" ? "macro" : "micro") as ContextHalf,
      required: CONTEXT_BLOCK_KEYS[block.key || block.name]?.required === true,
      reusable: CONTEXT_BLOCK_KEYS[block.key || block.name]?.reusable === true,
      tokens: Math.max(0, Math.floor(block.tokens)),
      hash: hashText(block.text),
      reused: false,
      declared: !!CONTEXT_BLOCK_KEYS[block.key || block.name],
    }));
    const ordered = [
      ...blocks.filter((block) => block.half === "macro"),
      ...blocks.filter((block) => block.half === "micro"),
    ];
    const empty = (half: ContextHalf): ContextHalfReport => ({
      budgetTokens: 0,
      declaredBudgetTokens: 0,
      servedTokens: ordered.filter((b) => b.half === half).reduce((n, b) => n + b.tokens, 0),
      needTokens: ordered.filter((b) => b.half === half).reduce((n, b) => n + b.tokens, 0),
      keys: unique(ordered.filter((b) => b.half === half).map((b) => b.key)),
      elided: [],
      over: [],
    });
    return {
      blocks: ordered,
      report: {
        macroShare,
        totalBudgetTokens: 0,
        halves: { macro: empty("macro"), micro: empty("micro") },
        servedSystemTokens: ordered.reduce((n, b) => n + b.tokens, 0),
        balance: balanceOf(ordered, macroShare),
        reusedKeys: [],
        stablePrefixTokens: 0,
        undeclaredKeys: unique(ordered.filter((b) => !b.declared).map((b) => b.key)),
        squeezed: null,
        reallocatedToMacro: 0,
        fits: true,
      },
      state: servedState(ordered),
    };
  }

  const planned: PlannedContextBlock[] = input.blocks.map((block) => {
    const key = block.key || block.name;
    const spec = CONTEXT_BLOCK_KEYS[key];
    const declared = !!spec;
    const half: ContextHalf = spec?.half === "macro" ? "macro" : "micro";
    const hash = hashText(block.text);
    const reusable = spec?.reusable === true;
    return {
      name: block.name,
      key,
      half,
      required: spec?.required === true,
      reusable,
      tokens: Math.max(0, Math.floor(block.tokens)),
      hash,
      reused: reusable && previous[block.name] === hash && (!previousKeys || previousKeys.get(block.name) === key),
      declared,
    };
  });

  // Budget: the declared split, then the allocator (see `allocateHalves`) moves what a half does not
  // need, floors the job, and reports a half that cannot reach its floor.
  const macroNeed = planned.filter((block) => block.half === "macro").reduce((sum, block) => sum + block.tokens, 0);
  const microNeed = planned.filter((block) => block.half === "micro").reduce((sum, block) => sum + block.tokens, 0);
  const macroRequiredNeed = planned
    .filter((block) => block.half === "macro" && block.required)
    .reduce((sum, block) => sum + block.tokens, 0);
  const allocation = allocateHalves({ macroNeed, microNeed, macroRequiredNeed, totalBudget, macroShare });
  const macroBudget = allocation.macroBudget;
  const microBudget = allocation.microBudget;
  const squeezed = allocation.squeezed;

  const serveOrder: PlannedContextBlock[] = [
    ...planned.filter((block) => block.half === "macro"),
    ...planned.filter((block) => block.half === "micro"),
  ];

  const keep: PlannedContextBlock[] = [];
  const elided: PlannedContextBlock[] = [];
  const halfTotals: Record<ContextHalf, number> = { macro: 0, micro: 0 };
  const halfBudgets: Record<ContextHalf, number> = { macro: macroBudget, micro: microBudget };
  for (const block of serveOrder) {
    const used = halfTotals[block.half];
    const budget = halfBudgets[block.half];
    const fits = used + block.tokens <= budget;
    // Required blocks are never dropped: the job and the invariants outrank the split. Everything
    // else is trimmed from that half's TAIL, and only when the caller explicitly allowed elision.
    if (fits || block.required || input.allowElision !== true) {
      if (!fits) block.over = true;
      keep.push(block);
      halfTotals[block.half] = used + block.tokens;
      continue;
    }
    elided.push(block);
  }

  const report: ContextPlanReport = {
    macroShare,
    totalBudgetTokens: totalBudget,
    halves: {
      macro: {
        budgetTokens: macroBudget,
        declaredBudgetTokens: allocation.declaredMacroBudget,
        servedTokens: halfTotals.macro,
        needTokens: macroNeed,
        keys: unique(keep.filter((b) => b.half === "macro").map((b) => b.key)),
        elided: unique(elided.filter((b) => b.half === "macro").map((b) => b.key)),
        over: unique(keep.filter((b) => b.half === "macro" && b.over).map((b) => b.key)),
      },
      micro: {
        budgetTokens: microBudget,
        declaredBudgetTokens: allocation.declaredMicroBudget,
        servedTokens: halfTotals.micro,
        needTokens: microNeed,
        keys: unique(keep.filter((b) => b.half === "micro").map((b) => b.key)),
        elided: unique(elided.filter((b) => b.half === "micro").map((b) => b.key)),
        over: unique(keep.filter((b) => b.half === "micro" && b.over).map((b) => b.key)),
      },
    },
    servedSystemTokens: keep.reduce((n, b) => n + b.tokens, 0),
    balance: balanceOf(keep, macroShare),
    reusedKeys: unique(keep.filter((block) => block.reused).map((block) => block.key)),
    stablePrefixTokens: (() => {
      let tokens = 0;
      for (const [index, block] of keep.entries()) {
        const prior = input.previous?.order?.[index];
        if (!block.reused || prior?.name !== block.name || prior.key !== block.key) break;
        tokens += block.tokens;
      }
      return tokens;
    })(),
    undeclaredKeys: unique(keep.filter((block) => !block.declared).map((block) => block.key)),
    squeezed,
    reallocatedToMacro: allocation.reallocatedToMacro,
    fits: elided.length === 0 && squeezed === null && !keep.some((block) => block.over),
    ...(input.budgetDerivation ? { budgetDerivation: input.budgetDerivation } : {}),
  };

  const state = servedState(keep);
  // `blocks` is the SERVE ORDER (macro first) and contains exactly what is served.
  return { blocks: keep, report, state };
}

/** The text of the plan as served to the model: short, and only when it says something useful. */
export function renderContextPlanBlock(report: ContextPlanReport): string {
  if (!report.totalBudgetTokens) return "";
  const macro = report.halves.macro;
  const micro = report.halves.micro;
  const lines = [
    "## CONTEXT PLAN",
    `Served system context is planned in two halves of ${report.totalBudgetTokens.toLocaleString()} tokens: ` +
      `MACRO ${macro.servedTokens.toLocaleString()}/${macro.budgetTokens.toLocaleString()} (the overall source) · ` +
      `MICRO ${micro.servedTokens.toLocaleString()}/${micro.budgetTokens.toLocaleString()} (direct detail)` +
      (macro.budgetTokens === macro.declaredBudgetTokens && micro.budgetTokens === micro.declaredBudgetTokens
        ? "."
        : ` [declared ${macro.declaredBudgetTokens.toLocaleString()}/${micro.declaredBudgetTokens.toLocaleString()}].`),
    `MACRO keys: ${macro.keys.join(", ") || "(none)"}.`,
    `MICRO keys: ${micro.keys.join(", ") || "(none)"}.`,
  ];
  if (report.budgetDerivation) {
    const derivation = report.budgetDerivation;
    lines.push(
      `Budget: ${derivation.tokens.toLocaleString()} of a ${derivation.ceilingTokens.toLocaleString()}-token ceiling — ` +
        `${derivation.shape}: ${derivation.reasons.slice(-2).join("; ")}.`,
    );
  }
  if (report.reallocatedToMacro !== 0) {
    const moved = Math.abs(report.reallocatedToMacro).toLocaleString();
    lines.push(
      report.reallocatedToMacro > 0
        ? `Unused MICRO share moved to MACRO: ${moved} tokens (the detail half needed less than its half).`
        : `Unused MACRO share moved to MICRO: ${moved} tokens (the overall-source half needed less than its half).`,
    );
  }
  if (report.servedSystemTokens > 0) {
    const pct = (value: number) => `${Math.round(value * 100)}%`;
    const leans = report.balance.macroServedShare > report.balance.target ? "the overall source" : "fine detail";
    lines.push(
      `Served ratio: ${report.servedSystemTokens.toLocaleString()} tokens — MACRO ${pct(report.balance.macroServedShare)} / ` +
        `MICRO ${pct(report.balance.microServedShare)} (target ${pct(report.balance.target)}/${pct(1 - report.balance.target)})` +
        (report.balance.balanced ? "." : ` — this window leans on ${leans}.`),
    );
  }
  if (macro.elided.length || micro.elided.length) {
    lines.push(
      `Elided for budget: ${[...macro.elided, ...micro.elided].join(", ")} — ask for one by name ` +
        "(memory_map / memory_open / read_file) rather than assuming it was seen.",
    );
  }
  if (macro.over.length || micro.over.length) {
    lines.push(
      `Over its share (served anyway, nothing dropped): ${[...macro.over, ...micro.over].join(", ")} — ` +
        "this window is carrying more context than the split allows for.",
    );
  }
  if (report.reusedKeys.length) {
    lines.push(
      `Unchanged from the previous turn (${report.reusedKeys.length} key(s), ${report.stablePrefixTokens.toLocaleString()} ` +
        "leading tokens): " + report.reusedKeys.slice(0, 12).join(", ") + (report.reusedKeys.length > 12 ? ", …" : ""),
    );
  }
  if (report.squeezed) {
    lines.push(
      `WARNING: the ${report.squeezed.toUpperCase()} half could not reach its floor on this window — ` +
        (report.squeezed === "macro"
          ? "the invariants alone do not fit; read what is here and pull detail by key rather than assuming the map was seen."
          : report.squeezed === "micro"
            ? "the job and its evidence do not fit; narrow the ask or raise the context window."
            : "neither half fits; this window is too small for any honest attempt at this ask."),
    );
  }
  lines.push(
    "The MACRO half is the map of what exists and how to reach it; the MICRO half is what this turn is " +
      "about. Detail is pulled from MACRO by key, never re-inlined wholesale.",
  );
  return lines.join("\n");
}

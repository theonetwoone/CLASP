// Scoped delegation: the model may split independent analysis or one bounded
// implementation package into a fresh child context. The host, not this tool,
// owns provider selection, registry isolation, mutation boundaries, and budgets.

import {
  DelegatedTaskRequest,
  DelegatedTaskResult,
  Registry,
  ToolResult,
} from "./registry";

const MAX_PACKAGES = 5;
const MAX_GOAL_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 12_000;
const MAX_SCOPE_ITEMS = 24;
const MAX_RESULT_CHARS = 7_000;

function cleanText(value: unknown, max: number): string {
  return String(value ?? "").trim().slice(0, max);
}

function cleanScope(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const s = cleanText(item, 500).replace(/\\/g, "/");
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= MAX_SCOPE_ITEMS) break;
  }
  return out;
}

export function parseDelegatedTasks(raw: unknown): {
  tasks?: DelegatedTaskRequest[];
  error?: string;
} {
  if (!Array.isArray(raw) || raw.length < 1) {
    return { error: "tasks must contain at least one work package" };
  }
  if (raw.length > MAX_PACKAGES) {
    return { error: `at most ${MAX_PACKAGES} work packages may run at once` };
  }
  const tasks: DelegatedTaskRequest[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { error: `tasks[${index}] must be an object` };
    }
    const obj = item as Record<string, unknown>;
    const goal = cleanText(obj.goal, MAX_GOAL_CHARS);
    if (!goal) return { error: `tasks[${index}].goal is required` };
    if (obj.role !== "analyze" && obj.role !== "implement") {
      return { error: `tasks[${index}].role must be analyze or implement` };
    }
    const role = obj.role;
    const scope = cleanScope(obj.scope);
    if (role === "implement" && scope.length < 1) {
      return {
        error:
          `tasks[${index}] is an implementation package and requires an explicit ` +
          "project-relative scope",
      };
    }
    const requestedIterations = Math.floor(Number(obj.maxIterations));
    tasks.push({
      goal,
      context: cleanText(obj.context, MAX_CONTEXT_CHARS) || undefined,
      role,
      scope,
      maxIterations: Number.isFinite(requestedIterations)
        ? Math.max(8, Math.min(50, requestedIterations))
        : undefined,
    });
  }
  const implementations = tasks.filter((task) => task.role === "implement");
  if (implementations.length > 1 || (implementations.length === 1 && tasks.length > 1)) {
    return {
      error:
        "implementation packages run one at a time; use parallel batches only for independent analysis",
    };
  }
  return { tasks };
}

function renderResult(result: DelegatedTaskResult): string {
  const label = `PACKAGE ${result.index + 1} [${result.role}]`;
  const state =
    `${result.stopReason}` +
    (result.blocked ? " · blocked" : "") +
    (result.workspaceMutated ? " · workspace changed" : " · no workspace change") +
    (result.rolledBack?.length ? ` · rolled back ${result.rolledBack.length}` : "") +
    (result.auditStatus ? ` · audit ${result.auditStatus}` : "");
  // The handle is the address of everything the child did not send. A package whose bands
  // were published is answered later by `ask_child`; one without a handle has no depth to
  // ask, and then the body IS the receipt (rendered below) rather than being dropped.
  const handle = result.handle ? ` · handle ${result.handle}` : "";
  const body = cleanText(result.summary, MAX_RESULT_CHARS) || "(no summary returned)";
  const verified = cleanText(result.verified, 1_500);
  // The allowance the child was given, and WHERE IT CAME FROM — stated whenever it exists,
  // because a `budget` stop is only readable next to the allowance it stopped against.
  //
  // The provenance is not decoration. Saying "1/N of the run" for an allowance that was
  // derived from the package's own units is a false claim about the RUN's budget, and it was
  // read as one: MEASURED (`run_mukzppg6_9pfm66`, 2026-09-28) — a run configured with no
  // token cap at all was told its three packages each had "budget 135,000 (1/3 of the run)",
  // and the parent's own progress record concluded "the run token budget already stopped
  // three delegated packages" and "fan-out is not available", then checkpointed the run
  // incomplete after ~408k uncapped tokens. The share is named as a share only when the
  // run's remaining allowance is what actually reduced it (`budgetFromRunShare`).
  const units =
    result.budgetUnits && result.budgetUnits > 0
      ? `${result.budgetUnits} unit(s) this package owns`
      : "the units this package owns";
  const budget =
    typeof result.tokenBudget === "number"
      ? ` · allowance ${result.tokenBudget.toLocaleString()}` +
        (result.budgetFromRunShare
          ? result.parallelPackages && result.parallelPackages > 1
            ? ` (the run's remaining allowance split ${result.parallelPackages} ways, below this package's own need` +
              (typeof result.budgetNeed === "number"
                ? ` of ${result.budgetNeed.toLocaleString()})`
                : ")")
            : " (reduced by the run's remaining allowance)"
          : ` (the measured need for ${units})`)
      : "";
  const tail = [
    ...(result.budgetNote ? [`Budget note: ${cleanText(result.budgetNote, 600)}`] : []),
    /**
     * §37 finding 3: `budgetNeed` became work + closing turn and the receipt still called the sum
     * "the measured need for N unit(s)", which reads as if the closing reserve were work for the
     * units. The parts are named here, and only when both are known — a result from before the
     * reserve existed states nothing rather than a guessed split.
     */
    ...(typeof result.workNeed === "number" && typeof result.conclusionReserve === "number"
      ? [
          `Budget parts: ${result.workNeed.toLocaleString()} for the units` +
            (result.conclusionReserve > 0
              ? ` + ${result.conclusionReserve.toLocaleString()} for the closing turn`
              : " (no closing reserve)") +
            ` = ${(result.workNeed + result.conclusionReserve).toLocaleString()}.`,
        ]
      : []),
    ...(verified ? [`Verification reported by child: ${verified}`] : []),
    `Iterations ${result.iterations}; tokens ${result.usage.prompt + result.usage.completion}`,
  ];
  /**
   * THE RECEIPT IS WHAT THE HEAD GETS; THE BODY STAYS WHERE IT WAS WRITTEN.
   *
   * A package that published a banded self-view is represented by what it did, the refs that
   * prove it, the host's confidence in it, what it left open, and its handle. Re-sending the
   * body here is what made a summary unverifiable AND un-askable at the same time: the head
   * could neither re-check it nor get more out of the child, so the only recourse was to buy
   * the whole package again — the measured NORDFIX shape, 19 of 20 packages dead on their
   * allowance and no way back into any of them.
   */
  if (result.receipt) {
    const receipt = result.receipt;
    return [
      `${label}: ${state}${handle}${budget}`,
      `What was done: ${cleanText(receipt.whatWasDone, MAX_RESULT_CHARS)}`,
      ...(receipt.evidenceRefs.length
        ? [`Evidence refs: ${receipt.evidenceRefs.join(", ")}`]
        : ["Evidence refs: none reported — treat every claim here as unchecked."]),
      `Confidence: ${receipt.confidence} (${cleanText(receipt.confidenceBasis, 300)})`,
      ...(receipt.openQuestions.length
        ? [`Open questions: ${receipt.openQuestions.map((item) => cleanText(item, 300)).join(" · ")}`]
        : ["Open questions: none reported."]),
      `Detail kept by the child: ${cleanText(receipt.detail, 400)}`,
      ...tail,
    ].join("\n");
  }
  return [`${label}: ${state}${handle}${budget}`, body, ...tail].join("\n");
}

/**
 * The handles a batch just created, appended to its result.
 *
 * Within a run this is where the head learns what it can ask: `compileContext` runs once, at
 * the start of a run, so the macro handle index cannot contain a child dispatched later in
 * that same run. The tool result is the one place the head is certainly looking at the moment
 * the handles come into existence, so the index rides here too — with the one rule that
 * matters, because a capability that must be remembered is a capability that is not used.
 */
export function renderHandleFooter(results: DelegatedTaskResult[]): string {
  const handles = results
    .filter((result) => typeof result.handle === "string" && result.handle)
    .map((result) => {
      const receipt = result.receipt;
      const state = receipt
        ? `${receipt.confidence} confidence · ${receipt.evidenceRefs.length} ref(s)`
        : result.stopReason;
      return `- ${result.handle} · ${result.role} · ${state} · ${result.openQuestions?.length || 0} open question(s)`;
    });
  if (!handles.length) return "";
  return [
    "HANDLES THIS BATCH — the bodies stayed in each child's own run directory; ask one rather than re-reading:",
    ...handles,
    "ask_child {child, question, budget} answers from that child's own compacted bands in one bounded call with no tools;",
    "add allowFetch: true only when the answer must come from re-reading the child's own units. A pin can be reopened with evidence_open at no model cost.",
  ].join("\n");
}

export function delegatedResultAccepted(result: DelegatedTaskResult): boolean {
  return (
    result.stopReason === "finished" &&
    result.blocked !== true &&
    result.auditStatus !== "unverified"
  );
}

/**
 * THE REVERT SWITCH FOR THE PARTIAL-BATCH SETTLEMENT, read INSIDE the production functions
 * that build the receipt (`batchSettlement`, `renderBatchSettlement`, `renderUnfinishedLines`),
 * never at a call site — the same shape every other switch in this repo uses, so the checks
 * cannot drive the reverted world by accident.
 *
 * MEASURED (live user run `run_muranob0_q2rz6x`, 2026-10-02T18:28:48Z, batch 1 of the NORDFIX
 * redesign): `b1_pkg2` FINISHED and was verified (113,481 tokens) and `b1_pkg1` stopped
 * `incomplete` holding 148,658 of its 240,000 allowance (91,342 spent). `delegate_tasks`
 * returned `ok:false` with the single sentence "one or more delegated packages did not finish
 * verified", so the parent could see NEITHER which package was usable NOR why the other
 * stopped — and re-bought the whole batch 34 seconds later (`host_delegate_2`, 309,290 more
 * child tokens). 204k of child work, including a verified package, was discarded by one
 * sibling's stop.
 */
export const REVERT_PARTIAL_BATCH_ACCEPTANCE_ENV = "CLASP_REVERT_PARTIAL_BATCH_ACCEPTANCE";

function partialBatchAcceptanceReverted(): boolean {
  return process.env[REVERT_PARTIAL_BATCH_ACCEPTANCE_ENV] === "1";
}

/** One package of a batch that did not return a usable receipt, named by the host's own facts. */
export interface UnfinishedDelegatedPackage {
  /** Position in the batch the model sent — the same `index` the child result carries. */
  index: number;
  role: DelegatedTaskResult["role"];
  stopReason: string;
  /** Why it is not usable, before any wording: the `delegatedResultAccepted` limb that failed. */
  cause: string;
  /** The child's own account of why it stopped (its terminal summary), bounded. */
  reason: string;
  /** `child:<runId>` when the child published one — the package is still askable. */
  handle?: string;
}

/** What a returned batch actually settled, computed from per-package facts only. */
export interface DelegatedBatchSettlement {
  accepted: number;
  requested: number;
  /** True when EVERY requested package returned a usable receipt. */
  complete: boolean;
  /**
   * The accepted packages' units: the receipts the parent may act on, and the units that are
   * already covered. Recorded here so a reader never has to re-derive acceptance.
   */
  acceptedUnits: string[];
  unfinished: UnfinishedDelegatedPackage[];
}

/**
 * SETTLE A RETURNED BATCH BY PACKAGE, from the same predicate every other consumer reads.
 *
 * The unit lists come from the REQUEST (the `scope` the model sent), because
 * `DelegatedTaskResult` carries no scope of its own and the request is the only honest source —
 * this is the reading `loop.ts` already uses for the host route.
 */
export function batchSettlement(
  results: readonly DelegatedTaskResult[],
  requestedScopes: ReadonlyArray<readonly string[] | undefined> = [],
): DelegatedBatchSettlement {
  if (partialBatchAcceptanceReverted()) {
    // Today's behaviour, exactly: no per-package settlement exists, so a batch is either fully
    // settled or not settled at all and nothing downstream can name the usable half.
    const allAccepted =
      results.length > 0 && results.every((result) => delegatedResultAccepted(result));
    return {
      accepted: allAccepted ? results.length : 0,
      requested: results.length,
      complete: allAccepted,
      acceptedUnits: [],
      unfinished: allAccepted
        ? []
        : results
            .filter((result) => !delegatedResultAccepted(result))
            .map((result) => ({
              index: result.index,
              role: result.role,
              stopReason: String(result.stopReason || "unknown"),
              cause: "not accepted",
              reason: "",
            })),
    };
  }
  const unitsOf = (index: number): string[] =>
    (requestedScopes[index] || [])
      .map((unit) => String(unit || "").replace(/\\/g, "/").trim())
      .filter(Boolean);
  const acceptedUnits: string[] = [];
  const unfinished: UnfinishedDelegatedPackage[] = [];
  let accepted = 0;
  for (const [position, result] of results.entries()) {
    if (delegatedResultAccepted(result)) {
      accepted += 1;
      for (const unit of unitsOf(position)) {
        if (!acceptedUnits.includes(unit)) acceptedUnits.push(unit);
      }
      continue;
    }
    unfinished.push({
      index: result.index,
      role: result.role,
      stopReason: String(result.stopReason || "unknown"),
      cause:
        result.stopReason === "blocked" && result.blocked === true
          ? // The delegation circuit breaker: no child ever ran, so the reason is the host's own refusal
            // and must be named as such. MEASURED (live run_murejt47_hbk8i1 batch 3): this used to read
            // "stopped error" five times over, which the parent could only read as five crashed children.
            `delegation refused before it ran: ${cleanText(result.summary, 200) || "the batch was not bought"}`
          : result.stopReason !== "finished"
            ? `stopped ${String(result.stopReason || "without a stop reason")}`
            : result.blocked === true
              ? "the child declared itself blocked"
              : "the child's work was not verified",
      reason: cleanText(result.summary, 600),
      ...(result.handle ? { handle: result.handle } : {}),
    });
  }
  return {
    accepted,
    requested: results.length,
    complete: results.length > 0 && accepted === results.length,
    acceptedUnits,
    unfinished,
  };
}

/**
 * The settlement as the parent reads it. A partial batch must never be mistakable for a
 * complete one, and the accepted receipts must never be mistakable for nothing: both halves
 * are stated, with the counts, before any package line.
 */
export function renderBatchSettlement(settlement: DelegatedBatchSettlement): string {
  if (partialBatchAcceptanceReverted()) return "";
  const total = settlement.requested;
  if (!total) return "";
  const lines = [
    `BATCH SETTLEMENT: ${settlement.accepted} of ${total} package(s) accepted` +
      (settlement.complete
        ? " — the batch is complete and every receipt below is verified work."
        : ` — this batch is INCOMPLETE: ${total - settlement.accepted} package(s) did not return a usable receipt.`),
  ];
  for (const package_ of settlement.unfinished) {
    lines.push(
      `Unfinished: package ${package_.index + 1} [${package_.role}] — ${package_.cause} (stopReason ${package_.stopReason})` +
        (package_.handle ? ` · handle ${package_.handle}` : "") +
        (package_.reason ? ` · its own reason: ${package_.reason}` : ""),
    );
  }
  if (settlement.accepted > 0) {
    lines.push(
      "The accepted receipts ARE usable and their units count as covered" +
        (settlement.acceptedUnits.length
          ? ` (${settlement.acceptedUnits.length} unit(s): ${settlement.acceptedUnits.slice(0, 12).join(", ")})`
          : "") +
        " — synthesize from them instead of buying those units again." +
        (settlement.complete
          ? ""
          : " The unfinished package(s) above are NOT covered: do them here, re-delegate only those" +
            (settlement.acceptedUnits.length ? " units" : "") +
            ", or finish with your own account of what remains."),
    );
    if (!settlement.complete) {
      lines.push(
        `Verified work in this batch: ${settlement.accepted} package(s) finished and verified; ` +
          `${total - settlement.accepted} did not. A partial batch is not a complete one.`,
      );
    }
  } else {
    lines.push(
      "No package in this batch returned a usable receipt — nothing here is verified work.",
    );
  }
  return lines.join("\n");
}

export function registerDelegateTools(registry: Registry): void {
  registry.register({
    name: "delegate_tasks",
    description:
      "Run fresh-context, bounded child-agent work packages. Use 2-5 analyze packages in parallel " +
      "when independent inspection would flood the parent context, or one implement package with an " +
      "explicit file/directory scope. Children cannot delegate again or mutate durable memory. " +
      "Each result comes back as a RECEIPT — what was done, its evidence refs, the host's confidence, " +
      "what the child left open, and a durable handle (`child:<runId>`). The child's bodies stay in its " +
      "own run directory; `ask_child` answers a follow-up from the child's own compacted bands when a " +
      "receipt is not enough to check a claim that decides your next action. " +
      "A child result is evidence to inspect, not permission for the parent to skip verification.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description:
            "1-5 packages: {goal, role:'analyze'|'implement', context?, scope?, maxIterations?}. " +
            "Parallel batches must be analyze-only; implement runs alone and scope is required.",
          items: {
            type: "object",
            properties: {
              goal: { type: "string" },
              role: { type: "string", enum: ["analyze", "implement"] },
              context: { type: "string" },
              scope: { type: "array", items: { type: "string" } },
              maxIterations: { type: "integer", minimum: 8, maximum: 50 },
            },
            required: ["goal", "role"],
          },
        },
      },
      required: ["tasks"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      if (!ctx.delegateTasks) {
        return {
          ok: false,
          output: "",
          error: "delegation is unavailable in this host or from a delegated child",
        };
      }
      const parsed = parseDelegatedTasks(args.tasks);
      if (!parsed.tasks) return { ok: false, output: "", error: parsed.error };
      const results = await ctx.delegateTasks(parsed.tasks);
      /**
       * `ok` STAYS FALSE FOR A PARTIAL BATCH, and that is argued from its readers rather than
       * from taste. The call did not do what was asked, and two consumers treat `ok` as the
       * batch's own verdict: the host route's status line (`loop.ts`, "verified" vs
       * "unverified") and the no-progress counters (`noteDelegatedBatchServed`). Making it true
       * would report a half-done batch as a verified one — the opposite of what this fix is for.
       * What changes is that the failure is SPECIFIC: the settlement below names the accepted
       * receipts, the units they cover, and every unfinished package with its own reason, so a
       * parent can act on the half that worked instead of re-buying the batch (the measured
       * 204k-token loss).
       *
       * `CLASP_REVERT_PARTIAL_BATCH_ACCEPTANCE=1` is read HERE, inside the handler that builds
       * the result (never at a call site), and restores today's receipt byte-for-byte: no
       * `settlement` key in `data`, no header in `output`, and the original one-sentence error.
       */
      const reverted = partialBatchAcceptanceReverted();
      const settlement = batchSettlement(
        results,
        parsed.tasks.map((task) => task.scope),
      );
      const ok =
        results.length === parsed.tasks.length &&
        results.every(delegatedResultAccepted);
      const footer = renderHandleFooter(results);
      const settlementLine = renderBatchSettlement(settlement);
      const unfinishedLine = settlement.unfinished
        .map(
          (item) =>
            `package ${item.index + 1} [${item.role}] ${item.cause} (stopReason ${item.stopReason})`,
        )
        .join("; ");
      return {
        ok,
        output: [settlementLine, results.map(renderResult).join("\n\n"), footer]
          .filter(Boolean)
          .join("\n\n"),
        ...(ok
          ? {}
          : {
              error: reverted
                ? "one or more delegated packages did not finish verified. Preserve the partial evidence; " +
                  "if the parent ask capped delegation calls, finish blocked instead of violating that cap."
                : (settlement.accepted > 0
                    ? `${settlement.accepted} of ${settlement.requested} delegated package(s) finished verified and their receipts below ARE usable; ` +
                      `${settlement.requested - settlement.accepted} did not return a usable receipt — ${unfinishedLine}. `
                    : `${settlement.requested} delegated package(s) returned no usable receipt — ${unfinishedLine}. `) +
                  "Preserve the partial evidence; " +
                  "if the parent ask capped delegation calls, finish blocked instead of violating that cap.",
            }),
        data: {
          packages: results,
          workspaceMutated: results.some((result) => result.workspaceMutated === true),
          ...(reverted ? {} : { settlement }),
        },
      };
    },
    toolsets: ["core"],
    tier: "workspace",
  });
}

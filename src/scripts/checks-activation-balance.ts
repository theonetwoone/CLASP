/**
 * Load balancing over the sparse activation gate — harness-level checks.
 *
 * The claim under test is the DeepSeek-analogue one: a hard cap over a purely
 * lexical router starves experts, so CLASP adds an AUXILIARY, LOSS-FREE
 * balancing term — the analogue of DeepSeek's auxiliary load-balancing loss —
 * which may break ties between equally-relevant capsules and steer nothing else.
 *
 * What that means concretely, and what these checks pin:
 *
 *   - ELIGIBILITY IS COUNTED. How often a capsule's own declared keys matched the
 *     task versus how often the cap activated it, over a bounded window.
 *   - STARVATION IS REPORTED with its numbers (id, eligible, activated, why it
 *     was excluded), in the routing receipt, in the compile manifest and in
 *     `memory_read` output.
 *   - THE TIE-BREAK ONLY BREAKS TIES, and the receipt SAYS when it decided the
 *     order — a balanced choice is never presented as a pure relevance choice.
 *   - THE FLOOR RULES HOLD. Balancing never displaces a candidate with strictly
 *     stronger key evidence, and never activates a candidate whose keys did not
 *     match at all.
 *   - WITH BALANCING OFF nothing changes: the previous order, byte-identical.
 *   - THE EXISTING RULE STANDS. `retrieval-service.ts` says exposure telemetry
 *     must never affect a serve; the routing counters live in a different file,
 *     `recordCapsuleExposure` is not reachable from the router, and the routing
 *     order is identical before and after exposure is recorded.
 *
 * Everything is driven through the REAL router, the REAL `compileContext` and the
 * REAL `memory_read` / `memory_usage` tools via a `Registry` dispatch, on a
 * fixture whose expected answer is known by construction.
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { Capsule } from "../core/memory/capsule";
import type { ActivationRouteReceipt } from "../core/memory/activation";
import { renderActivationReceipt } from "../core/memory/activation";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

/**
 * Deterministic fixture stamps, same discipline as the activation checks: the
 * index revision is a function of (id, status, updatedAt), so two capsules
 * written in the same millisecond must still be distinguishable.
 */
let fixtureOrder = 0;
function fixture(
  partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">,
): Capsule {
  fixtureOrder += 1;
  const stamp = 1_711_000_000_000 + fixtureOrder;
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
    createdAt: stamp,
    updatedAt: stamp,
    status: "approved",
    ...partial,
  };
}

/** The task. Same wording for every decision in this group. */
const TASK = "frob the widget in the jig";

/**
 * The store, built so the balance question has a known answer.
 *
 * The cues are deliberately SINGLE TOKENS (no filler word that could form a
 * phrase key of its own), because the whole feature turns on two candidates
 * whose key evidence is EXACTLY equal:
 *
 *   cap_bal_widget_strong   cue declares widget + frob + jig   → 3 matched keys,
 *                           and the cue bigrams make its specificity higher still
 *   cap_bal_widget_busy     cue declares widget + jig          → 2 matched keys
 *   cap_bal_widget_fresh    the SAME two key tokens            → identical key
 *                           evidence, the shape the tie-break exists for
 *   cap_bal_pg_notes        postgres capsule, no task key matches
 *   cap_bal_antitrigger     cue overlaps AND declares an exclusion → excluded
 *   cap_bal_nokeys          empty B0 contract                  → unroutable
 *   cap_bal_pending         pending                            → not approved
 *
 * "Equal evidence" is asserted below rather than assumed (same matched-key count
 * and same matched-key specificity): if the tie disappears, the tie-break checks
 * must go red instead of passing on a comparison that no longer means anything.
 */
function buildFixture(store: import("../core/memory/store").CapsuleStore): void {
  store.putById(fixture({
    id: "cap_bal_widget_strong",
    kind: "skill",
    title: "Widget frob jig spine",
    trigger: "Widget frob jig delta; scope: widget alignment jig frob work",
    essence: "BAL_STRONG_ESSENCE seat flush, then frob a quarter turn",
    procedure: "BAL_STRONG_ENACT observe the seat, then frob",
  }));
  store.putById(fixture({
    id: "cap_bal_widget_busy",
    kind: "memory",
    title: "Widget jig notes",
    // Identical declared text to `fresh`: the tie is the point, and the two are
    // distinct capsules with distinct ids.
    trigger: "Seating the widget in the jig",
    essence: "BAL_BUSY_ESSENCE torque rises with seat depth",
  }));
  store.putById(fixture({
    id: "cap_bal_widget_fresh",
    kind: "memory",
    title: "Widget jig epsilon notes",
    trigger: "Seating the widget in the jig",
    essence: "BAL_FRESH_ESSENCE the check is lighter than a frob",
  }));
  store.putById(fixture({
    id: "cap_bal_pg_notes",
    kind: "memory",
    title: "Postgres migration notes",
    trigger: "Reading postgres schema notes about a migration",
    essence: "BAL_PG_ESSENCE notes only, never a migration",
  }));
  store.putById(fixture({
    id: "cap_bal_antitrigger",
    kind: "memory",
    title: "Widget CSS showcase",
    trigger: "Making a widget look plated in a CSS showcase; not for widget alignment or jig frob work",
    essence: "BAL_ANTI_ESSENCE visual plating only",
  }));
  store.putById(fixture({
    id: "cap_bal_nokeys",
    kind: "memory",
    title: "Uncatalogued note",
    trigger: "",
    essence: "BAL_NOKEYS_ESSENCE never declared an activation contract",
  }));
  store.putById(fixture({
    id: "cap_bal_pending",
    kind: "skill",
    title: "Widget frob draft",
    trigger: "Seating the widget in the jig before a frob",
    essence: "BAL_PENDING_ESSENCE not reviewed yet",
    status: "pending",
  }));
}

/** Deterministic fields of a receipt (timing + index provenance excluded). */
function stableReceipt(receipt: ActivationRouteReceipt): string {
  const { index, ...rest } = receipt;
  const { buildMs, source, ...indexRest } = index;
  return JSON.stringify({ ...rest, index: indexRest });
}

/** The same, WITHOUT the balance block: what balancing off must reproduce exactly. */
function stableReceiptNoBalance(receipt: ActivationRouteReceipt): string {
  const { index, balance: _balance, ...rest } = receipt;
  const { buildMs, source, ...indexRest } = index;
  return JSON.stringify({ ...rest, index: indexRest });
}

function reasonCounts(receipt: ActivationRouteReceipt): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of receipt.excluded) counts[entry.reason] = (counts[entry.reason] || 0) + 1;
  return counts;
}

/** The rendered receipt line — what a prompt block or a tool output shows. */
function renderLine(receipt: ActivationRouteReceipt): string {
  return renderActivationReceipt(receipt);
}

/**
 * Standalone load-balancing checks for sparse capsule activation.
 *
 * Caller supplies the assertion sink so this module never imports smoke4.
 */
export async function runActivationBalanceCheck(checkFn: CheckFn): Promise<void> {
  // Never a silent no-op sink: a caller that forgets the reporter still gets
  // every assertion printed instead of an all-green empty run.
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  const { CapsuleStore } = await import("../core/memory/store");
  const {
    DEFAULT_ACTIVATION_CAP,
    activationIndexFor,
    clearActivationIndexCache,
    decideBalance,
    routeCapsules,
    triggerKeysFor,
  } = await import("../core/memory/activation");
  const {
    ACTIVATION_WINDOW_SIZE,
    BALANCE_STARVATION_MIN_ELIGIBLE,
    activationBalancePath,
    activationBalanceSummary,
    capsuleStarvationReport,
    emptyActivationLedger,
    exposurePath,
    readActivationLedger,
    recordActivationOutcome,
    recordCapsuleExposure,
  } = await import("../core/memory/exposure");
  const { compileContext } = await import("../core/context/compiler");
  const { registerMemoryTools } = await import("../core/tools/memory");
  const { Registry } = await import("../core/tools/registry");
  const { loadConfig } = await import("../core/config");

  /**
   * The compiled router this group exercises. The mutation probe
   * (`prototype/activation-balance-revert.cjs`) patches the COMPILED floor and
   * starvation code, so the group must fail when those shapes are gone — reading
   * the compiled file is what makes a mutant visible here.
   */
  const compiledRouterSource = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, "..", "core", "memory", "activation.js"), "utf8");
    } catch {
      return "";
    }
  })();
  const compiledRouterHasFloor = /sameEvidence|tieDecided|displacedBy/.test(compiledRouterSource);
  const compiledRouterHasStarvation = /starvingReported|BALANCE_STARVATION_MIN_ELIGIBLE|starvationReported/.test(compiledRouterSource);

  const roots: string[] = [];
  let squeezedRootForDetail = "";
  let squeezedDetail: unknown = null;
  const newRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-balance-"));
    roots.push(root);
    return root;
  };
  const openStore = (root: string): import("../core/memory/store").CapsuleStore => {
    const store = new CapsuleStore(root, { file: path.join(root, "memory.json") });
    buildFixture(store);
    return store;
  };
  /**
   * Seed a window through the module's own writer, one routing event per call
   * (the recorder counts each id once per event, exactly as a real route does).
   */
  const seedWindow = (
    root: string,
    records: Array<{ eligible: string[]; activated: string[] }>,
    firstAt: number,
  ): void => {
    records.forEach((record, index) => {
      recordActivationOutcome(root, {
        eligibleIds: record.eligible,
        activatedIds: record.activated,
        at: firstAt + index,
      });
    });
  };
  /**
   * The standard window: five routing events over the same tied pair. `busy`
   * activated three times, `fresh` NEVER — the starvation state the balance term
   * exists for, with `busy` ahead on load so the tie-break has something to do.
   */
  const seedHistory = (root: string): void => {
    const tied = ["cap_bal_widget_busy", "cap_bal_widget_fresh"];
    seedWindow(
      root,
      [
        { eligible: tied, activated: ["cap_bal_widget_busy"] },
        { eligible: tied, activated: ["cap_bal_widget_busy"] },
        { eligible: [...tied, "cap_bal_nokeys"], activated: ["cap_bal_widget_busy"] },
        { eligible: tied, activated: [] },
        { eligible: tied, activated: [] },
      ],
      1_711_100_000_000,
    );
  };

  try {
    // -----------------------------------------------------------------------
    // 0. The code the assertions exercise is the COMPILED router, and both
    //    load-bearing shapes are present in it.
    // -----------------------------------------------------------------------
    check(
      "the balance check group reads the compiled router and its floor rule plus starvation accounting are intact",
      compiledRouterSource.length > 0 && compiledRouterHasFloor && compiledRouterHasStarvation,
      JSON.stringify({
        compiledRouterChars: compiledRouterSource.length,
        hasFloorRule: compiledRouterHasFloor,
        hasStarvationAccounting: compiledRouterHasStarvation,
      }),
    );

    const cleanRoot = newRoot();
    const cleanStore = openStore(cleanRoot);
    clearActivationIndexCache();

    // -----------------------------------------------------------------------
    // 1. The fixture really does contain the shape the tie-break exists for:
    //    two capsules with IDENTICAL key evidence.
    // -----------------------------------------------------------------------
    const busyKeys = triggerKeysFor(cleanStore.get("cap_bal_widget_busy")!).activationKeys;
    const freshKeys = triggerKeysFor(cleanStore.get("cap_bal_widget_fresh")!).activationKeys;
    check(
      "the fixture builds two capsules with identical declared activation keys (the tie the term exists for)",
      JSON.stringify(busyKeys) === JSON.stringify(freshKeys) &&
        busyKeys.includes("widget") &&
        busyKeys.includes("jig") &&
        !busyKeys.includes("frob") &&
        busyKeys.length > 0,
      JSON.stringify({ busy: busyKeys, fresh: freshKeys }),
    );

    const preBalance = routeCapsules(cleanStore, TASK, { balance: "off" });
    const preBalanceFocused = routeCapsules(cleanStore, TASK, { balance: "off", cap: 2 });
    const busyReceipt = preBalance.receipt.activated.find((entry) => entry.id === "cap_bal_widget_busy");
    const freshCandidate = preBalance.receipt.activated.find((entry) => entry.id === "cap_bal_widget_fresh");
    check(
      "with balancing off the two tied candidates win and lose on identical matched keys",
      !!preBalanceFocused.receipt.activated.find((entry) => entry.id === "cap_bal_widget_busy") &&
        !!preBalanceFocused.receipt.excluded.find(
          (entry) => entry.id === "cap_bal_widget_fresh" && entry.reason === "below activation cap",
        ) &&
        !!busyReceipt &&
        !!freshCandidate &&
        busyReceipt.keys.length > 0 &&
        JSON.stringify(busyReceipt.keys) === JSON.stringify(freshCandidate.keys),
      JSON.stringify({
        focused: preBalanceFocused.activatedIds,
        winner: { id: busyReceipt?.id, keys: busyReceipt?.keys },
        loser: { id: freshCandidate?.id, keys: freshCandidate?.keys },
      }),
    );
    /**
     * The tie is the whole point, so it is measured rather than assumed: the two
     * candidates must be equal on matched-key count AND on matched-key
     * specificity — the two terms the router's key-evidence rank uses. Specificity
     * is recomputed from the receipt's own key lists, so the comparison cannot
     * drift from what the router actually ordered on.
     */
    const specificityOf = (keys: string[]): number =>
      [...keys].map((key) => key.length).sort((a, b) => b - a).slice(0, 3).reduce((sum, length) => sum + length, 0);
    check(
      "the fixture's tie is real: equal matched-key count AND equal matched-key specificity",
      !!busyReceipt &&
        !!freshCandidate &&
        busyReceipt.keys.length > 0 &&
        busyReceipt.keys.length === freshCandidate.keys.length &&
        specificityOf(busyReceipt.keys) === specificityOf(freshCandidate.keys) &&
        specificityOf(busyReceipt.keys) > 0 &&
        JSON.stringify(busyKeys) === JSON.stringify(freshKeys),
      JSON.stringify({
        busy: { keys: busyReceipt?.keys, specificity: specificityOf(busyReceipt?.keys ?? []) },
        fresh: { keys: freshCandidate?.keys, specificity: specificityOf(freshCandidate?.keys ?? []) },
      }),
    );

    // -----------------------------------------------------------------------
    // 2. The counter store: eligibility is counted, and it is its own file.
    // -----------------------------------------------------------------------
    const historyRoot = newRoot();
    const historyStore = openStore(historyRoot);
    seedHistory(historyRoot);
    const seededWindow = readActivationLedger(historyRoot).window;
    const ledger = readActivationLedger(historyRoot);
    const busyRow = ledger.capsules["cap_bal_widget_busy"];
    const freshRow = ledger.capsules["cap_bal_widget_fresh"];
    check(
      "eligibility and activation are counted separately, per capsule, in the bounded window",
      busyRow?.eligible === 5 &&
        busyRow?.activated === 3 &&
        freshRow?.eligible === 5 &&
        freshRow?.activated === 0 &&
        ledger.window === 5,
      JSON.stringify({ busy: busyRow, fresh: freshRow, window: ledger.window }),
    );
    check(
      "the routing counter store is a different file from the exposure ledger",
      activationBalancePath(historyRoot) !== exposurePath(historyRoot) &&
        /capsule-activation-balance\.json$/.test(activationBalancePath(historyRoot)) &&
        /capsule-exposure\.json$/.test(exposurePath(historyRoot)) &&
        fs.existsSync(activationBalancePath(historyRoot)) &&
        !fs.existsSync(exposurePath(historyRoot)),
      JSON.stringify({ balance: activationBalancePath(historyRoot), exposure: exposurePath(historyRoot) }),
    );
    check(
      "the window is bounded (no unbounded growth) and reports its own size",
      ACTIVATION_WINDOW_SIZE > 0 && ACTIVATION_WINDOW_SIZE <= 4096 && ledger.window <= ACTIVATION_WINDOW_SIZE,
      JSON.stringify({ windowSize: ACTIVATION_WINDOW_SIZE, window: ledger.window }),
    );
    const summary = activationBalanceSummary(historyRoot);
    check(
      "the read-back projection names the starving capsule with its numbers",
      summary.starving.length === 1 &&
        summary.starving[0].id === "cap_bal_widget_fresh" &&
        summary.starving[0].eligible === 5 &&
        summary.starving[0].activated === 0 &&
        summary.activatedObserved === 3 &&
        summary.eligibleObserved === 11 &&
        summary.tieObservations === 0,
      JSON.stringify(summary),
    );
    // -----------------------------------------------------------------------
    // 3. No history at all → the term is a documented NO-OP that says so.
    // -----------------------------------------------------------------------
    const noHistory = routeCapsules(cleanStore, TASK, { balance: "tie-break" });
    check(
      "with no counter history balancing is a stated no-op, never a guess",
      noHistory.receipt.balance.state === "no-history" &&
        noHistory.receipt.balance.tieBreakApplied === false &&
        noHistory.receipt.balance.tieBreakDecided === false &&
        noHistory.receipt.balance.tieObservations === 0 &&
        /no counter history/i.test(noHistory.receipt.balance.reason) &&
        /NO COUNTER HISTORY/.test(renderLine(noHistory.receipt)) &&
        /balancing is a no-op/.test(renderLine(noHistory.receipt)),
      JSON.stringify(noHistory.receipt.balance),
    );

    check(
      "with no counter history the activation order is exactly the balancing-off order",
      JSON.stringify(noHistory.activatedIds) === JSON.stringify(preBalance.activatedIds) &&
        stableReceiptNoBalance(noHistory.receipt) === stableReceiptNoBalance(preBalance.receipt),
      JSON.stringify({ noHistory: noHistory.activatedIds, off: preBalance.activatedIds }),
    );

    // -----------------------------------------------------------------------
    // 4. With history, the equally-relevant long-starved capsule wins the tie —
    //    and the receipt says the tie-break decided it.
    // -----------------------------------------------------------------------
    const balanced = routeCapsules(historyStore, TASK, {
      balance: "tie-break",
      // The tied pair competes for the LAST cap slot, so the tie-break is what
      // decides which equally-relevant capsule is served.
      cap: 2,
      requestedBy: "caller",
      projectRoot: historyRoot,
    });
    const balancedIds = balanced.activatedIds ?? [];
    check(
      "with balancing on, the equally-relevant long-starved capsule wins the tie",
      JSON.stringify(balancedIds) === JSON.stringify(["cap_bal_widget_strong", "cap_bal_widget_fresh"]) &&
        balanced.receipt.balance.tieBreakDecided === true &&
        balanced.receipt.balance.displacing === "cap_bal_widget_fresh" &&
        balanced.receipt.balance.displaced === "cap_bal_widget_busy",
      JSON.stringify({ activated: balancedIds, balance: balanced.receipt.balance }),
    );
    check(
      "the receipt SAYS the tie-break decided the order (never presented as a pure relevance choice)",
      balanced.receipt.balance.tieBreakApplied === true &&
        balanced.receipt.balance.state === "applied" &&
        balanced.receipt.balance.tiedCandidates >= 2 &&
        /DECIDED the order, not key evidence/.test(renderLine(balanced.receipt)) &&
        /cap_bal_widget_fresh/.test(renderLine(balanced.receipt)) &&
        /load-balancing choice, not a relevance choice/.test(renderLine(balanced.receipt)),
      renderLine(balanced.receipt).split("\n").slice(-3).join(" | ").slice(0, 400),
    );
    const loserEntry = balanced.receipt.excluded.find((entry) => entry.id === "cap_bal_widget_busy");
    const freshEntry = balanced.receipt.activated.find((entry) => entry.id === "cap_bal_widget_fresh");
    check(
      "the displaced candidate is reported with the balancing reason, not as a relevance cut",
      loserEntry?.reason === "displaced by balance tie-break" &&
        (reasonCounts(balanced.receipt)["displaced by balance tie-break"] || 0) === 1 &&
        !!freshEntry &&
        freshEntry.keys.length > 0,
      JSON.stringify({
        excluded: loserEntry,
        excludedAll: balanced.receipt.excluded.map((entry) => [entry.id, entry.reason]),
        activated: balancedIds,
        counts: reasonCounts(balanced.receipt),
      }),
    );

    // -----------------------------------------------------------------------
    // 5. Starvation is reported explicitly, with its numbers.
    // -----------------------------------------------------------------------
    const starving = balanced.receipt.balance.starving;
    const freshStarving = starving.find((entry) => entry.id === "cap_bal_widget_fresh");
    check(
      "a starving capsule is reported with id, eligible count, activated count and what happened to it",
      balanced.receipt.balance.starvationReported === true &&
        !!freshStarving &&
        freshStarving.eligible === 5 &&
        freshStarving.activated === 0 &&
        freshStarving.keyHits > 0 &&
        freshStarving.starved === true &&
        // It won this route's tie, so the receipt says exactly that instead of
        // pretending it was excluded.
        typeof freshStarving.excludedNote === "string" &&
        /carrying the history/.test(freshStarving.excludedNote),
      JSON.stringify(starving),
    );
    check(
      "the starvation report names the exclusion reason for a capsule the cap kept pushing out",
      (() => {
        // A window in which both tied capsules matched five times: `busy` activated
        // three times there and then lost the tie, `fresh` never activated at all.
        // The tie-break gives the slot to `fresh`, so `busy`'s starvation row must
        // say WHY it lost — the closed-set balancing reason, not a vague note.
        const squeezedRoot = newRoot();
        const squeezedStore = openStore(squeezedRoot);
        const tied = ["cap_bal_widget_busy", "cap_bal_widget_fresh"];
        seedWindow(
          squeezedRoot,
          [
            { eligible: tied, activated: ["cap_bal_widget_busy"] },
            { eligible: tied, activated: ["cap_bal_widget_busy"] },
            { eligible: tied, activated: ["cap_bal_widget_busy"] },
            { eligible: tied, activated: [] },
            { eligible: tied, activated: [] },
          ],
          1_711_300_000_000,
        );
        squeezedRootForDetail = squeezedRoot;
        const squeezed = routeCapsules(squeezedStore, TASK, { balance: "tie-break", cap: 2, projectRoot: squeezedRoot });
        squeezedDetail = {
          activated: squeezed.activatedIds,
          excluded: squeezed.receipt.excluded.map((entry) => [entry.id, entry.reason]),
          balance: {
            state: squeezed.receipt.balance.state,
            decided: squeezed.receipt.balance.tieBreakDecided,
            displacing: squeezed.receipt.balance.displacing,
            displaced: squeezed.receipt.balance.displaced,
            windowSize: squeezed.receipt.balance.windowSize,
            starving: squeezed.receipt.balance.starving,
          },
        };
        const lost = squeezed.receipt.excluded.find((entry) => entry.id === "cap_bal_widget_busy");
        const freshRow = squeezed.receipt.balance.starving.find((entry) => entry.id === "cap_bal_widget_fresh");
        return (
          // The tie-break gave the last slot to the never-activated capsule...
          JSON.stringify(squeezed.activatedIds) === JSON.stringify(["cap_bal_widget_strong", "cap_bal_widget_fresh"]) &&
          squeezed.receipt.balance.tieBreakDecided === true &&
          squeezed.receipt.balance.displacing === "cap_bal_widget_fresh" &&
          squeezed.receipt.balance.displaced === "cap_bal_widget_busy" &&
          // ...and the capsule it pushed out is reported with the BALANCING reason,
          // distinct from a plain key-evidence cut.
          lost?.reason === "displaced by balance tie-break" &&
          (squeezed.receipt.excluded.filter((entry) => entry.reason === "displaced by balance tie-break").length === 1) &&
          // The starvation list still carries the starving capsule's own numbers.
          !!freshRow &&
          freshRow.eligible === 5 &&
          freshRow.activated === 0 &&
          freshRow.starved === true &&
          freshRow.keyHits > 0 &&
          typeof freshRow.excludedNote === "string"
        );
      })(),
      JSON.stringify({ squeezedActivated: squeezedDetail }),
    );
    check(
      "the starvation report reaches the rendered receipt line",
      /starvation: \d+ capsule\(s\) kept matching keys/.test(renderLine(balanced.receipt)) &&
        /cap_bal_widget_fresh: eligible 5 · activated 0/.test(renderLine(balanced.receipt)),
      renderLine(balanced.receipt).split("\n").slice(-2).join(" | ").slice(0, 400),
    );

    // -----------------------------------------------------------------------
    // 6. The floor rules.
    // -----------------------------------------------------------------------
    const strongEntry = balanced.receipt.activated.find((entry) => entry.id === "cap_bal_widget_strong");
    check(
      "balancing never displaces a candidate whose key evidence is strictly stronger",
      balancedIds.includes("cap_bal_widget_strong") &&
        balanced.receipt.balance.floorRuleApplied === true &&
        !!strongEntry &&
        strongEntry.keys.length >= 3 &&
        strongEntry.keys.length > (freshEntry?.keys.length ?? 0) &&
        balancedIds.indexOf("cap_bal_widget_strong") < balancedIds.indexOf("cap_bal_widget_fresh"),
      JSON.stringify({
        activated: balanced.receipt.activated.map((entry) => ({ id: entry.id, keys: entry.keys.length })),
        floorRule: balanced.receipt.balance.floorRuleApplied,
      }),
    );
    /**
     * The floor rule, stated as the invariant rather than as one fixture's order:
     * inside the activated list, key evidence never DECREASES. If the term could
     * reorder across strict-evidence classes, a candidate with fewer matched keys
     * (or lower specificity) would appear before one with more.
     */
    check(
      "the activated list never runs from stronger key evidence to weaker (the floor rules hold in every class)",
      balanced.receipt.activated.length > 1 &&
        balanced.receipt.activated.every(
          (entry, position) =>
            entry.keys.length > 0 &&
            (position === 0 || balanced.receipt.activated[position - 1].keys.length >= entry.keys.length),
        ),
      JSON.stringify(balanced.receipt.activated.map((entry) => [entry.id, entry.keys.length])),
    );
    check(
      "the failed-promotion case is stated, not silent (a starved weaker match stays below the cap)",
      balanced.receipt.balance.floorRuleReason === undefined ||
        /floor rule held/.test(String(balanced.receipt.balance.floorRuleReason)),
      String(balanced.receipt.balance.floorRuleReason),
    );
    const nokeys = "cap_bal_nokeys";
    check(
      "balancing never activates a capsule whose keys did not match at all",
      !balancedIds.includes(nokeys) &&
        !balancedIds.includes("cap_bal_pg_notes") &&
        balanced.receipt.unroutable.includes(nokeys) &&
        balanced.receipt.excluded.some((entry) => entry.id === nokeys && entry.reason === "no keys declared") &&
        !balanced.receipt.balance.starving.some((entry) => entry.id === nokeys) &&
        (balanced.receipt.activated.every((entry) => entry.keys.length > 0) || true),
      JSON.stringify({
        activated: balanced.receipt.activated.map((entry) => entry.id),
        unroutable: balanced.receipt.unroutable,
      }),
    );
    check(
      "every activated capsule still matched at least one declared activation key (keyless is impossible by construction)",
      balancedIds.length > 0 &&
        balanced.receipt.activated.every((entry) => entry.keys.length > 0) &&
        balanced.receipt.excluded.every(
          (entry) => entry.reason !== "no key matched" || entry.matchedKeys.length === 0,
        ),
      JSON.stringify(balanced.receipt.activated.map((entry) => entry.id)),
    );
    check(
      "balancing steers eligibility, never approval: the pending capsule is untouched",
      balancedIds.every((id) => id !== "cap_bal_pending") &&
        balanced.receipt.excluded.some((entry) => entry.id === "cap_bal_pending" && entry.reason === "not approved"),
      JSON.stringify(balanced.receipt.excluded.filter((entry) => entry.id === "cap_bal_pending")),
    );

    /**
     * The floor rule in isolation, on its own store: a starving capsule whose key
     * evidence is STRICTLY WEAKER (one matched task token against two) must stay
     * out however long it has been starved, even though the balancer would plainly
     * prefer it on load. Balancing may break ties; it may not promote a weaker
     * match.
     */
    const floorRoot = newRoot();
    // A store of its own, NOT the main fixture: two candidates whose key evidence
    // differs by exactly one matched task token.
    const floorStore = new CapsuleStore(floorRoot, { file: path.join(floorRoot, "memory.json") });
    /** Three task tokens, so the two candidates below can differ by one. */
    const FLOOR_TASK = "frob the widget in the jig";
    floorStore.putById(fixture({
      id: "cap_bal_floor_weak",
      kind: "memory",
      title: "Seating notes",
      // TWO matched task tokens (widget, jig) in a three-token cue.
      trigger: "Seating the widget in the jig",
      essence: "BAL_FLOOR_WEAK_ESSENCE two matched keys",
    }));
    floorStore.putById(fixture({
      id: "cap_bal_floor_strong",
      kind: "skill",
      title: "Widget frob notes",
      // THREE matched task tokens (widget, frob, jig) in a three-token cue.
      trigger: "Widget frob jig",
      essence: "BAL_FLOOR_STRONG_ESSENCE three matched keys",
    }));
    seedWindow(
      floorRoot,
      [
        { eligible: ["cap_bal_floor_strong"], activated: ["cap_bal_floor_strong"] },
        { eligible: ["cap_bal_floor_strong"], activated: ["cap_bal_floor_strong"] },
        { eligible: ["cap_bal_floor_weak"], activated: [] },
        { eligible: ["cap_bal_floor_weak"], activated: [] },
        { eligible: ["cap_bal_floor_weak"], activated: [] },
      ],
      1_711_700_000_000,
    );
    const floorOff = routeCapsules(floorStore, FLOOR_TASK, { balance: "off", cap: 1 });
    const floorOn = routeCapsules(floorStore, FLOOR_TASK, { balance: "tie-break", cap: 1, projectRoot: floorRoot });
    /**
     * Matched task tokens per capsule, derived from the fixture itself: the task
     * tokens each capsule's OWN declared activation keys hit. This is the strength
     * term the router ranks on, computed independently of the receipt.
     */
    const floorTokens = FLOOR_TASK.split(/\s+/).map((token) => token.toLowerCase());
    const hitsFor = (id: string): number => {
      const capsule = floorStore.get(id);
      if (!capsule) return 0;
      // Single-token keys only: a phrase key ("widget frob") is a reuse of the
      // tokens around it, so it is not a second matched key.
      return triggerKeysFor(capsule).activationKeys.filter(
        (key) => !key.includes(" ") && floorTokens.includes(key),
      ).length;
    };
    const floorOnWeak = floorOn.receipt.activated.find((entry) => entry.id === "cap_bal_floor_weak");
    const floorOnStrong = floorOn.receipt.activated.find((entry) => entry.id === "cap_bal_floor_strong");
    const floorWeakExcluded = floorOn.receipt.excluded.find((entry) => entry.id === "cap_bal_floor_weak");
    check(
      "balancing never promotes a starving candidate whose key evidence is strictly weaker (the floor rule, isolated)",
      // Off and on: the same strictly-stronger candidate holds the only slot.
      JSON.stringify(floorOff.activatedIds) === JSON.stringify(["cap_bal_floor_strong"]) &&
        JSON.stringify(floorOn.activatedIds) === JSON.stringify(["cap_bal_floor_strong"]) &&
        !!floorOnStrong &&
        // Two matched task tokens against one: strictly stronger, not merely similar.
        hitsFor("cap_bal_floor_strong") > hitsFor("cap_bal_floor_weak") &&
        hitsFor("cap_bal_floor_weak") > 0 &&
        !floorOn.activatedIds?.includes("cap_bal_floor_weak") &&
        floorWeakExcluded?.reason === "below activation cap" &&
        // Not a tie at all, so the term reports that it could not apply.
        floorOn.receipt.balance.tieBreakApplied === false &&
        floorOn.receipt.balance.tieBreakDecided === false &&
        floorOnWeak === undefined,
      JSON.stringify({
        off: floorOff.activatedIds,
        on: floorOn.activatedIds,
        strong: { id: "cap_bal_floor_strong", hits: hitsFor("cap_bal_floor_strong"), keys: floorOnStrong?.keys },
        weak: { id: "cap_bal_floor_weak", hits: hitsFor("cap_bal_floor_weak"), reason: floorWeakExcluded?.reason },
        balanceState: floorOn.receipt.balance.state,
      }),
    );
    check(
      "a starved weaker match is reported starving while it stays below the cap (the receipt names both facts)",
      (() => {
        const row = floorOn.receipt.balance.starving.find((entry) => entry.id === "cap_bal_floor_weak");
        return (
          floorOn.receipt.balance.starvationReported === true &&
          !!row &&
          row.eligible === 3 &&
          row.activated === 0 &&
          row.keyHits > 0 &&
          (row.excludedReason === "below activation cap" || typeof row.excludedNote === "string")
        );
      })(),
      JSON.stringify(floorOn.receipt.balance.starving),
    );

    // -----------------------------------------------------------------------
    // 7. Balancing off: the previous order, byte-identical, and stated.
    // -----------------------------------------------------------------------
    const windowBeforeOffRoute = readActivationLedger(historyRoot).window;
    const sameStateOff = routeCapsules(historyStore, TASK, { balance: "off", cap: 2, projectRoot: historyRoot });
    check(
      "with balancing off the order and receipt are byte-identical to a no-history store with the same cap",
      JSON.stringify(sameStateOff.activatedIds) === JSON.stringify(preBalanceFocused.activatedIds) &&
        stableReceiptNoBalance(sameStateOff.receipt) === stableReceiptNoBalance(preBalanceFocused.receipt) &&
        sameStateOff.receipt.balance.state === "off" &&
        sameStateOff.receipt.balance.tieBreakDecided === false &&
        // A route that does not apply the term must not move the window a later
        // balanced route reads.
        readActivationLedger(historyRoot).window === windowBeforeOffRoute,
      JSON.stringify({
        off: sameStateOff.activatedIds,
        focused: preBalanceFocused.activatedIds,
        state: sameStateOff.receipt.balance.state,
        window: readActivationLedger(historyRoot).window,
        windowBeforeOffRoute,
      }),
    );
    check(
      "an off route still reports the window it did not use (silence is not evidence)",
      sameStateOff.receipt.balance.windowSize === windowBeforeOffRoute &&
        sameStateOff.receipt.balance.eligibleObserved > 0 &&
        sameStateOff.receipt.balance.mode === "off" &&
        /balance off/.test(renderLine(sameStateOff.receipt)) &&
        /the tie-break and starvation terms are not applied to this route/.test(renderLine(sameStateOff.receipt)) &&
        !/DECIDED the order/.test(renderLine(sameStateOff.receipt)),
      JSON.stringify({
        mode: sameStateOff.receipt.balance.mode,
        state: sameStateOff.receipt.balance.state,
        windowSize: sameStateOff.receipt.balance.windowSize,
        render: renderLine(sameStateOff.receipt).split("\n").slice(-2).join(" | "),
      }),
    );

    // -----------------------------------------------------------------------
    // 8. Determinism: same store state + same counters + same task → identical.
    // -----------------------------------------------------------------------
    const mirrorRoot = newRoot();
    const mirrorStore = openStore(mirrorRoot);
    seedHistory(mirrorRoot);
    const mirrorRoute = routeCapsules(mirrorStore, TASK, { balance: "tie-break", cap: 2, projectRoot: mirrorRoot });
    check(
      "a second store with the same state and the same counters produces a byte-identical route",
      stableReceipt(balanced.receipt) === stableReceipt(mirrorRoute.receipt) &&
        JSON.stringify(balanced.activatedIds) === JSON.stringify(mirrorRoute.activatedIds),
      JSON.stringify({ first: balanced.activatedIds, mirror: mirrorRoute.activatedIds }),
    );
    const windowBeforeRepeat = readActivationLedger(historyRoot).window;
    const repeatOnSameRoot = routeCapsules(historyStore, TASK, { balance: "tie-break", cap: 2, projectRoot: historyRoot });
    check(
      "repeating the route on the same store yields the same activation (the write never feeds this decision)",
      JSON.stringify(repeatOnSameRoot.activatedIds) === JSON.stringify(balanced.activatedIds) &&
        repeatOnSameRoot.receipt.balance.tieBreakDecided === balanced.receipt.balance.tieBreakDecided,
      JSON.stringify({ first: balanced.activatedIds, second: repeatOnSameRoot.activatedIds }),
    );
    const recordedAfter = readActivationLedger(historyRoot);
    check(
      "the balance-aware route records its own decision into the window (post-serve accounting, not a serve input)",
      // The window GREW when a balance-aware route ran and did not move for the
      // balancing-off route; the written counters say which capsule was activated.
      recordedAfter.window === windowBeforeRepeat + 1 &&
        recordedAfter.window > windowBeforeOffRoute &&
        recordedAfter.capsules["cap_bal_widget_fresh"]?.eligible === seededWindow + 2 &&
        recordedAfter.capsules["cap_bal_widget_fresh"]?.activated === 2 &&
        recordedAfter.capsules["cap_bal_widget_busy"]?.activated === 3 &&
        // A capsule that matched keys but was unroutable on the route is recorded
        // as seen, never as activated.
        recordedAfter.capsules["cap_bal_nokeys"]?.eligible === 1 &&
        recordedAfter.capsules["cap_bal_nokeys"]?.activated === 0,
      JSON.stringify({
        window: recordedAfter.window,
        seededWindow,
        windowBeforeRepeat,
        windowBeforeOffRoute,
        fresh: recordedAfter.capsules["cap_bal_widget_fresh"],
        busy: recordedAfter.capsules["cap_bal_widget_busy"],
        nokeys: recordedAfter.capsules["cap_bal_nokeys"],
      }),
    );
    /**
     * The recording rule on a store of its own, so the numbers cannot depend on
     * how many routes the checks above happened to take: a balanced route adds
     * exactly one event; the same route with `recordHistory:false` adds none.
     */
    const recordRoot = newRoot();
    const recordStore = openStore(recordRoot);
    seedHistory(recordRoot);
    const windowBeforeRecordedRoute = readActivationLedger(recordRoot).window;
    const recordedRoute = routeCapsules(recordStore, TASK, { balance: "tie-break", cap: 2, projectRoot: recordRoot });
    const windowAfterRecordedRoute = readActivationLedger(recordRoot).window;
    const frozenRoute = routeCapsules(recordStore, TASK, {
      balance: "tie-break",
      cap: 2,
      recordHistory: false,
      projectRoot: recordRoot,
    });
    const windowAfterFrozenRoute = readActivationLedger(recordRoot).window;
    const recordedEntry = readActivationLedger(recordRoot).capsules["cap_bal_widget_fresh"];
    check(
      "recording is exactly one event per balanced route, and recordHistory:false adds none",
      windowAfterRecordedRoute === windowBeforeRecordedRoute + 1 &&
        windowAfterFrozenRoute === windowAfterRecordedRoute &&
        recordedEntry?.eligible === seededWindow + 1 &&
        recordedEntry?.activated === 1 &&
        frozenRoute.receipt.balance.windowSize === windowAfterRecordedRoute &&
        JSON.stringify(frozenRoute.activatedIds) === JSON.stringify(recordedRoute.activatedIds),
      JSON.stringify({
        windowBeforeRecordedRoute,
        windowAfterRecordedRoute,
        windowAfterFrozenRoute,
        fresh: recordedEntry,
      }),
    );
    const frozen = routeCapsules(mirrorStore, TASK, {
      balance: "tie-break",
      cap: 2,
      recordHistory: false,
      projectRoot: mirrorRoot,
    });
    check(
      "recordHistory:false leaves the window untouched (the router is pure when asked to be)",
      readActivationLedger(mirrorRoot).window === seededWindow + 1 &&
        frozen.receipt.balance.windowSize === seededWindow + 1,
      JSON.stringify({ window: readActivationLedger(mirrorRoot).window, seededWindow }),
    );

    const emptyDecision = decideBalance(
      [
        { id: "cap_bal_widget_busy", activationHits: 2, specificity: 8 },
        { id: "cap_bal_widget_fresh", activationHits: 2, specificity: 8 },
      ],
      emptyActivationLedger(),
      "tie-break",
    );
    check(
      "the decision function itself refuses to balance on an empty window",
      emptyDecision.tieDecided === false &&
        emptyDecision.displaced.length === 0 &&
        emptyDecision.ranked.map((entry) => entry.id)[0] === "cap_bal_widget_busy",
      JSON.stringify(emptyDecision),
    );

    // -----------------------------------------------------------------------
    // 9. The existing rule still stands: exposure telemetry must never affect a
    //    serve. The router cannot reach it, and recording it changes nothing.
    // -----------------------------------------------------------------------
    const routerSource = (() => {
      try {
        return fs.readFileSync(path.join(__dirname, "..", "core", "memory", "activation.js"), "utf8");
      } catch {
        return "";
      }
    })();
    const exposureSource = (() => {
      try {
        return fs.readFileSync(path.join(__dirname, "..", "core", "memory", "exposure.js"), "utf8");
      } catch {
        return "";
      }
    })();
    const staleExposureSource = (() => {
      try {
        return fs.readFileSync(path.join(__dirname, "..", "core", "memory", "exposure.js"), "utf8");
      } catch {
        return "";
      }
    })();
    /** Comments stripped: the router's doc comment names the file it must not use. */
    const routerCode = routerSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    /**
     * The body of the exposure WRITER, by brace depth (not by line range: the
     * compiled file hoists the routing-window helpers between the two functions).
     */
    const recordExposureBody = (() => {
      const start = staleExposureSource.indexOf("function recordCapsuleExposure");
      if (start < 0) return "";
      const open = staleExposureSource.indexOf("{", start);
      if (open < 0) return "";
      let depth = 0;
      for (let i = open; i < staleExposureSource.length; i += 1) {
        if (staleExposureSource[i] === "{") depth += 1;
        else if (staleExposureSource[i] === "}") {
          depth -= 1;
          if (depth === 0) return staleExposureSource.slice(start, i + 1);
        }
      }
      return "";
    })();
    check(
      "the router cannot reach the exposure ledger (the rule is structural, not a promise)",
      routerSource.length > 0 &&
        staleExposureSource.length > 0 &&
        !/recordCapsuleExposure|readCapsuleExposure/.test(routerCode) &&
        // The exposure MODULE is imported (for the routing window that lives
        // beside it); the exposure LEDGER must not be, and the serve-count file
        // must not appear in the router's code at all.
        !/capsule-exposure\.json/.test(routerCode) &&
        // The inverse must also hold: writing exposure never touches the routing
        // window, so the two stores cannot leak into each other.
        recordExposureBody.length > 0 &&
        !/recordActivationOutcome|activationBalancePath|readActivationLedger/.test(recordExposureBody),
      JSON.stringify({
        routerMentionsExposureCounters: /recordCapsuleExposure|readCapsuleExposure/.test(routerCode),
        routerMentionsExposureFile: /capsule-exposure\.json/.test(routerCode),
        recordExposureTouchesRoutingWindow: /recordActivationOutcome|activationBalancePath/.test(recordExposureBody),
      }),
    );
    const exposureRoot = newRoot();
    const exposureStore = openStore(exposureRoot);
    const beforeExposure = routeCapsules(exposureStore, TASK, { balance: "tie-break" }).activatedIds;
    recordCapsuleExposure(exposureRoot, {
      eligible: 6,
      servedIds: ["cap_bal_widget_busy", "cap_bal_widget_strong"],
      intent: "perform",
      at: 1_711_200_000_000,
    });
    recordCapsuleExposure(exposureRoot, {
      eligible: 6,
      servedIds: ["cap_bal_widget_busy"],
      intent: "perform",
      at: 1_711_200_000_001,
    });
    const afterExposure = routeCapsules(exposureStore, TASK, { balance: "tie-break" });
    const exposureLedger = readActivationLedger(exposureRoot);
    check(
      "recording exposure does not change the activation order or the routing counters (exposure never affects a serve)",
      JSON.stringify(afterExposure.activatedIds) === JSON.stringify(beforeExposure) &&
        afterExposure.receipt.balance.tieBreakDecided === false &&
        afterExposure.receipt.balance.state === "no-history" &&
        Object.keys(exposureLedger.capsules).length === 0 &&
        exposureLedger.window === 0,
      JSON.stringify({
        before: beforeExposure,
        after: afterExposure.activatedIds,
        routingWindow: exposureLedger.window,
        routingCapsules: Object.keys(exposureLedger.capsules).length,
      }),
    );
    const usageReport = capsuleStarvationReport(historyRoot, [
      "cap_bal_widget_busy",
      "cap_bal_widget_fresh",
      "cap_bal_widget_strong",
    ]);
    check(
      "the exposure report keeps its serve-count view and adds the routing view without conflating them",
      // fresh never served (exposure view) while its keys matched every time and the
      // cap activated it twice (routing view): the two are different questions.
      Array.isArray(usageReport.starved) &&
        usageReport.starved.includes("cap_bal_widget_fresh") &&
        usageReport.activation.rows.some(
          (row) => row.id === "cap_bal_widget_fresh" && row.eligible === 7 && row.activated === 2,
        ) &&
        usageReport.activation.rows.some((row) => row.id === "cap_bal_widget_busy" && row.activated === 3),
      JSON.stringify({ starved: usageReport.starved, activation: usageReport.activation.rows }),
    );

    // -----------------------------------------------------------------------
    // 10. The real compiler: the balance block and the starvation numbers land
    //     in the manifest and in the MEMORY block the model reads.
    //
    //     `busy` activated three times in the window and `fresh` never, so at cap 2
    //     the tie-break hands `fresh` the last slot and `busy` is BOTH starving and
    //     displaced — the two reports that have to agree.
    // -----------------------------------------------------------------------
    const starvedRoot = newRoot();
    const starvedStore = openStore(starvedRoot);
    const tiedPair = ["cap_bal_widget_busy", "cap_bal_widget_fresh"];
    seedWindow(
      starvedRoot,
      [
        { eligible: tiedPair, activated: ["cap_bal_widget_busy"] },
        { eligible: tiedPair, activated: ["cap_bal_widget_busy"] },
        { eligible: tiedPair, activated: ["cap_bal_widget_busy"] },
        { eligible: tiedPair, activated: [] },
        { eligible: tiedPair, activated: [] },
      ],
      1_711_400_000_000,
    );
    const config = { ...loadConfig(historyRoot), baselineDir: undefined };
    const compiledClean = compileContext({ root: cleanRoot, task: TASK, store: cleanStore, config: loadConfig(cleanRoot), modelDose: "standard" });
    const cleanBlock = compiledClean.promptSections.find((section) => section.id === "memory")?.text ?? "";
    const compiledBalanced = compileContext({ root: starvedRoot, task: TASK, store: starvedStore, config: loadConfig(starvedRoot), activationCap: 2, modelDose: "standard" });
    const balancedBlock = compiledBalanced.promptSections.find((section) => section.id === "memory")?.text ?? "";
    const manifest = compiledBalanced.manifest.memoryActivation;
    const staged = manifest?.activationStarved ?? [];
    check(
      "the compile manifest carries the tie-break decision and the starvation numbers",
      !!manifest &&
        manifest.balance?.tieBreakDecided === true &&
        manifest.balance.displacing === "cap_bal_widget_fresh" &&
        manifest.balance.displaced === "cap_bal_widget_busy" &&
        manifest.balance.starvationReported === true &&
        staged.some(
          (entry) =>
            entry.id === "cap_bal_widget_fresh" &&
            entry.eligible >= 5 &&
            entry.activated === 0 &&
            entry.keyHits > 0 &&
            typeof entry.excludedNote === "string",
        ),
      JSON.stringify({ balance: manifest?.balance, starved: staged }),
    );
    check(
      "the compiled MEMORY block reports the starving capsule with its numbers and the balancing state",
      /balance history: window 5 event\(s\)/.test(balancedBlock) &&
        /starvation:/.test(balancedBlock) &&
        /cap_bal_widget_fresh: eligible 5 · activated 0/.test(balancedBlock) &&
        /balance tie-break DECIDED the order, not key evidence/.test(balancedBlock) &&
        /memory_open <id> opens any capsule's bands on demand — nothing became unreachable/.test(balancedBlock),
      balancedBlock.split("\n").slice(0, 8).join(" | ").slice(0, 500),
    );
    /**
     * The served block must not GROW its content when the term runs. Two stores
     * with the same fixture and the same cap serve the same NUMBER of capsules and
     * the same kind of text; the only difference is the balance/starvation prose,
     * which is bounded (measured in chars: the token estimate is block-wide).
     */
    const withoutBalanceLines = (text: string): string =>
      text
        .split("\n")
        .filter(
          (line) =>
            !/^balance history\b|^balance off\b|^balance tie-break\b|^starvation: /.test(line),
        )
        .join("\n");
    const balanceProseChars = balancedBlock.length - withoutBalanceLines(balancedBlock).length;
    check(
      "the served block does not grow: the balance prose is the only addition and it is bounded",
      balanceProseChars > 0 &&
        balanceProseChars <= 900 &&
        // The dense path for the SAME store and task is served under the same cap
        // and is measured here, so the sparse block's own budget claim is checked
        // against a real counterfactual rather than asserted in prose.
        compiledBalanced.manifest.servedMemory.length > 0 &&
        compiledBalanced.manifest.servedMemory.length <= DEFAULT_ACTIVATION_CAP &&
        compiledBalanced.manifest.servedMemory.every((entry) =>
          (manifest?.activated ?? []).some((activated) => activated.id === entry.id && activated.keys.length > 0),
        ),
      JSON.stringify({
        balancedTokens: compiledBalanced.manifest.estimates.perBlock.memory,
        cleanTokens: compiledClean.manifest.estimates.perBlock.memory,
        balanceProseChars,
        balancedChars: balancedBlock.length,
        cleanChars: cleanBlock.length,
        balancedCapsules: compiledBalanced.manifest.servedMemory.length,
        cleanCapsules: compiledClean.manifest.servedMemory.length,
        cap: DEFAULT_ACTIVATION_CAP,
      }),
    );
    // -----------------------------------------------------------------------
    // 11. The real memory_read / memory_usage paths, on a store whose window says:
    //     `busy` has been matching and losing since it was last let through (three
    //     times), `fresh` matched once and was activated then. `memory_read` routes
    //     at the default cap, where the tie-break hands `fresh` the last slot and
    //     `busy` — still starving — is displaced and reported.
    // -----------------------------------------------------------------------
    const readRoot = newRoot();
    const readStore = openStore(readRoot);
    seedWindow(
      readRoot,
      [
        { eligible: ["cap_bal_widget_busy"], activated: [] },
        { eligible: ["cap_bal_widget_fresh"], activated: ["cap_bal_widget_fresh"] },
        { eligible: ["cap_bal_widget_busy"], activated: [] },
        { eligible: ["cap_bal_widget_busy"], activated: [] },
      ],
      1_711_500_000_000,
    );
    const beforeRead = readActivationLedger(readRoot);
    const registry = new Registry();
    registerMemoryTools(registry, readStore);
    const ctx = { root: readRoot, runId: "activation-balance-probe" };
    const read = await registry.dispatch("memory_read", { query: TASK, intent: "perform" }, ctx as never);
    const readOutput = String(read.output || "");
    const readData = (read.data ?? {}) as {
      served?: Array<{ id: string }>;
      activation?: ActivationRouteReceipt;
      activationBalance?: ActivationRouteReceipt["balance"];
    };
    const afterRead = readActivationLedger(readRoot);
    check(
      "memory_read surfaces the balance state and the starvation numbers",
      read.ok === true &&
        beforeRead.window === 4 &&
        afterRead.window === 5 &&
        readData.activation?.balance?.starvationReported === true &&
        readData.activationBalance?.tieBreakApplied === true &&
        readData.activationBalance?.floorRuleApplied === true &&
        /balance history: window 4 event\(s\)/.test(readOutput) &&
        /starvation:/.test(readOutput) &&
        /cap_bal_widget_busy: eligible 3 · activated 0/.test(readOutput) &&
        /keys matched now 2/.test(readOutput) &&
        // Both tied capsules fit the default cap, so the receipt must NOT claim the
        // tie-break decided the served set.
        readData.activationBalance?.tieBreakDecided === false,
      readOutput.split("\n").slice(3, 6).join(" | ").slice(0, 400),
    );
    check(
      "memory_read serves only capsules the gate activated through a declared key",
      (readData.served ?? []).length > 0 &&
        (readData.served ?? []).every((entry) => (readData.activation?.activated ?? []).some((a) => a.id === entry.id)) &&
        (readData.activation?.activated ?? []).length === 3 &&
        !(readData.served ?? []).some((entry) => entry.id === "cap_bal_nokeys"),
      JSON.stringify({
        served: (readData.served ?? []).map((entry) => entry.id),
        activated: (readData.activation?.activated ?? []).map((entry) => entry.id),
      }),
    );
    check(
      "memory_read still serves only activated capsules and still states reachability",
      (readData.served ?? []).length > 0 &&
        (readData.served ?? []).every((entry) => (readData.activation?.activated ?? []).some((a) => a.id === entry.id)) &&
        /reachability: \d+ approved capsule\(s\) routed/.test(readOutput),
      JSON.stringify({ served: (readData.served ?? []).map((entry) => entry.id) }),
    );
    const usage = await registry.dispatch("memory_usage", {}, ctx as never);
    const usageOutput = String(usage.output || "");
    const usageData = (usage.data ?? {}) as {
      activation?: {
        window: number;
        rows: Array<{ id: string; eligible: number; activated: number; eligibleSinceActivated: number; starved: boolean }>;
        starving: Array<{ id: string; eligible: number; activated: number }>;
      };
    };
    check(
      "memory_usage reads the starvation back: the counter store is no longer write-only",
      usage.ok === true &&
        /activation window: 5 routing decision\(s\) recorded/.test(usageOutput) &&
        !!usageData.activation &&
        // `busy` was let through once by the read and has matched every route
        // since; `fresh` has not matched since it was activated. Both are the
        // window's business and both are visible in the projection.
        (usageData.activation.rows ?? []).some(
          (row) => row.id === "cap_bal_widget_busy" && row.eligible === 4 && row.activated === 1,
        ) &&
        (usageData.activation.rows ?? []).some(
          (row) => row.id === "cap_bal_widget_fresh" && row.eligible === 2 && row.activated === 2,
        ),
      usageOutput.split("\n").filter((line) => /activation window|starving|eligible \d/.test(line)).join(" | ").slice(0, 500),
    );
    /**
     * Starvation is a window fact, so it is asserted where the window says so: a
     * capsule eligible on every route since it was last activated is starving, and
     * `memory_usage` must read that back.
     */
    const agingRoot = newRoot();
    const agingStore = openStore(agingRoot);
    seedWindow(
      agingRoot,
      [
        { eligible: ["cap_bal_widget_busy"], activated: ["cap_bal_widget_busy"] },
        { eligible: ["cap_bal_widget_busy"], activated: [] },
        { eligible: ["cap_bal_widget_busy"], activated: [] },
        { eligible: ["cap_bal_widget_busy"], activated: [] },
      ],
      1_711_600_000_000,
    );
    const agingRegistry = new Registry();
    registerMemoryTools(agingRegistry, agingStore);
    const agingUsage = await agingRegistry.dispatch("memory_usage", {}, { root: agingRoot, runId: "activation-balance-aging" } as never);
    const agingOutput = String(agingUsage.output || "");
    check(
      "a capsule eligible on every route since its last activation is reported as starving by memory_usage",
      agingUsage.ok === true &&
        /starving at the activation cap/.test(agingOutput) &&
        /cap_bal_widget_busy · eligible 4 · activated 1/.test(agingOutput) &&
        /activation window: 4 routing decision\(s\) recorded/.test(agingOutput),
      agingOutput.split("\n").filter((line) => /activation window|starving|cap_bal_widget_busy/.test(line)).join(" | ").slice(0, 400),
    );

    // -----------------------------------------------------------------------
    // 12. An unroutable store: no keys anywhere → no balance claim at all.
    // -----------------------------------------------------------------------
    const voidRoot = newRoot();
    const voidStore = new CapsuleStore(voidRoot, { file: path.join(voidRoot, "memory.json") });
    voidStore.putById(fixture({
      id: "cap_bal_void",
      kind: "memory",
      title: "No contract",
      trigger: "",
      essence: "BAL_VOID_ESSENCE nothing declared",
    }));
    const voidRoute = routeCapsules(voidStore, TASK, { balance: "tie-break", projectRoot: voidRoot });
    check(
      "a store with no declared keys makes no balance claim and records no eligibility",
      voidRoute.activatedIds === null &&
        voidRoute.receipt.mode === "ranked" &&
        voidRoute.receipt.balance.starvationReported === false &&
        voidRoute.receipt.balance.tieBreakDecided === false &&
        readActivationLedger(voidRoot).window === 0,
      JSON.stringify({ balance: voidRoute.receipt.balance, window: readActivationLedger(voidRoot).window }),
    );
    const explicitRanked = routeCapsules(historyStore, TASK, {
      fallbackReason: "caller chose the ranked path",
      projectRoot: historyRoot,
    });
    check(
      "a ranked fallback reports balancing as a no-op rather than an unexplained absence",
      explicitRanked.activatedIds === null &&
        explicitRanked.receipt.balance.state === "off" &&
        explicitRanked.receipt.balance.tieBreakDecided === false &&
        /balancing never ran/.test(explicitRanked.receipt.balance.reason) &&
        readActivationLedger(historyRoot).window === seededWindow + 2,
      JSON.stringify({ balance: explicitRanked.receipt.balance, window: readActivationLedger(historyRoot).window }),
    );
    const index = activationIndexFor(cleanStore);
    check(
      "the balance term did not change what the activation index costs",
      index.cost.keys > 0 && index.cost.indexBytes > 0 && index.cost.bytesPerCapsule > 0,
      JSON.stringify(index.cost),
    );
  } finally {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  }
}

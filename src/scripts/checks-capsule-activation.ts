/**
 * Sparse activation routing over capsules — harness-level checks.
 *
 * The claim under test is the DeepSeek-analogue one: a task should activate a
 * FEW capsules because their own declared B0 activation contract matches it, not
 * because a score ranked every capsule in the store and a token budget cut the
 * tail. So these checks drive the real paths, not just the module:
 *
 *   - the real `compileContext` (MEMORY block, manifest, context_receipt), and
 *   - the real `memory_read` / `memory_map` / `memory_open` tools through a
 *     `Registry` dispatch,
 *
 * on a fixture store where the expected answer is known by construction. Every
 * assertion is mechanical; the numbers that matter (served-block tokens dense vs
 * sparse, index cost) are measured here and printed in the failure detail.
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { Capsule } from "../core/memory/capsule";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

/**
 * Every fixture capsule is written through the store's own normalizer.
 *
 * `order` becomes a distinct `updatedAt`: the activation index revision is a
 * function of (id, status, updatedAt), so two capsules written in the same
 * millisecond would otherwise be indistinguishable to the cache and a fixture
 * could be served from a stale index. The fixture is deterministic, not
 * clock-dependent, on purpose.
 */
let fixtureOrder = 0;
function fixture(
  partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">,
): Capsule {
  fixtureOrder += 1;
  const stamp = 1_700_000_000_000 + fixtureOrder;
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

/** Task used for the activation decision. Same wording for the whole fixture. */
const TASK = "align the widget in the jig and frob it";

/**
 * A store built so the expected activation is known without inspecting the
 * implementation:
 *
 *   cluster A (3 capsules)  declare the widget/jig/frob contract   → activate (top 3)
 *   capCapsules (2)         same declared cue as cluster A         → one activates, one is capped
 *   cluster B (3 capsules)  declare postgres migration work        → no key matched
 *   antiTrigger (1)         cue overlaps, + declared exclusion     → excluded
 *   cssShowcase (1)         exclusion only, no activating key      → excluded
 *   noKeys (1)              empty B0 contract                      → unroutable
 *   notReviewed (1)         pending                                → not approved
 *
 * 4 activated / 1 below the cap / 6 no key matched / 2 excluded by anti-trigger /
 * 1 no keys declared / 1 not approved = 12 considered, 11 approved in the index.
 */
function buildFixture(store: import("../core/memory/store").CapsuleStore): void {  store.putById(fixture({
    id: "cap_act_widget_spine",
    kind: "skill",
    title: "Widget frob spine",
    trigger:
      "When seating a widget in the alignment jig and you need a controlled frob; scope: widget bench work",
    essence: "WIDGET_SPINE_ESSENCE seat the widget flush before any frob",
    procedure: "WIDGET_SPINE_ENACT observe the seat, then frob one quarter turn",
    experience: "WIDGET_SPINE_CALIBRATION resistance rises without slip",
  }));
  store.putById(fixture({
    id: "cap_act_widget_depth",
    kind: "skill",
    title: "Widget jig depth check",
    trigger: "Verifying the widget alignment jig reading before a frob; only when the jig is seated",
    essence: "WIDGET_DEPTH_ESSENCE verify the jig reading before frobbing",
  }));
  store.putById(fixture({
    id: "cap_act_widget_sibling",
    kind: "concept",
    title: "Widget frob torque notes",
    trigger: "Estimating frob torque on a seated widget in the jig",
    essence: "WIDGET_SIBLING_ESSENCE torque rises with seat depth",
  }));
  store.putById(fixture({
    id: "cap_act_pg_core",
    kind: "skill",
    title: "Postgres migration core",
    trigger: "Writing a postgres migration with a schema downgrade path",
    essence: "PG_CORE_ESSENCE always write the down migration",
  }));
  store.putById(fixture({
    id: "cap_act_pg_lock",
    kind: "concept",
    title: "Postgres migration locks",
    trigger: "Postgres schema migration locking behaviour on large tables",
    essence: "PG_LOCK_ESSENCE take the lock once",
  }));
  store.putById(fixture({
    id: "cap_act_pg_backfill",
    kind: "memory",
    title: "Postgres backfill order",
    trigger: "Backfilling a postgres schema migration without blocking writes",
    essence: "PG_BACKFILL_ESSENCE backfill before the constraint",
  }));
  store.putById(fixture({
    id: "cap_act_cap_extra2",
    kind: "memory",
    title: "Widget seat shim notes",
    trigger: "Shimming a widget seat in the jig before a frob",
    essence: "CAP_EXTRA2_ESSENCE shims are a last resort",
  }));
  store.putById(fixture({
    id: "cap_act_cap_extra",
    kind: "skill",
    title: "Widget seat torque table",
    trigger: "Reading the widget seat torque table while the jig holds the widget",
    essence: "CAP_EXTRA_ESSENCE the table is a prior, not a measurement",
  }));
  store.putById(fixture({
    id: "cap_act_antitrigger",
    kind: "memory",
    title: "Widget CSS showcase plating",
    trigger: "Making a widget look plated in a CSS showcase; not for widget alignment or jig frob work",
    essence: "ANTITRIGGER_ESSENCE visual plating only",
  }));
  store.putById(fixture({
    id: "cap_act_css_showcase",
    kind: "memory",
    title: "CSS grid showcase",
    trigger: "Rewriting the grid on a showcase page; not for widget or jig work",
    essence: "CSS_SHOWCASE_ESSENCE visual layout only",
  }));
  store.putById(fixture({
    id: "cap_act_nokeys",
    kind: "memory",
    title: "Uncatalogued note",
    trigger: "",
    essence: "NOKEYS_ESSENCE this capsule never declared an activation contract",
  }));
  store.putById(fixture({
    id: "cap_act_pending",
    kind: "skill",
    title: "Widget frob draft",
    trigger: "When seating a widget in the alignment jig and you need a controlled frob",
    essence: "PENDING_ESSENCE not reviewed yet",
    status: "pending",
  }));
}

function sortedCounts(receipt: { excluded: Array<{ reason: string }> }): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of receipt.excluded) counts[entry.reason] = (counts[entry.reason] || 0) + 1;
  return counts;
}

/** Deterministic fields of a receipt (build timing excluded) for equality checks. */
function stableReceipt(receipt: import("../core/memory/activation").ActivationRouteReceipt): string {
  const { index, ...rest } = receipt;
  const { buildMs, source, ...indexRest } = index;
  return JSON.stringify({ ...rest, index: indexRest });
}

/**
 * Standalone capsule-activation checks.
 *
 * Caller supplies the assertion sink so this module never imports smoke4.
 */
export async function runCapsuleActivationCheck(checkFn: CheckFn): Promise<void> {
  // Never a silent no-op sink: a caller that forgets the reporter still gets
  // every assertion printed instead of an all-green empty run.
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  const { bootSqlJs } = await import("../core/sqljs");
  const { CapsuleStore } = await import("../core/memory/store");
  const {
    DEFAULT_ACTIVATION_CAP,
    MAX_ACTIVATION_CAP,
    activationIndexFor,
    clearActivationIndexCache,
    declaredActivationContract,
    routeCapsules,
    storeRevision,
    triggerKeysFor,
  } = await import("../core/memory/activation");
  const { compileContext } = await import("../core/context/compiler");
  const { registerMemoryTools } = await import("../core/tools/memory");
  const { Registry } = await import("../core/tools/registry");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { loadConfig } = await import("../core/config");

  /**
   * The compiled router this check group actually exercises.
   *
   * A gate that is only asserted through its own TypeScript is not proof: the
   * mutation probe (`prototype/capsule-activation-revert.cjs`) patches the
   * compiled router, so the group must be reading that file too. Reading it once
   * here means a mutant cannot pass by being invisible to the assertions.
   */
  const compiledRouterSource = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, "..", "core", "memory", "activation.js"), "utf8");
    } catch {
      return "";
    }
  })();
  const compiledRouterIntact =
    compiledRouterSource.length > 0 &&
    /MAX_ACTIVATION_CAP, Math\.floor\(requested\)\)\)/.test(compiledRouterSource) &&
    /\n\s*if \(exclusionHits > 0\) \{/.test(compiledRouterSource) &&
    // The unroutable guard must stay a plain "skip this candidate": a mutant that
    // makes it push a receipt instead is exactly what this shape forbids.
    /\n\s*if \(!keys\.length\)\s*\n\s*continue;/.test(compiledRouterSource);

  await bootSqlJs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-activation-"));
  const config = { ...loadConfig(root), baselineDir: undefined };
  const store = new CapsuleStore(root, { file: path.join(root, "memory.json") });
  const registry = new Registry();
  registerMemoryTools(registry, store);
  const ctx = {
    root,
    runId: "capsule-activation-probe",
    approval: async () => "allow" as const,
    checkpoints: new CheckpointStore(root),
  };

  try {
    buildFixture(store);
    clearActivationIndexCache();

    // 0. The gate the assertions exercise is the COMPILED router, and the three
    //    load-bearing shapes are present in it. A mutation probe patches that
    //    file, so this is what makes a mutant visible here instead of silently
    //    serving a stale module.
    check(
      "the check group reads the compiled router and its three gates are intact",
      compiledRouterIntact,
      JSON.stringify({
        compiledRouterChars: compiledRouterSource.length,
        hasCap: /MAX_ACTIVATION_CAP, Math\.floor\(requested\)\)\)/.test(compiledRouterSource),
        hasAntiTrigger: /\n\s*if \(exclusionHits > 0\) \{/.test(compiledRouterSource),
        hasUnroutableSkip: /\n\s*if \(!keys\.length\)\s*\n\s*continue;/.test(compiledRouterSource),
      }),
    );

    // -----------------------------------------------------------------------
    // 1. Keys come from the capsule's own declared B0 fields — never a table.
    // -----------------------------------------------------------------------
    const spine = store.get("cap_act_widget_spine")!;
    const derived = triggerKeysFor(spine);
    const contract = declaredActivationContract(spine);
    const allKeys = derived.keys.map((entry) => entry.key);
    check(
      "trigger keys derive from the capsule's own declared B0 text (cue, scope, exclusions)",
      allKeys.length > 0 &&
        allKeys.every((key) => spine.trigger.toLowerCase().includes(key)) &&
        derived.keys.some((entry) => entry.origin === "cue") &&
        derived.keys.some((entry) => entry.origin === "scope") &&
        derived.exclusionKeys.length === 0,
      JSON.stringify({ keys: derived.keys.slice(0, 8), cue: derived.cueTokenCount, scope: derived.scopeTokenCount }),
    );
    const antiDerived = triggerKeysFor(store.get("cap_act_antitrigger")!);
    const antiContract = declaredActivationContract(store.get("cap_act_antitrigger")!);
    check(
      "a declared exclusion produces an anti-trigger key, not an activating one",
      antiContract.some((clause) => clause.polarity === "excluding") &&
        antiDerived.exclusionKeys.length > 0 &&
        antiDerived.exclusionKeys.includes("frob") &&
        antiDerived.activationKeys.includes("widget") &&
        !antiDerived.exclusionKeys.includes("widget") &&
        antiDerived.keys.filter((entry) => entry.polarity === "excluding").length === antiDerived.exclusionKeys.length,
      JSON.stringify({ excluding: antiDerived.exclusionKeys, activating: antiDerived.activationKeys.slice(0, 8) }),
    );
    check(
      "keys are deduplicated and bounded per capsule",
      new Set(allKeys).size === allKeys.length && allKeys.length <= 24,
      JSON.stringify({ keys: allKeys.length, unique: new Set(allKeys).size }),
    );
    check(
      "key derivation is deterministic for the same capsule",
      JSON.stringify(triggerKeysFor(spine).keys) === JSON.stringify(derived.keys),
      JSON.stringify(triggerKeysFor(spine).activationKeys),
    );
    check(
      "a capsule with an empty B0 contract declares no keys (reported, not guessed)",
      triggerKeysFor(store.get("cap_act_nokeys")!).unroutable === true &&
        triggerKeysFor(store.get("cap_act_nokeys")!).keys.length === 0,
      JSON.stringify(triggerKeysFor(store.get("cap_act_nokeys")!)),
    );

    // -----------------------------------------------------------------------
    // 2. The index covers approved capsules only, incrementally, with its cost.
    // -----------------------------------------------------------------------
    const index = activationIndexFor(store);
    check(
      "the activation index covers approved capsules only",
      index.capsules.length === 11 &&
        !index.capsules.includes("cap_act_pending") &&
        index.skipped.some((entry) => entry.id === "cap_act_pending" && entry.reason === "not approved"),
      JSON.stringify({ indexed: index.capsules.length, approved: store.all().filter((c) => c.status === "approved").length, skipped: index.skipped }),
    );    check(
      "the index reports its own cost (build time, keys, bytes per capsule)",
      index.cost.buildMs >= 0 &&
        index.cost.keys > 0 &&
        index.cost.capsules === index.capsules.length &&
        index.cost.indexBytes > 0 &&
        index.cost.bytesPerCapsule > 0 &&
        index.cost.source === "fresh",
      JSON.stringify(index.cost),
    );
    const reused = activationIndexFor(store);
    check(
      "an unchanged store reuses the cached index instead of rebuilding it",
      reused.cost.source === "reused" && reused.revision === index.revision,
      JSON.stringify({ source: reused.cost.source, revision: reused.revision }),
    );
    store.putById(fixture({
      id: "cap_act_late",
      kind: "memory",
      title: "Late note",
      trigger: "Reading a late note about the postgres schema migration",
      essence: "LATE_ESSENCE added after the first index build",
    }));
    const rebuilt = activationIndexFor(store);
    check(
      "a changed store invalidates the cached index (revision, not a timer)",
      rebuilt.cost.source === "fresh" &&
        rebuilt.revision !== index.revision &&
        rebuilt.capsules.includes("cap_act_late"),
      JSON.stringify({ before: index.revision, after: rebuilt.revision }),
    );
    store.delete("cap_act_late");
    const afterDelete = activationIndexFor(store);
    check(
      "a deletion also invalidates the index (no stale capsule can activate)",
      afterDelete.cost.source === "fresh" && !afterDelete.capsules.includes("cap_act_late"),
      JSON.stringify({ revision: afterDelete.revision, indexed: afterDelete.capsules.length }),
    );
    check(
      "the store revision is a pure function of ids + status + updatedAt",
      storeRevision(store.all()) === storeRevision(store.all()) &&
        storeRevision(store.all()) !== storeRevision([...store.all()].slice(1)),
      storeRevision(store.all()),
    );

    // -----------------------------------------------------------------------
    // 3. Routing: the right capsules activate and the receipt names the keys.
    // -----------------------------------------------------------------------
    const route = routeCapsules(store, TASK, { requestedBy: "caller" });
    const activatedIds = route.activatedIds ?? [];
    const expectedActivated = ["cap_act_widget_spine", "cap_act_widget_depth", "cap_act_widget_sibling"];
    check(
      "a matching task activates the capsules whose declared cue it matches",
      expectedActivated.every((id) => activatedIds.includes(id)) &&
        activatedIds.length === DEFAULT_ACTIVATION_CAP &&
        !activatedIds.includes("cap_act_pg_core"),
      JSON.stringify({ activated: activatedIds, matchedKeys: route.receipt.matchedKeys }),
    );
    check(
      "the receipt names WHICH declared keys matched each activated capsule",
      route.receipt.activated.length === activatedIds.length &&
        route.receipt.activated.every(
          (entry) =>
            entry.keys.length > 0 &&
            entry.keys.every((key) => store.get(entry.id)!.trigger.toLowerCase().includes(key)),
        ) &&
        route.receipt.activated.find((entry) => entry.id === "cap_act_widget_spine")!.keys.includes("widget") &&
        route.receipt.activated.find((entry) => entry.id === "cap_act_widget_depth")!.keys.includes("jig"),
      JSON.stringify(route.receipt.activated),
    );
    check(
      "a capsule whose cue does not match is reported, not silently dropped",
      route.receipt.excluded.filter((entry) => entry.reason === "no key matched").length === 3 &&
        route.receipt.excluded.some((entry) => entry.id === "cap_act_pg_core" && entry.reason === "no key matched"),
      JSON.stringify(sortedCounts(route.receipt)),
    );
    check(
      "routing accounts for every approved capsule plus the ones it refused",
      route.receipt.considered === activatedIds.length + route.receipt.excluded.length &&
        route.receipt.indexCapsules === 11 &&
        route.receipt.considered === 12,
      JSON.stringify({
        considered: route.receipt.considered,
        activated: activatedIds.length,
        excluded: route.receipt.excluded.length,
        index: route.receipt.indexCapsules,
      }),
    );

    // -----------------------------------------------------------------------
    // 4. Anti-triggers are exclusions (the negative-expert analogue).
    // -----------------------------------------------------------------------
    const antiTrigger = route.receipt.excluded.find((entry) => entry.id === "cap_act_antitrigger");
    const pureCss = route.receipt.excluded.find((entry) => entry.id === "cap_act_css_showcase");
    check(
      "a declared anti-trigger excludes the capsule and the receipt says so",
      !!antiTrigger &&
        antiTrigger.reason === "excluded by anti-trigger" &&
        antiTrigger.matchedKeys.length > 0 &&
        !activatedIds.includes("cap_act_antitrigger") &&
        route.excludedIds.includes("cap_act_antitrigger"),
      JSON.stringify(antiTrigger),
    );
    check(
      "an exclusion fires even when the capsule never declared an activating key that matched",
      !!pureCss && pureCss.reason === "excluded by anti-trigger",
      JSON.stringify(pureCss ?? "no pure-CSS capsule in the receipt"),
    );
    check(
      "exclusion is reported as a reason, never as a quieter score",
      sortedCounts(route.receipt).toString().includes("excluded by anti-trigger") ||
        (sortedCounts(route.receipt)["excluded by anti-trigger"] || 0) >= 2,
      JSON.stringify(sortedCounts(route.receipt)),
    );

    // -----------------------------------------------------------------------
    // 5. The hard cap: sparse by construction, remainder reported.
    // -----------------------------------------------------------------------
    check(
      "the activation cap is small and enforced",
      activatedIds.length === DEFAULT_ACTIVATION_CAP &&
        DEFAULT_ACTIVATION_CAP <= 4 &&
        route.receipt.capApplied === DEFAULT_ACTIVATION_CAP,
      JSON.stringify({ activated: activatedIds.length, cap: route.receipt.capApplied }),
    );
    const belowCap = route.receipt.excluded.filter((entry) => entry.reason === "below activation cap");
    check(
      "everything above the cap is reported as below the cap (still reachable, not dumped)",
      belowCap.length === 1 &&
        belowCap[0].id === "cap_act_cap_extra" &&
        !activatedIds.includes("cap_act_cap_extra") &&
        activatedIds.length === DEFAULT_ACTIVATION_CAP,
      JSON.stringify({ capped: belowCap.map((entry) => entry.id), activated: activatedIds, reasons: sortedCounts(route.receipt) }),
    );
    /**
     * THE CAP FOLLOWS THE BUDGET (§4c, acceptance: 16k and 32k). A constant cap gave a 4k
     * window and a 256k window the same sparsity; the number is now a function of the serve
     * budget, an explicit cap can only lower it, and the receipt states all three numbers.
     */
    const at16k = routeCapsules(store, TASK, { tokenBudget: 16_384 });
    const at32k = routeCapsules(store, TASK, { tokenBudget: 32_768 });
    const at4k = routeCapsules(store, TASK, { tokenBudget: 4_096 });
    const lowered = routeCapsules(store, TASK, { tokenBudget: 32_768, cap: 2 });
    check(
      "the activation cap is a function of the serve budget, and the receipt states cap vs budget",
      at16k.receipt.capApplied === 4 &&
        at32k.receipt.capApplied === 4 &&
        at4k.receipt.capApplied === 1 &&
        routeCapsules(store, TASK, { tokenBudget: 8_192 }).receipt.capApplied === 2 &&
        at16k.receipt.capBudget?.budgetTokens === 16_384 &&
        at16k.receipt.capBudget?.perCapsuleTokens === 4_096 &&
        at16k.receipt.capBudget?.derived === 4 &&
        at32k.receipt.capBudget?.derived === 8 &&
        /cap 4 of a 16,384-token budget/.test(at16k.receipt.readHeads?.note || ""),
      JSON.stringify({
        at4k: at4k.receipt.capApplied,
        at8k: routeCapsules(store, TASK, { tokenBudget: 8_192 }).receipt.capApplied,
        at16k: at16k.receipt.capApplied,
        at32k: at32k.receipt.capApplied,
        caps: { at16k: at16k.receipt.capBudget, at32k: at32k.receipt.capBudget },
      }),
    );
    check(
      "a tight budget lowers the cap below the default, and an explicit cap still only lowers it",
      routeCapsules(store, TASK, { tokenBudget: 4_096 }).receipt.capApplied === 1 &&
        lowered.receipt.capApplied === 2 &&
        lowered.receipt.capBudget?.requested === 2 &&
        lowered.receipt.capBudget?.derived === 8 &&
        routeCapsules(store, TASK).receipt.capApplied === DEFAULT_ACTIVATION_CAP &&
        routeCapsules(store, TASK).receipt.capBudget === undefined,
      JSON.stringify({
        tightened: routeCapsules(store, TASK, { tokenBudget: 4_096 }).receipt.capApplied,
        lowered: lowered.receipt.capBudget,
        withoutBudget: routeCapsules(store, TASK).receipt.capApplied,
      }),
    );
    check(
      "the cap is lower-only: a caller cannot ask for a dense serve through the cap",
      routeCapsules(store, TASK, { cap: 2 }).activatedIds!.length === 2 &&
        routeCapsules(store, TASK, { cap: 999 }).activatedIds!.length <= MAX_ACTIVATION_CAP,
      JSON.stringify({
        two: routeCapsules(store, TASK, { cap: 2 }).activatedIds,
        huge: routeCapsules(store, TASK, { cap: 999 }).activatedIds!.length,
        max: MAX_ACTIVATION_CAP,
      }),
    );

    /**
     * DEPTH IS THE CAPSULE'S OWN RELEVANCE (§4c). Two depth decisions used to grade every
     * capsule against `maxSal` — the base floor and the `deep_one` enact escalation — so the same
     * capsule was served deeper when it happened to be the best match of a weak batch and
     * shallower when a stronger capsule arrived with it. This fixture measures the WEAKER of two
     * capsules, alone and accompanied: under the old rule its depth moved with the batch, under
     * the own-relevance rule it does not.
     */
    const depthRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-activation-depth-"));
    const { serveField } = await import("../core/memory/field");
    const depthStore = new CapsuleStore(depthRoot, { file: path.join(depthRoot, "memory.json") });
    depthStore.putById(fixture({
      id: "cap_depth_strong",
      kind: "memory",
      title: "Depth strong",
      trigger: "When aligning the widget in the jig and frobbing it",
      essence: "DEPTH_STRONG seat the widget in the jig before the frob",
      uses: 12,
      wins: 9,
      confidence: 0.95,
    }));
    depthStore.putById(fixture({
      id: "cap_depth_weak",
      kind: "memory",
      title: "Depth weak",
      trigger: "Widget jig notes",
      essence: "DEPTH_WEAK a passing note about the jig",
      uses: 0,
      wins: 0,
      confidence: 0.3,
    }));
    const QUERY = "align the widget in the jig and frob it";
    const serveDepth = (excludeIds?: string[]) =>
      serveField(depthStore, QUERY, {
        tokenBudget: 2_000,
        serveIntent: "perform",
        ...(excludeIds ? { excludeIds } : {}),
      });
    const weakAlone = serveDepth(["cap_depth_strong"]);
    const weakWithStrong = serveDepth();
    const weakAloneDepth = weakAlone.served.find((node) => node.id === "cap_depth_weak")?.depth;
    const weakAccompaniedDepth = weakWithStrong.served.find((node) => node.id === "cap_depth_weak")?.depth;
    check(
      "a capsule's served depth is its own relevance, not the batch's best",
      weakAlone.served.some((node) => node.id === "cap_depth_weak") &&
        weakWithStrong.served.some((node) => node.id === "cap_depth_strong") &&
        weakAloneDepth !== undefined &&
        weakAloneDepth === weakAccompaniedDepth,
      JSON.stringify({
        weak: { alone: weakAloneDepth, withStronger: weakAccompaniedDepth },
        servedAlone: weakAlone.served.map((node) => `${node.id}@${node.depth}`),
        servedTogether: weakWithStrong.served.map((node) => `${node.id}@${node.depth}`),
      }),
    );
    fs.rmSync(depthRoot, { recursive: true, force: true });

    /**
     * ATOMIC COUNTER WRITES (§4c). Both ledgers are rewritten whole, and `writeFileSync`
     * truncates first — a process that dies between the truncate and the last byte leaves a
     * partial JSON file, and the reader then sees an unreadable window: the counters that decide
     * load balancing vanish because a write was interrupted, silently. The check injects the
     * failure at the rename, which is the step atomicity adds: the visible file must still be the
     * previous COMPLETE record.
     */
    const atomicRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-activation-atomic-"));
    try {
      const { recordActivationOutcome, readActivationLedger, activationBalancePath } =
        await import("../core/memory/exposure");
      recordActivationOutcome(atomicRoot, { eligibleIds: ["cap_atomic_a", "cap_atomic_b"], activatedIds: ["cap_atomic_a"] });
      const balanceFile = activationBalancePath(atomicRoot);
      const good = fs.readFileSync(balanceFile, "utf8");
      const firstStat = fs.statSync(balanceFile);
      const before = readActivationLedger(atomicRoot);
      /**
       * MEASURED, and the reason this assertion changed TWICE: two filesystem-identity signals that
       * look like they prove "replaced, not truncated" are both unreliable here.
       *
       *   · inode inequality is FLAKY (NTFS reuses MFT record numbers under churn: this check failed
       *     once inside a full suite run and passed on the next identical run; 20/20 green isolated);
       *   · creation time came back UNCHANGED for this writer even with the two writes 25 ms apart —
       *     Windows preserves the destination's creation time through the replace, so `birthtimeMs`
       *     distinguishes nothing here.
       *
       * So the property is tested the way it is actually claimed: the write is made to FAIL at its
       * own temp step, and the visible record must still be the previous COMPLETE one. The module's
       * temp name is per-process (`${file}.${process.pid}.tmp`), so a directory placed there blocks
       * exactly that step — a truncate-in-place writer would already have destroyed the record by
       * then, and a writer that kept everything in memory would not have thrown at all.
       */
      const blockedTemp = `${balanceFile}.${process.pid}.tmp`;
      fs.mkdirSync(blockedTemp, { recursive: true });
      let blockedThrew = false;
      try {
        recordActivationOutcome(atomicRoot, { eligibleIds: ["cap_atomic_a", "cap_atomic_b"], activatedIds: ["cap_atomic_b"] });
      } catch {
        blockedThrew = true;
      }
      const survivor = fs.readFileSync(balanceFile, "utf8");
      const survivorLedger = readActivationLedger(atomicRoot);
      fs.rmSync(blockedTemp, { recursive: true, force: true });
      recordActivationOutcome(atomicRoot, { eligibleIds: ["cap_atomic_a", "cap_atomic_b"], activatedIds: ["cap_atomic_b"] });
      const secondStat = fs.statSync(balanceFile);
      const after = readActivationLedger(atomicRoot);
      const dir = path.dirname(balanceFile);
      // Reported, not asserted: whether this filesystem reports the replace at all.
      const inodeChanged = firstStat.ino !== 0 && secondStat.ino !== 0 && firstStat.ino !== secondStat.ino;
      const birthChanged = secondStat.birthtimeMs !== firstStat.birthtimeMs;
      check(
        "a counter write REPLACES its file (write beside, rename) instead of truncating it in place",
        // With its own temp step blocked, the module swallows the failure (routing history is evidence,
        // never a hard dependency) — and the visible record is byte-identical to the previous COMPLETE
        // one, with the old counters intact. A truncate-and-rewrite writer would already have destroyed
        // it by then. Removing the block must then produce the new record, or the blockage proved
        // nothing about this writer.
        survivor === good &&
          survivorLedger.capsules.cap_atomic_b?.activated !== 1 &&
          after.capsules.cap_atomic_b?.activated === 1 &&
          JSON.parse(fs.readFileSync(balanceFile, "utf8")) !== null &&
          !fs.readdirSync(dir).some((name) => name.endsWith(".tmp")),
        JSON.stringify({
          survivorIntact: survivor === good,
          survivorActivatedB: survivorLedger.capsules.cap_atomic_b?.activated,
          inodeChanged,
          birthChanged,
          bytesBefore: good.length,
          bytesAfter: fs.readFileSync(balanceFile, "utf8").length,
          activatedB: after.capsules.cap_atomic_b?.activated,
          leftovers: fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
        }),
      );
    } finally {
      fs.rmSync(atomicRoot, { recursive: true, force: true });
    }

    // -----------------------------------------------------------------------
    // 6. Determinism and non-activation reasons.
    // -----------------------------------------------------------------------
    check(
      "the same task + same index produces an identical activation receipt",
      stableReceipt(route.receipt) === stableReceipt(routeCapsules(store, TASK).receipt),
      stableReceipt(routeCapsules(store, TASK).receipt).slice(0, 240),
    );
    check(
      "an unapproved capsule is reported as not approved, not dropped",
      route.receipt.excluded.some((entry) => entry.id === "cap_act_pending" && entry.reason === "not approved"),
      JSON.stringify(route.receipt.excluded.filter((entry) => entry.id === "cap_act_pending")),
    );
    check(
      "a capsule with no declared keys is reported unroutable",
      route.receipt.unroutable.includes("cap_act_nokeys") &&
        !activatedIds.includes("cap_act_nokeys") &&
        route.receipt.excluded.some((entry) => entry.id === "cap_act_nokeys" && entry.reason === "no keys declared"),
      JSON.stringify({ unroutable: route.receipt.unroutable }),
    );
    check(
      "a task no capsule declares anything about activates nothing — and says why",
      (() => {
        const none = routeCapsules(store, "watercolour glazing on cotton paper");
        return none.activatedIds!.length === 0 &&
          none.receipt.considered > 0 &&
          none.receipt.excluded.every((entry) => entry.reason !== "excluded by anti-trigger") &&
          (!!none.receipt.fallbackReason || none.receipt.matchedKeys.length === 0);
      })(),
      JSON.stringify(routeCapsules(store, "watercolour glazing on cotton paper").receipt.excluded.map((e) => e.reason)),
    );

    // -----------------------------------------------------------------------
    // 7. The real compiler: sparse serving, reachability stated, receipt exposed.
    // -----------------------------------------------------------------------
    const sparse = compileContext({ root, task: TASK, store, config, modelDose: "standard" });
    const sparseBlock = sparse.promptSections.find((section) => section.id === "memory")?.text ?? "";
    const sparseManifest = sparse.manifest.memoryActivation;
    const activatedSet = activatedIds;
    check(
      "the compiled MEMORY block serves exactly the activated capsules",
      sparse.manifest.servedMemory.length === activatedSet.length &&
        sparse.manifest.servedMemory.every((entry) => activatedSet.includes(entry.id)),
      JSON.stringify({ served: sparse.manifest.servedMemory.map((entry) => entry.id), activated: activatedSet }),
    );
    check(
      "the served block states how many capsules exist and that memory_map/memory_open reach the rest",
      // The count deliberately separates the two reasons a capsule is served:
      // `N activated by key match of M approved` counts KEY-MATCH serves only, and
      // the always-served shared set is reported as its own line (it never competed
      // for the relevance cap, so folding it into this count would overstate key
      // evidence). The earlier wording — "4 activated of 11 approved capsule(s)" —
      // stopped being what the block renders when the always-served set landed, so
      // this assertion is pinned to the current line; the always-served half of the
      // same line is asserted separately below.
      /Sparse activation: sparse path · cap 4 · 4 activated by key match of 11 approved capsule\(s\)/.test(sparseBlock) &&
        /memory_map lists the whole approved index and memory_open <id> opens any capsule's bands on demand — nothing became unreachable because it did not activate/.test(sparseBlock) &&
        /activation: sparse via compiler · activated 4\/12 considered \(cap 4, 11 approved\)/.test(sparseBlock) &&
        !/sparse activation cap/.test(sparseBlock),
      sparseBlock.split("\n").slice(0, 4).join(" | ").slice(0, 400),
    );
    check(
      "a route serving the always-served set counts it separately and labels it as such",
      (() => {
        // 2.4's calibration, on a store whose ONLY flagged capsule is unrelated to
        // the task: the block must state the always-served count as its own clause
        // under its own cap, and the receipt must label the entry `always-served`
        // rather than reporting it as key evidence. The mirrored store keeps every
        // other capsule's cue, so its key-match count is whatever it is — the
        // assertion is about the SEPARATE clause and the label, not about a zero.
        const mirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-activation-served-"));
        const mirrorStore = new CapsuleStore(mirrorRoot, { file: path.join(mirrorRoot, "memory.json") });
        for (const capsule of store.all()) {
          // Flag the Postgres capsule: its cue shares nothing with this task, and
          // unlike the anti-trigger fixture it is never excluded — so it can only
          // ride because it is flagged.
          mirrorStore.putById({ ...capsule, alwaysServe: capsule.id === "cap_act_pg_core" });
        }
        clearActivationIndexCache();
        const compiled = compileContext({
          root: mirrorRoot,
          task: TASK,
          store: mirrorStore,
          config,
          modelDose: "standard",
        });
        const block = compiled.promptSections.find((section) => section.id === "memory")?.text ?? "";
        const clause = /plus (\d+) always-served shared capsule\(s\) under its own cap (\d+)/.exec(block);
        const activation = compiled.manifest.memoryActivation;
        const flaggedRode = (activation?.activated || []).filter(
          (entry) => entry.servedFor === "always-served",
        );
        return (
          !!clause &&
          Number(clause[1]) === 1 &&
          Number(clause[2]) >= 1 &&
          flaggedRode.length === 1 &&
          flaggedRode[0].keys.length === 0
        );
      })(),
      "the always-served set is reported under its own cap, labelled, and not as a key match",
    );
    check(
      "the compile receipt carries the activation decision (mode, cap, ids, reasons, index cost)",
      !!sparseManifest &&
        sparse.manifest.contextReceipt?.memoryActivation?.mode === "sparse" &&
        sparseManifest.capApplied === DEFAULT_ACTIVATION_CAP &&
        sparseManifest.activated.length === activatedSet.length &&
        sparseManifest.activated.every((entry) => entry.keys.length > 0) &&
        (sparseManifest.blockedByReason["below activation cap"] || 0) === 1 &&
        (sparseManifest.blockedByReason["excluded by anti-trigger"] || 0) === 2 &&
        (sparseManifest.blockedByReason["no key matched"] || 0) === 3 &&        (sparseManifest.blockedByReason["no keys declared"] || 0) === 1 &&
        (sparseManifest.blockedByReason["not approved"] || 0) === 1 &&
        sparseManifest.indexCost.keys > 0 &&
        sparseManifest.indexCost.bytesPerCapsule > 0,
      JSON.stringify(sparseManifest && {
        mode: sparseManifest.mode,
        cap: sparseManifest.capApplied,
        activated: sparseManifest.activated.map((entry) => entry.id),
        blocked: sparseManifest.blockedByReason,
        index: sparseManifest.indexCost,
      }),
    );
    check(
      "the activation receipt is reproduced into the context_receipt of the compile",
      !!sparse.manifest.contextReceipt?.memoryActivation?.render &&
        /activation: sparse via compiler/.test(sparse.manifest.contextReceipt!.memoryActivation!.render),
      sparse.manifest.contextReceipt?.memoryActivation?.render,
    );

    // -----------------------------------------------------------------------
    // 8. Sparse vs dense, measured on the same store and task.
    // -----------------------------------------------------------------------
    const dense = compileContext({
      root,
      task: TASK,
      store,
      config,
      modelDose: "standard",
      memoryActivation: "ranked",
    });
    const denseBlock = dense.promptSections.find((section) => section.id === "memory")?.text ?? "";
    const sparseTokens = sparse.manifest.estimates.perBlock.memory;
    const denseTokens = dense.manifest.estimates.perBlock.memory;
    check(
      "the sparse served block is smaller than the dense one for the same store and task",
      sparseTokens < denseTokens &&
        sparseBlock.length < denseBlock.length &&
        sparse.manifest.servedMemory.length < dense.manifest.servedMemory.length,
      JSON.stringify({
        sparse: { tokens: sparseTokens, chars: sparseBlock.length, capsules: sparse.manifest.servedMemory.length },
        dense: { tokens: denseTokens, chars: denseBlock.length, capsules: dense.manifest.servedMemory.length },
      }),
    );
    check(
      "every capsule the sparse prompt served got there through a declared key",
      sparse.manifest.servedMemory.every((entry) =>
        sparseManifest!.activated.some((activated) => activated.id === entry.id && activated.keys.length > 0),
      ),
      JSON.stringify(sparseManifest!.activated),
    );
    /**
     * The measured numbers behind the claim, asserted (not just printed): sparse
     * serving must actually be narrower, and the index must be cheap enough that
     * a per-run build is affordable. Both are quantitative, so a regression in
     * either shows up as a red detail line here rather than as prose in a doc.
     */
    check(
      "the measured sparse/dense and index-cost numbers hold their budget",
      sparseTokens < denseTokens &&
        denseTokens - sparseTokens >= 100 &&
        sparseManifest!.indexCost.keys > 0 &&
        sparseManifest!.indexCost.indexBytes < 262_144 &&
        sparseManifest!.indexCost.bytesPerCapsule < 4_096 &&
        sparseManifest!.indexCost.buildMs < 1_000,
      JSON.stringify({
        sparseMemoryTokens: sparseTokens,
        denseMemoryTokens: denseTokens,
        savedTokens: denseTokens - sparseTokens,
        sparseBlockChars: sparseBlock.length,
        denseBlockChars: denseBlock.length,
        sparseCapsules: sparse.manifest.servedMemory.length,
        denseCapsules: dense.manifest.servedMemory.length,
        indexKeys: sparseManifest!.indexCost.keys,
        indexCapsules: sparseManifest!.indexCost.capsules,
        indexPostings: sparseManifest!.indexCost.postings,
        indexBytes: sparseManifest!.indexCost.indexBytes,
        bytesPerCapsule: sparseManifest!.indexCost.bytesPerCapsule,
        buildMs: sparseManifest!.indexCost.buildMs,
      }),
    );
    check(
      "the dense path is still reachable on request, and says it is the ranked path",
      dense.manifest.memoryActivation?.mode === "ranked" &&
        !!dense.manifest.memoryActivation?.fallbackReason &&
        /Sparse activation: ranked path/.test(denseBlock) &&
        /This is what ranked for THIS wording, not everything the store holds/.test(denseBlock),
      JSON.stringify({ mode: dense.manifest.memoryActivation?.mode, reason: dense.manifest.memoryActivation?.fallbackReason }),
    );

    // -----------------------------------------------------------------------
    // 9. The real memory_read path: same gate, receipt visible, nothing embedded.
    // -----------------------------------------------------------------------
    const read = await registry.dispatch("memory_read", { query: TASK, intent: "perform" }, ctx);
    const readOutput = String(read.output || "");
    const readData = (read.data ?? {}) as {
      served?: Array<{ id: string }>;
      activation?: import("../core/memory/activation").ActivationRouteReceipt;
      activationMode?: string;
      activationExcludedIds?: string[];
      approvedCapsules?: number;
    };
    check(
      "memory_read routes through the same activation gate as the compiler",
      read.ok === true &&
        readData.activation?.mode === "sparse" &&
        readData.activationMode === "sparse" &&
        JSON.stringify(readData.activation.activated.map((entry) => entry.id)) === JSON.stringify(activatedSet),
      JSON.stringify(readData.activation?.activated),
    );
    check(
      "memory_read serves only activated capsules and reports the cap",
      (readData.served ?? []).length > 0 &&
        (readData.served ?? []).every((entry) => activatedSet.includes(entry.id)) &&
        /activation: sparse via memory_read · activated 4\/12 considered \(cap 4, 11 approved\)/.test(readOutput),
      readOutput.split("\n").slice(0, 6).join(" | ").slice(0, 420),
    );
    check(
      "memory_read prints the anti-trigger exclusion and the reachability line",
      /excluded by anti-trigger/.test(readOutput) &&
        /reachability: 11 approved capsule\(s\) routed/.test(readOutput) &&
        /memory_map lists every approved capsule and memory_open <id> opens any of them, activated or not/.test(readOutput) &&
        (readData.activationExcludedIds ?? []).includes("cap_act_antitrigger"),
      readOutput.split("\n").slice(0, 7).join(" | ").slice(0, 420),
    );
    check(
      "memory_read can still serve the dense ranked path on request, and states it",
      await (async () => {
        const ranked = await registry.dispatch(
          "memory_read",
          { query: TASK, intent: "perform", activation: "ranked" },
          ctx,
        );
        const rankedData = (ranked.data ?? {}) as { activation?: { mode: string; fallbackReason?: string } };
        return ranked.ok === true &&
          rankedData.activation?.mode === "ranked" &&
          !!rankedData.activation?.fallbackReason &&
          /activation: ranked via memory_read/.test(String(ranked.output || ""));
      })(),
      String(readOutput.split("\n")[3] || "").slice(0, 200),
    );
    check(
      "the activation path performs no embedding and no model call",
      (() => {
        // No embedding provider is registered for this registry at all; the
        // activation decision is pure lexical matching over declared keys, so a
        // sparse serve must still decide and serve.
        const again = routeCapsules(store, TASK);
        const source = fs.readFileSync(
          path.join(__dirname, "../../src/core/memory/activation.ts"),
          "utf8",
        );
        const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
        return again.activatedIds!.length > 0 &&
          !/\bembed\w*\s*\(/i.test(code) &&
          !/provider/i.test(code) &&
          !/\bchat\s*\(/i.test(code) &&
          !/from\s+"\.\.\/search\//.test(source) &&
          !/"\.\.\/providers\//.test(source);
      })(),
      "activation.ts must not reach an embedding or model provider",
    );
    check(
      "nothing in the activation module mutates the store or its capsules",
      (() => {
        const before = JSON.stringify(store.all().map((capsule) => [capsule.id, capsule.uses, capsule.wins, capsule.status]));
        routeCapsules(store, TASK);
        activationIndexFor(store);
        const after = JSON.stringify(store.all().map((capsule) => [capsule.id, capsule.uses, capsule.wins, capsule.status]));
        return before === after;
      })(),
      "the gate is read-only: no use/win/status change",
    );

    // -----------------------------------------------------------------------
    // 10. Reachability: an unactivated capsule is still one call away.
    // -----------------------------------------------------------------------
    const neverActivated = "cap_act_cap_extra"; // same declared cue, dropped by the cap
    const map = await registry.dispatch("memory_map", { scope: "all" }, ctx);
    const mapOutput = String(map.output || "");
    const open = await registry.dispatch("memory_open", { id: neverActivated, throughBand: "B2" }, ctx);
    check(
      "a capsule the cap left out is still listed by memory_map",
      map.ok === true &&
        mapOutput.includes(neverActivated) &&
        !activatedIds.includes(neverActivated) &&
        !sparse.manifest.servedMemory.some((entry) => entry.id === neverActivated),
      JSON.stringify({
        inMap: mapOutput.includes(neverActivated),
        activated: activatedIds.includes(neverActivated),
        inSparseServe: sparse.manifest.servedMemory.some((e) => e.id === neverActivated),
      }),
    );
    check(
      "a capsule the cap left out opens by id with its own bands",
      open.ok === true &&
        String(open.output).includes("CAP_EXTRA_ESSENCE") &&
        String(open.output).includes(`## CAPSULE ${neverActivated}`),
      String(open.output).slice(0, 200),
    );
    const antiOpen = await registry.dispatch("memory_open", { id: "cap_act_antitrigger", throughBand: "B1" }, ctx);
    check(
      "an anti-trigger exclusion removes a capsule from a serve, never from the store",
      antiOpen.ok === true &&
        String(antiOpen.output).includes("ANTITRIGGER_ESSENCE") &&
        !activatedIds.includes("cap_act_antitrigger"),
      String(antiOpen.output).slice(0, 160),
    );
    check(
      "the unroutable capsule is listed and openable too (unroutable is not unreachable)",
      mapOutput.includes("cap_act_nokeys") &&
        (await registry.dispatch("memory_open", { id: "cap_act_nokeys", throughBand: "B1" }, ctx)).ok === true,
      JSON.stringify({ unroutable: route.receipt.unroutable }),
    );

    // -----------------------------------------------------------------------
    // 11. Explicit degradation: an unusable store never pretends to activate.
    // -----------------------------------------------------------------------
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-activation-empty-"));
    const emptyStore = new CapsuleStore(emptyRoot, { file: path.join(emptyRoot, "memory.json") });
    const emptyRoute = routeCapsules(emptyStore, TASK);
    check(
      "an empty store reports that routing had nothing to route instead of faking a decision",
      emptyRoute.activatedIds === null &&
        emptyRoute.receipt.mode === "ranked" &&
        /no approved capsules to route/.test(String(emptyRoute.receipt.fallbackReason)) &&
        emptyRoute.receipt.considered === 0,
      JSON.stringify({ mode: emptyRoute.receipt.mode, reason: emptyRoute.receipt.fallbackReason }),
    );
    const explicitRanked = routeCapsules(store, TASK, { fallbackReason: "caller chose the ranked path" });
    check(
      "an explicit ranked request is stated in the receipt and activates nothing implicitly",
      explicitRanked.activatedIds === null &&
        explicitRanked.receipt.mode === "ranked" &&
        explicitRanked.receipt.fallbackReason === "caller chose the ranked path" &&
        explicitRanked.receipt.activated.length === 0,
      JSON.stringify({ mode: explicitRanked.receipt.mode, reason: explicitRanked.receipt.fallbackReason }),
    );
    check(
      "with no approved capsules the compiled block is the stub, not a claim of activation",
      (() => {
        const compiled = compileContext({
          root: emptyRoot,
          task: TASK,
          store: emptyStore,
          config: { ...loadConfig(emptyRoot), baselineDir: undefined },
        });
        const block = compiled.promptSections.find((section) => section.id === "memory")?.text ?? "";
        return /nothing to look up/i.test(block) && !/Sparse activation: sparse path/.test(block);
      })(),
      "an empty store cannot claim a sparse decision",
    );

    fs.rmSync(emptyRoot, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

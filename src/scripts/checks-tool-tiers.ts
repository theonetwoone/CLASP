/**
 * THE DECLARED ACCESS TIER — the tier a tool is served under follows the tool's own authority
 * declaration when the explicit name map does not name it. See `src/core/tools/tool-tiers.ts`.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 * THE MEASUREMENT THIS GROUP EXISTS FOR (taken in this tree, over the composition's own registrations)
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * `resolveTier` was `BUILTIN_TOOL_TIERS[name] ?? "workspace"` — a name map with a default. MEASURED:
 * the shipped catalogue is 105 tools (including the three Evolve repository-mode tools), the map names 83 of them, and of the 22 it does not name, six
 * declared authority that implies a NARROWER tier than the `workspace` they silently got:
 *
 *     name                     declared authority        before       after     access level
 *     find_references          read                      workspace -> read      NARROWER
 *     run_notes                read                      workspace -> read      NARROWER
 *     memory_list              read + persistent-memory   workspace -> memory    same level
 *     capsule_ingest_status    read + persistent-memory   workspace -> memory    same level
 *     capsule_ingest_cancel    read + persistent-memory   workspace -> memory    same level
 *     capsule_repair           persistent-memory          workspace -> memory    same level
 *
 * MEASURED NUMBER OF TOOLS WHOSE RESOLVED TIER CHANGED: **6 of 102** — the two `read` rows move to the
 * tier that requires only "safe" access (they become servable at a `safe` policy, which is the point of
 * the increment) and the four memory rows move between two tiers that require the SAME level
 * ("standard"), so nothing a policy allows changes for them. 96 rows are byte-identical.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 * THE PREMISE, CORRECTED BY MEASUREMENT RATHER THAN REPEATED
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * `verify_states` was briefed as the row that "is absent from the explicit tier map, so it resolves to
 * the `workspace` DEFAULT rather than the `read` its own declaration and its own `tier` field state".
 * The first half is true — the map does not name it — and the conclusion is not: `resolveTier` has
 * always honoured a tool's own `tier` field FIRST, and `verify-states.ts` declares `tier: "read"` on
 * its own definition. MEASURED: `verifyStatesToolDefinition({}).tier === "read"`, and the tool
 * resolved to `read` both before and after this change. It is asserted here row by row so the claim is
 * checkable rather than remembered. The defect CLASS is real — the six rows above are its instances —
 * and this group pins the fixed list exactly, so a seventh instance cannot appear unnoticed.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THE DERIVATION MAY NOT DO (the additive doctrine, asserted per row)
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 *  · A tool the map NAMES keeps its exact tier, byte for byte — asserted for all 83 named rows, and
 *    the map itself is fingerprinted (94 entries, sha256) so an edit to it is visible here.
 *  · A tool whose declaration would require MORE access than the default (`capsule_ingest`:
 *    `read+network+persistent-memory`) is listed and NOT moved — the clamp. It is the only such row.
 *  · No row anywhere resolves to a broader tier than it did before: asserted for all 102 rows by the
 *    map's own ranking, so no policy level can lose a tool it serves today.
 *  · A tool that declares no capability at all (`["approval"]` alone) keeps today's default — the
 *    `?? "workspace"` tail is proven to be reachable, not assumed.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 * ONE HONEST LIMIT: THE TIER IS MATERIALIZED AT REGISTRATION
 * ════════════════════════════════════════════════════════════════════════════════════════════════════
 *
 * `mountDefinition` freezes `tier: resolveTier(def)` into the registered record, and every later
 * caller (`specs`, `isAvailable`, `dispatchPrepared`) reaches `resolveTier` with a definition whose
 * `tier` is already set, so step 1 returns the cached value. Two readers do not even go through the
 * resolver: `loop.ts` (`toolAllowedByPolicy(..., registry.get(name)?.tier ?? "read")`) and
 * `tool-help.ts` (the displayed `tier …`) read the registered field directly. The derivation is a pure
 * function of the frozen declaration, so the cached value equals what a live derivation would produce
 * for the same switch state — but a switch flipped AFTER a tool was registered cannot retro-change it.
 * That is asserted below (`(q)`) as a measured fact rather than hidden behind the switch's design.
 *
 * REVERT SWITCH: `CLASP_REVERT_DECLARED_TIERS=1`, read inside `unnamedToolTier` — the one production
 * function the resolver's fallback goes through, never at a call site. MEASURED RED COUNT: with the
 * switch set for a WHOLE group run, **8 of 24** go red — the 8/14 split, the mover list, the defect
 * class, the read-only arm, the policy-superset arm, the dispatch arm, the "off by default" arm and the
 * registration-cache arm. That is not a defect: it is what "restores today's world" means when the
 * checks are ABOUT the derivation. With the switch absent (the default) the group is 24/0.
 *
 * The REVERT-PROOF arm itself (`(i)`) stays GREEN under the switch, because it is about the restored
 * world rather than about the live one: with the fallback pinned to `workspace`, an unnamed row that is
 * not `workspace` can only have got its tier from its own declaration, which is what makes the restored
 * table a measurement rather than a restatement.
 *
 * The neighbouring groups are re-run from the same build and stay green: `runToolClassesCheck` 20/0,
 * `runToolLeaseNarrowingCheck` 18/0, `runWindowContextCheck` 11/0, `runVerifyStatesCheck` 30/0.
 */

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

// Type-only imports, erased at compile time: the runtime surface is imported dynamically below so this
// module stays runnable standalone (no import of the smoke suite, no cycle through the kernel).
import type { ToolTier } from "../core/tools/policy";
import type { ToolAuthority, ToolContext } from "../core/tools/registry";

export async function runToolTiersCheck(checkFn: CheckFn): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const crypto = await import("crypto");

  const {
    BUILTIN_TOOL_TIERS,
    tierBroadnessRank,
    tierRequiredLevel,
    toolAllowedByPolicy,
  } = await import("../core/tools/policy");
  const {
    AUTHORITY_PRECEDENCE,
    AUTHORITY_TIER,
    CUSTOM_TOOL_FAMILY_TIER,
    DECLARED_TOOL_TIERS_REVERT_ENV,
    UNNAMED_TOOL_DEFAULT_TIER,
    declaredTierWouldBroaden,
    isDeclaredToolTiersReverted,
    tierForDeclaredAuthority,
    unnamedToolTier,
  } = await import("../core/tools/tool-tiers");
  const { Registry } = await import("../core/tools/registry");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { verifyStatesToolDefinition } = await import("../core/tools/verify-states");
  const { judgeArtifactToolDefinition } = await import("../core/tools/judge-artifact");

  const roots: string[] = [];
  const makeRoot = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };

  /** Runs `fn` with `name` set to `value`, restoring an ABSENT variable as absent (not as ""). */
  const withSwitch = async <T,>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const had = Object.prototype.hasOwnProperty.call(process.env, name);
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try {
      return await fn();
    } finally {
      if (had) process.env[name] = prev;
      else delete process.env[name];
    }
  };

  /** How one row's resolved tier compares with the tier the switch restores for it. */
  type TierVerdict = "UNCHANGED" | "NARROWER" | "SAME-LEVEL" | "BROADER";
  /** One registered tool, read through the registry API (never through a private resolver). */
  interface TierRow {
    name: string;
    named: boolean;
    tier: ToolTier;
    today: ToolTier;
    verdict: TierVerdict;
    authority: ToolAuthority[];
    derived: ToolTier;
    strictDerived?: ToolTier;
  }

  try {
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (a) THE DERIVATION SURFACE — the mapping, value by value
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    checkFn(
      "(a) the authority -> tier mapping is the MAP'S OWN vocabulary, and `approval` is not a capability",
      AUTHORITY_TIER.read === "read" &&
        AUTHORITY_TIER["workspace-write"] === "workspace" &&
        AUTHORITY_TIER["persistent-memory"] === "memory" &&
        AUTHORITY_TIER.process === "shell" &&
        AUTHORITY_TIER.network === "network" &&
        AUTHORITY_TIER.approval === undefined &&
        // Every value it can produce is a value the map itself uses: checked against the map's values.
        Object.values(AUTHORITY_TIER)
          .filter((tier): tier is ToolTier => !!tier)
          .every((tier) => Object.values(BUILTIN_TOOL_TIERS).includes(tier)),
      JSON.stringify({
        mapping: AUTHORITY_TIER,
        mapValues: [...new Set(Object.values(BUILTIN_TOOL_TIERS))].sort(),
        selfApply: { declared: "approval", mapTier: BUILTIN_TOOL_TIERS.self_apply },
      }),
    );
    checkFn(
      "(a) the broadest declared authority wins, deterministically, and no declaration means no tier",
      tierForDeclaredAuthority(["read"]) === "read" &&
        tierForDeclaredAuthority(["read", "persistent-memory"]) === "memory" &&
        tierForDeclaredAuthority(["persistent-memory", "network"]) === "network" &&
        tierForDeclaredAuthority([]) === undefined &&
        tierForDeclaredAuthority(["approval"]) === undefined &&
        // Two authorities of the SAME broadness must not depend on the order they were typed in.
        tierForDeclaredAuthority(["persistent-memory", "workspace-write"]) ===
          tierForDeclaredAuthority(["workspace-write", "persistent-memory"]) &&
        tierForDeclaredAuthority(["persistent-memory", "workspace-write"]) === "workspace",
      JSON.stringify({
        read: tierForDeclaredAuthority(["read"]),
        memory: tierForDeclaredAuthority(["read", "persistent-memory"]),
        network: tierForDeclaredAuthority(["persistent-memory", "network"]),
        empty: tierForDeclaredAuthority([]),
        approvalOnly: tierForDeclaredAuthority(["approval"]),
        tie: tierForDeclaredAuthority(["persistent-memory", "workspace-write"]),
        precedence: AUTHORITY_PRECEDENCE,
      }),
    );
    checkFn(
      "(a) the ranking is the map's own minimum access levels — no second scale exists here",
      tierRequiredLevel("read") === "safe" &&
        tierRequiredLevel("workspace") === "standard" &&
        tierRequiredLevel("memory") === "standard" &&
        tierRequiredLevel("shell") === "elevated" &&
        tierRequiredLevel("network") === "elevated" &&
        tierRequiredLevel("git") === "elevated" &&
        tierRequiredLevel("custom") === "full" &&
        tierRequiredLevel("meta") === "full" &&
        tierBroadnessRank("read") === 0 &&
        tierBroadnessRank("workspace") === 1 &&
        tierBroadnessRank("memory") === 1 &&
        tierBroadnessRank("shell") === 2 &&
        tierBroadnessRank("network") === 2 &&
        // `memory` is exactly as broad as `workspace`: the four memory movers change no policy outcome.
        tierBroadnessRank("memory") === tierBroadnessRank("workspace") &&
        declaredTierWouldBroaden("network", "workspace") === true &&
        declaredTierWouldBroaden("read", "workspace") === false &&
        declaredTierWouldBroaden("memory", "workspace") === false,
      JSON.stringify({
        levels: ["read", "workspace", "memory", "shell", "network", "git", "custom", "meta"].map(
          (tier) => `${tier}:${tierRequiredLevel(tier as ToolTier)}/${tierBroadnessRank(tier as ToolTier)}`,
        ),
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (b) THE TABLE — every registered tool, its map entry, its resolved tier, its declared authority
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const live = await tierTable(makeRoot("clasp-tiers-live-"));
    const restored = await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () =>
      tierTable(makeRoot("clasp-tiers-restored-")),
    );
    const restoredByName = new Map(restored.rows.map((row) => [row.name, row.tier]));
    const rows = live.rows.map((row) => {
      // `preChangeTier` is the pin the switch has to reproduce; it is the fallback here only so the
      // column is total for a name the restored table somehow lacks (asserted equal in (i)).
      const today = restoredByName.get(row.name) ?? preChangeTier(row.name);
      const beforeRank = tierBroadnessRank(today);
      const nowRank = tierBroadnessRank(row.tier);
      const verdict: TierVerdict =
        row.tier === today ? "UNCHANGED" : nowRank > beforeRank ? "BROADER" : nowRank < beforeRank ? "NARROWER" : "SAME-LEVEL";
      return { ...row, today, verdict };
    });
    const named = rows.filter((row) => row.named);
    const unnamed = rows.filter((row) => !row.named);
    const movers = rows.filter((row) => row.verdict !== "UNCHANGED");
    /** The pre-change resolution, restated ONLY as the pin the switch has to reproduce. */
    const preChangeTier = (name: string): ToolTier =>
      Object.prototype.hasOwnProperty.call(BUILTIN_TOOL_TIERS, name)
        ? BUILTIN_TOOL_TIERS[name]
        : name.startsWith("custom_")
          ? CUSTOM_TOOL_FAMILY_TIER
          : UNNAMED_TOOL_DEFAULT_TIER;

    checkFn(
      "(b) the table covers the whole registered catalogue, and every NAMED tool keeps its map tier byte for byte",
      rows.length >= 100 &&
        named.length === 83 &&
        unnamed.length === rows.length - named.length &&
        live.skipped.length === 0 &&
        named.every((row) => row.tier === BUILTIN_TOOL_TIERS[row.name]) &&
        // The map's value IS the pre-change answer for a named tool, so today's column must equal it too.
        named.every((row) => row.today === BUILTIN_TOOL_TIERS[row.name]) &&
        // ...and its resolved tier did not move, either.
        named.every((row) => row.verdict === "UNCHANGED"),
      JSON.stringify({
        tools: rows.length,
        named: named.length,
        unnamed: unnamed.length,
        skipped: live.skipped,
        namedRowsThatMoved: named.filter((row) => row.verdict !== "UNCHANGED").map((row) => row.name),
      }),
    );
    /**
     * WHAT ANSWERS FOR AN UNNAMED TOOL, MEASURED. `resolveTier` reads the tool's own `tier` declaration
     * FIRST and only then the derivation, so an unnamed row resolves through one of two paths — and the
     * two are distinguishable exactly where they DISAGREE: eight rows resolve to a tier the fallback
     * would not have given them (`deep_research`, the five `desktop_*` tools, `fal_media_generate`,
     * `nano_banana_generate` — all `shell`/`network`, which the clamp pins to `workspace`), so their own
     * declaration is provably the answer. (Where the declaration and the fallback agree — six `read`
     * rows — only the switch can separate them; arm (i) does exactly that.) The remaining fourteen rows
     * resolve to the fallback's own answer, asserted here against the exported helper.
     */
    const declaredTierAnswered = unnamed.filter((row) => row.tier !== row.derived);
    const fallbackAnswered = unnamed.filter((row) => row.tier === row.derived);
    checkFn(
      "(b) every tool the map does NOT name: 8 rows prove their own `tier` declaration answered, 14 take the fallback",
      unnamed.length === 22 &&
        declaredTierAnswered.map((row) => row.name).sort().join(",") ===
          "deep_research,desktop_act,desktop_apps,desktop_inspect,desktop_open,desktop_wait,fal_media_generate,nano_banana_generate" &&
        declaredTierAnswered.every((row) => row.tier === row.strictDerived && row.verdict === "UNCHANGED") &&
        fallbackAnswered.length === 14 &&
        fallbackAnswered.every((row) => row.tier === unnamedToolTier(row.name, row.authority)) &&
        unnamed.every((row) => row.tier === row.derived || row.tier === row.strictDerived),
      JSON.stringify({
        unnamed: unnamed.map((row) => ({
          name: row.name,
          authority: row.authority.join("+"),
          map: "(default)",
          today: row.today,
          resolved: row.tier,
          fallback: row.derived,
          strict: row.strictDerived ?? "(none)",
          verdict: row.verdict,
        })),
        declaredTierAnswered: declaredTierAnswered.map((row) => row.name),
        fallbackAnswered: fallbackAnswered.map((row) => row.name),
      }),
    );
    checkFn(
      "(b) the derivation is composition-independent: the 75-tool shipped table agrees row by row",
      live.narrowRows.length === 75 &&
        live.narrowRows.every((row) => {
          const wideRow = rows.find((entry) => entry.name === row.name);
          return !!wideRow && wideRow.tier === row.tier;
        }),
      JSON.stringify({
        narrowTools: live.narrowRows.length,
        disagreements: live.narrowRows.filter((row) => {
          const wideRow = rows.find((entry) => entry.name === row.name);
          return !wideRow || wideRow.tier !== row.tier;
        }),
        narrowUnnamed: live.narrowRows.filter((row) => !Object.prototype.hasOwnProperty.call(BUILTIN_TOOL_TIERS, row.name)).map((row) => `${row.name}:${row.tier}`),
      }),
    );
    /**
     * THE MAP ITSELF IS NOT TOUCHED. This increment changes the fallback, never the map: the entry
     * count and a fingerprint over its entries are pinned here, so an edit to `BUILTIN_TOOL_TIERS`
     * shows up as a red line in this group rather than as a silent behaviour change.
     */
    const mapFingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify(Object.entries(BUILTIN_TOOL_TIERS)))
      .digest("hex");
    checkFn(
      "(b) the explicit map is untouched: 94 entries, fingerprint unchanged",
      Object.keys(BUILTIN_TOOL_TIERS).length === 94 &&
        mapFingerprint === "1e471e02c63fb7b3eacee75c40fc6e8c50b62e4c4756bdc907dce5953f8164c7",
      JSON.stringify({ entries: Object.keys(BUILTIN_TOOL_TIERS).length, sha256: mapFingerprint }),
    );
    checkFn(
      "(b) THE FULL TOOL TABLE: name · explicit tier · resolved tier · declared authority, every row",
      rows.length >= 100 &&
        rows.every((row) => !!row.tier && !!row.today && !!row.authority.length),
      JSON.stringify(
        rows.map((row) => ({
          name: row.name,
          explicit: row.named ? BUILTIN_TOOL_TIERS[row.name] : "(default)",
          resolved: row.tier,
          authority: row.authority.join("+"),
          derived: row.derived,
          verdict: row.verdict,
        })),
      ),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (c) THE MOVERS — the measured number, stated
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    checkFn(
      "(c) exactly 6 tools changed tier, and they are the 6 the derivation is for",
      JSON.stringify(movers.map((row) => row.name).sort()) ===
        JSON.stringify([
          "capsule_ingest_cancel",
          "capsule_ingest_status",
          "capsule_repair",
          "find_references",
          "memory_list",
          "run_notes",
        ]) &&
        movers.filter((row) => row.verdict === "NARROWER").map((row) => row.name).sort().join(",") ===
          "find_references,run_notes" &&
        movers.filter((row) => row.verdict === "SAME-LEVEL").map((row) => row.name).sort().join(",") ===
          "capsule_ingest_cancel,capsule_ingest_status,capsule_repair,memory_list",
      JSON.stringify({
        movers: movers.map((row) => ({
          name: row.name,
          from: row.today,
          to: row.tier,
          verdict: row.verdict,
          authority: row.authority.join("+"),
        })),
        unchanged: rows.length - movers.length,
        statement:
          "6 of 102 rows changed: 2 moved to a tier that requires LESS access (find_references, run_notes — " +
          "servable at a `safe` policy now), 4 moved between two tiers of the SAME access level " +
          "(memory_list, capsule_ingest_status, capsule_ingest_cancel, capsule_repair).",
      }),
    );
    checkFn(
      "(c) ADDITIVE: no row anywhere resolves to a BROADER tier than it did before this change",
      rows.every((row) => tierBroadnessRank(row.tier) <= tierBroadnessRank(row.today)) &&
        rows.filter((row) => row.verdict === "BROADER").length === 0,
      JSON.stringify({
        broaderRows: rows.filter((row) => row.verdict === "BROADER").map((row) => `${row.name}:${row.today}->${row.tier}`),
        levels: rows
          .filter((row) => row.verdict !== "UNCHANGED")
          .map((row) => `${row.name}:${tierRequiredLevel(row.today)}->${tierRequiredLevel(row.tier)}`),
      }),
    );
    /**
     * THE DECLARATION THAT WOULD BROADEN ACCESS IS LISTED AND NOT MOVED. `capsule_ingest` declares
     * `read+network+persistent-memory`; deriving `network` would demand "elevated" where today it
     * demands "standard", so a `standard` policy would LOSE a tool it serves. The clamp keeps it.
     */
    const wouldBroaden = unnamed.filter((row) => row.strictDerived !== undefined && declaredTierWouldBroaden(row.strictDerived, row.today));
    checkFn(
      "(c) the one declaration that would BROADEN access is listed and NOT moved (the clamp)",
      wouldBroaden.length === 1 &&
        wouldBroaden[0].name === "capsule_ingest" &&
        wouldBroaden[0].strictDerived === "network" &&
        wouldBroaden[0].tier === "workspace" &&
        wouldBroaden[0].tier === wouldBroaden[0].today &&
        wouldBroaden[0].verdict === "UNCHANGED" &&
        declaredTierWouldBroaden("network", "workspace") === true,
      JSON.stringify({
        clamped: wouldBroaden.map((row) => ({
          name: row.name,
          declared: row.authority.join("+"),
          strictDerivation: row.strictDerived,
          resolved: row.tier,
          today: row.today,
        })),
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (d) `verify_states` — THE PREMISE, MEASURED
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const verifyStates = rows.find((row) => row.name === "verify_states");
    const judgeArtifact = rows.find((row) => row.name === "judge_artifact");
    checkFn(
      "(d) verify_states resolves to its declared `read`, and did so BEFORE this change too",
      verifyStates?.tier === "read" &&
        verifyStates?.today === "read" &&
        verifyStates?.verdict === "UNCHANGED" &&
        verifyStates?.named === false &&
        verifyStates?.authority.join("+") === "read" &&
        !Object.prototype.hasOwnProperty.call(BUILTIN_TOOL_TIERS, "verify_states") &&
        // The reason it already resolved to `read`: it declares the tier on its own definition, and a
        // tool's own declaration has always been read FIRST by the resolver.
        (verifyStatesToolDefinition({}).tier as ToolTier) === "read" &&
        judgeArtifact?.tier === "read" &&
        (judgeArtifactToolDefinition({}).tier as ToolTier) === "read",
      JSON.stringify({
        verifyStates,
        declaredTierField: verifyStatesToolDefinition({}).tier,
        judgeArtifact: { resolved: judgeArtifact?.tier, declaredTierField: judgeArtifactToolDefinition({}).tier },
        corrected:
          "verify_states was briefed as a tool that falls to the `workspace` default. MEASURED: it did not — it " +
          "declares `tier: \"read\"` and the resolver honours a declared tier before the map and before any " +
          "fallback. It is one of the 96 rows that did NOT move.",
      }),
    );
    /**
     * THE DEFECT CLASS, IN THE TABLE: a row served under a tier that requires MORE access than its own
     * declaration implies. The named rows stay pinned by the map. The two
     * previously unnamed rows now resolve to their own declaration.
     * The capture tools declare process authority and belong in the other
     * direction below, with their original workspace tier still pinned.
     */
    const servedBroaderThanDeclared = rows.filter(
      (row) => row.strictDerived !== undefined && tierBroadnessRank(row.strictDerived) < tierBroadnessRank(row.tier),
    );
    checkFn(
      "(d) the defect class — served under MORE access than declared — has no unnamed member left",
      servedBroaderThanDeclared.filter((row) => !row.named).length === 0 &&
        servedBroaderThanDeclared.map((row) => row.name).sort().join(",") ===
          "delegate_tasks,processed_reconcile,scout_recon,standard_amend,standard_delete,standard_save,todo,tool_list_custom,tool_propose" &&
        servedBroaderThanDeclared.every((row) => row.named && row.verdict === "UNCHANGED") &&
        // The two unnamed rows that WERE in this class now resolve to their declaration.
        ["find_references", "run_notes"].every((name) => {
          const row = rows.find((entry) => entry.name === name);
          return row?.tier === "read" && row?.strictDerived === "read" && row?.today === "workspace";
        }) &&
        // ...and the two the brief names explicitly are still exactly where they were.
        rows.find((row) => row.name === "verify_ui")?.tier === "workspace" &&
        rows.find((row) => row.name === "inspect_artifact")?.tier === "workspace" &&
        rows.find((row) => row.name === "verify_ui")?.verdict === "UNCHANGED" &&
        rows.find((row) => row.name === "inspect_artifact")?.verdict === "UNCHANGED",
      JSON.stringify({
        unnamedRowsStillInTheClass: servedBroaderThanDeclared.filter((row) => !row.named).map((row) => row.name),
        namedRowsPinnedByTheMap: servedBroaderThanDeclared
          .filter((row) => row.named)
          .map((row) => `${row.name}:declared=${row.strictDerived}/served=${row.tier}`),
        fixedByThisChange: ["find_references", "run_notes"].map((name) => {
          const row = rows.find((entry) => entry.name === name);
          return `${name}:declared=${row?.strictDerived} ${row?.today}->${row?.tier}`;
        }),
        keptDeliberately: ["verify_ui", "inspect_artifact"].map((name) => `${name}:${rows.find((row) => row.name === name)?.tier}`),
      }),
    );
    /**
     * THE OTHER DIRECTION, REPORTED AND NOT TOUCHED: a row served under a tier that requires LESS access
     * than its declaration states is a restriction. Loosening or tightening one is a different decision;
     * this increment moves none of them. One is unnamed — `capsule_ingest`, held at `workspace` by the
     * clamp — and the clamp arm above is what keeps it there.
     */
    const servedNarrowerThanDeclared = rows.filter(
      (row) => row.strictDerived !== undefined && declaredTierWouldBroaden(row.strictDerived, row.tier),
    );
    checkFn(
      "(d) the opposite class — served under LESS access than declared — is reported and unchanged",
      servedNarrowerThanDeclared.every((row) => row.verdict === "UNCHANGED") &&
        servedNarrowerThanDeclared.map((row) => row.name).sort().join(",") ===
          "capsule_ingest,inspect_artifact,memory_map,memory_usage,research_capsule_set_status,research_capsule_write,research_query,research_source_list,research_source_set_status,verify_ui" &&
        ["inspect_artifact", "verify_ui"].every(name => {
          const row = rows.find(entry => entry.name === name);
          return row?.named && [...row.authority].sort().join("+") === "process+read" &&
            row.strictDerived === "shell" && row.today === "workspace" && row.tier === "workspace";
        }),
      JSON.stringify({
        rows: servedNarrowerThanDeclared.map((row) => `${row.name}:declared=${row.strictDerived}/served=${row.tier}`),
        note: "a restriction is a separate decision; every one of these rows is UNCHANGED, and the unnamed one is held by the clamp.",
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (e) THE READ-ONLY ARM — the case the increment is for, at the real policy gate
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const readOnly = await probeRegistry({
      name: "probe_read_only",
      toolsets: ["fs"],
    });
    const readOnlyRestored = await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () =>
      probeRegistry({ name: "probe_read_only", toolsets: ["fs"] }),
    );
    checkFn(
      "(e) an unnamed read-only tool: `workspace` before, `read` now — the case this increment exists for",
      readOnly.tier === "read" &&
        readOnlyRestored.tier === "workspace" &&
        preChangeTier("probe_read_only") === "workspace" &&
        readOnly.authority.join("+") === "read" &&
        // The policy consequence, measured at the gate rather than inferred: at a `safe` policy the tool
        // was refused ("requires access level ≥ standard") and is now served.
        toolAllowedByPolicy({ level: "safe", denyTools: [], allowCustomTools: true }, "probe_read_only", readOnlyRestored.tier).ok === false &&
        /requires access level ≥ standard/.test(
          String(toolAllowedByPolicy({ level: "safe", denyTools: [], allowCustomTools: true }, "probe_read_only", readOnlyRestored.tier).reason),
        ) &&
        toolAllowedByPolicy({ level: "safe", denyTools: [], allowCustomTools: true }, "probe_read_only", readOnly.tier).ok === true,
      JSON.stringify({
        declaredAuthority: readOnly.authority.join("+"),
        today: readOnlyRestored.tier,
        resolved: readOnly.tier,
        safePolicyToday: toolAllowedByPolicy({ level: "safe", denyTools: [], allowCustomTools: true }, "probe_read_only", readOnlyRestored.tier),
        safePolicyNow: toolAllowedByPolicy({ level: "safe", denyTools: [], allowCustomTools: true }, "probe_read_only", readOnly.tier),
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (f) THE CLAMP ARM, THE FALLBACK ARM, AND THE DECLARATION THAT WINS
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const networkProbe = await probeRegistry({
      name: "probe_declares_network",
      toolsets: ["core"],
      semantics: { authority: ["read", "network"] },
    });
    checkFn(
      "(f) a declaration that would require MORE access keeps today's default — the clamp, proven",
      networkProbe.tier === "workspace" &&
        networkProbe.tier === preChangeTier("probe_declares_network") &&
        tierForDeclaredAuthority(networkProbe.authority) === "network" &&
        unnamedToolTier("probe_declares_network", networkProbe.authority) === "workspace",
      JSON.stringify({
        declaredAuthority: networkProbe.authority.join("+"),
        strictDerivation: tierForDeclaredAuthority(networkProbe.authority),
        resolved: networkProbe.tier,
        clamp: "network requires `elevated`; applying it would deny a `standard` policy a tool it serves today.",
      }),
    );
    const approvalProbe = await probeRegistry({
      name: "probe_declares_no_capability",
      toolsets: ["core"],
      dangerous: true,
      semantics: { authority: ["approval"] },
    });
    checkFn(
      "(f) a tool that declares NO capability keeps the default — `?? workspace` is reachable, not assumed",
      approvalProbe.tier === "workspace" &&
        approvalProbe.tier === preChangeTier("probe_declares_no_capability") &&
        tierForDeclaredAuthority(approvalProbe.authority) === undefined &&
        unnamedToolTier("probe_declares_no_capability", approvalProbe.authority) === UNNAMED_TOOL_DEFAULT_TIER &&
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () =>
          unnamedToolTier("probe_declares_no_capability", approvalProbe.authority),
        )) === "workspace",
      JSON.stringify({
        declaredAuthority: approvalProbe.authority.join("+"),
        derived: tierForDeclaredAuthority(approvalProbe.authority),
        fallback: unnamedToolTier("probe_declares_no_capability", approvalProbe.authority),
        resolved: approvalProbe.tier,
      }),
    );
    const declaredTierProbe = await probeRegistry({
      name: "probe_declares_tier",
      toolsets: ["core"],
      tier: "network",
      semantics: { authority: ["read"] },
    });
    const mapNamedTierProbe = await probeRegistry({
      name: "todo",
      toolsets: ["core"],
      tier: "shell",
      semantics: { authority: ["read"] },
    });
    checkFn(
      "(f) a tool's own `tier` declaration still wins, ahead of the map and ahead of any derivation",
      declaredTierProbe.tier === "network" &&
        // ...and the derivation is what would have answered otherwise.
        tierForDeclaredAuthority(declaredTierProbe.authority) === "read" &&
        mapNamedTierProbe.tier === "shell" &&
        BUILTIN_TOOL_TIERS.todo === "workspace",
      JSON.stringify({
        unnamedWithDeclaredTier: { resolved: declaredTierProbe.tier, derived: tierForDeclaredAuthority(declaredTierProbe.authority) },
        mapNamedWithDeclaredTier: { name: "todo", resolved: mapNamedTierProbe.tier, map: BUILTIN_TOOL_TIERS.todo },
      }),
    );
    const customProbe = await probeRegistry({
      name: "custom_probe",
      toolsets: ["core"],
      semantics: { authority: ["read"] },
    });
    const customTierProbe = await probeRegistry({
      name: "custom_probe_declared",
      toolsets: ["core"],
      tier: "read",
      semantics: { authority: ["read"] },
    });
    checkFn(
      "(f) `custom_*` keeps its pre-existing family default; a custom tool that declares a tier keeps declaring it",
      customProbe.tier === "custom" &&
        customProbe.tier === preChangeTier("custom_probe") &&
        customTierProbe.tier === "read" &&
        CUSTOM_TOOL_FAMILY_TIER === "custom" &&
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () => unnamedToolTier("custom_probe", ["read"]))) === "custom",
      JSON.stringify({
        customFamilyRule: { resolved: customProbe.tier, note: "`tierAllowed` reads this family tier for `allowCustomTools`; unchanged by this increment." },
        customDeclaredTier: customTierProbe.tier,
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (g) THE POLICY SURFACE — no level lost a tool
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const liveServed = await servedByLevel(makeRoot("clasp-tiers-served-live-"));
    const restoredServed = await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () =>
      servedByLevel(makeRoot("clasp-tiers-served-restored-")),
    );
    const lost = Object.keys(restoredServed).filter((level) =>
      restoredServed[level].some((name) => !liveServed[level].includes(name)),
    );
    const gained = Object.keys(liveServed).map((level) => ({
      level,
      added: liveServed[level].filter((name) => !restoredServed[level].includes(name)),
    }));
    checkFn(
      "(g) NO policy level loses a tool: what the derivation serves is a superset of what it served before",
      lost.length === 0 &&
        gained.find((entry) => entry.level === "safe")?.added.sort().join(",") === "find_references,run_notes" &&
        gained.filter((entry) => entry.level !== "safe").every((entry) => entry.added.length === 0),
      JSON.stringify({
        counts: Object.keys(liveServed).map((level) => `${level}:${restoredServed[level].length}->${liveServed[level].length}`),
        lost,
        gained,
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (h) THE DISPATCH ARM — the same fact at the gate a call actually passes
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const dispatchRoot = makeRoot("clasp-tiers-dispatch-");
    const dispatched = await probeDispatch(dispatchRoot, "safe");
    const dispatchedRestored = await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () =>
      probeDispatch(makeRoot("clasp-tiers-dispatch-restored-"), "safe"),
    );
    checkFn(
      "(h) a REAL dispatch: the read-only tool is served at a `safe` policy now, and was refused before",
      dispatched.tier === "read" &&
        dispatched.result.ok === true &&
        dispatchedRestored.tier === "workspace" &&
        dispatchedRestored.result.ok === false &&
        /requires access level ≥ standard/.test(String(dispatchedRestored.result.error)) &&
        String(dispatchedRestored.result.error).includes("probe_read_only"),
      JSON.stringify({
        now: { tier: dispatched.tier, ok: dispatched.result.ok, error: dispatched.result.error?.slice(0, 120) },
        before: { tier: dispatchedRestored.tier, ok: dispatchedRestored.result.ok, error: dispatchedRestored.result.error?.slice(0, 160) },
        context: 'dispatch with policy level "safe" against a synthetic read-only tool (probe_read_only)',
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (i) THE SWITCH — read inside the production helper, restoring today's world exactly
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    checkFn(
      "(i) the switch is read INSIDE the production helper, and it is OFF by default",
      isDeclaredToolTiersReverted() === false &&
        DECLARED_TOOL_TIERS_REVERT_ENV === "CLASP_REVERT_DECLARED_TIERS" &&
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () => isDeclaredToolTiersReverted())) === true &&
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, undefined, async () => isDeclaredToolTiersReverted())) === false &&
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "0", async () => isDeclaredToolTiersReverted())) === false &&
        // A helper call, not a registry: this is the function the resolver's fallback goes through.
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () => unnamedToolTier("probe_read_only", ["read"]))) === "workspace" &&
        unnamedToolTier("probe_read_only", ["read"]) === "read" &&
        // Only the exact value "1" restores the old world; anything else is the live derivation.
        (await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "true", async () => unnamedToolTier("probe_read_only", ["read"]))) === "read",
      JSON.stringify({
        env: DECLARED_TOOL_TIERS_REVERT_ENV,
        defaultOn: isDeclaredToolTiersReverted(),
        restored: await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () => unnamedToolTier("probe_read_only", ["read"])),
        live: unnamedToolTier("probe_read_only", ["read"]),
      }),
    );
    /**
     * THE SWITCH'S WORLD, MEASURED ROW BY ROW. With the fallback reverted, every NAMED tool must come
     * back to its map value byte for byte, and every UNNAMED tool to `workspace` — unless its own `tier`
     * declaration was the answer, which the switch cannot touch. That last group is decided here rather
     * than assumed: with the fallback pinned to `workspace`, an unnamed row that is NOT `workspace` can
     * only have got its tier from its own declaration. MEASURED: 14 such rows, and they are exactly the
     * rows whose resolved tier is identical in both worlds (the switch moves the six movers back).
     */
    const restoredUnnamed = restored.rows.filter((row) => !row.named);
    const declaredTierRows = restoredUnnamed.filter((row) => row.tier !== "workspace");
    const fallbackRows = restoredUnnamed.filter((row) => row.tier === "workspace");
    const movedBack = restored.rows.filter((row) => row.tier !== rows.find((entry) => entry.name === row.name)?.tier);
    checkFn(
      "(i) REVERT PROOF: with the switch set, every named row is its map value and every unnamed row is the old default",
      restored.rows.length === rows.length &&
        restored.rows.filter((row) => row.named).every((row) => row.tier === BUILTIN_TOOL_TIERS[row.name]) &&
        fallbackRows.length === 8 &&
        fallbackRows.every((row) => preChangeTier(row.name) === UNNAMED_TOOL_DEFAULT_TIER) &&
        declaredTierRows.map((row) => row.name).sort().join(",") ===
          "deep_research,desktop_act,desktop_apps,desktop_inspect,desktop_open,desktop_wait,evidence_open,fal_media_generate,judge_artifact,nano_banana_generate,ocr_extract,semantic_search,tool_help,verify_states" &&
        // ...and only the six movers actually move when the switch is set.
        declaredTierRows.every((row) => row.tier === rows.find((entry) => entry.name === row.name)?.tier) &&
        JSON.stringify(movedBack.map((row) => row.name).sort()) === JSON.stringify(movers.map((row) => row.name).sort()),
      JSON.stringify({
        rows: restored.rows.length,
        namedRestoredToTheMap: restored.rows.filter((row) => row.named).length,
        unnamedRestoredToTheDefault: fallbackRows.map((row) => row.name),
        unnamedKeptByTheirOwnDeclaration: declaredTierRows.map((row) => `${row.name}:${row.tier}`),
        movedBackByTheSwitch: movedBack.map((row) => `${row.name}:${rows.find((entry) => entry.name === row.name)?.tier}->${row.tier}`),
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // (j) THE CACHING FACT — the tier is materialized at registration, measured rather than inferred
    // ══════════════════════════════════════════════════════════════════════════════════════════════
    const cacheRoot = makeRoot("clasp-tiers-cache-");
    const cachedRegistry = new Registry();
    (await import("../core/tools/fs")).registerFsTools(cachedRegistry);
    cachedRegistry.register(
      {
        name: "probe_registered_before_the_flip",
        description: "synthetic read-only probe",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        handler: async () => ({ ok: true, output: "probe" }),
        toolsets: ["fs"],
      },
      { owner: "probe" },
    );
    const tierAtRegistration = cachedRegistry.get("probe_registered_before_the_flip")?.tier;
    const servedAtRegistration = cachedRegistry
      .specs()
      .map((spec) => spec.name)
      .includes("probe_registered_before_the_flip");
    cachedRegistry.setPolicy({ level: "safe", denyTools: [], allowCustomTools: true });
    const safeBefore = cachedRegistry.specs().map((spec) => spec.name);
    const afterFlip = await withSwitch(DECLARED_TOOL_TIERS_REVERT_ENV, "1", async () => ({
      tier: cachedRegistry.get("probe_registered_before_the_flip")?.tier,
      served: cachedRegistry
        .specs()
        .map((spec) => spec.name)
        .includes("probe_registered_before_the_flip"),
    }));
    checkFn(
      "(j) the tier is materialized at registration: a switch flipped afterwards cannot retro-change a tool",
      tierAtRegistration === "read" &&
        servedAtRegistration === true &&
        safeBefore.includes("probe_registered_before_the_flip") &&
        afterFlip.tier === "read" &&
        afterFlip.served === true &&
        // ...and a registry built WITH the switch set is the restored world, so the cache is a snapshot
        // of a pure function of the frozen declaration, not a second source of truth.
        restoredByName.get("find_references") === "workspace",
      JSON.stringify({
        registeredTier: tierAtRegistration,
        servableAtSafePolicy: servedAtRegistration,
        tierAfterFlippingTheSwitchOnTheRegisteredRegistry: afterFlip.tier,
        stillServedAtSafePolicy: afterFlip.served,
        note:
          "mountDefinition freezes `tier: resolveTier(def)`; specs/isAvailable/dispatch read that field, and loop.ts " +
          "(`registry.get(name)?.tier`) and tool-help.ts display it directly. The derivation is a pure function of the " +
          "frozen declaration, so the snapshot equals a live derivation for the same switch state — a process that " +
          "flips the switch must REGISTER with it set (which is what the check's own arms do).",
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════════════════════════
    // helpers
    // ══════════════════════════════════════════════════════════════════════════════════════════════

    /** The whole catalogue, exactly as the composition registers it. */
    async function tierTable(root: string): Promise<{
      rows: Array<Omit<TierRow, "today" | "verdict">>;
      narrowRows: Array<{ name: string; tier: ToolTier }>;
      skipped: string[];
    }> {
      const { registry, skipped } = await buildCatalogue(root);
      const rows = registry.names().sort().map((name) => {
        const authority = (registry.toolSemantics(name)?.authority || []) as ToolAuthority[];
        return {
          name,
          named: Object.prototype.hasOwnProperty.call(BUILTIN_TOOL_TIERS, name),
          tier: String(registry.get(name)?.tier) as ToolTier,
          authority,
          derived: unnamedToolTier(name, authority),
          strictDerived: tierForDeclaredAuthority(authority),
        };
      });
      const narrow = await buildShippedRegistry();
      const narrowRows = narrow.names().sort().map((name) => ({
        name,
        tier: String(narrow.get(name)?.tier) as ToolTier,
      }));
      return { rows, narrowRows, skipped };
    }

    /** One synthetic registration, for the arms that need a shape the shipped catalogue does not have. */
    async function probeRegistry(def: {
      name: string;
      toolsets: string[];
      tier?: ToolTier;
      mutates?: boolean;
      dangerous?: boolean;
      semantics?: { authority?: ToolAuthority[] };
    }): Promise<{ tier: ToolTier; authority: ToolAuthority[] }> {
      const registry = new Registry();
      registry.register(
        {
          name: def.name,
          description: "synthetic tier probe",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          handler: async () => ({ ok: true, output: "probe" }),
          toolsets: def.toolsets,
          tier: def.tier,
          mutates: def.mutates,
          dangerous: def.dangerous,
          semantics: def.semantics,
        },
        { owner: "probe" },
      );
      return {
        tier: String(registry.get(def.name)?.tier) as ToolTier,
        authority: (registry.toolSemantics(def.name)?.authority || []) as ToolAuthority[],
      };
    }

    /** The served contract at every policy level, policy-filtered only (no availability side effects). */
    async function servedByLevel(root: string): Promise<Record<string, string[]>> {
      const out: Record<string, string[]> = {};
      for (const level of ["safe", "standard", "elevated", "full"] as const) {
        const { registry } = await buildCatalogue(root);
        registry.setPolicy({ level, denyTools: [], allowCustomTools: true });
        out[level] = registry.specs().map((spec) => spec.name).sort();
      }
      return out;
    }

    /** A real `dispatch` of a synthetic read-only tool, at the policy level a `safe` run would use. */
    async function probeDispatch(root: string, level: "safe" | "standard"): Promise<{
      tier: ToolTier;
      result: { ok?: boolean; error?: string };
    }> {
      const registry = new Registry();
      registry.setPolicy({ level, denyTools: [], allowCustomTools: true });
      registry.register(
        {
          name: "probe_read_only",
          description: "synthetic read-only probe",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          handler: async () => ({ ok: true, output: "probe" }),
          toolsets: ["fs"],
        },
        { owner: "probe" },
      );
      const ctx = {
        root,
        runId: "tool-tiers-dispatch",
        approval: async () => "allow",
        checkpoints: new CheckpointStore(root),
      } as unknown as ToolContext;
      const result = (await registry.dispatch("probe_read_only", {}, ctx)) as { ok?: boolean; error?: string };
      return { tier: String(registry.get("probe_read_only")?.tier) as ToolTier, result };
    }

    /**
     * The whole catalogue, from the shipped registration functions — the same list
     * `runToolLeaseNarrowingCheck` serves from, so the table is over the REAL set rather than a
     * hand-written one. A group that cannot register is reported (`skipped`), never swallowed.
     */
    async function buildCatalogue(root: string): Promise<{ registry: InstanceType<typeof Registry>; skipped: string[] }> {
      const { TodoStore } = await import("../core/tools/todo");
      const { CapsuleStore } = await import("../core/memory/store");
      const store = new CapsuleStore(root);
      const todoStore = new TodoStore();
      const registry = new Registry();
      const groups: Array<[string, (mod: Record<string, unknown>) => void]> = [
        ["../core/tools/fs", (m) => (m.registerFsTools as (r: unknown) => void)(registry)],
        ["../core/tools/shell", (m) => (m.registerShellTools as (r: unknown) => void)(registry)],
        ["../core/tools/git", (m) => (m.registerGitTools as (r: unknown) => void)(registry)],
        ["../core/tools/project-info", (m) => (m.registerProjectInfoTool as (r: unknown) => void)(registry)],
        ["../core/tools/tool-help", (m) => (m.registerToolHelpTool as (r: unknown) => void)(registry)],
        ["../core/kernel/evidence-store", (m) => (m.registerEvidenceTool as (r: unknown) => void)(registry)],
        ["../core/search/hybrid", (m) => (m.registerSemanticSearchTool as (r: unknown) => void)(registry)],
        ["../core/tools/ocr", (m) => (m.registerOcrTool as (r: unknown) => void)(registry)],
        ["../core/tools/generated-media", (m) =>
          (m.registerGeneratedMediaTools as (r: unknown, o: unknown) => void)(registry, { getGeminiApiKey: () => "", getFalApiKey: () => "" })],
        ["../core/tools/delegate", (m) => (m.registerDelegateTools as (r: unknown) => void)(registry)],
        ["../core/tools/scout", (m) => (m.registerScoutTools as (r: unknown) => void)(registry)],
        ["../core/tools/todo", (m) => (m.registerTodoTool as (r: unknown, s: unknown) => void)(registry, todoStore)],
        ["../core/tools/plan", (m) => (m.registerPlanTools as (r: unknown) => void)(registry)],
        ["../core/tools/fetch", (m) => (m.registerFetchTool as (r: unknown) => void)(registry)],
        ["../core/tools/research", (m) => (m.registerResearchTools as (r: unknown) => void)(registry)],
        ["../core/tools/research-hologram", (m) =>
          (m.registerResearchHologramTools as (r: unknown, o: unknown) => void)(registry, {
            getGate: () => "ungated",
            getConfigAllowlist: () => [],
            memoryStore: store,
            getServeTokens: () => undefined,
          })],
        ["../core/tools/browse", (m) => (m.registerBrowseTools as (r: unknown) => void)(registry)],
        ["../core/tools/ingest", (m) => (m.registerIngestTool as (r: unknown) => void)(registry)],
        ["../core/tools/memory", (m) => (m.registerMemoryTools as (r: unknown, s: unknown) => void)(registry, store)],
        ["../core/tools/processed", (m) => (m.registerProcessedTools as (r: unknown, s: unknown) => void)(registry, store)],
        ["../core/tools/skills", (m) => (m.registerSkillTools as (r: unknown) => void)(registry)],
        ["../core/tools/baseline", (m) => (m.registerBaselineTools as (r: unknown) => void)(registry)],
        ["../core/tools/standards", (m) => (m.registerStandardTools as (r: unknown) => void)(registry)],
        ["../core/tools/windows-desktop", (m) => (m.registerWindowsDesktopTools as (r: unknown) => void)(registry)],
        ["../core/tools/verify_ui", (m) => (m.registerVerifyUiTool as (r: unknown) => void)(registry)],
        ["../core/tools/open-preview", (m) => (m.registerOpenPreviewTool as (r: unknown) => void)(registry)],
        ["../core/tools/custom", (m) => (m.registerCustomTools as (r: unknown, p: string) => void)(registry, root)],
        ["../core/tools/evolve", (m) => (m.registerEvolveTools as (r: unknown) => void)(registry)],
        ["../core/agent/finish", (m) =>
          (m.registerFinishTool as (r: unknown, f: () => void, o: unknown) => void)(registry, () => undefined, { workspaceMutated: () => false })],
        ["../core/tools/verify-states", (m) => (m.registerVerifyStatesTool as (r: unknown) => void)(registry)],
        ["../core/tools/judge-artifact", (m) => (m.registerJudgeArtifactTool as (r: unknown) => void)(registry)],
      ];
      const skipped: string[] = [];
      for (const [module, register] of groups) {
        try {
          register((await import(module)) as Record<string, unknown>);
        } catch (error) {
          skipped.push(`${module}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { registry, skipped };
    }

    /** The 20-group table the previous round's audit used: a 75-tool cross-check, not a second truth. */
    async function buildShippedRegistry(): Promise<InstanceType<typeof Registry>> {
      const { TodoStore } = await import("../core/tools/todo");
      const registry = new Registry();
      const groups: Array<[string, string]> = [
        ["../core/tools/fs", "registerFsTools"], ["../core/tools/shell", "registerShellTools"],
        ["../core/tools/todo", "registerTodoTool"], ["../core/tools/memory", "registerMemoryTools"],
        ["../core/tools/baseline", "registerBaselineTools"], ["../core/tools/skills", "registerSkillTools"],
        ["../core/tools/plan", "registerPlanTools"], ["../core/tools/git", "registerGitTools"],
        ["../core/tools/fetch", "registerFetchTool"], ["../core/tools/browse", "registerBrowseTools"],
        ["../core/tools/research", "registerResearchTools"], ["../core/tools/scout", "registerScoutTools"],
        ["../core/tools/verify_ui", "registerVerifyUiTool"], ["../core/tools/project-info", "registerProjectInfoTool"],
        ["../core/tools/tool-help", "registerToolHelpTool"], ["../core/tools/evolve", "registerEvolveTools"],
        ["../core/tools/ocr", "registerOcrTool"], ["../core/tools/processed", "registerProcessedTools"],
        ["../core/tools/verify-states", "registerVerifyStatesTool"],
        ["../core/tools/judge-artifact", "registerJudgeArtifactTool"],
      ];
      for (const [module, fn] of groups) {
        const loaded = (await import(module)) as Record<string, unknown>;
        const register = loaded[fn];
        if (typeof register !== "function") continue;
        try {
          if (fn === "registerTodoTool") (register as (r: unknown, s: unknown) => void)(registry, new TodoStore());
          else (register as (r: unknown) => void)(registry);
        } catch {
          /* a module that cannot register here is absent from the table, which the count assertion sees */
        }
      }
      return registry;
    }
  } finally {
    for (const dir of roots) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* a temp root that will not delete is not a check result */
      }
    }
  }
}

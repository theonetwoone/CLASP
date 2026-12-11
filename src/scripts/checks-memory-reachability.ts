/**
 * REACHABLE MEMORY — the semantic read head, at the level where the claim lives.
 *
 * WHY THIS EXISTS
 *
 * The activation router decides which capsules are candidates from each capsule's
 * own declared B0 keys. That head is lexical by construction and it is pinned that
 * way on purpose: a task sharing no token with any declared cue activates NOTHING,
 * and a paraphrase is exactly that task. The embedding lane existed — the retrieval
 * service ranks ids by similarity — but its ids arrived only as `preferOrder`, which
 * REORDERS what the gate already admitted. For a paraphrase the gate admitted
 * nothing, so there was nothing to reorder: the semantic ids were unreachable.
 *
 * WHAT IT ASSERTS
 *
 *   (a) the paraphrase task shares no token with any declared cue — the key head
 *       activates nothing (the premise, measured, not assumed);
 *   (b) the caller's ids reach the cap AS A HEAD: the capsule is activated with
 *       `admittedBy: ["semantic"]`, its score and source in the receipt, and the
 *       same store without those ids activates nothing (M9 recall@4 = 0);
 *   (c) the ranked path then actually SERVES it — a head that admits a capsule the
 *       serve step drops is still unreachable memory;
 *   (d) the head is not a bypass: a declared anti-trigger still refuses the capsule,
 *       an id the index does not hold admits nothing, and `restrictTo` still bounds
 *       the candidates;
 *   (e) several ids keep the caller's order (a "semantic ranking" that decays into
 *       id order is not a ranking), and the bridge from the retrieval lane takes
 *       only hits the lane actually scored.
 *
 * Revert proof: remove the `semanticAdmissions` admission loop from
 * `activation.ts` → (b), (c) and (e) go red; the anti-trigger guard in (d) is what
 * makes the head a head rather than a bypass.
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { Capsule } from "../core/memory/capsule";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok: boolean, detail?: string) => void;

let fixtureOrder = 0;
function fixture(
  partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">,
): Capsule {
  fixtureOrder += 1;
  const stamp = 1_700_100_000_000 + fixtureOrder;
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

/**
 * The paraphrase. It shares no word with any trigger below, and that is asserted
 * rather than asserted-about: the route with no caller ids must activate nothing.
 */
const PARAPHRASE = "explain why the measured reading creeps upward once everything has warmed through";

/** Marks that only the capsule's own body carries, so a served block can be recognised. */
const NEAR_MISS_BODY = "CREEP_MARKER the reading settles only after a full thermal cycle";
const ANTI_BODY = "ANTI_MARKER plating and finish work only";

export async function runMemoryReachabilityCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  const { bootSqlJs } = await import("../core/sqljs");
  const { CapsuleStore } = await import("../core/memory/store");
  const { routeCapsules } = await import("../core/memory/activation");
  const { serveField } = await import("../core/memory/field");
  const { semanticAdmissionsFrom } = await import("../core/memory/retrieval-service");

  await bootSqlJs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-reachability-"));
  const store = new CapsuleStore(root, { file: path.join(root, "memory.json") });
  try {
    store.putById(fixture({
      id: "cap_reach_creep",
      kind: "memory",
      title: "Thermal creep on the reference plate",
      trigger: "Recording that the reference plate reads high while the bench is still warming",
      essence: NEAR_MISS_BODY,
    }));
    store.putById(fixture({
      id: "cap_reach_anti",
      kind: "memory",
      title: "Plating showcase finishes",
      // The exclusion has to fire on THIS task for the guard to be measured rather
      // than assumed: "not for measured drift or upward creep" declares the two
      // tokens the paraphrase actually carries.
      trigger: "Choosing a plating finish for a showcase board; not for measured drift or upward creep",
      essence: ANTI_BODY,
    }));
    store.putById(fixture({
      id: "cap_reach_other",
      kind: "memory",
      title: "Reference plate storage",
      trigger: "Storing the reference plate flat between sessions",
      essence: "STORAGE_MARKER flat, dry, away from the bench",
    }));

    // ── (a) the premise: the lexical head cannot see this task at all ─────────
    const bare = routeCapsules(store, PARAPHRASE);
    check(
      "(a) the paraphrase shares no token with any declared cue: the key head activates nothing",
      Array.isArray(bare.activatedIds) &&
        bare.activatedIds.length === 0 &&
        bare.receipt.mode === "sparse" &&
        (bare.receipt.readHeads?.counts.lexical ?? -1) === 0 &&
        (bare.receipt.readHeads?.counts.semantic ?? -1) === 0,
      JSON.stringify({
        activated: bare.activatedIds,
        mode: bare.receipt.mode,
        counts: bare.receipt.readHeads?.counts,
        considered: bare.receipt.considered,
      }),
    );

    // ── (b) the head: the caller's ids reach the cap ─────────────────────────
    const admission = { id: "cap_reach_creep", score: 0.87, source: "routed-fusion:semantic" };
    const routed = routeCapsules(store, PARAPHRASE, { semanticAdmissions: [admission] });
    const routedEntry = routed.receipt.activated.find((entry) => entry.id === admission.id);
    check(
      "(b) the caller's id is admitted as its own head, with its score and source in the receipt",
      (routed.activatedIds || []).includes(admission.id) &&
        JSON.stringify(routedEntry?.admittedBy || []) === JSON.stringify(["semantic"]) &&
        routedEntry?.headEvidence?.semanticScore === 0.87 &&
        routedEntry?.headEvidence?.semanticSource === "routed-fusion:semantic" &&
        (routed.receipt.readHeads?.counts.semantic ?? 0) === 1 &&
        /semantic 1 \(ids the caller's own retrieval lane ranked\)/.test(routed.receipt.readHeads?.note || ""),
      JSON.stringify({
        activated: routed.activatedIds,
        head: routedEntry?.admittedBy,
        evidence: routedEntry?.headEvidence,
        counts: routed.receipt.readHeads?.counts,
      }),
    );
    check(
      "(b/M9) the same store without those ids activates nothing — recall@4 is 0 without the head",
      Array.isArray(bare.activatedIds) &&
        bare.activatedIds.length === 0 &&
        (routed.activatedIds || []).length === 1,
      JSON.stringify({ withoutHead: bare.activatedIds, withHead: routed.activatedIds }),
    );

    // ── (c) admitting is not serving ─────────────────────────────────────────
    const served = serveField(store, PARAPHRASE, {
      tokenBudget: 2_000,
      serveIntent: "perform",
      activation: { task: PARAPHRASE, semanticAdmissions: [admission] },
    });
    const unserved = serveField(store, PARAPHRASE, {
      tokenBudget: 2_000,
      serveIntent: "perform",
      activation: { task: PARAPHRASE },
    });
    check(
      "(c) the ranked path actually serves the admitted capsule, and serves nothing without it",
      served.served.some((node) => node.id === admission.id) &&
        served.text.includes("CREEP_MARKER") &&
        !unserved.served.some((node) => node.id === admission.id),
      JSON.stringify({
        served: served.served.map((node) => node.id),
        chars: served.text.length,
        servedWithoutHead: unserved.served.map((node) => node.id),
      }),
    );

    // ── (d) a head, not a bypass ─────────────────────────────────────────────
    const anti = routeCapsules(store, PARAPHRASE, {
      semanticAdmissions: [{ id: "cap_reach_anti", score: 0.99, source: "routed-fusion:semantic" }],
    });
    const antiServed = serveField(store, PARAPHRASE, {
      tokenBudget: 2_000,
      serveIntent: "perform",
      activation: { task: PARAPHRASE, semanticAdmissions: [{ id: "cap_reach_anti", score: 0.99, source: "routed-fusion:semantic" }] },
    });
    check(
      "(d) a declared anti-trigger still refuses the capsule the semantic head proposed",
      JSON.stringify(anti.activatedIds || []) === JSON.stringify([]) &&
        anti.receipt.excluded.some((entry) => entry.id === "cap_reach_anti") &&
        !antiServed.served.some((node) => node.id === "cap_reach_anti") &&
        !antiServed.text.includes("ANTI_MARKER"),
      JSON.stringify({ activated: anti.activatedIds, excluded: anti.receipt.excluded, served: antiServed.served.map((n) => n.id) }),
    );
    const absent = routeCapsules(store, PARAPHRASE, {
      semanticAdmissions: [
        { id: "cap_does_not_exist", score: 0.9, source: "routed-fusion:semantic" },
        { id: "cap_reach_other", score: 0.9, source: "routed-fusion:semantic" },
      ],
      restrictTo: ["cap_reach_anti"],
    });
    check(
      "(d) an id the index does not hold admits nothing, and restrictTo still bounds the candidates",
      JSON.stringify(absent.activatedIds || []) === JSON.stringify([]) &&
        (absent.receipt.readHeads?.counts.semantic ?? -1) === 0,
      JSON.stringify({ activated: absent.activatedIds, counts: absent.receipt.readHeads?.counts }),
    );

    // ── (e) the caller's ranking survives, and the lane bridge is honest ─────
    const ranked = routeCapsules(store, PARAPHRASE, {
      semanticAdmissions: [
        { id: "cap_reach_other", score: 0.31, source: "routed-fusion:semantic" },
        { id: "cap_reach_creep", score: 0.92, source: "routed-fusion:semantic" },
      ],
    });
    check(
      "(e) several admitted ids keep the caller's ranking instead of falling back to id order",
      JSON.stringify(ranked.activatedIds || []) === JSON.stringify(["cap_reach_creep", "cap_reach_other"]),
      JSON.stringify(ranked.activatedIds),
    );
    const admissions = semanticAdmissionsFrom({
      receipt: {
        hits: [
          { id: "cap_reach_creep", semanticScore: 0.8 },
          { id: "cap_reach_other", semanticScore: 0 },
          { id: "cap_reach_creep", semanticScore: 0.7 },
          ...Array.from({ length: 40 }, (_unused, index) => ({ id: `cap_filler_${index}`, semanticScore: 0.5 })),
        ],
        stage: "routed-fusion",
      },
    } as never);
    check(
      "(e) the lane bridge takes only hits the semantic lane scored, in order, deduplicated and bounded",
      admissions.length === 32 &&
        admissions[0].id === "cap_reach_creep" &&
        admissions[0].score === 0.8 &&
        admissions[0].source === "routed-fusion:semantic" &&
        !admissions.some((entry) => entry.id === "cap_reach_other") &&
        !admissions.some((entry) => entry.id === "cap_filler_32"),
      JSON.stringify({ count: admissions.length, first: admissions[0], last: admissions[admissions.length - 1] }),
    );

    // ── (f) the real compile path, where the MEMORY block is decided ─────────
    const { compileContext } = await import("../core/context/compiler");
    const { loadConfig } = await import("../core/config");
    const config = { ...loadConfig(root), baselineDir: undefined };
    const compile = (extra: Record<string, unknown>) =>
      compileContext({
        root,
        task: PARAPHRASE,
        store,
        config,
        modelDose: "standard",
        ...extra,
      });
    const withHead = compile({ memorySemanticAdmissions: [admission] });
    const withoutHead = compile({});
    const headReceipt = withHead.manifest.memoryActivation?.readHeads?.counts.semantic;
    check(
      "(f) the real compile serves it and its receipt names the head — and the same compile without the ids does not",
      withHead.systemPrompt.includes("CREEP_MARKER") &&
        headReceipt === 1 &&
        !withoutHead.systemPrompt.includes("CREEP_MARKER"),
      JSON.stringify({
        withHead: { marker: withHead.systemPrompt.includes("CREEP_MARKER"), semanticHeads: headReceipt },
        withoutHead: { marker: withoutHead.systemPrompt.includes("CREEP_MARKER") },
      }),
    );

    // ── (g) memory_read, with the lane's own vector index behind it ──────────
    const { indexCapsuleVectors } = await import("../core/search/capsule-embedding");
    const { registerMemoryTools } = await import("../core/tools/memory");
    const { Registry } = await import("../core/tools/registry");
    const { CheckpointStore } = await import("../core/tools/checkpoints");
    const provider = {
      id: "stub-reachability",
      healthy: true,
      queryEmbeddingReusableAcrossPlanes: true,
      fingerprint: async () => "fp-reachability",
      embed: async (texts: string[], _plane: string, role: string) =>
        texts.map((text) => (role === "query"
          ? [1, 0, 0]
          : text.includes("CREEP_MARKER") || text.includes("Thermal creep")
            ? [1, 0, 0]
            : [0, 1, 0])),
    };
    const indexed = await indexCapsuleVectors({ store, provider: provider as never, projectRoot: root });
    const registry = new Registry();
    registerMemoryTools(registry, store, { getEmbeddingProvider: () => provider as never });
    const read = await registry.dispatch(
      "memory_read",
      { query: PARAPHRASE, intent: "perform" },
      {
        root,
        runId: "reachability-read",
        approval: async () => "allow" as const,
        checkpoints: new CheckpointStore(root),
      } as never,
    );
    const readData = (read.data || {}) as {
      activation?: { readHeads?: { counts?: Record<string, number> } };
    };
    check(
      "(g) memory_read reaches it end to end: the lane's own index feeds the head that serves it",
      indexed.indexedCapsules === 3 &&
        read.ok === true &&
        String(read.output || "").includes("CREEP_MARKER") &&
        (readData.activation?.readHeads?.counts?.semantic ?? 0) >= 1,
      JSON.stringify({
        indexed: indexed.indexedCapsules,
        ok: read.ok,
        semanticHeads: readData.activation?.readHeads?.counts,
        output: String(read.output || "").slice(0, 200),
      }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * CAPABILITY BENCHMARK — capsule knowledge, honestly measured against the APIs that exist.
 *
 * WHY THIS EXISTS
 *
 * "The memory knows X" is a claim with several different capabilities behind it:
 * a lexical activation head, a caller-fed semantic head, a coalition graph, a
 * coverage reporter, an anti-trigger guard, a receiver-relative serve planner,
 * and a portable capsule archive. Each one either works, is merely DECLARED, or
 * does not exist at all. A benchmark that blurs the three is worse than none, so
 * every check below runs against synthetic capsules in a throwaway temp root and
 * states which of the three it measured.
 *
 * NO LIVE MODEL, SERVER, OR EMBEDDING PROVIDER IS USED OR ASSUMED.
 * The one semantic capability that genuinely exists offline is the caller-fed
 * semantic-admission head: a retrieval lane (or a human) hands `routeCapsules` /
 * `serveField` a ranked id list, and the id is admitted as its own read head and
 * served. Real embedding similarity is NOT claimed — there is no provider in this
 * fixture — and A6 reports that as SKIP rather than fabricating a recall number.
 *
 * WHAT IS PROVEN (each printed as PASS with its measured evidence)
 *
 *   A. Same knowledge, different wording — the lexical head reaches the literal
 *      wording and nothing at all for a paraphrase (measured premise); the
 *      caller-fed semantic head admits and SERVES the paraphrase; the head is a
 *      head, not a bypass (unknown ids admit nothing, restrictTo still bounds);
 *      without a provider the retrieval service reports the degraded lane
 *      honestly and hands over no semantic ids.
 *   B. One-to-many / many-to-one coalitions — declared capability identity
 *      materialises a spine→children (one-to-many) and children→one-parent
 *      (many-to-one) graph; `edgesFromCapsule`/`planBreadth` represent it; serve
 *      DISCOVERS it by pulling children of a strong spine and serving a shared
 *      parent once. The boundary is stated too: a declared edge beyond the
 *      neighbor budget and a microChildren edge on a non-spine are represented
 *      in the graph but NOT discovered by serving.
 *   C. Partial coverage / residual gap — `capsuleBandInfo`/`bandToken` report
 *      which bands a capsule actually carries (honest partial coverage), and
 *      `transferCoverage` reports a claimed-but-unprobed cross-domain transfer
 *      as TRANSFER UNVERIFIED instead of approved. Task-level coverage of a
 *      served field has NO API; C5 reports SKIP rather than inventing a number.
 *   D. False equivalence / negative transfer — identical wording gives twin
 *      similarity 1.0, yet both capsules are served with a competition marker
 *      ("candidate meanings, not interchangeable ones"), no suppression; wording
 *      similarity creates NO coalition edge unless capability identity is
 *      declared; and a similarity score of 1.0 cannot override a capsule's own
 *      declared anti-trigger (excluded and not served, even with a preferOrder).
 *   E. Receiver depth / count / exemplars — via the opt-in `serveField` receiver
 *      API: a strong receiver is capped at B0+B1 with examples withheld, a weak
 *      or novice receiver gets the full band plan plus worked exemplars, a
 *      standard receiver is byte-identical to the no-receiver path, and the
 *      SERVED SET never changes: receiver plans shape depth and examples only.
 *   F. Portable capsule bundle — canonical capsules + A-plane archive pointers
 *      round-trip byte-for-byte through `portable-bundle.ts`; the digest is
 *      payload identity (stable across rebuilds, scope-sensitive, tolerant of
 *      harmless key order); a tampered payload, a tampered count manifest, an
 *      unsafe archive id and a legacy memory.json are all rejected before import.
 *
 * REVERT PROOF
 *
 * The assertions are chosen so removing the behaviour turns them red, not just
 * so they pass today: remove the semantic-admission loop in `activation.ts` and
 * A3 goes red; remove the serve-side `selectedIds` exemption in `field.ts` and
 * A3's served assertion goes red; drop the anti-trigger exclusion and D3 goes
 * red; restore the old near-twin suppressor as authority and D1 goes red; remove
 * the receiver plan application in `field.ts` and E2/E5 go red; weaken the bundle
 * digest check in `portable-bundle.ts` and F3 goes red.
 *
 * Runs standalone:
 *   node dist/scripts/checks-capsule-capability.js
 * and the same suite is exported as `runCapsuleCapabilityCheck(report)` so a
 * harness (e.g. smoke4) can supply its own assertion sink without this module
 * importing it. PASS/FAIL/SKIP is printed, and the process exits nonzero on any
 * failure. Temp directories only; no production store, no network.
 */
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { Capsule } from "../core/memory/capsule";

/** Assertion sink: the caller decides how PASS/FAIL/SKIP is recorded. */
export interface CapabilityCheckReport {
  section(title: string): void;
  pass(name: string, detail?: string): void;
  fail(name: string, detail: string): void;
  skip(name: string, reason: string): void;
}

export interface CapabilityCheckCounts {
  passed: number;
  failed: number;
  skipped: number;
}

type CheckBody = () => string | Promise<string>;

const TEMP_PREFIX = "clasp-capability-";

let fixtureSeq = 0;

/** Synthetic capsule skeleton — every field the fixtures do not set is a neutral default. */
function fixture(
  partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">,
): Capsule {
  fixtureSeq += 1;
  const stamp = 1_700_400_000_000 + fixtureSeq;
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

function safeJson(value: unknown, limit = 900): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function errorText(error: unknown): string {
  if (error instanceof assert.AssertionError) {
    const assertion = error as { message?: string; actual?: unknown; expected?: unknown };
    const parts = [assertion.message || "assertion failed"];
    if (assertion.actual !== undefined) parts.push(`actual=${safeJson(assertion.actual)}`);
    if (assertion.expected !== undefined) parts.push(`expected=${safeJson(assertion.expected)}`);
    return parts.filter(Boolean).join(" | ");
  }
  return error instanceof Error ? error.message : String(error);
}

/** A temp root this check created, remembered so cleanup can validate it. */
function makeTempRoot(prefix: string, roots: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** Refuse to delete anything that is not one of this check's own temp roots. */
function cleanupTempRoots(roots: string[]): void {
  for (const root of roots) {
    const resolved = path.resolve(root);
    const insideTemp =
      resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) &&
      path.basename(resolved).startsWith(TEMP_PREFIX);
    if (!insideTemp) {
      console.error(`refusing to remove a directory this check did not create: ${resolved}`);
      continue;
    }
    try {
      fs.rmSync(resolved, { recursive: true, force: true });
    } catch {
      /* temp cleanup only */
    }
  }
}

/**
 * The suite. The caller supplies the sink, so this module never imports smoke4
 * and can be run standalone or wired into any harness.
 */
export async function runCapsuleCapabilityCheck(
  report: CapabilityCheckReport,
): Promise<CapabilityCheckCounts> {
  const counts: CapabilityCheckCounts = { passed: 0, failed: 0, skipped: 0 };
  const check = async (name: string, body: CheckBody): Promise<void> => {
    try {
      const detail = await body();
      counts.passed += 1;
      report.pass(name, detail);
    } catch (error) {
      counts.failed += 1;
      report.fail(name, errorText(error));
    }
  };
  const skip = (name: string, reason: string): void => {
    counts.skipped += 1;
    report.skip(name, reason);
  };
  const section = (title: string): void => report.section(title);

  const roots: string[] = [];
  try {
    // Dynamic imports keep the module loadable by a harness without paying for
    // the whole memory stack up front (same convention as the other checks).
    const { CapsuleStore } = await import("../core/memory/store");
    const { routeCapsules, declaredActivationContract } = await import("../core/memory/activation");
    const { serveField, capsuleTwinSimilarity, MEMORY_COMPETITION_MARKER } = await import(
      "../core/memory/field"
    );
    const { edgesFromCapsule, planBreadth, resolveGraph } = await import("../core/memory/coalition");
    const { coalesceCapabilities } = await import("../core/memory/coalesce");
    const { capsuleBandInfo, bandToken } = await import("../core/memory/navigation");
    const { crossDomainLinks, transferCoverage } = await import("../core/memory/transfer-coverage");
    const {
      MemoryRetrievalService,
      semanticAdmissionsFrom,
      describeSemanticCoverage,
    } = await import("../core/memory/retrieval-service");
    const {
      buildPortableCapsuleBundle,
      writePortableCapsuleBundle,
      readPortableCapsuleBundle,
      PORTABLE_CAPSULE_SCHEMA,
    } = await import("../core/memory/portable-bundle");
    const { saveArchive, isSafeArchiveId } = await import("../core/memory/archive");
    const { tokenize } = await import("../core/memory/capsule");

    // ───────────────────────────────────────────────────────────────────────
    // A. Same knowledge expressed differently — lexical vs semantic-admission
    // ───────────────────────────────────────────────────────────────────────
    section("A. Same knowledge expressed differently — lexical head vs caller-fed semantic head");

    const rootA = makeTempRoot(`${TEMP_PREFIX}a-`, roots);
    const storeA = new CapsuleStore(rootA, { file: path.join(rootA, "memory.json") });

    /** The task that literally repeats a declared cue. */
    const LITERAL = "Recording that the reference plate reads high while the bench is still warming";
    /** The SAME knowledge as the thermal capsule, in words that share no activation token with it. */
    const PARAPHRASE =
      "explain why the measured reading creeps upward once everything has warmed through";
    const THERMAL_ID = "cap_capability_thermal";
    const ANTI_ID = "cap_capability_anti";
    const STORAGE_ID = "cap_capability_storage";
    const CREEP_MARKER = "CREEP_MARKER the reading settles only after a full thermal cycle";
    const ANTI_MARKER = "ANTI_MARKER plating and finish work only";
    const STORAGE_MARKER = "STORAGE_MARKER flat, dry, away from the bench";

    storeA.putById(
      fixture({
        id: THERMAL_ID,
        kind: "memory",
        title: "Thermal creep on the reference plate",
        trigger: LITERAL,
        essence: CREEP_MARKER,
      }),
    );
    storeA.putById(
      fixture({
        id: ANTI_ID,
        kind: "memory",
        title: "Plating showcase finishes",
        // Declared exclusion that fires on THIS paraphrase; the semantic head must
        // not be able to override it (section D).
        trigger:
          "Choosing a plating finish for a showcase board; not for measured drift or upward creep",
        essence: ANTI_MARKER,
      }),
    );
    storeA.putById(
      fixture({
        id: STORAGE_ID,
        kind: "memory",
        title: "Reference plate storage",
        trigger: "Storing the reference plate flat between sessions",
        essence: STORAGE_MARKER,
      }),
    );

    await check("A1 lexical head: the literal wording activates its capsule", () => {
      const literal = routeCapsules(storeA, LITERAL);
      assert.strictEqual(literal.receipt.mode, "sparse");
      assert.ok(
        (literal.activatedIds || []).includes(THERMAL_ID),
        `the literal task should activate ${THERMAL_ID}: ${safeJson(literal.activatedIds)}`,
      );
      assert.ok(
        (literal.receipt.readHeads?.counts.lexical ?? 0) >= 1,
        "the lexical head should be the one that admitted it",
      );
      assert.ok(
        literal.receipt.activated.some(
          (entry) =>
            entry.id === THERMAL_ID &&
            JSON.stringify(entry.admittedBy) === JSON.stringify(["lexical"]),
        ),
        "the receipt must name the lexical head as the admitting head",
      );
      return safeJson({
        activated: literal.activatedIds,
        mode: literal.receipt.mode,
        heads: literal.receipt.readHeads?.counts,
      });
    });

    await check(
      "A2 measured premise: the paraphrase shares no activation token, so the lexical head activates nothing",
      () => {
        const paraphraseTokens = new Set(tokenize(PARAPHRASE));
        assert.ok(paraphraseTokens.size > 0, "the paraphrase must tokenise to something");
        const stored = [THERMAL_ID, ANTI_ID, STORAGE_ID].map((id) => storeA.get(id) as Capsule);
        for (const capsule of stored) {
          // Only ACTIVATING clauses must be disjoint: a declared exclusion is
          // SUPPOSED to fire on this task (D3 measures that it does).
          const activating = declaredActivationContract(capsule)
            .filter((clause) => clause.origin !== "exclusion")
            .map((clause) => clause.text);
          for (const clause of activating) {
            const shared = tokenize(clause).filter((token) => paraphraseTokens.has(token));
            assert.deepStrictEqual(
              shared,
              [],
              `the paraphrase shares ${safeJson(shared)} with the activating cue ${safeJson(clause)}, so this fixture is not a paraphrase`,
            );
          }
        }
        // The anti-trigger is a real firing, not a coincidence: it must share a
        // token with the paraphrase, otherwise D3 below would measure nothing.
        const antiCapsule = storeA.get(ANTI_ID) as Capsule;
        const exclusions = declaredActivationContract(antiCapsule)
          .filter((clause) => clause.origin === "exclusion")
          .map((clause) => clause.text);
        assert.ok(exclusions.length > 0, "the anti fixture must declare an exclusion clause");
        assert.ok(
          exclusions.some((text) =>
            tokenize(text).some((token) => paraphraseTokens.has(token)),
          ),
          `the declared anti-trigger ${safeJson(exclusions)} must match the paraphrase for D3 to be meaningful`,
        );

        const bare = routeCapsules(storeA, PARAPHRASE);
        assert.strictEqual(bare.receipt.mode, "sparse");
        assert.deepStrictEqual(bare.activatedIds, []);
        assert.strictEqual(bare.receipt.readHeads?.counts.lexical ?? -1, 0);
        assert.strictEqual(bare.receipt.readHeads?.counts.semantic ?? -1, 0);
        assert.strictEqual(bare.receipt.considered, 3);
        return safeJson({
          activated: bare.activatedIds,
          mode: bare.receipt.mode,
          heads: bare.receipt.readHeads?.counts,
          considered: bare.receipt.considered,
        });
      },
    );

    const semanticAdmission = { id: THERMAL_ID, score: 0.87, source: "routed-fusion:semantic" };

    await check(
      "A3 semantic-admission head: caller-ranked ids admit the paraphrase and the serve actually carries it",
      () => {
        const routed = routeCapsules(storeA, PARAPHRASE, {
          semanticAdmissions: [semanticAdmission],
        });
        assert.deepStrictEqual(routed.activatedIds, [THERMAL_ID]);
        const entry = routed.receipt.activated.find((candidate) => candidate.id === THERMAL_ID);
        assert.ok(entry, "the admitted capsule must appear in the activation receipt");
        assert.deepStrictEqual(entry.admittedBy, ["semantic"]);
        assert.strictEqual(entry.headEvidence?.semanticScore, 0.87);
        assert.strictEqual(entry.headEvidence?.semanticSource, "routed-fusion:semantic");
        assert.strictEqual(routed.receipt.readHeads?.counts.semantic, 1);

        const served = serveField(storeA, PARAPHRASE, {
          tokenBudget: 2_000,
          serveIntent: "perform",
          activation: { task: PARAPHRASE, semanticAdmissions: [semanticAdmission] },
        });
        assert.deepStrictEqual(
          served.served.map((node) => node.id),
          [THERMAL_ID],
          "admitting a capsule the lexical path would drop must still SERVE it, not just report it",
        );
        assert.ok(served.text.includes(CREEP_MARKER), "the served text must carry the capsule's body");

        // And the same store without the caller's ids serves nothing: the head is
        // what made the difference, not a coincidental lexical hit.
        const withoutHead = serveField(storeA, PARAPHRASE, {
          tokenBudget: 2_000,
          serveIntent: "perform",
          activation: { task: PARAPHRASE },
        });
        const servedIds = served.served.map((node) => node.id);
        const servedWithoutHeadIds = withoutHead.served.map((node) => node.id);
        assert.deepStrictEqual(servedWithoutHeadIds, []);
        return safeJson({
          activated: routed.activatedIds,
          admittedBy: entry.admittedBy,
          score: entry.headEvidence?.semanticScore,
          served: servedIds,
          servedWithoutHead: servedWithoutHeadIds,
        });
      },
    );

    await check(
      "A4 the semantic head is a head, not a bypass: unindexed ids admit nothing and restrictTo still bounds",
      () => {
        const unknown = routeCapsules(storeA, PARAPHRASE, {
          semanticAdmissions: [{ id: "cap_capability_does_not_exist", score: 0.9, source: "caller" }],
        });
        assert.deepStrictEqual(unknown.activatedIds, []);
        assert.strictEqual(unknown.receipt.readHeads?.counts.semantic ?? -1, 0);
        const restricted = routeCapsules(storeA, PARAPHRASE, {
          semanticAdmissions: [semanticAdmission],
          restrictTo: [STORAGE_ID],
        });
        assert.deepStrictEqual(restricted.activatedIds, []);
        assert.strictEqual(restricted.receipt.readHeads?.counts.semantic ?? -1, 0);
        return safeJson({
          unknownAdmitted: unknown.activatedIds,
          restrictedAdmitted: restricted.activatedIds,
        });
      },
    );

    await check(
      "A5 without an embedding provider the retrieval lane is honestly degraded and hands over no semantic ids",
      async () => {
        // No `embedding` is passed on purpose: this is the no-provider state, and
        // the receipt must SAY so instead of claiming semantic coverage.
        const retrievalService = new MemoryRetrievalService();
        const retrieval = await retrievalService.retrieve({
          store: storeA,
          projectRoot: rootA,
          query: PARAPHRASE,
        });
        assert.strictEqual(retrieval.receipt.semanticCoverage, "reduced");
        assert.ok(
          /no healthy embedding provider/.test(String(retrieval.receipt.fallbackReason || "")),
          `the fallback reason must name the missing provider: ${safeJson(retrieval.receipt.fallbackReason)}`,
        );
        assert.strictEqual(retrieval.receipt.semantic?.indexedVectors, 0);
        assert.strictEqual(retrieval.receipt.semantic?.semanticCandidates, 0);
        assert.deepStrictEqual(semanticAdmissionsFrom(retrieval), []);
        const coverageLine = describeSemanticCoverage(retrieval.receipt);
        assert.ok(coverageLine.startsWith("reduced"), coverageLine);
        assert.ok(!coverageLine.startsWith("active"), "a provider-less lane must never print active");
        return coverageLine;
      },
    );

    skip(
      "A6 provider-backed embedding similarity of the paraphrase",
      "no embedding provider is configured or permitted in this offline fixture (no live model/server), so real embedding recall is NOT claimed; A3 proves the caller-fed semantic-admission path that actually exists, and A5 proves the provider-less lane is reported as reduced",
    );

    // ───────────────────────────────────────────────────────────────────────
    // B. One-to-many and many-to-one coalitions
    // ───────────────────────────────────────────────────────────────────────
    section("B. One-to-many and many-to-one coalitions — declared graph vs discovered serve");

    const spine = fixture({
      id: "cap_capability_spine",
      kind: "concept",
      role: "spine",
      title: "Bicycle braking systems",
      trigger: "Working on a bicycle braking system",
      essence: "core brake family knowledge",
      coversFamilies: ["brake bleeding"],
    });
    const childA = fixture({
      id: "cap_capability_child_a",
      kind: "skill",
      role: "depth",
      title: "Hydraulic brake bleed procedure",
      trigger: "Performing a hydraulic brake bleed",
      essence: "bleed procedure",
      coversFamilies: ["Brake Bleeding!"],
    });
    const childB = fixture({
      id: "cap_capability_child_b",
      kind: "skill",
      role: "depth",
      title: "Brake bleed pitfalls",
      trigger: "Common brake bleed mistakes",
      essence: "bleed pitfalls",
      coversFamilies: ["BRAKE  bleeding"],
    });

    const coalesced = coalesceCapabilities([childA, childB], [spine, childA, childB], {
      link: true,
    });

    await check(
      "B1 declared capability identity materialises one spine → many children and many children → one parent",
      () => {
        assert.strictEqual(coalesced.reports.length, 2);
        for (const entry of coalesced.reports) {
          assert.strictEqual(entry.report.action, "family");
          assert.ok(entry.report.linksAdded > 0, "family linking must add reversible edges");
        }
        // one-to-many: the spine lists both children.
        assert.deepStrictEqual(
          [...(spine.graph?.microChildren || [])].sort(),
          [childA.id, childB.id],
          "one-to-many: the spine must own both children",
        );
        // many-to-one: both children point at the SAME parent.
        assert.strictEqual(childA.graph?.macroParent, spine.id);
        assert.strictEqual(childB.graph?.macroParent, spine.id);
        assert.deepStrictEqual(
          coalesced.changed.map((capsule) => capsule.id).sort(),
          [childA.id, childB.id, spine.id].sort(),
          "the two children and their spine are the cards that changed",
        );
        return safeJson({
          linksAdded: coalesced.reports.map((entry) => entry.report.linksAdded),
          spineChildren: spine.graph?.microChildren,
          parents: [childA.graph?.macroParent, childB.graph?.macroParent],
        });
      },
    );

    await check(
      "B2 the coalition graph API represents both directions, and legacy links still resolve",
      () => {
        const spineEdges = edgesFromCapsule(spine);
        const micro = spineEdges.filter((edge) => edge.kind === "micro_children");
        assert.deepStrictEqual(
          micro.map((edge) => edge.to).sort(),
          [childA.id, childB.id],
          "one-to-many must be readable as two micro_children edges from one capsule",
        );
        for (const child of [childA, childB]) {
          const parentEdges = edgesFromCapsule(child).filter((edge) => edge.kind === "macro_parent");
          assert.strictEqual(parentEdges.length, 1, `${child.id} must declare exactly one parent edge`);
          assert.strictEqual(parentEdges[0]?.to, spine.id, "many-to-one: every parent edge lands on the spine");
        }
        const legacy = fixture({
          id: "cap_capability_legacy",
          kind: "memory",
          title: "Legacy relation container",
          trigger: "LEGACY_CUE",
          essence: "legacy",
          baseDependencies: ["cap_capability_legacy_dep"],
          relatedIds: ["cap_capability_legacy_rel"],
        });
        const resolved = resolveGraph(legacy);
        assert.deepStrictEqual(resolved.prereq, ["cap_capability_legacy_dep"]);
        assert.deepStrictEqual(resolved.related, ["cap_capability_legacy_rel"]);
        return safeJson({
          spineMicroChildren: micro.map((edge) => edge.to),
          spineRelated: spineEdges.filter((edge) => edge.kind === "related").map((edge) => edge.to),
        });
      },
    );

    await check(
      "B3 the breadth planner picks D1×many for a spine and deep-one for a skill",
      () => {
        const spinePlan = planBreadth(spine, 1, "D2");
        const skillPlan = planBreadth(childA, 1, "D2");
        assert.strictEqual(spinePlan.mode, "broad_many");
        assert.strictEqual(spinePlan.neighborBudget, 6);
        assert.strictEqual(spinePlan.neighborDepth, "D1");
        assert.strictEqual(skillPlan.mode, "deep_one");
        assert.ok(skillPlan.neighborBudget <= 2, "a skill must not fan out like a spine");
        return safeJson({ spine: spinePlan, skill: skillPlan });
      },
    );

    const rootB = makeTempRoot(`${TEMP_PREFIX}b-`, roots);

    // Discovery, one-to-many: a strong spine primary pulls its declared children.
    const storeOtm = new CapsuleStore(rootB, { file: path.join(rootB, "otm.json") });
    const otmSpineId = "cap_capability_otm_spine";
    const otmChildIds = ["cap_capability_otm_c1", "cap_capability_otm_c2", "cap_capability_otm_c3"];
    const otmQuery = "OTMQUERY overhauling the hydraulic service on the bench";
    storeOtm.putById(
      fixture({
        id: otmSpineId,
        kind: "concept",
        role: "spine",
        title: "Hydraulic service family",
        trigger: otmQuery,
        essence: "OTM_ROOT hydraulic service root",
        graph: { microChildren: otmChildIds },
      }),
    );
    otmChildIds.forEach((id, index) => {
      storeOtm.putById(
        fixture({
          id,
          kind: "skill",
          role: "micro",
          title: `Depth card ${index + 1}`,
          // No token here may prefix-match the query, or the child becomes a
          // lexical primary instead of a discovered neighbor (the fixture's job is
          // to measure the coalition pull, not the lexical floor).
          trigger: `unrelated wqzx token ${index}`,
          essence: `OTM_CHILD_${index + 1} depth detail`,
        }),
      );
    });

    await check(
      "B4 serve discovers one-to-many: a strong spine pulls every declared child as a D1 neighbor",
      () => {
        const served = serveField(storeOtm, otmQuery, { tokenBudget: 4_000, serveIntent: "perform" });
        const byId = new Map(served.served.map((node) => [node.id, node]));
        const primary = byId.get(otmSpineId);
        assert.ok(primary, "the spine must be served");
        assert.strictEqual(primary.pulled, false);
        assert.strictEqual(primary.breadthMode, "broad_many");
        for (const id of otmChildIds) {
          const child = byId.get(id);
          assert.ok(child, `declared child ${id} must be discovered by the serve`);
          assert.strictEqual(child.pulled, true, "children ride as pulled neighbors");
          assert.deepStrictEqual(child.renderedBands, ["B0", "B1"]);
        }
        assert.strictEqual(served.served.length, 1 + otmChildIds.length);
        assert.ok(served.text.includes("OTM_CHILD_1"), "the pulled child's body must actually render");
        return safeJson(
          served.served.map((node) => ({
            id: node.id,
            pulled: node.pulled,
            bands: node.renderedBands,
            mode: node.breadthMode,
          })),
        );
      },
    );

    // Discovery, many-to-one: two strong children share one declared parent, and
    // the parent rides ONCE even though two edges point at it.
    const storeMto = new CapsuleStore(rootB, { file: path.join(rootB, "mto.json") });
    const mtoParentId = "cap_capability_mto_parent";
    const mtoAId = "cap_capability_mto_a";
    const mtoBId = "cap_capability_mto_b";
    storeMto.putById(
      fixture({
        id: mtoParentId,
        kind: "concept",
        role: "spine",
        title: "Shared manifold family",
        trigger: "unrelated shared parent cue",
        essence: "MTO_PARENT_MARKER shared family root",
      }),
    );
    storeMto.putById(
      fixture({
        id: mtoAId,
        kind: "skill",
        role: "depth",
        title: "Manifold torque",
        trigger: "TORQUECUE tightening the manifold bolts",
        essence: "torque depth",
        graph: { macroParent: mtoParentId },
      }),
    );
    storeMto.putById(
      fixture({
        id: mtoBId,
        kind: "skill",
        role: "depth",
        title: "Manifold cleaning",
        trigger: "CLEANCUE cleaning the manifold surface",
        essence: "cleaning depth",
        graph: { macroParent: mtoParentId },
      }),
    );
    const mtoQuery = "TORQUECUE tightening the manifold bolts CLEANCUE cleaning the manifold surface";

    await check(
      "B5 serve discovers many-to-one: two strong children pull one declared parent exactly once",
      () => {
        const served = serveField(storeMto, mtoQuery, { tokenBudget: 6_000, serveIntent: "perform" });
        const ids = served.served.map((node) => node.id);
        assert.ok(ids.includes(mtoAId) && ids.includes(mtoBId), "both strong children must be served");
        const parentNodes = served.served.filter((node) => node.id === mtoParentId);
        assert.strictEqual(parentNodes.length, 1, "one shared parent must be served once, not once per edge");
        assert.strictEqual(parentNodes[0]?.pulled, true);
        assert.ok(served.text.includes("MTO_PARENT_MARKER"), "the shared parent's body must render");
        assert.strictEqual(served.served.length, 3);
        return safeJson(
          served.served.map((node) => ({ id: node.id, pulled: node.pulled, salience: node.salience })),
        );
      },
    );

    // Boundary, declared-but-not-discovered #1: the neighbor budget bounds fan-out.
    const storeBudget = new CapsuleStore(rootB, { file: path.join(rootB, "budget.json") });
    const budgetSpineId = "cap_capability_budget_spine";
    const budgetChildIds = Array.from({ length: 8 }, (_unused, index) => `cap_capability_budget_c${index}`);
    const budgetQuery = "BUDGETCUE overhauling the hydraulic manifold";
    storeBudget.putById(
      fixture({
        id: budgetSpineId,
        kind: "concept",
        role: "spine",
        title: "Budget family",
        trigger: budgetQuery,
        essence: "BUDGET_ROOT",
        graph: { microChildren: budgetChildIds },
      }),
    );
    budgetChildIds.forEach((id, index) => {
      storeBudget.putById(
        fixture({
          id,
          kind: "skill",
          role: "micro",
          title: `Depth card ${index}`,
          trigger: `unrelated wqzx token ${index}`,
          essence: `BUDGET_CHILD_${index}`,
        }),
      );
    });

    await check(
      "B6 boundary: declared edges beyond the neighbor budget are represented but not discovered by serve",
      () => {
        const declared = edgesFromCapsule(storeBudget.get(budgetSpineId) as Capsule).filter(
          (edge) => edge.kind === "micro_children",
        );
        assert.strictEqual(declared.length, 8, "all eight edges are declared");
        const served = serveField(storeBudget, budgetQuery, { tokenBudget: 8_000, serveIntent: "perform" });
        const pulled = served.served.filter((node) => node.pulled).map((node) => node.id);
        assert.strictEqual(pulled.length, 6, "the planner's neighbor budget is six, not eight");
        assert.deepStrictEqual(pulled, budgetChildIds.slice(0, 6));
        assert.deepStrictEqual(
          budgetChildIds.slice(6).filter((id) => served.served.some((node) => node.id === id)),
          [],
          "the two beyond-budget children are declared but must NOT be served",
        );
        return safeJson({ declared: declared.length, pulled, notDiscovered: budgetChildIds.slice(6) });
      },
    );

    // Boundary, declared-but-not-discovered #2: microChildren only expand from a spine.
    const storeRole = new CapsuleStore(rootB, { file: path.join(rootB, "role.json") });
    const roleClaimId = "cap_capability_role_claim";
    const roleChildIds = ["cap_capability_role_m1", "cap_capability_role_m2"];
    const roleQuery = "ROLECUE checking the claim wording";
    storeRole.putById(
      fixture({
        id: roleClaimId,
        kind: "concept",
        role: "claim",
        title: "Claim card",
        trigger: roleQuery,
        essence: "ROLE_CLAIM",
        graph: { microChildren: roleChildIds },
      }),
    );
    roleChildIds.forEach((id, index) => {
      storeRole.putById(
        fixture({
          id,
          kind: "skill",
          role: "micro",
          title: `Depth card ${index}`,
          trigger: `unrelated wqzx token ${index}`,
          essence: `ROLE_CHILD_${index}`,
        }),
      );
    });

    await check(
      "B7 boundary: microChildren on a non-spine are declared in the graph but not discovered by serve",
      () => {
        const claim = storeRole.get(roleClaimId) as Capsule;
        const declared = edgesFromCapsule(claim).filter((edge) => edge.kind === "micro_children");
        assert.strictEqual(declared.length, 2, "the non-spine declares the edges");
        const served = serveField(storeRole, roleQuery, { tokenBudget: 4_000, serveIntent: "perform" });
        assert.deepStrictEqual(
          served.served.map((node) => node.id),
          [roleClaimId],
          "only a spine expands micro_children; a claim card's declared children stay undiscovered",
        );
        return safeJson({
          declared: declared.map((edge) => edge.to),
          served: served.served.map((node) => node.id),
        });
      },
    );

    // ───────────────────────────────────────────────────────────────────────
    // C. Partial coverage / residual gap
    // ───────────────────────────────────────────────────────────────────────
    section("C. Partial coverage and residual gaps — read from the APIs that report them");

    const partialCapsule = fixture({
      id: "cap_capability_partial",
      kind: "memory",
      title: "Partial capsule",
      trigger: "PARTIAL_CUE",
      essence: "PARTIAL_ESSENCE",
    });
    const fullCapsule = fixture({
      id: "cap_capability_full",
      kind: "memory",
      title: "Full capsule",
      trigger: "FULL_CUE",
      essence: "FULL_ESSENCE",
      procedure: "FULL_PROCEDURE",
      experience: "FULL_CALIBRATION",
      exactAtoms: [{ kind: "quote", value: "FULL_EXACT" }],
    });

    await check(
      "C1 partial capsule coverage is reported per band, including the bands it does NOT carry",
      () => {
        const partial = capsuleBandInfo(partialCapsule);
        assert.deepStrictEqual(
          partial.map((info) => info.band),
          ["B0", "B1", "B2", "B3", "E"],
        );
        assert.deepStrictEqual(
          partial.map((info) => info.populated),
          [true, true, false, false, false],
          "a B0+B1 capsule must not be reported as fully covered",
        );
        assert.strictEqual(bandToken(partialCapsule), "B0 B1");
        assert.strictEqual(bandToken(fullCapsule), "B0 B1 B2 B3 E");
        return safeJson({
          partial: bandToken(partialCapsule),
          populated: partial.map((info) => info.populated),
          full: bandToken(fullCapsule),
        });
      },
    );

    const domainCapsule = {
      id: "cap_capability_domain_book",
      sourceSchema: "book",
      relatedIds: ["cap_capability_domain_course"],
      graph: { microChildren: [] as string[] },
    };
    const domainLinks = crossDomainLinks(domainCapsule, (id) =>
      id === "cap_capability_domain_course" ? { id, sourceSchema: "course" } : undefined,
    );

    await check(
      "C2 a claimed cross-domain transfer with no probe is reported as TRANSFER UNVERIFIED, not approved",
      () => {
        assert.deepStrictEqual(domainLinks, ["cap_capability_domain_course"]);
        const coverage = transferCoverage({}, { claimed: domainLinks.length > 0 });
        assert.strictEqual(coverage.claimed, true);
        assert.strictEqual(coverage.probed, false);
        assert.strictEqual(coverage.demonstrated, false);
        assert.ok(
          /TRANSFER UNVERIFIED/.test(coverage.reason),
          `the residual gap must be named: ${safeJson(coverage.reason)}`,
        );
        assert.ok(/not evidence/.test(coverage.reason));
        return coverage.reason;
      },
    );

    await check(
      "C3 a simulated transfer is still unverified; only a supported, executed probe is demonstrated",
      () => {
        const simulated = transferCoverage(
          {
            demonstrations: [
              { probe: { kind: "transfer" }, status: "supported", execution: "simulated" },
            ],
          },
          { claimed: true },
        );
        assert.strictEqual(simulated.probed, true);
        assert.strictEqual(simulated.demonstrated, false);
        assert.ok(/not demonstrated/.test(simulated.reason), simulated.reason);
        const executed = transferCoverage(
          {
            demonstrations: [
              { probe: { kind: "transfer" }, status: "supported", execution: "executed" },
            ],
          },
          { claimed: true },
        );
        assert.strictEqual(executed.probed, true);
        assert.strictEqual(executed.demonstrated, true);
        assert.ok(/executed on a changed example/.test(executed.reason), executed.reason);
        return safeJson({ simulated: simulated.reason, executed: executed.reason });
      },
    );

    await check(
      "C4 a capsule with no cross-domain link reports that no transfer was claimed instead of inventing a gap",
      () => {
        const coverage = transferCoverage({}, { claimed: false });
        assert.strictEqual(coverage.claimed, false);
        assert.strictEqual(coverage.demonstrated, false);
        assert.ok(
          /no cross-domain link recorded/.test(coverage.reason),
          `the reason must say the claim was not made: ${safeJson(coverage.reason)}`,
        );
        return coverage.reason;
      },
    );

    skip(
      "C5 task-level coverage: how much of a task a served field covers, and the residual gap",
      "no API in the current memory core computes a served field's coverage against a task's required facets; the nearest reporters are capsule band availability (C1) and cross-domain transfer coverage (C2/C3), which are narrower. This check reports SKIP rather than fabricating a coverage number",
    );

    // ───────────────────────────────────────────────────────────────────────
    // D. False equivalence / negative transfer — similarity is not authority
    // ───────────────────────────────────────────────────────────────────────
    section("D. False equivalence and negative transfer — similarity is not authority");

    const rootD = makeTempRoot(`${TEMP_PREFIX}d-`, roots);
    const twinStore = new CapsuleStore(rootD, { file: path.join(rootD, "twins.json") });
    const twinTrigger = "TIGHTENCUE setting the spindle torque on the fixture";
    const TWIN_A_BODY = "TWIN_A_BODY set it to the specified torque";
    const TWIN_B_BODY = "TWIN_B_BODY never reuse a compressed washer";
    const twinA = fixture({
      id: "cap_capability_twin_a",
      kind: "memory",
      title: "Spindle torque",
      trigger: twinTrigger,
      essence: TWIN_A_BODY,
    });
    const twinB = fixture({
      id: "cap_capability_twin_b",
      kind: "memory",
      title: "Spindle torque",
      trigger: twinTrigger,
      essence: TWIN_B_BODY,
    });
    twinStore.putById(twinA);
    twinStore.putById(twinB);

    await check(
      "D1 identical wording gives twin similarity 1.0, yet both meanings are served and marked as competing",
      () => {
        const similarity = capsuleTwinSimilarity(twinA, twinB);
        assert.strictEqual(similarity, 1, "the fixture twins must be word-for-word identical");
        const served = serveField(twinStore, twinTrigger, {
          tokenBudget: 4_000,
          serveIntent: "perform",
        });
        assert.deepStrictEqual(served.served.map((node) => node.id).sort(), [twinA.id, twinB.id]);
        assert.deepStrictEqual(served.suppressed, [], "similarity must not suppress one of the meanings");
        assert.ok(
          served.competition?.pairs.some(
            (pair) =>
              pair.kind === "same-cue" &&
              [pair.a, pair.b].sort().join("|") === [twinA.id, twinB.id].sort().join("|"),
          ),
          "the declared competition pair must be reported",
        );
        assert.ok(served.text.includes(MEMORY_COMPETITION_MARKER), "the marker must be in the served text");
        assert.ok(
          served.text.includes("candidate meanings, not interchangeable ones"),
          "the marker must say the two are NOT interchangeable",
        );
        assert.ok(served.text.includes(TWIN_A_BODY) && served.text.includes(TWIN_B_BODY));
        return safeJson({
          similarity,
          served: served.served.map((node) => node.id),
          pairs: served.competition?.pairs,
        });
      },
    );

    await check(
      "D2 wording similarity creates no coalition edge; only declared capability identity does",
      () => {
        // Two cards that read the same but declare no capability identity: no
        // relation may be materialised from resemblance.
        const likeA = fixture({
          id: "cap_capability_like_a",
          kind: "skill",
          title: "Bleeding a brake line",
          trigger: "identical sounding cue for brake bleeding",
          essence: "same words",
        });
        const likeB = fixture({
          id: "cap_capability_like_b",
          kind: "skill",
          title: "Bleeding a brake line",
          trigger: "identical sounding cue for brake bleeding",
          essence: "same words",
        });
        const undeclared = coalesceCapabilities([likeA], [likeB, likeA], { link: true });
        assert.strictEqual(undeclared.reports[0]?.report.action, "undeclared");
        assert.strictEqual(undeclared.reports[0]?.report.linksAdded, 0);
        assert.strictEqual(undeclared.reports[0]?.report.matches.length, 0);
        assert.strictEqual(likeA.graph, undefined, "resemblance must not create a graph link");

        // Declared keys that share vocabulary but are not identical are NOT identity.
        const family = fixture({
          id: "cap_capability_key_family",
          kind: "concept",
          role: "spine",
          title: "Brake family",
          trigger: "BRAKE_FAMILY_CUE",
          essence: "family",
          coversFamilies: ["brake bleeding"],
        });
        const nearKey = fixture({
          id: "cap_capability_key_near",
          kind: "skill",
          role: "depth",
          title: "Brake bleed extended",
          trigger: "BRAKE_NEAR_CUE",
          essence: "near key",
          coversFamilies: ["brake bleeding procedure"],
        });
        const nearMiss = coalesceCapabilities([nearKey], [family, nearKey], { link: true });
        assert.deepStrictEqual(nearMiss.reports[0]?.report.keys, ["brake bleeding procedure"]);
        assert.strictEqual(nearMiss.reports[0]?.report.action, "new-capability");
        assert.strictEqual(nearMiss.reports[0]?.report.linksAdded, 0);
        assert.strictEqual(nearKey.graph, undefined);
        return safeJson({
          undeclared: undeclared.reports[0]?.report.action,
          nearMiss: nearMiss.reports[0]?.report.action,
        });
      },
    );

    const antiStore = new CapsuleStore(rootD, { file: path.join(rootD, "anti.json") });
    antiStore.putById(
      fixture({
        id: ANTI_ID,
        kind: "memory",
        title: "Plating showcase finishes",
        trigger:
          "Choosing a plating finish for a showcase board; not for measured drift or upward creep",
        essence: ANTI_MARKER,
      }),
    );

    await check(
      "D3 a similarity score of 1.0 cannot override a declared anti-trigger: excluded, and not served",
      () => {
        const similarityAdmission = { id: ANTI_ID, score: 1, source: "caller-similarity" };
        const routed = routeCapsules(antiStore, PARAPHRASE, {
          semanticAdmissions: [similarityAdmission],
        });
        assert.deepStrictEqual(routed.activatedIds, []);
        assert.ok(
          routed.receipt.excluded.some(
            (entry) => entry.id === ANTI_ID && entry.reason === "excluded by anti-trigger",
          ),
          `the declared anti-trigger must be reported as the exclusion reason: ${safeJson(routed.receipt.excluded)}`,
        );
        const served = serveField(antiStore, PARAPHRASE, {
          tokenBudget: 2_000,
          serveIntent: "perform",
          preferOrder: [ANTI_ID],
          activation: { task: PARAPHRASE, semanticAdmissions: [similarityAdmission] },
        });
        const servedIds = served.served.map((node) => node.id);
        assert.deepStrictEqual(servedIds, [], "the anti-triggered capsule must not be served");
        assert.ok(!served.text.includes(ANTI_MARKER), "and its body must not render");
        return safeJson({
          activated: routed.activatedIds,
          excluded: routed.receipt.excluded.map((entry) => ({
            id: entry.id,
            reason: entry.reason,
            matchedKeys: entry.matchedKeys,
          })),
          served: servedIds,
        });
      },
    );

    // ───────────────────────────────────────────────────────────────────────
    // E. Receiver depth / count / exemplars
    // ───────────────────────────────────────────────────────────────────────
    section("E. Receiver depth / count / exemplars — the opt-in serveField receiver plan");

    const rootE = makeTempRoot(`${TEMP_PREFIX}e-`, roots);
    const receiverStore = new CapsuleStore(rootE, { file: path.join(rootE, "receivers.json") });
    const receiverQuery = "RECPTRIG aligning spindle runout on the bench";
    const RECEIVER_EXEMPLAR = "EXAMPLE worked instance: align the fixture, then check runout";
    receiverStore.putById(
      fixture({
        id: "cap_capability_rec_primary",
        kind: "skill",
        title: "Aligning spindle runout procedure",
        trigger: receiverQuery,
        essence: "RECPTRIG aligning spindle runout",
        procedure: "primary procedure text",
        experience: "primary calibration text",
        exemplars: RECEIVER_EXEMPLAR,
        uses: 2,
      }),
    );
    receiverStore.putById(
      fixture({
        id: "cap_capability_rec_secondary",
        kind: "memory",
        title: "Checking runout limits",
        trigger: "SECPTRIG checking runout limits",
        essence: "SECPTRIG checking runout",
        procedure: "secondary procedure text",
        uses: 2,
      }),
    );

    const noReceiver = serveField(receiverStore, receiverQuery, {
      tokenBudget: 6_000,
      serveIntent: "perform",
    });
    const standardReceiver = serveField(receiverStore, receiverQuery, {
      tokenBudget: 6_000,
      serveIntent: "perform",
      receiver: { tier: "standard" },
    });
    const strongReceiver = serveField(receiverStore, receiverQuery, {
      tokenBudget: 6_000,
      serveIntent: "perform",
      receiver: { tier: "strong" },
    });
    const weakReceiver = serveField(receiverStore, receiverQuery, {
      tokenBudget: 6_000,
      serveIntent: "perform",
      receiver: { tier: "weak" },
    });
    const noviceReceiver = serveField(receiverStore, receiverQuery, {
      tokenBudget: 6_000,
      serveIntent: "perform",
      receiver: { novice: true },
    });
    const noviceStrongReceiver = serveField(receiverStore, receiverQuery, {
      tokenBudget: 6_000,
      serveIntent: "perform",
      receiver: { tier: "strong", novice: true },
    });
    const baselineIds = noReceiver.served.map((node) => node.id);
    const baselineDepths = noReceiver.served.map((node) => node.depth);

    await check(
      "E1 without a receiver the plan is absent and the automatic depth path decides (primary B2, secondary B1)",
      () => {
        assert.strictEqual(noReceiver.receiverPlan, undefined);
        assert.deepStrictEqual(noReceiver.served.map((node) => node.id), [
          "cap_capability_rec_primary",
          "cap_capability_rec_secondary",
        ]);
        assert.deepStrictEqual(noReceiver.served[0]?.renderedBands, ["B0", "B1", "B2"]);
        assert.deepStrictEqual(noReceiver.served[1]?.renderedBands, ["B0", "B1"]);
        assert.ok(!noReceiver.text.includes(RECEIVER_EXEMPLAR), "examples are off by default");
        return safeJson({ ids: baselineIds, depths: baselineDepths });
      },
    );

    await check(
      "E2 strong receiver: depth is capped at B0+B1 and examples are withheld, while the served count is unchanged",
      () => {
        assert.deepStrictEqual(strongReceiver.receiverPlan?.bands, ["B0", "B1"]);
        assert.strictEqual(strongReceiver.receiverPlan?.exemplars, false);
        assert.strictEqual(strongReceiver.receiverPlan?.bands.length, 2);
        assert.deepStrictEqual(strongReceiver.served.map((node) => node.id), baselineIds);
        assert.deepStrictEqual(strongReceiver.served.map((node) => node.depth), [1, 1]);
        assert.deepStrictEqual(strongReceiver.served[0]?.renderedBands, ["B0", "B1"]);
        assert.ok(!strongReceiver.text.includes(RECEIVER_EXEMPLAR));
        return safeJson({
          plan: strongReceiver.receiverPlan,
          ids: strongReceiver.served.map((node) => node.id),
          depths: strongReceiver.served.map((node) => node.depth),
        });
      },
    );

    await check(
      "E3 weak receiver: full band plan plus worked exemplars, but no deepening past the serve intent",
      () => {
        assert.deepStrictEqual(weakReceiver.receiverPlan?.bands, ["B0", "B1", "B2", "B3", "E"]);
        assert.strictEqual(weakReceiver.receiverPlan?.exemplars, true);
        assert.strictEqual(weakReceiver.receiverPlan?.bands.length, 5);
        assert.deepStrictEqual(weakReceiver.served.map((node) => node.id), baselineIds);
        assert.deepStrictEqual(
          weakReceiver.served.map((node) => node.depth),
          baselineDepths,
          "the receiver plan is an upper bound, never a reason to deepen past the intent",
        );
        assert.ok((weakReceiver.served[0]?.facets || []).includes("exemplars"));
        assert.ok(weakReceiver.text.includes(RECEIVER_EXEMPLAR), "the worked example must be served");
        return safeJson({
          plan: weakReceiver.receiverPlan,
          facets: weakReceiver.served[0]?.facets,
        });
      },
    );

    await check(
      "E4 novice flag forces the weak plan even when the tier says strong",
      () => {
        assert.deepStrictEqual(noviceReceiver.receiverPlan?.bands, ["B0", "B1", "B2", "B3", "E"]);
        assert.strictEqual(noviceReceiver.receiverPlan?.exemplars, true);
        assert.ok(/novice/i.test(String(noviceReceiver.receiverPlan?.reason)));
        assert.ok(noviceReceiver.text.includes(RECEIVER_EXEMPLAR));
        assert.deepStrictEqual(
          noviceStrongReceiver.receiverPlan?.bands,
          ["B0", "B1", "B2", "B3", "E"],
          "novice must override an explicit strong tier",
        );
        assert.strictEqual(noviceStrongReceiver.receiverPlan?.exemplars, true);
        assert.deepStrictEqual(noviceStrongReceiver.served.map((node) => node.id), baselineIds);
        return safeJson({
          novice: noviceReceiver.receiverPlan,
          noviceStrong: noviceStrongReceiver.receiverPlan,
        });
      },
    );

    await check(
      "E5 standard receiver declares the full plan yet serves byte-for-byte what no receiver serves",
      () => {
        assert.deepStrictEqual(standardReceiver.receiverPlan?.bands, ["B0", "B1", "B2", "B3", "E"]);
        assert.strictEqual(standardReceiver.receiverPlan?.exemplars, false);
        assert.strictEqual(
          standardReceiver.text,
          noReceiver.text,
          "the standard plan must be additive: identical text, no hidden depth change",
        );
        assert.deepStrictEqual(standardReceiver.served.map((node) => node.id), baselineIds);
        assert.deepStrictEqual(standardReceiver.served.map((node) => node.depth), baselineDepths);
        return safeJson({ plan: standardReceiver.receiverPlan, ids: standardReceiver.served.map((node) => node.id) });
      },
    );

    // ───────────────────────────────────────────────────────────────────────
    // F. Portable capsule bundle — portability and rejection of bad archives
    // ───────────────────────────────────────────────────────────────────────
    section("F. Portable capsule bundle — canonical round-trip and rejection paths");

    const rootF = makeTempRoot(`${TEMP_PREFIX}f-`, roots);
    const bundleDest = path.join(rootF, "nested", `capsules${".clasp-capsules.json"}`);
    const portableCapsule = fixture({
      id: "cap_capability_portable",
      kind: "skill",
      title: "Portable capsule",
      trigger: "PORTABLE_TRIGGER",
      essence: "PORTABLE_ESSENCE",
      procedure: "PORTABLE_PROCEDURE",
      experience: "PORTABLE_EXPERIENCE",
      evidence: "PORTABLE_ANCHOR",
      exactAtoms: [{ kind: "quote", value: "PORTABLE_EXACT" }],
      relatedIds: ["cap_capability_portable_other"],
      graph: {
        prereq: ["cap_capability_portable_prereq"],
        related: ["cap_capability_portable_other"],
        microChildren: [],
      },
      exemplars: "PORTABLE_EXAMPLE",
      sourceSchema: "formal",
      role: "depth",
      uses: 3,
      wins: 1,
      confidence: 0.7,
    });
    const portableArchive = {
      capsuleId: portableCapsule.id,
      sourceRefs: ["source.md", "https://example.invalid/source"],
      discarded: [{ summary: "discarded span", reason: "off-scope" }],
      compileTrace: ["pass-1"],
      approvals: [{ at: 1, status: "approved" as const }],
      priorVersions: [],
      updatedAt: 1_234,
    };
    saveArchive(rootF, portableArchive);
    const bundle = buildPortableCapsuleBundle({
      scope: "project",
      capsules: [portableCapsule],
      archiveRoot: rootF,
    });

    await check(
      "F1 round-trip: canonical capsules and A-plane archive pointers survive write → read byte-for-byte",
      () => {
        assert.strictEqual(bundle.schema, PORTABLE_CAPSULE_SCHEMA);
        assert.strictEqual(bundle.manifest.capsuleCount, 1);
        assert.strictEqual(bundle.manifest.archiveCount, 1);
        assert.deepStrictEqual(bundle.manifest.capsuleIds, [portableCapsule.id]);
        assert.deepStrictEqual(bundle.manifest.archiveIds, [portableCapsule.id]);
        const written = writePortableCapsuleBundle(bundleDest, bundle);
        assert.strictEqual(written.ok, true);
        assert.ok(fs.existsSync(bundleDest), "the bundle file must exist");
        assert.strictEqual(written.digest, bundle.manifest.digest);
        const loaded = readPortableCapsuleBundle(bundleDest);
        assert.strictEqual(loaded.legacy, false);
        assert.strictEqual(loaded.bundle.scope, "project");
        assert.deepStrictEqual(loaded.bundle.capsules[0], portableCapsule);
        assert.deepStrictEqual(loaded.bundle.archives[0], portableArchive);
        return safeJson({
          manifest: loaded.bundle.manifest,
          capsule: loaded.bundle.capsules[0]?.id,
        });
      },
    );

    await check(
      "F2 the digest is payload identity: stable across rebuilds, scope-sensitive, and key-order tolerant",
      () => {
        const rebuilt = buildPortableCapsuleBundle({
          scope: "project",
          capsules: [portableCapsule],
          archiveRoot: rootF,
        });
        assert.strictEqual(
          rebuilt.manifest.digest,
          bundle.manifest.digest,
          "exportedAt must not change content identity",
        );
        const globalBundle = buildPortableCapsuleBundle({
          scope: "global",
          capsules: [portableCapsule],
          archiveRoot: rootF,
        });
        assert.notStrictEqual(globalBundle.manifest.digest, bundle.manifest.digest);
        // Harmless JSON key reordering must not break the digest or the read.
        const raw = JSON.parse(fs.readFileSync(bundleDest, "utf8")) as Record<string, any>;
        raw.capsules[0] = Object.fromEntries(Object.entries(raw.capsules[0]).reverse());
        fs.writeFileSync(bundleDest, JSON.stringify(raw, null, 2), "utf8");
        const reread = readPortableCapsuleBundle(bundleDest);
        assert.deepStrictEqual(reread.bundle.capsules[0], portableCapsule);
        assert.strictEqual(reread.bundle.manifest.digest, bundle.manifest.digest);
        return safeJson({ digest: bundle.manifest.digest, globalDigest: globalBundle.manifest.digest });
      },
    );

    await check(
      "F3 a tampered payload or manifest count is rejected before import",
      () => {
        // Restore the pristine bundle file first (F2 rewrote it in reordered form).
        writePortableCapsuleBundle(bundleDest, bundle);

        const tampered = JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
        tampered.capsules[0].title = "tampered title";
        fs.writeFileSync(bundleDest, JSON.stringify(tampered, null, 2), "utf8");
        assert.throws(
          () => readPortableCapsuleBundle(bundleDest),
          /digest does not match/,
          "a damaged payload must be rejected by the digest",
        );

        const countTampered = JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
        countTampered.manifest.capsuleCount = 2;
        fs.writeFileSync(bundleDest, JSON.stringify(countTampered, null, 2), "utf8");
        assert.throws(
          () => readPortableCapsuleBundle(bundleDest),
          /manifest count does not match/,
          "a manifest that disagrees with its payload must be rejected",
        );
        return "digest and manifest-count tampering both rejected";
      },
    );

    await check(
      "F4 an unsafe archive id is rejected by the bundle reader, the archive helper, and direct saves",
      () => {
        assert.strictEqual(isSafeArchiveId("../../evil"), false);
        assert.strictEqual(isSafeArchiveId("a/b"), false);
        assert.strictEqual(isSafeArchiveId("a..b"), false);
        assert.strictEqual(isSafeArchiveId(""), false);
        assert.strictEqual(isSafeArchiveId(`${portableCapsule.id}-v2`), true);

        const poisoned = JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
        poisoned.archives = [{ ...portableArchive, capsuleId: "../../evil" }];
        poisoned.manifest.archiveCount = 1;
        poisoned.manifest.archiveIds = ["../../evil"];
        fs.writeFileSync(bundleDest, JSON.stringify(poisoned, null, 2), "utf8");
        assert.throws(
          () => readPortableCapsuleBundle(bundleDest),
          /malformed or unsafe archive/,
          "an archive id that can traverse out of the archive directory must be rejected",
        );
        assert.throws(
          () => saveArchive(rootF, { ...portableArchive, capsuleId: "../escape" }),
          /refusing to save/,
          "saveArchive must refuse an unsafe id even away from the bundle reader",
        );
        return "unsafe archive ids rejected by reader and writer";
      },
    );

    await check(
      "F5 a legacy memory.json or a missing bundle is rejected with a clear message, never half-imported",
      () => {
        fs.writeFileSync(bundleDest, JSON.stringify({ version: 2, capsules: [] }), "utf8");
        assert.throws(
          () => readPortableCapsuleBundle(bundleDest),
          /not a portable capsule bundle/,
          "legacy memory.json is not the interchange format",
        );
        assert.throws(
          () => readPortableCapsuleBundle(path.join(rootF, "does-not-exist.json")),
          /not found/,
        );
        return "legacy and missing bundles rejected";
      },
    );
  } finally {
    cleanupTempRoots(roots);
  }

  return counts;
}

/** Print PASS/FAIL/SKIP, then exit nonzero on any failure. */
async function main(): Promise<void> {
  const printReport: CapabilityCheckReport = {
    section(title: string): void {
      console.log(`\n== ${title} ==`);
    },
    pass(name: string, detail?: string): void {
      console.log(`PASS  ${name}${detail ? ` :: ${detail}` : ""}`);
    },
    fail(name: string, detail: string): void {
      console.log(`FAIL  ${name} :: ${detail}`);
    },
    skip(name: string, reason: string): void {
      console.log(`SKIP  ${name} :: ${reason}`);
    },
  };
  const counts = await runCapsuleCapabilityCheck(printReport);
  const total = counts.passed + counts.failed;
  console.log(
    `\nSUMMARY: ${counts.passed}/${total} passed, ${counts.failed} failed, ${counts.skipped} skipped`,
  );
  if (counts.failed > 0) {
    console.log("CAPSULE CAPABILITY CHECKS FAILED");
    process.exitCode = 1;
    return;
  }
  console.log("CAPSULE CAPABILITY CHECKS PASSED");
  process.exitCode = 0;
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

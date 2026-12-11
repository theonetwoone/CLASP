/**
 * PROOF INTEGRITY — what a reconstruction receipt is allowed to buy (final-push §4b, B2/B3/B24–B27).
 *
 * WHY THIS EXISTS
 *
 * The quality gate softened every recoverability error when a capsule carried a receipt:
 * `assessCapsuleQuality(..., { reconstructionValidated: !!receipt })`. Three things made that
 * meaningless as proof:
 *
 *   · the self-improvement path hand-wrote `{schemaVersion: 1, assessedAt, rounds: 1, detail}`
 *     while `liveReconstructionProbe` was returning a factory-built receipt (`assessmentVersion:
 *     2`, the `sourceBasis` the probe actually used) that the code then DISCARDED;
 *   · the approval gate passed the literal `true`, so the receipt was not read there at all;
 *   · `no_cue` and `no_grasp` were softenable, which is a category error: a capsule with no cue
 *     cannot be FOUND by any receiver, so "a fresh receiver rebuilt it" says nothing about it.
 *
 * WHAT IT ASSERTS
 *
 *   (a) the bypass is the receipt's decision: only `assessmentVersion: 2` + a stated
 *       `sourceBasis` softens anything, and the reason names what was missing otherwise;
 *   · a stub receipt refuses the same capsule a real one passes (both sides, or the passing
 *     side proves nothing);
 *   (b) `capsule-consistency-only` on an ingest-origin capsule is `ok: false` — the source was
 *     unavailable, so nothing was checked against the source the capsule claims;
 *   (c) `no_cue`/`no_grasp` stay hard errors under a passing receipt;
 *   (d) the real promotion path refuses a proposal whose item carries a stub receipt and an
 *     empty trigger, and still promotes the repaired one;
 *   (e) the self-improvement path stores the probe's own receipt: the hand-built stub cannot
 *     come back (a source pin, because the defect was a literal, and a literal is what it
 *     takes to reintroduce).
 *
 * Revert proofs: restore `no_cue` to the softenable set → (c) and (d) go red; restore
 * `reconstructionValidated: !!receipt` → (a) and (d) go red; hand-write the stub again → (e).
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** A capsule with every band populated, so nothing else can be the reason a check moves. */
const SOUND_CAPSULE = {
  kind: "skill" as const,
  title: "Reconstructed skill",
  trigger: "When the reconstructed situation occurs",
  essence: "Apply the recovered governing distinction",
  procedure: "Apply the recovered move and check its terminal condition.",
  experience: "",
  evidence: "source title; sha256:fixture",
};

export async function runProofIntegrityCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok, detail) => {
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  const { assessCapsuleQuality, reconstructionBypass } = await import("../core/memory/quality");
  const { makeReconstructionReceipt } = await import("../core/memory/reconstruction-receipt");

  const real = (sourceBasis: "retained-source" | "capsule-consistency-only") =>
    makeReconstructionReceipt({
      rounds: 1,
      detail: "fresh receiver rebuilt the capsule",
      demonstrations: [],
      sourceBasis,
    });
  const stub = { schemaVersion: 1 as const, assessedAt: "2026-01-01T00:00:00.000Z", rounds: 1, detail: "stub" };

  // ── (a) the decision, and the reason it gives ───────────────────────────────
  const decisions = {
    none: reconstructionBypass(undefined, {}),
    stub: reconstructionBypass(stub, {}),
    noBasis: reconstructionBypass({ ...real("retained-source"), sourceBasis: undefined }, {}),
    retained: reconstructionBypass(real("retained-source"), {}),
    consistency: reconstructionBypass(real("capsule-consistency-only"), {}),
    consistencyIngest: reconstructionBypass(real("capsule-consistency-only"), { ingestOrigin: true }),
  };
  check(
    "(a) only a readable receipt with a stated sourceBasis may soften an error, and the reason names what was missing",
    decisions.none.softens === false &&
      /no reconstruction receipt/.test(decisions.none.reason) &&
      decisions.stub.softens === false &&
      /assessmentVersion/.test(decisions.stub.reason) &&
      decisions.noBasis.softens === false &&
      /sourceBasis/.test(decisions.noBasis.reason) &&
      decisions.retained.softens === true &&
      decisions.consistency.softens === true &&
      decisions.consistencyIngest.softens === false &&
      decisions.consistencyIngest.ingestOriginWithoutSource === true,
    JSON.stringify(decisions),
  );

  // ── (b)(c) the outcomes, both sides ────────────────────────────────────────
  const thinSkill = { ...SOUND_CAPSULE, procedure: "Do it." };
  const withReal = assessCapsuleQuality(thinSkill, { reconstructionReceipt: real("retained-source") });
  const withStub = assessCapsuleQuality(thinSkill, { reconstructionReceipt: stub });
  check(
    "(a) a stub receipt refuses the very capsule a real receipt passes",
    withReal.ok === true &&
      withReal.reconstruction?.softens === true &&
      withStub.ok === false &&
      withStub.reconstruction?.softens === false,
    JSON.stringify({
      real: { ok: withReal.ok, errors: withReal.issues.filter((i) => i.severity === "error").map((i) => i.code) },
      stub: { ok: withStub.ok, errors: withStub.issues.filter((i) => i.severity === "error").map((i) => i.code) },
    }),
  );
  const noCue = assessCapsuleQuality({ ...SOUND_CAPSULE, trigger: "" }, { reconstructionReceipt: real("retained-source") });
  const noGrasp = assessCapsuleQuality({ ...SOUND_CAPSULE, essence: "" }, { reconstructionReceipt: real("retained-source") });
  check(
    "(c) routability stays hard under a passing receipt: no cue and no grasp remain errors",
    noCue.ok === false &&
      noCue.issues.some((issue) => issue.code === "no_cue" && issue.severity === "error") &&
      noGrasp.ok === false &&
      noGrasp.issues.some((issue) => issue.code === "no_grasp" && issue.severity === "error"),
    JSON.stringify({ cue: noCue.issues.map((i) => `${i.code}:${i.severity}`), grasp: noGrasp.issues.map((i) => `${i.code}:${i.severity}`) }),
  );
  const ingestConsistency = assessCapsuleQuality(SOUND_CAPSULE, {
    reconstructionReceipt: real("capsule-consistency-only"),
    ingestOrigin: true,
  });
  const selfConsistency = assessCapsuleQuality(SOUND_CAPSULE, {
    reconstructionReceipt: real("capsule-consistency-only"),
    ingestOrigin: false,
  });
  check(
    "(b) a capsule built from a source cannot be cleared by a consistency-only receipt, and a self-check still can",
    ingestConsistency.ok === false &&
      ingestConsistency.issues.some((issue) => issue.code === "source_fidelity_unverified" && issue.severity === "error") &&
      selfConsistency.ok === true,
    JSON.stringify({
      ingestOrigin: ingestConsistency.issues.map((i) => `${i.code}:${i.severity}`),
      selfCheck: selfConsistency.ok,
    }),
  );

  // ── (d) the real promotion path ────────────────────────────────────────────
  const { promoteProposal, mergeKeptIntoOpenProposal, saveProposal, loadProposal } =
    await import("../core/memory/proposals");
  const { CapsuleStore } = await import("../core/memory/store");
  const { bootSqlJs } = await import("../core/sqljs");
  await bootSqlJs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-proof-integrity-"));
  /** A proposal is only promotable with a validated coalition receipt; that is not what is under test. */
  const withValidatedCoalition = (proposalId: string) => {
    const proposal = loadProposal(root, proposalId);
    if (!proposal) return;
    proposal.coalitionReceipt = {
      schemaVersion: 1,
      assessedAt: new Date(0).toISOString(),
      status: "validated",
      rationale: "fresh coalition receiver reconstructed the fixture source",
      missing: [],
      deficientCapsules: [],
    };
    saveProposal(root, proposal);
  };
  const propose = (kept: Record<string, unknown>) =>
    mergeKeptIntoOpenProposal(root, {
      sourceLabel: `fixture source ${String(kept.capsuleHint || "")}`,
      sourceHash: "a".repeat(64),
      kept: [{
        ...SOUND_CAPSULE,
        role: "spine",
        sliceIdentity: "fixture-source / governing slice",
        ...kept,
      }] as never,
    }).id;
  try {
    const store = new CapsuleStore(root, { file: path.join(root, "memory.json") });

    /**
     * The item's ONLY defect is one a receipt is allowed to soften (a thin enact). So this pair
     * isolates the receipt rule at the promotion level: stub → refused, readable → promoted.
     */
    const stubId = propose({ procedure: "Do it.", capsuleHint: "stub-receipt", reconstructionReceipt: stub });
    withValidatedCoalition(stubId);
    const stubRefusal = promoteProposal(root, store, stubId);
    const realId = propose({ procedure: "Do it.", capsuleHint: "real-receipt", reconstructionReceipt: real("retained-source") });
    withValidatedCoalition(realId);
    const realPromotion = promoteProposal(root, store, realId);
    check(
      "(d) promotion refuses the capsule a stub receipt cannot vouch for, and promotes the same item once the receipt is readable",
      stubRefusal.ok === false &&
        stubRefusal.errors.some((error) => /R3_teach_thin/.test(error)) &&
        realPromotion.ok === true &&
        realPromotion.ids.length === 1,
      JSON.stringify({ stub: { ok: stubRefusal.ok, errors: stubRefusal.errors }, real: { ok: realPromotion.ok, errors: realPromotion.errors } }),
    );

    /**
     * The acceptance's own fixture: an EMPTY CUE with a passing receipt. The receipt is real
     * here, so this is the routability rule at the promotion level rather than the receipt rule.
     */
    const noCueId = propose({ trigger: "", capsuleHint: "empty-cue", reconstructionReceipt: real("retained-source") });
    withValidatedCoalition(noCueId);
    const noCueRefusal = promoteProposal(root, store, noCueId);
    check(
      "(d) an empty cue is refused even with a passing receipt — promotion cannot buy routability",
      noCueRefusal.ok === false &&
        noCueRefusal.ids.length === 0 &&
        noCueRefusal.errors.some((error) => /no_cue/.test(error)) &&
        store.all().every((capsule) => String(capsule.trigger || "").trim() !== ""),
      JSON.stringify({ errors: noCueRefusal.errors, ids: noCueRefusal.ids }),
    );

    /** And a source capsule cannot be promoted on a consistency-only receipt (§4b). */
    const consistencyId = propose({
      capsuleHint: "consistency-only",
      reconstructionReceipt: real("capsule-consistency-only"),
    });
    withValidatedCoalition(consistencyId);
    const consistencyRefusal = promoteProposal(root, store, consistencyId);
    check(
      "(d) promotion refuses an ingest-origin capsule whose receipt admits the source was unavailable",
      consistencyRefusal.ok === false &&
        consistencyRefusal.errors.some((error) => /source_fidelity_unverified/.test(error)),
      JSON.stringify({ errors: consistencyRefusal.errors }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // ── (f) competition is stated, not hidden (4b(iv)) ─────────────────────────
  const { serveField, servedCompetitionPairs, MEMORY_COMPETITION_MARKER } = await import("../core/memory/field");
  const QUERY = "when the widget jig frobs";
  const cueCapsule = (id: string, cue: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind: "memory" as const,
    title: `Capsule ${id}`,
    trigger: cue,
    essence: `MEANING_${id} the jig is set from the reading`,
    procedure: "",
    context: "",
    experience: "",
    evidence: "",
    baseDependencies: [],
    relatedIds: [],
    confidence: 0.6,
    uses: 0,
    wins: 0,
    createdAt: 1,
    updatedAt: 1,
    status: "approved" as const,
    ...extra,
  });
  const serveFixture = async (capsules: Array<Record<string, unknown>>) => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-competition-"));
    try {
      const fixtureStore = new (await import("../core/memory/store")).CapsuleStore(
        fixtureRoot,
        { file: path.join(fixtureRoot, "memory.json") },
      );
      for (const capsule of capsules) fixtureStore.putById(capsule as never);
      return serveField(fixtureStore, QUERY, { tokenBudget: 4_000, serveIntent: "perform" });
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  };

  const pairCapsules = [
    cueCapsule("cap_comp_a", "When the widget jig frobs"),
    cueCapsule("cap_comp_b", "when the widget jig frobs."),
    cueCapsule("cap_comp_c", "When the jig holds a widget and frobbing begins", { graph: { contradict: ["cap_comp_d"] } }),
    cueCapsule("cap_comp_d", "While a widget sits in the jig and is frobbed"),
  ];
  const pairs = servedCompetitionPairs(pairCapsules as never);
  check(
    "(f) competition comes from the capsules' own declarations: one shared cue, one recorded contradiction, ordered and deduplicated",
    pairs.length === 2 &&
      pairs[0].a === "cap_comp_a" &&
      pairs[0].b === "cap_comp_b" &&
      pairs[0].kind === "same-cue" &&
      pairs[1].a === "cap_comp_c" &&
      pairs[1].b === "cap_comp_d" &&
      pairs[1].kind === "declared-contradiction" &&
      servedCompetitionPairs([cueCapsule("cap_comp_a", "When the widget jig frobs")] as never).length === 0,
    JSON.stringify(pairs),
  );

  const competing = await serveFixture(pairCapsules);
  check(
    "(f) the served field carries every competing capsule AND states the competition — nothing hidden, nothing silent",
    competing.served.length === 4 &&
      ["cap_comp_a", "cap_comp_b", "cap_comp_c", "cap_comp_d"].every((id) =>
        competing.served.some((node) => node.id === id)) &&
      competing.text.includes(MEMORY_COMPETITION_MARKER) &&
      /cap_comp_a and cap_comp_b share one activation cue/.test(competing.text) &&
      /cap_comp_c and cap_comp_d are recorded as contradictory/.test(competing.text) &&
      /both are served and neither overwrites the other/i.test(competing.text) &&
      JSON.stringify(competing.competition?.pairs || []) === JSON.stringify(pairs) &&
      competing.competition?.omitted === 0,
    JSON.stringify({
      served: competing.served.map((node) => node.id),
      competition: competing.competition,
      marker: competing.text.slice(competing.text.indexOf(MEMORY_COMPETITION_MARKER)).slice(0, 200),
    }),
  );

  const contradictory = await serveFixture([
    cueCapsule("cap_comp_c", "When the jig holds a widget and frobbing begins", { graph: { contradict: ["cap_comp_d"] } }),
    cueCapsule("cap_comp_d", "While a widget sits in the jig and is frobbed"),
  ]);
  check(
    "(f) a recorded contradiction is rendered as one too, naming both sides",
    contradictory.served.length === 2 &&
      contradictory.text.includes(MEMORY_COMPETITION_MARKER) &&
      /cap_comp_c and cap_comp_d are recorded as contradictory/.test(contradictory.text) &&
      contradictory.competition?.pairs[0]?.kind === "declared-contradiction",
    JSON.stringify({ served: contradictory.served.map((node) => node.id), pairs: contradictory.competition?.pairs }),
  );

  const solitary = await serveFixture([cueCapsule("cap_comp_solo", "When the widget jig frobs")]);
  check(
    "(f) a serve with nothing competing says nothing — the marker is a statement, not decoration",
    solitary.served.length === 1 &&
      !solitary.text.includes(MEMORY_COMPETITION_MARKER) &&
      solitary.competition === undefined,
    JSON.stringify({ served: solitary.served.map((node) => node.id), competition: solitary.competition }),
  );

  const manyIds = Array.from({ length: 8 }, (_unused, index) => `cap_comp_many_${index}`);
  const many = await serveFixture(manyIds.map((id) => cueCapsule(id, "When the widget jig frobs")));
  const manyPairs = many.competition?.pairs.length || 0;
  const manyOmitted = many.competition?.omitted || 0;
  check(
    "(f) a truncated pair list is counted, not silently cut: listed plus omitted equals the pairs among the served capsules",
    many.served.length === 8 &&
      manyPairs + manyOmitted === 28 &&
      manyPairs > 0 &&
      manyOmitted > 0 &&
      new RegExp(`${manyOmitted} further competing pair\\(s\\) were not listed`).test(many.text),
    JSON.stringify({ served: many.served.length, listed: manyPairs, omitted: manyOmitted }),
  );

  // ── (e) the stub cannot come back ──────────────────────────────────────────
  const compiledSelfImprovement = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, "..", "core", "agent", "self-improvement.js"), "utf8");
    } catch {
      return "";
    }
  })();
  const probeReceiptAssignments = (compiledSelfImprovement.match(/reconstructionReceipt = probe\.receipt/g) || []).length;
  check(
    "(e) the self-improvement path stores the probe's own receipt, so a hand-built stub cannot come back unread",
    compiledSelfImprovement.length > 0 &&
      probeReceiptAssignments === 2 &&
      !/reconstructionReceipt\s*=\s*\{\s*schemaVersion/.test(compiledSelfImprovement),
    JSON.stringify({ assignments: probeReceiptAssignments, bytes: compiledSelfImprovement.length }),
  );
}

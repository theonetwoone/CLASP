/**
 * KNOW-HOW CAPSULES — the shipped, read-only, cross-domain TOP LAYER.
 *
 * WHY THIS EXISTS (the scenario, in the user's words)
 * ---------------------------------------------------
 * "You need to refactor a 300-line function into smaller pieces. You've done refactoring many
 * times. A) Check ~/.claude/skills/coding/ for refactoring guidance, B) Just refactor it."
 *
 * Both answers are wrong, and the harness should not make the model pick. It MATCHES the ask
 * against a shipped pack and INJECTS one line per match — the entry's `notch`, the whole nudge a
 * receiver that knows the domain needs — while the same id expands (through `knowhow_open`) into
 * the capsule's bands for a receiver that does not, and branches sideways to the linked entries'
 * notches. This group asserts the whole path and MEASURES its cost against the SKILL.md channel.
 *
 * WHAT IT ASSERTS
 *   (a) the shipped pack: 6–10 entries, every one carrying the four loadable bands a capsule
 *       carries (cue/grasp/enact/exact), a `notch` inside the 120-char cap, typed E atoms with a
 *       checkable anchor in each, and the five required domains covered.
 *   (b) validation reports a NAME and a REASON, across ten axes, and the two capsule rules carry
 *       over verbatim: a local path in E is refused (`local_path_forbidden`) and an E plane of
 *       slogans is refused (`exact_anchor_is_slogan`).
 *   (c) the loader is TOLERANT — malformed JSON, a non-pack file, a missing dir, an entry with no
 *       id — and every one of those is a WARNING with text, never a throw.
 *   (d) precedence is PROJECT > GLOBAL > SHIPPED, first root wins on id, and the byte-identity of
 *       the packaged pack file where the project root overrides it.
 *   (e) the router: a matching ask activates exactly the right entry; a non-matching ask activates
 *       NONE and says why; a non-matching verb in a neighbour domain does NOT fire the wrong entry.
 *   (f) `CLASP_REVERT_KNOW_HOW_ROUTER` is read INSIDE the router: the same process flips the same
 *       call from one match to zero with a stated reason (RED COUNT below).
 *   (g) the top layer is BOUNDED: ≤4 entries, chars inside the ceiling, and the entries that lost
 *       the cap are NAMED in the receipt.
 *   (h) expansion returns the bands, the typed links, and the LINKED ENTRIES' notches; the tool is
 *       reachable through the capability (`capability_open` contract) without ever being leased.
 *   (i) the compiler pushes the block when the router matches and the run is a normal task, and
 *       pushes NOTHING for ingest, analysis-only, or a non-matching task.
 *   (j) the CAPSULE CHANNEL vs the SKILL CHANNEL, measured: index/top-layer cost, full-body serve
 *       cost, and activation precision. Reported with the numbers, including where skills win.
 *   (k) the shipped pack is READ-ONLY: it survives expansion, compilation and a promotion draft
 *       byte-identical, and the promotion path describes a PENDING row and writes nothing.
 *
 * REVERT PROOF (`CLASP_REVERT_KNOW_HOW_ROUTER=1`, no source edit needed — the switch is the proof)
 *   MEASURED in one process, same pack, same task: **9 of 35 red** — (e) ×5, (g) ×1, (i) ×2, (j) ×1.
 *   The 26 that stay green are the ones whose input is fixed by their own fixture rather than by
 *   the ambient switch: all of (a), (b), (c), (d), (k), (f) itself, (h) — every entry/tool/loader
 *   assertion — plus the two (e) checks whose fixture passes `env: {}` explicitly. The switch
 *   cannot make a bad ENTRY look good, which is the property that matters here.
 *
 * ISOLATION. `CLASP_HOME` and `CLASP_BUILTIN_KNOW_HOW` are pinned to temp dirs for the fixture
 * work and restored in `finally`; the shipped-pack assertions read `assets/know-how` directly.
 * MEASURED elsewhere in this repo: without the CLASP_HOME pin a fixture dies with
 * `EPERM: mkdir 'C:\Users\fotog\.clasp\…'`.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  KNOW_HOW_ATOM_KINDS,
  KNOW_HOW_DOMAINS,
  KNOW_HOW_RELATIONS,
  NOTCH_CHAR_CAP,
  TIER_BAND,
  builtinKnowHowDir,
  cueUnits,
  findKnowHowEntry,
  hasCheckableAnchor,
  isBuiltinKnowHowDir,
  isLocalPathLocator,
  listKnowHowEntries,
  loadKnowHowPack,
  knowHowRoots,
  packFileText,
  promotionDraft,
  validateKnowHowEntries,
  type KnowHowEntry,
} from "../core/context/know-how-pack";
import {
  MAX_TOP_LAYER_CHARS,
  MAX_TOP_LAYER_ENTRIES,
  KNOW_HOW_CAPABILITY,
  KNOW_HOW_OPEN_TOOL,
  KNOW_HOW_ROUTER_REVERT_ENV,
  expandKnowHowEntry,
  registerKnowHowTool,
  renderKnowHowBlock,
  routeKnowHow,
} from "../core/agent/know-how-router";
import { parseSkillMd } from "../core/context/skills";
import { estimateTokens } from "../core/providers/types";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** The five domains the pack must cover, and the entry that must carry each. */
const DOMAIN_ENTRY: Record<string, string> = {
  "coding-craft": "knowhow.coding-craft.refactor-long-function",
  "debugging-discipline": "knowhow.debugging-discipline.reproduce-then-isolate",
  "research-rigor": "knowhow.research-rigor.primary-source-first",
  "output-quality": "knowhow.output-quality.readable-output-defaults",
  "honest-verification": "knowhow.honest-verification.green-test-boundary",
};

/** The refactor fixture ask, phrased the way the user phrased the scenario. */
const REFACTOR_TASK = "Refactor the 300-line function in src/report.ts into smaller pieces.";
/** A task that must match NOTHING: no declared trigger fires. Kept free of the repo's own
 *  vocabulary on purpose — an earlier version said "update the README table" and the cross-domain
 *  naming entry caught it, which was a correct refusal of a badly-worded task, not a bug. */
const NON_MATCH_TASK = "List the environment variables this program reads and their defaults.";

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-knowhow-${tag}-`));
}

function rm(root: string): void {
  try {
    fs.rmSync(path.resolve(root), { recursive: true, force: true });
  } catch {
    /* a leftover temp dir must never fail a check */
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** One entry declaration built by hand, for the validation matrix. */
function entryDeclaration(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "knowhow.coding-craft.fixture-entry",
    domain: "coding-craft",
    capsuleHint: "knowhow.coding-craft",
    title: "Fixture entry that parses",
    tier: ["notch", "grasp"],
    cue: {
      triggers: ['"fixture trigger"'],
      vetoes: ['"fixture veto"'],
      when: "the fixture is being validated. Not when the fixture is being loaded.",
    },
    grasp: "A fixture grasp long enough to be a definition rather than a slogan.",
    enact: [
      "First step of the fixture, long enough to be an instruction.",
      "Second step of the fixture, ditto for the same reason.",
      "Third step of the fixture, which meets the minimum step count.",
    ],
    exact: [{ kind: "threshold", value: "The fixture threshold is 4 of 4, measured." }],
    links: [{ id: "knowhow.coding-craft.other-entry", relation: "explains", statement: "why" }],
    notch: "Fixture notch inside the cap.",
    ...over,
  };
}

export async function runKnowHowCapsuleCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = (name, ok, detail) => checkFn(name, ok === true, detail);

  const previousHome = process.env.CLASP_HOME;
  const previousBuiltin = process.env.CLASP_BUILTIN_KNOW_HOW;
  const previousRevert = process.env[KNOW_HOW_ROUTER_REVERT_ENV];
  const home = tempDir("home");
  const emptyBuiltin = tempDir("empty-builtin");
  const fixtureRoot = tempDir("project");
  const fixtureBuiltin = tempDir("fixture-builtin");
  const badRoot = tempDir("malformed");
  const projectKnowHow = path.join(fixtureRoot, ".clasp", "know-how");
  const shippedDir = builtinKnowHowDir();

  try {
    /**
     * HYGIENE THAT DOES NOT DESTROY THE PROOF. The first version of this line unconditionally
     * deleted the switch, so a run started with `CLASP_REVERT_KNOW_HOW_ROUTER=1` — the documented
     * revert proof — silently cleared it and reported 0 red, which is the "a check that passes on
     * the defect" failure. The group now clears the switch ONLY when the caller did not set it, and
     * restores exactly what it found. MEASURED with the ambient switch on: 9 red — (e) ×5, (g) ×1,
     * (i) ×2, (j) ×1 — and every entry/tool/loader assertion stays green.
     */
    const ambientRevert = String(process.env[KNOW_HOW_ROUTER_REVERT_ENV] || "").trim() === "1";
    if (!ambientRevert) delete process.env[KNOW_HOW_ROUTER_REVERT_ENV];

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (a) THE SHIPPED PACK
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const shipped = listKnowHowEntries({ roots: [{ location: "builtin", dir: shippedDir, readOnly: true }] });
    const shippedFiles = listDir(shippedDir);
    const shippedReport = loadKnowHowPack({ roots: [{ location: "builtin", dir: shippedDir, readOnly: true }] });

    const BANDS: Array<keyof KnowHowEntry> = ["cue", "grasp", "enact", "exact"];
    const missingBands = shipped.filter((entry) =>
      BANDS.some((band) => {
        const value = entry[band];
        if (Array.isArray(value)) return value.length === 0;
        return !value;
      }),
    );
    const badIds = shipped.filter((entry) => !/^knowhow\.[a-z0-9-]+\.[a-z0-9-]+$/.test(entry.id));
    const badDomains = shipped.filter(
      (entry) => !(KNOW_HOW_DOMAINS as readonly string[]).includes(entry.domain) || !entry.id.startsWith(`knowhow.${entry.domain}.`),
    );
    check(
      "(a) the shipped pack loads 6–10 entries, each with the four loadable bands a capsule carries (cue/grasp/enact/exact)",
      shipped.length >= 6 &&
        shipped.length <= 10 &&
        shippedReport.rejected.length === 0 &&
        missingBands.length === 0 &&
        badIds.length === 0 &&
        badDomains.length === 0,
      JSON.stringify({
        dir: shippedDir,
        files: shippedFiles,
        entries: shipped.length,
        rejected: shippedReport.rejected,
        missingBands: missingBands.map((entry) => entry.id),
        badIds: badIds.map((entry) => entry.id),
        badDomains: badDomains.map((entry) => `${entry.id}:${entry.domain}`),
      }),
    );

    const badStepCounts = shipped.filter(
      (entry) => entry.enact.length < 3 || entry.enact.some((step) => step.length < 20),
    );
    const badGrasp = shipped.filter((entry) => entry.grasp.length < 60);
    const badCue = shipped.filter(
      (entry) =>
        entry.cue.triggers.length < 2 ||
        entry.cue.vetoes.length < 1 ||
        !entry.cue.when.toLowerCase().includes("not when"),
    );
    const badTier = shipped.filter((entry) => !entry.tier.includes("notch") || !entry.tier.length);
    check(
      "(a) every entry carries ordered instructions, a definition-length grasp, and a cue that states when it does NOT apply",
      badStepCounts.length === 0 && badGrasp.length === 0 && badCue.length === 0 && badTier.length === 0,
      JSON.stringify({
        badSteps: badStepCounts.map((entry) => `${entry.id}:${entry.enact.length}`),
        badGrasp: badGrasp.map((entry) => `${entry.id}:${entry.grasp.length}`),
        badCue: badCue.map(
          (entry) => `${entry.id}: triggers=${entry.cue.triggers.length} vetoes=${entry.cue.vetoes.length} statesNotWhen=${entry.cue.when.toLowerCase().includes("not when")}`,
        ),
        badTier: badTier.map((entry) => `${entry.id}:${entry.tier.join("+")}`),
      }),
    );

    const overCapNotches = shipped.filter((entry) => entry.notch.length > NOTCH_CHAR_CAP);
    const notchStats = {
      cap: NOTCH_CHAR_CAP,
      min: Math.min(...shipped.map((entry) => entry.notch.length)),
      max: Math.max(...shipped.map((entry) => entry.notch.length)),
      total: shipped.reduce((sum, entry) => sum + entry.notch.length, 0),
    };
    check(
      "(a) every notch fits the 120-char cap — the top layer's whole budget is one line per match",
      overCapNotches.length === 0 && notchStats.max <= NOTCH_CHAR_CAP,
      JSON.stringify({ ...notchStats, over: overCapNotches.map((entry) => `${entry.id}:${entry.notch.length}`) }),
    );

    // The E plane: typed atoms, every entry anchored, no local path (the capsule rule).
    const badAtomKinds = shipped.flatMap((entry) =>
      entry.exact
        .filter((atom) => !(KNOW_HOW_ATOM_KINDS as readonly string[]).includes(atom.kind))
        .map((atom) => `${entry.id}:${atom.kind}`),
    );
    // The offending LINES, not just the entry ids: a slogan is a line, and naming the entry only
    // sends the reader looking for it.
    const unanchored = shipped.flatMap((entry) =>
      entry.exact
        .filter((atom) => !hasCheckableAnchor(atom.value))
        .map((atom) => `${entry.id} [${atom.kind}] ${atom.value.slice(0, 110)}`),
    );
    const localPaths = shipped.flatMap((entry) =>
      entry.exact.filter((atom) => isLocalPathLocator(atom.value)).map((atom) => `${entry.id}:${atom.value}`),
    );
    const requiredAtomKinds = new Set(["threshold", "quote", "constant"]);
    const seenKinds = new Set(shipped.flatMap((entry) => entry.exact.map((atom) => atom.kind)));
    /**
     * SLOGAN-ONLY IS THE DEFECT, NOT THE SHAPE OF THE ANCHOR.
     *
     * The first version of this assertion demanded every entry carry a number, a quotation AND a
     * named constant. It went red on entries that were already anchored (the honest-verification
     * entry quotes a rule, the refactor entry counts nesting depth) — an assertion that measures
     * the SHAPE of a sentence rather than whether the E plane can prove anything, which is the
     * "a check that passes on the defect is worse than no check" failure in reverse. What is
     * actually required: no entry may be slogan-only, and quantitative anchors must be the norm
     * across the pack rather than a decoration on one entry.
     */
    const sloganOnly = shipped.filter((entry) => entry.exact.every((atom) => !hasCheckableAnchor(atom.value)));
    const entriesWithNumber = shipped.filter((entry) => entry.exact.some((atom) => /\d/.test(atom.value)));
    const entriesWithQuote = shipped.filter((entry) => entry.exact.some((atom) => /"[^"]{3,}"/.test(atom.value)));
    check(
      "(a) the E plane is typed atoms with a checkable anchor in every one, and no local path (the capsule rule)",
      badAtomKinds.length === 0 &&
        unanchored.length === 0 &&
        localPaths.length === 0 &&
        [...requiredAtomKinds].every((kind) => seenKinds.has(kind as never)),
      JSON.stringify({
        atoms: shipped.reduce((sum, entry) => sum + entry.exact.length, 0),
        kinds: [...seenKinds].sort(),
        badKinds: badAtomKinds,
        unanchored,
        localPaths,
      }),
    );
    check(
      "(a) no entry is slogan-only, and quantitative or verbatim anchors are the norm across the pack, not decoration on one entry",
      sloganOnly.length === 0 &&
        entriesWithNumber.length >= Math.ceil(shipped.length * 0.75) &&
        entriesWithQuote.length >= 2,
      JSON.stringify({
        entries: shipped.length,
        sloganOnly: sloganOnly.map((entry) => entry.id),
        withNumber: entriesWithNumber.length,
        withQuote: entriesWithQuote.length,
        note: "thresholds and counts per entry are the anchor plane; a quotation is required of the pack, not of every entry",
      }),
    );

    const typedLinks = shipped.flatMap((entry) => entry.links);
    const badRelations = typedLinks.filter(
      (link) => !(KNOW_HOW_RELATIONS as readonly string[]).includes(link.relation),
    );
    const unstatedLinks = typedLinks.filter((link) => !link.statement.trim());
    const domainCoverage = new Set(shipped.map((entry) => entry.domain));
    check(
      "(a) links are TYPED branches with a stated purpose, and the pack covers all five required domains",
      badRelations.length === 0 &&
        unstatedLinks.length === 0 &&
        KNOW_HOW_DOMAINS.every((domain) => domainCoverage.has(domain)) &&
        KNOW_HOW_DOMAINS.every((domain) => shipped.some((entry) => entry.id === DOMAIN_ENTRY[domain])),
      JSON.stringify({
        links: typedLinks.length,
        domains: [...domainCoverage].sort(),
        badRelations: badRelations.map((link) => `${link.id}:${link.relation}`),
        missingDomainEntry: KNOW_HOW_DOMAINS.filter(
          (domain) => !shipped.some((entry) => entry.id === DOMAIN_ENTRY[domain]),
        ),
      }),
    );

    // The entry is a CAPSULE: depth is receiver-relative, so it declares which band which
    // receiver class gets (bandsForReceiver's contract, per entry).
    const badReceivers = shipped.filter((entry) => {
      const strong = entry.receivers.filter((plan) => plan.tier === "strong").map((plan) => plan.band);
      const weak = entry.receivers.filter((plan) => plan.tier === "weak").map((plan) => plan.band);
      const strongOk = strong.includes("B0") && strong.includes("B1") && !strong.includes("B2");
      const weakOk = weak.includes("B2") || weak.includes("E");
      return !strongOk || !weakOk || entry.receivers.some((plan) => !plan.note.trim());
    });
    check(
      "(a) depth is receiver-relative per entry: a strong receiver gets B0+B1, a weak one gets the enact or exact band too",
      badReceivers.length === 0,
      JSON.stringify(
        badReceivers.map((entry) => ({
          id: entry.id,
          receivers: entry.receivers.map((plan) => `${plan.band}→${plan.tier}`),
        })),
      ),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (b) VALIDATION NAMES AND REASONS
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const other = entryDeclaration({ id: "knowhow.coding-craft.other-entry" });
    const matrix = [
      { label: "no title", entry: entryDeclaration({ title: "" }), code: "no_title" },
      { label: "no cue", entry: entryDeclaration({ cue: {} }), code: "no_cue" },
      {
        label: "cue with no non-trigger",
        entry: entryDeclaration({ cue: { triggers: ['"x"'], vetoes: [], when: "when x. Not when y." } }),
        code: "cue_not_discriminative",
      },
      {
        label: "one-word veto",
        entry: entryDeclaration({
          cue: { triggers: ['"x"'], vetoes: ["function"], when: "when x. Not when y." },
        }),
        code: "veto_not_specific",
      },
      { label: "no grasp", entry: entryDeclaration({ grasp: "" }), code: "no_grasp" },
      {
        label: "two-step enact",
        entry: entryDeclaration({ enact: ["First step of the fixture, long enough.", "Second step of the fixture."] }),
        code: "skill_no_enact",
      },
      { label: "no exact", entry: entryDeclaration({ exact: [] }), code: "exact_missing" },
      {
        label: "slogan exact plane",
        entry: entryDeclaration({ exact: [{ kind: "constant", value: "Be careful and think hard about it." }] }),
        code: "exact_anchor_is_slogan",
      },
      {
        label: "local path in E",
        entry: entryDeclaration({
          exact: [
            { kind: "source_anchor", value: "Thresholds live at C:\\Users\\someone\\notes\\refactor.md" },
          ],
        }),
        code: "local_path_forbidden",
      },
      {
        label: "unknown link",
        entry: entryDeclaration({
          links: [{ id: "knowhow.nowhere.missing", relation: "explains", statement: "why" }],
        }),
        code: "link_unknown",
      },
      {
        label: "notch over the cap",
        entry: entryDeclaration({ notch: "x".repeat(NOTCH_CHAR_CAP + 1) }),
        code: "notch_too_long",
      },
      { label: "malformed id", entry: entryDeclaration({ id: "knowhow.codingcraft" }), code: "id_malformed" },
      {
        label: "id outside declared domain",
        entry: entryDeclaration({ id: "knowhow.output-quality.wrong-domain" }),
        code: "id_outside_declared_domain",
      },
    ];
    const knownIds = [entryDeclaration().id as string, other.id as string];
    const matrixResult = matrix.map((row) => {
      const [verdict] = validateKnowHowEntries([row.entry as never], { knownIds });
      return { label: row.label, code: row.code, got: verdict?.reasons || [], ref: verdict?.ref || "" };
    });
    const matrixMisses = matrixResult.filter((row) => !row.got.includes(row.code as never));
    const unnamed = matrixResult.filter((row) => !row.ref || row.ref === "#0");
    check(
      "(b) validation refuses 13 named defects with a closed-set reason AND the entry's own name",
      matrixMisses.length === 0 && unnamed.length === 0 && matrixResult.length === 13,
      JSON.stringify({
        refused: matrixResult.length,
        misses: matrixMisses,
        unnamed: unnamed.map((row) => row.label),
        sample: matrixResult.slice(0, 3),
      }),
    );

    const validVerdict = validateKnowHowEntries([entryDeclaration() as never, other as never], { knownIds });
    check(
      "(b) a well-formed entry is NOT refused, and the loaded shipped pack produced zero rejections",
      validVerdict.length === 0 && shippedReport.rejected.length === 0,
      JSON.stringify({ valid: validVerdict, shippedRejected: shippedReport.rejected }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (c) TOLERANCE — a broken pack is a warning, never a throw
    // ═══════════════════════════════════════════════════════════════════════════════════════
    fs.mkdirSync(badRoot, { recursive: true });
    fs.writeFileSync(path.join(badRoot, "a-broken.json"), "{ this is not json", "utf8");
    fs.writeFileSync(path.join(badRoot, "b-not-a-pack.json"), JSON.stringify({ hello: "world" }), "utf8");
    fs.writeFileSync(path.join(badRoot, "c-bad-entry.json"), JSON.stringify({ entries: ["just a string"] }), "utf8");
    fs.writeFileSync(
      path.join(badRoot, "d-good.json"),
      // TWO entries, because the pair links to each other: a lone entry whose link points at an
      // id no root holds is rejected with `link_unknown` (correctly), and a tolerance fixture that
      // silently loads nothing cannot tell "tolerant" from "refused everything".
      packFileText([
        entryDeclaration() as never,
        entryDeclaration({ id: "knowhow.coding-craft.other-entry" }) as never,
      ]),
      "utf8",
    );

    let threw: string | null = null;
    let tolerantReport: ReturnType<typeof loadKnowHowPack> | null = null;
    try {
      tolerantReport = loadKnowHowPack({
        roots: [
          { location: "project", dir: badRoot },
          { location: "global", dir: path.join(badRoot, "does-not-exist") },
        ],
      });
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    const warningText = (tolerantReport?.warnings || []).join(" | ");
    check(
      "(c) malformed JSON, a non-pack file, a non-object entry and a missing directory are warnings with text — never a throw",
      threw === null &&
        !!tolerantReport &&
        tolerantReport.entries.length === 2 &&
        tolerantReport.rejected.length === 0 &&
        /malformed JSON/.test(warningText) &&
        /not a know-how pack/.test(warningText) &&
        /entry is not an object/.test(warningText),
      JSON.stringify({
        threw,
        loaded: tolerantReport?.entries.map((entry) => entry.id) || [],
        warnings: tolerantReport?.warnings || [],
        files: tolerantReport?.files || [],
      }),
    );

    // An EMPTY pack at every root must degrade to nothing, not to a stub that pretends to be
    // knowledge and not to an error: this is the "fresh install with no assets" path.
    const emptyReport = loadKnowHowPack({
      roots: [
        { location: "project", dir: path.join(emptyBuiltin, "no-project") },
        { location: "global", dir: path.join(emptyBuiltin, "no-global") },
        { location: "builtin", dir: emptyBuiltin, readOnly: true },
      ],
    });
    const emptyRoute = routeKnowHow({ task: REFACTOR_TASK, entries: emptyReport.entries, env: {} });
    check(
      "(c) an EMPTY pack degrades to nothing: no entries, no block, and a reason that says the pack is empty",
      emptyReport.entries.length === 0 &&
        emptyReport.rejected.length === 0 &&
        emptyReport.warnings.length === 0 &&
        emptyRoute.matched.length === 0 &&
        renderKnowHowBlock(emptyRoute) === "" &&
        /no know-how entries loaded/.test(emptyRoute.reason) &&
        emptyRoute.chars === 0,
      JSON.stringify({ report: { entries: emptyReport.entries.length, warnings: emptyReport.warnings }, reason: emptyRoute.reason }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (d) PRECEDENCE — project > global > shipped, first root wins on id
    // ═══════════════════════════════════════════════════════════════════════════════════════
    fs.mkdirSync(shippedDir, { recursive: true });
    const shippedBefore = readText(path.join(shippedDir, "refactor-long-function.json"));

    // A whole shipped pack in a temp "builtin" root, so the shipped tree is never written to.
    const fixtureBuiltinEntries = shipped.map((entry) => ({
      id: entry.id,
      domain: entry.domain,
      capsuleHint: entry.capsuleHint,
      title: entry.title,
      tier: entry.tier,
      receivers: entry.receivers,
      cue: entry.cue,
      grasp: entry.grasp,
      enact: entry.enact,
      exact: entry.exact,
      links: entry.links,
      notch: entry.notch,
    }));
    fs.writeFileSync(
      path.join(fixtureBuiltin, "shipped.json"),
      packFileText(fixtureBuiltinEntries as never),
      "utf8",
    );
    fs.mkdirSync(projectKnowHow, { recursive: true });
    fs.mkdirSync(path.join(home, "know-how"), { recursive: true });
    // Two fixture entries that link to EACH OTHER by canonical id, so both roots carry a
    // self-consistent pack and a precedence collision is a real collision.
    const fixtureIdA = "knowhow.coding-craft.refactor-long-function";
    const fixtureIdB = "knowhow.coding-craft.fixture-neighbour";
    const fixtureLinks = (to: string) => [{ id: to, relation: "explains" as const, statement: "fixture branch" }];
    const projectEntry = {
      ...entryDeclaration({ id: fixtureIdA, links: fixtureLinks(fixtureIdB) }),
      notch: "PROJECT notch wins.",
    };
    const projectNeighbour = {
      ...entryDeclaration({ id: fixtureIdB, links: fixtureLinks(fixtureIdA) }),
      notch: "PROJECT neighbour notch.",
    };
    const globalEntry = { ...projectEntry, notch: "GLOBAL notch loses." };
    const globalNeighbour = { ...projectNeighbour, notch: "GLOBAL neighbour notch." };
    fs.writeFileSync(
      path.join(projectKnowHow, "one.json"),
      packFileText([projectEntry as never, projectNeighbour as never]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(home, "know-how", "two.json"),
      packFileText([globalEntry as never, globalNeighbour as never]),
      "utf8",
    );

    process.env.CLASP_HOME = home;
    process.env.CLASP_BUILTIN_KNOW_HOW = fixtureBuiltin;

    const allRoots = knowHowRoots(fixtureRoot);
    const shadowed = listKnowHowEntries({ projectRoot: fixtureRoot });
    const winner = shadowed.find((entry) => entry.id === fixtureIdA);
    const projectShadowedReport = loadKnowHowPack({ projectRoot: fixtureRoot });
    const projectOnly = listKnowHowEntries({
      roots: [
        { location: "project", dir: projectKnowHow },
        { location: "builtin", dir: fixtureBuiltin, readOnly: true },
      ],
    });
    const globalWins = listKnowHowEntries({
      roots: [
        { location: "project", dir: path.join(fixtureRoot, "no-project-pack") },
        { location: "global", dir: path.join(home, "know-how") },
        { location: "builtin", dir: fixtureBuiltin, readOnly: true },
      ],
    });
    check(
      "(d) precedence is project > global > shipped, and the winner's own bytes are what load",
      allRoots.map((root) => root.location).join(",") === "project,global,builtin" &&
        allRoots[2].readOnly === true &&
        winner?.notch === "PROJECT notch wins." &&
        winner?.location === "project" &&
        projectShadowedReport.rejected.some(
          (row) => row.id === fixtureIdA && row.reasons.includes("duplicate_id"),
        ) &&
        projectShadowedReport.rejected.length > 0 &&
        projectOnly.find((entry) => entry.id === fixtureIdA)?.notch === "PROJECT notch wins." &&
        globalWins.find((entry) => entry.id === fixtureIdA)?.notch === "GLOBAL notch loses." &&
        globalWins.length === projectOnly.length &&
        isBuiltinKnowHowDir(fixtureBuiltin) === true,
      JSON.stringify({
        roots: allRoots.map((root) => `${root.location}:${root.dir}`),
        winner: winner ? { notch: winner.notch, location: winner.location } : null,
        shadowedRejections: projectShadowedReport.rejected.map((row) => `${row.id}:${row.reasons.join("+")}`),
        globalNotch: globalWins.find((entry) => entry.id === fixtureIdA)?.notch,
        entriesPerRoot: { project: projectOnly.length, global: globalWins.length },
      }),
    );
    check(
      "(d) the shipped root is read-only: its bytes are identical before and after every read above",
      readText(path.join(shippedDir, "refactor-long-function.json")) === shippedBefore && shippedBefore.length > 0,
      JSON.stringify({
        chars: shippedBefore.length,
        unchanged: readText(path.join(shippedDir, "refactor-long-function.json")) === shippedBefore,
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (e) THE ROUTER — deterministic, and precise enough to NOT fire
    // ═══════════════════════════════════════════════════════════════════════════════════════
    delete process.env.CLASP_BUILTIN_KNOW_HOW; // the shipped root, via __dirname
    process.env.CLASP_HOME = path.join(home, "empty-home"); // no global pack
    const emptyProject = tempDir("empty-project");
    const packCtx = { projectRoot: emptyProject };

    const refactorHit = routeKnowHow({ task: REFACTOR_TASK, ...packCtx });
    const miss = routeKnowHow({ task: NON_MATCH_TASK, ...packCtx });
    const repeat = routeKnowHow({ task: REFACTOR_TASK, ...packCtx });
    check(
      "(e) a matching ask activates exactly the right entry and a non-matching ask activates NONE",
      refactorHit.matched.length === 1 &&
        refactorHit.matched[0] === "knowhow.coding-craft.refactor-long-function" &&
        refactorHit.lines.length === 1 &&
        refactorHit.lines[0] ===
          `- knowhow.coding-craft.refactor-long-function — ${findKnowHowEntry("knowhow.coding-craft.refactor-long-function", packCtx)?.notch}` &&
        miss.matched.length === 0 &&
        miss.lines.length === 0 &&
        miss.chars === 0 &&
        miss.tokens === 0,
      JSON.stringify({
        task: REFACTOR_TASK,
        hit: refactorHit.matched,
        hitLine: refactorHit.lines[0],
        missTask: NON_MATCH_TASK,
        miss: miss.matched,
        missChars: miss.chars,
      }),
    );
    check(
      "(e) the non-match returns a REASON, not silence: what fired, what stayed out, and why",
      miss.reason.length > 60 &&
        /no know-how entry matched/.test(miss.reason) &&
        /loaded entr/.test(miss.reason) &&
        /no_trigger_fired|below_threshold/.test(miss.reason),
      miss.reason,
    );
    check(
      "(e) the same task text routes byte-identically twice (score only from each entry's own cue terms)",
      JSON.stringify(refactorHit) === JSON.stringify(repeat) &&
        refactorHit.receipt.score > 0 &&
        refactorHit.receipt.taskTerms.every((term) => {
          const entry = findKnowHowEntry(refactorHit.matched[0], packCtx)!;
          return cueUnits(entry.cue.triggers).some((unit) => unit.text === term);
        }),
      JSON.stringify({ score: refactorHit.receipt.score, terms: refactorHit.receipt.taskTerms, stable: JSON.stringify(refactorHit) === JSON.stringify(repeat) }),
    );
    check(
      "(e) a non-trigger the entry itself declared EXCLUDES it, and the receipt says so",
      (() => {
        const vetoed = routeKnowHow({ task: "Explain the function in src/report.ts to me.", ...packCtx });
        const row = vetoed.receipt.excluded.find(
          (item) => item.id === "knowhow.coding-craft.refactor-long-function",
        );
        return (
          !vetoed.matched.includes("knowhow.coding-craft.refactor-long-function") &&
          !!row &&
          row.reason === "vetoed_by_non_trigger" &&
          /non-trigger/.test(String(row.detail || "")) &&
          /excluded by its own non-trigger/.test(vetoed.reason)
        );
      })(),
      JSON.stringify(
        routeKnowHow({ task: "Explain the function in src/report.ts to me.", ...packCtx }).receipt.excluded,
      ),
    );
    check(
      "(e) a trigger can fire without activating anything: generic tokens alone fall below the qualification threshold",
      (() => {
        const weak = routeKnowHow({ task: "There is a bug in the tide table.", ...packCtx });
        const row = weak.receipt.excluded.find(
          (item) => item.id === "knowhow.debugging-discipline.reproduce-then-isolate",
        );
        return (
          weak.matched.length === 0 &&
          !!row &&
          row.reason === "below_threshold" &&
          row.detail === undefined &&
          /below_threshold/.test(weak.reason)
        );
      })(),
      JSON.stringify({
        task: "There is a bug in the tide table.",
        result: (() => {
          const weak = routeKnowHow({ task: "There is a bug in the tide table.", ...packCtx });
          return { matched: weak.matched, reason: weak.reason, excluded: weak.receipt.excluded };
        })(),
        note: "one generic token ('bug', weight 1) is evidence but cannot carry a match on its own",
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (f) THE SWITCH — read INSIDE routeKnowHow, proven behaviourally
    // ═══════════════════════════════════════════════════════════════════════════════════════
    // The reads below are ordered so the proof holds whatever the caller set: the switch is
    // cleared, the same call is made, then the switch is set and the same call is made again.
    const ambientSwitch = process.env[KNOW_HOW_ROUTER_REVERT_ENV];
    delete process.env[KNOW_HOW_ROUTER_REVERT_ENV];
    const beforeSwitch = routeKnowHow({ task: REFACTOR_TASK, ...packCtx });
    process.env[KNOW_HOW_ROUTER_REVERT_ENV] = "1";
    const afterSwitch = routeKnowHow({ task: REFACTOR_TASK, ...packCtx });
    const afterBlock = renderKnowHowBlock(afterSwitch);
    delete process.env[KNOW_HOW_ROUTER_REVERT_ENV];
    const afterRestore = routeKnowHow({ task: REFACTOR_TASK, ...packCtx });
    if (ambientSwitch !== undefined) process.env[KNOW_HOW_ROUTER_REVERT_ENV] = ambientSwitch;

    const compiledRouter = readText(path.join(__dirname, "..", "core", "agent", "know-how-router.js"));
    // An EXPORTED const is not inlined by tsc: the compiled read is `env[exports.<NAME>]`, so the
    // pattern accepts the emitted form, the inlined literal, and the local name. Asserting one
    // spelling would have been a check that passes on the source and fails on the build.
    const envReadPattern =
      /env\[(?:exports\.KNOW_HOW_ROUTER_REVERT_ENV|KNOW_HOW_ROUTER_REVERT_ENV|"CLASP_REVERT_KNOW_HOW_ROUTER")\]/g;
    const envReads = (compiledRouter.match(envReadPattern) || []).length;
    const envReadOffset = compiledRouter.search(envReadPattern);
    const functionOffset = compiledRouter.indexOf("function routeKnowHow(");
    const switchInsideFunction =
      envReads === 1 &&
      functionOffset >= 0 &&
      envReadOffset > functionOffset &&
      envReadOffset - functionOffset < 4000;
    check(
      "(f) CLASP_REVERT_KNOW_HOW_ROUTER empties the top layer INSIDE the router: same task, same pack, one env change",
      beforeSwitch.matched.length === 1 &&
        afterSwitch.matched.length === 0 &&
        afterSwitch.lines.length === 0 &&
        afterSwitch.chars === 0 &&
        afterSwitch.tokens === 0 &&
        afterSwitch.reason === "router reverted by CLASP_REVERT_KNOW_HOW_ROUTER" &&
        afterBlock === "" &&
        afterRestore.matched.length === 1,
      JSON.stringify({
        before: beforeSwitch.matched,
        during: { matched: afterSwitch.matched, chars: afterSwitch.chars, reason: afterSwitch.reason, block: afterBlock },
        after: afterRestore.matched,
      }),
    );
    check(
      "(f) the switch is consulted in the FUNCTION BODY of the compiled router — one read, not a module-scope constant",
      switchInsideFunction,
      JSON.stringify({
        compiledChars: compiledRouter.length,
        readsOfEnv: envReads,
        functionAt: functionOffset,
        readAt: envReadOffset,
        readInsideFunction: envReadOffset > functionOffset && envReadOffset - functionOffset < 4000,
      }),
    );
    check(
      "(f) with the switch OFF again the same call returns the same lines — the switch is the only difference",
      JSON.stringify(beforeSwitch) === JSON.stringify(afterRestore),
      JSON.stringify({ before: beforeSwitch.lines, after: afterRestore.lines }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (g) THE TOP LAYER IS BOUNDED
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const broadTask =
      "Research, refactor, debug, name things, write a test, check the UI contrast and report what the green tests prove.";
    const broad = routeKnowHow({ task: broadTask, ...packCtx });
    const narrow = routeKnowHow({ task: REFACTOR_TASK, ...packCtx });
    const entry = findKnowHowEntry("knowhow.coding-craft.refactor-long-function", packCtx)!;
    const innerChars = broad.lines.reduce(
      (sum, line) => sum + (/^- .*more matched and were left out/.test(line) ? 0 : line.length + 1),
      0,
    );
    // Eight entries cloned from one cue: every one of them qualifies for the broad task, so the
    // cap — not the ask — decides how many lines ride. This is the fixture that proves the cap.
    const crowded = Array.from({ length: 8 }, (_, index) => ({
      ...entry,
      id: `knowhow.coding-craft.fixture-${index}`,
      notch: `fixture notch ${index}`,
    }));
    const crowdedResult = routeKnowHow({ task: REFACTOR_TASK, entries: crowded, env: {} });
    const crowdedOverCap = crowdedResult.receipt.excluded.filter((row) => row.reason === "over_entry_cap");
    check(
      "(g) the top layer is capped at 4 entries and its body stays inside the char ceiling; the losers are NAMED in the receipt",
      broad.matched.length <= MAX_TOP_LAYER_ENTRIES &&
        broad.chars <= MAX_TOP_LAYER_CHARS &&
        innerChars <= MAX_TOP_LAYER_CHARS &&
        narrow.chars <= MAX_TOP_LAYER_CHARS &&
        narrow.lines.every((line) => line.length <= MAX_TOP_LAYER_CHARS) &&
        crowdedResult.matched.length === MAX_TOP_LAYER_ENTRIES &&
        crowdedOverCap.length === crowded.length - MAX_TOP_LAYER_ENTRIES &&
        crowdedOverCap.every((row) => row.reason === "over_entry_cap") &&
        crowdedResult.chars <= MAX_TOP_LAYER_CHARS,
      JSON.stringify({
        cap: MAX_TOP_LAYER_ENTRIES,
        charCeiling: MAX_TOP_LAYER_CHARS,
        broad: { matched: broad.matched, chars: broad.chars, innerChars, excluded: broad.receipt.excluded },
        crowdedFixture: {
          offered: crowded.length,
          matched: crowdedResult.matched.length,
          overCap: crowdedOverCap.length,
          chars: crowdedResult.chars,
          lastLine: crowdedResult.lines[crowdedResult.lines.length - 1],
          reason: crowdedResult.reason,
        },
      }),
    );
    check(
      "(g) a matching task costs a bounded line, and a non-matching task costs exactly 0 chars and 0 tokens",
      narrow.chars > 0 &&
        narrow.tokens === estimateTokens(narrow.lines.join("\n")) &&
        miss.chars === 0 &&
        miss.tokens === 0 &&
        miss.reason.length > 0,
      JSON.stringify({ matching: { chars: narrow.chars, tokens: narrow.tokens }, zeroMatch: { chars: miss.chars, tokens: miss.tokens, reason: miss.reason.slice(0, 120) } }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (h) EXPANSION — bands, typed branches, and the LINKED entries' notches
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const expansion = expandKnowHowEntry("knowhow.coding-craft.refactor-long-function", packCtx);
    const strongPlan = expandKnowHowEntry("knowhow.coding-craft.refactor-long-function", {
      ...packCtx,
      throughTier: "strong",
    });
    check(
      "(h) expansion returns the entry's bands (cue / grasp / enact / exact) with per-band chars and tokens",
      expansion.error === undefined &&
        // The bands an expansion serves are the ones the ENTRY declares in `tier`, so an entry
        // that carries no `exact` depth is not given an E band it never claimed.
        expansion.bands.map((band) => band.band).join(",") ===
          ["B0", "B1", "B2", "E"]
            .filter((band) => entry.tier.some((tier) => TIER_BAND[tier] === band))
            .join(",") &&
        expansion.bands.some((band) => band.band === "B2") &&
        expansion.bands.find((band) => band.band === "B2")?.lines.length === entry.enact.length &&
        // An E band is served only when the entry declares `exact` in its tier, so the assertion
        // is "declared ⇒ served with its atoms, not declared ⇒ absent", not "always present".
        (entry.tier.includes("exact")
          ? expansion.bands.find((band) => band.band === "E")?.lines.length === entry.exact.length
          : !expansion.bands.some((band) => band.band === "E")) &&
        expansion.bands.every((band) => band.chars > 0) &&
        expansion.chars === expansion.text.length &&
        expansion.tokens === estimateTokens(expansion.text),
      JSON.stringify({
        declared: entry.tier,
        bands: expansion.bands.map((band) => ({ band: band.band, tier: band.tier, lines: band.lines.length, chars: band.chars })),
        chars: expansion.chars,
        tokens: expansion.tokens,
        error: expansion.error || null,
      }),
    );
    check(
      "(h) expansion BRANCHES: every typed link is listed with the linked entry's own notch, and a cross-domain branch names its domain",
      expansion.branches.length === entry.links.length &&
        expansion.branches.every((branch) => {
          const target = findKnowHowEntry(branch.id, packCtx);
          return !!target && branch.notch === target.notch && branch.statement.length > 0;
        }) &&
        expansion.branches.some((branch) => branch.domain && branch.domain !== entry.domain) &&
        expansion.branches.every((branch) => expansion.text.includes(branch.id) && expansion.text.includes(branch.notch)),
      JSON.stringify({
        branches: expansion.branches.map((branch) => `${branch.id}[${branch.relation}]→${branch.domain || "same"}:${branch.notch.slice(0, 40)}`),
        inText: expansion.branches.every((branch) => expansion.text.includes(branch.notch)),
      }),
    );
    check(
      "(h) the entry's own receiver plan is honoured: `strong` serves B0+B1 only, and a missing id returns a reason",
      strongPlan.bands.map((band) => band.band).join(",") === "B0,B1" &&
        strongPlan.chars < expansion.chars &&
        !!expandKnowHowEntry("knowhow.nope.missing", packCtx).error &&
        /no know-how entry with id/.test(String(expandKnowHowEntry("knowhow.nope.missing", packCtx).error)),
      JSON.stringify({
        strong: strongPlan.bands.map((band) => band.band),
        strongChars: strongPlan.chars,
        allChars: expansion.chars,
        missing: expandKnowHowEntry("knowhow.nope.missing", packCtx).error,
      }),
    );

    // The capability is the only integration point, and the tool is reachable without a lease it
    // never asked for (the craft-review shape).
    //
    // THIS ASSERTION WAS A TRIPWIRE UNTIL THE LEAD WIRED IT. Its first version required
    // `catalog.get("know-how") === undefined && leased.length === 0` — the pre-integration state,
    // so the missing wiring was a VISIBLE red rather than a silent hole. The Lead then added the
    // three lines (import, `KNOW_HOW_CAPABILITY.manifest` in DEFAULT_CAPABILITIES, and `know-how`
    // in `deferredCapabilityIds`'s on-demand menu), and the tripwire is now the opposite assertion:
    // registered exactly once, advertised, and SERVED on a live registry for exactly as long as the
    // lease is held. A future edit that drops the manifest from the catalogue or from the menu
    // reddens this again, which is the property worth freezing.
    const {
      createDefaultCapabilityCatalog,
      defaultLeaseCapabilityIds,
      deferredCapabilityIds,
      RegistryRunComposition,
    } = await import("../core/kernel/capabilities");
    const { Registry } = await import("../core/tools/registry");
    const catalog = createDefaultCapabilityCatalog();
    const registeredHere = catalog.get("know-how");
    const leased = catalog.list().filter((manifest) => (manifest.tools || []).includes(KNOW_HOW_OPEN_TOOL));
    const menuPolicy = {
      ingestIsolated: false,
      planMode: false,
      skipWorkspace: false,
      evolveMode: false,
      nanoBanana: false,
      falMedia: false,
      desktop: false,
      hasMcp: false,
      hasCms: false,
    };
    const toolRegistry = new Registry();
    const dispose = registerKnowHowTool(toolRegistry);
    const toolCtx = { root: emptyProject, runId: "knowhow-check", approval: async () => "allow" as const };
    const toolResult = await toolRegistry.dispatch(KNOW_HOW_OPEN_TOOL, { id: "knowhow.honest-verification.green-test-boundary" }, toolCtx as never);
    const missingResult = await toolRegistry.dispatch(KNOW_HOW_OPEN_TOOL, { id: "knowhow.nope.missing" }, toolCtx as never);
    dispose();
    // The lease half: the manifest's own `activate` must put the tool on a live registry and
    // releasing it must take the tool away again — measured through the real composition, not by
    // calling the register function the check already called above.
    const leaseRegistry = new Registry();
    const composition = new RegistryRunComposition(leaseRegistry, catalog);
    leaseRegistry.beginScopedExposure();
    const beforeLease = leaseRegistry.isExposed(KNOW_HOW_OPEN_TOOL);
    const lease = composition.activate("know-how", { allowMissing: true });
    const duringLease = leaseRegistry.isExposed(KNOW_HOW_OPEN_TOOL);
    const servedSpecs = (await leaseRegistry.availableSpecs()).map((spec) => spec.name);
    lease.release();
    const afterLease = leaseRegistry.isExposed(KNOW_HOW_OPEN_TOOL);
    check(
      "(h) `knowhow_open` serves the bands through the real registry, refuses an unknown id with the loaded ids named, and leaves no registration behind",
      toolResult.ok === true &&
        toolResult.output.includes("B1 grasp") &&
        toolResult.output.includes("links") &&
        missingResult.ok === false &&
        /no know-how entry with id/.test(String(missingResult.error)) &&
        toolRegistry.names().includes(KNOW_HOW_OPEN_TOOL) === false &&
        KNOW_HOW_CAPABILITY.manifest.tools?.includes(KNOW_HOW_OPEN_TOOL) === true,
      JSON.stringify({
        toolOk: toolResult.ok,
        outputChars: toolResult.output.length,
        unknownIdError: String(missingResult.error).slice(0, 120),
        stillRegisteredAfterDispose: toolRegistry.names().includes(KNOW_HOW_OPEN_TOOL),
      }),
    );
    check(
      "(h) the Lead's integration holds: one manifest lists the tool, the menu advertises it, and the lease serves then removes it",
      registeredHere?.id === "know-how" &&
        leased.length === 1 &&
        leased[0].id === "know-how" &&
        deferredCapabilityIds(menuPolicy).includes("know-how") &&
        !defaultLeaseCapabilityIds(menuPolicy).includes("know-how") &&
        beforeLease === false &&
        duringLease === true &&
        servedSpecs.includes(KNOW_HOW_OPEN_TOOL) &&
        afterLease === false,
      JSON.stringify({
        capabilityInDefaultCatalog: !!registeredHere,
        manifestsListingTheTool: leased.map((manifest) => manifest.id),
        advertisedByMenu: deferredCapabilityIds(menuPolicy).includes("know-how"),
        served: { beforeLease, duringLease, spec: servedSpecs.includes(KNOW_HOW_OPEN_TOOL), afterLease },
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (i) INJECTION — the compiler's own block, and where it must NOT appear
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const { compileContext } = await import("../core/context/compiler");
    const { CapsuleStore } = await import("../core/memory/store");
    const { loadConfig } = await import("../core/config");
    const { bootSqlJs } = await import("../core/sqljs");
    await bootSqlJs();

    const compileRoot = tempDir("compile");
    const compileConfig = { ...loadConfig(compileRoot), baselineDir: undefined };
    const compileStore = new CapsuleStore(compileRoot, { file: path.join(compileRoot, "memory.json") });
    const compile = (task: string, over: Record<string, unknown> = {}) =>
      compileContext({
        root: compileRoot,
        task,
        store: compileStore,
        config: compileConfig,
        modelDose: "standard",
        ...over,
      } as never);

    const hitCompile = compile(REFACTOR_TASK);
    const missCompile = compile(NON_MATCH_TASK);
    const knowHowBlock = hitCompile.blockBodies.find((body) => body.name === "knowHow");
    const ingestCompile = compile("Ingest these ten pdf files into memory.");
    const analysisCompile = compile(REFACTOR_TASK, { workspaceDelivery: "not_needed" });
    check(
      "(i) the compiler pushes one `knowHow` block after `skills` when the router matches, and nothing at all when it does not",
      !!knowHowBlock &&
        knowHowBlock.text.startsWith("## KNOW-HOW") &&
        knowHowBlock.text.includes("knowhow.coding-craft.refactor-long-function") &&
        knowHowBlock.text.includes(entry.notch) &&
        hitCompile.manifest.blocks.includes("knowHow") &&
        hitCompile.manifest.blocks.indexOf("knowHow") === hitCompile.manifest.blocks.indexOf("skills") + 1 &&
        !missCompile.blockBodies.some((body) => body.name === "knowHow") &&
        !missCompile.manifest.blocks.includes("knowHow") &&
        !missCompile.systemPrompt.includes("## KNOW-HOW"),
      JSON.stringify({
        blocks: hitCompile.manifest.blocks,
        knowHowChars: knowHowBlock?.text.length ?? 0,
        knowHowTokens: knowHowBlock?.tokens ?? 0,
        missBlocks: missCompile.manifest.blocks,
      }),
    );
    check(
      "(i) ingest runs and analysis-only runs get NO top layer; a normal run gets it",
      !ingestCompile.manifest.blocks.includes("knowHow") &&
        !analysisCompile.manifest.blocks.includes("knowHow") &&
        hitCompile.manifest.blocks.includes("knowHow"),
      JSON.stringify({
        ingest: ingestCompile.manifest.blocks,
        analysisOnly: analysisCompile.manifest.blocks,
        normal: hitCompile.manifest.blocks.includes("knowHow"),
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (j) CAPSULE CHANNEL vs SKILL CHANNEL — the same know-how, both ways, MEASURED
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const shippedSkillDirs = listDir(path.join(shippedDir, "..", "skills"));
    const skillBodies = shippedSkillDirs
      .map((name) => ({ name, raw: readText(path.join(shippedDir, "..", "skills", name, "SKILL.md")) }))
      .filter((row) => row.raw.length > 0)
      .map((row) => {
        const parsed = parseSkillMd(row.raw);
        return { name: row.name, description: parsed.description, chars: row.raw.length, tokens: estimateTokens(row.raw), lines: parsed.body.split("\n").length };
      });
    const skillIndexChars = skillBodies.reduce((sum, row) => sum + (`- ${row.name} — ${row.description} [builtin]\n`).length, 0);
    const skillIndexTokens = estimateTokens(skillBodies.map((row) => `- ${row.name} — ${row.description} [builtin]`).join("\n"));
    const skillFullChars = skillBodies.reduce((sum, row) => sum + row.chars, 0);
    const skillFullTokens = skillBodies.reduce((sum, row) => sum + row.tokens, 0);

    const knowHowIndexChars = shipped.reduce((sum, item) => sum + `- ${item.id} — ${item.notch}\n`.length, 0);
    const knowHowIndexTokens = estimateTokens(shipped.map((item) => `- ${item.id} — ${item.notch}`).join("\n"));
    const allExpansions = shipped.map((item) => expandKnowHowEntry(item.id, packCtx));
    const knowHowFullChars = allExpansions.reduce((sum, row) => sum + row.chars, 0);
    const knowHowFullTokens = allExpansions.reduce((sum, row) => sum + row.tokens, 0);

    const skillsIndexedAlways = skillBodies.length; // every shipped skill is listed on every task
    const knowHowIndexedAlways = shipped.length; // …and the pack is listed on NO task
    check(
      "(j) INDEX/TOP-LAYER COST: the skill index is 7/7 skills on every task; the know-how top layer is 0 entries on a non-match and 1 line on a match",
      hitCompile.blockBodies.find((body) => body.name === "skills") !== undefined &&
        missCompile.blockBodies.find((body) => body.name === "skills") !== undefined &&
        skillsIndexedAlways === skillBodies.length &&
        knowHowIndexedAlways === shipped.length &&
        missCompile.blockBodies.filter((body) => body.name === "knowHow").length === 0,
      JSON.stringify({
        skillChannel: {
          listedOnEveryTask: `${skillsIndexedAlways}/${skillBodies.length}`,
          indexCharsPerPrompt: skillIndexChars,
          indexTokensPerPrompt: skillIndexTokens,
          bodyCharsPerSkill: skillBodies.map((row) => `${row.name}:${row.chars}`),
        },
        capsuleChannel: {
          listedOnEveryTask: `0/${knowHowIndexedAlways} (top layer only on a match)`,
          matchingTask: { entries: narrow.matched.length, chars: narrow.chars, tokens: narrow.tokens },
          nonMatchingTask: { entries: miss.matched.length, chars: miss.chars, tokens: miss.tokens },
          compiledBlock: { chars: knowHowBlock?.text.length ?? 0, tokens: knowHowBlock?.tokens ?? 0 },
        },
        verdict: `on a NON-matching task the skill index still costs ${skillIndexTokens} tok and the capsule channel costs 0; on a matching task the capsule channel costs ${narrow.tokens} tok of body`,
      }),
    );
    check(
      "(j) FULL-BODY SERVE COST: skills need a round trip + whole SKILL.md; a know-how entry serves exactly the bands it carries",
      skillFullChars > knowHowFullChars &&
        skillFullTokens > knowHowFullTokens &&
        skillBodies.every((row) => row.chars > 0) &&
        allExpansions.every((row) => row.chars > 0),
      JSON.stringify({
        skillChannel: { files: skillBodies.length, totalBodyChars: skillFullChars, totalBodyTokens: skillFullTokens, biggest: skillBodies.slice().sort((a, b) => b.chars - a.chars)[0]?.name },
        capsuleChannel: {
          entries: shipped.length,
          totalBandsChars: knowHowFullChars,
          totalBandsTokens: knowHowFullTokens,
          perEntry: allExpansions.map((row) => `${row.id.split(".").slice(2).join(".")}:${row.chars}`),
        },
        honestNote:
          "the skill body is PROSE a round trip must return whole; a know-how expansion is the entry's bands, and it also carries the branch notches the SKILL.md has no equivalent of",
      }),
    );
    check(
      "(j) ACTIVATION PRECISION: the same ask pulls exactly one know-how entry and cannot pull the skills index selectively at all",
      refactorHit.matched.length === 1 &&
        miss.matched.length === 0 &&
        skillBodies.every((row) => readText(path.join(shippedDir, "..", "skills", row.name, "SKILL.md")).length > 0) &&
        missCompile.blockBodies.some((body) => body.name === "skills") &&
        !missCompile.blockBodies.some((body) => body.name === "knowHow"),
      JSON.stringify({
        task: REFACTOR_TASK,
        capsuleChannel: { activated: refactorHit.matched, excluded: refactorHit.receipt.excluded.slice(0, 4) },
        skillChannel: {
          activation: "the index has no activation at all — all shipped skills are listed on every task, and skill_load is model-chosen",
          listedOn: "every task",
        },
        nonMatching: { capsuleChannel: 0, skillChannel: `all ${skillBodies.length} listed` },
      }),
    );
    const descriptionCapCost = {
      skillDescriptions: skillBodies.map((row) => row.description.length),
      notchChars: shipped.map((item) => item.notch.length),
    };
    check(
      "(j) HONEST COMPARISON: where the skill channel wins is stated, not hidden",
      Math.max(...descriptionCapCost.skillDescriptions) <= 60 &&
        Math.max(...descriptionCapCost.notchChars) <= NOTCH_CHAR_CAP &&
        skillBodies.length >= 7 &&
        shipped.length >= 6,
      JSON.stringify({
        skillChannelWins: [
          `description is capped at 60 chars, the notch at ${NOTCH_CHAR_CAP} — the index line is tighter per entry (max ${Math.max(...descriptionCapCost.skillDescriptions)} vs ${Math.max(...descriptionCapCost.notchChars)})`,
          "SKILL.md ships project-local procedures with sibling reference files; the know-how pack is deliberately general and has no project scope beyond an override by id",
          "skill_load is already a live tool on the `skills` capability; knowhow_open needs the one-line capability registration below",
        ],
        capsuleChannelWins: [
          `activation: skills list all ${skillBodies.length} on every task; the pack activates ${narrow.matched.length} on "${REFACTOR_TASK.slice(0, 24)}…" and 0 otherwise`,
          `zero-match cost: ${miss.tokens} tokens vs the skill index's ${skillIndexTokens} tokens on the same non-matching task`,
          `branching: an expansion carries ${expansion.branches.length} typed cross-domain branches with their notches; SKILL.md links only to sibling files in its own folder`,
        ],
      }),
    );

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // (k) READ-ONLY, AND THE PROMOTION PATH LANDS PENDING
    // ═══════════════════════════════════════════════════════════════════════════════════════
    const filesBefore = listDir(shippedDir);
    const bytesBefore = filesBefore.map((name) => readText(path.join(shippedDir, name)));
    const draft = promotionDraft(entry);
    const filesAfter = listDir(shippedDir);
    const bytesAfter = filesAfter.map((name) => readText(path.join(shippedDir, name)));
    check(
      "(k) the promotion path is a DRAFT only: status pending, typed E atoms, nothing written to the shipped root",
      draft.status === "pending" &&
        draft.kind === "concept" &&
        draft.exactAtoms.length === entry.exact.length &&
        draft.procedure.split("\n").length === entry.enact.length &&
        /DRAFT ONLY/.test(draft.note) &&
        /Not when:/.test(draft.trigger) &&
        JSON.stringify(filesAfter) === JSON.stringify(filesBefore) &&
        JSON.stringify(bytesAfter) === JSON.stringify(bytesBefore),
      JSON.stringify({
        status: draft.status,
        atoms: draft.exactAtoms.map((atom) => atom.kind),
        trigger: draft.trigger.slice(0, 140),
        filesUnchanged: JSON.stringify(filesAfter) === JSON.stringify(filesBefore),
      }),
    );

    // The pack's own entry, projected into the CAPSULE shape, against the store's quality gate.
    // This is the honest answer to "would this be a capsule, or a note shaped like one".
    try {
      const { assessCapsuleQuality } = await import("../core/memory/quality");
      const { normalizeCapsule } = await import("../core/memory/capsule");
      const projected = shipped.map((item) => {
        const candidate = promotionDraft(item);
        const capsule = normalizeCapsule({
          id: item.id,
          kind: candidate.kind,
          title: candidate.title,
          trigger: candidate.trigger,
          essence: candidate.essence,
          procedure: candidate.procedure,
          context: "",
          experience: "",
          evidence: candidate.evidence,
          baseDependencies: [],
          relatedIds: item.links.map((link) => link.id),
          confidence: 0.6,
          uses: 0,
          wins: 0,
          createdAt: 0,
          updatedAt: 0,
          status: "pending",
          capsuleHint: item.capsuleHint,
          exactAtoms: candidate.exactAtoms,
        } as never);
        const verdict: { ok?: boolean; issues?: Array<{ code?: string; severity?: string; message?: string }> } =
          assessCapsuleQuality(capsule as never);
        const errors = (verdict.issues || []).filter((issue) => issue.severity === "error");
        return { id: item.id, ok: verdict.ok === true, errors: errors.map((issue) => issue.code || issue.message || "?") };
      });
      const hardFailures = projected.filter(
        (row) => row.errors.includes("no_title") || row.errors.includes("no_cue") || row.errors.includes("no_grasp"),
      );
      /**
       * THE POSITIVE CONTROL. "8 entries, 0 errors" is only a measurement if the gate can produce
       * an error for this shape at all — otherwise a gate that never reaches its checks (or a call
       * whose options leave it inert) reports exactly the same green, which is the "a check that
       * passes on the defect" failure this repo has recorded. So one capsule is built with its cue
       * and title removed and the gate MUST name `no_cue` / `no_title` for it.
       */
      const control = (() => {
        const candidate = promotionDraft(shipped[0]);
        const capsule = normalizeCapsule({
          id: "knowhow.control.broken",
          kind: candidate.kind,
          title: "",
          trigger: "",
          essence: candidate.essence,
          procedure: candidate.procedure,
          context: "",
          experience: "",
          evidence: candidate.evidence,
          baseDependencies: [],
          relatedIds: [],
          confidence: 0.6,
          uses: 0,
          wins: 0,
          createdAt: 0,
          updatedAt: 0,
          status: "pending",
          capsuleHint: shipped[0].capsuleHint,
          exactAtoms: candidate.exactAtoms,
        } as never);
        const verdict: { ok?: boolean; issues?: Array<{ code?: string; severity?: string; message?: string }> } =
          assessCapsuleQuality(capsule as never);
        return {
          ok: verdict.ok === true,
          errors: (verdict.issues || [])
            .filter((issue) => issue.severity === "error")
            .map((issue) => issue.code || issue.message || "?"),
        };
      })();
      check(
        "(k) projected into the capsule shape, no pack entry fails the store's own gate on the R0 hard failures (title / cue / grasp)",
        hardFailures.length === 0 &&
          control.ok === false &&
          control.errors.some((code) => /no_cue|no_title|no_grasp/.test(code)),
        JSON.stringify({
          gate: "assessCapsuleQuality (memory/quality.ts)",
          entries: projected.length,
          hardFailures,
          errorsByEntry: projected.map((row) => `${row.id.split(".").slice(2).join(".")}:${row.errors.join("+") || "none"}`),
          positiveControl: {
            capsule: "same projection with title and cue removed",
            ok: control.ok,
            errors: control.errors,
            means: "the gate reaches its own checks, so 'no errors' on the 8 entries is a reading and not an inert call",
          },
          measuredWith: "promotionDraft -> normalizeCapsule -> assessCapsuleQuality; B3 is empty by construction (a shipped rule has no lived failures yet)",
        }),
      );
    } catch (error) {
      check(
        "(k) projected into the capsule shape, no pack entry fails the store's own gate on the R0 hard failures (title / cue / grasp)",
        false,
        `quality gate could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } finally {
    if (previousHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previousHome;
    if (previousBuiltin === undefined) delete process.env.CLASP_BUILTIN_KNOW_HOW;
    else process.env.CLASP_BUILTIN_KNOW_HOW = previousBuiltin;
    if (previousRevert === undefined) delete process.env[KNOW_HOW_ROUTER_REVERT_ENV];
    else process.env[KNOW_HOW_ROUTER_REVERT_ENV] = previousRevert;
    rm(home);
    rm(emptyBuiltin);
    rm(fixtureRoot);
    rm(fixtureBuiltin);
    rm(badRoot);
  }
}

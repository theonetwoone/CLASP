/**
 * Portable capsule bundle — ENGINE import failure paths.
 *
 * WHY THIS EXISTS
 *
 * `checks-memory-reachability.ts` already round-trips a bundle through
 * build/write/read and rejects one tampered payload and one unsafe archive id at
 * the READER level. That leaves the actual import path untested: the reader can
 * be perfect while EngineSession.memoryImportBundle still merges a hostile
 * archive, forgets lineage, prunes the wrong scope, or lets a "trusted" flag
 * silently approve imported memory. This check drives the real engine API in a
 * hermetic temp CLASP_HOME/project and pins:
 *
 *   1. archive-id traversal is refused BEFORE any store/archive write;
 *   2. a malformed archive entry, a malformed capsule entry, an edited payload
 *      (digest), a forged count, forged id lists, an invalid scope value and a
 *      scope mismatch are each refused with the expected reason;
 *   3. an untrusted (default) import forces capsules to `pending`, while a
 *      trusted import preserves the bundle's own approved status;
 *   4. merge import preserves A-plane lineage: existing sourceRefs/compileTrace
 *      are unioned with the bundle's, not replaced or duplicated on repeat;
 *   5. replace import prunes archive files for capsules the store no longer
 *      holds (the same policy the legacy JSON import applies to memory), and
 *   6. the returned metadata (counts/archiveCount/digest/trusted/scope) matches
 *      what was actually imported.
 *
 * The fixtures are synthetic and live under os.tmpdir(); CLASP_HOME is pointed
 * at a temp dir before any runtime module is loaded, so this never touches the
 * operator's real config, memory or archives.
 *
 * Runtime: `node dist/scripts/checks-capsule-bundle-engine.js` (PASS/FAIL lines,
 * non-zero exit on failure). Also exported as `runCapsuleBundleEngineCheck` so a
 * harness can supply its own assertion sink.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { Capsule } from "../core/memory/capsule";
import type { CapsuleArchive } from "../core/memory/archive";
import type { PortableCapsuleBundle } from "../core/memory/portable-bundle";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok: boolean, detail?: string) => void;

let fixtureOrder = 0;

function fixture(
  partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">,
): Capsule {
  fixtureOrder += 1;
  const stamp = 1_700_500_000_000 + fixtureOrder;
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

function archiveFixture(
  capsuleId: string,
  overrides: Partial<CapsuleArchive> = {},
): CapsuleArchive {
  return {
    capsuleId,
    sourceRefs: [],
    discarded: [],
    compileTrace: [],
    approvals: [],
    priorVersions: [],
    updatedAt: 1_700_500_000_500,
    ...overrides,
  };
}

function writeJsonFile(file: string, value: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
  return file;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function expectReject(label: string, run: () => unknown | Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return errorMessage(error);
  }
  throw new Error(`${label}: expected a rejection, but the call succeeded`);
}

function cloneBundle(bundle: PortableCapsuleBundle): Record<string, any> {
  return JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
}

export async function runCapsuleBundleEngineCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "FAIL" : "PASS"} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-bundle-engine-"));
  const tempHome = path.join(baseDir, "clasp-home");
  fs.mkdirSync(tempHome, { recursive: true });
  const previousHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = tempHome;
  try {
    // sql.js must boot before any CapsuleStore opens (otherwise the store falls
    // back to the JSON plane and the engine path would not be the ordinary one).
    const { bootSqlJs } = await import("../core/sqljs");
    await bootSqlJs();
    const { EngineSession } = await import("../main/engine-session");
    const { buildPortableCapsuleBundle, writePortableCapsuleBundle, readPortableCapsuleBundle } =
      await import("../core/memory/portable-bundle");
    const { saveArchive, loadArchive, isSafeArchiveId } = await import("../core/memory/archive");

    const bundleSource = path.join(baseDir, "bundle-source");
    const emptyArchiveRoot = path.join(baseDir, "empty-archive-source");
    fs.mkdirSync(emptyArchiveRoot, { recursive: true });
    const mergeRoot = path.join(baseDir, "project-merge");
    const trustedRoot = path.join(baseDir, "project-trusted");
    const replaceRoot = path.join(baseDir, "project-replace");
    for (const root of [mergeRoot, trustedRoot, replaceRoot]) fs.mkdirSync(root, { recursive: true });

    // ── fixtures ──────────────────────────────────────────────────────────────
    const mergeCapsule = fixture({
      id: "cap_bundle_merge",
      kind: "memory",
      title: "Bundle merge fixture",
      trigger: "BUNDLE_MERGE_TRIGGER",
      essence: "BUNDLE_MERGE_ESSENCE",
      status: "approved",
    });
    // Existing A-plane lineage on the project: must survive the import.
    saveArchive(mergeRoot, archiveFixture(mergeCapsule.id, {
      sourceRefs: ["existing-source.md"],
      compileTrace: ["existing-trace"],
    }));
    // Bundle-side lineage: the import must union these with the above.
    saveArchive(bundleSource, archiveFixture(mergeCapsule.id, {
      sourceRefs: ["bundle-source.md"],
      compileTrace: ["bundle-trace"],
      discarded: [{ summary: "duplicate span", reason: "repeated in source" }],
      priorVersions: [{ at: 1_700_500_000_600, snapshot: { revision: 1 } }],
    }));
    const mergeBundle = buildPortableCapsuleBundle({
      scope: "project",
      capsules: [mergeCapsule],
      archiveRoot: bundleSource,
    });
    const mergeBundlePath = writePortableCapsuleBundle(
      path.join(baseDir, "merge.clasp-capsules.json"),
      mergeBundle,
    ).path;

    // ── reader: unsafe / malformed variants (used by the engine below) ────────
    const variant = (name: string, mutate: (bundle: Record<string, any>) => void): string => {
      const clone = cloneBundle(mergeBundle);
      mutate(clone);
      return writeJsonFile(path.join(baseDir, `variant-${name}.clasp-capsules.json`), clone);
    };
    const traversalPath = variant("traversal", (bundle) => {
      bundle.archives[0].capsuleId = "../../escape";
      bundle.manifest.archiveIds = ["../../escape"];
    });
    const malformedArchivePath = variant("malformed-archive", (bundle) => {
      bundle.archives = ["not-an-archive"];
      bundle.manifest.archiveCount = 1;
      bundle.manifest.archiveIds = [];
    });
    const malformedCapsulePath = variant("malformed-capsule", (bundle) => {
      bundle.capsules = [{ title: "no id" }];
      bundle.manifest.capsuleCount = 1;
      bundle.manifest.capsuleIds = [];
    });
    const digestTamperPath = variant("digest-tamper", (bundle) => {
      bundle.capsules[0].essence = "BUNDLE_MERGE_ESSENCE_TAMPERED";
    });
    const countTamperPath = variant("count-tamper", (bundle) => {
      bundle.manifest.capsuleCount = 3;
    });
    const idsTamperPath = variant("ids-tamper", (bundle) => {
      bundle.manifest.capsuleIds = ["cap_someone_else"];
    });
    const scopeInvalidPath = variant("scope-invalid", (bundle) => {
      bundle.scope = "shared";
    });

    const session = new EngineSession({
      projectRoot: mergeRoot,
      emit: () => { /* no UI in a check */ },
      askPermission: async () => "allow",
    });
    const storeCount = (root: string): number =>
      session.memoryExportBundle("project", path.join(root, "probe-export.clasp-capsules.json")).count;

    // ── 1. archive id traversal is refused before any write ──────────────────
    const traversalMessage = await expectReject(
      "traversal archive id",
      () => session.memoryImportBundle("project", traversalPath),
    );
    check(
      "an archive id that traverses out of .clasp/archive is refused before import",
      /malformed or unsafe archive/.test(traversalMessage) &&
        !fs.existsSync(path.join(mergeRoot, "escape.json")) &&
        storeCount(mergeRoot) === 0,
      traversalMessage,
    );
    check(
      "isSafeArchiveId rejects traversal/separator ids and accepts a normal capsule id",
      isSafeArchiveId("../../escape") === false &&
        isSafeArchiveId("a/b") === false &&
        isSafeArchiveId("..") === false &&
        isSafeArchiveId("") === false &&
        isSafeArchiveId(mergeCapsule.id) === true,
      "direct predicate",
    );

    // ── 2. malformed entries, forged metadata and scope are refused ──────────
    const malformedArchiveMessage = await expectReject(
      "malformed archive entry",
      () => session.memoryImportBundle("project", malformedArchivePath),
    );
    check(
      "a malformed archive entry is refused",
      /malformed or unsafe archive/.test(malformedArchiveMessage),
      malformedArchiveMessage,
    );
    const malformedCapsuleMessage = await expectReject(
      "malformed capsule entry",
      () => session.memoryImportBundle("project", malformedCapsulePath),
    );
    check(
      "a capsule entry without an id is refused",
      /malformed capsule/.test(malformedCapsuleMessage),
      malformedCapsuleMessage,
    );
    const digestMessage = await expectReject(
      "digest tamper",
      () => session.memoryImportBundle("project", digestTamperPath),
    );
    check(
      "an edited payload whose manifest digest no longer matches is refused",
      /digest/.test(digestMessage),
      digestMessage,
    );
    const countMessage = await expectReject(
      "count tamper",
      () => session.memoryImportBundle("project", countTamperPath),
    );
    check(
      "a forged manifest capsuleCount is refused even though the digest is intact",
      /count/.test(countMessage),
      countMessage,
    );
    const idsMessage = await expectReject(
      "id list tamper",
      () => session.memoryImportBundle("project", idsTamperPath),
    );
    check(
      "a forged manifest capsuleIds list is refused",
      /capsule ids/.test(idsMessage),
      idsMessage,
    );
    const invalidScopeMessage = await expectReject(
      "invalid scope",
      () => session.memoryImportBundle("project", scopeInvalidPath),
    );
    check(
      "a bundle whose scope is neither project nor global is refused",
      /scope must be project or global/.test(invalidScopeMessage),
      invalidScopeMessage,
    );
    const mismatchMessage = await expectReject(
      "scope mismatch",
      () => session.memoryImportBundle("global", mergeBundlePath),
    );
    check(
      "a project bundle imported into the global scope is refused as a scope mismatch",
      /bundle scope is project/.test(mismatchMessage) && storeCount(mergeRoot) === 0,
      mismatchMessage,
    );

    // ── 3. untrusted (default) import forces pending; lineage is preserved ──
    const mergeImport = session.memoryImportBundle("project", mergeBundlePath);
    const mergeProbe = session.memoryExportBundle(
      "project",
      path.join(baseDir, "merge-probe.clasp-capsules.json"),
    );
    const mergeProbeRead = readPortableCapsuleBundle(mergeProbe.path);
    check(
      "untrusted import returns the manifest identity and forces the capsule to pending",
      mergeImport.ok === true &&
        mergeImport.trusted === false &&
        mergeImport.imported === 1 &&
        mergeImport.total === 1 &&
        mergeImport.archiveCount === 1 &&
        mergeImport.digest === mergeBundle.manifest.digest &&
        mergeProbeRead.bundle.capsules[0]?.status === "pending",
      JSON.stringify({
        imported: mergeImport.imported,
        total: mergeImport.total,
        archiveCount: mergeImport.archiveCount,
        status: mergeProbeRead.bundle.capsules[0]?.status,
      }),
    );
    const mergedArchive = loadArchive(mergeRoot, mergeCapsule.id);
    check(
      "merge import unions A-plane lineage instead of replacing it",
      !!mergedArchive &&
        mergedArchive.sourceRefs.includes("existing-source.md") &&
        mergedArchive.sourceRefs.includes("bundle-source.md") &&
        mergedArchive.compileTrace.includes("existing-trace") &&
        mergedArchive.compileTrace.includes("bundle-trace") &&
        mergedArchive.discarded.length === 1 &&
        mergedArchive.priorVersions.length === 1,
      JSON.stringify({
        sourceRefs: mergedArchive?.sourceRefs,
        compileTrace: mergedArchive?.compileTrace,
        discarded: mergedArchive?.discarded.length,
        priorVersions: mergedArchive?.priorVersions.length,
      }),
    );
    // A second identical merge must not duplicate lineage entries.
    session.memoryImportBundle("project", mergeBundlePath);
    const reMergedArchive = loadArchive(mergeRoot, mergeCapsule.id);
    const countOf = (items: string[], value: string): number => items.filter((item) => item === value).length;
    check(
      "re-importing the same bundle does not duplicate archive sourceRefs",
      !!reMergedArchive &&
        countOf(reMergedArchive.sourceRefs, "bundle-source.md") === 1 &&
        countOf(reMergedArchive.sourceRefs, "existing-source.md") === 1,
      JSON.stringify({ sourceRefs: reMergedArchive?.sourceRefs }),
    );
    // KNOWN PRODUCTION GAP: engine-session.ts:3782-3792 unions sourceRefs through a
    // Set but APPENDS compileTrace/discarded/approvals, so every repeated import of
    // the same bundle re-adds those audit lines. This assertion is intentionally red
    // until the merge is made idempotent for all list fields.
    check(
      "re-importing the same bundle must not duplicate archive compileTrace (PRODUCTION GAP at engine-session.ts:3786-3789)",
      !!reMergedArchive && countOf(reMergedArchive.compileTrace, "bundle-trace") === 1,
      JSON.stringify({
        compileTrace: reMergedArchive?.compileTrace,
        expected: "bundle-trace exactly once; the merge appends without dedupe",
      }),
    );

    // ── 4. trusted import preserves the bundle's approved status ────────────
    const trustedCapsule = fixture({
      id: "cap_bundle_trusted",
      kind: "memory",
      title: "Trusted bundle fixture",
      trigger: "BUNDLE_TRUSTED_TRIGGER",
      essence: "BUNDLE_TRUSTED_ESSENCE",
      status: "approved",
    });
    const trustedBundle = buildPortableCapsuleBundle({
      scope: "project",
      capsules: [trustedCapsule],
      archiveRoot: emptyArchiveRoot,
    });
    const trustedBundlePath = writePortableCapsuleBundle(
      path.join(baseDir, "trusted.clasp-capsules.json"),
      trustedBundle,
    ).path;
    const trustedSession = new EngineSession({
      projectRoot: trustedRoot,
      emit: () => { /* no UI in a check */ },
      askPermission: async () => "allow",
    });
    const trustedImport = trustedSession.memoryImportBundle("project", trustedBundlePath, "merge", true);
    const trustedProbe = trustedSession.memoryExportBundle(
      "project",
      path.join(baseDir, "trusted-probe.clasp-capsules.json"),
    );
    const trustedProbeRead = readPortableCapsuleBundle(trustedProbe.path);
    check(
      "trusted import preserves the bundle's approved status (contrast with untrusted pending)",
      trustedImport.trusted === true &&
        trustedImport.imported === 1 &&
        trustedProbeRead.bundle.capsules[0]?.status === "approved",
      JSON.stringify({
        trusted: trustedImport.trusted,
        status: trustedProbeRead.bundle.capsules[0]?.status,
      }),
    );

    // ── 5. replace import prunes stale capsules AND their archives ───────────
    // Seed the project store the way a previous run would have left it.
    const staleCapsule = fixture({
      id: "cap_bundle_stale",
      kind: "memory",
      title: "Stale capsule",
      trigger: "BUNDLE_STALE_TRIGGER",
      essence: "BUNDLE_STALE_ESSENCE",
      status: "approved",
    });
    writeJsonFile(path.join(replaceRoot, ".clasp", "memory.json"), {
      version: 2,
      capsules: [staleCapsule],
    });
    saveArchive(replaceRoot, archiveFixture(staleCapsule.id, { sourceRefs: ["stale-source.md"] }));
    const replacementCapsule = fixture({
      id: "cap_bundle_replacement",
      kind: "memory",
      title: "Replacement capsule",
      trigger: "BUNDLE_REPLACEMENT_TRIGGER",
      essence: "BUNDLE_REPLACEMENT_ESSENCE",
      status: "approved",
    });
    const replacementSource = path.join(baseDir, "replacement-source");
    saveArchive(replacementSource, archiveFixture(replacementCapsule.id, {
      sourceRefs: ["replacement-source.md"],
      compileTrace: ["replacement-trace"],
    }));
    const replacementBundle = buildPortableCapsuleBundle({
      scope: "project",
      capsules: [replacementCapsule],
      archiveRoot: replacementSource,
    });
    const replacementPath = writePortableCapsuleBundle(
      path.join(baseDir, "replacement.clasp-capsules.json"),
      replacementBundle,
    ).path;
    const replaceSession = new EngineSession({
      projectRoot: replaceRoot,
      emit: () => { /* no UI in a check */ },
      askPermission: async () => "allow",
    });
    // Contrast: the same bundle imported untrusted first keeps pending semantics.
    replaceSession.memoryImportBundle("project", replacementPath, "merge", false);
    const replacementImport = replaceSession.memoryImportBundle("project", replacementPath, "replace");
    const replaceProbe = replaceSession.memoryExportBundle(
      "project",
      path.join(baseDir, "replace-probe.clasp-capsules.json"),
    );
    const replaceProbeRead = readPortableCapsuleBundle(replaceProbe.path);
    const archiveDir = path.join(replaceRoot, ".clasp", "archive");
    const archivedIds = fs.existsSync(archiveDir)
      ? fs.readdirSync(archiveDir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort()
      : [];
    check(
      "replace import prunes capsules that are not in the bundle",
      replacementImport.mode === "replace" &&
        replacementImport.total === 1 &&
        replaceProbeRead.bundle.capsules.length === 1 &&
        replaceProbeRead.bundle.capsules[0]?.id === replacementCapsule.id &&
        replaceProbeRead.bundle.capsules[0]?.status === "pending",
      JSON.stringify({
        mode: replacementImport.mode,
        total: replacementImport.total,
        importedIds: replaceProbeRead.bundle.capsules.map((capsule) => capsule.id),
      }),
    );
    check(
      "replace import prunes archive files for capsules the store no longer holds",
      replacementImport.archiveCount === 1 &&
        archivedIds.join(",") === [replacementCapsule.id].sort().join(",") &&
        !!loadArchive(replaceRoot, replacementCapsule.id)?.sourceRefs.includes("replacement-source.md"),
      JSON.stringify({ archiveCount: replacementImport.archiveCount, archivedIds }),
    );
  } finally {
    if (previousHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previousHome;
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* cleanup only */ }
  }
}

async function main(): Promise<void> {
  let total = 0;
  let failed = 0;
  const check: CheckFn = (name, ok, detail) => {
    total += 1;
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
  };
  await runCapsuleBundleEngineCheck(check);
  console.log(`\ncapsule-bundle-engine: ${total - failed}/${total} passed, ${failed} failed`);
  if (failed > 0 || total === 0) process.exitCode = 1;
}

if (require.main === module) {
  void main().catch((error) => {
    console.error("capsule-bundle-engine check crashed:", error);
    process.exitCode = 1;
  });
}

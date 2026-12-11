// Memory row integrity — what happens to a persisted capsule row the loader cannot read.
//
// The SQLite loader used to swallow such a row (`catch { /* skip bad row */ }`),
// and the next `save()` rewrites the whole table from the in-memory map
// (`persistSqlite`: DELETE FROM capsules + re-insert), so one unparseable row was
// permanently erased by an ordinary end-of-run recordUse — with no log, no error
// and nothing in the load-time repair report. The JSON path already refuses to
// overwrite damage like this (load() → repairModeError, save() throws); the
// SQLite path silently lost data.
//
// These checks build real SQLite stores with real damage and assert the fix from
// the outside: the healthy capsules still load, the damage is reported, and the
// raw payloads are quarantined to disk byte-identically before any persist can
// erase them — and stay there afterwards.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Capsule } from "../core/memory/capsule";
import { CapsuleStore } from "../core/memory/store";
import { bootSqlJs, getSqlJsSync } from "../core/sqljs";

/** Local declaration on purpose — no import from smoke4 or smoke. */
type CheckReporter = (name: string, ok?: boolean, detail?: string) => void;

/** Payload text that is not JSON at all. */
const NOT_JSON_PAYLOAD = '{"id":"cap_broken_json","title":"truncated';
/** Valid JSON whose `id` is a number, so it cannot be a capsule. */
const NUMERIC_ID_PAYLOAD = JSON.stringify({
  id: 90210,
  kind: "skill",
  title: "Numeric id row",
  status: "approved",
});

interface CaseOutcome {
  failures: string[];
  notes: string[];
}

function fixtureCapsule(id: string, title: string): Capsule {
  const now = Date.now();
  return {
    id,
    kind: "skill",
    title,
    trigger: `When the memory row integrity fixture says ${title} applies`,
    essence: `Prefer ${title} — decide from the observed store state, never from habit`,
    procedure: "1. Read the row.\n2. Apply the technique.\n3. Re-check.",
    context: "",
    experience: "",
    evidence: `sha256:${id} · fixture notes`,
    baseDependencies: [],
    relatedIds: [],
    confidence: 0.7,
    uses: 0,
    wins: 0,
    createdAt: now,
    updatedAt: now,
    status: "approved",
  };
}

function quarantineFilesIn(root: string): string[] {
  const dir = path.join(root, ".clasp");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^memory-rows-dropped-.*\.json$/.test(name))
    .map((name) => path.join(dir, name));
}

function listFilesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out.push(abs);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

interface QuarantineRecord {
  kind?: string;
  rows?: Array<{ rowid?: number | null; identity?: string; reason?: string; payload?: string }>;
}

function readQuarantine(file: string): QuarantineRecord {
  return JSON.parse(fs.readFileSync(file, "utf8")) as QuarantineRecord;
}

/** Two valid capsules, one non-JSON payload, one JSON payload with a numeric id. */
async function damagedStoreCase(check: CheckReporter, out: CaseOutcome): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-memory-row-integrity-"));
  try {
    await bootSqlJs();
    const seeded = new CapsuleStore(root);
    assert.equal(
      seeded.persistenceInfo().backend,
      "sqlite",
      "fixture must exercise the SQLite loader, not the JSON fallback",
    );
    seeded.upsert(fixtureCapsule("cap_valid_keep_1", "Ledger reconciliation"));
    seeded.upsert(fixtureCapsule("cap_valid_keep_2", "Statement balancing"));

    // Write the damage with the storage engine's own encoder so the fixture is a
    // real database file, not a hand-rolled one.
    const dbFile = seeded.persistenceInfo().sqlitePath;
    seeded.close();
    const SQL = getSqlJsSync();
    const db = new SQL.Database(fs.readFileSync(dbFile));
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO capsules (id, kind, title, status, payload, created_at, updated_at)
       VALUES (?, 'skill', '', 'approved', ?, ?, ?)`,
    );
    insert.run(["cap_broken_json", NOT_JSON_PAYLOAD, now, now]);
    insert.run(["cap_numeric_id", NUMERIC_ID_PAYLOAD, now, now]);
    insert.free();
    const control = db.exec("SELECT COUNT(*) FROM capsules");
    const damagedRowCount = Number(control[0]?.values[0]?.[0] ?? 0);
    fs.writeFileSync(dbFile, Buffer.from(db.export()));
    db.close();
    assert.equal(damagedRowCount, 4, "fixture must persist four rows: 2 valid + 2 damaged");

    // (a) load() must stay total: the healthy rows load and are listable.
    const loaded = new CapsuleStore(root);
    assert.equal(
      loaded.persistenceInfo().repairMode,
      undefined,
      "a damaged row must not put the store into read-only repair mode",
    );
    const ids = loaded
      .all()
      .map((capsule) => capsule.id)
      .sort();
    check(
      "two valid capsules still load and list while the damaged rows are set aside",
      ids.length === 2 && ids[0] === "cap_valid_keep_1" && ids[1] === "cap_valid_keep_2",
      JSON.stringify({ listed: ids, backend: loaded.persistenceInfo().backend }),
    );
    check(
      "a damaged row does not throw out of load() or brick the store",
      loaded.get("cap_valid_keep_1")?.title === "Ledger reconciliation" &&
        loaded.get("cap_valid_keep_2")?.title === "Statement balancing",
      JSON.stringify({ store: loaded.persistenceInfo() }),
    );

    // (b) the damage is reported through the existing repair surface.
    const report = loaded.lastRepairReport;
    const persistedRows = loaded.persistenceInfo().skippedRows;
    check(
      "unparseable rows are counted in the load-time repair report",
      !!report && (report.skippedRows ?? 0) === 2,
      JSON.stringify({ report }),
    );
    check(
      "the repair report names each unreadable row and why it was set aside",
      !!report &&
        (report.skippedRowKeys ?? []).length === 2 &&
        (report.skippedRowDetail ?? []).length === 2 &&
        // The non-JSON row has no readable id, so its honest identity is where it
        // sat; its raw bytes (id included) travel with the report and quarantine.
        (report.skippedRowKeys ?? []).some((key) => /^rowid:\d+$/.test(key)) &&
        // The numeric-id row is named by the id a human would search for.
        (report.skippedRowKeys ?? []).includes("90210") &&
        (report.skippedRowDetail ?? []).every(
          (row) => row.rowid !== null && row.payload.length > 0 && row.identity.length > 0,
        ) &&
        (report.skippedRowDetail ?? []).some(
          (row) => row.reason === "payload-not-json" && row.payload === NOT_JSON_PAYLOAD,
        ) &&
        (report.skippedRowDetail ?? []).some(
          (row) => row.reason === "id-not-string" && row.payload === NUMERIC_ID_PAYLOAD,
        ),
      JSON.stringify({ keys: report?.skippedRowKeys, detail: report?.skippedRowDetail }),
    );
    check(
      "persistenceInfo reports the same count, so a caller that only reads status still sees it",
      persistedRows === 2,
      JSON.stringify({ skippedRows: persistedRows, info: loaded.persistenceInfo() }),
    );
    check(
      "the rows are kept in memory as evidence instead of being discarded",
      loaded.skippedMemoryRows().length === 2 &&
        loaded.skippedMemoryRows().some((row) => row.payload === NOT_JSON_PAYLOAD) &&
        loaded.skippedMemoryRows().some((row) => row.payload === NUMERIC_ID_PAYLOAD),
      JSON.stringify({ kept: loaded.skippedMemoryRows().map((row) => row.identity) }),
    );

    // (c) the raw payloads are quarantined byte-identically. A missing file must
    // fail the checks below rather than throw: throwing here would abandon the
    // cases that follow and hide how much of the behaviour actually broke.
    const found = quarantineFilesIn(root);
    check(
      "a quarantine file is written under .clasp for the dropped rows",
      found.length === 1 && /memory-rows-dropped-.*\.json$/.test(path.basename(found[0] ?? "")),
      JSON.stringify({ files: found.map((file) => path.relative(root, file)) }),
    );
    const quarantineFile = found[0] ?? "";
    const rawQuarantine = quarantineFile ? fs.readFileSync(quarantineFile, "utf8") : "";
    const quarantine: QuarantineRecord = rawQuarantine ? readQuarantine(quarantineFile) : {};
    const quarantinedPayloads = (quarantine.rows ?? []).map((row) => String(row.payload ?? ""));
    check(
      "the quarantine file holds both corrupt payloads byte-identically, with the reason",
      quarantinedPayloads.includes(NOT_JSON_PAYLOAD) &&
        quarantinedPayloads.includes(NUMERIC_ID_PAYLOAD) &&
        (quarantine.rows ?? []).some(
          (row) => row.payload === NOT_JSON_PAYLOAD && row.reason === "payload-not-json",
        ) &&
        (quarantine.rows ?? []).some(
          (row) => row.payload === NUMERIC_ID_PAYLOAD && row.reason === "id-not-string",
        ),
      JSON.stringify({
        file: quarantineFile ? path.basename(quarantineFile) : "(none)",
        reasons: (quarantine.rows ?? []).map((row) => `${row.identity}:${row.reason}`),
      }),
    );
    check(
      "the store publishes the quarantine path it wrote",
      quarantineFile !== "" && loaded.persistenceInfo().quarantineFile === quarantineFile,
      JSON.stringify({
        published: loaded.persistenceInfo().quarantineFile ?? null,
        actual: quarantineFile || null,
      }),
    );

    // (d) a later mutation + save erases neither the rows nor the quarantine.
    // putById writes by id without creating a revision, so the store still holds
    // exactly the two healthy capsules after the save.
    loaded.putById({
      ...fixtureCapsule("cap_valid_keep_1", "Ledger reconciliation (revised)"),
      createdAt: loaded.get("cap_valid_keep_1")?.createdAt ?? now,
    });
    loaded.recordUse(["cap_valid_keep_2"]);
    const afterQuarantine = quarantineFile ? readQuarantine(quarantineFile) : {};
    check(
      "after a mutation and save the quarantine file still holds the corrupt payloads",
      quarantineFile !== "" &&
        fs.readFileSync(quarantineFile, "utf8") === rawQuarantine &&
        (afterQuarantine.rows ?? []).some((row) => row.payload === NOT_JSON_PAYLOAD) &&
        (afterQuarantine.rows ?? []).some((row) => row.payload === NUMERIC_ID_PAYLOAD),
      JSON.stringify({
        bytes: quarantineFile ? fs.statSync(quarantineFile).size : 0,
        before: rawQuarantine.length,
      }),
    );
    loaded.close();

    // The damage survives the save (§4c): a persist rewrites the table from the in-memory map,
    // and the rows this loader could not read are written back byte-identically instead of being
    // erased by that rewrite. The old contract here was the opposite — "quarantine is the only
    // copy left" — which made the first save quietly destroy unknown meaning.
    const afterSave = new CapsuleStore(root);
    const survivingIds = afterSave
      .all()
      .map((capsule) => capsule.id)
      .sort();
    const stillSkipped = afterSave.skippedMemoryRows();
    check(
      "a save re-inserts the unreadable rows verbatim, so the quarantine is a copy and not the only one",
      survivingIds.length === 2 &&
        stillSkipped.length === 2 &&
        stillSkipped.some((row) => row.payload === NOT_JSON_PAYLOAD && row.reason === "payload-not-json") &&
        stillSkipped.some((row) => row.payload === NUMERIC_ID_PAYLOAD && row.reason === "id-not-string"),
      JSON.stringify({
        surviving: survivingIds,
        skippedAfterReload: stillSkipped.map((row) => `${row.identity}:${row.reason}`),
        quarantines: quarantineFilesIn(root).length,
      }),
    );
    afterSave.close();
    const reloadQuarantine = new CapsuleStore(root);
    check(
      "a later load reuses the quarantine file for the same rows instead of burying them in copies",
      reloadQuarantine.persistenceInfo().quarantineFile === quarantineFile &&
        quarantineFilesIn(root).length === 1,
      JSON.stringify({
        published: reloadQuarantine.persistenceInfo().quarantineFile
          ? path.basename(reloadQuarantine.persistenceInfo().quarantineFile as string)
          : null,
        first: path.basename(quarantineFile),
        quarantines: quarantineFilesIn(root).length,
      }),
    );
    reloadQuarantine.close();
    out.notes.push(`quarantine: ${path.relative(root, quarantineFile)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * THE TWO PLANES, AND WHICH ONE IS THE RECORD (§4c, acceptance (a): json write, then reopen).
 *
 * `new CapsuleStore(root, {file})` is a real JSON-only store, so a memory written that way is a
 * memory. Reading the same root through the default path used to return whatever SQLite held —
 * the newer record was on disk and silently ignored. The mtimes now decide, the decision is
 * reported, and the stale plane is brought forward.
 */
async function planeDivergenceCase(check: CheckReporter, out: CaseOutcome): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-memory-planes-"));
  try {
    await bootSqlJs();
    const jsonFile = new CapsuleStore(root).persistenceInfo().jsonPath;
    const seeded = new CapsuleStore(root);
    seeded.upsert(fixtureCapsule("cap_plane_old", "Older sqLite record"));
    seeded.close();
    // The JSON plane is written AFTER, so it is the newer record on disk.
    const later = Date.now() / 1000 + 5;
    const jsonOnly = new CapsuleStore(root, { file: jsonFile });
    jsonOnly.upsert(fixtureCapsule("cap_plane_new", "Newer json record"));
    jsonOnly.close();
    fs.utimesSync(jsonFile, later, later);

    const reopened = new CapsuleStore(root);
    const ids = reopened.all().map((capsule) => capsule.id).sort();
    const divergence = reopened.persistenceInfo().planeDivergence;
    check(
      "a newer json plane is the record a default open loads, and the choice is reported",
      ids.includes("cap_plane_new") &&
        !ids.includes("cap_plane_old") &&
        divergence?.chosen === "json" &&
        divergence?.jsonNewer === true,
      JSON.stringify({ ids, divergence, backend: reopened.persistenceInfo().backend }),
    );
    reopened.close();

    const again = new CapsuleStore(root);
    const againIds = again.all().map((capsule) => capsule.id).sort();
    check(
      "reconciling is not a migration: the newer record stays live, the json plane stays on disk, and no row is duplicated",
      againIds.join(",") === "cap_plane_new" && fs.existsSync(jsonFile) && againIds.length === 1,
      JSON.stringify({ ids: againIds, jsonStillOnDisk: fs.existsSync(jsonFile) }),
    );
    again.close();
    out.notes.push("plane divergence: json won and sqlite was brought forward");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A store with no damage: nothing to report, no quarantine file. */
async function cleanStoreCase(check: CheckReporter, out: CaseOutcome): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-memory-row-clean-"));
  try {
    await bootSqlJs();
    const seeded = new CapsuleStore(root);
    seeded.upsert(fixtureCapsule("cap_clean_1", "Clean technique one"));
    seeded.upsert(fixtureCapsule("cap_clean_2", "Clean technique two"));
    seeded.close();

    const clean = new CapsuleStore(root);
    const report = clean.lastRepairReport;
    const files = listFilesUnder(root);
    check(
      "a store with no damage reports nothing and writes no quarantine file",
      report === null &&
        clean.persistenceInfo().skippedRows === undefined &&
        clean.persistenceInfo().quarantineFile === undefined &&
        quarantineFilesIn(root).length === 0 &&
        !files.some((file) => /memory-rows-dropped/.test(file)),
      JSON.stringify({
        report,
        info: clean.persistenceInfo(),
        files: files.map((file) => path.relative(root, file)),
      }),
    );
    check(
      "the clean store still loads both capsules",
      clean.all().length === 2 && clean.get("cap_clean_2")?.title === "Clean technique two",
      JSON.stringify({ ids: clean.all().map((capsule) => capsule.id) }),
    );
    clean.close();
    out.notes.push("clean case: no damage reported");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Standalone entry point. The wired smoke suite passes its own reporter; the
 * prototype runner passes one that records failures and exits non-zero.
 */
export async function runMemoryRowIntegrityCheck(checkFn: CheckReporter): Promise<void> {
  const out: CaseOutcome = { failures: [], notes: [] };
  const check: CheckReporter = (name, ok = true, detail) => {
    if (!ok) out.failures.push(name);
    checkFn(name, ok, detail);
  };
  try {
    await damagedStoreCase(check, out);
    await cleanStoreCase(check, out);
    await planeDivergenceCase(check, out);
  } catch (error) {
    // A thrown fixture/assertion error is itself a failed check: a runner must
    // never read "no output" as green.
    const message = error instanceof Error ? `${error.message}` : String(error);
    check("memory row integrity check ran without throwing", false, message);
  }
  if (out.notes.length) console.log(`memory-row-integrity notes: ${out.notes.join(" · ")}`);
  if (out.failures.length) {
    console.error(
      `memory-row-integrity FAILED (${out.failures.length}): ${out.failures.join(" | ")}`,
    );
  }
}

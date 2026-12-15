// CapsuleStore — holographic capsule memory.
// Primary persistence: SQLite (.clasp/memory.sqlite or ~/.clasp/memory.sqlite).
// JSON (memory.json) is the interchange format for export / import / legacy migrate.
// Explicit opts.file keeps JSON-only (smokes / overrides). Semantic duplicate
// decisions happen in the review layer; storage upserts only an exact id.
// Permanence gate: pending → approved | rejected.
// MergedCapsuleStore serves project + global (project ids win on collision).

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Database } from "sql.js";
import { claspHome } from "../paths";
import { getSqlJsSync, isSqlJsReady } from "../sqljs";
import { appendArchiveLineage } from "./archive";
import { eligibleGold, receiptSupport } from "./reconstruction-receipt";
import { assessCapsuleApprovalClaims, stampClaimOrigins } from "./claim-integrity";
import type { CapsuleRef, SourceRelation } from "../kernel/contracts";
import { capsuleEndpointHash, capsulePlaneContent } from "./capsule-planes";
import {
  Capsule,
  CapsuleStatus,
  LAYER_KEYS,
  capsuleStatus,
  newCapsuleId,
  normalizeCapsule,
} from "./capsule";
import { isCorruptEnactText } from "./schemas";
import { repairCorruptCapsules, type CorruptRepairReport } from "./repair-corrupt";
import {
  projectCoalitionView,
  reconcileCrossScopeCoalitions,
  repairCoalitionGraph,
  type CrossScopeCoalitionReport,
} from "./repair-graph";

const WIN_CONFIDENCE_NUDGE = 0.05;

export type CrossScopeRelation = "auto" | "related" | "same" | "complementary" | "conflicting" | "specializes" | "implements" | "constrains";

const CAPSULE_SCHEMA = `
CREATE TABLE IF NOT EXISTS clasp_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS capsules (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'approved',
  role TEXT,
  source_hash TEXT,
  confidence REAL NOT NULL DEFAULT 0.6,
  uses INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_capsules_status ON capsules(status);
CREATE INDEX IF NOT EXISTS idx_capsules_kind ON capsules(kind);
CREATE INDEX IF NOT EXISTS idx_capsules_source ON capsules(source_hash);
CREATE INDEX IF NOT EXISTS idx_capsules_title ON capsules(title);
CREATE INDEX IF NOT EXISTS idx_capsules_updated ON capsules(updated_at);
INSERT OR REPLACE INTO clasp_meta(key, value) VALUES ('schema_version', '2');
`;

export type MemoryScope = "project" | "global";
export type MemoryBackendKind = "sqlite" | "json";

/** Which of the two planes the last load took, when both existed and their mtimes disagreed. */
export interface PlaneDivergence {
  chosen: "json" | "sqlite";
  jsonMtime: string;
  sqliteMtime: string;
  jsonNewer: boolean;
}

export interface StoreFile {
  version: number;
  capsules: Capsule[];
}

/**
 * Why one persisted memory row could not become a capsule. A row that will not
 * parse (or whose id is not a string) is not a row that may be deleted: its
 * meaning is unknown to this loader, not known to be worthless, so the row is
 * kept as evidence and named in the load-time report.
 */
export type SkippedMemoryRowReason =
  | "payload-not-json"
  | "id-not-string"
  /**
   * Added for the legacy JSON interchange: the file parsed but yielded no
   * capsules, so nothing could be migrated. Reported instead of silently
   * renamed, because `for (const c of raw.capsules ?? [])` reads a bare array
   * as zero capsules and an empty import otherwise looks deliberate.
   */
  | "legacy-json-empty";

/** One persisted memory row that could not be loaded as a capsule. */
export interface SkippedMemoryRow {
  /** SQLite rowid when the row came from SQLite (identity inside this db file). */
  rowid: number | null;
  /** Synthetic key for reports: the payload's id when it had a string one. */
  identity: string;
  /** The stored payload string, byte-identical to what was read. */
  payload: string;
  reason: SkippedMemoryRowReason;
}

/** Load-time repair report, including rows that could not be loaded at all. */
export type MemoryLoadReport = CorruptRepairReport & {
  /**
   * How many persisted rows were unreadable this load. They remain on disk, and
   * their payloads are quarantined, until a human decides what they mean.
   */
  skippedRows?: number;
  /** Synthetic identities of the skipped rows, for reports and logs. */
  skippedRowKeys?: string[];
  /** The skipped rows themselves (raw payload preserved). */
  skippedRowDetail?: SkippedMemoryRow[];
};

export interface MemoryPersistenceInfo {
  backend: MemoryBackendKind;
  sqlitePath: string;
  jsonPath: string;
  capsuleCount: number;
  migratedFromJson?: boolean;
  repairMode?: { error: string };
  /** Rows this load could not read: kept on disk, never silently dropped. */
  skippedRows?: number;
  /** Quarantine file holding their raw payloads, when this load found damage. */
  quarantineFile?: string;
  /** Which plane this load took when both were on disk and their mtimes disagreed. */
  planeDivergence?: {
    chosen: "json" | "sqlite";
    jsonMtime: string;
    sqliteMtime: string;
    jsonNewer: boolean;
  };
}

export interface SearchHit {
  capsule: Capsule;
  score: number;
}

export type CoalitionReconcileSummary = Omit<
  CrossScopeCoalitionReport,
  "projectCapsules" | "globalCapsules"
>;

export type MemoryImportMode = "merge" | "replace";

function isSpineRole(capsule: Capsule): boolean {
  return capsule.role === "spine";
}

function isDepthRole(capsule: Capsule): boolean {
  return capsule.role === "depth" || capsule.role === "micro";
}

function defaultJsonPath(root: string, scope: MemoryScope): string {
  if (scope === "global") return path.join(root, "memory.json");
  return path.join(root, ".clasp", "memory.json");
}

function defaultSqlitePath(root: string, scope: MemoryScope): string {
  if (scope === "global") return path.join(root, "memory.sqlite");
  return path.join(root, ".clasp", "memory.sqlite");
}

function readStoreFile(file: string): Capsule[] {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as StoreFile;
  const loaded: Capsule[] = [];
  for (const c of raw.capsules ?? []) {
    if (c && typeof c.id === "string") loaded.push(c as Capsule);
  }
  return loaded;
}

function writeStoreFile(file: string, capsules: Capsule[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data: StoreFile = { version: 2, capsules };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/** Stable synthetic identity for a skipped row, used in reports and keys. */
function skippedRowIdentity(row: { rowid: number | null; payload: string }): string {
  try {
    const parsed = JSON.parse(row.payload) as { id?: unknown } | null;
    if (parsed && typeof parsed === "object" && parsed.id !== undefined && parsed.id !== null) {
      // A string id names the row; a non-string id is exactly why it was skipped,
      // and printing it is what makes that reason checkable by a human.
      const id = String(parsed.id).trim();
      if (id) return id;
    }
  } catch {
    /* unparseable is the reason the row was skipped */
  }
  // Nothing in the payload can name the row: its only identity is where it sat.
  return row.rowid === null ? "rowid:unknown" : `rowid:${row.rowid}`;
}

/**
 * Quarantine the raw payloads of rows that could not be loaded, BEFORE anything
 * can persist over them.
 *
 * `persistSqlite()` rewrites the whole table (`DELETE FROM capsules` plus
 * re-inserts) from the in-memory map, so a row the loader could not parse would
 * be erased permanently by the very next `save()` — an ordinary end-of-run
 * `recordUse` is enough. The raw text is therefore copied to disk first, with
 * the reason it was set aside, so a human can decide what it meant.
 *
 * `wx` (create-new-only) means an existing quarantine file can never be
 * overwritten; collisions get a suffixed name. Failure here is non-fatal: the
 * store must still load and serve, so the count and raw payloads stay available
 * in memory through the load report when the write fails.
 *
 * IDEMPOTENT BY CONTENT (§4c): since the rows are re-inserted on every persist, the same rows
 * are set aside on every load, and a fresh file per load would bury one corrupt row under a
 * pile of identical copies. When a quarantine file already holds exactly this payload set, its
 * path is reused: the bytes are preserved once, and the published path still names the copy
 * that holds them.
 */
function pinnedQuarantineFor(dir: string, rows: SkippedMemoryRow[]): string | null {
  const wanted = [...rows.map((row) => `${row.identity}\u0000${row.reason}\u0000${row.payload}`)].sort().join("\u0001");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^memory-rows-dropped-.*\.json$/.test(name));
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8")) as {
        rows?: Array<{ identity?: string; reason?: string; payload?: string }>;
      };
      const found = [...(record.rows || [])]
        .map((row) => `${String(row.identity || "")}\u0000${String(row.reason || "")}\u0000${String(row.payload || "")}`)
        .sort()
        .join("\u0001");
      if (found === wanted) return file;
    } catch {
      // An unreadable quarantine is not evidence about these rows: try the next one.
    }
  }
  return null;
}

function writeSkippedRowsQuarantine(
  dir: string,
  rows: SkippedMemoryRow[],
  source: { sqlitePath: string; jsonPath: string },
): string | null {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const already = pinnedQuarantineFor(dir, rows);
    if (already) return already;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let file = path.join(dir, `memory-rows-dropped-${stamp}.json`);
    for (let suffix = 1; fs.existsSync(file); suffix += 1) {
      file = path.join(dir, `memory-rows-dropped-${stamp}-${suffix}.json`);
    }
    const record = {
      kind: "clasp.memory.rows-dropped",
      droppedAt: new Date().toISOString(),
      sqlitePath: source.sqlitePath,
      jsonPath: source.jsonPath,
      note:
        "Rows in the memory store could not be read as capsules. They are kept on disk " +
        "(persist would otherwise rewrite the whole table) and copied here byte-identically.",
      rows: rows.map((row) => ({
        rowid: row.rowid,
        identity: row.identity,
        reason: row.reason,
        payload: row.payload,
      })),
    };
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    return file;
  } catch (error) {
    console.error(
      `[memory] could not quarantine ${rows.length} unreadable memory row(s): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/**
 * Fold unreadable rows into the load-time repair report the store already
 * publishes. Rows that never became capsules belong in the same report as
 * capsules that were repaired or demoted: all three are "what this load could
 * not take at face value", and the report is the store's only notice surface.
 */
function withSkippedRows(
  report: CorruptRepairReport,
  skipped: SkippedMemoryRow[],
): MemoryLoadReport | null {
  const repairedSomething =
    report.repaired > 0 || report.demoted > 0 || report.ids.length > 0;
  if (!skipped.length) return repairedSomething ? report : null;
  return {
    ...report,
    skippedRows: skipped.length,
    skippedRowKeys: skipped.map((row) => row.identity),
    skippedRowDetail: skipped.map((row) => ({ ...row })),
  };
}

export class CapsuleStore {
  private readonly jsonFile: string;
  private readonly sqliteFile: string;
  /** When true, never use SQLite (explicit opts.file for tests/overrides). */
  private readonly jsonOnly: boolean;
  private capsules = new Map<string, Capsule>();
  private db: Database | null = null;
  private migratedFromJson = false;
  /** A corrupt/unreadable canonical store is read-only until explicitly repaired. */
  private repairModeError: Error | null = null;
  /** Last load-time corrupt repair summary (empty if clean). */
  lastRepairReport: MemoryLoadReport | null = null;
  /** Rows this load could not read; kept in memory and quarantined on disk. */
  private skippedRows: SkippedMemoryRow[] = [];
  /**
   * Which plane the last load took, when BOTH existed and the mtimes disagreed. Reported rather
   * than implied: "the store loaded" and "the store loaded the newer of two records" differ.
   */
  private planeChoice?: PlaneDivergence;

  /**
   * Both planes on disk? Then their mtimes decide, and the older one being live is a fact the
   * caller gets to see. A second of slack absorbs filesystem timestamp granularity; below that
   * the two writes are not orderable and SQLite keeps its position as the live plane.
   */
  private planeDivergence(): PlaneDivergence | null {
    if (!fs.existsSync(this.sqliteFile) || !fs.existsSync(this.jsonFile)) return null;
    try {
      const jsonMtime = fs.statSync(this.jsonFile).mtimeMs;
      const sqliteMtime = fs.statSync(this.sqliteFile).mtimeMs;
      const jsonNewer = jsonMtime > sqliteMtime + 1_000;
      return {
        chosen: jsonNewer ? "json" : "sqlite",
        jsonMtime: new Date(jsonMtime).toISOString(),
        sqliteMtime: new Date(sqliteMtime).toISOString(),
        jsonNewer,
      };
    } catch {
      return null;
    }
  }
  /** Quarantine file written for those rows by the most recent load. */
  private quarantinePath: string | null = null;

  constructor(
    readonly root: string,
    opts?: { file?: string; scope?: MemoryScope; sqliteFile?: string },
  ) {
    this.scope = opts?.scope ?? "project";
    this.jsonOnly = !!opts?.file;
    this.jsonFile = opts?.file ?? defaultJsonPath(root, this.scope);
    this.sqliteFile =
      opts?.sqliteFile ??
      (this.jsonOnly
        ? this.jsonFile.replace(/\.json$/i, ".sqlite")
        : defaultSqlitePath(root, this.scope));
    this.load();
  }

  readonly scope: MemoryScope;

  persistenceInfo(): MemoryPersistenceInfo {
    return {
      backend: this.activeBackend(),
      sqlitePath: this.sqliteFile,
      jsonPath: this.jsonFile,
      capsuleCount: this.capsules.size,
      migratedFromJson: this.migratedFromJson || undefined,
      repairMode: this.repairModeError ? { error: this.repairModeError.message } : undefined,
      skippedRows: this.skippedRows.length || undefined,
      quarantineFile: this.quarantinePath ?? undefined,
      ...(this.planeChoice ? { planeDivergence: this.planeChoice } : {}),
    };
  }

  /**
   * Rows the most recent load could not turn into capsules. They are still on
   * disk and their payloads were quarantined, so this is a report — not a
   * deletion list.
   */
  skippedMemoryRows(): SkippedMemoryRow[] {
    return this.skippedRows.map((row) => ({ ...row }));
  }

  private activeBackend(): MemoryBackendKind {
    if (this.jsonOnly || !isSqlJsReady()) return "json";
    return "sqlite";
  }

  private openDb(): Database {
    if (this.db) return this.db;
    const SQL = getSqlJsSync();
    fs.mkdirSync(path.dirname(this.sqliteFile), { recursive: true });
    if (fs.existsSync(this.sqliteFile)) {
      this.db = new SQL.Database(fs.readFileSync(this.sqliteFile));
    } else {
      this.db = new SQL.Database();
    }
    this.db.exec(CAPSULE_SCHEMA);
    const schemaPath = path.join(path.dirname(this.sqliteFile), "memory.schema.sql");
    if (!fs.existsSync(schemaPath)) {
      try {
        fs.writeFileSync(schemaPath, CAPSULE_SCHEMA.trim() + "\n", "utf8");
      } catch {
        /* non-fatal */
      }
    }
    return this.db;
  }

  private loadCapsulesFromDb(db: Database): {
    capsules: Capsule[];
    skipped: SkippedMemoryRow[];
  } {
    const rows = db.exec("SELECT rowid, payload FROM capsules");
    const out: Capsule[] = [];
    const skipped: SkippedMemoryRow[] = [];
    if (!rows[0]) return { capsules: out, skipped };
    for (const values of rows[0].values) {
      const rawRowid = values[0];
      const rowid = typeof rawRowid === "number" ? rawRowid : null;
      // Byte-identical payload keeping: String(payload) never normalizes body text.
      const payload = String(values[1] ?? "");
      let reason: SkippedMemoryRowReason | null = null;
      let capsule: Capsule | null = null;
      try {
        const parsed = JSON.parse(payload) as Capsule | null;
        if (parsed && typeof parsed.id === "string") capsule = parsed;
        else reason = "id-not-string";
      } catch {
        reason = "payload-not-json";
      }
      if (capsule && !reason) {
        out.push(capsule);
        continue;
      }
      // Keep the unreadable row instead of discarding it. This method must stay
      // total — throwing here would be caught by load() and put the whole store
      // into read-only repair mode, bricking a user's entire memory over one bad
      // row — so the row is neither served nor dropped: the raw payload is held
      // in memory and named in the load report, and the caller quarantines it to
      // disk before any persist can rewrite the table from the in-memory map.
      // A row this loader cannot read is unknown meaning, not worthless meaning;
      // only the user can decide that, and only against the original bytes.
      skipped.push({
        rowid,
        identity: skippedRowIdentity({ rowid, payload }),
        payload,
        reason: reason ?? "id-not-string",
      });
    }
    return { capsules: out, skipped };
  }

  /**
   * Copy the raw payloads of unreadable rows out of the store's blast radius.
   *
   * The next `persistSqlite()` rewrites the entire capsules table from the
   * in-memory map, so this has to happen during ingest, before any save.
   */
  private quarantineSkippedRows(rows: SkippedMemoryRow[]): string | null {
    return writeSkippedRowsQuarantine(path.dirname(this.sqliteFile), rows, {
      sqlitePath: this.sqliteFile,
      jsonPath: this.jsonFile,
    });
  }

  private persistSqlite(): void {
    const db = this.openDb();
    db.run("DELETE FROM capsules");
    const stmt = db.prepare(
      `INSERT INTO capsules (
        id, kind, title, status, role, source_hash, confidence, uses, wins,
        created_at, updated_at, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of this.capsules.values()) {
      stmt.run([
        c.id,
        c.kind,
        c.title ?? "",
        c.status ?? "approved",
        c.role ?? null,
        c.sourceHash ?? null,
        c.confidence ?? 0.6,
        c.uses ?? 0,
        c.wins ?? 0,
        c.createdAt ?? Date.now(),
        c.updatedAt ?? Date.now(),
        JSON.stringify(c),
      ]);
    }
    stmt.free();
    /**
     * THE UNREADABLE ROWS COME BACK, VERBATIM (final-push §4c).
     *
     * `DELETE FROM capsules` plus a rewrite from the in-memory map used to be the whole story,
     * so the first save after a load silently erased every row this loader could not read: the
     * quarantine file was the only copy left, and a store that had one bad row quietly became a
     * store that had lost it. A row this loader cannot read is UNKNOWN meaning, not worthless
     * meaning — the user decides that, against the original bytes — so the bytes stay in the
     * table they came from, with their rowid when the loader knew it, and the next load reports
     * them as skipped exactly as this one did.
     */
    if (this.skippedRows.length) {
      const restore = db.prepare(
        `INSERT INTO capsules (
          rowid, id, kind, title, status, role, source_hash, confidence, uses, wins,
          created_at, updated_at, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of this.skippedRows) {
        const placeholder = `quarantined-${row.identity}`.slice(0, 180);
        restore.run([
          row.rowid ?? null,
          placeholder,
          "memory",
          placeholder,
          "quarantined",
          null,
          null,
          0,
          0,
          0,
          Date.now(),
          Date.now(),
          row.payload,
        ]);
      }
      restore.free();
    }
    fs.mkdirSync(path.dirname(this.sqliteFile), { recursive: true });
    const data = db.export();
    const tmp = `${this.sqliteFile}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(data));
    fs.renameSync(tmp, this.sqliteFile);
  }

  private ingestLoaded(loaded: Capsule[], skipped: SkippedMemoryRow[] = []): void {
    this.skippedRows = skipped;
    this.quarantinePath = skipped.length ? this.quarantineSkippedRows(skipped) : null;
    const { capsules, report } = repairCorruptCapsules(loaded);
    this.lastRepairReport = withSkippedRows(report, skipped);
    let dirty = false;
    for (const c of capsules) {
      this.capsules.set(c.id, c);
    }
    if (report.repaired > 0 || report.demoted > 0) {
      dirty = true;
    }
    const graphReport = repairCoalitionGraph([...this.capsules.values()]);
    if (graphReport.linked > 0) {
      dirty = true;
    }
    // Also demote any remaining corrupt that repair left as approved.
    for (const [id, c] of this.capsules) {
      if (
        c.status === "approved" &&
        (isCorruptEnactText(c.procedure || "") ||
          (c.b2?.steps || []).some((s) => isCorruptEnactText(String(s ?? ""))))
      ) {
        this.capsules.set(id, { ...c, status: "pending", updatedAt: Date.now() });
        dirty = true;
        if (!this.lastRepairReport) {
          this.lastRepairReport = {
            scanned: loaded.length,
            repaired: 0,
            demoted: 0,
            ids: [],
          };
        }
        this.lastRepairReport.demoted += 1;
        if (!this.lastRepairReport.ids.includes(id)) {
          this.lastRepairReport.ids.push(id);
        }
      }
    }
    if (dirty) this.save();
  }

  private load(): void {
    try {
      if (!this.jsonOnly && isSqlJsReady()) {
        if (fs.existsSync(this.sqliteFile)) {
          /**
           * WHICH PLANE IS THE RECORD? (§4c)
           *
           * SQLite used to win by existing. But the JSON plane is a real plane — a store opened
           * with `{file}` writes ONLY json — so a memory written that way and then read through
           * the default path was silently ignored: the newer record existed, on disk, and the
           * load returned the older one. The two mtimes decide, the decision is REPORTED (never
           * silent), and the stale plane is brought forward by the same persist that follows.
           */
          const divergence = this.planeDivergence();
          if (divergence?.jsonNewer) {
            const fromJson = readStoreFile(this.jsonFile);
            if (fromJson.length) {
              this.ingestLoaded(fromJson);
              this.planeChoice = divergence;
              this.migratedFromJson = true;
              this.persistSqlite();
              return;
            }
          }
          this.planeChoice = divergence ?? undefined;
          const db = this.openDb();
          const { capsules, skipped } = this.loadCapsulesFromDb(db);
          this.ingestLoaded(capsules, skipped);
          return;
        }
        if (fs.existsSync(this.jsonFile)) {
          const loaded = readStoreFile(this.jsonFile);
          if (!loaded.length) {
            // The legacy store parsed but yielded no capsules: report it and leave the file
            // exactly where it is. Renaming it to .bak made a malformed or empty import
            // indistinguishable from a successful one, so the source vanished and the empty
            // result looked deliberate. The synthetic row rides the existing skipped-row path,
            // which already surfaces skippedRows in the load report and quarantines the payload.
            let payload = "";
            try {
              payload = fs.readFileSync(this.jsonFile, "utf8");
            } catch {
              /* unreadable is itself reported by the empty payload below */
            }
            this.ingestLoaded([], [
              {
                rowid: null,
                identity: `${this.jsonFile}#empty-legacy-import`,
                payload: payload.slice(0, 8_000),
                reason: "legacy-json-empty",
              },
            ]);
            return;
          }
          this.ingestLoaded(loaded);
          // Migrate to SQLite and park the legacy JSON for investigation.
          this.migratedFromJson = true;
          this.persistSqlite();
          try {
            const bak = `${this.jsonFile}.bak`;
            if (!fs.existsSync(bak)) fs.renameSync(this.jsonFile, bak);
            // A prior backup is evidence, not permission to delete the legacy source.
          } catch {
            /* keep json if rename fails */
          }
          return;
        }
        return;
      }
      if (fs.existsSync(this.jsonFile)) {
        const loaded = readStoreFile(this.jsonFile);
        if (!loaded.length) {
          // Same report as the sqlite path above, and for the same reason: a legacy store
          // that parses but yields no capsules must be visible, not a silent empty load.
          // This is the branch a JSON-only store takes, so it needs its own copy.
          let payload = "";
          try {
            payload = fs.readFileSync(this.jsonFile, "utf8");
          } catch {
            /* unreadable is itself reported by the empty payload below */
          }
          this.ingestLoaded([], [
            {
              rowid: null,
              identity: `${this.jsonFile}#empty-legacy-import`,
              payload: payload.slice(0, 8_000),
              reason: "legacy-json-empty",
            },
          ]);
          return;
        }
        this.ingestLoaded(loaded);
      }
    } catch (error) {
      this.db = null;
      this.capsules.clear();
      this.repairModeError = error instanceof Error ? error : new Error(String(error));
    }
  }

  save(): void {
    if (this.repairModeError) {
      throw new Error(
        `memory store is in repair mode and will not overwrite its source: ${this.repairModeError.message}`,
      );
    }
    if (!this.jsonOnly && isSqlJsReady()) {
      this.persistSqlite();
      return;
    }
    writeStoreFile(this.jsonFile, [...this.capsules.values()]);
  }

  /** Write current capsules as CLASP memory.json (investigation / backup / re-import). */
  exportJson(destPath: string): { ok: true; path: string; count: number } {
    const dest = path.resolve(String(destPath || "").trim());
    if (!dest) throw new Error("export path required");
    writeStoreFile(dest, [...this.capsules.values()]);
    return { ok: true, path: dest, count: this.capsules.size };
  }

  /**
   * Import a memory.json into this store.
   * merge = upsert by exact id; replace = clear then load. Similarity is not
   * authority to collapse two imported meanings.
   */
  importJson(
    srcPath: string,
    mode: MemoryImportMode = "merge",
  ): { ok: true; path: string; imported: number; total: number; mode: MemoryImportMode } {
    const src = path.resolve(String(srcPath || "").trim());
    if (!src || !fs.existsSync(src)) {
      throw new Error(`import file not found: ${srcPath}`);
    }
    const loaded = readStoreFile(src);
    if (mode === "replace") {
      this.capsules.clear();
      for (const c of loaded) {
        this.capsules.set(c.id, normalizeCapsule(c));
      }
      this.save();
      return {
        ok: true,
        path: src,
        imported: loaded.length,
        total: this.capsules.size,
        mode,
      };
    }
    let imported = 0;
    for (const c of loaded) {
      this.upsert(c);
      imported += 1;
    }
    return {
      ok: true,
      path: src,
      imported,
      total: this.capsules.size,
      mode,
    };
  }

  get(id: string): Capsule | undefined {
    return this.capsules.get(id);
  }

  all(): Capsule[] {
    return [...this.capsules.values()];
  }

  upsert(capsule: Capsule): string {
    const normalized = normalizeCapsule(capsule);
    const existing = this.capsules.get(normalized.id);
    if (!existing) {
      this.capsules.set(normalized.id, normalized);
      this.save();
      return normalized.id;
    }
    this.capsules.set(existing.id, mergeCapsules(existing, normalized));
    this.save();
    return existing.id;
  }

  /**
   * Write by id without near-duplicate merge (repair / import / tests).
   * Prefer upsert() for normal writes.
   */
  putById(capsule: Capsule): string {
    const normalized = normalizeCapsule(capsule);
    this.capsules.set(normalized.id, normalized);
    this.save();
    return normalized.id;
  }

  /** Batch structural repair write with one persistence flush. */
  putMany(capsules: Capsule[]): number {
    let written = 0;
    for (const capsule of capsules) {
      const normalized = normalizeCapsule(capsule);
      this.capsules.set(normalized.id, normalized);
      written += 1;
    }
    if (written) this.save();
    return written;
  }

  setStatus(
    id: string,
    status: CapsuleStatus,
    reconstructionReceipt?: Capsule["reconstructionReceipt"],
    reviewRoot = this.root,
  ): boolean {
    const c = this.capsules.get(id);
    if (!c) return false;
    // Re-check the actual surviving text after any asynchronous reconstruction probe.
    // Rejected approval must not leave the supplied receipt on a pending capsule.
    if (status === "approved" && !assessCapsuleApprovalClaims(reviewRoot, c).ok) return false;
    const proof = reconstructionReceipt || c.reconstructionReceipt;
    if (status === "approved" && (receiptSupport(proof) === "deficient" ||
        (c.sourceHash && proof?.sourceBasis === "capsule-consistency-only"))) return false;
    if (reconstructionReceipt) c.reconstructionReceipt = reconstructionReceipt;
    // Legacy approved rows remain readable, but no new approval transition may
    // activate untested memory. Supplying a fresh receipt and the status in this
    // call keeps the durable activation write atomic.
    if (status === "approved" && !c.reconstructionReceipt) return false;
    c.status = status;
    c.updatedAt = Date.now();
    c.approvalReceipt = {
      status,
      at: c.updatedAt,
      ...(status === "approved" && c.revisionOf ? { previousRevisionId: c.revisionOf } : {}),
    };
    if (status === "approved" && c.revisionOf) {
      const prior = this.capsules.get(c.revisionOf);
      if (prior && prior.id !== c.id) {
        prior.status = "rejected";
        prior.updatedAt = c.updatedAt;
      }
    }
    if (String(c.sourceHash || "").trim()) {
      if (status === "approved") c.trainingEligibility = eligibleGold(c.reconstructionReceipt) ? "approved_gold" : "candidate";
      else if (c.trainingEligibility === "approved_gold") c.trainingEligibility = "candidate";
    }
    this.save();
    appendArchiveLineage(this.root, id, {
      approvals: [{ at: Date.now(), status }],
      compileTrace:
        status === "approved" && c.trainingEligibility === "approved_gold"
          ? ["trainingEligibility=approved_gold"]
          : undefined,
    });
    return true;
  }

  appendScar(id: string, scarLine: string): Capsule | null {
    const c = this.capsules.get(id);
    if (!c) return null;
    const line = String(scarLine ?? "").trim();
    if (!line) return null;
    const experience = c.experience.trim()
      ? `${c.experience.trim()}\n• ${line}`
      : `• ${line}`;
    // A lived observation belongs in B3. Mechanics cannot infer how it should
    // rewrite B1 from keywords. update() creates a pending revision when the
    // source capsule is approved, preserving the active version until a fresh
    // reconstruction/approval validates the new meaning.
    return this.update(id, { experience });
  }

  recordUse(ids: string[]): void {
    for (const id of ids) {
      const c = this.capsules.get(id);
      if (!c) continue;
      c.uses += 1;
    }
    this.save();
  }

  recordWin(ids: string[]): void {
    for (const id of ids) {
      const c = this.capsules.get(id);
      if (!c) continue;
      c.wins += 1;
      c.confidence = Math.min(1, c.confidence + WIN_CONFIDENCE_NUDGE);
      c.updatedAt = Date.now();
      const words = String(c.trigger || "").trim().split(/\s+/).filter(Boolean);
      if (c.wins >= 3 && words.length > 10 && !c.cueCompressCandidate) {
        c.cueCompressCandidate = words.slice(0, 6).join(" ");
      }
    }
    this.save();
  }

  applyCueCompress(id: string): Capsule | null {
    const c = this.capsules.get(id);
    if (!c?.cueCompressCandidate) return null;
    const updated = {
      ...c,
      trigger: c.cueCompressCandidate,
      cueCompressCandidate: undefined,
      updatedAt: Date.now(),
    };
    this.capsules.set(id, updated);
    this.save();
    return updated;
  }

  /** Patch facet fields on an existing capsule (manual or agent edit). */
  update(
    id: string,
    patch: Partial<
      Pick<
        Capsule,
        | "title"
        | "trigger"
        | "essence"
        | "procedure"
        | "experience"
        | "exemplars"
        | "evidence"
        | "kind"
        | "capsuleHint"
      >
    >,
    runId?: string,
  ): Capsule | null {
    const current = this.capsules.get(id);
    if (!current) return null;
    const c = current.status === "approved"
      ? {
          ...current,
          id: newCapsuleId(),
          status: "pending" as const,
          revisionOf: current.revisionOf || current.id,
          revisionNumber: Math.max(1, (current.revisionNumber || 0) + 1),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
      : { ...current };
    // Every editable field can change reconstruction. A prior receipt belongs
    // to the exact previous revision and must never approve edited content.
    c.reconstructionReceipt = undefined;
    c.approvalReceipt = undefined;
    c.trainingEligibility = undefined;
    if (patch.title !== undefined) c.title = String(patch.title);
    if (patch.trigger !== undefined) c.trigger = String(patch.trigger);
    if (patch.essence !== undefined) c.essence = String(patch.essence);
    if (patch.procedure !== undefined) c.procedure = String(patch.procedure);
    if (patch.experience !== undefined) c.experience = String(patch.experience);
    if (patch.exemplars !== undefined) c.exemplars = String(patch.exemplars) || undefined;
    if (patch.evidence !== undefined) c.evidence = String(patch.evidence);
    if (patch.kind !== undefined) c.kind = patch.kind;
    if (patch.capsuleHint !== undefined) c.capsuleHint = patch.capsuleHint;
    c.updatedAt = Date.now();
    const normalized = normalizeCapsule(c);
    stampClaimOrigins(normalized, runId, current, c.updatedAt);
    this.capsules.set(normalized.id, normalized);
    this.save();
    return normalized;
  }

  delete(id: string): boolean {
    if (!this.capsules.has(id)) return false;
    this.capsules.delete(id);
    this.save();
    return true;
  }

  /**
   * Release this store's sql.js database.
   *
   * sql.js allocates on the WASM heap, which JavaScript garbage collection does
   * NOT reclaim — a `Database` must be closed explicitly. Every store ever opened
   * otherwise keeps its WASM heap for the process lifetime, which is why a
   * long-lived CLASP grows in RSS (~2.8 MB per agent run, measured) while its JS
   * heap barely moves. Every mutation already persists through `save()`, so the
   * next read simply re-opens from memory.sqlite.
   */
  close(): void {
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
    this.db = null;
  }

}

const canonicalStores = new Map<string, CapsuleStore>();

/**
 * Drop cached stores whose root is not one of `keep`, closing their sql.js
 * databases. Call this at a RUN BOUNDARY, never mid-run: within a run every
 * caller must see one stable instance per root, because two live instances of the
 * same store would each hold their own copy and could diverge. Between runs the
 * roots that matter are the active project and the global home, so everything a
 * previous project opened can be released.
 *
 * Returns how many stores were closed.
 */
export function pruneMemoryStores(keep: string[] = []): number {
  const keepKeys = new Set(keep.filter(Boolean).map((root) => `:${path.resolve(root).toLowerCase()}`));
  let closed = 0;
  for (const [key, store] of canonicalStores) {
    if ([...keepKeys].some((suffix) => key.endsWith(suffix))) continue;
    store.close();
    canonicalStores.delete(key);
    closed += 1;
  }
  return closed;
}

/** Diagnostic: how many stores this process is currently holding open. */
export function openMemoryStoreCount(): number {
  return canonicalStores.size;
}

function cachedStore(root: string, scope: MemoryScope): CapsuleStore {
  const key = `${scope}:${path.resolve(root).toLowerCase()}`;
  const prior = canonicalStores.get(key);
  if (prior) return prior;
  const created = new CapsuleStore(root, { scope });
  canonicalStores.set(key, created);
  return created;
}

/** Global memory at ~/.clasp/memory.sqlite (migrates ~/.clasp/memory.json). */
export function openGlobalMemoryStore(): CapsuleStore {
  const home = claspHome();
  return cachedStore(home, "global");
}

export function openProjectMemoryStore(projectRoot: string): CapsuleStore {
  return cachedStore(projectRoot, "project");
}

/**
 * Project + global memory for serving. Writes go to an explicit scope.
 * Project capsules shadow global ones with the same id.
 */
export class MergedCapsuleStore {
  readonly project: CapsuleStore;
  readonly global: CapsuleStore;
  private lastCoalitionReconcile: CoalitionReconcileSummary | null = null;

  constructor(projectRoot: string, opts?: { global?: CapsuleStore }) {
    this.project = openProjectMemoryStore(projectRoot);
    this.global = opts?.global ?? openGlobalMemoryStore();
    // Routine integrity pass: local writes carry cross-scope edges; global
    // memory remains reusable and free of project-specific backlinks.
    this.reconcileCoalitions({ apply: true, allowInferred: false });
  }

  /** Root used for archive lineage of project writes. */
  get root(): string {
    return this.project.root;
  }

  /** Combined load-time repair notes from project (+ global if any). */
  get lastRepairReport(): MemoryLoadReport | null {
    const p = this.project.lastRepairReport;
    const g = this.global.lastRepairReport;
    if (!p && !g) return null;
    const skipped = (p?.skippedRows ?? 0) + (g?.skippedRows ?? 0);
    return {
      scanned: (p?.scanned ?? 0) + (g?.scanned ?? 0),
      repaired: (p?.repaired ?? 0) + (g?.repaired ?? 0),
      demoted: (p?.demoted ?? 0) + (g?.demoted ?? 0),
      ids: [...(p?.ids ?? []), ...(g?.ids ?? [])],
      ...(skipped
        ? {
            skippedRows: skipped,
            skippedRowKeys: [
              ...(p?.skippedRowKeys ?? []),
              ...(g?.skippedRowKeys ?? []),
            ],
            skippedRowDetail: [
              ...(p?.skippedRowDetail ?? []),
              ...(g?.skippedRowDetail ?? []),
            ],
          }
        : {}),
    };
  }

  persistenceInfo(): {
    project: MemoryPersistenceInfo;
    global: MemoryPersistenceInfo;
  } {
    return {
      project: this.project.persistenceInfo(),
      global: this.global.persistenceInfo(),
    };
  }

  storeFor(scope: MemoryScope): CapsuleStore {
    return scope === "global" ? this.global : this.project;
  }

  scopeOf(id: string): MemoryScope | null {
    if (this.project.get(id)) return "project";
    if (this.global.get(id)) return "global";
    return null;
  }

  get(id: string): Capsule | undefined {
    return this.all().find((capsule) => capsule.id === id);
  }

  all(): Capsule[] {
    const projected = projectCoalitionView(this.project.all(), this.global.all());
    const map = new Map<string, Capsule>();
    for (const c of projected.global) map.set(c.id, c);
    for (const c of projected.project) map.set(c.id, c);
    return [...map.values()];
  }

  /** Project/global rows with reciprocal merged-view graph links for Memory UI. */
  allScoped(): Array<Capsule & { scope: MemoryScope }> {
    const projected = projectCoalitionView(this.project.all(), this.global.all());
    return [
      ...projected.project.map((capsule) => ({ ...capsule, scope: "project" as const })),
      ...projected.global.map((capsule) => ({ ...capsule, scope: "global" as const })),
    ];
  }

  /** Manual or routine project↔global coalition and band-edge integrity pass. */
  reconcileCoalitions(opts: { apply?: boolean; allowInferred?: boolean } = {}): CoalitionReconcileSummary {
    const outcome = reconcileCrossScopeCoalitions(
      this.project.all(),
      this.global.all(),
      opts,
    );
    if (outcome.applied) {
      const changedProject = new Set(outcome.changedProjectIds);
      const changedGlobal = new Set(outcome.changedGlobalIds);
      this.project.putMany(
        outcome.projectCapsules.filter((capsule) => changedProject.has(capsule.id)),
      );
      this.global.putMany(
        outcome.globalCapsules.filter((capsule) => changedGlobal.has(capsule.id)),
      );
    }
    const { projectCapsules: _project, globalCapsules: _global, ...summary } = outcome;
    this.lastCoalitionReconcile = summary;
    return summary;
  }

  coalitionStatus(): CoalitionReconcileSummary {
    return this.lastCoalitionReconcile ?? this.reconcileCoalitions({ apply: false, allowInferred: true });
  }

  /** Persist one user/semantic-judge confirmed relation between two different
   * capsules. Endpoints may target the whole capsule or an exact holographic
   * band. Cross-scope facts are always owned by the project side so reusable
   * global memory never acquires references to one project's private ids. */
  linkCapsuleRelation(
    from: CapsuleRef,
    to: CapsuleRef,
    relation: SourceRelation["relation"],
    statement: string,
    opts: {
      origin?: SourceRelation["origin"];
      evidenceRefs?: string[];
      reconstructionRationale?: string;
    } = {},
  ): { ok: boolean; relation?: SourceRelation["relation"]; from?: CapsuleRef; to?: CapsuleRef; error?: string } {
    const fromStore = this.storeFor(from.scope);
    const toStore = this.storeFor(to.scope);
    const fromCapsule = fromStore.get(String(from.id || ""));
    const toCapsule = toStore.get(String(to.id || ""));
    if (!fromCapsule) return { ok: false, error: `${from.scope} capsule not found: ${from.id}` };
    if (!toCapsule) return { ok: false, error: `${to.scope} capsule not found: ${to.id}` };
    if (capsuleStatus(fromCapsule) !== "approved" || capsuleStatus(toCapsule) !== "approved") {
      return { ok: false, error: "holographic relations may only connect approved capsules" };
    }
    if (from.scope === to.scope && from.id === to.id) {
      return { ok: false, error: "use a capsule band edge to relate two layers inside one capsule" };
    }
    if (from.scope === "global" && to.scope === "project") {
      return {
        ok: false,
        error: "cross-scope relations must use the project capsule as FROM so global memory remains project-neutral",
      };
    }
    const relationStatement = String(statement || "").trim();
    if (!relationStatement) return { ok: false, error: "capsule relation needs a semantic statement" };
    const planeText = (capsule: Capsule, band?: CapsuleRef["band"]) => capsulePlaneContent(capsule, band || "capsule").trim();
    if (!planeText(fromCapsule, from.band)) return { ok: false, error: `FROM ${from.band || "capsule"} plane is empty` };
    if (!planeText(toCapsule, to.band)) return { ok: false, error: `TO ${to.band || "capsule"} plane is empty` };

    const graphKey = relation === "conflicting"
      ? "contradict"
      : relation === "specializes" || relation === "implements" || relation === "constrains"
        ? relation
        : "related";
    fromCapsule.graph = {
      ...(fromCapsule.graph || {}),
      [graphKey]: [...new Set([...(fromCapsule.graph?.[graphKey] || []), toCapsule.id])],
    };
    fromCapsule.relatedIds = [...new Set([...(fromCapsule.relatedIds || []), toCapsule.id])];
    // The relation receipt hashes the exact capsule revision that will be
    // persisted. Set updatedAt first so the receipt is not stale on arrival.
    fromCapsule.updatedAt = Date.now();
    const receipt: SourceRelation = {
      id: `rel_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
      from: { ...from },
      to: { ...to },
      relation,
      statement: relationStatement,
      evidenceRefs: opts.evidenceRefs?.length ? [...opts.evidenceRefs] : [
        `${from.scope}:${from.id}${from.band ? `#${from.band}` : ""}`,
        `${to.scope}:${to.id}${to.band ? `#${to.band}` : ""}`,
      ],
      origin: opts.origin || "user",
      status: "accepted",
      createdAt: new Date().toISOString(),
      hashVersion: 2,
      fromHash: capsuleEndpointHash(fromCapsule, from.band),
      toHash: capsuleEndpointHash(toCapsule, to.band),
      reconstructionReceipt: {
        assessedAt: new Date().toISOString(),
        rationale: String(opts.reconstructionRationale || relationStatement),
      },
    };
    fromCapsule.sourceRelations = [
      ...(fromCapsule.sourceRelations || []).filter((item) => !(
        item.from.scope === from.scope && item.from.id === from.id && item.from.band === from.band &&
        item.to.scope === to.scope && item.to.id === to.id && item.to.band === to.band
      )),
      receipt,
    ];
    fromStore.putById(fromCapsule);
    this.reconcileCoalitions({ apply: true, allowInferred: false });
    return { ok: true, relation, from: { ...from }, to: { ...to } };
  }

  /** Explicit user-selected project↔global link for ambiguous/manual cases. */
  linkProjectGlobal(
    projectId: string,
    globalId: string,
    relation: CrossScopeRelation = "auto",
    statement?: string,
    bands?: {
      from?: "B0" | "B1" | "B2" | "B3" | "E";
      to?: "B0" | "B1" | "B2" | "B3" | "E";
      origin?: SourceRelation["origin"];
      evidenceRefs?: string[];
      reconstructionRationale?: string;
    },
  ): {
    ok: boolean;
    relation?: "parent" | Exclude<CrossScopeRelation, "auto">;
    projectId?: string;
    globalId?: string;
    error?: string;
  } {
    const sourceProject = this.project.get(String(projectId || ""));
    const globalCapsule = this.global.get(String(globalId || ""));
    if (!sourceProject) return { ok: false, error: `project capsule not found: ${projectId}` };
    if (!globalCapsule) return { ok: false, error: `global capsule not found: ${globalId}` };
    const projectCapsule = projectCoalitionView([sourceProject], []).project[0]!;
    const bandTargeted = !!(bands?.from || bands?.to);
    const parentPair = !bandTargeted &&
      (isSpineRole(projectCapsule) && isDepthRole(globalCapsule)) ||
      (!bandTargeted && isDepthRole(projectCapsule) && isSpineRole(globalCapsule));
    const resolvedRelation: "parent" | Exclude<CrossScopeRelation, "auto"> =
      relation === "auto" ? (parentPair ? "parent" : "related") : relation;
    if (resolvedRelation === "parent" && !bandTargeted) {
      if (isDepthRole(projectCapsule)) {
        const existing = String(projectCapsule.graph?.macroParent || "").trim();
        if (existing && existing !== globalCapsule.id) {
          return {
            ok: false,
            error: `project depth already has parent ${existing}; choose related-only or repair that parent first`,
          };
        }
        projectCapsule.graph = {
          ...(projectCapsule.graph || {}),
          macroParent: globalCapsule.id,
          related: [...new Set([...(projectCapsule.graph?.related || []), globalCapsule.id])],
        };
      } else {
        const existing = String(globalCapsule.graph?.macroParent || "").trim();
        if (existing && existing !== projectCapsule.id) {
          return {
            ok: false,
            error: `global depth already has parent ${existing}; choose related-only rather than overriding global theory`,
          };
        }
        projectCapsule.graph = {
          ...(projectCapsule.graph || {}),
          microChildren: [...new Set([...(projectCapsule.graph?.microChildren || []), globalCapsule.id])],
          related: [...new Set([...(projectCapsule.graph?.related || []), globalCapsule.id])],
        };
      }
    } else {
      const semanticRelation = (resolvedRelation === "related" ? "complementary" : resolvedRelation) as SourceRelation["relation"];
      const linked = this.linkCapsuleRelation(
        { scope: "project", id: projectCapsule.id, ...(bands?.from ? { band: bands.from } : {}) },
        { scope: "global", id: globalCapsule.id, ...(bands?.to ? { band: bands.to } : {}) },
        semanticRelation,
        String(statement || `User confirmed that project capsule ${projectCapsule.title} ${semanticRelation} global capsule ${globalCapsule.title}.`),
        {
          origin: bands?.origin,
          evidenceRefs: bands?.evidenceRefs,
          reconstructionRationale: bands?.reconstructionRationale,
        },
      );
      if (!linked.ok) return { ok: false, error: linked.error };
      return {
        ok: true,
        relation: resolvedRelation,
        projectId: projectCapsule.id,
        globalId: globalCapsule.id,
      };
    }
    projectCapsule.relatedIds = [...new Set([...(projectCapsule.relatedIds || []), globalCapsule.id])];
    projectCapsule.updatedAt = Date.now();
    this.project.putById(projectCapsule);
    this.reconcileCoalitions({ apply: true, allowInferred: false });
    return {
      ok: true,
      relation: resolvedRelation,
      projectId: projectCapsule.id,
      globalId: globalCapsule.id,
    };
  }

  upsert(capsule: Capsule, scope: MemoryScope = "project"): string {
    return this.storeFor(scope).upsert(capsule);
  }

  /** Write by id without near-duplicate merge (research keep-both / overwrite). */
  putById(capsule: Capsule, scope: MemoryScope = "project"): string {
    return this.storeFor(scope).putById(capsule);
  }

  setStatus(
    id: string,
    status: CapsuleStatus,
    reconstructionReceipt?: Capsule["reconstructionReceipt"],
    scope?: MemoryScope,
  ): boolean {
    const changed = scope
      ? this.storeFor(scope).setStatus(id, status, reconstructionReceipt, this.root)
      : this.project.get(id)
        ? this.project.setStatus(id, status, reconstructionReceipt, this.root)
        : this.global.get(id)
          ? this.global.setStatus(id, status, reconstructionReceipt, this.root)
          : false;
    if (changed) this.reconcileCoalitions({ apply: true });
    return changed;
  }

  appendScar(id: string, scarLine: string): Capsule | null {
    if (this.project.get(id)) return this.project.appendScar(id, scarLine);
    if (this.global.get(id)) return this.global.appendScar(id, scarLine);
    return null;
  }

  recordUse(ids: string[]): void {
    const p: string[] = [];
    const g: string[] = [];
    for (const id of ids) {
      if (this.project.get(id)) p.push(id);
      else if (this.global.get(id)) g.push(id);
    }
    if (p.length) this.project.recordUse(p);
    if (g.length) this.global.recordUse(g);
  }

  recordWin(ids: string[]): void {
    const p: string[] = [];
    const g: string[] = [];
    for (const id of ids) {
      if (this.project.get(id)) p.push(id);
      else if (this.global.get(id)) g.push(id);
    }
    if (p.length) this.project.recordWin(p);
    if (g.length) this.global.recordWin(g);
  }

  applyCueCompress(id: string): Capsule | null {
    if (this.project.get(id)) return this.project.applyCueCompress(id);
    if (this.global.get(id)) return this.global.applyCueCompress(id);
    return null;
  }

  update(
    id: string,
    patch: Parameters<CapsuleStore["update"]>[1],
    runId?: string,
  ): Capsule | null {
    const updated = this.project.get(id)
      ? this.project.update(id, patch, runId)
      : this.global.get(id)
        ? this.global.update(id, patch, runId)
        : null;
    if (updated) this.reconcileCoalitions({ apply: true });
    return updated;
  }

  /**
   * Delete by id. When `scope` is set, only that store is touched (UI / tools
   * must pass scope so a project row never deletes a global twin and vice versa).
   * Without scope: project first, then global (legacy).
   */
  delete(id: string, scope?: MemoryScope): boolean {
    const deleted = scope === "project"
      ? this.project.delete(id)
      : scope === "global"
        ? this.global.delete(id)
        : this.project.get(id)
          ? this.project.delete(id)
          : this.global.get(id)
            ? this.global.delete(id)
            : false;
    if (deleted) this.reconcileCoalitions({ apply: true });
    return deleted;
  }

  exportJson(
    scope: MemoryScope,
    destPath: string,
  ): { ok: true; path: string; count: number; scope: MemoryScope } {
    const res = this.storeFor(scope).exportJson(destPath);
    return { ...res, scope };
  }

  importJson(
    scope: MemoryScope,
    srcPath: string,
    mode: MemoryImportMode = "merge",
  ): {
    ok: true;
    path: string;
    imported: number;
    total: number;
    mode: MemoryImportMode;
    scope: MemoryScope;
  } {
    const res = this.storeFor(scope).importJson(srcPath, mode);
    this.reconcileCoalitions({ apply: true });
    return { ...res, scope };
  }

  /**
   * Share an approved project capsule into global memory (all projects).
   * Byte-equivalent semantic content is idempotent; storage never treats a
   * title or lexical resemblance as identity.
   */
  promoteToGlobal(id: string): {
    ok: boolean;
    id?: string;
    error?: string;
    merged?: boolean;
    alreadyGlobal?: boolean;
  } {
    const src = this.project.get(id);
    if (!src) return { ok: false, error: "capsule not in project store" };
    if (src.status !== "approved") {
      return { ok: false, error: "approve the capsule before promoting to global" };
    }
    const semanticPayload = (capsule: Capsule): string => JSON.stringify({
      kind: capsule.kind,
      title: capsule.title,
      trigger: capsule.trigger,
      essence: capsule.essence,
      procedure: capsule.procedure,
      experience: capsule.experience,
      evidence: capsule.evidence,
      sourceHash: capsule.sourceHash,
      exactAtoms: capsule.exactAtoms || [],
      b2: capsule.b2,
      b3: capsule.b3,
    });
    // Idempotency may use byte-equivalent semantic content. A matching title
    // alone is only a retrieval candidate and cannot suppress a distinct local
    // meaning from global memory.
    const existingExact = this.global
      .all()
      .find((capsule) => semanticPayload(capsule) === semanticPayload(src));
    const beforeIds = new Set(this.global.all().map((c) => c.id));
    if (existingExact) {
      return {
        ok: true,
        id: existingExact.id,
        merged: true,
        alreadyGlobal: true,
      };
    }
    const copy: Capsule = {
      ...src,
      id: `cap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      uses: 0,
      wins: 0,
      cueCompressCandidate: undefined,
      status: "approved",
    };
    const newId = this.global.upsert(copy);
    this.reconcileCoalitions({ apply: true });
    const merged = beforeIds.has(newId);
    return {
      ok: true,
      id: newId,
      merged,
      alreadyGlobal: false,
    };
  }

  /** True when global already has the exact semantic payload (for UI). */
  hasGlobalTwin(id: string): boolean {
    const src = this.project.get(id);
    if (!src) return false;
    const payload = (capsule: Capsule): string => JSON.stringify({
      kind: capsule.kind,
      title: capsule.title,
      trigger: capsule.trigger,
      essence: capsule.essence,
      procedure: capsule.procedure,
      experience: capsule.experience,
      evidence: capsule.evidence,
      sourceHash: capsule.sourceHash,
      exactAtoms: capsule.exactAtoms || [],
      b2: capsule.b2,
      b3: capsule.b3,
    });
    const sourcePayload = payload(src);
    return this.global.all().some((capsule) => payload(capsule) === sourcePayload);
  }

  /**
   * Legacy cleanup hook. Same-title rows are similarity candidates, not proof
   * of duplicate meaning, so automatic cleanup preserves every row.
   */
  dedupeGlobalTwins(): { removedIds: string[]; keptIds: string[] } {
    const groups = new Map<string, Capsule[]>();
    for (const c of this.global.all()) {
      const titleKey = String(c.title || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
      if (titleKey.length < 6) continue;
      const key = `${c.kind}::${titleKey}`;
      const list = groups.get(key) ?? [];
      list.push(c);
      groups.set(key, list);
    }
    const removedIds: string[] = [];
    const keptIds: string[] = [];
    for (const list of groups.values()) {
      if (list.length < 2) {
        keptIds.push(...list.map((capsule) => capsule.id));
        continue;
      }
      const ranked = [...list].sort((left, right) =>
        (right.confidence ?? 0) - (left.confidence ?? 0) ||
        (left.createdAt ?? 0) - (right.createdAt ?? 0),
      );
      const keep = ranked[0]!;
      keptIds.push(keep.id);
      for (const extra of ranked.slice(1)) {
        if (this.global.delete(extra.id)) removedIds.push(extra.id);
      }
    }
    return { removedIds, keptIds };
  }
}

function mergeCapsules(existing: Capsule, incoming: Capsule): Capsule {
  const merged: Capsule = { ...existing, updatedAt: Date.now() };
  const preserveBoth = (left: string, right: string): string => {
    const a = String(left || "").trim();
    const b = String(right || "").trim();
    if (!a) return b;
    if (!b) return a;
    const key = (value: string) => value.toLowerCase().replace(/\s+/g, " ");
    if (key(a) === key(b)) return a;
    return `${a}\n${b}`;
  };
  for (const key of LAYER_KEYS) {
    const a = String(existing[key] ?? "").trim();
    const b = String(incoming[key] ?? "").trim();
    if (!b) continue;
    (merged as unknown as Record<string, string>)[key] = preserveBoth(a, b);
  }
  merged.confidence = Math.max(existing.confidence ?? 0, incoming.confidence ?? 0);
  if (!merged.capsuleHint && incoming.capsuleHint) merged.capsuleHint = incoming.capsuleHint;
  if (!merged.sourceHash && incoming.sourceHash) merged.sourceHash = incoming.sourceHash;
  if (!merged.role && incoming.role) merged.role = incoming.role;
  // Mechanism 3/5 fields must survive a merge as well as a round trip: the payload
  // does persist them, but mergeCapsules rebuilds through normalizeCapsule, so a
  // field not carried here would vanish on the second write of a capsule.
  if (!merged.microSlice && incoming.microSlice) merged.microSlice = incoming.microSlice;
  if (!merged.draftProvenance && incoming.draftProvenance) merged.draftProvenance = incoming.draftProvenance;
  if (incoming.graph) {
    merged.graph = {
      ...(existing.graph ?? {}),
      ...incoming.graph,
      microChildren: [
        ...new Set([
          ...(existing.graph?.microChildren ?? []),
          ...(incoming.graph.microChildren ?? []),
        ]),
      ],
      related: [
        ...new Set([...(existing.graph?.related ?? []), ...(incoming.graph.related ?? [])]),
      ],
    };
  }
  merged.relatedIds = [
    ...new Set([...(existing.relatedIds ?? []), ...(incoming.relatedIds ?? [])]),
  ];
  if (incoming.exactAtoms?.length) {
    const seen = new Set<string>();
    merged.exactAtoms = [...(existing.exactAtoms || []), ...incoming.exactAtoms].filter((atom) => {
      const key = JSON.stringify(atom);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  // Keep existing status on merge (don't demote approved → pending).
  return normalizeCapsule(merged);
}

/** Duck type for field serving / loop credit (single or merged store). */
export type MemoryBackend = Pick<
  CapsuleStore,
  "get" | "all" | "recordUse" | "recordWin" | "appendScar" | "upsert" | "setStatus"
>;

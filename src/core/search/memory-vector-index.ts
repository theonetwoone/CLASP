import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { Database } from "sql.js";

import { claspHome } from "../paths";
import { getSqlJsSync, isSqlJsReady } from "../sqljs";
import type { VectorPlane } from "./hybrid";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_vectors (
  scope TEXT NOT NULL,
  capsule_id TEXT NOT NULL,
  band TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  vector_json TEXT NOT NULL,
  indexed_at INTEGER NOT NULL,
  PRIMARY KEY (scope, capsule_id, band, content_hash, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_memory_vectors_capsule ON memory_vectors(scope, capsule_id);
`;

export type MemoryVectorScope = "project" | "global";

export interface CachedMemoryVector {
  scope: MemoryVectorScope;
  capsuleId: string;
  band: VectorPlane;
  contentHash: string;
  fingerprint: string;
  dimension: number;
  vector: number[];
  indexedAt: number;
}

function indexPath(projectRoot: string, scope: MemoryVectorScope): string {
  return scope === "global"
    ? path.join(claspHome(), "cache", "memory-vectors.sqlite")
    : path.join(projectRoot, ".clasp", "cache", "memory-vectors.sqlite");
}

const owners = new Map<string, MemoryVectorIndex>();

export class MemoryVectorIndex {
  private db: Database;
  private dirty = false;
  private constructor(readonly file: string) {
    const SQL = getSqlJsSync();
    this.db = fs.existsSync(file) ? new SQL.Database(fs.readFileSync(file)) : new SQL.Database();
    this.db.run(SCHEMA);
  }

  static open(projectRoot: string, scope: MemoryVectorScope): MemoryVectorIndex | undefined {
    if (!isSqlJsReady()) return undefined;
    const file = indexPath(projectRoot, scope);
    const existing = owners.get(file);
    if (existing) return existing;
    try {
      const index = new MemoryVectorIndex(file);
      owners.set(file, index);
      return index;
    } catch {
      return undefined;
    }
  }

  static contentHash(text: string): string {
    return crypto.createHash("sha256").update(text).digest("hex");
  }

  get(scope: MemoryVectorScope, capsuleId: string, band: VectorPlane, contentHash: string, fingerprint: string): number[] | undefined {
    // Exact same scoped content/template/model may reuse a previous revision's
    // vector. No semantic similarity or unrelated text enters this decision.
    const stmt = this.db.prepare("SELECT dimension, vector_json FROM memory_vectors WHERE scope=? AND band=? AND content_hash=? AND fingerprint=? ORDER BY (capsule_id=?) DESC LIMIT 1");
    try {
      stmt.bind([scope, band, contentHash, fingerprint, capsuleId]);
      if (!stmt.step()) return undefined;
      const row = stmt.get() as [number, string];
      const vector = JSON.parse(String(row[1] || "[]")) as number[];
      const dimension = Number(row[0] || 0);
      if (!dimension || vector.length !== dimension || vector.some((value) => !Number.isFinite(value)) || !vector.some(value => value !== 0)) return undefined;
      return vector;
    } catch { return undefined; }
    finally { stmt.free(); }
  }

  put(record: CachedMemoryVector): void {
    this.db.run(
      "INSERT OR REPLACE INTO memory_vectors(scope,capsule_id,band,content_hash,fingerprint,dimension,vector_json,indexed_at) VALUES(?,?,?,?,?,?,?,?)",
      [record.scope, record.capsuleId, record.band, record.contentHash, record.fingerprint, record.dimension, JSON.stringify(record.vector), record.indexedAt],
    );
    this.db.run(
      "DELETE FROM memory_vectors WHERE scope=? AND capsule_id=? AND band=? AND NOT (content_hash=? AND fingerprint=?)",
      [record.scope, record.capsuleId, record.band, record.contentHash, record.fingerprint],
    );
    this.dirty = true;
  }

  invalidate(scope: MemoryVectorScope, capsuleId: string): void {
    this.db.run("DELETE FROM memory_vectors WHERE scope=? AND capsule_id=?", [scope, capsuleId]);
    this.dirty = true;
  }

  listPlane(scope: MemoryVectorScope, band: VectorPlane, fingerprint: string): CachedMemoryVector[] {
    const stmt = this.db.prepare("SELECT capsule_id, content_hash, dimension, vector_json, indexed_at FROM memory_vectors WHERE scope=? AND band=? AND fingerprint=?");
    const out: CachedMemoryVector[] = [];
    try {
      stmt.bind([scope, band, fingerprint]);
      while (stmt.step()) {
        const row = stmt.get() as [string, string, number, string, number];
        const vector = JSON.parse(String(row[3] || "[]")) as number[];
        const dimension = Number(row[2] || 0);
        if (!dimension || vector.length !== dimension || vector.some((value) => !Number.isFinite(value))) continue;
        out.push({
          scope,
          capsuleId: String(row[0]),
          band,
          contentHash: String(row[1]),
          fingerprint,
          dimension,
          vector,
          indexedAt: Number(row[4] || 0),
        });
      }
    } finally { stmt.free(); }
    return out;
  }

  flush(): void {
    if (!this.dirty) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, Buffer.from(this.db.export()));
    fs.renameSync(temp, this.file);
    this.dirty = false;
  }

  /**
   * Persist then release this index's sql.js database.
   *
   * flush() runs FIRST because this index is lazy (a `dirty` flag) — closing
   * without flushing would silently drop pending vectors. sql.js allocates on the
   * WASM heap, which JavaScript garbage collection does not reclaim, so an
   * unclosed index keeps that memory for the process lifetime.
   */
  close(): void {
    try {
      this.flush();
    } catch {
      // Vectors are a re-derivable cache; still release the heap.
    }
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Release cached vector indexes whose root is not one of `keepRoots`.
 *
 * Run-boundary only, for the same reason as the capsule stores: within a run a
 * caller expects one stable index instance per file. The global index is always
 * kept, since every run may read it.
 *
 * Returns how many indexes were closed.
 */
export function pruneMemoryVectorIndexes(keepRoots: string[] = []): number {
  const keepFiles = new Set<string>();
  for (const root of keepRoots.filter(Boolean)) {
    keepFiles.add(path.resolve(indexPath(root, "project")).toLowerCase());
  }
  keepFiles.add(path.resolve(indexPath(claspHome(), "global")).toLowerCase());
  let closed = 0;
  for (const [file, index] of owners) {
    if (keepFiles.has(path.resolve(file).toLowerCase())) continue;
    index.close();
    owners.delete(file);
    closed += 1;
  }
  return closed;
}

/** Diagnostic: how many vector indexes this process is currently holding open. */
export function openMemoryVectorIndexCount(): number {
  return owners.size;
}

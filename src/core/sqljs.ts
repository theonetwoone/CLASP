// Shared sql.js bootstrap — one WASM load for research hologram + capsule memory.

import * as path from "path";
import initSqlJs, { SqlJsStatic } from "sql.js";

let sqlModule: SqlJsStatic | null = null;
let sqlPromise: Promise<SqlJsStatic> | null = null;

function locateSqlWasm(file: string): string {
  const entry = require.resolve("sql.js");
  return path.join(path.dirname(entry), file);
}

/** Await once before opening SQLite-backed stores (Electron main / smokes). */
export async function bootSqlJs(): Promise<SqlJsStatic> {
  if (sqlModule) return sqlModule;
  if (!sqlPromise) {
    sqlPromise = initSqlJs({ locateFile: locateSqlWasm }).then((mod) => {
      sqlModule = mod;
      return mod;
    });
  }
  return sqlPromise;
}

export function isSqlJsReady(): boolean {
  return sqlModule != null;
}

/** Sync accessor after bootSqlJs() resolved. */
export function getSqlJsSync(): SqlJsStatic {
  if (!sqlModule) {
    throw new Error("sql.js not booted — call await bootSqlJs() first");
  }
  return sqlModule;
}

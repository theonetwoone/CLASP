/**
 * CLASP main-process memory attribution probe (no dependencies).
 *
 * Reads the on-disk artifacts a run leaves behind and attributes their bytes to
 * concrete row kinds / fields, so "memory grows on bigger tasks" can be stated as
 * measured facts instead of guesses:
 *
 *   node scripts/memory-attribution.cjs <projectRoot>
 *
 * It also prints a byte-for-byte "top offenders" list (largest rows, by file) and
 * per-run totals. Exit code 0 when at least one run directory was readable.
 *
 * This probe is read-only: it never mutates the project it inspects.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(process.argv[2] || process.cwd());

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function bytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function rel(file) {
  return path.relative(root, file).replace(/\\/g, "/");
}

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

function pct(part, total) {
  return total ? `${((part / total) * 100).toFixed(1)}%` : "n/a";
}

/** Bytes of one JSON field value, without retaining it. */
function fieldBytes(value) {
  if (value === undefined) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

/** Attribute a JSON row's bytes to the largest top-level `data.*` fields. */
function attributeFields(row) {
  const out = [];
  const data = row && typeof row.data === "object" && row.data ? row.data : {};
  for (const [key, value] of Object.entries(data)) {
    out.push([`data.${key}`, fieldBytes(value)]);
  }
  return out;
}

function summarizeRows(rows, kindOf) {
  const byKind = new Map();
  for (const row of rows) {
    const kind = kindOf(row);
    let entry = byKind.get(kind);
    if (!entry) {
      entry = { kind, rows: 0, bytes: 0, maxBytes: 0, minBytes: Infinity, fields: new Map() };
      byKind.set(kind, entry);
    }
    entry.rows += 1;
    const size = Buffer.byteLength(JSON.stringify(row), "utf8");
    entry.bytes += size;
    entry.maxBytes = Math.max(entry.maxBytes, size);
    entry.minBytes = Math.min(entry.minBytes, size);
    for (const [field, fieldSize] of attributeFields(row)) {
      entry.fields.set(field, (entry.fields.get(field) || 0) + fieldSize);
    }
  }
  return [...byKind.values()]
    .map((entry) => ({
      kind: entry.kind,
      rows: entry.rows,
      bytes: entry.bytes,
      avgBytes: Math.round(entry.bytes / entry.rows),
      maxBytes: entry.maxBytes,
      minBytes: entry.minBytes === Infinity ? 0 : entry.minBytes,
      topFields: [...entry.fields.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([field, size]) => `${field}=${size}`),
    }))
    .sort((a, b) => b.bytes - a.bytes);
}

function jsonlReport(file) {
  const lines = readLines(file);
  const rows = [];
  let corrupt = 0;
  for (const line of lines) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      corrupt += 1;
    }
  }
  return {
    file: rel(file),
    fileBytes: bytes(file),
    rows: rows.length,
    corruptLines: corrupt,
    avgRowBytes: rows.length ? Math.round(bytes(file) / rows.length) : 0,
    byKind: summarizeRows(rows, (row) => String(row.kind || row.type || "unknown")),
    largestRows: rows
      .map((row) => ({
        kind: String(row.kind || row.type || "unknown"),
        bytes: Buffer.byteLength(JSON.stringify(row), "utf8"),
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 3),
  };
}

function runReport(runDir) {
  const ledger = path.join(runDir, "ledger.jsonl");
  const contract = path.join(runDir, "task-contract.json");
  const evidenceDir = path.join(runDir, "evidence");
  const evidenceFiles = walk(evidenceDir);
  const evidenceBytes = evidenceFiles.reduce((sum, file) => sum + bytes(file), 0);
  const bodyFiles = evidenceFiles.filter((file) => file.endsWith(".txt"));
  const runJson = walk(runDir).filter((file) => path.basename(file) === "run.json");
  return {
    runId: path.basename(runDir),
    ledger: fs.existsSync(ledger) ? jsonlReport(ledger) : null,
    taskContractBytes: bytes(contract),
    taskContract: fs.existsSync(contract) ? safeContractSummary(contract) : null,
    evidence: {
      files: evidenceFiles.length,
      bodies: bodyFiles.length,
      bytes: evidenceBytes,
      largestBodies: bodyFiles
        .map((file) => ({ name: path.basename(file), bytes: bytes(file) }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5),
    },
    runJsonBytes: runJson.reduce((sum, file) => sum + bytes(file), 0),
    totalBytes: walk(runDir).reduce((sum, file) => sum + bytes(file), 0),
  };
}

function safeContractSummary(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      currentEvidenceRows: Array.isArray(parsed.currentEvidence) ? parsed.currentEvidence.length : null,
      currentEvidenceBytes: fieldBytes(parsed.currentEvidence),
      criteria: Array.isArray(parsed.criteria) ? parsed.criteria.length : null,
      serializedBytes: bytes(file),
    };
  } catch {
    return null;
  }
}

function main() {
  if (!fs.existsSync(root)) {
    console.error(`[attribution] project root does not exist: ${root}`);
    process.exit(2);
  }
  const sessionsDir = path.join(root, ".clasp", "sessions");
  const runsDir = path.join(root, ".clasp", "runs");
  const sessionFiles = walk(sessionsDir).filter((file) => file.endsWith(".jsonl"));
  const runDirs = fs.existsSync(runsDir)
    ? fs.readdirSync(runsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(runsDir, entry.name))
    : [];
  const coldFiles = walk(path.join(root, ".clasp", "cold"));

  const report = {
    root,
    totals: {
      claspBytes: walk(path.join(root, ".clasp")).reduce((sum, file) => sum + bytes(file), 0),
      sessionBytes: sessionFiles.reduce((sum, file) => sum + bytes(file), 0),
      runBytes: runDirs.reduce((sum, dir) => sum + walk(dir).reduce((inner, file) => inner + bytes(file), 0), 0),
      coldBytes: coldFiles.reduce((sum, file) => sum + bytes(file), 0),
    },
    sessions: sessionFiles.map(jsonlReport),
    runs: runDirs.map(runReport),
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.sessions.length && !report.runs.length) {
    console.error("[attribution] no session or run artifacts found");
    process.exit(1);
  }
}

main();

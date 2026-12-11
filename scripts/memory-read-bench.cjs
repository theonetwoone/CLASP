/**
 * CLASP main-process READ-path benchmark (no dependencies).
 *
 * The engine's retained heap returns to baseline after GC, so the memory cost the
 * user feels on a big task is dominated by what the main process ALLOCATES when it
 * re-opens a run's persisted artifacts: the SESSION transcript, the run LEDGER, and
 * the sessions INDEX listing. This script times those exact product paths and
 * reports the heap that survives a forced GC, so "opening a big session is heavy"
 * becomes a measured number rather than a guess.
 *
 * Usage:
 *   node --expose-gc scripts/memory-read-bench.cjs <projectRoot> [--iterations=3]
 *
 * It prints one JSON object and exits 0 when at least one artifact was readable.
 * Read-only: it never mutates the project it inspects.
 */
"use strict";

const path = require("path");

const ROOT = path.resolve(process.argv[2] || process.cwd());
const ITERATIONS = Number((process.argv.find((arg) => arg.startsWith("--iterations=")) || "").split("=")[1] || 3);
const DIST = path.join(__dirname, "..", "dist");

function gcNow() {
  if (typeof global.gc === "function") {
    global.gc();
    global.gc();
  }
}
function heap() {
  return process.memoryUsage().heapUsed;
}
function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * A COLD ledger open, as a restarted engine/audit path performs it. `RunLedger`
 * keeps one instance per ledger file in a module-level cache, so the module is
 * re-required to force the constructor (and its `read()`) to run again.
 */
function coldLedgerOpen(projectRoot, runId) {
  const resolved = require.resolve(path.join(DIST, "core", "kernel", "run-ledger.js"));
  delete require.cache[resolved];
  const fresh = require(resolved);
  return fresh.RunLedger.forRun(projectRoot, runId);
}

/** Run `work` `ITERATIONS` times, return wall-clock median and peak surviving heap delta. */
function measure(work) {
  const times = [];
  let peakRetained = 0;
  for (let index = 0; index < ITERATIONS; index += 1) {
    gcNow();
    const before = heap();
    const started = process.hrtime.bigint();
    const result = work();
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    const retained = heap() - before;
    times.push(elapsed);
    peakRetained = Math.max(peakRetained, retained);
    // Drop the result before the next iteration so heap deltas are per-call only.
    void result;
  }
  gcNow();
  return { medianMs: Number((median(times) ?? 0).toFixed(2)), retainedHeapMb: Number(mb(Math.max(0, peakRetained))) };
}

async function main() {
  const sessions = require(path.join(DIST, "core", "sessions.js"));
  const { RunLedger } = require(path.join(DIST, "core", "kernel", "run-ledger.js"));
  const fs = require("fs");

  const sessionList = sessions.listSessions(ROOT);
  const runIds = sessionList.map((entry) => entry.runId);
  if (!runIds.length) {
    console.error("[read-bench] no sessions found under", ROOT);
    process.exit(1);
  }
  const target = sessionList[0];
  const sessionFile = target.file;
  const sessionBytes = fs.statSync(sessionFile).size;

  const runsDir = path.join(ROOT, ".clasp", "runs");
  let ledgerRunId = "";
  let ledgerBytes = 0;
  try {
    for (const dir of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = path.join(runsDir, dir.name, "ledger.jsonl");
      if (!fs.existsSync(file)) continue;
      const size = fs.statSync(file).size;
      if (size > ledgerBytes) {
        ledgerBytes = size;
        ledgerRunId = dir.name;
      }
    }
  } catch {
    /* no ledger */
  }

  const evidence = require(path.join(DIST, "core", "kernel", "evidence-store.js"));
  const evidenceDir = ledgerRunId ? path.join(runsDir, ledgerRunId, "evidence") : "";
  let largestBody = "";
  let largestBodyBytes = 0;
  try {
    for (const name of fs.readdirSync(evidenceDir)) {
      if (!name.endsWith(".txt")) continue;
      const size = fs.statSync(path.join(evidenceDir, name)).size;
      if (size > largestBodyBytes) {
        largestBodyBytes = size;
        largestBody = path.join(evidenceDir, name);
      }
    }
  } catch {
    /* no evidence */
  }

  const report = {
    root: ROOT,
    iterations: ITERATIONS,
    artifactBytes: {
      session: sessionBytes,
      ledger: ledgerBytes,
      evidenceLargestBody: largestBodyBytes,
    },
    listSessions: measure(() => sessions.listSessions(ROOT)),
    loadSession: measure(() => sessions.loadSession(ROOT, target.runId)),
    loadSessionBundle: measure(() => sessions.loadSessionBundle(ROOT, target.runId)),
    servedResearchIdsForSession: measure(() => sessions.servedResearchIdsForSession(ROOT, target.runId)),
    ledgerEvents: ledgerRunId
      ? measure(() => RunLedger.forRun(ROOT, ledgerRunId).events())
      : null,
    ledgerColdOpen: ledgerRunId
      ? measure(() => coldLedgerOpen(ROOT, ledgerRunId))
      : null,
    evidenceRead200Lines: largestBody
      ? measure(() => new evidence.EvidenceStore(ROOT, ledgerRunId).read(`evidence://${ledgerRunId}/${path.basename(largestBody, ".txt")}`, 1, 200))
      : null,
  };
  report.eventCounts = {
    listSessions: runIds.length,
    loadSession: sessions.loadSession(ROOT, target.runId).length,
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error("[read-bench] FAILED:", error);
  process.exit(1);
});

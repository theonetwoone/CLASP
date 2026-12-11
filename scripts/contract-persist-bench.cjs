/**
 * CLASP task-contract persistence cost benchmark (no dependencies).
 *
 * `persistTaskRunContract` is called after EVERY evidence record. It used to
 * deep-clone (JSON.parse(JSON.stringify(...))) the whole contract and rewrite the
 * whole file, while `currentEvidence` grows by one entry per distinct observation
 * (detail capped at 6,000 chars). That makes total bytes written quadratic in the
 * number of observations and makes each write proportional to the run so far —
 * main-process CPU + disk churn that only shows up on big tasks.
 *
 * Usage:
 *   node --expose-gc scripts/contract-persist-bench.cjs [maxEvidence=400] [step=50]
 *
 * Prints a table of per-write cost/bytes and cumulative bytes written, then the
 * projected total for the full synthetic run. Exit 0.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX = Number(process.argv[2] || 400);
const STEP = Number(process.argv[3] || 50);
const DIST = path.join(__dirname, "..", "dist");

function gcNow() {
  if (typeof global.gc === "function") {
    global.gc();
    global.gc();
  }
}
function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main() {
  const {
    fallbackTaskRunContract,
    persistTaskRunContract,
    recordTaskContractEvidence,
  } = require(path.join(DIST, "core", "agent", "task-controller.js"));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-contract-bench-"));
  const runId = "run_contract_bench";
  const contractFile = path.join(root, ".clasp", "runs", runId, "task-contract.json");

  // A fallback contract is deterministic and needs no provider; it is the same
  // shape the engine persists for a real run.
  const contract = fallbackTaskRunContract("benchmark: persist the task contract across many observations");

  const rows = [];
  let totalBytes = 0;
  let totalMs = 0;
  for (let index = 1; index <= MAX; index += 1) {
    // Distinct detail per observation: this is what a real run produces when the
    // tool output differs (read of file A, then file B, ...).
    recordTaskContractEvidence(contract, {
      tool: "read_file",
      ok: true,
      detail: `observation ${index}: ${`x${index % 10}`.repeat(5_800)}`,
    });
    gcNow();
    const before = process.memoryUsage().heapUsed;
    const started = process.hrtime.bigint();
    persistTaskRunContract(root, runId, contract);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    const retained = process.memoryUsage().heapUsed - before;
    totalMs += elapsed;
    const fileBytes = fs.statSync(contractFile).size;
    totalBytes += fileBytes;
    if (index % STEP === 0 || index === 1) {
      rows.push({
        evidence: index,
        fileKb: Number((fileBytes / 1024).toFixed(1)),
        writeMs: Number(elapsed.toFixed(2)),
        retainedHeapMb: Number((Math.max(0, retained) / (1024 * 1024)).toFixed(2)),
      });
    }
  }
  const report = {
    evidenceRows: MAX,
    currentEvidenceRowsPersisted: JSON.parse(fs.readFileSync(contractFile, "utf8")).currentEvidence.length,
    finalFileMb: mb(fs.statSync(contractFile).size),
    cumulativeRewriteMb: mb(totalBytes),
    totalPersistMs: Number(totalMs.toFixed(1)),
    lastWriteMs: Number(rows.at(-1)?.writeMs ?? 0),
    samples: rows,
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error("[contract-bench] FAILED:", error);
  process.exit(1);
});

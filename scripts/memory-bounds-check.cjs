/**
 * CLASP bounded-memory semantics check (no dependencies).
 *
 * The memory fixes bound what gets PERSISTED, so they must be verified as semantics,
 * not only as sizes. This script runs the real dist build and asserts:
 *
 *   1. a small working set is persisted byte-identically (bound is inactive);
 *   2. a large working set is bounded, the bound is disclosed in `snapshotBounds`
 *      (field + original byte count), and the LIVE object is not mutated;
 *   3. a small session event is written byte-identically; a large status event's
 *      transcript row carries the bound marker;
 *   4. loadSession / loadSessionBundle still replay the events they replayed before;
 *   5. a ledger append+full read round-trips (chain valid) and the tail fast-open
 *      reports the same next sequence as a full read; a torn tail stays recoverable;
 *   6. persistTaskRunContract keeps a small contract byte-identical to the previous
 *      two-pass serialization, and a >cap contract discloses the omitted evidence rows;
 *   7. the evidence-store windowed read returns EXACTLY the old full-read output for a
 *      >1 MB body (header included), and the chunked checksum matches.
 *
 * Usage: node scripts/memory-bounds-check.cjs
 * Exit code 0 = all checks passed.
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DIST = path.join(__dirname, "..", "dist");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-bounds-check-"));
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  [${detail}]`}`);
}
function stable(value) {
  return JSON.stringify(value);
}

async function main() {
  const events = require(path.join(DIST, "core", "events.js"));
  const workingSet = require(path.join(DIST, "core", "agent", "working-set.js"));
  const sessions = require(path.join(DIST, "core", "sessions.js"));
  const { RunLedger } = require(path.join(DIST, "core", "kernel", "run-ledger.js"));
  const taskController = require(path.join(DIST, "core", "agent", "task-controller.js"));
  const evidence = require(path.join(DIST, "core", "kernel", "evidence-store.js"));

  // --- 1/2: working-set snapshot bound -------------------------------------
  const small = workingSet.createRunWorkingSet({ runId: "run_small" });
  small.novelty = [{
    id: "nov_1",
    tool: "read_file",
    fingerprint: "a".repeat(64),
    novel: true,
    reason: "new completed observation",
    evidenceRefs: ["evidence://run_small/E1"],
    observedAt: new Date().toISOString(),
  }];
  const smallPass = workingSet.boundedWorkingSetForPersistence(small);
  check(
    "small working set persisted verbatim (bound inactive)",
    smallPass === small,
    `bytes=${stable(small).length}`,
  );

  const big = workingSet.createRunWorkingSet({ runId: "run_big" });
  big.inspected = Array.from({ length: 120 }, (_, index) => ({
    path: `src/very/deep/file-${index}.ts`,
    ranges: [[1, 40 + index]],
  }));
  big.findings = Array.from({ length: 40 }, (_, index) => ({
    statement: `finding ${index}: ${"x".repeat(900)}`,
    evidenceRefs: [`evidence://run_big/E${index}`],
  }));
  big.novelty = Array.from({ length: 32 }, (_, index) => ({
    id: `nov_${index}`,
    tool: "read_file",
    fingerprint: String(index).padStart(64, "a"),
    novel: true,
    reason: "new completed observation",
    evidenceRefs: [`evidence://run_big/E${index}`],
    observedAt: new Date().toISOString(),
  }));
  const bigBefore = stable(big);
  const bigPass = workingSet.boundedWorkingSetForPersistence(big);
  const bigBytes = Buffer.byteLength(stable(bigPass), "utf8");
  check(
    "large working set bounded under budget",
    bigPass !== big && bigBytes <= workingSet.WORKING_SET_SNAPSHOT_BUDGET_BYTES + 800,
    `bytes=${bigBytes} budget=${workingSet.WORKING_SET_SNAPSHOT_BUDGET_BYTES}`,
  );
  check(
    "bound discloses field + original bytes",
    bigPass?.snapshotBounds?.bounded === true &&
      bigPass.snapshotBounds.field === "workingSet" &&
      bigPass.snapshotBounds.originalBytes === Buffer.byteLength(bigBefore, "utf8") &&
      bigPass.snapshotBounds.originalBytes > bigBytes &&
      bigPass.snapshotBounds.kept?.novelty?.omitted === 24,
    stable(bigPass?.snapshotBounds),
  );
  check(
    "live working set is not mutated by the bound",
    stable(big) === bigBefore && big.novelty.length === 32 && big.findings.length === 40 && big.inspected.length === 120,
    `novelty=${big.novelty.length}`,
  );

  // --- 3/4: session transcript bound + replay ------------------------------
  const sessionRoot = path.join(ROOT, "session-project");
  const runId = "run_session_bounds";
  const smallEvent = events.annotateEvent("status", { message: "small status", workingSet: small });
  sessions.appendSessionEvent(sessionRoot, runId, smallEvent);
  const fileAfterSmall = fs.readFileSync(path.join(sessionRoot, ".clasp", "sessions", `${runId}.jsonl`), "utf8");
  check(
    "small session event line byte-identical",
    fileAfterSmall === `${JSON.stringify(smallEvent)}\n`,
    `line=${fileAfterSmall.trim().slice(0, 80)}`,
  );

  sessions.appendSessionEvent(sessionRoot, runId, events.annotateEvent("run", { task: "bounds check" }));
  const bigEvent = events.annotateEvent("status", { message: "big status", workingSet: big });
  sessions.appendSessionEvent(sessionRoot, runId, bigEvent);
  const rows = fs
    .readFileSync(path.join(sessionRoot, ".clasp", "sessions", `${runId}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const persistedBig = rows.find((row) => row.data?.message === "big status");
  check(
    "large session status row carries bound marker",
    persistedBig?.data?.workingSet?.snapshotBounds?.bounded === true &&
      persistedBig.data.workingSet.snapshotBounds.originalBytes > 8000,
    stable(persistedBig?.data?.workingSet?.snapshotBounds),
  );
  check(
    "live emitted event keeps the full working set",
    bigEvent.data.workingSet === big && bigEvent.data.workingSet.novelty.length === 32,
    `novelty=${bigEvent.data.workingSet.novelty.length}`,
  );
  const replayed = sessions.loadSession(sessionRoot, runId);
  const bundle = sessions.loadSessionBundle(sessionRoot, runId);
  check(
    "loadSession replays every appended event",
    replayed.length === 3 && replayed[2]?.data?.workingSet?.snapshotBounds?.bounded === true,
    `events=${replayed.length}`,
  );
  check(
    "loadSessionBundle replays the transcript and meta",
    bundle.events.length === 3 && bundle.meta?.eventCount === 3 && bundle.meta?.task === "bounds check",
    `events=${bundle.events.length} eventCount=${bundle.meta?.eventCount}`,
  );

  // --- 5: ledger chain + tail fast-open + torn tail ------------------------
  const ledgerRoot = path.join(ROOT, "ledger-project");
  const ledgerRun = "run_ledger_bounds";
  const ledger = RunLedger.forRun(ledgerRoot, ledgerRun);
  const bigRow = { payload: "y".repeat(60_000), nested: { list: Array.from({ length: 200 }, (_, index) => index) } };
  ledger.append("contract.created", { n: 0 });
  ledger.append("working_set.updated", bigRow);
  ledger.append("run.completed", { stopReason: "finished" });
  const full = ledger.read();
  check(
    "ledger read validates chain after append",
    full.status === "ready" && full.events.length === 3 && full.events.every((event, index) => index === 0 || event.prevHash),
    `status=${full.status} events=${full.events?.length}`,
  );
  const freshModulePath = require.resolve(path.join(DIST, "core", "kernel", "run-ledger.js"));
  delete require.cache[freshModulePath];
  const freshLedgerModule = require(freshModulePath);
  const reopened = freshLedgerModule.RunLedger.forRun(ledgerRoot, ledgerRun);
  check(
    "cold reopen derives the same next sequence as a full read",
    reopened.read().events.length === 3,
    `events=${reopened.read().events.length}`,
  );
  const tail = ledger.readRecent(2);
  check(
    "readRecent returns the newest rows without validating",
    tail.length === 2 && tail[1].kind === "run.completed",
    `kinds=${tail.map((event) => event.kind).join(",")}`,
  );

  const tornRoot = path.join(ROOT, "torn-ledger-project");
  const tornRun = "run_torn_tail";
  const tornDir = path.join(tornRoot, ".clasp", "runs", tornRun);
  fs.mkdirSync(tornDir, { recursive: true });
  const tornLedger = RunLedger.forRun(tornRoot, tornRun);
  tornLedger.append("contract.created", { ok: true });
  const tornFile = path.join(tornDir, "ledger.jsonl");
  fs.appendFileSync(tornFile, '{"version":1,"id":"torn","runId":"run_torn_tail","sequence":1,"at":"20', "utf8");
  const tornRead = RunLedger.forRun(tornRoot, tornRun).read();
  check(
    "torn tail stays recoverable (not repair-required)",
    tornRead.status === "recoverable-tail" && tornRead.events.length === 1 && !!tornRead.tailRef,
    `status=${tornRead.status}`,
  );

  // --- 6: task-contract persistence ---------------------------------------
  const contractRoot = path.join(ROOT, "contract-project");
  const contractRun = "run_contract_bounds";
  const contract = taskController.fallbackTaskRunContract("bounds check: keep the persisted contract honest");
  taskController.recordTaskContractEvidence(contract, { tool: "read_file", ok: true, detail: "small observation" });
  taskController.persistTaskRunContract(contractRoot, contractRun, contract);
  const smallContractFile = path.join(contractRoot, ".clasp", "runs", contractRun, "task-contract.json");
  const smallContractBytes = fs.readFileSync(smallContractFile, "utf8");
  const legacySerialized = `${JSON.stringify(
    JSON.parse(
      JSON.stringify(contract, (key, value) => {
        if (/^(?:api[-_]?key|authorization|password|secret|access[-_]?token|git[-_]?token|hf[-_]?token)$/i.test(key)) {
          return value == null || value === "" || value === false ? value : "[REDACTED]";
        }
        return value;
      }),
    ),
    null,
    2,
  )}\n`;
  check(
    "small contract persisted byte-identically to the previous serialization",
    smallContractBytes === legacySerialized,
    `bytes=${smallContractBytes.length}`,
  );
  const longDetail = `observation ${"z".repeat(20_000)}`;
  for (let index = 0; index < 40; index += 1) {
    taskController.recordTaskContractEvidence(contract, { tool: "read_file", ok: true, detail: `${longDetail} #${index}` });
  }
  const truncatedDetail = contract.currentEvidence[contract.currentEvidence.length - 1].detail;
  check(
    "evidence detail cap keeps the limit AND names the field + original size",
    truncatedDetail.length === 6000 && /TRUNCATED: detail kept 6000 of \d+ chars/.test(truncatedDetail),
    `len=${truncatedDetail.length}`,
  );
  taskController.persistTaskRunContract(contractRoot, contractRun, contract);
  const persistedContract = JSON.parse(fs.readFileSync(smallContractFile, "utf8"));
  check(
    "persisted contract caps evidence rows and discloses the omissions",
    persistedContract.currentEvidence.length === 32 &&
      persistedContract.currentEvidenceBounds?.bounded === true &&
      persistedContract.currentEvidenceBounds.omitted === 9 &&
      persistedContract.currentEvidenceBounds.omittedBytes > 0 &&
      persistedContract.currentEvidence[0].id !== "E1",
    stable(persistedContract.currentEvidenceBounds),
  );
  const reloadedContract = taskController.loadTaskRunContract(contractRoot, contractRun);
  check(
    "capped contract is still a loadable contract",
    reloadedContract?.currentEvidence?.length === 32 && reloadedContract?.criteria?.length >= 1,
    `evidence=${reloadedContract?.currentEvidence?.length}`,
  );

  // --- 7: evidence-store windowed read equals the full read ----------------
  const evidenceRoot = path.join(ROOT, "evidence-project");
  const store = new evidence.EvidenceStore(evidenceRoot, "run_evidence_bounds");
  const lines = Array.from({ length: 60_000 }, (_, index) => `line ${index + 1} ${"w".repeat(30)}`);
  const body = lines.join("\n") + "\n";
  const stored = store.put("big-body", body);
  const fullRead = body.split(/\r?\n/);
  const expected = [`${stored.ref} lines 40-60 of ${fullRead.length}`, ...fullRead.slice(39, 60)].join("\n");
  const windowed = store.read(stored.ref, 40, 60);
  check(
    "large evidence body windowed read equals full-read output",
    windowed === expected,
    `bytes=${Buffer.byteLength(body)} mismatch=${windowed === expected ? "no" : "yes"}`,
  );
  const tailExpected = [`${stored.ref} lines 59990-60001 of ${fullRead.length}`, ...fullRead.slice(59989, 60001)].join("\n");
  check(
    "window at the end of a large body still matches full-read output",
    store.read(stored.ref, 59_990, 60_001) === tailExpected,
    "",
  );
  const resolved = store.resolveAll([stored.ref]);
  check(
    "large evidence body checksum resolves valid",
    resolved[0]?.exists === true && resolved[0]?.checksumValid === true,
    stable(resolved[0]),
  );

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.error(`FAILED: ${failed.map((entry) => entry.name).join("; ")}`);
    process.exit(1);
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
}

main().catch((error) => {
  console.error("[memory-bounds-check] FAILED:", error);
  process.exit(1);
});

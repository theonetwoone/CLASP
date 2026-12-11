// Run-history retention. `.clasp/runs` grows once per run and nothing ever removed
// it (measured: 37 dirs / 695 files / 2.59 MB, oldest five weeks). This prunes old
// run directories under an explicit policy and reports exactly what it did.
//
// Deliberately conservative: it only touches directories that LOOK like run dirs,
// never removes a protected run, never removes anything newer than the age floor,
// never follows a symlink, and refuses to delete when it cannot read a candidate.

import * as fs from "fs";
import * as path from "path";

import { GoalRecord } from "../kernel/contracts";

export interface RetentionPolicy {
  /** Newest N run directories are always kept, whatever their age. */
  keepRuns: number;
  /** Runs modified within this many days are always kept. */
  keepDays: number;
  /** Runs this predicate protects are never removed (active goal, current run). */
  protect?: (runId: string) => boolean;
  /** Report what would be removed without removing anything. */
  dryRun?: boolean;
}

export interface RetentionReport {
  /** Run-looking directories found under .clasp/runs. */
  scanned: number;
  /** Run ids removed (or that would be removed, when dryRun). */
  removed: string[];
  kept: number;
  /** Directories that were considered but deliberately left alone. */
  skipped: Array<{ runId: string; reason: string }>;
  /**
   * Run ids the caller's `protect` predicate claimed. Kept as its own list, not just
   * as `skipped` rows, because "this old run is still load-bearing for a live goal" is
   * the answer a reader needs — the count alone hides which ones survive and why.
   */
  protected: string[];
  freedBytes: number;
  dryRun: boolean;
}

/**
 * The protect predicate a session's retention pass uses, in one place.
 *
 * It answers "may this run directory be deleted?" with exactly three facts: the run
 * about to start, the run still active, and every run a live goal still references.
 * Nothing else is protected — a predicate that quietly widened would shrink pruning
 * forever (the program's own risk register names that).
 */
export function retentionProtect(opts: {
  currentRunId: string;
  activeRunId?: string;
  goals: GoalRecord[];
}): (runId: string) => boolean {
  const referenced = new Set(runIdsReferencedByGoals(opts.goals));
  return (runId: string): boolean =>
    runId === opts.currentRunId || runId === opts.activeRunId || referenced.has(runId);
}

/**
 * Run ids every live goal still references.
 *
 * WHY THIS EXISTS. Evidence lives INSIDE run directories (`kernel/evidence-store.ts`
 * writes `<root>/.clasp/runs/<runId>/evidence/…`), and a `evidence://<runId>/<entry>`
 * ref is only resolvable while that directory exists: `loop.ts` requires
 * `checksumValid === true` to reopen a ref, and `core-kernel.ts` fails a criterion
 * whose refs are gone. Retention's own doc comment has claimed since it was written
 * that goal references are kept while the caller protected only the active run — so an
 * old run a paused goal still pointed at was deletable, and the goal silently lost its
 * proof. This computes the set that claim needs.
 *
 * Read from every place a goal can hold a durable reference: `checkpoints`,
 * `evidenceRefs`, and each criterion's own `evidenceRefs`.
 */
export function runIdsReferencedByGoals(goals: GoalRecord[]): string[] {
  const ids = new Set<string>();
  const take = (ref: unknown): void => {
    // `evidence://<runId>/<entryId>`; run ids never contain a slash, entry ids never do.
    const match = /^evidence:\/\/([^/\s]+)\//.exec(String(ref ?? "").trim());
    if (match) ids.add(match[1]);
  };
  for (const goal of goals) {
    for (const ref of goal.checkpoints || []) take(ref);
    for (const ref of goal.evidenceRefs || []) take(ref);
    for (const criterion of goal.contract?.criteria || []) {
      for (const ref of criterion.evidenceRefs || []) take(ref);
    }
  }
  return [...ids].sort();
}

/** Is this a run directory? Two mechanical signals, both observed in real projects:
 *  1. the name matches CLASP's own run id shape (`run_<base36>_<rand>`, `newRunId()`);
 *  2. it holds the artefacts a run writes (`task-contract.json`, `ledger.jsonl`, `run.json`).
 *  A stray directory that merely contains an `evidence/` folder is NOT a run — it is
 *  reported as skipped rather than deleted. */
function looksLikeRunDir(abs: string, name: string): boolean {
  if (/^run_[A-Za-z0-9_-]+$/.test(name)) return true;
  try {
    const entries = fs.readdirSync(abs);
    return entries.some((entry) => entry === "task-contract.json" || entry === "ledger.jsonl" || entry === "run.json");
  } catch {
    return false;
  }
}

function directoryBytes(abs: string): number {
  let total = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(child);
        else total += fs.statSync(child).size;
      } catch {
        // unreadable child — its bytes are simply not counted
      }
    }
  };
  walk(abs);
  return total;
}

/**
 * Remove old run directories under `<root>/.clasp/runs` per the policy.
 * Returns what happened; never throws on a single unreadable run.
 */
export function pruneRunHistory(root: string, policy: RetentionPolicy): RetentionReport {
  const runsRoot = path.join(root, ".clasp", "runs");
  const report: RetentionReport = {
    scanned: 0,
    removed: [],
    kept: 0,
    skipped: [],
    protected: [],
    freedBytes: 0,
    dryRun: policy.dryRun === true,
  };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(runsRoot, { withFileTypes: true });
  } catch {
    return report; // no history yet is not a failure
  }
  const cutoff = Date.now() - policy.keepDays * 24 * 60 * 60 * 1000;
  const candidates: Array<{ runId: string; abs: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const abs = path.join(runsRoot, entry.name);
    if (!looksLikeRunDir(abs, entry.name)) {
      report.skipped.push({ runId: entry.name, reason: "not a run directory (no ledger/run artefacts)" });
      continue;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(abs).mtimeMs;
    } catch {
      report.skipped.push({ runId: entry.name, reason: "unreadable" });
      continue;
    }
    candidates.push({ runId: entry.name, abs, mtimeMs });
  }
  report.scanned = candidates.length;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keep = Math.max(0, policy.keepRuns);
  for (let index = 0; index < candidates.length; index += 1) {
    const run = candidates[index];
    if (index < keep) {
      report.kept += 1;
      continue;
    }
    if (run.mtimeMs >= cutoff) {
      report.kept += 1;
      continue;
    }
    if (policy.protect?.(run.runId)) {
      report.kept += 1;
      report.skipped.push({ runId: run.runId, reason: "protected" });
      report.protected.push(run.runId);
      continue;
    }
    const bytes = directoryBytes(run.abs);
    if (!report.dryRun) {
      try {
        fs.rmSync(run.abs, { recursive: true, force: false });
      } catch (error) {
        report.skipped.push({
          runId: run.runId,
          reason: `could not remove: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
    }
    report.removed.push(run.runId);
    report.freedBytes += bytes;
  }
  return report;
}

/** One line a caller can print or log without inventing its own wording. */
export function renderRetentionReport(report: RetentionReport): string {
  const named = (ids: string[], max = 6): string => {
    const shown = ids.slice(0, max).join(", ");
    return ids.length > max ? `${shown} +${ids.length - max} more` : shown;
  };
  if (!report.scanned) return "run history: nothing to prune";
  if (!report.removed.length) {
    return (
      `run history: ${report.kept} run(s) kept, nothing removable` +
      (report.protected.length ? ` — protected: ${named(report.protected)}` : "") +
      (report.skipped.length ? ` (${report.skipped.length} skipped)` : "")
    );
  }
  const mb = (report.freedBytes / (1024 * 1024)).toFixed(2);
  return (
    `run history: ${report.dryRun ? "would remove" : "removed"} ${report.removed.length} run(s) ` +
    `(freed ${mb} MB), ${report.kept} kept` +
    (report.protected.length ? `, ${report.protected.length} protected (${named(report.protected)})` : "") +
    (report.skipped.length ? `, ${report.skipped.length} skipped` : "")
  );
}

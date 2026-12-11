// Host verification — the run's own check against the PROJECT'S OWN
// verification command.
//
// WHY: finish used to be accepted on the model's word plus evidence records.
// Nothing ran the project's own build/test/lint command, so a run could report
// success while the workspace it produced does not build. This module runs that
// command with a hard per-command timeout, a bounded output tail, and a result
// that states exactly what ran, where, with which exit code, how long it took,
// and what it printed.
//
// It never claims verification it did not observe:
//  - the command comes from `detectTestCommand` (the SAME detector the
//    `run_tests` tool uses), never from model output;
//  - nothing detected is a REPORTED reason (`no project command detected`), not
//    a pass and not a failure;
//  - a timeout is reported as `timed out after Ns` and counts as a FAILED
//    verification (never a silent success, never an unbounded hang);
//  - `verified` is true only when a command actually ran and exited 0, and
//    every other outcome carries an explicit `unverified` note, so a caller can
//    never turn a skip into a verified success.
//
// This step is deliberately narrow: one detected command, one bounded run, one
// honest receipt. It does not decide the run's fate — the finish gate does.

import * as path from "path";

import { detectTestCommand, executeCommand, type ExecResult } from "../tools/shell";

/** Why the project's own check did not run. Machine-readable, per policy. */
export type HostVerificationSkipReason =
  | "no project command detected"
  | "nothing mutated"
  | "no time left"
  | "disabled by policy";

/** The exact phrase a finish must carry when the workspace could not be verified. */
export const HOST_VERIFICATION_UNVERIFIED_MARKER = "unverified: no project check available";

/** Wall-clock budget for one project check. */
export const HOST_VERIFICATION_DEFAULT_TIMEOUT_MS = 120_000;

/** How much of a command's output is kept (the tail is where failures speak). */
export const HOST_VERIFICATION_TAIL_CHARS = 1_200;

/** Bounded list of run-changed paths kept for attribution. */
export const HOST_VERIFICATION_MAX_PATHS = 20;

export interface HostVerificationCommandReceipt {
  /** The exact command line, from the project's own configuration. */
  command: string;
  /** Absolute working directory the command ran in. */
  cwd: string;
  /** Process exit code; null when the command never produced one. */
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** The enforced timeout, in seconds (the shell runner works in seconds). */
  timeoutSeconds: number;
  /** Total characters the command produced (before the tail cap). */
  outputChars: number;
  /** Bounded tail of the command's output. */
  outputTail: string;
  /** True only when the command finished with exit code 0 inside its timeout. */
  ok: boolean;
  /** Set when the command could not be started or did not complete. */
  error?: string;
}

export interface HostVerificationResult {
  /** True when a detected project command was actually executed. */
  ran: boolean;
  /** True only when every executed command exited 0 inside its timeout. */
  ok: boolean;
  /** Explicit success claim: ran && ok. Never true for a skip or a failure. */
  verified: boolean;
  /** Machine-readable reason the check did not run. */
  reason?: HostVerificationSkipReason;
  /** One-line honest statement of what happened. */
  reasonText: string;
  /** Present whenever the workspace was NOT verified; carries the marker. */
  unverified?: string;
  commands: HostVerificationCommandReceipt[];
  /** Bounded, caller-supplied list of paths this run changed (attribution). */
  changedPaths?: string[];
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  root: string;
  runId: string;
}

export interface HostVerificationSkipOpts {
  root: string;
  runId: string;
  /** Extra machine-readable detail for `no time left` / `disabled by policy`. */
  detail?: string;
  changedPaths?: string[];
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Keep the END of the output: failures print their reason last. */
export function boundedOutputTail(
  text: string,
  maxChars: number = HOST_VERIFICATION_TAIL_CHARS,
): string {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").trimEnd();
  if (clean.length <= maxChars) return clean;
  const omitted = clean.length - maxChars;
  return `…[${omitted} chars omitted]…\n${clean.slice(clean.length - maxChars)}`;
}

function reasonTextFor(reason: HostVerificationSkipReason, root: string, detail?: string): string {
  switch (reason) {
    case "no project command detected":
      return (
        `no test/check command was detected in ${root} ` +
        "(package.json test script, Cargo.toml, go.mod, Makefile test target, or pytest markers)"
      );
    case "nothing mutated":
      return "this run changed no workspace files, so there is nothing to verify";
    case "no time left":
      return `host verification was skipped: ${detail || "the run was aborted or had no verification budget"}`;
    case "disabled by policy":
      return `host verification is turned off for this run${detail ? ` (${detail})` : ""}`;
  }
}

/**
 * Build the honest result for a caller that decided not to run the project's
 * check (policy off, no mutation, no budget). Exported so the finish gate can
 * report `disabled by policy` without reaching into this module's internals.
 */
export function hostVerificationSkipped(
  reason: HostVerificationSkipReason,
  opts: HostVerificationSkipOpts,
): HostVerificationResult {
  const at = nowIso();
  const paths = Array.isArray(opts.changedPaths)
    ? opts.changedPaths.map(String).slice(0, HOST_VERIFICATION_MAX_PATHS)
    : undefined;
  return {
    ran: false,
    ok: false,
    verified: false,
    reason,
    reasonText: reasonTextFor(reason, path.resolve(String(opts.root || ".")), opts.detail),
    // "nothing mutated" is a read-only answer: the spec is that such a run has
    // nothing to verify, so it does not carry an unproven-workspace warning.
    // Everything else could have been verified and was not — say so.
    ...(reason === "nothing mutated"
      ? {}
      : { unverified: `${HOST_VERIFICATION_UNVERIFIED_MARKER} (${reason})` }),
    commands: [],
    ...(paths ? { changedPaths: paths } : {}),
    durationMs: 0,
    startedAt: at,
    finishedAt: at,
    root: path.resolve(String(opts.root || ".")),
    runId: String(opts.runId || ""),
  };
}

/**
 * One command run, bounded by the runner's timeout, with an abort escape.
 *
 * On abort the abandoned run is NOT left unaccounted: it is still bounded by the
 * runner's own timeout/kill-tree, and the caller reports the check as unverified
 * rather than waiting for it (`executeCommand` does not expose its child, so a
 * cancelled check cannot be killed early from here).
 */
async function runBounded(
  command: string,
  root: string,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<{ status: "done"; value: ExecResult | { error: string } } | { status: "aborted" }> {
  // executeCommand never rejects by contract; keep that guarantee local so a
  // broken runner is reported as a failed verification, not a thrown finish.
  const work: Promise<ExecResult | { error: string }> = executeCommand(
    command,
    root,
    timeoutSeconds,
  ).catch((error: unknown) => ({
    error: error instanceof Error ? error.message : String(error),
  }));
  if (!signal) return { status: "done", value: await work };
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<{ status: "aborted" }>((resolve) => {
    onAbort = () => resolve({ status: "aborted" });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      work.then((value) => ({ status: "done" as const, value })),
      aborted,
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Run the project's own verification command, bounded and reported.
 *
 * `onlyIfMutated` — a read-only answer has nothing to verify. Mutation is read
 * from `changedPaths`: a DEFINED but EMPTY list means "this run changed
 * nothing" and the check is skipped with reason `nothing mutated`; an omitted
 * list means the caller already established mutation elsewhere (the finish path
 * does that from its own write accounting, which may not itemise every path).
 *
 * Never throws and never hangs: a timeout kills the command (the shared shell
 * runner kills the whole tree) and is reported as a failed verification naming
 * the timeout. `timeoutMs <= 0` means the caller has no verification budget
 * left and is reported as `no time left` — never silently skipped.
 */
export async function verifyWorkspace(opts: {
  root: string;
  runId: string;
  changedPaths?: string[];
  onlyIfMutated?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<HostVerificationResult> {
  const root = path.resolve(String(opts?.root || "."));
  const runId = String(opts?.runId || "");
  const startedAt = nowIso();
  const started = Date.now();
  const paths = Array.isArray(opts?.changedPaths)
    ? opts.changedPaths.map(String).slice(0, HOST_VERIFICATION_MAX_PATHS)
    : undefined;
  const base = { root, runId, ...(paths ? { changedPaths: paths } : {}) };

  try {
    if (opts?.signal?.aborted) {
      return hostVerificationSkipped("no time left", {
        ...base,
        detail: "the run was already aborted",
      });
    }
    if (opts?.onlyIfMutated === true && Array.isArray(opts.changedPaths) && opts.changedPaths.length === 0) {
      return hostVerificationSkipped("nothing mutated", { ...base, changedPaths: [] });
    }
    const timeoutMs = Math.floor(Number(opts?.timeoutMs ?? HOST_VERIFICATION_DEFAULT_TIMEOUT_MS));
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return hostVerificationSkipped("no time left", {
        ...base,
        detail: "the verification budget was zero",
      });
    }
    const command = detectTestCommand(root);
    if (!command) return hostVerificationSkipped("no project command detected", base);

    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const outcome = await runBounded(command, root, timeoutSeconds, opts?.signal);
    const durationMs = Date.now() - started;
    const receipt: HostVerificationCommandReceipt =
      outcome.status === "aborted"
        ? {
            command,
            cwd: root,
            exitCode: null,
            durationMs,
            timedOut: false,
            timeoutSeconds,
            outputChars: 0,
            outputTail: "",
            ok: false,
            error: "the run was aborted before this check finished",
          }
        : "error" in outcome.value
          ? {
              command,
              cwd: root,
              exitCode: null,
              durationMs,
              timedOut: false,
              timeoutSeconds,
              outputChars: 0,
              outputTail: "",
              ok: false,
              error: outcome.value.error,
            }
          : {
              command,
              cwd: root,
              exitCode: outcome.value.exitCode,
              durationMs,
              timedOut: outcome.value.timedOut,
              timeoutSeconds,
              outputChars: outcome.value.output.length,
              outputTail: boundedOutputTail(outcome.value.output),
              ok: !outcome.value.timedOut && outcome.value.exitCode === 0,
            };

    const ok = receipt.ok;
    const failedBecause = receipt.timedOut
      ? `timed out after ${timeoutSeconds}s`
      : receipt.error
        ? `did not complete (${receipt.error})`
        : `exit code ${receipt.exitCode ?? "unknown"}`;
    return {
      ran: true,
      ok,
      verified: ok,
      reasonText: ok
        ? `project check passed: ${command} (exit 0, ${durationMs}ms, cwd ${root})`
        : `project check failed: ${command} ${failedBecause} (cwd ${root})`,
      ...(ok
        ? {}
        : { unverified: `unverified: project check failed (${command} ${failedBecause})` }),
      commands: [receipt],
      ...(paths ? { changedPaths: paths } : {}),
      durationMs,
      startedAt,
      finishedAt: nowIso(),
      root,
      runId,
    };
  } catch (error) {
    // A detector or runner crash is an unverified workspace, stated plainly —
    // never a silent pass and never a thrown finish.
    const message = error instanceof Error ? error.message : String(error);
    return {
      ran: false,
      ok: false,
      verified: false,
      reasonText: `host verification could not start: ${message}`,
      unverified: `${HOST_VERIFICATION_UNVERIFIED_MARKER} (host verification could not start: ${message})`,
      commands: [],
      ...(paths ? { changedPaths: paths } : {}),
      durationMs: Date.now() - started,
      startedAt,
      finishedAt: nowIso(),
      root,
      runId,
    };
  }
}

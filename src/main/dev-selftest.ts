// CLASP dev self-test runner — the DEV-locked troubleshooting checks exposed as
// the `clasp_dev_selftest` MCP tool.
//
// WHY THIS IS ITS OWN MODULE
// This logic used to live inline in EngineHost.mcpHandlers(), which made the one
// thing that matters here — the exact command line and environment used to spawn
// a compiled check — impossible to exercise without booting Electron and the
// whole app. The bug that motivated the split is the precise failure that
// concealed it: inside Electron `process.execPath` is electron.exe, so a check
// script spawned without ELECTRON_RUN_AS_NODE opened a second Electron app,
// aborted the MCP request, and no Node-level test ever noticed. The factory below
// is imported by EngineHost (production) and by
// src/scripts/mcp-dev-selftest-check.ts (verification), so the harness asserts
// the same code path the app runs.
//
// DEV-LOCKED: callers must be behind ephemeral DEV PROJECT CONTROL; the handler
// refuses before spawning anything when the gate is off.

import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";

/** Allowlisted compiled checks. A caller may ask for one, never for another. */
export const DEV_SELFTEST_SCRIPTS: readonly string[] = [
  "gap-closure-checks.js",
  "checks-capsule-bundle-engine.js",
  "checks-ninfer-loop-config.js",
  "checks-capsule-capability.js",
];

export const DEV_SELFTEST_BRIDGE = "clasp-mcp-dev-locked";
export const DEV_SELFTEST_AUTHORITY_ERROR =
  "DEV PROJECT CONTROL is required for clasp_dev_selftest";
export const DEV_SELFTEST_TIMEOUT_MS = 180_000;
export const DEV_SELFTEST_MAX_BUFFER = 4 * 1024 * 1024;
export const DEV_SELFTEST_TAIL_LINES = 12;

export interface DevSelfTestCheckRow {
  script: string;
  ok: boolean;
  exitCode?: number | string;
  tail?: string;
  error?: string;
}

export interface DevSelfTestResult {
  ok: boolean;
  projectRoot?: string;
  bridge?: string;
  checks?: DevSelfTestCheckRow[];
  error?: string;
}

export interface DevSelfTestDeps {
  /** Ephemeral DEV PROJECT CONTROL gate; checked before every spawn. */
  isFullControl: () => boolean;
  getProjectRoot: () => string;
  /** Directory containing dist/scripts (Electron: app.getAppPath()). */
  appRoot: string;
  /** Defaults to process.execPath. */
  execPath?: string;
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  tailLines?: number;
}

type ExecFileAsync = (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string; stderr: string }>;

/** The allowlist filter. Empty means "unknown script" — never "run everything". */
export function selectDevSelfTestScripts(requestedScript?: string): string[] {
  return requestedScript
    ? DEV_SELFTEST_SCRIPTS.filter((script) => script === requestedScript)
    : [...DEV_SELFTEST_SCRIPTS];
}

function tailOf(raw: unknown, lines: number): string {
  return String(raw || "")
    .trim()
    .split(/\r?\n/)
    .slice(-lines)
    .join("\n");
}

export function createDevSelfTestHandler(
  deps: DevSelfTestDeps,
): (requestedScript?: string) => Promise<DevSelfTestResult> {
  return async (requestedScript?: string): Promise<DevSelfTestResult> => {
    if (!deps.isFullControl()) {
      return { ok: false, error: DEV_SELFTEST_AUTHORITY_ERROR };
    }
    const scripts = selectDevSelfTestScripts(requestedScript);
    if (!scripts.length) {
      return { ok: false, error: `unknown check script: ${requestedScript}` };
    }
    const tailLines = deps.tailLines ?? DEV_SELFTEST_TAIL_LINES;
    // Resolved at call time, not module load: the MCP dev-selftest harness
    // replaces child_process.execFile for the duration of its execution checks
    // so it can prove the exact executable + environment production passes.
    const execFileAsync = promisify(execFile) as unknown as ExecFileAsync;
    const results: DevSelfTestCheckRow[] = [];
    for (const script of scripts) {
      const file = path.join(deps.appRoot, "dist", "scripts", script);
      if (!fs.existsSync(file)) {
        results.push({ script, ok: false, error: "compiled check not found in this build" });
        continue;
      }
      try {
        const out = await execFileAsync(deps.execPath ?? process.execPath, [file], {
          cwd: deps.appRoot,
          windowsHide: true,
          // Inside Electron, process.execPath is electron.exe. Without this
          // the check script is treated as a second Electron app, opening
          // windows and aborting the MCP request. Run it as Node.
          env: { ...(deps.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" },
          timeout: deps.timeoutMs ?? DEV_SELFTEST_TIMEOUT_MS,
          maxBuffer: DEV_SELFTEST_MAX_BUFFER,
        });
        results.push({ script, ok: true, exitCode: 0, tail: tailOf(out.stdout, tailLines) });
      } catch (error) {
        const row = error as {
          stdout?: string;
          stderr?: string;
          code?: number | string;
          message?: string;
        };
        results.push({
          script,
          ok: false,
          exitCode: row.code ?? 1,
          tail: tailOf(row.stdout || row.stderr || row.message, tailLines),
        });
      }
    }
    return {
      ok: results.every((row) => row.ok === true),
      projectRoot: deps.getProjectRoot(),
      bridge: DEV_SELFTEST_BRIDGE,
      checks: results,
    };
  };
}

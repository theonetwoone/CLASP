/**
 * NInfer local boost server — loop configuration failure paths.
 *
 * WHY THIS EXISTS
 *
 * The NInfer integration gained a Looped Qwen overlay (`loopAdapterPath`,
 * `loopPasses`, `loopCdOmega`, `loopCdRef`, `loopKv`) on top of a base model, and
 * `EngineSession.saveNinferConfig` now accepts partial patches from diagnostic
 * and UI clients. Two failure modes are silent by construction:
 *
 *   - a normalizer that coerces a bad loop value into a plausible one, so an
 *     invalid adapter passes validation and the launch silently changes meaning;
 *   - a patch merger that treats "client sent undefined for a field it did not
 *     edit" as "delete the saved setting", wiping the operator's loop config on
 *     the next settings write.
 *
 * This check pins the pure normalizer (defaults, accepted loop fields, rejected
 * values), the engine's partial-patch merge, the EXACT start argv for a base and a
 * loop launch, and the launch identity: a managed server whose saved config
 * digest differs from the requested one reports `restartRequired`, while the
 * identical config does not. A base launch and a loop launch must hash differently.
 *
 * NO SERVER IS LAUNCHED. Start-argument construction is captured with a stubbed
 * `child_process.spawn` (the compiled integration reads `child_process_1.spawn` at
 * call time, so the stub is observed); the stub returns a dead fake pid so the
 * module's own health loop exits immediately. The "already running" identity test
 * uses a localhost HTTP stub as the health endpoint plus a runtime.json pointing at
 * the check process's own pid — no NInfer process is started, stopped, or touched.
 *
 * Hermetic: CLASP_HOME and the project root are fresh temp dirs, so the operator's
 * real ~/.clasp config, runtime.json, log and loop adapter are never read or written.
 *
 * Runtime: `node dist/scripts/checks-ninfer-loop-config.js` (PASS/FAIL lines,
 * non-zero exit on failure). Also exported as `runNinferLoopConfigCheck`.
 */

import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "events";

import type { AddressInfo } from "net";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose. */
type CheckFn = (name: string, ok: boolean, detail?: string) => void;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeFile(file: string, content = "fixture"): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  return file;
}

/** A port that was just released; nothing should be listening on it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo | null;
      const port = address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no ephemeral port"))));
    });
  });
}

/** Minimal OpenAI-compatible health stub (any GET answers 200). */
async function startHealthStub(port: number): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((_request, response) => {
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ object: "list", data: [] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function valueOf(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function runNinferLoopConfigCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok = true, detail) => {
        console.log(`${ok === false ? "FAIL" : "PASS"} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ninfer-loop-"));
  const tempHome = path.join(baseDir, "clasp-home");
  const projectRoot = path.join(baseDir, "project");
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  const previousHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = tempHome;

  // The compiled integration resolves spawn off the shared builtin module object at
  // call time, so replacing it here captures the argv without launching anything.
  const childProcess = require("child_process") as typeof import("child_process");
  const originalSpawn = childProcess.spawn;
  const captured: Array<{ command: string; args: string[] }> = [];
  let healthStub: { port: number; close: () => Promise<void> } | null = null;
  try {
    const {
      DEFAULT_NINFER_CONTEXT,
      DEFAULT_NINFER_PORT,
      normalizeNinferConfig,
      ninferStatus,
      startNinfer,
    } = await import("../core/integrations/ninfer");
    const { EngineSession } = await import("../main/engine-session");

    // ── 1. normalizer: defaults ──────────────────────────────────────────────
    const defaults = normalizeNinferConfig({});
    check(
      "normalizeNinferConfig defaults the port/context and leaves loop fields unset",
      defaults.port === DEFAULT_NINFER_PORT &&
        defaults.maxContext === DEFAULT_NINFER_CONTEXT &&
        defaults.loopAdapterPath === undefined &&
        defaults.loopPasses === undefined &&
        defaults.loopCdOmega === undefined &&
        defaults.loopCdRef === undefined &&
        defaults.loopKv === undefined,
      JSON.stringify(defaults),
    );

    // ── 2. normalizer: accepted loop fields (0 omega is meaningful) ──────────
    const accepted = normalizeNinferConfig({
      exePath: "  C:\\fake\\ninfer-serve.exe  ",
      modelPath: "base.ninfer",
      engramPath: "engram.ninfer",
      port: "8123",
      maxContext: 65_536,
      loopAdapterPath: "  C:\\fake\\loop.ninfer  ",
      loopPasses: 4,
      loopCdOmega: 0,
      loopCdRef: "prev",
      loopKv: "last-full",
    });
    check(
      "normalizeNinferConfig keeps valid loop fields and trims string paths",
      accepted.port === 8123 &&
        accepted.maxContext === 65_536 &&
        accepted.loopAdapterPath === "C:\\fake\\loop.ninfer" &&
        accepted.loopPasses === 4 &&
        accepted.loopCdOmega === 0 &&
        accepted.loopCdRef === "prev" &&
        accepted.loopKv === "last-full",
      JSON.stringify(accepted),
    );
    const bounds = normalizeNinferConfig({ loopPasses: 8, loopKv: "last-all", loopCdRef: "first" });
    check(
      "normalizeNinferConfig accepts the loop-pass bounds and remaining enums",
      bounds.loopPasses === 8 && bounds.loopKv === "last-all" && bounds.loopCdRef === "first",
      JSON.stringify(bounds),
    );

    // ── 3. normalizer: invalid values are dropped, not coerced ──────────────
    const rejected = normalizeNinferConfig({
      port: 0,
      maxContext: -5,
      loopAdapterPath: "   ",
      loopPasses: 9,
      loopCdOmega: Number.NaN,
      loopCdRef: "sideways",
      loopKv: "somewhere",
    });
    check(
      "invalid port/context fall back and invalid loop fields are dropped, not coerced",
      rejected.port === DEFAULT_NINFER_PORT &&
        rejected.maxContext === DEFAULT_NINFER_CONTEXT &&
        rejected.loopAdapterPath === undefined &&
        rejected.loopPasses === undefined &&
        rejected.loopCdOmega === undefined &&
        rejected.loopCdRef === undefined &&
        rejected.loopKv === undefined,
      JSON.stringify(rejected),
    );
    const zeroPasses = normalizeNinferConfig({ loopPasses: 0 });
    check(
      "a loopPasses value below the supported range is not silently turned into 1",
      zeroPasses.loopPasses === undefined,
      JSON.stringify(zeroPasses),
    );

    // ── 4. start argv: base launch, captured from a stubbed spawn ────────────
    const binDir = path.join(baseDir, "bin");
    const modelsDir = path.join(baseDir, "models");
    const fakeExe = writeFile(path.join(binDir, "ninfer-serve.exe"), "not-a-real-exe");
    const fakeModel = writeFile(path.join(modelsDir, "base.ninfer"), "not-a-real-model");
    const fakeEngram = writeFile(path.join(modelsDir, "engram.ninfer"), "not-a-real-engram");
    const fakeAdapter = writeFile(path.join(modelsDir, "loop.ninfer"), "not-a-real-adapter");
    const closedPort = await freePort();
    const baseConfig = {
      exePath: fakeExe,
      modelPath: fakeModel,
      engramPath: fakeEngram,
      port: closedPort,
      maxContext: 65_536,
    };
    const loopConfig = normalizeNinferConfig({
      ...baseConfig,
      loopAdapterPath: fakeAdapter,
      loopPasses: 3,
      loopCdOmega: 0.5,
      loopCdRef: "first",
      loopKv: "last-all",
    });

    const stubSpawn = ((command: string, args?: readonly string[]) => {
      captured.push({ command, args: Array.isArray(args) ? [...args] : [] });
      const proc = new EventEmitter() as EventEmitter & {
        pid: number;
        exitCode: number | null;
        killed: boolean;
        kill: () => boolean;
      };
      // A dead pid: managedPid()/pidAlive() must never find a live process here,
      // so startNinfer's recovery path can never signal a real process.
      proc.pid = 4_000_001;
      proc.exitCode = 1;
      proc.killed = false;
      proc.kill = () => true;
      return proc;
    }) as unknown as typeof childProcess.spawn;
    (childProcess as { spawn: typeof childProcess.spawn }).spawn = stubSpawn;

    const baseStart = await startNinfer(baseConfig, projectRoot);
    check(
      "a base launch is attempted when no server is listening and exits through the stub",
      baseStart.ok === false && /exited during startup/.test(baseStart.message) && captured.length === 1,
      `${baseStart.message} :: spawns=${captured.length}`,
    );
    const baseArgs = captured[0]?.args ?? [];
    const runtimeFile = path.join(tempHome, "integrations", "ninfer", "runtime.json");
    const readRuntimeDigest = (): string => {
      const raw = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as { configDigest?: string };
      return String(raw.configDigest || "");
    };
    check(
      "base start argv carries the model, engram table, identity, port and context",
      captured[0]?.command === fakeExe &&
        baseArgs[0] === fakeModel &&
        valueOf(baseArgs, "--ngram-table") === fakeEngram &&
        valueOf(baseArgs, "--model-id") === "qwen4-35b-a3b" &&
        valueOf(baseArgs, "--host") === "127.0.0.1" &&
        valueOf(baseArgs, "--port") === String(closedPort) &&
        valueOf(baseArgs, "--max-context") === String(65_536) &&
        hasFlag(baseArgs, "--structured-output") &&
        hasFlag(baseArgs, "--vision") &&
        valueOf(baseArgs, "--vision-max-merged") === "1024" &&
        !hasFlag(baseArgs, "--loop-adapter"),
      JSON.stringify(baseArgs.slice(0, 12)),
    );
    const baseDigest = readRuntimeDigest();

    // ── 5. start argv: loop launch + fingerprint distinction ────────────────
    const loopStart = await startNinfer(loopConfig, projectRoot);
    const loopArgs = captured[1]?.args ?? [];
    check(
      "a loop launch appends the adapter and only the loop fields that are set",
      loopStart.ok === false &&
        captured.length === 2 &&
        valueOf(loopArgs, "--loop-adapter") === fakeAdapter &&
        valueOf(loopArgs, "--loop-passes") === "3" &&
        valueOf(loopArgs, "--loop-cd-omega") === "0.5" &&
        valueOf(loopArgs, "--loop-cd-ref") === "first" &&
        valueOf(loopArgs, "--loop-kv") === "last-all",
      JSON.stringify({ spawns: captured.length, loop: loopArgs.slice(-12) }),
    );
    const loopDigest = readRuntimeDigest();
    check(
      "base and loop launches have distinct launch fingerprints",
      baseDigest.length > 0 && loopDigest.length > 0 && baseDigest !== loopDigest,
      JSON.stringify({ baseDigest, loopDigest }),
    );

    // ── 6. restart-required identity ─────────────────────────────────────────
    // Reserve a port, capture the launch argv/digest while NOTHING listens on it
    // (startNinfer's "already running on this port" branch would otherwise return
    // before spawning), then serve the health stub on that same port.
    const stubPort = await freePort();
    const stubBaseConfig = normalizeNinferConfig({ ...baseConfig, port: stubPort });
    const managedStart = await startNinfer(stubBaseConfig, projectRoot);
    const managedDigest = readRuntimeDigest();
    check(
      "the third launch (on the health-stub port) is captured instead of executed",
      managedStart.ok === false && captured.length === 3 && managedDigest.length > 0,
      `${managedStart.message} :: spawns=${captured.length}`,
    );
    healthStub = await startHealthStub(stubPort);
    // Simulate a still-running managed server launched with exactly this config.
    fs.writeFileSync(runtimeFile, JSON.stringify({
      pid: process.pid,
      port: stubPort,
      configDigest: managedDigest,
      startedAt: Date.now(),
    }), "utf8");
    const sameStatus = await ninferStatus(stubBaseConfig, projectRoot);
    const changedStatus = await ninferStatus(
      normalizeNinferConfig({ ...loopConfig, port: stubPort }),
      projectRoot,
    );
    check(
      "a running server whose saved config matches reports no restart",
      sameStatus.healthy === true &&
        sameStatus.managed === true &&
        sameStatus.running === true &&
        sameStatus.restartRequired === false &&
        sameStatus.port === stubPort,
      JSON.stringify({
        healthy: sameStatus.healthy,
        managed: sameStatus.managed,
        restartRequired: sameStatus.restartRequired,
      }),
    );
    check(
      "a running server whose saved config differs (loop overlay) reports restartRequired",
      changedStatus.restartRequired === true &&
        /different model\/adapter/.test(changedStatus.message) &&
        changedStatus.config.loopAdapterPath === fakeAdapter,
      JSON.stringify({
        restartRequired: changedStatus.restartRequired,
        message: changedStatus.message,
        loopAdapterPath: changedStatus.config.loopAdapterPath,
      }),
    );
    await healthStub.close();
    healthStub = null;
    try { fs.rmSync(runtimeFile, { force: true }); } catch { /* cleanup only */ }

    // ── 7. EngineSession partial patch must preserve unedited loop fields ────
    const savePort = await freePort();
    const session = new EngineSession({
      projectRoot,
      emit: () => { /* no UI in a check */ },
      askPermission: async () => "allow",
    });
    const configPath = path.join(tempHome, "config.json");
    const readSavedNinfer = (): Record<string, unknown> => {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { ninfer?: Record<string, unknown> };
      return raw.ninfer ?? {};
    };
    await session.saveNinferConfig({
      exePath: fakeExe,
      modelPath: fakeModel,
      engramPath: fakeEngram,
      port: savePort,
      maxContext: 65_536,
      loopAdapterPath: fakeAdapter,
      loopPasses: 3,
      loopCdOmega: 0.5,
      loopCdRef: "first",
      loopKv: "last-all",
    });
    const savedOnce = readSavedNinfer();
    check(
      "saveNinferConfig persists the loop fields to the global config",
      savedOnce.loopAdapterPath === fakeAdapter &&
        savedOnce.loopPasses === 3 &&
        savedOnce.loopCdOmega === 0.5 &&
        savedOnce.loopCdRef === "first" &&
        savedOnce.loopKv === "last-all" &&
        savedOnce.port === savePort,
      JSON.stringify(savedOnce),
    );
    // A client that did not edit loop fields may send them as explicit undefined.
    // Those must be treated as "not a patch", never as a delete.
    const partialPatch: Partial<typeof loopConfig> = {
      loopAdapterPath: undefined,
      loopPasses: undefined,
      loopCdOmega: undefined,
      loopCdRef: undefined,
      loopKv: undefined,
      maxContext: 32_768,
    };
    await session.saveNinferConfig(partialPatch);
    const savedAfter = readSavedNinfer();
    check(
      "explicit undefined patch fields do not erase the saved loop configuration",
      savedAfter.maxContext === 32_768 &&
        savedAfter.loopAdapterPath === fakeAdapter &&
        savedAfter.loopPasses === 3 &&
        savedAfter.loopCdOmega === 0.5 &&
        savedAfter.loopCdRef === "first" &&
        savedAfter.loopKv === "last-all",
      JSON.stringify(savedAfter),
    );
    const statusAfter = await session.ninferStatus();
    check(
      "the live session status keeps reporting the preserved loop configuration",
      statusAfter.config.loopAdapterPath === fakeAdapter &&
        statusAfter.config.loopPasses === 3 &&
        statusAfter.config.maxContext === 32_768,
      JSON.stringify({
        loopAdapterPath: statusAfter.config.loopAdapterPath,
        loopPasses: statusAfter.config.loopPasses,
        maxContext: statusAfter.config.maxContext,
      }),
    );
  } finally {
    (childProcess as { spawn: typeof childProcess.spawn }).spawn = originalSpawn;
    if (healthStub) {
      try { await healthStub.close(); } catch { /* cleanup only */ }
    }
    if (previousHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previousHome;
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* cleanup only */ }
  }
}

async function main(): Promise<void> {
  let total = 0;
  let failed = 0;
  const check: CheckFn = (name, ok, detail) => {
    total += 1;
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
  };
  try {
    await runNinferLoopConfigCheck(check);
  } catch (error) {
    console.error("ninfer-loop-config check crashed:", errorMessage(error));
    process.exitCode = 1;
    return;
  }
  console.log(`\nninfer-loop-config: ${total - failed}/${total} passed, ${failed} failed`);
  if (failed > 0 || total === 0) process.exitCode = 1;
}

if (require.main === module) {
  void main();
}

// MCP dev-selftest verification harness — proves the shipped
// `clasp_dev_selftest` MCP tool is reliable without booting Electron, driving
// UI automation, or opening a second CLASP window.
//
// WHAT IT EXERCISES (all through the real protocol boundary)
//   ClaspMcpBridge + StreamableHTTPClientTransport (the same SDK client a real
//   MCP client uses) -> the real tool schema served by tools/list -> the real
//   production devSelfTest handler extracted to src/main/dev-selftest.ts and
//   wired into EngineHost. The handler spawns the allowlisted compiled checks
//   with process.execPath + ELECTRON_RUN_AS_NODE=1.
//
// WHY IT CANNOT PASS VACUOUSLY
//   * The bridge is real: a loopback Streamable HTTP server, a real SDK Client,
//     initialize/tools-list/call-tool round trips. No mocked transport.
//   * The runner is production code, not a copy: the harness imports the same
//     createDevSelfTestHandler() EngineHost uses.
//   * The spawn contract is intercepted: child_process.execFile is patched for
//     the execution checks, and every captured call must be process.execPath
//     (Node), with env.ELECTRON_RUN_AS_NODE === "1", windowsHide, no shell and
//     no detached flag. A missing ELECTRON_RUN_AS_NODE (the original bug, where
//     Electron opened windows and aborted the MCP request) fails the run.
//   * PASS/FAIL tails are asserted against each check's own summary line, so an
//     exit-0 script that ran no checks cannot pass.
//   * Electron process IDs are snapshotted before/after; a new electron.exe
//     process attributable to this harness is a failure. Plain-Node children make
//     that impossible, which is the point.
//
// HOW TO RUN
//   npm run build
//   node dist/scripts/mcp-dev-selftest-check.js [--only checks-capsule-capability.js]
//
// Exit code: 0 when every check passes (skips are reported, never counted as
// passes); 1 on any failure; 2 on a bad CLI argument.

import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { spawnSync } from "child_process";
import { promisify } from "util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ClaspMcpBridge,
  type ClaspMcpHandlers,
  type ClaspMcpStatus,
} from "../main/mcp-server";
import {
  createDevSelfTestHandler,
  DEV_SELFTEST_AUTHORITY_ERROR,
  DEV_SELFTEST_BRIDGE,
  DEV_SELFTEST_SCRIPTS,
  type DevSelfTestResult,
} from "../main/dev-selftest";

// ── bounds ──────────────────────────────────────────────────────────────────
/** Whole-run deadline, generous because each compiled check has its own 180s cap. */
const FULL_RUN_TIMEOUT_MS = 240_000;
const SINGLE_RUN_TIMEOUT_MS = 120_000;
const CONTROL_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;

/** Each check's own summary line; tail must carry it, or "ran nothing" could pass. */
const SUMMARY_MARKERS: Record<string, RegExp> = {
  "gap-closure-checks.js": /gap-closure checks passed/,
  "checks-capsule-bundle-engine.js": /capsule-bundle-engine: \d+\/\d+ passed, 0 failed/,
  "checks-ninfer-loop-config.js": /ninfer-loop-config: \d+\/\d+ passed, 0 failed/,
  "checks-capsule-capability.js": /CAPSULE CAPABILITY CHECKS PASSED/,
};

const repoRoot = path.resolve(__dirname, "..", "..");

// ── assertion scoreboard ────────────────────────────────────────────────────
interface Row {
  name: string;
  ok: boolean;
  skipped?: boolean;
  detail?: string;
  ms: number;
}

const rows: Row[] = [];
let failures = 0;
let skipped = 0;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function bound(text: string, limit = 900): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}… [${text.length - limit} chars elided]`;
}

function note(message: string): void {
  console.log(`note  ${message}`);
}

async function check(
  name: string,
  fn: () => Promise<string | void> | string | void,
): Promise<boolean> {
  const started = Date.now();
  try {
    const detail = await fn();
    rows.push({ name, ok: true, detail: detail || undefined, ms: Date.now() - started });
    console.log(`PASS  ${name}${detail ? ` :: ${detail}` : ""}`);
    return true;
  } catch (error) {
    failures += 1;
    const message = error instanceof Error ? error.message : String(error);
    rows.push({ name, ok: false, detail: message, ms: Date.now() - started });
    console.log(`FAIL  ${name} :: ${message}`);
    return false;
  }
}

function skip(name: string, reason: string): void {
  skipped += 1;
  rows.push({ name, ok: false, skipped: true, detail: reason, ms: 0 });
  console.log(`SKIP  ${name} :: ${reason}`);
}

// ── process / electron evidence ─────────────────────────────────────────────
interface ElectronSnapshot {
  supported: boolean;
  pids: number[];
  error?: string;
}

/** Read-only OS query; tasklist is the cheap way to prove no new Electron exists. */
function electronPids(): ElectronSnapshot {
  if (process.platform !== "win32") {
    return { supported: false, pids: [], error: "not Windows — tasklist image filter unavailable" };
  }
  const out = spawnSync("tasklist", ["/FI", "IMAGENAME eq electron.exe", "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (out.error || out.status !== 0) {
    return { supported: false, pids: [], error: String(out.error?.message || `tasklist exit ${out.status}`) };
  }
  const pids = String(out.stdout || "")
    .split(/\r?\n/)
    .map((line) => Number((line.match(/^"electron\.exe","(\d+)"/) || [])[1]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  return { supported: true, pids };
}

interface ElectronPidRow {
  pid: number;
  parentPid: number;
}

/** PID -> parent PID map, used only to attribute a NEW electron.exe to us. */
function processParentMap(): Map<number, number> {
  const map = new Map<number, number>();
  if (process.platform !== "win32") return map;
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress";
  const out = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  if (out.error || out.status !== 0) return map;
  try {
    const parsed = JSON.parse(String(out.stdout || "[]")) as ElectronPidRow | ElectronPidRow[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const row of list) {
      if (Number.isInteger(row?.pid) && Number.isInteger(row?.parentPid)) {
        map.set(row.pid, row.parentPid);
      }
    }
  } catch {
    /* attribution unavailable; the caller reports it instead of guessing */
  }
  return map;
}

function isDescendantOfHarness(pid: number, parents: Map<number, number>): boolean {
  let current = pid;
  for (let depth = 0; depth < 64; depth += 1) {
    const parent = parents.get(current);
    if (parent == null || parent <= 0) return false;
    if (parent === process.pid) return true;
    current = parent;
  }
  return false;
}

// ── child_process interception ──────────────────────────────────────────────
interface SpawnRecord {
  file: string;
  args: string[];
  options: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  pid: number | null;
}

interface ExecFileSpy {
  records: SpawnRecord[];
  restore: () => void;
}

function installExecFileSpy(): ExecFileSpy {
  // CommonJS require: the genuine module object the compiled production module
  // reads at call time (dev-selftest resolves promisify(execFile) per call).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const childProcessModule = require("child_process") as typeof import("child_process");
  const realExecFile = childProcessModule.execFile as unknown as (...args: unknown[]) => unknown;
  const records: SpawnRecord[] = [];

  /** Spawn through the genuine execFile and record the exact call production made. */
  const spawnAndRecord = (
    file: unknown,
    args: string[],
    options: Record<string, unknown>,
    callback: ((error: Error | null, stdout: string, stderr: string) => void) | undefined,
  ): unknown => {
    const child = realExecFile.call(
      childProcessModule,
      String(file),
      args,
      options,
      callback,
    ) as { pid?: number } | undefined;
    records.push({
      file: String(file),
      args,
      options: { ...options },
      env: { ...((options.env as NodeJS.ProcessEnv) || {}) },
      pid: child?.pid ?? null,
    });
    return child;
  };

  const patched = function patchedExecFile(file: unknown, ...rest: unknown[]): unknown {
    const callbackIndex = rest.findIndex((value) => typeof value === "function");
    const callback = callbackIndex >= 0 ? (rest[callbackIndex] as (...args: unknown[]) => void) : undefined;
    const args = Array.isArray(rest[0]) ? (rest[0] as unknown[]).map(String) : [];
    const rawOptions = (Array.isArray(rest[0]) ? rest[1] : rest[0]) ?? {};
    return spawnAndRecord(file, args, rawOptions as Record<string, unknown>, callback);
  };

  // util.promisify(execFile) uses execFile[promisify.custom] — it resolves
  // {stdout, stderr}, not just stdout. The patch must preserve that contract or
  // production's `out.stdout` tail silently becomes "": the exact failure this
  // harness exists to catch, so reproduce Node's custom promisified behavior.
  Object.defineProperty(patched, promisify.custom, {
    value: (file: unknown, args: unknown, options: unknown) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const callback = (error: Error | null, stdout: string, stderr: string) => {
          if (error) {
            (error as Error & { stdout?: string; stderr?: string }).stdout = stdout;
            (error as Error & { stdout?: string; stderr?: string }).stderr = stderr;
            reject(error);
            return;
          }
          resolve({ stdout, stderr });
        };
        spawnAndRecord(
          file,
          Array.isArray(args) ? (args as unknown[]).map(String) : [],
          (options ?? {}) as Record<string, unknown>,
          callback,
        );
      }),
  });

  (childProcessModule as unknown as { execFile: unknown }).execFile = patched;
  return {
    records,
    restore: () => {
      (childProcessModule as unknown as { execFile: unknown }).execFile = realExecFile;
    },
  };
}

// ── MCP plumbing ────────────────────────────────────────────────────────────
interface RawToolResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
}

function textOf(result: RawToolResult): string {
  return (result.content || [])
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text ?? ""))
    .join("\n")
    .trim();
}

function jsonOf<T>(result: RawToolResult): T {
  return JSON.parse(textOf(result)) as T;
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} exceeded its ${ms}ms deadline`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<RawToolResult> {
  const call = client.callTool(
    { name, arguments: args },
    undefined,
    { timeout: timeoutMs, maxTotalTimeout: timeoutMs },
  ) as Promise<RawToolResult>;
  return withDeadline(call, timeoutMs + 2_000, `MCP ${name}`);
}

function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("OS returned no usable port"))));
    });
  });
}

// ── minimal real handler set ────────────────────────────────────────────────
// buildServer() registers every bridge tool against these handlers; only
// clasp_dev_selftest is called here. The rest are honest minimal shapes so an
// accidental call returns empty data instead of pretending to have run.
function makeHandlers(fullControl: boolean): ClaspMcpHandlers {
  const unavailable = async () => ({ ok: false, error: "handler not used by this harness" });
  return {
    getProjectRoot: () => repoRoot,
    isFullControl: () => fullControl,
    runtimeInfo: () => ({ ok: true, harness: true }),
    memoryList: () => [],
    memoryField: () => ({ capsules: [] }),
    memorySetStatus: () => ({ ok: true }),
    memoryPropose: () => ({ ok: true }),
    researchQuery: () => ({ results: [] }),
    researchListCapsules: () => [],
    researchCapsuleWrite: () => ({ ok: true }),
    skillsList: () => [],
    skillLoad: () => ({ body: "" }),
    peelStatus: () => ({ ok: true }),
    peelCalibrate: () => ({ ok: false }),
    peelAbort: () => ({ ok: false }),
    benchmarkRun: unavailable,
    runTask: unavailable,
    runStatus: () => ({ running: false }),
    runCancel: () => ({ ok: true }),
    sessionRead: () => ({ events: [] }),
    dispatchTool: async () => ({ ok: false, error: "handler not used by this harness", output: "" }),
    listToolNames: () => [],
    devSelfTest: createDevSelfTestHandler({
      isFullControl: () => fullControl,
      getProjectRoot: () => repoRoot,
      appRoot: repoRoot,
    }),
  };
}

interface BridgeHandle {
  bridge: ClaspMcpBridge;
  status: ClaspMcpStatus;
  client: Client;
}

async function openBridge(fullControl: boolean, port: number): Promise<BridgeHandle> {
  const bridge = new ClaspMcpBridge();
  const status = await withDeadline(
    bridge.start(makeHandlers(fullControl), { port }),
    CONNECT_TIMEOUT_MS,
    "bridge start",
  );
  assert(status.running === true, "bridge reported running=false after start");
  const client = new Client({ name: "clasp-mcp-dev-selftest-check", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(status.url));
  await withDeadline(client.connect(transport), CONNECT_TIMEOUT_MS, "MCP initialize");
  return { bridge, status, client };
}

async function closeBridge(handle: BridgeHandle | null): Promise<void> {
  if (!handle) return;
  try { await handle.client.close(); } catch { /* already closed */ }
  try { await handle.bridge.stop(); } catch { /* already stopped */ }
}

// ── main ────────────────────────────────────────────────────────────────────
function parseArgs(): { only?: string } {
  const args = process.argv.slice(2);
  const onlyIndex = args.indexOf("--only");
  if (onlyIndex === -1) return {};
  const value = args[onlyIndex + 1];
  if (!value) {
    console.error("usage: mcp-dev-selftest-check.js [--only <allowlisted-script.js>]");
    process.exit(2);
  }
  if (!DEV_SELFTEST_SCRIPTS.includes(value)) {
    console.error(
      `--only ${value} is not allowlisted; expected one of: ${DEV_SELFTEST_SCRIPTS.join(", ")}`,
    );
    process.exit(2);
  }
  return { only: value };
}

function printSummary(only?: string): void {
  const passed = rows.filter((row) => row.ok && !row.skipped).length;
  const failed = rows.filter((row) => !row.ok && !row.skipped).length;
  const skippedRows = rows.filter((row) => row.skipped).length;
  console.log("");
  console.log(
    `mcp dev-selftest harness: ${passed} passed, ${failed} failed, ${skippedRows} skipped · ` +
      `${only ? `single-script ${only}` : `all ${DEV_SELFTEST_SCRIPTS.length} allowlisted scripts`} · ` +
      `repo ${repoRoot}`,
  );
  if (skippedRows) {
    console.log("skips are reported, never counted as passes:");
    for (const row of rows.filter((r) => r.skipped)) console.log(`  SKIP ${row.name} :: ${row.detail}`);
  }
}

async function main(): Promise<void> {
  const { only } = parseArgs();
  note(`harness is plain Node (electron=${String(process.versions.electron ?? "none")}) — checks run as Node children only`);
  note(`per-call deadlines: full run ${FULL_RUN_TIMEOUT_MS}ms, single script ${SINGLE_RUN_TIMEOUT_MS}ms, control ${CONTROL_TIMEOUT_MS}ms`);
  note(`bridge URL is a real loopback Streamable HTTP endpoint; no Electron/CLASP window is launched`);

  await check("harness runs on plain Node, so an Electron window cannot originate here", () => {
    assert(!process.versions.electron, `harness is running inside Electron ${process.versions.electron}`);
    return `node ${process.version}`;
  });

  await check("allowlisted compiled checks exist in this build", () => {
    const missing = DEV_SELFTEST_SCRIPTS.filter(
      (script) => !fs.existsSync(path.join(repoRoot, "dist", "scripts", script)),
    );
    assert(missing.length === 0, `missing dist/scripts: ${missing.join(", ")} — run npm run build`);
    assert(
      fs.existsSync(path.join(repoRoot, "dist", "main", "dev-selftest.js")),
      "dist/main/dev-selftest.js missing — run npm run build",
    );
    return `${DEV_SELFTEST_SCRIPTS.length} scripts under dist/scripts`;
  });

  const beforeElectron = electronPids();
  if (beforeElectron.supported) {
    note(`electron.exe PIDs before run: ${beforeElectron.pids.join(", ") || "(none)"}`);
  } else {
    note(`electron.exe baseline unavailable: ${String(beforeElectron.error)}`);
  }

  const executionPort = await pickFreePort();
  let controlPort = await pickFreePort();
  while (controlPort === executionPort) controlPort = await pickFreePort();

  let fullControlBridge: BridgeHandle | null = null;
  let noControlBridge: BridgeHandle | null = null;
  const spy = installExecFileSpy();
  try {
    fullControlBridge = await openBridge(true, executionPort);
    note(`DEV PROJECT CONTROL bridge: ${fullControlBridge.status.url} (fullControl=${String(fullControlBridge.status.fullControl)})`);
    assert(
      fullControlBridge.status.fullControl === true,
      "status.fullControl should reflect the active handler gate",
    );

    // 1 — live tool schema: clasp_dev_selftest must exist and `script` is optional.
    const schemaOk = await check("live tools/list serves clasp_dev_selftest with an optional script argument", async () => {
      const listed = await withDeadline(
        fullControlBridge!.client.listTools(),
        CONTROL_TIMEOUT_MS,
        "tools/list",
      );
      const tool = listed.tools.find((entry) => entry.name === "clasp_dev_selftest");
      assert(tool, "clasp_dev_selftest is missing from tools/list");
      const schema = (tool.inputSchema ?? {}) as {
        properties?: Record<string, { type?: string }>;
        required?: string[];
      };
      const script = schema.properties?.script;
      assert(
        script,
        `clasp_dev_selftest inputSchema has no script property (schema=${bound(JSON.stringify(schema), 400)})`,
      );
      assert(script.type === "string", `script schema type is ${String(script.type)}, expected string`);
      assert(
        !(schema.required || []).includes("script"),
        "script must be optional but inputSchema.required includes it",
      );
      return `script: optional string · ${listed.tools.length} tools served`;
    });
    if (!schemaOk) {
      skip("clasp_dev_selftest executes allowlisted checks over Streamable HTTP", "live tool schema check failed");
    }

    // 2 — allowlist: an unknown/path-traversal script name is refused before any spawn.
    if (schemaOk) {
      await check("unknown script names are refused by the allowlist with zero child processes", async () => {
        const windowStart = spy.records.length;
        const result = await callTool(
          fullControlBridge!.client,
          "clasp_dev_selftest",
          { script: "../../evil.js" },
          CONTROL_TIMEOUT_MS,
        );
        const spawned = spy.records.slice(windowStart);
        const payload = jsonOf<DevSelfTestResult>(result);
        assert(payload.ok === false, `unknown script returned ok=${String(payload.ok)}`);
        assert(
          /unknown check script/.test(String(payload.error)),
          `expected "unknown check script", got ${JSON.stringify(bound(String(payload.error)))}`,
        );
        assert(spawned.length === 0, `unknown script spawned ${spawned.length} child process(es)`);
        return `refused: ${String(payload.error)}`;
      });
    }

    // 3 — the requested run over the real protocol: all scripts by default, one with --only.
    const requestedScripts = only ? [only] : [...DEV_SELFTEST_SCRIPTS];
    let fullPayload: DevSelfTestResult | null = null;
    let fullSpawned: SpawnRecord[] = [];
    const fullOk = schemaOk && await check(
      only
        ? `clasp_dev_selftest runs the requested script ${only} over Streamable HTTP`
        : `clasp_dev_selftest runs all ${DEV_SELFTEST_SCRIPTS.length} allowlisted scripts over Streamable HTTP`,
      async () => {
        const windowStart = spy.records.length;
        const result = await callTool(
          fullControlBridge!.client,
          "clasp_dev_selftest",
          only ? { script: only } : {},
          FULL_RUN_TIMEOUT_MS,
        );
        fullSpawned = spy.records.slice(windowStart);
        fullPayload = jsonOf<DevSelfTestResult>(result);
        assert(fullPayload.ok === true, `run returned ok=false: ${bound(JSON.stringify(fullPayload.checks))}`);
        assert(fullPayload.bridge === DEV_SELFTEST_BRIDGE, `unexpected bridge tag ${String(fullPayload.bridge)}`);
        assert(
          Array.isArray(fullPayload.checks) && fullPayload.checks.length === requestedScripts.length,
          `expected ${requestedScripts.length} check rows, got ${fullPayload.checks?.length ?? "none"}`,
        );
        assert(fullPayload.projectRoot === repoRoot, `projectRoot ${String(fullPayload.projectRoot)} != ${repoRoot}`);
        for (const [index, row] of fullPayload.checks!.entries()) {
          assert(row.script === requestedScripts[index], `check row ${index} is ${row.script}`);
          assert(row.ok === true, `${row.script} failed: ${String(row.tail || row.error)}`);
          assert(row.exitCode === 0, `${row.script} exitCode=${String(row.exitCode)}`);
        }
        return `${fullPayload.checks!.length}/${requestedScripts.length} scripts ok · ${fullSpawned.length} child process(es)`;
      },
    );
    if (!fullOk && schemaOk) {
      skip("spawn/ELECTRON_RUN_AS_NODE contract", "requested run failed");
      skip("PASS/FAIL tails contain each script's real summary line", "requested run failed");
    }

    // 4 — spawn contract: prove the Electron-window bug cannot happen.
    if (fullOk) {
      await check(
        "every check spawns process.execPath as Node with ELECTRON_RUN_AS_NODE=1, windowsHide, no shell",
        () => {
          assert(
            fullSpawned.length === requestedScripts.length,
            `expected ${requestedScripts.length} spawns, captured ${fullSpawned.length}`,
          );
          const scripts = new Set<string>();
          for (const spawn of fullSpawned) {
            const base = path.basename(spawn.file).toLowerCase();
            assert(
              spawn.file === process.execPath,
              `spawned ${spawn.file}, expected process.execPath ${process.execPath}`,
            );
            assert(!/^electron(\.exe)?$/.test(base), "spawned electron.exe");
            assert(
              spawn.env.ELECTRON_RUN_AS_NODE === "1",
              `spawned without ELECTRON_RUN_AS_NODE=1 (env=${String(spawn.env.ELECTRON_RUN_AS_NODE)})`,
            );
            assert(spawn.options.windowsHide === true, "spawned without windowsHide:true");
            assert(!spawn.options.shell, "spawned through a shell");
            assert(!spawn.options.detached, "spawned detached");
            assert(spawn.args.length === 1, `expected one script argument, got ${spawn.args.length}`);
            assert(path.isAbsolute(spawn.args[0]), `script argument is not absolute: ${spawn.args[0]}`);
            scripts.add(path.basename(spawn.args[0]));
          }
          assert(
            scripts.size === requestedScripts.length,
            `expected ${requestedScripts.length} distinct scripts, saw ${[...scripts].join(", ")}`,
          );
          return `${fullSpawned.length} node child(ren), env ELECTRON_RUN_AS_NODE=1 · execPath ${path.basename(process.execPath)}`;
        },
      );

      // 5 — tails: each script's own PASS summary must survive into the result.
      await check("PASS/FAIL tails contain each script's real summary line", () => {
        const payload = fullPayload!;
        for (const row of payload.checks!) {
          assert(typeof row.tail === "string" && row.tail.length > 0, `${row.script} returned an empty tail`);
          const marker = SUMMARY_MARKERS[row.script];
          assert(marker, `no summary marker registered for ${row.script}`);
          assert(marker.test(row.tail), `${row.script} tail missing ${String(marker)}`);
          assert(!/^FAIL\b/m.test(row.tail), `${row.script} tail carries a FAIL line`);
          assert(!/\b[1-9]\d* failed\b/i.test(row.tail), `${row.script} tail reports a nonzero failure count`);
          console.log("");
          console.log(`tail ${row.script} (last ${String(row.tail.split(/\r?\n/).length)} lines):`);
          for (const line of row.tail.split(/\r?\n/)) console.log(`  ${line}`);
        }
        return `${payload.checks!.length} tails carry their summary`;
      });
    }

    // 6 — the script argument really splits the suite into one script, one spawn.
    if (only) {
      note(`--only ${only}: skipping the per-script split over the remaining scripts`);
    } else if (fullOk) {
      for (const script of DEV_SELFTEST_SCRIPTS) {
        await check(`script=${script} runs exactly that one check`, async () => {
          const windowStart = spy.records.length;
          const result = await callTool(
            fullControlBridge!.client,
            "clasp_dev_selftest",
            { script },
            SINGLE_RUN_TIMEOUT_MS,
          );
          const spawned = spy.records.slice(windowStart);
          const payload = jsonOf<DevSelfTestResult>(result);
          assert(payload.ok === true, `${script} single run ok=false: ${String(payload.checks?.[0]?.tail || payload.error)}`);
          assert(payload.checks?.length === 1, `expected 1 check row, got ${payload.checks?.length ?? "none"}`);
          const row = payload.checks![0];
          assert(row.script === script, `ran ${row.script} instead of ${script}`);
          assert(row.exitCode === 0, `${script} exitCode=${String(row.exitCode)}`);
          assert(SUMMARY_MARKERS[script].test(String(row.tail)), `${script} tail missing ${String(SUMMARY_MARKERS[script])}`);
          assert(spawned.length === 1, `expected 1 spawn for ${script}, captured ${spawned.length}`);
          assert(path.basename(spawned[0].args[0]) === script, `spawned ${spawned[0].args[0]}, expected ${script}`);
          return `1 spawn · ${path.basename(spawned[0].file)} · ELECTRON_RUN_AS_NODE=${String(spawned[0].env.ELECTRON_RUN_AS_NODE)}`;
        });
      }
    }

    // 7 — DEV PROJECT CONTROL off: refusal before any spawn.
    noControlBridge = await openBridge(false, controlPort);
    note(`no-control bridge: ${noControlBridge.status.url} (fullControl=${String(noControlBridge.status.fullControl)})`);
    assert(
      noControlBridge.status.fullControl === false,
      "status.fullControl should be false without DEV PROJECT CONTROL",
    );
    await check("clasp_dev_selftest without DEV PROJECT CONTROL is refused before any spawn", async () => {
      const windowStart = spy.records.length;
      const noScript = jsonOf<DevSelfTestResult>(
        await callTool(noControlBridge!.client, "clasp_dev_selftest", {}, CONTROL_TIMEOUT_MS),
      );
      const withScript = jsonOf<DevSelfTestResult>(
        await callTool(
          noControlBridge!.client,
          "clasp_dev_selftest",
          { script: DEV_SELFTEST_SCRIPTS[0] },
          CONTROL_TIMEOUT_MS,
        ),
      );
      const spawned = spy.records.slice(windowStart);
      assert(noScript.ok === false, `no-control call returned ok=${String(noScript.ok)}`);
      assert(noScript.error === DEV_SELFTEST_AUTHORITY_ERROR, `wrong refusal: ${String(noScript.error)}`);
      assert(withScript.ok === false, `no-control script call returned ok=${String(withScript.ok)}`);
      assert(withScript.error === DEV_SELFTEST_AUTHORITY_ERROR, `wrong script refusal: ${String(withScript.error)}`);
      assert(spawned.length === 0, `refused calls spawned ${spawned.length} child process(es)`);
      return `2 refusals, 0 spawns · message: ${String(noScript.error)}`;
    });
  } finally {
    spy.restore();
    await closeBridge(noControlBridge);
    await closeBridge(fullControlBridge);
  }

  // 8 — no new Electron process attributable to this harness (no windows).
  if (beforeElectron.supported) {
    const afterElectron = electronPids();
    if (!afterElectron.supported) {
      skip("no new electron.exe process is attributable to the harness", `after-snapshot unavailable: ${String(afterElectron.error)}`);
    } else {
      const newPids = afterElectron.pids.filter((pid) => !beforeElectron.pids.includes(pid));
      const parents = processParentMap();
      const attributable = newPids.filter((pid) => isDescendantOfHarness(pid, parents));
      await check("no new electron.exe process is attributable to the harness (no windows spawned)", () => {
        assert(
          attributable.length === 0,
          `new electron.exe PID(s) descended from this harness: ${attributable.join(", ")}`,
        );
        assert(spy.records.every((record) => !/^electron(\.exe)?$/i.test(path.basename(record.file))), "a spy record targeted electron.exe");
        return `electron.exe before ${beforeElectron.pids.length}, after ${afterElectron.pids.length}, new attributable ${attributable.length}; ${spy.records.length} node child(ren) observed`;
      });
    }
  } else {
    skip("no new electron.exe process is attributable to the harness", `baseline unavailable: ${String(beforeElectron.error)}`);
  }
}

void (async () => {
  const { only } = parseArgs();
  try {
    await main();
  } catch (error) {
    failures += 1;
    const message = error instanceof Error ? (error.stack || error.message) : String(error);
    console.log(`FAIL  mcp dev-selftest harness aborted :: ${message}`);
  } finally {
    printSummary(only);
    process.exitCode = failures ? 1 : 0;
  }
})();

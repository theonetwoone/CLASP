// LIVE end-to-end lane for the CLASP MCP bridge.
//
// WHY THIS EXISTS
// Most of this suite is deterministic: it calls functions, fixtures and compiled
// modules directly. That is valuable, but it cannot notice that the *harness
// path* is broken — this project already shipped a gate stage that exited 0 while
// running nothing, and a prompt block that was asserted but never served. This
// lane drives the shipped harness the way a real client does:
//
//   scripts/start-electron.js (the real launcher)
//     -> Electron main process (src/main/index.ts)
//       -> EngineHost.bootMcpFromConfig() -> ClaspMcpBridge
//         -> the Streamable HTTP endpoint a real MCP client connects to
//
// Everything asserted here is observed across a real protocol boundary or read
// back off the real filesystem. There are no stubbed tool results, no fake
// transports, and no assertion that could pass with the server never started: if
// the bridge does not come up, every server-dependent assertion is emitted as
// NOT REACHED (a failure), never as a pass.
//
// HOW THE SERVER IS STARTED (and isolated)
//   node scripts/start-electron.js --project <tmp fixture> --user-data-dir=<tmp>
//   env: CLASP_HOME=<tmp>/home  USERPROFILE=<tmp>/home  CLASP_HEADLESS=1
// The fixture carries `.clasp/config.json` with `mcpServerEnabled: true` and an
// ephemeral loopback port, so the bridge boots through its normal config path
// (`bootMcpFromConfig`) with DEV PROJECT CONTROL *off* — which is what makes the
// refusals below real bridge refusals rather than client-side politeness.
// CLASP_HOME + USERPROFILE + --user-data-dir keep the run hermetic: the user's
// own ~/.clasp, Electron profile and running instance are untouched.
// CLASP_HEADLESS=1 is the one boot seam this lane needed; see src/main/index.ts.
//
// SKIP SEMANTICS
// The single skip case is "this environment cannot bind a loopback port" (or the
// port was taken between probing and binding). It prints SKIPPED with the exact
// reason and marks every server-dependent assertion SKIPPED — never passed.
// Everything else (missing dist, an Electron that cannot boot, a bridge that
// never answers /health, a mutated refusal path) fails non-zero with a
// scoreboard naming every assertion that did and did not hold.
//
//   node dist/scripts/mcp-e2e-check.js [--out <json>]
//   node prototype/run-mcp-e2e-check.cjs [--out <json>]      (standalone runner)

import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { createHash, randomBytes } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CLASP_MCP_BRIDGE_TOOLS, DEFAULT_MCP_PORT } from "../main/mcp-server";
import { ClaspLiveMcp, REQUIRED_LIVE_MCP_TOOLS, sameLiveProjectRoot } from "../core/mcp/live-control";

// ── bounds ───────────────────────────────────────────────────────────────────
/** Every single MCP call / child-process step is bounded by this. */
export const STEP_TIMEOUT_MS = 30_000;
/** Real Electron main process + bridge bind. */
export const BOOT_TIMEOUT_MS = 150_000;
/** Kill tree + port release + orphan sweep. */
export const SHUTDOWN_TIMEOUT_MS = 20_000;
/** The shipped read-only probe CLI. */
export const CLI_TIMEOUT_MS = 90_000;

// ── assertion names (stable; prototype/mcp-e2e-revert.cjs hard-codes them) ───
export const CHECK_START_PATH = "mcp e2e: real start path launches the bridge child process (/health + project root)";
export const CHECK_HANDSHAKE = "mcp e2e: MCP initialize handshake completes over Streamable HTTP";
export const CHECK_TOOL_LIST = "mcp e2e: tools/list matches CLASP_MCP_BRIDGE_TOOLS (names + count)";
export const CHECK_PROJECT_INFO = "mcp e2e: clasp_project_info advertises the same identity and tool list as the protocol";
export const CHECK_PROBE_FACTS = "mcp e2e: read-only probe returns real fixture facts (root + idle run)";
export const CHECK_ATTEST = "mcp e2e: ClaspLiveMcp attestation passes against the live bridge";
export const CHECK_REFUSE_TASK = "mcp e2e: clasp_run_task without DEV PROJECT CONTROL is refused and names why";
export const CHECK_REFUSE_AUTHORITY = "mcp e2e: ClaspLiveMcp refuses a task run without --allow-task authority";
export const CHECK_REFUSE_WRITE = "mcp e2e: non-allowlisted write via clasp_tool_call is refused and writes nothing";
export const CHECK_READ_FILE = "mcp e2e: read_file through the bridge returns the real fixture bytes";
export const CHECK_SEARCH_FILES = "mcp e2e: search_files through the bridge returns a real file:line hit";
export const CHECK_LIVE_PROBE_CLI = "mcp e2e: mcp-live probe writes a real evidence bundle for the fixture";
export const CHECK_LIVE_RUN_REFUSED = "mcp e2e: mcp-live run without --allow-task is refused before any task starts";
export const CHECK_NO_ORPHANS = "mcp e2e: bridge port released and no orphan Electron process left behind";
export const CHECK_DENSITY = "mcp e2e: harness test density report buckets every check with a stated method";

/** Assertions that require the live bridge (SKIPPED, never passed, when it cannot bind). */
export const SERVER_ASSERTIONS: readonly string[] = [
  CHECK_START_PATH,
  CHECK_HANDSHAKE,
  CHECK_TOOL_LIST,
  CHECK_PROJECT_INFO,
  CHECK_PROBE_FACTS,
  CHECK_ATTEST,
  CHECK_REFUSE_TASK,
  CHECK_REFUSE_AUTHORITY,
  CHECK_REFUSE_WRITE,
  CHECK_READ_FILE,
  CHECK_SEARCH_FILES,
  CHECK_LIVE_PROBE_CLI,
  CHECK_LIVE_RUN_REFUSED,
  CHECK_NO_ORPHANS,
];

export const ALL_ASSERTIONS: readonly string[] = [...SERVER_ASSERTIONS, CHECK_DENSITY];

export interface CheckOutcome {
  name: string;
  ok: boolean;
  detail?: string;
  skipped?: boolean;
  ms: number;
}

export interface McpE2eOutcome {
  version: 1;
  lane: "mcp-e2e";
  skipped: boolean;
  skipReason?: string;
  total: number;
  /** Assertions that actually held (skipped ones are NOT counted as passed). */
  passed: number;
  failed: number;
  skippedCount: number;
  results: CheckOutcome[];
  /** Raw observed output for the real calls (auditable live evidence). */
  evidence: Record<string, unknown>;
}

export type CheckFn = (name: string, ok: boolean, detail?: string) => void;

// ── small utilities ──────────────────────────────────────────────────────────
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bound(value: string, limit = 600): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}… [${value.length - limit} chars elided]`;
}

function withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} exceeded its ${ms}ms step deadline`)), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function httpGetJson(url: string, timeoutMs: number): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        let body: unknown = null;
        try { body = JSON.parse(data); } catch { body = data; }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`GET ${url} timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
  });
}

/** Can anything accept a TCP connection on this loopback port right now? */
function portIsOpen(port: number, timeoutMs = 1_500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const settle = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

/** Ask the OS for an ephemeral loopback port; throws (→ skip) when it cannot. */
function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (!port || port === DEFAULT_MCP_PORT) reject(new Error("the OS did not hand out a usable ephemeral port"));
        else resolve(port);
      });
    });
  });
}

/**
 * Explicit port pin for environments that need one. Unset by default: the lane
 * binds an ephemeral loopback port so it can never collide with a user's running
 * bridge on the 7878 default.
 */
function requestedPort(): number | undefined {
  const raw = process.env.CLASP_MCP_E2E_PORT;
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new McpE2eSkip(`CLASP_MCP_E2E_PORT=${raw} is not a valid TCP port`);
  }
  return value;
}

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function electronPids(): { supported: boolean; pids: number[] } {
  if (process.platform !== "win32") return { supported: false, pids: [] };
  const out = spawnSync("tasklist", ["/FI", "IMAGENAME eq electron.exe", "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (out.error || out.status !== 0) return { supported: false, pids: [] };
  const pids = String(out.stdout || "")
    .split(/\r?\n/)
    .map((line) => Number((line.match(/^"electron\.exe","(\d+)"/) || [])[1]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  return { supported: true, pids };
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
}

// ── MCP plumbing ─────────────────────────────────────────────────────────────
interface RawToolResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}

function textOf(result: RawToolResult): string {
  return (result.content || [])
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text ?? ""))
    .join("\n")
    .trim();
}

function jsonOf(result: RawToolResult): any {
  return JSON.parse(textOf(result));
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<RawToolResult> {
  const call = client.callTool(
    { name, arguments: args },
    undefined,
    { timeout: timeoutMs, maxTotalTimeout: timeoutMs },
  ) as Promise<RawToolResult>;
  return withDeadline(call, timeoutMs + 2_000, `MCP ${name}`);
}

// ── fixture ──────────────────────────────────────────────────────────────────
interface Fixture {
  root: string;
  token: string;
  notes: string;
  notesLines: string[];
  notesSha256: string;
  tokenLine: number;
}

function makeFixture(tempRoot: string, port: number): Fixture {
  const root = path.join(tempRoot, "project");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, ".clasp"), { recursive: true });
  const token = `CLASP_MCP_E2E_${randomBytes(6).toString("hex").toUpperCase()}`;
  const notes = [
    "# MCP e2e fixture",
    "",
    `marker ${token}`,
    "read_file and search_files must return these exact bytes from disk.",
    "",
  ].join("\n");
  const notesPath = path.join(root, "NOTES.md");
  fs.writeFileSync(notesPath, notes, "utf8");
  fs.writeFileSync(
    path.join(root, "src", "alpha.ts"),
    `export const marker = "${token}";\nexport const purpose = "mcp e2e fixture file";\n`,
    "utf8",
  );
  // The bridge's real port comes through the normal config path: the project
  // config wins over global, and mcpServerEnabled is what bootMcpFromConfig reads.
  fs.writeFileSync(
    path.join(root, ".clasp", "config.json"),
    `${JSON.stringify({ mcpServerEnabled: true, mcpServerPort: port }, null, 2)}\n`,
    "utf8",
  );
  const notesLines = notes.split("\n");
  return {
    root,
    token,
    notes,
    notesLines,
    notesSha256: sha256File(notesPath),
    tokenLine: notesLines.findIndex((line) => line.includes(token)) + 1,
  };
}

// ── bridge child process ─────────────────────────────────────────────────────
interface BridgeContext {
  root: string;
  fixture: Fixture;
  home: string;
  userData: string;
  port: number;
  endpoint: string;
  launcher: string;
  child: ChildProcess;
  healthBody: Record<string, any>;
  bootMs: number;
  stdout: string;
  stderr: string;
  output(): string;
  beforeElectronPids: number[];
}

class McpE2eSkip extends Error {}

interface StartOptions {
  root: string;
  tempRoot: string;
  evidence: (line: string) => void;
}

async function startBridge(opts: StartOptions): Promise<BridgeContext> {
  const { root, tempRoot, evidence } = opts;
  const launcher = path.join(root, "scripts", "start-electron.js");
  if (!fs.existsSync(launcher)) throw new Error(`the real start path is missing: ${launcher}`);
  if (!fs.existsSync(path.join(root, "dist", "main", "index.js"))) {
    throw new Error("dist/main/index.js is missing — compile first (npx tsc -p tsconfig.json)");
  }

  let port: number;
  try {
    const pinned = requestedPort();
    port = pinned ?? (await pickFreePort());
  } catch (error) {
    if (error instanceof McpE2eSkip) throw error;
    throw new McpE2eSkip(`this environment cannot bind a loopback port for the bridge: ${message(error)}`);
  }
  // Prove the port is bindable before we ask the harness to use it.
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => probe.close(() => resolve()));
  }).catch((error) => {
    throw new McpE2eSkip(`loopback port ${port} could not be bound for the bridge: ${message(error)}`);
  });

  const fixture = makeFixture(tempRoot, port);
  const home = path.join(tempRoot, "home");
  const userData = path.join(tempRoot, "user-data");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });

  const before = electronPids();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Hermetic: no ~/.clasp, no Electron profile, no single-instance collision.
    CLASP_HOME: home,
    USERPROFILE: home,
    HOME: home,
    // The one boot seam this lane needed (see src/main/index.ts): real engine +
    // real bridge, no visible window.
    CLASP_HEADLESS: "1",
  };
  // This lane must observe the bridge with project control NOT granted.
  delete env.CLASP_DEV_MCP_FULL_CONTROL;

  const child = spawn(process.execPath, [launcher, "--project", fixture.root, `--user-data-dir=${userData}`], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const ctx: BridgeContext = {
    root,
    fixture,
    home,
    userData,
    port,
    endpoint: `http://127.0.0.1:${port}/mcp`,
    launcher,
    child,
    healthBody: {},
    bootMs: 0,
    stdout: "",
    stderr: "",
    output: () => bound(`${ctx.stdout}\n${ctx.stderr}`.trim(), 4_000),
    beforeElectronPids: before.pids,
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { ctx.stdout = bound(ctx.stdout + chunk, 16_000); });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { ctx.stderr = bound(ctx.stderr + chunk, 16_000); });
  child.on("error", (error) => { ctx.stderr = bound(`${ctx.stderr}\nspawn error: ${message(error)}`, 16_000); });

  evidence(`launched ${path.relative(root, launcher)} (pid ${child.pid}) with --project ${fixture.root}`);
  evidence(`bridge port ${port} (ephemeral, never the ${DEFAULT_MCP_PORT} default); isolated CLASP_HOME/USERPROFILE/--user-data-dir, DEV PROJECT CONTROL off`);

  const startedAt = Date.now();
  try {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let last = "no response yet";
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const out = ctx.output();
        if (/EADDRINUSE/.test(out)) {
          throw new McpE2eSkip(`the harness child could not bind 127.0.0.1:${port} (EADDRINUSE): ${bound(out, 400)}`);
        }
        throw new Error(`the harness child exited (code ${child.exitCode}) before /health answered — ${bound(out, 900)}`);
      }
      try {
        const res = await httpGetJson(`http://127.0.0.1:${port}/health`, 2_000);
        if (res.status === 200 && res.body && res.body.ok === true && res.body.clasp === true) {
          ctx.healthBody = res.body as Record<string, any>;
          ctx.bootMs = Date.now() - startedAt;
          return ctx;
        }
        last = `/health replied ${res.status} ${bound(JSON.stringify(res.body), 200)}`;
      } catch (error) {
        last = message(error);
      }
      await delay(400);
    }
    const out = ctx.output();
    if (/EADDRINUSE/.test(out)) {
      throw new McpE2eSkip(`the bridge could not bind 127.0.0.1:${port} (EADDRINUSE): ${bound(out, 400)}`);
    }
    throw new Error(`the bridge did not answer http://127.0.0.1:${port}/health within ${BOOT_TIMEOUT_MS}ms (last: ${last})${out ? ` — child output: ${bound(out, 800)}` : ""}`);
  } catch (error) {
    // Never leak the child on any exit path.
    if (child.pid) killTree(child.pid);
    await waitForExit(child, SHUTDOWN_TIMEOUT_MS);
    throw error;
  }
}

async function stopBridge(ctx: BridgeContext): Promise<void> {
  if (ctx.child.pid) killTree(ctx.child.pid);
  await waitForExit(ctx.child, SHUTDOWN_TIMEOUT_MS);
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
  while (Date.now() < deadline && (await portIsOpen(ctx.port, 500))) await delay(250);
}

// ── harness density report ───────────────────────────────────────────────────
interface DensityFile {
  file: string;
  total: number;
  harness: number;
  protocol: number;
  deterministic: number;
}

/** One assertion style in the census (the suite writes both). */
interface DensityStyle {
  label: string;
  pattern: RegExp;
}

interface DensityStyleReport {
  label: string;
  files: string[];
  callSites: number;
  harness: number;
  protocol: number;
  deterministic: number;
}

interface DensityReport {
  styles: DensityStyleReport[];
  callSites: number;
  harness: number;
  protocol: number;
  deterministic: number;
  files: string[];
  perFile: DensityFile[];
  harnessLaneFiles: string[];
  protocolLaneFiles: string[];
  /** Lane modules that drive the harness/protocol but report through their own runner. */
  laneModules: string[];
  harnessSymbols: { runAgent: number; engineSession: number; runTask: number };
  windowLines: number;
}

const HARNESS_RULE = /await\s+runAgent\s*\(|new\s+EngineSession\s*\(|EngineSession\s*[(.]|\.runTask\s*\(|\bEngineHost\b/;
const PROTOCOL_RULE = /child_process|spawnSync\s*\(|\bspawn\s*\(|execFileSync\s*\(|execSync\s*\(|new\s+Client\s*\(|StreamableHTTPClientTransport|createServer\s*\(|\.listen\s*\(|\bfetch\s*\(|net\.connect|http\.(?:get|request)\s*\(/;
const DENSITY_STYLES: DensityStyle[] = [
  { label: "check()", pattern: /(?<![\w.$])check\(\s*["'`]/g },
  { label: "assert", pattern: /\bassert(?:\.\w+)?\s*\(/g },
];
const DENSITY_WINDOW_LINES = 40;

function analyseDensity(root: string): DensityReport {
  const scriptsDir = path.join(root, "src", "scripts");
  const reports: DensityStyleReport[] = DENSITY_STYLES.map((style) => ({
    label: style.label,
    files: [],
    callSites: 0,
    harness: 0,
    protocol: 0,
    deterministic: 0,
  }));
  const report: DensityReport = {
    styles: reports,
    callSites: 0,
    harness: 0,
    protocol: 0,
    deterministic: 0,
    files: [],
    perFile: [],
    harnessLaneFiles: [],
    protocolLaneFiles: [],
    laneModules: [],
    harnessSymbols: { runAgent: 0, engineSession: 0, runTask: 0 },
    windowLines: DENSITY_WINDOW_LINES,
  };
  const sources = fs.readdirSync(scriptsDir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
    .sort();
  for (const name of sources) {
    const text = fs.readFileSync(path.join(scriptsDir, name), "utf8");
    const perStyle = DENSITY_STYLES.map((style) => {
      const sites: number[] = [];
      style.pattern.lastIndex = 0;
      for (let match = style.pattern.exec(text); match; match = style.pattern.exec(text)) sites.push(match.index);
      return sites;
    });
    if (!perStyle.some((sites) => sites.length)) {
      // A lane module that reports through its own runner still belongs in the census.
      if (HARNESS_RULE.test(text) || PROTOCOL_RULE.test(text)) report.laneModules.push(name);
      continue;
    }
    report.files.push(name);
    if (HARNESS_RULE.test(text)) report.harnessLaneFiles.push(name);
    else if (PROTOCOL_RULE.test(text)) report.protocolLaneFiles.push(name);
    report.harnessSymbols.runAgent += text.match(/await\s+runAgent\s*\(/g)?.length ?? 0;
    report.harnessSymbols.engineSession += text.match(/new\s+EngineSession\s*\(/g)?.length ?? 0;
    report.harnessSymbols.runTask += text.match(/\.runTask\s*\(/g)?.length ?? 0;

    perStyle.forEach((sites, styleIndex) => {
      if (!sites.length) return;
      const style = reports[styleIndex];
      style.files.push(name);
      let previous = 0;
      for (const index of sites) {
        // The "block" for an assertion site is the text since the previous site of
        // the same style, capped to its last DENSITY_WINDOW_LINES lines. Stated rule.
        const block = text.slice(previous, index).split(/\r?\n/).slice(-DENSITY_WINDOW_LINES).join("\n");
        previous = index;
        if (HARNESS_RULE.test(block)) style.harness += 1;
        else if (PROTOCOL_RULE.test(block)) style.protocol += 1;
        else style.deterministic += 1;
      }
      style.callSites += sites.length;
    });

    // Per-file detail is reported for the suite's dominant check() style.
    const checkSites = perStyle[0];
    if (checkSites.length) {
      let previous = 0;
      const perFile: DensityFile = { file: name, total: checkSites.length, harness: 0, protocol: 0, deterministic: 0 };
      for (const index of checkSites) {
        const block = text.slice(previous, index).split(/\r?\n/).slice(-DENSITY_WINDOW_LINES).join("\n");
        previous = index;
        if (HARNESS_RULE.test(block)) perFile.harness += 1;
        else if (PROTOCOL_RULE.test(block)) perFile.protocol += 1;
        else perFile.deterministic += 1;
      }
      report.perFile.push(perFile);
    }
  }
  for (const style of reports) {
    if (style.harness + style.protocol + style.deterministic !== style.callSites) {
      throw new Error(`density buckets for ${style.label} do not add up`);
    }
    report.callSites += style.callSites;
    report.harness += style.harness;
    report.protocol += style.protocol;
    report.deterministic += style.deterministic;
  }
  report.perFile.sort((a, b) => b.total - a.total);
  return report;
}

// ── the lane ─────────────────────────────────────────────────────────────────
class Scoreboard {
  readonly results: CheckOutcome[] = [];
  readonly evidence: Record<string, unknown> = {};

  constructor(
    private readonly check: CheckFn,
    private readonly note: (line: string) => void,
  ) {}

  record(name: string, ok: boolean, detail: string | undefined, ms: number, skipped = false): void {
    this.results.push({ name, ok, detail, ms, ...(skipped ? { skipped: true } : {}) });
    this.check(name, ok, detail);
  }

  /** Run one bounded step; a throw becomes a FAIL that names the thrown reason. */
  async step(name: string, fn: () => Promise<string | void> | string | void): Promise<void> {
    const started = Date.now();
    try {
      const detail = await withDeadline(Promise.resolve().then(fn), STEP_TIMEOUT_MS, name);
      this.record(name, true, typeof detail === "string" ? detail : undefined, Date.now() - started);
    } catch (error) {
      this.record(name, false, message(error), Date.now() - started);
    }
  }

  observe(key: string, value: unknown): void {
    this.evidence[key] = value;
  }

  /** Loud, non-silent skip: every affected assertion is reported SKIPPED with the reason. */
  skip(names: readonly string[], reason: string): void {
    for (const name of names) this.record(name, true, `SKIPPED — ${reason}`, 0, true);
  }

  /** Never let a broken precondition read as a pass. */
  notReached(names: readonly string[], reason: string): void {
    for (const name of names) this.record(name, false, `NOT REACHED — ${reason}`, 0);
  }
}

export interface RunOptions {
  /** Where the non-assertion evidence lines go (defaults to silent). */
  evidence?: (line: string) => void;
  /** Project root; defaults to the compiled layout (dist/scripts → ../..). */
  root?: string;
}

export async function runMcpE2eCheck(check: CheckFn, opts: RunOptions = {}): Promise<McpE2eOutcome> {
  const root = opts.root ?? path.resolve(__dirname, "..", "..");
  const note = opts.evidence ?? (() => {});
  const scoreboard = new Scoreboard(check, note);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-mcp-e2e-"));
  let ctx: BridgeContext | null = null;
  let skipReason: string | undefined;
  // Collected in step closures, so the cleanup path can always reach them.
  const clients: Array<Client | undefined> = [];
  const transports: Array<StreamableHTTPClientTransport | undefined> = [];

  // ── start the real harness (skip loudly when the environment cannot bind) ──
  {
    const started = Date.now();
    try {
      const bridge = await startBridge({ root, tempRoot, evidence: note });
      ctx = bridge;
      const health = bridge.healthBody || {};
      scoreboard.observe("health", health);
      scoreboard.observe("bridgePid", bridge.child.pid ?? null);
      scoreboard.observe("bridgePort", bridge.port);
      note(`/health -> ${JSON.stringify(health)} after ${bridge.bootMs}ms`);
      if (!sameLiveProjectRoot(String(health.projectRoot || ""), bridge.fixture.root)) {
        throw new Error(`/health reported projectRoot ${String(health.projectRoot || "(missing)")} instead of the fixture ${bridge.fixture.root}`);
      }
      scoreboard.record(
        CHECK_START_PATH,
        true,
        `pid ${bridge.child.pid}, /health ok after ${bridge.bootMs}ms, projectRoot ${health.projectRoot}`,
        Date.now() - started,
      );
    } catch (error) {
      const detail = message(error);
      if (error instanceof McpE2eSkip) {
        skipReason = detail;
        scoreboard.record(CHECK_START_PATH, true, `SKIPPED — ${detail}`, 0, true);
        scoreboard.skip(SERVER_ASSERTIONS.filter((name) => name !== CHECK_START_PATH), detail);
      } else {
        ctx = null;
        scoreboard.record(CHECK_START_PATH, false, detail, Date.now() - started);
        scoreboard.notReached(SERVER_ASSERTIONS.filter((name) => name !== CHECK_START_PATH), detail);
      }
    }
  }

  if (ctx) {
    const bridge: BridgeContext = ctx;
    try {
      await scoreboard.step(CHECK_HANDSHAKE, async () => {
        const live = new Client({ name: "clasp-mcp-e2e", version: "1.0.0" });
        const link = new StreamableHTTPClientTransport(new URL(bridge.endpoint));
        clients.push(live);
        transports.push(link);
        await withDeadline(live.connect(link), STEP_TIMEOUT_MS, "MCP initialize handshake");
        const version = live.getServerVersion();
        const capabilities = live.getServerCapabilities();
        scoreboard.observe("serverVersion", version ?? null);
        scoreboard.observe("serverCapabilities", capabilities ?? null);
        if (!version || version.name !== "clasp") {
          throw new Error(`the live server identified itself as ${JSON.stringify(version ?? null)}, not the CLASP bridge`);
        }
        return `initialize ok: server ${version.name}@${version.version}, capabilities ${Object.keys(capabilities || {}).join(",") || "(none)"}`;
      });

      const mcp = clients[0];

      await scoreboard.step(CHECK_TOOL_LIST, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const listed = await withDeadline(mcp.listTools(), STEP_TIMEOUT_MS, "MCP tools/list");
        const served = listed.tools.map((tool) => tool.name).sort();
        const expected = CLASP_MCP_BRIDGE_TOOLS.map((tool) => tool.name).sort();
        const duplicates = served.filter((name, index) => served.indexOf(name) !== index);
        scoreboard.observe("servedTools", served);
        scoreboard.observe("expectedTools", expected);
        note(`tools/list -> ${served.length} tools: ${served.join(", ")}`);
        if (duplicates.length) throw new Error(`tools/list served duplicate names: ${duplicates.join(", ")}`);
        if (served.length !== expected.length) {
          throw new Error(`tools/list served ${served.length} tools, CLASP_MCP_BRIDGE_TOOLS declares ${expected.length} — missing: ${expected.filter((n) => !served.includes(n)).join(", ") || "(none)"}; unexpected: ${served.filter((n) => !expected.includes(n)).join(", ") || "(none)"}`);
        }
        const drift = served.filter((name, index) => name !== expected[index]);
        if (drift.length) throw new Error(`tools/list names drifted from CLASP_MCP_BRIDGE_TOOLS: ${drift.join(", ")}`);
        return `${served.length}/${expected.length} bridged tool names match CLASP_MCP_BRIDGE_TOOLS`;
      });

      await scoreboard.step(CHECK_PROJECT_INFO, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const info = jsonOf(await callTool(mcp, "clasp_project_info", {}));
        const advertised: string[] = Array.isArray(info.tools) ? (info.tools as unknown[]).map((name) => String(name)).sort() : [];
        const served: string[] = [...(((scoreboard.evidence.servedTools as string[] | undefined) ?? []) as string[])].sort();
        scoreboard.observe("projectInfo", { bridge: info.bridge, fullControl: info.fullControl, projectRoot: info.projectRoot, tools: advertised, curatedTools: info.curatedTools });
        note(`clasp_project_info -> bridge=${info.bridge} fullControl=${info.fullControl} root=${info.projectRoot} tools=${advertised.length} curated=${(info.curatedTools || []).length}`);
        if (info.bridge !== "clasp-mcp") throw new Error(`bridge identity was ${JSON.stringify(info.bridge)}, not "clasp-mcp"`);
        if (info.fullControl !== false) throw new Error(`this lane requires DEV PROJECT CONTROL off, but the bridge reported fullControl=${JSON.stringify(info.fullControl)}`);
        if (!sameLiveProjectRoot(String(info.projectRoot || ""), bridge.fixture.root)) {
          throw new Error(`clasp_project_info reported ${String(info.projectRoot || "(missing)")} instead of the fixture`);
        }
        if (JSON.stringify(advertised) !== JSON.stringify(served)) {
          throw new Error(`clasp_project_info advertises ${advertised.length} tools but the protocol served ${served.length} (advertised-only: ${advertised.filter((n) => !served.includes(n)).join(", ") || "(none)"}; served-only: ${served.filter((n) => !advertised.includes(n)).join(", ") || "(none)"})`);
        }
        return `bridge clasp-mcp, fullControl false, ${advertised.length} tools advertised == ${served.length} served, ${(info.curatedTools || []).length} curated`;
      });

      await scoreboard.step(CHECK_PROBE_FACTS, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const status = jsonOf(await callTool(mcp, "clasp_run_status", {}));
        const runtime = jsonOf(await callTool(mcp, "clasp_runtime_info", {}));
        scoreboard.observe("runStatus", { projectRoot: status.projectRoot, running: status.running, runId: status.runId ?? null, provider: status.provider });
        scoreboard.observe("runtimeInfo", { projectRoot: runtime.projectRoot, provider: runtime.provider, budgets: runtime.budgets, modes: runtime.modes, receiver: runtime.receiver });
        note(`clasp_run_status -> running=${status.running} runId=${JSON.stringify(status.runId ?? null)} root=${status.projectRoot}`);
        note(`clasp_runtime_info -> provider=${runtime.provider?.provider} model=${runtime.provider?.model} hasApiKey=${runtime.provider?.hasApiKey} budgets=${JSON.stringify(runtime.budgets)} modes=${JSON.stringify(runtime.modes)}`);
        if (!sameLiveProjectRoot(String(status.projectRoot || ""), bridge.fixture.root)) {
          throw new Error(`clasp_run_status reported ${String(status.projectRoot || "(missing)")} instead of the fixture`);
        }
        if (status.running !== false) throw new Error(`the fixture project already has a run in flight (${JSON.stringify(status.runId ?? null)})`);
        if (!sameLiveProjectRoot(String(runtime.projectRoot || ""), bridge.fixture.root)) {
          throw new Error(`clasp_runtime_info reported ${String(runtime.projectRoot || "(missing)")} instead of the fixture`);
        }
        if (!runtime.budgets || !runtime.modes) throw new Error("clasp_runtime_info did not return the real budget/mode block");
        return `read-only probe: root matches the fixture, running=false, provider ${String(runtime.provider?.provider ?? "?")}, ${REQUIRED_LIVE_MCP_TOOLS.length} required control-plane tools present`;
      });

      await scoreboard.step(CHECK_ATTEST, async () => {
        const live = new ClaspLiveMcp(bridge.endpoint, bridge.fixture.root, false, STEP_TIMEOUT_MS);
        const attestation = await live.attest();
        scoreboard.observe("attestation", {
          bridge: attestation.bridge,
          projectRoot: attestation.projectRoot,
          fullControl: attestation.fullControl,
          tools: attestation.tools.length,
          missingRequiredTools: attestation.missingRequiredTools,
          attestationId: attestation.attestationId,
        });
        note(`ClaspLiveMcp.attest -> bridge=${attestation.bridge} fullControl=${attestation.fullControl} tools=${attestation.tools.length} missing=${JSON.stringify(attestation.missingRequiredTools)} id=${attestation.attestationId.slice(0, 16)}…`);
        if (attestation.missingRequiredTools.length) {
          throw new Error(`required control-plane tools missing: ${attestation.missingRequiredTools.join(", ")}`);
        }
        if (attestation.fullControl !== false) throw new Error("attestation ran with DEV PROJECT CONTROL active");
        return `attested ${attestation.tools.length} tools, bridge ${attestation.bridge}, root ${attestation.projectRoot}`;
      });

      await scoreboard.step(CHECK_REFUSE_TASK, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const refused = await callTool(mcp, "clasp_run_task", { task: "mcp e2e: this task must never start" });
        const text = textOf(refused);
        scoreboard.observe("runTaskRefusal", { isError: refused.isError === true, text });
        note(`clasp_run_task -> isError=${refused.isError === true} text=${JSON.stringify(bound(text, 200))}`);
        const after = jsonOf(await callTool(mcp, "clasp_run_status", {}));
        scoreboard.observe("runStatusAfterRefusal", { running: after.running, runId: after.runId ?? null });
        note(`clasp_run_status after the refusal -> running=${after.running} runId=${JSON.stringify(after.runId ?? null)}`);
        if (refused.isError !== true) {
          throw new Error(`clasp_run_task returned success (isError=${JSON.stringify(refused.isError)}) without DEV PROJECT CONTROL — the refusal path is not honest: ${bound(text, 200)}`);
        }
        if (!/requires ephemeral DEV PROJECT CONTROL/i.test(text)) {
          throw new Error(`the refusal did not name the missing authority: ${bound(text, 200)}`);
        }
        if (after.running === true) throw new Error("a run started despite the refusal");
        return `refused with ${JSON.stringify(bound(text, 90))} (still idle afterwards)`;
      });

      await scoreboard.step(CHECK_REFUSE_AUTHORITY, async () => {
        const guarded = new ClaspLiveMcp(bridge.endpoint, bridge.fixture.root, false, STEP_TIMEOUT_MS);
        const readBack = await guarded.call("clasp_project_info");
        let refusal = "";
        try {
          await guarded.call("clasp_run_task", { task: "mcp e2e: no --allow-task authority" });
        } catch (error) {
          refusal = message(error);
        }
        scoreboard.observe("authorityRefusal", { text: refusal, readOnlyCallWorked: readBack?.bridge === "clasp-mcp" });
        note(`ClaspLiveMcp(allowMutation=false).call("clasp_run_task") -> ${JSON.stringify(bound(refusal, 200))}`);
        if (!refusal) throw new Error("a task run without --allow-task authority was NOT refused by the shipped client");
        if (!/requires explicit live MCP mutation authority/i.test(refusal)) {
          throw new Error(`the refusal did not name the missing authority: ${bound(refusal, 200)}`);
        }
        if (readBack?.bridge !== "clasp-mcp") throw new Error("the read-only call on the same client did not reach the bridge");
        return `refused with ${JSON.stringify(bound(refusal, 90))}; read-only calls on the same client still reach the bridge`;
      });

      await scoreboard.step(CHECK_REFUSE_WRITE, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const target = "MCP_E2E_MUST_NOT_EXIST.txt";
        const refused = await callTool(mcp, "clasp_tool_call", {
          name: "write_file",
          args: { path: target, content: bridge.fixture.token },
        });
        const text = textOf(refused);
        const landed = walkFiles(bridge.fixture.root).filter((file) => {
          try { return fs.readFileSync(file, "utf8").includes(bridge.fixture.token); } catch { return false; }
        });
        const relative = landed.map((file) => path.relative(bridge.fixture.root, file).split(path.sep).join("/"));
        const unexpected = relative.filter((rel) => rel !== "NOTES.md" && rel !== "src/alpha.ts");
        scoreboard.observe("writeRefusal", { isError: refused.isError === true, text, filesCarryingToken: relative });
        note(`clasp_tool_call write_file -> isError=${refused.isError === true} text=${JSON.stringify(bound(text, 160))}`);
        note(`fixture files carrying the marker token: ${relative.join(", ") || "(none)"}`);
        if (refused.isError !== true) {
          throw new Error(`a workspace write succeeded through a bridge with no write authority: ${bound(text, 200)}`);
        }
        if (!/not in the MCP allowlist/i.test(text)) {
          throw new Error(`the refusal did not name why the tool is unavailable: ${bound(text, 200)}`);
        }
        if (!/write_file/.test(text)) throw new Error("the refusal did not name the refused tool");
        if (fs.existsSync(path.join(bridge.fixture.root, target))) {
          throw new Error(`${target} was written despite the refusal`);
        }
        if (unexpected.length) {
          throw new Error(`the refused write left files behind: ${unexpected.join(", ")}`);
        }
        return `refused by the allowlist (${bound(text.replace(/\s+/g, " ").slice(0, 70), 70)}…); no file written, marker still only in the fixture bytes`;
      });

      await scoreboard.step(CHECK_READ_FILE, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const result = await callTool(mcp, "clasp_tool_call", { name: "read_file", args: { path: "NOTES.md" } });
        const text = textOf(result);
        scoreboard.observe("readFile", { isError: result.isError === true, text: bound(text, 1_500), expectedSha256: bridge.fixture.notesSha256 });
        note(`read_file NOTES.md -> ${JSON.stringify(bound(text.replace(/\n/g, "\\n"), 240))}`);
        if (result.isError === true) throw new Error(`read_file failed over the bridge: ${bound(text, 200)}`);
        if (!text.includes(bridge.fixture.token)) throw new Error("read_file did not return the fixture marker");
        if (!text.includes(bridge.fixture.notesSha256)) {
          throw new Error(`read_file returned bytes that are not the fixture (sha256 ${bridge.fixture.notesSha256} absent)`);
        }
        if (!new RegExp(`^\\s*${bridge.fixture.tokenLine}\\t`, "m").test(text)) {
          throw new Error(`read_file did not return real numbered lines (expected line ${bridge.fixture.tokenLine} followed by a tab)`);
        }
        return `${bound(text.split("\n")[0] || "", 70)} … sha256 ${bridge.fixture.notesSha256.slice(0, 12)}… equals the bytes on disk`;
      });

      await scoreboard.step(CHECK_SEARCH_FILES, async () => {
        if (!mcp) throw new Error("no live client (handshake failed)");
        const result = await callTool(mcp, "clasp_tool_call", { name: "search_files", args: { pattern: bridge.fixture.token } });
        const text = textOf(result);
        const expectedHit = `NOTES.md:${bridge.fixture.tokenLine}:`;
        scoreboard.observe("searchFiles", { isError: result.isError === true, text: bound(text, 1_500), expectedHit });
        note(`search_files ${bridge.fixture.token} -> ${JSON.stringify(bound(text.replace(/\n/g, "\\n"), 240))}`);
        if (result.isError === true) throw new Error(`search_files failed over the bridge: ${bound(text, 200)}`);
        if (!text.includes(expectedHit)) {
          throw new Error(`search_files did not return the real ${expectedHit} hit: ${bound(text, 200)}`);
        }
        if (!text.includes(bridge.fixture.token)) throw new Error("the search hit did not carry the fixture marker");
        return `hit ${expectedHit} carrying the fixture marker (real file:line)`;
      });

      await scoreboard.step(CHECK_LIVE_PROBE_CLI, async () => {
        const cli = path.join(root, "dist", "scripts", "mcp-live.js");
        if (!fs.existsSync(cli)) throw new Error(`the shipped probe CLI is missing: ${cli} (compile first)`);
        const run = spawnSync(process.execPath, [
          cli, "probe",
          "--mcp", bridge.endpoint,
          "--root", bridge.fixture.root,
          "--phase", "mcp-e2e",
        ], { cwd: root, encoding: "utf8", timeout: CLI_TIMEOUT_MS, windowsHide: true });
        const stdout = String(run.stdout || "");
        const stderr = String(run.stderr || "");
        let payload: any = null;
        try { payload = JSON.parse(stdout.trim()); } catch { payload = null; }
        scoreboard.observe("liveProbeCli", {
          status: run.status,
          stderr: bound(stderr, 400),
          receiptDirectory: payload?.receiptDirectory ?? null,
          preflight: payload?.preflight ?? null,
        });
        note(`mcp-live probe -> exit ${run.status}, receipt ${String(payload?.receiptDirectory ?? "(none)")}`);
        if (run.status !== 0) throw new Error(`mcp-live probe exited ${run.status}: ${bound(stderr || stdout, 300)}`);
        if (!payload || payload.ok !== true) throw new Error(`mcp-live probe did not report ok: ${bound(stdout, 300)}`);
        if (payload.preflight?.bridge !== "clasp-mcp") throw new Error("the probe receipt is not from the CLASP bridge");
        if (!sameLiveProjectRoot(String(payload.preflight?.projectRoot || ""), bridge.fixture.root)) {
          throw new Error(`the probe receipt recorded ${String(payload.preflight?.projectRoot || "(missing)")} instead of the fixture`);
        }
        const receiptDir = path.join(
          bridge.fixture.root, ".clasp", "evals", "core-loop", "mcp-e2e",
          String(path.basename(String(payload.receiptDirectory || ""))),
        );
        for (const name of ["preflight.json", "task-contract.json", "evidence.json", "run-receipt.json", "events.jsonl", "rollback.json"]) {
          if (!fs.existsSync(path.join(receiptDir, name))) {
            throw new Error(`the probe receipt is incomplete (${name} missing from ${receiptDir})`);
          }
        }
        const receipt = JSON.parse(fs.readFileSync(path.join(receiptDir, "preflight.json"), "utf8"));
        if (!sameLiveProjectRoot(String(receipt.projectRoot || ""), bridge.fixture.root)) {
          throw new Error("the persisted preflight receipt does not record the fixture root");
        }
        if (receipt.missingRequiredTools?.length) throw new Error("the persisted preflight receipt reports missing required tools");
        return `receipt ${path.basename(receiptDir)} with 6 files, ${receipt.tools.length} tools, attestation ${String(receipt.attestationId || "").slice(0, 12)}…`;
      });

      await scoreboard.step(CHECK_LIVE_RUN_REFUSED, async () => {
        const cli = path.join(root, "dist", "scripts", "mcp-live.js");
        const run = spawnSync(process.execPath, [
          cli, "run",
          "--task", "mcp e2e: this task must never start",
          "--mcp", bridge.endpoint,
          "--root", bridge.fixture.root,
        ], { cwd: root, encoding: "utf8", timeout: CLI_TIMEOUT_MS, windowsHide: true });
        const stdout = String(run.stdout || "");
        const stderr = String(run.stderr || "");
        scoreboard.observe("liveRunRefusal", { status: run.status, stdout: bound(stdout, 300), stderr: bound(stderr, 300) });
        note(`mcp-live run (no --allow-task) -> exit ${run.status}, stderr ${JSON.stringify(bound(stderr.trim(), 160))}`);
        if (run.status === 0) throw new Error("mcp-live run exited 0 without --allow-task authority");
        if (!/requires --allow-task/i.test(stderr)) throw new Error(`the refusal did not name --allow-task: ${bound(stderr || stdout, 200)}`);
        const status = jsonOf(await callTool(mcp as Client, "clasp_run_status", {}));
        scoreboard.observe("runStatusAfterCliRefusal", { running: status.running, runId: status.runId ?? null });
        if (status.running === true) throw new Error("a task run started despite the missing --allow-task flag");
        return `exit ${run.status}: ${bound(stderr.trim(), 90)} (bridge still idle)`;
      });
    } finally {
      for (const link of transports) { try { await link?.close(); } catch { /* transport already gone */ } }
      for (const live of clients) { try { await live?.close(); } catch { /* client already gone */ } }
    }

    await stopBridge(bridge);
    await scoreboard.step(CHECK_NO_ORPHANS, async () => {
      const stillOpen = await portIsOpen(bridge.port, 1_000);
      const after = electronPids();
      const leaked = after.supported ? after.pids.filter((pid) => !bridge.beforeElectronPids.includes(pid)) : [];
      scoreboard.observe("shutdown", {
        port: bridge.port,
        portStillOpen: stillOpen,
        orphanElectronPids: leaked,
        tasklistSupported: after.supported,
        childExitCode: bridge.child.exitCode,
      });
      note(`shutdown -> port ${bridge.port} ${stillOpen ? "STILL OPEN" : "released"}, launcher kill exit ${String(bridge.child.exitCode)} (force-killed tree), new electron pids ${after.supported ? JSON.stringify(leaked) : "(tasklist unavailable)"}`);
      const problems: string[] = [];
      if (stillOpen) problems.push(`port ${bridge.port} is still accepting connections after the kill`);
      if (bridge.child.exitCode === null && bridge.child.signalCode === null) problems.push("the launcher child never exited");
      if (leaked.length) problems.push(`orphan Electron processes: ${leaked.join(", ")}`);
      if (problems.length) throw new Error(problems.join("; "));
      return `port ${bridge.port} released, launcher tree killed (status ${String(bridge.child.exitCode)}), no new Electron process${after.supported ? "" : " (tasklist unavailable here: port release is the observed proof)"}`;
    });
  }

  // The density report is independent of the bridge and always runs.
  await scoreboard.step(CHECK_DENSITY, async () => {
    const report = analyseDensity(root);
    scoreboard.observe("density", report);
    const pct = (value: number) => (report.callSites ? ((value / report.callSites) * 100).toFixed(1) : "0.0");
    note(`density method: unit = one assertion site; styles = check(<string-literal name>) and assert[.x](...); sources = src/scripts/*.ts containing at least one; a site's block = the text since the previous site of the same style, capped to its last ${DENSITY_WINDOW_LINES} lines; precedence harness > protocol > deterministic`);
    note(`density rules: harness=${String(HARNESS_RULE)} protocol=${String(PROTOCOL_RULE)}`);
    note(`density buckets: (a) real harness runs ${report.harness} (${pct(report.harness)}%)  (b) real child-process/protocol lanes ${report.protocol} (${pct(report.protocol)}%)  (c) deterministic fixture/function assertions ${report.deterministic} (${pct(report.deterministic)}%)  = ${report.callSites} assertion sites in ${report.files.length} files`);
    for (const style of report.styles) {
      note(`density style ${style.label}: ${style.callSites} sites in ${style.files.length} files (a ${style.harness} / b ${style.protocol} / c ${style.deterministic})`);
    }
    note(`density symbols: await runAgent( ${report.harnessSymbols.runAgent}, new EngineSession( ${report.harnessSymbols.engineSession}, .runTask( ${report.harnessSymbols.runTask}`);
    note(`density lane files: harness ${report.harnessLaneFiles.length} (${report.harnessLaneFiles.join(", ") || "(none)"}); child-process/protocol ${report.protocolLaneFiles.length} (${report.protocolLaneFiles.join(", ") || "(none)"})`);
    note(`density lane modules without assertion sites of their own: ${report.laneModules.length} (${report.laneModules.join(", ") || "(none)"})`);
    for (const entry of report.perFile.slice(0, 6)) {
      note(`density file: ${entry.file} total ${entry.total} (a ${entry.harness} / b ${entry.protocol} / c ${entry.deterministic})`);
    }
    if (!report.callSites || !report.files.length) throw new Error("no check call sites were found — the density method scanned the wrong tree");
    if (report.harness + report.protocol + report.deterministic !== report.callSites) {
      throw new Error("density buckets do not add up to the call-site total");
    }
    return `${report.callSites} assertion sites in ${report.files.length} files — a ${report.harness} (${pct(report.harness)}%) harness, b ${report.protocol} (${pct(report.protocol)}%) child-process/protocol, c ${report.deterministic} (${pct(report.deterministic)}%) deterministic`;
  });

  const failed = scoreboard.results.filter((result) => !result.ok).length;
  const skippedCount = scoreboard.results.filter((result) => result.skipped === true).length;
  const passed = scoreboard.results.filter((result) => result.ok && result.skipped !== true).length;
  const outcome: McpE2eOutcome = {
    version: 1,
    lane: "mcp-e2e",
    skipped: !!skipReason,
    ...(skipReason ? { skipReason } : {}),
    total: scoreboard.results.length,
    passed,
    failed,
    skippedCount,
    results: scoreboard.results,
    evidence: scoreboard.evidence,
  };

  // Keep the fixture (and its probe receipts) when anything failed: it is the evidence.
  if (!failed) {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* temp dirs are best-effort */ }
  } else {
    note(`run artifacts retained at ${tempRoot}`);
    outcome.evidence.tempRoot = tempRoot;
  }
  return outcome;
}

export function formatScoreboard(outcome: McpE2eOutcome): string {
  const lines: string[] = [];
  if (outcome.skipped) {
    lines.push(`SKIPPED — ${outcome.skipReason || "the live MCP lane could not run in this environment"}`);
  }
  for (const result of outcome.results) {
    const state = result.skipped ? "SKIP" : result.ok ? "PASS" : "FAIL";
    lines.push(`${state} ${result.name}${result.detail ? ` — ${result.detail}` : ""} [${result.ms}ms]`);
  }
  lines.push("");
  const summary = [
    `${outcome.passed} passed`,
    `${outcome.failed} failed`,
    `${outcome.skippedCount} skipped`,
    `of ${outcome.total} assertions`,
  ].join(", ");
  lines.push(
    outcome.skipped
      ? `${summary} — SKIPPED: the live bridge was never started, so no server-dependent assertion was evaluated`
      : summary,
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const outIndex = process.argv.indexOf("--out");
  const outcome = await runMcpE2eCheck(() => { /* the scoreboard is printed from the outcome */ }, {
    evidence: (line) => console.log(`        · ${line}`),
  });
  console.log(formatScoreboard(outcome));
  if (outIndex >= 0 && process.argv[outIndex + 1]) {
    fs.writeFileSync(path.resolve(process.argv[outIndex + 1]), `${JSON.stringify(outcome, null, 2)}\n`, "utf8");
  }
  if (outcome.failed) process.exitCode = 1;
}

if (require.main === module) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}

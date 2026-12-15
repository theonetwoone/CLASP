/**
 * Local NInfer boost server lifecycle.
 *
 * NInfer is an external SM89 OpenAI-compatible engine. CLASP does not bundle it
 * or its .ninfer packs; this module only launches/stops a user-provided install.
 * It never assumes llama.cpp's port: 8090 is the boost port, so the managed
 * llama-server on 8080 keeps working independently.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFile, spawn, type ChildProcess } from "child_process";
import { claspHome } from "../../paths";

export const DEFAULT_NINFER_PORT = 8090;
export const DEFAULT_NINFER_CONTEXT = 204800;

export interface NinferConfig {
  exePath?: string;
  modelPath?: string;
  engramPath?: string;
  port?: number;
  maxContext?: number;
  /** Optional Looped Qwen overlay: a small .ninfer adapter, not a second base model. */
  loopAdapterPath?: string;
  /** Recurrent passes over the adapter's core; 1 is the base model. */
  loopPasses?: number;
  /** LoopCD-Hidden weight; unset leaves the adapter's own default. */
  loopCdOmega?: number;
  loopCdRef?: "prev" | "first";
  loopKv?: "per-pass" | "last-full" | "last-all";
}

export type NormalizedNinferConfig = Required<Pick<NinferConfig, "exePath" | "modelPath" | "engramPath" | "port" | "maxContext">> & NinferConfig;

export interface NinferStatus {
  ok: boolean;
  installed: boolean;
  running: boolean;
  healthy: boolean;
  managed: boolean;
  url: string;
  port: number;
  pid?: number;
  message: string;
  /** A managed process is healthy but its launch config differs from the saved one. */
  restartRequired: boolean;
  /** What the live server log says about the recurrent overlay, when it says anything. */
  loopActive: boolean;
  /** Only a spill explicitly reported at this managed launch. */
  gpuMemoryWarning?: string;
  loopEvidence?: { passes: number; coreLayers: string; layerVisits: number; at: string };
  config: NormalizedNinferConfig;
}

let child: ChildProcess | null = null;
let startedAt = 0;

function runtimeFile(): string {
  return path.join(claspHome(), "integrations", "ninfer", "runtime.json");
}

function configDigest(cfg: NormalizedNinferConfig): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({
      exePath: cfg.exePath,
      modelPath: cfg.modelPath,
      engramPath: cfg.engramPath,
      port: cfg.port,
      maxContext: cfg.maxContext,
      loopAdapterPath: cfg.loopAdapterPath || "",
      loopPasses: cfg.loopPasses || 0,
      loopCdOmega: cfg.loopCdOmega ?? null,
      loopCdRef: cfg.loopCdRef || "",
      loopKv: cfg.loopKv || "",
      visionMaxMerged: 1024,
    }), "utf8")
    .digest("hex")
    .slice(0, 16);
}

function readRuntime(): { pid: number; configDigest: string; startedAt: number; logOffset?: number } {
  try {
    const raw = JSON.parse(fs.readFileSync(runtimeFile(), "utf8")) as { pid?: number; configDigest?: string; startedAt?: number; logOffset?: number };
    return { pid: Number(raw.pid) || 0, configDigest: String(raw.configDigest || ""), startedAt: Number(raw.startedAt) || 0,
      ...(Number.isSafeInteger(raw.logOffset) && raw.logOffset! >= 0 ? {logOffset: raw.logOffset} : {}) };
  } catch {
    return { pid: 0, configDigest: "", startedAt: 0 };
  }
}

/** Report pressure only if this launch actually observed shared-memory spill.
 * A busy application can change VRAM use. This never changes the launch flags. */
export function ninferMemoryWarning(log: string): string | undefined {
  const part = log.slice(Math.max(0, log.lastIndexOf("starting engine")));
  const spill = /exceeds its WDDM dedicated VRAM budget[^\r\n]{0,180}?~?(\d+) MiB spilled into shared system memory/i.exec(part);
  if (!spill || Number(spill[1]) <= 0) return undefined;
  return "At startup NInfer reported about " + spill[1] + " MiB in shared GPU memory. Other applications can affect this measurement.";
}

function readServerEvidence(startedAt: number, offset?: number): Pick<NinferStatus,"loopEvidence" | "gpuMemoryWarning"> | undefined {
  try {
    const file = path.join(claspHome(), "integrations", "ninfer", "server.log");
    const stat = fs.statSync(file);
    if (startedAt > 0 && stat.mtimeMs < startedAt - 5_000) return undefined;
    const readBytes = 256 * 1024;
    const start = offset ?? Math.max(0, stat.size - readBytes);
    if (start >= stat.size) return undefined;
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(Math.min(readBytes, stat.size - start));
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const log = buffer.toString("utf8");
    const text = log.slice(Math.max(0,log.lastIndexOf("starting engine")));
    const gpuMemoryWarning = offset === undefined ? undefined : ninferMemoryWarning(text);
    const re = /loop adapter, core layers (\d+-\d+) in (\d+) pass\(es\), (\d+) layer visits a token/g;
    let match: RegExpExecArray | null;
    let last: RegExpExecArray | null = null;
    while ((match = re.exec(text))) last = match;
    if (!last) return { gpuMemoryWarning };
    return { gpuMemoryWarning, loopEvidence: {
      passes: Number(last[2]) || 0,
      coreLayers: last[1],
      layerVisits: Number(last[3]) || 0,
      at: new Date(stat.mtimeMs).toISOString(),
    } };
  } catch {
    return undefined;
  }
}

function readRuntimePid(): number {
  return readRuntime().pid;
}

function writeRuntime(pid: number, port: number, digest: string, logOffset: number): void {
  try {
    const file = runtimeFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid, port, configDigest: digest, startedAt: Date.now(), logOffset }), "utf8");
  } catch {
    /* lifecycle must not fail because the state file is unwritable */
  }
}

function clearRuntime(): void {
  try { fs.rmSync(runtimeFile(), { force: true }); } catch { /* ignore */ }
}

function managedPid(): number {
  if (child?.pid && !child.killed && pidAlive(child.pid)) return child.pid;
  const pid = readRuntimePid();
  return pid && pidAlive(pid) ? pid : 0;
}

function num(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function latestExe(): string {
  const base = path.join(os.homedir(), ".cache", "ninfer-rtx4090");
  try {
    const versions = fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const root = path.join(base, version);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exe = path.join(root, entry.name, "ninfer-serve.exe");
        if (fs.existsSync(exe)) return exe;
      }
    }
  } catch {
    /* no install */
  }
  return "";
}

function walkModels(root: string, depth = 3): string[] {
  const out: string[] = [];
  if (depth < 0) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkModels(full, depth - 1));
    else if (entry.name.toLowerCase().endsWith(".ninfer")) out.push(full);
  }
  return out;
}

export function discoverNinferPaths(projectRoot: string): Pick<NinferConfig, "exePath" | "modelPath" | "engramPath" | "loopAdapterPath"> {
  const exePath = latestExe();
  const roots = [
    path.join(projectRoot, "models"),
    path.join(projectRoot, "..", "models"),
    path.join(projectRoot, "..", "..", "models"),
  ];
  let modelPath = "";
  let engramPath = "";
  let loopAdapterPath = "";
  for (const root of roots) {
    const files = walkModels(path.resolve(root));
    if (!files.length) continue;
    // Judge the filename, not a parent directory shared by all three packs.
    const adapter = (file: string) => /loop(?:ed)?[-_. ]?qwen|adapter[-_. ]?ninfer|loop.*adapter|adapter.*loop|^loop\.ninfer$/i.test(path.basename(file));
    const engram = (file: string) => /engram/i.test(path.basename(file));
    const models = files.filter(file => !adapter(file) && !engram(file));
    modelPath ||= models.find(file => /heretic|uncensored/i.test(path.basename(file))) || models[0] || "";
    engramPath ||= files.find(engram) || "";
    // A generic loop.ninfer is neither a base model nor an opt-in to a named overlay.
    loopAdapterPath ||= files.find(file => !engram(file) && adapter(file) && !/^loop\.ninfer$/i.test(path.basename(file))) || "";
    if (modelPath && engramPath && loopAdapterPath) break;
  }
  return { exePath, modelPath, engramPath, ...(loopAdapterPath ? { loopAdapterPath } : {}) };
}

export function normalizeNinferConfig(raw: unknown, projectRoot = ""): NormalizedNinferConfig {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const discovered = projectRoot
    ? discoverNinferPaths(projectRoot)
    : { exePath: "", modelPath: "", engramPath: "" };
  return {
    exePath: String(input.exePath || discovered.exePath || "").trim(),
    modelPath: String(input.modelPath || discovered.modelPath || "").trim(),
    engramPath: String(input.engramPath || discovered.engramPath || "").trim(),
    port: num(input.port, DEFAULT_NINFER_PORT),
    maxContext: num(input.maxContext, DEFAULT_NINFER_CONTEXT),
    ...(String(input.loopAdapterPath || discovered.loopAdapterPath || "").trim()
      ? { loopAdapterPath: String(input.loopAdapterPath || discovered.loopAdapterPath).trim() }
      : {}),
    ...(Number(input.loopPasses) >= 1 && Number(input.loopPasses) <= 8
      ? { loopPasses: Math.floor(Number(input.loopPasses)) }
      : {}),
    ...(input.loopCdOmega != null && Number.isFinite(Number(input.loopCdOmega))
      ? { loopCdOmega: Number(input.loopCdOmega) }
      : {}),
    ...(input.loopCdRef === "prev" || input.loopCdRef === "first"
      ? { loopCdRef: input.loopCdRef }
      : {}),
    ...(input.loopKv === "per-pass" || input.loopKv === "last-full" || input.loopKv === "last-all"
      ? { loopKv: input.loopKv }
      : {}),
  };
}

function urlFor(port: number): string {
  return `http://127.0.0.1:${port}`;
}

async function healthy(port: number): Promise<boolean> {
  try {
    const response = await fetch(`${urlFor(port)}/v1/models`, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function ninferStatus(raw?: unknown, projectRoot = ""): Promise<NinferStatus> {
  const cfg = normalizeNinferConfig(raw, projectRoot);
  const installed = !!cfg.exePath && fs.existsSync(cfg.exePath);
  const pid = managedPid();
  const managed = pid > 0;
  const healthyNow = await healthy(cfg.port);
  const running = healthyNow || managed;
  const digest = configDigest(cfg);
  const runtime = readRuntime();
  const restartRequired = !!(healthyNow && managed && runtime.configDigest !== digest);
  const evidence = readServerEvidence(runtime.startedAt, runtime.logOffset);
  const loopEvidence = evidence?.loopEvidence;
  const gpuMemoryWarning = managed && healthyNow && !restartRequired ? evidence?.gpuMemoryWarning : undefined;
  const loopActive = !!(healthyNow && loopEvidence && loopEvidence.passes > 1);
  const loopSuffix = loopActive && loopEvidence
    ? ` · loop ×${loopEvidence.passes} active (${loopEvidence.layerVisits} layer visits/token)`
    : "";
  return {
    ok: true,
    installed,
    running,
    healthy: healthyNow,
    managed,
    url: `${urlFor(cfg.port)}/v1`,
    port: cfg.port,
    pid: pid || undefined,
    message: !installed
      ? "NInfer runtime not found — set the executable path"
      : restartRequired
        ? "NInfer is running with a different model/adapter configuration — press START NINFER to restart it"
        : healthyNow
          ? `NInfer running at ${urlFor(cfg.port)}/v1${loopSuffix}${gpuMemoryWarning ? " · " + gpuMemoryWarning : ""}`
          : "NInfer server is not running — press START NINFER",
    restartRequired,
    loopActive,
    ...(gpuMemoryWarning ? {gpuMemoryWarning} : {}),
    ...(loopEvidence ? { loopEvidence } : {}),
    config: cfg,
  };
}

export type NinferMemoryMode = "ram" | "file-table" | "file-experts";
const MiB = 1024 * 1024;

/** The model and table are unchanged. Only residency and the pinned prefix-cache limit vary. */
export function ninferMemoryMode(availableMiB: number, modelMiB: number, tableMiB: number): NinferMemoryMode {
  if (availableMiB < modelMiB + 5120) return "file-experts";
  if (availableMiB < modelMiB + tableMiB + 8192) return "file-table";
  return "ram";
}

async function initialMemoryMode(cfg: NormalizedNinferConfig): Promise<NinferMemoryMode> {
  if (process.platform !== "win32") return "ram";
  const model = fs.statSync(cfg.modelPath).size / MiB;
  const table = fs.statSync(cfg.engramPath).size / MiB;
  if (model + table < 4096) return "ram";
  // Physical memory can be available while the Windows commit limit is exhausted (1455).
  // Query once per cold launch. Restricted hosts still have the allocation-failure retry.
  const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const freeCommit = await new Promise<number>(resolve => {
    execFile(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance -ClassName Win32_OperatingSystem -Property FreeVirtualMemory).FreeVirtualMemory"],
      { windowsHide: true, timeout: 2500, encoding: "utf8", maxBuffer: 4096 }, (err, output) => {
        const value = Number(output.trim());
        resolve(!err && output.trim() && Number.isFinite(value) && value >= 0 ? value / 1024 : Infinity);
      });
  });
  return ninferMemoryMode(Math.min(os.freemem() / MiB, freeCommit), model, table);
}

export function ninferAllocationFailed(log: string): boolean {
  return /(?:error\s+1455\b|cannot allocate [\d,.]+ MiB of RAM|paging file is too small)/i.test(log);
}

function launchFailure(logFile: string, start: number): string {
  try {
    const fd = fs.openSync(logFile, "r");
    try {
      const end = fs.fstatSync(fd).size;
      const offset = Math.max(start, end - 8192);
      if (end <= offset) return "";
      const bytes = Buffer.alloc(end - offset);
      return bytes.toString("utf8", 0, fs.readSync(fd, bytes, 0, bytes.length, offset));
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

// Measured on one 24 GiB 4090, two passes, 200K context. An extra
// 1.3 GiB of headroom is useful when desktop workloads already occupy VRAM.
// Unknown telemetry, other configurations and multi-GPU setups keep the default.
export function ninferExpertCache(cfg: NormalizedNinferConfig, report = ""): number {
  if (!cfg.loopAdapterPath || cfg.loopPasses !== 2 || cfg.maxContext !== 204800) return 9000;
  const row = /^NVIDIA GeForce RTX 4090,\s*(\d+),\s*(\d+)$/i.exec(report.trim());
  if (!row) return 9000;
  const total = Number(row[1]), free = Number(row[2]);
  return total >= 24000 && total < 25000 && free > 0 && free < 22528 ? 7680 : 9000;
}

async function gpuHeadroom(cfg: NormalizedNinferConfig): Promise<string> {
  if (process.platform !== "win32" || !cfg.loopAdapterPath || cfg.loopPasses !== 2 || cfg.maxContext !== 204800) return "";
  const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "nvidia-smi.exe");
  return new Promise(resolve => execFile(exe, ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
    { windowsHide:true, timeout:1600, encoding:"utf8", maxBuffer:4096 },
    (err, output) => resolve(err ? "" : output.trim())));
}

export function ninferLaunchArgs(cfg: NormalizedNinferConfig, memory: NinferMemoryMode = "ram", gpuReport = ""): string[] {
  return [
    cfg.modelPath,
    "--ngram-table", cfg.engramPath,
    "--model-id", "qwen4-35b-a3b",
    "--host", "127.0.0.1",
    "--port", String(cfg.port),
    "--max-context", String(cfg.maxContext),
    "--max-concurrency", "1",
    "--prefill-chunk", "4096",
    "--expert-residency", memory === "file-experts" ? "disk" : "host",
    // Measured with the Looped-Qwen4 adapter, 32768 context, 3 passes (RTX
    // 4090): this pair decodes ~116 tok/s with 952 MiB free, while raising
    // the expert cache to 13000 collapsed decode to 2.1 tok/s at 292 MiB
    // free (GPU paging). Lowering the host cache to 4096 freed only ~0.3 GiB
    // at the same decode speed and shrinks the host context cache, so these
    // values are kept until a 200K-context measurement says otherwise.
    "--expert-cache-mib", String(ninferExpertCache(cfg, gpuReport)),
    "--expert-dma-share", "auto",
    "--ngram-residency", memory === "ram" ? "ram" : "disk",
    "--kv-dtype", "int8",
    "--kv-resident", "32768",
    "--host-cache-mib", memory === "ram" ? "13000" : memory === "file-table" ? "3072" : "2048",
    // The Qwen4 pack contains the vision tower; without these flags the
    // OpenAI request accepts image parts but the server returns vision_disabled.
    "--vision",
    "--vision-residency", "overlay",
    // 32×32 effective cell on the local Qwen4 pack. Tested 31² cells
    // for a 1000² input. The transport limit and encoder grid are separate.
    "--vision-max-merged", "1024",
    "--spec", "dflash2",
    "--draft-tokens", "6",
    "--draft-min-p", "0.6",
    "--device-profile", "auto",
    "--cuda-graph",
    "--structured-output",
    ...(cfg.loopAdapterPath
      ? [
          "--loop-adapter", cfg.loopAdapterPath,
          ...(cfg.loopPasses ? ["--loop-passes", String(cfg.loopPasses)] : []),
          ...(cfg.loopCdOmega != null ? ["--loop-cd-omega", String(cfg.loopCdOmega)] : []),
          ...(cfg.loopCdRef ? ["--loop-cd-ref", cfg.loopCdRef] : []),
          ...(cfg.loopKv ? ["--loop-kv", cfg.loopKv] : []),
        ]
      : []),
    "--default-max-tokens", "16384",
    "--default-reasoning-effort", "xhigh",
  ];
}

/** Check the managed launch receipt without network probes or server side effects. */
export function ninferManagedConfigDrift(cfg: NormalizedNinferConfig): boolean {
  const running = readRuntime();
  return running.pid > 0 && pidAlive(running.pid) && running.configDigest !== configDigest(cfg);
}

// The IDE, chat window and model panel can all request a cold start at once.
// Share the in-flight launch so a second caller cannot consume another model's worth of RAM.
let pendingLaunch: { digest: string; result: Promise<NinferStatus> } | undefined;
export async function startNinfer(raw: unknown, projectRoot = ""): Promise<NinferStatus> {
  const cfg = normalizeNinferConfig(raw, projectRoot);
  const digest = configDigest(cfg);
  if (pendingLaunch) {
    if (pendingLaunch.digest === digest) return pendingLaunch.result;
    return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: "Another NInfer configuration is starting. Wait for it to finish before changing models." };
  }
  const launch = { digest, result: startOneNinfer(cfg, projectRoot) };
  pendingLaunch = launch;
  try { return await launch.result; }
  finally { if (pendingLaunch === launch) pendingLaunch = undefined; }
}

async function startOneNinfer(cfg: NormalizedNinferConfig, projectRoot: string): Promise<NinferStatus> {
  if (!cfg.exePath || !fs.existsSync(cfg.exePath)) {
    return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: `NInfer executable not found: ${cfg.exePath || "(empty)"}` };
  }
  if (!cfg.modelPath || !fs.existsSync(cfg.modelPath)) {
    return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: `NInfer model not found: ${cfg.modelPath || "(empty)"}` };
  }
  if (!cfg.engramPath || !fs.existsSync(cfg.engramPath)) {
    return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: `NInfer Engram table not found: ${cfg.engramPath || "(empty)"}` };
  }
  if (cfg.loopAdapterPath && !fs.existsSync(cfg.loopAdapterPath)) {
    return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: `NInfer loop adapter not found: ${cfg.loopAdapterPath}` };
  }
  const digest = configDigest(cfg);
  if (await healthy(cfg.port)) {
    const runtime = readRuntime();
    if (runtime.configDigest === digest) return ninferStatus(cfg, projectRoot);
    if (!managedPid()) {
      return {
        ...(await ninferStatus(cfg, projectRoot)),
        ok: false,
        message: "A NInfer server is already running on this port with a different configuration; stop that process before starting the new one",
      };
    }
    stopNinfer();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (await healthy(cfg.port))) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (managedPid()) stopNinfer();
  const logDir = path.join(claspHome(), "integrations", "ninfer");
  fs.mkdirSync(logDir, { recursive: true });
  const memory = await initialMemoryMode(cfg);
  return launchNinfer(cfg, projectRoot, digest, logDir, memory, true);
}

async function launchNinfer(cfg: NormalizedNinferConfig, projectRoot: string, digest: string,
  logDir: string, memory: NinferMemoryMode, mayRetry: boolean): Promise<NinferStatus> {
  const logFile = path.join(logDir, "server.log");
  const args = ninferLaunchArgs(cfg, memory, await gpuHeadroom(cfg));
  const log = fs.openSync(logFile, "a");
  let proc: ChildProcess;
  let logOffset: number;
  try {
    fs.writeSync(log, "\nCLASP NInfer start · memory=" + memory + (mayRetry ? "" : " · allocation retry") + "\n");
    logOffset = fs.fstatSync(log).size;
    proc = spawn(cfg.exePath, args, {
      cwd: path.dirname(cfg.exePath), windowsHide: true, stdio: ["ignore", log, log],
    });
  } finally { fs.closeSync(log); }
  child = proc;
  startedAt = Date.now();
  writeRuntime(proc.pid || 0, cfg.port, digest, logOffset);
  let launchError = "";
  proc.once("error", err => {
    launchError = err.message;
    if (child === proc) child = null;
    if (readRuntimePid() === proc.pid) clearRuntime();
  });
  proc.on("exit", () => {
    if (child === proc) child = null;
    if (readRuntimePid() === proc.pid) clearRuntime();
  });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await healthy(cfg.port)) {
      return { ...(await ninferStatus(cfg, projectRoot)), installed: true, running: true, healthy: true, managed: true, pid: proc.pid };
    }
    if (child !== proc || proc.exitCode != null || launchError) {
      const logText = launchFailure(logFile, logOffset);
      const allocation = ninferAllocationFailed(logText);
      if (allocation && mayRetry && memory !== "file-experts" && proc.exitCode != null &&
          !proc.killed && !managedPid() && !(await healthy(cfg.port))) {
        const next = memory === "ram" ? "file-table" : "file-experts";
        return launchNinfer(cfg, projectRoot, digest, logDir, next, false);
      }
      const reason = allocation
        ? "Windows couldn't reserve enough system memory. Close a memory-heavy app and retry."
        : launchError || logText.split(/\r?\n/).reverse().find(line => /\bERROR\b/.test(line))?.slice(0, 320) || "";
      return { ...(await ninferStatus(cfg, projectRoot)), ok: false,
        message: `NInfer exited during startup (code ${proc.exitCode ?? "?"}). ${reason} See ${logFile}` };
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: "NInfer did not become ready within 180 s; see server.log" };
}

export function stopNinfer(): { ok: boolean; message: string } {
  const pid = managedPid();
  if (!pid) return { ok: true, message: "NInfer server is not managed by CLASP" };
  try {
    process.kill(pid);
    if (child?.pid === pid) child = null;
    clearRuntime();
    return { ok: true, message: "NInfer stop requested" };
  } catch (error) {
    clearRuntime();
    return { ok: false, message: `could not stop NInfer: ${String(error)}` };
  }
}

export function ninferServerLogPath(): string {
  return path.join(claspHome(), "integrations", "ninfer", "server.log");
}

export function ninferStartedAt(): number {
  return startedAt;
}

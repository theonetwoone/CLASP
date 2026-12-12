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
import { spawn, type ChildProcess } from "child_process";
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
    }), "utf8")
    .digest("hex")
    .slice(0, 16);
}

function readRuntime(): { pid: number; configDigest: string; startedAt: number } {
  try {
    const raw = JSON.parse(fs.readFileSync(runtimeFile(), "utf8")) as { pid?: number; configDigest?: string; startedAt?: number };
    return { pid: Number(raw.pid) || 0, configDigest: String(raw.configDigest || ""), startedAt: Number(raw.startedAt) || 0 };
  } catch {
    return { pid: 0, configDigest: "", startedAt: 0 };
  }
}

/** The server log is the only honest source that the overlay actually loaded. */
function readLoopEvidence(startedAt: number): NinferStatus["loopEvidence"] | undefined {
  try {
    const file = path.join(claspHome(), "integrations", "ninfer", "server.log");
    const stat = fs.statSync(file);
    if (startedAt > 0 && stat.mtimeMs < startedAt - 5_000) return undefined;
    const readBytes = 256 * 1024;
    const start = Math.max(0, stat.size - readBytes);
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.allocUnsafe(stat.size - start);
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const text = buffer.toString("utf8");
    const re = /loop adapter, core layers (\d+-\d+) in (\d+) pass\(es\), (\d+) layer visits a token/g;
    let match: RegExpExecArray | null;
    let last: RegExpExecArray | null = null;
    while ((match = re.exec(text))) last = match;
    if (!last) return undefined;
    return {
      passes: Number(last[2]) || 0,
      coreLayers: last[1],
      layerVisits: Number(last[3]) || 0,
      at: new Date(stat.mtimeMs).toISOString(),
    };
  } catch {
    return undefined;
  }
}

function readRuntimePid(): number {
  return readRuntime().pid;
}

function writeRuntime(pid: number, port: number, digest: string): void {
  try {
    const file = runtimeFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid, port, configDigest: digest, startedAt: Date.now() }), "utf8");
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
    modelPath = files.find((file) => /heretic|uncensored/i.test(file) && !/engram/i.test(file)) || "";
    engramPath = files.find((file) => /engram/i.test(file)) || "";
    if (!modelPath) modelPath = files.find((file) => !/engram/i.test(file)) || "";
    // A locally installed loop adapter is a first-class discovered artifact; do
    // not make the user paste the path when the file is already beside the model.
    loopAdapterPath = files.find((file) =>
      !/engram/i.test(file) &&
      /loop(?:ed)?[-_. ]?qwen|adapter[-_. ]?ninfer|loop.*adapter|adapter.*loop/i.test(path.basename(file))
    ) || "";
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
  const loopEvidence = readLoopEvidence(runtime.startedAt);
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
          ? `NInfer running at ${urlFor(cfg.port)}/v1${loopSuffix}`
          : "NInfer server is not running — press START NINFER",
    restartRequired,
    loopActive,
    ...(loopEvidence ? { loopEvidence } : {}),
    config: cfg,
  };
}

export async function startNinfer(raw: unknown, projectRoot = ""): Promise<NinferStatus> {
  const cfg = normalizeNinferConfig(raw, projectRoot);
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
  const log = fs.openSync(path.join(logDir, "server.log"), "a");
  const args = [
    cfg.modelPath,
    "--ngram-table", cfg.engramPath,
    "--model-id", "qwen4-35b-a3b",
    "--host", "127.0.0.1",
    "--port", String(cfg.port),
    "--max-context", String(cfg.maxContext),
    "--max-concurrency", "1",
    "--prefill-chunk", "4096",
    "--expert-residency", "host",
    // Measured with the Looped-Qwen4 adapter, 32768 context, 3 passes (RTX
    // 4090): this pair decodes ~116 tok/s with 952 MiB free, while raising
    // the expert cache to 13000 collapsed decode to 2.1 tok/s at 292 MiB
    // free (GPU paging). Lowering the host cache to 4096 freed only ~0.3 GiB
    // at the same decode speed and shrinks the host context cache, so these
    // values are kept until a 200K-context measurement says otherwise.
    "--expert-cache-mib", "9000",
    "--expert-dma-share", "auto",
    "--ngram-residency", "ram",
    "--kv-dtype", "int8",
    "--kv-resident", "32768",
    "--host-cache-mib", "13000",
    // The Qwen4 pack contains the vision tower; without these flags the
    // OpenAI request accepts image parts but the server returns vision_disabled.
    "--vision",
    "--vision-residency", "overlay",
    "--vision-max-merged", "512",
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
  const proc = spawn(cfg.exePath, args, {
    cwd: path.dirname(cfg.exePath),
    windowsHide: true,
    stdio: ["ignore", log, log],
  });
  child = proc;
  startedAt = Date.now();
  writeRuntime(proc.pid || 0, cfg.port, digest);
  proc.on("exit", () => {
    if (child === proc) child = null;
    clearRuntime();
  });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await healthy(cfg.port)) {
      return { ...(await ninferStatus(cfg, projectRoot)), installed: true, running: true, healthy: true, managed: true, pid: proc.pid };
    }
    if (!child || proc.exitCode != null) {
      return { ...(await ninferStatus(cfg, projectRoot)), ok: false, message: `NInfer exited during startup (code ${proc.exitCode ?? "?"}); see ${path.join(logDir, "server.log")}` };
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

/**
 * Local NInfer boost server lifecycle.
 *
 * NInfer is an external SM89 OpenAI-compatible engine. CLASP does not bundle it
 * or its .ninfer packs; this module only launches/stops a user-provided install.
 * It never assumes llama.cpp's port: 8090 is the boost port, so the managed
 * llama-server on 8080 keeps working independently.
 */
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
}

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
  config: Required<Pick<NinferConfig, "port" | "maxContext">> & NinferConfig;
}

let child: ChildProcess | null = null;
let startedAt = 0;

function runtimeFile(): string {
  return path.join(claspHome(), "integrations", "ninfer", "runtime.json");
}

function readRuntimePid(): number {
  try {
    const raw = JSON.parse(fs.readFileSync(runtimeFile(), "utf8")) as { pid?: number };
    return Number(raw.pid) || 0;
  } catch {
    return 0;
  }
}

function writeRuntime(pid: number, port: number): void {
  try {
    const file = runtimeFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid, port, startedAt: Date.now() }), "utf8");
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

export function discoverNinferPaths(projectRoot: string): Pick<NinferConfig, "exePath" | "modelPath" | "engramPath"> {
  const exePath = latestExe();
  const roots = [
    path.join(projectRoot, "models"),
    path.join(projectRoot, "..", "models"),
    path.join(projectRoot, "..", "..", "models"),
  ];
  let modelPath = "";
  let engramPath = "";
  for (const root of roots) {
    const files = walkModels(path.resolve(root));
    if (!files.length) continue;
    modelPath = files.find((file) => /heretic|uncensored/i.test(file) && !/engram/i.test(file)) || "";
    engramPath = files.find((file) => /engram/i.test(file)) || "";
    if (!modelPath) modelPath = files.find((file) => !/engram/i.test(file)) || "";
    if (modelPath && engramPath) break;
  }
  return { exePath, modelPath, engramPath };
}

export function normalizeNinferConfig(raw: unknown, projectRoot = ""): Required<NinferConfig> {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const discovered = projectRoot ? discoverNinferPaths(projectRoot) : { exePath: "", modelPath: "", engramPath: "" };
  return {
    exePath: String(input.exePath || discovered.exePath || "").trim(),
    modelPath: String(input.modelPath || discovered.modelPath || "").trim(),
    engramPath: String(input.engramPath || discovered.engramPath || "").trim(),
    port: num(input.port, DEFAULT_NINFER_PORT),
    maxContext: num(input.maxContext, DEFAULT_NINFER_CONTEXT),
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
      : healthyNow
        ? `NInfer running at ${urlFor(cfg.port)}/v1`
        : "NInfer server is not running — press START NINFER",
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
  if (await healthy(cfg.port)) {
    return ninferStatus(cfg, projectRoot);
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
  writeRuntime(proc.pid || 0, cfg.port);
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

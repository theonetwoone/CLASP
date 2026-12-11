// Scout instruct runtime — dual llama-server when free VRAM allows, else swap.

import { spawn, execFile } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { probeFreeVramGb } from "./hardware";
import {
  ensureLlamaDirs,
  llamaScoutRuntimePath,
  llamaScoutServerLogPath,
  llamaServerBinary,
  resolveModelPath,
} from "./paths";
import {
  ensureLlamaRunning,
  startLlama,
  statusLlama,
  stopLlama,
  type LlamaRuntimeState,
} from "./process";
import { extraArgsToArgv } from "./cli-paste";
import {
  llamaBaseUrl,
  normalizeLlamaConfig,
  type LlamaCppConfig,
} from "./types";

function scoutCtx(n: LlamaCppConfig): number {
  return Math.max(8192, Math.min(32_768, n.scoutContextSize || 8192));
}

function scoutNgl(n: LlamaCppConfig): number {
  const g = n.scoutGpuLayers;
  if (g == null || !Number.isFinite(g)) return 99;
  return g < 0 ? 99 : Math.floor(g);
}

/** Build dual-server argv from scout_* config (+ paste extras). */
function buildScoutDualArgs(n: LlamaCppConfig, model: string, port: number): string[] {
  const ctx = scoutCtx(n);
  const ngl = scoutNgl(n);
  const args = [
    "-m",
    model,
    "--port",
    String(port),
    "--host",
    "127.0.0.1",
    "-c",
    String(ctx),
    "-ngl",
    String(ngl),
  ];
  if (n.scoutThreads && n.scoutThreads > 0) {
    args.push("-t", String(n.scoutThreads));
  }
  if (n.scoutCpuMoeLayers && n.scoutCpuMoeLayers > 0) {
    args.push("--n-cpu-moe", String(n.scoutCpuMoeLayers));
  }
  if (n.scoutMmprojPath && fs.existsSync(n.scoutMmprojPath)) {
    args.push("--mmproj", n.scoutMmprojPath);
  }
  const extras = extraArgsToArgv(n.scoutExtraArgs || "");
  const extraJoined = extras.join(" ").toLowerCase();
  const skipAuto =
    n.scoutSkipAutoServerArgs === true ||
    /--jinja\b/.test(extraJoined) ||
    /--reasoning-/.test(extraJoined) ||
    /(^|\s)-fa\b/.test(extraJoined);
  // OpenAI-compatible tool calls need jinja unless user already pasted it.
  if (!skipAuto) args.push("--jinja");
  if (extras.length) args.push(...extras);
  return args;
}

/** Overlay used when swap-loading scout on the main port via startLlama. */
function scoutSwapConfig(n: LlamaCppConfig, scoutModelPath: string): LlamaCppConfig {
  return {
    ...n,
    modelPath: scoutModelPath,
    mmprojPath: n.scoutMmprojPath,
    visionMmproj: !!n.scoutMmprojPath,
    contextSize: scoutCtx(n),
    autoTune: false,
    gpuLayers: scoutNgl(n),
    threads: n.scoutThreads && n.scoutThreads > 0 ? n.scoutThreads : 0,
    cpuMoeLayers: n.scoutCpuMoeLayers ?? 0,
    extraArgs: n.scoutExtraArgs || "",
    skipAutoServerArgs:
      n.scoutSkipAutoServerArgs === true ||
      /--jinja\b/i.test(n.scoutExtraArgs || ""),
    temperature: n.scoutTemperature,
    topP: n.scoutTopP,
    topK: n.scoutTopK,
    minP: n.scoutMinP,
    port: n.port,
  };
}

export type ScoutMode = "dual" | "swap" | "off";

export interface ScoutFitDecision {
  mode: ScoutMode;
  reason: string;
  freeVramGb: number | null;
  scoutSizeGb: number;
  scoutModelPath: string;
  scoutPort: number;
}

export interface ScoutSessionHandle {
  mode: "dual" | "swap";
  baseUrl: string;
  modelPath: string;
  release: () => Promise<void>;
}

let scoutMutex: Promise<void> = Promise.resolve();

function withScoutLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = scoutMutex.then(fn, fn);
  scoutMutex = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readScoutRuntime(): LlamaRuntimeState | null {
  try {
    const raw = fs.readFileSync(llamaScoutRuntimePath(), "utf8");
    const j = JSON.parse(raw) as LlamaRuntimeState;
    if (!j || typeof j.pid !== "number") return null;
    return j;
  } catch {
    return null;
  }
}

function writeScoutRuntime(state: LlamaRuntimeState | null): void {
  ensureLlamaDirs();
  const p = llamaScoutRuntimePath();
  if (!state) {
    try {
      fs.unlinkSync(p);
    } catch {
      /* ok */
    }
    return;
  }
  fs.writeFileSync(p, JSON.stringify(state, null, 2), "utf8");
}

function modelsReady(baseUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    const req = http.get(url, { timeout: 2500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function ggufSizeGb(absPath: string): number {
  try {
    return Math.max(0.05, fs.statSync(absPath).size / 1024 ** 3);
  } catch {
    return 0.5;
  }
}

/** Decide dual vs swap vs off from config + free VRAM. */
export async function decideScoutFit(
  cfg?: LlamaCppConfig | null,
): Promise<ScoutFitDecision> {
  const n = normalizeLlamaConfig(cfg);
  const scoutPort = n.scoutPort && n.scoutPort !== n.port ? n.scoutPort : 8081;
  if (!n.scoutEnabled) {
    return {
      mode: "off",
      reason: "scout disabled in SETUP",
      freeVramGb: null,
      scoutSizeGb: 0,
      scoutModelPath: "",
      scoutPort,
    };
  }
  const resolved =
    resolveModelPath(n.scoutModelPath || "", n) || n.scoutModelPath || "";
  if (!resolved || !fs.existsSync(resolved)) {
    return {
      mode: "off",
      reason: "no scout GGUF selected (or file missing)",
      freeVramGb: null,
      scoutSizeGb: 0,
      scoutModelPath: "",
      scoutPort,
    };
  }
  const scoutSizeGb = Math.round(ggufSizeGb(resolved) * 10) / 10;
  const freeVramGb = await probeFreeVramGb();
  const reserveGb = 1.25;
  if (freeVramGb != null && freeVramGb >= scoutSizeGb + reserveGb) {
    return {
      mode: "dual",
      reason: `free VRAM ${freeVramGb} GB ≥ scout ~${scoutSizeGb} GB + ${reserveGb} GB reserve → dual server :${scoutPort}`,
      freeVramGb,
      scoutSizeGb,
      scoutModelPath: resolved,
      scoutPort,
    };
  }
  if (freeVramGb == null) {
    return {
      mode: "swap",
      reason: `VRAM free unknown — swap main↔scout (scout ~${scoutSizeGb} GB)`,
      freeVramGb,
      scoutSizeGb,
      scoutModelPath: resolved,
      scoutPort,
    };
  }
  return {
    mode: "swap",
    reason: `free VRAM ${freeVramGb} GB < scout ~${scoutSizeGb} GB + ${reserveGb} GB → swap unload/reload`,
    freeVramGb,
    scoutSizeGb,
    scoutModelPath: resolved,
    scoutPort,
  };
}

function stopScoutProcess(): void {
  const rt = readScoutRuntime();
  if (!rt) return;
  try {
    if (pidAlive(rt.pid)) {
      process.kill(rt.pid);
      if (process.platform === "win32") {
        try {
          execFile("taskkill", ["/PID", String(rt.pid), "/T", "/F"], {
            windowsHide: true,
          });
        } catch {
          /* ok */
        }
      }
    }
  } catch {
    /* ok */
  }
  writeScoutRuntime(null);
}

async function startScoutDual(
  cfg: LlamaCppConfig,
  fit: ScoutFitDecision,
): Promise<{ ok: boolean; message: string; state?: LlamaRuntimeState }> {
  const n = normalizeLlamaConfig(cfg);
  const model = fit.scoutModelPath;
  const port = fit.scoutPort;
  const ctx = scoutCtx(n);
  const ngl = scoutNgl(n);
  const extrasFp = String(n.scoutExtraArgs || "").trim();
  const existing = readScoutRuntime();
  if (existing && pidAlive(existing.pid) && existing.modelPath === model) {
    const url = `http://127.0.0.1:${existing.port}/v1`;
    if (
      existing.contextSize === ctx &&
      (existing.gpuLayers ?? 99) === ngl &&
      String(existing.extraArgs || "").trim() === extrasFp &&
      (await modelsReady(url))
    ) {
      return { ok: true, message: `scout already dual at ${url}`, state: existing };
    }
  }
  stopScoutProcess();

  const bin = llamaServerBinary(n);
  const args = buildScoutDualArgs(n, model, port);

  ensureLlamaDirs(n);
  const logPath = llamaScoutServerLogPath();
  try {
    fs.writeFileSync(
      logPath,
      `[clasp-scout] start ${new Date().toISOString()}\n${bin} ${args.join(" ")}\n\n`,
      "utf8",
    );
  } catch {
    /* ignore */
  }
  let logFd: number | "ignore" = "ignore";
  try {
    logFd = fs.openSync(logPath, "a");
  } catch {
    logFd = "ignore";
  }

  let child;
  try {
    child = spawn(bin, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      cwd: path.dirname(bin),
    });
  } catch (err) {
    if (typeof logFd === "number") {
      try {
        fs.closeSync(logFd);
      } catch {
        /* ok */
      }
    }
    return {
      ok: false,
      message: `scout spawn failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof logFd === "number") {
    try {
      fs.closeSync(logFd);
    } catch {
      /* ok */
    }
  }
  child.on("error", () => writeScoutRuntime(null));
  child.unref();
  if (!child.pid) {
    return { ok: false, message: "scout llama-server failed to spawn (no pid)" };
  }
  const state: LlamaRuntimeState = {
    pid: child.pid,
    port,
    url: `http://127.0.0.1:${port}/v1`,
    modelPath: model,
    contextSize: ctx,
    gpuLayers: ngl,
    extraArgs: extrasFp || undefined,
    startedAt: new Date().toISOString(),
  };
  writeScoutRuntime(state);

  const waitMs = scoutSizeWaitMs(fit.scoutSizeGb);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await modelsReady(state.url)) {
      return { ok: true, message: `scout dual ready at ${state.url}`, state };
    }
    if (!pidAlive(child.pid)) {
      writeScoutRuntime(null);
      return {
        ok: false,
        message: `scout server exited during load — see ${logPath}`,
      };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return {
    ok: false,
    message: `scout dual still loading after ${Math.round(waitMs / 1000)}s — ${logPath}`,
    state,
  };
}

function scoutSizeWaitMs(sizeGb: number): number {
  if (sizeGb >= 8) return 120_000;
  if (sizeGb >= 3) return 90_000;
  return 60_000;
}

function modeFromFitSummary(summary: string | undefined): ScoutMode {
  const s = String(summary || "").toLowerCase();
  if (s.startsWith("dual") || /\bdual\b/.test(s)) return "dual";
  if (s.startsWith("swap") || /\bswap\b/.test(s)) return "swap";
  if (!summary) return "off";
  if (/\boff\b/.test(s)) return "off";
  return "swap";
}

export function scoutStatus(cfg?: LlamaCppConfig | null): {
  enabled: boolean;
  modeHint: ScoutMode;
  fitSummary: string;
  dualRunning: boolean;
  scoutUrl: string | null;
  scoutModelPath: string;
} {
  const n = normalizeLlamaConfig(cfg);
  const rt = readScoutRuntime();
  const dualRunning = !!(rt && pidAlive(rt.pid));
  const enabled = !!n.scoutEnabled && !!n.scoutModelPath;
  return {
    enabled,
    modeHint: enabled
      ? dualRunning
        ? "dual"
        : modeFromFitSummary(n.lastScoutFitSummary)
      : "off",
    fitSummary: n.lastScoutFitSummary || "",
    dualRunning,
    scoutUrl: dualRunning && rt ? rt.url : null,
    scoutModelPath: n.scoutModelPath || "",
  };
}

export function stopScoutDual(): { ok: boolean; message: string } {
  const rt = readScoutRuntime();
  if (!rt) return { ok: true, message: "scout dual not running" };
  stopScoutProcess();
  return { ok: true, message: "scout dual stopped" };
}

/**
 * Acquire a live scout endpoint (dual or swap). Caller must await release().
 * onProgress receives UI-facing phase strings.
 */
export async function acquireScoutSession(
  cfg: LlamaCppConfig,
  opts?: {
    /** Force dual or swap; auto = VRAM fit (default). */
    preferMode?: "dual" | "swap" | "auto";
    onProgress?: (ev: {
      phase: "start" | "swap" | "tool" | "handoff" | "done";
      message: string;
    }) => void;
  },
): Promise<ScoutSessionHandle> {
  return withScoutLock(async () => {
    const fit = await decideScoutFit(cfg);
    const prefer = opts?.preferMode === "dual" || opts?.preferMode === "swap"
      ? opts.preferMode
      : "auto";
    opts?.onProgress?.({
      phase: "start",
      message: `scout fit: ${fit.mode} — ${fit.reason}${prefer !== "auto" ? ` · prefer ${prefer}` : ""}`,
    });
    if (fit.mode === "off") {
      throw new Error(fit.reason || "scout unavailable");
    }

    const tryDual = prefer === "dual" || (prefer === "auto" && fit.mode === "dual");
    if (tryDual) {
      const started = await startScoutDual(cfg, fit);
      if (!started.ok || !started.state) {
        opts?.onProgress?.({
          phase: "swap",
          message: `dual failed (${started.message}) — falling back to swap`,
        });
        return acquireSwapSession(cfg, fit, opts?.onProgress);
      }
      const baseUrl = started.state.url;
      return {
        mode: "dual",
        baseUrl,
        modelPath: fit.scoutModelPath,
        release: async () => {
          opts?.onProgress?.({
            phase: "handoff",
            message: "scout dual done — main still loaded",
          });
        },
      };
    }

    return acquireSwapSession(cfg, fit, opts?.onProgress);
  });
}

async function acquireSwapSession(
  cfg: LlamaCppConfig,
  fit: ScoutFitDecision,
  onProgress?: (ev: {
    phase: "start" | "swap" | "tool" | "handoff" | "done";
    message: string;
  }) => void,
): Promise<ScoutSessionHandle> {
  const n = normalizeLlamaConfig(cfg);
  onProgress?.({
    phase: "swap",
    message: "swapping: unloading main llama-server for scout…",
  });
  stopScoutProcess();
  stopLlama();
  await new Promise((r) => setTimeout(r, 600));

  const scoutCfg = scoutSwapConfig(n, fit.scoutModelPath);
  const started = await startLlama(scoutCfg);
  if (!started.ok) {
    // Try restore main before failing.
    await ensureLlamaRunning(n);
    throw new Error(`scout swap start failed: ${started.message}`);
  }
  const baseUrl = llamaBaseUrl(scoutCfg);
  return {
    mode: "swap",
    baseUrl,
    modelPath: fit.scoutModelPath,
    release: async () => {
      onProgress?.({
        phase: "swap",
        message: "swapping: restoring main llama-server…",
      });
      stopLlama();
      await new Promise((r) => setTimeout(r, 600));
      const restored = await ensureLlamaRunning(n);
      if (!restored.ok) {
        onProgress?.({
          phase: "done",
          message: `scout done but main restore failed: ${restored.message}`,
        });
        return;
      }
      onProgress?.({
        phase: "handoff",
        message: "scout → main restored — continuing",
      });
    },
  };
}

/** Pure fit helper for tests (inject free VRAM + size). */
export function chooseScoutModeForTest(opts: {
  enabled: boolean;
  scoutPathOk: boolean;
  freeVramGb: number | null;
  scoutSizeGb: number;
  reserveGb?: number;
}): ScoutMode {
  if (!opts.enabled || !opts.scoutPathOk) return "off";
  const reserve = opts.reserveGb ?? 1.25;
  if (opts.freeVramGb != null && opts.freeVramGb >= opts.scoutSizeGb + reserve) {
    return "dual";
  }
  return "swap";
}

import { spawn, execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { probeFreeVramGb } from "./hardware";
import { integrationManager } from "../manager";
import { normalizeLlamaConfig, LlamaCppConfig, llamaBaseUrl } from "./types";
import {
  ensureLlamaDirs,
  llamaDataRoot,
  llamaModelsDir,
  llamaRoot,
  llamaRuntimePath,
  llamaServerBinary,
  llamaServerInstalled,
  resolveModelPath,
} from "./paths";
import { resolveMmprojForModel } from "./local-models";
import { resolveRunParams, suppressCoveredServerArgs } from "./model-presets";
import { extraArgsToArgv, stripSpeculativeArgs } from "./cli-paste";
import {
  createLlamaServerLogTailer,
  llamaServerConsolePath,
  llamaServerStatusMessage,
  type LlamaServerLine,
} from "./server-log";

/** Tuning is optional; the managed native-tool template remains explicit. */
export function managedModelServerArgs(model: string, config: LlamaCppConfig, extras: string[]): string[] {
  const run = resolveRunParams(path.basename(model), { thinking: config.thinking });
  if (config.skipAutoServerArgs !== true) return suppressCoveredServerArgs(run.serverArgs, extras.join(" "));
  return config.applyModelToolMode !== false && run.preset.server.jinja &&
    !extras.includes("--jinja") && !extras.includes("--no-jinja") ? ["--jinja"] : [];
}

/**
 * LOCAL-ONLY template override argv (see LlamaCppConfig.chatTemplateFile).
 *
 * A missing file is ignored: an A/B experiment that was moved away must not stop
 * the local provider from starting on the GGUF's embedded template. An explicit
 * `--chat-template`/`--chat-template-file` in pasted extra args always wins.
 */
export function chatTemplateServerArgs(config: LlamaCppConfig, extras: string[]): string[] {
  const file = String(config.chatTemplateFile || "").trim();
  if (!file) return [];
  if (extras.join(" ").includes("--chat-template")) return [];
  if (!fs.existsSync(file)) return [];
  return ["--chat-template-file", path.resolve(file)];
}

export interface LlamaRuntimeState {
  pid: number;
  port: number;
  url: string;
  modelPath: string;
  contextSize: number;
  gpuLayers?: number;
  cpuMoeLayers?: number;
  kvOffload?: boolean;
  /** Scout dual: fingerprint of scoutExtraArgs so we restart when paste changes. */
  extraArgs?: string;
  startedAt: string;
  /** Identity of all requested launch settings, including binary/projector revisions. */
  launchFingerprint?: string;
}

export function llamaServerLogPath(): string {
  return llamaServerConsolePath();
}

/** Progress event emitted while llama-server loads, so the UI is never blind. */
export interface LlamaStartProgress {
  line: LlamaServerLine;
  /** Ready-to-emit status text naming the phase and the raw evidence. */
  message: string;
  elapsedMs: number;
}

/**
 * Drains the console during a load wait. `replay-headline` is for attaching to
 * a server that is already loading: its log holds the whole history, so only
 * the current headline is replayed instead of flooding the user.
 */
function makeLoadProgressReporter(
  onProgress: ((p: LlamaStartProgress) => void) | undefined,
  startedAt: number,
  mode: "all" | "replay-headline",
) {
  const tailer = createLlamaServerLogTailer(llamaServerConsolePath());
  let primed = mode === "all";
  return {
    tailer,
    tick(): LlamaServerLine[] {
      let lines: LlamaServerLine[];
      try {
        lines = tailer.drain();
      } catch {
        return [];
      }
      if (!lines.length || !onProgress) return lines;
      const report = (l: LlamaServerLine) => {
        try {
          onProgress({
            line: l,
            message: llamaServerStatusMessage(l),
            elapsedMs: Date.now() - startedAt,
          });
        } catch {
          /* a UI listener must never break server startup */
        }
      };
      if (!primed) {
        primed = true;
        const h = tailer.headline();
        if (h) report(h);
        return lines;
      }
      for (const l of lines) if (l.notable) report(l);
      return lines;
    },
  };
}

function tailLog(file: string, maxChars = 1200): string {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const t = raw.trim();
    if (!t) return "";
    return t.length <= maxChars ? t : t.slice(-maxChars);
  } catch {
    return "";
  }
}

function readRuntime(): LlamaRuntimeState | null {
  try {
    const raw = fs.readFileSync(llamaRuntimePath(), "utf8");
    const j = JSON.parse(raw) as LlamaRuntimeState;
    if (!j || typeof j.pid !== "number") return null;
    return j;
  } catch {
    return null;
  }
}

function writeRuntime(state: LlamaRuntimeState | null): void {
  ensureLlamaDirs();
  const p = llamaRuntimePath();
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Legacy API retained so callers fail loudly instead of selecting an unpinned latest release. */
export async function pickReleaseAsset(): Promise<{
  name: string;
  url: string;
  tag: string;
}> {
  throw new Error("unpinned llama.cpp release discovery is disabled; use the checksummed CLASP component catalog");
}

export async function installLlamaServer(): Promise<{
  ok: boolean;
  message: string;
  binary?: string;
}> {
  try {
    const status = await integrationManager.install("llama.cpp");
    return {
      ok: status.installed,
      message: status.installed
        ? `Installed pinned llama.cpp ${status.version} in the CLASP-managed integration store.`
        : status.repair || "llama.cpp managed component did not install.",
      binary: status.installed ? llamaServerBinary() : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * True only when the server can actually serve: /v1/models answers with a
 * model id. During model load llama-server 503s or hangs this endpoint while
 * /health already says ok — health alone must never count as ready.
 */
async function modelsReady(baseUrl: string): Promise<boolean> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return false;
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return !!data?.data?.some((m) => m && m.id);
  } catch {
    return false;
  }
}

/** Reuse the managed launch receipt for calibration without a network or GPU status probe. */
export function llamaManagedConfigDrift(cfg: LlamaCppConfig): boolean {
  const runtime = readRuntime();
  return !!(runtime && runtime.pid > 0 && pidAlive(runtime.pid) && runtime.launchFingerprint !== llamaLaunchFingerprint(cfg));
}

export function llamaLaunchFingerprint(cfg?: LlamaCppConfig): string {
  const n = normalizeLlamaConfig(cfg);
  const model = resolveModelPath(n.modelPath || "", n);
  const projector = n.visionMmproj === false ? undefined : resolveMmprojForModel(model || "", { configuredMmproj: n.mmprojPath, modelsDir: llamaModelsDir(n) });
  const file = (value: string | undefined) => {
    if (!value) return null;
    const resolved = path.resolve(value);
    try { const st = fs.statSync(resolved); return { path: resolved, size: st.size, mtimeMs: st.mtimeMs }; }
    catch { return { path: resolved, missing: true }; }
  };
  return createHash("sha256").update(JSON.stringify({
    binary: file(llamaServerBinary(n)), model: file(model || undefined), projector: file(projector),
    port: n.port, contextSize: n.contextSize, gpuLayers: n.gpuLayers, threads: n.threads,
    cpuMoeLayers: n.cpuMoeLayers, kvOffload: n.kvOffload !== false,
    extraArgs: extraArgsToArgv(n.extraArgs || ""), skipAutoServerArgs: n.skipAutoServerArgs === true,
    applyModelToolMode: n.applyModelToolMode !== false, thinking: n.thinking,
    chatTemplateFile: file(n.chatTemplateFile),
    familyArgs: managedModelServerArgs(model || "", n, extraArgsToArgv(n.extraArgs || "")),
  })).digest("hex");
}

export async function statusLlama(cfg?: LlamaCppConfig): Promise<{
  ok: boolean;
  installed: boolean;
  running: boolean;
  healthy: boolean;
  message: string;
  url: string;
  modelPath: string;
  pid?: number;
  port: number;
  contextSize: number;
  gpuLayers: number;
  cpuMoeLayers: number;
  kvOffload: boolean;
  serverBinary: string;
  modelsDir: string;
  needsRestart?: boolean;
  freeVramGb?: number | null;
  memoryPressure?: boolean;
}> {
  const n = normalizeLlamaConfig(cfg);
  const url = llamaBaseUrl(n);
  const installed = llamaServerInstalled(n);
  const rt = readRuntime();
  const running = !!(rt && pidAlive(rt.pid));
  const healthy = running ? await modelsReady(url) : false;
  const freeVramGb = healthy ? await probeFreeVramGb() : null;
  const memoryPressure = freeVramGb !== null && freeVramGb < 1;
  const memoryNote = memoryPressure ? ` · GPU memory nearly full (${freeVramGb} GB free); model loaded but prefill/vision may spill into system memory — lower context or GPU offload` : "";
  const model = resolveModelPath(n.modelPath || "", n);
  const restartReasons: string[] = [];
  if (rt) {
    if (rt.contextSize !== n.contextSize) {
      restartReasons.push(`ctx ${rt.contextSize}→${n.contextSize}`);
    }
    if (rt.gpuLayers !== n.gpuLayers) {
      restartReasons.push(`-ngl ${rt.gpuLayers ?? "?"}→${n.gpuLayers}`);
    }
    if (rt.cpuMoeLayers !== n.cpuMoeLayers) {
      restartReasons.push(
        `--n-cpu-moe ${rt.cpuMoeLayers ?? "?"}→${n.cpuMoeLayers}`,
      );
    }
    if (rt.kvOffload !== n.kvOffload) {
      restartReasons.push(
        `KV ${rt.kvOffload === false ? "CPU" : "GPU"}→${n.kvOffload === false ? "CPU" : "GPU"}`,
      );
    }
    if (model && rt.modelPath && path.resolve(rt.modelPath) !== path.resolve(model)) {
      restartReasons.push("model changed");
    }
    if (rt.port !== n.port) restartReasons.push(`port ${rt.port}→${n.port}`);
    if (rt.launchFingerprint !== llamaLaunchFingerprint(n)) restartReasons.push("launch flags, binary or projector changed");
  }
  const needsRestart =
    !!running &&
    !!rt &&
    restartReasons.length > 0;
  return {
    ok: true,
    installed,
    running,
    healthy,
    message: !installed
      ? "llama-server not found — Install, or BROWSE FOLDER to ~/.lmstudio (we find backends/*/llama-server.exe)"
      : needsRestart
        ? `running but settings changed (${restartReasons.join(", ")}) — Stop then Start`
        : !running
          ? `server installed; model not running · ${llamaServerBinary(n)}`
          : healthy
            ? `running at ${url} · -c ${rt?.contextSize ?? n.contextSize}${memoryNote}`
            : `model still loading (pid ${rt?.pid}) — large GGUFs can take minutes; do not press Start again`,
    url,
    modelPath: n.modelPath || rt?.modelPath || "",
    pid: rt?.pid,
    port: n.port,
    contextSize: n.contextSize,
    gpuLayers: n.gpuLayers,
    cpuMoeLayers: n.cpuMoeLayers,
    kvOffload: n.kvOffload !== false,
    serverBinary: llamaServerBinary(n),
    modelsDir: llamaModelsDir(n),
    needsRestart: !!needsRestart,
    freeVramGb,
    memoryPressure,
  };
}

type LlamaStartResult = { ok: boolean; message: string; state?: LlamaRuntimeState };
type LlamaStartOptions = {
  onProgress?: (p: LlamaStartProgress) => void;
  retriedWithoutSpeculative?: boolean;
  requestedLaunchFingerprint?: string;
};

/** One loader owns runtime.json and server.log at a time. Repeated Start/Run
 * requests join the same load; a different selection waits before switching. */
export class LlamaStartCoordinator {
  private pending?: { fingerprint: string; promise: Promise<LlamaStartResult>; listeners: Set<(p: LlamaStartProgress) => void> };
  async start(fingerprint: string, load: (progress: (p: LlamaStartProgress) => void) => Promise<LlamaStartResult>, onProgress?: (p: LlamaStartProgress) => void): Promise<LlamaStartResult> {
    if (this.pending) {
      if (this.pending.fingerprint === fingerprint) {
        if (onProgress) this.pending.listeners.add(onProgress);
        return this.pending.promise;
      }
      try { await this.pending.promise; } catch { /* a failed old selection must not prevent the new one */ }
      return this.start(fingerprint, load, onProgress);
    }
    const listeners = new Set<(p: LlamaStartProgress) => void>();
    if (onProgress) listeners.add(onProgress);
    const progress = (p: LlamaStartProgress) => { for (const listener of listeners) { try { listener(p); } catch { /* UI listeners cannot fail a load */ } } };
    const promise = Promise.resolve().then(() => load(progress));
    const entry = { fingerprint, promise, listeners };
    this.pending = entry;
    try { return await promise; }
    finally { if (this.pending === entry) this.pending = undefined; }
  }
}
const llamaStarts = new LlamaStartCoordinator();
export function startLlama(cfg?: LlamaCppConfig, opts?: LlamaStartOptions): Promise<LlamaStartResult> {
  const requestedLaunchFingerprint = llamaLaunchFingerprint(cfg);
  return llamaStarts.start(requestedLaunchFingerprint, progress => startLlamaOnce(cfg, { ...opts, requestedLaunchFingerprint, onProgress: progress }), opts?.onProgress);
}
async function startLlamaOnce(cfg?: LlamaCppConfig, opts?: LlamaStartOptions): Promise<LlamaStartResult> {
  const n = normalizeLlamaConfig(cfg);
  if (!llamaServerInstalled(n)) {
    return {
      ok: false,
      message:
        "llama-server not found — click FOLDER… and pick ~/.lmstudio (or Install Server). " +
        "We search extensions/backends/*/llama-server.exe automatically.",
    };
  }
  // Losing the family flags is invisible in the UI but changes how the model
  // answers (tool calls unparsed, thinking not separable), so every successful
  // start states it rather than leaving it to be discovered in a log.
  const familyFlagsNote =
    n.skipAutoServerArgs === true
      ? " · auto family tuning is OFF; the managed tool-template contract still applies"
      : "";
  const model = resolveModelPath(n.modelPath || "", n);
  if (!model || !fs.existsSync(model)) {
    return {
      ok: false,
      message:
        "select/download a GGUF, or set Model path to an existing .gguf file before Start",
    };
  }
  const st = await statusLlama(n);
  if (st.healthy && !st.needsRestart) {
    return {
      ok: true,
      message: `already running at ${st.url} (-c ${n.contextSize})${familyFlagsNote}` + (st.memoryPressure ? ` · GPU memory nearly full (${st.freeVramGb} GB free); reduce context before a large request` : ""),
      state: readRuntime() || undefined,
    };
  }
  if (st.running && st.pid && !st.needsRestart) {
    // Same config, process alive, model not servable yet = still loading.
    // Killing here throws away a multi-GB load and is why repeated RUN/Start
    // presses looked like "sits there forever" — wait for readiness instead.
    const sizeGbLoading = (() => {
      try {
        return fs.statSync(model).size / 1024 ** 3;
      } catch {
        return 0;
      }
    })();
    const loadWaitMs =
      n.contextSize >= 65536 || sizeGbLoading >= 12
        ? 180_000
        : n.contextSize >= 32768 || sizeGbLoading >= 6
          ? 120_000
          : 60_000;
    const loadingDeadline = Date.now() + loadWaitMs;
    const attach = makeLoadProgressReporter(opts?.onProgress, Date.now(), "replay-headline");
    while (Date.now() < loadingDeadline) {
      if (await modelsReady(st.url)) {
        return {
          ok: true,
          message: `llama-server ready at ${st.url} (-c ${n.contextSize})${familyFlagsNote}`,
          state: readRuntime() || undefined,
        };
      }
      if (!pidAlive(st.pid)) {
        writeRuntime(null);
        attach.tick();
        const why = attach.tailer.lastError() || attach.tailer.headline();
        const tail = tailLog(llamaServerLogPath());
        return {
          ok: false,
          message:
            "llama-server exited while loading the model. " +
            (why ? `Console: ${llamaServerStatusMessage(why)} ` : "") +
            (tail ? `Log:\n${tail}` : `Check ${llamaServerLogPath()}`),
        };
      }
      attach.tick();
      await new Promise((r) => setTimeout(r, 1500));
    }
    return {
      ok: false,
      message:
        `llama-server still loading after ${Math.round(loadWaitMs / 1000)}s (pid ${st.pid}) — ` +
        `it may be wedged (VRAM pressure or a bad flag). Stop then Start. Log: ${llamaServerLogPath()}`,
    };
  }
  if (st.running && st.pid) {
    try {
      process.kill(st.pid);
    } catch {
      /* ok */
    }
    if (process.platform === "win32") {
      try {
        execFile("taskkill", ["/PID", String(st.pid), "/T", "/F"], { windowsHide: true });
      } catch {
        /* ok */
      }
    }
    writeRuntime(null);
    await new Promise((r) => setTimeout(r, 800));
  }

  const args = [
    "-m",
    model,
    "--port",
    String(n.port),
    "--host",
    "127.0.0.1",
    "-c",
    String(n.contextSize),
    "-ngl",
    String(n.gpuLayers ?? 0),
  ];
  if (n.threads && n.threads > 0) {
    args.push("-t", String(n.threads));
  }
  if (n.cpuMoeLayers > 0) {
    args.push("--n-cpu-moe", String(n.cpuMoeLayers));
  }
  if (n.kvOffload === false) {
    args.push("--no-kv-offload");
  }
  // Vision: mmproj beside weight, or name-matched under modelsDir, unless visionMmproj === false.
  const wantVision = n.visionMmproj !== false;
  if (wantVision) {
    const mmproj = resolveMmprojForModel(model, {
      configuredMmproj: n.mmprojPath,
      modelsDir: llamaModelsDir(n),
    });
    if (mmproj && fs.existsSync(mmproj)) {
      args.push("--mmproj", mmproj);
    }
  }
  // Family run params: --jinja, --reasoning-format, --reasoning-budget, -fa.
  // Suppressed per flag, never all at once: a pasted `-fa` says nothing about
  // tool calling or thinking, and letting it drop --jinja/--reasoning-format
  // silently strips the family's tool-call and reasoning contract — the model
  // then answers in prose with no separable reasoning, which reads as "poor
  // results" rather than as a server misconfiguration.
  const extras = extraArgsToArgv(n.extraArgs || "");
  // One slot. CLASP issues its model calls one at a time, so the extra slots
  // llama.cpp spins up by default buy nothing and cost per-slot compute
  // buffers — on a card already holding ~17.6 GB of weights plus the vision
  // projector. A run was observed with n_slots = 4 where a cancelled request
  // left the server blocked inside a batch and the next request was never
  // scheduled at all. A pasted `-np`/`--parallel` still wins (extras go last).
  if (!/(^|\s)-np\b|--parallel\b/.test(extras.join(" ").toLowerCase())) {
    args.push("-np", "1");
  }
  args.push(...managedModelServerArgs(model, n, extras));
  args.push(...chatTemplateServerArgs(n, extras));
  // Manual / pasted passthrough flags last (llama-server: later flags often win).
  if (extras.length) args.push(...extras);
  const bin = llamaServerBinary(n);
  let binIsFile = false;
  try {
    binIsFile = fs.statSync(bin).isFile();
  } catch {
    binIsFile = false;
  }
  if (!binIsFile) {
    return {
      ok: false,
      message:
        `llama-server not found at "${bin}". ` +
        `Set Server binary to llama-server.exe (or a folder that contains it), not a bare directory name.`,
    };
  }

  ensureLlamaDirs(n);
  const logPath = llamaServerLogPath();
  try {
    fs.writeFileSync(
      logPath,
      `[clasp] start ${new Date().toISOString()}\n${bin} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}\n\n`,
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
      message: `failed to spawn llama-server: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof logFd === "number") {
    try {
      fs.closeSync(logFd);
    } catch {
      /* ok */
    }
  }
  // Prevent Electron main-process crash on ENOENT / spawn failures.
  child.on("error", () => {
    writeRuntime(null);
  });
  child.unref();
  if (!child.pid) {
    return {
      ok: false,
      message:
        `failed to spawn "${bin}" — check the path is llama-server.exe (ENOENT usually means a folder was set instead of the binary)`,
    };
  }
  const state: LlamaRuntimeState = {
    pid: child.pid,
    port: n.port,
    url: llamaBaseUrl(n),
    modelPath: model,
    contextSize: n.contextSize,
    gpuLayers: n.gpuLayers,
    cpuMoeLayers: n.cpuMoeLayers,
    kvOffload: n.kvOffload !== false,
    startedAt: new Date().toISOString(),
    launchFingerprint: opts?.requestedLaunchFingerprint || llamaLaunchFingerprint(n),
  };
  writeRuntime(state);

  // Large ctx / big GGUF needs longer load than the old 45s window.
  const sizeGb = (() => {
    try {
      return fs.statSync(model).size / 1024 ** 3;
    } catch {
      return 0;
    }
  })();
  const waitMs =
    n.contextSize >= 65536 || sizeGb >= 12
      ? 180_000
      : n.contextSize >= 32768 || sizeGb >= 6
        ? 120_000
        : 60_000;
  const deadline = Date.now() + waitMs;
  // The console is truncated just above, so a full drain here is genuinely new
  // output: this is the warm-up the user otherwise cannot see at all.
  const boot = makeLoadProgressReporter(opts?.onProgress, Date.now(), "all");
  while (Date.now() < deadline) {
    if (await modelsReady(state.url)) {
      boot.tick();
      const free = await probeFreeVramGb();
      const pressure = free !== null && free < 1 ? ` · GPU memory nearly full (${free} GB free); model loaded but large prompts/vision may spill into system memory — lower context or GPU offload` : "";
      return {
        ok: true,
        message: `llama-server ready at ${state.url} (-c ${n.contextSize})${familyFlagsNote}${pressure}`,
        state,
      };
    }
    if (!pidAlive(child.pid)) {
      writeRuntime(null);
      boot.tick();
      const why = boot.tailer.lastError() || boot.tailer.headline();
      /**
       * Speculative decoding was requested but this GGUF has no draft heads.
       *
       * MEASURED (2026-10-07, owner's machine): `--spec-type draft-mtp` was stored globally in
       * extraArgs, so switching to any non-MTP model made llama-server refuse to start at all. The
       * folder name contained `-MTP-` while the file did not, so a filename check would have kept
       * the flags — llama.cpp's own verdict is the only trustworthy signal.
       *
       * The flags are not the model's fault, so retry once without them rather than making the owner
       * find the one line in a pasted command that has to go.
       */
      const mtpBlocked = boot.tailer
        .recent(400)
        .some((line) => /doesn't contain MTP layers|failed to create MTP context/i.test(line));
      if (mtpBlocked && opts?.retriedWithoutSpeculative !== true) {
        const stripped = stripSpeculativeArgs(n.extraArgs || "");
        if (stripped !== (n.extraArgs || "")) {
          return startLlamaOnce(
            { ...(cfg || {}), extraArgs: stripped },
            { ...opts, retriedWithoutSpeculative: true },
          );
        }
      }
      const tail = tailLog(logPath);
      return {
        ok: false,
        message:
          (mtpBlocked
            ? "llama-server refused the speculative-decoding flags: this model contains no MTP draft " +
              "layers, so --spec-type draft-mtp / --spec-draft-* cannot apply to it. Remove them from " +
              "Extra launch args (or choose a GGUF that ships draft heads). "
            : "") +
          "llama-server exited before becoming healthy. " +
          (why ? `Console: ${llamaServerStatusMessage(why)} ` : "") +
          (tail
            ? `Log:\n${tail}`
            : `Check ${logPath} — often a bad flag (use -fa on, not bare -fa), model path, or VRAM.`),
      };
    }
    boot.tick();
    await new Promise((r) => setTimeout(r, 1000));
  }
  const stillUp = pidAlive(child.pid);
  boot.tick();
  // Name what the console was last doing, so a timeout is diagnosable instead
  // of reading as "it just sat there".
  const stalledAt = boot.tailer.lastError() || boot.tailer.headline();
  return {
    ok: false,
    message: stillUp
      ? `llama-server still loading (pid ${child.pid}) — /v1/models not ready within ${Math.round(waitMs / 1000)}s.` +
        (stalledAt ? ` Console was at: ${llamaServerStatusMessage(stalledAt)}.` : " Console produced no recognizable progress line.") +
        ` Wait and retry Start, or lower -c. Log: ${logPath}`
      : `llama-server exited during load. Log: ${logPath}\n${tailLog(logPath)}`,
    state: stillUp ? state : undefined,
  };
}

export function stopLlama(): { ok: boolean; message: string } {
  const rt = readRuntime();
  if (!rt) return { ok: true, message: "not running" };
  try {
    if (pidAlive(rt.pid)) {
      process.kill(rt.pid);
      // Windows may need taskkill for tree
      if (process.platform === "win32") {
        try {
          execFile("taskkill", ["/PID", String(rt.pid), "/T", "/F"], { windowsHide: true });
        } catch {
          /* ok */
        }
      }
    }
  } catch (err) {
    writeRuntime(null);
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  writeRuntime(null);
  return { ok: true, message: "stopped" };
}

export async function ensureLlamaRunning(
  cfg?: LlamaCppConfig,
  opts?: { onProgress?: (p: LlamaStartProgress) => void },
): Promise<{
  ok: boolean;
  message: string;
}> {
  const st = await statusLlama(cfg);
  if (st.healthy && !st.needsRestart) return { ok: true, message: st.message };
  if (!st.installed) {
    return {
      ok: false,
      message:
        "llama.cpp not found — open SETUP → llama.cpp → Install, or set Server binary to an existing llama-server",
    };
  }
  return startLlama(cfg, opts);
}

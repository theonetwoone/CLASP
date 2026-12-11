// Adaptive llama-bench autotuner — port of llama_autotune_bench.py.
// Spawns llama-bench, searches ngl/threads/batch/ubatch/fa/KV, writes reports.

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { joinExtraArgs, tokenizeCli } from "./cli-paste";
import {
  llamaBenchBinary,
  llamaBenchInstalled,
  llamaBenchResultsDir,
  llamaServerBinary,
} from "./paths";
import type { LlamaCppConfig } from "./types";
import { normalizeLlamaConfig } from "./types";

export type BenchProfile = "interactive" | "balanced" | "prompt" | "generation";
export type BenchKvPolicy = "f16" | "balanced" | "speed";

export interface BenchTuneOpts {
  modelPath: string;
  context: number;
  profile?: BenchProfile;
  kv?: BenchKvPolicy;
  quick?: boolean;
  exhaustive?: boolean;
  promptTokens?: number;
  genTokens?: number;
  reps?: number;
  finalReps?: number;
  timeoutSec?: number;
  benchPath?: string;
  signal?: AbortSignal;
  onProgress?: (ev: BenchProgressEvent) => void;
}

export interface BenchConfig {
  ngl: number;
  threads: number;
  batch: number;
  ubatch: number;
  flashAttn: string;
  cacheK: string;
  cacheV: string;
  noKvOffload: boolean;
}

export interface BenchTrial {
  id: string;
  stage: string;
  config: BenchConfig;
  ok: boolean;
  score: number;
  ppTps: number;
  tgTps: number;
  ppNoise: number;
  tgNoise: number;
  elapsedS: number;
  error: string;
}

export interface BenchProgressEvent {
  stage: string;
  message: string;
  trial?: BenchTrial;
  bestSoFar?: BenchTrial;
  /** Completed trials so far (including failures). */
  trialIndex: number;
  /** True while a bench subprocess is in flight. */
  runningTrial?: boolean;
}

export interface BenchTuneResult {
  ok: boolean;
  message: string;
  best?: BenchTrial;
  trials: BenchTrial[];
  recommendedId?: string;
  serverCommand?: string;
  reportPaths?: { json: string; csv: string; cmd: string };
  stoppedServer?: boolean;
}

function unique<T>(seq: Iterable<T>): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const x of seq) {
    const k = JSON.stringify(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

function configLabel(c: BenchConfig): string {
  return (
    `ngl=${c.ngl} t=${c.threads} b=${c.batch} ub=${c.ubatch} ` +
    `fa=${c.flashAttn} kv=${c.cacheK}/${c.cacheV} nkvo=${c.noKvOffload ? 1 : 0}`
  );
}

function configKey(c: BenchConfig): string {
  return configLabel(c);
}

export function weightsForProfile(profile: BenchProfile): [number, number] {
  switch (profile) {
    case "interactive":
      return [0.3, 0.7];
    case "balanced":
      return [0.5, 0.5];
    case "prompt":
      return [0.75, 0.25];
    case "generation":
      return [0.1, 0.9];
  }
}

function geometricMean(vals: number[]): number {
  if (!vals.length) return 0;
  const logSum = vals.reduce((a, v) => a + Math.log(Math.max(v, 1e-12)), 0);
  return Math.exp(logSum / vals.length);
}

export function aggregateBenchRows(
  rows: Array<Record<string, unknown>>,
  profile: BenchProfile,
): { score: number; ppTps: number; tgTps: number; ppNoise: number; tgNoise: number } {
  const pp: number[] = [];
  const tg: number[] = [];
  const ppNoise: number[] = [];
  const tgNoise: number[] = [];
  for (const row of rows) {
    const avg = Number(row.avg_ts || 0);
    const std = Number(row.stddev_ts || 0);
    const nPrompt = Number(row.n_prompt || 0);
    const nGen = Number(row.n_gen || 0);
    if (!(avg > 0)) continue;
    const rel = avg ? std / avg : 1;
    if (nPrompt > 0 && nGen === 0) {
      pp.push(avg);
      ppNoise.push(rel);
    } else if (nGen > 0 && nPrompt === 0) {
      tg.push(avg);
      tgNoise.push(rel);
    }
  }
  if (!pp.length || !tg.length) {
    throw new Error("Benchmark did not return both PP and TG results");
  }
  const ppTps = geometricMean(pp);
  const tgTps = geometricMean(tg);
  const pn = ppNoise.length ? ppNoise.reduce((a, b) => a + b, 0) / ppNoise.length : 0;
  const tn = tgNoise.length ? tgNoise.reduce((a, b) => a + b, 0) / tgNoise.length : 0;
  const [wpp, wtg] = weightsForProfile(profile);
  let score = ppTps ** wpp * tgTps ** wtg;
  score /= 1.0 + 1.5 * (wpp * pn + wtg * tn);
  return { score, ppTps, tgTps, ppNoise: pn, tgNoise: tn };
}

export function oomish(text: string): boolean {
  const s = text.toLowerCase();
  const needles = [
    "out of memory",
    "cuda error",
    "cuda malloc",
    "cublas",
    "failed to allocate",
    "allocation failed",
    "hip error",
    "vk_error_out_of_device_memory",
    "device memory",
  ];
  return needles.some((n) => s.includes(n));
}

export function extractJsonArray(text: string): Array<Record<string, unknown>> {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "[") starts.push(i);
  }
  const end = text.lastIndexOf("]");
  if (end < 0) throw new Error("No JSON array found in llama-bench output");
  for (const start of starts) {
    if (start >= end) continue;
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(obj)) return obj as Array<Record<string, unknown>>;
    } catch {
      /* try next */
    }
  }
  throw new Error("Could not parse llama-bench JSON output");
}

function physicalCoreCount(): number {
  const logical = os.cpus()?.length || 1;
  return Math.max(1, logical >= 4 ? Math.floor(logical / 2) : logical);
}

function replaceConfig(base: BenchConfig, patch: Partial<BenchConfig>): BenchConfig {
  return { ...base, ...patch };
}

let trialSeq = 0;
function nextTrialId(): string {
  trialSeq += 1;
  return `t${trialSeq}_${Date.now().toString(36)}`;
}

async function runBenchProcess(
  cmd: string[],
  timeoutSec: number,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string; elapsedS: number }> {
  if (signal?.aborted) throw new Error("cancelled");
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1), {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer =
      timeoutSec > 0
        ? setTimeout(() => {
            try {
              child.kill();
            } catch {
              /* ignore */
            }
            if (!settled) {
              settled = true;
              resolve({
                code: -1,
                stdout,
                stderr: stderr + `\ntimeout after ${timeoutSec}s`,
                elapsedS: (Date.now() - started) / 1000,
              });
            }
          }, timeoutSec * 1000)
        : null;
    if (timer && typeof timer.unref === "function") timer.unref();

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    };
    signal?.addEventListener("abort", onAbort);

    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        resolve({
          code: code ?? 1,
          stdout,
          stderr,
          elapsedS: (Date.now() - started) / 1000,
        });
      }
    });
  });
}

export function buildBenchCommand(
  bench: string,
  model: string,
  cfg: BenchConfig,
  opts: {
    promptTokens: number;
    genTokens: number;
    depth: number;
    reps: number;
  },
): string[] {
  return [
    bench,
    "-m",
    model,
    "-p",
    String(opts.promptTokens),
    "-n",
    String(opts.genTokens),
    "-d",
    String(opts.depth),
    "-r",
    String(opts.reps),
    "-o",
    "json",
    "-ngl",
    String(cfg.ngl),
    "-t",
    String(cfg.threads),
    "-b",
    String(cfg.batch),
    "-ub",
    String(cfg.ubatch),
    "-fa",
    cfg.flashAttn,
    "-ctk",
    cfg.cacheK,
    "-ctv",
    cfg.cacheV,
    "-nkvo",
    cfg.noKvOffload ? "1" : "0",
  ];
}

export function serverArgsFromBench(
  model: string,
  context: number,
  cfg: BenchConfig,
): string[] {
  const ngl = cfg.ngl >= 999 ? "99" : String(cfg.ngl);
  const args = [
    "llama-server",
    "-m",
    model,
    "-c",
    String(context),
    "-ngl",
    ngl,
    "-t",
    String(cfg.threads),
    "-b",
    String(cfg.batch),
    "-ub",
    String(cfg.ubatch),
    "-fa",
    cfg.flashAttn,
    "--cache-type-k",
    cfg.cacheK,
    "--cache-type-v",
    cfg.cacheV,
  ];
  if (cfg.noKvOffload) args.push("--no-kv-offload");
  return args;
}

export function shellJoinArgs(args: string[]): string {
  if (process.platform === "win32") {
    return args
      .map((a) => (/\s|"/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      .join(" ");
  }
  return args.map((a) => (/\s|'"/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(" ");
}

/** Merge bench-managed flags into extraArgs; preserve unrelated leftovers. */
export function applyBenchConfigToLlama(
  cur: LlamaCppConfig,
  cfg: BenchConfig,
  context: number,
): Partial<LlamaCppConfig> {
  const managed = new Set([
    "fa",
    "flash-attn",
    "b",
    "batch-size",
    "ub",
    "ubatch-size",
    "ctk",
    "cache-type-k",
    "ctv",
    "cache-type-v",
    "nkvo",
    "no-kv-offload",
  ]);
  const kept: string[] = [];
  const toks = tokenizeCli(cur.extraArgs || "");
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (!t.startsWith("-")) {
      kept.push(t);
      continue;
    }
    const name = t.replace(/^--?/, "").toLowerCase();
    const canon =
      name === "flash-attn"
        ? "fa"
        : name === "batch-size"
          ? "b"
          : name === "ubatch-size"
            ? "ub"
            : name === "cache-type-k"
              ? "ctk"
              : name === "cache-type-v"
                ? "ctv"
                : name === "no-kv-offload"
                  ? "nkvo"
                  : name;
    if (managed.has(canon) || managed.has(name)) {
      const next = toks[i + 1];
      if (next && !next.startsWith("-") && canon !== "nkvo" && name !== "no-kv-offload") {
        i += 1;
      }
      continue;
    }
    kept.push(t);
    const next = toks[i + 1];
    if (next && !next.startsWith("-")) {
      kept.push(next);
      i += 1;
    }
  }
  const add = [
    "-fa",
    cfg.flashAttn,
    "-b",
    String(cfg.batch),
    "-ub",
    String(cfg.ubatch),
    "--cache-type-k",
    cfg.cacheK,
    "--cache-type-v",
    cfg.cacheV,
  ];
  if (cfg.noKvOffload) add.push("--no-kv-offload");
  const extraArgs = joinExtraArgs([...kept, ...add]);
  return {
    contextSize: context,
    gpuLayers: cfg.ngl >= 999 ? 99 : cfg.ngl,
    threads: cfg.threads,
    kvOffload: !cfg.noKvOffload,
    extraArgs,
    skipAutoServerArgs: true,
    autoTune: false,
    lastTuneSummary: `bench: ${configLabel(cfg)}`,
  };
}

type TunerOpts = Required<
  Pick<
    BenchTuneOpts,
    | "modelPath"
    | "context"
    | "profile"
    | "kv"
    | "quick"
    | "exhaustive"
    | "promptTokens"
    | "genTokens"
    | "reps"
    | "finalReps"
    | "timeoutSec"
  >
> & { benchPath: string; signal?: AbortSignal; onProgress?: BenchTuneOpts["onProgress"] };

class Tuner {
  trials: BenchTrial[] = [];
  physical: number;
  logical: number;

  constructor(private opts: TunerOpts) {
    this.logical = os.cpus()?.length || 1;
    this.physical = physicalCoreCount();
  }

  depth(): number {
    return Math.max(0, this.opts.context - Math.max(this.opts.promptTokens, this.opts.genTokens));
  }

  private emit(
    stage: string,
    message: string,
    trial?: BenchTrial,
    extra?: { runningTrial?: boolean },
  ) {
    const good = this.trials.filter((t) => t.ok);
    const bestSoFar = good.length
      ? good.reduce((a, b) => (a.score >= b.score ? a : b))
      : undefined;
    this.opts.onProgress?.({
      stage,
      message,
      trial,
      bestSoFar,
      trialIndex: this.trials.length,
      runningTrial: extra?.runningTrial,
    });
  }

  private async run(stage: string, cfg: BenchConfig, reps?: number): Promise<BenchTrial> {
    if (this.opts.signal?.aborted) throw new Error("cancelled");
    const r = reps ?? this.opts.reps;
    const cmd = buildBenchCommand(this.opts.benchPath, this.opts.modelPath, cfg, {
      promptTokens: this.opts.promptTokens,
      genTokens: this.opts.genTokens,
      depth: this.depth(),
      reps: r,
    });
    this.emit(stage, `[${stage}] ${configLabel(cfg)}`, undefined, { runningTrial: true });
    const proc = await runBenchProcess(cmd, this.opts.timeoutSec, this.opts.signal);
    const combined = `${proc.stdout}\n${proc.stderr}`;
    let trial: BenchTrial;
    if (proc.code !== 0) {
      const reason = oomish(combined)
        ? "OOM / device allocation failure"
        : `exit code ${proc.code}`;
      trial = {
        id: nextTrialId(),
        stage,
        config: cfg,
        ok: false,
        score: 0,
        ppTps: 0,
        tgTps: 0,
        ppNoise: 0,
        tgNoise: 0,
        elapsedS: proc.elapsedS,
        error: `${reason}: ${combined.slice(-1200)}`.trim(),
      };
    } else {
      try {
        const rows = extractJsonArray(proc.stdout);
        const agg = aggregateBenchRows(rows, this.opts.profile);
        trial = {
          id: nextTrialId(),
          stage,
          config: cfg,
          ok: true,
          score: agg.score,
          ppTps: agg.ppTps,
          tgTps: agg.tgTps,
          ppNoise: agg.ppNoise,
          tgNoise: agg.tgNoise,
          elapsedS: proc.elapsedS,
          error: "",
        };
      } catch (err) {
        trial = {
          id: nextTrialId(),
          stage,
          config: cfg,
          ok: false,
          score: 0,
          ppTps: 0,
          tgTps: 0,
          ppNoise: 0,
          tgNoise: 0,
          elapsedS: proc.elapsedS,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    this.trials.push(trial);
    this.emit(
      stage,
      trial.ok
        ? `OK PP=${trial.ppTps.toFixed(2)} TG=${trial.tgTps.toFixed(2)} score=${trial.score.toFixed(3)}`
        : `FAIL ${trial.error.split("\n")[0]?.slice(0, 180) || "failed"}`,
      trial,
    );
    return trial;
  }

  private bestTrial(trials: BenchTrial[]): BenchTrial {
    const good = trials.filter((t) => t.ok);
    if (!good.length) throw new Error("No successful benchmark configuration in this stage");
    return good.reduce((a, b) => (a.score >= b.score ? a : b));
  }

  private async findMaxNgl(base: BenchConfig, label = "gpu-layers"): Promise<BenchConfig> {
    const full = replaceConfig(base, { ngl: 999 });
    const r = await this.run(label, full);
    if (r.ok) return full;

    const zero = replaceConfig(base, { ngl: 0 });
    const r0 = await this.run(label, zero);
    if (!r0.ok) {
      throw new Error(
        "The model failed even with -ngl 0. Check model compatibility, RAM, and llama.cpp build.",
      );
    }

    let lo = 0;
    let hi = 999;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const cfg = replaceConfig(base, { ngl: mid });
      const rr = await this.run(label, cfg);
      if (rr.ok) lo = mid;
      else hi = mid;
    }

    const candidates: BenchTrial[] = [];
    for (const n of unique([lo, Math.max(0, lo - 1), Math.max(0, lo - 2), Math.max(0, lo - 4)])) {
      candidates.push(await this.run(`${label}-boundary`, replaceConfig(base, { ngl: n })));
    }
    return this.bestTrial(candidates).config;
  }

  private async tuneDimension(
    stage: string,
    base: BenchConfig,
    field: keyof BenchConfig,
    values: Iterable<string | number | boolean>,
  ): Promise<BenchConfig> {
    const results: BenchTrial[] = [];
    for (const value of unique([...values])) {
      const cfg = replaceConfig(base, { [field]: value } as Partial<BenchConfig>);
      if (cfg.ubatch > cfg.batch) continue;
      results.push(await this.run(stage, cfg));
    }
    return this.bestTrial(results).config;
  }

  private async tuneFlash(base: BenchConfig): Promise<BenchConfig> {
    return this.tuneDimension("flash-attn", base, "flashAttn", ["auto", "on", "off"]);
  }

  private async tuneKv(base: BenchConfig): Promise<BenchConfig> {
    const modes: Array<[string, string]> = [["f16", "f16"]];
    if (this.opts.kv === "balanced" || this.opts.kv === "speed") {
      modes.push(["q8_0", "q8_0"]);
    }
    if (this.opts.kv === "speed") {
      modes.push(["q4_0", "q4_0"], ["q5_0", "q5_0"]);
    }
    const results: BenchTrial[] = [];
    for (const [k, v] of unique(modes)) {
      const cfg = replaceConfig(base, { cacheK: k, cacheV: v });
      results.push(await this.run("kv-cache", cfg));
      if (base.ngl !== 999 && !(k === "f16" && v === "f16")) {
        const full = replaceConfig(cfg, { ngl: 999 });
        const fullR = await this.run("kv-cache-full-offload", full);
        results.push(fullR);
        if (this.opts.exhaustive && !fullR.ok) {
          try {
            const fitted = await this.findMaxNgl(cfg, "kv-cache-ngl-search");
            results.push(await this.run("kv-cache-ngl-final", fitted));
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (base.ngl !== 999) {
      results.push(
        await this.run(
          "cpu-kv-full-offload",
          replaceConfig(base, { ngl: 999, noKvOffload: true }),
        ),
      );
    }
    return this.bestTrial(results).config;
  }

  private candidateConfigs(current: BenchConfig, limit: number): BenchConfig[] {
    const successful = [...this.trials]
      .filter((x) => x.ok)
      .sort((a, b) => b.score - a.score);
    const configs: BenchConfig[] = [current];
    const seen = new Set([configKey(current)]);
    for (const t of successful) {
      const k = configKey(t.config);
      if (seen.has(k)) continue;
      seen.add(k);
      configs.push(t.config);
      if (configs.length >= limit) break;
    }
    return configs;
  }

  async tune(): Promise<{ best: BenchTrial; cfg: BenchConfig }> {
    this.emit("init", `Model: ${this.opts.modelPath}`);
    this.emit(
      "init",
      `CPU ${this.physical} physical / ${this.logical} logical · profile ${this.opts.profile} · ctx ${this.opts.context}`,
    );

    let cfg: BenchConfig = {
      ngl: 999,
      threads: Math.max(1, this.physical),
      batch: 2048,
      ubatch: 512,
      flashAttn: "auto",
      cacheK: "f16",
      cacheV: "f16",
      noKvOffload: false,
    };

    cfg = await this.findMaxNgl(cfg);

    const threadValues = unique([
      1,
      Math.max(1, Math.floor(this.physical / 4)),
      Math.max(1, Math.floor(this.physical / 2)),
      this.physical,
      this.logical,
    ]);
    cfg = await this.tuneDimension("threads", cfg, "threads", threadValues);

    let ubValues = [64, 128, 256, 512, 1024, 2048];
    if (this.opts.quick) ubValues = [128, 256, 512, 1024];
    cfg = await this.tuneDimension("ubatch", cfg, "ubatch", ubValues);

    let bValues = [256, 512, 1024, 2048, 4096];
    if (this.opts.quick) bValues = [512, 1024, 2048, 4096];
    cfg = await this.tuneDimension("batch", cfg, "batch", bValues);

    cfg = await this.tuneFlash(cfg);

    if (this.opts.kv !== "f16") {
      cfg = await this.tuneKv(cfg);
    }

    if (!this.opts.quick) {
      cfg = await this.tuneDimension("threads-refine", cfg, "threads", threadValues);
      const localUbs = unique([
        Math.max(64, Math.floor(cfg.ubatch / 2)),
        cfg.ubatch,
        Math.min(cfg.batch, cfg.ubatch * 2),
      ]);
      cfg = await this.tuneDimension("ubatch-refine", cfg, "ubatch", localUbs);
    }

    const finalists = this.candidateConfigs(cfg, this.opts.quick ? 3 : 5);
    const finals: BenchTrial[] = [];
    for (const c of finalists) {
      finals.push(await this.run("FINAL", c, this.opts.finalReps));
    }
    const best = this.bestTrial(finals);
    return { best, cfg: best.config };
  }
}

function saveReports(
  outputDir: string,
  opts: {
    model: string;
    bench: string;
    profile: BenchProfile;
    context: number;
    trials: BenchTrial[];
    best: BenchTrial;
  },
): { json: string; csv: string; cmd: string } {
  fs.mkdirSync(outputDir, { recursive: true });
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "")
    .replace("T", "_");
  const jsonPath = path.join(outputDir, `llama_tune_${stamp}.json`);
  const csvPath = path.join(outputDir, `llama_tune_${stamp}.csv`);
  const cmdPath = path.join(outputDir, `llama_best_server_${stamp}.txt`);
  const cmd = shellJoinArgs(serverArgsFromBench(opts.model, opts.context, opts.best.config));

  const payload = {
    created: new Date().toISOString(),
    platform: os.platform(),
    model: opts.model,
    llama_bench: opts.bench,
    profile: opts.profile,
    context: opts.context,
    best: {
      id: opts.best.id,
      config: opts.best.config,
      score: opts.best.score,
      pp_tps: opts.best.ppTps,
      tg_tps: opts.best.tgTps,
      llama_server_command: cmd,
    },
    trials: opts.trials,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2), "utf8");

  const header =
    "stage,ok,score,pp_tps,tg_tps,pp_noise,tg_noise,elapsed_s,error,ngl,threads,batch,ubatch,flash_attn,cache_k,cache_v,no_kv_offload\n";
  const lines = opts.trials.map((t) => {
    const err = t.error.replace(/[\r\n,]/g, " ").slice(0, 1000);
    const c = t.config;
    return [
      t.stage,
      t.ok,
      t.score,
      t.ppTps,
      t.tgTps,
      t.ppNoise,
      t.tgNoise,
      t.elapsedS,
      err,
      c.ngl,
      c.threads,
      c.batch,
      c.ubatch,
      c.flashAttn,
      c.cacheK,
      c.cacheV,
      c.noKvOffload ? 1 : 0,
    ].join(",");
  });
  fs.writeFileSync(csvPath, header + lines.join("\n"), "utf8");
  fs.writeFileSync(
    cmdPath,
    `Best llama-server command:\n\n${cmd}\n\n` +
      `PP: ${opts.best.ppTps.toFixed(2)} tok/s\n` +
      `TG: ${opts.best.tgTps.toFixed(2)} tok/s\n` +
      `Score (${opts.profile}): ${opts.best.score.toFixed(4)}\n`,
    "utf8",
  );
  return { json: jsonPath, csv: csvPath, cmd: cmdPath };
}

export async function runLlamaBenchTune(raw: BenchTuneOpts): Promise<BenchTuneResult> {
  const modelPath = String(raw.modelPath || "").trim();
  if (!modelPath || !fs.existsSync(modelPath)) {
    return { ok: false, message: `Model not found: ${modelPath}`, trials: [] };
  }
  const context = Math.max(512, Math.floor(Number(raw.context) || 8192));
  const profile = (raw.profile || "interactive") as BenchProfile;
  const kv = (raw.kv || "balanced") as BenchKvPolicy;
  let reps = Math.max(1, Math.floor(raw.reps ?? 2));
  let finalReps = Math.max(1, Math.floor(raw.finalReps ?? 5));
  const quick = !!raw.quick;
  if (quick) {
    reps = Math.min(reps, 1);
    finalReps = Math.min(finalReps, 3);
  }
  const promptTokens = Math.max(1, Math.floor(raw.promptTokens ?? 512));
  const genTokens = Math.max(1, Math.floor(raw.genTokens ?? 128));
  if (context <= Math.max(promptTokens, genTokens)) {
    return {
      ok: false,
      message: "--context must be larger than prompt/gen token sizes",
      trials: [],
    };
  }

  const benchPath =
    (raw.benchPath && fs.existsSync(raw.benchPath) && raw.benchPath) ||
    llamaBenchBinary();
  if (!benchPath || !fs.existsSync(benchPath)) {
    return {
      ok: false,
      message:
        "llama-bench not found — Install server (zip with llama-bench) or point Server binary at a llama.cpp build that includes llama-bench",
      trials: [],
    };
  }

  const tuner = new Tuner({
    modelPath,
    context,
    profile,
    kv,
    quick,
    exhaustive: !!raw.exhaustive,
    promptTokens,
    genTokens,
    reps,
    finalReps,
    timeoutSec: Math.max(30, Math.floor(raw.timeoutSec ?? 900)),
    benchPath,
    signal: raw.signal,
    onProgress: raw.onProgress,
  });

  try {
    const { best } = await tuner.tune();
    const reports = saveReports(llamaBenchResultsDir(), {
      model: modelPath,
      bench: benchPath,
      profile,
      context,
      trials: tuner.trials,
      best,
    });
    const serverCommand = shellJoinArgs(serverArgsFromBench(modelPath, context, best.config));
    return {
      ok: true,
      message: `best ${configLabel(best.config)} · PP ${best.ppTps.toFixed(1)} · TG ${best.tgTps.toFixed(1)}`,
      best,
      trials: tuner.trials,
      recommendedId: best.id,
      serverCommand,
      reportPaths: reports,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (tuner.trials.length) {
      try {
        const partial = path.join(
          llamaBenchResultsDir(),
          `llama_tune_partial_${Date.now()}.json`,
        );
        fs.mkdirSync(llamaBenchResultsDir(), { recursive: true });
        fs.writeFileSync(partial, JSON.stringify(tuner.trials, null, 2), "utf8");
      } catch {
        /* ignore */
      }
    }
    return { ok: false, message: msg, trials: tuner.trials };
  }
}

export function discoverLlamaBench(cfg?: LlamaCppConfig | null): {
  ok: boolean;
  benchPath: string;
  serverPath: string;
  message: string;
} {
  const n = normalizeLlamaConfig(cfg);
  const serverPath = llamaServerBinary(n);
  const benchPath = llamaBenchBinary(n);
  const ok = llamaBenchInstalled(n);
  return {
    ok,
    benchPath,
    serverPath,
    message: ok
      ? `llama-bench: ${benchPath}`
      : `llama-bench missing (looked beside ${serverPath}). Install server or pick a llama.cpp folder that includes llama-bench.`,
  };
}

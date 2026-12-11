// Parse pasted llama-server / llama-cli command lines into CLASP llama config.
// Users paste what they find on HF / Discord / docs; we map known flags and
// keep the rest as freeform extraArgs passed through to spawn.

import type { LlamaCppConfig, LlamaQuickRun } from "./types";
import {
  LLAMA_CONTEXT_MAX,
  LLAMA_CONTEXT_MIN,
  LLAMA_QUICK_RUNS_MAX,
  normalizeQuickRuns,
} from "./types";

/** Split a shell-ish command into argv tokens (handles "quotes" and 'quotes'). */
export function tokenizeCli(raw: string): string[] {
  const s = String(raw || "").replace(/\r\n/g, "\n").trim();
  if (!s) return [];
  const lines = s
    .split("\n")
    .map((l) => l.replace(/^\s*[$>]\s*/, "").replace(/`$/g, " ").trim())
    .filter((l) => l && !l.startsWith("#"));
  const joined = lines.join(" ");
  const out: string[] = [];
  let i = 0;
  while (i < joined.length) {
    while (i < joined.length && /\s/.test(joined[i]!)) i += 1;
    if (i >= joined.length) break;
    const c = joined[i]!;
    if (c === '"' || c === "'") {
      const q = c;
      i += 1;
      let buf = "";
      while (i < joined.length && joined[i] !== q) {
        // Only treat \" \\ \' as escapes — keep \ otherwise (Windows paths).
        if (joined[i] === "\\" && i + 1 < joined.length) {
          const next = joined[i + 1]!;
          if (next === q || next === "\\") {
            buf += next;
            i += 2;
            continue;
          }
        }
        buf += joined[i];
        i += 1;
      }
      if (i < joined.length && joined[i] === q) i += 1;
      out.push(buf);
      continue;
    }
    let buf = "";
    while (i < joined.length && !/\s/.test(joined[i]!)) {
      buf += joined[i];
      i += 1;
    }
    out.push(buf);
  }
  return out;
}

function isBinToken(t: string): boolean {
  const b = t.replace(/\\/g, "/").toLowerCase();
  return (
    /(^|\/)llama-server(\.exe)?$/.test(b) ||
    /(^|\/)llama-cli(\.exe)?$/.test(b) ||
    b === "./llama-server" ||
    b === ".\\llama-server.exe"
  );
}

const ALIAS: Record<string, string> = {
  m: "model",
  model: "model",
  c: "ctx-size",
  "ctx-size": "ctx-size",
  ctx_size: "ctx-size",
  ngl: "n-gpu-layers",
  "n-gpu-layers": "n-gpu-layers",
  "gpu-layers": "n-gpu-layers",
  ncmoe: "n-cpu-moe",
  "n-cpu-moe": "n-cpu-moe",
  t: "threads",
  threads: "threads",
  port: "port",
  host: "host",
  mmproj: "mmproj",
  temp: "temp",
  temperature: "temp",
  "top-p": "top-p",
  top_p: "top-p",
  "top-k": "top-k",
  top_k: "top-k",
  "min-p": "min-p",
  min_p: "min-p",
  "repeat-penalty": "repeat-penalty",
  repeat_penalty: "repeat-penalty",
  "presence-penalty": "presence-penalty",
  presence_penalty: "presence-penalty",
  jinja: "jinja",
  fa: "flash-attn",
  "flash-attn": "flash-attn",
  "reasoning-format": "reasoning-format",
  "reasoning-budget": "reasoning-budget",
  "chat-template-kwargs": "chat-template-kwargs",
  chat_template_kwargs: "chat-template-kwargs",
};

/** Flags CLASP maps into config (not left only as extras). */
const MAPPED = new Set([
  "model",
  "ctx-size",
  "n-gpu-layers",
  "n-cpu-moe",
  "threads",
  "port",
  "host",
  "mmproj",
  "temp",
  "top-p",
  "top-k",
  "min-p",
  "repeat-penalty",
  "presence-penalty",
  "reasoning-budget",
]);

/** These become extras (and may also set thinking). */
const PASSTHROUGH = new Set([
  "jinja",
  "flash-attn",
  "reasoning-format",
  "chat-template-kwargs",
  "reasoning-budget",
]);

function parseFlagToken(tok: string): {
  name: string;
  inlineValue?: string;
  raw: string;
} | null {
  if (!tok.startsWith("-")) return null;
  const glued = tok.match(/^-([a-zA-Z]+)(-?\d+(?:\.\d+)?)$/);
  if (glued) {
    const canon = ALIAS[glued[1]!.toLowerCase()] || glued[1]!.toLowerCase();
    return { name: canon, inlineValue: glued[2], raw: tok };
  }
  if (tok.startsWith("--")) {
    const body = tok.slice(2);
    const eq = body.indexOf("=");
    const nameRaw = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase();
    const name = ALIAS[nameRaw] || nameRaw;
    return {
      name,
      inlineValue: eq >= 0 ? body.slice(eq + 1) : undefined,
      raw: tok,
    };
  }
  const short = tok.slice(1).toLowerCase();
  return { name: ALIAS[short] || short, raw: tok };
}

function takesValue(name: string): boolean {
  if (name === "jinja") return false;
  if (name === "flash-attn") return true; // optional on/off
  return MAPPED.has(name) || PASSTHROUGH.has(name);
}

export interface ParsedLlamaCli {
  patch: Partial<LlamaCppConfig>;
  extraArgs: string;
  notes: string[];
  tokens: string[];
}

export function quoteCliArg(a: string): string {
  if (!a.length) return '""';
  if (/[\s"']/.test(a)) return `"${a.replace(/"/g, '\\"')}"`;
  return a;
}

export function joinExtraArgs(argv: string[]): string {
  return argv.map(quoteCliArg).join(" ");
}

/** Tokenize a stored extraArgs string back to argv for spawn. */
export function extraArgsToArgv(extraArgs: string): string[] {
  return tokenizeCli(extraArgs);
}

/** Speculative-decoding flags, which only work on a model that ships draft heads. */
const SPECULATIVE_FLAG_RE =
  /^--(?:spec-type|spec-draft-[a-z-]+|draft|draft-max|draft-min|draft-p-min|draft-p-split)$/i;

/**
 * Remove speculative-decoding flags from stored extraArgs.
 *
 * MEASURED (2026-10-07, owner's machine): a globally stored
 * `--spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-p-min 0.75` was applied to a GGUF with no
 * MTP layers, and llama-server refused to start at all:
 *
 *   W llama_init_from_model: context type MTP requested but model doesn't contain MTP layers
 *   E srv load_model: failed to create MTP context
 *   E srv llama_server: exiting due to model loading error
 *
 * The model's own folder name said `-MTP-`, so a filename check would have kept the flags — which is
 * why the harness trusts llama.cpp's verdict (see process.ts) rather than the name. Value flags are
 * dropped together with their value so no orphan token reaches the command line.
 */
export function stripSpeculativeArgs(raw: string): string {
  const argv = extraArgsToArgv(raw);
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (/^--[a-z0-9-]+=/i.test(flag)) {
      // `--spec-draft-n-max=2` form: drop only the speculative ones.
      if (SPECULATIVE_FLAG_RE.test(flag.slice(0, flag.indexOf("=")))) continue;
      kept.push(flag);
      continue;
    }
    if (SPECULATIVE_FLAG_RE.test(flag)) {
      i += 1;
      continue;
    }
    kept.push(flag);
  }
  return joinExtraArgs(kept);
}

/** True when stored extraArgs ask for speculative decoding. */
export function requestsSpeculativeDecoding(raw: string): boolean {
  return extraArgsToArgv(raw).some((flag) => SPECULATIVE_FLAG_RE.test(flag) || /^--spec-type=/i.test(flag));
}

export function parseLlamaCliPaste(raw: string): ParsedLlamaCli {
  let tokens = tokenizeCli(raw);
  const notes: string[] = [];
  if (!tokens.length) {
    return { patch: {}, extraArgs: "", notes: ["empty paste"], tokens: [] };
  }

  while (tokens.length && isBinToken(tokens[0]!)) {
    tokens = tokens.slice(1);
  }

  const patch: Partial<LlamaCppConfig> = {};
  const extras: string[] = [];
  let thinking: boolean | undefined;

  const takeNextValue = (i: number): { val?: string; nextI: number } => {
    const next = tokens[i + 1];
    if (next != null && !next.startsWith("-")) {
      return { val: next, nextI: i + 1 };
    }
    return { nextI: i };
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok.startsWith("-")) {
      if (/\.gguf$/i.test(tok) && !patch.modelPath) {
        patch.modelPath = tok;
        notes.push(`model ← ${tok}`);
      } else {
        extras.push(tok);
      }
      continue;
    }

    const parsed = parseFlagToken(tok);
    if (!parsed) {
      extras.push(tok);
      continue;
    }
    const { name } = parsed;
    let val = parsed.inlineValue;
    let valueTaken = val !== undefined;

    if (val === undefined && takesValue(name)) {
      if (name === "flash-attn") {
        const peek = tokens[i + 1];
        if (peek && /^(on|off|auto)$/i.test(peek)) {
          val = peek;
          i += 1;
          valueTaken = true;
        } else {
          val = "on";
        }
      } else if (name !== "jinja") {
        const got = takeNextValue(i);
        if (got.val !== undefined) {
          val = got.val;
          i = got.nextI;
          valueTaken = true;
        }
      }
    }

    if (MAPPED.has(name) || name === "reasoning-budget") {
      switch (name) {
        case "model":
          if (val) {
            patch.modelPath = val;
            notes.push("-m");
          }
          break;
        case "ctx-size": {
          const n = Number(val);
          if (Number.isFinite(n) && n >= LLAMA_CONTEXT_MIN) {
            patch.contextSize = Math.min(LLAMA_CONTEXT_MAX, Math.floor(n));
            notes.push(`-c ${patch.contextSize}`);
          }
          break;
        }
        case "n-gpu-layers": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.gpuLayers = n < 0 ? 99 : Math.floor(n);
            notes.push(`-ngl ${patch.gpuLayers}`);
          }
          break;
        }
        case "n-cpu-moe": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.cpuMoeLayers = Math.max(0, Math.min(256, Math.floor(n)));
            notes.push(`--n-cpu-moe ${patch.cpuMoeLayers}`);
          }
          break;
        }
        case "threads": {
          const n = Number(val);
          if (Number.isFinite(n) && n > 0) {
            patch.threads = Math.floor(n);
            notes.push(`-t ${patch.threads}`);
          }
          break;
        }
        case "port": {
          const n = Number(val);
          if (Number.isFinite(n) && n > 0 && n < 65536) {
            patch.port = Math.floor(n);
            notes.push(`--port ${patch.port}`);
          }
          break;
        }
        case "host":
          notes.push("host ignored (127.0.0.1)");
          break;
        case "mmproj":
          if (val) {
            patch.mmprojPath = val;
            patch.visionMmproj = true;
            notes.push("--mmproj");
          }
          break;
        case "temp": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.temperature = n;
            patch.applyModelSampling = true;
            notes.push(`--temp ${n}`);
          }
          break;
        }
        case "top-p": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.topP = n;
            patch.applyModelSampling = true;
          }
          break;
        }
        case "top-k": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.topK = Math.floor(n);
            patch.applyModelSampling = true;
          }
          break;
        }
        case "min-p": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.minP = n;
            patch.applyModelSampling = true;
          }
          break;
        }
        case "repeat-penalty": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.repeatPenalty = n;
            patch.applyModelSampling = true;
          }
          break;
        }
        case "presence-penalty": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            patch.presencePenalty = n;
            patch.applyModelSampling = true;
          }
          break;
        }
        case "reasoning-budget": {
          const n = Number(val);
          if (n === 0) thinking = false;
          else if (Number.isFinite(n) && n > 0) thinking = true;
          extras.push("--reasoning-budget", String(val ?? "0"));
          notes.push(n === 0 ? "thinking OFF" : `thinking budget ${n}`);
          break;
        }
        default:
          break;
      }
      continue;
    }

    // Passthrough / unknown → extras
    if (name === "jinja") {
      extras.push("--jinja");
      continue;
    }
    if (name === "flash-attn") {
      extras.push("-fa", val && /^(on|off|auto)$/i.test(val) ? val : "on");
      continue;
    }
    if (name === "reasoning-format" && val) {
      extras.push("--reasoning-format", val);
      continue;
    }
    if (name === "chat-template-kwargs" && val) {
      extras.push("--chat-template-kwargs", val);
      if (/enable_thinking\s*"?\s*:\s*false/i.test(val)) thinking = false;
      if (/enable_thinking\s*"?\s*:\s*true/i.test(val)) thinking = true;
      continue;
    }

    // Unknown flag: keep original token + optional value
    extras.push(tok);
    if (valueTaken && val !== undefined && parsed.inlineValue === undefined) {
      extras.push(val);
    }
  }

  if (thinking !== undefined) patch.thinking = thinking;
  const extraArgs = joinExtraArgs(extras);
  if (extraArgs) notes.push(`extras kept`);

  return { patch, extraArgs, notes, tokens };
}

export function applyCliPasteToConfig(
  cur: LlamaCppConfig,
  parsed: ParsedLlamaCli,
): LlamaCppConfig {
  const p = parsed.patch;
  const next: LlamaCppConfig = {
    ...cur,
    ...p,
    extraArgs:
      parsed.extraArgs !== undefined && parsed.extraArgs !== ""
        ? parsed.extraArgs
        : cur.extraArgs || "",
  };
  // If paste only had extras (no mapped fields), still store extras.
  if (parsed.extraArgs && !Object.keys(p).length) {
    next.extraArgs = parsed.extraArgs;
  }
  if (p.contextSize != null || p.gpuLayers != null || p.cpuMoeLayers != null) {
    next.autoTune = false;
  }
  if (
    p.temperature != null ||
    p.topP != null ||
    p.topK != null ||
    p.minP != null
  ) {
    next.applyModelSampling = true;
  }
  // Pasted --mmproj always wins over any previously configured projector.
  if (typeof p.mmprojPath === "string" && p.mmprojPath.trim()) {
    next.mmprojPath = p.mmprojPath.trim();
    next.visionMmproj = true;
  }
  return next;
}

/**
 * Map a parsed llama-server paste onto scout_* fields (does not touch main
 * modelPath / extraArgs / port).
 */
export function applyScoutCliPasteToConfig(
  cur: LlamaCppConfig,
  parsed: ParsedLlamaCli,
): LlamaCppConfig {
  const p = parsed.patch;
  const next: LlamaCppConfig = { ...cur };
  if (p.modelPath) next.scoutModelPath = p.modelPath;
  if (typeof p.mmprojPath === "string" && p.mmprojPath.trim()) {
    next.scoutMmprojPath = p.mmprojPath.trim();
  }
  if (p.contextSize != null) next.scoutContextSize = p.contextSize;
  if (p.gpuLayers != null) next.scoutGpuLayers = p.gpuLayers;
  if (p.threads != null) next.scoutThreads = p.threads;
  if (p.cpuMoeLayers != null) next.scoutCpuMoeLayers = p.cpuMoeLayers;
  if (p.port != null) next.scoutPort = p.port;
  if (p.temperature != null) next.scoutTemperature = p.temperature;
  if (p.topP != null) next.scoutTopP = p.topP;
  if (p.topK != null) next.scoutTopK = p.topK;
  if (p.minP != null) next.scoutMinP = p.minP;
  if (parsed.extraArgs !== undefined && parsed.extraArgs !== "") {
    next.scoutExtraArgs = parsed.extraArgs;
  } else if (parsed.extraArgs === "" && Object.keys(p).length === 0) {
    /* keep existing */
  }
  const extras = (next.scoutExtraArgs || "").toLowerCase();
  if (
    /--jinja\b/.test(extras) ||
    /--reasoning-/.test(extras) ||
    /(^|\s)-fa\b/.test(extras)
  ) {
    next.scoutSkipAutoServerArgs = true;
  }
  if (p.modelPath) next.scoutEnabled = true;
  return next;
}

function quickRunDedupeKey(qr: Pick<LlamaQuickRun, "modelPath" | "mmprojPath" | "extraArgs" | "contextSize" | "gpuLayers">): string {
  return [
    qr.modelPath || "",
    qr.mmprojPath || "",
    qr.extraArgs || "",
    qr.contextSize ?? "",
    qr.gpuLayers ?? "",
  ].join("|");
}

/** Build a pinned quick-run snapshot from a successful CLI paste. */
export function buildQuickRunFromPaste(
  applied: LlamaCppConfig,
  opts?: { sourceCli?: string; id?: string },
): LlamaQuickRun | null {
  const modelPath = String(applied.modelPath || "").trim();
  if (!modelPath) return null;
  const base = modelPath.split(/[/\\]/).pop()?.replace(/\.gguf$/i, "") || modelPath;
  const mmprojPath =
    typeof applied.mmprojPath === "string" && applied.mmprojPath.trim()
      ? applied.mmprojPath.trim()
      : undefined;
  const bits = [
    mmprojPath ? "VISION" : "",
    applied.contextSize != null ? `-c ${applied.contextSize}` : "",
    applied.gpuLayers != null ? `-ngl ${applied.gpuLayers}` : "",
  ].filter(Boolean);
  return {
    id: opts?.id || `qr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    label: bits.length ? `${base} · ${bits.join(" · ")}` : `${base} (pasted)`,
    createdAt: Date.now(),
    modelPath,
    mmprojPath,
    visionMmproj: mmprojPath ? true : applied.visionMmproj,
    contextSize: applied.contextSize,
    gpuLayers: applied.gpuLayers,
    cpuMoeLayers: applied.cpuMoeLayers,
    threads: applied.threads && applied.threads > 0 ? applied.threads : undefined,
    extraArgs: applied.extraArgs || undefined,
    skipAutoServerArgs: applied.skipAutoServerArgs === true,
    temperature: applied.temperature,
    topP: applied.topP,
    topK: applied.topK,
    minP: applied.minP,
    presencePenalty: applied.presencePenalty,
    repeatPenalty: applied.repeatPenalty,
    thinking: applied.thinking,
    sourceCli: opts?.sourceCli?.trim().slice(0, 2000) || undefined,
  };
}

/** Unshift a quick-run; replace matching snapshot; cap list length. */
export function upsertQuickRun(
  existing: LlamaQuickRun[] | undefined,
  next: LlamaQuickRun,
): LlamaQuickRun[] {
  const key = quickRunDedupeKey(next);
  const rest = normalizeQuickRuns(existing).filter((qr) => quickRunDedupeKey(qr) !== key);
  return normalizeQuickRuns([next, ...rest]).slice(0, LLAMA_QUICK_RUNS_MAX);
}

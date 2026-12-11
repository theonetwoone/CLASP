/**
 * Live reader for the llama-server console.
 *
 * llama-server is spawned detached with stdout+stderr redirected into
 * logs/server.log (see process.ts). That console is *written* but never
 * *read*: model load, warm-up and per-request prefill progress sit on disk
 * while the UI can only say "has not sent bytes yet". This module turns those
 * bytes into named phases, each carrying the verbatim line it came from.
 *
 * Rules that keep this honest:
 *   - No timers. The caller drains on whatever cadence it already has.
 *   - No invented progress. A fraction appears only when the server printed
 *     one; otherwise the field is absent rather than guessed.
 *   - Every phase label cites its raw line, so a wrong classification is
 *     visible as a mismatch instead of passing as a summary.
 *   - Two log vintages are understood because both are in the wild: the older
 *     `main: ...` / `llama_model_loader:` style and the current
 *     `<MM.SS.mmm.uuu> <SEV> <module> <fn>: <message>` style (b1xxx).
 *
 * Silence is information too: current builds print per-slot prompt progress
 * only above the default verbosity, so "accepted the task and printed nothing
 * for 300s" is the real shape of a slow prefill. See `phase: "quiet"`.
 */

import * as fs from "fs";
import * as path from "path";
import { llamaDataRoot } from "./paths";

/** Canonical console log for the main managed llama-server. */
export function llamaServerConsolePath(): string {
  return path.join(llamaDataRoot(), "logs", "server.log");
}

/** Canonical console log for the dual-mode scout server. */
export function llamaScoutConsolePath(): string {
  return path.join(llamaDataRoot(), "logs", "scout-server.log");
}

export type LlamaServerPhase =
  | "boot"
  | "load"
  | "offload"
  | "warmup"
  | "listen"
  | "accept"
  | "prefill"
  | "decode"
  | "quiet"
  | "idle"
  | "error";

export interface LlamaServerLine {
  /** When this reader observed the line (not when the server wrote it). */
  at: string;
  /** Verbatim server output — the evidence for `phase`/`text`. */
  raw: string;
  phase: LlamaServerPhase;
  /** Worth surfacing as a status update; noise is kept in `recent()` only. */
  notable: boolean;
  /** Short phase label. Empty when the line is pure noise. */
  text: string;
  /** 0..1, present only when the server itself printed a fraction. */
  progress?: number;
  error?: boolean;
  /** Log severity letter as printed (`I`/`W`/`E`/`D`). */
  severity?: string;
  /** The server's own elapsed clock at this line, when it prints one. */
  serverElapsedMs?: number;
}

interface Rule {
  test: RegExp;
  phase: LlamaServerPhase;
  notable: boolean;
  text: (m: RegExpMatchArray, line: string) => string;
  progress?: (m: RegExpMatchArray) => number | undefined;
  error?: boolean;
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;

function frac(raw: string): number | undefined {
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  if (n < 0 || n > 1) return undefined;
  return n;
}

/** Time still to run at the observed rate. Null when it cannot be known. */
function etaSeconds(elapsedSec: number, progress: number | undefined): number | null {
  if (progress === undefined || progress <= 0 || progress >= 1) return null;
  if (!Number.isFinite(elapsedSec) || elapsedSec <= 0) return null;
  const eta = (elapsedSec * (1 - progress)) / progress;
  return Number.isFinite(eta) && eta > 0 ? eta : null;
}

function formatDuration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  const minutes = seconds / 60;
  if (minutes < 90) return `${Math.round(minutes)} min`;
  return `${(minutes / 60).toFixed(1)} h`;
}

/**
 * Current llama.cpp log prefix: `<MM.SS.mmm.uuu> <SEV> <module> <fn>: ...`.
 * The clock is the server's own timeline. It is parsed only when it is
 * plausible (seconds < 60, ms < 1000); an unknown clock yields no estimate
 * rather than a wrong one.
 */
const LOG_PREFIX = /^(\d{1,3}(?:\.\d{1,3}){3})\s+([IWED])\s+(.*)$/;

export function parseLlamaLogPrefix(raw: string): {
  body: string;
  severity?: string;
  serverElapsedMs?: number;
} {
  const m = LOG_PREFIX.exec(raw);
  if (!m) return { body: raw };
  const parts = m[1]!.split(".").map(Number);
  let serverElapsedMs: number | undefined;
  if (
    parts.length === 4 &&
    parts.every((n) => Number.isFinite(n)) &&
    parts[1]! < 60 &&
    parts[2]! < 1000
  ) {
    serverElapsedMs = parts[0]! * 60_000 + parts[1]! * 1_000 + parts[2]! + parts[3]! / 1_000;
  }
  return { body: m[3]!, severity: m[2]!, serverElapsedMs };
}

/**
 * Ordered most-specific-first, and written in the server's own vocabulary so
 * a new build that renames a line degrades to `boot` (unclassified, raw only)
 * rather than to a confident wrong phase.
 */
const RULES: Rule[] = [
  // ---- failures: always notable, never swallowed -------------------------
  {
    test: /couldn't bind|failed to bind|address already in use/i,
    phase: "error",
    notable: true,
    error: true,
    text: () => "port already in use — another llama-server or app holds it",
  },
  {
    test: /(^|\s)error:|GGML_ASSERT|terminate called|what\(\):|CUDA error|out of memory|unable to allocate|failed to load model|unknown argument|invalid argument|no such file|cannot open/i,
    phase: "error",
    notable: true,
    error: true,
    text: () => "server reported a failure",
  },
  // An autofit refusal is about memory planning, not a dead server: report it
  // plainly instead of raising it to an error the user cannot act on.
  {
    test: /failed to fit params to free device memory/i,
    phase: "load",
    notable: true,
    text: () => "could not auto-fit params to free VRAM (-ngl used as given)",
  },
  // ---- lifecycle ---------------------------------------------------------
  {
    test: /listening on\s+(https?:\/\/\S+)/i,
    phase: "listen",
    notable: true,
    text: (m) => `listening on ${m[1]}`,
  },
  {
    test: /warming up the model|warmup/i,
    phase: "warmup",
    notable: true,
    text: () => "warming up",
  },
  {
    test: /model loaded/i,
    phase: "load",
    notable: true,
    text: () => "model loaded",
  },
  {
    test: /load_model:\s*initializing[^|]*n_slots\s*=\s*(\d+)[^|]*n_ctx_slot\s*=\s*(\d+)/i,
    phase: "load",
    notable: true,
    text: (m) => `${m[1]} slot(s), context ${m[2]}`,
  },
  {
    test: /loaded multimodal model/i,
    phase: "load",
    notable: true,
    text: () => "multimodal projector loaded (vision on)",
  },
  {
    test: /offloaded\s+(\d+)\/(\d+)\s+layers to GPU/i,
    phase: "offload",
    notable: true,
    text: (m) => `offloaded ${m[1]}/${m[2]} layers to GPU`,
  },
  {
    test: /loading model tensors/i,
    phase: "load",
    notable: true,
    text: () => "loading tensors (size-dependent, can take minutes)",
  },
  {
    // Both vintages: `main: loading model` (older) and
    // `load_model: loading model 'C:\...gguf'` (current).
    test: /loading model\b/i,
    phase: "load",
    notable: true,
    text: () => "loading model weights",
  },
  {
    test: /initializing \.\.\./i,
    phase: "boot",
    notable: true,
    text: () => "initializing",
  },
  {
    test: /threadpool init,\s*n_threads\s*=\s*(\d+)/i,
    phase: "boot",
    notable: true,
    text: (m) => `threadpool: ${m[1]} threads`,
  },
  {
    test: /n_ctx\s*=\s*(\d+)/i,
    phase: "load",
    notable: true,
    text: (m) => `context ${m[1]}`,
  },
  // ---- per-request: the part that was invisible during a run -------------
  {
    // Current build's prompt-progress line. The rate matters as much as the
    // fraction: 16% is meaningless until it reads as "43 min to first token",
    // which is the difference between a slow run and an abandoned one.
    test: /prompt processing,\s*n_tokens\s*=\s*(\d+),\s*progress\s*=\s*([\d.]+),\s*t\s*=\s*([\d.]+)\s*s\s*\/\s*([\d.]+)\s*tokens per second/i,
    phase: "prefill",
    notable: true,
    text: (m) => {
      const p = frac(m[2]!);
      const bits = [`${m[1]} tokens at ${m[4]} tok/s`];
      const eta = etaSeconds(Number(m[3]), p);
      if (eta !== null) bits.push(`~${formatDuration(eta)} to first token`);
      return `prefill ${p === undefined ? "" : pct(p)} — ${bits.join(", ")}`.replace("  ", " ");
    },
    progress: (m) => frac(m[2]!),
  },
  {
    // Generation progress: `n_gen = 101, tg = 23.48 t/s, tg_3s = 23.71 t/s`
    test: /n_gen\s*=\s*(\d+),\s*tg\s*=\s*([\d.]+)\s*t\/s/i,
    phase: "decode",
    notable: true,
    text: (m) => `generating — ${m[1]} tokens at ${m[2]} tok/s`,
  },
  {
    test: /new prompt[^|]*n_prompt_tokens\s*=\s*(\d+)/i,
    phase: "prefill",
    notable: true,
    text: (m) => `prefill started — ${m[1]} prompt tokens`,
  },
  {
    test: /progress\s*=\s*([\d.]+)/i,
    phase: "prefill",
    notable: true,
    text: (m, line) => {
      // Token count lives elsewhere on the same line, so read the whole line.
      const tok = /n_prompt_tokens\s*=\s*(\d+)/i.exec(line);
      const p = frac(m[1]!);
      const head = p === undefined ? "prefill" : `prefill ${pct(p)}`;
      return tok ? `${head} (${tok[1]} prompt tokens)` : head;
    },
    progress: (m) => frac(m[1]!),
  },
  {
    test: /prompt processing progress/i,
    phase: "prefill",
    notable: true,
    text: () => "prompt processing (no fraction printed)",
  },
  {
    test: /n_prompt_tokens_processed\s*=\s*(\d+)/i,
    phase: "prefill",
    notable: true,
    text: (m) => `prefill — ${m[1]} prompt tokens processed`,
  },
  {
    test: /prompt eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens(?:.*?([\d.]+)\s*tokens per second)?/i,
    phase: "prefill",
    notable: true,
    text: (m) =>
      m[3]
        ? `prefill done — ${m[2]} prompt tokens at ${m[3]} tok/s`
        : `prefill done — ${m[2]} prompt tokens in ${m[1]} ms`,
  },
  {
    test: /(?:^|\s)eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens(?:.*?([\d.]+)\s*tokens per second)?/i,
    phase: "decode",
    notable: true,
    text: (m) =>
      m[3] ? `generating — ${m[3]} tok/s` : `generating — ${m[2]} tokens in ${m[1]} ms`,
  },
  {
    test: /launch_slot_|processing task/i,
    phase: "accept",
    notable: true,
    text: () => "task accepted by a slot",
  },
  {
    test: /cancel task,\s*id_task\s*=\s*(\d+)/i,
    phase: "idle",
    notable: true,
    text: (m) => `task ${m[1]} cancelled by the client`,
  },
  // ---- noise: retained for the raw pane, never promoted to status --------
  { test: /selected slot by (LRU|LCP)|all slots are idle/i, phase: "idle", notable: false, text: () => "" },
  { test: /log_server_r:\s*request:/i, phase: "idle", notable: false, text: () => "" },
  { test: /llama_model_loader:\s*-\s*kv\s/i, phase: "load", notable: false, text: () => "" },
  { test: /^print_info:/i, phase: "load", notable: false, text: () => "" },
  { test: /^load_tensors:\s+(CPU|CUDA|Metal|Vulkan)/i, phase: "offload", notable: false, text: () => "" },
  {
    test: /security: no API key|notice: server default port|Qwen-VL models require|problems with accuracy|more info: https|common_params_print_info/i,
    phase: "boot",
    notable: false,
    text: () => "",
  },
  { test: /^\s*$/, phase: "boot", notable: false, text: () => "" },
];

export function classifyLlamaServerLine(raw: string): Omit<LlamaServerLine, "at"> {
  const line = raw.replace(/\u001b\[[0-9;]*m/g, "").trimEnd();
  const { body, severity, serverElapsedMs } = parseLlamaLogPrefix(line);
  const out: Omit<LlamaServerLine, "at"> = {
    raw: line,
    phase: "boot",
    notable: false,
    text: "",
  };
  if (severity !== undefined) out.severity = severity;
  if (serverElapsedMs !== undefined) out.serverElapsedMs = serverElapsedMs;
  for (const rule of RULES) {
    const m = rule.test.exec(body);
    if (!m) continue;
    out.phase = rule.phase;
    out.notable = rule.notable;
    out.text = rule.text(m, body);
    const p = rule.progress?.(m);
    if (p !== undefined) out.progress = p;
    if (rule.error) out.error = true;
    break;
  }
  // An E line is a failure even when its wording is new to us — the severity
  // letter is the server's own claim, so it outranks our pattern list.
  if (severity === "E") {
    out.error = true;
    out.notable = true;
    if (!out.text) out.text = "server reported an error";
  }
  return out;
}

export interface LlamaServerLogTailer {
  readonly file: string;
  /** Read everything appended since the previous call. */
  drain(): LlamaServerLine[];
  /** Most recent notable line, or null when the console said nothing yet. */
  headline(): LlamaServerLine | null;
  /** Most recent failure, even if later noise followed it. */
  lastError(): LlamaServerLine | null;
  /** Raw console lines, newest last — this is what the pane renders. */
  recent(limit?: number): string[];
  /** True when the log file exists and was readable on the last drain. */
  readable(): boolean;
  /**
   * Observed state of the file itself. A stale file and a silent server look
   * identical to a reader that only reports parsed lines, and telling them
   * apart is the difference between "the model is thinking" and "the server
   * answering you is not the one CLASP started".
   */
  fileState(): { readable: boolean; sizeBytes: number; ageMs: number | null };
  reset(): void;
}

const MAX_CHUNK_BYTES = 256 * 1024;
const MAX_PARTIAL_CHARS = 8 * 1024;
const DEFAULT_RING_CHARS = 64 * 1024;

export function createLlamaServerLogTailer(
  file: string,
  opts?: {
    ringChars?: number;
    /**
     * Begin at the current end of the file. Use this when attaching to a
     * server that has been up for a while: the history belongs to earlier
     * requests and replaying it would flood the log with stale phases.
     */
    startAtEnd?: boolean;
  },
): LlamaServerLogTailer {
  const ringChars = opts?.ringChars ?? DEFAULT_RING_CHARS;
  const startAtEnd = opts?.startAtEnd === true;
  let pendingPrime = startAtEnd;
  let offset = 0;
  let partial = "";
  let ring: string[] = [];
  let ringSize = 0;
  let lastNotable: LlamaServerLine | null = null;
  let lastFailure: LlamaServerLine | null = null;
  let sawFile = false;

  function pushRing(line: string): void {
    ring.push(line);
    ringSize += line.length + 1;
    while (ringSize > ringChars && ring.length > 1) {
      const dropped = ring.shift();
      ringSize -= (dropped ? dropped.length : 0) + 1;
    }
  }

  function readNew(): string {
    let size: number;
    try {
      size = fs.statSync(file).size;
      sawFile = true;
    } catch {
      return "";
    }
    if (size < offset) {
      // Truncated or replaced (server restarted) — re-read from the top.
      offset = 0;
      partial = "";
      pushRing("[clasp] console log truncated; re-reading from start");
    }
    if (size === offset) return "";
    let start = offset;
    if (size - start > MAX_CHUNK_BYTES) {
      // Bounded read: drop the partial head so a half line can't be parsed.
      start = size - MAX_CHUNK_BYTES;
      partial = "";
    }
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      const len = size - start;
      const buf = Buffer.allocUnsafe(len);
      const read = fs.readSync(fd, buf, 0, len, start);
      offset = start + read;
      let text = buf.subarray(0, read).toString("utf8");
      if (partial) {
        text = partial + text;
        partial = "";
      }
      // llama.cpp progress bars overwrite with \r and never emit \n, so both
      // are separators. Only complete records are emitted; the rest waits.
      const lastSep = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
      if (lastSep === -1) {
        partial = text.length > MAX_PARTIAL_CHARS ? text.slice(-MAX_PARTIAL_CHARS) : text;
        return "";
      }
      partial = text.slice(lastSep + 1);
      if (partial.length > MAX_PARTIAL_CHARS) partial = partial.slice(-MAX_PARTIAL_CHARS);
      return text.slice(0, lastSep + 1);
    } catch {
      return "";
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ok */
        }
      }
    }
  }

  return {
    file,
    drain(): LlamaServerLine[] {
      // On prime the history is read for context only — `headline()` must work
      // so the caller can say what the server last did — but emitting it would
      // flood the log with phases belonging to an earlier request.
      const primed = pendingPrime;
      if (primed) pendingPrime = false;
      const chunk = readNew();
      if (!chunk) return [];
      const at = new Date().toISOString();
      const out: LlamaServerLine[] = [];
      for (const raw of chunk.split(/\r\n|\r|\n/)) {
        if (raw.trim() === "") continue;
        pushRing(raw.trimEnd());
        const parsed = classifyLlamaServerLine(raw);
        const line: LlamaServerLine = { at, ...parsed };
        if (line.notable) lastNotable = line;
        if (line.error) lastFailure = line;
        out.push(line);
      }
      return primed ? [] : out;
    },
    headline: () => lastNotable,
    lastError: () => lastFailure,
    recent(limit = 200): string[] {
      return limit >= ring.length ? [...ring] : ring.slice(-limit);
    },
    readable: () => sawFile,
    fileState(): { readable: boolean; sizeBytes: number; ageMs: number | null } {
      try {
        const st = fs.statSync(file);
        return { readable: true, sizeBytes: st.size, ageMs: Math.max(0, Date.now() - st.mtimeMs) };
      } catch {
        return { readable: false, sizeBytes: 0, ageMs: null };
      }
    },
    reset(): void {
      offset = 0;
      pendingPrime = startAtEnd;
      partial = "";
      ring = [];
      ringSize = 0;
      lastNotable = null;
      lastFailure = null;
      sawFile = false;
    },
  };
}

/** One status line naming the phase, the reading, and the raw evidence. */
export function llamaServerStatusMessage(
  line: Pick<LlamaServerLine, "raw" | "phase" | "text" | "progress" | "serverElapsedMs">,
  maxRaw = 110,
): string {
  const raw = line.raw.length <= maxRaw ? line.raw : `${line.raw.slice(0, maxRaw - 1)}…`;
  const head = line.progress !== undefined ? `${line.phase} ${pct(line.progress)}` : line.phase;
  const clock =
    line.serverElapsedMs !== undefined ? ` (server +${(line.serverElapsedMs / 1000).toFixed(1)}s)` : "";
  return line.text
    ? `llama-server ${head}: ${line.text}${clock}  [${raw}]`
    : `llama-server ${head}: ${raw}`;
}

/**
 * The honest reading of a silent console. Current llama.cpp builds print
 * per-slot prompt progress above the default verbosity only, so a server that
 * accepted a task and then printed nothing is *working*, not dead — and must
 * be described that way instead of as an unexplained wait.
 */
export function llamaSilenceMessage(opts: {
  /** Seconds since the server accepted a task, if it did. */
  sinceAcceptSec: number | null;
  /** Seconds since any notable console line, if there was one. */
  sinceOutputSec: number | null;
  last: Pick<LlamaServerLine, "raw" | "phase" | "text" | "progress" | "serverElapsedMs"> | null;
  consolePath: string;
}): string {
  const parts: string[] = [];
  if (opts.sinceAcceptSec !== null) {
    parts.push(
      `the server accepted a task ${Math.round(opts.sinceAcceptSec)}s ago and is still working on it`,
    );
  } else {
    parts.push("no task has been accepted by the server yet");
  }
  if (opts.last) {
    parts.push(`last console line ${opts.sinceOutputSec === null ? "" : `${Math.round(opts.sinceOutputSec)}s ago`}: ${llamaServerStatusMessage(opts.last)}`);
  } else {
    parts.push(`the console has printed nothing recognisable (${opts.consolePath})`);
  }
  parts.push(
    "this build logs prompt-processing progress only above default verbosity, so a long prefill looks like silence",
  );
  return parts.join("; ");
}

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { StringDecoder } from "string_decoder";

import { RunEvent, RunEventKind, RunEventSchema } from "./contracts";

const SECRET_KEY = /reasoning(?:text|content)?|chain.?of.?thought|api.?key|secret|token$/i;
const SANITIZE_DEPTH = 8;

/**
 * Fast-open tail size.
 *
 * A ledger is append-only and a restart/audit only needs its TAIL to continue the
 * chain: the last event's sequence and hash. Reading the whole file into a string was
 * measured at 23 MB-of-heap for a 3.7 MB ledger and 57 MB for a 10.3 MB ledger
 * (scripts/memory-read-bench.cjs `ledgerColdOpen`), on exactly the long runs where the
 * process "feels heavy". Above this size the constructor reads only the tail; a small
 * ledger (the normal case) keeps the byte-for-byte full-read path.
 */
const LEDGER_FAST_OPEN_BYTES = 512 * 1024;
const LEDGER_TAIL_BYTES = 256 * 1024;

/**
 * Stream a JSONL file line by line with one line of lookahead.
 *
 * The lookahead matters because the reader distinguishes "the last row is a torn
 * (crash-truncated) line, recoverable" from "a middle row is damaged, repair required":
 * a row can only be judged with its position and whether the file ended with a newline.
 * Empty lines are skipped exactly like the old `split(/\r?\n/)` + truthiness filter.
 *
 * `visit` returns `false` to stop early; `ok` is false only when the file cannot be
 * opened at all.
 */
function forEachLedgerLine(
  file: string,
  visit: (line: string, isLast: boolean, endsWithNewline: boolean) => void | boolean,
  chunkBytes = 256 * 1024,
): { ok: boolean; missing?: boolean; error?: string } {
  // A directory can be opened for reading on Windows, and readSync then returns
  // zero bytes, which made a blocked ledger look like an empty ready ledger.
  try {
    if (fs.statSync(file).isDirectory()) {
      return { ok: false, error: `ledger path is a directory: ${file}` };
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err && err.code === "ENOENT") return { ok: false, missing: true };
    return { ok: false, error: err instanceof Error ? err.message : String(error) };
  }
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err && err.code === "ENOENT") return { ok: false, missing: true };
    return { ok: false, error: err instanceof Error ? err.message : String(error) };
  }
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.allocUnsafe(chunkBytes);
  let carry = "";
  let pending = "";
  let hasPending = false;
  try {
    for (;;) {
      let read = 0;
      try {
        read = fs.readSync(fd, buffer, 0, chunkBytes, null);
      } catch {
        break;
      }
      if (read <= 0) break;
      carry += decoder.write(buffer.subarray(0, read));
      let newline = carry.indexOf("\n");
      while (newline !== -1) {
        const line = carry.slice(0, newline).replace(/\r$/, "");
        carry = carry.slice(newline + 1);
        if (line.length) {
          if (hasPending) {
            const previous = pending;
            hasPending = false;
            if (visit(previous, false, false) === false) return { ok: true };
          }
          pending = line;
          hasPending = true;
        }
        newline = carry.indexOf("\n");
      }
    }
    const tail = carry + decoder.end();
    if (tail.length) {
      // The file does not end with a newline: the tail is a torn/partial last row.
      if (hasPending) {
        const previous = pending;
        hasPending = false;
        if (visit(previous, false, false) === false) return { ok: true };
      }
      visit(tail.replace(/\r$/, ""), true, false);
    } else if (hasPending) {
      // File ends with a newline: the buffered complete row is the last row.
      visit(pending, true, true);
    }
    return { ok: true };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* best effort */
    }
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

/**
 * Last complete ledger row, read from the tail only. Returns null when the file is
 * empty, does not end with a newline (a torn tail must go through the full repair
 * path), or the tail row does not validate — all of which fall back to `read()`.
 */
function readLastLedgerEvent(file: string): RunEvent | null {
  const size = fileSize(file);
  if (size <= 0) return null;
  const start = Math.max(0, size - LEDGER_TAIL_BYTES);
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.allocUnsafe(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    if (read <= 0) return null;
    const text = buffer.subarray(0, read).toString("utf8");
    if (!text.endsWith("\n")) return null;
    const withoutFinalNewline = text.slice(0, -1);
    const lastNewline = withoutFinalNewline.lastIndexOf("\n");
    const lastLine = (lastNewline === -1
      ? withoutFinalNewline
      : withoutFinalNewline.slice(lastNewline + 1)
    ).replace(/\r$/, "");
    if (!lastLine) return null;
    const parsed = RunEventSchema.safeParse(JSON.parse(lastLine));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* best effort */
    }
  }
}


export type LedgerRead =
  | { status: "ready"; events: RunEvent[] }
  | { status: "recoverable-tail"; events: RunEvent[]; tailRef: string }
  | { status: "repair-required"; lastGoodSequence: number; evidenceRef: string }
  | { status: "unreadable"; error: string };

const owners = new Map<string, RunLedger>();

function eventHash(event: RunEvent): string {
  return crypto.createHash("sha256").update(JSON.stringify(event)).digest("hex");
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > SANITIZE_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = sanitizeValue(child, depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeLedgerData(data: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(data, 0) as Record<string, unknown>;
}

function persistEvidence(file: string, bytes: string): string {
  const dir = path.join(path.dirname(file), "ledger-repair");
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 24);
  const target = path.join(dir, `${id}.jsonl`);
  if (!fs.existsSync(target)) fs.writeFileSync(target, bytes, "utf8");
  return `ledger-repair://${path.basename(path.dirname(file))}/${id}`;
}

/** Append-only, versioned facts for one run. Live UI events are deliberately separate. */
export class RunLedger {
  private sequence = 0;
  private lastHash = "";
  readonly file: string;

  private constructor(projectRoot: string, readonly runId: string) {
    this.file = path.join(projectRoot, ".clasp", "runs", runId, "ledger.jsonl");
    /**
     * Fast open for a LARGE ledger: only the tail is needed to continue the append-only
     * chain (next sequence, previous hash). Every full read (`read()`/`events()`, audit,
     * repair) still validates the whole chain, so damage in the middle of the file is
     * reported exactly as before — this path only avoids materialising the whole history
     * when the constructor's two numbers can be read from the last intact row.
     */
    if (fileSize(this.file) > LEDGER_FAST_OPEN_BYTES) {
      const last = readLastLedgerEvent(this.file);
      if (last) {
        this.sequence = last.sequence + 1;
        this.lastHash = eventHash(last);
        return;
      }
    }
    const snapshot = this.read();
    if (snapshot.status === "ready" || snapshot.status === "recoverable-tail") {
      this.sequence = snapshot.events.reduce((max, event) => Math.max(max, event.sequence + 1), 0);
      const last = snapshot.events[snapshot.events.length - 1];
      this.lastHash = last ? eventHash(last) : "";
    } else if (snapshot.status === "repair-required") {
      this.sequence = snapshot.lastGoodSequence + 1;
    }
  }

  static forRun(projectRoot: string, runId: string): RunLedger {
    const file = path.resolve(projectRoot, ".clasp", "runs", runId, "ledger.jsonl");
    const existing = owners.get(file);
    if (existing) return existing;
    const ledger = new RunLedger(projectRoot, runId);
    owners.set(file, ledger);
    return ledger;
  }

  append(kind: RunEventKind, data: Record<string, unknown> = {}): RunEvent {
    const event: RunEvent = RunEventSchema.parse({
      version: 1,
      id: crypto.randomUUID(),
      runId: this.runId,
      sequence: this.sequence++,
      at: new Date().toISOString(),
      kind,
      data: sanitizeLedgerData(data),
      ...(this.lastHash ? { prevHash: this.lastHash } : {}),
    });
    /**
     * Serialize ONCE and hash that exact string. `eventHash(event)` re-serialized the
     * whole row (up to 24 KB for a working-set row) just to hash it, then the append
     * serialized it again: two full JSON encodings of every ledger row on the hot path.
     * `JSON.stringify(event)` is deterministic, so the digest is identical.
     */
    const line = JSON.stringify(event);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${line}\n`, "utf8");
    this.lastHash = crypto.createHash("sha256").update(line).digest("hex");
    return event;
  }

  /**
   * Validate and parse the whole ledger.
   *
   * Streamed line by line instead of `readFileSync().split()`: a 10 MB ledger used to
   * allocate the whole file string, a string per line, and then every parsed event —
   * ~57 MB of heap measured by scripts/memory-read-bench.cjs. The chain is still fully
   * validated (sequence continuity + prevHash), and the repair paths still preserve the
   * original bytes; only memory behaviour changes. Each row's hash is computed once and
   * carried to the next row's check instead of re-hashing the previous event.
   */
  read(): LedgerRead {
    const events: RunEvent[] = [];
    const state: { failure: null | { kind: "tail" | "repair" }; lastGoodSequence: number } = {
      failure: null,
      lastGoodSequence: -1,
    };
    let lastEventHash = "";
    const scan = forEachLedgerLine(this.file, (line, isLast, endsWithNewline) => {
      try {
        const parsed = RunEventSchema.safeParse(JSON.parse(line));
        if (!parsed.success) {
          state.failure = isLast && !endsWithNewline ? { kind: "tail" } : { kind: "repair" };
          return false;
        }
        const event = parsed.data;
        if (events.length && event.sequence !== events[events.length - 1].sequence + 1) {
          state.failure = { kind: "repair" };
          return false;
        }
        if (event.prevHash && events.length && event.prevHash !== lastEventHash) {
          state.failure = { kind: "repair" };
          return false;
        }
        events.push(event);
        state.lastGoodSequence = event.sequence;
        lastEventHash = eventHash(event);
        return;
      } catch {
        state.failure = isLast && !endsWithNewline ? { kind: "tail" } : { kind: "repair" };
        return false;
      }
    });

    if (!scan.ok) {
      if (scan.missing) return { status: "ready", events: [] };
      return { status: "unreadable", error: scan.error || "ledger unreadable" };
    }
    if (state.failure) {
      /**
       * Repair evidence needs the ORIGINAL bytes, so only this damaged-file path reads
       * the file whole. The happy path above never materialises it.
       */
      let bytes: string;
      try {
        bytes = fs.readFileSync(this.file, "utf8");
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err && err.code === "ENOENT") return { status: "ready", events: [] };
        return { status: "unreadable", error: err instanceof Error ? err.message : String(error) };
      }
      return state.failure.kind === "tail"
        ? { status: "recoverable-tail", events, tailRef: persistEvidence(this.file, bytes) }
        : {
            status: "repair-required",
            lastGoodSequence: state.lastGoodSequence,
            evidenceRef: persistEvidence(this.file, bytes),
          };
    }
    return { status: "ready", events };
  }

  /**
   * Newest `maxEvents` rows, for consumers that only read a bounded tail (evolve's
   * `slice(-limit)`, recovery inspectors). Shape-only: it does NOT validate the chain
   * or report corruption — use `read()`/`events()` when integrity is the question.
   * Kept out of the audit paths on purpose; callers must state which they need.
   */
  readRecent(maxEvents: number): RunEvent[] {
    const limit = Math.max(1, Math.floor(Number(maxEvents) || 1));
    const ring: RunEvent[] = [];
    let slot = 0;
    forEachLedgerLine(this.file, (line) => {
      let event: RunEvent;
      try {
        event = JSON.parse(line) as RunEvent;
      } catch {
        return;
      }
      if (ring.length < limit) ring.push(event);
      else {
        ring[slot] = event;
        slot = (slot + 1) % limit;
      }
    });
    if (ring.length < limit) return ring;
    return ring.slice(slot).concat(ring.slice(0, slot));
  }

  /** Happy-path events. Repair-required/unreadable never look like an empty success. */
  events(): RunEvent[] {
    const snapshot = this.read();
    if (snapshot.status === "ready" || snapshot.status === "recoverable-tail") return snapshot.events;
    throw new Error(`run ledger ${snapshot.status}; original bytes preserved`);
  }
}

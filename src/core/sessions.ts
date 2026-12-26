// Session persistence: every engine event (except high-frequency token
// events) is appended to .clasp/sessions/<runId>.jsonl. A sidecar index
// (.clasp/sessions/index.json) stores task text + outcome so the SESSIONS
// UI can list runs by the initial ask — not opaque run ids alone.

import * as fs from "fs";
import * as path from "path";
import { StringDecoder } from "string_decoder";
import { Emitter, EngineEvent, annotateEvent } from "./events";
import { boundedWorkingSetForPersistence } from "./agent/working-set";

/**
 * Byte budget for a working-set snapshot written into the SESSION transcript.
 *
 * MEASURED before this bound (tmp/memory-probe.cjs, 100 KB payload): the 40-step run's
 * `.clasp/sessions/<run>.jsonl` was 2.41 MB and the 120-step run's was 9.08 MB — a 3.76x
 * increase for 2x the tool calls. 91% of those bytes were `status` events carrying the
 * whole working set (441 rows x ~18 KB at 120 steps, of which ~16 KB per row was the
 * `novelty` receipt list). The renderer never reads `data.workingSet` (screens.js renders
 * `status` from `message` only), so the transcript only needs a bounded snapshot: the
 * live event keeps the full object, and this bound only applies to the copy on disk.
 *
 * Small runs are under the budget, so their transcript lines stay byte-identical.
 */
const SESSION_WORKING_SET_BUDGET_BYTES = 8_000;

/**
 * A session replay is a UI transcript, not an audit read: cap how much of a very
 * long run is materialised by `loadSessionBundle`. Well beyond any normal run
 * (the 120-step probe had 1,109 events), and when it is exceeded the returned
 * events start with an explicit marker naming the count and the file, so a
 * bounded replay can never look like a complete one.
 */
const SESSION_REPLAY_MAX_EVENTS = 20_000;

/**
 * Stream a JSONL file line by line without ever holding the whole file as one
 * string or as a `split()` line array.
 *
 * Why: `loadSession`, `listSessions`, and the research-id scan all used
 * `fs.readFileSync(...).split(...)`, so a 100 MB transcript allocated 100 MB of text
 * plus a string per line plus the parsed event objects — a multi-hundred-MB transient
 * on exactly the big runs that feel sluggish. The chunked reader keeps only one line
 * plus the UTF-8 decoder carry, so peak stays proportional to the largest row.
 *
 * Returns `{ ok: false }` when the file cannot be opened (a missing session is not an
 * error), and stops early when `visit` returns `false`.
 */
function forEachJsonlLine(
  file: string,
  visit: (line: string) => void | boolean,
  chunkBytes = 256 * 1024,
): { ok: boolean; bytes: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return { ok: false, bytes: 0 };
  }
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.allocUnsafe(chunkBytes);
  let carry = "";
  let bytes = 0;
  try {
    for (;;) {
      let read = 0;
      try {
        read = fs.readSync(fd, buffer, 0, chunkBytes, null);
      } catch {
        break;
      }
      if (read <= 0) break;
      bytes += read;
      carry += decoder.write(buffer.subarray(0, read));
      let newline = carry.indexOf("\n");
      while (newline !== -1) {
        const line = carry.slice(0, newline).replace(/\r$/, "");
        carry = carry.slice(newline + 1);
        if (visit(line) === false) return { ok: true, bytes };
        newline = carry.indexOf("\n");
      }
    }
    const tail = carry + decoder.end();
    if (tail.length) visit(tail.replace(/\r$/, ""));
    return { ok: true, bytes };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* best effort */
    }
  }
}

/** Count non-empty JSONL rows without parsing them, for the sessions list. */
function countJsonlLines(file: string): number | undefined {
  let count = 0;
  const scan = forEachJsonlLine(file, (line) => {
    if (line.trim()) count += 1;
  });
  return scan.ok ? count : undefined;
}

/**
 * The `data` a status event should persist in the transcript.
 *
 * Returns the SAME `data` object when nothing needs bounding, so ordinary runs keep
 * byte-identical transcript lines. When the working set snapshot is over budget it is
 * replaced by a bounded copy carrying `snapshotBounds` (field, original bytes, kept /
 * omitted counts) — the live event, the ledger rows, and the evidence store keep the
 * full record.
 */
function transcriptData(event: EngineEvent): Record<string, unknown> {
  const data = event.data;
  if (event.type !== "status" || !data || typeof data !== "object") return data;
  if (!Object.prototype.hasOwnProperty.call(data, "workingSet")) return data;
  const bounded = boundedWorkingSetForPersistence(data.workingSet, SESSION_WORKING_SET_BUDGET_BYTES);
  if (bounded === data.workingSet) return data;
  return { ...data, workingSet: bounded };
}

/** Per-run event counter so a finished session's index entry carries its own count. */
const sessionEventCounts = new Map<string, number>();

function sessionCountKey(root: string, runId: string): string {
  return `${path.resolve(root)}\u0000${runId}`;
}


function sessionsDir(root: string): string {
  return path.join(root, ".clasp", "sessions");
}

function indexPath(root: string): string {
  return path.join(sessionsDir(root), "index.json");
}

export interface SessionMeta {
  runId: string;
  /** Initial user ask (resolved task text). */
  task: string;
  startedAt: number;
  finishedAt?: number;
  stopReason?: string;
  summary?: string;
  /** Independent task-completion boundary; absent legacy runs are unverified. */
  auditStatus?: "verified" | "unverified";
  auditSummary?: string;
  /** Bounded successful tool observations retained only for verified runs. */
  verifiedEvidence?: string[];
  eventCount?: number;
  attachmentCount?: number;
}

interface SessionIndex {
  version: number;
  sessions: Record<string, SessionMeta>;
}

function taskAuditMeta(data: Record<string, unknown>): Partial<SessionMeta> {
  const raw = data.taskAudit;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const audit = raw as Record<string, unknown>;
  const status = audit.status === "verified" ? "verified" : "unverified";
  const rationale = String(audit.rationale || "").replace(/\s+/g, " ").trim().slice(0, 500);
  const evidence = Array.isArray(audit.evidence)
    ? audit.evidence
        .filter((item) => !!item && typeof item === "object" && (item as Record<string, unknown>).ok === true)
        .slice(-12)
        .map((item) => {
          const entry = item as Record<string, unknown>;
          const tool = String(entry.tool || "tool").replace(/\s+/g, " ").trim().slice(0, 80);
          const detail = String(entry.detail || "").replace(/\s+/g, " ").trim().slice(0, 420);
          return `${tool}: ${detail}`.trim();
        })
        .filter(Boolean)
    : [];
  return {
    auditStatus: status,
    ...(rationale ? { auditSummary: rationale } : {}),
    ...(status === "verified" && evidence.length ? { verifiedEvidence: evidence } : {}),
  };
}

function readIndex(root: string): SessionIndex {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath(root), "utf8")) as SessionIndex;
    return { version: 1, sessions: raw.sessions ?? {} };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writeIndex(root: string, index: SessionIndex): void {
  const dir = sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = indexPath(root);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2));
  fs.renameSync(tmp, file);
}

/** Upsert session meta in the index (task-first listing). */
export function upsertSessionMeta(root: string, patch: Partial<SessionMeta> & { runId: string }): SessionMeta {
  const index = readIndex(root);
  const prev = index.sessions[patch.runId] ?? {
    runId: patch.runId,
    task: "",
    startedAt: Date.now(),
  };
  const next: SessionMeta = {
    ...prev,
    ...patch,
    runId: patch.runId,
    task: (patch.task ?? prev.task ?? "").trim() || prev.task || "(untitled run)",
  };
  index.sessions[patch.runId] = next;
  writeIndex(root, index);
  return next;
}

/** Append one event to the session log (token + reasoning-delta events are excluded). */
export function appendSessionEvent(root: string, runId: string, event: EngineEvent): void {
  if (event.type === "token") return;
  // Reasoning streams as high-volume deltas; the completed CoT is archived
  // once via the "thought" event at the end of the provider call instead.
  if (event.type === "reasoning") return;
  const dir = sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const persistedData = transcriptData(event);
  // `transcriptData` returns the same object when nothing needed bounding, so a
  // normal event is serialized exactly as before (byte-identical transcript).
  const row =
    persistedData === event.data
      ? JSON.stringify(event)
      : JSON.stringify({ ...event, data: persistedData });
  fs.appendFileSync(path.join(dir, `${runId}.jsonl`), row + "\n");

  const key = sessionCountKey(root, runId);
  const eventCount = (sessionEventCounts.get(key) || 0) + 1;
  sessionEventCounts.set(key, eventCount);

  // Keep index in sync with run start / terminal result. The terminal patch also
  // carries the event count, so `listSessions` no longer has to read every session
  // file in full just to count its rows (that read was O(all sessions) per listing).
  if (event.type === "run") {
    const task = String(event.data.task ?? "").trim();
    const attachments = Array.isArray(event.data.attachmentMeta)
      ? event.data.attachmentMeta.length
      : 0;
    upsertSessionMeta(root, {
      runId,
      task: task || "(untitled run)",
      startedAt: event.timestamp || Date.now(),
      attachmentCount: attachments,
    });
  } else if (event.type === "result") {
    upsertSessionMeta(root, {
      runId,
      finishedAt: event.timestamp || Date.now(),
      stopReason: String(event.data.stopReason ?? ""),
      summary: String(event.data.summary ?? "").slice(0, 400),
      eventCount,
      ...taskAuditMeta(event.data),
    });
  }
}

/** Subscribe an emitter to a session log; returns an unsubscribe function. */
export function recordSession(root: string, runId: string, emitter: Emitter): () => void {
  return emitter.on((event) => appendSessionEvent(root, runId, event));
}

// --- repeat-task detection (3.2) --------------------------------------------

/** Normalize task text for repeat matching: lowercase, strip punctuation, collapse ws. */
export function normalizeTaskText(task: string): string {
  return String(task || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Word-set Jaccard at/above this counts as a near-identical repeat. */
export const REPEAT_TASK_JACCARD = 0.9;
/** Never scan more than the most recent N index entries. */
const REPEAT_TASK_SCAN_CAP = 200;

export interface RepeatTaskRun {
  runId: string;
  task: string;
  startedAt: number;
  stopReason?: string;
  summary?: string;
  auditStatus?: "verified" | "unverified";
  auditSummary?: string;
  verifiedEvidence?: string[];
}

export interface ContinuationTaskContext {
  runId: string;
  /** Oldest subject-bearing task reached through the short follow-up chain. */
  task: string;
  /** Newest-to-oldest chain (bounded) used to recover a missing subject. */
  priorTasks: Array<{
    runId: string;
    task: string;
    auditStatus?: "verified" | "unverified";
  }>;
  /** Retrieval-only query: the prior subject-bearing ask (current ask remains authoritative). */
  query: string;
  /** Newest independently verified result in the bounded follow-up chain. */
  verifiedState?: {
    runId: string;
    summary: string;
    auditSummary?: string;
    evidence: string[];
  };
}

/** Explicitly negative continuation feedback, not a generic "continue". */
export function isNegativeOutcomeFollowUp(task: string): boolean {
  const text = String(task || "").toLowerCase();
  if (!text.trim()) return false;
  const negative =
    /\b(fail(?:ed|ing)?|bad|worse|wrong|shit(?:ty)?|useless|poor|broken|didn'?t|did not|not actually|no improvement|regress(?:ed|ion)?)\b/i.test(
      text,
    );
  const outcomeTarget =
    /\b(it|that|result|run|session|output|design|implementation|capsule|memory|research)\b/i.test(
      text,
    );
  return negative && outcomeTarget;
}

/**
 * Recover the research ids actually present in a prior run's context receipt.
 *
 * Streams the transcript and parses only the rows it must: this is called on a
 * continuation run with a PRIOR session's file, and it used to materialise every
 * event of that file (including the full working-set snapshots) just to read a
 * handful of `manifest.servedResearchIds` values. A row that cannot be parsed is
 * skipped exactly as `loadSession` skipped it.
 */
export function servedResearchIdsForSession(root: string, runId: string): string[] {
  const safe = String(runId ?? "").replace(/[^\w.\-]+/g, "");
  if (!safe || safe !== runId) return [];
  const ids: string[] = [];
  forEachJsonlLine(path.join(sessionsDir(root), `${safe}.jsonl`), (line) => {
    if (!line.trim() || line.indexOf('"servedResearchIds"') === -1) return;
    let event: EngineEvent;
    try {
      event = JSON.parse(line) as EngineEvent;
    } catch {
      return;
    }
    if (event.type !== "status") return;
    const manifest = event.data?.manifest;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return;
    const raw = (manifest as Record<string, unknown>).servedResearchIds;
    if (!Array.isArray(raw)) return;
    for (const id of raw) {
      const value = String(id || "").trim();
      if (value && !ids.includes(value)) ids.push(value);
    }
  });
  return ids;
}

function isDeicticFollowUp(normalized: string): boolean {
  const words = normalized.split(" ").filter(Boolean);
  const refersBack =
    /\b(it|this|that|those|these|result|site|page|canvas|design)\b/.test(normalized) ||
    /\b(still|again|continue|carry on|keep going|redo|try again)\b/.test(normalized);
  return refersBack && words.length <= 32;
}

/**
 * Resolve short deictic follow-ups ("it still...", "continue", "that result")
 * against the latest completed task. This is structural conversation linking,
 * not a semantic verdict: retrieval still returns candidates and the model must
 * judge whether each capsule fits the current ask.
 */
export function continuationTaskContext(
  root: string,
  task: string,
): ContinuationTaskContext | null {
  try {
    const current = normalizeTaskText(task);
    if (!current) return null;
    // Long, self-contained asks should not inherit an unrelated prior subject.
    if (!isDeicticFollowUp(current)) return null;
    const previous = Object.values(readIndex(root).sessions)
      .filter((session) => !!session.stopReason && normalizeTaskText(session.task) !== current)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const chain: Array<{
      runId: string;
      task: string;
      auditStatus?: "verified" | "unverified";
      summary?: string;
      auditSummary?: string;
      verifiedEvidence?: string[];
    }> = [];
    for (const session of previous) {
      const priorTask = String(session.task || "").trim();
      if (!priorTask) continue;
      chain.push({
        runId: session.runId,
        task: priorTask,
        auditStatus: session.auditStatus,
        summary: session.summary,
        auditSummary: session.auditSummary,
        verifiedEvidence: session.verifiedEvidence,
      });
      // Follow critique-of-critique chains until the first subject-bearing ask.
      if (!isDeicticFollowUp(normalizeTaskText(priorTask)) || chain.length >= 4) break;
    }
    if (!chain.length) return null;
    const subject = chain[chain.length - 1];
    const verified = chain.find((entry) => entry.auditStatus === "verified");
    return {
      runId: subject.runId,
      task: subject.task,
      priorTasks: chain.map((entry) => ({
        runId: entry.runId,
        task: entry.task,
        auditStatus: entry.auditStatus,
      })),
      // BoW retrieval must not dilute the subject with critique/anaphora words.
      // The live current ask remains in the user turn and CONTINUATION block.
      query: subject.task,
      ...(verified
        ? {
            verifiedState: {
              runId: verified.runId,
              summary: String(verified.summary || "verified completion").slice(0, 400),
              ...(verified.auditSummary
                ? { auditSummary: verified.auditSummary.slice(0, 500) }
                : {}),
              evidence: (verified.verifiedEvidence || []).slice(0, 12),
            },
          }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * THE SESSION MODE — is this ask a new piece of work, or the continuation of one?
 *
 * WHY THIS EXISTS (separate from `continuationTaskContext`). The harness could only answer that
 * question when `allowHistoryImport` was explicitly raised (`kernel/contracts.ts` defaults it to
 * FALSE), so by default a run was served its current task with no statement of what came before it.
 *
 * MEASURED (nordfix, 2026-09-23): a redesign was implemented over two runs. The second run inherited
 * the first's working tree — an already-redesigned site — and was told nothing about that. It read the
 * existing implementation, found the dev server would not serve, treated the session as a REPAIR of
 * what was there, spent 1000 of its 1362 seconds debugging the port, and made one small edit. Nothing
 * was wrong with its reading of the code; the session simply had no statement of its own history, so
 * the only available frame was "fix what exists". A model cannot tell "build this" from "fix this"
 * when both arrive with an implementation already on disk and no note of how it got there.
 *
 * This is the CHEAP half on purpose — one index read, no model call, a few lines of prompt:
 *   · always safe to serve, in every mode, because it only states what previous runs were;
 *   · it does NOT rewrite the retrieval task. That rewrite stays gated behind `allowHistoryImport`,
 *     because a long self-contained ask must not inherit an unrelated prior subject.
 *
 * WHO DECIDES THE MODE — the host, not the ask's wording.
 *
 * The first version of this block read the mode off the ask (`isDeicticFollowUp`, repeat-task match)
 * because that was the only signal in reach. That is the wrong authority: the user's own new-session
 * action already decides whether this run carries the previous run, and the harness acts on it
 * (`engine-session` hands the next run `sessionContinuity`, and `clearSession()` — the NEW SESSION
 * button — empties it). Inferring instead produced statements that could CONTRADICT what the run was
 * actually given: a genuine follow-up whose wording did not look deictic was served "This is a NEW
 * session", and a fresh session whose ask happened to repeat an old task was served CONTINUATION.
 * A model told the wrong mode plans the wrong work, so the wording is now only a fallback for callers
 * with no host state, and the block says which of the two it used.
 */
export interface SessionModeNotice {
  /** The mode the block states. */
  mode: SessionMode;
  /**
   * `host` when the app's own session state decided it (this run did or did not receive the previous
   * run of this session); `inferred` when it was read off the ask's wording, which is a guess.
   */
  modeSource: "host" | "inferred";
  /** True when this project has at least one earlier completed run. */
  hasPriorRuns: boolean;
  /** How many earlier completed runs. */
  priorRunCount: number;
  /** The immediately preceding run, when there is one. */
  lastRun?: { runId: string; task: string; summary?: string; auditStatus?: "verified" | "unverified" };
  /** The run in THIS session that this ask follows, when the host declared a continuation. */
  priorRunInSession?: string;
  /** True when this ask continues a previous run — host-declared when the host supplied the mode. */
  continuesPrevious: boolean;
  /** True when the same or a near-identical task has been run before. */
  repeatsPreviousTask: boolean;
  /** The block to serve, or "" when the project has no history to state. */
  text: string;
}

/** Which mode a run is in. `new` = this run carries no earlier run of this session. */
export type SessionMode = "new" | "continue";

const SESSION_MODE_TASK_CHARS = 160;

function shortenTask(task: string, chars = SESSION_MODE_TASK_CHARS): string {
  const flat = String(task || "").replace(/\s+/g, " ").trim();
  return flat.length > chars ? `${flat.slice(0, chars)}…` : flat;
}

/** What this session is, stated from the project's own run index. Never throws. */
export function sessionModeNotice(
  root: string,
  task: string,
  opts?: { excludeRunId?: string; hostMode?: SessionMode; hostPriorRunId?: string },
): SessionModeNotice {
  // The host's value is the authority; anything else is not a host value.
  const hostMode: SessionMode | undefined =
    opts?.hostMode === "continue" ? "continue" : opts?.hostMode === "new" ? "new" : undefined;
  const empty: SessionModeNotice = {
    mode: hostMode === "continue" ? "continue" : "new",
    modeSource: hostMode ? "host" : "inferred",
    hasPriorRuns: false,
    priorRunCount: 0,
    continuesPrevious: hostMode === "continue",
    repeatsPreviousTask: false,
    text: "",
  };
  try {
    const sessions = Object.values(readIndex(root).sessions)
      .filter((session) => !!session.stopReason && session.runId !== opts?.excludeRunId)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const repeats = findRepeatTaskRuns(root, task, { excludeRunId: opts?.excludeRunId });
    /**
     * HOST TRUTH WINS, and when it is present the wording is not consulted at all. A continuation
     * whose ask reads as self-contained is still a continuation, and a fresh session whose ask
     * repeats an old task is still fresh — the repeat is reported as a repeat, not as the mode.
     */
    const inferredContinuation = isDeicticFollowUp(normalizeTaskText(task)) || repeats.length > 0;
    const continuesPrevious = hostMode ? hostMode === "continue" : inferredContinuation;
    const modeSource: "host" | "inferred" = hostMode ? "host" : "inferred";
    const mode: SessionMode = continuesPrevious ? "continue" : "new";
    const priorRunInSession =
      hostMode === "continue" && opts?.hostPriorRunId ? opts.hostPriorRunId : undefined;

    if (!sessions.length) {
      // No recorded runs: with no host signal there is nothing to state; a host-declared
      // continuation still is, because the run carries a receipt the index does not hold.
      if (hostMode !== "continue") return { ...empty, repeatsPreviousTask: repeats.length > 0 };
      return {
        ...empty,
        continuesPrevious: true,
        ...(priorRunInSession ? { priorRunInSession } : {}),
        text: [
          "## SESSION MODE",
          "This is a CONTINUATION: the user did not start a new session, so this ask follows work already done in it.",
          ...(priorRunInSession ? [`The run this session is continuing — ${priorRunInSession}.`] : []),
          "The project index holds no completed-run record of that work, so read the state on disk before assuming what it produced.",
        ].join("\n"),
      };
    }
    const last = sessions[0];

    const lines: string[] = ["## SESSION MODE"];
    if (mode === "continue") {
      lines.push(
        hostMode
          ? "This is a CONTINUATION: the user did not start a new session, so this ask follows the run already done in it."
          : `This is a CONTINUATION: ${sessions.length} earlier completed run(s) exist in this project, and this ask reads as a follow-up.`,
      );
    } else {
      lines.push(
        hostMode
          ? "This is a NEW session: no earlier run's conversation was carried into this run, whatever this ask's wording suggests."
          : `This is a NEW session in a project that has ${sessions.length} earlier completed run(s).`,
        "The ask below stands on its own; earlier runs are context for what already exists, not instructions for this one.",
      );
    }
    if (priorRunInSession) {
      lines.push(
        `The run this session is continuing — ${priorRunInSession}` +
          `${priorRunInSession === last.runId ? "" : " (not the project's most recent run)"}; its receipt is in this context.`,
      );
    }
    if (!hostMode) {
      lines.push(
        "No explicit session signal reached this run, so the mode above was read from the ask's wording — treat it as a guess, and state it plainly if the work is in fact a continuation.",
      );
    }
    lines.push(
      "Most recent prior run — " + last.runId + (mode === "continue" &&
        (!priorRunInSession || priorRunInSession === last.runId) ? ": " + shortenTask(last.task) : ""),
      ...(last.auditStatus ? [`  audit: ${last.auditStatus}`] : []),
    );
    if (repeats.length) {
      lines.push(
        `The same or a near-identical task has been run before (${repeats.length}×). Its result is NOT the current ask: if the user is asking again, something about that result fell short — establish what, before repeating it.`,
      );
    }
    lines.push(
      "History can describe files that were changed or deleted. Check the current workspace before relying on any path.",
      "If THIS ask names work that already exists, decide deliberately whether it is a change to that work or a new implementation of it, and say which you chose.",
      /**
       * MEASURED (nordfix - Kopi, 2026-09-23): a genuinely NEW concept prompt in a project whose copied
       * history held five earlier redesign runs still converged on the existing implementation — its
       * plan was to rewrite `HeroPoster.tsx`, the file a prior run had written. The prompt was new; the
       * workspace and this index were not, and "decide whether it is a change" left the existing file
       * as the centre of gravity. Stating the precedence is what stops that.
       */
      "PRECEDENCE WHEN THE ASK NAMES A NEW DIRECTION: inspect the current files before relying on previous work.",
      "Implement the direction THIS ask gives, in full. Reuse an existing file, component or pattern only where it genuinely serves the new direction;",
      "do NOT narrow the ask to what is easiest to bolt onto the current implementation, and do not treat a prior run's structure as a requirement.",
      "State in one line whether you are extending the prior work or replacing it.",
    );
    return {
      mode,
      modeSource,
      hasPriorRuns: true,
      priorRunCount: sessions.length,
      lastRun: {
        runId: last.runId,
        task: String(last.task || ""),
        ...(last.summary ? { summary: String(last.summary) } : {}),
        ...(last.auditStatus ? { auditStatus: last.auditStatus } : {}),
      },
      ...(priorRunInSession ? { priorRunInSession } : {}),
      continuesPrevious,
      repeatsPreviousTask: repeats.length > 0,
      text: lines.join("\n"),
    };
  } catch {
    return empty;
  }
}

/**
 * Prior runs of the same / near-identical task in this project (3.2).
 * Reads the sessions index only; capped scan; never throws — a missing or
 * corrupt index just yields no repeats.
 *
 * ONLY FINISHED RUNS COUNT. MEASURED (session-mode live check, 2026-09-23): the run in progress is
 * already in the index, so its own ask was an EXACT match for itself and every run was served
 * "The same or a near-identical task has been run before (1×) … something about that result fell
 * short". A run with no `stopReason` has no result to have fallen short, so it is not a prior run —
 * and `sessionModeNotice` states the same thing by filtering its history on `stopReason` too.
 */
export function findRepeatTaskRuns(
  root: string,
  task: string,
  opts?: { excludeRunId?: string },
): RepeatTaskRun[] {
  try {
    const norm = normalizeTaskText(task);
    if (!norm) return [];
    const terms = new Set(norm.split(" "));
    const entries = Object.values(readIndex(root).sessions)
      .filter((s) => s.runId !== opts?.excludeRunId && !!s.stopReason)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, REPEAT_TASK_SCAN_CAP);
    const hits: RepeatTaskRun[] = [];
    for (const s of entries) {
      const sNorm = normalizeTaskText(s.task);
      if (!sNorm) continue;
      let match = sNorm === norm;
      if (!match) {
        const sTerms = new Set(sNorm.split(" "));
        const inter = [...terms].filter((t) => sTerms.has(t)).length;
        const union = new Set([...terms, ...sTerms]).size;
        match = union > 0 && inter / union >= REPEAT_TASK_JACCARD;
      }
      if (match) {
        hits.push({
          runId: s.runId,
          task: s.task,
          startedAt: s.startedAt,
          stopReason: s.stopReason,
          summary: s.summary,
          auditStatus: s.auditStatus,
          auditSummary: s.auditSummary,
          verifiedEvidence: s.verifiedEvidence,
        });
      }
    }
    return hits;
  } catch {
    return [];
  }
}

export interface SessionInfo {
  runId: string;
  file: string;
  modifiedAt: number;
  eventCount: number;
  /** Initial ask — primary label in the UI. */
  task: string;
  startedAt: number;
  finishedAt?: number;
  stopReason?: string;
  summary?: string;
  auditStatus?: "verified" | "unverified";
  auditSummary?: string;
  verifiedEvidence?: string[];
  attachmentCount?: number;
}

/** Pull task/result from a jsonl when the index is missing (legacy sessions). */
function metaFromJsonl(file: string, runId: string): Partial<SessionMeta> {
  let task = "";
  let startedAt: number | undefined;
  let finishedAt: number | undefined;
  let stopReason: string | undefined;
  let summary: string | undefined;
  let auditStatus: "verified" | "unverified" | undefined;
  let auditSummary: string | undefined;
  let verifiedEvidence: string[] | undefined;
  let attachmentCount = 0;
  let eventCount = 0;
  const scan = forEachJsonlLine(file, (line) => {
    if (!line.trim()) return;
    eventCount += 1;
    if (!line.includes('"type"')) return;
    try {
      const ev = JSON.parse(line) as EngineEvent;
      if (ev.type === "run" && !task) {
        task = String(ev.data?.task ?? "").trim();
        startedAt = ev.timestamp;
        if (Array.isArray(ev.data?.attachmentMeta)) {
          attachmentCount = ev.data.attachmentMeta.length;
        }
      }
      if (ev.type === "result") {
        finishedAt = ev.timestamp;
        stopReason = String(ev.data?.stopReason ?? "");
        summary = String(ev.data?.summary ?? "").slice(0, 400);
        const audit = taskAuditMeta(ev.data);
        auditStatus = audit.auditStatus;
        auditSummary = audit.auditSummary;
        verifiedEvidence = audit.verifiedEvidence;
      }
    } catch {
      // skip
    }
  });
  if (!scan.ok) return {};
  return {
    runId,
    task: task || "(untitled run)",
    startedAt: startedAt ?? 0,
    finishedAt,
    stopReason,
    summary,
    auditStatus,
    auditSummary,
    verifiedEvidence,
    attachmentCount,
    eventCount,
  };
}

export function listSessions(root: string): SessionInfo[] {
  const dir = sessionsDir(root);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }

  const index = readIndex(root);
  let indexDirty = false;

  const out: SessionInfo[] = files.map((f) => {
    const full = path.join(dir, f);
    const runId = f.replace(/\.jsonl$/, "");
    const stat = fs.statSync(full);
    let meta = index.sessions[runId];
    if (!meta?.task) {
      const recovered = metaFromJsonl(full, runId);
      meta = {
        runId,
        task: recovered.task || "(untitled run)",
        startedAt: recovered.startedAt || stat.mtimeMs,
        finishedAt: recovered.finishedAt,
        stopReason: recovered.stopReason,
        summary: recovered.summary,
        auditStatus: recovered.auditStatus,
        auditSummary: recovered.auditSummary,
        verifiedEvidence: recovered.verifiedEvidence,
        attachmentCount: recovered.attachmentCount,
        eventCount: recovered.eventCount,
      };
      index.sessions[runId] = meta;
      indexDirty = true;
    }
    const eventCount =
      meta.eventCount ??
      countJsonlLines(full) ??
      0;
    return {
      runId,
      file: full,
      modifiedAt: stat.mtimeMs,
      eventCount,
      task: meta.task,
      startedAt: meta.startedAt || stat.mtimeMs,
      finishedAt: meta.finishedAt,
      stopReason: meta.stopReason,
      summary: meta.summary,
      auditStatus: meta.auditStatus,
      auditSummary: meta.auditSummary,
      verifiedEvidence: meta.verifiedEvidence,
      attachmentCount: meta.attachmentCount,
    };
  });

  if (indexDirty) writeIndex(root, index);

  return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export function loadSession(root: string, runId: string): EngineEvent[] {
  const safe = String(runId ?? "").replace(/[^\w.\-]+/g, "");
  if (!safe || safe !== runId) return [];
  const file = path.join(sessionsDir(root), `${safe}.jsonl`);
  const events: EngineEvent[] = [];
  forEachJsonlLine(file, (line) => {
    if (!line.trim()) return;
    try {
      events.push(JSON.parse(line) as EngineEvent);
    } catch {
      // Skip corrupt lines rather than failing the whole load.
    }
  });
  return events;
}

/**
 * Bounded replay read for the SESSIONS UI.
 *
 * Keeps only the newest `maxEvents` events (a transcript is read top-down; the oldest
 * rows are the ones a reader scrolls away from first) and counts the rest, so a very
 * long legacy session cannot allocate every parsed object just to render a transcript.
 * `loadSession` remains the complete read for callers that need every row. When the cap
 * is hit the caller adds an explicit marker naming the kept/omitted counts and the file
 * — a bounded replay can never look like a complete one.
 */
function loadSessionReplay(
  root: string,
  runId: string,
  maxEvents: number,
): { events: EngineEvent[]; totalEvents: number; file: string | null; fileBytes: number } {
  const safe = String(runId ?? "").replace(/[^\w.\-]+/g, "");
  if (!safe || safe !== runId) return { events: [], totalEvents: 0, file: null, fileBytes: 0 };
  const file = path.join(sessionsDir(root), `${safe}.jsonl`);
  const ring: EngineEvent[] = [];
  let slot = 0;
  let totalEvents = 0;
  const scan = forEachJsonlLine(file, (line) => {
    if (!line.trim()) return;
    let event: EngineEvent;
    try {
      event = JSON.parse(line) as EngineEvent;
    } catch {
      return;
    }
    totalEvents += 1;
    if (ring.length < maxEvents) {
      ring.push(event);
    } else {
      ring[slot] = event;
      slot = (slot + 1) % maxEvents;
    }
  });
  if (!scan.ok) return { events: [], totalEvents: 0, file: null, fileBytes: 0 };
  const events = ring.length < maxEvents
    ? ring
    : ring.slice(slot).concat(ring.slice(0, slot));
  return { events, totalEvents, file, fileBytes: scan.bytes };
}

/** Explicit first row describing a replay that was bounded instead of materialised whole. */
function replayBoundMarker(file: string, kept: number, omitted: number, fileBytes: number): EngineEvent {
  const relative = file.replace(/\\/g, "/");
  return annotateEvent("status", {
    message:
      `session replay bounded: showing the latest ${kept.toLocaleString()} of ` +
      `${(kept + omitted).toLocaleString()} events (${omitted.toLocaleString()} older events kept on disk at ${relative}).`,
    replayBounds: {
      bounded: true,
      field: "events",
      kept,
      omitted,
      fileBytes,
      note:
        "the transcript file keeps every event; only this UI replay is windowed to the newest events",
    },
  });
}

/** Full recoverable payload for the SESSIONS UI. */
export function loadSessionBundle(
  root: string,
  runId: string,
): { meta: SessionInfo | null; events: EngineEvent[] } {
  const replay = loadSessionReplay(root, runId, SESSION_REPLAY_MAX_EVENTS);
  let events = replay.events;
  if (replay.totalEvents > events.length && replay.file) {
    events = [
      replayBoundMarker(replay.file, events.length, replay.totalEvents - events.length, replay.fileBytes),
      ...events,
    ];
  }
  const listed = listSessions(root).find((s) => s.runId === runId) ?? null;
  if (!listed && !events.length) return { meta: null, events: [] };
  if (listed) {
    return { meta: { ...listed, eventCount: listed.eventCount ?? replay.totalEvents }, events };
  }
  const recovered = metaFromJsonl(
    path.join(sessionsDir(root), `${runId}.jsonl`),
    runId,
  );
  return {
    meta: {
      runId,
      file: path.join(sessionsDir(root), `${runId}.jsonl`),
      modifiedAt: recovered.finishedAt || recovered.startedAt || Date.now(),
      eventCount: replay.totalEvents || events.length,
      task: recovered.task || "(untitled run)",
      startedAt: recovered.startedAt || Date.now(),
      finishedAt: recovered.finishedAt,
      stopReason: recovered.stopReason,
      summary: recovered.summary,
      auditStatus: recovered.auditStatus,
      auditSummary: recovered.auditSummary,
      verifiedEvidence: recovered.verifiedEvidence,
      attachmentCount: recovered.attachmentCount,
    },
    events,
  };
}

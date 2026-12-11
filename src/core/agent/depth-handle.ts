// DEPTH HANDLES — the head keeps a handle, the depth stays in the child.
//
// The measured failure this module exists for (`run_mukzppg6_9pfm66`, the NORDFIX.dk
// redesign, 2026-09-28): five analyze packages were dispatched, every one of them read
// its units, and 19 of the 20 package runs across the batches died on their per-package
// token allowance. The parent then held summaries it could not check and a fan-out that
// could not be re-run — because there was no way back into the child that had the depth.
// A delegated package was one-shot: it returned text, the run directory stayed on disk,
// and nothing could address it again.
//
// Three things are therefore separated here:
//
//  1. THE HANDLE. `child:<runId>` addresses the child's own run directory, which already
//     exists at `.clasp/runs/<runId>/` with its ledger, evidence bodies and input. A
//     handle is durable (it is a directory name), unique per dispatch, and cheap.
//
//  2. THE BANDED SELF-VIEW. Every child that ran at all — finished, blocked, or killed by
//     its allowance — gets a B0–B3 + E view written into its own run directory. The child
//     compacts itself when its `finish` carries bands; otherwise the host lifts the same
//     bands mechanically from the child's own report, so a follow-up never depends on the
//     child having cooperated. E carries exact pins (evidence:// refs, path:line, quotes)
//     that resolve to bytes on disk, so a claim can be re-checked without re-reading.
//
//  3. THE RECEIPT. What the head receives is `{whatWasDone, evidenceRefs, confidence,
//     openQuestions, handle}` — never the body. The bodies stay in the child's run dir,
//     reachable by `evidence_open` on a pin or by `ask_child` when interpretation is
//     actually needed.
//
// This is the draft-then-verify shape: the receipt is the draft, `ask_child` is the
// verification, and it is paid for only when the head asks. The governor below is what
// makes paying once cheap by construction — a bands-only answer is a single bounded
// provider call with no tools in it, so it cannot become the same blowup with more steps.
//
// Nothing here calls a model except `answerFromBands`, and that function is given its
// allowance as an argument so the arithmetic is testable without a provider.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import { tokenize, termHit } from "../memory/capsule";
import { estimateTokens, type ChatMessage, type Provider } from "../providers/types";
import type { ReasoningConfig } from "../kernel/contracts";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** The reconstruction bands, hot first, exact last. Same names the memory lane serves. */
export type ChildDepthBand = "B0" | "B1" | "B2" | "B3" | "E";
export const CHILD_DEPTH_BANDS: ChildDepthBand[] = ["B0", "B1", "B2", "B3", "E"];
export const CHILD_BAND_LABELS: Record<ChildDepthBand, string> = {
  B0: "cue",
  B1: "grasp",
  B2: "enact",
  B3: "calibration",
  E: "exact",
};

export const CHILD_HANDLE_PREFIX = "child:";

/** `child:<runId>` — the only address a head needs. */
export function childHandle(childRunId: string): string {
  return `${CHILD_HANDLE_PREFIX}${String(childRunId || "").trim()}`;
}

/** The run id inside a handle, or null when the string is not a handle. */
export function childRunIdFromHandle(handle: string): string | null {
  const raw = String(handle || "").trim();
  if (!raw) return null;
  if (!raw.startsWith(CHILD_HANDLE_PREFIX)) return null;
  const runId = raw.slice(CHILD_HANDLE_PREFIX.length).trim();
  return isSafeRunId(runId) ? runId : null;
}

/** Run ids become directory names, so they are validated before they are joined. */
export function isSafeRunId(runId: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(String(runId || "").trim());
}

export type ChildDepthRole = "analyze" | "implement";

/**
 * One exact pin. `ref` is an ADDRESS that can be reopened (an evidence:// reference, a
 * path with a line, or a URL); `quote` is text that was read there, verbatim, when the
 * child quoted it. A pin with only a ref is still worth carrying: it is where to look,
 * not a claim that the text is already known.
 */
export interface ChildExactPin {
  ref: string;
  note?: string;
  quote?: string;
}

/** The child's compacted self-view — what a follow-up question is answered from. */
export interface ChildBandView {
  schemaVersion: 1;
  /** `child:<runId>`. */
  handle: string;
  /** The child's own run directory name. */
  runId: string;
  /** The run that dispatched this child. */
  parentRunId: string;
  role: ChildDepthRole;
  /** B0's source: the work package goal as it was dispatched. */
  goal: string;
  /** The units this package owned (its scope). */
  units: string[];
  stopReason: string;
  accepted: boolean;
  blocked: boolean;
  auditStatus?: "verified" | "unverified";
  B0: string;
  B1: string;
  B2: string;
  B3: string;
  exact: ChildExactPin[];
  evidenceRefs: string[];
  openQuestions: string[];
  /** `child` when the child published its own bands; `host` when they were lifted. */
  writtenBy: "child" | "host";
  writtenAt: string;
  iterations?: number;
  usage?: { prompt: number; completion: number };
  /** Project-relative directory holding the uncompacted bodies. */
  bodyDir: string;
  /** The child's own result body, kept as an address rather than a copy. */
  bodyRef?: string;
}

export type ChildReceiptConfidence = "high" | "medium" | "low";

/** What the head receives in place of a body. */
export interface ChildReceipt {
  handle: string;
  whatWasDone: string;
  evidenceRefs: string[];
  confidence: ChildReceiptConfidence;
  confidenceBasis: string;
  openQuestions: string[];
  /** Where the bodies are, in project-relative terms, and how to ask again. */
  detail: string;
  bandsAvailable: boolean;
}

// ---------------------------------------------------------------------------
// Bounds — every one of them is a ceiling the query-back cannot talk its way past
// ---------------------------------------------------------------------------

/**
 * The per-ask allowance, clamped. It bounds INPUT PLUS OUTPUT, because a query-back that
 * can grow its own prompt is not bounded: the bands get fitted to what is left after the
 * answer reserve, and a question that cannot fit is refused by name instead of being
 * silently truncated.
 */
export const ASK_CHILD_MIN_TOKENS = 1_200;
export const ASK_CHILD_MAX_TOKENS = 12_000;
export const ASK_CHILD_DEFAULT_TOKENS = 4_000;
/** The answer's own hard ceiling, whatever allowance was granted. */
export const ASK_CHILD_ANSWER_MAX_TOKENS = 1_200;
/** Bands served to a query-back: a projection, never the transcript. */
export const ASK_CHILD_BAND_CHAR_BUDGET = 12_000;
const ASK_CHILD_MAX_PINS = 12;
const ASK_CHILD_MAX_QUESTION_CHARS = 2_000;

/**
 * THE SECOND PRICE POINT, AND WHY IT IS A DIFFERENT TIER.
 *
 * `allowFetch: true` is the verification the head pays for only when it actually needs
 * it: the child re-opens its own units through read-only tools instead of answering from
 * bands alone. That cannot cost the same as a bands-only ask — the harness's own agent
 * loop refuses to make its first provider call unless the allowance clears the prompt
 * plus `promptUncertaintyReserve` (loop.ts:6130-6135), and a package-shaped prompt is
 * tens of thousands of tokens. Handing this tier a small allowance would produce a run
 * that dies on `budget` before its first call, which is precisely the failure the
 * governor exists to prevent. So the fetch tier has its own floor, its own (smaller)
 * count limits and its own ceiling, and a bands-only ask is never allowed to pay for it.
 */
export const ASK_CHILD_FETCH_MIN_TOKENS = 30_000;
export const ASK_CHILD_FETCH_MAX_TOKENS = 60_000;
/** Rounds and calls the fetch tier may spend: three reads, then it must answer. */
export const ASK_CHILD_FETCH_MAX_ROUNDS = 3;
export const ASK_CHILD_FETCH_MAX_CALLS = 6;
export const ASK_CHILD_TOOL_OUTPUT_CHARS = 2_400;
/**
 * The wall clock of one query-back. Derived from the allowance at the measured child
 * rate, floored at one useful pass and capped so a hung provider cannot hold the parent
 * for a child's full 15-minute ceiling.
 */
export const ASK_CHILD_WALL_CLOCK_FLOOR_MS = 60_000;
export const ASK_CHILD_WALL_CLOCK_CEILING_MS = 240_000;
export const ASK_CHILD_FETCH_WALL_CLOCK_FLOOR_MS = 120_000;
export const ASK_CHILD_FETCH_WALL_CLOCK_CEILING_MS = 300_000;
export const ASK_CHILD_TOKENS_PER_SECOND = 250;

/** Which price point a query-back is: bands-only (cheap) or re-fetch (opt-in). */
export type AskTier = "bands" | "fetch";

export interface AskTierLimits {
  maxPerRun: number;
  maxPerChild: number;
  tokenCeiling: number;
  minTokens: number;
  maxTokens: number;
  defaultTokens: number;
  wallClockFloorMs: number;
  wallClockCeilingMs: number;
}

export const ASK_CHILD_TIER_LIMITS: Record<AskTier, AskTierLimits> = {
  bands: {
    maxPerRun: 12,
    maxPerChild: 4,
    tokenCeiling: 48_000,
    minTokens: ASK_CHILD_MIN_TOKENS,
    maxTokens: ASK_CHILD_MAX_TOKENS,
    defaultTokens: ASK_CHILD_DEFAULT_TOKENS,
    wallClockFloorMs: ASK_CHILD_WALL_CLOCK_FLOOR_MS,
    wallClockCeilingMs: ASK_CHILD_WALL_CLOCK_CEILING_MS,
  },
  fetch: {
    maxPerRun: 2,
    maxPerChild: 1,
    tokenCeiling: 120_000,
    minTokens: ASK_CHILD_FETCH_MIN_TOKENS,
    maxTokens: ASK_CHILD_FETCH_MAX_TOKENS,
    defaultTokens: ASK_CHILD_FETCH_MIN_TOKENS,
    wallClockFloorMs: ASK_CHILD_FETCH_WALL_CLOCK_FLOOR_MS,
    wallClockCeilingMs: ASK_CHILD_FETCH_WALL_CLOCK_CEILING_MS,
  },
};

export function normalizeAskBudget(raw: unknown, tier: AskTier = "bands"): number {
  const limits = ASK_CHILD_TIER_LIMITS[tier];
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return limits.defaultTokens;
  return Math.max(limits.minTokens, Math.min(limits.maxTokens, n));
}

export function askChildWallClockMs(budgetTokens: number, tier: AskTier = "bands"): number {
  const limits = ASK_CHILD_TIER_LIMITS[tier];
  const budget = Math.max(0, Math.floor(Number(budgetTokens) || 0));
  const derived = Math.round((budget / ASK_CHILD_TOKENS_PER_SECOND) * 1000);
  return Math.max(
    limits.wallClockFloorMs,
    Math.min(limits.wallClockCeilingMs, derived || limits.wallClockFloorMs),
  );
}

// ---------------------------------------------------------------------------
// Where a child's depth lives
// ---------------------------------------------------------------------------

export const CHILD_BANDS_FILE = "child-bands.json";
export const CHILD_HANDLE_INDEX_FILE = "child-handles.json";
const RUNS_DIR = path.join(".clasp", "runs");

export function childRunDir(root: string, runId: string): string {
  return path.join(root, RUNS_DIR, runId);
}

/**
 * The dispatcher a child run id was minted from (`<parent>_b<N>_pkg<M>`, or the first
 * shape `<parent>_pkg<M>`). Used only as a provisional value by a child that is
 * publishing its own bands; the dispatcher always rewrites it with the id it holds.
 */
export function parentRunIdOf(childRunId: string): string {
  const raw = String(childRunId || "").trim();
  const match = /^(.*?)(?:_b\d+)?_pkg\d+$/.exec(raw);
  return match ? match[1] : "";
}

/** Project-relative, so a receipt never leaks an absolute host path. */
export function childRunDirRel(runId: string): string {
  return `${RUNS_DIR.split(path.sep).join("/")}/${runId}`;
}

export function childBandsPath(root: string, runId: string): string {
  return path.join(childRunDir(root, runId), CHILD_BANDS_FILE);
}

export function childHandleIndexPath(root: string, parentRunId: string): string {
  return path.join(childRunDir(root, parentRunId), CHILD_HANDLE_INDEX_FILE);
}

/** Writes are atomic (temp + rename) so a half-written view is never read back. */
function writeJsonAtomic(file: string, value: unknown): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(temp, file);
    return true;
  } catch {
    return false;
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function asString(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function asStringArray(value: unknown, max: number, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = asString(item, max);
    if (!text || out.includes(text)) continue;
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Normalize a view read off disk. A damaged or foreign file yields null rather than a
 * half-view: an answer built on invented bands would be worse than a stated refusal.
 */
export function normalizeChildBandView(raw: unknown): ChildBandView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const runId = asString(obj.runId, 200);
  if (!isSafeRunId(runId)) return null;
  const exact: ChildExactPin[] = [];
  if (Array.isArray(obj.exact)) {
    for (const item of obj.exact) {
      if (!item || typeof item !== "object") continue;
      const pin = item as Record<string, unknown>;
      const ref = asString(pin.ref, 500);
      if (!ref) continue;
      exact.push({
        ref,
        ...(asString(pin.note, 300) ? { note: asString(pin.note, 300) } : {}),
        ...(asString(pin.quote, 400) ? { quote: asString(pin.quote, 400) } : {}),
      });
      if (exact.length >= ASK_CHILD_MAX_PINS * 2) break;
    }
  }
  const usage = obj.usage as { prompt?: unknown; completion?: unknown } | undefined;
  const view: ChildBandView = {
    schemaVersion: 1,
    handle: childHandle(runId),
    runId,
    parentRunId: asString(obj.parentRunId, 200),
    role: obj.role === "implement" ? "implement" : "analyze",
    goal: asString(obj.goal, 2_000),
    units: asStringArray(obj.units, 500, 24),
    stopReason: asString(obj.stopReason, 60) || "unknown",
    accepted: obj.accepted === true,
    blocked: obj.blocked === true,
    ...(obj.auditStatus === "verified" || obj.auditStatus === "unverified"
      ? { auditStatus: obj.auditStatus }
      : {}),
    B0: asString(obj.B0, 2_000),
    B1: asString(obj.B1, 4_000),
    B2: asString(obj.B2, 4_000),
    B3: asString(obj.B3, 4_000),
    exact,
    evidenceRefs: asStringArray(obj.evidenceRefs, 400, 24),
    openQuestions: asStringArray(obj.openQuestions, 400, 12),
    writtenBy: obj.writtenBy === "child" ? "child" : "host",
    writtenAt: asString(obj.writtenAt, 40) || new Date(0).toISOString(),
    ...(Number.isFinite(Number(obj.iterations)) ? { iterations: Number(obj.iterations) } : {}),
    ...(usage
      ? {
          usage: {
            prompt: Math.max(0, Math.floor(Number(usage.prompt) || 0)),
            completion: Math.max(0, Math.floor(Number(usage.completion) || 0)),
          },
        }
      : {}),
    bodyDir: asString(obj.bodyDir, 400) || childRunDirRel(runId),
    ...(asString(obj.bodyRef, 400) ? { bodyRef: asString(obj.bodyRef, 400) } : {}),
  };
  // A bands file with no bands at all is not a view; it is a broken file.
  const carries = [view.B0, view.B1, view.B2, view.B3, view.exact.length ? "E" : ""].some(
    (value) => String(value).trim().length > 0,
  );
  return carries ? view : null;
}

export function writeChildBandView(root: string, view: ChildBandView): boolean {
  if (!isSafeRunId(view.runId)) return false;
  return writeJsonAtomic(childBandsPath(root, view.runId), { ...view, schemaVersion: 1 });
}

export function readChildBandView(root: string, runId: string): ChildBandView | null {
  if (!isSafeRunId(runId)) return null;
  return normalizeChildBandView(readJson(childBandsPath(root, runId)));
}

/**
 * The parent run's handle index. Kept beside the parent's own ledger so the macro half of
 * a later compile can list what this run already delegated without scanning every run
 * directory on disk.
 */
export function registerChildHandle(root: string, view: ChildBandView): boolean {
  const index = readChildHandleIndex(root, view.parentRunId);
  const rest = index.filter((entry) => entry.handle !== view.handle);
  rest.push(view);
  // Bounded: the index is a working set, not an archive. The run directories keep the
  // whole history; `listChildHandles` still finds older children by scan.
  const kept = rest.slice(-24);
  return writeJsonAtomic(childHandleIndexPath(root, view.parentRunId), {
    schemaVersion: 1,
    parentRunId: view.parentRunId,
    children: kept,
  });
}

export function readChildHandleIndex(root: string, parentRunId: string): ChildBandView[] {
  if (!isSafeRunId(parentRunId)) return [];
  const raw = readJson(childHandleIndexPath(root, parentRunId));
  const children = (raw as { children?: unknown } | undefined)?.children;
  if (!Array.isArray(children)) return [];
  const out: ChildBandView[] = [];
  for (const entry of children) {
    const view = normalizeChildBandView(entry);
    if (view) out.push(view);
  }
  return out;
}

/**
 * Children of one parent, by index first and by scan second. The scan is what makes a
 * handle durable across sessions: a child whose run directory exists is addressable even
 * when the index was never written (an older harness, or a host that died mid-batch).
 */
export function listChildHandles(
  root: string,
  parentRunId: string,
  opts: { limit?: number; includeScanned?: boolean } = {},
): ChildBandView[] {
  const limit = Math.max(1, Math.floor(Number(opts.limit) || 24));
  const indexed = readChildHandleIndex(root, parentRunId);
  const seen = new Set(indexed.map((view) => view.runId));
  const out = [...indexed];
  if (opts.includeScanned === false) return out.slice(-limit);
  if (parentRunId && !isSafeRunId(parentRunId)) return out.slice(-limit);
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(root, RUNS_DIR));
  } catch {
    return out.slice(-limit);
  }
  // Dispatch ids are `${parentRunId}_b<N>_pkg<M>` (current) or `${parentRunId}_pkg<M>`
  // (the first shape, whose reuse is documented in delegatedChildRunId).
  const pattern = new RegExp(
    `^${parentRunId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:_b\\d+)?_pkg\\d+$`,
  );
  for (const name of names.sort()) {
    if (!pattern.test(name) || seen.has(name)) continue;
    const view = readChildBandView(root, name);
    if (!view) continue;
    seen.add(name);
    out.push(view);
  }
  return out.slice(-limit);
}

/** A dispatch id, in either shape, so a scan can tell a child from an ordinary run. */
const CHILD_RUN_ID = /^(.*?)(?:_b\d+)?_pkg\d+$/;

/**
 * UNITS A PRIOR SESSION'S PACKAGES ALREADY RETURNED — for seeding a resumed run's coverage.
 *
 * `engine-session.ts`'s `delegatedCoverage` map is per-process: it exists to stop the SAME run buying
 * the same unit group twice, and MEASURED (`run_mumb00z1_wl8m9a`) it did that job. What it could not do
 * is survive a session: a resumed run started with an empty map, so every unit a previous session's
 * children had already returned was re-dispatched and re-bought — the phase-7 target's "must not
 * re-dispatch a covered unit". The handles are already durable (index first, run-directory scan
 * second), and each one carries `units: string[]` — the scope it owned.
 *
 * THE REVERT PROOF'S OWN EXIT is here, inside the function the checks drive, and not at the caller:
 * `CLASP_REVERT_DELEGATION_COVERAGE_SEED=1` makes the seed empty, which is exactly the pre-7b world
 * (an empty map). A switch at the call site would be unreachable by any check — the §5c defect.
 */
export function coveredUnitsFromChildHandles(
  root: string,
  parentRunIds: string[],
  opts: { limit?: number; perParent?: number } = {},
): Array<{ unit: string; runId: string; at: string }> {
  if (process.env.CLASP_REVERT_DELEGATION_COVERAGE_SEED === "1") return [];
  const limit = Math.max(1, Math.floor(Number(opts.limit) || 64));
  const perParent = Math.max(1, Math.floor(Number(opts.perParent) || 24));
  const out: Array<{ unit: string; runId: string; at: string }> = [];
  const seen = new Set<string>();
  for (const parentRunId of parentRunIds) {
    const id = String(parentRunId || "").trim();
    if (!id || !isSafeRunId(id)) continue;
    for (const view of listChildHandles(root, id, { limit: perParent })) {
      // ONLY an accepted package covered its units. `delegatedCoverage` is written from accepted
      // results alone, and a handle exists for a child that died too — seeding from those would
      // suppress a legitimate re-dispatch of work nobody ever returned.
      if (view.accepted !== true) continue;
      for (const raw of view.units || []) {
        const unit = String(raw || "").replace(/\\/g, "/").trim();
        // A unit is a path-shaped scope; an empty or absurd one covers nothing worth claiming.
        if (!unit || unit.length > 500 || seen.has(unit)) continue;
        seen.add(unit);
        out.push({ unit, runId: view.runId, at: view.writtenAt || "" });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/**
 * The most recent children of ANY run under this project, newest first.
 *
 * This is what makes a handle outlive its dispatcher. `compileContext` runs once, at the
 * START of a run, so a run's own children cannot be in its own compiled macro half — but a
 * continuation session's head should still see the depth it already paid for, and every
 * one of those children is still resolvable because its run directory is still there.
 */
export function listRecentChildHandles(
  root: string,
  opts: { limit?: number; exclude?: string[]; includeScanned?: boolean } = {},
): ChildBandView[] {
  const limit = Math.max(1, Math.floor(Number(opts.limit) || 6));
  const excluded = new Set(opts.exclude || []);
  if (opts.includeScanned === false) return [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(root, RUNS_DIR));
  } catch {
    return [];
  }
  const views: ChildBandView[] = [];
  for (const name of names) {
    const match = CHILD_RUN_ID.exec(name);
    if (!match || excluded.has(name)) continue;
    const view = readChildBandView(root, name);
    if (view) views.push(view);
  }
  views.sort((a, b) => String(b.writtenAt).localeCompare(String(a.writtenAt)));
  return views.slice(0, limit);
}

/**
 * Resolve what the head typed into a real child. Accepted forms, in order:
 * `child:<runId>`, a bare run id, a `b1_pkg2`-style suffix unique to this run, and
 * `latest`/`last`. Anything ambiguous is refused with the candidates named — guessing
 * which child a question belongs to is how a verification answers the wrong package.
 */
export interface ChildResolution {
  ok: boolean;
  view?: ChildBandView;
  reason?: string;
  candidates?: string[];
}

export function resolveChildRef(
  root: string,
  ref: string,
  parentRunId: string,
): ChildResolution {
  const raw = String(ref || "").trim();
  if (!raw) return { ok: false, reason: "child is required" };
  const fromHandle = childRunIdFromHandle(raw);
  if (fromHandle) {
    const view = readChildBandView(root, fromHandle);
    if (view) return { ok: true, view };
    const known = listChildHandles(root, parentRunId, { limit: 24 }).map((item) => item.handle);
    return {
      ok: false,
      reason: `no banded self-view for ${raw}: the child's run directory carries no ${CHILD_BANDS_FILE} (it never started, or its run id belongs to another project)`,
      candidates: known,
    };
  }
  const available = listChildHandles(root, parentRunId, { limit: 24 });
  if (/^(latest|last|newest)$/i.test(raw)) {
    const view = available[available.length - 1];
    return view
      ? { ok: true, view }
      : { ok: false, reason: "this run has not dispatched a child yet — there is no latest handle" };
  }
  if (isSafeRunId(raw)) {
    const exact = readChildBandView(root, raw);
    if (exact) return { ok: true, view: exact };
  }
  const suffix = available.filter((view) => view.runId.endsWith(raw));
  if (suffix.length === 1) return { ok: true, view: suffix[0] };
  if (suffix.length > 1) {
    return {
      ok: false,
      reason: `"${raw}" matches ${suffix.length} children of this run; use the full handle`,
      candidates: suffix.map((view) => view.handle),
    };
  }
  return {
    ok: false,
    reason: `no child of this run matches "${raw}"`,
    candidates: available.map((view) => view.handle),
  };
}

// ---------------------------------------------------------------------------
// Deriving the bands — the child's own material, compacted
// ---------------------------------------------------------------------------

const ADDRESS_PATTERNS: RegExp[] = [
  /evidence:\/\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+/g,
  /https?:\/\/[^\s`)"'<>]+/g,
  /[A-Za-z0-9_@./\\-]*[A-Za-z0-9_-]\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|txt|html|css|scss|py|rs|go|java|rb|php|yml|yaml|toml|ini|sql)\b(?::\d+(?:-\d+)?)?/g,
];

function normalizeRef(ref: string): string {
  return ref.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/**
 * Exact pins lifted from what the child reported. The delegated package bar already
 * requires one line per unit naming its path and quoting what was read, so this is a
 * mechanical lift of the child's own report — not a second, weaker summary.
 */
export function extractExactPins(texts: string[], artifactPaths: string[] = []): ChildExactPin[] {
  const pins: ChildExactPin[] = [];
  const seen = new Set<string>();
  const add = (ref: string, quote?: string, note?: string): void => {
    const key = normalizeRef(ref).toLowerCase();
    if (!key || seen.has(key) || pins.length >= ASK_CHILD_MAX_PINS) return;
    seen.add(key);
    pins.push({
      ref: normalizeRef(ref).slice(0, 500),
      ...(quote ? { quote: quote.slice(0, 400) } : {}),
      ...(note ? { note: note.slice(0, 300) } : {}),
    });
  };
  for (const raw of texts) {
    const text = String(raw || "");
    if (!text.trim()) continue;
    // Quotations are pinned to the nearest address on their own line, so a quote can be
    // re-checked against the file it came from rather than floating free.
    for (const line of text.split(/\r?\n/)) {
      const quotes = [...line.matchAll(/`([^`\r\n]{6,200})`/g)].map((match) => match[1]);
      const addresses: string[] = [];
      for (const pattern of ADDRESS_PATTERNS) {
        for (const match of line.matchAll(pattern)) addresses.push(match[0]);
      }
      if (addresses.length) {
        for (const address of addresses) add(address, quotes[0]);
      } else {
        for (const quote of quotes) {
          if (pins.length >= ASK_CHILD_MAX_PINS) break;
          const ref = `quote:${crypto.createHash("sha1").update(quote).digest("hex").slice(0, 12)}`;
          add(ref, quote, "quotation from the child's own report (no address on its line)");
        }
      }
    }
  }
  for (const artifact of artifactPaths) {
    const value = String(artifact || "").trim();
    if (value) add(value, undefined, "workspace artifact reported by the child");
  }
  return pins;
}

function firstSentences(text: string, budget: number): string {
  const clean = String(text || "").replace(/\r/g, "").trim();
  if (clean.length <= budget) return clean;
  const cut = clean.slice(0, budget);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
  return (stop > budget * 0.4 ? cut.slice(0, stop + 1) : cut).trim();
}

export interface ChildBandInput {
  parentRunId: string;
  runId: string;
  role: ChildDepthRole;
  goal: string;
  units?: string[];
  stopReason: string;
  accepted: boolean;
  blocked?: boolean;
  auditStatus?: "verified" | "unverified";
  summary?: string;
  verified?: string;
  assessment?: string;
  unmet?: string[];
  unsupportedClaims?: string[];
  evidenceRefs?: string[];
  artifacts?: string[];
  iterations?: number;
  usage?: { prompt: number; completion: number };
  /** Bands the child published itself, when its finish carried them. */
  authored?: {
    B0?: string;
    B1?: string;
    B2?: string;
    B3?: string;
    exact?: Array<{ ref?: string; note?: string; quote?: string }>;
    openQuestions?: string[];
  };
}

/**
 * Build the banded self-view. Authored bands win where they exist (the child compacted
 * itself); every band they do not cover is lifted from the child's own report, so a
 * package that died on `budget` before publishing anything is still answerable.
 */
export function deriveChildBandView(input: ChildBandInput): ChildBandView {
  const summary = String(input.summary || "").trim();
  const verified = String(input.verified || "").trim();
  const authored = input.authored || {};
  const units = (input.units || []).map((unit) => String(unit || "").replace(/\\/g, "/").trim()).filter(Boolean);
  const pins = [
    ...(Array.isArray(authored.exact)
      ? authored.exact
          .map((pin) => ({
            ref: asString(pin?.ref, 500),
            ...(asString(pin?.note, 300) ? { note: asString(pin?.note, 300) } : {}),
            ...(asString(pin?.quote, 400) ? { quote: asString(pin?.quote, 400) } : {}),
          }))
          .filter((pin) => pin.ref)
      : []),
    ...extractExactPins([summary, verified, String(input.assessment || "")], input.artifacts || []),
  ].slice(0, ASK_CHILD_MAX_PINS);

  const openQuestions: string[] = [];
  const pushedOpen = (value: string): void => {
    const text = asString(value, 400);
    if (text && !openQuestions.includes(text) && openQuestions.length < 8) openQuestions.push(text);
  };
  for (const unmet of input.unmet || []) pushedOpen(`criterion not closed: ${unmet}`);
  for (const claim of input.unsupportedClaims || []) pushedOpen(`unsupported claim: ${claim}`);
  if (!input.accepted && input.stopReason === "budget") {
    pushedOpen("the package stopped on its token allowance: its bands are partial by construction");
  }
  if (!input.accepted && input.stopReason === "cancelled") {
    pushedOpen("the package was stopped by its wall clock: its bands may be missing the last units");
  }
  if (!input.accepted && input.stopReason === "error") {
    pushedOpen("the package failed with an error; only what it had already observed is in these bands");
  }
  if (input.blocked) pushedOpen("the package reported itself blocked");
  for (const question of authored.openQuestions || []) pushedOpen(question);
  if (input.accepted && !openQuestions.length && !pins.length) {
    pushedOpen("no exact pin was reported with this package's result");
  }

  const enact = [
    units.length ? `units: ${units.slice(0, 12).join(", ")}${units.length > 12 ? ` (+${units.length - 12})` : ""}` : "",
    (input.artifacts || []).length ? `workspace: ${input.artifacts!.slice(0, 8).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const calibration = [
    `stop=${input.stopReason}`,
    input.blocked ? "blocked" : "",
    `audit=${input.auditStatus || "not-run"}`,
    typeof input.iterations === "number" ? `iterations=${input.iterations}` : "",
    input.usage
      ? `tokens=${(Number(input.usage.prompt) || 0) + (Number(input.usage.completion) || 0)}`
      : "",
    (input.unmet || []).length ? `open criteria: ${input.unmet!.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    schemaVersion: 1,
    handle: childHandle(input.runId),
    runId: input.runId,
    parentRunId: input.parentRunId,
    role: input.role,
    goal: asString(input.goal, 2_000),
    units,
    stopReason: asString(input.stopReason, 60) || "unknown",
    accepted: input.accepted === true,
    blocked: input.blocked === true,
    ...(input.auditStatus ? { auditStatus: input.auditStatus } : {}),
    B0: asString(authored.B0, 2_000) || asString(input.goal, 2_000) || "(no cue recorded)",
    B1: asString(authored.B1, 4_000) || firstSentences(summary || input.goal, 1_400) || "(no result was reported)",
    B2:
      asString(authored.B2, 4_000) ||
      firstSentences([enact, summary.length > 1_400 ? summary.slice(1_400) : ""].filter(Boolean).join(" · "), 1_400) ||
      enact ||
      "(no enactment recorded)",
    B3: asString(authored.B3, 4_000) || calibration || "(no calibration recorded)",
    exact: pins,
    evidenceRefs: [
      ...new Set([
        ...(input.evidenceRefs || []).map((ref) => asString(ref, 400)).filter(Boolean),
        ...pins.map((pin) => pin.ref).filter((ref) => /^evidence:\/\//.test(ref)),
      ]),
    ].slice(0, 24),
    openQuestions,
    writtenBy: authored.B1 || authored.B2 || authored.B3 || authored.B0 ? "child" : "host",
    writtenAt: new Date().toISOString(),
    ...(typeof input.iterations === "number" ? { iterations: input.iterations } : {}),
    ...(input.usage ? { usage: input.usage } : {}),
    bodyDir: childRunDirRel(input.runId),
  };
}

// ---------------------------------------------------------------------------
// The receipt the head receives
// ---------------------------------------------------------------------------

/**
 * Confidence is computed from facts the host can see, never from the child's own prose:
 * an accepted, auditor-verified package with at least one exact pin is `high`; a package
 * that stopped on its allowance is `low` however confident its summary sounded.
 */
export function confidenceForView(view: ChildBandView): {
  confidence: ChildReceiptConfidence;
  basis: string;
} {
  const pins = view.exact.length;
  if (!view.accepted && (view.stopReason === "budget" || view.stopReason === "cancelled" || view.stopReason === "error")) {
    return {
      confidence: "low",
      basis: `stopped on ${view.stopReason} before acceptance; ${pins} exact pin(s) available from the partial run`,
    };
  }
  if (!view.accepted) {
    return { confidence: "low", basis: `not accepted (${view.stopReason}); ${pins} exact pin(s)` };
  }
  if (view.auditStatus === "verified" && pins > 0) {
    return { confidence: "high", basis: `accepted and auditor-verified, ${pins} exact pin(s)` };
  }
  if (view.auditStatus === "verified") {
    return { confidence: "medium", basis: "accepted and auditor-verified, no exact pin" };
  }
  return {
    confidence: "medium",
    basis: `accepted with audit ${view.auditStatus || "unrun"}; ${pins} exact pin(s)`,
  };
}

function digest(text: string, max: number): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function renderChildReceipt(view: ChildBandView): ChildReceipt {
  const { confidence, basis } = confidenceForView(view);
  const whatWasDone = [view.B1, view.B2]
    .map((band) => digest(band, 700))
    .filter(Boolean)
    .join(" | ");
  return {
    handle: view.handle,
    whatWasDone: whatWasDone || "(no result was reported)",
    evidenceRefs: view.evidenceRefs.slice(0, 6),
    confidence,
    confidenceBasis: basis,
    openQuestions: view.openQuestions.slice(0, 6),
    detail:
      `${childRunDirRel(view.runId)}/${CHILD_BANDS_FILE}` +
      (view.bodyRef ? ` · body ${view.bodyRef}` : "") +
      ` · ask again: ask_child {child:"${view.handle}", question, budget}`,
    bandsAvailable: true,
  };
}

/**
 * The pins a child left on disk, when nobody handed us its evidence references.
 *
 * A package that died on its allowance may never have produced a `taskAudit`, so the run's
 * own evidence directory is the only record of what it read and finished with — and it is
 * exactly the case the handle exists for. `finish-*` (the child's own body) is ranked first,
 * then real reads/renders, then everything else.
 */
export function evidenceRefsFromRunDir(root: string, runId: string, limit = 6): string[] {
  if (!isSafeRunId(runId)) return [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(childRunDir(root, runId), "evidence"));
  } catch {
    return [];
  }
  const rank = (id: string): number =>
    /^finish/.test(id) ? 0 : /^(read|read_files|browse|inspect|typed)/.test(id) ? 1 : 2;
  return names
    .filter((name) => name.endsWith(".txt"))
    .map((name) => name.slice(0, -".txt".length))
    .filter(isSafeRunId)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .slice(0, Math.max(1, limit))
    .map((id) => `evidence://${runId}/${id}`);
}

/**
 * Publish a child's depth: derive the view from the run's own facts, keep whatever bands
 * the child authored, write it into the child's run directory, and register the handle in
 * the dispatcher's index. Returns the receipt the head will see, or an error the caller
 * records — a child without a durable self-view gets no handle, because a handle that
 * cannot be resolved is worse than an honest body.
 */
export function publishChildDepth(
  root: string,
  facts: ChildDepthFacts,
): { view: ChildBandView; receipt: ChildReceipt; bandsPath: string } | { error: string } {
  if (!isSafeRunId(facts.runId)) return { error: `unsafe child run id: ${facts.runId}` };
  const existing = readChildBandView(root, facts.runId);
  const authored =
    existing && existing.writtenBy === "child"
      ? {
          B0: existing.B0,
          B1: existing.B1,
          B2: existing.B2,
          B3: existing.B3,
          ...(existing.exact.length ? { exact: existing.exact } : {}),
          ...(existing.openQuestions.length ? { openQuestions: existing.openQuestions } : {}),
        }
      : undefined;
  const handedIn = (facts.evidenceRefs || []).map((ref) => String(ref || "").trim()).filter(Boolean);
  const view = deriveChildBandView({
    ...facts,
    evidenceRefs: [
      ...new Set([...handedIn, ...evidenceRefsFromRunDir(root, facts.runId)]),
    ],
    ...(authored ? { authored } : {}),
  });
  if (!writeChildBandView(root, view)) {
    return { error: `could not write ${childRunDirRel(facts.runId)}/${CHILD_BANDS_FILE}` };
  }
  registerChildHandle(root, view);
  return {
    view,
    receipt: renderChildReceipt(view),
    bandsPath: `${childRunDirRel(facts.runId)}/${CHILD_BANDS_FILE}`,
  };
}

/**
 * The dispatcher's own facts about a child run. Separated from `ChildBandInput` because
 * these are things the HOST observed (acceptance, audit status, the ledger's evidence
 * refs), not things the child claims — `deriveChildBandView` takes both and the authored
 * bands only ever win on the band text.
 */
export interface ChildDepthFacts extends Omit<ChildBandInput, "authored"> {}

/** The bands this child actually holds content for. */
export function bandsPresent(view: ChildBandView): ChildDepthBand[] {
  return CHILD_DEPTH_BANDS.filter((band) => {
    if (band === "E") return view.exact.length > 0;
    return bandText(view, band).trim().length > 0;
  });
}

/** The macro half: one line per handle. Served to the parent, never the bands themselves. */
export function renderHandleIndex(views: ChildBandView[], opts: { maxChars?: number } = {}): string {
  const maxChars = Math.max(200, Math.floor(Number(opts.maxChars) || 3_000));
  if (!views.length) return "";
  const lines: string[] = [
    "## CHILD DEPTH HANDLES",
    "Delegated packages this run already ran. Each handle is its own run directory: the bodies stayed there.",
    "The receipt line is a draft. When a claim actually matters, ask the child that made it instead of re-reading: ask_child {child, question, budget}.",
  ];
  let used = lines.join("\n").length;
  let listed = 0;
  for (const view of views) {
    const { confidence } = confidenceForView(view);
    const line =
      `- ${view.handle} · ${view.role} · ${view.accepted ? "accepted" : view.stopReason}` +
      ` · ${confidence} confidence · ${view.exact.length} pin(s)` +
      (view.openQuestions.length ? ` · ${view.openQuestions.length} open question(s)` : "") +
      `\n  ${digest(view.B1, 240)}`;
    if (used + line.length > maxChars) {
      lines.push(
        `- (+${views.length - listed} more handle(s) not listed: the macro half is bounded at ${maxChars} chars)`,
      );
      break;
    }
    used += line.length + 1;
    listed += 1;
    lines.push(line);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The micro half: which bands answer THIS question
// ---------------------------------------------------------------------------

export interface BandSelection {
  bands: ChildDepthBand[];
  matchedBands: ChildDepthBand[];
  text: string;
  chars: number;
  tokens: number;
  pins: number;
  reason: string;
}

const EXACT_QUESTION = /\b(exact|verbatim|quote|line|lines|value|values|threshold|constant|number|sha|hash|path|url|which file|cite|citation|source)\b/i;

function bandText(view: ChildBandView, band: ChildDepthBand): string {
  switch (band) {
    case "B0":
      return view.B0;
    case "B1":
      return view.B1;
    case "B2":
      return view.B2;
    case "B3":
      return view.B3;
    // E is not prose: it is the pin list, rendered separately below.
    case "E":
    default:
      return "";
  }
}

function renderPins(pins: ChildExactPin[], limit: number): string {
  return pins
    .slice(0, limit)
    .map((pin) => {
      const quote = pin.quote ? ` — \`${pin.quote}\`` : "";
      const note = pin.note ? ` (${pin.note})` : "";
      return `${pin.ref}${quote}${note}`;
    })
    .join("\n");
}

/**
 * Select the bands that answer the question, inside the char budget. B0 always rides
 * along (the child must know what it was asked); the rest are ordered by how many of the
 * question's own terms they carry. When nothing matches, the fallback is stated: the
 * invariant and the calibration are served so the answer can say what is not in the bands.
 */
export function selectBandsForQuestion(
  view: ChildBandView,
  question: string,
  opts: { charBudget?: number; maxPins?: number } = {},
): BandSelection {
  const charBudget = Math.max(
    400,
    Math.min(ASK_CHILD_BAND_CHAR_BUDGET, Math.floor(Number(opts.charBudget) || ASK_CHILD_BAND_CHAR_BUDGET)),
  );
  const maxPins = Math.max(1, Math.min(ASK_CHILD_MAX_PINS, Math.floor(Number(opts.maxPins) || ASK_CHILD_MAX_PINS)));
  const questionTerms = tokenize(question).filter((term) => term.length >= 3);

  const score = (band: ChildDepthBand): number => {
    const text = bandText(view, band);
    if (!text.trim()) return 0;
    const tokens = tokenize(text);
    let hits = 0;
    for (const term of questionTerms) {
      if (tokens.some((token) => termHit(term, token))) hits += 1;
    }
    return hits;
  };

  const ranked: Array<{ band: ChildDepthBand; score: number }> = (["B1", "B2", "B3"] as ChildDepthBand[])
    .map((band) => ({ band, score: score(band) }))
    .sort((a, b) => b.score - a.score || CHILD_DEPTH_BANDS.indexOf(a.band) - CHILD_DEPTH_BANDS.indexOf(b.band));

  const matchedBands = ranked.filter((entry) => entry.score > 0).map((entry) => entry.band);
  const wanted = matchedBands.length ? ranked : ranked.filter((entry) => entry.band === "B1" || entry.band === "B3");

  const body: Array<{ band: ChildDepthBand; text: string }> = [];
  let used = 0;
  const push = (band: ChildDepthBand, text: string): boolean => {
    const clean = String(text || "").trim();
    if (!clean) return false;
    const remaining = charBudget - used;
    if (remaining <= 40) return false;
    const fitted = clean.length > remaining ? `${clean.slice(0, remaining - 20).trimEnd()}… [trimmed]` : clean;
    body.push({ band, text: fitted });
    used += fitted.length;
    return true;
  };

  const b0 = bandText(view, "B0");
  if (b0.trim()) push("B0", `B0 cue — ${view.role} package, asked: ${b0}`);
  for (const entry of wanted) {
    const band = entry.band;
    const content = bandText(view, band);
    if (!content.trim()) continue;
    push(band, `${band} ${CHILD_BAND_LABELS[band]} — ${content}`);
  }

  const exactWanted =
    EXACT_QUESTION.test(question) || view.exact.some((pin) => pin.ref.toLowerCase().includes(question.toLowerCase().trim()));
  let pins = 0;
  if (view.exact.length && (exactWanted || charBudget - used > 200)) {
    const rendered = renderPins(view.exact, maxPins);
    if (push("E", `E exact — pins that can be reopened:\n${rendered}`)) pins = Math.min(view.exact.length, maxPins);
  }

  const bandsUsed: ChildDepthBand[] = [];
  for (const entry of body) if (!bandsUsed.includes(entry.band)) bandsUsed.push(entry.band);
  const text = body.map((entry) => entry.text).join("\n\n");
  const reason = matchedBands.length
    ? `the question's terms matched ${matchedBands.length} band(s): ${matchedBands.join(", ")}`
    : "no band carried the question's terms; the invariant and calibration were served so the answer can name what is missing";
  return {
    bands: bandsUsed,
    matchedBands,
    text,
    chars: text.length,
    tokens: estimateTokens(text),
    pins,
    reason,
  };
}

// ---------------------------------------------------------------------------
// The query-back itself — one bounded call, bands in, answer out
// ---------------------------------------------------------------------------

export const ASK_CHILD_SYSTEM_HEADER = [
  "## CHILD DEPTH HANDLE — you are the child, resuming from your own bands",
  "You already ran as a delegated work package on this project and ended. What follows is the",
  "compacted self-view you left behind: B0 what you were asked, B1 what you established, B2 how,",
  "B3 how far to trust it, E exact pins (addresses you can reopen).",
  "Answer the question from these bands ONLY.",
  "Do not fetch, browse, or read files: you have no tools on this call.",
  "If the bands do not answer it, say exactly which band would and answer \"not in my bands\" for that",
  "part — an honest partial answer is worth more than a reconstruction you did not observe.",
  "Be brief: the parent pays for every token of this answer, and it asked because the receipt was not enough.",
].join("\n");

export interface BandsAnswer {
  answer: string;
  usage: { prompt: number; completion: number };
  tokens: number;
  bandsUsed: ChildDepthBand[];
  selection: BandSelection;
  inputTokens: number;
  outCapTokens: number;
}

export interface AnswerFromBandsOpts {
  provider: Provider;
  view: ChildBandView;
  question: string;
  /** Already normalized by `normalizeAskBudget`. */
  budget: number;
  reasoning?: ReasoningConfig;
  signal?: AbortSignal;
  timeoutMs?: number;
  charBudget?: number;
}

/**
 * The cheap tier: no tools, no contract derivation, no audit — one provider call whose
 * input is the selected bands and whose output is hard-capped by the caller's allowance.
 * Every bound is arithmetic, which is what makes the promise "cheap by construction"
 * checkable offline with a stub provider.
 */
export async function answerFromBands(opts: AnswerFromBandsOpts): Promise<BandsAnswer> {
  const budget = normalizeAskBudget(opts.budget);
  const question = String(opts.question || "").trim().slice(0, ASK_CHILD_MAX_QUESTION_CHARS);
  let selection = selectBandsForQuestion(opts.view, question, { charBudget: opts.charBudget });
  let system = `${ASK_CHILD_SYSTEM_HEADER}\n\n### YOUR BANDS\n${selection.text}`;
  const envelope = estimateTokens(ASK_CHILD_SYSTEM_HEADER) + estimateTokens(question) + 64;
  let inputTokens = opts.provider.estimateTokens(system) + opts.provider.estimateTokens(question);
  // The bands are a projection, so they are what gives way when the allowance is small —
  // they are re-selected smaller rather than truncated mid-claim by the transport.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const room = budget - envelope - ASK_CHILD_ANSWER_MAX_TOKENS;
    if (inputTokens <= budget - envelope || room < 120) break;
    const charBudget = Math.max(
      400,
      Math.floor((selection.chars * Math.max(120, room)) / Math.max(1, inputTokens)),
    );
    const next = selectBandsForQuestion(opts.view, question, { charBudget });
    if (next.chars >= selection.chars) break;
    selection = next;
    system = `${ASK_CHILD_SYSTEM_HEADER}\n\n### YOUR BANDS\n${selection.text}`;
    inputTokens = opts.provider.estimateTokens(system) + opts.provider.estimateTokens(question);
  }
  const available = budget - inputTokens - envelope;
  const outCapTokens = Math.max(
    128,
    Math.min(ASK_CHILD_ANSWER_MAX_TOKENS, available > 0 ? available : 128),
  );
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: question || "(no question given)" },
  ];
  const result = await opts.provider.chat(messages, [], {
    maxTokens: outCapTokens,
    ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
  const usage = {
    prompt: Math.max(0, Math.floor(Number(result.usage?.prompt) || inputTokens)),
    completion: Math.max(0, Math.floor(Number(result.usage?.completion) || estimateTokens(result.text || ""))),
  };
  return {
    answer: String(result.text || "").trim(),
    usage,
    tokens: usage.prompt + usage.completion,
    bandsUsed: selection.bands,
    selection,
    inputTokens,
    outCapTokens,
  };
}

// ---------------------------------------------------------------------------
// The governor
// ---------------------------------------------------------------------------

export interface AskAdmission {
  ok: boolean;
  /** The allowance actually granted (may be below what was asked for). */
  budget: number;
  tier: AskTier;
  reason?: string;
  spentBefore: number;
  asksBefore: number;
}

export interface AskTierSnapshot {
  asks: number;
  spentTokens: number;
  perChild: Record<string, number>;
}

export type AskChildGovernorSnapshot = Record<AskTier, AskTierSnapshot>;

interface TierState {
  asks: number;
  spent: number;
  perChild: Map<string, number>;
}

/**
 * What stops the query-back from becoming the same blowup with more steps. A refusal
 * happens BEFORE any provider call and names the arithmetic, so the head's next decision
 * has something to act on: the receipt and its pins are still there, and the work can be
 * done in the parent's own context instead.
 *
 * Counters are per tier, so the cheap tier can never be starved by the expensive one and
 * the expensive one cannot hide inside the cheap one's allowance.
 */
export class AskChildGovernor {
  private readonly state: Record<AskTier, TierState> = {
    bands: { asks: 0, spent: 0, perChild: new Map() },
    fetch: { asks: 0, spent: 0, perChild: new Map() },
  };

  constructor(
    private readonly limits: Record<AskTier, AskTierLimits> = ASK_CHILD_TIER_LIMITS,
  ) {}

  snapshot(): AskChildGovernorSnapshot {
    const one = (state: TierState): AskTierSnapshot => ({
      asks: state.asks,
      spentTokens: state.spent,
      perChild: Object.fromEntries(state.perChild),
    });
    return { bands: one(this.state.bands), fetch: one(this.state.fetch) };
  }

  reset(): void {
    for (const tier of ["bands", "fetch"] as AskTier[]) {
      this.state[tier].asks = 0;
      this.state[tier].spent = 0;
      this.state[tier].perChild.clear();
    }
  }

  admit(handle: string, requested: unknown, tier: AskTier = "bands"): AskAdmission {
    const limits = this.limits[tier];
    const state = this.state[tier];
    const budget = normalizeAskBudget(requested, tier);
    const before = {
      tier,
      spentBefore: state.spent,
      asksBefore: state.asks,
    };
    if (state.asks >= limits.maxPerRun) {
      return {
        ok: false,
        budget: 0,
        ...before,
        reason:
          `this run has already spent ${state.asks} of its ${limits.maxPerRun} ${tier} query-back(s) ` +
          `(${state.spent.toLocaleString()} tokens). Answer from the receipts and their pins, do the ` +
          "remaining reading in this context, or finish blocked.",
      };
    }
    const childAsks = state.perChild.get(handle) || 0;
    if (childAsks >= limits.maxPerChild) {
      return {
        ok: false,
        budget: 0,
        ...before,
        reason:
          `${handle} has been asked ${childAsks} time(s) already at the ${tier} tier, which is this ` +
          `run's limit per child (${limits.maxPerChild}). Its bands are what they are: use the pins it ` +
          "left, or ask a different child.",
      };
    }
    const remaining = limits.tokenCeiling - state.spent;
    if (remaining < limits.minTokens) {
      return {
        ok: false,
        budget: 0,
        ...before,
        reason:
          `the run's ${tier} query-back ceiling is reached: ${state.spent.toLocaleString()} of ` +
          `${limits.tokenCeiling.toLocaleString()} tokens already spent on ${state.asks} ask(s), and ` +
          `${remaining.toLocaleString()} left is below one useful pass (${limits.minTokens}).`,
      };
    }
    if (budget > remaining) {
      const shrunk = Math.max(0, remaining);
      if (shrunk < limits.minTokens) {
        return {
          ok: false,
          budget: 0,
          ...before,
          reason:
            `only ${shrunk.toLocaleString()} token(s) remain under the run's ${tier} ceiling of ` +
            `${limits.tokenCeiling.toLocaleString()}, below one useful pass (${limits.minTokens}).`,
        };
      }
      return {
        ok: true,
        budget: shrunk,
        ...before,
        reason:
          `allowance reduced to ${shrunk.toLocaleString()} tokens: the run's ${tier} ceiling of ` +
          `${limits.tokenCeiling.toLocaleString()} leaves that much.`,
      };
    }
    return { ok: true, budget, ...before };
  }

  record(handle: string, tokens: number, granted: number, tier: AskTier = "bands"): void {
    const state = this.state[tier];
    state.asks += 1;
    state.spent += Math.max(0, Math.floor(Number(tokens) || 0)) || Math.max(0, Math.floor(granted) || 0);
    state.perChild.set(handle, (state.perChild.get(handle) || 0) + 1);
  }
}

/** Tools a re-fetch query-back may hold: reading its own units, reopening its own pins. */
export const ASK_CHILD_FETCH_ALLOW = [
  "read_file",
  "read_files",
  "list_files",
  "search_files",
  "evidence_open",
  "tool_help",
];

/** Everything else stays denied, including anything that reaches the network or writes. */
export function askChildDeniedTools(registered: string[]): string[] {
  return registered.filter((name) => !ASK_CHILD_FETCH_ALLOW.includes(name));
}

// ---------------------------------------------------------------------------
// The fetch tier: the same child, re-opening its own units — bounded by rounds, calls
// and the allowance, with a final no-tools round that must produce prose
// ---------------------------------------------------------------------------

export interface FetchTierDeps {
  provider: Provider;
  view: ChildBandView;
  question: string;
  budget: number;
  /** Tool specs the child may call (already narrowed to read-only tools). */
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  /** Real dispatch, so hidden-path and scope policy still apply. */
  dispatch: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; output: string; error?: string }>;
  reasoning?: ReasoningConfig;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface FetchAnswer extends BandsAnswer {
  toolRounds: number;
  toolCalls: number;
  toolNames: string[];
  /** Why the loop stopped reading — stated, because a truncated read is not a full answer. */
  stoppedReading?: string;
}

/**
 * The paid tier. Rounds are bounded, calls are bounded, every tool result is truncated to
 * a projection, and the LAST round carries no tools so the run ends in an answer rather
 * than in another read. When the allowance runs out mid-read the partial answer is
 * returned with the reason attached, never silently upgraded to a confident one.
 */
export async function answerFromBandsWithFetches(deps: FetchTierDeps): Promise<FetchAnswer> {
  const budget = normalizeAskBudget(deps.budget, "fetch");
  const question = String(deps.question || "").trim().slice(0, ASK_CHILD_MAX_QUESTION_CHARS);
  const selection = selectBandsForQuestion(deps.view, question);
  const system = [
    ASK_CHILD_SYSTEM_HEADER,
    "You DO have read-only tools on this call: " + deps.tools.map((tool) => tool.name).join(", ") + ".",
    "You may reopen the units you already owned and the pins in your bands, and nothing else. You have no",
    `network, no shell and no write tools. At most ${ASK_CHILD_FETCH_MAX_ROUNDS - 1} reading round(s) are`,
    "available before you must answer, so read what decides the question and then answer it.",
    "",
    "### YOUR BANDS",
    selection.text,
  ].join("\n");

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: question || "(no question given)" },
  ];
  const toolSpecs = deps.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  let spent = 0;
  let toolCalls = 0;
  const toolNames: string[] = [];
  let stoppedReading: string | undefined;
  let answer = "";
  const bandsUsed = selection.bands;
  let outCapTokens = 0;

  for (let round = 1; round <= ASK_CHILD_FETCH_MAX_ROUNDS; round += 1) {
    const estimatedPrompt =
      messages.reduce((sum, message) => sum + deps.provider.estimateTokens(String(message.content || "")), 0) + 128;
    const uncertainty = Math.max(1_024, Math.ceil(estimatedPrompt * 0.15));
    const lastRound = round === ASK_CHILD_FETCH_MAX_ROUNDS || toolCalls >= ASK_CHILD_FETCH_MAX_CALLS;
    if (spent + estimatedPrompt + uncertainty + 512 >= budget) {
      stoppedReading = lastRound
        ? undefined
        : `the ${budget.toLocaleString()}-token allowance was reached after ${toolCalls} read(s); the answer below is built from what had been read by then`;
      break;
    }
    outCapTokens = Math.max(128, Math.min(ASK_CHILD_ANSWER_MAX_TOKENS, budget - spent - estimatedPrompt - uncertainty));
    const result = await deps.provider.chat(messages, lastRound ? [] : toolSpecs, {
      maxTokens: outCapTokens,
      ...(deps.reasoning ? { reasoning: deps.reasoning } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
    });
    spent +=
      Math.max(0, Math.floor(Number(result.usage?.prompt) || estimatedPrompt)) +
      Math.max(0, Math.floor(Number(result.usage?.completion) || 0));
    const calls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
    if (!calls.length || lastRound) {
      answer = String(result.text || "").trim();
      break;
    }
    messages.push({
      role: "assistant",
      content: String(result.text || ""),
      toolCalls: calls,
      ...(result.reasoningText ? { reasoningText: result.reasoningText } : {}),
    });
    for (const call of calls) {
      if (toolCalls >= ASK_CHILD_FETCH_MAX_CALLS) {
        stoppedReading = `the ${ASK_CHILD_FETCH_MAX_CALLS}-call read ceiling was reached; later reads were refused`;
        break;
      }
      toolCalls += 1;
      if (!toolNames.includes(call.name)) toolNames.push(call.name);
      let body: string;
      try {
        const dispatched = await deps.dispatch(call.name, call.arguments || {});
        body = dispatched.ok
          ? String(dispatched.output || "")
          : `refused: ${dispatched.error || "tool failed"}`;
      } catch (error) {
        body = `refused: ${error instanceof Error ? error.message : String(error)}`;
      }
      const clipped =
        body.length > ASK_CHILD_TOOL_OUTPUT_CHARS
          ? `${body.slice(0, ASK_CHILD_TOOL_OUTPUT_CHARS)}\n… [${body.length - ASK_CHILD_TOOL_OUTPUT_CHARS} more characters not read into this answer]`
          : body;
      messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: clipped,
      });
    }
  }

  return {
    answer,
    usage: { prompt: spent, completion: 0 },
    tokens: spent,
    bandsUsed,
    selection,
    inputTokens: spent,
    outCapTokens,
    toolRounds: Math.min(ASK_CHILD_FETCH_MAX_ROUNDS, toolCalls + 1),
    toolCalls,
    toolNames,
    ...(stoppedReading ? { stoppedReading } : {}),
  };
}

// ---------------------------------------------------------------------------
// Parent-facing rule text
// ---------------------------------------------------------------------------

/**
 * The rule served with a handle index. Written as prose the parent can act on, because a
 * capability that exists but is never chosen is the same as one that does not exist.
 */
export function renderDepthHandleRule(): string {
  return [
    "A query-back is cheap by construction: the child answers from its own compacted bands",
    "in one bounded call with no tools, so it cannot re-run the package or grow its own prompt.",
    "Ask when a claim decides your next action and the receipt is not enough to check it; do not ask",
    "for a summary you already have, and never ask the same child the same question twice.",
    "Every ask is governed: a per-ask allowance, a per-child limit, and a per-run ceiling, all stated",
    "in the refusal when one is hit. A refusal is not a failure — the pins and the body are still there",
    "(evidence_open on any evidence:// ref in the receipt), and the work can be done in this context.",
  ].join("\n");
}

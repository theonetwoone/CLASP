/**
 * THE SUFFICIENCY LEDGER — what this run knows it does not yet know.
 *
 * WHY THIS EXISTS
 *
 * `missing-fact` was already an expressible progress decision, validated as such, and it
 * collapsed into the working set's `nextAction` string ("missing-fact: <the fact>"). So a run
 * that knew exactly what it was missing recorded it as prose that nothing read: the finish
 * gates could not see it, the recovery planner was never told, and a run could close
 * `incomplete` while its own record named the fact it never acquired. The audit's word for
 * "unsupported by information" was `unverified` — the same word for "the auditor did not
 * check" and "the evidence does not exist".
 *
 * WHAT MAKES AN ENTRY HONEST
 *
 *   · It names the ONE acquisition that closes it (`closingTool`), and — when the run's wording
 *     named a location — the location that acquisition must come from (`acquisitionLocator`). An
 *     entry whose acquisition the host cannot name is still recorded and still rendered — but it
 *     never blocks a finish, because a mechanism that can only refuse, without naming the action
 *     that would satisfy it, is cost without information (final-push program §3 rule 1).
 *   · It is closed only by RECORDED evidence: `closeSufficiencyQuestions` is driven by the
 *     tool result the harness actually observed, and it stamps the evidence id. There is no
 *     path that closes an entry from a model's claim. A call to the right tool at the WRONG
 *     location is not evidence for the question either, so it closes nothing.
 *   · Closing is monotone: once closed, an entry stays closed, so a later identical question
 *     is a new entry rather than a resurrection of the old one.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { SufficiencyEntry } from "../kernel/contracts";

export interface SufficiencyEntryStatusView {
  open: SufficiencyEntry[];
  closed: SufficiencyEntry[];
  /** Open entries the host can authorise an acquisition for — the ones that can block. */
  blocking: SufficiencyEntry[];
  /** Open entries with no named acquisition: recorded and rendered, never a refusal. */
  unactionable: SufficiencyEntry[];
}

export function viewSufficiency(entries: readonly SufficiencyEntry[] | undefined): SufficiencyEntryStatusView {
  const list = [...(entries || [])];
  const open = list.filter((entry) => entry.status === "open");
  return {
    open,
    closed: list.filter((entry) => entry.status === "closed"),
    blocking: open.filter((entry) => !!String(entry.closingTool || "").trim()),
    unactionable: open.filter((entry) => !String(entry.closingTool || "").trim()),
  };
}

function nextQuestionId(entries: readonly SufficiencyEntry[]): string {
  const used = new Set(entries.map((entry) => entry.id));
  for (let index = 1; index < 1_000; index += 1) {
    const id = `q${index}`;
    if (!used.has(id)) return id;
  }
  return `q${Date.now()}`;
}

/** One comparison normal form for every location the host records or observes. */
function normalizeLocator(value: string): string {
  return String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/**
 * The location an acquisition names, taken from the run's OWN wording.
 *
 * The host does not read prose and keeps no vocabulary: a token qualifies by SHAPE alone — a URL,
 * or one carrying a path separator — which is what every location a tool can be pointed at has
 * and what ordinary words do not. The wording that names none records none, and the entry then
 * closes on its tool, which is the weaker guarantee the ledger had before this existed.
 */
function acquisitionLocatorOf(spec: string, tool: string): string | undefined {
  for (const raw of String(spec || "").split(/\s+/)) {
    const token = raw.replace(/^[`"'(<\[]+/, "").replace(/[`"')\]>,;:.]+$/, "");
    if (!token || token === tool) continue;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(token) && !token.includes("/") && !token.includes("\\")) continue;
    const normalized = normalizeLocator(token);
    if (normalized) return normalized.slice(0, 400);
  }
  return undefined;
}

/**
 * Whether observed evidence came from the location the entry named. Suffix matching, not
 * substring: an absolute path ends with the project-relative one, and the shorter side must stay
 * path-shaped so a bare filename cannot be satisfied by any directory that happens to contain it.
 */
function locatorSatisfies(observed: string, needed: string): boolean {
  const a = normalizeLocator(observed);
  const b = normalizeLocator(needed);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.includes("/") && longer.endsWith(`/${shorter}`);
}

/**
 * Record an open question. A question already open with the same text is refreshed (its
 * acquisition may have been filled in later) rather than duplicated; a question that was
 * CLOSED and is asked again is a new entry, because the evidence that closed it is now part
 * of the run's history and the run is claiming it is missing again.
 */
export function openSufficiencyQuestion(
  entries: readonly SufficiencyEntry[],
  input: {
    question: string;
    target?: string;
    expectedEvidence?: string;
    closingTool?: string;
    /** The run's own wording of the acquisition, the only source a location can come from. */
    acquisitionSpec?: string;
    openedBy: SufficiencyEntry["openedBy"];
    at?: string;
  },
): { entries: SufficiencyEntry[]; entry?: SufficiencyEntry; opened: boolean } {
  const question = String(input.question || "").replace(/\s+/g, " ").trim().slice(0, 1_000);
  if (!question) return { entries: [...entries], opened: false };
  const at = input.at || new Date().toISOString();
  const tool = String(input.closingTool || "").trim();
  const locator = tool ? acquisitionLocatorOf(String(input.acquisitionSpec || ""), tool) : undefined;
  const existing = entries.find((entry) => entry.status === "open" && entry.openedBy !== "visual" && entry.question === question);
  if (existing) {
    const refreshed: SufficiencyEntry = {
      ...existing,
      ...(input.target ? { target: input.target.slice(0, 400) } : {}),
      ...(input.expectedEvidence ? { expectedEvidence: input.expectedEvidence.slice(0, 600) } : {}),
      ...(tool ? { closingTool: tool.slice(0, 100) } : {}),
      ...(locator ? { acquisitionLocator: locator } : {}),
    };
    return {
      entries: entries.map((entry) => (entry.id === existing.id ? refreshed : entry)),
      entry: refreshed,
      opened: false,
    };
  }
  const entry: SufficiencyEntry = {
    id: nextQuestionId(entries),
    question,
    ...(input.target ? { target: input.target.slice(0, 400) } : {}),
    ...(input.expectedEvidence ? { expectedEvidence: input.expectedEvidence.slice(0, 600) } : {}),
    ...(tool ? { closingTool: tool.slice(0, 100) } : {}),
    ...(locator ? { acquisitionLocator: locator } : {}),
    openedBy: input.openedBy,
    status: "open",
    openedAt: at,
  };
  return { entries: [...entries, entry].slice(-32), entry, opened: true };
}

/** A visual gap follows the latest write of this file, independently of delegated unit coverage. */
export function openVisualSufficiencyGap(
  entries: readonly SufficiencyEntry[],
  artifact: { path: string; sha256: string },
): { entries: SufficiencyEntry[]; entry: SufficiencyEntry } {
  const file = path.resolve(artifact.path);
  const previous = entries.find((item) => item.status === "open" && item.openedBy === "visual" &&
    item.visualArtifact && path.relative(item.visualArtifact.path, file) === "");
  const entry: SufficiencyEntry = {
    id: previous?.id || nextQuestionId(entries),
    openedBy: "visual",
    status: "open",
    openedAt: new Date().toISOString(),
    visualArtifact: { path: file, sha256: artifact.sha256 },
    question: ("No current render recorded for " + file.replace(/\\/g, "/")).slice(0, 1000),
    expectedEvidence: "a screenshot of this revision, or a note that a render could not be produced",
  };
  return { entries: [...entries.filter((item) => item !== previous), entry].slice(-32), entry };
}

/** Both native capture adapters write PNGs. Ignore before-shots, stale files and empty receipts. */
function currentRunShot(shotsRoot: string, file: string, since: number): boolean {
  try {
    const resolved = fs.realpathSync(file);
    const relative = path.relative(fs.realpathSync(shotsRoot), resolved);
    if (!relative || path.isAbsolute(relative) || /^(?:\.\.|before)(?:[\\/]|$)/i.test(relative)) return false;
    const fd = fs.openSync(resolved, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size < 57 || Math.ceil(stat.mtimeMs) < since) return false;
      const header = Buffer.alloc(24);
      const tail = Buffer.alloc(12);
      return fs.readSync(fd, header, 0, header.length, 0) === header.length &&
        header.toString("hex", 0, 16) === "89504e470d0a1a0a0000000d49484452" &&
        header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0 &&
        fs.readSync(fd, tail, 0, tail.length, stat.size - 12) === tail.length &&
        tail.toString("hex") === "0000000049454e44ae426082";
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

/** A recorded screenshot supplies pixels. Whether a model received or approved them is a separate check. */
export async function closeVisualSufficiencyGap(
  entries: readonly SufficiencyEntry[],
  input: {
    root: string; runId: string; requested: string; captured: string; startedAt: number;
    evidenceId: string; shots: string[];
  },
): Promise<{ entries: SufficiencyEntry[]; closed: SufficiencyEntry[] }> {
  const unchanged = { entries: [...entries], closed: [] as SufficiencyEntry[] };
  if (!input.evidenceId || !input.startedAt || !input.shots.length) return unchanged;
  const resolveTarget = (value: string) => {
    const file = value.trim().replace(/[?#].*$/, "");
    return file && !/^[a-z][a-z0-9+.-]*:\/\//i.test(file) ? path.resolve(input.root, file) : "";
  };
  const file = resolveTarget(input.captured);
  if (!file || !input.requested || path.relative(file, resolveTarget(input.requested)) !== "") return unchanged;
  const entry = entries.find((item) => item.status === "open" && item.openedBy === "visual" &&
    item.visualArtifact && path.relative(item.visualArtifact.path, file) === "");
  if (!entry?.visualArtifact || input.startedAt < Date.parse(entry.openedAt)) return unchanged;
  const shotsRoot = path.join(input.root, ".clasp", "shots", input.runId);
  if (!input.shots.some((shot) => currentRunShot(shotsRoot, shot, input.startedAt))) return unchanged;
  try {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== entry.visualArtifact.sha256) return unchanged;
  } catch { return unchanged; }
  const closed: SufficiencyEntry = {
    ...entry, status: "closed", closedBy: input.evidenceId, closedAt: new Date().toISOString(),
  };
  return { entries: entries.map((item) => item === entry ? closed : item), closed: [closed] };
}

/**
 * Close every open entry whose named acquisition just produced recorded evidence.
 *
 * `evidenceId` is the id the harness gave the recorded observation — a call that did not run
 * produces no id and therefore closes nothing. That is the whole guarantee: the ledger cannot
 * be satisfied by a claim.
 *
 * `locator` is where that observation came from. An entry that named a location is closed only
 * by evidence FROM that location; an observation whose location the host cannot see closes it no
 * more than a claim does.
 */
export function closeSufficiencyQuestions(
  entries: readonly SufficiencyEntry[],
  input: { tool: string; evidenceId: string; ok: boolean; at?: string; output?: string; locator?: string },
): { entries: SufficiencyEntry[]; closed: SufficiencyEntry[] } {
  const tool = String(input.tool || "").trim();
  const evidenceId = String(input.evidenceId || "").trim();
  if (!tool || !evidenceId || input.ok !== true) return { entries: [...entries], closed: [] };
  const at = input.at || new Date().toISOString();
  const observedLocator = String(input.locator || "").trim();
  const closed: SufficiencyEntry[] = [];
  const next = entries.map((entry) => {
    if (entry.status !== "open") return entry;
    if (String(entry.closingTool || "").trim() !== tool) return entry;
    const needed = String(entry.acquisitionLocator || "").trim();
    if (needed && !locatorSatisfies(observedLocator, needed)) return entry;
    const updated: SufficiencyEntry = { ...entry, status: "closed", closedBy: evidenceId.slice(0, 200), closedAt: at };
    closed.push(updated);
    return updated;
  });
  return { entries: next, closed };
}

/**
 * Close the entries a WRITER opened once that writer's condition no longer holds.
 *
 * WHY THIS IS NEEDED, and how its absence was caught: an entry with no `closingTool` can never be
 * closed by `closeSufficiencyQuestions` — that function only closes entries whose named acquisition
 * produced evidence. `renderSufficiencyBlock` renders every OPEN entry into the run's working set on
 * every turn, so an unactionable entry that nothing retires is a permanent per-turn token cost for
 * the rest of the run. Measured: the 3a writer entries are ~109 tokens (fan-out) and ~193 (both)
 * per turn. An adversarial audit of this increment found it; retracting what a writer said, when the
 * writer's own predicate says it is no longer true, is the missing half of writing it at all.
 *
 * ONLY unactionable entries are retirable. An entry with a `closingTool` is closed by EVIDENCE and
 * by nothing else — that is the ledger's central guarantee (`closedBy` is the observation that bore
 * on the question), so this deliberately cannot shorten it.
 *
 * The reason is stamped into `closedBy` and is not a claim about evidence: it says the condition
 * stopped holding. That is a fact about the run, not a judgement of the model's work.
 */
export function resolveSufficiencyGaps(
  entries: readonly SufficiencyEntry[],
  input: { openedBy: SufficiencyEntry["openedBy"]; at?: string; reason: string },
): { entries: SufficiencyEntry[]; resolved: SufficiencyEntry[] } {
  const at = input.at || new Date().toISOString();
  const resolved: SufficiencyEntry[] = [];
  const next = entries.map((entry) => {
    if (entry.status !== "open") return entry;
    if (entry.openedBy === "visual" || entry.openedBy !== input.openedBy) return entry;
    if (String(entry.closingTool || "").trim()) return entry;
    const updated: SufficiencyEntry = {
      ...entry,
      status: "closed",
      closedBy: `resolved: ${String(input.reason || "").slice(0, 160)}`.slice(0, 200),
      closedAt: at,
    };
    resolved.push(updated);
    return updated;
  });
  return { entries: next, resolved };
}

// ---------------------------------------------------------------------------
// D6 — THE BAR A CRITERION KIND IMPLIES, AND WHAT A CHILD'S COVERAGE RESOLVES
// ---------------------------------------------------------------------------

/**
 * WHAT KIND OF BAR A CRITERION HAS. A closed enum the CALLER supplies; nothing here reads prose.
 *
 * `TaskCriterionKind` (`task-controller.ts`) already distinguishes deliverable / preserve /
 * constraint / verification, but a `deliverable` is two different bars in one word: a build or
 * change is answered by a changed artifact plus the project's own check, while an analysis
 * deliverable is answered by the per-unit result this ledger was built around. The caller holds
 * the contract, so the caller names the shape, and `deliverable-analysis` is what an absent
 * answer means.
 */
export type SufficiencyBarKind =
  | "deliverable-build"
  | "deliverable-analysis"
  | "constraint"
  | "verification"
  | "preserve";

/** Today's bar, unchanged, and still the default for every criterion that names no other kind. */
export const PER_UNIT_EVIDENCE_BAR = "one result per unit, each quoting the evidence observed in that unit";

/**
 * D6 — THE REPLACEMENT BAR FOR A BUILD/CHANGE DELIVERABLE, verbatim from the directive
 * (`CLASP_FIX_DIRECTIVE.md` §D6; its two printed lines joined by one space, because this is one
 * ledger string).
 *
 * WHY IT IS THIS AND NOT THE PER-UNIT BAR. MEASURED (`run_example_748eca`): all 14
 * `sufficiency.opened` events asked "N unit(s) in this context have no per-unit result for C1;
 * reading a unit is not a result" with N rising monotonically 12 → 13 → … → 29, every one
 * `blocking:false` and advising `delegate_tasks`, which the host then refused five times while
 * all nine packages recorded `run.completed`. Reading a file created a debt whose denominator grew
 * with every inspection, completed packages still read as unverified, and the build-shaped
 * deliverable (C1: "redesign the site, update the live code") was never reached. For a build, the
 * artifact changing and the project's own check running IS the evidence; a per-unit report is not.
 */
export const BUILD_DELIVERABLE_EVIDENCE_BAR =
  "the deliverable changed in the workspace and the project's own check was run against it; " +
  "per-unit results are required only for units the criterion names explicitly";

/** A constraint is answered by its own violation, not by a report about every unit. */
export const CONSTRAINT_EVIDENCE_BAR =
  "the constraint was not violated, with the specific observation that would violate it";

/** A verification is answered by an execution, not by a report about it. */
export const VERIFICATION_EVIDENCE_BAR =
  "a command's exit code, or the rendered state it was run against";

/**
 * THE BAR FOR A CRITERION KIND. Absent or unrecognised is today's per-unit bar, so every existing
 * caller keeps the wording it had.
 *
 * THE REVERT PROOF'S OWN EXIT is read HERE, inside the function the checks drive, and not at a
 * call site: `CLASP_REVERT_SUFFICIENCY_KIND=1` restores the single audit-shaped bar for every
 * criterion, which is exactly the pre-D6 world. A switch at a call site would be unreachable by
 * any check (`coveredUnitsFromChildHandles` records the same rule for its own switch).
 */
export function sufficiencyEvidenceBar(kind?: SufficiencyBarKind): string {
  if (process.env.CLASP_REVERT_SUFFICIENCY_KIND === "1") return PER_UNIT_EVIDENCE_BAR;
  switch (kind) {
    case "deliverable-build":
      return BUILD_DELIVERABLE_EVIDENCE_BAR;
    case "constraint":
      return CONSTRAINT_EVIDENCE_BAR;
    case "verification":
      return VERIFICATION_EVIDENCE_BAR;
    default:
      // `deliverable-analysis`, `preserve`, and every caller that names no kind.
      return PER_UNIT_EVIDENCE_BAR;
  }
}

/**
 * D6's WIRING HALF: WHICH BAR A CRITERION'S KIND IMPLIES FOR THE RUN THAT HOLDS IT.
 *
 * The ledger writer takes a closed enum because nothing in it reads prose; the loop holds the
 * contract, so the loop is where a criterion becomes a kind. This is that translation, in one
 * function, so the two call sites (the fan-out writer and any later reader of the same contract)
 * cannot drift into two vocabularies.
 *
 * `deliverable` is two bars in one word: a workspace CHANGE is answered by a changed artifact plus
 * the project's own check (`BUILD_DELIVERABLE_EVIDENCE_BAR`), while an analysis deliverable is
 * answered per unit exactly as before.
 *
 * WHY THE OBSERVED FACTS DECIDE WHEN THE CONTRACT IS SILENT — MEASURED, and this was a real defect.
 * The first version treated only `workspaceDelivery: "required"` as a build and sent `unknown` to the
 * per-unit bar. Then a real run (`run_example_1372ea`, 2026-10-02) arrived with the **fallback**
 * contract (`usedModel: false`, `workspaceDelivery: "unknown"`) for an ask that was redesigning a
 * live site it then edited: C1 was `deliverable`, the contract said `unknown`, so the run was
 * accounted PER FILE READ and the ledger filled with nine rising-debt entries —
 * "10 unit(s) … reading a unit is not a result" climbing to **18** — while the edits themselves went
 * unjudged. `unknown` means the contract did not say, not that nothing will change, so the EVIDENCE
 * now settles it: a run that has already changed the workspace, or whose contract already names an
 * artifact target, is BUILDING. `not_needed` stays analysis — that one is an explicit answer.
 */
export function sufficiencyKindForCriterion(
  kind: "deliverable" | "preserve" | "constraint" | "verification" | undefined,
  workspaceDelivery?: "required" | "not_needed" | "unknown",
  /**
   * What the RUN has already shown, for the case where the contract says `unknown`. Both are facts
   * the loop already holds: `workspaceMutated` is its own flag, `artifactTargets` is the contract's
   * own list of files the ask named.
   */
  observed?: { workspaceMutated?: boolean; artifactTargets?: number },
): SufficiencyBarKind | undefined {
  switch (kind) {
    case "constraint":
      return "constraint";
    case "verification":
      return "verification";
    case "preserve":
      return "preserve";
    case "deliverable": {
      if (workspaceDelivery === "required") return "deliverable-build";
      if (workspaceDelivery === "not_needed") return "deliverable-analysis";
      const building =
        observed?.workspaceMutated === true || (observed?.artifactTargets ?? 0) > 0;
      return building ? "deliverable-build" : "deliverable-analysis";
    }
    default:
      // No contract criterion (a goal-only run, or a caller that holds none): today's bar.
      return undefined;
  }
}

/** What a delegated child's own handle says about the units it owned. */
export interface DelegatedChildUnitResult {
  /** The units this child owned — `ChildBandView.units`, the scope it was dispatched with. */
  units: string[];
  /**
   * The host's own verdict on the child, as `delegatedResultAccepted` reads it
   * (`delegate.ts: stopReason === "finished" && !blocked && auditStatus !== "unverified"`).
   * `false` is the measured shape this resolves: a package that COMPLETED and is not verified.
   */
  accepted: boolean;
  /** `child:<runId>` when the child published a handle; names the package in the reason. */
  handle?: string;
  /** What the child left open, or why nothing verified its work. Recorded, never judged. */
  reason?: string;
  at?: string;
}

/**
 * D6 — A CHILD THAT COVERED UNITS RESOLVES THE NEED FOR THEM. NEVER RE-OPENS IT LARGER.
 *
 * WHY THIS EXISTS. `delegate_tasks` was refused five times in `run_example_748eca` while all nine
 * packages recorded `run.completed`, and the ledger's own count kept RISING over the very units
 * those packages had worked: a completed-but-unverified child resolved nothing, so the same need
 * was re-opened one unit larger every round. The units a child owned are decided work — either
 * verified (`accepted`, the need closes for them) or completed unverified (the need is stamped
 * `blocked` with the reason for them) — and either way they leave the need.
 *
 * WHAT IT WILL NOT TOUCH. Only entries the FAN-OUT writer opened that carry no `closingTool`. An
 * entry with a named acquisition is closed by EVIDENCE and by nothing else — that is the ledger's
 * central guarantee (`closedBy` is the observation that bore on the question) — so this cannot
 * shorten it, and no entry here can ever refuse a finish (`sufficiencyFinishDenial` reads
 * `closingTool`). Nothing in this function calls a model and nothing grades prose: coverage is a
 * path comparison, and `reason` is the caller's own wording, recorded as given.
 *
 * `units` is what THIS need is about (the caller's own `unitCoverage(...).unanswered`, or
 * `fanoutSufficiencyGap(...).unansweredUnits`), so a caller resolves exactly the need it computed.
 */
export function resolveSufficiencyForDelegatedChild(
  entries: readonly SufficiencyEntry[],
  input: { units: string[]; child: DelegatedChildUnitResult },
): {
  entries: SufficiencyEntry[];
  /** Closed by this child: every unit this entry named is now decided. */
  resolved: SufficiencyEntry[];
  /** Still open, with the question narrowed DOWN to the units the child did not cover. */
  narrowed: SufficiencyEntry[];
  covered: string[];
  remaining: string[];
  /** True when a completed-but-unverified child closed a need as `blocked`. */
  blocked: boolean;
} {
  const units = (input.units || []).map(normalizeLocator).filter(Boolean);
  const owned = new Set((input.child?.units || []).map(normalizeLocator).filter(Boolean));
  const covered = units.filter((unit) => owned.has(unit));
  const remaining = units.filter((unit) => !owned.has(unit));
  // THE REVERT PROOF'S OWN EXIT, read here for the same reason as `sufficiencyEvidenceBar`: under
  // `CLASP_REVERT_SUFFICIENCY_KIND=1` a child resolves nothing, which is the pre-D6 world in which
  // the need is re-opened larger on the next round.
  if (process.env.CLASP_REVERT_SUFFICIENCY_KIND === "1" || !covered.length) {
    return { entries: [...entries], resolved: [], narrowed: [], covered, remaining, blocked: false };
  }
  const at = input.child.at || new Date().toISOString();
  const who = String(input.child.handle || "").trim() || "the delegated package";
  const why = String(input.child.reason || "").replace(/\s+/g, " ").trim().slice(0, 140);
  const resolved: SufficiencyEntry[] = [];
  const narrowed: SufficiencyEntry[] = [];
  let blocked = false;
  const next = entries.map((entry) => {
    if (entry.status !== "open") return entry;
    if (entry.openedBy !== "fanout") return entry;
    if (String(entry.closingTool || "").trim()) return entry;
    if (!remaining.length) {
      const stamp = input.child.accepted
        ? `resolved: ${who} returned a result for every unit this entry named`
        : `blocked: ${who} completed unverified over every unit this entry named${why ? ` — ${why}` : ""}`;
      if (!input.child.accepted) blocked = true;
      const updated: SufficiencyEntry = { ...entry, status: "closed", closedBy: stamp.slice(0, 200), closedAt: at };
      resolved.push(updated);
      return updated;
    }
    const question = narrowUnitQuestion(entry.question, remaining.length);
    if (question === entry.question) return entry;
    const updated: SufficiencyEntry = { ...entry, question };
    narrowed.push(updated);
    return updated;
  });
  return { entries: next, resolved, narrowed, covered, remaining, blocked };
}

/**
 * A BATCH IS NOT ONE CHILD: THE ACCEPTED PACKAGES' UNITS ARE COVERED EVEN WHEN A SIBLING GIVES UP.
 *
 * WHY THIS EXISTS. `resolveSufficiencyForDelegatedChild` above answers a single child's coverage: it
 * has one `accepted` boolean, so it can only decide that an entry is RESOLVED or BLOCKED. A batch is
 * not a single child. MEASURED (live user run `run_example_283da0`, batch 1 of the NORDFIX
 * redesign, 2026-10-02T18:28:48Z): `b1_pkg2` finished and was verified (113,481 tokens), `b1_pkg1`
 * stopped `incomplete` holding 148,658 of its 240,000 allowance — and `delegate_tasks` returned
 * `ok:false`, which gated the whole post-batch coverage block in `loop.ts` off. The parent was told
 * only "one or more delegated packages did not finish verified", so it re-bought the entire batch 34
 * seconds later (`host_delegate_2`, 309,290 more child tokens) with the accepted sibling's units
 * still marked uncovered.
 *
 * THE THREE OUTCOMES, and none of them is "nothing happened":
 *   · every unit this entry named is accepted  → CLOSED as `resolved`;
 *   · every unit this entry named is owned but some are rejected → CLOSED as `blocked`, with the
 *     rejecting packages' own reasons named — decided work either way, so the next fan-out does not
 *     buy it again (D6's central rule);
 *   · the batch covers only part of what the entry named → NARROWED to the units still unanswered,
 *     exactly as the single-child resolver narrows, and it is RECORDED as narrowed rather than
 *     silently resolved.
 *
 * WHAT IT WILL NOT TOUCH: only open entries the FAN-OUT writer opened that carry no `closingTool` —
 * the same guard the single-child resolver uses, so nothing here can shorten an entry the ledger
 * closes by evidence, and nothing here can refuse a finish (`sufficiencyFinishDenial` reads
 * `closingTool`). Pure: the caller owns the entries and the wording of every rejection reason.
 */
export interface DelegatedBatchUnitResult {
  /** Units whose packages FINISHED and were accepted (`delegatedResultAccepted`). */
  acceptedUnits: string[];
  /** Units whose packages returned without verification, with the caller's own reason text. */
  rejectedUnits: string[];
  /** Recorded as given; never judged here. */
  reason?: string;
  /** `child:<runId>` handles of the packages involved, when they published one. */
  handles?: string[];
  at?: string;
}

export function resolveSufficiencyForDelegatedBatch(
  entries: readonly SufficiencyEntry[],
  input: { units: string[]; batch: DelegatedBatchUnitResult },
): {
  entries: SufficiencyEntry[];
  resolved: SufficiencyEntry[];
  narrowed: SufficiencyEntry[];
  covered: string[];
  remaining: string[];
  blocked: boolean;
} {
  const units = (input.units || []).map(normalizeLocator).filter(Boolean);
  const owned = new Set(
    [...(input.batch?.acceptedUnits || []), ...(input.batch?.rejectedUnits || [])]
      .map(normalizeLocator)
      .filter(Boolean),
  );
  const accepted = new Set((input.batch?.acceptedUnits || []).map(normalizeLocator).filter(Boolean));
  const covered = units.filter((unit) => owned.has(unit));
  const remainder = units.filter((unit) => !owned.has(unit));
  // The same exit as the single-child resolver: under `CLASP_REVERT_SUFFICIENCY_KIND=1` a batch
  // resolves nothing, which is the pre-D6 world the switch exists to restore.
  if (process.env.CLASP_REVERT_SUFFICIENCY_KIND === "1" || !covered.length) {
    return { entries: [...entries], resolved: [], narrowed: [], covered, remaining: remainder, blocked: false };
  }
  const at = input.batch.at || new Date().toISOString();
  const who = (input.batch.handles || []).map((handle) => String(handle || "").trim()).filter(Boolean).join(", ")
    || "the delegated batch";
  const why = String(input.batch.reason || "").replace(/\s+/g, " ").trim().slice(0, 200);
  const resolved: SufficiencyEntry[] = [];
  const narrowed: SufficiencyEntry[] = [];
  let blocked = false;
  const next = entries.map((entry) => {
    if (entry.status !== "open") return entry;
    if (entry.openedBy !== "fanout") return entry;
    if (String(entry.closingTool || "").trim()) return entry;
    if (!remainder.length) {
      // Every unit this entry named came back decided — accepted or rejected, never open again.
      const acceptedAll = covered.every((unit) => accepted.has(unit));
      const stamp = acceptedAll
        ? `resolved: ${who} returned a verified result for every unit this entry named`
        : `blocked: ${who} returned without verification for ${covered.filter((unit) => !accepted.has(unit)).length} ` +
          `of the ${covered.length} unit(s) this entry named${why ? ` — ${why}` : ""}`;
      if (!acceptedAll) blocked = true;
      const updated: SufficiencyEntry = { ...entry, status: "closed", closedBy: stamp.slice(0, 200), closedAt: at };
      resolved.push(updated);
      return updated;
    }
    const question = narrowUnitQuestion(entry.question, remainder.length);
    if (question === entry.question) return entry;
    const updated: SufficiencyEntry = { ...entry, question };
    narrowed.push(updated);
    return updated;
  });
  return { entries: next, resolved, narrowed, covered, remaining: remainder, blocked };
}

/**
 * The count a per-unit question leads with, rewritten DOWN to what is left. Shape only: the
 * writer's own format is the only thing touched, and a question with no leading count (a
 * build/constraint/verification bar) is returned unchanged rather than guessed at.
 */
function narrowUnitQuestion(question: string, remaining: number): string {
  const count = Math.max(0, Math.floor(Number(remaining) || 0));
  return String(question || "").replace(/^\d+ unit\(s\)/, `${count} unit(s)`);
}

/**
 * 3a's THIRD WRITER — the compiler's own two signals, turned into ledger entries.
 *
 * WHY THIS EXISTS (program §3a: the ledger is "written by the reflection packet …, by the fan-out
 * packet when a criterion has no evidence, and by the compiler when memory is starved or a half was
 * squeezed")
 *
 * Both signals are facts the COMPILER already computes and reports in its receipt, and both were
 * read by nothing but the receipt itself.
 *
 * NEITHER ENTRY SETS `closingTool`, and that is deliberate rather than an omission. `closingTool` is
 * the field that makes an entry BLOCKING (`sufficiencyFinishDenial`), and the additive spec this
 * work sits under is explicit: never change finish-refusal semantics, and where the choice is
 * "make the harness enforce this" or "give the model the information", choose the information. So
 * both are recorded, rendered into the run's own working block and carried in the ledger, and the
 * model decides. The memory one names the action it would take (`memory_read`), which is what §3
 * rule 1 asks for; the squeezed one has no action to name, because more acquisition is what makes
 * context pressure worse and no tool called from inside the run widens a window — the remedy is
 * structural (narrow the ask, resume under a larger window) and belongs to the user.
 */
export function compilerSufficiencyGap(input: {
  memoryActivation?: {
    mode?: string;
    /** Approved capsules in the index this compile ranked — 0 means there is nothing to want. */
    indexCapsules?: number;
    activated?: unknown[];
    /** Why each blocked candidate was blocked; the count of blocked candidates is its sum. */
    blockedByReason?: Record<string, number>;
    fallbackReason?: string;
  };
  /** The two-half plan's own verdict: which half could not reach its floor, if any. */
  squeezed?: string | null;
}): {
  question: string;
  expectedEvidence: string;
  /** The action a reader would take, when one exists. ADVISORY — never sets `closingTool`. */
  acquisition?: string;
  signal: "memory-starved" | "half-squeezed";
} | null {
  if (process.env.CLASP_REVERT_SUFFICIENCY_WRITERS === "1") return null;
  const activation = input.memoryActivation;
  const activated = Array.isArray(activation?.activated) ? activation!.activated!.length : 0;
  const blocked = Object.values(activation?.blockedByReason || {}).reduce(
    (sum, value) => sum + (Number(value) || 0),
    0,
  );
  const starved =
    Number(activation?.indexCapsules || 0) > 0 &&
    activation?.mode === "sparse" &&
    activated === 0 &&
    blocked > 0;
  if (starved) {
    return {
      question:
        `no approved capsule activated for this task while ${blocked} candidate(s) matched keys and stayed below the cap — ` +
        "is there prior knowledge for this ask?",
      expectedEvidence: "what the store actually holds for this task, or that it holds nothing relevant",
      acquisition: "memory_read",
      signal: "memory-starved",
    };
  }
  const squeezed = String(input.squeezed || "").trim();
  if (squeezed) {
    return {
      question:
        `the ${squeezed.toUpperCase()} half of the served context could not reach its floor on this window — ` +
        "this ask may not fit the window it is running under",
      expectedEvidence:
        "either a narrower ask, or a resumed run under a larger window; acquisition cannot widen a window",
      // No action to name, for the reason in the note above.
      signal: "half-squeezed",
    };
  }
  return null;
}

/** How a run reads the acquisition that closes an entry, location included when there is one. */
function describeAcquisition(entry: SufficiencyEntry): string {
  const tool = String(entry.closingTool || "").trim();
  const locator = String(entry.acquisitionLocator || "").trim();
  return `${tool}${locator ? ` of ${locator}` : ""}`;
}

/** The line a run reads about its own open questions. Empty when there are none. */
export function renderSufficiencyBlock(entries: readonly SufficiencyEntry[] | undefined): string {
  const view = viewSufficiency(entries);
  if (!view.open.length) return "";
  return [
    "[CLASP_SUFFICIENCY_V1 — what this run has recorded that it does not yet know]",
    ...view.open.map((entry) => {
      const acquisition = String(entry.closingTool || "").trim();
      return (
        `${entry.id}: ${entry.question}` +
        (entry.target ? ` (for ${entry.target})` : "") +
        (entry.expectedEvidence ? ` — expected: ${entry.expectedEvidence}` : "") +
        (acquisition
          ? ` — close it with ${describeAcquisition(entry)} and the recorded result from there is what closes it`
          : " — no acquisition is named for this; it is recorded, not a reason to refuse a finished delivery")
      );
    }),
    "A claim that one of these was answered does not close it; the recorded tool result does.",
  ].join("\n");
}

/**
 * The finish gate's read. Returns the refusal reason naming the question(s), or undefined.
 * Only entries with a named acquisition can refuse: the host must be able to say what would
 * satisfy them.
 */
export function sufficiencyFinishDenial(entries: readonly SufficiencyEntry[] | undefined): string | undefined {
  const blocking = viewSufficiency(entries).blocking;
  if (!blocking.length) return undefined;
  return (
    `finish not accepted yet: this run recorded ${blocking.length} open question(s) that its own evidence has not answered — ` +
    blocking.map((entry) => `${entry.id}: ${entry.question} (close with ${describeAcquisition(entry)})`).join(" | ") +
    ". Acquire the named evidence and finish again."
  );
}

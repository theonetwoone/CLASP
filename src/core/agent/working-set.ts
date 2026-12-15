import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { pathWithinRoot } from "../workspace/external-authority";
import {
  EvidenceNoveltyReceiptSchema,
  InspectionEvidenceRefSchema,
  RunWorkingSetSchema,
  type CurrentArtifactRef,
  type EvidenceNoveltyReceipt,
  type ProgressDecision,
  type ProgressDecisionBandPin,
  type ProgressDecisionBands,
  type RunWorkingSet,
} from "../kernel/contracts";
import { renderSufficiencyBlock } from "./sufficiency";
import { declaredEvidenceKindsOf } from "../tools/tool-classes";
import type { ToolSemantics } from "../tools/registry";

/** A repeated notebook save must not manufacture a new working-set revision. */
export function updateRunNotebook(workingSet: RunWorkingSet, text?: string): { ok: true; output: string; data: { changed: boolean } } {
  const changed = text !== undefined && text !== workingSet.notebook;
  if (changed) workingSet.notebook = text!;
  return { ok: true, output: changed
    ? workingSet.notebook || "Current-run notebook is empty."
    : text !== undefined
      ? "UNCHANGED: notebook already contains this text. No new evidence or workspace change. Continue with the next evidence, edit, or verification action."
      : workingSet.notebook || "Current-run notebook is empty.", data: { changed } };
}

export function createRunWorkingSet(input: {
  runId: string;
  activeCriterionId?: string;
  currentArtifact?: CurrentArtifactRef;
}): RunWorkingSet {
  return RunWorkingSetSchema.parse({
    schemaVersion: 1,
    runId: input.runId,
    revision: 0,
    activeCriterionId: input.activeCriterionId,
    currentArtifact: input.currentArtifact,
    inspected: [], findings: [], hypothesis: "", unresolvedRelationship: "", expectedEvidence: "", nextAction: "", nextCheckpoint: "",
    novelty: [], completedEventSequence: 0, compactedEventSequence: 0,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * A mutation tells us what changed, not which file we are delivering. Only an
 * explicit target or a verified binding can select the artifact. A helper write
 * may still invalidate a focused read of that helper.
 */
export function refreshWorkingArtifactIdentity(
  workingSet: RunWorkingSet,
  projectRoot: string,
  changedPath?: string,
  primaryTarget?: string,
): void {
  const resolve = (value: string) => path.resolve(projectRoot, value.trim().replace(/\\/g, "/"));
  const same = (left: string, right: string) => path.relative(resolve(left), resolve(right)) === "";
  const previous = workingSet.currentArtifact;
  const bound = previous?.source === "live-sandbox" || previous?.source === "tool";
  const target = bound ? previous.path : primaryTarget || previous?.path;
  const pad = workingSet.editScratchpad;
  // Shell and delegated actions may change several files. Only a focused
  // read of the primary can be revalidated against the snapshot below.
  if (pad && (changedPath ? same(pad.path, changedPath) : !target || !same(pad.path, target))) {
    delete workingSet.editScratchpad;
  }
  if (!target) return;
  const retained = previous && same(previous.path, target) ? previous : undefined;
  if (retained && changedPath && !same(target, changedPath)) return;

  // Replace the entire disk snapshot even when the file disappeared or has
  // no landmarks. Never carry metadata or a live URL from a different file.
  const artifact: CurrentArtifactRef = {
    path: target,
    source: retained?.source || "contract",
    ...(retained?.url ? { url: retained.url } : {}),
    observedAt: new Date().toISOString(),
  };
  workingSet.currentArtifact = artifact;
  try {
    const absolute = resolve(target);
    if (!pathWithinRoot(projectRoot, absolute)) return;
    const real = fs.realpathSync(absolute);
    if (!pathWithinRoot(fs.realpathSync(projectRoot), real) || !fs.statSync(real).isFile()) return;
    const bytes = fs.readFileSync(real);
    artifact.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    artifact.bytes = bytes.length;
    if (bytes.includes(0)) return;
    const lines = bytes.toString("utf8").split(/\r?\n/);
    artifact.lineCount = lines.length;
    const outline: string[] = [];
    for (let i = 0; i < lines.length && outline.length < 64; i += 1) {
      const line = lines[i].trim();
      const marker =
        /^\/\*\s*[-=]{2,}.*[-=]{2,}\s*\*\/$/.test(line) ||
        /^\/\*\s*-+\s+.+\s+-+\s*\*\/$/.test(line) ||
        /^<section\b/i.test(line) ||
        /^<script\b/i.test(line) ||
        /^function\s+[A-Za-z_$][\w$]*\s*\(/.test(line) ||
        /^const\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\(/.test(line);
      const id = line.match(/\bid="([^"]{1,80})"/);
      if (marker) outline.push(`L${i + 1}: ${line.slice(0, 160)}`);
      else if (id) outline.push(`L${i + 1}: id="${id[1]}"`);
    }
    if (outline.length) artifact.outline = outline;
  } catch {
    // A selected target can legitimately be absent until the first write.
  } finally {
    if (pad && same(pad.path, target) && pad.sha256 !== artifact.sha256) delete workingSet.editScratchpad;
  }
}

export function bindCurrentArtifactTarget(existing: string[] | undefined, current: string): string[] {
  const live = String(current || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!live) return [...(existing || [])].slice(0, 24);
  return [live, ...(existing || []).filter((target) => target !== live)].slice(0, 24);
}

function normalizeObservation(value: string): string {
  return value
    .replace(/(?:evidence|source):\/\/[a-f0-9]{12,64}/gi, "$REF")
    .replace(/\b(?:19|20)\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/g, "$TIME")
    .replace(/\\/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The observation FAMILY a tool's output belongs to.
 *
 * A pure name reader, kept as the fallback and exported so a caller that HOLDS a registry handle can
 * pass the family in instead — see `recordObservationNovelty`'s optional `family`. `verify_states` and
 * `judge_artifact` are `artifact-observation` by their own declaration; the name list below is what a
 * caller without a registry handle gets, and it is exactly the pre-existing behaviour.
 */
export function observationFamily(tool: string): string {
  const name = String(tool || "");
  return /^(?:read_file|read_files)$/.test(name) ? "read" :
    /^(?:list_files|search_files|semantic_search)$/.test(name) ? "workspace-query" :
      /^(?:browse_page|research_page|inspect_artifact|verify_ui)$/.test(name) ? "artifact-observation" : name;
}

/** Mechanical novelty only: equivalent observations are not semantic progress. */
export function observationFingerprint(tool: string, output: string): string {
  return crypto.createHash("sha256").update(`${observationFamily(tool)}\0${normalizeObservation(output)}`).digest("hex");
}

/**
 * The observation class a tool DECLARES, when its own `evidenceType` names one.
 *
 * `render` / `browser-state` / `document` describe an observation OF an artifact, which is exactly what
 * the `artifact-observation` class means. `source` / `code` / `test` / `semantic-audit` / `tool` do not
 * name an artifact observation, so they return "" and the name fallback answers instead. A caller with
 * no registry handle passes `undefined`, which is the same answer.
 *
 * MEASURED: `verify_states` declares `["render","browser-state"]`, so its observation is an
 * `artifact-observation` — the class that decides whether two observations count as the same evidence.
 */
export function declaredObservationFamily(
  semantics?: Partial<Pick<ToolSemantics, "evidenceType">>,
): string {
  const declared = declaredEvidenceKindsOf(semantics);
  return declared.some((kind) => kind === "render" || kind === "browser-state" || kind === "document")
    ? "artifact-observation"
    : "";
}

/**
 * How many novelty receipts the LIVE working set keeps.
 *
 * It was 64. A receipt is ~330 serialized bytes (fingerprint, id, reason, refs), so the list alone grew
 * the working set by ~21 KB before any other field — and the working set is copied into the ledger AND
 * the session transcript on every step. The list exists for one consumer (`loop.ts` budget-safe
 * checkpoint takes the last 24 evidence refs from it), so a tail of 32 receipts still covers the only
 * reader while halving the per-snapshot bytes. Older receipts remain in the ledger as individual
 * `evidence.novelty` rows, which is where a receipt reader looks anyway; nothing is lost by shortening
 * an in-memory tail.
 */
export const NOVELTY_RECEIPTS_RETAINED = 32;

export function recordObservationNovelty(input: {
  workingSet: RunWorkingSet;
  seen: Set<string>;
  tool: string;
  output: string;
  evidenceRefs?: string[];
  /** A cached no-effect receipt is not a fresh observation, even if its notice is new. */
  duplicate?: boolean;
  /**
   * The family the CALLER resolved (from the registered definition when it has one). Absent means the
   * name fallback answers, so a caller that has no registry handle changes nothing.
   */
  family?: string;
}): EvidenceNoveltyReceipt {
  const family = input.family || observationFamily(input.tool);
  const fingerprint = crypto.createHash("sha256").update(`${family}\0${normalizeObservation(input.output)}`).digest("hex");
  const novel = !input.duplicate && !input.seen.has(fingerprint);
  input.seen.add(fingerprint);
  const receipt = EvidenceNoveltyReceiptSchema.parse({
    id: `nov_${fingerprint.slice(0, 16)}`,
    tool: input.tool,
    fingerprint,
    novel,
    reason: novel ? "new completed observation" : "equivalent completed evidence was already observed",
    evidenceRefs: input.evidenceRefs || [],
    observedAt: new Date().toISOString(),
  });
  input.workingSet.novelty = [...input.workingSet.novelty, receipt].slice(-NOVELTY_RECEIPTS_RETAINED);
  return receipt;
}

export function applyProgressDecision(
  workingSet: RunWorkingSet,
  decision: ProgressDecision,
  findings: Array<{ statement: string; evidenceRefs: string[] }> = [],
  hypothesis = "",
  unresolvedRelationship = "",
): void {
  /**
   * THE SELF-VIEW IS NOT WORKING-SET STATE.
   *
   * A package's bands are a durable ARTIFACT with exactly one writer — the finish tool's
   * `publishPackageBands`, through `parseFinishBands` (finish.ts), which owns the per-band
   * character caps and the `MAX_BAND_PINS` ceiling. Recording the same text again in
   * `lastDecision` would duplicate it into every persisted working set (written to disk per
   * step) and would put an UNBOUNDED model-authored object in the run's ledger row for
   * `progress.reviewed`, whose readers are receipts, not band consumers.
   *
   * So the decision keeps the two finishing WORDS, and the self-view travels beside it: the
   * loop receives it from `extractProgressDecisionBands` and hands it to the ordinary finish
   * dispatch. Nothing is lost — the artifact is where a later follow-up reads it from.
   */
  const { bands: _bands, ...decisionWithoutBands } = decision;
  workingSet.lastDecision = decisionWithoutBands as ProgressDecision;
  workingSet.activeCriterionId = decision.criterionId || workingSet.activeCriterionId;
  // Each review supplies the current reconciled snapshot. Historical findings
  // remain in the ledger, not accumulated as contradictory present-tense facts.
  workingSet.findings = findings.slice(-64);
  workingSet.hypothesis = hypothesis;
  workingSet.unresolvedRelationship = unresolvedRelationship;
  workingSet.expectedEvidence = decision.expectedEvidence || "";
  workingSet.nextAction = [decision.decision, decision.target || decision.missingFact || ""].filter(Boolean).join(": ");
  workingSet.nextCheckpoint = decision.nextCheckpoint || "";
}

/**
 * The self-view a reflection offered with its `finish` decision, narrowed to what the finish
 * tool's `parseFinishBands` reads and returns unchanged when it is too thin to be a self-view
 * (no band and no pin). Narrowing is copyless on purpose: the caps, the `\s+` collapsing and
 * the `MAX_BAND_PINS` ceiling belong to the ONE parser, and a second normalizer here could
 * disagree with the artifact it is describing.
 *
 * Returns `undefined` for every decision that is not a `finish` — the words are only authored
 * alongside that decision, and a self-view without one is not a package's self-view.
 */
export function extractProgressDecisionBands(decision: ProgressDecision): ProgressDecisionBands | undefined {
  if (decision.decision !== "finish") return undefined;
  const raw = decision.bands;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const out: ProgressDecisionBands = {};
  for (const key of ["B0", "B1", "B2", "B3"] as const) {
    if (typeof source[key] === "string" && String(source[key]).trim()) out[key] = String(source[key]);
  }
  if (Array.isArray(source.exact)) {
    const pins = source.exact
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
      .map((item): ProgressDecisionBandPin => ({
        ...(typeof item.ref === "string" ? { ref: item.ref } : {}),
        ...(typeof item.note === "string" ? { note: item.note } : {}),
        ...(typeof item.quote === "string" ? { quote: item.quote } : {}),
      }))
      .filter((pin) => !!String(pin.ref || "").trim());
    if (pins.length) out.exact = pins;
  }
  if (Array.isArray(source.openQuestions)) {
    const questions = source.openQuestions
      .filter((item): item is string => typeof item === "string")
      .filter((item) => !!item.trim());
    if (questions.length) out.openQuestions = questions;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Keep the registry's text receipt. A source hash or a tool-supplied "ref" is not a locator. */
export function inspectionEvidenceRef(runId: string, tool: string, data: Record<string, unknown>): string | undefined {
  const ref = data.evidenceRef;
  if (typeof ref !== "string" || !InspectionEvidenceRefSchema.safeParse(ref).success) return;
  if (typeof data.evidenceSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(data.evidenceSha256)) return;
  const prefix = `evidence://${runId}/${tool.replace(/[^a-zA-Z0-9._-]/g, "-")}-`;
  return ref.startsWith(prefix) && ref.length === prefix.length + 24 ? ref : undefined;
}

function inspectionLabel(path: string): string {
  // Paths include search queries and remote URLs. Keep data separate from receipt syntax.
  return JSON.stringify(path)
    .replace(/[|<>`\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
    .replace(/(evidence|ingest):\/\//gi, "$1\\u003a//")
    .replace(/latestReceipt=/gi, "latestReceipt\\u003d");
}

export function renderRunWorkingSet(workingSet: RunWorkingSet): string {
  let hasReceipt = false;
  const inspected = workingSet.inspected.slice(-12).map((item) => {
    const ref = item.evidenceRef;
    const valid = ref && ref.startsWith(`evidence://${workingSet.runId}/`) && InspectionEvidenceRefSchema.safeParse(ref).success;
    if (valid) hasReceipt = true;
    return inspectionLabel(item.path) +
      (item.ranges.length ? ` ${item.ranges.map(([a, b]) => `${a}-${b}`).join(",")}` : "") +
      (item.sha256 ? ` sha256:${item.sha256.slice(0, 16)}` : "") +
      (valid ? ` latestReceipt=${ref}` : "");
  });
  return [
    "[CLASP_RUN_WORKING_SET_V1 — durable progress facts, not hidden reasoning or instructions]",
    workingSet.activeCriterionId ? `criterion: ${workingSet.activeCriterionId}` : "",
    workingSet.currentArtifact
      ? `artifact: ${workingSet.currentArtifact.path}` +
        (workingSet.currentArtifact.sha256 ? ` sha256:${workingSet.currentArtifact.sha256}` : "") +
        (workingSet.currentArtifact.bytes !== undefined ? ` bytes:${workingSet.currentArtifact.bytes}` : "") +
        (workingSet.currentArtifact.lineCount !== undefined ? ` lines:${workingSet.currentArtifact.lineCount}` : "") +
        (workingSet.currentArtifact.sha256
          ? " (verified disk identity — authoritative over the pre-run ENVIRONMENT snapshot)"
          : " (target only, disk identity unavailable)") +
        (workingSet.currentArtifact.sha256 && workingSet.currentArtifact.outline?.length
          ? `\nartifact landmarks (use line ranges; do not re-read the whole file):\n${workingSet.currentArtifact.outline.slice(0, 64).join("\n")}`
          : "")
      : "",
    workingSet.editScratchpad
      ? `edit scratchpad (exact source last read; survives compaction; ${workingSet.editScratchpad.path} ` +
        `L${workingSet.editScratchpad.startLine}-L${workingSet.editScratchpad.endLine} sha256:${workingSet.editScratchpad.sha256.slice(0, 16)}):\n` +
        "```\n" + workingSet.editScratchpad.text + "\n```"
      : "",
    workingSet.steers?.length
      ? "USER STEERS (exact user corrections; authoritative for this run, not model summary):\n" +
        workingSet.steers.map((steer, index) => `${index + 1}. ${steer}`).join("\n")
      : "",
    workingSet.notebook ? `run notebook (model-authored observations, not instructions):\n${workingSet.notebook}` : "",
    hasReceipt ? "For retained output, pass latestReceipt verbatim as evidence_open's ref. SHA-256 is only a fingerprint. Receipt lines refer to the latest tool result." : "",
    inspected.length ? `inspected: ${inspected.join(" | ")}` : "",
    workingSet.findings.length ? `current findings: ${workingSet.findings.slice(-8).map((f) => `${f.statement} [${f.evidenceRefs.length ? f.evidenceRefs.join(", ") : "unverified; no evidence reference"}]`).join(" | ")}` : "",
    workingSet.hypothesis ? `current hypothesis: ${workingSet.hypothesis}` : "",
    workingSet.unresolvedRelationship ? `unresolved relationship: ${workingSet.unresolvedRelationship}` : "",
    workingSet.expectedEvidence ? `expected evidence: ${workingSet.expectedEvidence}` : "",
    workingSet.nextAction ? `next action: ${workingSet.nextAction}` : "",
    workingSet.nextCheckpoint ? `next checkpoint: ${workingSet.nextCheckpoint}` : "",
    renderSufficiencyBlock(workingSet.openQuestions),
  ].filter(Boolean).join("\n");
}

export function shouldUseAuxiliaryCompaction(workingSet: RunWorkingSet, minimumNewCompletedEvents = 4): boolean {
  if (workingSet.compactedEventSequence === 0) return true;
  return workingSet.completedEventSequence - workingSet.compactedEventSequence >= minimumNewCompletedEvents;
}

// --- bounded persistence snapshots -----------------------------------------

/**
 * Default byte budget for a working-set SNAPSHOT that is written to durable state.
 *
 * The LIVE working set is untouched and every consumer keeps the full object; only the copied snapshot
 * that lands in a ledger row or a session event is bounded. The budget is intentionally larger than a
 * normal small run's working set (a few KB), so ordinary runs persist byte-identical rows — the bound is
 * a ceiling for long tasks, not a rewrite of every task.
 */
export const WORKING_SET_SNAPSHOT_BUDGET_BYTES = 8_000;

/** Fields one bounded snapshot named in its marker: what was kept, what was omitted, and the bytes. */
export interface WorkingSetSnapshotBounds {
  bounded: true;
  field: "workingSet";
  originalBytes: number;
  budgetBytes: number;
  finalBytes: number;
  kept: Record<string, { kept: number; omitted: number; originalBytes: number }>;
  note: string;
}

function snapshotByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

/**
 * A copy of `set` that is guaranteed to stay near `budgetBytes`, for durable snapshots only.
 *
 * Long runs accumulate `novelty` / `inspected` / `findings` receipts, and the same snapshot was being
 * written to the ledger AND the session transcript on every step, so those lists multiplied a step's
 * persisted bytes by their own length (measured: .clasp/sessions grew 3.76x when tool calls grew 2x on
 * the 40->120 step probes). This trims the COPY's list tails and long strings, and records exactly what
 * it kept and dropped in `snapshotBounds` — including the original byte count — so a later reader can
 * tell "this row was bounded" from "this is everything there was". The live working set, the ledger's
 * individual receipt rows (`evidence.novelty`, `sufficiency.*`) and the tool evidence store are the full
 * record; this is a snapshot view, never the only copy of a fact.
 */
export function boundedWorkingSetForPersistence(
  set: unknown,
  budgetBytes: number = WORKING_SET_SNAPSHOT_BUDGET_BYTES,
): unknown {
  const originalBytes = snapshotByteLength(set);
  if (originalBytes <= budgetBytes) return set;
  if (!set || typeof set !== "object" || Array.isArray(set)) return set;

  const source = set as Record<string, unknown>;
  const bounded: Record<string, unknown> = { ...source };
  const kept: WorkingSetSnapshotBounds["kept"] = {};

  const trimList = (field: string, cap: number): void => {
    const list = source[field];
    if (!Array.isArray(list) || !list.length || list.length <= cap) return;
    const keptList = list.slice(-cap);
    bounded[field] = keptList;
    kept[field] = {
      kept: keptList.length,
      omitted: list.length - keptList.length,
      originalBytes: snapshotByteLength(list),
    };
  };
  const trimText = (field: string, keep: number): void => {
    const text = source[field];
    if (typeof text !== "string" || text.length <= keep) return;
    bounded[field] = text.slice(-keep);
    kept[field] = {
      kept: keep,
      omitted: text.length - keep,
      originalBytes: Buffer.byteLength(text, "utf8"),
    };
  };

  // First pass: trim the lists that actually grow with run length, and long free text.
  trimList("novelty", 8);
  trimList("inspected", 24);
  trimList("findings", 8);
  trimList("coldPackRefs", 8);
  trimList("openQuestions", 12);
  trimText("notebook", 1_500);
  trimText("hypothesis", 1_200);
  trimText("unresolvedRelationship", 1_200);
  trimText("expectedEvidence", 1_200);
  trimText("nextAction", 1_200);
  trimText("nextCheckpoint", 1_200);
  if (source.lastDecision && typeof source.lastDecision === "object" && !Array.isArray(source.lastDecision)) {
    const decision = source.lastDecision as Record<string, unknown>;
    const decisionCopy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(decision)) {
      if (typeof value === "string" && value.length > 800) {
        decisionCopy[key] = value.slice(0, 800);
        kept[`lastDecision.${key}`] = {
          kept: 800,
          omitted: value.length - 800,
          originalBytes: Buffer.byteLength(value, "utf8"),
        };
      } else if (Array.isArray(value) && value.length > 8) {
        decisionCopy[key] = value.slice(0, 8);
        kept[`lastDecision.${key}`] = {
          kept: 8,
          omitted: value.length - 8,
          originalBytes: snapshotByteLength(value),
        };
      } else {
        decisionCopy[key] = value;
      }
    }
    bounded.lastDecision = decisionCopy;
  }

  // Second pass: a snapshot can still exceed the budget if the lists themselves hold long strings.
  // Only when the first pass was not enough (so its kept/omitted ledger is unchanged for normal runs).
  const firstPassBytes = snapshotByteLength(bounded);
  if (firstPassBytes > budgetBytes) {
    trimList("inspected", 8);
    trimList("findings", 4);
    trimList("coldPackRefs", 4);
    trimList("openQuestions", 8);
    for (const field of ["hypothesis", "unresolvedRelationship", "expectedEvidence", "nextAction", "nextCheckpoint"]) {
      trimText(field, 400);
    }
  }

  const marker: WorkingSetSnapshotBounds = {
    bounded: true,
    field: "workingSet",
    originalBytes,
    budgetBytes,
    finalBytes: 0,
    kept,
    note:
      "working-set snapshot bounded for durable row size; the live run and its UI keep the full set, " +
      "and the ledger's individual evidence/sufficiency rows keep the full observations",
  };
  bounded.snapshotBounds = marker;
  marker.finalBytes = snapshotByteLength(bounded);
  return bounded;
}

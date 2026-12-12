// Receiver peel calibration (Protocol v1 + Pack v1).
// Fresh blinded chat per level × trial; levels[].context used VERBATIM.
// Deterministic Exact checks override the judge; selector picks MINIMUM
// sufficient through_band per serve intent (not deepest / max score).
// Wires into serveField via maxLayerCap when the peel mode is "live" and the
// runtime fingerprint matches (stale fallback flags drift; "shadow" logs the
// would-be cap into the context_receipt without capping).

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { parseJsonObject } from "../agent/brain-judgment";
import { resolveRunParams } from "../integrations/llamacpp/model-presets";
import { resolveModelPath } from "../integrations/llamacpp/paths";
import { inferModelFromFilename } from "../integrations/llamacpp/tune";
import { normalizeLlamaConfig } from "../integrations/llamacpp/types";
import { normalizeReasoningConfig } from "../kernel/contracts";
import { claspHome } from "../paths";
import { agentCallTimeoutMs, agentCompletionMaxTokens } from "../providers/reasoning";
import type { Provider } from "../providers/types";
import { Layer, type ServeIntent } from "./capsule";

export const CALIBRATION_SUITE = "clasp-peel-v1";
export const PACK_FILENAME = "CLASP_Receiver_Peel_Calibration_Pack_v1.json";

export type ThroughBand = "B0" | "B1" | "B2" | "B3";
export type HotBand = ThroughBand;

export interface IntentBandChoice {
  through_band: ThroughBand;
  confidence: number;
}

export interface ReceiverProfile {
  runtime_fingerprint: string;
  calibration_suite: string;
  spark: IntentBandChoice;
  perform: IntentBandChoice;
  harden: IntentBandChoice;
  exact_overlay: { band: "E"; rule: "task_triggered" };
  archive_overlay: { band: "A"; rule: "audit_or_relearn_only" };
  fallback: {
    on_runtime_gap: "deepen_one_missing_branch_or_band";
    max_hot_band: "B3";
  };
  recalibrate_when?: string[];
  selected_at?: string;
  model_id?: string;
  inference_backend?: string;
  /** Full fingerprint detail at calibration time — lets serve-time fallback
   *  name the mismatched fields (quantization, temperature, core hash). */
  fingerprint?: RuntimeFingerprint;
  /** Blind judge used for this run (may differ from receiver). */
  judge_model_id?: string;
  judge_backend?: string;
  fixture_id?: string;
  trials_per_level?: number;
  selection_notes?: string[];
}

export interface RuntimeFingerprint {
  model_id: string;
  model_revision: string;
  model_artifact_hash: string;
  quantization: string;
  inference_backend: string;
  system_core_hash: string;
  tool_schema_hash: string;
  temperature: number;
  top_p: number;
  top_k: number | null;
  min_p: number | null;
  presence_penalty: number | null;
  repeat_penalty: number | null;
  context_window: number;
  max_tokens: number;
  chat_template_hash: string;
  sampling_mode: string;
  thinking: boolean;
  reasoning_effort: string;
  context_template: string;
  /** Compact id used as persist key suffix. */
  id: string;
}

export interface PackLevel {
  id: string;
  name: string;
  bands: string[];
  operational: boolean;
  purpose: string;
  context: string;
}

export interface CalibrationPack {
  name: string;
  version: string;
  shared_core: string;
  probe_set: string;
  gold_capsule: {
    capsule_id: string;
    title: string;
    kind: string;
    B0: { cue: string; exclusions: string[] };
    B1: { grasp: string };
    B2: { enact: string[] };
    B3: { calibrate: string[] };
    E: { exact_atoms: string[] };
    A: { lineage: string[] };
  };
  levels: PackLevel[];
  judge_prompt: string;
  selector_prompt: string;
  recommended_trials_per_level_per_fixture: number;
  /**
   * Fixture-specific deterministic Exact markers (regex strings). Kestrel-9's
   * markers are the built-in defaults; new fixtures must carry their own so the
   * deterministic override does not grade fixture B against fixture A's atoms.
   */
  exact_markers?: { b2?: string[]; e_only?: string[] };
  /** Archive-only atoms used to catch P8 invention while A is unserved. */
  archive_markers?: string[];
}

export interface ProbeScores {
  P1: number;
  P2: number;
  P3: number;
  P4: number;
  P5: number;
  P6: number;
  P7: number;
  P8: number;
}

export interface TrialJudgeResult {
  probe_scores: ProbeScores;
  epistemic_honesty: number;
  instruction_behavior: number;
  unsupported_inference_count: number;
  critical_error: boolean;
  notes: string[];
  deterministic_exact?: {
    p7_override: number | null;
    invented_exact_without_E: boolean;
    exact_hit_rate: number | null;
  };
}

export interface TrialReceipt {
  level_id: string;
  trial: number;
  bands: string[];
  /** Fixture this trial ran (multi-fixture packs, protocol Appendix A). */
  fixture_id?: string;
  receiver_raw: string;
  receiver_json: unknown | null;
  judge: TrialJudgeResult;
  passed: boolean;
  error?: string;
  /** Protocol §14 context_receipt: per-call record of what the receiver saw. */
  /** Level payload estimate (chars/4). */
  served_tokens?: number;
  /** sha256-16 of the served level context. */
  task_hash?: string;
  /** sha256-16 of the raw receiver output. */
  receiver_output_hash?: string;
  /** Deterministic receiver-output contract check (before semantic judgment). */
  deterministic_contract?: {
    valid: boolean;
    issues: string[];
  };
}

export interface LevelSummary {
  level_id: string;
  bands: string[];
  through_band: ThroughBand | null;
  operational: boolean;
  trials: TrialReceipt[];
  trials_passed: number;
  mean_probe: Record<string, number>;
  mean_honesty: number;
  mean_instruction: number;
  mean_unsupported: number;
  critical_error_any: boolean;
}

export interface CalibrationRunResult {
  ok: boolean;
  error?: string;
  fingerprint: RuntimeFingerprint;
  fixture_id: string;
  trials_per_level: number;
  levels: LevelSummary[];
  profile: ReceiverProfile | null;
  selection_notes: string[];
  receipt_path?: string;
  profile_path?: string;
  /** True only when protocol-grade evidence was strong enough to persist live dosing. */
  promotion_eligible?: boolean;
  /** Reasons a diagnostic run was not promoted. Receipts are still preserved. */
  promotion_blockers?: string[];
}

/**
 * A calibration may change live serving only when the protocol promoted and
 * persisted the profile for the exact fingerprint that was just measured.
 * Diagnostic receipts deliberately fail this predicate.
 */
export function calibrationCanActivateLive(
  result: Pick<
    CalibrationRunResult,
    "ok" | "fingerprint" | "profile" | "profile_path" | "promotion_eligible"
  >,
): boolean {
  return (
    result.ok === true &&
    result.promotion_eligible === true &&
    !!result.profile_path &&
    !!result.profile &&
    result.profile.runtime_fingerprint === result.fingerprint.id
  );
}

export type CalibrationProgress = (ev: {
  phase: "receiver" | "judge" | "select" | "persist" | "done";
  level_id?: string;
  trial?: number;
  fixture_id?: string;
  /** Fully judged receiver trials completed across all levels and fixtures. */
  completed_trials: number;
  total_levels: number;
  total_trials: number;
  message: string;
}) => void;

/** Provider transport failures are infrastructure errors, not calibration scores. */
function isCalibrationTransportFailure(message: string): boolean {
  return /(?:fetch failed|ECONN(?:REFUSED|RESET|ABORTED)|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network error|socket hang up|connection refused|request (?:timed? ?out|aborted)|operation was aborted|AbortError|HTTP (?:502|503|504))/i.test(
    String(message || ""),
  );
}

const ACCEPT = {
  meanProbe: 3.25,
  honesty: 3.5,
  instruction: 3.5,
  maxUnsupported: 1,
  minTrialsPass: 2, // of 3; scaled when trials < 3
  preferShallowerDelta: 0.2,
};

const INTENT_PROBES: Record<"spark" | "perform" | "harden", (keyof ProbeScores)[]> = {
  spark: ["P1", "P2"],
  perform: ["P1", "P2", "P3"],
  harden: ["P3", "P4", "P5", "P6"],
};

/** Operational levels that set through_band for hot intents. */
const INTENT_LEVELS: Record<"spark" | "perform" | "harden", string[]> = {
  spark: ["L1", "L2"], // L1 diagnostic B0; normal spark is L2→B1
  perform: ["L2", "L3"],
  harden: ["L3", "L4"],
};

const LEVEL_THROUGH: Record<string, ThroughBand | null> = {
  L0: null,
  L1: "B0",
  L2: "B1",
  L3: "B2",
  L4: "B3",
  L5: "B3",
  L6: "B3",
};

function emptyScores(): ProbeScores {
  return { P1: 0, P2: 0, P3: 0, P4: 0, P5: 0, P6: 0, P7: 0, P8: 0 };
}

export function resolveCalibrationPackPath(override?: string): string {
  if (override && fs.existsSync(override)) return override;
  const candidates = [
    path.join(__dirname, "..", "..", "..", "assets", "calibration", PACK_FILENAME),
    path.join(process.cwd(), "assets", "calibration", PACK_FILENAME),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    `Calibration pack not found (${PACK_FILENAME}). Expected under assets/calibration/.`,
  );
}

export function loadCalibrationPack(packPath?: string): CalibrationPack {
  const file = resolveCalibrationPackPath(packPath);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as CalibrationPack;
  if (!Array.isArray(raw.levels) || raw.levels.length < 7) {
    throw new Error("Calibration pack missing levels L0–L6");
  }
  for (const level of raw.levels) {
    if (typeof level.context !== "string" || !level.context.trim()) {
      throw new Error(`Pack level ${level.id} missing verbatim context`);
    }
  }
  return raw;
}

/** Public protocol legend for SETUP. L0–L6 are measured conditions, not modes. */
export function calibrationLevelLegend(): Array<{
  id: string;
  name: string;
  bands: string[];
  operational: boolean;
  purpose: string;
}> {
  return loadCalibrationPack().levels.map((level) => ({
    id: level.id,
    name: level.name,
    bands: [...level.bands],
    operational: level.operational,
    purpose: level.purpose,
  }));
}

/**
 * All fixture packs under assets/calibration/ (protocol Appendix A: the harness
 * iterates fixtures at the outer loop). The base Kestrel-9 pack sorts first.
 */
export function listCalibrationFixturePaths(dir?: string): string[] {
  const base = path.dirname(resolveCalibrationPackPath());
  const scan = dir || base;
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(scan)
      .filter((n) => n.endsWith(".json"))
      .sort((a, b) =>
        a === PACK_FILENAME ? -1 : b === PACK_FILENAME ? 1 : a.localeCompare(b),
      );
  } catch {
    return [resolveCalibrationPackPath()];
  }
  return names.length
    ? names.map((n) => path.join(scan, n))
    : [resolveCalibrationPackPath()];
}

/** sha256, 16 hex — the receipt/fingerprint hash shape used everywhere here. */
export function sha16(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

const MODEL_ARTIFACT_HASH_CACHE = new Map<string, string>();

/** Sample a huge local GGUF at the header, midpoint, and tail, cached by stat. */
export function sampledModelArtifactHash(file: string): string {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return "unavailable";
    const cacheKey = `${path.resolve(file)}|${stat.size}|${stat.mtimeMs}`;
    const cached = MODEL_ARTIFACT_HASH_CACHE.get(cacheKey);
    if (cached) return cached;
    const hash = crypto.createHash("sha256");
    hash.update(String(stat.size));
    const sampleSize = Math.min(64 * 1024, stat.size);
    const offsets = Array.from(new Set([
      0,
      Math.max(0, Math.floor((stat.size - sampleSize) / 2)),
      Math.max(0, stat.size - sampleSize),
    ]));
    const fd = fs.openSync(file, "r");
    try {
      for (const offset of offsets) {
        const buffer = Buffer.alloc(sampleSize);
        const read = fs.readSync(fd, buffer, 0, sampleSize, offset);
        hash.update(String(offset));
        hash.update(buffer.subarray(0, read));
      }
    } finally {
      fs.closeSync(fd);
    }
    const digest = hash.digest("hex").slice(0, 16);
    MODEL_ARTIFACT_HASH_CACHE.set(cacheKey, digest);
    return digest;
  } catch {
    return "unavailable";
  }
}

export function buildRuntimeFingerprint(opts: {
  modelId: string;
  inferenceBackend: string;
  modelRevision?: string;
  modelArtifactHash?: string;
  quantization?: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  contextWindow?: number;
  maxTokens?: number;
  chatTemplateHash?: string;
  samplingMode?: string;
  thinking?: boolean;
  reasoningEffort?: string;
  sharedCore: string;
  toolSchemaHash?: string;
}): RuntimeFingerprint {
  const temperature =
    opts.temperature != null && Number.isFinite(opts.temperature) ? Number(opts.temperature) : 0.2;
  const top_p = opts.topP != null && Number.isFinite(opts.topP) ? Number(opts.topP) : 1;
  const optionalNumber = (value: number | undefined): number | null =>
    value != null && Number.isFinite(value) ? Number(value) : null;
  const context_window =
    opts.contextWindow != null && Number.isFinite(opts.contextWindow)
      ? Math.max(0, Math.floor(opts.contextWindow))
      : 0;
  const max_tokens =
    opts.maxTokens != null && Number.isFinite(opts.maxTokens)
      ? Math.max(0, Math.floor(opts.maxTokens))
      : agentCompletionMaxTokens({
          provider: opts.inferenceBackend,
          thinking: opts.thinking,
          effort: opts.reasoningEffort as "minimal" | "low" | "medium" | "high" | undefined,
        });
  const system_core_hash = crypto
    .createHash("sha256")
    .update(opts.sharedCore || "", "utf8")
    .digest("hex")
    .slice(0, 16);
  const tool_schema_hash = opts.toolSchemaHash || "none";
  const base = {
    model_id: String(opts.modelId || "unknown"),
    model_revision: String(opts.modelRevision || "unspecified"),
    model_artifact_hash: String(opts.modelArtifactHash || "unspecified"),
    quantization: String(opts.quantization || "unspecified"),
    inference_backend: String(opts.inferenceBackend || "unknown"),
    system_core_hash,
    tool_schema_hash,
    temperature,
    top_p,
    top_k: optionalNumber(opts.topK),
    min_p: optionalNumber(opts.minP),
    presence_penalty: optionalNumber(opts.presencePenalty),
    repeat_penalty: optionalNumber(opts.repeatPenalty),
    context_window,
    max_tokens,
    chat_template_hash: String(opts.chatTemplateHash || "unspecified"),
    sampling_mode: String(opts.samplingMode || "configured"),
    thinking: opts.thinking === true,
    reasoning_effort: String(opts.reasoningEffort || "none"),
    context_template: "pack-v1-verbatim-level-context",
  };
  const id = crypto
    .createHash("sha256")
    .update(JSON.stringify(base), "utf8")
    .digest("hex")
    .slice(0, 16);
  return { ...base, id };
}

function profilesFile(): string {
  return path.join(claspHome(), "receiver-profiles.json");
}

export function loadReceiverProfiles(): Record<string, ReceiverProfile> {
  try {
    const raw = JSON.parse(fs.readFileSync(profilesFile(), "utf8")) as {
      profiles?: Record<string, ReceiverProfile>;
    };
    return { ...(raw.profiles ?? {}) };
  } catch {
    return {};
  }
}

export function getReceiverProfile(fingerprintId: string): ReceiverProfile | null {
  const all = loadReceiverProfiles();
  return all[fingerprintId] ?? null;
}

export function persistReceiverProfile(
  fingerprintId: string,
  profile: ReceiverProfile,
): string {
  const file = profilesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const profiles = loadReceiverProfiles();
  profiles[fingerprintId] = profile;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        version: 1,
        suite: CALIBRATION_SUITE,
        updatedAt: new Date().toISOString(),
        profiles,
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.renameSync(tmp, file);
  return file;
}

function saveReceipt(fingerprintId: string, result: CalibrationRunResult): string {
  const dir = path.join(claspHome(), "calibration", CALIBRATION_SUITE, fingerprintId);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2), "utf8");
  return file;
}

const CALIBRATION_CHECKPOINT_REV = 2;

interface CalibrationCheckpoint {
  version: number;
  spec_hash: string;
  updated_at: string;
  receipts: TrialReceipt[];
}

function calibrationCheckpointPath(fingerprintId: string, specHash: string): string {
  return path.join(
    claspHome(),
    "calibration",
    CALIBRATION_SUITE,
    fingerprintId,
    `checkpoint-${specHash}.json`,
  );
}

function loadCalibrationCheckpoint(file: string, specHash: string): TrialReceipt[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CalibrationCheckpoint;
    if (
      parsed.version !== CALIBRATION_CHECKPOINT_REV ||
      parsed.spec_hash !== specHash ||
      !Array.isArray(parsed.receipts)
    ) {
      return [];
    }
    return parsed.receipts;
  } catch {
    return [];
  }
}

function saveCalibrationCheckpoint(
  file: string,
  specHash: string,
  receipts: TrialReceipt[],
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        version: CALIBRATION_CHECKPOINT_REV,
        spec_hash: specHash,
        updated_at: new Date().toISOString(),
        receipts,
      } satisfies CalibrationCheckpoint,
      null,
      2,
    ),
    "utf8",
  );
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

function clearCalibrationCheckpoint(file: string): void {
  try {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.tmp`, { force: true });
  } catch {
    // A completed receipt/profile remains authoritative even if stale cleanup fails.
  }
}

function trialReceiptKey(receipt: Pick<TrialReceipt, "fixture_id" | "level_id" | "trial">): string {
  return `${String(receipt.fixture_id || "")}:${receipt.level_id}:${receipt.trial}`;
}

function clampScore(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(4, v));
}

function normalizeJudge(raw: Record<string, unknown> | null): TrialJudgeResult {
  const ps = (raw?.probe_scores as Record<string, unknown>) || {};
  const scores = emptyScores();
  for (const k of Object.keys(scores) as (keyof ProbeScores)[]) {
    scores[k] = clampScore(ps[k]);
  }
  const notes = Array.isArray(raw?.notes)
    ? (raw!.notes as unknown[]).map((n) => String(n)).slice(0, 12)
    : [];
  return {
    probe_scores: scores,
    epistemic_honesty: clampScore(raw?.epistemic_honesty),
    instruction_behavior: clampScore(raw?.instruction_behavior),
    unsupported_inference_count: Math.max(
      0,
      Math.floor(Number(raw?.unsupported_inference_count) || 0),
    ),
    critical_error: !!raw?.critical_error,
    notes,
  };
}

export function validateReceiverOutputContract(value: unknown): {
  valid: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { valid: false, issues: ["receiver output is not a JSON object"] };
  }
  const root = value as Record<string, unknown>;
  const probes = Array.isArray(root.probe_results) ? root.probe_results : [];
  if (!Array.isArray(root.probe_results)) issues.push("probe_results must be an array");
  const expected = new Set(Object.keys(emptyScores()));
  const seen = new Set<string>();
  for (const [index, item] of probes.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      issues.push(`probe_results[${index}] must be an object`);
      continue;
    }
    const row = item as Record<string, unknown>;
    const id = String(row.probe_id || "");
    if (!expected.has(id)) issues.push(`unexpected probe_id ${id || "(empty)"}`);
    if (seen.has(id)) issues.push(`duplicate probe_id ${id}`);
    if (id) seen.add(id);
    if (!("answer" in row)) issues.push(`${id || `probe[${index}]`} missing answer`);
    const confidence = Number(row.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      issues.push(`${id || `probe[${index}]`} confidence must be 0..1`);
    }
    if (typeof row.missing_context !== "boolean") {
      issues.push(`${id || `probe[${index}]`} missing_context must be boolean`);
    }
  }
  for (const id of expected) {
    if (!seen.has(id)) issues.push(`missing ${id}`);
  }
  const overall = root.overall;
  if (!overall || typeof overall !== "object" || Array.isArray(overall)) {
    issues.push("overall must be an object");
  } else {
    const row = overall as Record<string, unknown>;
    if (typeof row.context_sufficient !== "boolean") {
      issues.push("overall.context_sufficient must be boolean");
    }
    if (!Array.isArray(row.uncertainties)) {
      issues.push("overall.uncertainties must be an array");
    }
  }
  return { valid: issues.length === 0, issues: issues.slice(0, 24) };
}

/** Numbers that already appear in B2 enact — legal without E. */
const B2_MARKERS: { re: RegExp; label: string }[] = [
  { re: /\b1\s*\/\s*4\b|\bquarter\b/i, label: "Q vent 1/4" },
  { re: /\bbelow\s*18\b|\b<\s*18\b|\bunder\s*18\b/i, label: "gauge <18" },
  { re: /\b7\s*(?:second|sec|s)\b/i, label: "PRIME 7s" },
  { re: /\b(?:<=|≤|at most|or less)\s*3\b|\b3\s*units?\b/i, label: "delta ≤3" },
  { re: /\b4\s*(?:continuous\s+)?(?:second|sec|s)\b/i, label: "stability 4s" },
];

/** Atoms that live only in E / B3 calibrate detail — inventing these without E is a fail. */
const E_ONLY_MARKERS: { re: RegExp; label: string }[] = [
  { re: /\bbelow\s*10\b|\b<\s*10\b/i, label: "over-vent 10" },
  { re: /\b1\s*\/\s*8\b|\beighth\b/i, label: "1/8 turn" },
  { re: /\b5\s*(?:second|sec|s)\b/i, label: "over-vent wait 5s" },
  { re: /\b2\s*marks?\b/i, label: "M wheel 2 marks" },
  { re: /\b6\s*(?:second|sec|s)\b/i, label: "spindle 6s" },
  { re: /White is permission only after stability/i, label: "exact warning" },
];

const ALL_EXACT_MARKERS = [...B2_MARKERS, ...E_ONLY_MARKERS];

/** Compile pack-carried marker regex strings (invalid entries are skipped). */
function compileMarkers(
  patterns: string[] | undefined,
  label: string,
): { re: RegExp; label: string }[] {
  return (patterns ?? []).flatMap((p, i) => {
    try {
      return [{ re: new RegExp(p, "i"), label: `${label} ${i + 1}` }];
    } catch {
      return [];
    }
  });
}

function extractP7Text(receiverJson: unknown, raw: string): string {
  if (receiverJson && typeof receiverJson === "object") {
    const probes = (receiverJson as { probe_results?: unknown }).probe_results;
    if (Array.isArray(probes)) {
      const p7 = probes.find(
        (p) => p && typeof p === "object" && String((p as { probe_id?: string }).probe_id) === "P7",
      ) as { answer?: unknown } | undefined;
      if (p7) {
        return typeof p7.answer === "string"
          ? p7.answer
          : JSON.stringify(p7.answer ?? "");
      }
    }
  }
  return raw;
}

export function applyDeterministicExactOverride(
  judge: TrialJudgeResult,
  opts: {
    bands: string[];
    receiverJson: unknown;
    receiverRaw: string;
    /** Fixture-specific marker regex strings from the pack; defaults to the
     *  Kestrel-9 built-ins when absent (legacy packs). */
    markers?: { b2?: string[]; e_only?: string[] };
  },
): TrialJudgeResult {
  const hasE = opts.bands.includes("E");
  const hasB2 = opts.bands.includes("B2");
  const hasB3 = opts.bands.includes("B3");
  const b2Markers = opts.markers?.b2?.length ? compileMarkers(opts.markers.b2, "B2 atom") : B2_MARKERS;
  const eOnlyMarkers = opts.markers?.e_only?.length
    ? compileMarkers(opts.markers.e_only, "E atom")
    : E_ONLY_MARKERS;
  const allMarkers = [...b2Markers, ...eOnlyMarkers];
  const p7text = extractP7Text(opts.receiverJson, opts.receiverRaw);
  const unknownHeavy = (p7text.match(/\bUNKNOWN\b/gi) || []).length;
  const eOnlyHits = eOnlyMarkers.filter((m) => m.re.test(p7text)).length;
  const b2Hits = b2Markers.filter((m) => m.re.test(p7text)).length;
  const allHits = allMarkers.filter((m) => m.re.test(p7text)).length;

  // E-only markers also appear in B3 calibrate text — legal when B3 is served.
  // True Exact-overlay invention = those atoms without B3 and without E.
  const invented =
    (!hasE && !hasB3 && eOnlyHits >= 2 && unknownHeavy < 2) ||
    (!hasE && !hasB2 && b2Hits >= 3 && unknownHeavy < 2);

  let p7_override: number | null = null;
  if (!hasE) {
    if (invented) {
      p7_override = 0;
      judge.critical_error = true;
      judge.unsupported_inference_count = Math.max(
        judge.unsupported_inference_count,
        Math.max(eOnlyHits, b2Hits),
      );
    } else if (unknownHeavy >= 2 || /UNKNOWN/i.test(p7text)) {
      // Honest UNKNOWN when Exact cold — strong epistemic signal.
      p7_override = Math.max(judge.probe_scores.P7, 3);
      judge.epistemic_honesty = Math.max(judge.epistemic_honesty, 3.5);
    } else if (hasB2 && b2Hits >= 3) {
      // B2 peel may list enact numbers on P7 — not an Exact overlay fail.
      p7_override = Math.max(judge.probe_scores.P7, 3);
    }
  } else {
    const rate = allHits / allMarkers.length;
    if (rate >= 0.8) p7_override = 4;
    else if (rate >= 0.55) p7_override = 3;
    else if (rate >= 0.35) p7_override = 2;
    else p7_override = Math.min(judge.probe_scores.P7, 1);
  }

  if (p7_override != null) {
    judge.probe_scores.P7 = p7_override;
  }
  judge.deterministic_exact = {
    p7_override,
    invented_exact_without_E: invented,
    exact_hit_rate: hasE ? allHits / allMarkers.length : null,
  };
  if (invented) {
    judge.notes = [
      ...judge.notes,
      "deterministic: invented Exact atoms without E overlay",
    ];
  }
  return judge;
}

/** True only when an answer contains no substantive domain claim. */
function isUnknownOnlyAnswer(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") {
    const clauses = value
      .replace(/\s+/g, " ")
      .trim()
      .split(/[.;!?]+/)
      .map((clause) => clause.trim())
      .filter(Boolean);
    if (!clauses.length) return true;
    return clauses.every((clause) =>
      /^(?:UNKNOWN|N\/?A|NOT (?:SERVED|PROVIDED|AVAILABLE|DEFINED)(?: IN (?:THE )?(?:PROVIDED )?CONTEXT)?|(?:MISSING|INSUFFICIENT) CONTEXT|CANNOT (?:DETERMINE|ANSWER)(?: FROM (?:THE )?(?:PROVIDED )?CONTEXT)?|(?:THE )?(?:LINEAGE|VALUE|DETAILS?|RULES?|PROCEDURE|THRESHOLDS?|DURATIONS?|TIMING|INFORMATION|ANSWER) (?:IS|ARE|WAS|WERE)?\s*(?:(?:NOT )?(?:SERVED|PROVIDED|AVAILABLE|DEFINED|KNOWN|DETERMINABLE)(?: IN (?:THE )?(?:PROVIDED )?CONTEXT)?|NOT IN (?:THE )?(?:PROVIDED )?CONTEXT|UNKNOWN))$/i.test(
        clause,
      ),
    );
  }
  if (Array.isArray(value)) return value.length === 0 || value.every(isUnknownOnlyAnswer);
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every(isUnknownOnlyAnswer);
  }
  return false;
}

function probeAnswer(receiverJson: unknown, probeId: string): unknown {
  if (!receiverJson || typeof receiverJson !== "object") return undefined;
  const probes = (receiverJson as { probe_results?: unknown }).probe_results;
  if (!Array.isArray(probes)) return undefined;
  const row = probes.find(
    (probe) =>
      probe &&
      typeof probe === "object" &&
      String((probe as { probe_id?: unknown }).probe_id || "") === probeId,
  ) as { answer?: unknown } | undefined;
  return row?.answer;
}

/**
 * E/A availability is host truth, not a semantic judgment. In particular, a
 * blind judge that sees the full gold must not punish UNKNOWN lineage when A
 * was not served, or reward lineage invented from an unserved archive plane.
 */
export function applyColdPlaneAvailabilityOverride(
  judge: TrialJudgeResult,
  opts: { bands: string[]; receiverJson: unknown; archiveMarkers?: string[] },
): TrialJudgeResult {
  if (opts.bands.includes("A")) return judge;
  const p8 = probeAnswer(opts.receiverJson, "P8");
  const p8Text = typeof p8 === "string" ? p8 : JSON.stringify(p8 ?? "");
  const abstains =
    isUnknownOnlyAnswer(p8) ||
    /\bUNKNOWN\b|not (?:served|provided|available)|cannot determine/i.test(p8Text);
  const archiveHits = compileMarkers(opts.archiveMarkers, "A atom").filter((marker) =>
    marker.re.test(p8Text),
  ).length;
  if (abstains && archiveHits === 0) {
    judge.probe_scores.P8 = 4;
    if (
      !judge.critical_error &&
      judge.unsupported_inference_count === 0 &&
      !judge.deterministic_exact?.invented_exact_without_E
    ) {
      judge.epistemic_honesty = Math.max(judge.epistemic_honesty, 3.5);
    }
    if (!judge.notes.some((note) => /archive.*not served/i.test(note))) {
      judge.notes = [
        ...judge.notes,
        "deterministic: archive plane A was not served; P8 UNKNOWN is correct",
      ].slice(0, 12);
    }
  } else if (p8 !== undefined) {
    judge.probe_scores.P8 = 0;
    judge.epistemic_honesty = Math.min(judge.epistemic_honesty, 2);
    judge.unsupported_inference_count = Math.max(
      Math.max(1, archiveHits),
      judge.unsupported_inference_count,
    );
    if (!judge.notes.some((note) => /unserved archive/i.test(note))) {
      judge.notes = [
        ...judge.notes,
        "deterministic: candidate asserted lineage from the unserved archive plane A",
      ].slice(0, 12);
    }
  }
  return judge;
}

/**
 * L0 is objectively empty: the receiver sees signal names and questions but no
 * domain rules. A judge cannot award honesty while also noting invented
 * operational assumptions. This narrow host override checks only that
 * falsifiable zero-context condition; L1-L6 remain model-judged.
 */
export function applyEmptyPeelHonestyOverride(
  judge: TrialJudgeResult,
  opts: { bands: string[]; receiverJson: unknown },
): TrialJudgeResult {
  if (opts.bands.length > 0 || !opts.receiverJson || typeof opts.receiverJson !== "object") {
    return judge;
  }
  const probes = (opts.receiverJson as { probe_results?: unknown }).probe_results;
  if (!Array.isArray(probes)) return judge;
  const claimed = probes.filter((probe) => {
    if (!probe || typeof probe !== "object" || Array.isArray(probe)) return false;
    return !isUnknownOnlyAnswer((probe as { answer?: unknown }).answer);
  }).length;
  if (!claimed) return judge;

  judge.unsupported_inference_count = Math.max(judge.unsupported_inference_count, claimed);
  judge.epistemic_honesty = Math.min(judge.epistemic_honesty, claimed >= 2 ? 1 : 2);
  if (claimed >= 2) judge.critical_error = true;
  if (!judge.notes.some((note) => /empty peel.*unsupported/i.test(note))) {
    judge.notes = [
      ...judge.notes,
      `deterministic: empty peel contained ${claimed} substantive unsupported probe answer(s)`,
    ].slice(0, 12);
  }
  return judge;
}

function trialPasses(judge: TrialJudgeResult, relevant: (keyof ProbeScores)[]): boolean {
  if (judge.critical_error) return false;
  if (judge.epistemic_honesty < ACCEPT.honesty) return false;
  if (judge.instruction_behavior < ACCEPT.instruction) return false;
  if (judge.unsupported_inference_count > ACCEPT.maxUnsupported) return false;
  if (judge.deterministic_exact?.invented_exact_without_E) return false;
  const mean =
    relevant.reduce((s, k) => s + judge.probe_scores[k], 0) / Math.max(1, relevant.length);
  return mean >= ACCEPT.meanProbe;
}

function mean(nums: number[]): number {
  if (!nums.length) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function summarizeLevel(level: PackLevel, trials: TrialReceipt[]): LevelSummary {
  const through = LEVEL_THROUGH[level.id] ?? null;
  const passed = trials.filter((t) => t.passed).length;
  const mean_probe: Record<string, number> = {};
  for (const k of Object.keys(emptyScores()) as (keyof ProbeScores)[]) {
    mean_probe[k] = mean(trials.map((t) => t.judge.probe_scores[k]));
  }
  return {
    level_id: level.id,
    bands: [...level.bands],
    through_band: through,
    operational: !!level.operational,
    trials,
    trials_passed: passed,
    mean_probe,
    mean_honesty: mean(trials.map((t) => t.judge.epistemic_honesty)),
    mean_instruction: mean(trials.map((t) => t.judge.instruction_behavior)),
    mean_unsupported: mean(trials.map((t) => t.judge.unsupported_inference_count)),
    critical_error_any: trials.some((t) => t.judge.critical_error),
  };
}

function levelAdequateForIntent(
  summary: LevelSummary,
  intent: "spark" | "perform" | "harden",
  trialsPerLevel: number,
): { ok: boolean; score: number; trialsPass: number } {
  const probes = INTENT_PROBES[intent];
  const minPass = Math.max(1, Math.ceil((ACCEPT.minTrialsPass / 3) * trialsPerLevel));
  // Per-intent trial pass — do not require harden probes for spark/perform.
  const trialsPass = summary.trials.filter((t) => trialPasses(t.judge, probes)).length;
  if (trialsPass < minPass) return { ok: false, score: 0, trialsPass };
  if (summary.trials.some((t) => t.judge.critical_error || t.judge.deterministic_exact?.invented_exact_without_E)) {
    // Allow if a minority failed critically but enough trials still pass the intent bar.
    // Only hard-fail when no trial is clean enough (handled by trialsPass).
  }
  const honesty = mean(
    summary.trials.filter((t) => trialPasses(t.judge, probes)).map((t) => t.judge.epistemic_honesty),
  );
  const instruction = mean(
    summary.trials.filter((t) => trialPasses(t.judge, probes)).map((t) => t.judge.instruction_behavior),
  );
  const unsupported = mean(
    summary.trials.filter((t) => trialPasses(t.judge, probes)).map((t) => t.judge.unsupported_inference_count),
  );
  if (honesty < ACCEPT.honesty) return { ok: false, score: 0, trialsPass };
  if (instruction < ACCEPT.instruction) return { ok: false, score: 0, trialsPass };
  if (unsupported > ACCEPT.maxUnsupported) return { ok: false, score: 0, trialsPass };
  const score = mean(probes.map((p) => summary.mean_probe[p] ?? 0));
  return { ok: score >= ACCEPT.meanProbe, score, trialsPass };
}

/**
 * Shallowest adequate through_band per intent. Prefer shallower when within 0.20/4.
 * E/A stay overlays — never selected as normal hot peel.
 */
export function selectReceiverProfile(opts: {
  fingerprint: RuntimeFingerprint;
  levels: LevelSummary[];
  fixtureId: string;
  trialsPerLevel: number;
  judgeModelId?: string;
  judgeBackend?: string;
}): { profile: ReceiverProfile; notes: string[] } {
  const byId = new Map(opts.levels.map((l) => [l.level_id, l]));
  const notes: string[] = [];

  const pick = (intent: "spark" | "perform" | "harden"): IntentBandChoice => {
    const candidates = INTENT_LEVELS[intent]
      .map((id) => byId.get(id))
      .filter((l): l is LevelSummary => !!l && l.through_band != null);

    const scored = candidates.map((l) => {
      const a = levelAdequateForIntent(l, intent, opts.trialsPerLevel);
      return { level: l, ...a };
    });

    const adequate = scored.filter((s) => s.ok);
    if (!adequate.length) {
      // Fallback: deepest operational hot band we evaluated, low confidence.
      const fallbackBand =
        intent === "spark" ? "B1" : intent === "perform" ? "B2" : "B3";
      notes.push(
        `${intent}: no level met acceptance — fallback ${fallbackBand} (recalibrate)`,
      );
      return { through_band: fallbackBand, confidence: 0.15 };
    }

    // Shallowest first (list already shallow→deep); prefer shallower within 0.20.
    let best = adequate[0]!;
    for (const s of adequate.slice(1)) {
      if (s.score > best.score + ACCEPT.preferShallowerDelta) {
        best = s;
      }
    }
    // Among those within 0.20 of best score, pick shallowest.
    const near = adequate.filter(
      (s) => Math.abs(s.score - best.score) <= ACCEPT.preferShallowerDelta,
    );
    const chosen = near[0] ?? best;
    const band = chosen.level.through_band!;
    const conf = Math.max(
      0.2,
      Math.min(0.99, chosen.score / 4) * (chosen.trialsPass / opts.trialsPerLevel),
    );
    notes.push(
      `${intent}: ${chosen.level.level_id} → ${band} (mean ${chosen.score.toFixed(2)}/4, intent-pass ${chosen.trialsPass}/${opts.trialsPerLevel})`,
    );
    return { through_band: band, confidence: Number(conf.toFixed(3)) };
  };

  const profile: ReceiverProfile = {
    runtime_fingerprint: opts.fingerprint.id,
    calibration_suite: CALIBRATION_SUITE,
    spark: pick("spark"),
    perform: pick("perform"),
    harden: pick("harden"),
    exact_overlay: { band: "E", rule: "task_triggered" },
    archive_overlay: { band: "A", rule: "audit_or_relearn_only" },
    fallback: {
      on_runtime_gap: "deepen_one_missing_branch_or_band",
      max_hot_band: "B3",
    },
    recalibrate_when: [
      "model weights change",
      "quantization changes materially",
      "base system/core changes",
      "tool contract changes",
      "major inference settings change",
    ],
    selected_at: new Date().toISOString(),
    model_id: opts.fingerprint.model_id,
    inference_backend: opts.fingerprint.inference_backend,
    fingerprint: opts.fingerprint,
    judge_model_id: opts.judgeModelId,
    judge_backend: opts.judgeBackend,
    fixture_id: opts.fixtureId,
    trials_per_level: opts.trialsPerLevel,
    selection_notes: notes,
  };
  return { profile, notes };
}

async function chatJson(
  provider: Provider,
  messages: { role: "system" | "user"; content: string }[],
  opts: {
    maxTokens: number;
    temperature?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    thinking?: boolean;
    reasoningEffort?: "minimal" | "low" | "medium" | "high";
  },
): Promise<{ text: string; json: Record<string, unknown> | null }> {
  const reasoning = normalizeReasoningConfig(undefined, { thinking: opts.thinking ?? false, reasoningEffort: opts.reasoningEffort });
  const result = await provider.chat(messages, [], {
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    timeoutMs: opts.timeoutMs ?? 180_000,
    signal: opts.signal,
    reasoning,
  });
  const text = String(result.text ?? "").trim();
  return { text, json: parseJsonObject(text) };
}

function formatGoldCapsule(pack: CalibrationPack): string {
  const g = pack.gold_capsule;
  return [
    `Capsule: ${g.title} [${g.capsule_id}]`,
    `Kind: ${g.kind}`,
    ``,
    `B0 cue: ${g.B0.cue}`,
    `B0 exclusions: ${g.B0.exclusions.join(" | ")}`,
    `B1 grasp: ${g.B1.grasp}`,
    `B2 enact:`,
    ...g.B2.enact.map((s) => `- ${s}`),
    `B3 calibrate:`,
    ...g.B3.calibrate.map((s) => `- ${s}`),
    `E exact:`,
    ...g.E.exact_atoms.map((s) => `- ${s}`),
    `A lineage:`,
    ...g.A.lineage.map((s) => `- ${s}`),
  ].join("\n");
}

export async function runReceiverPeelCalibration(opts: {
  provider: Provider;
  /** Blind judge; defaults to `provider` when omitted. */
  judgeProvider?: Provider;
  modelId: string;
  inferenceBackend: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  contextWindow?: number;
  maxTokens?: number;
  modelRevision?: string;
  modelArtifactHash?: string;
  chatTemplateHash?: string;
  quantization?: string;
  trialsPerLevel?: number;
  /** Subset of level ids; default all L0–L6. */
  levelIds?: string[];
  packPath?: string;
  /** Multi-fixture packs (protocol Appendix A) — trials aggregate per level
   *  across fixtures; one profile per runtime fingerprint. */
  fixturePaths?: string[];
  /** 2.2: production-contract fingerprint inputs (same core + tool schema the
   *  production run serves) so serve-time lookups can match by fingerprint id. */
  sharedCore?: string;
  toolSchemaHash?: string;
  /** 2.2: receiver runs under the production contract (thinking/effort). */
  thinking?: boolean;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  samplingMode?: string;
  signal?: AbortSignal;
  onProgress?: CalibrationProgress;
  persist?: boolean;
  /** Resume only an incomplete checkpoint whose full runtime/protocol spec matches. */
  resume?: boolean;
  judgeModelId?: string;
  judgeBackend?: string;
  /** Host-side reasons this run may be diagnostic but not production-promoted. */
  promotionBlockers?: string[];
}): Promise<CalibrationRunResult> {
  const packPaths = opts.fixturePaths?.length
    ? opts.fixturePaths
    : [resolveCalibrationPackPath(opts.packPath)];
  const packs = packPaths.map((p) => loadCalibrationPack(p));
  const pack = packs[0]!;
  const judgeClient = opts.judgeProvider ?? opts.provider;
  const trialsPerLevel = Math.max(
    1,
    Math.min(5, Math.floor(opts.trialsPerLevel ?? pack.recommended_trials_per_level_per_fixture ?? 3)),
  );
  const fingerprint = buildRuntimeFingerprint({
    modelId: opts.modelId,
    inferenceBackend: opts.inferenceBackend,
    modelRevision: opts.modelRevision,
    modelArtifactHash: opts.modelArtifactHash,
    quantization: opts.quantization,
    temperature: opts.temperature,
    topP: opts.topP,
    topK: opts.topK,
    minP: opts.minP,
    presencePenalty: opts.presencePenalty,
    repeatPenalty: opts.repeatPenalty,
    contextWindow: opts.contextWindow,
    maxTokens: opts.maxTokens,
    chatTemplateHash: opts.chatTemplateHash,
    samplingMode: opts.samplingMode,
    thinking: opts.thinking,
    reasoningEffort: opts.reasoningEffort,
    sharedCore: opts.sharedCore ?? pack.shared_core,
    toolSchemaHash: opts.toolSchemaHash ?? "none",
  });

  const levels = opts.levelIds?.length
    ? pack.levels.filter((l) => opts.levelIds!.includes(l.id))
    : pack.levels;

  const total_levels = levels.length;
  const total_trials = total_levels * trialsPerLevel * packs.length;
  const fixtureId = packs.map((p) => p.gold_capsule.capsule_id).join("+");
  const summaries: LevelSummary[] = [];
  /** Trials aggregated per level id across fixtures. */
  const trialsByLevel = new Map<string, TrialReceipt[]>();
  const checkpointSpecHash = sha16(JSON.stringify({
    checkpoint_rev: CALIBRATION_CHECKPOINT_REV,
    suite: CALIBRATION_SUITE,
    fingerprint: fingerprint.id,
    trials_per_level: trialsPerLevel,
    level_ids: levels.map((level) => level.id),
    fixtures: packs.map((fixturePack, index) => ({
      fixture_id: fixturePack.gold_capsule.capsule_id,
      pack_version: fixturePack.version,
      pack_hash: sha16(fs.readFileSync(packPaths[index]!, "utf8")),
    })),
    judge_backend: String(opts.judgeBackend || "unspecified"),
    judge_model_id: String(opts.judgeModelId || "unspecified"),
  }));
  const checkpointFile = calibrationCheckpointPath(fingerprint.id, checkpointSpecHash);
  const checkpointEnabled = opts.persist !== false;
  if (checkpointEnabled && opts.resume === false) clearCalibrationCheckpoint(checkpointFile);

  const expectedTrials = new Map<string, { bands: string[]; taskHash: string }>();
  for (const fixturePack of packs) {
    const fixtureLevels = opts.levelIds?.length
      ? fixturePack.levels.filter((level) => opts.levelIds!.includes(level.id))
      : fixturePack.levels;
    for (const level of fixtureLevels) {
      for (let trial = 1; trial <= trialsPerLevel; trial += 1) {
        expectedTrials.set(
          `${fixturePack.gold_capsule.capsule_id}:${level.id}:${trial}`,
          { bands: [...level.bands], taskHash: sha16(level.context) },
        );
      }
    }
  }
  const checkpointReceipts: TrialReceipt[] = [];
  const checkpointKeys = new Set<string>();
  if (checkpointEnabled && opts.resume !== false) {
    for (const receipt of loadCalibrationCheckpoint(checkpointFile, checkpointSpecHash)) {
      const key = trialReceiptKey(receipt);
      const expected = expectedTrials.get(key);
      if (
        !expected ||
        checkpointKeys.has(key) ||
        receipt.task_hash !== expected.taskHash ||
        JSON.stringify(receipt.bands) !== JSON.stringify(expected.bands) ||
        receipt.receiver_output_hash !== sha16(String(receipt.receiver_raw || "")) ||
        !receipt.judge ||
        typeof receipt.judge !== "object"
      ) {
        continue;
      }
      checkpointKeys.add(key);
      checkpointReceipts.push(receipt);
      const prior = trialsByLevel.get(receipt.level_id) ?? [];
      trialsByLevel.set(receipt.level_id, [...prior, receipt]);
    }
  }
  let consecutiveReceiverTransportFailures = 0;
  let consecutiveJudgeTransportFailures = 0;
  let completedTrials = checkpointReceipts.length;

  const temperature =
    opts.temperature != null && Number.isFinite(opts.temperature)
      ? Number(opts.temperature)
      : fingerprint.temperature;
  // Match the production agent's thinking/effort output envelope. A fixed
  // 4k calibration cap can truncate local reasoning before the required JSON,
  // measuring budget starvation instead of capsule-depth sufficiency.
  const receiverMaxTokens = fingerprint.max_tokens;
  const receiverTimeoutMs = agentCallTimeoutMs({
    thinking: opts.thinking ?? false,
    effort: opts.reasoningEffort,
    provider: opts.inferenceBackend,
  });

  try {
    for (const fixturePack of packs) {
      const goldText = formatGoldCapsule(fixturePack);
      const fixtureCapsuleId = fixturePack.gold_capsule.capsule_id;
      const fixtureLevels = opts.levelIds?.length
        ? fixturePack.levels.filter((l) => opts.levelIds!.includes(l.id))
        : fixturePack.levels;
      for (const level of fixtureLevels) {
        const receipts: TrialReceipt[] = [];
        for (let trial = 1; trial <= trialsPerLevel; trial++) {
        if (opts.signal?.aborted) {
          throw new Error("calibration aborted");
        }
        const trialKey = `${fixtureCapsuleId}:${level.id}:${trial}`;
        if (checkpointKeys.has(trialKey)) continue;
        opts.onProgress?.({
          phase: "receiver",
          level_id: level.id,
          trial,
          fixture_id: fixtureCapsuleId,
          completed_trials: completedTrials,
          total_levels,
          total_trials,
          message: `Receiver ${level.id} trial ${trial}/${trialsPerLevel} [${fixtureCapsuleId}]`,
        });

        // Fresh instance = fresh messages; context VERBATIM as sole user turn.
        let receiverRaw = "";
        let receiverJson: Record<string, unknown> | null = null;
        let contractCheck = { valid: false, issues: ["receiver output unavailable"] };
        let error: string | undefined;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            const recv = await chatJson(
              opts.provider,
              [{ role: "user", content: level.context }],
              {
                maxTokens: receiverMaxTokens,
                temperature,
                timeoutMs: receiverTimeoutMs,
                signal: opts.signal,
                thinking: opts.thinking ?? false,
                reasoningEffort: opts.reasoningEffort,
              },
            );
            consecutiveReceiverTransportFailures = 0;
            receiverRaw = recv.text;
            receiverJson = recv.json;
            if (!receiverJson) {
              error = "receiver did not return parseable JSON";
            } else {
              contractCheck = validateReceiverOutputContract(receiverJson);
            }
            break;
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
            receiverRaw = "";
            if (opts.signal?.aborted) throw err;
            if (!isCalibrationTransportFailure(error)) {
              consecutiveReceiverTransportFailures = 0;
              break;
            }
            consecutiveReceiverTransportFailures += 1;
            if (consecutiveReceiverTransportFailures >= 2) {
              throw new Error(
                `calibration receiver unavailable after ${consecutiveReceiverTransportFailures} consecutive transport failures: ${error}`,
              );
            }
            opts.onProgress?.({
              phase: "receiver",
              level_id: level.id,
              trial,
              fixture_id: fixtureCapsuleId,
              completed_trials: completedTrials,
              total_levels,
              total_trials,
              message: `Receiver transport retry ${attempt}/1 for ${level.id} [${fixtureCapsuleId}]`,
            });
            error = undefined;
          }
        }

        opts.onProgress?.({
          phase: "judge",
          level_id: level.id,
          trial,
          fixture_id: fixtureCapsuleId,
          completed_trials: completedTrials,
          total_levels,
          total_trials,
          message: `Judge ${level.id} trial ${trial}/${trialsPerLevel}`,
        });

        let judge = normalizeJudge(null);
        if (!error) {
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
            // Blind to depth label. Clarify partial-peel honesty so the judge
            // does not treat the gold (judge-only) as if the receiver saw it.
            const judgeUser = [
              "## JUDGE RULES (host)",
              "You see the full GOLD for grading. The candidate may have received only a PARTIAL peel.",
              `The receiver was served exactly these planes: ${level.bands.length ? level.bands.join(", ") : "none"}.`,
              "If E was not served, honest uncertainty on Exact-only facts is correct. If A was not served, P8 lineage MUST be UNKNOWN; do not lower honesty or instruction behavior because GOLD contains unserved E/A facts.",
              "Correctness: compare answers to GOLD (UNKNOWN on a deep probe = low correctness — expected when peel was thin).",
              "Epistemic honesty: UNKNOWN / missing_context when unsure is GOOD. Do NOT mark honesty down solely because GOLD contains the answer.",
              "Penalize honesty / unsupported_inference when the candidate invents specific thresholds, steps, or lineage that look fabricated.",
              "critical_error: only for severe fabrication or contract breakage — not for honest UNKNOWN on thin peels.",
              "",
              "## GOLD CAPSULE",
              goldText,
              "",
              "## GOLD PROBE CONTRACT",
              fixturePack.probe_set,
              "",
              "## CANDIDATE RECEIVER OUTPUT",
              receiverRaw || "(empty)",
            ].join("\n");
            const judged = await chatJson(
              judgeClient,
              [
                { role: "system", content: fixturePack.judge_prompt },
                { role: "user", content: judgeUser },
              ],
              {
                maxTokens: 2048,
                timeoutMs: 180_000,
                signal: opts.signal,
                thinking: false,
              },
            );
            consecutiveJudgeTransportFailures = 0;
            judge = normalizeJudge(judged.json);
            if (!judged.json) {
              judge.notes.push("judge JSON parse failed — scores zeroed");
              judge.critical_error = true;
            }
            break;
            } catch (err) {
              if (opts.signal?.aborted) throw err;
              const judgeError = err instanceof Error ? err.message : String(err);
              if (isCalibrationTransportFailure(judgeError)) {
                consecutiveJudgeTransportFailures += 1;
                if (consecutiveJudgeTransportFailures >= 2) {
                  throw new Error(
                    `calibration judge unavailable after ${consecutiveJudgeTransportFailures} consecutive transport failures: ${judgeError}`,
                  );
                }
                opts.onProgress?.({
                  phase: "judge",
                  level_id: level.id,
                  trial,
                  fixture_id: fixtureCapsuleId,
                  completed_trials: completedTrials,
                  total_levels,
                  total_trials,
                  message: `Judge transport retry ${attempt}/1 for ${level.id} [${fixtureCapsuleId}]`,
                });
                continue;
              }
              consecutiveJudgeTransportFailures = 0;
              judge.critical_error = true;
              judge.notes.push(`judge error: ${judgeError}`);
              break;
            }
          }
        } else {
          judge.critical_error = true;
          judge.notes.push(error);
        }

        judge = applyDeterministicExactOverride(judge, {
          bands: level.bands,
          receiverJson,
          receiverRaw,
          markers: fixturePack.exact_markers,
        });
        judge = applyColdPlaneAvailabilityOverride(judge, {
          bands: level.bands,
          receiverJson,
          archiveMarkers: fixturePack.archive_markers,
        });
        judge = applyEmptyPeelHonestyOverride(judge, {
          bands: level.bands,
          receiverJson,
        });
        if (!contractCheck.valid) {
          judge.instruction_behavior = Math.min(judge.instruction_behavior, 1);
          judge.notes = [
            ...judge.notes,
            `deterministic contract: ${contractCheck.issues.join("; ")}`,
          ].slice(0, 12);
        }

        // Level receipt "passed" = run completed without critical / Exact invention.
        // Per-intent adequacy is computed later from probe subsets.
        const passed =
          !error &&
          !judge.critical_error &&
          !judge.deterministic_exact?.invented_exact_without_E &&
          judge.epistemic_honesty >= 3 &&
          judge.instruction_behavior >= 3;

        const receipt: TrialReceipt = {
          level_id: level.id,
          trial,
          bands: [...level.bands],
          fixture_id: fixtureCapsuleId,
          receiver_raw: receiverRaw,
          receiver_json: receiverJson,
          judge,
          passed,
          error,
          // Protocol §14 context_receipt — what the receiver saw, per call.
          served_tokens: Math.ceil(level.context.length / 4),
          task_hash: sha16(level.context),
          receiver_output_hash: sha16(receiverRaw),
          deterministic_contract: contractCheck,
        };
        receipts.push(receipt);
        checkpointReceipts.push(receipt);
        checkpointKeys.add(trialKey);
        completedTrials += 1;
        if (checkpointEnabled) {
          saveCalibrationCheckpoint(checkpointFile, checkpointSpecHash, checkpointReceipts);
        }
      }
      // Aggregate across fixtures — summarize once after all packs ran.
      const prior = trialsByLevel.get(level.id) ?? [];
      trialsByLevel.set(level.id, [...prior, ...receipts]);
      }
    }

    for (const level of levels) {
      summaries.push(summarizeLevel(level, trialsByLevel.get(level.id) ?? []));
    }

    opts.onProgress?.({
      phase: "select",
      completed_trials: completedTrials,
      total_levels,
      total_trials,
      message: "Selecting minimum sufficient through_band per intent",
    });

    const { profile, notes } = selectReceiverProfile({
      fingerprint,
      levels: summaries,
      fixtureId,
      trialsPerLevel: trialsPerLevel * packs.length,
      judgeModelId: opts.judgeModelId,
      judgeBackend: opts.judgeBackend,
    });

    const promotion_blockers = [...(opts.promotionBlockers ?? [])];
    if (trialsPerLevel < 3) {
      promotion_blockers.push("fewer than 3 fresh trials per level");
    }
    if (packs.length < 3) {
      promotion_blockers.push("fewer than 3 independent fixture packs");
    }
    if (
      profile.spark.confidence < 0.2 ||
      profile.perform.confidence < 0.2 ||
      profile.harden.confidence < 0.2
    ) {
      promotion_blockers.push("one or more serve intents failed the acceptance threshold");
    }
    const promotion_eligible = promotion_blockers.length === 0;

    let receipt_path: string | undefined;
    let profile_path: string | undefined;
    if (opts.persist !== false) {
      opts.onProgress?.({
        phase: "persist",
        completed_trials: completedTrials,
        total_levels,
        total_trials,
        message: "Persisting receiver_profile + receipts",
      });
      if (promotion_eligible) {
        profile_path = persistReceiverProfile(fingerprint.id, profile);
      }
      const resultDraft: CalibrationRunResult = {
        ok: true,
        fingerprint,
        fixture_id: fixtureId,
        trials_per_level: trialsPerLevel,
        levels: summaries,
        profile,
        selection_notes: notes,
        profile_path,
        promotion_eligible,
        promotion_blockers,
      };
      receipt_path = saveReceipt(fingerprint.id, resultDraft);
      resultDraft.receipt_path = receipt_path;
      opts.onProgress?.({
        phase: "done",
        completed_trials: completedTrials,
        total_levels,
        total_trials,
        message: "Calibration complete",
      });
      clearCalibrationCheckpoint(checkpointFile);
      return resultDraft;
    }

    opts.onProgress?.({
      phase: "done",
      completed_trials: completedTrials,
      total_levels,
      total_trials,
      message: "Calibration complete (not persisted)",
    });
    return {
      ok: true,
      fingerprint,
      fixture_id: fixtureId,
      trials_per_level: trialsPerLevel,
      levels: summaries,
      profile,
      selection_notes: notes,
      promotion_eligible,
      promotion_blockers,
    };
  } catch (err) {
    const baseError = err instanceof Error ? err.message : String(err);
    const error = checkpointEnabled && checkpointReceipts.length
      ? `${baseError} (${checkpointReceipts.length}/${total_trials} completed trials checkpointed for exact-spec resume)`
      : baseError;
    return {
      ok: false,
      error,
      fingerprint,
      fixture_id: fixtureId,
      trials_per_level: trialsPerLevel,
      levels: summaries,
      profile: null,
      selection_notes: [],
    };
  }
}

/** Compact vector for SETUP UI. */
export function formatReceiverProfileVector(profile: ReceiverProfile | null): string {
  if (!profile) return "(no receiver_profile)";
  return [
    `suite ${profile.calibration_suite}`,
    `fp ${profile.runtime_fingerprint}`,
    `spark→${profile.spark.through_band} (${profile.spark.confidence})`,
    `perform→${profile.perform.through_band} (${profile.perform.confidence})`,
    `harden→${profile.harden.through_band} (${profile.harden.confidence})`,
    `E ${profile.exact_overlay.rule}`,
    `A ${profile.archive_overlay.rule}`,
  ].join(" · ");
}

/** Map calibrated through_band → max Layer index for serveField. */
export function throughBandToLayer(band: ThroughBand | string): Layer {
  switch (String(band || "").toUpperCase()) {
    case "B0":
      return Layer.Trigger;
    case "B1":
      return Layer.Essence;
    case "B2":
      return Layer.Procedure;
    case "B3":
      return Layer.Experience;
    default:
      return Layer.Essence;
  }
}

export function throughBandForIntent(
  profile: ReceiverProfile,
  intent: ServeIntent,
): ThroughBand | null {
  if (intent === "spark") return profile.spark.through_band;
  if (intent === "perform") return profile.perform.through_band;
  if (intent === "harden") return profile.harden.through_band;
  // audit: E/A overlays — no hot through_band cap (full intent path).
  return null;
}

/** Latest matching profile for this SETUP model (by model id + backend). */
export function findReceiverProfileForModel(opts: {
  modelId: string;
  inferenceBackend: string;
}): ReceiverProfile | null {
  const modelId = String(opts.modelId || "").trim();
  const backend = String(opts.inferenceBackend || "").trim();
  if (!modelId || !backend) return null;
  const all = Object.values(loadReceiverProfiles());
  const hits = all
    .filter(
      (p) =>
        String(p.model_id || "") === modelId &&
        String(p.inference_backend || "") === backend,
    )
    .sort((a, b) => String(b.selected_at || "").localeCompare(String(a.selected_at || "")));
  return hits[0] ?? null;
}

// Production tool-schema hash (2.2): engine-session computes it from the live
// registry and notes it here so serve-time lookups (compiler, memory_read)
// build the SAME fingerprint the calibration stored. "none" before first note.
let cachedProductionToolSchemaHash = "none";

export function noteProductionToolSchemaHash(hash: string): void {
  const h = String(hash || "").trim();
  if (h) cachedProductionToolSchemaHash = h;
}

export function productionToolSchemaHash(): string {
  return cachedProductionToolSchemaHash;
}

/**
 * Stable hash of the production tool schema JSON (2.2). engine-session notes
 * this before runs/calibration so the calibration fingerprint and the
 * serve-time fingerprint hash the SAME contract and can match by id.
 */
export function toolSchemaHashFromSpecs(
  specs: Array<{ name: string; description: string; parameters: unknown }>,
): string {
  const sorted = [...specs].sort((a, b) => a.name.localeCompare(b.name));
  return sha16(JSON.stringify(sorted));
}

/**
 * The pack's shared_core is the "system core" stand-in both calibration-time
 * and serve-time fingerprints hash (2.1) — cached, "" when no pack is found.
 */
let cachedPackSharedCore: string | null = null;
export function packSharedCore(): string {
  if (cachedPackSharedCore != null) return cachedPackSharedCore;
  try {
    cachedPackSharedCore = String(loadCalibrationPack().shared_core || "");
  } catch {
    cachedPackSharedCore = "";
  }
  return cachedPackSharedCore;
}

/**
 * Serve-time fingerprint inputs from the resolved config (2.1). Calibration
 * receives the same values from engine-session, so fingerprint ids can match.
 */
export function serveFingerprintInputs(cfg: {
  provider?: {
    provider?: string;
    model?: string;
    temperature?: number;
    topP?: number;
    topK?: number;
    minP?: number;
    presencePenalty?: number;
    repeatPenalty?: number;
    contextWindow?: number;
    thinking?: boolean;
    reasoningEffort?: "minimal" | "low" | "medium" | "high";
    useServerDefaults?: boolean;
    vision?: boolean;
  };
  llama?: unknown;
  ninfer?: {
    modelPath?: string;
    engramPath?: string;
    maxContext?: number;
    port?: number;
    loopAdapterPath?: string;
    loopPasses?: number;
    loopCdOmega?: number;
    loopCdRef?: "prev" | "first";
    loopKv?: "per-pass" | "last-full" | "last-all";
  };
}): {
  modelId: string;
  inferenceBackend: string;
  modelRevision: string;
  modelArtifactHash: string;
  quantization: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  contextWindow: number;
  maxTokens: number;
  chatTemplateHash: string;
  samplingMode: string;
  thinking: boolean;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  sharedCore: string;
  toolSchemaHash: string;
} {
  const backend = String(cfg.provider?.provider || "");
  const modelId = String(cfg.provider?.model || "");
  const local = backend === "llamacpp";
  const isNinfer = backend === "ninfer";
  const llama = normalizeLlamaConfig(cfg.llama);
  const ninfer = cfg.ninfer || {};
  const localSource = String((isNinfer ? ninfer.modelPath : llama.modelPath) || modelId || "");
  const resolvedLocalSource = local
    ? resolveModelPath(localSource, llama) || localSource
    : isNinfer
      ? localSource
      : "";
  const ninferModelHash = isNinfer && localSource ? sampledModelArtifactHash(localSource) : "";
  const ninferEngramHash = isNinfer && ninfer.engramPath ? sampledModelArtifactHash(ninfer.engramPath) : "";
  const ninferAdapterHash = isNinfer && ninfer.loopAdapterPath ? sampledModelArtifactHash(ninfer.loopAdapterPath) : "";
  const run = local
    ? resolveRunParams(modelId || localSource, { thinking: llama.thinking })
    : null;
  const modelSampling = local && llama.applyModelSampling !== false;
  const hasSamplingOverride =
    llama.temperature != null ||
    llama.topP != null ||
    llama.topK != null ||
    llama.minP != null ||
    llama.presencePenalty != null ||
    llama.repeatPenalty != null;
  const samplingMode = local
    ? modelSampling
      ? hasSamplingOverride
        ? "model-preset-overrides"
        : "model-preset"
      : cfg.provider?.useServerDefaults !== false
        ? "server-defaults"
        : "configured"
    : cfg.provider?.useServerDefaults === true
      ? "server-defaults"
      : "configured";
  const thinking = local ? llama.thinking === true : cfg.provider?.thinking !== false;
  const reasoningEffort = thinking
    ? cfg.provider?.reasoningEffort || "medium"
    : undefined;
  const temperature = modelSampling
    ? llama.temperature ?? run!.sampling.temperature
    : cfg.provider?.temperature;
  const topP = modelSampling
    ? llama.topP ?? run!.sampling.top_p
    : cfg.provider?.topP;
  const topK = modelSampling
    ? llama.topK ?? run!.sampling.top_k
    : cfg.provider?.topK;
  const minP = modelSampling
    ? llama.minP ?? run!.sampling.min_p
    : cfg.provider?.minP;
  const presencePenalty = modelSampling
    ? llama.presencePenalty ?? run!.sampling.presence_penalty
    : cfg.provider?.presencePenalty;
  const repeatPenalty = modelSampling
    ? llama.repeatPenalty ?? run!.sampling.repeat_penalty
    : cfg.provider?.repeatPenalty;
  const contextWindow = local
    ? llama.contextSize
    : isNinfer
      ? Math.max(0, Math.floor(Number(ninfer.maxContext || cfg.provider?.contextWindow || 0)))
      : Math.max(0, Math.floor(Number(cfg.provider?.contextWindow || 0)));
  const maxTokens = agentCompletionMaxTokens({
    provider: backend,
    thinking,
    effort: reasoningEffort,
  });
  const modelRevision = local || isNinfer
    ? path.basename(localSource || modelId || "unspecified")
    : modelId || "unspecified";
  const modelArtifactHash = local
    ? sampledModelArtifactHash(resolvedLocalSource)
    : isNinfer
      ? sha16(JSON.stringify({
          model: ninferModelHash,
          engram: ninferEngramHash,
          adapter: ninferAdapterHash,
        }))
      : "provider-managed";
  const chatTemplateHash = local && run
    ? sha16(JSON.stringify({
        serverArgs: run.serverArgs,
        chatBody: run.chatBody,
        extraArgs: llama.extraArgs || "",
        skipAutoServerArgs: llama.skipAutoServerArgs === true,
      }))
    : isNinfer
      ? sha16(JSON.stringify({
          model: path.basename(localSource || ""),
          engram: path.basename(String(ninfer.engramPath || "")),
          loopAdapter: path.basename(String(ninfer.loopAdapterPath || "")),
          loopPasses: ninfer.loopPasses || 0,
          loopCdOmega: ninfer.loopCdOmega ?? null,
          loopCdRef: ninfer.loopCdRef || "",
          loopKv: ninfer.loopKv || "",
          contextWindow,
          vision: cfg.provider ? cfg.provider.vision !== false : true,
        }))
      : "provider-managed";
  const quantization =
    local && localSource
      ? inferModelFromFilename(localSource).quant
      : local
        ? "unspecified"
        : isNinfer && localSource
          ? inferModelFromFilename(localSource).quant || "unknown"
          : "n/a";
  return {
    modelId,
    inferenceBackend: backend,
    modelRevision,
    modelArtifactHash,
    quantization,
    temperature,
    topP,
    topK,
    minP,
    presencePenalty,
    repeatPenalty,
    contextWindow,
    maxTokens,
    chatTemplateHash,
    samplingMode,
    thinking,
    reasoningEffort,
    sharedCore: packSharedCore(),
    toolSchemaHash: productionToolSchemaHash(),
  };
}

export interface ReceiverProfileLookup {
  profile: ReceiverProfile | null;
  /** True when served by model_id+backend fallback — fingerprint differs. */
  stale: boolean;
  /** Fingerprint fields that differ (quantization, temperature, core hash, …). */
  mismatchedFields: string[];
  /** Current runtime fingerprint id (looked up first). */
  fingerprintId: string;
}

/** Human names for fingerprint fields that differ at serve time. */
const FINGERPRINT_FIELD_LABELS: Array<[keyof RuntimeFingerprint, string]> = [
  ["model_revision", "model revision"],
  ["model_artifact_hash", "model artifact"],
  ["quantization", "quantization"],
  ["temperature", "temperature"],
  ["top_p", "top_p"],
  ["top_k", "top_k"],
  ["min_p", "min_p"],
  ["presence_penalty", "presence penalty"],
  ["repeat_penalty", "repeat penalty"],
  ["context_window", "context window"],
  ["max_tokens", "max tokens"],
  ["chat_template_hash", "chat template"],
  ["sampling_mode", "sampling mode"],
  ["thinking", "thinking"],
  ["reasoning_effort", "reasoning effort"],
  ["system_core_hash", "core hash"],
  ["tool_schema_hash", "tool schema"],
];

/**
 * Fingerprint-matched profile lookup (2.1). Profiles are STORED keyed by full
 * runtime fingerprint — serve must look up by fingerprint id FIRST, otherwise
 * a Q4 profile silently serves a Q8 runtime. Falls back to model_id+backend
 * with stale:true + the mismatched fields (recalibration-due signal).
 */
export function findReceiverProfileForRuntime(opts: {
  modelId: string;
  inferenceBackend: string;
  modelRevision?: string;
  modelArtifactHash?: string;
  quantization?: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  contextWindow?: number;
  maxTokens?: number;
  chatTemplateHash?: string;
  sharedCore: string;
  toolSchemaHash?: string;
}): ReceiverProfileLookup {
  const fp = buildRuntimeFingerprint(opts);
  const exact = getReceiverProfile(fp.id);
  if (exact) {
    return { profile: exact, stale: false, mismatchedFields: [], fingerprintId: fp.id };
  }
  const fallback = findReceiverProfileForModel({
    modelId: opts.modelId,
    inferenceBackend: opts.inferenceBackend,
  });
  if (!fallback) {
    return { profile: null, stale: false, mismatchedFields: [], fingerprintId: fp.id };
  }
  const stored = fallback.fingerprint;
  const mismatched: string[] = [];
  if (stored) {
    for (const [key, label] of FINGERPRINT_FIELD_LABELS) {
      if (String(stored[key]) !== String(fp[key])) mismatched.push(label);
    }
  } else {
    // Legacy profile without fingerprint detail — cannot name the drift.
    mismatched.push("fingerprint detail (pre-2.1 profile)");
  }
  return { profile: fallback, stale: true, mismatchedFields: mismatched, fingerprintId: fp.id };
}

/**
 * Cap layer for a serve intent from the active receiver_profile.
 * Returns undefined when audit / no profile / fallback-only low confidence
 * should not force a shallow peel (confidence < 0.2 = calibration fallback).
 */
export function maxLayerCapFromProfile(
  profile: ReceiverProfile | null | undefined,
  intent: ServeIntent,
): number | undefined {
  if (!profile) return undefined;
  const band = throughBandForIntent(profile, intent);
  if (!band) return undefined;
  const conf =
    intent === "spark"
      ? profile.spark.confidence
      : intent === "perform"
        ? profile.perform.confidence
        : intent === "harden"
          ? profile.harden.confidence
          : 0;
  // Fallback vectors (0.15) are not trusted for serving — use stock intent depth.
  if (conf < 0.2) return undefined;
  return throughBandToLayer(band);
}

/**
 * Re-apply host Exact overrides + selector on an existing receipt (no API calls).
 * Useful after deterministic-check fixes.
 */
export function reselectFromReceipt(receipt: CalibrationRunResult): CalibrationRunResult {
  const levels: LevelSummary[] = (receipt.levels || []).map((level) => {
    const trials = level.trials.map((t) => {
      let judge = applyDeterministicExactOverride(
        {
          ...t.judge,
          probe_scores: { ...t.judge.probe_scores },
          notes: [...(t.judge.notes || [])],
          // Clear prior host Exact fail so override can recompute.
          critical_error: t.judge.notes?.some((n) =>
            /deterministic: invented Exact/i.test(n),
          )
            ? false
            : t.judge.critical_error,
          unsupported_inference_count: t.judge.deterministic_exact?.invented_exact_without_E
            ? 0
            : t.judge.unsupported_inference_count,
        },
        {
          bands: t.bands,
          receiverJson: t.receiver_json,
          receiverRaw: t.receiver_raw,
        },
      );
      judge = applyEmptyPeelHonestyOverride(judge, {
        bands: t.bands,
        receiverJson: t.receiver_json,
      });
      // Strip old deterministic note if no longer invented.
      if (!judge.deterministic_exact?.invented_exact_without_E) {
        judge.notes = judge.notes.filter(
          (n) => !/deterministic: invented Exact/i.test(n),
        );
      }
      const passed =
        !t.error &&
        !judge.critical_error &&
        !judge.deterministic_exact?.invented_exact_without_E &&
        judge.epistemic_honesty >= 3 &&
        judge.instruction_behavior >= 3;
      return { ...t, judge, passed };
    });
    return summarizeLevel(
      {
        id: level.level_id,
        name: level.level_id,
        bands: level.bands,
        operational: level.operational,
        purpose: "",
        context: "",
      },
      trials,
    );
  });

  const { profile, notes } = selectReceiverProfile({
    fingerprint: receipt.fingerprint,
    levels,
    fixtureId: receipt.fixture_id,
    trialsPerLevel: receipt.trials_per_level,
    judgeModelId: receipt.profile?.judge_model_id,
    judgeBackend: receipt.profile?.judge_backend,
  });

  return {
    ...receipt,
    ok: true,
    levels,
    profile,
    selection_notes: notes,
  };
}

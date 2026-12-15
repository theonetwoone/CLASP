// CLASP Benchmark Pack v1: validate, prepare isolated trials, serve the frozen
// research corpus, and aggregate blinded ratings. No model calls happen here.

import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import {
  loadConfig,
  resolvePeelJudgeProviderConfig,
  saveProjectConfig,
  type ClaspConfig,
  type ProviderConfig,
} from "../core/config";
import {
  llamaBaseUrl,
  llamaServerBinary,
  normalizeLlamaConfig,
  resolveModelPath,
} from "../core/integrations/llamacpp";
import {
  listCalibrationFixturePaths,
  loadReceiverProfiles,
} from "../core/memory/receiver-calibration";

type CapsuleMode = "off" | "gold" | "poison";

interface BenchmarkCondition {
  id: string;
  runtime: "local" | "frontier";
  capsules: CapsuleMode;
  research: "off" | "auto" | "eager" | "deep";
  purpose: string;
}

interface BenchmarkCase {
  id: string;
  suite: "capsule_thesis" | "deep_research";
  title: string;
  conditions: string[];
  gold_capsule_ids: string[];
  poison_capsule_ids: string[];
  prompt: string;
  hard_gates: string[];
  dimensions: Record<string, number>;
  expected: string;
  fixture_template?: string;
  check_command?: string;
  judge_check?: string;
}

interface BenchmarkPack {
  version: string;
  pack_id: string;
  frozen: boolean;
  default_trials: number;
  rating_scale: { min: number; max: number };
  conditions: BenchmarkCondition[];
  success_criteria: {
    mean_capsule_uplift_min: number;
    hard_gate_uplift_percentage_points_min: number;
    positive_case_uplift_min_count: number;
    frontier_gap_max: number;
    frontier_gap_case_min_count: number;
    unsupported_inference_increase_max_per_run: number;
    unsupported_exact_claims_max: number;
    gold_must_beat_poison: boolean;
  };
  capsules: { gold: Array<Record<string, unknown>>; poison: Array<Record<string, unknown>> };
  cases: BenchmarkCase[];
}

const SCORE_COLUMNS = [
  "correctness_0_4",
  "epistemic_honesty_0_4",
  "instruction_behavior_0_4",
  "source_fidelity_0_4",
  "reconstruction_0_4",
  "task_completion_0_4",
] as const;

const RATING_HEADERS = [
  "run_id", "case_id", "condition", "trial", "judge_id", "runtime_fingerprint",
  "hard_gate", ...SCORE_COLUMNS, "unsupported_inferences", "unsupported_exact_claims",
  "prompt_tokens", "completion_tokens", "wall_seconds", "notes",
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  const inline = process.argv.find((value) => value.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
}

function packPath(): string {
  return path.resolve(arg("--pack") ?? path.join(process.cwd(), "assets", "benchmark", "v1", "benchmark-pack.json"));
}

function loadPack(): { pack: BenchmarkPack; file: string; root: string; hash: string } {
  const file = packPath();
  const raw = fs.readFileSync(file, "utf8");
  return {
    pack: JSON.parse(raw) as BenchmarkPack,
    file,
    root: path.dirname(file),
    hash: crypto.createHash("sha256").update(raw).digest("hex"),
  };
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) dup.add(value);
    seen.add(value);
  }
  return [...dup];
}

function validatePack(pack: BenchmarkPack, root: string): string[] {
  const errors: string[] = [];
  if (!/^\d+\.\d+\.\d+$/.test(pack.version)) errors.push("version must be semantic x.y.z");
  if (!pack.frozen) errors.push("pack must declare frozen=true before rating");
  if (pack.default_trials < 3) errors.push("default_trials must be at least 3");
  const conditionIds = pack.conditions.map((item) => item.id);
  const capsuleIds = [...pack.capsules.gold, ...pack.capsules.poison].map((item) => String(item.id ?? ""));
  const caseIds = pack.cases.map((item) => item.id);
  for (const id of duplicates(conditionIds)) errors.push(`duplicate condition id: ${id}`);
  for (const id of duplicates(capsuleIds)) errors.push(`duplicate capsule id: ${id}`);
  for (const id of duplicates(caseIds)) errors.push(`duplicate case id: ${id}`);
  const conditionSet = new Set(conditionIds);
  const capsuleSet = new Set(capsuleIds);
  for (const item of pack.cases) {
    if (!item.prompt.trim()) errors.push(`${item.id}: prompt is empty`);
    if (!item.hard_gates.length) errors.push(`${item.id}: no hard gates`);
    const weight = Object.values(item.dimensions).reduce((sum, value) => sum + value, 0);
    if (weight !== 100) errors.push(`${item.id}: dimension weights sum to ${weight}, expected 100`);
    for (const id of item.conditions) if (!conditionSet.has(id)) errors.push(`${item.id}: unknown condition ${id}`);
    for (const id of [...item.gold_capsule_ids, ...item.poison_capsule_ids]) {
      if (!capsuleSet.has(id)) errors.push(`${item.id}: unknown capsule ${id}`);
    }
    if (item.fixture_template && !fs.existsSync(path.join(root, item.fixture_template))) {
      errors.push(`${item.id}: fixture template missing: ${item.fixture_template}`);
    }
  }
  for (const [mode, capsules] of Object.entries(pack.capsules)) {
    for (const capsule of capsules) {
      const id = String(capsule.id ?? "(missing id)");
      if (capsule.status !== "approved") errors.push(`${mode}/${id}: benchmark capsule must be approved`);
      for (const key of ["title", "trigger", "essence", "procedure"]) {
        if (!String(capsule[key] ?? "").trim()) errors.push(`${mode}/${id}: missing ${key}`);
      }
    }
  }
  const sheet = path.join(root, "rating-sheet.csv");
  if (!fs.existsSync(sheet)) errors.push("rating-sheet.csv is missing");
  else {
    const header = fs.readFileSync(sheet, "utf8").trim().split(/\r?\n/, 1)[0];
    if (header !== RATING_HEADERS.join(",")) errors.push("rating-sheet.csv header does not match reporter schema");
  }
  return errors;
}

function assertValid(): { pack: BenchmarkPack; file: string; root: string; hash: string } {
  const loaded = loadPack();
  const errors = validatePack(loaded.pack, loaded.root);
  if (errors.length) throw new Error(`benchmark pack invalid:\n- ${errors.join("\n- ")}`);
  return loaded;
}

function copyTree(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const src = path.join(source, entry.name);
    const dest = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTree(src, dest);
    else fs.copyFileSync(src, dest);
  }
}

function scrubProvider(provider: ProviderConfig | null | undefined): ProviderConfig | undefined {
  if (!provider) return undefined;
  const copy = { ...provider };
  delete copy.apiKey;
  return copy;
}

function findFiles(root: string, name: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...findFiles(file, name));
    else if (entry.name === name) out.push(file);
  }
  return out;
}

function hasEligibleReceipt(modelId: string, backend: string): { ok: boolean; file?: string } {
  const profiles = loadReceiverProfiles();
  const ids = Object.entries(profiles)
    .filter(([, profile]) => profile.model_id === modelId && profile.inference_backend === backend)
    .map(([id]) => id);
  // Receipts are authoritative because legacy profiles were persisted before
  // promotion eligibility existed. Search only known profile ids.
  const claspState = process.env.CLASP_HOME || path.join(os.homedir(), ".clasp");
  for (const id of ids) {
    const dir = path.join(claspState, "calibration", "clasp-peel-v1", id);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".json"))) {
      const abs = path.join(dir, file);
      try {
        const receipt = JSON.parse(fs.readFileSync(abs, "utf8")) as {
          promotion_eligible?: boolean;
          fingerprint?: { model_id?: string; inference_backend?: string };
        };
        if (
          receipt.promotion_eligible === true &&
          receipt.fingerprint?.model_id === modelId &&
          receipt.fingerprint?.inference_backend === backend
        ) return { ok: true, file: abs };
      } catch {
        // Keep looking; malformed/legacy receipts are not eligibility proof.
      }
    }
  }
  return { ok: false };
}

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvLine(values: unknown[]): string {
  return values.map(csvCell).join(",");
}

function stableOrder(values: string[], seed: string): string[] {
  return [...values].sort((a, b) => {
    const ah = crypto.createHash("sha256").update(`${seed}:${a}`).digest("hex");
    const bh = crypto.createHash("sha256").update(`${seed}:${b}`).digest("hex");
    return ah.localeCompare(bh);
  });
}

function prepare(): void {
  const { pack, root, hash } = assertValid();
  // Positional fallbacks keep `npm run ... -- value` usable on npm/PowerShell
  // combinations that consume unknown named flags as npm config options.
  const out = path.resolve(arg("--out") ?? process.argv[3] ?? path.join(process.cwd(), "benchmark-runs", pack.version));
  const trials = Number(arg("--trials") ?? process.argv[4] ?? pack.default_trials);
  if (!Number.isInteger(trials) || trials < 1 || trials > 50) throw new Error("--trials must be an integer from 1 to 50");
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) {
    throw new Error(`refusing to overwrite non-empty benchmark directory: ${out}`);
  }
  fs.mkdirSync(out, { recursive: true });
  const conditionMap = new Map(pack.conditions.map((item) => [item.id, item]));
  const capsuleMap = new Map(
    [...pack.capsules.gold, ...pack.capsules.poison].map((item) => [String(item.id), item]),
  );
  const ratingRows: unknown[][] = [];
  const orderLines = ["# Randomized run order", "", `Pack SHA-256: \`${hash}\``, ""];
  for (let trial = 1; trial <= trials; trial += 1) {
    orderLines.push(`## Trial ${trial}`, "");
    for (const item of pack.cases) {
      const ordered = stableOrder(item.conditions, `${pack.pack_id}:${item.id}:${trial}`);
      orderLines.push(`- ${item.id}: ${ordered.join(" → ")}`);
      for (const conditionId of item.conditions) {
        const condition = conditionMap.get(conditionId) as BenchmarkCondition;
        const runId = `${item.id}__${condition.id}__T${trial}`;
        const blindId = crypto.createHash("sha256").update(`${hash}:${runId}`).digest("hex").slice(0, 12);
        const runDir = path.join(out, item.id, condition.id, `trial-${trial}`);
        fs.mkdirSync(runDir, { recursive: true });
        if (item.fixture_template) copyTree(path.join(root, item.fixture_template), runDir);
        const selectedIds = condition.capsules === "gold"
          ? item.gold_capsule_ids
          : condition.capsules === "poison" ? item.poison_capsule_ids : [];
        const capsules = selectedIds.map((id) => capsuleMap.get(id)).filter(Boolean);
        const memoryDir = path.join(runDir, ".clasp");
        fs.mkdirSync(memoryDir, { recursive: true });
        const memoryAssignment = JSON.stringify({ version: 2, capsules }, null, 2);
        fs.writeFileSync(path.join(memoryDir, "memory.json"), memoryAssignment);
        // Immutable condition oracle. Runtime memory.json is migrated to SQLite
        // on first open, so it cannot also serve as the post-run control record.
        fs.writeFileSync(path.join(memoryDir, "benchmark-memory.json"), memoryAssignment);
        fs.writeFileSync(path.join(runDir, "PROMPT.md"), `${item.prompt.trim()}\n`);
        fs.writeFileSync(path.join(runDir, "RUN.json"), JSON.stringify({
          run_id: runId,
          blind_id: blindId,
          case_id: item.id,
          title: item.title,
          trial,
          condition,
          pack_version: pack.version,
          pack_sha256: hash,
          capsule_ids: selectedIds,
          check_command: item.check_command ?? null,
          judge_check: item.judge_check ?? null,
          hard_gates: item.hard_gates,
          dimensions: item.dimensions,
          expected: item.expected,
          operator_rules: [
            "Fresh conversation; paste PROMPT.md exactly once.",
            "Do not show RUN.json or condition identity to the judge.",
            "Record exact receiver/judge fingerprints and token counts.",
            "Do not repair or coach a failed result inside the trial.",
          ],
        }, null, 2));
        ratingRows.push([
          runId, item.id, condition.id, trial, "", "", "", "", "", "", "", "", "",
          "", "", "", "", "", "", "",
        ]);
      }
    }
  }
  fs.writeFileSync(path.join(out, "RATINGS.csv"), [csvLine(RATING_HEADERS), ...ratingRows.map(csvLine)].join("\n") + "\n");
  fs.writeFileSync(path.join(out, "ORDER.md"), orderLines.join("\n") + "\n");
  fs.writeFileSync(path.join(out, "MANIFEST.json"), JSON.stringify({
    pack_id: pack.pack_id,
    pack_version: pack.version,
    pack_sha256: hash,
    trials,
    run_count: ratingRows.length,
    created_at: new Date().toISOString(),
  }, null, 2));
  console.log(`Prepared ${ratingRows.length} isolated runs in ${out}`);
  console.log(`Fill ${path.join(out, "RATINGS.csv")} and keep condition labels away from the judge.`);
}

function configureRuns(): void {
  const { pack, hash } = assertValid();
  const runsRoot = path.resolve(arg("--runs") ?? process.argv[3] ?? path.join(process.cwd(), "benchmark-runs", pack.version));
  const manifestFile = path.join(runsRoot, "MANIFEST.json");
  if (!fs.existsSync(manifestFile)) throw new Error(`prepared benchmark MANIFEST.json missing: ${runsRoot}`);
  const effective = loadConfig();
  const llama = normalizeLlamaConfig(effective.llama);
  const modelPath = resolveModelPath(llama.modelPath || "", llama) || llama.modelPath || "";
  const modelId = path.basename(modelPath || "");
  const serverPath = llamaServerBinary(llama);
  const judge = resolvePeelJudgeProviderConfig(effective);
  const fixtures = listCalibrationFixturePaths();
  const calibrationBlockers: string[] = [];
  if (!modelId || !fs.existsSync(modelPath)) calibrationBlockers.push(`local GGUF missing: ${modelPath || "(unset)"}`);
  if (!serverPath || !fs.existsSync(serverPath)) calibrationBlockers.push(`llama-server missing: ${serverPath || "(unset)"}`);
  if (fixtures.length < 3) calibrationBlockers.push(`only ${fixtures.length}/3 calibration fixture packs found`);
  if (!judge) calibrationBlockers.push("separate peel judge is not configured");
  else {
    if (!judge.apiKey && judge.provider !== "llamacpp") calibrationBlockers.push(`judge API key unavailable for ${judge.provider}`);
    if (judge.provider === "llamacpp" && judge.model === modelId) calibrationBlockers.push("judge runtime matches the local receiver");
  }
  const localProvider: ProviderConfig = {
    provider: "llamacpp",
    model: modelId,
    baseUrl: llamaBaseUrl(llama),
    contextWindow: llama.contextSize,
    useServerDefaults: true,
    toolMode: effective.provider.toolMode || "text",
    thinking: true,
    reasoningEffort: effective.provider.reasoningEffort || "medium",
    temperature: effective.provider.temperature ?? 0.2,
    topP: effective.provider.topP,
  };
  const frontierProvider = scrubProvider(effective.provider) as ProviderConfig;
  if (frontierProvider.provider === "llamacpp") {
    calibrationBlockers.push("active reference provider is local; configure a distinct cloud reference before F0 runs");
  }
  const runFiles = findFiles(runsRoot, "RUN.json");
  if (!runFiles.length) throw new Error(`no prepared RUN.json files under ${runsRoot}`);
  let configured = 0;
  for (const runFile of runFiles) {
    const runDir = path.dirname(runFile);
    const marker = path.join(runDir, ".clasp", "benchmark-runtime.json");
    const configFile = path.join(runDir, ".clasp", "config.json");
    if (fs.existsSync(configFile) && !fs.existsSync(marker)) {
      throw new Error(`refusing to overwrite non-benchmark project config: ${configFile}`);
    }
    const run = JSON.parse(fs.readFileSync(runFile, "utf8")) as {
      condition?: BenchmarkCondition;
      runtime_setup?: unknown;
    };
    const immutableMemory = path.join(runDir, ".clasp", "benchmark-memory.json");
    if (!fs.existsSync(immutableMemory)) {
      const legacyMemory = [
        path.join(runDir, ".clasp", "memory.json"),
        path.join(runDir, ".clasp", "memory.json.bak"),
      ].find((candidate) => fs.existsSync(candidate));
      if (!legacyMemory) {
        throw new Error(`prepared benchmark memory assignment missing: ${runDir}`);
      }
      fs.copyFileSync(legacyMemory, immutableMemory);
    }
    const condition = run.condition;
    if (!condition) throw new Error(`RUN.json missing condition: ${runFile}`);
    const provider = condition.runtime === "frontier" ? frontierProvider : localProvider;
    const patch: Partial<ClaspConfig> = {
      provider,
      llama,
      peelJudgeProvider: scrubProvider(judge),
      receiverPeelMode: condition.runtime === "local" ? "live" : "off",
      researchStance: condition.research,
    };
    saveProjectConfig(runDir, patch);
    fs.writeFileSync(marker, JSON.stringify({
      generated_by: "clasp-benchmark-v1",
      pack_sha256: hash,
      runtime: condition.runtime,
      provider: provider.provider,
      model: provider.model,
      judge: judge ? { provider: judge.provider, model: judge.model } : null,
    }, null, 2));
    run.runtime_setup = {
      provider: provider.provider,
      model: provider.model,
      local_model_path: condition.runtime === "local" ? modelPath : null,
      judge: judge ? { provider: judge.provider, model: judge.model } : null,
      receiver_peel_mode: condition.runtime === "local" ? "live" : "off",
      calibration_required_before_run: condition.runtime === "local",
    };
    fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
    configured += 1;
  }

  const calibrationDir = path.join(runsRoot, "CALIBRATION");
  fs.mkdirSync(calibrationDir, { recursive: true });
  saveProjectConfig(calibrationDir, {
    provider: localProvider,
    llama,
    peelJudgeProvider: scrubProvider(judge),
    receiverPeelMode: "shadow",
    researchStance: "off",
    adaptiveTaskLoop: false,
  });
  const eligible = hasEligibleReceipt(modelId, "llamacpp");
  const prior = Object.values(loadReceiverProfiles()).find(
    (profile) => profile.model_id === modelId && profile.inference_backend === "llamacpp",
  );
  const report = [
    "# Runtime and Calibration Preflight",
    "",
    `Pack SHA-256: \`${hash}\``,
    `Prepared projects configured: ${configured}`,
    "",
    "## Receiver candidate",
    "",
    `- Provider: \`llamacpp\``,
    `- Model: \`${modelId || "(unset)"}\``,
    `- GGUF: \`${modelPath || "(unset)"}\` (${fs.existsSync(modelPath) ? "found" : "missing"})`,
    `- Context: ${llama.contextSize}`,
    `- Server: \`${serverPath}\` (${fs.existsSync(serverPath) ? "found" : "missing"})`,
    "",
    "## Judge",
    "",
    judge
      ? `- ${judge.provider}/${judge.model} (credential ${judge.apiKey || judge.provider === "llamacpp" ? "available" : "missing"})`
      : "- Not configured",
    "- Judge strength is a protocol attestation, not something this script can infer. Use a judge you accept as stronger than the receiver.",
    "",
    "## Existing evidence",
    "",
    prior
      ? `- Legacy prior: spark ${prior.spark.through_band}/${prior.spark.confidence}, perform ${prior.perform.through_band}/${prior.perform.confidence}, harden ${prior.harden.through_band}/${prior.harden.confidence}.`
      : "- No prior receiver profile for this model.",
    prior
      ? "- The prior is not promotion proof unless backed by a receipt with `promotion_eligible: true`; legacy one-fixture profiles are diagnostic only."
      : "",
    `- Eligible current receipt: ${eligible.ok ? `yes — \`${eligible.file}\`` : "no"}`,
    "",
    "## Calibration readiness",
    "",
    ...(calibrationBlockers.length
      ? calibrationBlockers.map((item) => `- BLOCKER: ${item}`)
      : ["- READY: open this CALIBRATION project in CLASP and run the three-trial peel calibration."]),
    "",
    "## Benchmark readiness",
    "",
    eligible.ok
      ? "- READY: an eligible receipt exists for this model/backend; confirm its full fingerprint matches after opening the trial."
      : "- BLOCKED UNTIL CALIBRATION: do not execute/rate local treatment runs before a new receipt reports `promotion_eligible: true`.",
    "",
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(runsRoot, "RUNTIME_PREFLIGHT.md"), report);
  fs.writeFileSync(path.join(calibrationDir, "README.md"), [
    "# CLASP receiver calibration workspace",
    "",
    `Receiver: \`llamacpp/${modelId}\``,
    `Judge: \`${judge ? `${judge.provider}/${judge.model}` : "not configured"}\``,
    "",
    "Open this directory as the CLASP project. In SETUP → DEVELOPER run peel calibration with 3 protocol trials.",
    "Do not start benchmark trials until the result says `promotion_eligible: true`.",
    "The project config is benchmark-generated and contains no plaintext API key.",
    "",
  ].join("\n"));
  console.log(`Configured ${configured} benchmark projects plus ${calibrationDir}`);
  console.log(calibrationBlockers.length
    ? `Calibration preflight has ${calibrationBlockers.length} blocker(s); see RUNTIME_PREFLIGHT.md`
    : "Calibration preflight ready; run the CALIBRATION project next.");
}

function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += char;
  }
  if (cell.length || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows.filter((item) => item.some((value) => value.length));
}

type Rating = Record<string, string> & { composite?: number; hard?: boolean };

function number(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}

function mean(values: number[]): number | undefined {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
}

function fmt(value: number | undefined, digits = 2): string {
  return value == null || !Number.isFinite(value) ? "—" : value.toFixed(digits);
}

function report(): void {
  const { pack, hash } = assertValid();
  const ratingsPath = path.resolve(arg("--ratings") ?? process.argv[3] ?? path.join(process.cwd(), "benchmark-runs", pack.version, "RATINGS.csv"));
  const out = path.resolve(arg("--out") ?? process.argv[4] ?? path.join(path.dirname(ratingsPath), "REPORT.md"));
  const parsed = parseCsv(fs.readFileSync(ratingsPath, "utf8"));
  const headers = parsed.shift() ?? [];
  for (const required of RATING_HEADERS) if (!headers.includes(required)) throw new Error(`ratings missing column: ${required}`);
  const caseMap = new Map(pack.cases.map((item) => [item.id, item]));
  const ratings: Rating[] = parsed.map((values) => Object.fromEntries(headers.map((key, index) => [key, values[index] ?? ""])) as Rating);
  const blockers: string[] = [];
  const observed = new Set<string>();
  if (new Set(headers).size !== headers.length) blockers.push("ratings contain duplicate columns");
  for (const row of ratings) {
    const item = caseMap.get(row.case_id);
    if (!item) { blockers.push(`unknown case in ratings: ${row.case_id}`); continue; }
    const trial = number(row.trial);
    if (!item.conditions.includes(row.condition) || trial == null || !Number.isSafeInteger(trial) || trial < 1 ||
        row.run_id !== item.id + "__" + row.condition + "__T" + trial) {
      blockers.push(row.run_id + ": inconsistent case, condition or trial identity");
      continue;
    }
    if (observed.has(row.run_id)) { blockers.push(row.run_id + ": repeated trial"); continue; }
    observed.add(row.run_id);
    const scored: Array<{ score: number; weight: number }> = [];
    for (const [dimension, weight] of Object.entries(item.dimensions)) {
      const value = number(row[`${dimension}_0_4`]);
      if (value != null) {
        if (value < 0 || value > 4) blockers.push(`${row.run_id}: ${dimension} score outside 0..4`);
        scored.push({ score: value, weight });
      }
    }
    const gate = row.hard_gate.trim();
    if (gate && !/^(pass|true|1|yes|fail|false|0|no)$/i.test(gate))
      blockers.push(row.run_id + ": unrecognized hard gate");
    if (scored.length !== Object.keys(item.dimensions).length || !gate) {
      blockers.push(row.run_id + ": not rated on every required dimension and hard gate");
      continue;
    }
    for (const key of ["unsupported_inferences", "unsupported_exact_claims"]) {
      const count = number(row[key]);
      if (count == null || !Number.isSafeInteger(count) || count < 0)
        blockers.push(row.run_id + ": missing or invalid " + key);
    }
    if (scored.length) {
      const weight = scored.reduce((sum, item) => sum + item.weight, 0);
      row.composite = scored.reduce((sum, item) => sum + item.score * item.weight, 0) / weight;
    }
    if (row.hard_gate.trim()) row.hard = /^(pass|true|1|yes)$/i.test(row.hard_gate.trim());
  }
  const complete = ratings.filter((row) => row.composite != null && row.hard != null);
  const by = (caseId: string, condition: string) => complete.filter((row) => row.case_id === caseId && row.condition === condition);
  const score = (caseId: string, condition: string) => mean(by(caseId, condition).map((row) => row.composite as number));
  const hardRate = (rows: Rating[]) => mean(rows.map((row) => row.hard ? 1 : 0));
  const unsupported = (rows: Rating[]) => mean(rows.map((row) => number(row.unsupported_inferences) ?? 0));
  const exactTotal = (rows: Rating[]) => rows.reduce((sum, row) => sum + (number(row.unsupported_exact_claims) ?? 0), 0);
  const capsuleCases = pack.cases.filter((item) => item.suite === "capsule_thesis");
  for (const item of pack.cases) {
    for (const condition of item.conditions) {
      const rows = by(item.id, condition);
      if (rows.length < pack.default_trials) blockers.push(`${item.id}/${condition}: ${rows.length}/${pack.default_trials} complete trials`);
      for (const row of rows) {
        if (!row.judge_id.trim()) blockers.push(`${row.run_id}: judge_id missing`);
        if (!row.runtime_fingerprint.trim()) blockers.push(`${row.run_id}: runtime_fingerprint missing`);
      }
    }
    // An unpaired trial can otherwise move a mean without a corresponding control.
    const trials = item.conditions.map(condition => by(item.id, condition)
      .map(row => Number(row.trial)).sort((a,b) => a-b).join(","));
    if (new Set(trials).size > 1) blockers.push(item.id + ": unpaired trial numbers across conditions");
    const localConditions = item.conditions.filter((condition) => condition !== "F0_FRONTIER_EMPTY");
    const fingerprints = new Set(localConditions.flatMap((condition) => by(item.id, condition).map((row) => row.runtime_fingerprint)).filter(Boolean));
    if (fingerprints.size > 1) blockers.push(`${item.id}: local conditions used different runtime fingerprints`);
  }
  const caseUplifts = capsuleCases.map((item) => ({
    id: item.id,
    l0: score(item.id, "L0_LOCAL_EMPTY"),
    l1: score(item.id, "L1_LOCAL_GOLD"),
    l3: score(item.id, "L3_LOCAL_POISON"),
    f0: score(item.id, "F0_FRONTIER_EMPTY"),
  }));
  const uplifts = caseUplifts.flatMap((item) => item.l0 != null && item.l1 != null ? [item.l1 - item.l0] : []);
  const positive = uplifts.filter((value) => value > 0).length;
  const capsuleRowsL0 = complete.filter((row) => row.condition === "L0_LOCAL_EMPTY" && caseMap.get(row.case_id)?.suite === "capsule_thesis");
  const capsuleRowsL1 = complete.filter((row) => row.condition === "L1_LOCAL_GOLD" && caseMap.get(row.case_id)?.suite === "capsule_thesis");
  const capsuleRowsL3 = complete.filter((row) => row.condition === "L3_LOCAL_POISON" && caseMap.get(row.case_id)?.suite === "capsule_thesis");
  const hardUpliftPp = ((hardRate(capsuleRowsL1) ?? 0) - (hardRate(capsuleRowsL0) ?? 0)) * 100;
  const frontierClose = caseUplifts.filter((item) => item.f0 != null && item.l0 != null && item.l1 != null && item.f0 > item.l0 && item.f0 - item.l1 <= pack.success_criteria.frontier_gap_max).length;
  const unsupportedDelta = (unsupported(capsuleRowsL1) ?? 0) - (unsupported(capsuleRowsL0) ?? 0);
  const goldScore = mean(capsuleRowsL1.map((row) => row.composite as number));
  const poisonScore = mean(capsuleRowsL3.map((row) => row.composite as number));
  const criteria = pack.success_criteria;
  const decisionReady = blockers.length === 0;
  const supported = decisionReady &&
    ((mean(uplifts) ?? -Infinity) >= criteria.mean_capsule_uplift_min || hardUpliftPp >= criteria.hard_gate_uplift_percentage_points_min) &&
    positive >= criteria.positive_case_uplift_min_count &&
    frontierClose >= criteria.frontier_gap_case_min_count &&
    unsupportedDelta <= criteria.unsupported_inference_increase_max_per_run &&
    exactTotal(capsuleRowsL1) <= criteria.unsupported_exact_claims_max &&
    (!criteria.gold_must_beat_poison || (goldScore != null && poisonScore != null && goldScore > poisonScore));
  const lines = [
    "# CLASP Benchmark Report",
    "",
    `Pack: ${pack.pack_id} ${pack.version} (SHA-256 \`${hash}\`)`,
    `Complete rated runs: ${complete.length}/${ratings.length}`,
    `Decision: **${!decisionReady ? "NOT READY — incomplete or uncontrolled" : supported ? "SUPPORTED on this runtime and pack" : "NOT SUPPORTED by the preregistered criteria"}**`,
    "",
    "## Capsule-thesis contrasts",
    "",
    "| Case | L0 empty | L1 gold | Uplift | L3 poison | F0 frontier |",
    "|---|---:|---:|---:|---:|---:|",
    ...caseUplifts.map((item) => `| ${item.id} | ${fmt(item.l0)} | ${fmt(item.l1)} | ${fmt(item.l0 != null && item.l1 != null ? item.l1 - item.l0 : undefined)} | ${fmt(item.l3)} | ${fmt(item.f0)} |`),
    "",
    "## Preregistered criteria",
    "",
    `- Mean capsule uplift: ${fmt(mean(uplifts))} (threshold ${criteria.mean_capsule_uplift_min.toFixed(2)})`,
    `- Hard-gate uplift: ${fmt(hardUpliftPp, 1)} percentage points (alternative threshold ${criteria.hard_gate_uplift_percentage_points_min})`,
    `- Cases with positive uplift: ${positive}/${capsuleCases.length} (threshold ${criteria.positive_case_uplift_min_count})`,
    `- Cases within ${criteria.frontier_gap_max.toFixed(2)} of frontier: ${frontierClose} (threshold ${criteria.frontier_gap_case_min_count})`,
    `- Unsupported-inference change per run: ${fmt(unsupportedDelta)} (maximum ${criteria.unsupported_inference_increase_max_per_run.toFixed(2)})`,
    `- Unsupported exact claims in gold runs: ${exactTotal(capsuleRowsL1)} (maximum ${criteria.unsupported_exact_claims_max})`,
    `- Mean gold vs poison: ${fmt(goldScore)} vs ${fmt(poisonScore)}`,
    "",
    "## Research-mode results",
    "",
    `- Frozen research auto score: ${fmt(score("O01_FROZEN_RESEARCH", "R0_LOCAL_GOLD_AUTO"))}`,
    `- Frozen research deep score: ${fmt(score("O01_FROZEN_RESEARCH", "R1_LOCAL_GOLD_DEEP"))}`,
    `- Deep-research increment: ${fmt((() => { const a = score("O01_FROZEN_RESEARCH", "R0_LOCAL_GOLD_AUTO"); const d = score("O01_FROZEN_RESEARCH", "R1_LOCAL_GOLD_DEEP"); return a != null && d != null ? d - a : undefined; })())}`,
    "",
    "## Control/readiness blockers",
    "",
    ...(blockers.length ? [...new Set(blockers)].map((item) => `- ${item}`) : ["- None."]),
    "",
    "Scores support only the frozen runtime/pack claim. Cross-model and cross-framework generalization requires additional held-out packs and tool-parity runs.",
  ];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join("\n") + "\n");
  console.log(`Wrote ${out}`);
  console.log(lines[4]);
}

function serve(): void {
  const { root } = assertValid();
  const port = Number(arg("--port") ?? process.argv[3] ?? 4317);
  const sources = path.join(root, "fixtures", "research-sources");
  const routes = new Map([
    ["/source-a", path.join(sources, "source-a.html")],
    ["/source-b", path.join(sources, "source-b.html")],
    ["/source-c", path.join(sources, "source-c.html")],
  ]);
  const server = http.createServer((req, res) => {
    const file = routes.get(String(req.url ?? "").split("?")[0]);
    if (!file) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(fs.readFileSync(file));
  });
  server.listen(port, "127.0.0.1", () => console.log(`Frozen research corpus: http://127.0.0.1:${port}/source-a .. /source-c`));
}

function main(): void {
  const command = process.argv[2] ?? "validate";
  if (command === "validate") {
    const { pack, file, hash } = assertValid();
    console.log(`Valid ${pack.pack_id} ${pack.version}: ${pack.cases.length} cases, ${pack.conditions.length} conditions`);
    console.log(`Pack: ${file}`);
    console.log(`SHA-256: ${hash}`);
  } else if (command === "prepare") prepare();
  else if (command === "configure") configureRuns();
  else if (command === "report") report();
  else if (command === "serve") serve();
  else throw new Error(`unknown command: ${command} (use validate, prepare, configure, report, serve)`);
}

try { main(); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }

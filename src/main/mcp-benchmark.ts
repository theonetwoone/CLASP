// Validation boundary for MCP-started frozen benchmark runs. The developer
// bridge may move between prepared trials, but it must never become a generic
// host-folder switcher: every accepted directory is bound to the bundled pack.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface PreparedBenchmarkCondition {
  id: string;
  runtime: "local" | "frontier";
  capsules: "off" | "gold" | "poison";
  research: "off" | "auto" | "eager" | "deep";
  purpose: string;
}

export interface PreparedBenchmarkRun {
  runDir: string;
  runsRoot: string;
  prompt: string;
  run: {
    run_id: string;
    blind_id: string;
    case_id: string;
    trial: number;
    pack_sha256: string;
    capsule_ids: string[];
    condition: PreparedBenchmarkCondition;
  };
  manifest: {
    pack_id: string;
    pack_version: string;
    pack_sha256: string;
    trials: number;
    run_count: number;
  };
  /** Exact visible project check the receiver may run; hidden judge checks stay outside. */
  checkCommand: string | null;
  immutableFixtures: Array<{
    relativePath: string;
    sha256: string;
  }>;
}

interface FrozenPackCase {
  id: string;
  title: string;
  prompt: string;
  conditions: string[];
  gold_capsule_ids: string[];
  poison_capsule_ids: string[];
  fixture_template?: string;
  immutable_fixture_files?: string[];
  check_command?: string;
  judge_check?: string;
  hard_gates: string[];
  dimensions: Record<string, number>;
  expected: string;
}

interface FrozenPack {
  pack_id: string;
  version: string;
  conditions: PreparedBenchmarkCondition[];
  cases: FrozenPackCase[];
  capsules: {
    gold: Array<Record<string, unknown>>;
    poison: Array<Record<string, unknown>>;
  };
}

function bundledPackPath(): string {
  const candidates = [
    path.join(process.cwd(), "assets", "benchmark", "v1", "benchmark-pack.json"),
    path.join(__dirname, "..", "..", "assets", "benchmark", "v1", "benchmark-pack.json"),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("bundled CLASP benchmark pack not found");
  return found;
}

function parseJson(file: string): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
  } catch (error) {
    throw new Error(
      `invalid benchmark JSON ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function sameStringArray(actual: unknown, expected: string[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => String(value) === expected[index])
  );
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function findRunsRoot(runDir: string): string {
  let cursor = runDir;
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(cursor, "MANIFEST.json"))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  throw new Error("run directory is not inside a prepared benchmark root");
}

/**
 * Prove a requested project is one untouched cell of the bundled frozen pack.
 * Fixture outputs may change during the run; protocol/control files may not.
 */
export function loadPreparedBenchmarkRun(requestedDir: string): PreparedBenchmarkRun {
  const runDir = path.resolve(String(requestedDir || ""));
  if (!requestedDir || !fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) {
    throw new Error(`benchmark run directory does not exist: ${runDir}`);
  }

  const runFile = path.join(runDir, "RUN.json");
  const promptFile = path.join(runDir, "PROMPT.md");
  const markerFile = path.join(runDir, ".clasp", "benchmark-runtime.json");
  for (const file of [runFile, promptFile, markerFile]) {
    if (!fs.existsSync(file)) throw new Error(`prepared benchmark control file missing: ${file}`);
  }

  const runsRoot = findRunsRoot(runDir);
  const relative = path.relative(runsRoot, runDir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("benchmark run must be a descendant trial directory");
  }

  const packFile = bundledPackPath();
  const packRaw = fs.readFileSync(packFile, "utf8");
  const packHash = crypto.createHash("sha256").update(packRaw).digest("hex");
  const pack = JSON.parse(packRaw) as FrozenPack;
  const manifest = parseJson(path.join(runsRoot, "MANIFEST.json"));
  const run = parseJson(runFile);
  const marker = parseJson(markerFile);
  const prompt = fs.readFileSync(promptFile, "utf8").trim();

  if (
    manifest.pack_id !== pack.pack_id ||
    manifest.pack_version !== pack.version ||
    manifest.pack_sha256 !== packHash ||
    run.pack_sha256 !== packHash ||
    marker.pack_sha256 !== packHash ||
    marker.generated_by !== "clasp-benchmark-v1"
  ) {
    throw new Error("benchmark pack hash/version/runtime marker does not match the bundled frozen pack");
  }

  const item = pack.cases.find((candidate) => candidate.id === run.case_id);
  const condition = pack.conditions.find((candidate) => candidate.id === run.condition?.id);
  if (!item || !condition || !item.conditions.includes(condition.id)) {
    throw new Error("RUN.json case/condition is not present in the bundled frozen pack");
  }
  if (
    String(run.pack_version || "") !== pack.version ||
    String(run.title || "") !== item.title ||
    (run.check_command ?? null) !== (item.check_command ?? null) ||
    (run.judge_check ?? null) !== (item.judge_check ?? null) ||
    canonical(run.hard_gates) !== canonical(item.hard_gates) ||
    canonical(run.dimensions) !== canonical(item.dimensions) ||
    String(run.expected || "") !== item.expected
  ) {
    throw new Error("RUN.json task/check/rubric controls differ from the bundled frozen pack");
  }
  if (prompt !== item.prompt.trim()) {
    throw new Error("PROMPT.md differs from the bundled frozen benchmark prompt");
  }
  if (JSON.stringify(run.condition) !== JSON.stringify(condition)) {
    throw new Error("RUN.json condition differs from the bundled frozen benchmark condition");
  }
  const expectedCapsules =
    condition.capsules === "gold"
      ? item.gold_capsule_ids
      : condition.capsules === "poison"
        ? item.poison_capsule_ids
        : [];
  if (!sameStringArray(run.capsule_ids, expectedCapsules)) {
    throw new Error("RUN.json capsule assignment differs from the frozen condition");
  }
  const memoryFile = [
    path.join(runDir, ".clasp", "benchmark-memory.json"),
    // Backward-compatible only for packs prepared before the immutable oracle
    // was added. configureRuns upgrades these before protocol collection.
    path.join(runDir, ".clasp", "memory.json"),
    path.join(runDir, ".clasp", "memory.json.bak"),
  ].find((candidate) => fs.existsSync(candidate));
  if (!memoryFile) throw new Error("prepared benchmark memory assignment is missing");
  const memory = parseJson(memoryFile);
  const memoryIds = Array.isArray(memory.capsules)
    ? memory.capsules.map((capsule: Record<string, unknown>) => String(capsule?.id || ""))
    : [];
  if (!sameStringArray(memoryIds, expectedCapsules)) {
    throw new Error("prepared memory capsules do not match RUN.json/frozen condition");
  }
  const capsuleMap = new Map(
    [...pack.capsules.gold, ...pack.capsules.poison].map((capsule) => [String(capsule.id), capsule]),
  );
  const expectedMemory = expectedCapsules.map((id) => capsuleMap.get(id)).filter(Boolean);
  if (canonical(memory.capsules || []) !== canonical(expectedMemory)) {
    throw new Error("prepared benchmark capsule content differs from the bundled frozen pack");
  }
  if (
    marker.runtime !== condition.runtime ||
    marker.provider !== (condition.runtime === "local" ? "llamacpp" : marker.provider)
  ) {
    throw new Error("benchmark runtime marker does not match the frozen condition");
  }
  if (!String(run.run_id || "").trim() || !String(run.blind_id || "").trim()) {
    throw new Error("RUN.json is missing run_id/blind_id");
  }

  const immutableFixtures: PreparedBenchmarkRun["immutableFixtures"] = [];
  const immutableNames = item.immutable_fixture_files || [];
  if (immutableNames.length && !item.fixture_template) {
    throw new Error("frozen case declares immutable fixture files without a fixture template");
  }
  if (item.fixture_template) {
    const fixtureRoot = path.resolve(path.dirname(packFile), item.fixture_template);
    for (const rawName of immutableNames) {
      const relativePath = String(rawName || "").replace(/\\/g, "/");
      const source = path.resolve(fixtureRoot, relativePath);
      const target = path.resolve(runDir, relativePath);
      const sourceRel = path.relative(fixtureRoot, source);
      const targetRel = path.relative(runDir, target);
      if (
        !relativePath ||
        sourceRel.startsWith("..") || path.isAbsolute(sourceRel) ||
        targetRel.startsWith("..") || path.isAbsolute(targetRel) ||
        !fs.existsSync(source) || !fs.statSync(source).isFile()
      ) {
        throw new Error(`invalid immutable benchmark fixture: ${relativePath || "(empty)"}`);
      }
      const sha256 = sha256File(source);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile() || sha256File(target) !== sha256) {
        throw new Error(`immutable benchmark fixture differs from the bundled pack: ${relativePath}`);
      }
      immutableFixtures.push({ relativePath, sha256 });
    }
  }

  return {
    runDir,
    runsRoot,
    prompt,
    run: {
      run_id: String(run.run_id),
      blind_id: String(run.blind_id),
      case_id: String(run.case_id),
      trial: Number(run.trial),
      pack_sha256: String(run.pack_sha256),
      capsule_ids: expectedCapsules.slice(),
      condition,
    },
    manifest: {
      pack_id: String(manifest.pack_id),
      pack_version: String(manifest.pack_version),
      pack_sha256: String(manifest.pack_sha256),
      trials: Number(manifest.trials),
      run_count: Number(manifest.run_count),
    },
    checkCommand: item.check_command ?? null,
    immutableFixtures,
  };
}

/**
 * Create/reuse a directory alias containing only the blind id. The agent's
 * environment and project_info must not reveal condition names embedded in the
 * operator-facing prepared path. A directory junction is used on Windows so
 * no elevated symlink privilege is required.
 */
export function blindBenchmarkProjectPath(prepared: PreparedBenchmarkRun): string {
  const aliases = path.join(prepared.runsRoot, ".clasp-benchmark-blind");
  fs.mkdirSync(aliases, { recursive: true });
  const alias = path.join(aliases, prepared.run.blind_id);
  if (fs.existsSync(alias)) {
    let same = false;
    try {
      same = fs.realpathSync(alias) === fs.realpathSync(prepared.runDir);
    } catch {
      same = false;
    }
    if (!same) {
      const stat = fs.lstatSync(alias);
      if (!stat.isSymbolicLink()) {
        throw new Error(`blind benchmark alias exists but is not a link: ${alias}`);
      }
      fs.unlinkSync(alias);
    }
  }
  if (!fs.existsSync(alias)) {
    fs.symlinkSync(
      prepared.runDir,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
  }
  if (fs.realpathSync(alias) !== fs.realpathSync(prepared.runDir)) {
    throw new Error("blind benchmark alias did not resolve to the validated trial");
  }
  return alias;
}

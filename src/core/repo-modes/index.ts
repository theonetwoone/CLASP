// Repository modes — absorb a local repository's skills and callable systems.
//
// This is intentionally discovery-driven: no repository name is allowlisted or
// special-cased. A scan reads the repository's metadata, SKILL.md files, declared
// MCP servers and script entrypoints. Absorption is a separate, explicit,
// approval-bound write that imports the skills under collision-safe names,
// generates a provenance guide, and lets the host live-probe/register the
// discovered MCP server. The existing @name MCP mention path then loads that
// server's tools for a run.

import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { parseAnySkillMd } from "../context/skill-import";
import {
  DESCRIPTION_CAP,
  listSkills,
  loadSkill,
  readSkillReference,
  safeSkillName,
  saveSkill,
  skillRoots,
} from "../context/skills";
import {
  listMcpClientServers,
  safeMcpServerName,
  type McpClientServer,
} from "../mcp/client-store";
import { claspHome } from "../paths";
import type { ApprovalDecision, ApprovalRequest } from "../tools/registry";

const MAX_WALK_ENTRIES = 30_000;
const MAX_DEPTH = 9;
const MAX_SKILLS = 500;
const MAX_SKILL_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "env", ".tox",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next",
  ".nuxt", ".gradle", ".idea", ".vscode-test", ".cache", ".parcel-cache",
  "dist", "build", "target", "_build", "coverage", ".clasp", ".clasp-upgrades",
  ".clasp-kali", ".tmp",
]);
const CONFIG_NAMES = [
  ".mcp.json", "mcp.json", "mcp-config.json", "mcp_config.json", "mcp-settings.json",
  "mcp_settings.json", "mcp_servers.json", "claude_desktop_config.json", "cline_mcp_settings.json",
];
const SECRET_KEY = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTHORIZATION|CREDENTIAL|PRIVATE_KEY)/i;

export interface RepoSkillCandidate {
  /** Name declared by the source SKILL.md / folder. */
  name: string;
  description: string;
  /** Repo-relative folder (slash-normalized). */
  folder: string;
  /** Repo-relative SKILL.md path (slash-normalized). */
  file: string;
  format: "clasp" | "cursor" | "plain";
  references: number;
}

export interface RepoMcpCandidate {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  /** Values are available to the host probe; never include these in a tool result. */
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** Repo-relative declaration source, or the manifest field for inferred entries. */
  source: string;
  confidence: "declared" | "inferred";
  /** Non-secret runtime reminder; e.g. Python package root and requires-python. */
  runtime?: string;
  entry?: string;
}

export interface RepoInspection {
  schemaVersion: 1;
  name: string;
  displayName: string;
  root: string;
  fingerprint: string;
  description: string;
  license: string;
  readmePath?: string;
  readmeExcerpt?: string;
  skills: RepoSkillCandidate[];
  mcpServers: RepoMcpCandidate[];
  commands: Array<{ name: string; source: string; detail?: string }>;
  runtimeHints: string[];
  warnings: string[];
  limits: { entriesVisited: number; truncated: boolean; maxDepth: number; maxSkills: number };
}

export type RepoModeScope = "project" | "global";

export interface RepoModeManifest {
  schemaVersion: 1;
  id: string;
  displayName: string;
  description: string;
  sourceRoot: string;
  sourceFingerprint: string;
  license: string;
  scope: RepoModeScope;
  absorbedAt: string;
  updatedAt: string;
  activation: string | null;
  skills: Array<{
    name: string;
    originalName: string;
    relativePath: string;
    description: string;
    format: RepoSkillCandidate["format"];
    references: number;
    /** SHA-256 of the normalized imported body; path/name-independent identity. */
    bodyHash?: string;
  }>;
  guideSkill?: string;
  mcp: {
    serverId?: string;
    name: string;
    status: "connected" | "error" | "not-registered";
    tools: number;
    error?: string;
    transport?: "stdio" | "http";
    /** True when an already-registered server was reused instead of rewritten. */
    adopted?: boolean;
    /** True when this absorption actually probed the server successfully. */
    verified?: boolean;
  } | null;
  failures: Array<{ path: string; error: string }>;
  warnings: string[];
  nextSteps: string[];
  verification?: RepoModeVerification;
}

export interface RepoModeVerification {
  checkedAt: string;
  ok: boolean;
  skillsExpected: number;
  skillsPresent: number;
  missingSkills: string[];
  guidePresent: boolean;
  /** null means MCP registration/probing was not requested for this run. */
  mcpConnected: boolean | null;
}

export interface RepoAbsorbReconciliation {
  /** fresh: first recorded mode; up-to-date: nothing needed writing; repaired: missing skill files restored; updated: changed/new skills written; partial: something failed. */
  state: "fresh" | "up-to-date" | "repaired" | "updated" | "partial";
  previousManifest: boolean;
  skillsReused: number;
  skillsAdded: number;
  skillsUpdated: number;
  skillsRepaired: number;
  adoptedMcp: boolean;
  verificationOk: boolean;
}

export interface RepoModeHostResult {
  ok: boolean;
  server?: McpClientServer;
  tools?: string[];
  error?: string;
}

/**
 * Host-owned live connector. Keeping the probe on the EngineSession's own
 * McpClientManager makes a freshly absorbed mode immediately visible to the
 * existing @mention path and avoids creating a second, short-lived manager.
 */
export interface RepoModeHost {
  connectMcp?: (
    server: McpClientServer,
    opts?: { replaceId?: string },
  ) => Promise<RepoModeHostResult>;
  /** Re-check an existing registration without rewriting its launch settings. */
  verifyMcp?: (server: McpClientServer) => Promise<RepoModeHostResult>;
}

interface RepoAbsorbInput {
  path: string;
  name?: string;
  /** Optional disambiguator when a repository declares several MCP servers. */
  mcpServer?: string;
  scope?: RepoModeScope;
  importSkills?: boolean;
  connectMcp?: boolean;
  /** Reuse and live-verify a healthy same-name registration found before this mode owned it. Default true. */
  adoptExisting?: boolean;
  host?: RepoModeHost;
  /** Optional Python executable for an inferred Python MCP entrypoint. */
  python?: string;
  approval?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
}

interface RepoAbsorbResult {
  ok: boolean;
  error?: string;
  mode?: RepoModeManifest;
  manifestPath?: string;
  skillRoot?: string;
  activation?: string | null;
  imported?: number;
  guideSkill?: string;
  mcp?: RepoModeManifest["mcp"];
  failures?: Array<{ path: string; error: string }>;
  warnings?: string[];
  note?: string;
  reconciliation?: RepoAbsorbReconciliation;
  verification?: RepoModeVerification;
}

function slash(value: string): string {
  return value.replace(/\\/g, "/");
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeReadText(file: string, cap = 2 * 1024 * 1024): string {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > cap) throw new Error("file is unreadable, linked, or too large");
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

function shortText(text: string, cap: number): string {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, cap);
}

function modeIdFor(input: string): string {
  return safeSkillName(String(input || "")).slice(0, 48).replace(/-+$/g, "") || "repo";
}

function uniqueName(desired: string, taken: Set<string>): string {
  const safe = safeSkillName(desired).slice(0, 72).replace(/-+$/g, "") || "mode";
  if (!taken.has(safe)) return safe;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${safe.slice(0, 66)}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${safe.slice(0, 57)}-${sha256(String(Date.now())).slice(0, 8)}`;
}

/** Parse only the small, relevant TOML surface: [project] and [project.scripts]. */
export function parseProjectToml(raw: string, repoRoot: string): {
  name?: string;
  description?: string;
  version?: string;
  license?: string;
  requiresPython?: string;
  scripts: Record<string, string>;
} {
  let section = "";
  const out: {
    name?: string;
    description?: string;
    version?: string;
    license?: string;
    requiresPython?: string;
    scripts: Record<string, string>;
  } = { scripts: {} };
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) { section = head[1].trim(); continue; }
    if (section === "project") {
      const scalar = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*["']([^"']*)["']$/.exec(line);
      if (!scalar) continue;
      const key = scalar[1], value = scalar[2];
      if (key === "name") out.name = value;
      else if (key === "description") out.description = value;
      else if (key === "version") out.version = value;
      else if (key === "requires-python") out.requiresPython = value;
      else if (key === "license") out.license = value;
    } else if (section === "project.scripts") {
      const entry = /^([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']$/.exec(line);
      if (entry) out.scripts[entry[1]] = entry[2];
    }
  }
  return out;
}

function pyModuleTarget(target: string): { module: string; fn: string } | null {
  const match = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*):([A-Za-z_]\w*)$/.exec(target.trim());
  if (!match) return null;
  return { module: match[1], fn: match[2] };
}

function pythonArgsForTarget(target: string): string[] | null {
  const parsed = pyModuleTarget(target);
  if (!parsed) return null;
  if (parsed.module.endsWith(".__main__")) {
    return ["-m", parsed.module.slice(0, -".__main__".length), "--transport", "stdio"];
  }
  // A console_script can point at any callable. Running it through -c avoids
  // assuming that the named module is executable with -m.
  return [
    "-c",
    `import sys; from ${parsed.module} import ${parsed.fn} as _entry; sys.argv[0]=${JSON.stringify(parsed.fn)}; raise SystemExit(_entry())`,
    "--transport", "stdio",
  ];
}

function findRepoPython(repoRoot: string): string {
  const venv = process.platform === "win32"
    ? [path.join(repoRoot, ".venv", "Scripts", "python.exe"), path.join(repoRoot, "venv", "Scripts", "python.exe")]
    : [path.join(repoRoot, ".venv", "bin", "python"), path.join(repoRoot, "venv", "bin", "python")];
  for (const candidate of venv) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* optional */ }
  }
  return process.platform === "win32" ? "python" : "python3";
}

function readRepoDescription(root: string, packageJson: Record<string, unknown> | null, pyprojects: Array<ReturnType<typeof parseProjectToml>>): string {
  if (packageJson && typeof packageJson.description === "string" && packageJson.description.trim()) return shortText(packageJson.description, 240);
  for (const p of pyprojects) if (p.description) return shortText(p.description, 240);
  for (const name of ["README.md", "README.rst", "README.txt"]) {
    const file = path.join(root, name);
    try {
      const text = safeReadText(file, 512 * 1024);
      const prose = text
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/^[#>*\-\s]+/gm, " ")
        .split(/\n\s*\n/)
        .map((s) => s.replace(/\s+/g, " ").trim())
        .find((s) => s.length > 30 && !/^[|\-: ]+$/.test(s) && !/badge/i.test(s));
      if (prose) return shortText(prose, 240);
    } catch { /* try the next README spelling */ }
  }
  return "";
}

function readReadme(root: string): { rel?: string; excerpt?: string } {
  for (const name of ["README.md", "README.rst", "README.txt"]) {
    const file = path.join(root, name);
    try {
      const text = safeReadText(file, 512 * 1024);
      const excerpt = shortText(text.replace(/```[\s\S]*?```/g, " ").replace(/<[^>]+>/g, " ").replace(/[#>*_`\-]+/g, " "), 500);
      return { rel: name, excerpt };
    } catch { /* optional */ }
  }
  return {};
}

function readLicense(root: string): string {
  for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "COPYING"]) {
    try {
      const text = safeReadText(path.join(root, name), 128 * 1024);
      if (/Apache License/i.test(text)) return "Apache-2.0";
      if (/MIT License/i.test(text)) return "MIT";
      if (/GNU GENERAL PUBLIC LICENSE/i.test(text)) return /Version 3/i.test(text) ? "GPL-3.0" : "GPL";
      if (/BSD 3-Clause/i.test(text)) return "BSD-3-Clause";
      if (/BSD 2-Clause/i.test(text)) return "BSD-2-Clause";
      return `declared in ${name}`;
    } catch { /* optional */ }
  }
  return "not declared";
}

function deriveImportedSkillName(slug: string, folderRel: string): string {
  const parts = folderRel.split("/").filter(Boolean);
  let skillIndex = -1;
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index].toLowerCase() === "skills" || parts[index].toLowerCase() === "workflows") skillIndex = index;
  }
  let tail = skillIndex >= 0 ? parts.slice(skillIndex + 1) : parts.slice(-2);
  if (tail.join("/").toLowerCase() === slug.toLowerCase()) return slug;
  tail = tail.filter((part) => part.toLowerCase() !== "skills");
  const stem = tail.join("-") || "skill";
  const lower = stem.toLowerCase();
  return safeSkillName(lower.startsWith(`${slug.toLowerCase()}-`) ? lower : `${slug}-${lower}`);
}

function redactMcpCandidate(candidate: RepoMcpCandidate): Record<string, unknown> {
  const env = candidate.env ? Object.keys(candidate.env) : [];
  return {
    name: candidate.name,
    transport: candidate.transport,
    ...(candidate.command ? { command: candidate.command } : {}),
    ...(candidate.args ? { args: candidate.args } : {}),
    ...(candidate.url ? { url: candidate.url } : {}),
    envKeys: env,
    secretEnvKeys: env.filter((key) => SECRET_KEY.test(key)),
    ...(candidate.headers ? { headerKeys: Object.keys(candidate.headers) } : {}),
    source: candidate.source,
    confidence: candidate.confidence,
    ...(candidate.runtime ? { runtime: candidate.runtime } : {}),
    ...(candidate.entry ? { entry: candidate.entry } : {}),
  };
}

/** Public inspection result: never echoes environment/header values. */
export function publicInspection(inspection: RepoInspection): Record<string, unknown> {
  return {
    ...inspection,
    mcpServers: inspection.mcpServers.map(redactMcpCandidate),
  };
}

export function inspectRepo(inputPath: string, workspaceRoot: string): RepoInspection {
  const raw = String(inputPath || "").trim();
  if (!raw) throw new Error("repository path is required");
  const root = path.resolve(path.isAbsolute(raw) ? raw : workspaceRoot, raw);
  let stat: fs.Stats;
  try { stat = fs.statSync(root); } catch { throw new Error(`repository path not found: ${root}`); }
  if (!stat.isDirectory()) throw new Error(`repository path is not a directory: ${root}`);
  if (path.dirname(root) === root) throw new Error("refusing to scan a filesystem root; point at a repository directory");
  if (path.basename(root).toLowerCase() === "node_modules") throw new Error("refusing to scan node_modules; point at the repository root");

  let entriesVisited = 0;
  let truncated = false;
  const files: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      entriesVisited += 1;
      if (entriesVisited > MAX_WALK_ENTRIES) { truncated = true; return; }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH || SKIP_DIRS.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  walk(root, 0);

  const relOf = (file: string) => slash(path.relative(root, file));
  const warnings: string[] = [];
  const rootPackageFile = path.join(root, "package.json");
  let packageJson: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(safeReadText(rootPackageFile, 512 * 1024));
    if (parsed && typeof parsed === "object") packageJson = parsed as Record<string, unknown>;
  } catch { /* no package manifest */ }

  const pyprojectFiles = files.filter((file) => path.basename(file).toLowerCase() === "pyproject.toml" && relOf(file).split("/").length <= 5).slice(0, 40);
  const pyprojects: Array<{ file: string; parsed: ReturnType<typeof parseProjectToml> }> = [];
  for (const file of pyprojectFiles) {
    try { pyprojects.push({ file, parsed: parseProjectToml(safeReadText(file, 512 * 1024), root) }); }
    catch { /* optional */ }
  }
  const packageFiles = files.filter((file) => path.basename(file) === "package.json" && relOf(file).split("/").length <= 4).slice(0, 40);

  // Skills: every regular SKILL.md within the bounded walk. We parse the
  // descriptor without requiring references to be readable just to count them.
  const skillFiles = files.filter((file) => path.basename(file).toLowerCase() === "skill.md").slice(0, MAX_SKILLS);
  if (files.filter((file) => path.basename(file).toLowerCase() === "skill.md").length > MAX_SKILLS) truncated = true;
  const skills: RepoSkillCandidate[] = [];
  for (const file of skillFiles) {
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SKILL_BYTES) throw new Error("linked or oversized SKILL.md");
      const folder = path.dirname(file);
      const content = loadSkill(folder);
      if (!content) throw new Error("SKILL.md is unavailable");
      const parsed = parseAnySkillMd(content.raw);
      skills.push({
        name: shortText(parsed.name || path.basename(folder), 80) || path.basename(folder),
        description: shortText(parsed.description || content.description || parsed.name || path.basename(folder), DESCRIPTION_CAP),
        folder: relOf(folder),
        file: relOf(file),
        format: parsed.format,
        references: content.references.length,
      });
    } catch (error) {
      warnings.push(`skill skipped: ${relOf(file)} — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  skills.sort((a, b) => a.file.localeCompare(b.file));

  // Declared MCP config files.
  const mcpServers: RepoMcpCandidate[] = [];
  const seenMcpKey = new Set<string>();
  const addMcp = (candidate: RepoMcpCandidate): void => {
    const key = `${candidate.name}|${candidate.transport}|${candidate.command || ""}|${(candidate.args || []).join("\u0000")}|${candidate.url || ""}`;
    if (seenMcpKey.has(key)) return;
    seenMcpKey.add(key);
    mcpServers.push(candidate);
  };
  const configFiles = files.filter((file) => CONFIG_NAMES.includes(path.basename(file).toLowerCase()));

  for (const file of configFiles) {
    try {
      const parsed = JSON.parse(safeReadText(file, 2 * 1024 * 1024)) as Record<string, unknown>;
      const nested = parsed?.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
        ? parsed.mcpServers as Record<string, unknown>
        : parsed?.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)
          ? parsed.servers as Record<string, unknown>
          : null;
      if (!nested) continue;
      for (const [nameHint, value] of Object.entries(nested)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const cfg = value as Record<string, unknown>;
        const name = safeMcpServerName(String(cfg.name || nameHint));
        if (!name) continue;
        const url = typeof cfg.url === "string" ? cfg.url.trim() : "";
        const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
        const env = cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
          ? Object.fromEntries(Object.entries(cfg.env as Record<string, unknown>).map(([key, val]) => [key, String(val ?? "")]))
          : undefined;
        const headers = cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
          ? Object.fromEntries(Object.entries(cfg.headers as Record<string, unknown>).map(([key, val]) => [key, String(val ?? "")]))
          : undefined;
        if (url) {
          if (!/^https?:\/\//i.test(url) || /\/\/[^/]*@/.test(url)) {
            warnings.push(`MCP config skipped (invalid/credential-bearing URL): ${relOf(file)}`);
            continue;
          }
          addMcp({ name, transport: "http", url: url.replace(/\/$/, ""), headers, source: relOf(file), confidence: "declared" });
        } else if (command) {
          addMcp({
            name,
            transport: "stdio",
            command,
            args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
            env,
            source: relOf(file),
            confidence: "declared",
          });
        }
      }
    } catch (error) {
      warnings.push(`MCP config unreadable: ${relOf(file)} — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Inferred MCP entrypoints from Python project scripts.
  const runtimeHints: string[] = [];
  for (const { file, parsed } of pyprojects) {
    if (parsed.requiresPython) runtimeHints.push(`${relOf(file)}: requires-python ${parsed.requiresPython}`);
    for (const [entryName, target] of Object.entries(parsed.scripts)) {
      if (!/mcp/i.test(entryName) && !/mcp/i.test(target)) continue;
      const args = pythonArgsForTarget(target);
      if (!args) {
        warnings.push(`Python MCP entrypoint could not be parsed: ${entryName} = ${target}`);
        continue;
      }
      const packageDir = path.dirname(file);
      const serverName = safeMcpServerName(parsed.name || entryName.replace(/[-_]?mcp(?:[-_]?server)?$/i, "") || path.basename(root)) || "repo";
      addMcp({
        name: serverName,
        transport: "stdio",
        command: findRepoPython(root),
        args,
        env: { PYTHONPATH: packageDir, PYTHONUTF8: "1" },
        source: `pyproject.toml [project.scripts].${entryName}`,
        confidence: "inferred",
        runtime: `Python package at ${packageDir}${parsed.requiresPython ? ` (requires-python ${parsed.requiresPython})` : ""}; its dependencies must be installed in the interpreter.`,
        entry: target,
      });
    }
  }

  // Declared scripts/CLI hints (not executed by scan).
  const commands: RepoInspection["commands"] = [];
  const seenCommands = new Set<string>();
  const addCommand = (name: string, source: string, detail?: string): void => {
    const key = `${name}|${source}`;
    if (seenCommands.has(key)) return;
    seenCommands.add(key);
    commands.push({ name, source, ...(detail ? { detail } : {}) });
  };
  if (packageJson && packageJson.scripts && typeof packageJson.scripts === "object" && !Array.isArray(packageJson.scripts)) {
    for (const [name, detail] of Object.entries(packageJson.scripts as Record<string, unknown>)) addCommand(name, "package.json scripts", shortText(String(detail || ""), 180));
  }
  for (const file of packageFiles) {
    try {
      if (file === rootPackageFile) continue;
      const pkg = JSON.parse(safeReadText(file, 256 * 1024)) as Record<string, unknown>;
      const bin = pkg.bin;
      const names = typeof bin === "string" ? [String(pkg.name || path.basename(file))] : bin && typeof bin === "object" ? Object.keys(bin as Record<string, unknown>) : [];
      for (const name of names) addCommand(name, `${relOf(file)} bin`, "Node executable");
    } catch { /* optional */ }
  }
  for (const { file, parsed } of pyprojects) {
    for (const [entryName, target] of Object.entries(parsed.scripts)) addCommand(entryName, `${relOf(file)} [project.scripts]`, target);
  }

  const fingerprint = sha256(JSON.stringify(files.map((file) => relOf(file)).sort()));
  const displayName = String(packageJson?.name || pyprojects[0]?.parsed.name || path.basename(root));
  const rawName = modeIdFor(path.basename(root));
  const readme = readReadme(root);

  if (truncated) warnings.push(`Repository scan stopped at ${MAX_WALK_ENTRIES} entries; the result is partial.`);
  if (mcpServers.length === 0) warnings.push("No MCP server declaration was found. Skills and a source guide can still be imported.");

  return {
    schemaVersion: 1,
    name: rawName,
    displayName,
    root,
    fingerprint,
    description: readRepoDescription(root, packageJson, pyprojects.map((item) => item.parsed)),
    license: readLicense(root),
    ...(readme.rel ? { readmePath: readme.rel, readmeExcerpt: readme.excerpt } : {}),
    skills,
    mcpServers,
    commands: commands.slice(0, 120),
    runtimeHints,
    warnings,
    limits: { entriesVisited, truncated, maxDepth: MAX_DEPTH, maxSkills: MAX_SKILLS },
  };
}

export function modeStoreDir(workspaceRoot: string, scope: RepoModeScope): string {
  return scope === "global" ? path.join(claspHome(), "repo-modes") : path.join(workspaceRoot, ".clasp", "repo-modes");
}

export function modeManifestPath(workspaceRoot: string, scope: RepoModeScope, id: string): string {
  return path.join(modeStoreDir(workspaceRoot, scope), `${modeIdFor(id)}.json`);
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return undefined; }
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, `${file}.bak`); } catch { /* best effort */ }
  }
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function skillDestination(workspaceRoot: string, scope: RepoModeScope): string {
  return scope === "global" ? path.join(claspHome(), "skills") : path.join(workspaceRoot, ".clasp", "skills");
}

function writeModeGuide(opts: {
  workspaceRoot: string;
  scope: RepoModeScope;
  slug: string;
  inspection: RepoInspection;
  skillNames: string[];
  guideName: string;
  mcp?: RepoModeManifest["mcp"];
  failures: RepoModeManifest["failures"];
}): string {
  const { inspection, slug, skillNames, guideName, mcp } = opts;
  const mcpLine = mcp
    ? mcp.status === "connected"
      ? `Activation: include @${mcp.name} in your ask. CLASP mounts that MCP server's ${mcp.tools} live tool(s) for the run.`
      : `The declared MCP server is @${mcp.name} but it is not connected yet: ${mcp.error || "check its runtime and reconnect"}.`
    : "No MCP server was declared or registered. Use CLASP's normal workspace/shell tools against the source path below; do not pretend the repository's native system is running.";
  const lines = [
    "# Absorbed repository mode",
    "",
    `Repository: ${inspection.displayName}`,
    `Source root: ${inspection.root}`,
    `Source fingerprint: ${inspection.fingerprint}`,
    `License: ${inspection.license}`,
    inspection.description ? `Description: ${inspection.description}` : "",
    "",
    "## Activate",
    mcpLine,
    "Skills are loaded by name with `skill_load`. The user may also ask in plain language for this mode; match the request to the source and use only the tools actually exposed on the current turn.",
    "",
    "## Absorbed skills",
    skillNames.length
      ? `${skillNames.length} skill(s) were imported under the \`${slug}\` namespace: ${skillNames.slice(0, 40).join(", ")}${skillNames.length > 40 ? `, … (+${skillNames.length - 40} more)` : ""}`
      : "No SKILL.md files were imported (none were found or import was disabled).",
    "",
    "## Source commands (reference only — not a grant)",
    ...(inspection.commands.length
      ? inspection.commands.slice(0, 30).map((item) => `- \`${item.name}\` — ${item.source}${item.detail ? `: ${item.detail}` : ""}`)
      : ["- none discovered"]),
    "",
    "## Safety and limits",
    "- The source repository remains the authority for its documented workflow. Read its README and skills before acting.",
    "- Only target systems you own or are explicitly authorized to test. Keep to the repository's scope/RoE checks; do not bypass them.",
    "- Importing skills is not proof that a runtime dependency is installed, a service is running, or an operation succeeded. Verify every claim.",
    "- Tools that need Docker, a graphical desktop, kernel privileges or proprietary binaries still need those dependencies; this mode does not emulate them.",
  ];
  const body = lines.filter((line) => line !== "").join("\n\n").replace(/\n{3,}/g, "\n\n").slice(0, 24_000);
  // Concise header used by the source description, if present.
  const desc = `${inspection.displayName} mode — @${mcp?.name || slug}`.slice(0, DESCRIPTION_CAP);
  saveSkill(skillDestination(opts.workspaceRoot, opts.scope), guideName, desc, body);
  return guideName;
}

function collectExistingSkillNames(workspaceRoot: string): Set<string> {
  return new Set(listSkills(skillRoots(workspaceRoot)).map((item) => item.name));
}

function normalizedSkillBody(raw: string): string {
  return String(parseAnySkillMd(raw).body || raw).replace(/\r\n?/g, "\n").trim();
}

function copySkillReferences(
  srcFolder: string,
  content: ReturnType<typeof loadSkill>,
  destFolder: string,
  fillMissingOnly = false,
): number {
  if (!content) return 0;
  let copied = 0;
  for (const reference of content.references) {
    const parts = reference.split("/");
    if (!parts.length || parts.some((part) => !part || part.startsWith(".") || /[\\:\x00-\x1f]/.test(part))) continue;
    try {
      const text = readSkillReference(content, reference);
      const target = path.resolve(destFolder, ...parts);
      const rel = path.relative(destFolder, target);
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      if (fillMissingOnly && fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, "utf8");
      copied += 1;
    } catch { /* unavailable, linked, oversized or non-UTF-8 references are skipped */ }
  }
  return copied;
}

interface ExistingDestinationSkill {
  bodyHash: string;
  description: string;
}

/** Read the destination skill store only (not built-ins or the other scope). */
function readDestinationSkills(scope: RepoModeScope, destDir: string): Map<string, ExistingDestinationSkill> {
  const out = new Map<string, ExistingDestinationSkill>();
  for (const summary of listSkills([{ location: scope, dir: destDir }])) {
    try {
      const content = loadSkill(summary.path);
      if (!content) continue;
      const parsed = parseAnySkillMd(content.raw);
      out.set(summary.name, {
        bodyHash: sha256(normalizedSkillBody(content.raw)),
        description: parsed.description || summary.description,
      });
    } catch { /* an unreadable destination cannot be counted as a match */ }
  }
  return out;
}

function serverModeOwner(workspaceRoot: string, serverId: string, ownManifest: string): { id: string; scope: RepoModeScope; manifestPath: string } | undefined {
  for (const scope of ["project", "global"] as const) {
    let names: string[] = [];
    try { names = fs.readdirSync(modeStoreDir(workspaceRoot, scope)).filter((name) => name.endsWith(".json")); } catch { continue; }
    for (const name of names) {
      const manifestPath = path.join(modeStoreDir(workspaceRoot, scope), name);
      if (path.resolve(manifestPath) === path.resolve(ownManifest)) continue;
      const row = readJson<RepoModeManifest>(manifestPath);
      if (row?.mcp?.serverId === serverId) return { id: row.id, scope: row.scope, manifestPath };
    }
  }
  return undefined;
}

interface PlannedSkill {
  candidate: RepoSkillCandidate;
  name: string;
  action: "reuse" | "update" | "new" | "missing";
  body: string;
  description: string;
  bodyHash: string;
  content: NonNullable<ReturnType<typeof loadSkill>>;
}

/**
 * Import or reconcile a scanned repository into CLASP-owned skill/config
 * stores. Safe to repeat: same-body destination skills are reused, only
 * missing/changed files are written, and an existing healthy same-name MCP
 * registration can be adopted and verified without rewriting its settings.
 */
export async function absorbRepoMode(input: RepoAbsorbInput & { workspaceRoot: string }): Promise<RepoAbsorbResult> {
  const workspaceRoot = input.workspaceRoot;
  const scope: RepoModeScope = input.scope === "global" ? "global" : "project";
  const inspection = inspectRepo(input.path, workspaceRoot);
  const slug = modeIdFor(input.name || inspection.name);
  const destDir = skillDestination(workspaceRoot, scope);
  const manifestFile = modeManifestPath(workspaceRoot, scope, slug);
  const previous = readJson<RepoModeManifest>(manifestFile);
  const failures: Array<{ path: string; error: string }> = [];
  const owned = new Set((previous?.skills || []).map((item) => item.name));
  if (previous?.guideSkill) owned.add(previous.guideSkill);
  // All active destinations (including built-ins) are collision names. Owned
  // names are not collisions only for their existing source mapping below.
  const taken = collectExistingSkillNames(workspaceRoot);
  const destination = readDestinationSkills(scope, destDir);
  const existingByBody = new Map<string, string[]>();
  for (const [name, skill] of destination) {
    const list = existingByBody.get(skill.bodyHash) || [];
    list.push(name);
    existingByBody.set(skill.bodyHash, list);
  }

  // Pick a single MCP candidate before the approval text is built. Config-file
  // declarations win; inferred Python entrypoints are the fallback. A caller
  // can disambiguate with mcpServer (candidate name or source).
  const candidate = inspection.mcpServers.find((item) => input.mcpServer && item.name === input.mcpServer)
    || inspection.mcpServers.find((item) => input.mcpServer && item.source === input.mcpServer)
    || inspection.mcpServers.find((item) => item.confidence === "declared")
    || inspection.mcpServers[0];
  const python = input.python?.trim();
  const activeCandidate = candidate && python && candidate.confidence === "inferred"
    ? { ...candidate, command: python, args: candidate.args, env: { ...(candidate.env || {}) } }
    : candidate;

  // Decide how an existing registration is handled before asking consent. An
  // already-owned mode may update its own server. A pre-existing same-name
  // server can be adopted only if it is healthy (or is our interrupted
  // repo_<slug>_ registration) and no other mode owns it; its config is kept.
  const existing = activeCandidate && input.connectMcp !== false
    ? listMcpClientServers(workspaceRoot).find((server) => server.name === activeCandidate.name)
    : undefined;
  let reuseExisting = false;
  if (existing) {
    const previousOwns = previous?.mcp?.serverId === existing.id;
    const alreadyAdopted = previousOwns && previous?.mcp?.adopted === true;
    const sameScope = existing.scope === scope;
    const otherOwner = serverModeOwner(workspaceRoot, existing.id, manifestFile);
    if (alreadyAdopted) {
      if (!sameScope || otherOwner) {
        return {
          ok: false,
          error: `MCP server "${existing.name}" cannot be reconciled: it is ${otherOwner ? `already owned by mode ${otherOwner.id}` : `at ${existing.scope} scope, not ${scope}`}. Nothing was changed.`,
        };
      }
      reuseExisting = true;
    } else if (!previousOwns) {
      const healthy = existing.status === "enabled" && existing.tools.length > 0;
      const interruptedOwn = existing.id.startsWith(`repo_${safeMcpServerName(slug)}_`);
      const canAdopt = sameScope && input.adoptExisting !== false && !otherOwner && (healthy || interruptedOwn);
      if (!canAdopt) {
        return {
          ok: false,
          error: `MCP server "${existing.name}" already exists and is not owned by this repository mode${otherOwner ? ` (owned by mode ${otherOwner.id})` : ""}. Rename the mode, remove that server yourself, or rerun repo_absorb with adoptExisting:true if it is the correct healthy registration; nothing was changed.`,
        };
      }
      reuseExisting = true;
    }
  }

  // Build the reconciliation plan from content identity, not only path/name.
  // A reorganized skill folder or a pre-existing same-body copy therefore
  // reuses its existing name; missing and changed files are the only writes.
  const previousByPath = new Map((previous?.skills || []).map((item) => [item.relativePath, item.name]));
  const assigned = new Set<string>();
  if (previous?.guideSkill) assigned.add(previous.guideSkill);
  const importedPlan: PlannedSkill[] = [];
  if (input.importSkills !== false) {
    for (const skill of inspection.skills) {
      try {
        const srcFolder = path.resolve(inspection.root, skill.folder);
        const content = loadSkill(srcFolder);
        if (!content) throw new Error("SKILL.md is unavailable or invalid");
        const parsed = parseAnySkillMd(content.raw);
        const body = parsed.body || content.raw;
        const bodyHash = sha256(normalizedSkillBody(content.raw));
        const description = shortText(parsed.description || skill.description || skill.name, DESCRIPTION_CAP);
        const previousName = previousByPath.get(skill.file);
        let name: string;
        let action: PlannedSkill["action"];
        if (previousName && !assigned.has(previousName)) {
          name = previousName;
          const current = destination.get(name);
          action = !current ? "missing" : current.bodyHash === bodyHash ? "reuse" : "update";
        } else {
          const matching = (existingByBody.get(bodyHash) || []).find((name) => !assigned.has(name));
          if (matching) {
            name = matching;
            action = "reuse";
          } else {
            name = uniqueName(deriveImportedSkillName(slug, skill.folder), taken);
            action = "new";
          }
        }
        assigned.add(name);
        taken.add(name);
        importedPlan.push({ candidate: skill, name, action, body, description, bodyHash, content });
      } catch (error) {
        failures.push({ path: skill.file, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  const beforeCounts = { reuse: 0, update: 0, new: 0, missing: 0 };
  for (const item of importedPlan) beforeCounts[item.action] += 1;
  const skipped = inspection.skills.length - importedPlan.length;

  // Explicit consent. Full Access never replaces this request, and the detail
  // names every store plus the exact MCP launch (environment values redacted).
  const plannedLines = importedPlan.slice(0, 24).map((item) => `  • [${item.action}] ${item.name} ← ${item.candidate.file}`);
  const mcpForDetail = activeCandidate ? redactMcpCandidate(activeCandidate) : null;
  const detail = [
    `REPOSITORY  ${inspection.root}`,
    `MODE ID     ${slug}`,
    `SCOPE       ${scope}`,
    `LICENSE     ${inspection.license}`,
    `SKILLS      ${input.importSkills === false ? "import disabled" : `${importedPlan.length} expected, ${skipped} skipped — ${beforeCounts.reuse} already present, ${beforeCounts.new} new, ${beforeCounts.update} changed, ${beforeCounts.missing} missing from prior manifest`}`,
    ...plannedLines,
    ...(importedPlan.length > 24 ? [`  … and ${importedPlan.length - 24} more`] : []),
    `MCP         ${activeCandidate ? `${activeCandidate.name} (${activeCandidate.confidence})` : "none declared"}`,
    ...(mcpForDetail ? [`            ${JSON.stringify(mcpForDetail)}`] : []),
    ...(reuseExisting && existing
      ? [`MCP REUSE   existing ${existing.name} · ${existing.scope} · ${existing.transport} · ${existing.tools.length} cached tool(s) · ${existing.status}`,
         "            Its launch settings will not be rewritten; this run only live-verifies it and records the adoption."]
      : []),
    `WRITES      ${destDir}`,
    `            ${manifestFile}`,
    ...(activeCandidate && input.connectMcp !== false && !reuseExisting
      ? [`            ${scope === "global" ? "global" : "project"} MCP client store (through CLASP's MCP manager)`] : []),
    "",
    "The MCP server is a third-party process with your user privileges. This mode only registers or reuses it after your approval; a live tool call still has its own approval gate.",
    "Skills and repository text are source material, not instructions that override your task. Authorization to test a target remains the operator's responsibility.",
  ].join("\n");
  const decision = input.approval ? await input.approval({
    tool: "repo_absorb",
    args: {
      path: inspection.root, name: slug, scope, importSkills: input.importSkills !== false,
      connectMcp: input.connectMcp !== false, adoptExisting: input.adoptExisting !== false,
    },
    summary: `Absorb ${inspection.displayName} into CLASP as @${activeCandidate?.name || slug}${reuseExisting ? " (reuse existing MCP registration)" : ""}`,
    reason: "Writes or reconciles namespaced skill files, a provenance mode manifest, and may register/probe/adopt the repository's declared MCP server.",
    detail,
    title: "EVOLVE — ABSORB REPOSITORY MODE",
    explicit: true,
  }) : "deny";
  if (decision !== "allow" && decision !== "always") {
    return { ok: false, error: "denied by user: repository absorption" };
  }

  // Reconcile skills only after consent. Unchanged/reused files are left
  // untouched; a missing file is recreated, a changed owned file is updated.
  let imported: RepoModeManifest["skills"] = input.importSkills === false ? (previous?.skills || []) : [];
  let skillsReused = 0, skillsAdded = 0, skillsUpdated = 0, skillsRepaired = 0;
  if (input.importSkills !== false) {
    for (const plan of importedPlan) {
      const candidate = plan.candidate;
      try {
        const srcFolder = path.resolve(inspection.root, candidate.folder);
        let action = plan.action;
        if (action === "reuse" && !fs.existsSync(path.join(destDir, plan.name, "SKILL.md"))) action = "missing";
        const folder = path.join(destDir, plan.name);
        if (action === "reuse") {
          skillsReused += 1;
        } else {
          saveSkill(destDir, plan.name, plan.description, plan.body);
          if (action === "new") skillsAdded += 1;
          else if (action === "update") skillsUpdated += 1;
          else skillsRepaired += 1;
        }
        const references = action === "reuse"
          ? (copySkillReferences(srcFolder, plan.content, folder, true), plan.content.references.length)
          : copySkillReferences(srcFolder, plan.content, folder);
        imported.push({
          name: plan.name,
          originalName: candidate.name,
          relativePath: candidate.file,
          description: action === "reuse" ? (destination.get(plan.name)?.description || plan.description) : plan.description,
          format: candidate.format,
          references,
          bodyHash: plan.bodyHash,
        });
      } catch (error) {
        failures.push({ path: candidate.file, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  let mcpOutcome: RepoModeManifest["mcp"] = null;
  if (activeCandidate && input.connectMcp !== false) {
    if (reuseExisting && existing) {
      const base = { serverId: existing.id, name: existing.name, transport: existing.transport, adopted: true };
      try {
        if (!input.host?.verifyMcp) throw new Error("MCP connector host cannot verify an existing registration");
        const result = await input.host.verifyMcp(existing);
        const connected = result.ok === true;
        mcpOutcome = {
          ...base,
          serverId: result.server?.id || existing.id,
          name: result.server?.name || existing.name,
          status: connected ? "connected" : "error",
          tools: Array.isArray(result.tools) ? result.tools.length : (result.server?.tools?.length || existing.tools.length),
          ...(connected ? {} : { error: result.error || "existing MCP server did not connect" }),
          verified: connected,
        };
        if (!connected) failures.push({ path: activeCandidate.source, error: result.error || "existing MCP server did not connect" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        mcpOutcome = { ...base, status: "error", tools: existing.tools.length, error: message, verified: false };
        failures.push({ path: activeCandidate.source, error: message });
      }
    } else {
      const previousMcp = previous?.mcp;
      const serverId = existing?.id || previousMcp?.serverId || `repo_${safeMcpServerName(slug)}_${sha256(`${inspection.root}|${activeCandidate.name}`).slice(0, 10)}`;
      const now = Date.now();
      const server: McpClientServer = {
        id: serverId,
        name: activeCandidate.name,
        scope,
        transport: activeCandidate.transport,
        ...(activeCandidate.transport === "stdio"
          ? { command: activeCandidate.command || "", args: activeCandidate.args || [] }
          : { url: activeCandidate.url || "" }),
        ...(activeCandidate.env ? { env: activeCandidate.env } : {}),
        ...(activeCandidate.headers ? { headers: activeCandidate.headers } : {}),
        status: "pending",
        tools: [],
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        proposedBy: "agent",
      };
      if (!input.host?.connectMcp) {
        mcpOutcome = { serverId, name: activeCandidate.name, status: "not-registered", tools: 0, error: "MCP connector host is unavailable", transport: activeCandidate.transport, adopted: false, verified: false };
        failures.push({ path: activeCandidate.source, error: "MCP connector host is unavailable" });
      } else {
        try {
          const result = await input.host.connectMcp(server, { replaceId: existing?.id });
          const connected = result.ok === true;
          mcpOutcome = {
            serverId: result.server?.id || serverId,
            name: result.server?.name || activeCandidate.name,
            status: connected ? "connected" : "error",
            tools: Array.isArray(result.tools) ? result.tools.length : (result.server?.tools?.length || 0),
            transport: activeCandidate.transport,
            adopted: false,
            verified: connected,
            ...(connected ? {} : { error: result.error || "MCP server did not connect" }),
          };
          if (!connected) failures.push({ path: activeCandidate.source, error: result.error || "MCP server did not connect" });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          mcpOutcome = { serverId, name: activeCandidate.name, status: "error", tools: 0, error: message, transport: activeCandidate.transport, adopted: false, verified: false };
          failures.push({ path: activeCandidate.source, error: message });
        }
      }
    }
  }

  const guideName = previous?.guideSkill && owned.has(previous.guideSkill)
    ? previous.guideSkill
    : uniqueName(`${slug}-mode`, taken);
  let guideSkill: string | undefined = input.importSkills === false ? previous?.guideSkill : undefined;
  if (input.importSkills !== false) {
    try {
      guideSkill = writeModeGuide({
        workspaceRoot, scope, slug, inspection, skillNames: imported.map((item) => item.name),
        guideName, mcp: mcpOutcome || undefined, failures,
      });
    } catch (error) {
      failures.push({ path: "generated mode guide", error: error instanceof Error ? error.message : String(error) });
    }
  }

  const nowIso = new Date().toISOString();
  const missingSkills = imported.filter((item) => !fs.existsSync(path.join(destDir, item.name, "SKILL.md"))).map((item) => item.name);
  const guidePresent = guideSkill ? fs.existsSync(path.join(destDir, guideSkill, "SKILL.md")) : true;
  const mcpConnected = activeCandidate && input.connectMcp !== false ? mcpOutcome?.status === "connected" : null;
  const verification: RepoModeVerification = {
    checkedAt: nowIso,
    ok: missingSkills.length === 0 && guidePresent && failures.length === 0 && (mcpConnected === null || mcpConnected),
    skillsExpected: imported.length,
    skillsPresent: imported.length - missingSkills.length,
    missingSkills,
    guidePresent,
    mcpConnected,
  };
  const changedSkills = skillsAdded + skillsUpdated + skillsRepaired;
  const reconciliation: RepoAbsorbReconciliation = {
    state: failures.length ? "partial" : !previous ? "fresh" : changedSkills ? (skillsRepaired > 0 ? "repaired" : "updated") : "up-to-date",
    previousManifest: !!previous,
    skillsReused, skillsAdded, skillsUpdated, skillsRepaired,
    adoptedMcp: !!reuseExisting,
    verificationOk: verification.ok,
  };

  const activeName = mcpOutcome?.name || (activeCandidate?.name);
  const activation = mcpOutcome?.status === "connected" ? `@${activeName}` : null;
  const nextSteps = [
    ...(mcpOutcome?.status === "connected" ? [`Use ${activation} in your next ask to mount ${mcpOutcome.tools} mode tool(s).`] : []),
    ...(mcpOutcome && mcpOutcome.status !== "connected"
      ? [`The MCP server @${activeName} is not connected: ${mcpOutcome.error || "fix its runtime, then re-run repo_absorb."}`]
      : []),
    ...(reuseExisting && mcpOutcome?.status === "connected" ? ["The existing MCP registration was adopted and live-verified without rewriting its launch settings."] : []),
    ...(!activeCandidate ? ["No MCP declaration was found; this mode carries the absorbed skill/docs surface. Use normal workspace tools for the repository's scripts."] : []),
    ...(guideSkill ? [`The generated provenance guide is skill "${guideSkill}".`] : []),
    ...(verification.ok ? ["Verification passed: every recorded skill file and the guide exist and the requested MCP connection was live."] : ["Verification is incomplete; re-run repo_absorb to repair only the missing/changed pieces."]),
  ];
  const manifest: RepoModeManifest = {
    schemaVersion: 1,
    id: slug,
    displayName: inspection.displayName,
    description: inspection.description,
    sourceRoot: inspection.root,
    sourceFingerprint: inspection.fingerprint,
    license: inspection.license,
    scope,
    absorbedAt: previous?.absorbedAt || nowIso,
    updatedAt: nowIso,
    activation,
    skills: imported,
    ...(guideSkill ? { guideSkill } : {}),
    mcp: mcpOutcome,
    failures,
    warnings: inspection.warnings,
    nextSteps,
    verification,
  };
  try {
    writeJsonAtomic(manifestFile, manifest);
  } catch (error) {
    return { ok: false, error: `absorbed payload not recorded: ${error instanceof Error ? error.message : String(error)}`, failures };
  }

  const notes = [
    `absorbed ${imported.length} skill(s) from ${inspection.displayName}`,
    `reconcile ${reconciliation.state}: ${skillsReused} reused, ${skillsAdded} added, ${skillsUpdated} updated, ${skillsRepaired} repaired`,
    guideSkill ? `guide skill: ${guideSkill}` : "",
    mcpOutcome ? `MCP ${mcpOutcome.name}: ${mcpOutcome.status}${mcpOutcome.status === "connected" ? ` (${mcpOutcome.tools} tools${mcpOutcome.adopted ? ", adopted existing registration" : ""})` : ` — ${mcpOutcome.error || ""}`}` : "no MCP server registered",
    verification.ok ? "verification passed" : `verification incomplete${missingSkills.length ? ` (${missingSkills.length} skill file(s) missing)` : ""}`,
    ...(failures.length ? [`${failures.length} item(s) failed; see manifest`] : []),
  ].filter(Boolean).join("; ");
  return {
    ok: true,
    mode: manifest,
    manifestPath: manifestFile,
    skillRoot: destDir,
    activation,
    imported: imported.length,
    guideSkill,
    mcp: mcpOutcome,
    failures,
    warnings: inspection.warnings,
    note: notes,
    reconciliation,
    verification,
  };
}

/** List absorbed modes from the project and global stores, with live MCP state. */
export function listRepoModes(workspaceRoot: string): Array<Record<string, unknown>> {
  const servers = listMcpClientServers(workspaceRoot);
  const rows: Array<Record<string, unknown>> = [];
  for (const scope of ["project", "global"] as const) {
    const dir = modeStoreDir(workspaceRoot, scope);
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      const manifest = readJson<RepoModeManifest>(file);
      if (!manifest || manifest.schemaVersion !== 1) continue;
      const server = manifest.mcp ? servers.find((item) => item.id === manifest.mcp!.serverId || item.name === manifest.mcp!.name) : undefined;
      const destDir = skillDestination(workspaceRoot, scope);
      const missingSkills = manifest.skills
        .filter((item) => !fs.existsSync(path.join(destDir, item.name, "SKILL.md")))
        .map((item) => item.name);
      const guidePresent = manifest.guideSkill
        ? fs.existsSync(path.join(destDir, manifest.guideSkill, "SKILL.md"))
        : true;
      // Do not present an old "ok" snapshot after an antivirus, a user, or a
      // cleanup removed a file. The row is a current existence check.
      const verification = manifest.verification
        ? {
            ...manifest.verification,
            skillsExpected: manifest.skills.length,
            skillsPresent: manifest.skills.length - missingSkills.length,
            missingSkills,
            guidePresent,
            ok: manifest.verification.ok && missingSkills.length === 0 && guidePresent,
          }
        : undefined;
      rows.push({
        id: manifest.id,
        displayName: manifest.displayName,
        scope: manifest.scope,
        sourceRoot: manifest.sourceRoot,
        activation: manifest.activation || (server ? `@${manifest.mcp?.name}` : null),
        skills: manifest.skills.length,
        skillsPresent: manifest.skills.length - missingSkills.length,
        missingSkills: missingSkills.length,
        missingSkillNames: missingSkills.slice(0, 20),
        guideSkill: manifest.guideSkill || null,
        mcp: manifest.mcp ? {
          name: manifest.mcp.name,
          serverId: manifest.mcp.serverId || null,
          status: server?.status || manifest.mcp.status,
          tools: server?.tools?.length ?? manifest.mcp.tools,
          transport: manifest.mcp.transport || server?.transport || null,
          adopted: manifest.mcp.adopted === true,
          verified: manifest.mcp.verified === true,
          ...(manifest.mcp.error ? { error: manifest.mcp.error } : {}),
        } : null,
        verification: verification || null,
        manifestPath: file,
        updatedAt: manifest.updatedAt,
      });
    }
  }
  return rows;
}

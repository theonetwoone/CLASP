// Environment probe — a compact snapshot of the machine and project the
// agent is working in. Best-effort and NEVER throws: every probe is guarded
// with a short timeout, and whatever fails is simply omitted.
//
// Measured: the first compile in a process paid ~900 ms almost entirely in this
// file — `execSync("npm --version")` plus seven `tool --version` spawns, serial.
// The two halves have different lifetimes, so they are cached differently:
//
//   · machine/toolchain facts (OS, RAM, CPUs, shell, tool versions) change when
//     software is installed, not while a project is open → disk-cached with a TTL
//     so the *next run* does not pay for them again;
//   · project facts (kind, .git presence, top-level listing) change as the user
//     works → always recomputed, because a cached "git: none" after `git init`
//     would be a lie the model then plans around.

import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defaultWorkspacePathPolicy } from "../workspace/path-policy";
import { augmentedToolchainPath, toolchainPathDirs } from "../toolchain-path";

const PROBE_TIMEOUT_MS = 3000;
const TOP_LEVEL_CAP = 40;
const PATH_TOOLS = [
  "git",
  "python",
  "python3",
  "rg",
  "pnpm",
  "yarn",
  "docker",
  "make",
  "cargo",
  "rustc",
  "dotnet",
  "go",
  "java",
  "mvn",
  "gradle",
  "bun",
  "deno",
  "uv",
  "ffmpeg",
];
/** Machine/toolchain facts are reused across runs for this long. */
const STABLE_TTL_MS = 30 * 60 * 1000;
const STABLE_CACHE_FILE = ".clasp/environment-probe.json";

const cache = new Map<string, string>();
/**
 * In-memory machine facts, keyed by the validity key rather than by root: the facts
 * are per-machine, but a process that touches two projects must still write each
 * project's cache file (found by the full suite: the second project read the first
 * project's in-memory value and never wrote its own cache).
 */
let stableCache: { key: string; text: string } | null = null;

/** Drop cached ENVIRONMENT for a root (or all) after project/git changes. */
export function clearEnvironmentProbeCache(root?: string): void {
  if (!root) {
    cache.clear();
    return;
  }
  cache.delete(path.resolve(root));
}

/**
 * Is this executable on PATH? A miss must not spawn a process: on Windows every
 * `execSync` goes through cmd.exe, so probing seven tools that are often absent
 * cost more than the tools that are present.
 */
export function resolveOnPath(name: string): string | null {
  const dirs = [
    ...(augmentedToolchainPath(process.env.PATH) || "").split(path.delimiter),
    ...toolchainPathDirs(),
  ].filter(Boolean);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

function stableCachePath(root: string): string {
  return path.join(root, STABLE_CACHE_FILE);
}

/**
 * Validity key for the cached machine facts. The probe depends on PATH (which tools
 * exist) and on the runtime version, so a cached answer produced under a different
 * PATH must not be reused — a run launched without PATH would otherwise pin "npm
 * unavailable" for the next half hour.
 */
function stableCacheKey(): string {
  return [
    // Bump when the probed tool set changes. A stale on-disk environment can
    // otherwise keep saying "cargo unavailable" after the toolchain probe itself
    // learned to find the user's .cargo/bin.
    "env-probe-v2",
    process.platform,
    process.version,
    process.env.PATH || "",
    process.env.PATHEXT || "",
    toolchainPathDirs().join(";"),
  ].join("\u0000");
}

function readStableCache(root: string, key: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(stableCachePath(root), "utf8")) as { at?: number; key?: string; text?: string };
    const fresh = typeof raw.at === "number" && Date.now() - raw.at < STABLE_TTL_MS;
    if (fresh && raw.key === key && typeof raw.text === "string" && raw.text) return raw.text;
  } catch {
    /* no usable cache */
  }
  return null;
}

function writeStableCache(root: string, text: string, key: string): void {
  try {
    const file = stableCachePath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ at: Date.now(), key, text })}\n`, "utf8");
  } catch {
    /* cache is an optimisation; the probe result is already computed */
  }
}

/** Calendar truth for relative-date reasoning. Kept outside the environment
 *  cache so a long-lived desktop process does not stay on yesterday. */
export function runtimeDateContext(now: Date = new Date(), useOffset = false): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  // A named time zone can seed an unrelated client's location in a creative brief.
  const minutes = -now.getTimezoneOffset();
  const timezone = useOffset
    ? "UTC" + (minutes < 0 ? "-" : "+") + String(Math.floor(Math.abs(minutes) / 60)).padStart(2, "0") +
      ":" + String(Math.abs(minutes) % 60).padStart(2, "0")
    : Intl.DateTimeFormat().resolvedOptions().timeZone || "local timezone";
  return `Runtime date: ${yyyy}-${mm}-${dd} (${timezone})`;
}

function probe(cmd: string): string | null {
  try {
    const out = execSync(cmd, {
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: (() => {
        const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") || "PATH";
        return { ...process.env, [pathKey]: augmentedToolchainPath(process.env[pathKey]) };
      })(),
    })
      .toString()
      .trim();
    return out.split("\n")[0]?.trim() || null;
  } catch {
    return null;
  }
}

function projectKind(root: string): string {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  const node = has("package.json");
  const python = has("pyproject.toml") || has("setup.py");
  if (node && python) return "mixed (package.json + pyproject.toml)";
  if (node) return "node (package.json)";
  if (python) return "python (pyproject.toml)";
  return "unknown";
}

function topLevelListing(root: string): string {
  try {
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => !defaultWorkspacePathPolicy.isExcluded(root, path.join(root, e.name)))
      .slice(0, TOP_LEVEL_CAP)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return entries.join("  ");
  } catch {
    return "";
  }
}

/**
 * Machine and toolchain facts: cached (memory + disk) because installing software is
 * what changes them, not a new run.
 */
function stableEnvironment(root: string): string {
  const key = stableCacheKey();
  if (stableCache && stableCache.key === key) {
    // Same machine and same PATH: reuse the facts, and make sure THIS project has its
    // own cache file so the next process starts warm too.
    writeStableCache(root, stableCache.text, key);
    return stableCache.text;
  }
  const fromDisk = readStableCache(root, key);
  if (fromDisk !== null) {
    stableCache = { key, text: fromDisk };
    return fromDisk;
  }
  const lines: string[] = [];
  try {
    const isWin = process.platform === "win32";
    const shellBinary = isWin
      ? process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe"
      : process.env.SHELL || "/bin/sh";
    const ramGb = Math.round(os.totalmem() / 1024 ** 3);
    lines.push(
      `OS: ${os.platform()} ${os.release()} (${os.arch()}) · shell binary: ${shellBinary} · ` +
        `RAM: ${ramGb}GB · CPUs: ${os.cpus().length}`,
    );
    const versions = [`node ${process.version}`];
    const npm = probe("npm --version");
    versions.push(npm ? `npm ${npm}` : "npm unavailable");
    lines.push(versions.join(" · "));

    const absent: string[] = [];
    const tools = PATH_TOOLS.map((tool) => {
      if (!resolveOnPath(tool)) {
        absent.push(tool);
        return null;
      }
      const version = probe(`${tool} --version`);
      return version ? `${tool} (${version.length > 40 ? version.slice(0, 40) : version})` : `${tool} (present)`;
    }).filter((entry): entry is string => !!entry);
    lines.push(`tools on PATH: ${tools.length ? tools.join(", ") : "none detected"}`);
    if (absent.length) lines.push(`not on PATH: ${absent.join(", ")}`);
  } catch {
    // Never throws — a partial block is still useful.
  }
  const text = lines.join("\n");
  stableCache = { key, text };
  writeStableCache(root, text, key);
  return text;
}

/**
 * The shell dialect line belongs with the machine facts, but it is free to compute,
 * so it stays out of the cached blob and keeps the prose current across versions.
 */
function shellDialectLine(): string {
  const isWin = process.platform === "win32";
  return isWin
    ? "Shell dialect: run_command uses cmd.exe /c (NOT PowerShell). Use cmd syntax (dir, findstr, &&). " +
        'Only use PowerShell via powershell -NoProfile -Command "...". Never treat GUI apps as the shell.'
    : "Shell dialect: run_command uses sh -c. Use POSIX shell syntax.";
}

/** Probe the environment for a project root; returns a compact block. */
export function probeEnvironment(root: string, useOffset = false): string {
  const date = runtimeDateContext(new Date(), useOffset);
  const key = path.resolve(root);
  const cached = cache.get(key);
  if (cached !== undefined) {
    return `${date}\n${cached}`;
  }

  const lines: string[] = [];
  try {
    const stable = stableEnvironment(key).split("\n");
    lines.push(stable[0]);          // OS / shell binary / RAM / CPUs
    lines.push(shellDialectLine());
    lines.push(...stable.slice(1)); // node + npm, tools on PATH, absent tools

    lines.push(`project: ${projectKind(key)}`);
    const gitRepo = fs.existsSync(path.join(key, ".git"));
    lines.push(
      gitRepo
        ? "git: repository (.git present — git_status / git_diff / git_log available)"
        : "git: none (no .git — Git capability is unavailable; enable GIT ON OPEN in SETUP or git init)",
    );
    const listing = topLevelListing(key);
    if (listing) lines.push(`top-level: ${listing}`);
  } catch {
    // Never throws — a partial block is still useful.
  }

  const text = lines.join("\n");
  cache.set(key, text);
  return `${date}\n${text}`;
}

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claspHome } from "../../paths";
import type { LlamaCppConfig } from "./types";
import { normalizeLlamaConfig } from "./types";

/** Immutable CLASP-managed llama.cpp integration root. */
export function llamaRoot(): string {
  return path.join(claspHome(), "integrations", "llama.cpp", "b10514");
}

/** Mutable llama state is version-independent and must never pre-create or
 * block the immutable runtime directory managed by IntegrationManager. */
export function llamaDataRoot(): string {
  return path.join(claspHome(), "integrations", "llama.cpp", "data");
}

function copyLegacyEntry(source: string, destination: string): void {
  if (!fs.existsSync(source) || fs.existsSync(destination)) return;
  try {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true, errorOnExist: false, force: false });
  } catch {
    // Legacy content remains untouched and can be repaired manually. Startup
    // must not fail merely because one old log/model could not be copied.
  }
}

/** Copy recognised mutable content from preserved pre-managed layouts. The
 * source is deliberately retained so conflicts are recoverable. */
function migrateLegacyLlamaData(): void {
  const legacyRoot = path.join(claspHome(), "integrations", "llama.cpp", "legacy");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(legacyRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return;
  }
  for (const entry of entries) {
    const sourceRoot = path.join(legacyRoot, entry.name);
    for (const dir of ["models", "external-model-links", "external-runtime-links", "bench-results"]) {
      copyLegacyEntry(path.join(sourceRoot, dir), path.join(llamaDataRoot(), dir));
    }
    for (const file of ["runtime.json", "scout-runtime.json"]) {
      copyLegacyEntry(path.join(sourceRoot, file), path.join(llamaDataRoot(), "runtime", file));
    }
    for (const file of ["server.log", "scout-server.log"]) {
      copyLegacyEntry(path.join(sourceRoot, file), path.join(llamaDataRoot(), "logs", file));
    }
  }
}

export function llamaBinDir(): string {
  return llamaRoot();
}

/** Default managed models dir (ignore custom modelsDir). */
export function defaultLlamaModelsDir(): string {
  return path.join(llamaDataRoot(), "models");
}

/** LM Studio layout: ~/.lmstudio/models/publisher/model/*.gguf */
export function lmStudioModelsDir(): string {
  return path.join(os.homedir(), ".lmstudio", "models");
}

/** LM Studio llama.cpp backends root. */
export function lmStudioBackendsDir(): string {
  return path.join(llamaDataRoot(), "external-runtime-links", "lmstudio");
}

export function llamaModelsDir(cfg?: LlamaCppConfig | null): string {
  const n = normalizeLlamaConfig(cfg);
  if (n.modelsDir && path.isAbsolute(n.modelsDir)) return n.modelsDir;
  return defaultLlamaModelsDir();
}

export function llamaRuntimePath(): string {
  return path.join(llamaDataRoot(), "runtime", "runtime.json");
}

export function defaultLlamaServerBinary(): string {
  const name = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  return path.join(llamaBinDir(), name);
}

export function defaultLlamaBenchBinary(): string {
  const name = process.platform === "win32" ? "llama-bench.exe" : "llama-bench";
  return path.join(llamaBinDir(), name);
}

function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function exeName(): string {
  return process.platform === "win32" ? "llama-server.exe" : "llama-server";
}

function benchExeName(): string {
  return process.platform === "win32" ? "llama-bench.exe" : "llama-bench";
}

function isLlamaServerName(name: string): boolean {
  const n = name.toLowerCase();
  const want = exeName().toLowerCase();
  return n === want || (n.startsWith("llama-server") && !n.includes("impl"));
}

function isLlamaBenchName(name: string): boolean {
  const n = name.toLowerCase();
  const want = benchExeName().toLowerCase();
  return n === want || n.startsWith("llama-bench");
}

/**
 * Score a llama-server path for auto-pick (higher = better).
 * Prefer CUDA / NVIDIA, then Vulkan, then newer version folders.
 */
function scoreServerCandidate(absPath: string): number {
  const lower = absPath.toLowerCase().replace(/\\/g, "/");
  let score = 0;
  if (/cuda12|cuda-12/.test(lower)) score += 400;
  else if (/nvidia-cuda|cuda/.test(lower)) score += 300;
  else if (/vulkan/.test(lower)) score += 150;
  else if (/avx2|metal|cpu/.test(lower)) score += 50;
  const ver = lower.match(/(\d+)\.(\d+)\.(\d+)/);
  if (ver) {
    score += Number(ver[1]) * 10_000 + Number(ver[2]) * 100 + Number(ver[3]);
  }
  try {
    score += Math.min(50, Math.floor(fs.statSync(absPath).mtimeMs / 1e11));
  } catch {
    /* ignore */
  }
  return score;
}

/**
 * Recursively find llama-server under a root (LM Studio backends, zip extract, etc.).
 */
export function findLlamaServerInTree(
  root: string,
  opts?: { maxDepth?: number; maxHits?: number },
): string | null {
  const abs = String(root || "").trim();
  if (!abs || !path.isAbsolute(abs)) return null;
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(abs);
  } catch {
    return null;
  }
  if (rootStat.isFile()) {
    return isLlamaServerName(path.basename(abs)) ? abs : null;
  }
  if (!rootStat.isDirectory()) return null;

  const maxDepth = opts?.maxDepth ?? 6;
  const maxHits = opts?.maxHits ?? 40;
  const hits: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (hits.length >= maxHits || depth > maxDepth) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (hits.length >= maxHits) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".")) continue;
        walk(full, depth + 1);
        continue;
      }
      if (ent.isFile() && isLlamaServerName(ent.name) && isExecutableFile(full)) {
        hits.push(full);
      }
    }
  };
  walk(abs, 0);
  if (!hits.length) return null;
  hits.sort((a, b) => scoreServerCandidate(b) - scoreServerCandidate(a));
  return hits[0]!;
}

/**
 * Find llama-bench under a root (sibling of server, zip extract, LM Studio backends).
 */
export function findLlamaBenchInTree(
  root: string,
  opts?: { maxDepth?: number; maxHits?: number },
): string | null {
  const abs = String(root || "").trim();
  if (!abs || !path.isAbsolute(abs)) return null;
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(abs);
  } catch {
    return null;
  }
  if (rootStat.isFile()) {
    const sibling = path.join(path.dirname(abs), benchExeName());
    if (isExecutableFile(sibling)) return sibling;
    return isLlamaBenchName(path.basename(abs)) ? abs : null;
  }
  if (!rootStat.isDirectory()) return null;

  const maxDepth = opts?.maxDepth ?? 6;
  const maxHits = opts?.maxHits ?? 40;
  const hits: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (hits.length >= maxHits || depth > maxDepth) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (hits.length >= maxHits) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".")) continue;
        walk(full, depth + 1);
        continue;
      }
      if (ent.isFile() && isLlamaBenchName(ent.name) && isExecutableFile(full)) {
        hits.push(full);
      }
    }
  };
  walk(abs, 0);
  if (!hits.length) return null;
  hits.sort((a, b) => scoreServerCandidate(b) - scoreServerCandidate(a));
  return hits[0]!;
}

/**
 * Resolve llama-bench for autotune: sibling of server → managed bin → LM Studio tree.
 */
export function llamaBenchBinary(cfg?: LlamaCppConfig | null): string {
  const server = llamaServerBinary(cfg);
  if (server && isExecutableFile(server)) {
    const sibling = path.join(path.dirname(server), benchExeName());
    if (isExecutableFile(sibling)) return sibling;
    const near = findLlamaBenchInTree(path.dirname(server), { maxDepth: 2, maxHits: 10 });
    if (near) return near;
  }
  const managed = defaultLlamaBenchBinary();
  if (isExecutableFile(managed)) return managed;
  try {
    const lmRoot = lmStudioBackendsDir();
    if (fs.existsSync(lmRoot)) {
      const hit = findLlamaBenchInTree(lmRoot, { maxDepth: 6, maxHits: 40 });
      if (hit) return hit;
    }
  } catch {
    /* ignore */
  }
  return managed;
}

export function llamaBenchInstalled(cfg?: LlamaCppConfig | null): boolean {
  try {
    return isExecutableFile(llamaBenchBinary(cfg));
  } catch {
    return false;
  }
}

export function llamaBenchResultsDir(): string {
  return path.join(llamaDataRoot(), "bench-results");
}

/** Second managed scout server runtime (dual mode). */
export function llamaScoutRuntimePath(): string {
  return path.join(llamaDataRoot(), "runtime", "scout-runtime.json");
}

export function llamaScoutServerLogPath(): string {
  return path.join(llamaDataRoot(), "logs", "scout-server.log");
}

/** Best llama-server from LM Studio backends, if any. */
export function detectLmStudioServerBinary(): string | null {
  return findLlamaServerInTree(lmStudioBackendsDir(), { maxDepth: 4, maxHits: 60 });
}

/**
 * If `candidate` is a directory (e.g. C:\llamacpp or ~/.lmstudio), find llama-server inside.
 * Also accepts a direct path to the binary.
 */
export function resolveLlamaServerBinaryPath(candidate: string): string | null {
  const raw = String(candidate || "").trim();
  if (!raw) return null;
  const abs = path.isAbsolute(raw) ? raw : path.resolve(raw);
  const want = exeName();

  if (isExecutableFile(abs)) {
    const base = path.basename(abs).toLowerCase();
    if (base === want.toLowerCase() || base.startsWith("llama-server")) {
      return abs;
    }
    // User picked some other .exe — still allow if they insist
    if (process.platform === "win32" && base.endsWith(".exe")) return abs;
    if (process.platform !== "win32") return abs;
  }

  let dir = abs;
  try {
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      dir = abs;
    } else if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return null; // file but not usable server binary name
    } else {
      return null;
    }
  } catch {
    return null;
  }

  // Fast common layouts first
  const searchDirs = [
    dir,
    path.join(dir, "bin"),
    path.join(dir, "build", "bin"),
    path.join(dir, "Release"),
    path.join(dir, "build", "bin", "Release"),
    path.join(dir, "build", "bin", "Debug"),
    path.join(dir, "extensions", "backends"),
    path.join(dir, "backends"),
  ];
  for (const d of searchDirs) {
    const hit = path.join(d, want);
    if (isExecutableFile(hit)) return hit;
  }

  // Shallow scan one level for llama-server*
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (isLlamaServerName(ent.name)) {
        const hit = path.join(dir, ent.name);
        if (isExecutableFile(hit)) return hit;
      }
    }
  } catch {
    /* ignore */
  }

  // Deep scan (LM Studio: extensions/backends/llama.cpp-…/llama-server.exe)
  return findLlamaServerInTree(dir, { maxDepth: 6, maxHits: 60 });
}

/**
 * Resolve the server binary to run.
 * Explicit config wins when it resolves. Empty config → managed bin → LM Studio backends.
 */
export function llamaServerBinary(cfg?: LlamaCppConfig | null): string {
  const n = normalizeLlamaConfig(cfg);
  if (n.serverBinary && String(n.serverBinary).trim()) {
    const raw = String(n.serverBinary).trim();
    const abs = path.isAbsolute(raw) ? raw : path.resolve(raw);
    const resolved = resolveLlamaServerBinaryPath(abs);
    if (resolved) return resolved;
    // Keep broken override visible — do not silently swap to another install.
    return abs;
  }
  const managed = defaultLlamaServerBinary();
  if (isExecutableFile(managed)) return managed;
  const lm = detectLmStudioServerBinary();
  if (lm) return lm;
  return managed;
}

export function llamaServerInstalled(cfg?: LlamaCppConfig | null): boolean {
  try {
    const bin = llamaServerBinary(cfg);
    return isExecutableFile(bin);
  } catch {
    return false;
  }
}

/**
 * Resolve a user-picked server path to the real exe (or null).
 * Prefer storing the resolved exe in config after browse.
 */
export function resolveAndPreferServerBinary(candidate: string): {
  ok: boolean;
  path: string;
  message: string;
} {
  const raw = String(candidate || "").trim();
  if (!raw) {
    const auto = llamaServerBinary({});
    if (isExecutableFile(auto)) {
      return {
        ok: true,
        path: auto,
        message: `using ${auto}`,
      };
    }
    return {
      ok: false,
      path: "",
      message: "no llama-server found — Install or pick LM Studio / llama.cpp folder",
    };
  }
  const abs = path.isAbsolute(raw) ? raw : path.resolve(raw);
  const resolved = resolveLlamaServerBinaryPath(abs);
  if (resolved) {
    return {
      ok: true,
      path: resolved,
      message: resolved === abs ? `server: ${resolved}` : `resolved folder → ${resolved}`,
    };
  }
  return {
    ok: false,
    path: abs,
    message: `no llama-server.exe under "${abs}" (expected e.g. .lmstudio/extensions/backends/…/llama-server.exe)`,
  };
}

export function resolveModelPath(modelPath: string, cfg?: LlamaCppConfig | null): string {
  const raw = String(modelPath || "").trim();
  if (!raw) return "";
  if (path.isAbsolute(raw)) return raw;
  return path.join(llamaModelsDir(cfg), raw);
}

export function ensureLlamaDirs(cfg?: LlamaCppConfig | null): void {
  fs.mkdirSync(llamaDataRoot(), { recursive: true });
  fs.mkdirSync(path.join(llamaDataRoot(), "logs"), { recursive: true });
  fs.mkdirSync(path.join(llamaDataRoot(), "runtime"), { recursive: true });
  migrateLegacyLlamaData();
  fs.mkdirSync(llamaModelsDir(cfg), { recursive: true });
}

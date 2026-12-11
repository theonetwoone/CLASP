import { ChildProcess, execFile, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as path from "path";
import { promisify } from "util";
import { loadConfig } from "../config";
import { claspHome } from "../paths";
import { ManagedIntegrationManifestSchema, type ManagedIntegrationManifest } from "../kernel/contracts";
import { MANAGED_INTEGRATIONS } from "./manifests";

const execFileAsync = promisify(execFile);

export interface IntegrationLease {
  id: string;
  version: string;
  ownerId?: string;
  endpoint?: string;
  /** Ephemeral per-launch credential; never persisted to model-visible diagnostics. */
  credential?: string;
  release(): Promise<void>;
}

export interface IntegrationStatus {
  id: string;
  version: string;
  displayName: string;
  optional: boolean;
  recommended: boolean;
  license: string;
  sizeBytes?: number;
  installed: boolean;
  healthy: boolean;
  service: boolean;
  running: boolean;
  leases: number;
  installDir: string;
  endpoint?: string;
  pid?: number;
  repair?: string;
}

interface LaunchRecord {
  schemaVersion: 1;
  id: string;
  version: string;
  pid: number;
  executable: string;
  startedAt: number;
  ownershipNonce: string;
  port?: number;
}

export function ownedProcessMatches(
  record: Pick<LaunchRecord, "executable" | "startedAt" | "ownershipNonce" | "version">,
  observed: { executablePath?: string; commandLine?: string; startedAt?: number },
  expectedVersion: string,
): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value || "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const started = Number(observed.startedAt);
  return normalize(observed.executablePath || "") === normalize(record.executable) &&
    String(observed.commandLine || "").includes(record.ownershipNonce) &&
    Number.isFinite(started) && Number.isFinite(record.startedAt) && Math.abs(started - record.startedAt) < 10_000 &&
    record.version === expectedVersion;
}

interface Runtime {
  child: ChildProcess;
  record: LaunchRecord;
  refs: number;
  idleTimer?: NodeJS.Timeout;
  endpoint?: string;
}

function safeSegment(value: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`unsafe integration path segment: ${value}`);
  return value;
}

export function archiveFileName(format: ManagedIntegrationManifest["artifacts"][number]["format"]): string {
  if (format === "zip") return "package.zip";
  if (format === "tar.gz") return "package.tar.gz";
  if (format === "inno" || format === "nsis") return "package.exe";
  return "package.bin";
}

export function windowsExpandArchiveArgs(archive: string, destination: string): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "& { param([string]$ArchivePath,[string]$DestinationPath) $ErrorActionPreference='Stop'; Expand-Archive -LiteralPath $ArchivePath -DestinationPath $DestinationPath -Force }",
    archive,
    destination,
  ];
}

export function windowsInstallerArgs(format: "inno" | "nsis", destination: string): string[] {
  if (format === "nsis") {
    // NSIS parses /D specially and requires it to be the final argument.
    return ["/S", `/D=${destination}`];
  }
  return ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOICONS", "/SP-", `/DIR=${destination}`];
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("error", reject); stream.on("data", (chunk) => hash.update(chunk)); stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function download(url: string, target: string, redirects = 0, hfToken?: string): Promise<void> {
  if (redirects > 5) return Promise.reject(new Error("too many integration download redirects"));
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const headers = hfToken && (parsed.hostname === "huggingface.co" || parsed.hostname.endsWith(".huggingface.co"))
      ? { authorization: `Bearer ${hfToken}` }
      : undefined;
    const request = (url.startsWith("https:") ? https : http).get(url, { headers }, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        download(new URL(response.headers.location, url).toString(), target, redirects + 1, hfToken).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`download HTTP ${response.statusCode}`)); return; }
      const out = fs.createWriteStream(target, { flags: "wx" });
      response.pipe(out); out.on("finish", () => out.close(() => resolve())); out.on("error", reject);
    });
    request.on("error", reject);
  });
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
    server.on("error", reject);
  });
}

export class IntegrationManager {
  private readonly bundledStdio = new Set<{ child: ChildProcess; release: () => Promise<void> }>();
  private readonly mcpStdioLeases = new Set<() => Promise<void>>();
  trackMcpOwner(input: { pid: number; version: string; executable: string; nonce: string; close(): Promise<void> }): () => Promise<void> {
    const directory = path.join(this.root(), "mcp-stdio-owner", "runtime"); fs.mkdirSync(directory, { recursive: true });
    if (!Number.isInteger(input.pid) || input.pid <= 0 || !/^[a-f0-9-]{36}$/.test(input.nonce) || path.resolve(input.executable) !== path.join(this.root(), "mcp-stdio-owner", safeSegment(input.version), "clasp-mcp-owner.exe")) throw new Error("Invalid MCP process ownership receipt");
    const receipt = path.join(directory, `${input.nonce}.json`);
    fs.writeFileSync(receipt, JSON.stringify({ schemaVersion: 1, id: "mcp-stdio-owner", version: input.version, executable: input.executable,
      pid: input.pid, startedAt: Date.now(), ownershipNonce: input.nonce } satisfies LaunchRecord));
    let closing: Promise<void> | undefined;
    const release = () => closing ||= (async () => {
      try { await input.close(); try { fs.unlinkSync(receipt); } catch { /* absent */ } }
      finally { this.mcpStdioLeases.delete(release); this.emitLifecycle("integration.released", { id: "mcp-stdio-owner", version: input.version }); }
    })();
    this.mcpStdioLeases.add(release); this.emitLifecycle("integration.acquired", { id: "mcp-stdio-owner", version: input.version });
    return release;
  }

  /** First-party, build-verified helper. This does not accept model-supplied
   * executables and never kills the user's applications launched by a helper. */
  async ensureBundledExecutable(manifestPath: string): Promise<{ manifest: { id: string }; version: string; directory: string; executable: string }> {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const allowed = { "windows-desktop": "clasp-desktop.exe", "mcp-stdio-owner": "clasp-mcp-owner.exe" } as Record<string, string>;
    if (manifest.schemaVersion !== 1 || !allowed[manifest.id] || manifest.platform !== process.platform || manifest.arch !== process.arch ||
        !/^[a-f0-9]{64}$/.test(manifest.sha256) || manifest.executable !== allowed[manifest.id]) throw new Error("unsupported or invalid bundled helper manifest");
    const version = safeSegment(manifest.version);
    const source = path.join(path.dirname(manifestPath), manifest.executable);
    if (await sha256(source) !== manifest.sha256) throw new Error("bundled helper checksum mismatch; rebuild CLASP");
    const directory = path.join(this.root(), manifest.id, version);
    const executable = path.join(directory, manifest.executable);
    if (!fs.existsSync(directory)) {
      const staging = `${directory}.staging-${crypto.randomUUID()}`;
      fs.mkdirSync(staging, { recursive: true });
      fs.copyFileSync(source, path.join(staging, manifest.executable));
      fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify(manifest));
      try { fs.renameSync(staging, directory); } catch (error) { if (!fs.existsSync(executable)) throw error; }
    }
    if (await sha256(executable) !== manifest.sha256) throw new Error("installed helper checksum mismatch; existing files preserved");
    return { manifest, directory, version, executable };
  }
  async acquireBundledStdio(manifestPath: string, ownerId: string): Promise<{ child: ChildProcess; release: () => Promise<void> }> {
    const { manifest, directory, version, executable } = await this.ensureBundledExecutable(manifestPath);
    if (manifest.id !== "windows-desktop") throw new Error("Only the desktop protocol uses this lease entrypoint");
    const nonce = crypto.randomUUID();
    const child = spawn(executable, ["--owner", nonce], { cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const runtimeDir = path.join(this.root(), "windows-desktop", "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const launchFile = path.join(runtimeDir, `${nonce}.json`);
    if (child.pid) fs.writeFileSync(launchFile, JSON.stringify({ schemaVersion: 1, id: "windows-desktop", version, pid: child.pid,
      executable, startedAt: Date.now(), ownershipNonce: nonce } satisfies LaunchRecord));
    let released = false;
    const lease = { child, release: async () => {
      if (released) return; released = true;
      await new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
        const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); resolve(); }, 5_000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
        child.once("error", () => { clearTimeout(timer); resolve(); });
        try { child.stdin?.end(JSON.stringify({ schemaVersion: 1, id: "shutdown", op: "shutdown", args: {} }) + "\n"); } catch { child.kill(); }
      });
      this.bundledStdio.delete(lease);
      try { fs.unlinkSync(launchFile); } catch { /* absent */ }
      for (const listener of this.lifecycleListeners) listener("integration.released", { id: manifest.id, version, ownerId });
    } };
    this.bundledStdio.add(lease);
    child.once("error", () => { void lease.release(); });
    child.once("exit", () => { void lease.release(); });
    for (const listener of this.lifecycleListeners) listener("integration.acquired", { id: manifest.id, version, ownerId });
    return lease;
  }
  private readonly manifests = new Map<string, ManagedIntegrationManifest>();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly starting = new Map<string, Promise<Runtime>>();
  private readonly repairing = new Set<string>();
  private readonly lifecycleListeners = new Set<(kind: "integration.acquired" | "integration.released", data: Record<string, unknown>) => void>();

  constructor(manifests: ManagedIntegrationManifest[] = MANAGED_INTEGRATIONS) {
    for (const input of manifests) {
      const manifest = ManagedIntegrationManifestSchema.parse(input);
      if (this.manifests.has(manifest.id)) throw new Error(`integration already registered: ${manifest.id}`);
      this.manifests.set(manifest.id, manifest);
    }
    if (process.env.CLASP_OFFLINE_ASSERTIONS !== "1") {
      this.cleanupStagingDirectories();
      void this.cleanupConfirmedOwnedOrphans();
      void this.cleanupBundledOrphans();
    }
  }

  root(): string { return path.join(claspHome(), "integrations"); }
  installDir(id: string, version?: string): string {
    const manifest = this.requireManifest(id);
    return path.join(this.root(), safeSegment(id), safeSegment(version || manifest.version));
  }
  private requireManifest(id: string): ManagedIntegrationManifest {
    const manifest = this.manifests.get(id);
    if (!manifest) throw new Error(`unknown managed integration: ${id}`);
    return manifest;
  }
  onLifecycle(listener: (kind: "integration.acquired" | "integration.released", data: Record<string, unknown>) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }
  private emitLifecycle(kind: "integration.acquired" | "integration.released", data: Record<string, unknown>): void {
    for (const listener of this.lifecycleListeners) {
      try { listener(kind, data); } catch { /* observation never changes lifecycle */ }
    }
  }
  private activePath(id: string): string { return path.join(this.root(), safeSegment(id), "active.json"); }
  private launchPath(id: string): string { return path.join(this.root(), safeSegment(id), "launch.json"); }
  private logPath(id: string): string { return path.join(this.root(), safeSegment(id), "integration.log"); }
  private expectedFilePaths(manifest: ManagedIntegrationManifest, root = this.installDir(manifest.id)): string[] {
    return manifest.expectedFiles.map((relative) =>
      path.join(root, relative.replaceAll("{exe}", process.platform === "win32" ? ".exe" : "")),
    );
  }

  list(): IntegrationStatus[] { return [...this.manifests.keys()].map((id) => this.status(id)); }
  status(id: string): IntegrationStatus {
    const manifest = this.requireManifest(id);
    const dir = this.installDir(id);
    const runtime = this.runtimes.get(id);
    const installed = fs.existsSync(path.join(dir, "installed.json"));
    const missingExpected = installed
      ? this.expectedFilePaths(manifest, dir).filter((file) => !fs.existsSync(file))
      : [];
    const healthy = installed && missingExpected.length === 0 && (!runtime || !!runtime.child.pid);
    return {
      id, version: manifest.version, displayName: manifest.displayName, optional: manifest.optional,
      recommended: manifest.recommended, license: manifest.license, sizeBytes: manifest.sizeBytes,
      installed, healthy, service: !!manifest.service, running: !!runtime?.child.pid,
      leases: runtime?.refs || 0, installDir: dir,
      endpoint: runtime?.endpoint,
      pid: runtime?.record.pid,
      ...(!installed && !manifest.artifacts.some((a) => a.platform === process.platform && a.arch === process.arch)
        ? { repair: "No pinned checksummed artifact is packaged for this platform; install remains disabled until the CLASP component catalog supplies one." }
        : missingExpected.length
          ? { repair: `Managed install is incomplete; uninstall and install ${id} again. Missing: ${missingExpected.map((file) => path.relative(dir, file)).join(", ")}` }
          : {}),
    };
  }

  async install(id: string, installing = new Set<string>()): Promise<IntegrationStatus> {
    const manifest = this.requireManifest(id);
    const current = this.status(id);
    if (current.installed) {
      if (current.healthy) return current;
      throw new Error(current.repair || `managed install ${id}@${manifest.version} is unhealthy; uninstall it before reinstalling`);
    }
    if (installing.has(id)) throw new Error(`managed integration dependency cycle: ${[...installing, id].join(" -> ")}`);
    const nextInstalling = new Set(installing).add(id);
    for (const dependency of manifest.dependencies) {
      if (!this.status(dependency).installed) await this.install(dependency, nextInstalling);
    }
    const artifact = manifest.artifacts.find((item) => item.platform === process.platform && item.arch === process.arch);
    if (!artifact) throw new Error(this.status(id).repair || `no artifact for ${process.platform}/${process.arch}`);
    const parent = path.join(this.root(), safeSegment(id));
    fs.mkdirSync(parent, { recursive: true });
    const staging = path.join(parent, `.staging-${manifest.version}-${crypto.randomBytes(6).toString("hex")}`);
    // Expand-Archive validates the suffix before opening the file.
    const archive = path.join(staging, archiveFileName(artifact.format));
    fs.mkdirSync(staging, { recursive: false });
    try {
      const config = loadConfig();
      await download(artifact.url, archive, 0, config.llama?.hfToken || config.hfToken);
      const actual = await sha256(archive);
      if (actual.toLowerCase() !== artifact.sha256.toLowerCase()) throw new Error(`checksum mismatch: expected ${artifact.sha256}, got ${actual}`);
      const payload = path.join(staging, "payload");
      fs.mkdirSync(payload);
      if (artifact.format === "zip") {
        if (process.platform === "win32") {
          await execFileAsync("powershell.exe", windowsExpandArchiveArgs(archive, payload), { windowsHide: true });
        }
        else await execFileAsync("unzip", ["-q", archive, "-d", payload]);
      } else if (artifact.format === "tar.gz") await execFileAsync("tar", ["-xzf", archive, "-C", payload]);
      else if (artifact.format === "inno") {
        if (process.platform !== "win32") throw new Error("Inno component packages are supported on Windows only");
        await execFileAsync(archive, windowsInstallerArgs("inno", payload), {
          windowsHide: true,
          timeout: 300_000,
        });
      }
      else if (artifact.format === "nsis") {
        if (process.platform !== "win32") throw new Error("NSIS component packages are supported on Windows only");
        // NSIS requires /D to be last. The verified installer is constrained
        // to CLASP's staging payload and never delegated to Winget/global pip.
        await execFileAsync(archive, windowsInstallerArgs("nsis", payload), {
          windowsHide: true,
          timeout: 300_000,
        });
      }
      else {
        const destination = path.join(payload, artifact.destination || path.basename(new URL(artifact.url).pathname) || "component");
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(archive, destination);
      }
      if (artifact.executable && !fs.existsSync(path.join(payload, artifact.executable))) {
        throw new Error(`verified package did not contain expected executable: ${artifact.executable}`);
      }
      const missingExpected = this.expectedFilePaths(manifest, payload).filter((file) => !fs.existsSync(file));
      if (missingExpected.length) {
        throw new Error(
          `verified package did not contain required managed files: ${missingExpected.map((file) => path.relative(payload, file)).join(", ")}`,
        );
      }
      fs.writeFileSync(path.join(payload, "installed.json"), JSON.stringify({ schemaVersion: 1, id, version: manifest.version, artifact, installedAt: new Date().toISOString() }, null, 2));
      const target = this.installDir(id);
      if (fs.existsSync(target)) {
        // Legacy llama builds pre-created this immutable version directory for
        // mutable models/logs. Preserve it verbatim before installing binaries.
        if (id === "llama.cpp" && !fs.existsSync(path.join(target, "installed.json"))) {
          const legacyRoot = path.join(path.dirname(target), "legacy");
          fs.mkdirSync(legacyRoot, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          fs.renameSync(target, path.join(legacyRoot, `${safeSegment(manifest.version)}-${stamp}`));
        } else {
          throw new Error(`immutable integration version already exists: ${target}`);
        }
      }
      fs.renameSync(payload, target);
      const activeTemp = `${this.activePath(id)}.tmp`;
      fs.writeFileSync(activeTemp, JSON.stringify({ version: manifest.version }, null, 2));
      fs.renameSync(activeTemp, this.activePath(id));
      return this.status(id);
    } finally {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* best effort staging cleanup */ }
    }
  }

  async update(id: string): Promise<IntegrationStatus> { return this.install(id); }

  /** Consume the NSIS selection receipt once. Downloads remain user-selected and never block app startup. */
  async processInstallerSelections(): Promise<Array<{ id: string; ok: boolean; error?: string }>> {
    const selectionFile = path.join(claspHome(), "optional-components.ini");
    if (!fs.existsSync(selectionFile)) return [];
    const selected = new Set(
      fs.readFileSync(selectionFile, "utf8")
        .split(/\r?\n/)
        .map((line) => line.match(/^([^=]+)=(\d+)$/))
        .filter((match): match is RegExpMatchArray => !!match && match[2] === "1")
        .map((match) => match[1].trim()),
    );
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const id of selected) {
      try {
        await this.install(id);
        results.push({ id, ok: true });
      } catch (error) {
        results.push({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const receipt = path.join(claspHome(), "optional-components-result.json");
    const temp = `${receipt}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ processedAt: new Date().toISOString(), results }, null, 2));
    try { fs.unlinkSync(receipt); } catch { /* first receipt */ }
    fs.renameSync(temp, receipt);
    try { fs.unlinkSync(selectionFile); } catch { /* already consumed */ }
    return results;
  }

  async acquire(id: string, ownerId?: string): Promise<IntegrationLease> {
    if (this.repairing.has(id)) throw new Error(`integration ${id} has an approved repair in progress; retry after its receipt`);
    const manifest = this.requireManifest(id);
    if (!this.status(id).installed) throw new Error(`integration ${id}@${manifest.version} is not installed under ${this.installDir(id)}`);
    let runtime = this.runtimes.get(id);
    if (runtime?.idleTimer) { clearTimeout(runtime.idleTimer); runtime.idleTimer = undefined; }
    if (manifest.service && (!runtime || this.starting.has(id))) {
      let pending = this.starting.get(id);
      if (!pending) { pending = this.startService(manifest); this.starting.set(id, pending); }
      try { runtime = await pending; }
      finally { if (this.starting.get(id) === pending) this.starting.delete(id); }
    }
    if (runtime) runtime.refs += 1;
    this.emitLifecycle("integration.acquired", { integrationId: id, version: manifest.version, ownerId, service: !!manifest.service });
    let released = false;
    return { id, version: manifest.version, ownerId, endpoint: runtime?.endpoint, credential: runtime?.record.ownershipNonce, release: async () => {
      if (released) return;
      released = true;
      const live = this.runtimes.get(id);
      if (live) {
        live.refs = Math.max(0, live.refs - 1);
        if (live.refs === 0) live.idleTimer = setTimeout(() => { void this.stopOwned(id); }, manifest.service?.idleTimeoutMs || 300_000);
      }
      this.emitLifecycle("integration.released", { integrationId: id, version: manifest.version, ownerId, service: !!manifest.service });
    } };
  }

  async release(lease: IntegrationLease): Promise<void> { await lease.release(); }

  async start(id: string): Promise<{ endpoint?: string }> {
    const lease = await this.acquire(id);
    await lease.release();
    return { endpoint: lease.endpoint };
  }

  async stop(id: string): Promise<void> { await this.stopOwned(id); }

  assertRepairable(id: string): void {
    const status = this.status(id);
    if (!status.installed || !status.service) throw new Error(`Select an installed managed service: ${id}`);
    if (status.leases || this.starting.has(id) || this.repairing.has(id)) throw new Error(`integration ${id} is in use; an operational repair cannot interrupt its owners`);
  }
  async restartIdle(id: string, signal?: AbortSignal): Promise<IntegrationStatus> {
    this.assertRepairable(id); this.repairing.add(id);
    try {
      if (signal?.aborted) throw signal.reason;
      await this.stopOwned(id);
      if (signal?.aborted) throw signal.reason;
      const manifest = this.requireManifest(id), runtime = await this.startService(manifest);
      if (signal?.aborted) { await this.stopOwned(id); throw signal.reason; }
      runtime.idleTimer = setTimeout(() => { if (!runtime.refs) void this.stopOwned(id); }, manifest.service?.idleTimeoutMs || 300_000);
      return this.status(id);
    } finally { this.repairing.delete(id); }
  }

  private async startService(manifest: ManagedIntegrationManifest): Promise<Runtime> {
    const service = manifest.service!;
    const port = await freeLoopbackPort();
    const nonce = crypto.randomBytes(24).toString("hex");
    const dir = this.installDir(manifest.id);
    const venvBin = path.join(dir, "venv", process.platform === "win32" ? "Scripts" : "bin");
    const expand = (value: string) => value
      .replaceAll("{installDir}", dir)
      .replaceAll("{venvBin}", venvBin)
      .replace(/\{integration:([a-z][a-z0-9._-]*)\}/g, (_match, id: string) => this.installDir(id))
      .replaceAll("{exe}", process.platform === "win32" ? ".exe" : "")
      .replaceAll("{port}", String(port))
      .replaceAll("{token}", nonce);
    const executable = path.resolve(expand(service.command));
    const args = service.args.map(expand);
    const log = fs.openSync(this.logPath(manifest.id), "a");
    const child = spawn(executable, args, {
      cwd: dir,
      env: { ...process.env, CLASP_OWNERSHIP_NONCE: nonce },
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", log, log],
    });
    fs.closeSync(log);
    if (!child.pid) throw new Error(`failed to start ${manifest.id}`);
    const record: LaunchRecord = { schemaVersion: 1, id: manifest.id, version: manifest.version, pid: child.pid, executable, startedAt: Date.now(), ownershipNonce: nonce, port };
    fs.writeFileSync(this.launchPath(manifest.id), JSON.stringify(record, null, 2));
    const runtime: Runtime = { child, record, refs: 0, endpoint: service.healthUrl?.replace("{port}", String(port)) };
    this.runtimes.set(manifest.id, runtime);
    child.once("exit", () => { if (this.runtimes.get(manifest.id)?.child === child) this.runtimes.delete(manifest.id); });
    if (runtime.endpoint && !(await this.health(manifest.id, 15_000))) { await this.stopOwned(manifest.id); throw new Error(`${manifest.id} failed its loopback health probe; inspect ${this.logPath(manifest.id)}`); }
    return runtime;
  }

  async health(id: string, timeoutMs = 2_000): Promise<boolean> {
    const manifest = this.requireManifest(id); const runtime = this.runtimes.get(id);
    if (!manifest.service) return this.status(id).installed;
    if (!runtime?.endpoint) return false;
    try {
      const response = await fetch(runtime.endpoint, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "x-clasp-lease": runtime.record.ownershipNonce, authorization: `Bearer ${runtime.record.ownershipNonce}` },
      });
      return response.ok;
    } catch { return false; }
  }

  logs(id: string, maxBytes = 64_000): string {
    const file = this.logPath(id); if (!fs.existsSync(file)) return "";
    const stat = fs.statSync(file); const start = Math.max(0, stat.size - Math.max(1_024, Math.min(1_000_000, maxBytes)));
    const fd = fs.openSync(file, "r"); try { const buf = Buffer.alloc(stat.size - start); fs.readSync(fd, buf, 0, buf.length, start); return buf.toString("utf8"); } finally { fs.closeSync(fd); }
  }

  async uninstall(id: string, version?: string): Promise<void> {
    const dependents = [...this.manifests.values()]
      .filter((manifest) => manifest.dependencies.includes(id) && this.status(manifest.id).installed)
      .map((manifest) => `${manifest.id}@${manifest.version}`);
    if (dependents.length) {
      throw new Error(`cannot uninstall ${id} while installed components depend on it: ${dependents.join(", ")}`);
    }
    await this.stopOwned(id);
    const target = this.installDir(id, version); const root = path.resolve(this.root()) + path.sep; const resolved = path.resolve(target);
    if (!resolved.startsWith(root)) throw new Error("refusing integration uninstall outside CLASP_HOME");
    try {
      const receipt = JSON.parse(fs.readFileSync(path.join(resolved, "installed.json"), "utf8")) as { artifact?: { format?: string } };
      const uninstaller = path.join(resolved, "unins000.exe");
      if ((receipt.artifact?.format === "inno" || receipt.artifact?.format === "nsis") && process.platform === "win32" && fs.existsSync(uninstaller)) {
        const args = receipt.artifact.format === "nsis"
          ? ["/S"]
          : ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"];
        await execFileAsync(uninstaller, args, {
          windowsHide: true,
          timeout: 120_000,
        });
      }
    } catch { /* portable packages and partially installed versions have no external registration */ }
    if (!fs.existsSync(resolved)) return;
    fs.rmSync(resolved, { recursive: true, force: false });
    try { fs.unlinkSync(this.activePath(id)); } catch { /* absent */ }
  }

  private async stopOwned(id: string): Promise<void> {
    const runtime = this.runtimes.get(id); if (!runtime) return;
    this.runtimes.delete(id); if (runtime.idleTimer) clearTimeout(runtime.idleTimer);
    const manifest = this.requireManifest(id); const waitMs = manifest.service?.shutdownTimeoutMs || 5_000;
    runtime.child.kill("SIGTERM");
    await Promise.race([new Promise<void>((resolve) => runtime.child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, waitMs))]);
    if (runtime.child.exitCode == null && runtime.child.pid === runtime.record.pid) {
      if (process.platform === "win32") {
        // Exact recorded PID only, after the in-memory ownership record matched.
        // /T removes descendants spawned by the managed service as well.
        try {
          await execFileAsync("taskkill.exe", ["/PID", String(runtime.record.pid), "/T", "/F"], {
            windowsHide: true,
            timeout: 5_000,
          });
        } catch { /* already exited */ }
      } else {
        try { process.kill(-runtime.record.pid, "SIGKILL"); } catch { /* already exited */ }
      }
    }
    try { fs.unlinkSync(this.launchPath(id)); } catch { /* absent */ }
  }

  async shutdownAll(): Promise<void> { await Promise.all([
    ...[...this.mcpStdioLeases].map(release => release()),
    ...[...this.runtimes.keys()].map((id) => this.stopOwned(id)),
    ...[...this.bundledStdio].map(lease => lease.release()),
  ]); }

  private cleanupStagingDirectories(): void {
    const root = path.resolve(this.root());
    let integrationDirs: fs.Dirent[] = [];
    try { integrationDirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const integrationDir of integrationDirs) {
      if (!integrationDir.isDirectory() || integrationDir.name.startsWith(".")) continue;
      const parent = path.resolve(root, integrationDir.name);
      if (!parent.startsWith(root + path.sep)) continue;
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(".staging-")) continue;
        const target = path.resolve(parent, entry.name);
        if (!target.startsWith(parent + path.sep)) continue;
        try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* next launch may retry */ }
      }
    }
  }

  private async cleanupConfirmedOwnedOrphans(): Promise<void> {
    for (const manifest of this.manifests.values()) {
      let record: LaunchRecord;
      try { record = JSON.parse(fs.readFileSync(this.launchPath(manifest.id), "utf8")) as LaunchRecord; } catch { continue; }
      try { process.kill(record.pid, 0); } catch { try { fs.unlinkSync(this.launchPath(manifest.id)); } catch { /* absent */ } continue; }
      // Startup cleanup is intentionally conservative: only Windows exposes executable, command line nonce and creation time together here.
      if (process.platform !== "win32") continue;
      try {
        const script = "& { param([int]$TargetPid) $p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$TargetPid); if($p){[pscustomobject]@{ExecutablePath=$p.ExecutablePath;CommandLine=$p.CommandLine;StartedAt=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}|ConvertTo-Json -Compress} }";
        const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script, String(record.pid)], { windowsHide: true, timeout: 3_000 });
        const observed = JSON.parse(stdout || "{}") as { ExecutablePath?: string; CommandLine?: string; StartedAt?: number };
        const started = observed.StartedAt ?? NaN;
        const matches = ownedProcessMatches(record, {
          executablePath: observed.ExecutablePath,
          commandLine: observed.CommandLine,
          startedAt: started,
        }, manifest.version);
        if (matches) process.kill(record.pid, "SIGTERM");
      } catch { /* never kill an unconfirmed process */ }
    }
  }

  private async cleanupBundledOrphans(): Promise<void> {
    if (process.platform !== "win32") return;
    for (const [id, executable] of [["windows-desktop", "clasp-desktop.exe"], ["mcp-stdio-owner", "clasp-mcp-owner.exe"]]) {
    const directory = path.join(this.root(), id, "runtime");
    let entries: string[]; try { entries = fs.readdirSync(directory); } catch { continue; }
    for (const entry of entries.filter(file => /^[a-f0-9-]{36}\.json$/.test(file))) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(directory, entry), "utf8")) as LaunchRecord;
        if (record.id !== id || record.schemaVersion !== 1 || !Number.isInteger(record.pid) || record.pid <= 0) continue;
        const expected = path.join(this.root(), id, safeSegment(record.version), executable);
        if (path.resolve(record.executable).toLowerCase() !== expected.toLowerCase()) continue;
        try { process.kill(record.pid, 0); } catch { fs.unlinkSync(path.join(directory, entry)); continue; }
        const script = "& { param([int]$TargetPid) $p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$TargetPid); if($p){[pscustomobject]@{executablePath=$p.ExecutablePath;commandLine=$p.CommandLine;startedAt=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}|ConvertTo-Json -Compress} }";
        const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script, String(record.pid)], { windowsHide: true, timeout: 3_000 });
        if (ownedProcessMatches(record, JSON.parse(stdout || "{}"), record.version)) { process.kill(record.pid); fs.unlinkSync(path.join(directory, entry)); }
      } catch { /* uncertain ownership: leave process and receipt untouched */ }
    }
    }
  }
}

export const integrationManager = new IntegrationManager();

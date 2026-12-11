import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { z } from "zod";
import { claspHome } from "../paths";
import { McpClientManager } from "./client-runtime";
import { getMcpClientServer, safeMcpServerName, upsertMcpClientServer, removeMcpClientServer, McpClientServerSchema, type McpClientServer } from "./client-store";
import { RuntimeSourceSchema, checkedJson, command, confined, copyRuntime, discoverRuntime, hashFile, hashJson, inventory, managerCommand, mcpOperation } from "./install-artifacts";

export const McpInstallRequestSchema = z.object({
  kind: z.enum(["catalog", "npm", "python", "http"]), package: z.string().min(1), version: z.string().optional(),
  entrypoint: z.string().optional(), args: z.array(z.string()).default([]), name: z.string().optional(),
  scope: z.enum(["project", "global"]).default("project"), runtimeExecutable: z.string().optional(),
  replaceId: z.string().optional(),
}).strict();
const PackageArtifactSchema = z.object({ name: z.string(), version: z.string(), source: z.string(), integrity: z.string(), license: z.string(), buildHooks: z.boolean() }).strict();
const ProposalSchema = z.object({ schemaVersion: z.literal(1), id: z.string().uuid(), createdAt: z.string(), projectRoot: z.string(),
  request: McpInstallRequestSchema, runtime: RuntimeSourceSchema.optional(), version: z.string(), entrypoint: z.string(),
  packages: z.array(PackageArtifactSchema), lock: z.unknown().optional(), hash: z.string().regex(/^[a-f0-9]{64}$/),
  installDir: z.string(), warnings: z.array(z.string()),
}).strict();
type Proposal = z.infer<typeof ProposalSchema>;
type InstallRequest = z.input<typeof McpInstallRequestSchema>;
const installs = new Map<string, Promise<unknown>>();
function base(): string { return path.join(claspHome(), "integrations", "mcp-packages"); }
function proposalPath(id: string): string { return confined(path.join(base(), "proposals"), `${z.string().uuid().parse(id)}.json`); }
function atomic(file: string, data: unknown): void { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${randomUUID()}.tmp`; fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, file); }
function digest(value: Omit<Proposal, "hash"> | Proposal): string { const { hash: _, ...rest } = value as Proposal; return hashJson(rest); }
export function summarizeMcpProposal(proposal: Proposal) {
  return { id: proposal.id, hash: proposal.hash, package: proposal.request.package, kind: proposal.request.kind, version: proposal.version,
    entrypoint: proposal.entrypoint, args: proposal.request.args, scope: proposal.request.scope, installDir: proposal.installDir,
    runtime: proposal.runtime ? `${proposal.runtime.kind} ${proposal.runtime.version}; copied from ${proposal.runtime.root}` : "remote HTTP",
    packages: proposal.packages, warnings: proposal.warnings,
    authority: "Third-party code runs with your Windows account privileges. Workspace arguments are not a security sandbox. Package build hooks are disabled." };
}
export function readMcpProposal(id: string, hash: string, root: string): Proposal {
  const value = ProposalSchema.parse(JSON.parse(fs.readFileSync(proposalPath(id), "utf8")));
  if (value.hash !== hash || digest(value) !== hash || path.resolve(value.projectRoot) !== path.resolve(root)) throw new Error("MCP installation proposal changed, or belongs to a different workspace; prepare and approve again");
  const expected = confined(base(), `${value.id}/${value.version.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
  if (value.installDir !== expected) throw new Error("MCP installation location does not match its owner");
  return value;
}
function exactVersion(value: string): string {
  if (!/^[0-9][a-zA-Z0-9._+-]*$/.test(value)) throw new Error("Resolve a concrete package version; ranges and latest are not executable versions"); return value;
}
export async function prepareMcpInstall(input: InstallRequest, projectRoot: string, signal?: AbortSignal): Promise<ReturnType<typeof summarizeMcpProposal>> {
  const request = McpInstallRequestSchema.parse(input), id = randomUUID();
  if (request.kind === "catalog") {
    if (request.package === "filesystem") { request.kind = "npm"; request.package = "@modelcontextprotocol/server-filesystem"; request.args = request.args.length ? request.args : [projectRoot]; }
    else if (request.package === "fetch") { request.kind = "python"; request.package = "mcp-server-fetch"; request.entrypoint ||= "mcp_server_fetch"; }
    else throw new Error("Catalog supports filesystem and fetch; use npm/Python for an exact custom package");
  }
  const warnings: string[] = [], packages: Proposal["packages"] = [];
  if (request.replaceId) {
    const previous = getMcpClientServer(projectRoot, request.replaceId);
    if (!previous?.managedInstall || previous.scope !== request.scope) throw new Error("Only an existing managed server in the selected scope may be updated");
    request.name = previous.name;
    warnings.push(`Update ${previous.name}; previous install ${previous.managedInstall.version} is retained for rollback.`);
  } else if (request.name && getMcpClientServer(projectRoot, request.name)) throw new Error("Server name already exists; use its UPDATE action to retain rollback history");
  let runtime: Proposal["runtime"], lock: unknown, version = "endpoint-v1", entrypoint = "";
  const staging = confined(base(), `.resolve-${id}`); fs.mkdirSync(staging, { recursive: true });
  const operation = mcpOperation(projectRoot, signal); signal = operation.signal;
  try {
    signal.throwIfAborted();
    if (request.kind === "http") {
      const url = new URL(request.package);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Supply an HTTP(S) endpoint without embedded credentials; use AUTHORIZE for OAuth");
      entrypoint = url.href;
    } else {
      runtime = await discoverRuntime(request.kind as "npm" | "python", staging, request.runtimeExecutable, signal);
      warnings.push("Runtime files are fingerprinted and copied in place after approval. No global package or project dependency is changed.");
      if (request.kind === "npm") {
        if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/.test(request.package)) throw new Error("Use an npm package name, not a URL, Git recipe or shell command");
        const info = await checkedJson(`https://registry.npmjs.org/${encodeURIComponent(request.package)}`, signal);
        version = exactVersion(request.version || info["dist-tags"]?.latest || "");
        const metadata = info.versions?.[version]; if (!metadata?.dist?.integrity) throw new Error("Registry has no integrity metadata for the selected version");
        const bin = typeof metadata.bin === "string" ? { [request.package.split("/").pop()!]: metadata.bin } : metadata.bin || {};
        const binName = request.entrypoint || (Object.keys(bin).length === 1 ? Object.keys(bin)[0] : "");
        if (typeof bin[binName] !== "string") throw new Error(`Choose the npm entrypoint name: ${Object.keys(bin).join(", ") || "package has no executable entrypoint"}`);
        entrypoint = path.relative(staging, confined(staging, bin[binName]));
        atomic(path.join(staging, "package.json"), { private: true, dependencies: { [request.package]: version } });
        const cmd = managerCommand(runtime, runtime.root, ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org"]);
        await command(cmd.executable, cmd.args, staging, signal);
        lock = JSON.parse(fs.readFileSync(path.join(staging, "package-lock.json"), "utf8"));
        for (const [location, raw] of Object.entries((lock as any).packages || {})) {
          if (!location) continue; const item = raw as any;
          if (!String(item.resolved).startsWith("https://registry.npmjs.org/") || !/^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(item.integrity || "") || item.link) throw new Error(`Unpinned or non-registry dependency rejected: ${location}`);
          packages.push({ name: location, version: exactVersion(item.version), source: item.resolved, integrity: item.integrity, license: String(item.license || "not declared"), buildHooks: !!item.hasInstallScript });
        }
        if (!packages.length) throw new Error("npm did not produce a complete dependency lock");
        if (packages.some(p => p.buildHooks)) warnings.push("Some dependencies declare install hooks. CLASP disables them; a server requiring such hooks will fail health validation and will not activate.");
      } else {
        if (!/^[a-zA-Z0-9_.-]+$/.test(request.package) || !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(request.entrypoint || "")) throw new Error("Python installation requires a distribution name and an explicit importable module entrypoint");
        const info = await checkedJson(`https://pypi.org/pypi/${encodeURIComponent(request.package)}/json`, signal);
        version = exactVersion(request.version || info.info?.version || ""); entrypoint = request.entrypoint!;
        const cmd = managerCommand(runtime, runtime.root, ["install", "--dry-run", "--ignore-installed", "--only-binary=:all:", "--report", path.join(staging, "report.json"), "--index-url", "https://pypi.org/simple", `${request.package}==${version}`]);
        await command(cmd.executable, cmd.args, staging, signal);
        const report = JSON.parse(fs.readFileSync(path.join(staging, "report.json"), "utf8"));
        for (const item of report.install || []) {
          const source = String(item.download_info?.url || ""), sha = item.download_info?.archive_info?.hashes?.sha256;
          if (!source.startsWith("https://files.pythonhosted.org/") || !new URL(source).pathname.endsWith(".whl") || !/^[a-f0-9]{64}$/.test(sha || "")) throw new Error("Python v1 requires pinned, checksummed wheels; source/build recipes are not executed");
          packages.push({ name: item.metadata.name, version: exactVersion(item.metadata.version), source, integrity: `sha256:${sha}`, license: String(item.metadata.license_expression || item.metadata.license || "not declared"), buildHooks: false });
        }
        if (!packages.length) throw new Error("Python did not produce a complete dependency resolution");
        lock = report;
      }
    }
    const unsigned = { schemaVersion: 1 as const, id, createdAt: new Date().toISOString(), projectRoot: path.resolve(projectRoot), request,
      runtime, version, entrypoint, packages, lock, installDir: confined(base(), `${id}/${version.replace(/[^a-zA-Z0-9._-]/g, "_")}`), warnings };
    // Normalize omitted values exactly as they will be persisted before binding approval.
    const normalized = JSON.parse(JSON.stringify(unsigned));
    const proposal = ProposalSchema.parse({ ...normalized, hash: digest(normalized) }); atomic(proposalPath(id), proposal);
    return summarizeMcpProposal(proposal);
  } finally {
    operation.release();
    // Only this operation's verified, dedicated resolution directory is removed.
    if (staging === confined(base(), `.resolve-${id}`)) fs.rmSync(staging, { recursive: true, force: true });
  }
}

function serverFor(proposal: Proposal, directory: string, root: string): McpClientServer {
  const { request } = proposal;
  const common = { id: request.replaceId || proposal.id, name: safeMcpServerName(request.name || request.package) || `mcp_${proposal.id.slice(0, 8)}`, scope: request.scope,
    status: "pending" as const, tools: [], createdAt: Date.now(), updatedAt: Date.now(), proposedBy: "user" as const,
    managedInstall: { id: proposal.id, version: proposal.version, receiptHash: proposal.hash } };
  if (request.kind === "http") return { ...common, transport: "http", url: proposal.entrypoint };
  const runtime = proposal.runtime!;
  const executable = confined(path.join(directory, "runtime"), runtime.executable);
  return { ...common, transport: "stdio", command: executable, env: { PYTHONDONTWRITEBYTECODE: "1" }, args: runtime.kind === "npm"
    ? [confined(path.join(directory, "node_modules", request.package), proposal.entrypoint), ...request.args]
    : ["-I", "-c", "import sys,runpy; sys.path.insert(0,sys.argv.pop(1)); module=sys.argv.pop(1); sys.argv[0]=module; runpy.run_module(module,run_name='__main__')", path.join(directory, "packages"), proposal.entrypoint, ...request.args] };
}
export async function installMcpProposal(id: string, hash: string, root: string, manager: McpClientManager,
  approve: (summary: ReturnType<typeof summarizeMcpProposal>) => Promise<boolean>, signal?: AbortSignal): Promise<unknown> {
  if (installs.has(id)) throw new Error("MCP installation already running; await its receipt");
  const operation = mcpOperation(root, signal); signal = operation.signal;
  const run = (async () => {
    const proposal = readMcpProposal(id, hash, root);
    const previous = proposal.request.replaceId ? getMcpClientServer(root, proposal.request.replaceId) : undefined;
    const targetName = serverFor(proposal, proposal.installDir, root).name;
    if (!previous && getMcpClientServer(root, targetName)) throw new Error("A server with that name already exists; prepare an explicit update");
    if (!await approve(summarizeMcpProposal(proposal))) throw new Error("MCP installation approval denied");
    signal?.throwIfAborted();
    const staging = confined(base(), `.install-${id}-${randomUUID()}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      if (proposal.runtime) {
        const runtimeRoot = path.join(staging, "runtime"); copyRuntime(proposal.runtime, runtimeRoot);
        if (proposal.runtime.kind === "npm") {
          atomic(path.join(staging, "package.json"), { private: true, dependencies: { [proposal.request.package]: proposal.version } });
          atomic(path.join(staging, "package-lock.json"), proposal.lock);
          const cmd = managerCommand(proposal.runtime, runtimeRoot, ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org"]);
          await command(cmd.executable, cmd.args, staging, signal);
        } else {
          const requirements = proposal.packages.map(item => `${item.name} @ ${item.source} --hash=${item.integrity}`).join("\n");
          fs.writeFileSync(path.join(staging, "requirements.lock"), requirements);
          const cmd = managerCommand(proposal.runtime, runtimeRoot, ["install", "--require-hashes", "--no-deps", "--only-binary=:all:", "--target", path.join(staging, "packages"), "-r", path.join(staging, "requirements.lock")]);
          await command(cmd.executable, cmd.args, staging, signal);
        }
      }
      const probed = await manager.probe({ ...serverFor(proposal, staging, root), managedInstall: undefined }, { cwd: staging, signal, managedStaging: true });
      if (!probed.ok) throw new Error(`Installed server failed MCP health check; not activated: ${probed.error}`);
      const files = inventory(staging, fs.readdirSync(staging), relative => /^\.package-cache(?:[\\/]|$)/.test(relative));
      const receipt = { schemaVersion: 1, proposalHash: proposal.hash, proposalId: proposal.id, approvedAt: new Date().toISOString(), files, tools: probed.tools, previous };
      atomic(path.join(staging, "install-receipt.json"), receipt);
      if (fs.existsSync(proposal.installDir)) throw new Error("Immutable MCP version already exists; its prior content has been preserved");
      fs.mkdirSync(path.dirname(proposal.installDir), { recursive: true }); fs.renameSync(staging, proposal.installDir);
      const server = { ...serverFor(proposal, proposal.installDir, root), tools: probed.tools, status: "enabled" as const };
      await manager.disconnect(server.name);
      const saved = upsertMcpClientServer(root, server); if (!saved.ok) throw new Error(saved.error);
      atomic(path.join(path.dirname(proposal.installDir), "active.json"), { version: proposal.version, proposalHash: proposal.hash });
      // Connecting after promotion avoids stale absolute paths in the immutable runtime.
      const connected = await manager.ensureConnected(server, { cwd: proposal.installDir, signal });
      if (!connected.ok) {
        if (previous) { upsertMcpClientServer(root, previous); await manager.ensureConnected(previous, { cwd: root, signal }); }
        else upsertMcpClientServer(root, { ...server, status: "error", lastError: connected.error });
        return { ok: false, server: server.name, error: connected.error, installed: true, rolledBack: !!previous, receipt: path.join(proposal.installDir, "install-receipt.json") };
      }
      return { ok: true, server: server.name, tools: connected.tools.map(t => t.name), installDir: proposal.installDir, receipt: path.join(proposal.installDir, "install-receipt.json") };
    } catch (error) {
      atomic(confined(base(), `${id}/last-error.json`), { at: new Date().toISOString(), proposalHash: hash, error: error instanceof Error ? error.message : String(error) }); throw error;
    } finally { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); }
  })(); installs.set(id, run);
  try { return await run; } finally { installs.delete(id); operation.release(); }
}

export function managedMcpDetails(server: McpClientServer, root: string) {
  if (!server.managedInstall) throw new Error("Server is not a managed installation");
  const sourceRoot = server.scope === "global" ? ProposalSchema.parse(JSON.parse(fs.readFileSync(proposalPath(server.managedInstall.id), "utf8"))).projectRoot : root;
  const proposal = readMcpProposal(server.managedInstall.id, server.managedInstall.receiptHash, sourceRoot);
  const receipt = z.object({ schemaVersion: z.literal(1), proposalHash: z.string(), proposalId: z.string(),
    files: z.array(z.object({ relative: z.string(), sha256: z.string() })), previous: McpClientServerSchema.optional() }).passthrough()
    .parse(JSON.parse(fs.readFileSync(path.join(proposal.installDir, "install-receipt.json"), "utf8")));
  if (receipt.proposalHash !== proposal.hash || receipt.proposalId !== proposal.id) throw new Error("MCP install receipt does not match its approved proposal");
  return { proposal, receipt };
}
export function validateManagedMcpLaunch(server: McpClientServer): void {
  if (!server.managedInstall) return;
  const stored = ProposalSchema.parse(JSON.parse(fs.readFileSync(proposalPath(server.managedInstall.id), "utf8")));
  const { proposal, receipt } = managedMcpDetails(server, stored.projectRoot);
  const expected = serverFor(proposal, proposal.installDir, stored.projectRoot);
  if (server.command !== expected.command || server.url !== expected.url || JSON.stringify(server.args) !== JSON.stringify(expected.args)) throw new Error("Managed MCP launch parameters changed; prepare and approve a new proposal");
  for (const file of receipt.files) if (hashFile(confined(proposal.installDir, file.relative)) !== file.sha256) throw new Error(`Managed MCP file changed: ${file.relative}; reinstall or roll back`);
}
export async function manageMcpInstall(root: string, id: string, action: "details" | "rollback" | "uninstall" | "update", manager: McpClientManager): Promise<unknown> {
  const server = getMcpClientServer(root, id); if (!server) throw new Error("MCP server not found");
  const { proposal, receipt } = managedMcpDetails(server, root);
  if (action === "details") {
    const logFile = confined(base(), `${proposal.id}/last-error.json`);
    return { proposal: summarizeMcpProposal(proposal), receipt, error: fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf8")) : null };
  }
  if (action === "update") return prepareMcpInstall({ ...proposal.request, version: undefined, replaceId: server.id }, root);
  await manager.disconnect(server.name);
  if (action === "rollback") {
    if (!receipt.previous) throw new Error("No previous healthy install was recorded");
    validateManagedMcpLaunch(receipt.previous);
    const result = await manager.probe(receipt.previous, { cwd: root, keepAlive: true });
    if (!result.ok) throw new Error(`Previous install unavailable: ${result.error}`);
    upsertMcpClientServer(root, { ...receipt.previous, status: "enabled", tools: result.tools });
    return { ok: true, version: receipt.previous.managedInstall?.version };
  }
  if (action !== "uninstall") throw new Error("Unknown managed MCP action");
  // Recoverable removal, scoped to the exact approved version. Never delete project dependencies.
  const removed = confined(base(), `.removed-${proposal.id}-${randomUUID()}`);
  const target = confined(base(), path.relative(base(), proposal.installDir));
  fs.renameSync(target, removed); removeMcpClientServer(root, server.id);
  return { ok: true, recoveryPath: removed, message: "Managed version disabled and moved to recoverable storage; user project dependencies untouched." };
}

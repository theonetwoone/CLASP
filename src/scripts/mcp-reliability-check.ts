// Narrow offline mechanics only. No desktop, browser, provider, package manager,
// downloads, real installations, embeddings or live MCP connections.
import * as assert from "assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { bootDesktop } from "../main/startup";

async function main() {
  const events: string[] = [];
  let finish!: () => void;
  const optional = new Promise<void>(resolve => { finish = resolve; });
  const boot = bootDesktop({ initialize: async () => { events.push("initialized"); }, createWindow: () => { events.push("window"); },
    registerEmergencyStop: () => { throw new Error("unsupported accelerator"); }, connectOptional: () => optional,
    report: (_error, fatal) => { events.push(fatal ? "fatal" : "warning"); } });
  await Promise.resolve(); assert.deepEqual(events, ["initialized", "window", "warning"]); finish(); await boot;
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-mcp-offline-"));
  const priorHome = process.env.CLASP_HOME, priorOffline = process.env.CLASP_OFFLINE_ASSERTIONS;
  process.env.CLASP_HOME = path.join(fixture, "home"); process.env.CLASP_OFFLINE_ASSERTIONS = "1";
  try {
    const { mcpContent, mcpToolInfo, paginatedTools, McpClientManager } = await import("../core/mcp/client-runtime");
    const { registerMcpClientTools } = await import("../core/mcp/register-tools");
    const { Registry } = await import("../core/tools/registry");
    const { readMcpStore, upsertMcpClientServer, listMcpClientServers, removeMcpClientServer } = await import("../core/mcp/client-store");
    const { prepareMcpInstall, installMcpProposal, readMcpProposal, manageMcpInstall, validateManagedMcpLaunch } = await import("../core/mcp/managed-install");
    const { confined, copyRuntime, hashFile } = await import("../core/mcp/install-artifacts");
    const content = mcpContent({ content: [{ type: "text", text: "before" }, { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "audio", data: "BBBB", mimeType: "audio/wav" }, { type: "resource_link", name: "asset", uri: "mcp://asset" },
      { type: "resource", resource: { uri: "mcp://body", text: "body" } }, { type: "text", text: "after" }], structuredContent: { measured: 7 } }, "fixture");
    assert.deepEqual(content.parts.map(p => p.type), ["text", "image", "audio", "resource", "resource", "text"]);
    assert.deepEqual(content.structuredContent, { measured: 7 });
    let page = 0;
    const fakeList = { listTools: async (args: any) => { page++; return args.cursor ? { tools: [{ name: "second", inputSchema: { type: "object" } }] }
      : { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "next" }; } };
    assert.equal((await paginatedTools(fakeList as any)).length, 2); assert.equal(page, 2);
    await assert.rejects(paginatedTools({ listTools: async () => ({ tools: [], nextCursor: "loop" }) } as any), /repeated/);
    assert.notEqual(mcpToolInfo({ name: "x", inputSchema: { type: "object" } }).schemaHash,
      mcpToolInfo({ name: "x", inputSchema: { type: "object", required: ["id"] } }).schemaHash);
    const project = path.join(fixture, "project"); fs.mkdirSync(project);
    const server = { id: "offline-server", name: "fixture", scope: "project" as const, transport: "http" as const,
      url: "https://example.invalid/mcp", status: "enabled" as const, tools: [], createdAt: 1, updatedAt: 1 };
    upsertMcpClientServer(project, { ...server, id: "global-id", scope: "global" }); upsertMcpClientServer(project, server);
    assert.equal(listMcpClientServers()[0].id, "global-id"); removeMcpClientServer(project, server.id);
    assert.equal(listMcpClientServers(project)[0].id, "global-id");
    const corrupt = path.join(fixture, "corrupt.json"); fs.writeFileSync(corrupt, "{broken");
    assert.throws(() => readMcpStore(corrupt), /repair/); assert.equal(fs.readFileSync(corrupt, "utf8"), "{broken");
    assert.throws(() => confined(fixture, "../escape"), /escaped/); assert.throws(() => confined(fixture, project), /relative/);
    const source = path.join(fixture, "runtime-source"); fs.mkdirSync(source); fs.writeFileSync(path.join(source, "node.exe"), "not executable fixture");
    const runtime = { kind: "npm" as const, root: source, executable: "node.exe", version: "offline", packageManager: "unused", files: [{ relative: "node.exe", sha256: hashFile(path.join(source, "node.exe")) }] };
    copyRuntime(runtime, path.join(fixture, "runtime-copy")); fs.writeFileSync(path.join(source, "node.exe"), "changed");
    assert.throws(() => copyRuntime(runtime, path.join(fixture, "runtime-copy-2")), /changed since approval/);
    const native = mcpToolInfo({ name: "see", description: "fixture", inputSchema: { type: "object", properties: {} } });
    let liveTools = [native], healthy = true, calls = 0;
    const manager = { listLive: () => healthy ? [server.name] : [], tools: () => liveTools, hasTool: (_s: string, _t: string, hash: string) => healthy && liveTools.some(t => t.schemaHash === hash),
      callTool: async () => { calls++; return { ok: true, output: "", content }; } } as unknown as InstanceType<typeof McpClientManager>;
    const registry = new Registry(); registerMcpClientTools(registry, { getManager: () => manager, getServers: () => [server] });
    registry.beginScopedExposure(); registry.activateTools(["mcp_list", "mcp_refresh", "mcp_fixture_see"]);
    const ctx = { root: project, runId: "offline", approval: async () => "allow" as const } as any;
    const advertised = async () => (await registry.availableSpecs()).find(s => s.name === "mcp_fixture_see");
    const initial = await advertised();
    assert.ok(initial, "a healthy MCP tool is advertised");
    assert.deepEqual(initial.parameters, { type: "object", properties: {} });

    // Registry pulls schema changes at the request boundary (Registry.refreshSchemas).
    // The catalogue must therefore advertise the LIVE schema rather than withhold
    // the tool: a model must never be handed a contract the server no longer offers.
    // None of these schemas requires an argument, so the hash check — not input
    // validation — is what decides each step.
    const changedSchema = { type: "object", properties: { changed: { type: "boolean" } } };
    liveTools = [mcpToolInfo({ ...native, inputSchema: changedSchema })];
    const drifted = await advertised();
    assert.ok(drifted, "a drifted MCP tool stays advertised from the refreshed schema");
    assert.deepEqual(drifted.parameters, changedSchema, "advertised schema is the live one, not stale bytes");
    assert.equal((await registry.dispatchInternal("mcp_fixture_see", {}, ctx)).ok, true);
    assert.equal(calls, 1);

    // A stale contract must never be callable: move the live snapshot again with NO
    // request boundary in between, so the mounted hash no longer matches the server.
    const thirdSchema = { type: "object", properties: { third: { type: "string" } } };
    liveTools = [mcpToolInfo({ ...native, inputSchema: thirdSchema })];
    const refused = await registry.dispatchInternal("mcp_fixture_see", {}, ctx);
    assert.equal(refused.ok, false);
    assert.match(String(refused.error), /schema changed|unavailable/i);
    assert.equal(calls, 1, "no transport is attempted for a stale approved schema");

    // The next request boundary exposes the current schema again, without the user
    // doing anything; mcp_refresh remains a structured (never throwing) affordance.
    const reexposed = await advertised();
    assert.ok(reexposed, "the boundary re-exposes the healthy current schema");
    assert.deepEqual(reexposed.parameters, thirdSchema);
    assert.equal(typeof (await registry.dispatchInternal("mcp_refresh", {}, ctx)).ok, "boolean");

    healthy = false; assert.equal(await advertised(), undefined);
    registry.endScopedExposure();
    // HTTP fixture installation exercises only files/approval/rollback. The manager is entirely simulated.
    const fakeManager = { probe: async () => ({ ok: true, tools: [] }), ensureConnected: async () => ({ ok: true, tools: [] }), disconnect: async () => {} } as unknown as InstanceType<typeof McpClientManager>;
    const prepared = await prepareMcpInstall({ kind: "http", package: "https://example.invalid/mcp", name: "offline_install" }, project);
    assert.equal(readMcpProposal(prepared.id, prepared.hash, project).hash, prepared.hash);
    assert.throws(() => readMcpProposal(prepared.id, "0".repeat(64), project), /changed/);
    await assert.rejects(installMcpProposal(prepared.id, prepared.hash, project, fakeManager, async () => false), /denied/);
    assert.equal(fs.existsSync(prepared.installDir), false);
    await installMcpProposal(prepared.id, prepared.hash, project, fakeManager, async () => true);
    const installed = listMcpClientServers(project).find(s => s.name === "offline_install")!; validateManagedMcpLaunch(installed);
    const update = await manageMcpInstall(project, installed.id, "update", fakeManager) as typeof prepared;
    await installMcpProposal(update.id, update.hash, project, fakeManager, async () => true);
    await manageMcpInstall(project, installed.id, "rollback", fakeManager);
    assert.equal(listMcpClientServers(project).find(s => s.id === installed.id)!.managedInstall!.id, prepared.id);
    const removed = await manageMcpInstall(project, installed.id, "uninstall", fakeManager) as { recoveryPath: string };
    assert.ok(fs.existsSync(removed.recoveryPath)); assert.ok(fs.existsSync(project));
    console.log("MCP/startup offline assertions passed (no live connections or package installation).");
  } finally {
    if (priorHome === undefined) delete process.env.CLASP_HOME; else process.env.CLASP_HOME = priorHome;
    if (priorOffline === undefined) delete process.env.CLASP_OFFLINE_ASSERTIONS; else process.env.CLASP_OFFLINE_ASSERTIONS = priorOffline;
    if (path.dirname(path.resolve(fixture)) === path.resolve(os.tmpdir()) && path.basename(fixture).startsWith("clasp-mcp-offline-")) fs.rmSync(fixture, { recursive: true, force: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

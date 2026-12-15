// Offline request-boundary checks. No real servers, provider calls or app automation.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Registry, type ToolContext } from "../core/tools/registry";
import { selectActiveMcpServers } from "../core/mcp/intent";
import { mcpToolInfo, type McpClientManager } from "../core/mcp/client-runtime";
import type { McpClientServer } from "../core/mcp/client-store";
import { registerMcpClientTools } from "../core/mcp/register-tools";
import { configureMcpRouting } from "../core/mcp/tool-routing";
import { parseMcpLocalToolName } from "../core/mcp/tool-display";

const tool = (name: string, description = name) => mcpToolInfo({
  name, description, inputSchema: { type: "object", properties: {}, additionalProperties: false },
});
const server = (name: string, tools: McpClientServer["tools"]): McpClientServer => ({
  name, id: name, scope: "project", transport: "stdio", status: "enabled", tools, createdAt: 0, updatedAt: 0,
});
const estimateTokens = (text: string) => Math.ceil(text.length / 4);

async function check(local: boolean, root: string) {
  const browser = server("playwright", [tool("browser_navigate"), tool("browser_snapshot"), tool("browser_console_messages")]);
  const art = server("creative_app", [
    ...Array.from({ length: 100 }, (_, i) => tool("canvas_operation_" + i)),
    tool("export_layers"), tool("rasterize_selection"),
    mcpToolInfo({ name: "huge", inputSchema: { type: "object", properties: { value: { type: "string", description: "X".repeat(90000) } } } }),
  ]);
  const servers = [browser, art, server("unrelated", [tool("never_expose")])];
  let live = new Set(servers.map(s => s.name));
  let active: string[] = [];
  let calls = 0, snapshots = 0;
  const manager = {
    listLive: () => [...live],
    tools: (name: string) => { snapshots++; return servers.find(s => s.name === name)!.tools; },
    hasTool: (name: string, remote: string, hash: string) => live.has(name) &&
      servers.find(s => s.name === name)?.tools.some(t => t.name === remote && t.schemaHash === hash),
    callTool: async () => { calls++; return { ok: true, output: "ok" }; },
  } as unknown as McpClientManager;
  const registry = new Registry();
  registerMcpClientTools(registry, { getManager: () => manager, getServers: () => servers, getActiveServers: () => active });
  const route = (task: string, enabled = true) => {
    active = selectActiveMcpServers(task, servers);
    configureMcpRouting(registry, { task, enabled, local, estimateTokens, messageLimitTokens: 7000 });
  };
  route("fix a CSS typo");
  registry.beginScopedExposure();
  const controls = registry.names().filter(name => registry.get(name)?.toolsets.includes("mcp"));
  registry.activateTools(controls);
  const names = async () => (await registry.availableSpecs()).map(spec => spec.name);
  const advertisedControls = await names();
  assert.ok(advertisedControls.every(name => controls.includes(name)));
  assert.equal(snapshots, 0, "untagged work must not fetch or compile every remote catalogue");
  assert.ok(advertisedControls.includes("mcp_list") && advertisedControls.includes("mcp_refresh"));
  registry.deactivateTools(controls);

  route("Inspect the browser console errors on this page");
  live.delete(browser.name);
  assert.deepEqual(await names(), [], "a pending connection is not a usable grant");
  live.add(browser.name);
  assert.deepEqual((await names()).sort(), ["mcp_playwright_browser_console_messages", "mcp_playwright_browser_navigate", "mcp_playwright_browser_snapshot"]);
  const ctx = { root, runId: "offline", approval: async () => "allow" } as unknown as ToolContext;
  const denied = await registry.dispatch("mcp_playwright_browser_snapshot", {}, { ...ctx, approval: async () => "deny" });
  assert.equal(denied.ok, false);
  assert.equal(calls, 0);
  browser.tools[1] = tool("browser_snapshot", "changed");
  assert.equal((await registry.dispatch("mcp_playwright_browser_snapshot", {}, ctx)).ok, false);
  assert.equal(calls, 0, "stale schemas cannot dispatch");
  await names();
  assert.equal((await registry.dispatch("mcp_playwright_browser_snapshot", {}, ctx)).ok, true);
  assert.equal(calls, 1);
  live.delete(browser.name);
  assert.deepEqual(await names(), []);
  live.add(browser.name);

  route("Use @mcp:creative-app to export layers");
  const initial = await names();
  assert.ok(initial.includes("mcp_find_tools") && initial.includes("mcp_creative_app_export_layers"));
  assert.ok(!initial.includes("mcp_creative_app_rasterize_selection"));
  assert.ok(initial.every(name => name === "mcp_find_tools" || name.startsWith("mcp_creative_app_")));
  const remote = (await registry.availableSpecs()).filter(spec => spec.name.startsWith("mcp_creative_app_"));
  const cost = remote.reduce((sum, spec) => sum + estimateTokens(JSON.stringify(spec)) + 1, 0);
  assert.ok(cost <= 700 && cost > 0);
  const focused = await registry.dispatch("mcp_find_tools", { query: "rasterize_selection" }, ctx);
  assert.match(focused.output, /mcp_creative_app_rasterize_selection/);
  assert.ok((await names()).includes("mcp_creative_app_rasterize_selection"));
  assert.match((await registry.dispatch("mcp_find_tools", { query: "huge" }, ctx)).output, /exceed/);
  assert.match((await registry.dispatch("mcp_find_tools", { query: "never_expose", server: "unrelated" }, ctx)).output, /No match/);
  assert.equal(calls, 1, "discovery never calls the transport");
  active = [];
  assert.equal((await registry.dispatch("mcp_creative_app_rasterize_selection", {}, ctx)).ok, false);
  assert.equal(calls, 1, "revoked grant is checked even before the next refresh");
  assert.deepEqual(await names(), []);

  route("@playwright", false);
  assert.deepEqual(await names(), [], "isolated run must not mount tagged tools");
  route("@playwright");
  registry.setPolicy({ level: "safe" });
  assert.deepEqual(await names(), [], "server selection does not bypass access policy");
  console.log(`PASS ${local ? "local" : "hosted"}: ${remote.length}/${art.tools.length} schemas, ${cost}/700 estimated tokens, grants, search, refresh, approval and isolation`);
}

async function main() {
  assert.equal(parseMcpLocalToolName("mcp_find_tools"), null, "local discovery must not emit a remote status");
  assert.equal(parseMcpLocalToolName("mcp_playwright_browser_snapshot")?.server, "playwright");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-mcp-routing-"));
  try { await check(true, root); await check(false, root); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

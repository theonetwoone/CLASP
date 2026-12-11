/**
 * Local reverse-engineering MCP surface.
 *
 * The unified MCP exposes 232 tools (~198k schema tokens). A local 27B must get
 * only the curated Ghidra/IDA/REA/method subset, selected by remote name, and
 * hidden tool schemas must not reappear through extra exposure.
 *
 * Run: node dist/scripts/checks-mcp-local-re.js
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Registry } from "../core/tools/registry";
import { looksLikeReverseEngineeringAsk, selectActiveMcpServers, serverCanReverse } from "../core/mcp/intent";
import {
  LOCAL_RE_REMOTE_TOOLS,
  isLocalReverseEngineeringTool,
  selectLocalReverseEngineeringTools,
} from "../core/mcp/local-re-tools";
import { mcpLocalToolName, resolveMcpEnvironment } from "../core/mcp/client-store";
import { mcpMentionItems } from "../core/mcp/mentions";
import { mcpToolCallTimeoutMs } from "../core/mcp/client-runtime";
import { parseMcpLocalToolName } from "../core/mcp/tool-display";
import { mcpFailureHint } from "../core/mcp/tool-feedback";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

// ---- 1. The curated list is the actual reversing surface ------------------
check("curated list includes the Ghidra bridge tools", ["ghidra__list_instances", "ghidra__check_tools", "ghidra__connect_instance", "ghidra__import_file"].every((n) => LOCAL_RE_REMOTE_TOOLS.includes(n)));
check("curated list includes the REA analysis core", ["rea__open_binary", "rea__binary_session", "rea__binary_overview", "rea__list_procedures", "rea__procedure_pseudo_code", "rea__xrefs", "rea__execute_rizin_command", "rea__inspect_managed_artifact"].every((n) => LOCAL_RE_REMOTE_TOOLS.includes(n)));
check("curated list includes IDA bridge + method/skills entrypoints", ["ida__open_database", "ida__execute_python", "unified_status", "skill_load", "ilspy_run", "cpp2il_run"].every((n) => LOCAL_RE_REMOTE_TOOLS.includes(n)));
check("curated list excludes browser automation and unrelated MCP chatter", !LOCAL_RE_REMOTE_TOOLS.some((n) => /^browser_|^webmcp|^fal_|^playwright/i.test(n)));
check("curated list includes Android/APK tools", ["rea__inspect_android_package", "rea__search_android_classes", "rea__inspect_android_class", "rea__inspect_android_method", "rea__trace_android_references", "rea__decode_android_resources", "rea__list_adb_devices"].every((n) => LOCAL_RE_REMOTE_TOOLS.includes(n)));
check("curated list stays small enough for a local window", LOCAL_RE_REMOTE_TOOLS.length >= 30 && LOCAL_RE_REMOTE_TOOLS.length <= 80, String(LOCAL_RE_REMOTE_TOOLS.length));

// ---- 2. Registration names map correctly ----------------------------------
const unifiedRegistered = LOCAL_RE_REMOTE_TOOLS.map((n) => mcpLocalToolName("unified", n));
check("every curated remote name maps to its registered local name", unifiedRegistered.every((n) => isLocalReverseEngineeringTool(n)));
check("non-RE MCP names are not selected", !isLocalReverseEngineeringTool(mcpLocalToolName("unified", "browser_navigate")) && !isLocalReverseEngineeringTool(mcpLocalToolName("playwright", "browser_take_screenshot")));
const mixed = [...unifiedRegistered, mcpLocalToolName("unified", "rea__inspect_packet_capture"), mcpLocalToolName("unified", "browser_navigate")];
check("selection keeps only curated names", selectLocalReverseEngineeringTools(mixed).length === LOCAL_RE_REMOTE_TOOLS.length);

// ---- 3. Stdio env inheritance (aggregators need PATH; secrets must not leak) --
const fakeServer = { name: "unified", env: { CLASP_MCP_TEST: "1" } } as never;
const inheritedEnv = resolveMcpEnvironment(fakeServer);
check("stdio MCP servers inherit PATH/SystemRoot so npx/uv/JDK backends can spawn", Boolean(inheritedEnv.PATH || inheritedEnv.Path) && Boolean(inheritedEnv.SystemRoot || inheritedEnv.SYSTEMROOT), JSON.stringify({ hasPath: Boolean(inheritedEnv.PATH || inheritedEnv.Path), hasRoot: Boolean(inheritedEnv.SystemRoot || inheritedEnv.SYSTEMROOT) }));
check("configured server env is preserved and overrides inherited values", inheritedEnv.CLASP_MCP_TEST === "1");
const previousSecret = process.env.CLASPP_MCP_SECRET_PROBE;
process.env.CLASPP_MCP_SECRET_PROBE = "do-not-inherit";
const envWithSecret = resolveMcpEnvironment({ name: "unified", env: {} } as never);
if (previousSecret === undefined) delete process.env.CLASPP_MCP_SECRET_PROBE;
else process.env.CLASPP_MCP_SECRET_PROBE = previousSecret;
check("arbitrary process secrets are not inherited by MCP servers", envWithSecret.CLASPP_MCP_SECRET_PROBE === undefined);

// ---- 3b. Reversing intent grants the unified backend ----------------------
const fakeUnified = {
  name: "unified",
  tools: LOCAL_RE_REMOTE_TOOLS.map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })),
};
check("a reversing ask is recognised", looksLikeReverseEngineeringAsk("reverse engineer this Windows binary and decompile main"));
check("a reversing ask grants the unified MCP server", selectActiveMcpServers("reverse engineer this Windows binary and decompile main", [fakeUnified as never]).includes("unified"));
const mentionRows = mcpMentionItems([{ name: "unified", scope: "global", status: "enabled", tools: LOCAL_RE_REMOTE_TOOLS.map((name) => ({ name })) } as never], "unified");
check("MCP servers appear as bare @mention tags", mentionRows.length === 1 && mentionRows[0].kind === "mcp" && mentionRows[0].path === "unified", JSON.stringify(mentionRows[0]));
check("REA/Ghidra/IDA calls get a multi-minute timeout", mcpToolCallTimeoutMs("unified", "rea__binary_overview") >= 600_000 && mcpToolCallTimeoutMs("unified", "ghidra__import_file") >= 600_000 && mcpToolCallTimeoutMs("unified", "ida__open_database") >= 600_000);
check("ordinary MCP calls keep the short timeout", mcpToolCallTimeoutMs("unified", "unified_status") === 60_000);
const display = parseMcpLocalToolName("mcp_unified_rea__binary_overview");
check("MCP tool display parses server and remote tool", display !== null && display.server === "unified" && display.tool === "rea__binary_overview" && display.longRunning);
const timeoutHint = mcpFailureHint("unified", "rea__binary_overview", "MCP error -32001: Request timed out", 900000);
check("timeout feedback tells the model not to replay and names the wait", /do not replay|do NOT replay/i.test(timeoutHint) && /2-5 minutes|minutes/i.test(timeoutHint));
check("abort feedback is not misreported as a missing tool", /not proof the tool or backend is missing/i.test(mcpFailureHint("unified", "rea__list_procedures", "AbortError: This operation was aborted", 1000)));
check("unknown-tool feedback routes to a schema refresh", /mcp_refresh|refreshed list/i.test(mcpFailureHint("unified", "rea__old", "Unknown tool rea__old", 1000)));
check("a normal coding ask does not grant MCP", selectActiveMcpServers("fix the CSS on the hero section", [fakeUnified as never]).length === 0);
check("the unified snapshot can reverse", serverCanReverse(fakeUnified as never));

// ---- 4. Scoped exposure: hidden tools stay hidden -------------------------
async function main(): Promise<void> {
const registry = new Registry();
for (const name of unifiedRegistered) {
  registry.register({ name, description: `curated ${name}`, parameters: { type: "object", properties: {} }, toolsets: ["mcp:unified"], handler: async () => ({ ok: true, output: "" }) });
}
for (const name of [mcpLocalToolName("unified", "browser_navigate"), mcpLocalToolName("unified", "rea__inspect_packet_capture"), mcpLocalToolName("unified", "skill_extra")]) {
  registry.register({ name, description: `extra ${name}`, parameters: { type: "object", properties: {} }, toolsets: ["mcp:unified"], handler: async () => ({ ok: true, output: "" }) });
}
registry.beginScopedExposure();
// Simulate the active MCP server's extra exposure of EVERY remote tool.
registry.activateTools([...unifiedRegistered, mcpLocalToolName("unified", "browser_navigate"), mcpLocalToolName("unified", "rea__inspect_packet_capture")]);
// Local run: hide everything outside the curated subset, then ensure curated is served.
const allRegistered = [...unifiedRegistered, mcpLocalToolName("unified", "browser_navigate"), mcpLocalToolName("unified", "rea__inspect_packet_capture")];
const localRe = selectLocalReverseEngineeringTools(allRegistered);
registry.hideExposedTools(allRegistered.filter((name) => !localRe.includes(name)));
registry.activateTools(localRe);
const exposed = (await registry.availableSpecs()).map((spec) => spec.name).sort();
check("scoped exposure serves exactly the curated RE tools", exposed.length === localRe.length && exposed.every((name) => localRe.includes(name)), JSON.stringify(exposed.slice(0, 5)));

// ---- 5. Real installed MCP inventory, when present ------------------------
const store = path.join(os.homedir(), ".clasp", "mcp-clients.json");
let realChecked = false;
try {
  const parsed = JSON.parse(fs.readFileSync(store, "utf8")) as { servers?: Array<{ name: string; tools?: Array<{ name: string; inputSchema?: unknown }> }> };
  const unified = (parsed.servers || []).find((server) => server.name === "unified");
  if (unified) {
    realChecked = true;
    const schema = JSON.stringify(unified.tools || []);
    const fullTokens = Math.round(schema.length / 4);
    const kept = (unified.tools || []).filter((tool) => LOCAL_RE_REMOTE_TOOLS.includes(tool.name));
    const keptTokens = Math.round(JSON.stringify(kept).length / 4);
    check("real unified inventory contains every curated remote tool", kept.length === LOCAL_RE_REMOTE_TOOLS.length, `${kept.length}/${LOCAL_RE_REMOTE_TOOLS.length}`);
    check("curated schemas are a fraction of the full unified schema", keptTokens > 0 && keptTokens < 25_000 && keptTokens < fullTokens / 4, `curated ~${keptTokens} tok vs full ~${fullTokens} tok`);
    check("unified real tool snapshot can reverse", serverCanReverse(unified as never));
  }
} catch {
  // No installed store in this checkout: the structural checks above stand.
}
if (!realChecked) console.log("SKIP  installed ~/.clasp/mcp-clients.json is not readable or has no unified server");
}

void main().then(() => {
  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
});

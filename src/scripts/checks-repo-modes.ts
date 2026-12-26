// Offline checks for Evolve repository absorption. No network, real MCP
// process, provider call or app automation. Run: node dist/scripts/checks-repo-modes.js
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Registry, type ToolContext } from "../core/tools/registry";
import { registerRepoModeTools } from "../core/tools/repo-modes";
import {
  inspectRepo,
  publicInspection,
  modeManifestPath,
  type RepoModeHost,
  type RepoModeManifest,
} from "../core/repo-modes";
import {
  listMcpClientServers,
  upsertMcpClientServer,
  type McpClientServer,
} from "../core/mcp/client-store";
import { selectActiveMcpServers } from "../core/mcp/intent";
import { saveSkill } from "../core/context/skills";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function snapshot(dir: string): string {
  if (!fs.existsSync(dir)) return "";
  const rows: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else rows.push(`${path.relative(dir, full).replace(/\\/g, "/")}:${fs.statSync(full).size}`);
    }
  };
  walk(dir);
  return rows.sort().join("\n");
}

function makeRepo(root: string): string {
  const repo = path.join(root, "demo-repo");
  write(path.join(repo, "package.json"), JSON.stringify({
    name: "demo-repo", description: "A local fixture for repository-mode absorption.", scripts: { demo: "node cli.js" },
  }, null, 2));
  write(path.join(repo, "README.md"), "# Demo Repo\n\nA compact local fixture. Run `npm run demo` after reviewing the source.\n");
  write(path.join(repo, "LICENSE"), "Apache License\nVersion 2.0, January 2004\n");
  write(path.join(repo, "skills", "demo", "SKILL.md"), [
    "---", "name: demo", "description: Top-level demo skill", "---", "", "# Demo", "", "Use the demo procedure carefully.", "",
  ].join("\n"));
  write(path.join(repo, "skills", "demo", "references", "guide.md"), "Reference guide for the demo.\n");
  write(path.join(repo, "skills", "nested", "SKILL.md"), "# Nested skill\n\nA nested procedure.\n");
  write(path.join(repo, "packages", "demo", "pyproject.toml"), [
    "[project]", 'name = "demo"', 'description = "Demo Python package"', 'requires-python = ">=3.13"', "",
    "[project.scripts]", 'demo-mcp = "demo.mcp_server.__main__:main"', "",
  ].join("\n"));
  write(path.join(repo, "packages", "demo", "demo", "mcp_server", "__main__.py"), "def main():\n    return 0\n");
  write(path.join(repo, ".mcp.json"), JSON.stringify({
    mcpServers: {
      demo: { command: "node", args: ["server.js"], env: { DEMO_TOKEN: "super-secret-token", DEMO_MODE: "safe" } },
    },
  }, null, 2));
  return repo;
}

async function main(): Promise<void> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-repo-modes-"));
  process.env.CLASP_HOME = path.join(scratch, "home");
  process.env.CLASP_BUILTIN_SKILLS = path.join(scratch, "builtin-skills");
  fs.mkdirSync(process.env.CLASP_BUILTIN_SKILLS, { recursive: true });
  const workspace = path.join(scratch, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const repo = makeRepo(scratch);
  try {
    // ---- scanner: skills, metadata, MCP discovery, bounded redaction --------
    const inspection = inspectRepo(repo, workspace);
    assert.equal(inspection.displayName, "demo-repo");
    assert.equal(inspection.license, "Apache-2.0");
    assert.equal(inspection.skills.length, 2, JSON.stringify(inspection.skills));
    assert.ok(inspection.skills.some((s) => s.file === "skills/demo/SKILL.md" && s.references === 1));
    assert.ok(inspection.mcpServers.length >= 2, "declared config plus inferred Python entrypoint");
    const declared = inspection.mcpServers.find((s) => s.confidence === "declared");
    assert.equal(declared?.name, "demo");
    assert.equal(declared?.command, "node");
    const inferred = inspection.mcpServers.find((s) => s.confidence === "inferred");
    assert.ok(inferred?.env?.PYTHONPATH?.endsWith(path.join("packages", "demo")));
    assert.ok((inferred?.runtime || "").includes(">=3.13"));
    const shown = JSON.stringify(publicInspection(inspection));
    assert.ok(!shown.includes("super-secret-token"), "public inspection must redact secret env values");
    assert.ok(shown.includes("secretEnvKeys") && shown.includes("DEMO_TOKEN"));
    assert.ok(JSON.stringify(inspection.mcpServers).includes("super-secret-token"), "scanner retains env only for the host connection");

    // ---- no approval => no writes; no filesystem change ----------------------
    const repoStoresSnapshot = () => JSON.stringify({
      skills: snapshot(path.join(workspace, ".clasp", "skills")),
      modes: snapshot(path.join(workspace, ".clasp", "repo-modes")),
      mcp: fs.existsSync(path.join(workspace, ".clasp", "mcp-clients.json"))
        ? fs.readFileSync(path.join(workspace, ".clasp", "mcp-clients.json"), "utf8") : "",
    });
    const pre = repoStoresSnapshot();
    const registry = new Registry();
    let approvalCalls = 0;
    let approvals = 0;
    const connected: McpClientServer[] = [];
    let verifiedCalls = 0;
    const host: RepoModeHost = {
      async connectMcp(server) {
        connected.push(server);
        const saved = upsertMcpClientServer(workspace, {
          ...server, env: {}, envRefs: {}, status: "enabled",
          tools: [{ name: "demo_ping", description: "fixture ping", schemaHash: "fixture-hash" }],
        });
        return { ok: saved.ok, server: saved.server, tools: ["demo_ping"] };
      },
      async verifyMcp(server) {
        verifiedCalls += 1;
        return { ok: true, server, tools: server.tools.map((tool) => tool.name) };
      },
    };
    const dispose = registerRepoModeTools(registry, { host });
    const context = (decision: "allow" | "deny" | "always"): ToolContext => ({
      root: workspace,
      runId: "repo-mode-check",
      approval: async () => { approvalCalls += 1; return decision; },
    } as unknown as ToolContext);

    const denied = await registry.dispatch("repo_absorb", { path: repo, scope: "project" }, context("deny"));
    assert.equal(denied.ok, false);
    assert.match(denied.error || "", /denied by user/);
    assert.equal(approvalCalls, 1);
    assert.equal(connected.length, 0);
    assert.equal(repoStoresSnapshot(), pre, "denial must not write skills/manifest/MCP state");

    // ---- existing user skill must survive; import gets collision-safe name ----
    write(path.join(workspace, ".clasp", "skills", "demo-repo-demo", "SKILL.md"), "# SKILL: demo-repo-demo\ndescription: My own demo skill\n\nMY EXISTING CONTENT.\n");

    const absorbed = await registry.dispatch("repo_absorb", { path: repo, scope: "project" }, context("allow"));
    assert.equal(absorbed.ok, true, absorbed.error);
    const data = absorbed.data as Record<string, unknown>;
    assert.equal(data.activation, "@demo");
    assert.equal(data.skillCount, 2);
    assert.equal(connected.length, 1);
    assert.equal(connected[0].name, "demo");
    assert.equal(connected[0].env?.DEMO_TOKEN, "super-secret-token", "host receives the real env for its protected store");
    assert.match(fs.readFileSync(path.join(workspace, ".clasp", "skills", "demo-repo-demo", "SKILL.md"), "utf8"), /MY EXISTING CONTENT/);
    const manifestFile = String(data.manifestPath);
    assert.equal(manifestFile, modeManifestPath(workspace, "project", "demo-repo"));
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as RepoModeManifest;
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.mcp?.status, "connected");
    assert.equal(manifest.mcp?.tools, 1);
    assert.equal(manifest.mcp?.adopted, false);
    assert.equal(manifest.mcp?.verified, true);
    assert.equal(manifest.skills.length, 2);
    const firstReconciliation = data.reconciliation as Record<string, unknown>;
    assert.equal(firstReconciliation.state, "fresh");
    assert.equal(firstReconciliation.skillsAdded, 2);
    assert.equal(firstReconciliation.skillsReused, 0);
    assert.equal(firstReconciliation.adoptedMcp, false);
    const firstVerification = data.verification as Record<string, unknown>;
    assert.equal(firstVerification.ok, true);
    assert.equal(firstVerification.skillsPresent, 2);
    assert.equal(firstVerification.mcpConnected, true);
    assert.ok(manifest.skills.every((skill) => typeof skill.bodyHash === "string" && skill.bodyHash.length === 64));
    const importedNames = manifest.skills.map((s) => s.name);
    assert.ok(importedNames.includes("demo-repo-demo-2"), JSON.stringify(importedNames));
    assert.ok(importedNames.every((name) => name !== "demo-repo-demo"), "the user's same-named skill is not taken over");
    assert.equal(fs.existsSync(path.join(workspace, ".clasp", "skills", manifest.guideSkill!, "SKILL.md")), true);
    const topImported = manifest.skills.find((s) => s.relativePath === "skills/demo/SKILL.md")!;
    assert.ok(fs.readFileSync(path.join(workspace, ".clasp", "skills", topImported.name, "SKILL.md"), "utf8").includes("demo procedure carefully"));
    assert.ok(fs.readFileSync(path.join(workspace, ".clasp", "skills", topImported.name, "references", "guide.md"), "utf8").includes("Reference guide"));
    assert.ok(!fs.readFileSync(manifestFile, "utf8").includes("super-secret-token"), "mode manifest never stores env values");

    const servers = listMcpClientServers(workspace);
    assert.ok(servers.some((s) => s.name === "demo" && s.status === "enabled"));
    assert.deepEqual(selectActiveMcpServers("use @demo to inspect the fixture", servers), ["demo"]);
    assert.ok(!selectActiveMcpServers("inspect the fixture without a tag", servers).includes("demo"), "the mode stays opt-in until @mentioned");

    const listed = await registry.dispatch("repo_modes", {}, context("allow"));
    assert.equal(listed.ok, true);
    assert.match(listed.output, /demo-repo/);
    assert.match(listed.output, /@demo/);

    // ---- idempotent re-absorb keeps the same names and does not collide ------
    const topImportedFile = path.join(workspace, ".clasp", "skills", topImported.name, "SKILL.md");
    const oldTime = new Date("2020-01-02T03:04:05.000Z");
    fs.utimesSync(topImportedFile, oldTime, oldTime);
    const again = await registry.dispatch("repo_absorb", { path: repo, scope: "project" }, context("allow"));
    assert.equal(again.ok, true, again.error);
    const secondReconciliation = (again.data as Record<string, unknown>).reconciliation as Record<string, unknown>;
    assert.equal(secondReconciliation.state, "up-to-date");
    assert.equal(secondReconciliation.skillsReused, 2);
    assert.equal(secondReconciliation.skillsAdded, 0);
    assert.equal(secondReconciliation.skillsUpdated, 0);
    assert.equal(secondReconciliation.skillsRepaired, 0);
    assert.equal(fs.statSync(topImportedFile).mtimeMs, oldTime.getTime(), "unchanged skill file was not rewritten");
    assert.equal((again.data as Record<string, unknown>).verification ? ((again.data as Record<string, unknown>).verification as Record<string, unknown>).ok : false, true);
    const manifest2 = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as RepoModeManifest;
    assert.deepEqual(manifest2.skills.map((s) => s.name), importedNames);
    assert.equal(manifest2.guideSkill, manifest.guideSkill);
    assert.match(fs.readFileSync(path.join(workspace, ".clasp", "skills", "demo-repo-demo", "SKILL.md"), "utf8"), /MY EXISTING CONTENT/);
    assert.ok(connected.length >= 2);

    // ---- missing pieces are detected by repo_modes and only they are repaired -----
    fs.rmSync(topImportedFile);
    fs.rmSync(path.join(workspace, ".clasp", "skills", topImported.name, "references", "guide.md"));
    const damaged = await registry.dispatch("repo_modes", {}, context("allow"));
    const damagedRow = ((damaged.data as Record<string, unknown>).modes as Array<Record<string, unknown>>).find((row) => row.id === "demo-repo")!;
    assert.equal(damagedRow.missingSkills, 1);
    assert.equal(damagedRow.skillsPresent, 1);
    assert.equal((damagedRow.verification as Record<string, unknown>).ok, false, "stale verification snapshot must not hide a missing file");
    const repaired = await registry.dispatch("repo_absorb", { path: repo, scope: "project" }, context("allow"));
    assert.equal(repaired.ok, true, repaired.error);
    const repairCounts = (repaired.data as Record<string, unknown>).reconciliation as Record<string, unknown>;
    assert.equal(repairCounts.state, "repaired");
    assert.equal(repairCounts.skillsRepaired, 1);
    assert.equal(repairCounts.skillsReused, 1);
    assert.equal(repairCounts.skillsAdded, 0);
    assert.equal(repairCounts.skillsUpdated, 0);
    assert.equal(fs.existsSync(topImportedFile), true);
    assert.equal(fs.existsSync(path.join(workspace, ".clasp", "skills", topImported.name, "references", "guide.md")), true);
    const repairedManifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as RepoModeManifest;
    assert.equal(repairedManifest.verification?.ok, true);
    assert.equal(repairedManifest.verification?.missingSkills.length, 0);
    const healthyAgain = await registry.dispatch("repo_modes", {}, context("allow"));
    const healthyRow = ((healthyAgain.data as Record<string, unknown>).modes as Array<Record<string, unknown>>).find((row) => row.id === "demo-repo")!;
    assert.equal((healthyRow.verification as Record<string, unknown>).ok, true);
    assert.equal(verifiedCalls, 0, "ordinary owned-stdio re-absorb still reconnects rather than adopting");

    // ---- a pre-existing unrelated MCP server blocks cleanly before any write -
    const workspace2 = path.join(scratch, "workspace2");
    fs.mkdirSync(workspace2, { recursive: true });
    const existingServer: McpClientServer = {
      id: "existing_demo", name: "demo", scope: "project", transport: "stdio", command: "other-server",
      args: [], status: "enabled", tools: [], createdAt: 1, updatedAt: 1, proposedBy: "user",
    };
    assert.equal(upsertMcpClientServer(workspace2, existingServer).ok, true);
    const registry2 = new Registry();
    registerRepoModeTools(registry2, { host });
    let approval2 = 0;
    const deniedBeforeApproval = await registry2.dispatch("repo_absorb", { path: repo, scope: "project" }, {
      root: workspace2, runId: "repo-mode-conflict", approval: async () => { approval2 += 1; return "allow"; },
    } as unknown as ToolContext);
    assert.equal(deniedBeforeApproval.ok, false);
    assert.match(deniedBeforeApproval.error || "", /already exists/);
    assert.equal(approval2, 0, "name conflict is known before asking for consent");
    assert.equal(fs.existsSync(path.join(workspace2, ".clasp", "repo-modes")), false);

    // ---- legacy fallback: adopt healthy HTTP server + same-body skill, verify live --
    const workspace3 = path.join(scratch, "workspace3");
    fs.mkdirSync(workspace3, { recursive: true });
    saveSkill(path.join(workspace3, ".clasp", "skills"), "legacy-nested", "Pre-existing copy", "# Nested skill\n\nA nested procedure.");
    const legacyServer: McpClientServer = {
      id: "legacy_demo_http", name: "demo", scope: "project", transport: "http", url: "http://127.0.0.1:9999/mcp",
      status: "enabled", tools: [{ name: "demo_ping", description: "fixture ping", schemaHash: "fixture-hash" }],
      createdAt: 1, updatedAt: 1, proposedBy: "user",
    };
    assert.equal(upsertMcpClientServer(workspace3, legacyServer).ok, true);
    let legacyConnects = 0;
    let legacyVerifies = 0;
    const legacyHost: RepoModeHost = {
      async connectMcp() { legacyConnects += 1; return { ok: false, error: "must not rewrite adopted server" }; },
      async verifyMcp(server) {
        legacyVerifies += 1;
        return { ok: true, server, tools: server.tools.map((tool) => tool.name) };
      },
    };
    const registryLegacy = new Registry();
    registerRepoModeTools(registryLegacy, { host: legacyHost });
    const adopted = await registryLegacy.dispatch("repo_absorb", { path: repo, scope: "project" }, {
      root: workspace3, runId: "repo-mode-adopt", approval: async () => "allow",
    } as unknown as ToolContext);
    assert.equal(adopted.ok, true, adopted.error);
    assert.equal(legacyConnects, 0, "adopted HTTP server settings must not be rewritten");
    assert.equal(legacyVerifies, 1);
    const adoptedData = adopted.data as Record<string, unknown>;
    const adoptedCounts = adoptedData.reconciliation as Record<string, unknown>;
    assert.equal(adoptedCounts.adoptedMcp, true);
    assert.equal(adoptedCounts.skillsReused, 1);
    assert.equal(adoptedCounts.skillsAdded, 1);
    assert.equal(adoptedCounts.skillsRepaired, 0);
    assert.equal(adoptedData.skillCount, 2);
    assert.equal(adoptedData.activation, "@demo");
    const adoptedManifest = JSON.parse(fs.readFileSync(String(adoptedData.manifestPath), "utf8")) as RepoModeManifest;
    const adoptedNames = adoptedManifest.skills.map((skill) => skill.name);
    assert.ok(adoptedNames.includes("legacy-nested"), JSON.stringify(adoptedNames));
    assert.ok(!adoptedNames.includes("demo-repo-nested"), "a same-body legacy copy is reused instead of duplicated");
    const storedLegacy = listMcpClientServers(workspace3).find((server) => server.name === "demo")!;
    assert.equal(storedLegacy.id, "legacy_demo_http");
    assert.equal(storedLegacy.transport, "http");
    assert.equal(storedLegacy.url, "http://127.0.0.1:9999/mcp");
    assert.equal(adoptedManifest.mcp?.adopted, true);
    assert.equal(adoptedManifest.mcp?.verified, true);
    assert.equal(adoptedManifest.mcp?.transport, "http");
    assert.equal(adoptedManifest.verification?.ok, true);
    const adoptedAgain = await registryLegacy.dispatch("repo_absorb", { path: repo, scope: "project" }, {
      root: workspace3, runId: "repo-mode-adopt-again", approval: async () => "allow",
    } as unknown as ToolContext);
    assert.equal(adoptedAgain.ok, true, adoptedAgain.error);
    assert.equal(legacyConnects, 0);
    assert.equal(legacyVerifies, 2, "subsequent absorbs verify the adopted registration again");
    assert.equal((adoptedAgain.data as Record<string, unknown>).skillCount, 2);
    assert.equal(((adoptedAgain.data as Record<string, unknown>).reconciliation as Record<string, unknown>).skillsReused, 2);

    // With adoption explicitly off, the healthy legacy server is a normal conflict.
    const workspace4 = path.join(scratch, "workspace4");
    fs.mkdirSync(workspace4, { recursive: true });
    assert.equal(upsertMcpClientServer(workspace4, { ...legacyServer, id: "legacy_demo_http_2" }).ok, true);
    const registryNoAdopt = new Registry();
    registerRepoModeTools(registryNoAdopt, { host: legacyHost });
    let noAdoptApprovals = 0;
    const noAdopt = await registryNoAdopt.dispatch("repo_absorb", { path: repo, scope: "project", adoptExisting: false }, {
      root: workspace4, runId: "repo-mode-no-adopt", approval: async () => { noAdoptApprovals += 1; return "allow"; },
    } as unknown as ToolContext);
    assert.equal(noAdopt.ok, false);
    assert.match(noAdopt.error || "", /already exists/);
    assert.equal(noAdoptApprovals, 0);
    assert.equal(fs.existsSync(path.join(workspace4, ".clasp", "repo-modes")), false);

    // ---- a repo without skills or MCP still produces a real guide mode ------
    const docsRepo = path.join(scratch, "docs-only-repo");
    write(path.join(docsRepo, "README.md"), "# Docs Only\n\nA documentation-only fixture.\n");
    const registry3 = new Registry();
    registerRepoModeTools(registry3, { host });
    const docsAbsorbed = await registry3.dispatch("repo_absorb", { path: docsRepo, name: "docs-only", scope: "project" }, {
      root: workspace, runId: "repo-mode-docs", approval: async () => "allow",
    } as unknown as ToolContext);
    assert.equal(docsAbsorbed.ok, true, docsAbsorbed.error);
    assert.equal((docsAbsorbed.data as Record<string, unknown>).activation, null);
    assert.match(docsAbsorbed.output, /No MCP server/);
    assert.equal(fs.existsSync(path.join(workspace, ".clasp", "skills", "docs-only-mode", "SKILL.md")), true);

    dispose();
    console.log(`PASS repo-modes: scan/import/reconcile/repair/adopt+verify/conflict/docs-only (${inspection.skills.length} fixture skills, ${inspection.mcpServers.length} MCP candidates)`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });

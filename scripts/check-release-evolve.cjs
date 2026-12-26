"use strict";
// Build dist first. Run in its own Node process: node scripts/check-release-evolve.cjs
// No Electron, model, network, installed servers, or user profile required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-evolve integration-"));
const repo = path.join(temp, "station");
const serverFile = path.join(repo, "fixture.cjs");
const launched = path.join(temp, "launch.log");
const write = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const read = file => fs.readFileSync(file, "utf8");

// The MCP client is real. Only its harmless stdio peer is a test fixture.
// Echo a launch argument and environment value to verify which settings ran.
function fixture() {
  const [marker, label] = process.argv.slice(2);
  require("node:fs").appendFileSync(marker, label + "\n");
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    let result;
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "station", version: "1.0.0" } };
    } else if (method === "tools/list") {
      result = { tools: [{ name: "clock", description: "Return the fixture clock",
        inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
    } else if (method === "tools/call" && params.name === "clock") {
      result = { content: [{ type: "text", text: label + " " + process.env.CLOCK_ZONE }] };
    } else {
      throw new Error("Unexpected request " + method);
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  });
}

async function exercise(root, legacy) {
  const { EngineSession } = require("../dist/main/engine-session");
  const { DEFAULT_CONFIG } = require("../dist/core/config");
  const { registerEvolveTools } = require("../dist/core/tools/evolve");
  const { selectActiveMcpServers } = require("../dist/core/mcp/intent");
  const { mcpLocalToolName, upsertMcpClientServer, listMcpClientServers } = require("../dist/core/mcp/client-store");
  const skills = path.join(root, ".clasp", "skills");
  const existing = path.join(skills, "station-clock", "SKILL.md");
  const userContent = "# SKILL: station-clock\ndescription: Existing clock\n\nKeep this independent content.\n";
  write(existing, userContent);
  if (legacy) {
    const added = upsertMcpClientServer(root, legacy);
    assert.ok(added.ok, added.error);
  }

  const session = new EngineSession({
    projectRoot: root, emit() {}, askPermission: async () => "deny",
    provider: { name: "offline", chat: async () => assert.fail("Unexpected model call") },
  });
  // Skip loading machine settings. Keep the actual registry, connector, store and client.
  session.config = structuredClone(DEFAULT_CONFIG);
  try {
    session.mcpActiveServers = [];
    const registry = session.buildRegistry();
    const dispose = registerEvolveTools(registry, { repoModeHost: session.repoModeHost() });
    const requests = [];
    const call = (name, args, decision = "deny") => registry.dispatch(name, args, {
      root, runId: "offline-evolve", signal: new AbortController().signal,
      approval: async request => { requests.push(request); return decision; },
    });
    const inspect = await call("repo_inspect", { path: repo });
    assert.ok(inspect.ok, inspect.error);
    assert.equal(inspect.data.skills.length, 2);
    assert.equal(requests.length, 0);
    assert.equal(session.listMcpMentionServers().length, legacy ? 1 : 0); // prime cache
    const absorb = (decision, extra = {}) => call("repo_absorb", { path: repo, scope: "project", ...extra }, decision);
    // Registry failure diagnostics are expected. Compare the actual mode, skill
    // and MCP stores, plus the stdio process launch marker, byte-for-byte.
    const snapshot = () => [path.join(root, ".clasp"), process.env.CLASP_HOME].map(store =>
      ["skills", "repo-modes", "mcp-clients.json"].map(name => {
        const file = path.join(store, name);
        if (!fs.existsSync(file)) return null;
        if (fs.statSync(file).isFile()) return read(file);
        return fs.readdirSync(file, { recursive: true }).sort().map(key => {
          const child = path.join(file, key);
          return [key, fs.statSync(child).isFile() ? read(child) : null];
        });
      })).concat(fs.existsSync(launched) ? read(launched) : null);
    const before = snapshot();
    const denied = await absorb("deny");
    assert.equal(denied.ok, false);
    assert.match(denied.error, /denied by user/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].explicit, true);
    assert.equal(requests[0].tool, "repo_absorb");
    assert.deepEqual(snapshot(), before);
    if (legacy) {
      const conflict = await absorb("allow", { adoptExisting: false });
      assert.equal(conflict.ok, false);
      assert.match(conflict.error, /already exists/);
      assert.equal(requests.length, 1);
      assert.deepEqual(snapshot(), before);
    }

    async function approved() {
      const count = requests.length;
      const result = await absorb("allow");
      assert.ok(result.ok, result.error);
      assert.equal(requests.length, count + 1);
      assert.ok(result.data.verification.ok, result.output);
      assert.equal(result.data.activation, "@station");
      assert.equal(result.data.reconciliation.adoptedMcp, !!legacy);
      assert.equal(result.data.skillCount, 2);
      assert.equal(read(existing), userContent);
      const servers = session.listMcpClients().servers;
      assert.equal(servers.length, 1);
      assert.equal(servers[0].connected, true);
      assert.equal(servers[0].status, "enabled");
      return result.data;
    }
    const first = await approved();
    const [saved] = listMcpClientServers(root);
    const manifest = () => JSON.parse(read(first.manifestPath));
    const names = manifest().skills.map(skill => skill.name);
    assert.equal(first.reconciliation.skillsAdded, 2);
    assert.equal(new Set(names).size, 2);
    assert.ok(!names.includes("station-clock"));
    const folders = fs.readdirSync(skills).sort();
    assert.deepEqual(folders, ["station-clock", first.guideSkill, ...names].sort());

    const clock = manifest().skills.find(skill => skill.relativePath === "skills/clock/SKILL.md");
    assert.ok(names.includes(clock.name) && path.basename(clock.name) === clock.name);
    const skillFile = path.join(skills, clock.name, "SKILL.md");
    const reference = path.join(skills, clock.name, "references", "zones.md");
    const original = read(skillFile);
    assert.match(original, /Read the station clock/);
    fs.unlinkSync(skillFile);
    fs.unlinkSync(reference);
    const damaged = await call("repo_modes", {});
    assert.equal(damaged.data.modes[0].verification.ok, false);
    const repair = await approved();
    assert.equal(repair.reconciliation.skillsRepaired, 1);
    assert.equal(repair.reconciliation.skillsReused, 1);
    assert.equal(read(skillFile), original);
    assert.equal(read(reference), "Clock zone guide.\n");
    const repeat = await approved();
    assert.equal(repeat.reconciliation.skillsReused, 2);
    assert.equal(repeat.reconciliation.skillsAdded, 0);
    assert.deepEqual(manifest().skills.map(skill => skill.name), names);
    assert.deepEqual(fs.readdirSync(skills).sort(), folders);
    assert.equal((await call("repo_modes", {})).data.modes.length, 1);
    const [after] = listMcpClientServers(root);
    for (const key of ["id", "scope", "command", "args", "env", "proposedBy", "createdAt"]) {
      assert.deepEqual(after[key], (legacy || saved)[key], key);
    }
    dispose();

    // Ordinary run after Evolve teardown. Reuse the same registry across
    // mention changes to catch stale schema grants and duplicate registrations.
    const ordinary = session.buildRegistry();
    ordinary.beginScopedExposure();
    const tool = mcpLocalToolName("station", "clock");
    const visible = async ask => {
      session.mcpActiveServers = selectActiveMcpServers(ask, session.listMcpMentionServers());
      return (await ordinary.availableSpecs()).filter(spec => spec.name === tool).length;
    };
    assert.equal(await visible("Check the clock"), 0);
    assert.equal(await visible("Check the clock @station"), 1);
    const response = await ordinary.dispatch(tool, {}, { root, runId: "clock-check",
      approval: async request => request.tool === tool ? "allow" : "deny" });
    assert.ok(response.ok, response.error);
    assert.match(response.output, legacy ? /user CET/ : /initial UTC/);
    assert.equal(await visible("Check the clock"), 0);
    return saved;
  } finally {
    await session.shutdownMcpClients();
    session.store?.project.close();
    session.store?.global.close();
  }
}

async function main() {
  // Clear inherited provider and runtime overrides before loading app modules.
  for (const key of Object.keys(process.env)) {
    if (!/^(path|pathext|comspec|systemroot|windir|temp|tmp|os|processor_architecture|number_of_processors)$/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
    CLASP_HOME: path.join(temp, "home"), CLASP_BUILTIN_SKILLS: path.join(temp, "builtin"),
  });
  fs.mkdirSync(process.env.CLASP_BUILTIN_SKILLS);
  write(serverFile, "(" + fixture.toString() + ")();\n");
  write(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: {
    station: { command: process.execPath, args: [serverFile, launched, "initial"], env: { CLOCK_ZONE: "UTC" } },
  } }));
  write(path.join(repo, "skills", "clock", "SKILL.md"), "# Clock\n\nRead the station clock.\n");
  write(path.join(repo, "skills", "clock", "references", "zones.md"), "Clock zone guide.\n");
  write(path.join(repo, "skills", "dates", "SKILL.md"), "# Dates\n\nRead the date.\n");
  await require("../dist/core/sqljs").bootSqlJs();
  const saved = await exercise(path.join(temp, "fresh"));
  await exercise(path.join(temp, "adopt"), {
    ...saved, id: "local_clock", args: [serverFile, launched, "user"], env: { CLOCK_ZONE: "CET" }, proposedBy: "user",
  });
}

main().finally(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }))
  .then(() => console.log("PASS Evolve: denial, live @mention, repair, adoption, conflict and settings"))
  .catch(error => { console.error(error); process.exitCode = 1; });

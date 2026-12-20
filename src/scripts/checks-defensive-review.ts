// Offline integration test with real MCP in-memory transport. No external
// service, target, model, credential or workspace required.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { reviewFindings, cachedInventory } from "../core/mcp/defensive-review";
import { pentestRequest, pentestMentionItems, type McpMentionServer } from "../core/mcp/mentions";
import { selectActiveMcpServers } from "../core/mcp/intent";
import { Emitter, type EngineEvent } from "../core/events";
import type { ChatResult, Provider } from "../core/providers/types";

const servers: McpMentionServer[] = [
  { scope: "global", status: "enabled", name: "unified", tools: [
    { name: "ghidra__fixture", description: "private metadata" }, { name: "other", description: "private metadata" }
  ] },
  { scope: "project", status: "disabled", name: "pentest", tools: [] },
  { scope: "project", status: "error", name: "other", tools: [] }
];
const notes = "Scope: offline test. The retention schedule is missing. Owner: Mina.";
const one = { evidence: "The retention schedule is missing.", owner: "Mina", remediation: "Document retention periods.", closure: "Signed retention schedule." };
const sample = { scope: "offline test", findings: [one, one, { ...one, evidence: "Fabricated quote" }], questions: ["What date is planned?"] };

async function main() {
  assert.equal(pentestMentionItems("mcp:pen")[0].path, "pentest");
  assert.equal(pentestMentionItems("other").length, 0);
  assert.equal(pentestRequest("@pentest"), "");
  assert.equal(pentestRequest("@mcp:pentest: " + notes), notes);
  assert.equal(pentestRequest("please @pentest review"), "please  review");
  for (const hint of ["findings", "pentest", "Ghidra", "a@pentest.com", '@"pentest"', "@pentests", "a@pentest", "```test\n@pentest\n```", "`@pentest`"])
    assert.equal(pentestRequest(hint), undefined);
  assert.deepEqual(selectActiveMcpServers("@pentest check Ghidra @unified", servers), []);
  assert.deepEqual(selectActiveMcpServers("@unified", servers), ["unified"]);
  assert.deepEqual(selectActiveMcpServers("Review these findings", servers), []);
  assert.match(cachedInventory(servers), /1 cached Ghidra/);
  assert.doesNotMatch(cachedInventory(servers), /private metadata|fixture/);
  assert.match(cachedInventory([]), /No cached/);
  const events: EngineEvent[] = [];
  const emitter = new Emitter();
  emitter.on(event => events.push(event));
  let calls = 0;
  let reply: ChatResult = { text: "```json\n" + JSON.stringify(sample) + "\n```", usage: { prompt: 17, completion: 31 }, toolCalls: [] };
  const provider: Provider = {
    name: "test",
    capabilities: () => ({ nativeTools: true, streaming: false, vision: false }),
    estimateTokens: text => text.length,
    chat: async (messages, tools, options) => {
      calls++;
      assert.deepEqual(tools, []);
      assert.deepEqual(messages.map(x => x.role), ["system", "user"]);
      assert.equal(messages[1].content, notes);
      assert.doesNotMatch(JSON.stringify(messages), /private metadata|fixture|unified|ghidra/i);
      assert.equal(options?.structured?.name, "defensive_review");
      return reply;
    }
  };
  const opts = { notes, provider, emitter, model: "test", policy: { level: "safe" as const },
    servers, signal: new AbortController().signal };
  const bare = await reviewFindings({ ...opts, notes: "" });
  assert.equal(calls, 0);
  assert.match(bare.summary, /cached Ghidra/);
  assert.match(bare.summary, /Paste redacted/);
  assert.deepEqual(events.filter(e => e.type === "tool_call").map(e => e.data.tool), ["mcp_pentest_inventory"]);
  events.length = 0;
  const reviewed = await reviewFindings(opts);
  assert.equal(calls, 1);
  assert.equal(reviewed.usage.completion, 31);
  assert.deepEqual(events.filter(e => e.type === "tool_call").map(e => e.data.tool), ["mcp_pentest_inventory", "mcp_pentest_report"]);
  assert.doesNotMatch(JSON.stringify(events), /private metadata|Fabricated quote/);
  assert.match(reviewed.summary, /Scope|offline test/);
  assert.match(reviewed.summary, /Mina/);
  assert.match(reviewed.summary, /Signed retention schedule/);
  assert.match(reviewed.summary, /unsupported evidence/);
  assert.doesNotMatch(reviewed.summary, /Reported finding 2|Fabricated quote/);
  reply.text = JSON.stringify({ ...sample, scope: "hidden", findings: [{ ...one, owner: "Unseen" }] });
  const uncertain = await reviewFindings(opts);
  assert.match(uncertain.summary, /Scope needs confirmation/);
  assert.match(uncertain.summary, /Confirm an owner/);
  assert.doesNotMatch(uncertain.summary, /hidden|Unseen/);
  for (const key of ["mcp_list", "mcp_pentest_inventory", "mcp_pentest_report"]) {
    await assert.rejects(reviewFindings({ ...opts, policy: { level: "full", denyTools: [key] } }), /denied/);
  }
  await assert.rejects(reviewFindings({ ...opts, signal: AbortSignal.abort() }), /aborted/);
  await assert.rejects(reviewFindings({ ...opts, notes: "a".repeat(9000) }), /context/);
  assert.equal(calls, 2);
  reply.text = '{"scope":"truncated';
  assert.equal((await reviewFindings(opts)).incomplete, true);
  reply.text = JSON.stringify({ ...sample, command: "not allowed" });
  assert.equal((await reviewFindings(opts)).incomplete, true);
  reply.toolCalls.push({ name: "other", id: "fake", arguments: {} });
  await assert.rejects(reviewFindings(opts), /No requested action ran/);
  assert.ok(events.every(e => e.type !== "tool_call" || /^mcp_pentest_(inventory|report)$/.test(String(e.data.tool))));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-review-"));
  const home = path.join(root, "home");
  Object.assign(process.env, { CLASP_HOME: home, CLASP_PROVIDER_PROVIDER: "mock", CLASP_ALLOW_MOCK: "1" });
  globalThis.fetch = async () => { throw new Error("Offline test"); };
  try {
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ provider: { provider: "mock", model: "test" } }));
    const { EngineSession } = await import("../main/engine-session");
    const log: EngineEvent[] = [];
    let done!: () => void;
    const completed = new Promise<void>(resolve => { done = resolve; });
    const session = new EngineSession({
      projectRoot: root, provider, emit: event => { log.push(event); }, askPermission: async () => "deny",
      releaseRunBrowser: () => done()
    });
    reply = { text: JSON.stringify(sample), usage: { prompt: 17, completion: 31 }, toolCalls: [] };
    await assert.rejects(session.runTask("@pentest", [], { evolveMode: true }), /Evolve/);
    await assert.rejects(session.runTask("@pentest", [], { goalMode: true }), /Goal/);
    await session.runTask("@pentest " + notes, [], { scoutFront: true, researchStance: "deep", fullAccessForRun: true });
    const timeout = setTimeout(() => { throw new Error("Review did not terminate"); }, 8000);
    await completed;
    clearTimeout(timeout);
    assert.equal(session.getState().running, false);
    assert.deepEqual(log.filter(e => e.type === "tool_call").map(e => e.data.tool), ["mcp_pentest_inventory", "mcp_pentest_report"]);
    assert.equal(log.at(-1)?.type, "result", JSON.stringify(log.at(-1)?.data));
    assert.equal(log.at(-1)?.data.workspaceMutated, false);
    assert.match(String(log.at(-1)?.data.summary), /Signed retention schedule/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log("PASS @pentest picker, isolation, cached metadata, policy, evidence anchoring, duplicate handling, malformed output and cancellation");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

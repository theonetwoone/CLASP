// CLASP end-to-end smoke: a full agent run against the deterministic mock
// provider in a temp project dir. Fully offline by default; with
// CLASP_SMOKE_LIVE=1 plus CLASP_PROVIDER_API_KEY / CLASP_PROVIDER_BASE_URL it
// also runs one tiny live OpenAI-compatible call to prove the transport.
// Exits nonzero on any failed assertion.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { KEEP_TAIL_MESSAGES, maybeCompact } from "../core/agent/compaction";
import { CLASP_PERSONALITY } from "../core/agent/personality";
import { runAgent } from "../core/agent/loop";
import { compileContext } from "../core/context/compiler";
import { loadConfig } from "../core/config";
import { Emitter, EngineEvent } from "../core/events";
import { serveField } from "../core/memory/field";
import { CapsuleStore } from "../core/memory/store";
import { bootSqlJs } from "../core/sqljs";
import { ChatMessage } from "../core/providers/types";
import { MockProvider } from "../core/providers/mock";
import { OpenAIProvider } from "../core/providers/openai";
import { listSessions, loadSessionBundle, recordSession } from "../core/sessions";
import { registerFetchTool } from "../core/tools/fetch";
import { registerFsTools } from "../core/tools/fs";
import { registerMemoryTools } from "../core/tools/memory";
import { Registry } from "../core/tools/registry";
import { registerShellTools } from "../core/tools/shell";
import { registerTodoTool, TodoStore } from "../core/tools/todo";
import { makeCapsule, runPhase4Checks } from "./smoke4";

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
}

async function runOfflineSmoke(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-"));
  fs.writeFileSync(path.join(root, "notes.txt"), "old content\n");

  const registry = new Registry();
  registerFsTools(registry);
  registerShellTools(registry);
  registerTodoTool(registry, new TodoStore());
  registerFetchTool(registry);

  // Script: write → read → blocked command → finish. Rules match the last
  // user/tool message, so they fire in exactly this order.
  const provider = new MockProvider([
    {
      match: (m) => m.role === "user" && m.content.includes("Update notes.txt"),
      reply: {
        text: "Updating the file.",
        toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hi clasp\n" } }],
      },
    },
    {
      match: (m) => m.role === "tool" && m.name === "write_file",
      reply: { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
    },
    {
      // The loop may insert an internal FINDING CHECK after two tool-only
      // turns. Match the latest actual observation instead of assuming it is
      // the final message in the provider packet.
      match: (_m, all) =>
        [...all].reverse().find((item) => item.role === "tool")?.name === "read_file",
      reply: { toolCalls: [{ name: "run_command", arguments: { command: "rm -rf /" } }] },
    },
    {
      match: (m) => m.role === "tool" && m.name === "run_command",
      reply: {
        toolCalls: [{ name: "finish", arguments: { summary: "notes.txt updated and verified" } }],
      },
    },
  ]);

  const emitter = new Emitter();
  const events: EngineEvent[] = [];
  emitter.on((e) => events.push(e));

  const runId = "smoke_run";
  recordSession(root, runId, emitter);

  const approvals: string[] = [];
  const result = await runAgent({
    task: "Update notes.txt to contain 'hi clasp', read it back, then finish.",
    projectRoot: root,
    provider,
    registry,
    config: loadConfig(root),
    systemPrompt: CLASP_PERSONALITY,
    approval: async (req) => {
      approvals.push(req.summary);
      return "deny";
    },
    emitter,
    runId,
  });

  // --- file effects ---------------------------------------------------------
  const notes = fs.readFileSync(path.join(root, "notes.txt"), "utf8");
  check("notes.txt written via write_file", notes === "hi clasp\n", JSON.stringify(notes));

  // --- tool calls happened --------------------------------------------------
  const toolCalls = events.filter((e) => e.type === "tool_call").map((e) => String(e.data.tool));
  for (const expected of ["write_file", "read_file", "run_command", "finish"]) {
    check(`tool_call: ${expected}`, toolCalls.includes(expected), toolCalls.join(","));
  }

  // --- finish / result ------------------------------------------------------
  check("result stopReason is finished", result.stopReason === "finished", result.stopReason);
  check(
    "finish summary propagated",
    result.summary === "notes.txt updated and verified",
    result.summary,
  );
  const resultEvent = events.find((e) => e.type === "result");
  check("result event emitted", !!resultEvent);
  check(
    "result mascot is success",
    resultEvent?.mascotActivity === "success" && resultEvent?.mascotStickyMs === 1800,
    resultEvent ? `${resultEvent.mascotActivity}/${resultEvent.mascotStickyMs}` : "missing",
  );

  // --- event ordering -------------------------------------------------------
  check("first event is run", events[0]?.type === "run", events[0]?.type);
  check("last event is result", events[events.length - 1]?.type === "result");
  const indexOf = (type: string, tool: string) =>
    events.findIndex((e) => e.type === type && e.data.tool === tool);
  check(
    "tool_call precedes tool_result (write_file)",
    indexOf("tool_call", "write_file") >= 0 &&
      indexOf("tool_call", "write_file") < indexOf("tool_result", "write_file"),
  );
  check(
    "write_file tool_call mascot is editing",
    events.find((e) => e.type === "tool_call" && e.data.tool === "write_file")?.mascotActivity ===
      "editing",
  );
  check(
    "token events streamed before first tool_call",
    events.some((e) => e.type === "token") &&
      events.findIndex((e) => e.type === "token") < indexOf("tool_call", "write_file"),
  );
  check("every event is mascot-annotated", events.every((e) => !!e.mascotActivity && !!e.mascotStatus));

  // --- session jsonl + task index -------------------------------------------
  const sessionFile = path.join(root, ".clasp", "sessions", `${runId}.jsonl`);
  const sessionLines = fs.existsSync(sessionFile)
    ? fs.readFileSync(sessionFile, "utf8").split("\n").filter(Boolean)
    : [];
  check("session jsonl written", sessionLines.length >= 8, `${sessionLines.length} lines`);
  check("session excludes token events", sessionLines.every((l) => !l.includes('"type":"token"')));
  const listed = listSessions(root);
  check(
    "session listed under initial ask text",
    listed.some((s) => s.runId === runId && /notes\.txt|hi clasp/i.test(s.task)),
    listed.map((s) => s.task).join(" | "),
  );
  const bundle = loadSessionBundle(root, runId);
  check(
    "session bundle recovers task + events",
    !!bundle.meta?.task && bundle.events.length >= 8,
    `task=${bundle.meta?.task} events=${bundle.events.length}`,
  );
  check(
    "session index.json written",
    fs.existsSync(path.join(root, ".clasp", "sessions", "index.json")),
  );

  // --- blocked command refused, no approval asked ---------------------------
  const rmResult = events.find((e) => e.type === "tool_result" && e.data.tool === "run_command");
  check(
    "rm -rf / refused outright",
    rmResult?.data.ok === false && /refused/.test(String(rmResult?.data.error ?? "")),
    String(rmResult?.data.error ?? "no result event"),
  );
  check("no approval requested for blocked command", approvals.length === 0, approvals.join(","));

  // --- checkpoint before the write ------------------------------------------
  const journalFile = path.join(root, ".clasp", "checkpoints", runId, "journal.json");
  const journal = fs.existsSync(journalFile)
    ? (JSON.parse(fs.readFileSync(journalFile, "utf8")) as Array<{ relPath: string; checkpoint: string | null }>)
    : [];
  const entry = journal.find((j) => j.relPath === "notes.txt");
  check("checkpoint journal entry for notes.txt", !!entry);
  check(
    "checkpoint snapshot exists with pre-write content",
    !!entry?.checkpoint &&
      fs.existsSync(entry.checkpoint) &&
      fs.readFileSync(entry.checkpoint, "utf8") === "old content\n",
  );

  // --- mock was driven through the loop -------------------------------------
  check("mock provider completed the scripted tool turns", provider.calls.length >= 4, String(provider.calls.length));

  fs.rmSync(root, { recursive: true, force: true });
}

async function runLiveSmoke(): Promise<void> {
  const apiKey = process.env.CLASP_PROVIDER_API_KEY;
  const baseUrl = process.env.CLASP_PROVIDER_BASE_URL;
  if (process.env.CLASP_SMOKE_LIVE !== "1" || !apiKey || !baseUrl) {
    console.log("live transport check: skipped (set CLASP_SMOKE_LIVE=1 + CLASP_PROVIDER_API_KEY + CLASP_PROVIDER_BASE_URL)");
    return;
  }
  const provider = new OpenAIProvider({
    provider: "openai",
    model: process.env.CLASP_PROVIDER_MODEL ?? "gpt-4o-mini",
    apiKey,
    baseUrl,
  });
  try {
    const res = await provider.chat(
      [{ role: "user", content: "Reply with the word OK" }],
      [],
      { maxTokens: 16 },
    );
    check("live transport: reply contains OK", /ok/i.test(res.text), res.text.slice(0, 80));
  } catch (err) {
    check("live transport: reply contains OK", false, err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Phase 3 — the CLASP brain: capsules, store, field, compiler, compaction
// ---------------------------------------------------------------------------

/** Memory round-trip: run 1 writes a capsule via the tool; run 2 (new agent,
 *  same store) is served that capsule in its compiled context. A bare finish
 *  records use but cannot inflate wins without verification evidence. */
async function runMemoryRoundTrip(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-mem-"));
  fs.writeFileSync(path.join(root, "widget.ts"), "export function frobWidget(): void {}\n");
  const store = new CapsuleStore(root);
  // Isolate from ~/.clasp baseline so EXPECTATIONS does not force assessment in mocks.
  const config = { ...loadConfig(root), baselineDir: undefined };

  // --- run 1: the model learns how to frob widgets ---------------------------
  const reg1 = new Registry();
  registerMemoryTools(reg1, store);
  const provider1 = new MockProvider([
    {
      match: (m) => m.role === "user" && m.content.includes("frob"),
      reply: {
        toolCalls: [
          {
            name: "memory_write",
            arguments: {
              kind: "skill",
              title: "Widget frobbing",
              trigger:
                "When seating a widget in the alignment jig and you need a controlled frob — not freehand twisting",
              essence:
                "Decide to frob clockwise with the jig seated — avoid freehand torque that strips the stem",
              procedure:
                "1. Observe the widget seat flush in the jig\n" +
                "2. Transition: frob clockwise one quarter turn\n" +
                "3. Checkpoint: stem resistance rises without slip\n" +
                "calibration:\nsource_supported: flush seat; rising resistance\nunresolved: exact torque Newton-meters not in source",
              evidence: "https://example.com/widget-frob#jig",
              exactAtoms: [
                { kind: "citation", value: "quarter-turn clockwise", sourceRef: "§jig" },
                { kind: "threshold", value: "flush seat before frob", label: "preflight" },
                { kind: "snippet", value: "frob clockwise one quarter turn" },
                { kind: "calibration", value: "resistance rises without slip" },
              ],
            },
          },
        ],
      },
    },
    {
      match: (m) => m.role === "tool" && m.name === "memory_write",
      reply: {
        toolCalls: [{
          name: "finish",
          arguments: { summary: "stored frobbing knowledge", noWorkspaceChange: true },
        }],
      },
    },
  ]);
  const run1 = await runAgent({
    task: "Learn how to frob the widget and remember it.",
    projectRoot: root,
    provider: provider1,
    registry: reg1,
    config,
    systemPrompt: CLASP_PERSONALITY,
    approval: async () => "allow",
    emitter: new Emitter(),
  });
  check("run 1 finished", run1.stopReason === "finished", run1.stopReason);
  check(
    "memory_write offered without capability_open dance",
    provider1.offeredTools.some((names) => names.includes("memory_write")) &&
      !provider1.calls.flat().some((m) => m.role === "tool" && m.name === "capability_open"),
    JSON.stringify(provider1.offeredTools[0]?.slice(0, 24)),
  );
  const capsule = store.all()[0];
  check("capsule persisted by memory_write", !!capsule && store.all().length === 1);
  check("new write lands pending", capsule?.status === "pending", capsule?.status);
  if (capsule) {
    const updated = store.update(capsule.id, { essence: "Frob widgets gently — edited" });
    check("capsule update patches essence", updated?.essence === "Frob widgets gently — edited");
    store.setStatus(capsule.id, "approved", {
      schemaVersion: 1,
      assessedAt: new Date(0).toISOString(),
      rounds: 1,
      detail: "smoke fixture reconstruction",
    });
  }

  // --- run 2: a fresh agent is served the capsule holographically ------------
  const reg2 = new Registry();
  registerMemoryTools(reg2, store);
  const provider2 = new MockProvider(); // default: finish immediately
  const emitter2 = new Emitter();
  const events2: EngineEvent[] = [];
  emitter2.on((e) => events2.push(e));
  let compiledPrompt = "";
  let servedIds: string[] = [];
  const run2 = await runAgent({
    task: "frob the widget in widget.ts",
    projectRoot: root,
    provider: provider2,
    registry: reg2,
    config,
    systemPrompt: "",
    compileContext: (task) => {
      const c = compileContext({ root, task, store, config, modelDose: "standard" });
      compiledPrompt = c.systemPrompt;
      servedIds = c.manifest.servedMemory.map((s) => s.id);
      return c;
    },
    memoryStore: store,
    approval: async () => "allow",
    emitter: emitter2,
  });
  check("run 2 finished", run2.stopReason === "finished", run2.stopReason);
  check(
    "compiled context has ## MEMORY with the essence",
    compiledPrompt.includes("## MEMORY") &&
      compiledPrompt.includes("Frob widgets gently — edited"),
  );
  check(
    "memory block sits between repomap and constraints",
    compiledPrompt.indexOf("## REPOSITORY MAP") < compiledPrompt.indexOf("## MEMORY") &&
      compiledPrompt.indexOf("## MEMORY") < compiledPrompt.indexOf("## CONSTRAINTS"),
  );
  check("served manifest lists the capsule", !!capsule && servedIds.includes(capsule.id));
  check(
    "status event carried the context manifest",
    events2.some((e) => e.type === "status" && !!e.data.manifest),
  );
  const credited = capsule ? store.get(capsule.id) : undefined;
  check("recordUse bumped uses after finish", credited?.uses === 1, `uses=${credited?.uses}`);
  check(
    "unverified clean finish does not inflate capsule wins",
    credited?.wins === 0,
    `wins=${credited?.wins}`,
  );

  const reg3 = new Registry();
  registerFsTools(reg3);
  registerMemoryTools(reg3, store);
  const provider3 = new MockProvider([
    {
      match: (m) => m.role === "user" && m.content.includes("inspect the frob"),
      reply: { toolCalls: [{ name: "read_file", arguments: { path: "widget.ts" } }] },
    },
    {
      match: (m) => m.role === "tool" && m.name === "read_file",
      reply: {
        toolCalls: [
          {
            name: "finish",
            arguments: {
              summary: "Inspected the frob implementation.",
              verified: "read_file confirmed widget.ts on disk",
              noWorkspaceChange: true,
            },
          },
        ],
      },
    },
  ]);
  const run3 = await runAgent({
    task: "inspect the frob implementation in widget.ts",
    projectRoot: root,
    provider: provider3,
    registry: reg3,
    config,
    systemPrompt: "",
    compileContext: (task) =>
      compileContext({ root, task, store, config, modelDose: "standard" }),
    memoryStore: store,
    approval: async () => "allow",
    emitter: new Emitter(),
  });
  const evidenceCredited = capsule ? store.get(capsule.id) : undefined;
  check(
    "verified finish can earn an evidence-backed capsule win",
    run3.stopReason === "finished" &&
      run3.memoryCredit?.winRecorded === true &&
      evidenceCredited?.wins === 1,
    JSON.stringify({ result: run3.memoryCredit, wins: evidenceCredited?.wins }),
  );

  fs.rmSync(root, { recursive: true, force: true });
}

/** Same-id upsert unions layers; distinct ids stay distinct. */
function runUpsertMergeCheck(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-merge-"));
  const store = new CapsuleStore(root);
  const id1 = store.upsert(
    makeCapsule({
      id: "cap_original",
      kind: "skill",
      title: "Widget frobbing",
      trigger: "widget frobbing basics",
      essence: "frob widgets gently",
      confidence: 0.5,
    }),
  );
  const id2 = store.upsert(
    makeCapsule({
      id: "cap_original",
      kind: "skill",
      title: "Widget frobbing",
      trigger: "widget frobbing basics",
      essence: "frob widgets gently, never force",
      procedure: "STEP: align then frob clockwise",
      confidence: 0.8,
    }),
  );
  check("same-id upsert stays one capsule", store.all().length === 1, `${store.all().length}`);
  check("merge kept the original id", id1 === "cap_original" && id2 === "cap_original", id2);
  const merged = store.get("cap_original");
  check(
    "incoming procedure merged in",
    !!merged?.procedure?.includes("STEP: align then frob clockwise"),
    merged?.procedure,
  );
  check(
    "both essences are retained on same-id union",
    !!merged?.essence?.includes("frob widgets gently") &&
      !!merged?.essence?.includes("never force"),
    merged?.essence,
  );
  check("merge took max confidence", merged?.confidence === 0.8, `${merged?.confidence}`);

  store.upsert(
    makeCapsule({
      id: "cap_unrelated",
      kind: "skill",
      title: "Database migrations",
      trigger: "postgres migration schema",
      essence: "always write down-migrations",
    }),
  );
  check("unrelated capsule stays separate", store.all().length === 2, `${store.all().length}`);

  fs.rmSync(root, { recursive: true, force: true });
}

/** Field depth: the more relevant capsule renders deeper (procedure visible);
 *  the peripheral one only trigger+essence, inside a small token budget. */
function runFieldDepthCheck(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-field-"));
  const store = new CapsuleStore(root);
  store.upsert(
    makeCapsule({
      id: "cap_frob",
      kind: "skill",
      title: "Frobbing widgets",
      trigger: "widget frobbing procedure",
      essence: "how to frob widgets safely",
      procedure: "FROB_PROCEDURE_MARKER align then frob",
      context: "use the jig when the widget is cold",
    }),
  );
  store.upsert(
    makeCapsule({
      id: "cap_polish",
      kind: "skill",
      title: "Polishing widgets",
      trigger: "widget polishing notes",
      essence: "POLISH_ESSENCE_MARKER shine after shaping",
      procedure: "POLISH_PROCEDURE_MARKER circular motion only",
    }),
  );

  const field = serveField(store, "widget frobbing", { tokenBudget: 200 });
  const frob = field.served.find((s) => s.id === "cap_frob");
  const polish = field.served.find((s) => s.id === "cap_polish");
  check("field served both capsules", !!frob && !!polish, field.served.map((s) => s.id).join(","));
  check(
    "more relevant capsule rendered deeper",
    !!frob && !!polish && frob.depth > polish.depth,
    `frob=${frob?.depth} polish=${polish?.depth}`,
  );
  check(
    "deep render includes the procedure layer",
    field.text.includes("FROB_PROCEDURE_MARKER"),
  );
  check(
    "peripheral capsule is trigger+essence only",
    field.text.includes("POLISH_ESSENCE_MARKER") && !field.text.includes("POLISH_PROCEDURE_MARKER"),
  );
  check("field stayed within the token budget", field.text.length <= 200 * 4, `${field.text.length} chars`);

  // Prerequisite wires: a dependency is pulled in transitively and flagged.
  const store2 = new CapsuleStore(fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-dep-")));
  store2.upsert(
    makeCapsule({
      id: "cap_main",
      kind: "skill",
      title: "Main skill",
      trigger: "quantum calibration",
      essence: "calibrate the quantum flux",
      baseDependencies: ["cap_prereq"],
    }),
  );
  store2.upsert(
    makeCapsule({
      id: "cap_prereq",
      kind: "concept",
      title: "Flux basics",
      trigger: "flux fundamentals",
      essence: "PREREQ_MARKER flux must be positive",
    }),
  );
  const depField = serveField(store2, "quantum calibration", { tokenBudget: 300 });
  const prereq = depField.served.find((s) => s.id === "cap_prereq");
  check(
    "dependency pulled in transitively and flagged",
    !!prereq && prereq.pulled && depField.text.includes("PREREQ_MARKER"),
    depField.served.map((s) => `${s.id}:${s.pulled}`).join(","),
  );

  fs.rmSync(root, { recursive: true, force: true });
}

/** Compiler: framework map + memory/skills stubs when empty; stable block order. */
function runCompilerCheck(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-compile-"));
  fs.writeFileSync(path.join(root, "alpha.ts"), "export function alphaHelper(): number { return 1; }\n");
  const store = new CapsuleStore(root);
  const config = loadConfig(root);

  const c = compileContext({ root, task: "use alphaHelper", store, config, modelDose: "standard" });
  const noBase = compileContext({
    root,
    task: "impress me with a showcase",
    store,
    config: { ...config, baselineDir: undefined },
    modelDose: "standard",
  });
  check(
    "no baseline serves CRAFT FLOOR anti-template block",
      noBase.systemPrompt.includes("## CRAFT FLOOR") &&
      noBase.manifest.blocks.includes("craftFloor") &&
      !noBase.manifest.blocks.includes("expectations") &&
      noBase.systemPrompt.includes("remain allowed without SETUP"),
  );
  check(
    "empty store serves MEMORY stub with tool pointers",
    c.systemPrompt.includes("## MEMORY") &&
      c.systemPrompt.includes("memory_read") &&
      c.systemPrompt.includes("No approved capsules ranked"),
  );
  check(
    "framework map explains layers",
    c.systemPrompt.includes("## CLASP FRAMEWORK") &&
      c.systemPrompt.includes("memory_read") &&
      c.systemPrompt.includes("skill_load") &&
      c.systemPrompt.includes("live schema"),
  );
  check(
    "framework map teaches success playbook for all providers",
    c.systemPrompt.includes("How to succeed") &&
      c.systemPrompt.includes("Ask playbooks") &&
      c.systemPrompt.includes("Open UI / showcase") &&
      /Efficiency \(do \/ don't\)/i.test(c.systemPrompt),
  );
  check(
    "framework map teaches 4+2 serve intents and E/A",
    c.systemPrompt.includes("Memory physics") &&
      c.systemPrompt.includes("spark") &&
      c.systemPrompt.includes("perform") &&
      c.systemPrompt.includes("harden") &&
      c.systemPrompt.includes("audit") &&
      /Exact|E\/A|Archive/i.test(c.systemPrompt),
  );
  check(
    "memory stub mentions serveIntent",
    c.systemPrompt.includes("serveIntent") || c.systemPrompt.includes("spark|perform"),
  );
  check(
    "empty skills stub points to skill_save",
    c.systemPrompt.includes("## SKILLS") && c.systemPrompt.includes("skill_save"),
  );
  check("environment block present", c.systemPrompt.includes("## ENVIRONMENT"));
  check(
    "repomap block present with symbols",
    c.systemPrompt.includes("## REPOSITORY MAP") && c.systemPrompt.includes("alphaHelper"),
  );
  const order = [
    c.systemPrompt.indexOf("You are CLASP"),
    c.systemPrompt.indexOf("## CLASP FRAMEWORK"),
    c.systemPrompt.indexOf("## ENVIRONMENT"),
    c.systemPrompt.indexOf("## REPOSITORY MAP"),
    c.systemPrompt.indexOf("## CONSTRAINTS"),
  ];
  check(
    "block order stable: personality → framework → env → repomap → constraints",
    order.every((i) => i >= 0) &&
      order[0] < order[1] &&
      order[1] < order[2] &&
      order[2] < order[3] &&
      order[3] < order[4],
    order.join(" < "),
  );
  check(
    "manifest tracks blocks and estimates",
    c.manifest.blocks.includes("framework") &&
      c.manifest.blocks.includes("environment") &&
      c.manifest.blocks.includes("memory") &&
      c.manifest.blocks.includes("skills") &&
      c.manifest.blocks.includes("constraints") &&
      c.manifest.estimates.total > 0,
  );
  check(
    "default research judgment before constraints",
    c.manifest.blocks.includes("research") &&
      c.systemPrompt.indexOf("## RESEARCH JUDGMENT") < c.systemPrompt.indexOf("## CONSTRAINTS"),
  );

  fs.rmSync(root, { recursive: true, force: true });
}

/** Compaction: old tool results elided, recent kept verbatim; over-budget
 *  histories get an aux summary marked REFERENCE ONLY with todos re-injected. */
async function runCompactionCheck(): Promise<void> {
  // --- prune-only path -------------------------------------------------------
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "the task" },
  ];
  for (let i = 0; i < 10; i++) {
    messages.push({
      role: "assistant",
      content: `step ${i}`,
      toolCalls: [{ id: `c${i}`, name: "read_file", arguments: {} }],
    });
    messages.push({
      role: "tool",
      toolCallId: `c${i}`,
      name: "read_file",
      content: `RESULT_${i}_` + "x".repeat(2000),
    });
  }
  const pruneProvider = new MockProvider();
  const pruned = await maybeCompact(messages, pruneProvider, 6000, []);
  check("prune path compacted", pruned.compacted);
  const first = pruned.messages.find((m) => m.content.startsWith("RESULT_0_"));
  const last = pruned.messages.find((m) => m.content.startsWith("RESULT_9_"));
  check(
    "old tool result elided head+tail",
    !!first && first.content.includes("[... elided") && first.content.length < 900,
    `${first?.content.length}`,
  );
  check(
    "recent tool results kept verbatim",
    !!last && last.content.length === 2009 && !last.content.includes("[... elided ...]"),
    `${last?.content.length}`,
  );
  check("prune path made no aux call", pruneProvider.calls.length === 0, `${pruneProvider.calls.length}`);

  // --- aux-summary path ------------------------------------------------------
  // The history is sized against the product's own retention constant instead of a
  // magic number. The head (system + first user) and the verbatim tail
  // (KEEP_TAIL_MESSAGES) are preserved, so a history that only fills the tail takes
  // the deterministic prune path and never calls the auxiliary distiller — which is
  // correct behaviour, and exactly what made this fixture silently stale before.
  const BODY_TURNS = Math.ceil(KEEP_TAIL_MESSAGES / 2) + 6; // 2 messages per turn
  const headMessages = 2;
  check(
    "aux-distill fixture leaves a distillable middle",
    headMessages + BODY_TURNS * 2 - KEEP_TAIL_MESSAGES > KEEP_TAIL_MESSAGES / 2,
    `head=${headMessages} body=${BODY_TURNS * 2} keepTail=${KEEP_TAIL_MESSAGES}`,
  );
  const long: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "the task" },
  ];
  for (let i = 0; i < BODY_TURNS; i++) {
    long.push({
      role: "assistant",
      content: `reasoning ${i} ` + "y".repeat(1800),
      toolCalls: [{ id: `d${i}`, name: "edit_file", arguments: {} }],
    });
    long.push({ role: "tool", toolCallId: `d${i}`, name: "edit_file", content: "ok" });
  }
  const auxProvider = new MockProvider([
    {
      match: (m) => m.role === "user" && /reconstructive memory capsules|Cue\/Grasp\/Enact/i.test(m.content),
      reply: {
        text: JSON.stringify({
          capsules: [{
            kind: "skill",
            title: "frob the widget",
            cue: "widget alignment / frob",
            grasp: "align the jig then frob — do not force",
            enact: "edit widget.ts; verify",
            scar: "forcing failed earlier",
            exact: [{ kind: "source_anchor", value: "widget.ts", label: "path" }],
          }],
        }),
      },
    },
  ]);
  const summarized = await maybeCompact(long, auxProvider, 2500, ["align the jig", "frob"]);
  check("summary path compacted", summarized.compacted);
  const summaryMsg = summarized.messages.find((m) => m.content.includes("REFERENCE ONLY"));
  check("summary carries REFERENCE ONLY preamble", !!summaryMsg);
  check(
    "aux distill renders capsule peel with todos",
    !!summaryMsg &&
      summaryMsg.content.includes("RUN MEMORY") &&
      summaryMsg.content.includes("cue:") &&
      summaryMsg.content.includes("grasp:") &&
      summaryMsg.content.includes("frob the widget") &&
      summaryMsg.content.includes("Current todo list") &&
      summaryMsg.content.includes("align the jig"),
  );
  check("aux provider called once", auxProvider.calls.length === 1, `${auxProvider.calls.length}`);
  check(
    "distilled capsules returned",
    (summarized.distilled?.length ?? 0) >= 1 &&
      !!summarized.distilled?.[0]?.grasp,
  );
  check(
    "recent turns survive summarization",
    summarized.messages.some((m) => m.content.startsWith(`reasoning ${BODY_TURNS - 1}`)),
  );
  check("under-budget history untouched", (await maybeCompact([
    { role: "system", content: "s" },
    { role: "user", content: "t" },
  ], auxProvider, 32768, [])).compacted === false);

  // Exact harvest deleted — elision must not invent anchors from tool bodies.
  const { pruneToolResults } = await import("../core/agent/compaction");
  const withPath: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
  ];
  for (let i = 0; i < 8; i++) {
    withPath.push({
      role: "assistant",
      content: `step ${i}`,
      toolCalls: [{ id: `p${i}`, name: "read_file", arguments: { path: "src/app.ts" } }],
    });
    withPath.push({
      role: "tool",
      toolCallId: `p${i}`,
      name: "read_file",
      content: `FILE src/app.ts\n` + "z".repeat(2000) + `\nerror: boom at line 9`,
    });
  }
  const prunedExact = pruneToolResults(withPath);
  const elided = prunedExact.find(
    (m) => m.role === "tool" && /elided old tool body/i.test(m.content),
  );
  check(
    "elided tool keeps head/salient without invented exact anchors",
    !!elided &&
      !/EXACT ANCHORS|\nexact:/i.test(elided.content) &&
      (/app\.ts|error/i.test(elided.content) || /salient/i.test(elided.content)),
    elided?.content.slice(0, 200),
  );
}
async function runSqliteMemoryIoCheck(): Promise<void> {
  await bootSqlJs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-sqlite-mem-"));
  const jsonLegacy = path.join(root, ".clasp", "memory.json");
  fs.mkdirSync(path.dirname(jsonLegacy), { recursive: true });
  const seed = makeCapsule({
    id: "cap_sqlite_seed",
    kind: "concept",
    title: "SQLite migrate seed",
    trigger: "sqlite memory migrate export import",
    essence: "Prefer SQLite; JSON for interchange",
    procedure: "1. migrate 2. export 3. import",
    status: "approved",
  });
  fs.writeFileSync(
    jsonLegacy,
    JSON.stringify({ version: 2, capsules: [seed] }, null, 2),
    "utf8",
  );
  const store1 = new CapsuleStore(root);
  const info1 = store1.persistenceInfo();
  check("sqlite backend after boot", info1.backend === "sqlite", info1.backend);
  check("migrated legacy memory.json", !!info1.migratedFromJson);
  check(
    "memory.sqlite exists after migrate",
    fs.existsSync(path.join(root, ".clasp", "memory.sqlite")),
  );
  check(
    "legacy json parked as .bak",
    fs.existsSync(`${jsonLegacy}.bak`) || !fs.existsSync(jsonLegacy),
  );
  const exportPath = path.join(root, "exported-memory.json");
  const exported = store1.exportJson(exportPath);
  check("exportJson writes file", exported.ok && fs.existsSync(exportPath), String(exported.count));
  const store2Root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-sqlite-import-"));
  const store2 = new CapsuleStore(store2Root);
  const imported = store2.importJson(exportPath, "replace");
  check("importJson replace loads capsules", imported.imported === 1 && store2.all().length === 1);
  check(
    "imported capsule title preserved",
    store2.all()[0]?.title === "SQLite migrate seed",
  );
}

async function main(): Promise<void> {
  await bootSqlJs();
  // Hermetic global state: model profiles and global skills written by the
  // loop land in a throwaway dir, never the real ~/.clasp.
  const claspHomeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-smoke-home-"));
  process.env.CLASP_HOME = claspHomeTmp;
  try {
    await runOfflineSmoke();
  } catch (err) {
    check("offline smoke completed without throwing", false, err instanceof Error ? err.message : String(err));
  }
  const phase3: Array<[string, () => void | Promise<void>]> = [
    ["memory round-trip", runMemoryRoundTrip],
    ["upsert merge", runUpsertMergeCheck],
    ["field depth", runFieldDepthCheck],
    ["compiler", runCompilerCheck],
    ["compaction", runCompactionCheck],
    ["sqlite memory io", runSqliteMemoryIoCheck],
  ];
  for (const [name, fn] of phase3) {
    try {
      await fn();
    } catch (err) {
      check(`phase-3 ${name} completed without throwing`, false, err instanceof Error ? err.message : String(err));
    }
  }
  await runPhase4Checks(check);
  await runLiveSmoke();

  console.log("\nCLASP smoke results");
  console.log("-------------------");
  let failed = 0;
  for (const c of checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok || !c.detail ? "" : `  [${c.detail}]`}`);
    if (!c.ok) failed += 1;
  }
  console.log("-------------------");
  console.log(`${checks.length - failed}/${checks.length} passed`);
  // `--report=<file>` writes the same verdict as the two lines above, so a
  // verifier can read this run's pass/total pair without depending on stdout
  // piping. `scripts/verify-harness.js` freezes that pair in its baseline.
  const reportArg = process.argv.find((argument) => argument.startsWith("--report="));
  if (reportArg) {
    const target = path.resolve(reportArg.slice("--report=".length));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `${JSON.stringify(
        {
          passed: checks.length - failed,
          total: checks.length,
          failed: checks
            .filter((c) => !c.ok)
            .map((c) => ({ name: c.name, detail: c.detail ? String(c.detail).slice(0, 400) : "" })),
          generatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  process.exit(failed > 0 ? 1 : 0);
}

void main();

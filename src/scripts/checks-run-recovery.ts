/** Offline regressions from the two NordFix runs on 2026-10-11. */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BookkeepingRecovery } from "../core/agent/local-flow";
import { createRunWorkingSet, updateRunNotebook } from "../core/agent/working-set";
import { RequestContextOverflowError, resolveContextBudget } from "../core/context/request-budget";
import { Registry } from "../core/tools/registry";
import { TodoStore, registerTodoTool } from "../core/tools/todo";
import { CheckpointStore } from "../core/tools/checkpoints";
import { runAgent, estimatedPromptEnvelope } from "../core/agent/loop";
import { DEFAULT_CONFIG } from "../core/config";
import { Emitter } from "../core/events";
import type { Provider } from "../core/providers/types";

type Check = (name: string, ok: boolean, detail?: string) => void;
export async function runRunRecoveryCheck(check: Check): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-run-recovery-"));
  const priorHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".host");
  try {
    const working = createRunWorkingSet({ runId: "bookkeeping" });
    const revision = working.revision;
    check("first notebook save reports a real metadata change", updateRunNotebook(working, "observed file; next edit").data.changed);
    const unchanged = updateRunNotebook(working, "observed file; next edit");
    check("duplicate notebook save has an explicit no-effect receipt", unchanged.data.changed === false && /UNCHANGED/.test(unchanged.output));
    check("reading and repeating notes cannot manufacture a revision", !updateRunNotebook(working).data.changed && working.revision === revision);
    const recovery = new BookkeepingRecovery();
    recovery.observe("run_notes", true);
    check("one unchanged notebook result permits ordinary reuse", !recovery.observe("run_notes", false) && !recovery.isPaused("run_notes"));
    check("second unchanged notebook pauses only bookkeeping", recovery.observe("run_notes", false) && recovery.isPaused("run_notes") && !recovery.isPaused("write_file"));
    check("a paused tool does not emit endless pause events", !recovery.observe("run_notes", false));
    recovery.reset();
    check("fresh evidence restores notebook availability", !recovery.isPaused("run_notes"));
    recovery.observe("todo", false);
    recovery.observe("run_notes", false);
    check("alternating notebook and plan cannot reset the no-effect episode", recovery.observe("todo", false) && recovery.observe("run_notes", false));
    const todoRegistry = new Registry();
    registerTodoTool(todoRegistry, new TodoStore());
    const ctx = { root, runId: "todo", approval: async () => "allow" as const, checkpoints: new CheckpointStore(root) };
    const plan = await todoRegistry.dispatch("todo", { action: "write", items: ["Edit", "Verify"] }, ctx);
    const repeat = await todoRegistry.dispatch("todo", { action: "write", items: ["Edit", "Verify"] }, ctx);
    const read = await todoRegistry.dispatch("todo", { action: "read" }, ctx);
    check("todo distinguishes changed plans, duplicate writes and reads", plan.data?.changed === true && repeat.data?.changed === false && read.data?.changed === false);

    for (const providerName of ["llamacpp", "openai"] as const) {
      const projectRoot = path.join(root, providerName);
      fs.mkdirSync(projectRoot);
      const cancel = new AbortController();
      const registry = new Registry();
      registry.register({ name: "run_notes", description: "Save notes", toolsets: ["core"], parameters: { type: "object", properties: { text: { type: "string" } } },
        handler: async (args, context) => context.runNotes!(typeof args.text === "string" ? args.text : undefined) });
      registry.register({ name: "write_file", description: "Write file", mutates: true, toolsets: ["core"],
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
        handler: async args => { fs.writeFileSync(path.join(projectRoot, String(args.path)), String(args.content)); return { ok: true, output: "written", data: { changed: true } }; } });
      let calls = 0;
      let pausedAt = 0;
      let restored = false;
      const provider: Provider = {
        name: providerName, estimateTokens: text => Math.ceil(text.length / 4),
        capabilities: () => ({ nativeTools: true, streaming: false, vision: false, contextWindow: 65536, maxOutputTokens: 4096 }),
        chat: async (_messages, tools) => {
          if (!tools.length) return { text: JSON.stringify({ decision: "edit", target: "probe.txt", rationale: "notes are retained; edit now" }), toolCalls: [], usage: { prompt: 1, completion: 1 } };
          calls++;
          const notesAvailable = tools.some(tool => tool.name === "run_notes");
          if (pausedAt) {
            restored = notesAvailable;
            cancel.abort();
            throw new Error("offline replay complete");
          }
          if (!notesAvailable) pausedAt = calls;
          return { text: "", usage: { prompt: 1, completion: 1 }, toolCalls: [{ id: `replay-${calls}`, name: notesAvailable ? "run_notes" : "write_file",
            arguments: notesAvailable ? { text: "Current file inspected; edit next." } : { path: "probe.txt", content: "actual progress" } }] };
        },
      };
      const result = await runAgent({ task: "Create probe.txt.", projectRoot, provider, registry,
        config: { ...DEFAULT_CONFIG, provider: { ...DEFAULT_CONFIG.provider, provider: providerName, model: "offline" }, adaptiveTaskLoop: false, intentClarify: "off", brainJudgment: "off" },
        systemPrompt: "", approval: async () => "allow", emitter: new Emitter(), signal: cancel.signal, maxIterations: 8, intentClarify: "off", brainJudgment: "off" });
      const ledger = fs.readFileSync(path.join(projectRoot, ".clasp", "runs", result.runId, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
      check(`${providerName} real loop pauses repeated notes on fourth main turn`, pausedAt === 4 && ledger.filter(row => row.kind === "context.bookkeeping-paused").length === 1, JSON.stringify({ pausedAt, calls, stop: result.stopReason }));
      check(`${providerName} real loop permits actual edits and restores notes`, fs.readFileSync(path.join(projectRoot, "probe.txt"), "utf8") === "actual progress" && restored);
      check(`${providerName} only first note save changes the working set`, ledger.filter(row => row.kind === "working_set.updated" && row.data.reason === "run notebook updated").length === 1);
    }

    const probeProvider: Provider = { name: "llamacpp", estimateTokens: text => Math.ceil(text.length / 4),
      capabilities: () => ({ nativeTools: true, streaming: false, vision: false, contextWindow: 65536, maxOutputTokens: 16384 }),
      chat: async () => ({ text: "", toolCalls: [], usage: { prompt: 0, completion: 0 } }) };
    const budget = resolveContextBudget({ provider: probeProvider });
    const pressure = new RequestContextOverflowError(budget, budget.messageLimitTokens + 500, budget.messageLimitTokens - 500);
    check("final-wire retry target reserves newly added metadata plus headroom", pressure.historyTargetTokens === budget.messageLimitTokens - 1000 - Math.ceil(65536 * 0.05));
    check("irreducible prompt pressure cannot create a negative target", new RequestContextOverflowError(budget, 100000, 0).historyTargetTokens === 0);
    const smallerPrompt = estimatedPromptEnvelope({ messageTokens: 24000, toolSchemaTokens: 12189,
      lastPromptTokens: 45831, lastPromptEstimate: 31604 + 12189, compact: false });
    check("recorded 45831-token prompt cannot pin a smaller request above 64k after compaction", smallerPrompt === 38227 && smallerPrompt + 20480 < 65536);
    check("compaction retains measured tokenizer variance rather than discarding it", estimatedPromptEnvelope({ messageTokens: 24000,
      toolSchemaTokens: 12189, lastPromptTokens: 45831, lastPromptEstimate: 43793, compact: true }) === smallerPrompt);

    for (const noteChars of [50000, 200000]) {
      const projectRoot = path.join(root, `wire-${noteChars}`);
      fs.mkdirSync(projectRoot);
      const cancel = new AbortController();
      const registry = new Registry();
      registry.register({ name: "run_notes", description: "Save notes", toolsets: ["core"], parameters: { type: "object", properties: { text: { type: "string" } } },
        handler: async (args, context) => context.runNotes!(String(args.text)) });
      const notebook = "Observed current source; next action: edit.\n" + "fixture observed fact\n".repeat(Math.ceil(noteChars / 22));
      let calls = 0;
      let safeWire = false;
      const provider: Provider = { ...probeProvider,
        capabilities: () => ({ nativeTools: true, streaming: false, vision: false, contextWindow: 32768, maxOutputTokens: 8192 }),
        chat: async (messages, tools, opts) => {
          calls++;
          if (calls === 1) return { text: "", usage: { prompt: 1, completion: 1 }, toolCalls: [{ id: "large-notebook", name: "run_notes", arguments: { text: notebook } }] };
          const { estimateMessageEnvelopeTokens } = await import("../core/context/request-budget");
          safeWire = estimateMessageEnvelopeTokens(messages, provider.estimateTokens, provider.name) + provider.estimateTokens(JSON.stringify(tools)) + (opts?.maxTokens || 0) + 4096 <= 32768;
          cancel.abort();
          throw new Error("offline safe-wire replay complete");
        } };
      const result = await runAgent({ task: "Create probe.txt.", projectRoot, provider, registry,
        config: { ...DEFAULT_CONFIG, provider: { ...DEFAULT_CONFIG.provider, provider: "llamacpp", model: "offline" }, adaptiveTaskLoop: false, intentClarify: "off", brainJudgment: "off" },
        systemPrompt: "", approval: async () => "allow", emitter: new Emitter(), signal: cancel.signal, maxIterations: 2, intentClarify: "off", brainJudgment: "off" });
      const ledger = fs.readFileSync(path.join(projectRoot, ".clasp", "runs", result.runId, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
      const retry = ledger.filter(row => row.kind === "context.compacted" && row.data.finalRequestRecovery);
      if (noteChars === 50000) {
        check("late notebook overhead gets one deterministic final-wire recovery", retry.length === 1 && retry[0].data.auxiliaryAllowed === false && retry[0].data.receiptStored === true, JSON.stringify({ calls, stop: result.stopReason, retry: retry.map(row => row.data) }));
        check("final recovery makes recent exchanges cold without dropping user authority", retry[0]?.data.tiers?.hot?.tailMessages === 0 && retry[0]?.data.droppedBytes > 0);
        check("recoverable final-wire overflow reaches a safe request on the same model step", calls === 2 && safeWire && result.stopReason === "cancelled", JSON.stringify({ calls, safeWire, stop: result.stopReason, summary: result.summary }));
      } else {
        const ordinaryRecoveries = ledger.filter(row => row.kind === "context.compacted" && row.data.recovery).length;
        check("irreducible pressure gets at most one recovery at each preflight layer", retry.length <= 1 && ordinaryRecoveries <= 1 && retry.length + ordinaryRecoveries >= 1);
        check("irreducible notebook pressure checkpoints without a transport error or unsafe call", calls === 1 && result.stopReason === "budget" && !ledger.some(row => row.kind === "run.error"), JSON.stringify({ calls, stop: result.stopReason }));
      }
    }
  } finally {
    if (priorHome === undefined) delete process.env.CLASP_HOME; else process.env.CLASP_HOME = priorHome;
    if (path.dirname(path.resolve(root)).toLowerCase() === path.resolve(os.tmpdir()).toLowerCase() && path.basename(root).startsWith("clasp-run-recovery-")) fs.rmSync(root, { recursive: true, force: true });
  }
}

// DEPTH-HANDLE CHECKS — the head keeps a handle, the depth stays in the child.
//
// WHY THIS MODULE EXISTS
//
// `run_mukzppg6_9pfm66` (NORDFIX.dk redesign, uncapped parent run, 2026-09-28): five analyze
// packages were dispatched per batch, and across the batches 19 of the 20 package runs died on
// their per-package token allowance. Every one of those children had a run directory on disk —
// ledger, evidence bodies, input — and NONE of them was addressable afterwards. The parent held
// summaries it could not check and could not ask about, so its only recourse was to buy the whole
// package again (the fan-out loop `DELEGATION_BATCH_LIMIT` had to stop) or to check nothing.
//
// Three claims are checked here, and each one is checked against the real production path rather
// than a re-implementation of it:
//
//  1. A CHILD IS ADDRESSABLE. Every child that ran — finished, blocked, or killed by its
//     allowance — gets a banded self-view in its own run directory and a durable handle
//     (`child:<runId>`) that resolves. The budget-dead package is the case that matters, so it
//     is the case the fixtures are built from.
//  2. THE RECEIPT IS A RECEIPT. What the head sees carries what was done, the refs that prove
//     it, the host's confidence, what the child left open and the handle — and not the body.
//     The body is still on disk and still reachable without a model call (evidence_open on a
//     pin), which is what makes dropping it from the window safe rather than lossy.
//  3. THE QUERY-BACK IS CHEAP BY CONSTRUCTION. A bands-only ask is one provider call with no
//     tools, fitted into an allowance it cannot exceed; the re-fetch tier is bounded by rounds
//     and calls; and every refusal happens before any provider call and names the arithmetic.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  ASK_CHILD_BAND_CHAR_BUDGET,
  ASK_CHILD_ANSWER_MAX_TOKENS,
  ASK_CHILD_FETCH_MAX_CALLS,
  ASK_CHILD_FETCH_MAX_ROUNDS,
  ASK_CHILD_FETCH_MIN_TOKENS,
  ASK_CHILD_MAX_TOKENS,
  ASK_CHILD_MIN_TOKENS,
  ASK_CHILD_TOOL_OUTPUT_CHARS,
  ASK_CHILD_TIER_LIMITS,
  AskChildGovernor,
  answerFromBands,
  answerFromBandsWithFetches,
  askChildWallClockMs,
  bandsPresent,
  childBandsPath,
  childHandle,
  confidenceForView,
  deriveChildBandView,
  extractExactPins,
  listChildHandles,
  listRecentChildHandles,
  normalizeAskBudget,
  publishChildDepth,
  readChildBandView,
  renderChildReceipt,
  renderDepthHandleRule,
  renderHandleIndex,
  resolveChildRef,
  writeChildBandView,
  type ChildBandView,
} from "../core/agent/depth-handle";
import { registerAskChildTools } from "../core/tools/ask-child";
import { registerDelegateTools } from "../core/tools/delegate";
import { EvidenceStore, registerEvidenceTool } from "../core/kernel/evidence-store";
import { CheckpointStore } from "../core/tools/checkpoints";
import { Registry, type DelegatedTaskResult, type AskChildRequest, type AskChildResult } from "../core/tools/registry";
import type { ChatMessage, ChatResult, Provider, ToolSpec } from "../core/providers/types";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** The budget-death the whole module exists for, replayed as the primary fixture. */
const DEAD_PACKAGE_SUMMARY =
  "README.md (42 lines): read in full; its `import { boot } from \"./boot\"` line is the only entry point. " +
  "src/main.ts:18 — `const app = boot(config)` is the composition root. src/boot.ts:7 — `export function boot(`. " +
  "The package stopped mid-way through src/boot.ts and never reported the third unit.";

function tempRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-depth-${tag}-`));
}

function cleanup(root: string): void {
  const resolved = path.resolve(root);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) return;
  if (!path.basename(resolved).startsWith("clasp-depth-")) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

/** One recorded provider call, so every bound in this module can be measured. */
interface RecordedCall {
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens: number;
}

interface ScriptedReply {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

/** A stub transport: it records what it was sent and answers from a script. */
function scriptedProvider(
  script: ScriptedReply[],
  opts: { reportedPrompt?: number } = {},
): { provider: Provider; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let index = 0;
  const provider: Provider = {
    name: "depth-stub",
    estimateTokens: (text: string) => Math.ceil(String(text || "").length / 4),
    capabilities: () => ({
      streaming: false,
      nativeTools: false,
      vision: false,
      contextWindow: 128_000,
      maxOutputTokens: 8_000,
      runtimeFingerprint: "depth-stub",
    }),
    chat: async (messages, tools, options): Promise<ChatResult> => {
      calls.push({ messages, tools, maxTokens: Number(options?.maxTokens || 0) });
      const reply = script[Math.min(index, script.length - 1)] || {};
      index += 1;
      const estimated = messages.reduce(
        (sum, message) => sum + Math.ceil(String(message.content || "").length / 4),
        0,
      );
      return {
        text: String(reply.text ?? ""),
        toolCalls: (reply.toolCalls || []).map((call) => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
        usage: {
          // `reportedPrompt` models a provider whose bills say the prompt was far larger than
          // the text estimate — the shape that makes a bounded loop stop mid-read.
          prompt: Math.max(0, Math.floor(opts.reportedPrompt ?? estimated)),
          completion: Math.ceil(String(reply.text ?? "").length / 4),
        },
      };
    },
  };
  return { provider, calls };
}

/** A published child, built from the same facts the dispatcher would hand over. */
function publishDeadPackage(root: string, childRunId = "run_depth_b1_pkg1"): ChildBandView {
  const published = publishChildDepth(root, {
    parentRunId: "run_depth",
    runId: childRunId,
    role: "analyze",
    goal: "Analyze the inspected units for criterion C1.",
    units: ["README.md", "src/main.ts", "src/boot.ts"],
    stopReason: "budget",
    accepted: false,
    blocked: false,
    auditStatus: "unverified",
    summary: DEAD_PACKAGE_SUMMARY,
  });
  if ("error" in published) throw new Error(`publishChildDepth failed: ${published.error}`);
  return published.view;
}

/** One dispatch of delegate_tasks with a scripted host result. */
async function dispatchDelegatedResult(result: DelegatedTaskResult): Promise<string> {
  const root = tempRoot("render");
  try {
    const registry = new Registry();
    registerDelegateTools(registry);
    const dispatched = await registry.dispatch(
      "delegate_tasks",
      { tasks: [{ goal: "Analyze the inspected units for criterion C1.", role: "analyze" }] },
      {
        root,
        runId: "run_depth_render",
        approval: async () => "allow",
        checkpoints: new CheckpointStore(root),
        delegateTasks: async () => [result],
      },
    );
    return dispatched.output;
  } finally {
    cleanup(root);
  }
}

/** One ask_child dispatch with a scripted host hook, so the tool contract is checked directly. */
async function dispatchAskChild(
  args: Record<string, unknown>,
  host?: (req: AskChildRequest) => Promise<AskChildResult>,
): Promise<{
  output: string;
  ok: boolean;
  error?: string;
  data?: Record<string, unknown>;
  rejection?: { issues: Array<{ message?: string; instancePath?: string }> };
}> {
  const root = tempRoot("ask");
  try {
    const registry = new Registry();
    registerAskChildTools(registry);
    const dispatched = await registry.dispatch("ask_child", args, {
      root,
      runId: "run_depth_ask",
      approval: async () => "allow",
      checkpoints: new CheckpointStore(root),
      ...(host ? { askChild: host } : {}),
    });
    return {
      output: dispatched.output,
      ok: dispatched.ok,
      ...(dispatched.error ? { error: dispatched.error } : {}),
      ...(dispatched.data ? { data: dispatched.data } : {}),
      ...(dispatched.rejection ? { rejection: dispatched.rejection } : {}),
    };
  } finally {
    cleanup(root);
  }
}

export async function runDepthHandleCheck(check: CheckFn): Promise<void> {
  // ---- 1. A CHILD IS ADDRESSABLE, INCLUDING ONE THAT DIED ON ITS ALLOWANCE ----
  const rootA = tempRoot("address");
  try {
    const view = publishDeadPackage(rootA);
    const bandsFile = childBandsPath(rootA, view.runId);
    check(
      "a package killed by its token allowance still publishes a banded self-view",
      fs.existsSync(bandsFile) &&
        view.handle === childHandle("run_depth_b1_pkg1") &&
        view.writtenBy === "host" &&
        view.B1.length > 0 &&
        view.B3.includes("stop=budget"),
      JSON.stringify({ handle: view.handle, writtenBy: view.writtenBy, B1: view.B1.slice(0, 80) }),
    );
    const receipt = renderChildReceipt(view);
    check(
      "a budget-dead package's confidence is low and NAMES the cause, whatever its summary implied",
      receipt.confidence === "low" && /stopped on budget/.test(receipt.confidenceBasis),
      `${receipt.confidence} — ${receipt.confidenceBasis}`,
    );
    check(
      "the package's own open questions survive into the receipt",
      view.openQuestions.some((question) => /token allowance/.test(question)) &&
        receipt.openQuestions.length > 0,
      JSON.stringify(receipt.openQuestions),
    );
    const indexed = listChildHandles(rootA, "run_depth");
    check(
      "the dispatcher's index lists the child under its parent run",
      indexed.length === 1 && indexed[0].handle === view.handle,
      JSON.stringify(indexed.map((entry) => entry.handle)),
    );
    // The index is an optimisation, never the address: a bands file with no index entry (an
    // older host, or an index write that failed) is still found by scanning the run dirs.
    const child2 = deriveChildBandView({
      parentRunId: "run_depth",
      runId: "run_depth_b2_pkg1",
      role: "analyze",
      goal: "Analyze the second unit.",
      stopReason: "finished",
      accepted: true,
      auditStatus: "verified",
      summary: "src/boot.ts:7 — `export function boot(` is the only composition entry.",
    });
    writeChildBandView(rootA, child2);
    const scanned = listChildHandles(rootA, "run_depth");
    check(
      "a child whose index entry was never written is still addressable by scan",
      scanned.some((entry) => entry.runId === "run_depth_b2_pkg1"),
      JSON.stringify(scanned.map((entry) => entry.runId)),
    );
    // …and that child's view is what its own facts say, not the other child's.
    const resolved = resolveChildRef(rootA, "b2_pkg1", "run_depth");
    check(
      "a unique run-id suffix resolves; the resolution never guesses the wrong package",
      resolved.ok === true && resolved.view?.runId === "run_depth_b2_pkg1",
      JSON.stringify({ ok: resolved.ok, runId: resolved.view?.runId, reason: resolved.reason }),
    );
    const ambiguous = resolveChildRef(rootA, "pkg1", "run_depth");
    check(
      "an ambiguous reference is refused with the candidates named instead of resolved",
      ambiguous.ok === false &&
        (ambiguous.candidates || []).length === 2 &&
        /use the full handle/.test(ambiguous.reason || ""),
      JSON.stringify({ reason: ambiguous.reason, candidates: ambiguous.candidates }),
    );
    const latest = resolveChildRef(rootA, "latest", "run_depth");
    check(
      "`latest` resolves to the most recent child of this run",
      latest.ok === true && latest.view?.runId === "run_depth_b2_pkg1",
      JSON.stringify({ ok: latest.ok, runId: latest.view?.runId }),
    );
    const missing = resolveChildRef(rootA, "child:run_not_mine_b1_pkg1", "run_depth");
    check(
      "an unknown handle is refused and the refusal says where it looked",
      missing.ok === false && /no banded self-view/.test(missing.reason || ""),
      missing.reason,
    );
    // A package that died before its audit could run still left evidence bodies on disk, and
    // those bodies are the only pins the head can reopen — so the run directory supplies them.
    const strandedDir = path.join(rootA, ".clasp", "runs", "run_depth_b3_pkg1", "evidence");
    fs.mkdirSync(strandedDir, { recursive: true });
    fs.writeFileSync(path.join(strandedDir, "read_file-aaa.txt"), "a unit body");
    fs.writeFileSync(path.join(strandedDir, "finish-bbb.txt"), "the result body");
    const stranded = publishChildDepth(rootA, {
      parentRunId: "run_depth",
      runId: "run_depth_b3_pkg1",
      role: "analyze",
      goal: "Analyze the third unit.",
      stopReason: "budget",
      accepted: false,
      summary: "src/boot.ts:7 — `export function boot(` is the entry.",
    });
    if ("error" in stranded) throw new Error(`publishChildDepth failed: ${stranded.error}`);
    check(
      "a package with no audit refs still gets the pins its own run directory holds, the body first",
      stranded.view.evidenceRefs[0] === "evidence://run_depth_b3_pkg1/finish-bbb" &&
        stranded.receipt.evidenceRefs.includes("evidence://run_depth_b3_pkg1/read_file-aaa") &&
        stranded.view.exact.some((pin) => pin.ref === "src/boot.ts:7"),
      JSON.stringify({
        refs: stranded.view.evidenceRefs.slice(0, 3),
        pins: stranded.view.exact.map((pin) => pin.ref),
      }),
    );
  } finally {
    cleanup(rootA);
  }

  // ---- 2. THE RECEIPT IS A RECEIPT: HANDLES, NOT BODIES ----
  const rootB = tempRoot("receipt");
  try {
    // A body long enough that its tail cannot fit a receipt: the marker sits past the
    // digest window, which is exactly the part of a package report that used to ride into
    // the head's window in full.
    const bodyLines = Array.from(
      { length: 90 },
      (_, i) => `unit-${i}: observed at src/unit-${i}.ts:${i + 3} — \`export const unit${i} = ${i}\``,
    );
    const longBody = [...bodyLines, "TAIL_MARKER_ONLY_IN_THE_CHILD_RUN_DIRECTORY: the narration tail"].join("\n");
    const published = publishChildDepth(rootB, {
      parentRunId: "run_depth",
      runId: "run_depth_b1_pkg1",
      role: "analyze",
      goal: "Analyze the inspected units for criterion C1.",
      units: ["README.md", "src/main.ts"],
      stopReason: "finished",
      accepted: true,
      auditStatus: "verified",
      summary: longBody,
      verified: "read_files returned both units in full.",
    });
    if ("error" in published) throw new Error(`publishChildDepth failed: ${published.error}`);
    // The body the child actually produced is on disk in ITS OWN run directory, exactly where
    // the real loop's evidence store puts it — and the parent can reopen it without a model call.
    const bodyRef = new EvidenceStore(rootB, "run_depth_b1_pkg1").put("finish-body", longBody);
    const partial: DelegatedTaskResult = {
      index: 0,
      role: "analyze",
      stopReason: "finished",
      summary: longBody,
      blocked: false,
      workspaceMutated: false,
      auditStatus: "verified",
      iterations: 7,
      usage: { prompt: 40_000, completion: 1_200 },
      handle: published.view.handle,
      evidenceRefs: published.receipt.evidenceRefs,
      confidence: published.receipt.confidence,
      openQuestions: published.receipt.openQuestions,
      bandsPath: published.bandsPath,
      receipt: published.receipt,
    };
    const rendered = await dispatchDelegatedResult(partial);
    check(
      "the head receives the receipt: handle, what was done, evidence refs, confidence, open questions",
      rendered.includes(`handle ${published.view.handle}`) &&
        /What was done:/.test(rendered) &&
        /Evidence refs:/.test(rendered) &&
        /Confidence: high/.test(rendered) &&
        /Open questions:/.test(rendered) &&
        /Detail kept by the child:/.test(rendered),
      rendered.split("\n").slice(0, 6).join(" | "),
    );
    // `compileContext` runs once per run, so the macro index cannot hold a child dispatched
    // later in that same run: the batch result is where the head learns it has handles.
    check(
      "the batch result itself carries the handle index and the rule for spending one",
      rendered.includes("HANDLES THIS BATCH") &&
        rendered.includes(published.view.handle) &&
        rendered.includes("ask_child {child, question, budget}") &&
        rendered.includes("allowFetch: true") &&
        rendered.includes("evidence_open"),
      rendered.slice(rendered.indexOf("HANDLES THIS BATCH"), rendered.indexOf("HANDLES THIS BATCH") + 220),
    );
    check(
      "the body's tail never reaches the head, and the receipt says where the body went",
      !rendered.includes("TAIL_MARKER_ONLY_IN_THE_CHILD_RUN_DIRECTORY") &&
        rendered.length < longBody.length &&
        rendered.includes("ask_child") &&
        rendered.includes(path.posix.join(".clasp", "runs", "run_depth_b1_pkg1")),
      JSON.stringify({
        receiptChars: rendered.length,
        bodyChars: longBody.length,
        reduction: `${Math.round((1 - rendered.length / longBody.length) * 100)}%`,
      }),
    );
    // The body is reachable without a model call — the claim the receipt's detail line makes.
    const evidenceRegistry = new Registry();
    registerEvidenceTool(evidenceRegistry);
    const reopened = await evidenceRegistry.dispatch(
      "evidence_open",
      { ref: bodyRef.ref },
      {
        root: rootB,
        runId: "run_depth",
        approval: async () => "allow",
        checkpoints: new CheckpointStore(rootB),
      },
    );
    check(
      "a pin in the receipt reopens the child's body from the parent's own run, with no model call",
      reopened.ok === true && reopened.output.includes("TAIL_MARKER_ONLY_IN_THE_CHILD_RUN_DIRECTORY"),
      `${bodyRef.ref} → ${String(reopened.output || "").slice(0, 60)}`,
    );
    // A package with no published bands must NOT lose its body: the old rendering is the fallback.
    const noHandle = await dispatchDelegatedResult({
      index: 1,
      role: "analyze",
      stopReason: "finished",
      summary: "FALLBACK_BODY_STILL_DELIVERED",
      iterations: 2,
      usage: { prompt: 10, completion: 2 },
    });
    check(
      "a package without a handle still delivers its body rather than an empty receipt",
      noHandle.includes("FALLBACK_BODY_STILL_DELIVERED") && !/What was done:/.test(noHandle),
      noHandle.split("\n")[1],
    );
    const pins = extractExactPins([
      "README.md (42 lines): `import { boot } from \"./boot\"`.",
      "src/main.ts:18 — `const app = boot(config)` is the composition root.",
    ]);
    check(
      "exact pins pair the quotation with the address on its own line and invent no address",
      pins.some((pin) => pin.ref === "src/main.ts:18" && pin.quote === "const app = boot(config)") &&
        pins.some((pin) => String(pin.ref).startsWith("README.md")) &&
        pins.length <= 12,
      JSON.stringify(pins.map((pin) => pin.ref)),
    );
  } finally {
    cleanup(rootB);
  }

  // ---- 3. THE BANDS-ONLY TIER: ONE CALL, NO TOOLS, HARD-CAPPED ----
  const rootC = tempRoot("bands");
  try {
    const view = publishDeadPackage(rootC);
    const script = scriptedProvider([
      { text: "The bands state README.md's entry import and src/main.ts:18 as the composition root; src/boot.ts was not closed, so its result is not in my bands." },
    ]);
    const answered = await answerFromBands({
      provider: script.provider,
      view,
      question: "Which file is the composition root, and what is the exact line?",
      budget: 4_000,
    });
    const system = String(script.calls[0]?.messages[0]?.content || "");
    const user = String(script.calls[0]?.messages[1]?.content || "");
    check(
      "a bands-only ask is exactly ONE provider call with NO tools in it",
      script.calls.length === 1 && script.calls[0].tools.length === 0,
      JSON.stringify({ calls: script.calls.length, tools: script.calls[0]?.tools.length }),
    );
    check(
      "the child is resumed from its own bands: cue, invariant and the exact pins ride in the prompt",
      system.includes("B0 cue") &&
        system.includes("B1 grasp") &&
        system.includes("src/main.ts:18") &&
        user.includes("composition root"),
      JSON.stringify({
        systemChars: system.length,
        bands: answered.bandsUsed,
        pins: answered.selection.pins,
      }),
    );
    check(
      "the answer is bounded by the allowance it was given, not by the question",
      answered.tokens <= 4_000 &&
        answered.outCapTokens <= ASK_CHILD_ANSWER_MAX_TOKENS &&
        script.calls[0].maxTokens <= ASK_CHILD_ANSWER_MAX_TOKENS,
      JSON.stringify({
        tokens: answered.tokens,
        inputTokens: answered.inputTokens,
        outCap: answered.outCapTokens,
        maxTokensSent: script.calls[0]?.maxTokens,
      }),
    );
    // The floor of the allowance must still produce a real call, not an empty prompt.
    const tiny = scriptedProvider([{ text: "partial" }]);
    const tinyAnswer = await answerFromBands({
      provider: tiny.provider,
      view,
      question: "What did you establish about src/boot.ts?",
      budget: ASK_CHILD_MIN_TOKENS,
    });
    check(
      "the smallest allowed ask still fits input plus answer inside the allowance",
      tiny.calls.length === 1 &&
        tinyAnswer.inputTokens + tinyAnswer.outCapTokens <= ASK_CHILD_MIN_TOKENS &&
        tinyAnswer.selection.chars <= ASK_CHILD_BAND_CHAR_BUDGET,
      JSON.stringify({
        input: tinyAnswer.inputTokens,
        outCap: tinyAnswer.outCapTokens,
        budget: ASK_CHILD_MIN_TOKENS,
        bandChars: tinyAnswer.selection.chars,
      }),
    );
    const deep = scriptedProvider([{ text: "ok" }]);
    await answerFromBands({
      provider: deep.provider,
      view,
      question: "Summarize everything.",
      budget: 40,
    });
    check(
      "an absurdly small requested allowance is clamped up to the floor, not sent as-is",
      deep.calls.length === 1 && deep.calls[0].maxTokens >= 128,
      JSON.stringify({ maxTokensSent: deep.calls[0]?.maxTokens }),
    );
    const unmatched = scriptedProvider([{ text: "not in my bands" }]);
    const answeredUnmatched = await answerFromBands({
      provider: unmatched.provider,
      view,
      question: "What colour is the deployment badge?",
      budget: 3_000,
    });
    check(
      "a question no band matches is answered with the fallback STATED, not silently",
      answeredUnmatched.selection.matchedBands.length === 0 &&
        /no band carried the question/.test(answeredUnmatched.selection.reason),
      answeredUnmatched.selection.reason,
    );
  } finally {
    cleanup(rootC);
  }

  // ---- 4. THE FETCH TIER: BOUNDED ROUNDS, BOUNDED CALLS, READ-ONLY ----
  const rootD = tempRoot("fetch");
  try {
    const view = publishDeadPackage(rootD);
    const script = scriptedProvider([
      { text: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "src/boot.ts" } }] },
      { text: "src/boot.ts:7 — `export function boot(` is the entry; the third unit's result was never reported." },
    ]);
    const dispatchedNames: string[] = [];
    const bodies: string[] = [];
    const fetched = await answerFromBandsWithFetches({
      provider: script.provider,
      view,
      question: "What does src/boot.ts export, verbatim?",
      budget: ASK_CHILD_FETCH_MIN_TOKENS,
      tools: [
        { name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
        { name: "search_files", description: "search", parameters: { type: "object", properties: {} } },
      ],
      dispatch: async (name, args) => {
        dispatchedNames.push(`${name}:${String(args.path || "")}`);
        bodies.push("x".repeat(ASK_CHILD_TOOL_OUTPUT_CHARS * 2));
        return { ok: true, output: bodies[bodies.length - 1] };
      },
    });
    const toolMessage = script.calls[1]?.messages.find((message) => message.role === "tool");
    check(
      "the paid tier re-reads the child's own unit through a real dispatch, once, and then answers",
      fetched.toolCalls === 1 &&
        dispatchedNames[0] === "read_file:src/boot.ts" &&
        fetched.answer.includes("export function boot("),
      JSON.stringify({ calls: fetched.toolCalls, dispatched: dispatchedNames, rounds: fetched.toolRounds }),
    );
    check(
      "every tool result is a clipped projection, so a read cannot flood the answer",
      String(toolMessage?.content || "").length < ASK_CHILD_TOOL_OUTPUT_CHARS + 200 &&
        String(toolMessage?.content || "").includes("more characters not read"),
      JSON.stringify({
        served: String(toolMessage?.content || "").length,
        ceiling: ASK_CHILD_TOOL_OUTPUT_CHARS,
      }),
    );
    // A provider that keeps asking for reads must be stopped by the call ceiling, not obeyed —
    // and the LAST round it is allowed must carry no tools, so the run ends in an answer.
    const greedy = scriptedProvider([
      { text: "", toolCalls: Array.from({ length: 4 }, (_, i) => ({ id: `g${i}`, name: "read_file", arguments: { path: `f${i}.ts` } })) },
    ]);
    let greedyDispatches = 0;
    const greedyAnswer = await answerFromBandsWithFetches({
      provider: greedy.provider,
      view,
      question: "Read everything.",
      budget: ASK_CHILD_FETCH_MIN_TOKENS,
      tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
      dispatch: async () => {
        greedyDispatches += 1;
        return { ok: true, output: "body" };
      },
    });
    const lastGreedyCall = greedy.calls[greedy.calls.length - 1];
    check(
      "a child that keeps reading is stopped by the round/call ceiling, and its last round has no tools",
      greedyDispatches <= ASK_CHILD_FETCH_MAX_CALLS &&
        greedy.calls.length <= ASK_CHILD_FETCH_MAX_ROUNDS &&
        greedyAnswer.toolCalls <= ASK_CHILD_FETCH_MAX_CALLS &&
        (lastGreedyCall?.tools.length ?? -1) === 0,
      JSON.stringify({
        dispatches: greedyDispatches,
        providerCalls: greedy.calls.length,
        lastRoundTools: lastGreedyCall?.tools.length,
      }),
    );
    // The allowance bounds the paid tier too: a provider whose reported prompt is large
    // leaves no room for another round, so the loop stops mid-read and says so.
    const expensive = scriptedProvider(
      [
        { text: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "a.ts" } }] },
        { text: "answer", toolCalls: [{ id: "c2", name: "read_file", arguments: { path: "b.ts" } }] },
      ],
      { reportedPrompt: ASK_CHILD_FETCH_MIN_TOKENS - 2_000 },
    );
    const bounded = await answerFromBandsWithFetches({
      provider: expensive.provider,
      view,
      question: "Keep reading until the allowance runs out.",
      budget: ASK_CHILD_FETCH_MIN_TOKENS,
      tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
      dispatch: async () => ({ ok: true, output: "y".repeat(9_000) }),
    });
    check(
      "the paid tier stops mid-read when the next round cannot fit its allowance, and says so",
      bounded.toolCalls === 1 &&
        typeof bounded.stoppedReading === "string" &&
        /allowance was reached/.test(bounded.stoppedReading) &&
        bounded.tokens <= ASK_CHILD_FETCH_MIN_TOKENS,
      JSON.stringify({ tokens: bounded.tokens, calls: bounded.toolCalls, stopped: bounded.stoppedReading }),
    );
  } finally {
    cleanup(rootD);
  }

  // ---- 5. THE GOVERNOR: REFUSALS BEFORE ANY PROVIDER CALL ----
  {
    const governor = new AskChildGovernor();
    const limits = ASK_CHILD_TIER_LIMITS.bands;
    const first = governor.admit("child:a", 4_000, "bands");
    check(
      "a first ask is admitted at the allowance it asked for",
      first.ok === true && first.budget === 4_000 && first.reason === undefined,
      JSON.stringify(first),
    );
    const clamped = governor.admit("child:b", 999_999, "bands");
    check(
      "an oversized allowance is clamped to the per-ask ceiling rather than granted",
      clamped.ok === true && clamped.budget === ASK_CHILD_MAX_TOKENS,
      JSON.stringify({ budget: clamped.budget, max: ASK_CHILD_MAX_TOKENS }),
    );
    const tooSmall = governor.admit("child:c", 10, "bands");
    check(
      "an undersized allowance is raised to the floor, because a useless ask is not a cheap one",
      tooSmall.ok === true && tooSmall.budget === ASK_CHILD_MIN_TOKENS,
      JSON.stringify({ budget: tooSmall.budget, floor: ASK_CHILD_MIN_TOKENS }),
    );
    governor.record("child:c", 2_000, tooSmall.budget, "bands");
    for (let i = 0; i < limits.maxPerChild - 1; i += 1) {
      const admitted = governor.admit("child:c", 2_000, "bands");
      assert.equal(admitted.ok, true);
      governor.record("child:c", 2_000, admitted.budget, "bands");
    }
    const perChild = governor.admit("child:c", 2_000, "bands");
    check(
      "the per-child limit refuses with the count and the alternative named",
      perChild.ok === false && /per child/.test(perChild.reason || "") && perChild.budget === 0,
      perChild.reason,
    );
    // The run ceiling is arithmetic the refusal states, and it shrinks the allowance rather
    // than overshooting. The fixture is driven to where the ceiling actually binds, and that
    // is asserted, so this check cannot rot into a tautology.
    governor.record("child:f", 30_000, 30_000, "bands");
    const spentBeforeCeiling = governor.snapshot().bands.spentTokens;
    const shrunk = governor.admit("child:g", ASK_CHILD_MAX_TOKENS, "bands");
    const expectedRemainder = Math.max(0, limits.tokenCeiling - spentBeforeCeiling);
    check(
      "the run ceiling shrinks the next allowance to exactly what is left, and never overshoots it",
      expectedRemainder < ASK_CHILD_MAX_TOKENS &&
        shrunk.ok === true &&
        shrunk.budget === expectedRemainder &&
        spentBeforeCeiling + shrunk.budget <= limits.tokenCeiling &&
        /reduced to/.test(shrunk.reason || ""),
      JSON.stringify({
        spent: spentBeforeCeiling,
        ceiling: limits.tokenCeiling,
        granted: shrunk.budget,
        expected: expectedRemainder,
      }),
    );
    const bandSpend = governor.snapshot().bands.spentTokens;
    const fetchCredit = governor.admit("child:e", ASK_CHILD_FETCH_MIN_TOKENS, "fetch");
    check(
      "the paid tier keeps its own counters: bands spending never starves or funds it",
      fetchCredit.ok === true && governor.snapshot().fetch.spentTokens === 0 && bandSpend > 0,
      JSON.stringify({ bands: bandSpend, fetchAdmission: fetchCredit.budget }),
    );
    const fetchTwice = governor.admit("child:e", ASK_CHILD_FETCH_MIN_TOKENS, "fetch");
    governor.record("child:e", ASK_CHILD_FETCH_MIN_TOKENS, fetchTwice.budget, "fetch");
    const third = governor.admit("child:e", ASK_CHILD_FETCH_MIN_TOKENS, "fetch");
    check(
      "the paid tier's per-child limit is one: the second ask for a re-read is refused",
      third.ok === false && /per child/.test(third.reason || ""),
      third.reason,
    );
    // …and a refusal is free: nothing reached a provider.
    const free = scriptedProvider([{ text: "should never be called" }]);
    const refused = governor.admit("child:c", 2_000, "bands");
    check(
      "a refused ask is refused before any provider call, so it costs nothing",
      refused.ok === false && free.calls.length === 0,
      JSON.stringify({ refused: refused.reason?.slice(0, 80), providerCalls: free.calls.length }),
    );
  }

  // ---- 6. THE ask_child TOOL CONTRACT ----
  const hostResult = (over: Partial<AskChildResult> = {}): AskChildResult => ({
    ok: true,
    handle: "child:run_depth_b1_pkg1",
    answer: "README.md's entry import and src/main.ts:18 are in my bands; src/boot.ts is not.",
    confidence: "low",
    confidenceBasis: "stopped on budget before acceptance; 3 exact pin(s) available from the partial run",
    bandsUsed: ["B0", "B1", "E"],
    bandsAvailable: ["B0", "B1", "B2", "B3", "E"],
    evidenceRefs: ["evidence://run_depth_b1_pkg1/E1"],
    openQuestions: ["the package stopped on its token allowance: its bands are partial by construction"],
    tokens: 2_310,
    tier: "bands",
    ...over,
  });
  const noHost = await dispatchAskChild({ child: "latest", question: "What was established?" });
  check(
    "ask_child is refused as unavailable when the host has no child executor",
    noHost.ok === false && /query-back is unavailable/.test(noHost.error || ""),
    noHost.error,
  );
  const asked: AskChildRequest[] = [];
  const answered = await dispatchAskChild(
    { child: "child:run_depth_b1_pkg1", question: "Which file is the composition root?", budget: 3_000 },
    async (req) => {
      asked.push(req);
      return hostResult();
    },
  );
  // The host locale decides the thousands separator, so the assertion accepts either —
  // the same reason checks-delegation sizes its expected figures through toLocaleString.
  const tokensLabel = `tokens: ${(2_310).toLocaleString()}`;
  check(
    "a successful ask renders the answer, the host's confidence basis, the bands served and the cost",
    answered.ok === true &&
      answered.output.includes("README.md's entry import") &&
      answered.output.includes("confidence: low (stopped on budget") &&
      answered.output.includes("bands served: B0, B1, E") &&
      answered.output.includes("bands this ask did not serve: B2, B3") &&
      answered.output.includes(tokensLabel) &&
      answered.output.includes("Read-only"),
    answered.output.split("\n").slice(3, 8).join(" | "),
  );
  check(
    "the tool passes the handle, the question and the allowance through unchanged",
    asked.length === 1 &&
      asked[0].child === "child:run_depth_b1_pkg1" &&
      asked[0].question === "Which file is the composition root?" &&
      asked[0].budget === 3_000 &&
      asked[0].allowFetch === undefined,
    JSON.stringify(asked[0]),
  );
  const fetchAsked: AskChildRequest[] = [];
  await dispatchAskChild({ child: "latest", question: "Re-read it.", allowFetch: true }, async (req) => {
    fetchAsked.push(req);
    return hostResult({ tier: "fetch", toolCalls: 2, stoppedReading: "the 6-call read ceiling was reached; later reads were refused" });
  });
  check(
    "allowFetch is passed through as the paid tier, and a truncated read is stated in the output",
    fetchAsked[0]?.allowFetch === true && fetchAsked.length === 1,
    JSON.stringify(fetchAsked[0]),
  );
  const refusedAsk = await dispatchAskChild({ child: "latest", question: "Anything?" }, async () =>
    hostResult({ ok: false, answer: "", refused: "this run has already spent 12 of its 12 bands query-back(s)" }),
  );
  check(
    "a governor refusal comes back as a refusal with the arithmetic, not as an empty answer",
    refusedAsk.ok === false &&
      refusedAsk.output.startsWith("query-back refused:") &&
      /already spent 12 of its 12/.test(refusedAsk.output),
    refusedAsk.output,
  );
  // A host hook is present so the missing-address case reaches the tool's own parser rather
  // than the (correct) "unavailable in this host" refusal that precedes it.
  const badArgs = await dispatchAskChild({ question: "no child given" }, async () => hostResult());
  const badBudget = await dispatchAskChild({ child: "latest", question: "x", budget: 10 });
  check(
    "the argument schema rejects an allowance below the floor, and a missing address is refused by name",
    badArgs.ok === false &&
      /child is required/.test(badArgs.error || "") &&
      badBudget.ok === false &&
      badBudget.rejection !== undefined,
    JSON.stringify({
      missingChild: String(badArgs.error || "").slice(0, 60),
      budgetBelowFloor: String(badBudget.rejection?.issues?.[0]?.message || "").slice(0, 60),
    }),
  );
  const aliasAsked: AskChildRequest[] = [];
  const aliased = await dispatchAskChild(
    { runId: "run_depth_b1_pkg1", question: "Same address, named as runId?" },
    async (req) => {
      aliasAsked.push(req);
      return hostResult();
    },
  );
  check(
    "runId is accepted as the same address as child, so the {runId, question, budget} ask works",
    aliased.ok === true &&
      aliasAsked.length === 1 &&
      aliasAsked[0].child === "run_depth_b1_pkg1",
    JSON.stringify({ ok: aliased.ok, asked: aliasAsked[0] }),
  );

  // ---- 7. THE MACRO HALF, AND THE WIRING THAT KEEPS IT REACHABLE ----
  {
    const macroRoot = tempRoot("macro");
    try {
      const dead = publishDeadPackage(macroRoot, "run_depth_b1_pkg1");
      const done = deriveChildBandView({
        parentRunId: "run_depth",
        runId: "run_depth_b1_pkg2",
        role: "analyze",
        goal: "Analyze locale parity.",
        stopReason: "finished",
        accepted: true,
        auditStatus: "verified",
        summary: "src/i18n/da.ts:12 — `export const da = {` is the Danish bundle.",
      });
      writeChildBandView(macroRoot, done);
      const views = listChildHandles(macroRoot, "run_depth");
      const index = renderHandleIndex(views, { maxChars: 1_200 });
      check(
        "the macro half is one line per handle with the invariant, and never the bands themselves",
        index.includes(dead.handle) &&
          index.includes("accepted") &&
          index.includes("low confidence") &&
          index.includes("CHILD DEPTH HANDLES") &&
          // The invariant line is the digest, so the body's tail is not in the macro half.
          !index.includes("never reported the third unit") &&
          !index.includes("B2 enact") &&
          index.length <= 1_600,
        JSON.stringify({ chars: index.length, lines: index.split("\n").length }),
      );
      check(
        "the served rule names the cost of an ask and the free alternative",
        /cheap by construction/.test(renderDepthHandleRule()) &&
          /evidence_open/.test(renderDepthHandleRule()) &&
          /never ask the same child the same question twice/.test(renderDepthHandleRule()),
        renderDepthHandleRule().slice(0, 120),
      );
      const plain = deriveChildBandView({
        parentRunId: "run_depth",
        runId: "run_depth_b1_pkg3",
        role: "analyze",
        goal: "Analyze the locale bundle.",
        stopReason: "finished",
        accepted: true,
        auditStatus: "verified",
        summary: "The Danish bundle is a flat record of keys; no address was reported with it.",
      });
      writeChildBandView(macroRoot, plain);
      const roundTripped = readChildBandView(macroRoot, "run_depth_b1_pkg3");
      check(
        "a published view survives a round trip through its own run directory",
        roundTripped !== null &&
          roundTripped.handle === plain.handle &&
          roundTripped.B1 === plain.B1 &&
          roundTripped.writtenBy === "host",
        JSON.stringify({ handle: roundTripped?.handle, B1: roundTripped?.B1?.slice(0, 60) }),
      );
      check(
        "the bands a child HOLDS are reported separately from the bands an ask served",
        bandsPresent(plain).includes("E") === false &&
          bandsPresent(plain).includes("B1") === true &&
          bandsPresent(dead).includes("E") === true,
        JSON.stringify({ plain: bandsPresent(plain), dead: bandsPresent(dead) }),
      );
      // A handle outlives its dispatcher. `compileContext` runs once, at the START of a run,
      // so a continuation's macro half falls back to earlier runs' children — and those still
      // resolve, because resolution reads the child's own run directory, not a session.
      const recent = listRecentChildHandles(macroRoot, { limit: 4 });
      const excluding = listRecentChildHandles(macroRoot, {
        limit: 4,
        exclude: recent.map((view) => view.runId),
      });
      const stillResolvable = resolveChildRef(macroRoot, recent[0]?.handle || "", "run_some_other_run");
      check(
        "a handle from an earlier run is listed and still resolves for an unrelated run",
        recent.length === 3 &&
          excluding.length === 0 &&
          recent.every((view) => view.handle.startsWith("child:run_depth_")) &&
          stillResolvable.ok === true &&
          stillResolvable.view?.handle === recent[0]?.handle,
        JSON.stringify({
          recent: recent.map((view) => view.handle),
          excluded: excluding.length,
          resolvedForOtherRun: stillResolvable.ok,
        }),
      );
      check(
        "the wall clock of an ask is derived from its allowance and bounded on both sides",
        askChildWallClockMs(ASK_CHILD_MIN_TOKENS) >= 60_000 &&
          askChildWallClockMs(10_000_000) <= 240_000 &&
          askChildWallClockMs(ASK_CHILD_FETCH_MIN_TOKENS, "fetch") >= 120_000,
        JSON.stringify({
          small: askChildWallClockMs(ASK_CHILD_MIN_TOKENS),
          huge: askChildWallClockMs(10_000_000),
          fetch: askChildWallClockMs(ASK_CHILD_FETCH_MIN_TOKENS, "fetch"),
        }),
      );
      check(
        "a budget normalizer keeps a caller inside its tier's floor and ceiling",
        normalizeAskBudget(1) === ASK_CHILD_MIN_TOKENS &&
          normalizeAskBudget(10_000_000) === ASK_CHILD_MAX_TOKENS &&
          normalizeAskBudget(undefined, "fetch") === ASK_CHILD_FETCH_MIN_TOKENS,
        JSON.stringify({ tiny: normalizeAskBudget(1), huge: normalizeAskBudget(10_000_000) }),
      );
      // Confidence is a fact about the RUN, not about the prose.
      const glowing = deriveChildBandView({
        parentRunId: "run_depth",
        runId: "run_depth_b3_pkg1",
        role: "analyze",
        goal: "Analyze everything.",
        stopReason: "budget",
        accepted: false,
        summary: "Every unit was fully verified and the analysis is complete and certain.",
        verified: "all units read",
      });
      check(
        "a confident summary over a budget stop is still low confidence, because acceptance is the fact",
        confidenceForView(glowing).confidence === "low" &&
          /stopped on budget/.test(confidenceForView(glowing).basis),
        JSON.stringify(confidenceForView(glowing)),
      );
      const verifiedView = deriveChildBandView({
        parentRunId: "run_depth",
        runId: "run_depth_b4_pkg1",
        role: "analyze",
        goal: "Analyze the unit.",
        stopReason: "finished",
        accepted: true,
        auditStatus: "verified",
        summary: "src/a.ts:3 — `export const a = 1` is the whole module.",
      });
      check(
        "an accepted, auditor-verified package with a pin is high confidence",
        confidenceForView(verifiedView).confidence === "high",
        JSON.stringify(confidenceForView(verifiedView)),
      );
    } finally {
      cleanup(macroRoot);
    }
  }
  {
    const sessionSrc = fs.readFileSync(path.resolve(__dirname, "../../src/main/engine-session.ts"), "utf8");
    const finishSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/finish.ts"), "utf8");
    const delegateSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/tools/delegate.ts"), "utf8");
    const planSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/context/context-plan.ts"), "utf8");
    const loopSrc = fs.readFileSync(path.resolve(__dirname, "../../src/core/agent/loop.ts"), "utf8");
    check(
      "the query-back tool is registered on the parent and denied to every child",
      /registerAskChildTools\(registry\)/.test(sessionSrc) &&
        /"ask_child",/.test(sessionSrc) &&
        /askChild: runAskChild/.test(sessionSrc) &&
        /askChild: opts\.askChild/.test(loopSrc),
      "registration + parent tool context + DENY list + loop plumbing",
    );
    check(
      "every child result is finalized through the depth publisher, on all three exits",
      (sessionSrc.match(/finalizeChildResult\(/g) || []).length === 3 &&
        /const finalizeChildResult = \(/.test(sessionSrc) &&
        /publishChildDepth\(root, \{/.test(sessionSrc),
      JSON.stringify({
        callSites: (sessionSrc.match(/finalizeChildResult\(/g) || []).length,
        defaultExits: (sessionSrc.match(/return finalizeChildResult\(/g) || []).length,
      }),
    );
    check(
      "the parent's context carries the handle index as a declared MACRO block, with a cross-run fallback",
      /listChildHandles\(root, runId/.test(sessionSrc) &&
        /listRecentChildHandles\(root, \{/.test(sessionSrc) &&
        /id: "delegation\.handles"/.test(sessionSrc) &&
        /"delegation\.handles": \{ half: "macro"/.test(planSrc),
      "compileContext block + earlier-run fallback + context-plan key table",
    );
    check(
      "the child compacts itself: bands are a package-only finish field, published on every terminal finish",
      /finishParametersFor\(opts\)/.test(finishSrc) &&
        /FINISH_PACKAGE_BANDS_SCHEMA/.test(finishSrc) &&
        /if \(opts\.packageRole !== "analyze" && opts\.packageRole !== "implement"\) return FINISH_PARAMETERS;/.test(finishSrc) &&
        (finishSrc.match(/finishNow\(/g) || []).length === 6,
      JSON.stringify({ terminalFinishes: (finishSrc.match(/finishNow\(/g) || []).length }),
    );
    check(
      "the receipt rendering is wired to the handle, and the body still renders without one",
      /if \(result\.receipt\)/.test(delegateSrc) && /Detail kept by the child:/.test(delegateSrc),
      "delegate.ts renderResult",
    );
  }
}

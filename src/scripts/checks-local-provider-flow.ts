/** Regressions from real local runs: transport, execution, rendering and retrieval. */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { executeCommand, registerShellTools } from "../core/tools/shell";
import { Registry, type ToolContext } from "../core/tools/registry";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerVerifyUiTool } from "../core/tools/verify_ui";
import { frameworkRouteForFile, rememberProjectAppUrl } from "../core/tools/open-preview";
import { parseToolCalls, parseNativeToolArguments } from "../core/providers/toolparse";
import { OpenAIProvider, llamaToolParameters } from "../core/providers/openai";
import { withRuntimeContract } from "../core/providers/runtime";
import type { ChatResult, ChatMessage, Provider, ToolSpec } from "../core/providers/types";
import { fallbackTaskRunContract } from "../core/agent/task-controller";
import { reflectionOutputTokens, shouldReviewObservations, PROGRESS_JSON_SCHEMA, replaceProgressRecord, pruneStalledExchanges, LocalStallRecovery } from "../core/agent/local-flow";
import { labelHostEvidence } from "../core/context/prompt-assembler";
import { createRunWorkingSet, recordObservationNovelty } from "../core/agent/working-set";
import { rediscoverySearchBlocked } from "../core/agent/delivery-gate";
import { defaultLeaseCapabilityIds, deferredCapabilityIds } from "../core/kernel/capabilities";
import { CapsuleStore } from "../core/memory/store";
import { normalizeCapsule } from "../core/memory/capsule";
import { clearActivationIndexCache, routeCapsules } from "../core/memory/activation";
import { serveField } from "../core/memory/field";
import { runtimeProfileFor } from "../core/agent/runtime-profile";
import { buildDesignResearchPlan } from "../core/research/design-research-brain";
import { renderLocalModelGuidance } from "../core/context/local-model-guidance";
import { chatTemplateServerArgs, managedModelServerArgs } from "../core/integrations/llamacpp/process";
import { normalizeLlamaConfig } from "../core/integrations/llamacpp/types";
import { formatDevServerDiagnostics, latestBackgroundLog, readDevServerDiagnostics } from "../core/tools/dev-server-diagnostics";
import { cssSemanticIssues } from "../core/tools/css-semantics";

import { runAgent as runInterruptedAgent, capRequestImages, releaseObservedHostImages, requestMessageImages } from "../core/agent/loop";
import type { StreamEvent } from "../core/providers/types";
import { DEFAULT_CONFIG } from "../core/config";
import { Emitter as ProgressEmitter } from "../core/events";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;
const READ: ToolSpec = { name: "read_file", description: "Read", parameters: {
  type: "object", properties: { path: { type: "string" } }, required: ["path"],
} };
const MESSAGES = [{ role: "user" as const, content: "Read the README." }];

export async function runLocalProviderFlowCheck(check: CheckFn): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-local-flow-"));
  const originalFetch = globalThis.fetch;
  const priorHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".host");
  try {
    // Regression from run_example_2f9dc4: three rendered references were
    // resent after the model completed its visual observation, at ~3 tok/s.
    const image = (name: string) => ({ name, mime: "image/jpeg", data: Buffer.from(name).toString("base64") });
    const captures: ChatMessage[] = ["maria", "twks", "edolus"].map(name => ({ role: "user", content: `Rendered reference ${name}`, visionEvidencePaths: [`${name}.png`], attachments: [image(name)] }));
    const original = JSON.stringify(captures);
    const firstVision = capRequestImages(captures, 3, 1);
    check("local visual request carries one host frame rather than all three references", firstVision.messages.flatMap(requestMessageImages).length === 1 && firstVision.stubbed === 2);
    check("queued captures do not masquerade as visual observations", firstVision.messages.filter(message => !requestMessageImages(message).length).every(message => /Unobserved captures remain queued/.test(message.content)));
    check("image projection leaves durable unobserved bytes untouched", JSON.stringify(captures) === original);
    let visualHistory = releaseObservedHostImages(captures, firstVision.messages).messages;
    check("successful observation releases only the frame actually sent", visualHistory.flatMap(requestMessageImages).map(frame => frame.name).join(",") === "maria,twks");
    const secondVision = capRequestImages(visualHistory, 3, 1);
    check("next local turn exposes the next previously unobserved reference", secondVision.messages.flatMap(requestMessageImages)[0]?.name === "twks");
    visualHistory = releaseObservedHostImages(visualHistory, secondVision.messages).messages;
    visualHistory = releaseObservedHostImages(visualHistory, capRequestImages(visualHistory, 3, 1).messages).messages;
    check("all three captures are observed once without permanent image replay", visualHistory.flatMap(requestMessageImages).length === 0 && visualHistory.every(message => message.content.includes(message.visionEvidencePaths![0])));
    const userImage: ChatMessage = { role: "user", content: "Original attachment", attachments: [image("user")] };
    check("original user attachments are never consumed as host captures", releaseObservedHostImages([userImage], [userImage]).messages[0] === userImage);
    check("failed request with no completed observation releases no pixels", releaseObservedHostImages(captures, []).released === 0);
    const manyFrames: ChatMessage[] = [{ role: "user", content: "many", attachments: [image("a"), image("b"), image("c"), image("d"), image("e")] }];
    const frameCap = capRequestImages(manyFrames, 3);
    check("cap counts individual frames within one message", frameCap.messages.flatMap(requestMessageImages).length === 3 && frameCap.stubbed === 2);
    const partImage = image("parts-only");
    const ordered: ChatMessage = { role: "user", content: "ordered", parts: [{ type: "text", text: "keep" }, { type: "image", image: partImage }], attachments: [partImage] };
    check("attachment and ordered part copies count as one image", requestMessageImages(ordered).length === 1);
    check("ordered image parts cannot bypass a zero-image cap", capRequestImages([ordered], 0).messages.flatMap(requestMessageImages).length === 0 && ordered.parts?.length === 2);
    const hostParts: ChatMessage = { ...ordered, visionEvidencePaths: ["parts.png"] };
    check("observed ordered host parts lose pixels but retain text", releaseObservedHostImages([hostParts], [hostParts]).messages[0].parts?.length === 1);

    // Native SSE has no prose while a large write argument is being generated.
    // Progress must arrive before the completed call and never contain payload bytes.
    globalThis.fetch = (async () => new Response([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "native-progress", function: { name: "read_file", arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] } }] },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const streaming = new OpenAIProvider({ provider: "llamacpp", model: "regression", baseUrl: "http://127.0.0.1:19992/v1" }, "llamacpp");
    const events: StreamEvent[] = [];
    for await (const event of streaming.streamChat(MESSAGES, [READ])) events.push(event);
    const progress = events.filter(event => event.type === "tool_progress");
    const completed = events.find(event => event.type === "result");
    check("native argument SSE reports progress before the completed action", progress.length === 2 && events[0].type === "tool_progress" && events.at(-1)?.type === "result");
    check("native progress measures argument bytes without exposing them", progress[0].argumentCharacters === 8 && progress[1].argumentCharacters === 20 && !JSON.stringify(progress).includes("README.md"));
    check("progress never changes the final tool name, identity or arguments", completed?.type === "result" && completed.result.toolCalls[0]?.id === "native-progress" && completed.result.toolCalls[0]?.name === "read_file" && completed.result.toolCalls[0]?.arguments.path === "README.md");
    globalThis.fetch = originalFetch;

    const cancelRoot = path.join(root, "cancel-native");
    fs.mkdirSync(cancelRoot);
    const cancel = new AbortController();
    const cancelRegistry = new Registry();
    const { registerFsTools: registerCancelFsTools } = await import("../core/tools/fs");
    registerCancelFsTools(cancelRegistry);
    const cancelEmitter = new ProgressEmitter();
    const statuses: string[] = [];
    cancelEmitter.on(event => { if (event.type === "status") statuses.push(String(event.data.message || "")); });
    let sentCaptureNames: string[] = [];
    const interruptedProvider: Provider = {
      name: "llamacpp",
      capabilities: () => ({ streaming: true, nativeTools: true, vision: true, contextWindow: 32768, maxOutputTokens: 8192 }),
      estimateTokens: text => Math.ceil(text.length / 4),
      chat: async () => ({ text: "{}", toolCalls: [], usage: { prompt: 0, completion: 0 } }),
      async *streamChat(messages) {
        sentCaptureNames = messages.flatMap(requestMessageImages).map(frame => frame.name || "");
        yield { type: "tool_progress", id: "interrupted-write", name: "write_file", argumentCharacters: 500 };
        yield { type: "tool_progress", id: "interrupted-write", name: "write_file", argumentCharacters: 800 };
        cancel.abort(new Error("synthetic cancellation while native arguments are streaming"));
        throw cancel.signal.reason;
      },
    };
    const pending: ChatMessage[] = [{role:"user", content:"oldest host frame", visionEvidencePaths:["queued.png"], attachments:[image("queued")]}, ...captures];
    const pendingBefore = JSON.stringify(pending);
    const cancelled = await runInterruptedAgent({ task: "Create a small text file.", projectRoot: cancelRoot, provider: interruptedProvider, registry: cancelRegistry,
      config: { ...DEFAULT_CONFIG, provider: { ...DEFAULT_CONFIG.provider, provider: "llamacpp", model: "offline-regression" }, adaptiveTaskLoop: false, intentClarify: "off", brainJudgment: "off" },
      systemPrompt: "", approval: async () => "allow", emitter: cancelEmitter, signal: cancel.signal, maxIterations: 1, intentClarify: "off", brainJudgment: "off", priorMessages: pending });
    const cancelLedger = fs.readFileSync(path.join(cancelRoot, ".clasp", "runs", cancelled.runId, "ledger.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const partial = cancelLedger.find(row => row.kind === "assistant.chunk" && row.data.complete === false);
    check("real loop cancellation preserves the final native progress receipt", cancelled.stopReason === "cancelled" && partial?.data.partialToolCalls?.[0]?.argumentCharacters === 800);
    check("cancelled native arguments never become filesystem tool actions", !cancelLedger.some(row => row.kind === "tool.running") && !fs.existsSync(path.join(cancelRoot, "probe.txt")));
    check("real loop surfaces native argument progress to the UI", statuses.some(message => /generating write_file arguments.*500 characters/.test(message)));
    check("real local dispatch queues host frames and cancellation never consumes them",
      sentCaptureNames.join(",") === "maria,twks,edolus" &&
      cancelLedger.some(row => row.kind === "context.images-released" && row.data.released === 1 && row.data.retained === 3) &&
      !cancelLedger.some(row => row.kind === "context.images-observed") && JSON.stringify(pending) === pendingBefore && JSON.stringify(captures) === original);

    const ctx: ToolContext = { root, runId: "local-flow", approval: async () => "allow", checkpoints: new CheckpointStore(root) };
    const shell = new Registry();
    registerShellTools(shell);
    const executed = await shell.dispatch("run_command", { command: "\r\n\r\necho CLASP_EXEC_REGRESSION\r\n\r\n" }, ctx);
    check("Windows framed command actually executes and reports elapsed time", executed.ok && executed.output.includes("CLASP_EXEC_REGRESSION") && /elapsed [\d.]+s/.test(executed.output), executed.output);
    const empty = await shell.dispatch("run_command", { command: "\n  \n" }, ctx);
    check("empty commands cannot return false success", !empty.ok && (await executeCommand("\n", root)).exitCode !== 0);
    const failure = await executeCommand("\nexit 7\n", root);
    check("framed failing command preserves the actual exit code", failure.exitCode === 7, JSON.stringify(failure));

    const xml = '<tool_call><function=edit_file><parameter=path>\n\n  src/app/page.tsx\n\n</parameter><parameter=oldText>\n  original();\n</parameter><parameter=newText>\n\n  changed();\n\n</parameter></function></tool_call>';
    const call = parseToolCalls(xml, ["edit_file"]).calls[0];
    check("XML operational paths drop framing whitespace", call?.arguments.path === "src/app/page.tsx", JSON.stringify(call));
    check("XML exact-match bodies drop only the transport separator", call?.arguments.oldText === "  original();" && call?.arguments.newText === "\n  changed();\n", JSON.stringify(call?.arguments));
    const recordedBrowse = '<tool_call>\n<function=browse_page>\n<parameter=url>\nhttps://edolus.com\n</parameter>\n<parameter>mode>\nboth\n</parameter>\n<parameter>question>\nInteractive portfolio techniques\n</parameter>\n<parameter>settleMs>\n3000\n</parameter>\n</function>\n</tool_call>';
    const browseCall = parseToolCalls(recordedBrowse, ["browse_page"]).calls[0];
    check("recorded Qwen XML retains all browse arguments rather than only URL", browseCall?.arguments.url === "https://edolus.com" && browseCall.arguments.mode === "both" && browseCall.arguments.question === "Interactive portfolio techniques" && browseCall.arguments.settleMs === 3000 && !browseCall.argumentError, JSON.stringify(browseCall));
    const damaged = parseToolCalls('<function=browse_page><parameter=url>https://example.com</parameter><parameter>unnameable value</parameter></function>', ["browse_page"]).calls[0];
    check("partially unparseable XML cannot run silently with defaults", !!damaged?.argumentError && damaged.argumentError.raw.includes("unnameable"));
    const ambiguous = parseToolCalls('<function=read_file><parameter=path>a</parameter><parameter name="path">b</parameter></function>', ["read_file"]).calls[0];
    check("duplicate XML argument names require explicit repair", !!ambiguous?.argumentError);
    const twoCalls = [{ tool: "read_file", arguments: { path: "a" } }, { tool: "read_file", arguments: { path: "b" } }];
    for (const [form, text] of Object.entries({ array: JSON.stringify(twoCalls), wrapper: JSON.stringify({ tool_calls: twoCalls }), fence: "```tool\n" + twoCalls.map(item => JSON.stringify(item)).join("\n") + "\n```" })) {
      const parsed = parseToolCalls(text, ["read_file"]);
      check(`explicit ${form} batch retains both ordered tool calls`, parsed.calls.length === 2 && parsed.calls[0].arguments.path === "a" && parsed.calls[1].arguments.path === "b", JSON.stringify(parsed));
    }
    check("quoted prose examples remain non-executable", parseToolCalls('The documentation says {"tool":"read_file","arguments":{"path":"a"}}.', ["read_file"]).calls.length === 0);

    const userAsk: ChatMessage = { role: "user", content: 'Explain the marker "[CLASP_WORKING_SET_UPDATE_V1]" without changing files.' };
    let progressMessages: ChatMessage[] = [userAsk];
    for (let index = 0; index < 15; index++) progressMessages = replaceProgressRecord(progressMessages, "current review " + index + "x".repeat(6000), false);
    check("fifteen wrapped progress reviews occupy one current record", progressMessages.length === 2 && progressMessages[1].content.includes("current review 14") && !progressMessages[1].content.includes("current review 13") && progressMessages[0] === userAsk);
    const localRecords = replaceProgressRecord(progressMessages, "new local notebook", true);
    check("local current notebook does not also accumulate in history", localRecords.length === 1 && localRecords[0] === userAsk);
    const wrappedRecord = { role: "user" as const, content: labelHostEvidence("[CLASP_WORKING_SET_UPDATE_V1]\nold") };
    check("actual host evidence label is recognized during replacement", replaceProgressRecord([wrappedRecord], "new", false).length === 1);
    const exchange = (id: string): ChatMessage[] => [{ role: "assistant", content: "", toolCalls: [{ id, name: "read_file", arguments: { path: "README.md" } }] }, { role: "tool", toolCallId: id, name: "read_file", content: "UNCHANGED" }];
    const history = [userAsk, ...exchange("successful-read"), ...exchange("repeat-one"), ...exchange("repeat-two")];
    const pruned = pruneStalledExchanges(history, new Set(["repeat-one"]));
    check("stalled history drops superseded attempts and preserves source plus latest receipt", pruned.length === 5 && pruned.some(message => message.toolCallId === "successful-read") && pruned.some(message => message.toolCallId === "repeat-two"));
    const mixed: ChatMessage[] = [{ role: "assistant", content: "", toolCalls: [{ id: "stale", name: "read_file", arguments: {} }, { id: "fresh", name: "read_file", arguments: {} }] }, { role: "tool", content: "", toolCallId: "stale" }, { role: "tool", content: "", toolCallId: "fresh" }];
    check("mixed and outstanding tool batches retain valid pairing", pruneStalledExchanges(mixed, new Set(["stale"])).length === 3 && pruneStalledExchanges(exchange("open").slice(0, 1), new Set(["open"])).length === 1);
    const episode = new LocalStallRecovery();
    check("unchanged progress receives one sidecar review", episode.claimReview() && !episode.claimReview());
    let stopped = false;
    for (let index = 0; index < 6; index++) stopped = episode.observe(String(index)).checkpoint;
    check("unchanged replay is bounded after feedback and history recovery", stopped);
    episode.reset();
    check("new evidence or mutation re-arms recovery without an early checkpoint", episode.claimReview() && !episode.observe("new").checkpoint && episode.attempts === 1);
    const novelty = recordObservationNovelty({ workingSet: createRunWorkingSet({ runId: "duplicate-regression" }), seen: new Set(), tool: "read_file", output: "first duplicate notice", duplicate: true });
    check("a new duplicate notice never counts as fresh evidence", !novelty.novel);
    const native = parseNativeToolArguments({ provider: "llamacpp", id: "native", name: "read_file", raw: '{"path":" README.md "}' });
    check("native arguments remain exact and carry transport provenance", native.arguments.path === " README.md " && native.meta?.toolTransport === "native");

    let next: ChatResult = { text: "", usage: { prompt: 0, completion: 0 }, toolCalls: [{ id: "text", name: "read_file", arguments: { path: "README.md" } }], toolTransport: "text" };
    const raw: Provider = {
      name: "llamacpp", estimateTokens: text => Math.ceil(text.length / 4),
      capabilities: () => ({ nativeTools: true, vision: false, streaming: false, contextWindow: 32768, maxOutputTokens: 4096 }),
      chat: async () => next,
    };
    const wrapped = withRuntimeContract(raw, { provider: "llamacpp", baseUrl: "http://localhost:19991/v1", model: "regression" });
    await wrapped.chat(MESSAGES, [READ]);
    check("recovered text tool calls never verify native-tool support", wrapped.capabilities().facts?.nativeTools?.knowledge !== "verified");
    next = { text: "", usage: { prompt: 0, completion: 0 }, toolCalls: [native], toolTransport: "native" };
    await wrapped.chat(MESSAGES, [READ]);
    check("real native calls verify native-tool support", wrapped.capabilities().facts?.nativeTools?.knowledge === "verified" && wrapped.capabilities().facts?.nativeTools?.value === true);
    check("runtime receipt identifies the corrected adapter version", wrapped.lastRequestReceipt?.()?.adapterSchemaVersion === 3);

    const requests: Record<string, unknown>[] = [];
    let rejectSchema = false;
    let rejectTools = false;
    let toolsFirst = false;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (requests.length > 10) throw new Error("unbounded provider retry regression");
      if (toolsFirst && rejectTools && body.tools) return new Response('{"error":"tools are not supported by this template"}', { status: 400 });
      if (rejectSchema && body.response_format) return new Response('{"error":"unsupported response_format json_schema"}', { status: 400 });
      if (rejectTools && body.tools) return new Response('{"error":"tools are not supported by this template"}', { status: 400 });
      const response = { choices: [{ message: { content: '{"decision":"edit","rationale":"act"}' }, finish_reason: "stop" }] };
      if (body.stream) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"decision":"edit","rationale":"act"}' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      return new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const make = (runtime = "llamacpp") => new OpenAIProvider({ provider: "openai", baseUrl: "http://127.0.0.1:19992/v1", model: "regression" }, runtime);
    const structured = { structured: { name: "progress_decision", schema: PROGRESS_JSON_SCHEMA } };
    const local = make();
    await local.chat(MESSAGES, [READ], structured);
    const format = requests.at(-1)?.response_format as { type?: string; schema?: Record<string, unknown> };
    check("managed llama sends its documented schema envelope without changing optional fields", format?.type === "json_object" && JSON.stringify(format.schema) === JSON.stringify(PROGRESS_JSON_SCHEMA));
    check("managed llama requests native tool parsing and prompt caching", requests.at(-1)?.parse_tool_calls === true && requests.at(-1)?.cache_prompt === true);
    requests.length = 0;
    const generic = make("openai");
    await generic.chat(MESSAGES, [READ]);
    await generic.chat(MESSAGES, [READ], structured);
    check("generic compatible endpoints remain byte-identical with an unsupported schema request", JSON.stringify(requests[0]) === JSON.stringify(requests[1]));
    rejectSchema = true;
    requests.length = 0;
    const older = make();
    const olderResult = await older.chat(MESSAGES, [], structured);
    await older.chat(MESSAGES, [], structured);
    check("older llama rejects grammar once then succeeds without retry loops", requests.length === 3 && !!requests[0]?.response_format && !requests[1]?.response_format && !requests[2]?.response_format);
    check("grammar fallback reports that no constraint was applied", olderResult.structured?.envelope === "none");
    requests.length = 0;
    const olderStream = make();
    for await (const _event of olderStream.streamChat(MESSAGES, [], structured)) { /* drain */ }
    check("streaming grammar rejection also retries without the unsupported envelope", requests.length === 2 && !requests[1]?.response_format);
    rejectSchema = false;
    rejectTools = true;
    const fallback = make();
    await fallback.chat(MESSAGES, [READ]);
    check("explicit native-tool rejection updates the provider's actual capability", fallback.capabilities().nativeTools === false);
    rejectSchema = true;
    toolsFirst = true;
    requests.length = 0;
    const combined = make();
    await combined.chat(MESSAGES, [READ], structured);
    check("tool-first and schema-second rejections degrade within one bounded chat attempt", requests.length === 3 && !requests[2]?.tools && !requests[2]?.response_format);
    toolsFirst = false;
    requests.length = 0;
    const reverseCombined = make();
    await reverseCombined.chat(MESSAGES, [READ], structured);
    check("schema-first and tool-second rejections also degrade without multiplying retries", requests.length === 3 && !requests[2]?.tools && !requests[2]?.response_format);
    rejectSchema = false;
    const pinnedNative = new OpenAIProvider({ provider: "openai", baseUrl: "http://127.0.0.1:19992/v1", model: "regression", toolMode: "native" }, "llamacpp");
    requests.length = 0;
    let pinnedRejected = false;
    try { await pinnedNative.chat(MESSAGES, [READ]); } catch { pinnedRejected = true; }
    check("pinned native mode reports one rejection without an ineffective fallback", pinnedRejected && requests.length === 1);
    requests.length = 0;
    pinnedRejected = false;
    try { for await (const _event of pinnedNative.streamChat(MESSAGES, [READ])) { /* drain */ } } catch { pinnedRejected = true; }
    check("pinned native streaming cannot recurse on repeated tool rejections", pinnedRejected && requests.length === 1);
    const observedNative = withRuntimeContract(pinnedNative, { provider: "llamacpp", baseUrl: "http://localhost:19992/v1", model: "pinned-regression" });
    try { await observedNative.chat(MESSAGES, [READ]); } catch { /* expected refusal */ }
    check("tool rejection records tool support without corrupting vision facts", observedNative.capabilities().facts?.nativeTools?.value === false && observedNative.capabilities().facts?.nativeTools?.knowledge === "verified" && observedNative.capabilities().facts?.vision?.knowledge !== "verified");
    rejectTools = false;
    globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "recovered-native", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] }, finish_reason: "tool_calls" }] }))) as typeof fetch;
    await observedNative.chat(MESSAGES, [READ]);
    check("a later successful native response corrects an observed negative fact", observedNative.capabilities().facts?.nativeTools?.value === true && observedNative.capabilities().facts?.nativeTools?.knowledge === "verified");

    const task = "Improve the layout. " + "Keep all sections. ".repeat(90) + "At the end implement SpamCheck and contact Supabase storage.";
    const contract = fallbackTaskRunContract(task);
    check("fallback contract preserves requirements after the compact objective", contract.objective.length <= 800 && contract.originalTask === task && contract.criteria.some(criterion => criterion.required && criterion.statement.includes("SpamCheck") && criterion.statement.includes("Supabase")));

    const policy = { localProvider: true, hasMcp: true, ingestIsolated: false, planMode: false, skipWorkspace: false, evolveMode: false, nanoBanana: false, falMedia: false, desktop: false, hasCms: false };
    const leased = defaultLeaseCapabilityIds(policy);
    const deferred = deferredCapabilityIds(policy);
    check("local maintenance schemas are deferred but remain discoverable", ["memory", "skills", "mcp"].every(id => !leased.includes(id) && deferred.includes(id)) && leased.includes("workspace") && leased.includes("base"));
    check("reflection output is bounded without reducing a smaller allowance", reflectionOutputTokens(true, false, 8000) === 1536 && reflectionOutputTokens(true, true, 8000) === 4096 && reflectionOutputTokens(true, false, 512) === 512 && reflectionOutputTokens(false, false, 8000) === 8000);
    check("productive local reads avoid repeated metronome reviews", !shouldReviewObservations({ local: true, observations: 3, mutations: false }) && shouldReviewObservations({ local: true, observations: 6, mutations: false }) && !shouldReviewObservations({ local: true, observations: 20, mutations: true }) && !shouldReviewObservations({ local: true, observations: 20, mutations: false, priorDecision: "edit" }));
        const localRuntimeProfile = runtimeProfileFor("llamacpp");
    const hostedRuntimeProfile = runtimeProfileFor("deepseek");
        const designLookPlan = buildDesignResearchPlan("can you make it more visually impressive, you can do some research. make sure to run the server instead of just looking in the index. npm run dev", {});
    check("style-only visual asks activate the vetted design-research brain and add the local inspiration pass",
      designLookPlan.active && designLookPlan.categories.includes("gallery") &&
        designLookPlan.preferredDomains.includes("awwwards.com") &&
        renderLocalModelGuidance({ nativeTools: true, designResearch: true }).includes("DESIGN INSPIRATION PASS") &&
        !renderLocalModelGuidance({ nativeTools: true, designResearch: false }).includes("DESIGN INSPIRATION PASS"),
      JSON.stringify({ active: designLookPlan.active, categories: designLookPlan.categories, domains: designLookPlan.preferredDomains.slice(0, 5) }),
    );
    const chunkGuidance = renderLocalModelGuidance({ nativeTools: true });
    check("local guidance asks for dynamic chunking, not scope reduction",
      chunkGuidance.includes("Context & chunking") &&
        chunkGuidance.includes("Scope is dynamic, not reduced") &&
        chunkGuidance.includes("baseline, not a lock") &&
        chunkGuidance.includes("Before context reaches about 65%" ) &&
        chunkGuidance.includes("revise or redo the earlier work deliberately"),
      chunkGuidance.slice(0, 800),
    );
check("runtime profile centralizes local-only policy while hosted stays unchanged",
      localRuntimeProfile.isLocal && localRuntimeProfile.tools.trimResearchTools &&
        localRuntimeProfile.tools.maxImagesPerRequest === 3 &&
        localRuntimeProfile.verification.autoVerifyAfterUiMutation && localRuntimeProfile.edits.cssGuards &&
        localRuntimeProfile.context.compactionThresholdRatio === 0.75 &&
        !hostedRuntimeProfile.isLocal && !hostedRuntimeProfile.tools.trimResearchTools &&
        !hostedRuntimeProfile.verification.autoVerifyAfterUiMutation && !hostedRuntimeProfile.edits.cssGuards &&
        hostedRuntimeProfile.context.compactionThresholdRatio === 0.9,
    );
check("skipping family tuning retains the managed Qwen native-tool template", managedModelServerArgs("Qwen3.8-27B-IQ2_M.gguf", { skipAutoServerArgs: true }, []).join() === "--jinja");
    check("explicit template choices and manual tool mode remain authoritative", managedModelServerArgs("Qwen3.8-27B-IQ2_M.gguf", { skipAutoServerArgs: true }, ["--no-jinja"]).length === 0 && managedModelServerArgs("Qwen3.8-27B-IQ2_M.gguf", { skipAutoServerArgs: true, applyModelToolMode: false }, []).length === 0);
    // LOCAL-ONLY template override (A/B tool-call formatting): normalized, argv-only,
    // never added when a pasted flag already chose a template, and harmless if missing.
    const localTemplate = path.join(root, "local-only-template.jinja");
    fs.writeFileSync(localTemplate, "{{ messages }}");
    check(
      "local template override is normalized, argv-only and missing files are ignored",
      normalizeLlamaConfig({ chatTemplateFile: "  " + localTemplate + "  " }).chatTemplateFile === localTemplate &&
        chatTemplateServerArgs({ chatTemplateFile: localTemplate } as never, []).join() ===
          `--chat-template-file,${path.resolve(localTemplate)}` &&
        chatTemplateServerArgs({ chatTemplateFile: localTemplate } as never, ["--chat-template", "x"]).length === 0 &&
        chatTemplateServerArgs({ chatTemplateFile: path.join(root, "missing.jinja") } as never, []).length === 0,
    );

    fs.mkdirSync(path.join(root, "src", "app"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "app", "page.tsx"), "export default function Page() { return <main>Hello</main> }");
    const verify = new Registry();
    registerVerifyUiTool(verify);
    let visited = "";
    let viewports: string[] = [];
    ctx.browsePage = async opts => { visited = opts.url; viewports = opts.viewports; return { url: opts.url, finalUrl: opts.url, title: "App", text: "Hello", shots: [] }; };
    const source = await verify.dispatch("inspect_artifact", { path: "src/app/page.tsx" }, ctx);
    check("framework source without a server cannot masquerade as rendered evidence", !source.ok && visited === "" && !!source.error?.includes("readyUrl"), source.error);
    rememberProjectAppUrl(root, "http://localhost:3000/");
    const rendered = await verify.dispatch("inspect_artifact", { path: "src/app/page.tsx", viewports: ["narrow"] }, ctx);
    check("observed framework server renders the inferred route rather than source code", rendered.ok && visited === "http://localhost:3000/" && viewports.join() === "narrow", visited);
    /**
     * A DEV-SERVER PROJECT'S index.html IS NOT RENDER EVIDENCE BEFORE ITS SERVER EXISTS.
     * MEASURED (`run_example_9f6b8f`): the model checked `index.html` while Vite was
     * started too late; a file:// capture of a module app shows an unstyled page. The
     * tool must refuse and name the exact recovery (start the server, inspect the URL).
     */
    const viteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-vite-entry-"));
    fs.writeFileSync(path.join(viteRoot, "index.html"), "<!doctype html><div id=app></div>");
    fs.writeFileSync(
      path.join(viteRoot, "package.json"),
      JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "^5.4.0" } }),
    );
    let viteStaticCapture = false;
    const viteCtx = {
      ...ctx,
      root: viteRoot,
      capturePage: (async () => { viteStaticCapture = true; throw new Error("must not capture"); }) as never,
    };
    const viteRefused = await verify.dispatch("inspect_artifact", { path: "index.html" }, viteCtx as never);
    check(
      "a dev-server project's index.html cannot be inspected as a static file before its server exists",
      !viteRefused.ok && viteStaticCapture === false && /dev-server project|run_command/.test(String(viteRefused.error)),
      viteRefused.error,
    );
    fs.rmSync(viteRoot, { recursive: true, force: true });
    /**
     * A STATIC HTML ENTRY IS NOT A RENDERED APP WHEN A DEV SERVER IS RUNNING.
     * MEASURED (`run_example_9f6b8f`, 2026-11-25): `inspect_artifact {path:"index.html"}`
     * captured file://index.html of a Vite app after `npm run dev` was READY, showed an
     * unstyled page, and the model rewrote the stylesheet four times chasing that false
     * negative. With a remembered app URL the same call must inspect the served page.
     */
    fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><title>App</title><div id=app></div>");
    visited = "";
    let staticCaptureUsed = false;
    ctx.capturePage = (async () => { staticCaptureUsed = true; throw new Error("static capture must not run for a served app"); }) as never;
    const servedIndex = await verify.dispatch("inspect_artifact", { path: "index.html" }, ctx);
    check(
      "index.html of a running app is inspected through the dev server, not file://",
      servedIndex.ok && visited === "http://localhost:3000/" && staticCaptureUsed === false &&
        String(servedIndex.output).includes("SERVED APP: http://localhost:3000/"),
      visited,
    );
    /**
     * DEV-SERVER FAILURES ARE RENDER EVIDENCE.
     * MEASURED (`run_example_9f6b8f`): Vite printed `[postcss] … hero.css Unknown
     * word opacity` on every request while `inspect_artifact` reported zero runtime
     * errors; the model polished CSS for ten minutes against a broken page. The
     * newest background log must be parsed into the tool result and into data.
     */
    fs.mkdirSync(path.join(root, ".clasp"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".clasp", "background-check.log"),
      "> cinder-one-broiler@1.0.0 dev\n> vite\n\nVITE v5.4.10 ready in 228 ms\n" +
        "[vite] Internal server error: [postcss] postcss-import: C:\\project\\src\\styles\\hero.css:28:5: Unknown word opacity\n" +
        "  Plugin: vite:css\n  File: C:/project/src/styles/hero.css:28:4\n",
    );
    const broken = await verify.dispatch("inspect_artifact", { path: "index.html" }, ctx);
    check(
      "a failing dev-server log is surfaced in render evidence as broken app state",
      broken.ok && String(broken.output).includes("DEV SERVER IS FAILING") &&
        (broken.data as { devServer?: { errorCount?: number } } | undefined)?.devServer?.errorCount !== undefined &&
        ((broken.data as { devServer?: { errorCount?: number } } | undefined)?.devServer?.errorCount || 0) >= 1 &&
        String(broken.output).includes("Unknown word opacity"),
      JSON.stringify((broken.data as { devServer?: unknown } | undefined)?.devServer),
    );
    const diagnosticsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-devserver-"));
    fs.mkdirSync(path.join(diagnosticsRoot, ".clasp"), { recursive: true });
    fs.writeFileSync(
      path.join(diagnosticsRoot, ".clasp", "background-a.log"),
      "\u001b[31m[vite] Internal server error: [postcss] Unknown word opacity\u001b[39m\n\u001b[31m[vite] Internal server error: [postcss] Unknown word opacity\u001b[39m\nError: Failed to resolve import './missing.js'\n",
    );
    const parsed = readDevServerDiagnostics(diagnosticsRoot);
    check(
      "dev-server diagnostics strip ANSI, capture compile errors and dedupe",
      !!parsed && parsed.errorCount === 2 &&
        parsed.errors[0] === "Error: Failed to resolve import './missing.js'" &&
        parsed.errors[1] === "[vite] Internal server error: [postcss] Unknown word opacity" &&
        formatDevServerDiagnostics(parsed).includes("DEV SERVER IS FAILING"),
      JSON.stringify(parsed?.errors?.[0]),
    );
    fs.writeFileSync(path.join(diagnosticsRoot, ".clasp", "background-b.log"), "> vite\n\nready in 200 ms\n");
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(diagnosticsRoot, ".clasp", "background-b.log"), future, future);
    check(
      "the newest dev-server log wins so a stale failure cannot be reported",
      latestBackgroundLog(diagnosticsRoot)?.file.endsWith("background-b.log") === true &&
        readDevServerDiagnostics(diagnosticsRoot)?.errorCount === 0,
      latestBackgroundLog(diagnosticsRoot)?.file,
    );
    fs.rmSync(diagnosticsRoot, { recursive: true, force: true });
    check("static framework routes are inferred; dynamic and intercepted routes require a concrete URL", frameworkRouteForFile("src/app/(site)/contact/page.tsx") === "/contact" && frameworkRouteForFile("pages/contact/index.tsx") === "/contact" && frameworkRouteForFile("app/[slug]/page.tsx") === null && frameworkRouteForFile("app/(..)photos/page.tsx") === null);

    // The real loop must send the changing notebook after history, keeping the
    // expensive system/tool prefix reusable. Auxiliary mock replies stay offline.
    const { bootSqlJs } = await import("../core/sqljs");
    await bootSqlJs();
    const { runAgent } = await import("../core/agent/loop");
    const { MockProvider } = await import("../core/providers/mock");
    const { loadConfig } = await import("../core/config");
    const { Emitter } = await import("../core/events");
    const { registerFsTools } = await import("../core/tools/fs");
    const { registerFinishTool } = await import("../core/agent/finish");
    const integrityRegistry = new Registry(); registerFsTools(integrityRegistry);
    const writeSpec = integrityRegistry.get("write_file")!;
    const localWriteSchema = llamaToolParameters(writeSpec.parameters);
    check("local write schema retains named fields and required path without a predicate-only root union", !localWriteSchema.oneOf && !!(localWriteSchema.properties as Record<string, unknown>).content && (localWriteSchema.required as string[]).includes("path") && !!writeSpec.parameters.oneOf);
    const structural = { type: "object", properties: { path: { type: "string" } }, oneOf: [{ properties: { special: { type: "string" } } }] };
    check("local schema projection never flattens structural alternatives", llamaToolParameters(structural).oneOf === structural.oneOf);
    const noContent = await integrityRegistry.dispatch("write_file", { path: "must-not-exist.txt" }, ctx);
    const bothContents = await integrityRegistry.dispatch("write_file", { path: "must-not-exist.txt", content: "data", contentRef: { segmentId: "input-1", sha256: "a".repeat(64) } }, ctx);
    check("host still rejects absent or conflicting write contents before any file is created", !noContent.ok && !bothContents.ok && !fs.existsSync(path.join(root, "must-not-exist.txt")));
    const literalEmpty = parseNativeToolArguments({ provider: "local", id: "empty", name: "write_file", raw: "{}" });
    const absentPayload = parseNativeToolArguments({ provider: "local", id: "absent", name: "write_file", raw: "" });
    check("native provenance distinguishes a literal empty object from missing argument bytes", (literalEmpty.meta?.argumentPayload as Record<string, unknown>).characters === 2 && (literalEmpty.meta?.argumentPayload as Record<string, unknown>).present === true && (absentPayload.meta?.argumentPayload as Record<string, unknown>).present === false);
    const integrityFetch = globalThis.fetch;
    try {
      for (const streaming of [false, true]) {
        const sent: Record<string, unknown>[] = [];
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)); sent.push(body);
          const message = body.tools
            ? { content: "", tool_calls: [{ index: 0, id: "empty-" + sent.length, type: "function", function: { name: "read_file", arguments: "{}" } }] }
            : { content: '<tool_call><function=read_file><parameter=path>README.md</parameter></function></tool_call>' };
          return new Response(body.stream ? `data: ${JSON.stringify({ choices: [{ delta: message, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n` : JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }));
        }) as typeof fetch;
        const model = new OpenAIProvider({ provider: "llamacpp", model: "regression", baseUrl: "http://localhost:19994/v1", toolMode: "auto" }, "llamacpp");
        let last: ChatResult | undefined;
        const replies: ChatResult[] = [];
        for (let n = 0; n < 3; n++) {
          if (streaming) { for await (const event of model.streamChat(MESSAGES, [READ])) if (event.type === "result") last = event.result; }
          else last = await model.chat(MESSAGES, [READ]);
          if (last) replies.push(last);
        }
        check(`${streaming ? "streaming" : "ordinary"} local auto transport recovers repeated empty native arguments using text on the next request`, sent.length === 3 && !!sent[0].tools && !!sent[1].tools && !sent[2].tools && last?.toolCalls[0]?.arguments.path === "README.md" && last?.toolTransport === "text");
        check(`${streaming ? "streaming" : "ordinary"} empty native argument objects are classified before execution`, replies.slice(0, 2).every(reply => reply.toolCalls[0]?.argumentError?.raw === "{}" && reply.toolCalls[0]?.argumentError?.message.includes("JSON decoding did not discard")));
        const pinned = new OpenAIProvider({ provider: "llamacpp", model: "regression", baseUrl: "http://localhost:19994/v1", toolMode: "native" }, "llamacpp");
        for (let n = 0; n < 3; n++) await pinned.chat(MESSAGES, [READ]);
        check(`${streaming ? "streaming fixture" : "ordinary fixture"} preserves pinned native transport despite empty calls`, sent.slice(3).every(body => !!body.tools));
        sent.length = 0;
        await pinned.chat(MESSAGES, [writeSpec]);
        const wire = ((sent[0].tools as Array<{ function: { parameters: Record<string, unknown> } }>)[0]).function.parameters;
        check(`${streaming ? "streaming fixture" : "ordinary fixture"} sends the corrected write schema through the real adapter`, !wire.oneOf && !!wire.properties && (wire.required as string[]).includes("path"));
      }
    } finally { globalThis.fetch = integrityFetch; }
    const cssPath = path.join(root, "integrity.css");
    fs.writeFileSync(cssPath, "before\r\n  color: red;\r\nafter\r\n");
    const cssEdit = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", oldText: "color: red;", newText: "color: teal;\n  display: block;" }, ctx);
    const cssBytes = fs.readFileSync(cssPath, "utf8");
    check("single-line matches with multiline replacements preserve uniform Windows line endings", cssEdit.ok && cssBytes.includes("color: teal;\r\n  display: block;") && !/(?<!\r)\n/.test(cssBytes), cssBytes);
    fs.writeFileSync(path.join(root, "whitespace.css"), "prefix\r\n  first\r\n  second\r\nsuffix\r\n");
    const whitespaceEdit = await integrityRegistry.dispatch("edit_file", { path: "whitespace.css", oldText: "first\nsecond", newText: "  replacement\n  next" }, ctx);
    check("unique whitespace fallback preserves untouched bytes and all Windows endings", whitespaceEdit.ok && fs.readFileSync(path.join(root, "whitespace.css"), "utf8") === "prefix\r\n  replacement\r\n  next\r\nsuffix\r\n");
    const staleEdit = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", oldText: "teal", newText: "blue", expectedSha256: "a".repeat(64) }, ctx);
    check("single oldText replacements honor the supplied stale-write guard", !staleEdit.ok && fs.readFileSync(cssPath, "utf8") === cssBytes);
    const missingNew = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", oldText: "teal" }, ctx);
    check("missing replacement arguments cannot silently delete existing content", !missingNew.ok && fs.readFileSync(cssPath, "utf8") === cssBytes);
    const mixedSelector = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", oldText: "teal", newText: "blue", startLine: 1, endLine: 1 }, ctx);
    check("contradictory oldText and line selectors cannot silently choose a different edit", !mixedSelector.ok && fs.readFileSync(cssPath, "utf8") === cssBytes);
    fs.writeFileSync(cssPath, "  one\n  two\n\n    one\n    two\n");
    const ambiguousEdit = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", oldText: "one\ntwo", newText: "replacement" }, ctx);
    check("whitespace fallback refuses two plausible matches rather than editing the first", !ambiguousEdit.ok && ambiguousEdit.error?.includes("2 times") === true && fs.readFileSync(cssPath, "utf8").includes("    two"));
    fs.writeFileSync(cssPath, "first\r\ndelete\r\nlast\r\n");
    const readCss = await integrityRegistry.dispatch("read_file", { path: "integrity.css" }, ctx);
    const deleted = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", startLine: 2, endLine: 2, expectedSha256: readCss.data?.sha256, newText: "" }, ctx);
    check("empty line-range replacement removes the selected line without inserting a blank one", deleted.ok && fs.readFileSync(cssPath, "utf8") === "first\r\nlast\r\n", deleted.error);
    const atomic = await integrityRegistry.dispatch("edit_file", { path: "integrity.css", patches: [{ oldText: "first", newText: "changed" }, { oldText: "absent", newText: "wrong" }] }, ctx);
    check("a failed second patch leaves all original bytes intact", !atomic.ok && fs.readFileSync(cssPath, "utf8") === "first\r\nlast\r\n");
    /**
     * EDIT-RELIABILITY LAYER (local runs): whitespace-drift oldText, line-range edits
     * without a hash, and the CSS structural guard. MEASURED (`run_example_de0bbc`,
     * 2026-11-25): `at50% 40%` vs `at 50% 40%` failed exact matching, and a truncated
     * newText left main.js unparsable (auto-reverted). The local path must absorb the
     * whitespace class, never require a hash for an explicit range, and refuse a
     * stylesheet that cannot parse.
     */
    const localCtx: ToolContext = { ...ctx, localProvider: true };
    const hostedCtx: ToolContext = { ...ctx, localProvider: false };
    fs.writeFileSync(path.join(root, "fuzzy.css"), ".hero {\n  background: radial-gradient(ellipse at 50% 40%, #000 0%, transparent 70%);\n}\n");
    const fuzzyLocal = await integrityRegistry.dispatch("edit_file", {
      path: "fuzzy.css",
      oldText: ".hero {\n  background: radial-gradient(ellipse at50% 40%, #000 0%, transparent 70%);\n}",
      newText: ".hero {\n  background: radial-gradient(ellipse at 60% 30%, #000 0%, transparent 70%);\n}",
    }, localCtx);
    check(
      "whitespace-drift oldText applies on a local run with a visible fuzzy receipt",
      fuzzyLocal.ok && !!(fuzzyLocal.data as { fuzzyMatch?: unknown } | undefined)?.fuzzyMatch &&
        fs.readFileSync(path.join(root, "fuzzy.css"), "utf8").includes("60% 30%") &&
        String(fuzzyLocal.output).includes("FUZZY WHITESPACE MATCH"),
      fuzzyLocal.error,
    );
    fs.writeFileSync(path.join(root, "fuzzy2.css"), ".hero {\n  background: radial-gradient(ellipse at 50% 40%, #000 0%, transparent 70%);\n}\n");
    const fuzzyHosted = await integrityRegistry.dispatch("edit_file", {
      path: "fuzzy2.css",
      oldText: ".hero {\n  background: radial-gradient(ellipse at50% 40%, #000 0%, transparent 70%);\n}",
      newText: ".hero { color: red; }",
    }, hostedCtx);
    check("the fuzzy whitespace fallback is local-only", !fuzzyHosted.ok && fs.readFileSync(path.join(root, "fuzzy2.css"), "utf8").includes("50% 40%"));
    fs.writeFileSync(path.join(root, "range.css"), "one {\n  color: red;\n}\ntwo {\n  color: blue;\n}\n");
    const rangeNoHash = await integrityRegistry.dispatch("edit_file", { path: "range.css", startLine: 4, endLine: 6, newText: "two {\n  color: teal;\n}\n" }, localCtx);
    check("an explicit line-range edit needs no hash on a local run", rangeNoHash.ok && fs.readFileSync(path.join(root, "range.css"), "utf8").includes("color: teal"));
    const unbalancedWrite = await integrityRegistry.dispatch("write_file", { path: "broken.css", content: ".a {\n  color: red;\n" }, localCtx);
    check(
      "an unbalanced stylesheet from write_file is refused on a local run before it lands",
      !unbalancedWrite.ok && !fs.existsSync(path.join(root, "broken.css")) &&
        String(unbalancedWrite.error).includes("structurally broken"),
      unbalancedWrite.error,
    );
    fs.writeFileSync(path.join(root, "guard.css"), ".a {\n  color: red;\n}\n");
    const unbalancedEdit = await integrityRegistry.dispatch("edit_file", { path: "guard.css", oldText: ".a {\n  color: red;\n}", newText: ".a {\n  color: red;\n  display: block;" }, localCtx);
    check(
      "an edit that would unbalance a stylesheet is refused and leaves the file byte-identical",
      !unbalancedEdit.ok && fs.readFileSync(path.join(root, "guard.css"), "utf8") === ".a {\n  color: red;\n}\n",
      unbalancedEdit.error,
    );
    const balancedWrite = await integrityRegistry.dispatch("write_file", { path: "balanced.css", content: ".a {\n  color: red;\n}\n" }, localCtx);
    check("a balanced stylesheet still writes normally on a local run", balancedWrite.ok && fs.existsSync(path.join(root, "balanced.css")));
    /**
     * CSS SEMANTIC GATE: detects the measured mangled tokens, accepts every valid
     * modern construct we know of, and never dead-ends the model.
     */
    check(
      "css semantic gate detects measured corruption and accepts modern valid CSS",
      cssSemanticIssues(".a { color: rgba(25592260.18); }").length === 1 &&
        cssSemanticIssues(".a { color: rgba(255, 92, 26, 0.18); }").length === 0 &&
        cssSemanticIssues(".a { color: rgb(255 92 26 / 0.18); }").length === 0 &&
        cssSemanticIssues(".a { background: repeating-linear-gradient(-16deg, rgba(1, 2, 3, 0.1) 0 1px, transparent 1px 2px); }").length === 0 &&
        cssSemanticIssues("#nav, .card:nth-child(2n + 1) { color: rebeccapurple; }").length === 0,
    );
    fs.writeFileSync(path.join(root, "gate-corrupt.css"), ".a { color: #0a0c1; }\n.b { color: red; }\n");
    const gatePartial = await integrityRegistry.dispatch("edit_file", { path: "gate-corrupt.css", oldText: ".b { color: red; }", newText: ".b { color: teal; }" }, localCtx);
    check("a partial edit on a corrupted stylesheet is allowed (no dead end)", gatePartial.ok);
    const gateWorse = await integrityRegistry.dispatch("write_file", { path: "gate-corrupt.css", content: ".a { color: #0a0c1; }\n.b { color: #0a0c2; }\n" }, localCtx);
    check("a rewrite that worsens CSS corruption is refused with documented repair options", !gateWorse.ok && /allowCorruption/.test(String(gateWorse.error)));
    const gateBypass = await integrityRegistry.dispatch("write_file", { path: "gate-bypass.css", content: ".a { color: #0a0c1; }", allowCorruption: true }, localCtx);
    check("allowCorruption is a working escape hatch that records a warning", gateBypass.ok && /CSS CORRUPTION/.test(String(gateBypass.output)));
    fs.writeFileSync(path.join(root, "README.md"), "First observed fact: the app uses a contact form.");
    fs.writeFileSync(path.join(root, "second.md"), "Second observed fact: contact submissions require storage.");
    const loopRegistry = new Registry();
    registerFsTools(loopRegistry);
    registerFinishTool(loopRegistry, () => undefined);
    let step = 0;
    const mock = new MockProvider([{ match: () => true, reply: () => ({ toolCalls: [{ name: "read_file", arguments: { path: step++ === 0 ? "README.md" : "second.md" } }] }) }]);
    Object.defineProperty(mock, "name", { value: "llamacpp" });
    const caps = mock.capabilities();
    mock.capabilities = () => ({ ...caps, contextWindow: 65536, maxOutputTokens: 4096 });
    const envelopes: import("../core/providers/types").ChatMessage[][] = [];
    const mockChat = mock.chat.bind(mock);
    mock.chat = async (messages, tools, opts) => {
      if (tools.length) envelopes.push(structuredClone(messages));
      return mockChat(messages, tools, opts);
    };
    const mockStream = mock.streamChat.bind(mock);
    mock.streamChat = async function* (messages, tools, opts) {
      if (tools.length) envelopes.push(structuredClone(messages));
      yield* mockStream(messages, tools, opts);
    };
    const loopRun = await runAgent({ task: "Read README.md and second.md to compare the contact requirements.", projectRoot: root, provider: mock, registry: loopRegistry, config: loadConfig(root), systemPrompt: "Read the provided evidence.", approval: async () => "allow", emitter: new Emitter(), maxIterations: 2, intentClarify: "off" });
    // The budget grace turn intentionally adds a closing instruction.
    const prefixes = envelopes.slice(0, 2).map(messages => messages[0]?.content);
    const states = envelopes.slice(0, 2).map(messages => messages.at(-1)?.content || "");
    check("real local turns retain a stable system prefix across changing observations", prefixes.length === 2 && prefixes[0] === prefixes[1], JSON.stringify({ calls: prefixes.length, lengths: prefixes.map(text => text?.length) }));
    check("current local notebook reaches each request after history and updates", states.length === 2 && states.every(text => text.startsWith("[CLASP CURRENT RUN STATE")) && states[0] !== states[1], JSON.stringify(states.map(text => text.length)));
    check("one-turn budget reminder survives only in the first changing tail", states[0]?.includes("About 1 model turn(s)") && !states[1]?.includes("model turn(s) remain") && prefixes.every(text => !text.includes("model turn(s) remain")));
    check("a README comparison cannot bind the unrelated index.html snapshot or edit target",
      fs.existsSync(path.join(root, "index.html")) && prefixes.length === 2 &&
      [...prefixes,...states].every(text => !text.includes("IDENTIFIED WORKDIR ARTIFACT") && !text.includes("index.html")));
    const persisted = fs.readFileSync(path.join(root, ".clasp", "runs", loopRun.runId, "ledger.jsonl"), "utf8");
    check("real local read turns incur no redundant progress reflection", !persisted.includes('"purpose":"progress-reflection"'));

    // Replay the actual failure shape through the live loop, not only helpers.
    const stalledProvider = new MockProvider([{ match: () => true, reply: { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] } }]);
    Object.defineProperty(stalledProvider, "name", { value: "llamacpp" });
    stalledProvider.capabilities = () => ({ ...caps, contextWindow: 65536, maxOutputTokens: 4096 });
    const stalledEnvelopes: ChatMessage[][] = [];
    const stalledStream = stalledProvider.streamChat.bind(stalledProvider);
    stalledProvider.streamChat = async function* (messages, tools, opts) {
      if (tools.length) stalledEnvelopes.push(structuredClone(messages));
      yield* stalledStream(messages, tools, opts);
    };
    const stalledRun = await runAgent({ task: "Read README.md and use it to document the contact requirements.", projectRoot: root, provider: stalledProvider, registry: loopRegistry, config: loadConfig(root), systemPrompt: "Read the provided evidence.", approval: async () => "allow", emitter: new Emitter(), maxIterations: 20, intentClarify: "off", adaptiveTaskLoop: true });
    const stalledRows = fs.readFileSync(path.join(root, ".clasp", "runs", stalledRun.runId, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line) as { kind: string; data: Record<string, unknown> });
    const reviews = stalledRows.filter(row => row.kind === "model.requested" && row.data.purpose === "progress-reflection");
    const recoveries = stalledRows.filter(row => row.kind === "context.stall-recovery");
    check("real unchanged read loop checkpoints after six no-effect attempts", stalledRun.stopReason === "incomplete" && stalledRun.summary.includes("unchanged actions six times") && recoveries.length === 6 && stalledRun.iterations < 12, JSON.stringify({ reason: stalledRun.stopReason, summary: stalledRun.summary, iterations: stalledRun.iterations, recoveries: recoveries.length }));
    check("real unchanged episode incurs only one progress review", reviews.length === 1, JSON.stringify(reviews.map(row => row.data.trigger)));
    check("real local prompts retain at most source and latest repeated read", stalledEnvelopes.length >= 4 && stalledEnvelopes.slice(3).every(messages => messages.filter(message => message.role === "tool" && message.name === "read_file").length <= 2) && recoveries.some(row => Number(row.data.releasedMessages) > 0), JSON.stringify(stalledEnvelopes.map(messages => messages.filter(message => message.role === "tool").length)));
    check("real local requests never replay old working-set updates", stalledEnvelopes.every(messages => !messages.some(message => message.content.startsWith(labelHostEvidence("[CLASP_WORKING_SET_UPDATE_V1]")))));
        // ── In-loop verification: a UI mutation triggers a health capture of the running
    // app, and a finish over a broken app is refused. Deterministic, real loop.
    rememberProjectAppUrl(root, "http://localhost:3000/");
    fs.writeFileSync(path.join(root, "styles.css"), ".a { color: red; }\n");
    let verifyStep = 0;
    const verifyEvents: Array<{ type: string; message: string; tool?: string; error?: string }> = [];
    const verifyProvider = new MockProvider([{ match: () => true, reply: () => {
      verifyStep += 1;
      return verifyStep === 1
        ? { toolCalls: [{ name: "write_file", arguments: { path: "styles.css", content: ".a { color: red; }\n.b { color: blue; }\n" } }] }
        : { toolCalls: [{ name: "finish", arguments: { summary: "Updated the stylesheet.", verified: "Rendered the page." } }] };
    } }]);
    Object.defineProperty(verifyProvider, "name", { value: "llamacpp" });
    verifyProvider.capabilities = () => ({ ...caps, contextWindow: 65536, maxOutputTokens: 4096 });
    const verifyEmitter = new Emitter();
    verifyEmitter.on(event => verifyEvents.push({ type: event.type, message: String(event.data?.message || ""), tool: event.data?.tool ? String(event.data.tool) : undefined, error: event.data?.error ? String(event.data.error) : undefined }));
    const autoVerifyRun = await runAgent({
      task: "Make the stylesheet more visually impressive and verify the running page.",
      projectRoot: root, provider: verifyProvider, registry: loopRegistry, config: loadConfig(root),
      systemPrompt: "Use the provided evidence.", approval: async () => "allow", emitter: verifyEmitter,
      maxIterations: 4, intentClarify: "off", adaptiveTaskLoop: true,
      browsePage: async (opts: { url: string; outDir: string }) => {
        fs.mkdirSync(opts.outDir, { recursive: true });
        const shot = path.join(opts.outDir, "wide.png");
        fs.writeFileSync(shot, "png");
        return { url: opts.url, finalUrl: opts.url, title: "App", text: "", shots: [{ viewport: "wide", path: shot, width: 1280, height: 800 }],
          runtime: { consoleCount: 0, exceptionCount: 1, failedLoadCount: 0, messages: [{ kind: "exception", text: "Uncaught ReferenceError: app is not defined" }] } };
      },
    });
    check(
      "a local UI mutation triggers an in-loop health capture of the running app",
      verifyEvents.some(event => event.type === "status" && event.message.includes("auto-verify")),
      JSON.stringify(verifyEvents.filter(event => event.type === "status" && /auto-verify/.test(event.message))),
    );
    check(
      "finish is refused while the auto-verified app reports runtime errors",
      verifyEvents.some(event => event.type === "tool_result" && event.tool === "finish" && /finish refused/.test(String(event.error || ""))),
      JSON.stringify(verifyEvents.filter(event => event.type === "tool_result").slice(-3)),
    );
check("no-effect attempts remain visible in the durable ledger", stalledRows.filter(row => row.kind === "tool.succeeded" && row.data.tool === "read_file").length === 7);

    let recoveredStep = 0;
    const recoveredProvider = new MockProvider([{ match: (_message, all) => !all.some(message => message.role === "system" && message.content.startsWith("You maintain CLASP's public evidence-backed working record")), reply: () => {
      recoveredStep += 1;
      return recoveredStep <= 3 ? { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] }
        : recoveredStep === 4 ? { toolCalls: [{ name: "edit_file", arguments: { path: "README.md", oldText: "contact form", newText: "validated contact form" } }] }
        : recoveredStep === 5 ? { toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] }
        : { toolCalls: [{ name: "finish", arguments: { summary: "README contact requirements updated.", verified: "Read the updated README." } }] };
    } }]);
    Object.defineProperty(recoveredProvider, "name", { value: "llamacpp" });
    recoveredProvider.capabilities = () => ({ ...caps, contextWindow: 65536, maxOutputTokens: 4096 });
    const recoveredRun = await runAgent({ task: "Update README.md from contact form to validated contact form and read the result.", projectRoot: root, provider: recoveredProvider, registry: loopRegistry, config: loadConfig(root), systemPrompt: "Use the provided evidence.", approval: async () => "allow", emitter: new Emitter(), maxIterations: 8, intentClarify: "off", adaptiveTaskLoop: true });
    const recoveredRows = fs.readFileSync(path.join(root, ".clasp", "runs", recoveredRun.runId, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line) as { kind: string; data: Record<string, unknown> });
    check("a changed action escapes recovery and executes the requested edit", fs.readFileSync(path.join(root, "README.md"), "utf8").includes("validated contact form") && recoveredRows.some(row => row.kind === "tool.succeeded" && row.data.tool === "edit_file"), recoveredRun.summary);
    const editedAt = recoveredRows.findIndex(row => row.kind === "tool.succeeded" && row.data.tool === "edit_file");
    check("mutation invalidates duplicate cache and permits a fresh read", recoveredRows.slice(editedAt + 1).some(row => row.kind === "evidence.recorded" && row.data.tool === "read_file" && String(row.data.detail).includes("validated contact form")), JSON.stringify(recoveredRows.filter(row => row.kind === "tool.succeeded").map(row => row.data.tool)));

    check("recorded importer search is allowed after portfolio file identification", rediscoverySearchBlocked({ tool: "search_files", args: { pattern: "import.*portfolio" }, identifiedPaths: ["src/lib/portfolio.ts"] }) === null);
    check("recorded DeepSeek dependency search is allowed in an identified source tree", rediscoverySearchBlocked({ tool: "search_files", args: { path: "src", pattern: 'filePath|node:fs|from "fs"' }, identifiedPaths: ["src/lib/portfolio.ts"] }) === null);
    const { boundedModelToolOutput } = await import("../core/agent/loop");
    const modestSource = "globals.css (208 lines)\n" + "  --token: #00d4aa;\n".repeat(300) + "END_OF_SOURCE";
    check("modest single-file reads remain complete so editing cannot depend on hidden source", boundedModelToolOutput("read_file", modestSource) === modestSource && modestSource.length > 3500);
    const largeSource = boundedModelToolOutput("read_file", "x".repeat(40_000));
    check("large source views explicitly report omitted text and remain bounded", largeSource.startsWith("MODEL VIEW INCOMPLETE") && largeSource.length <= 8000);
    const diagnosticFixture = "Build failed\n" + "warning boilerplate\n".repeat(200) + 'node:fs\nModule build failed: UnhandledSchemeError\n' + "    at webpack internal frame\n".repeat(200) + "Import trace for requested module:\nnode:fs\n./src/lib/portfolio.ts\n./src/components/HomePage.tsx\n\n" + "    at webpack internal frame\n".repeat(200);
    const diagnosticView = boundedModelToolOutput("run_command", diagnosticFixture);
    check("large compiler stacks retain the failing module and importer trace", diagnosticView.includes("UnhandledSchemeError") && diagnosticView.includes("./src/lib/portfolio.ts") && diagnosticView.includes("./src/components/HomePage.tsx") && diagnosticView.length <= 3500, diagnosticView);

    const fixtureProvider = (name: "llamacpp" | "deepseek", script: Array<{ name: string; arguments: Record<string, unknown> }>) => {
      let turn = 0;
      const model = new MockProvider([{ match: () => true, reply: () => ({ toolCalls: [script[Math.min(turn - 1, script.length - 1)]] }) }]);
      Object.defineProperty(model, "name", { value: name });
      model.capabilities = () => ({ ...caps, contextWindow: 65536, maxOutputTokens: 4096 });
      const chat = model.chat.bind(model);
      const stream = model.streamChat.bind(model);
      model.chat = async (messages, tools, opts) => { if (tools.length) turn++; return chat(messages, tools, opts); };
      model.streamChat = async function* (messages, tools, opts) { if (tools.length) turn++; yield* stream(messages, tools, opts); };
      return model;
    };
    for (const name of ["llamacpp", "deepseek"] as const) {
      const runRoot = path.join(root, "revision-" + name);
      fs.mkdirSync(runRoot, { recursive: true });
      fs.writeFileSync(path.join(runRoot, "README.md"), "broken contact form\nsecond line\n");
      const registry = new Registry(); registerFsTools(registry); registerFinishTool(registry, () => undefined);
      let builds = 0;
      registry.register({ name: "run_command", description: "Fixture compiler", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, toolsets: ["shell"], handler: async () => {
        builds++;
        return fs.readFileSync(path.join(runRoot, "README.md"), "utf8").startsWith("fixed")
          ? { ok: true, output: "Build passed", data: { exitCode: 0 } }
          : { ok: false, output: "compiler diagnostic: broken input", error: "Build failed", data: { exitCode: 1 } };
      } });
      const script = [
        { name: "run_command", arguments: { command: "npm run build" } },
        { name: "run_command", arguments: { command: "npm run build" } },
        { name: "edit_file", arguments: { path: "README.md", oldText: "broken", newText: "fixed" } },
        { name: "run_command", arguments: { command: "npm run build" } },
        { name: "read_file", arguments: { path: "README.md" } },
        { name: "search_files", arguments: { path: "README.md", pattern: "contact" } },
        { name: "read_file", arguments: { path: "README.md", startLine: 2, endLine: 2 } },
        { name: "finish", arguments: { summary: "Fixture build repaired and checked." } },
      ];
      const events: Array<{ type: string; data: Record<string, unknown> }> = [];
      const emitter = new Emitter(); emitter.on(event => events.push(event));
      await runAgent({ task: "Repair the README build input, then verify the build and inspect contact references.", projectRoot: runRoot, provider: fixtureProvider(name, script), registry, config: loadConfig(runRoot), systemPrompt: "Inspect and fix the compiler error.", approval: async () => "allow", emitter, maxIterations: 10, intentClarify: "off", adaptiveTaskLoop: true });
      check(`${name}: a real edit re-arms a build that previously failed twice`, builds === 3 && events.some(event => event.type === "tool_result" && event.data.tool === "run_command" && event.data.ok && String(event.data.output).includes("Build passed")), JSON.stringify({ builds }));
      check(`${name}: a known file remains searchable during the actual run`, events.some(event => event.type === "tool_result" && event.data.tool === "search_files" && event.data.ok), JSON.stringify(events.filter(event => event.type === "tool_result" && event.data.tool === "search_files")));
      check(`${name}: a focused read after a broad read returns source bytes`, events.some(event => event.type === "tool_result" && event.data.tool === "read_file" && String(event.data.output).includes("2\tsecond line") && !String(event.data.output).includes("UNCHANGED")));

      const noEffectRegistry = new Registry(); registerFsTools(noEffectRegistry); registerFinishTool(noEffectRegistry, () => undefined);
      const noEffect = await runAgent({ task: "Update the contact requirements when needed.", projectRoot: runRoot, provider: fixtureProvider(name, [{ name: "write_file", arguments: { path: "README.md", content: "fixed contact form\nsecond line\n" } }]), registry: noEffectRegistry, config: loadConfig(runRoot), systemPrompt: "Apply only useful changes.", approval: async () => "allow", emitter: new Emitter(), maxIterations: 20, intentClarify: "off", adaptiveTaskLoop: true });
      check(`${name}: unchanged writes cannot fake mutation or reset replay recovery`, noEffect.stopReason === "incomplete" &&
        !noEffect.workspaceMutated && noEffect.iterations < 10 && (name === "llamacpp"
          ? noEffect.iterations === 6 && noEffect.summary.includes("write_file on README.md produced no change 6 times in a row")
          : noEffect.summary.includes("unchanged actions six times")), noEffect.summary);

      let installs = 0;
      const installRegistry = new Registry(); registerFinishTool(installRegistry, () => undefined);
      installRegistry.register({ name: "run_command", description: "Fixture package install", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, toolsets: ["shell"], handler: async () => { installs++; return { ok: true, output: installs === 1 ? "added 1 package" : "up to date, audited 1 package", data: { workspaceChanged: installs === 1 } }; } });
      const installRun = await runAgent({ task: "Install the missing project dependency and use the result.", projectRoot: runRoot, provider: fixtureProvider(name, [{ name: "run_command", arguments: { command: "npm install fixture-package" } }]), registry: installRegistry, config: loadConfig(runRoot), systemPrompt: "Install once, then verify.", approval: async () => "allow", emitter: new Emitter(), maxIterations: 20, intentClarify: "off", adaptiveTaskLoop: true });
      check(`${name}: up-to-date installs are cached and cannot run indefinitely`, installs === 2 && installRun.stopReason === "incomplete" && installRun.summary.includes("unchanged actions six times"), JSON.stringify({ installs, summary: installRun.summary }));

      const replayRoot = path.join(root, "edit-replay-" + name); fs.mkdirSync(replayRoot);
      fs.writeFileSync(path.join(replayRoot, "README.md"), "original palette\r\n");
      const replayRegistry = new Registry(); registerFsTools(replayRegistry); registerFinishTool(replayRegistry, () => undefined);
      const paletteEdit = { name: "edit_file", arguments: { path: "README.md", oldText: "original palette", newText: "current palette" } };
      const replayModel = fixtureProvider(name, [
        { name: "write_file", arguments: {} }, { name: "write_file", arguments: {} },
        paletteEdit, paletteEdit, { name: "read_file", arguments: { path: "README.md" } },
        { name: "finish", arguments: { summary: "Palette changed and read back.", verified: "Current palette read." } },
      ]);
      const replayEnvelopes: ChatMessage[][] = [];
      const replayStream = replayModel.streamChat.bind(replayModel);
      replayModel.streamChat = async function* (messages, tools, opts) {
        if (tools.length) replayEnvelopes.push(structuredClone(messages));
        yield* replayStream(messages, tools, opts);
      };
      const replayEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
      const replayEmitter = new Emitter(); replayEmitter.on(event => replayEvents.push(event));
      await runAgent({ task: "Replace the README palette and verify the current text.", projectRoot: replayRoot, provider: replayModel, registry: replayRegistry, config: loadConfig(replayRoot), systemPrompt: "Use current tool results.", approval: async () => "allow", emitter: replayEmitter, maxIterations: 8, intentClarify: "off", adaptiveTaskLoop: true });
      check(`${name}: the recorded repeated palette edit returns already-applied instead of a false missing-text failure`, replayEvents.some(event => event.type === "tool_result" && event.data.tool === "edit_file" && event.data.ok && String(event.data.output).includes("ALREADY APPLIED")) && fs.readFileSync(path.join(replayRoot, "README.md"), "utf8") === "current palette\r\n");
      check(`${name}: successful editing removes superseded empty-write exchanges from subsequent model requests`, replayEnvelopes.length >= 5 && replayEnvelopes.slice(3).every(messages => !messages.some(message => message.role === "assistant" && message.toolCalls?.some(call => call.name === "write_file" && !Object.keys(call.arguments).length))), JSON.stringify(replayEnvelopes.map(messages => messages.filter(message => message.role === "tool" && message.name === "write_file").length)));

      const externalRoot = path.join(root, "external-read-" + name); fs.mkdirSync(externalRoot);
      fs.writeFileSync(path.join(externalRoot, "README.md"), "cached text\n");
      const externalRegistry = new Registry(); registerFsTools(externalRegistry); registerFinishTool(externalRegistry, () => undefined);
      externalRegistry.register({ name: "run_command", description: "External editor fixture", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, toolsets: ["shell"], handler: async () => {
        fs.writeFileSync(path.join(externalRoot, "README.md"), "changed through command\n");
        return { ok: false, output: "File changed before the command exited with an error", error: "fixture nonzero exit" };
      } });
      const externalEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
      const externalEmitter = new Emitter(); externalEmitter.on(event => externalEvents.push(event));
      await runAgent({ task: "Update README through the external editor command, and read the changed file.", projectRoot: externalRoot, provider: fixtureProvider(name, [
        { name: "read_file", arguments: { path: "README.md" } }, { name: "run_command", arguments: { command: "edit README" } },
        { name: "read_file", arguments: { path: "README.md" } }, { name: "finish", arguments: { summary: "Read the external update.", noWorkspaceChange: true } },
      ]), registry: externalRegistry, config: loadConfig(externalRoot), systemPrompt: "Inspect the current file.", approval: async () => "allow", emitter: externalEmitter, maxIterations: 6, intentClarify: "off", adaptiveTaskLoop: true });
      const currentRead = externalEvents.filter(event => event.type === "tool_result" && event.data.tool === "read_file").at(-1);
      check(`${name}: even a failed command invalidates cached reads after changing a file`, !!currentRead?.data.ok && String(currentRead.data.output).includes("changed through command") && !String(currentRead.data.output).includes("UNCHANGED"), JSON.stringify(externalEvents.filter(event => event.type === "tool_result")));

      const manualEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
      const manualEmitter = new Emitter(); manualEmitter.on(event => manualEvents.push(event));
      const manualModel = fixtureProvider(name, [{ name: "read_file", arguments: { path: "README.md" } }, { name: "read_file", arguments: { path: "README.md" } }, { name: "finish", arguments: { summary: "Observed current source.", noWorkspaceChange: true } }]);
      const manualStream = manualModel.streamChat.bind(manualModel); let manualTurns = 0;
      manualModel.streamChat = async function* (messages, tools, opts) {
        if (tools.length && ++manualTurns === 2) fs.writeFileSync(path.join(externalRoot, "README.md"), "updated by an external user edit\n");
        yield* manualStream(messages, tools, opts);
      };
      await runAgent({ task: "Read README and verify its current contents.", projectRoot: externalRoot, provider: manualModel, registry: externalRegistry, config: loadConfig(externalRoot), systemPrompt: "Read current source.", approval: async () => "allow", emitter: manualEmitter, maxIterations: 5, intentClarify: "off", adaptiveTaskLoop: true });
      const manualRead = manualEvents.filter(event => event.type === "tool_result" && event.data.tool === "read_file").at(-1);
      check(`${name}: external file changes invalidate an identical cached read without a tool mutation`, !!manualRead?.data.ok && String(manualRead.data.output).includes("updated by an external user edit") && !String(manualRead.data.output).includes("UNCHANGED"));
    }
    const unchangedWrite = await loopRegistry.dispatch("write_file", { path: "README.md", content: fs.readFileSync(path.join(root, "README.md"), "utf8") }, ctx);
    const unchangedEdit = await loopRegistry.dispatch("edit_file", { path: "README.md", oldText: "validated contact form", newText: "validated contact form" }, ctx);
    check("unchanged file writes and edits report no change and create no checkpoint", unchangedWrite.ok && unchangedEdit.ok && unchangedWrite.data?.changed === false && unchangedEdit.data?.changed === false && unchangedWrite.data?.checkpoint === null && unchangedEdit.data?.checkpoint === null);
    const installProbe = path.join(root, "install-probe"); fs.mkdirSync(installProbe); fs.writeFileSync(path.join(installProbe, "package.json"), '{"name":"clasp-install-probe","version":"1.0.0","private":true}');
    const installed = await shell.dispatch("run_command", { command: "npm install --ignore-scripts --no-audit --package-lock=false", timeoutSeconds: 30 }, { ...ctx, root: installProbe });
    check("actual up-to-date npm output reports no workspace change", installed.ok && installed.data?.workspaceChanged === false, installed.output);

    // Background start succeeded, but HTTP 500 must never mean application ready.
    globalThis.fetch = (async () => new Response("Compile failed", { status: 500 })) as typeof fetch;
    const unhealthy = await shell.dispatch("run_command", { command: "echo CLASP_BACKGROUND_PROBE", background: true, readyUrl: "http://localhost:19993/", readyTimeoutSeconds: 1 }, ctx);
    check("HTTP errors report reachable but not application ready", unhealthy.ok && unhealthy.data?.ready === false && unhealthy.data?.reachable === true && unhealthy.data?.status === 500 && unhealthy.output.includes("REACHABLE, APPLICATION ERROR"), unhealthy.output);
    // The short-lived detached launcher still owns its cwd until it exits.
    // Yield before cleanup so Windows can release that directory handle.
    const backgroundPid = Number(unhealthy.data?.pid);
    if (backgroundPid > 0) for (let attempt = 0; attempt < 30; attempt++) {
      try { process.kill(backgroundPid, 0); } catch { break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    clearActivationIndexCache();
    const store = new CapsuleStore(root, { file: path.join(root, "capsules.json") });
    const fixture = (id: string, trigger: string) => normalizeCapsule({ id, kind: "memory", title: trigger, trigger, essence: trigger, procedure: "Read the applicable evidence, then implement.", evidence: "observed", status: "approved", confidence: 1, createdAt: 1, updatedAt: 1 });
    store.upsert(fixture("first", "responsive dashboard"));
    let allCalls = 0;
    let getCalls = 0;
    const originalAll = store.all.bind(store);
    const originalGet = store.get.bind(store);
    store.all = () => { allCalls++; return originalAll(); };
    store.get = id => { getCalls++; return originalGet(id); };
    const first = routeCapsules(store, "responsive dashboard", { recordHistory: false });
    check("cold memory routing projects the store only once", allCalls === 1 && !!first.activatedIds?.includes("first"), JSON.stringify({ allCalls, ids: first.activatedIds }));
    allCalls = 0;
    routeCapsules(store, "responsive dashboard", { recordHistory: false });
    check("warm memory routing projects the store only once", allCalls === 1);
    store.upsert(fixture("later", "postgres contact storage"));
    const updated = routeCapsules(store, "postgres contact storage", { recordHistory: false });
    check("memory changes invalidate routing immediately", !!updated.activatedIds?.includes("later"), JSON.stringify(updated.activatedIds));
    const related = fixture("related", "responsive dashboard validation");
    store.upsert(related);
    store.upsert({ ...fixture("first", "responsive dashboard"), relatedIds: ["related"] });
    allCalls = 0;
    getCalls = 0;
    const served = serveField(store, "responsive dashboard", { tokenBudget: 4000, modelDose: "standard" });
    check("neighbor serving reuses one snapshot instead of per-neighbor store reads", allCalls === 1 && getCalls === 0 && served.served.some(item => item.id === "related"), JSON.stringify({ allCalls, getCalls, ids: served.served.map(item => item.id) }));
  } finally {
    globalThis.fetch = originalFetch;
    if (priorHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = priorHome;
    // Fresh, owned fixture only; no user directory is removed.
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("clasp-local-flow-")) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

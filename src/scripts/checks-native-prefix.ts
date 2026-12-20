/** Offline regressions. No live model or disk configuration is required. */
import * as assert from "node:assert/strict";
import { isCurrentRunTailSection, planContext } from "../core/context/context-plan";
import { captureNativePrefix, NativePrefixTracker } from "../core/context/native-prefix";
import { OpenAIProvider } from "../core/providers/openai";
import type { ChatMessage, ChatUsage, ToolSpec } from "../core/providers/types";

function checkPlan(): void {
  for (const id of ["runtime.current-notebook", "runtime.design-observations", "runtime.capsule-recall",
                    "runtime.reference-intent", "runtime.output-budget", "host.design-inspiration",
                    "contextPlan", "host.live-view", "host.context-checkpoint"]) {
    assert.equal(isCurrentRunTailSection(id), true, id);
  }
  for (const id of ["host.steer", "task.contract", "host.render-proof-required", "core", "runtime.unknown"]) {
    assert.equal(isCurrentRunTailSection(id), false, id);
  }
  const blocks = ["core", "environment", "repomap"].map(name => ({ name, text: name, tokens: 100 }));
  const first = planContext({ systemBudgetTokens: 2000, blocks });
  const compare = (next: typeof blocks, previous = first.state) =>
    planContext({ systemBudgetTokens: 2000, blocks: next, previous }).report;
  assert.equal(compare(blocks).stablePrefixTokens, 300);
  const reordered = compare([blocks[1], blocks[0], blocks[2]]);
  assert.equal(reordered.reusedKeys.length, 3);
  assert.equal(reordered.stablePrefixTokens, 0);
  assert.equal(compare([blocks[0], blocks[2]]).stablePrefixTokens, 100);
  assert.equal(compare([blocks[0], { ...blocks[1], text: "changed" }, blocks[2]]).stablePrefixTokens, 100);
  assert.equal(compare(blocks, { hashes: first.state.hashes }).stablePrefixTokens, 0);
  const relabeled = blocks.map((block, i) => i === 1 ? { ...block, key: "memory" } : block);
  assert.equal(compare(relabeled).stablePrefixTokens, 100);
  const trimmed = planContext({ systemBudgetTokens: 205, blocks, allowElision: true });
  assert.equal(compare(blocks, trimmed.state).stablePrefixTokens, 200);
}

const identity = {
  provider: "ninfer", runtimeFingerprint: "private-runtime", receiverFingerprint: "private-receiver",
  contextWindow: 204800, plannedPrefixTokens: 100,
};
const usage = { prompt: 600, completion: 50, cacheHit: 300, cacheMiss: 300 };
const endpoint = "https://offline.invalid/private-endpoint";
const system = { role: "system" as const, content: "a".repeat(1024) + "private-instructions" };
const ask = { role: "user" as const, content: "private-ask" };
const wire = { model: "private-model", messages: [system, ask], tools: [{ name: "private-tool" }, { name: "read" }] };

function checkTracker(): void {
  const tracker = new NativePrefixTracker();
  const take = (changes: Record<string, unknown> = {}, config: Partial<typeof identity> = {}, counts: ChatUsage = usage) => {
    const turn = tracker.begin({ ...identity, ...config });
    const snapshot = captureNativePrefix({ ...wire, ...changes }, endpoint);
    turn.capture(snapshot);
    const report = turn.complete(counts);
    assert.ok(report);
    assert.equal(turn.complete(counts), undefined);
    assert.doesNotMatch(JSON.stringify({ snapshot, report, tracker }), /private-|offline\.invalid/);
    return report;
  };
  assert.equal(tracker.begin(identity).complete(usage), undefined);
  const first = take();
  assert.equal(first.reason, "first-request");
  assert.equal(first.estimatedPrefixTokens, 0);
  assert.equal(first.observedHitRate, 0.5); // a warm server may have retained a prefix from another call
  const abandoned = tracker.begin(identity);
  abandoned.capture(captureNativePrefix({ ...wire, model: "failed" }, endpoint));
  const second = take({ stream: true, max_tokens: 300, stream_options: { include_usage: true } });
  assert.equal(second.reason, "identical");
  assert.equal(second.matchedMessages, 2);
  assert.equal(second.observedMinusPlannedTokens, 200);
  assert.ok(second.nativeToolTokens > 0);
  const revised = take({ messages: [{ ...system, content: "a".repeat(1024) + "new" }, ask] });
  assert.equal(revised.reason, "message-changed");
  assert.equal(revised.estimatedPrefixTokens, 256);
  assert.equal(revised.matchedMessages, 0);
  take();
  assert.equal(take({ messages: [system, ask, { role: "assistant", content: "ok" }] }).reason, "extended");
  assert.equal(take().reason, "shortened");
  assert.equal(take({ tools: [...wire.tools].reverse() }).reason, "tools-changed");
  assert.equal(take({ tools: [{ ...wire.tools[0], parameters: {} }, wire.tools[1]] }).estimatedPrefixTokens, 0);
  take();
  assert.equal(take({ reasoning_effort: "off" }).reason, "settings-changed");
  assert.equal(take({ chat_template_kwargs: { enable_thinking: true } }).reason, "settings-changed");
  assert.equal(take({ model: "different" }).reason, "settings-changed");
  for (const change of [{ runtimeFingerprint: "other" }, { receiverFingerprint: "other" }, { contextWindow: 32768 }]) {
    take();
    assert.equal(take({}, change).reason, "receiver-changed");
  }
  for (const counts of [{ prompt: 0, completion: 0 }, { ...usage, cacheHit: 700 }, { ...usage, cacheMiss: 42 }]) {
    const unknown = take({}, {}, counts);
    assert.equal(unknown.observedCacheHitTokens, null);
    assert.equal(unknown.observedHitRate, null);
    assert.equal(unknown.observedMinusEstimatedTokens, null);
  }
  const assistant = { role: "assistant", content: "", tool_calls: [{ id: "a", arguments: "{}" }] };
  take({ messages: [system, assistant, ask] });
  const differentCall = take({ messages: [system, { ...assistant, tool_calls: [{ id: "b", arguments: "{}" }] }, ask] });
  assert.equal(differentCall.matchedMessages, 1);
  assert.equal(differentCall.reason, "message-changed");
  const unavailable = tracker.begin(identity);
  unavailable.capture(captureNativePrefix(wire, endpoint));
  unavailable.capture(undefined);
  assert.equal(unavailable.complete(usage), undefined);
  assert.equal(take().reason, "first-request");
}

const tools: ToolSpec[] = [{ name: "read", description: "private-tool", parameters: { type: "object", properties: {} } }];
const config = { provider: "ninfer" as const, model: "fixture", baseUrl: endpoint, vision: true };
const response = (cached: unknown = 510) => new Response(JSON.stringify({
  choices: [{ message: { content: "done" } }],
  usage: { prompt_tokens: 600, completion_tokens: 50, prompt_tokens_details: { cached_tokens: cached } },
}));

async function checkAdapter(): Promise<void> {
  const model = new OpenAIProvider(config, "ninfer", undefined, true);
  const tracker = new NativePrefixTracker();
  const messages = (pixel: string): ChatMessage[] => [
    system, ask, { role: "tool", name: "read", toolCallId: "tool-read", content: "output", parts: [
      { type: "text", text: "output" },
      { type: "image", image: { data: pixel.repeat(4000), mime: "image/png" } },
    ] },
  ];
  const run = async (pixel: string) => {
    const turn = tracker.begin(identity);
    const result = await model.chat(messages(pixel), tools, { onNativePrefix: turn.capture });
    const receipt = turn.complete(result.usage);
    assert.ok(receipt);
    assert.doesNotMatch(JSON.stringify({ receipt, tracker }), /private-|QUJD|REVG/);
    return receipt;
  };
  globalThis.fetch = async (_, init) => {
    assert.match(String(init?.body), /image_url/);
    assert.doesNotMatch(String(init?.body), /onNativePrefix|private-runtime|private-receiver/);
    return response();
  };
  const cold = await run("QUJD");
  assert.equal(cold.hasMedia, true);
  assert.equal(cold.messageCount, 4); // converted tool result includes a synthetic user media message
  assert.equal(cold.observedCacheHitTokens, 510);
  assert.ok((await run("QUJD")).estimatedPrefixTokens < 400);
  const changed = await run("REVG");
  assert.equal(changed.reason, "media-changed");
  assert.equal(changed.matchedMessages, 3);
  for (const value of [null, false, "42", -1, 0.1, 601]) {
    globalThis.fetch = async () => response(value);
    assert.equal((await run("REVG")).observedCacheHitTokens, null);
  }
  globalThis.fetch = async () => response(0);
  assert.equal((await run("REVG")).observedHitRate, 0);
  const llama = new OpenAIProvider({ ...config, provider: "llamacpp" }, "llamacpp");
  const streamTurn = tracker.begin({ ...identity, provider: "llamacpp" });
  globalThis.fetch = async () => new Response([
    { choices: [{ delta: { content: "ok" } }], usage: { prompt_tokens: 600 } },
    { usage: { prompt_tokens_details: { cached_tokens: 210 } } },
    { usage: { completion_tokens: 22, prompt_tokens_details: { audio_tokens: 0 } } },
  ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
  let result: ChatUsage | undefined;
  for await (const event of llama.streamChat([system, ask], tools, { onNativePrefix: streamTurn.capture })) {
    if (event.type === "result") result = event.result.usage;
  }
  assert.deepEqual(result, { prompt: 600, completion: 22, cacheHit: 210, cacheMiss: 390 });
  assert.equal(streamTurn.complete(result)?.observedCacheHitTokens, 210);
  globalThis.fetch = async () => response();
  await run("REVG");
  // A native-tool rejection retries as rendered text. The next comparison must
  // use the successful body, even if the first attempt looked identical.
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? new Response("unsupported tools", { status: 400 }) : response();
  const switched = await run("REVG");
  assert.equal(switched.reason, "tools-changed");
  assert.equal(switched.attempts, 2);
  assert.equal(switched.nativeToolTokens, 0);
  assert.equal((await run("REVG")).reason, "identical");
  const hosted = new OpenAIProvider({ ...config, provider: "openai" });
  await hosted.chat([ask], [], { onNativePrefix: () => assert.fail("hosted request produced local telemetry") });
}

async function main(): Promise<void> {
  const originalFetch = globalThis.fetch;
  try {
    checkPlan();
    checkTracker();
    await checkAdapter();
    console.log("Native prefix planner, wire conversion, counters, streaming and retry checks passed.");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });

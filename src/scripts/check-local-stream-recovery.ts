/** Offline regressions for streamed generation failures and file-backed images. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { OpenAIProvider, GenerationResponseError } from "../core/providers/openai";
import { chatCompletionContent } from "../core/providers/content";
import type { ChatMessage } from "../core/providers/types";
import { capRequestImages, localGenerationRetryMessages, releaseObservedFileImages, requestMessageImages, runAgent } from "../core/agent/loop";
import { Emitter } from "../core/events";
import { DEFAULT_CONFIG } from "../core/config";
import { Registry } from "../core/tools/registry";

const config = { provider: "ninfer" as const, model: "fixture", baseUrl: "https://offline.invalid/v1", vision: true, contextWindow: 204800 };
const stream = (...chunks: unknown[]) => new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const generationFailure = { error: { code: 500, message: "internal error generation" } };
const image = { name: ".clasp/shots/fixture/wide.png", data: "QUJD", mime: "image/png" };
const read: ChatMessage = {
  role: "tool", name: "read_file", toolCallId: "read", content: "original sha256 ABC",
  evidenceRefs: ["E17"], parts: [
    { type: "text", text: "original sha256 ABC" },
    { type: "resource", name: image.name, uri: "file:///tmp/wide.png" },
    { type: "image", image },
  ],
};

function checkFileHistory(): void {
  const user: ChatMessage = { role: "user", content: "Compare this image", attachments: [image] };
  const reread: ChatMessage = { ...read, toolCallId: "reread" };
  const history: ChatMessage[] = [user, read, reread];
  assert.equal(releaseObservedFileImages(history, []).released, 0);
  assert.equal(releaseObservedFileImages(history, capRequestImages(history, 0).messages).released, 0);
  const result = releaseObservedFileImages(history, [read]);
  assert.equal(result.released, 1);
  assert.equal(result.messages[0], user);
  assert.equal(result.messages[2], reread);
  assert.equal(requestMessageImages(result.messages[1]).length, 0);
  assert.equal(requestMessageImages(read).length, 1);
  assert.equal(result.messages[1].toolCallId, "read");
  assert.deepEqual(result.messages[1].evidenceRefs, ["E17"]);
  const wire = chatCompletionContent([result.messages[1]], true);
  assert.equal(wire.length, 1);
  assert.match(wire[0].content, /original sha256 ABC[\s\S]*file:\/\/\/tmp\/wide.png[\s\S]*read_file again/);
  const external = { ...read, name: "mcp_render" };
  assert.equal(releaseObservedFileImages([external], [external]).released, 0);
  const noResource = { ...read, parts: read.parts?.slice(2) };
  assert.equal(releaseObservedFileImages([noResource], [noResource]).released, 0);

  const old = "HEAD" + "X".repeat(12_000) + "TAIL";
  const oldTool: ChatMessage = { role: "tool", name: "fetch_url", toolCallId: "old", content: old, parts: [{ type: "text", text: old }] };
  const assistant: ChatMessage = { role: "assistant", content: "", toolCalls: [{ id: "read", name: "read_file", arguments: { path: image.name } }] };
  const retry = localGenerationRetryMessages([user, oldTool, assistant, read]);
  assert.equal(retry[0], user);
  assert.equal(retry[2], assistant);
  assert.equal(retry[3], read);
  assert.match(retry[1].content, /^HEAD[\s\S]+shortened[\s\S]+TAIL$/);
  assert.equal(retry[1].toolCallId, "old");
  assert.ok(chatCompletionContent(retry, true)[1].content.length < 1600);
  assert.equal(oldTool.content, old);
}

async function checkAdapter(): Promise<void> {
  const provider = new OpenAIProvider(config, "ninfer", undefined, true);
  const collect = async () => {
    const results = [];
    for await (const event of provider.streamChat([], [])) if (event.type === "result") results.push(event.result);
    return results;
  };
  globalThis.fetch = async () => stream(generationFailure);
  await assert.rejects(collect, (err: unknown) => err instanceof GenerationResponseError && err.recoverable && /500/.test(err.message));
  globalThis.fetch = async () => stream({ choices: [{ delta: { role: "assistant" } }] });
  await assert.rejects(collect, /without model output or usage/);
  globalThis.fetch = async () => stream({ error: { code: 403, message: "secret_key_should_not_be_logged" } });
  await assert.rejects(collect, (err: unknown) => err instanceof GenerationResponseError && !err.recoverable && !err.message.includes("secret_key"));
  globalThis.fetch = async () => stream({ choices: [{ delta: { content: "actual answer" } }] });
  assert.equal((await collect())[0].text, "actual answer");
  globalThis.fetch = async () => stream({ choices: [{ delta: { reasoning_content: "reasoning only" } }] });
  assert.equal((await collect())[0].reasoningText, "reasoning only");
}

async function checkRun(root: string, mode: "recover" | "persistent" | "partial" | "blank" | "refused"): Promise<void> {
  const projectRoot = path.join(root, mode);
  fs.mkdirSync(projectRoot);
  const requests: Array<{ stream: boolean; messages: Array<{ role: string; content: string }> }> = [];
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.stream) {
      if (mode === "blank") return stream();
      if (mode === "refused") return stream({ error: { code: 400 } });
      if (mode === "partial") return stream({ choices: [{ delta: { tool_calls: [
        { index: 0, id: "partial", function: { name: "finish", arguments: '{"summary":"unsafe"}' } },
      ] } }] }, generationFailure);
      return stream(generationFailure);
    }
    if (mode === "persistent") return new Response("worker failure", { status: 500 });
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "", tool_calls: [
        { id: "recovered", type: "function", function: { name: "finish", arguments: JSON.stringify({
          noWorkspaceChange: true, summary: "The result is 4.", verified: "2 + 2 = 4.",
        }) } },
      ] } }], usage: { prompt_tokens: 300, completion_tokens: 36 },
    }), { headers: { "content-type": "application/json" } });
  };
  const result = await runAgent({
    task: "What is 2 + 2? Only answer the question.", projectRoot, provider: new OpenAIProvider(config, "ninfer", undefined, true),
    registry: new Registry(), emitter: new Emitter(), config: { ...DEFAULT_CONFIG, provider: config },
    systemPrompt: "Answer briefly", approval: async () => "allow", maxIterations: 1,
    adaptiveTaskLoop: false, intentClarify: "off", brainJudgment: "off", serveMemory: false,
    priorMessages: [
      { role: "user", content: "Prior image" },
      { role: "assistant", content: "", toolCalls: [{ id: "read", name: "read_file", arguments: { path: image.name } }] },
      read,
    ],
  });
  const ledger = fs.readFileSync(path.join(projectRoot, ".clasp", "runs", result.runId, "ledger.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  const attempts = requests.filter(req => req.messages.some(msg => msg.role === "tool"));
  const shouldRecover = mode === "recover" || mode === "blank";
  const shouldRetry = shouldRecover || mode === "persistent";
  assert.deepEqual(attempts.map(req => req.stream), shouldRetry ? [true, false] : [true], mode + " " + result.summary);
  assert.ok(attempts.every(req => JSON.stringify(req.messages).includes("data:image/png;base64,QUJD")));
  assert.equal(ledger.filter(row => row.data?.strategy === "local-nonstream-once").length, +shouldRetry);
  assert.equal(ledger.filter(row => row.kind === "context.images-observed" && row.data?.source === "read_file").length, +shouldRecover);
  assert.equal(ledger.filter(row => row.kind === "model.completed" && row.data?.where === "agent-turn").length, +shouldRecover);
  const prefixRows = ledger.filter(row => row.kind === "context.prefix-reuse");
  assert.equal(prefixRows.length, +shouldRecover);
  if (shouldRecover) {
    const receipt = prefixRows[0].data;
    assert.equal(receipt.callId, ledger.find(row => row.kind === "model.completed" && row.data?.where === "agent-turn")?.data.callId);
    // The failed stream was a separate callId and must not become a baseline.
    assert.equal(receipt.attempts, 1);
    assert.equal(receipt.reason, "first-request");
    assert.equal(receipt.plannedPrefixTokens, 0);
    assert.equal(receipt.hasMedia, true);
    assert.equal(receipt.observedCacheHitTokens, null);
    assert.doesNotMatch(JSON.stringify(receipt), /QUJD|image\/png/);
  }
  assert.ok(!ledger.some(row => row.data?.purpose === "progress-reflection"));
  assert.equal(ledger.filter(row => row.kind === "tool.running").length, +shouldRecover);
  if (!shouldRecover) assert.equal(result.stopReason, "error");
  console.log(mode, result.stopReason, attempts.map(req => req.stream ? "stream" : "nonstream").join(" -> "));
}

async function main(): Promise<void> {
  const originalFetch = globalThis.fetch;
  const previous = process.env.CLASP_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-local-stream-"));
  process.env.CLASP_HOME = path.join(root, ".host");
  try {
    checkFileHistory();
    await checkAdapter();
    for (const mode of ["recover", "persistent", "partial", "blank", "refused"] as const) await checkRun(root, mode);
    console.log("Local stream and file image checks passed.");
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previous;
    fs.rmSync(root, { force: true, recursive: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

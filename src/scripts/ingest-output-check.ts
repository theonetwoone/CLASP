import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createIngestInvocationProvider } from "../core/memory/ingest-invocation";
import { createIngestJob, parseCapsuleIngestRequest } from "../core/memory/ingest-job";
import type { Provider } from "../core/providers/types";

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ingest-output-"));
  try {
    const job = createIngestJob("fixture", parseCapsuleIngestRequest("https://example.invalid/source", "fixture"));
    let calls = 0;
    const allowances: number[] = [];
    const provider: Provider = {
      name: "offline-fixture", estimateTokens: text => Math.ceil(text.length / 4),
      capabilities: () => ({ streaming: false, nativeTools: true, vision: false, contextWindow: 1000000, maxOutputTokens: 128000, runtimeFingerprint: "offline" }),
      chat: async (_messages, _tools, options) => {
        calls++; allowances.push(options!.maxTokens!);
        return { text: calls === 1 ? "" : '{"observations":["retained"]}', toolCalls: [],
          usage: { prompt: 14550, completion: calls === 1 ? 12000 : 16000, reasoning: 12000 },
          raw: { choices: [{ finish_reason: calls === 1 ? "length" : "stop" }] },
          parts: [{ type: "opaque", value: { signature: "unchanged-fixture" } }] };
      },
    };
    const wrapped = createIngestInvocationProvider({ provider, root, job, checkControl: () => {} });
    const messages = [{ role: "user" as const, content: "retained source fixture" }];
    const result = await wrapped.chat(messages, [], { maxTokens: 12000 });
    assert.deepEqual(allowances, [12000, 36000]);
    assert.equal(job.estimatedTokensUsed, 57100);
    assert.deepEqual(result.parts, [{ type: "opaque", value: { signature: "unchanged-fixture" } }]);
    assert.equal((await wrapped.chat(messages, [], { maxTokens: 12000 })).text, result.text);
    assert.equal(calls, 2, "resume reuses completed provider results without another charge");
    assert.equal(job.estimatedTokensUsed, 57100);
    const failing = createIngestInvocationProvider({ provider: { ...provider, name: "empty", chat: async () => {
      calls++; return { text: "", toolCalls: [], usage: { prompt: 1, completion: 12000, reasoning: 12000 }, raw: { choices: [{ finish_reason: "length" }] } };
    } }, root, job, checkControl: () => {} });
    await assert.rejects(failing.chat([{ role: "user", content: "empty fixture" }], [], { maxTokens: 12000 }), /No capsule audit was performed/);
    assert.equal(calls, 4, "one retry only, never an empty-output loop");
    const limited = createIngestInvocationProvider({ provider, root, job: { ...job, id: "limited", budgetAtStart: 1 }, checkControl: () => {} });
    await assert.rejects(limited.chat(messages, [], { maxTokens: 12000 }), /token budget reached/);
    assert.equal(calls, 4, "exhausted job makes no provider call");
    console.log("Ingest output checks passed (offline transport fixtures only).");
  } finally {
    if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(root).startsWith("clasp-ingest-output-")) throw new Error("unsafe fixture cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

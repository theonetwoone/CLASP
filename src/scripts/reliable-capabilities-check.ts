// Narrow, entirely offline assertions. No application interaction or provider requests.
import * as assert from "assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Registry } from "../core/tools/registry";
import { CheckpointStore } from "../core/tools/checkpoints";
import { EvidenceStore, registerEvidenceTool } from "../core/kernel/evidence-store";
import { resolveContextBudget, payloadBudgetFromContext, estimateMessageEnvelopeTokens } from "../core/context/request-budget";
import { chatCompletionContent, anthropicContent, geminiContent, observedParts } from "../core/providers/content";
import { withRuntimeContract } from "../core/providers/runtime";
import { GeminiProvider } from "../core/providers/gemini";
import type { ChatMessage, Provider, ToolResultContent } from "../core/providers/types";

async function main() {
  let calls = 0;
  const provider: Provider = { name: "offline", capabilities: () => ({ streaming: false, nativeTools: true, vision: true, contextWindow: 8192, maxOutputTokens: 1024 }),
    estimateTokens: text => Math.ceil(text.length / 4),
    chat: async () => { calls++; return { text: "", toolCalls: [], usage: { prompt: 0, completion: 0 } }; } };
  const budget = resolveContextBudget({ provider, currentMessageTokens: 100_000 });
  assert.equal(budget.availableResultTokens, 0);
  assert.equal(payloadBudgetFromContext(budget).maxInlineChars, 0);
  assert.equal(payloadBudgetFromContext(budget).maxReadBytes, 0);
  assert.equal(resolveContextBudget({ provider: { ...provider, capabilities: () => ({ ...provider.capabilities(), contextWindow: 2048 }) } }).modelContextTokens, 2048);
  const wrapped = withRuntimeContract(provider, { provider: "openai", model: "offline", baseUrl: "https://example.invalid/v1?secret=hidden", apiKey: "not-recorded" });
  await assert.rejects(wrapped.chat([{ role: "user", content: "x".repeat(100_000) }], []), /budget checkpoint/);
  assert.equal(calls, 0);
  assert.ok(!JSON.stringify(wrapped.lastRequestReceipt?.()).includes("hidden"));
  assert.ok(!JSON.stringify(wrapped.capabilities()).includes("not-recorded"));

  const image = { type: "image" as const, image: { mime: "image/png", data: "AAAA", name: "observation.png" } };
  const content: ToolResultContent = { parts: [{ type: "text", text: "first" }, image, { type: "text", text: "last" }],
    structuredContent: { count: 2 }, evidenceRefs: [], interpretation: "observation" };
  const message: ChatMessage = { role: "tool", toolCallId: "a", name: "inspect", content: "legacy", parts: content.parts, evidenceRefs: ["evidence://run/asset"] };
  const converted = chatCompletionContent([message, { role: "tool", toolCallId: "b", content: "second" }], true);
  assert.deepEqual(converted.map(m => m.role), ["tool", "tool", "user"]);
  assert.equal(converted[0].toolCallId, "a");
  assert.equal(converted[1].toolCallId, "b");
  assert.ok(converted[2].parts?.some(p => p.type === "image"));
  const labeled = anthropicContent(message, true);
  assert.deepEqual(labeled.map(p => p.type), ["text", "text", "image", "text", "text"]);
  assert.deepEqual(labeled.filter(p => p.type === "text").map(p => p.text),
    ["first", "Attachment: observation.png", "last", "Evidence: evidence://run/asset"]);
  assert.deepEqual(labeled[2].source, {type:"base64",media_type:"image/png",data:image.image.data});
  assert.ok(geminiContent(message, true).some(p => p.inlineData));
  assert.match(JSON.stringify(observedParts(message, false)), /not inspected/);
  assert.ok(!JSON.stringify(observedParts(message, false)).includes("AAAA"));
  assert.ok(estimateMessageEnvelopeTokens([{ ...message, parts: [{ ...image, image: { ...image.image, data: "A".repeat(4_000_000) } }] }]) < 10_000);
  const signature = { functionCall: { name: "inspect", args: {} }, thoughtSignature: "opaque-signature" };
  const gemini = new GeminiProvider({ provider: "gemini", model: "offline" });
  const native = (gemini as unknown as { toContents(messages: ChatMessage[]): unknown }).toContents([
    { role: "assistant", content: "", parts: [{ type: "opaque", value: signature }] }, message,
  ]);
  assert.ok(JSON.stringify(native).includes("opaque-signature"));
  assert.deepEqual((native as any[])[0].parts[0], signature);

  // Load lifecycle modules only under an explicit offline guard; never launch
  // a desktop worker, run orphan cleanup, or inspect a user's applications.
  process.env.CLASP_OFFLINE_ASSERTIONS = "1";
  const { DesktopActionSchema, DesktopTargetSchema, desktopSession, stopDesktopSessions } = await import("../core/integrations/windows-desktop");
  const { RunOptionsSchema } = await import("../core/kernel/contracts");
  const { ownedProcessMatches } = await import("../core/integrations/manager");
  const { registerWindowsDesktopTools } = await import("../core/tools/windows-desktop");
  assert.equal(RunOptionsSchema.parse({}).fullAccessForRun, false);
  assert.equal(RunOptionsSchema.parse({}).windowsDesktop, false);
  const target = { windowId: "w", processId: 42, processStartedAt: "123", snapshotId: "s", elementId: "e" };
  assert.ok(DesktopTargetSchema.safeParse(target).success);
  assert.ok(!DesktopActionSchema.safeParse({ kind: "shell", command: "anything", target }).success);
  assert.ok(!DesktopActionSchema.safeParse({ kind: "pointer", target, screenshotRef: "s", operation: "click", from: { x: -1, y: 0 } }).success);
  assert.ok(DesktopActionSchema.safeParse({ kind: "set_text", target, text: "Dansk æøå 日本語" }).success);
  const record = { executable: path.resolve("dist/native/windows-desktop/clasp-desktop.exe"), startedAt: 12345, ownershipNonce: "owned-nonce", version: "1" };
  assert.ok(ownedProcessMatches(record, { executablePath: record.executable, startedAt: 12345, commandLine: "--owner owned-nonce" }, "1"));
  assert.ok(!ownedProcessMatches(record, { executablePath: record.executable, commandLine: "--owner owned-nonce" }, "1"));
  assert.ok(!ownedProcessMatches(record, { executablePath: record.executable, startedAt: 12345, commandLine: "unrelated" }, "1"));
  desktopSession("offline-emergency"); // creates no process until call()
  await stopDesktopSessions();
  assert.throws(() => desktopSession("offline-emergency"), /latched/);
  const desktopRegistry = new Registry();
  registerWindowsDesktopTools(desktopRegistry);
  assert.equal(desktopRegistry.names().filter(name => name.startsWith("desktop_")).length, 5);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-content-check-"));
  try {
    const evidence = new EvidenceStore(root, "offline");
    const stored = evidence.putContent("example", content);
    assert.deepEqual(evidence.readContent(stored.ref)?.parts, content.parts);
    assert.deepEqual(evidence.readContent(stored.ref, 1)?.parts, [image]);
    assert.throws(() => evidence.readContent(stored.ref, 9), /partIndex/);
    const registry = new Registry();
    registerEvidenceTool(registry);
    registry.register({ name: "typed_example", description: "offline", toolsets: ["core"], parameters: { type: "object", properties: {} }, handler: async () => ({ ok: true, output: "legacy", content }) });
    const ctx = { root, runId: "offline", checkpoints: new CheckpointStore(root), approval: async () => "allow" as const };
    const result = await registry.dispatchInternal("typed_example", {}, ctx);
    assert.equal(result.ok, true);
    assert.ok(result.content?.parts.some(p => p.type === "text" && p.text.includes('"count":2')));
    const ref = String(result.data?.typedEvidenceRef);
    const reopened = await registry.dispatchInternal("evidence_open", { ref, partIndex: 1 }, ctx);
    assert.equal(reopened.ok, true);
    assert.equal(reopened.data?.typedEvidenceRef, ref);
    assert.deepEqual(reopened.content?.parts, [image]);
    const empty = await registry.dispatchInternal("typed_example", {}, { ...ctx, getPayloadBudget: () => payloadBudgetFromContext(budget) });
    assert.equal(empty.output, "");
    assert.deepEqual(empty.content?.parts, []);
    assert.ok(empty.data?.typedEvidenceRef);
  } finally {
    const parent = path.resolve(os.tmpdir());
    if (path.dirname(path.resolve(root)) === parent && path.basename(root).startsWith("clasp-content-check-")) fs.rmSync(root, { recursive: true });
  }
  console.log("Reliable capability content/budget offline assertions passed.");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { IncidentIndex, inputShape, redactIncidentText } from "../core/kernel/incidents";
import { reviewIncident } from "../core/memory/incident-learning";
import type { Provider } from "../core/providers/types";

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-incidents-check-"));
  try {
    const index = new IncidentIndex(root);
    const input = { secret: "do-not-store", args: { path: "private-path", amount: 2 } };
    const options = { runId: "failed-run", operation: "tool:fixture", runtimeFingerprint: "runtime-one", input, error: "HTTP 403 password=do-not-store https://user:secret@example.test/p?key=hidden" };
    const a = index.capture(options), b = index.capture({ ...options, runId: "also-failed" });
    assert.equal(a.id, b.id); assert.equal(b.occurrences, 2); assert.equal(b.evidenceRefs.length, 1);
    assert.ok(!JSON.stringify(index.evidence(a.id)).includes("do-not-store"));
    assert.ok(!JSON.stringify(inputShape(input)).includes("private-path"));
    assert.ok(!redactIncidentText("Bearer secret-value api_key=secret-value").includes("secret-value"));
    index.observeAttempt(a.id, "retry-run", { operation: options.operation, transportSucceeded: true, evidenceRefs: [] });
    assert.equal(index.get(a.id).attempts[0].outcome, "unknown", "transport success cannot prove a remedy");
    let calls = 0, writes = 0;
    const provider: Provider = { name: "offline-fixture", estimateTokens: value => Math.ceil(value.length / 4),
      capabilities: () => ({ streaming: false, nativeTools: false, vision: false, contextWindow: 128000, maxOutputTokens: 32000 }),
      chat: async () => { calls++; return { text: JSON.stringify({ observedFacts: [], hypothesis: "not enough causal evidence", unknowns: ["cause"], outcomes: [], remedy: null }), toolCalls: [], usage: { prompt: 1, completion: 1 } }; } };
    const reviewOpts = { root, id: a.id, runId: "review", provider, store: { upsert: () => { writes++; return "should-not-exist"; } } };
    await reviewIncident(reviewOpts); await reviewIncident(reviewOpts);
    assert.equal(calls, 1); assert.equal(writes, 0, "captured failures/guesses never auto-approve or create memory");
    index.capture({ ...options, runtimeFingerprint: "runtime-two" });
    assert.equal(index.get(a.id).status, "open", "another runtime does not obsolete a still-valid record");
    const labeled = index.matching(options.operation, "runtime-one");
    assert.ok(labeled.some(item => item.match === "confirmed" && item.record.id === a.id));
    assert.ok(labeled.some(item => item.match === "hypothesis"));
    fs.writeFileSync(index.file, "broken-but-preserved");
    assert.throws(() => index.list(), /needs repair/);
    assert.equal(fs.readFileSync(index.file, "utf8"), "broken-but-preserved");
    console.log("Incident mechanics passed: failed-run capture, redaction, dedup, review watermark, no automatic memory, repair preservation.");
  } finally {
    if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(root).startsWith("clasp-incidents-check-")) throw new Error("unsafe cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

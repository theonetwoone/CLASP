/**
 * CLASP memory-growth probe (throwaway, tmp/ only).
 *
 * Drives the REAL EngineSession with the deterministic MockProvider through a
 * long tool loop (N read_file calls with a fixed-size payload), then reports:
 *   - main-process heap growth (peak / after finish / after session clear)
 *   - per-step latency (to expose "feels slower the bigger the task" growth)
 *   - sizes of the session's retained context structures
 *
 * Usage: node --expose-gc tmp/memory-probe.cjs [steps] [payloadKB]
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DIST = path.join(__dirname, "..", "dist");
const STEPS = Number(process.argv[2] || 30);
const PAYLOAD_KB = Number(process.argv[3] || 20);

process.env.CLASP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-mem-home-"));
process.env.CLASP_ALLOW_MOCK = "1";
process.env.CLASP_PROVIDER_PROVIDER = "mock";
process.env.CLASP_PROVIDER_MODEL = "mock-model";

const { bootSqlJs } = require(path.join(DIST, "core", "sqljs.js"));
const { MockProvider } = require(path.join(DIST, "core", "providers", "mock.js"));
const { EngineSession } = require(path.join(DIST, "main", "engine-session.js"));

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function sample() {
  const m = process.memoryUsage();
  return { heap: m.heapUsed, rss: m.rss, external: m.external, arrayBuffers: m.arrayBuffers };
}
function gcNow() {
  if (typeof global.gc === "function") {
    global.gc();
    global.gc();
  }
}

async function main() {
  await bootSqlJs();

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-mem-proj-"));
  const payload = ("0123456789abcdef".repeat(Math.ceil((PAYLOAD_KB * 1024) / 16)))
    .slice(0, PAYLOAD_KB * 1024);
  fs.writeFileSync(path.join(root, "payload.txt"), payload);

  let step = 0;
  const stepTimes = [];
  let inTool = 0;

  const provider = new MockProvider(
    [
      {
        match: (m) => m.role === "user" && m.content.includes("MEMORY_PROBE"),
        reply: () => ({ toolCalls: [{ name: "read_file", arguments: { path: "payload.txt" } }] }),
      },
      {
        match: (m) => m.role === "tool",
        reply: () => {
          step += 1;
          // Drop the test double's own retained history so the probe measures the
          // ENGINE, not MockProvider.calls (which keeps every request verbatim).
          provider.calls.length = 0;
          provider.offeredTools.length = 0;
          if (step < STEPS) {
            return { toolCalls: [{ name: "read_file", arguments: { path: "payload.txt" } }] };
          }
          return {
            toolCalls: [{
              name: "finish",
              arguments: {
                summary: `Memory probe completed ${STEPS} scripted read_file steps over a ${PAYLOAD_KB}KB artifact.`,
                assessment: "Offline probe run against the deterministic harness double; no model judgment involved.",
              },
            }],
          };
        },
      },
    ],
  );

  let peak = sample();
  let samples = 0;
  const timer = setInterval(() => {
    const s = sample();
    samples += 1;
    if (s.heap > peak.heap) peak = s;
  }, 120);

  // Track per-tool-call latency through engine events.
  const events = { toolCall: 0, toolResult: 0, result: null, errors: [] };
  let lastToolAt = 0;
  let settleRun;
  const runFinished = new Promise((resolve) => {
    settleRun = resolve;
  });

  const session = new EngineSession({
    projectRoot: root,
    provider,
    emit: (event) => {
      if (event.type === "tool_call") {
        events.toolCall += 1;
        lastToolAt = Date.now();
      } else if (event.type === "tool_result") {
        events.toolResult += 1;
        if (lastToolAt) stepTimes.push(Date.now() - lastToolAt);
      } else if (event.type === "result") {
        events.result = event.data;
        settleRun();
      } else if (event.type === "error") {
        events.errors.push(String(event.data && event.data.error));
      }
    },
    askPermission: () => Promise.resolve("allow"),
  });

  const baseline = sample();
  const startedAt = Date.now();
  await session.runTask("MEMORY_PROBE: read the payload artifact repeatedly and finish.", [], {
    maxIterations: STEPS + 40,
    maxRunTokens: 0,
    effort: "standard",
    researchStance: "off",
    reasoning: { level: "off", guidance: "" },
    adaptiveTaskLoop: true,
    intentClarify: "off",
    brainJudgment: "off",
    planMode: false,
    serveMemory: false,
    allowHistoryImport: false,
  });
  // runTask resolves when the run STARTS; wait for the terminal result event.
  await Promise.race([
    runFinished,
    new Promise((resolve) => setTimeout(resolve, 240_000)),
  ]);
  const elapsed = Date.now() - startedAt;
  clearInterval(timer);

  const afterFinish = sample();
  gcNow();
  const afterFinishGc = sample();

  // Retained context structures, measured from the session itself.
  const retained = {
    contextMessages: Array.isArray(session.contextMessages) ? session.contextMessages.length : null,
    contextMessagesChars: Array.isArray(session.contextMessages)
      ? session.contextMessages.reduce((sum, m) => sum + String((m && m.content) || "").length, 0)
      : null,
    contextBlocks: Array.isArray(session.contextBlocks) ? session.contextBlocks.length : null,
    contextBlocksChars: Array.isArray(session.contextBlocks)
      ? session.contextBlocks.reduce((sum, b) => sum + String(b.text || "").length, 0)
      : null,
    contextDistilled: Array.isArray(session.contextDistilled) ? session.contextDistilled.length : null,
    contextLog: Array.isArray(session.contextLog) ? session.contextLog.length : null,
    activeRun: !!session.active,
    contentMessages: Array.isArray(session.contentMessages) ? session.contentMessages.length : null,
    messages: Array.isArray(session.messages) ? session.messages.length : null,
    transcript: Array.isArray(session.transcript) ? session.transcript.length : null,
  };

  await session.clearSession();
  gcNow();
  const afterClear = sample();

  const median = (list) => {
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  const first10 = stepTimes.slice(0, 10);
  const last10 = stepTimes.slice(-10);

  console.log(JSON.stringify({
    stepsRequested: STEPS,
    payloadKB: PAYLOAD_KB,
    toolCalls: events.toolCall,
    toolResults: events.toolResult,
    stopReason: events.result ? events.result.stopReason : null,
    errors: events.errors.slice(0, 3),
    elapsedMs: elapsed,
    stepLatencyMs: {
      median: median(stepTimes),
      first10Median: median(first10),
      last10Median: median(last10),
      growth: median(last10) != null && median(first10) != null ? median(last10) - median(first10) : null,
    },
    heap: {
      baseline: baseline.heap,
      afterFinish: afterFinish.heap,
      afterFinishGc: afterFinishGc.heap,
      peak: peak.heap,
      deltaFinishGc: afterFinishGc.heap - baseline.heap,
      deltaPeak: peak.heap - baseline.heap,
      afterClear: afterClear.heap,
      deltaAfterClear: afterClear.heap - baseline.heap,
    },
    heapMb: {
      baseline: mb(baseline.heap),
      afterFinish: mb(afterFinish.heap),
      afterFinishGc: mb(afterFinishGc.heap),
      peak: mb(peak.heap),
      afterClear: mb(afterClear.heap),
    },
    rssMb: mb(afterFinish.rss),
    retained,
    sessionsJsonlBytes: (() => {
      try {
        const dir = path.join(root, ".clasp", "sessions");
        return fs.readdirSync(dir).reduce((sum, file) => sum + fs.statSync(path.join(dir, file)).size, 0);
      } catch {
        return null;
      }
    })(),
    sessionSamples: samples,
  }, null, 2));
}

main().then(() => process.exit(0)).catch((error) => {
  console.error("[memory-probe] FAILED:", error);
  process.exit(1);
});

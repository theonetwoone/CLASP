// UI-layer smoke: drives the EngineSession (the class engine-host.ts adapts
// to Electron) headlessly. Covers: session assembly, a full runTask with
// events flowing through emit, the scripted permission round-trip, and
// memoryField serving after a memory_write. Uses an injected test double.
// Exits nonzero on any failed assertion.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EngineEvent } from "../core/events";
import { saveProjectConfig } from "../core/config";
import { MockProvider } from "../core/providers/mock";
import { bootSqlJs } from "../core/sqljs";
import { ApprovalDecision, ApprovalRequest } from "../core/tools/registry";
import { EngineSession } from "../main/engine-session";

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
}

/** Wait until predicate(events) or timeout. */
async function waitFor(events: EngineEvent[], pred: (e: EngineEvent) => boolean, ms = 5000): Promise<EngineEvent | null> {
  const start = Date.now();
  for (;;) {
    const hit = events.find(pred);
    if (hit) return hit;
    if (Date.now() - start > ms) return null;
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function main(): Promise<void> {
  await bootSqlJs();
  // Hermetic: throwaway CLASP_HOME. Injected MockProvider drives the run;
  // CLASP_ALLOW_MOCK lets testProvider exercise the harness double.
  process.env.CLASP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ui-home-"));
  process.env.CLASP_ALLOW_MOCK = "1";
  process.env.CLASP_PROVIDER_PROVIDER = "mock";
  process.env.CLASP_PROVIDER_MODEL = "mock-model";

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ui-proj-"));
  fs.writeFileSync(path.join(root, "doomed.txt"), "delete me\n");

  const events: EngineEvent[] = [];
  // Mirror of engine-host's permission bridge: correlate the approval call
  // with the most recent 'permission requested' event id, resolve by id.
  const pending = new Map<string, (d: ApprovalDecision) => void>();
  let lastRequestedId: string | null = null;
  const approvalsSeen: ApprovalRequest[] = [];

  // Scripted provider: memory_write → delete_file (dangerous → gate) → finish.
  // Cue/Enact must clear quality bands (B0 activation + ≥3 Enact steps).
  const provider = new MockProvider([
    {
      match: (m) => m.role === "user" && m.content.includes("Remember and clean up"),
      reply: {
        text: "Storing knowledge, then removing the file.",
        toolCalls: [
          {
            name: "memory_write",
            arguments: {
              kind: "skill",
              title: "UI smoke cleanup",
              trigger:
                "When a UI smoke run finishes and doomed.txt must be removed after the lesson is stored",
              essence: "UI_SMOKE_ESSENCE delete doomed.txt after storing knowledge",
              procedure:
                "1. Confirm doomed.txt is the disposable smoke artifact and the lesson is written.\n" +
                "2. Call delete_file on doomed.txt once memory_write has landed.\n" +
                "3. Verify the file is gone, then finish with an honest summary.",
              evidence: "smoke-ui scripted run",
              b2: {
                shape: "procedure",
                steps: [
                  "Confirm doomed.txt is the disposable smoke artifact and the lesson is written",
                  "Call delete_file on doomed.txt once memory_write has landed",
                  "Verify the file is gone, then finish with an honest summary",
                ],
                calibration: {
                  source_supported: ["delete doomed.txt after storing knowledge"],
                  unresolved: ["exact timing of approval gate in host UI"],
                },
              },
              exactAtoms: [
                { kind: "snippet", value: "doomed.txt", label: "target file" },
                { kind: "calibration", value: "delete after memory_write lands" },
                { kind: "uncertainty", value: "approval gate timing not scripted" },
              ],
            },
          },
        ],
      },
    },
    {
      // The fallback task contract is not a workspace-delivery ask, so the run's
      // narrowed capability lease defers `workspace` and the delete tool is refused
      // with an actionable `capability_open {"id":"workspace"}` instruction. A real
      // model follows it; the scripted double must model that step instead of
      // pretending every tool is on the first-turn schema.
      match: (m) => m.role === "tool" && m.name === "memory_write",
      reply: { toolCalls: [{ name: "capability_open", arguments: { id: "workspace" } }] },
    },
    {
      match: (m) => m.role === "tool" && m.name === "capability_open",
      reply: { toolCalls: [{ name: "delete_file", arguments: { path: "doomed.txt" } }] },
    },
    {
      match: (m) => m.role === "tool" && m.name === "delete_file",
      reply: {
        toolCalls: [{
          name: "finish",
          arguments: {
            summary: "remembered and cleaned up",
            assessment: "Memory + delete only; no UI craft delivery against a quality bar.",
          },
        }],
      },
    },
  ]);

  const session = new EngineSession({
    projectRoot: root,
    provider,
    emit: (event) => {
      events.push(event);
      if (event.type === "permission" && event.data.state === "requested") {
        lastRequestedId = String(event.data.id ?? "");
      }
    },
    askPermission: (req) => {
      approvalsSeen.push(req);
      const id = lastRequestedId ?? "perm_fallback";
      lastRequestedId = null;
      return new Promise<ApprovalDecision>((resolve) => pending.set(id, resolve));
    },
  });

  // --- assembly / state ------------------------------------------------------
  const state = session.getState();
  check("state reports the project root", state.projectRoot === root, state.projectRoot);
  check("state hides harness provider from UI summary",
    state.provider.provider === "—", state.provider.provider);
  check("state reports not running", state.running === false);

  // --- runTask end-to-end ------------------------------------------------------
  const { runId } = await session.runTask("Remember and clean up, then finish.");
  check("runTask returned a runId", typeof runId === "string" && runId.length > 0, runId);

  let doubleStartError = "";
  await session.runTask("second run").catch((err: Error) => { doubleStartError = err.message; });
  check("second runTask while running errors", /already active/.test(doubleStartError), doubleStartError);

  const runEvent = await waitFor(events, (e) => e.type === "run");
  check("run event flowed through emit", !!runEvent && runEvent.data.runId === runId);

  // Permission round-trip: wait for the gate, then resolve it by id.
  const gate = await waitFor(events, (e) => e.type === "permission" && e.data.state === "requested");
  check("permission gate opened for delete_file", !!gate && gate.data.tool === "delete_file",
    gate ? String(gate.data.tool) : "no gate");
  check("approval callback saw the request", approvalsSeen.length === 1 && approvalsSeen[0].tool === "delete_file");
  const gateId = String(gate?.data.id ?? "");
  const resolve = pending.get(gateId);
  check("pending permission resolvable by event id", !!resolve);
  resolve?.("allow");

  const resolved = await waitFor(events, (e) => e.type === "permission" && e.data.state === "resolved");
  check("permission resolved event emitted with decision", resolved?.data.decision === "allow",
    resolved ? String(resolved.data.decision) : "none");

  const result = (await waitFor(events, (e) => e.type === "result", 15000)) as EngineEvent | null;
  check("run finished", result?.data.stopReason === "finished", String(result?.data.stopReason ?? "timeout"));
  check("result summary propagated", String(result?.data.summary ?? "") === "remembered and cleaned up");
  check("events mascot-annotated", events.every((e) => !!e.mascotActivity && !!e.mascotStatus));
  check("session jsonl recorded", fs.existsSync(path.join(root, ".clasp", "sessions", `${runId}.jsonl`)));
  check("dangerous delete executed after allow", !fs.existsSync(path.join(root, "doomed.txt")));

  // --- memory: write landed, field serves it ----------------------------------
  const capsules = session.memoryList();
  check("memoryList returns the written capsule",
    capsules.length === 1 && capsules[0]?.title === "UI smoke cleanup",
    `${capsules.length} capsules`);
  check("capsule lands pending", capsules[0]?.status === "pending", capsules[0]?.status);
  // UI transport smoke uses the harness double, which the live semantic probe
  // correctly refuses. Exercise the explicit opt-out path here.
  session.saveProbeOnPromote(false);
  if (capsules[0]) await session.memorySetStatus(capsules[0].id, "approved");
  const field = session.memoryField("ui smoke cleanup doomed");
  check("memoryField serves approved capsule",
    !!capsules[0] && field.served.some((s) => s.id === capsules[0]?.id),
    field.served.map((s) => s.id).join(","));
  check("field text carries the essence", field.text.includes("UI_SMOKE_ESSENCE"));
  check("field reports serveIntent", typeof field.serveIntent === "string" && field.serveIntent.length > 0);

  // --- read-only surfaces -------------------------------------------------------
  const sessions = session.listSessions();
  check("listSessions finds the run", sessions.some((s) => s.runId === runId));
  check(
    "listSessions labels by ask text",
    sessions.some((s) => s.runId === runId && /Remember and clean up/i.test(s.task || "")),
    sessions.map((s) => s.task).join(" | "),
  );
  check("loadSession replays events", session.loadSession(runId).length >= 6);
  const bundle = session.loadSessionBundle(runId);
  check(
    "loadSessionBundle recovers ask + transcript",
    !!bundle.meta?.task && bundle.events.length >= 6,
  );
  /**
   * RECALL (allowHistoryImport) is defaulted by the RUN screen from THIS state: a finished run in
   * the session means the next run is a continuation, and the host says so instead of leaving the
   * UI to guess from the ask's wording.
   */
  const continuedState = session.getState();  check(
    "state offers the next run as a continuation of the finished one",
    continuedState.sessionMode === "continue" && continuedState.sessionPriorRunId === runId,
    JSON.stringify({ mode: continuedState.sessionMode, prior: continuedState.sessionPriorRunId }),
  );
  session.clearSession();
  const freshState = session.getState();
  check(
    "a cleared session is fresh again, so RECALL defaults off",
    freshState.sessionMode === "new" && freshState.sessionPriorRunId === null,
    JSON.stringify({ mode: freshState.sessionMode, prior: freshState.sessionPriorRunId }),
  );

  /**
   * The per-event meter path (`getContextUsage`) is what the host calls on every status event while
   * the capsule is closed. The contract is: it reports what the FULL snapshot last computed (no
   * stale meter), it hands back a copy the caller cannot corrupt, and it does NO disk work — the old
   * path paid `loadStickyNotes()` plus a config read per event, growing with the session
   * (see checks-ui-throughput.ts).
   */
  const fullUsage = session.getContextCapsule().usage;
  const usageOnly = session.getContextUsage();
  check(
    "the per-event usage accessor reports what the full capsule snapshot just computed",
    usageOnly.used === fullUsage.used &&
      usageOnly.window === fullUsage.window &&
      usageOnly.breakdown.system === fullUsage.breakdown.system,
    JSON.stringify({
      used: [usageOnly.used, fullUsage.used],
      window: [usageOnly.window, fullUsage.window],
      system: [usageOnly.breakdown.system, fullUsage.breakdown.system],
    }),
  );
  usageOnly.used = -1;
  usageOnly.breakdown.system = -1;
  const usageAgain = session.getContextUsage();
  check(
    "the per-event usage accessor hands back a copy, not the live object",
    usageAgain.used !== -1 && usageAgain.breakdown.system !== -1,
    JSON.stringify({ used: usageAgain.used, system: usageAgain.breakdown.system }),
  );
  const fsMutable = require("fs") as { readFileSync: typeof fs.readFileSync };
  const realReadFile = fsMutable.readFileSync;
  let configReads = 0;
  fsMutable.readFileSync = function patched(target: unknown, ...rest: unknown[]) {
    if (/config\.json$/i.test(String(target))) configReads += 1;
    return (realReadFile as (...args: unknown[]) => unknown).call(fsMutable, target, ...rest);
  } as typeof fs.readFileSync;
  try {
    for (let index = 0; index < 5; index += 1) session.getContextUsage();
  } finally {
    fsMutable.readFileSync = realReadFile;
  }
  check(
    "the per-event usage accessor performs no config read",
    configReads === 0,
    `${configReads} config read(s) across 5 calls`,
  );
  const standard = session.standardSave("ui-bar", "- be honest\n");  check("standardSave ok", standard.ok && standard.name === "ui-bar");
  check("standardsList reads it back raw",
    session.standardsList().some((s) => s.name === "ui-bar" && s.content.includes("be honest")));
  check("standardDelete ok", session.standardDelete("ui-bar").ok);
  const mockTest = await session.testProvider({ provider: "mock", model: "mock-model" });
  check("testProvider harness double ok when CLASP_ALLOW_MOCK=1", mockTest.ok, mockTest.message);
  const auditSaved = await session.saveTaskAuditProvider({
    provider: "openai",
    model: "audit-model",
    baseUrl: "http://127.0.0.1:1234/v1",
  });
  check(
    "settings save optional task auditor through EngineSession",
    auditSaved.ok && auditSaved.taskAuditProvider?.model === "audit-model",
    JSON.stringify(auditSaved.taskAuditProvider),
  );
  const auditCleared = await session.saveTaskAuditProvider(null);
  check(
    "settings clear task auditor back to fresh main-provider context",
    auditCleared.ok && auditCleared.taskAuditProvider === null,
  );

  // MCP developer project control is explicit and ephemeral. Safe mode must
  // omit project writes; project control must still exclude host/global escape.
  const safeMcp = session.saveMcpServer({ enabled: true });
  check("MCP starts in safe mode", safeMcp.fullControl === false);
  check(
    "safe MCP omits workspace and shell tools",
    !session.listMcpToolNames().includes("write_file") &&
      !session.listMcpToolNames().includes("run_command"),
  );
  const safeWrite = await session.dispatchMcpTool("write_file", {
    path: "mcp-debug.txt",
    content: "should not land",
  });
  check(
    "safe MCP rejects direct workspace write",
    !safeWrite.ok && /project control is off|not MCP-allowlisted/i.test(safeWrite.error || ""),
    safeWrite.error,
  );
  const fullMcp = session.saveMcpServer({ fullControl: true });
  const fullNames = session.listMcpToolNames();
  check(
    "explicit MCP project control exposes scoped workspace tools",
    fullMcp.fullControl === true &&
      fullNames.includes("write_file") &&
      fullNames.includes("edit_file") &&
      fullNames.includes("delete_file") &&
      fullNames.includes("inspect_artifact") &&
      !fullNames.includes("verify_ui") &&
      !fullNames.includes("run_command") &&
      !fullNames.includes("run_tests") &&
      !fullNames.includes("git_commit") &&
      !fullNames.includes("memory_to_global"),
  );
  const shellEscape = await session.dispatchMcpTool("run_command", { command: "cd .." });
  check(
    "MCP project control rejects arbitrary shell",
    !shellEscape.ok && /project-control allowlist/i.test(shellEscape.error || ""),
    shellEscape.error,
  );
  const fullWrite = await session.dispatchMcpTool("write_file", {
    path: "mcp-debug.txt",
    content: "project-control live benchmark fixture",
  });
  check(
    "MCP project control can perform supervised project writes",
    fullWrite.ok && fs.readFileSync(path.join(root, "mcp-debug.txt"), "utf8").includes("fixture"),
    fullWrite.error,
  );
  const stoppedMcp = session.saveMcpServer({ enabled: false });
  const restartedMcp = session.saveMcpServer({ enabled: true });
  check(
    "MCP stop and restart reset project control",
    stoppedMcp.fullControl === false &&
      restartedMcp.fullControl === false &&
      !session.listMcpToolNames().includes("write_file"),
  );
  session.saveMcpServer({ enabled: false });

  // Protocol preflight must reject a same-runtime judge before any network
  // call. Temporarily remove the harness provider env so this session reads
  // the real-provider project config below.
  const prevProviderEnv = process.env.CLASP_PROVIDER_PROVIDER;
  const prevModelEnv = process.env.CLASP_PROVIDER_MODEL;
  const calRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ui-peel-preflight-"));
  try {
    delete process.env.CLASP_PROVIDER_PROVIDER;
    delete process.env.CLASP_PROVIDER_MODEL;
    saveProjectConfig(calRoot, {
      provider: { provider: "gemini", model: "same-receiver-judge" },
      peelJudgeProvider: { provider: "gemini", model: "same-receiver-judge" },
      receiverPeelMode: "off",
    });
    const calSession = new EngineSession({
      projectRoot: calRoot,
      emit: () => undefined,
      askPermission: async () => "deny",
    });
    const startedAt = Date.now();
    const blockedCal = await calSession.runPeelCalibration({ trialsPerLevel: 3 });
    check(
      "three-trial peel protocol blocks same-runtime judge before provider calls",
      blockedCal.ok === false &&
        /blocked before provider calls/i.test(blockedCal.error || "") &&
        Date.now() - startedAt < 5000,
      blockedCal.error,
    );
    const peelStatus = calSession.getPeelCalibrationStatus();
    check(
      "peel status exposes all seven measured levels separately from mode",
      peelStatus.receiverPeelMode === "off" &&
        peelStatus.calibrationLevels.length === 7 &&
        peelStatus.calibrationLevels[0]?.id === "L0" &&
        peelStatus.calibrationLevels[6]?.id === "L6",
      JSON.stringify(peelStatus.calibrationLevels.map((level) => level.id)),
    );
  } finally {
    if (prevProviderEnv === undefined) delete process.env.CLASP_PROVIDER_PROVIDER;
    else process.env.CLASP_PROVIDER_PROVIDER = prevProviderEnv;
    if (prevModelEnv === undefined) delete process.env.CLASP_PROVIDER_MODEL;
    else process.env.CLASP_PROVIDER_MODEL = prevModelEnv;
    fs.rmSync(calRoot, { recursive: true, force: true });
  }

  const asst = session.getAssistantPrefs();
  check("getAssistantPrefs ok", asst.ok === true);
  check("assistant mode off by default", asst.assistantModeEnabled === false);
  check("tts engine default native", asst.ttsEngine === "native");
  check("tts rate default 1", asst.ttsRate === 1, String(asst.ttsRate));
  {
    const sped = session.saveAssistantPrefs({ ttsRate: 1.25 });
    check("saveAssistantPrefs persists ttsRate", sped.ttsRate === 1.25, String(sped.ttsRate));
  }
  {
    const { geminiPcmToWavBase64 } = await import("../core/assistant/tts");
    // Tiny silent PCM frame (16-bit mono) → must become a RIFF/WAVE blob.
    const pcm = Buffer.alloc(8, 0).toString("base64");
    const wav = geminiPcmToWavBase64(pcm, "audio/L16;rate=24000");
    const head = Buffer.from(wav.audioBase64, "base64").subarray(0, 4).toString("ascii");
    check(
      "gemini L16 PCM wraps to WAV for browser playback",
      wav.mimeType === "audio/wav" && head === "RIFF",
    );
  }
  const saved = session.saveAssistantPrefs({
    assistantModeEnabled: true,
    ttsSpeakOnDone: true,
    ttsEngine: "gemini",
    ttsGeminiVoice: "Kore",
  });
  check(
    "saveAssistantPrefs persists mode + gemini TTS",
    saved.assistantModeEnabled === true &&
      saved.ttsSpeakOnDone === true &&
      saved.ttsEngine === "gemini" &&
      saved.ttsGeminiVoice === "Kore",
  );
  const localSpeak = await session.assistantSpeak("hello");
  check(
    "assistantSpeak local/gemini without key fails visibly or returns audio path",
    localSpeak.engine === "gemini" &&
      (localSpeak.ok === false
        ? /no Gemini API key|Gemini TTS/i.test(localSpeak.error || "")
        : !!localSpeak.audioBase64),
    localSpeak.error || localSpeak.engine,
  );
  session.saveAssistantPrefs({ assistantModeEnabled: false, ttsEngine: "native", ttsSpeakOnDone: false });
  const nativeSpeak = await session.assistantSpeak("hi");
  check("assistantSpeak native signals renderer path", nativeSpeak.ok && nativeSpeak.engine === "native");

  fs.rmSync(root, { recursive: true, force: true });

  console.log("\nCLASP smoke-ui results");
  console.log("----------------------");
  let failed = 0;
  for (const c of checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok || !c.detail ? "" : `  [${c.detail}]`}`);
    if (!c.ok) failed += 1;
  }
  console.log("----------------------");
  console.log(`${checks.length - failed}/${checks.length} passed`);
  if (failed > 0) process.exit(1);
}

void main();

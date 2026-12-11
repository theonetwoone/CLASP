// Live, low-cost preflight for the exact receiver/judge pair. This does not
// create or promote a peel profile; it proves both transports and the fixture
// set are available before the 126-call protocol run begins.

import * as fs from "fs";
import * as path from "path";
import { loadConfig, resolvePeelJudgeProviderConfig } from "../core/config";
import {
  ensureLlamaRunning,
  llamaBaseUrl,
  normalizeLlamaConfig,
} from "../core/integrations/llamacpp";
import { listCalibrationFixturePaths } from "../core/memory/receiver-calibration";
import { makeProvider } from "../core/providers";

async function ping(label: string, provider: ReturnType<typeof makeProvider>): Promise<string> {
  const result = await provider.chat(
    [{ role: "user", content: "Return only the uppercase word OK." }],
    [],
    // Thinking-capable local models may spend the first few dozen tokens in
    // reasoning_content even for a tiny prompt. Leave enough room to prove a
    // final content channel exists; calibration itself uses a larger budget.
    { maxTokens: 128, temperature: 0 },
  );
  const text = result.text.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!/\bOK\b/i.test(text)) throw new Error(`${label} returned an unexpected preflight reply: ${text || "(empty)"}`);
  return text;
}

function recordLivePass(opts: {
  root: string;
  receiver: string;
  judge: string;
  fixtureCount: number;
}): string {
  const reportFile = path.join(path.dirname(opts.root), "RUNTIME_PREFLIGHT.md");
  const start = "<!-- LIVE_TRANSPORT_PREFLIGHT_START -->";
  const end = "<!-- LIVE_TRANSPORT_PREFLIGHT_END -->";
  const previous = fs.existsSync(reportFile)
    ? fs.readFileSync(reportFile, "utf8")
    : "# Runtime and Calibration Preflight\n";
  const withoutPrior = previous
    .replace(new RegExp(`${start}[\\s\\S]*?${end}\\s*`, "g"), "")
    .trimEnd();
  const live = [
    start,
    "## Live transport proof",
    "",
    `- Passed: ${new Date().toISOString()}`,
    `- Receiver: \`${opts.receiver}\` returned a final-channel \`OK\`.`,
    `- Judge: \`${opts.judge}\` returned \`OK\`.`,
    `- Calibration fixtures resolved: ${opts.fixtureCount}.`,
    "- Scope: connectivity and final-output transport only; this is not a peel calibration receipt.",
    end,
    "",
  ].join("\n");
  fs.writeFileSync(reportFile, `${withoutPrior}\n\n${live}`);
  return reportFile;
}

async function main(): Promise<void> {
  const root = path.resolve(process.argv[2] || path.join(process.cwd(), "benchmark-runs", "1.0.0", "CALIBRATION"));
  const cfg = loadConfig(root);
  const fixtures = listCalibrationFixturePaths();
  if (fixtures.length < 3) throw new Error(`need at least 3 calibration fixtures; found ${fixtures.length}`);
  if (cfg.provider.provider !== "llamacpp") {
    throw new Error(`calibration receiver must be llamacpp; configured ${cfg.provider.provider}/${cfg.provider.model}`);
  }
  const judgeCfg = resolvePeelJudgeProviderConfig(cfg);
  if (!judgeCfg) throw new Error("separate peel judge is not configured");
  if (judgeCfg.provider === cfg.provider.provider && judgeCfg.model === cfg.provider.model) {
    throw new Error("judge runtime matches receiver");
  }
  const llama = normalizeLlamaConfig(cfg.llama);
  const started = await ensureLlamaRunning(llama);
  if (!started.ok) throw new Error(`local receiver failed to start: ${started.message}`);
  const receiverCfg = {
    ...cfg.provider,
    apiKey: "llamacpp",
    baseUrl: cfg.provider.baseUrl || llamaBaseUrl(llama),
    toolMode: "text" as const,
    thinking: false,
  };
  // Probe with the same model/backend but disable Qwen's hidden reasoning
  // channel. The calibration run deliberately controls thinking separately;
  // this low-cost check must prove that ordinary final content can traverse
  // the OpenAI-compatible transport without spending its whole budget in
  // reasoning_content.
  const probeLlama = normalizeLlamaConfig({ ...llama, thinking: false });
  const receiver = makeProvider(receiverCfg, { llama: probeLlama });
  const judge = makeProvider({ ...judgeCfg, toolMode: "text", thinking: false }, { llama });
  const receiverReply = await ping("receiver", receiver);
  const judgeReply = await ping("judge", judge);
  const evidenceFile = recordLivePass({
    root,
    receiver: `${cfg.provider.provider}/${cfg.provider.model}`,
    judge: `${judgeCfg.provider}/${judgeCfg.model}`,
    fixtureCount: fixtures.length,
  });
  console.log("Calibration transport preflight passed");
  console.log(`Receiver: ${cfg.provider.provider}/${cfg.provider.model} → ${receiverReply}`);
  console.log(`Judge: ${judgeCfg.provider}/${judgeCfg.model} → ${judgeReply}`);
  console.log(`Fixtures: ${fixtures.length} (${fixtures.map((file) => path.basename(file)).join(", ")})`);
  console.log(`Evidence: ${evidenceFile}`);
  console.log("Next: run SETUP → DEVELOPER → peel calibration with 3 trials; require promotion_eligible=true.");
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

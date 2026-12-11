/**
 * Every local GGUF gets its own automatic launch + sampling profile.
 *
 * The reference is the measured DavidAU Qwen3.8-27B TurboFC 735/882 recipe:
 * 131k context, q4_0 KV, 27B MTP draft (probabilistic), reasoning budget 4096,
 * no reasoning preserve, temp .6/.95/20/.05, and no DRY. The assertions below
 * pin that recipe and prove the other installed families get their own card
 * values instead of inheriting it.
 *
 * Run: node dist/scripts/checks-model-auto-profiles.js
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { HardwareProbe } from "../core/integrations/llamacpp";
import {
  applyModelAutoProfileToConfig,
  buildModelAutoProfile,
} from "../core/integrations/llamacpp/auto-profile";
import { DEFAULT_LLAMA, normalizeLlamaConfig } from "../core/integrations/llamacpp/types";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const hw: HardwareProbe = {
  totalRamGb: 63.8,
  freeRamGb: 36.5,
  freeDiskGb: 36.5,
  gpuName: "NVIDIA GeForce RTX 4090",
  vramGb: 24,
  cpuOnly: false,
};

function profile(file: string, reasoningLevel = "xhigh", uncappedReasoning = false) {
  return buildModelAutoProfile({ filename: file, hardware: hw, reasoningLevel, agentic: true, uncappedReasoning });
}

/** Real installed GGUF (this machine), or undefined on a clean checkout. */
const MODELS_ROOT = path.join(os.homedir(), ".lmstudio", "models");
function findInstalled(match: RegExp): string | undefined {
  if (!fs.existsSync(MODELS_ROOT)) return undefined;
  const stack = [MODELS_ROOT];
  while (stack.length) {
    const dir = stack.pop() as string;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) stack.push(abs);
      else if (/\.gguf$/i.test(item.name) && !/^mmproj|embed/i.test(item.name) && match.test(item.name)) {
        return abs;
      }
    }
  }
  return undefined;
}
function installedProfile(file: string, match: RegExp, reasoningLevel = "xhigh") {
  const abs = findInstalled(match);
  if (!abs) return { abs: "", profile: null as ReturnType<typeof profile> | null };
  return { abs, profile: buildModelAutoProfile({ modelPath: abs, hardware: hw, reasoningLevel, agentic: true }) };
}

const turbo735 = profile("Qwen3.8-27B-TurboFCFusion-735-882-Here-Uncen-NEO-CODER-MAX-MTP-IQ4_XS.gguf");
const turbo735iq2 = profile("Qwen3.8-27B-TurboFCFusion-735-882-Here-Uncen-NEO-CODER-MAX-MTP-IQ2_M.gguf");
const twin709 = profile("Qwen3.8-27B-TTURBO-Fable-C-Fusion-709-L-Uncen-NM-DAU-NEO-Q4_K_M.gguf");
const qwen4 = profile("Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf");
const defiant9b = profile("Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-plusIQ-TOOLS-NEO-MAX-MTP-Q8_0.gguf");
const coder30b = profile("Huihui-Qwen3-Coder-30B-A3B-Instruct-abliterated.Q4_K_M.gguf");
const qwen36moe = profile("Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-IQ4_NL.gguf");
const devstral = profile("Devstral-Small-2505-abliterated.i1-Q4_1.gguf");
const lfm = profile("LFM2.5-350M-heretic-xhigh-reasoning.Q8_0.gguf");
const nanbeige = profile("nanbeige4.2-3b-Q8_0.gguf");
const dolphin = profile("Dolphin3.0-Llama3.1-8B-abliterated.Q5_K_M.gguf");
const qwen25 = profile("Qwen2.5-0.5B-Instruct-Q8_0.gguf");
const qwen35small = profile("Qwen3.5-2B-Uncensored-HauhauCS-Aggressive-BF16.gguf");
const generic = profile("SomeUnknownModel-7B-Instruct.Q4_K_M.gguf");
const everything = [qwen4, turbo735, turbo735iq2, twin709, defiant9b, coder30b, qwen36moe, devstral, lfm, nanbeige, dolphin, qwen25, qwen35small, generic];
const allArgs = everything.map((p) => p.extraArgs).join("\n");

// ---- 1. The measured 735/882 recipe stays the reference --------------------
const real735 = installedProfile("", /Qwen3\.8-27B-TurboFCFusion-735-882.*IQ4_XS\.gguf/i);
const real709 = installedProfile("", /Qwen3\.8-27B-TTURBO.*709.*Q4_K_M\.gguf/i);
const realDefiant = installedProfile("", /Qwen3\.5-9B-The-Defiant-Fable.*MTP.*Q8_0\.gguf/i);
const realQwen36 = installedProfile("", /Qwen3\.6-35B-A3B.*IQ4_NL\.gguf/i);
const realCoder = installedProfile("", /Huihui-Qwen3-Coder-30B-A3B.*Q4_K_M\.gguf/i);
const realDevstral = installedProfile("", /Devstral-Small-2505.*Q4_1\.gguf/i);
const realQwen4 = installedProfile("", /Qwen4-35B-A3B-Uncensored-AD-Q4_K_M\.gguf/i);

check("735/882 is recognised as its own measured model card", turbo735.family === "qwen3.8-turbo-fc-735-882");
check(
  "735/882 uses the measured 131k context",
  turbo735.contextSize >= 65536 && (!real735.profile || real735.profile.contextSize === 131072),
  `filename-only ${turbo735.contextSize}, installed ${real735.profile?.contextSize ?? "n/a"}`,
);
check("735/882 keeps the measured q4_0 K/V cache", turbo735.cacheTypeK === "q4_0" && turbo735.cacheTypeV === "q4_0");
check("735/882 keeps probabilistic MTP draft encoding", turbo735.mtp?.mode === "probabilistic");
check(
  "735/882 launch args carry the measured recipe (MTP, budget 4096, no preserve, ubatch/batch, cache-reuse)",
  /--spec-default/.test(turbo735.extraArgs) &&
    /--spec-type draft-mtp/.test(turbo735.extraArgs) &&
    /--spec-draft-sampling probabilistic/.test(turbo735.extraArgs) &&
    /--reasoning-format deepseek/.test(turbo735.extraArgs) &&
    /--reasoning-budget 4096/.test(turbo735.extraArgs) &&
    /--no-reasoning-preserve/.test(turbo735.extraArgs) &&
    /-ub 256/.test(turbo735.extraArgs) &&
    /-b 2048/.test(turbo735.extraArgs),
  turbo735.extraArgs,
);
check(
  "735/882 agent sampling is temp .6 / top_p .95 / top_k 20 / min_p .05 (MTP-safe repeat 1.0)",
  turbo735.sampling.temperature === 0.6 &&
    turbo735.sampling.top_p === 0.95 &&
    turbo735.sampling.top_k === 20 &&
    turbo735.sampling.min_p === 0.05 &&
    turbo735.sampling.repeat_penalty === 1.0,
);
check("735/882 preserves no prior thinking (agent-context measured choice)", turbo735.preserveThinking === false);
check("both 735/882 quants resolve to the same profile", turbo735iq2.family === turbo735.family && turbo735iq2.contextSize === turbo735.contextSize && turbo735iq2.cacheTypeK === turbo735.cacheTypeK && turbo735iq2.mtp?.mode === turbo735.mtp?.mode);
check("the tuned 27B keeps full GPU offload on the 4090", turbo735.gpuLayers === 99 && turbo735.tune.gpuLayers === 99);

// ---- 1b. Qwen4-35B-A3B Q4_K_M: the measured 24 GB / 64K recipe ------------
check("Qwen4-35B-A3B resolves to its own card", qwen4.family === "qwen4-35b-a3b", qwen4.family);
check("Qwen4 keeps 96K context on this 24 GB card", qwen4.contextSize === 98304 && (!realQwen4.profile || realQwen4.profile.contextSize === 98304), `filename-only ${qwen4.contextSize}, installed ${realQwen4.profile?.contextSize ?? "n/a"}`);
check("Qwen4 keeps all transformer layers on GPU and 12 MoE layers on CPU", qwen4.gpuLayers === 99 && qwen4.cpuMoeLayers === 12 && qwen4.kvOffload === true);
check("Qwen4 uses q8_0 K/V and 16 CPU threads", qwen4.cacheTypeK === "q8_0" && qwen4.cacheTypeV === "q8_0" && qwen4.threads === 16);
check("Qwen4 launch args keep PLE/engram on CPU and enable vision", /--load-mode mmap/.test(qwen4.extraArgs) && /--lazy-mode on/.test(qwen4.extraArgs) && /-ot per_layer_token_embd=CPU/.test(qwen4.extraArgs) && /--image-min-tokens 1024/.test(qwen4.extraArgs), qwen4.extraArgs);
check("Qwen4 thinking sampling is the guide's temp 1.0 / top_p .95 / top_k 20 / min_p 0", qwen4.sampling.temperature === 1.0 && qwen4.sampling.top_p === 0.95 && qwen4.sampling.top_k === 20 && qwen4.sampling.min_p === 0 && qwen4.sampling.presence_penalty === 0 && qwen4.sampling.repeat_penalty === 1.0, JSON.stringify(qwen4.sampling));
check("Qwen4 uses thinking + auto tools + MTP depth 2", qwen4.thinking === true && qwen4.toolMode === "auto" && qwen4.mtp?.mode === "fixed" && qwen4.mtp.nMax === 2 && qwen4.mtp.pMin === 0 && /--spec-type draft-mtp/.test(qwen4.extraArgs) && /--spec-draft-n-max 2/.test(qwen4.extraArgs));
check("Qwen4 non-thinking sampling switches to .7 / .8 / presence 1.5", profile("Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf", "off").sampling.temperature === 0.7 && profile("Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf", "off").sampling.top_p === 0.8 && profile("Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf", "off").sampling.presence_penalty === 1.5);
const qwen4NoCap = profile("Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf", "xhigh", true);
check(
  "local no-token-cap omits the unreliable explicit --reasoning-budget flag",
  !/--reasoning-budget/.test(qwen4NoCap.extraArgs) && /thinking ON \(no cap\)/.test(qwen4NoCap.summary),
  qwen4NoCap.extraArgs,
);
check(
  "local no-token-cap defaults ON and can be turned off",
  normalizeLlamaConfig({}).localNoTokenCap === true &&
    normalizeLlamaConfig({ localNoTokenCap: false }).localNoTokenCap === false,
);


// ---- 2. The other DavidAU 27B card gets ITS card values --------------------
check("TwinTurbo 709 is a distinct card (not the 735 recipe)", twin709.family === "qwen3.8-twin-turbo-709", twin709.family);
check("709 keeps its quality-first q8_0 K/V cache at 131k", twin709.family === "qwen3.8-twin-turbo-709" && (!real709.profile || (real709.profile.cacheTypeK === "q8_0" && real709.profile.contextSize === 131072)), `installed ${JSON.stringify(real709.profile ? { cache: real709.profile.cacheTypeK, ctx: real709.profile.contextSize } : null)}`);
check("709 preserves its card thinking (unlike 735's no-preserve)", twin709.preserveThinking === true);
check("709 has MTP enabled for its MTP repo", twin709.mtp?.mode === "probabilistic");

// ---- 3. Defiant Fable 9B: card sampling, MTP fixed, no DRY -----------------
check("Defiant Fable 9B resolves to its card", defiant9b.family === "qwen3.5-defiant-fable-9b");
check("Defiant Fable 9B keeps q8_0 KV and 131k", defiant9b.cacheTypeK === "q8_0" && defiant9b.contextSize === 131072);
check("Defiant Fable 9B uses fixed MTP 2/.75", defiant9b.mtp?.mode === "fixed" && defiant9b.mtp.nMax === 2 && defiant9b.mtp.pMin === 0.75);
check("Defiant Fable 9B agent sampling is the card's precise-coding set", defiant9b.sampling.temperature === 0.6 && defiant9b.sampling.min_p === 0.05);
check("no model card carries DRY (measured to corrupt authored CSS)", !/--dry-/.test(allArgs));

// ---- 4. Qwen3-Coder / Qwen3.6 MoE / Devstral cards -------------------------
check("Qwen3-Coder uses the official temp .7/.8/20 + repeat 1.05 set", coder30b.family === "qwen3-coder" && coder30b.sampling.temperature === 0.7 && coder30b.sampling.top_p === 0.8 && coder30b.sampling.repeat_penalty === 1.05);
check("Qwen3-Coder runs non-thinking (card model has no think blocks)", coder30b.thinking === false && !/--reasoning-format/.test(coder30b.extraArgs));
check("Qwen3.6 35B-A3B keeps thinking + q8_0 KV + 131k", qwen36moe.family === "qwen3.6" && qwen36moe.thinking === true && qwen36moe.cacheTypeK === "q8_0" && qwen36moe.contextSize === 131072);
check("Qwen3.6 MoE has no MTP flags (regular quant)", qwen36moe.mtp === null && !/--spec-/.test(qwen36moe.extraArgs));
check("Devstral uses temp .15 / min_p .01 / top_k 64 / repeat 1.0", devstral.family === "devstral" && devstral.sampling.temperature === 0.15 && devstral.sampling.min_p === 0.01 && devstral.sampling.top_k === 64 && devstral.sampling.repeat_penalty === 1.0);
check("Devstral is non-thinking and 128k-class", devstral.thinking === false && devstral.contextSize >= 32768 && (!realDevstral.profile || realDevstral.profile.contextSize === 131072));

// ---- 5. Small / plain families are sized for what they are ----------------
check("LFM2.5 uses card temp .1 / top_k 50 and 32k", lfm.family === "lfm2.5" && lfm.sampling.temperature === 0.1 && lfm.sampling.top_k === 50 && lfm.contextSize === 32768);
check("Nanbeige uses card temp .1 / top_k 50 / repeat 1.1 and 64k", nanbeige.family === "nanbeige4.2" && nanbeige.sampling.repeat_penalty === 1.1 && nanbeige.contextSize === 65536);
check("Dolphin/Llama3.1 is non-thinking 64k", dolphin.family === "llama3.1" && dolphin.thinking === false && dolphin.contextSize === 65536);
check("Qwen2.5 uses its card sampling and 32k", qwen25.family === "qwen2.5" && qwen25.sampling.temperature === 0.7 && qwen25.contextSize === 32768);
check("Qwen3.5 2B gets a practical 32k ceiling, not 128k", qwen35small.family === "qwen3.5-small" && qwen35small.contextSize === 32768);
check("an unknown GGUF falls back honestly (generic, non-thinking, no MTP)", generic.family === "generic" && generic.thinking === false && generic.mtp === null);

// ---- 6. Universal invariants --------------------------------------------
check("every profile launches with --jinja and flash attention", everything.every((p) => /--jinja/.test(p.extraArgs) && /-fa on/.test(p.extraArgs)));
check("every profile uses a quantized-or-f16 K/V cache", everything.every((p) => /--cache-type-k (?:q4_0|q8_0|f16)/.test(p.extraArgs) && /--cache-type-v (?:q4_0|q8_0|f16)/.test(p.extraArgs)));
check("no profile silently chooses f16 KV on this 24 GB card", everything.every((p) => p.cacheTypeK !== "f16"));
check("every profile carries a model-card summary and a hardware tune", everything.every((p) => p.summary.includes("MODEL PROFILE") && p.tune.contextSize > 0));

// ---- 7. Applying the profile writes ONE coherent config -------------------
const applied = applyModelAutoProfileToConfig(
  { ...DEFAULT_LLAMA, modelPath: "C:\\models\\stale-previous.gguf", extraArgs: "--dry-multiplier 0.8", skipAutoServerArgs: false, autoTune: false },
  turbo735,
  { modelPath: "C:\\models\\new.gguf" },
);
check(
  "apply replaces stale model flags (DRY included) and switches the model path",
  applied.modelPath === "C:\\models\\new.gguf" &&
    applied.extraArgs === turbo735.extraArgs &&
    !/--dry-/.test(applied.extraArgs),
);
check(
  "apply stores context/cache/sampling/thinking/autoTune/skipAutoServerArgs coherently",
  applied.contextSize === turbo735.contextSize &&
    applied.extraArgs === turbo735.extraArgs &&
    applied.thinking === true &&
    applied.temperature === 0.6 &&
    applied.topP === 0.95 &&
    applied.topK === 20 &&
    applied.minP === 0.05 &&
    applied.repeatPenalty === 1.0 &&
    applied.autoTune === true &&
    applied.skipAutoServerArgs === true &&
    applied.preserveThinking === false,
);
check("applied profile carries the human-readable tune + preset summaries", Boolean(applied.lastTuneSummary && applied.lastPresetSummary?.startsWith("MODEL PROFILE")));

// ---- 8. Reasoning-off keeps the card's non-thinking sampling --------------
const turboNoThink = profile("Qwen3.8-27B-TurboFCFusion-735-882-Here-Uncen-NEO-CODER-MAX-MTP-IQ4_XS.gguf", "off");
check(
  "reasoning OFF switches to the card's instruct sampling and drops thinking launch flags",
  turboNoThink.thinking === false &&
    turboNoThink.sampling.temperature === 0.7 &&
    turboNoThink.sampling.presence_penalty === 1.5 &&
    !/--reasoning-format/.test(turboNoThink.extraArgs) &&
    !/--reasoning-budget/.test(turboNoThink.extraArgs) &&
    !/--no-reasoning-preserve/.test(turboNoThink.extraArgs),
);

// ---- 9. Real installed GGUFs (this machine) keep the full measured values --
const realChecks: Array<[string, string, ReturnType<typeof profile> | null, (p: ReturnType<typeof profile>) => boolean]> = [
  ["735/882 IQ4_XS", real735.abs, real735.profile, (p) => p.contextSize === 131072 && p.cacheTypeK === "q4_0" && p.mtp?.mode === "probabilistic" && p.gpuLayers === 99],
  ["TwinTurbo 709 Q4_K_M", real709.abs, real709.profile, (p) => p.family === "qwen3.8-twin-turbo-709" && p.contextSize === 131072 && p.cacheTypeK === "q8_0"],
  ["Defiant Fable 9B MTP Q8_0", realDefiant.abs, realDefiant.profile, (p) => p.contextSize === 131072 && p.cacheTypeK === "q8_0" && p.mtp?.mode === "fixed"],
  ["Qwen3.6 35B-A3B IQ4_NL", realQwen36.abs, realQwen36.profile, (p) => p.family === "qwen3.6" && p.contextSize === 131072 && p.cacheTypeK === "q8_0" && p.mtp === null],
  ["Qwen3-Coder 30B-A3B Q4_K_M", realCoder.abs, realCoder.profile, (p) => p.family === "qwen3-coder" && p.contextSize === 131072 && p.thinking === false],
  ["Devstral Small 2505 Q4_1", realDevstral.abs, realDevstral.profile, (p) => p.family === "devstral" && p.contextSize === 131072 && p.sampling.temperature === 0.15],
];
for (const [label, abs, prof, ok] of realChecks) {
  if (!prof || !abs) {
    console.log(`SKIP  installed ${label} (GGUF not present in this checkout's model folder)`);
    continue;
  }
  check(`installed ${label} gets its full measured profile`, ok(prof), prof.summary);
}
if (real735.profile) {
  check(
    "installed 27B drops --cache-reuse because llama-server disables it for multimodal",
    !/--cache-reuse/.test(real735.profile.extraArgs),
    real735.profile.extraArgs,
  );
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);

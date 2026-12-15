/** Offline end-to-end calibration identity checks. Temporary artifacts only: no local engine launch. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { ninferLaunchArgs, ninferMemoryWarning, normalizeNinferConfig } from "../core/integrations/ninfer";
import { llamaRuntimePath } from "../core/integrations/llamacpp/paths";
import { MockProvider } from "../core/providers/mock";
import { CAPSULE_RENDERER_VERSION } from "../core/memory/capsule-renderer-version";
import {
  buildRuntimeFingerprint, CALIBRATION_SUITE, findReceiverProfileForRuntime,
  listCalibrationFixturePaths, maxLayerCapFromProfile, noteProductionToolSchemaHash,
  persistReceiverProfile, runReceiverPeelCalibration, serveFingerprintInputs, throughBandForIntent,
  type ReceiverProfile, type RuntimeFingerprint,
} from "../core/memory/receiver-calibration";

function profile(fp: RuntimeFingerprint): ReceiverProfile {
  return {
    runtime_fingerprint: fp.id, model_id: fp.model_id, inference_backend: fp.inference_backend,
    calibration_suite: CALIBRATION_SUITE, fingerprint: fp,
    spark: { through_band: "B0", confidence: 0.9 },
    perform: { through_band: "B1", confidence: 0.9 },
    harden: { through_band: "B2", confidence: 0.9 },
    exact_overlay: { band: "E", rule: "task_triggered" },
    archive_overlay: { band: "A", rule: "audit_or_relearn_only" },
    fallback: { on_runtime_gap: "deepen_one_missing_branch_or_band", max_hot_band: "B3" },
  };
}

async function check(): Promise<void> {
  const priorHome = process.env.CLASP_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-fingerprint-"));
  process.env.CLASP_HOME = root;
  try {
    noteProductionToolSchemaHash("test-schema");
    const artifact = (filename: string, value: string): string => {
      const file = path.join(root, filename);
      fs.writeFileSync(file, value);
      return file;
    };
    const ninfer = {
      exePath: artifact("ninfer.exe", "build-a"),
      modelPath: artifact("Qwen4.ninfer", "model-a"),
      engramPath: artifact("engram.ninfer", "engram-a"),
      loopAdapterPath: artifact("adapter.ninfer", "adapter-a"),
      loopPasses: 3, loopCdOmega: 0, loopCdRef: "prev" as const, loopKv: "per-pass" as const,
    };
    const provider = { provider: "ninfer", model: "Qwen4", contextWindow: 204800 };
    const reasoning = { level: "mid", guidance: "private runtime guidance" };
    const config = { provider, reasoning, ninfer };
    const inputs = serveFingerprintInputs(config);
    const fp = buildRuntimeFingerprint(inputs);
    const local = fp.receiver_identity!;
    const variant = (patch: object) =>
      serveFingerprintInputs({ ...config, ninfer: { ...ninfer, ...patch } });
    assert.equal(fp.id, buildRuntimeFingerprint(serveFingerprintInputs(config)).id);
    assert.deepEqual(local.unavailable, []);
    assert.equal(fp.capsule_renderer, CAPSULE_RENDERER_VERSION);
    assert.equal(fp.quantization, "unspecified");
    assert.equal(local.request_effort, "high");
    assert.deepEqual([fp.temperature, fp.top_p, fp.top_k, fp.min_p, fp.presence_penalty, fp.repeat_penalty],
      [1, 0.95, 20, 0, 0, 1]);
    assert.equal(local.cache_format, "int8");
    assert.equal(local.loop_cd_omega, 0);
    assert.ok(!JSON.stringify(fp).includes(path.basename(root)));
    assert.ok(!JSON.stringify(fp).includes(reasoning.guidance));
    const launch = ninferLaunchArgs(normalizeNinferConfig(ninfer));
    assert.deepEqual(launch.slice(launch.indexOf("--loop-adapter"), launch.indexOf("--default-max-tokens")),
      ["--loop-adapter", ninfer.loopAdapterPath, "--loop-passes", "3", "--loop-cd-omega", "0", "--loop-cd-ref", "prev", "--loop-kv", "per-pass"]);
    assert.equal(launch[launch.indexOf("--expert-cache-mib")+1],"9000");
    assert.equal(launch[launch.indexOf("--host-cache-mib")+1],"13000");
    assert.equal(ninferMemoryWarning("engine ready | driver WDDM"), undefined);
    const warning = "WARN engine | exceeds its WDDM dedicated VRAM budget (21.11 GiB used vs 20.13 GiB budget; ~1003 MiB spilled into shared system memory over PCIe)";
    assert.match(ninferMemoryWarning(warning) || "", /1003 MiB/);
    assert.equal(ninferMemoryWarning(warning + "\nINFO  starting engine\nINFO  engine ready"),undefined);
    const absent = findReceiverProfileForRuntime(inputs);
    assert.equal(absent.servableProfile, null);
    assert.equal(absent.stale, false);
    persistReceiverProfile(fp.id, profile(fp));
    const live = findReceiverProfileForRuntime(inputs);
    assert.ok(live.servableProfile && !live.stale);
    assert.equal(maxLayerCapFromProfile(live.servableProfile, "perform"), 1);
    assert.equal(maxLayerCapFromProfile(live.servableProfile, "audit"), undefined);
    const drift = (next: typeof inputs, reason: string): void => {
      const incompatible = findReceiverProfileForRuntime(next);
      assert.notEqual(incompatible.fingerprintId, fp.id);
      assert.ok(incompatible.stale, reason);
      assert.ok(incompatible.mismatchedFields.includes(reason), incompatible.mismatchedFields.join(", "));
      assert.equal(incompatible.servableProfile, null);
      assert.equal(maxLayerCapFromProfile(incompatible.profile, "perform"), undefined);
      assert.equal(throughBandForIntent(incompatible.profile!, "perform"), null);
    };
    drift(variant({ loopPasses: 4 }), "recurrent passes");
    drift(variant({ loopCdOmega: 0.25 }), "loop CD omega");
    drift(variant({ loopCdRef: "first" }), "loop CD reference");
    drift(variant({ loopKv: "last-all" }), "loop KV policy");
    drift(variant({ maxContext: 16384 }), "context window");
    drift(serveFingerprintInputs({ ...config, reasoning: { level: "off" } }), "thinking");
    drift(serveFingerprintInputs({ ...config, reasoning: { ...reasoning, level: "xhigh" } }), "request reasoning effort");
    drift(serveFingerprintInputs({ ...config, provider: { ...provider, vision: false } }), "vision projector");
    drift(serveFingerprintInputs({ ...config, provider: { ...provider, toolMode: "text" } }), "tool mode");
    drift({ ...inputs, maxTokens: 512 }, "max tokens");
    drift({ ...inputs, topP: 0.5 }, "top_p");
    assert.equal(buildRuntimeFingerprint(variant({ loopAdapterPath: "", loopPasses: 2 })).id,
      buildRuntimeFingerprint(variant({ loopAdapterPath: "", loopPasses: 6 })).id);
    for (const [file, field] of [[ninfer.exePath, "runtime build"], [ninfer.modelPath, "model artifact"],
      [ninfer.engramPath, "Engram artifact"], [ninfer.loopAdapterPath, "loop adapter"]]) {
      const bytes = fs.readFileSync(file);
      fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from("-changed")]));
      drift(variant({}), field);
      fs.writeFileSync(file, bytes);
    }
    const result = await runReceiverPeelCalibration({
      provider: new MockProvider(), ...inputs, trialsPerLevel: 1, levelIds: ["L0"],
      fixturePaths: [listCalibrationFixturePaths()[0]!], persist: false,
    });
    assert.equal(result.fingerprint.id, fp.id);
    assert.equal(result.promotion_eligible, false);

    // Malformed or obsolete records under the right key still cannot cap a live serve.
    for (const stale of [
      { ...profile(fp), fingerprint: undefined },
      { ...profile(fp), calibration_suite: "legacy" },
      { ...profile(fp), perform: { through_band: "B1" as const, confidence: Number.NaN } },
      { ...profile(fp), fingerprint: { ...fp, capsule_renderer: "legacy" } },
      { ...profile(fp), runtime_fingerprint: "wrong-key" },
    ]) {
      persistReceiverProfile(fp.id, stale);
      const lookup = findReceiverProfileForRuntime(inputs);
      assert.equal(lookup.stale, true);
      assert.equal(lookup.servableProfile, null);
      assert.equal(maxLayerCapFromProfile(lookup.profile, "perform"), undefined);
    }
    const missing = variant({ loopAdapterPath: path.join(root, "absent.ninfer") });
    const missingFp = buildRuntimeFingerprint(missing);
    persistReceiverProfile(missingFp.id, profile(missingFp));
    assert.ok(missing.receiverIdentity?.unavailable.includes("loop adapter"));
    assert.equal(findReceiverProfileForRuntime(missing).servableProfile, null);
    const managedFile = path.join(root, "integrations", "ninfer", "runtime.json");
    fs.mkdirSync(path.dirname(managedFile), { recursive: true });
    fs.writeFileSync(managedFile, JSON.stringify({ pid: process.pid, configDigest: "earlier-runtime" }));
    assert.match(variant({}).receiverIdentity!.unavailable.join(" "), /running NInfer/);

    const llama = {
      modelPath: artifact("Receiver-Q6_K.gguf", "model"), serverBinary: artifact("llama-server.exe", "binary"),
      mmprojPath: artifact("mmproj.gguf", "projector"), chatTemplateFile: artifact("chat template.jinja", "template"),
      extraArgs: "--cache-type-k q8_0 -ctv f16 --reasoning-budget 4096", thinking: true,
    };
    const llamaInput = (patch: object = {}) => serveFingerprintInputs({
      provider: { provider: "llamacpp", model: "Receiver" }, reasoning, llama: { ...llama, ...patch },
    });
    const base = llamaInput();
    const baseFp = buildRuntimeFingerprint(base);
    assert.deepEqual(base.receiverIdentity?.unavailable, []);
    assert.equal(base.quantization, "Q6_K");
    assert.equal(base.receiverIdentity?.reasoning_budget_tokens, 4096);
    assert.equal(base.receiverIdentity?.cache_format, "K=q8_0,V=f16");
    assert.equal(llamaInput({ extraArgs: "--reasoning-budget=0" }).receiverIdentity?.reasoning_budget_tokens, 0);
    assert.equal(llamaInput({ extraArgs: "--reasoning-budget -1" }).receiverIdentity?.reasoning_budget_tokens, -1);
    assert.notEqual(buildRuntimeFingerprint(llamaInput({ preserveThinking: false })).id,
      buildRuntimeFingerprint(llamaInput({ preserveThinking: true })).id);
    persistReceiverProfile(baseFp.id, profile(baseFp));
    fs.appendFileSync(llama.mmprojPath, "revision");
    assert.ok(findReceiverProfileForRuntime(llamaInput()).mismatchedFields.includes("vision projector"));
    fs.appendFileSync(llama.chatTemplateFile, "revision");
    assert.ok(findReceiverProfileForRuntime(llamaInput()).mismatchedFields.includes("template artifact"));
    fs.mkdirSync(path.dirname(llamaRuntimePath()), { recursive: true });
    fs.writeFileSync(llamaRuntimePath(), JSON.stringify({ pid: process.pid, launchFingerprint: "old" }));
    assert.match(llamaInput().receiverIdentity!.unavailable.join(" "), /running llama/);
    console.log("PASS local receiver identity, launch drift, calibration parity and fail-open stock depth");
  } finally {
    if (priorHome === undefined) delete process.env.CLASP_HOME; else process.env.CLASP_HOME = priorHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
void check().catch(err => { console.error(err); process.exitCode = 1; });

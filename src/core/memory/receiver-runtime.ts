/** Bounded, local-only identity for the configured inference contract.
 * No prompts, raw arguments, URLs, credentials or filesystem paths are returned.
 * The launch receipt detects known drift; absence of a receipt is not a health check.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { extraArgsToArgv } from "../integrations/llamacpp/cli-paste";
import { resolveMmprojForModel } from "../integrations/llamacpp/local-models";
import { llamaModelsDir, llamaServerBinary } from "../integrations/llamacpp/paths";
import { chatTemplateServerArgs, llamaManagedConfigDrift, managedModelServerArgs } from "../integrations/llamacpp/process";
import type { LlamaCppConfig } from "../integrations/llamacpp/types";
import { ninferLaunchArgs, ninferManagedConfigDrift, type NormalizedNinferConfig } from "../integrations/ninfer";

export interface LocalReceiverIdentity {
  runtime_build_hash: string;
  invocation_hash: string;
  /** Both managed engines carry their tokenizer in the loaded model. This binds the artifact,
   * without claiming to have separately extracted or validated every vocabulary entry. */
  tokenizer_binding: string;
  vision_projector_hash: string;
  template_file_hash: string;
  cache_format: string;
  reasoning_budget_tokens: number | null;
  request_effort: string;
  guidance_hash: string;
  tool_mode: string;
  provider_context_window: number;
  engram_hash?: string;
  loop_adapter_hash?: string;
  loop_passes?: number | null;
  loop_cd_omega?: number | null;
  loop_cd_ref?: string;
  loop_kv?: string;
  /** Incomplete identity can still produce a diagnostic receipt, never a live cap. */
  unavailable: string[];
}

const cache = new Map<string, { stat: string; digest: string }>();

/** Sample at most 192 KiB per large local artifact. Revisions invalidate the path's cache entry.
 * This fast content fingerprint is not a cryptographic integrity check of all model weights. */
export function sampledModelArtifactHash(file: string): string {
  if (!file) return "unavailable";
  try {
    const stat = fs.statSync(file, { bigint: true });
    const size = Number(stat.size);
    if (!stat.isFile() || !Number.isSafeInteger(size) || size <= 0) return "unavailable";
    const key = path.resolve(file);
    const revision = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("|");
    const prior = cache.get(key);
    if (prior?.stat === revision) return prior.digest;
    const hash = crypto.createHash("sha256").update(String(size));
    const length = Math.min(64 * 1024, size);
    const offsets = new Set([0, Math.floor((size - length) / 2), size - length]);
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.allocUnsafe(length);
      for (const offset of offsets) {
        const read = fs.readSync(fd, buffer, 0, length, offset);
        if (read !== length) return "unavailable";
        hash.update(String(offset)).update(buffer);
      }
    } finally { fs.closeSync(fd); }
    const digest = hash.digest("hex").slice(0, 16);
    if (cache.size >= 128 && !prior) cache.delete(cache.keys().next().value!);
    cache.set(key, { stat: revision, digest });
    return digest;
  } catch {
    return "unavailable";
  }
}

function digest(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/** Pasted values win over auto defaults, as in the managed launcher. */
function flag(args: string[], ...names: string[]): string | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = args[i];
    if (names.includes(arg)) return args[i + 1];
    if (names.some(name => arg.startsWith(name + "="))) return arg.slice(arg.indexOf("=") + 1);
  }
  return undefined;
}

export function localReceiverIdentity(opts: {
  modelPath: string;
  modelHash: string;
  providerContext: number;
  effort: string;
  guidance: string;
  toolMode: string;
  baseUrl?: string;
  vision?: boolean;
  llama: LlamaCppConfig;
  ninfer?: NormalizedNinferConfig;
}): LocalReceiverIdentity {
  const { llama, ninfer } = opts;
  const unavailable: string[] = [];
  const artifact = (file: string | undefined, label: string): string => {
    const hash = sampledModelArtifactHash(file || "");
    if (hash === "unavailable") unavailable.push(label);
    return hash;
  };
  if (opts.modelHash === "unavailable") unavailable.push("model artifact");
  const runtime = artifact(ninfer ? ninfer.exePath : llamaServerBinary(llama), "runtime binary");
  const common = {
    runtime_build_hash: runtime,
    tokenizer_binding: "embedded:" + opts.modelHash,
    guidance_hash: digest(opts.guidance),
    tool_mode: opts.toolMode,
    provider_context_window: opts.providerContext,
    unavailable,
  };
  // Explicit endpoints can name another runtime even when the chosen artifacts are identical.
  // Never fingerprint auth, query parameters, or a full URL in a readable receipt.
  let endpoint = "managed";
  if (opts.baseUrl) {
    try {
      const url = new URL(opts.baseUrl);
      const port = String(ninfer ? ninfer.port : llama.port);
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname) || url.port !== port) {
        unavailable.push("local endpoint differs from managed server");
      }
      endpoint = digest([url.origin, url.pathname.replace(/\/+$/, "")]);
    } catch { unavailable.push("invalid local endpoint"); }
  }

  if (ninfer) {
    const args = ninferLaunchArgs(ninfer);
    const adapter = !!ninfer.loopAdapterPath;
    if (ninferManagedConfigDrift(ninfer)) unavailable.push("running NInfer launch differs from configuration");
    return {
      ...common,
      invocation_hash: digest([args, endpoint]),
      vision_projector_hash: opts.vision !== false ? "embedded:" + opts.modelHash : "disabled",
      template_file_hash: "embedded:" + opts.modelHash,
      cache_format: flag(args, "--kv-dtype") ?? "runtime-default",
      reasoning_budget_tokens: null,
      // OpenAIProvider maps the canonical mid setting to high on NInfer.
      request_effort: opts.effort === "mid" ? "high" : opts.effort,
      engram_hash: artifact(ninfer.engramPath, "Engram artifact"),
      loop_adapter_hash: adapter ? artifact(ninfer.loopAdapterPath, "loop adapter") : "none",
      loop_passes: adapter ? ninfer.loopPasses ?? null : 1,
      loop_cd_omega: adapter ? ninfer.loopCdOmega ?? null : null,
      loop_cd_ref: adapter ? ninfer.loopCdRef ?? "adapter-default" : "none",
      loop_kv: adapter ? ninfer.loopKv ?? "adapter-default" : "none",
    };
  }

  const extras = extraArgsToArgv(llama.extraArgs || "");
  const args = [...managedModelServerArgs(opts.modelPath, llama, extras), ...chatTemplateServerArgs(llama, extras), ...extras];
  const budget = flag(args, "--reasoning-budget");
  const template = flag(args, "--chat-template-file");
  const projection = flag(args, "--mmproj") ?? (llama.visionMmproj === false ? undefined :
    resolveMmprojForModel(opts.modelPath, { configuredMmproj: llama.mmprojPath, modelsDir: llamaModelsDir(llama) }));
  if (llamaManagedConfigDrift(llama)) unavailable.push("running llama.cpp launch differs from configuration");
  if (llama.visionMmproj !== false && llama.mmprojPath && !projection) unavailable.push("configured vision projector");
  if (llama.chatTemplateFile && !template && !flag(args, "--chat-template")) unavailable.push("configured chat template");
  return {
    ...common,
    invocation_hash: digest({
      args, endpoint, port: llama.port, gpu: llama.gpuLayers, threads: llama.threads,
      moe: llama.cpuMoeLayers, kvOffload: llama.kvOffload, preserveThinking: llama.preserveThinking,
    }),
    vision_projector_hash: projection ? artifact(projection, "vision projector") : "none",
    template_file_hash: template ? artifact(template, "chat template") :
      flag(args, "--chat-template") ? "inline:" + digest(flag(args, "--chat-template")) : "embedded:" + opts.modelHash,
    cache_format: "K=" + (flag(args, "--cache-type-k", "-ctk") || "runtime-default") +
      ",V=" + (flag(args, "--cache-type-v", "-ctv") || "runtime-default"),
    reasoning_budget_tokens: budget && /^-?\d+$/.test(budget) ? Number(budget) : null,
    request_effort: opts.effort,
  };
}

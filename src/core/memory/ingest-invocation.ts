import * as fs from "fs";
import * as path from "path";
import type { Provider, ChatResult } from "../providers/types";
import { estimateMessageEnvelopeTokens, resolveContextBudget } from "../context/request-budget";
import { inventoryHash, atomicIngestJson } from "./ingest-inventory";
import { saveIngestJob, type IngestJob } from "./ingest-job";
import { withProviderIncidents } from "../providers/incident-provider";
import { captureIncident } from "../kernel/incidents";
import { invokeIngestPhase } from "./ingest-stream";

export function semanticResponseState(result: ChatResult): "usable" | "output-exhausted" | "empty" {
  if (result.text.trim() || result.toolCalls.length) return "usable";
  const raw = result.raw as { choices?: Array<{ finish_reason?: string }>; stop_reason?: string; status?: string } | undefined;
  const nativeLength = raw?.choices?.some(item => item.finish_reason === "length") || raw?.stop_reason === "max_tokens" || raw?.status === "incomplete";
  const allowance = result.requestReceipt?.outputReserveTokens;
  const reportedExhaustion = allowance != null && result.usage.completion >= allowance;
  return nativeLength || reportedExhaustion ? "output-exhausted" : "empty";
}

/** Common phase invoker for source analysis and fresh receiver/judge calls.
 * Only empty, tool-free output can receive one capacity-aware retry. A failed
 * transport is not a semantic audit failure and cannot create a success receipt. */
export function createIngestInvocationProvider(opts: {
  provider: Provider; root: string; job: IngestJob; signal?: AbortSignal;
  checkControl: () => void; onResponse?: (text: string | undefined) => void;
  onProgress?: (message: string) => void;
  onStream?: (event: import("../providers/types").StreamEvent) => void;
}): Provider {
  const { job, root } = opts;
  const provider = withProviderIncidents(opts.provider, root, job.runId);
  const runtime = provider.capabilities().runtimeFingerprint || provider.name;
  return {
    name: provider.name, capabilities: () => provider.capabilities(), estimateTokens: value => provider.estimateTokens(value),
    chat: async (messages, tools, options) => {
      opts.onResponse?.(undefined);
      opts.checkControl();
      const responseDir = path.join(root, ".clasp", "runs", job.runId, "ingest-responses");
      const requested = options?.maxTokens ?? 4000;
      const semanticMessages = messages.map((message) => ({ role: message.role, content: message.content }));
      const requestHash = inventoryHash(JSON.stringify({
        jobId: job.id,
        runtime,
        phase: job.phase,
        implementation: "ingest-phase-v1",
        sourceDigest: inventoryHash(JSON.stringify(semanticMessages)),
        reasoning: options?.reasoning,
        maxTokens: requested,
      }));
      const baseFile = path.join(responseDir, `request-${requestHash}.json`);
      let responseFile = baseFile;
      if (job.retryGeneration && fs.existsSync(baseFile)) {
        const original = JSON.parse(fs.readFileSync(baseFile, "utf8"));
        if (job.failedResponseHashes?.includes(inventoryHash(String(original.result?.text || "")))) {
          responseFile = path.join(responseDir, `request-${requestHash}-retry-${job.retryGeneration}.json`);
        }
      }
      const remaining = () => (job.budgetAtStart ?? -1) < 0 ? Infinity : job.budgetAtStart! - (job.budgetTokensUsed || 0);
      const phase = String(job.phase || "unknown");
      const reserveEntry = job.reasoningOutputReserve?.[runtime];
      const phaseReserve = reserveEntry && typeof reserveEntry === "object" ? reserveEntry[phase] || 0 : 0;
      let desired = requested + (options?.reasoning?.level === "off" ? 0 : phaseReserve);
      for (let attempt = 0; attempt < 2; attempt++) {
        opts.checkControl();
        const file = attempt ? responseFile.replace(/\.json$/, "-continuation.json") : responseFile;
        let result: ChatResult;
        if (fs.existsSync(file)) {
          const cached = JSON.parse(fs.readFileSync(file, "utf8"));
          if (cached.schemaVersion !== 1 || cached.requestHash !== requestHash || typeof cached.result?.text !== "string" || !Array.isArray(cached.result?.toolCalls)) throw new Error("ingest phase cache needs repair; retained response was not replaced");
          result = cached.result;
        } else {
          const allocation = resolveContextBudget({ provider, tools,
            currentMessageTokens: estimateMessageEnvelopeTokens(messages, value => provider.estimateTokens(value), provider.name), requestedOutputTokens: desired });
          if (allocation.currentMessageTokens > allocation.messageLimitTokens || allocation.outputReserveTokens <= 0) {
            throw new Error("semantic section/group exceeds the provider context; partition the retained source before retrying");
          }
          const input = allocation.currentMessageTokens + allocation.toolSchemaTokens;
          if (input + allocation.outputReserveTokens > remaining()) {
            job.status = "paused"; saveIngestJob(root, job);
            throw new Error(`ingest token budget reached before ${attempt ? "the output-capacity retry" : "the next semantic pass"}; retained work can resume with a larger budget`);
          }
          try {
            result = await invokeIngestPhase(provider, messages, tools, { ...options, maxTokens: allocation.outputReserveTokens, signal: opts.signal }, file, {
              check: opts.checkControl, progress: opts.onProgress, stream: opts.onStream,
              interrupted: chars => {
                const used = input + Math.ceil(chars / 3);
                job.budgetTokensUsed = (job.budgetTokensUsed || 0) + used;
                job.lifetimeTokensUsed = (job.lifetimeTokensUsed || 0) + used;
                job.estimatedTokensUsed = job.lifetimeTokensUsed;
                saveIngestJob(root, job);
              },
            });
          } catch (error) {
            // The internal idle watchdog aborts its transport, but is not a
            // user cancellation. Capture it even though that transport skips
            // recording cancelled calls and the outer tool returns a checkpoint.
            if (!opts.signal?.aborted) captureIncident(root, { runId: job.runId, operation: `ingest:${job.phase}`, runtimeFingerprint: runtime,
              input: { tools, messages }, error: error instanceof Error ? error.message : String(error), scope: "framework" });
            throw error;
          }
          const used = (result.usage?.prompt ?? input) + (result.usage?.completion ?? provider.estimateTokens(result.text));
          job.budgetTokensUsed = (job.budgetTokensUsed || 0) + used;
          job.lifetimeTokensUsed = (job.lifetimeTokensUsed || 0) + used;
          job.estimatedTokensUsed = job.lifetimeTokensUsed;
          // All ordered provider fields stay intact; receipts contain diagnostics,
          // not invented reasoning or a claim that empty output was inspected.
          atomicIngestJson(file, { schemaVersion: 1, requestHash, phase: job.phase, responseState: semanticResponseState(result), result });
          saveIngestJob(root, job);
        }
        opts.onResponse?.(result.text);
        opts.checkControl();
        const reasoning = result.usage?.reasoning || 0;
        if (reasoning > 0) {
          job.reasoningOutputReserve ||= {};
          const prior = job.reasoningOutputReserve[runtime];
          const byPhase = prior && typeof prior === "object" ? prior : {};
          byPhase[phase] = Math.max(byPhase[phase] || 0, Math.ceil(reasoning * 1.25));
          job.reasoningOutputReserve[runtime] = byPhase;
        }
        const state = semanticResponseState(result);
        if (state === "usable") { saveIngestJob(root, job); return result; }
        const previousLimit = result.requestReceipt?.outputReserveTokens || requested;
        const nextDesired = Math.max(previousLimit * 2, requested + Math.ceil(Math.max(reasoning, result.usage?.completion || 0) * 2));
        const possible = resolveContextBudget({ provider, tools,
          currentMessageTokens: estimateMessageEnvelopeTokens(messages, value => provider.estimateTokens(value), provider.name), requestedOutputTokens: nextDesired });
        if (attempt || tools.length || state !== "output-exhausted" || possible.outputReserveTokens <= previousLimit || possible.currentMessageTokens > possible.messageLimitTokens) {
          captureIncident(root, { runId: job.runId, operation: `provider:${provider.name}`, runtimeFingerprint: runtime,
            input: { phase: job.phase }, scope: "framework", error: `No usable semantic output: ${state}; allowance=${previousLimit}; reasoning=${reasoning}; no capsule audit performed` });
          job.failedResponseHashes = [...new Set([...(job.failedResponseHashes || []), inventoryHash(result.text)])];
          saveIngestJob(root, job);
          throw new Error(`provider returned no usable semantic output (${state}; reasoning=${reasoning}, completion=${result.usage?.completion || 0}, allowance=${previousLimit}). No capsule audit was performed. Adjust reasoning/output capacity or provider, then Retry gap; retained source evidence is intact.`);
        }
        desired = nextDesired;
        job.nextAction = `retry the current ${job.phase} response once with output allowance ${possible.outputReserveTokens}; reasoning level unchanged`;
        opts.onProgress?.(job.nextAction);
        saveIngestJob(root, job);
      }
      throw new Error("semantic response checkpoint");
    },
  };
}

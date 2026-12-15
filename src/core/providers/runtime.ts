import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import type { ProviderConfig } from "../config";
import { resolveContextBudget, estimateMessageEnvelopeTokens } from "../context/request-budget";
import { claspHome } from "../paths";
import { readBuildProvenance } from "../kernel/build-provenance";
import { fitRequestImages } from "../media/image-resize";
import type {
  ChatMessage,
  ChatOpts,
  ChatResult,
  Provider,
  ProviderRequestReceipt,
  RuntimeCapabilityFact,
  ToolSpec,
} from "./types";
import { describeConstraint, type StructuredConstraintReport } from "./structured";

const FACT_RANK: Record<RuntimeCapabilityFact<unknown>["source"], number> = {
  runtime: 4,
  "model-descriptor": 3,
  user: 2,
  fallback: 1,
};

export type RuntimeFactKey = "contextWindow" | "maxOutputTokens" | "vision" | "nativeTools";
export type RuntimeFactMap = NonNullable<ReturnType<Provider["capabilities"]>["facts"]>;

export function mergeCapabilityFact<T>(
  current: RuntimeCapabilityFact<T> | undefined,
  incoming: RuntimeCapabilityFact<T>,
): RuntimeCapabilityFact<T> {
  if (!current) return { ...incoming };
  if (FACT_RANK[incoming.source] > FACT_RANK[current.source]) return { ...incoming };
  if (FACT_RANK[incoming.source] < FACT_RANK[current.source]) return current;
  if (incoming.observedAt && current.observedAt && incoming.observedAt < current.observedAt) return current;
  return { ...incoming };
}

export function mergeCapabilityFacts(base: Partial<RuntimeFactMap>, overlay: Partial<RuntimeFactMap>): RuntimeFactMap {
  const keys: RuntimeFactKey[] = ["contextWindow", "maxOutputTokens", "vision", "nativeTools"];
  const out = {} as RuntimeFactMap;
  for (const key of keys) {
    const current = base[key] as RuntimeCapabilityFact<never> | undefined;
    const incoming = overlay[key] as RuntimeCapabilityFact<never> | undefined;
    if (!incoming && !current) continue;
    (out as Record<string, RuntimeCapabilityFact<unknown>>)[key] = incoming && current
      ? mergeCapabilityFact(current, incoming)
      : incoming || current!;
  }
  return out;
}

export function computeRuntimeIdentities(input: {
  provider: string;
  endpoint: string;
  model?: string;
  adapter?: number;
  providerSourceHash: string;
  sourceHash: string;
  local?: unknown;
}): { runtimeIdentity: string; buildIdentity: string } {
  const runtimeIdentity = createHash("sha256").update(JSON.stringify({
    provider: input.provider,
    endpoint: input.endpoint,
    model: input.model,
    adapter: input.adapter ?? 2,
    providerSourceHash: input.providerSourceHash,
    local: input.local,
  })).digest("hex");
  return { runtimeIdentity, buildIdentity: input.sourceHash };
}

function factsFile(runtimeIdentity: string): string {
  return path.join(claspHome(), "runtime-facts", `${runtimeIdentity}.json`);
}

function loadObservedFacts(runtimeIdentity: string): Partial<RuntimeFactMap> {
  try {
    return JSON.parse(fs.readFileSync(factsFile(runtimeIdentity), "utf8")) as Partial<RuntimeFactMap>;
  } catch {
    return {};
  }
}

function saveObservedFacts(runtimeIdentity: string, facts: RuntimeFactMap): void {
  const file = factsFile(runtimeIdentity);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const runtimeOnly = Object.fromEntries(
    Object.entries(facts).filter(([, fact]) => fact?.source === "runtime"),
  );
  fs.writeFileSync(file, JSON.stringify(runtimeOnly, null, 2));
}

function messageHasImage(messages: ChatMessage[]): boolean {
  return messages.some((message) => (message.role === "user" || message.role === "tool") && (
    (message.attachments || []).length > 0 ||
    (message.parts || []).some((part) => part.type === "image")),
  );
}

function observeFromError(error: string, now: string): Partial<RuntimeFactMap> {
  const facts: Partial<RuntimeFactMap> = {};
  // An invalid image, corrupt encoding or excessive image size says nothing
  // about the model's actual capability. Only persist explicit denials.
  if (/\b(?:model|endpoint|deployment)\b.{0,80}\b(?:does not support|doesn't support|cannot accept)\s+(?:image inputs?|images|vision|multimodal inputs?)\b/i.test(error) &&
      !/\b(?:size|format|codec|encoding|resolution|dimensions?|limit|bytes|aspect ratio)\b/i.test(error)) {
    facts.vision = { value: false, knowledge: "verified", source: "runtime", observedAt: now };
  }
  if (/tool|function.calling/i.test(error) && /unsupported|not support|cannot.*(?:tool|function)/i.test(error)) {
    facts.nativeTools = { value: false, knowledge: "verified", source: "runtime", observedAt: now };
  }
  const context = /(?:context|maximum context|token limit|context window)[^\d]{0,24}(\d{3,})/i.exec(error);
  if (context) {
    facts.contextWindow = { value: Number(context[1]), knowledge: "verified", source: "runtime", observedAt: now };
  }
  return facts;
}

/** Request guards are shared by every factory-created provider, including
 * auxiliary ingest/reconstruction callers that do not enter the agent loop. */
export function withRuntimeContract(raw: Provider, config: ProviderConfig, local?: unknown): Provider {
  const caps = raw.capabilities();
  let sourceHash = "unavailable";
  let providerSourceHash = "unavailable";
  try {
    const provenance = readBuildProvenance();
    sourceHash = provenance?.sourceHash || sourceHash;
    providerSourceHash = provenance?.providerSourceHash || providerSourceHash;
  } catch { /* self_validate reports provenance damage; normal work remains usable */ }
  let endpoint = "provider-default";
  try { const url = new URL(config.baseUrl || ""); endpoint = url.origin + url.pathname; } catch { /* default */ }
  const localSlice = local && typeof local === "object" ? Object.fromEntries(
    Object.entries(local).filter(([key]) => /^(modelPath|mmprojPath|contextSize|thinking|chatTemplate|chatTemplateKwargs|version)$/.test(key)),
  ) : undefined;
  const identities = computeRuntimeIdentities({
    provider: raw.name,
    endpoint,
    model: config.model,
    adapter: 3,
    providerSourceHash,
    sourceHash,
    local: localSlice,
  });
  const runtimeFingerprint = identities.runtimeIdentity;
  const declared: Partial<RuntimeFactMap> = {
    contextWindow: {
      value: caps.contextWindow,
      knowledge: "declared",
      source: config.contextWindow ? "user" : "fallback",
    },
    maxOutputTokens: {
      value: caps.maxOutputTokens,
      knowledge: caps.maxOutputTokens != null ? "declared" : "unknown",
      source: "fallback",
    },
    vision: {
      value: caps.vision,
      knowledge: "declared",
      source: config.vision !== undefined ? "user" : "fallback",
    },
    nativeTools: {
      value: caps.nativeTools,
      knowledge: "declared",
      source: "fallback",
    },
  };
  const adapterFacts = caps.facts || {};
  let facts = mergeCapabilityFacts(mergeCapabilityFacts(declared, adapterFacts), loadObservedFacts(runtimeFingerprint));

  const managedQwen = raw.name === "llamacpp" &&
    /(?:^|[\\/_. -])qwen[-_. ]?4(?:[\\/_. -]|$)/i.test(String(localSlice?.modelPath || config.model));
  const capabilities = () => ({
    ...raw.capabilities(),
    ...(managedQwen ? {mergedGrid:true} : {}),
    runtimeFingerprint,
    runtimeIdentity: identities.runtimeIdentity,
    buildIdentity: identities.buildIdentity,
    facts,
  });

  let last: ProviderRequestReceipt | undefined;
  const guard = (messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts) => {
    const inputTokens = estimateMessageEnvelopeTokens(messages, raw.estimateTokens.bind(raw), raw.name);
    const budget = resolveContextBudget({ provider: raw, tools, currentMessageTokens: inputTokens,
      requestedOutputTokens: opts?.maxTokens, outputLimitRecovery: opts?.outputLimitRecovery });
    last = {
      schemaVersion: 1, id: createHash("sha256").update(`${runtimeFingerprint}:${Date.now()}:${Math.random()}`).digest("hex"),
      runtimeFingerprint, provider: raw.name, adapterSchemaVersion: 3,
      estimatedInputTokens: inputTokens, outputReserveTokens: budget.outputReserveTokens,
      toolSchemaTokens: budget.toolSchemaTokens, contextWindow: budget.modelContextTokens,
      safetyMarginTokens: budget.safetyMarginTokens,
      toolNames: tools.map(tool => tool.name),
      status: inputTokens > budget.messageLimitTokens || budget.outputReserveTokens <= 0 ? "checkpoint" : "prepared",
      assumptions: ["Input tokens conservatively estimated including ordered/opaque content; runtime model limits are declared, not probed."],
    };
    opts?.onRequestReceipt?.(last);
    if (last.status === "checkpoint") throw new Error(`Request budget checkpoint: ${inputTokens} estimated input tokens exceed the available ${budget.messageLimitTokens}; preserve evidence and compact or split the current work before retrying.`);
    return { receipt: last, opts: { ...opts, maxTokens: budget.outputReserveTokens } };
  };

  const recordSuccess = (messages: ChatMessage[], tools: ToolSpec[], result: ChatResult) => {
    const now = new Date().toISOString();
    const observed: Partial<RuntimeFactMap> = {};
    if (raw.capabilities().vision && facts.vision?.value !== false && messageHasImage(messages) &&
        !(facts.vision?.knowledge === "verified" && facts.vision.value === true)) {
      observed.vision = { value: true, knowledge: "verified", source: "runtime", observedAt: now };
    }
    if (tools.length && result.toolCalls.some(call =>
      !call.argumentError && (result.toolTransport === "native" || call.meta?.toolTransport === "native"),
    ) && !(facts.nativeTools?.knowledge === "verified" && facts.nativeTools.value === true)) {
      observed.nativeTools = { value: true, knowledge: "verified", source: "runtime", observedAt: now };
    }
    if (Object.keys(observed).length) {
      facts = mergeCapabilityFacts(facts, observed);
      saveObservedFacts(runtimeFingerprint, facts);
    }
  };

  const recordFailure = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const observed = observeFromError(message, new Date().toISOString());
    if (Object.keys(observed).length) {
      facts = mergeCapabilityFacts(facts, observed);
      saveObservedFacts(runtimeFingerprint, facts);
    }
  };

  /**
   * The receipt is where a run says what it actually sent. A constrained reply
   * (strict tool schemas, a JSON envelope) is a claim about the request body, so
   * the adapter's own report — which fields it placed, or why it placed none —
   * belongs here rather than in a hopeful log line. Written after the call
   * because only the adapter knows whether the field survived into the body.
   */
  const noteStructured = (receipt: ProviderRequestReceipt, report: StructuredConstraintReport | undefined) => {
    if (!report) return;
    const line = `Structured output: ${describeConstraint(report)}`;
    if (!receipt.assumptions.includes(line)) receipt.assumptions.push(line);
  };

  const attachReceipt = (result: ChatResult, receipt: ProviderRequestReceipt): ChatResult => {
    noteStructured(receipt, (result as { structured?: StructuredConstraintReport }).structured);
    return { ...result, requestReceipt: receipt };
  };

  return Object.assign(Object.create(raw) as Provider, {
    name: raw.name, capabilities,
    estimateTokens: (text: string) => raw.estimateTokens(text),
    ...(raw.listModels ? { listModels: (signal?: AbortSignal) => raw.listModels!(signal) } : {}),
    ...(raw.resolveReasoning ? { resolveReasoning: raw.resolveReasoning.bind(raw) } : {}),
    lastRequestReceipt: () => last,
    async chat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts) {
      if (messageHasImage(messages)) messages = await fitRequestImages(messages, {name:raw.name,capabilities}, opts?.signal);
      const request = guard(messages, tools, opts);
      try {
        const result = await raw.chat(messages, tools, request.opts);
        recordSuccess(messages, tools, result);
        return attachReceipt(result, request.receipt);
      } catch (error) {
        recordFailure(error);
        throw error;
      }
    },
    ...(raw.streamChat ? {
      async *streamChat(messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts) {
        if (messageHasImage(messages)) messages = await fitRequestImages(messages, {name:raw.name,capabilities}, opts?.signal);
        const request = guard(messages, tools, opts);
        try {
          for await (const event of raw.streamChat!(messages, tools, request.opts)) {
            if (event.type === "result") {
              recordSuccess(messages, tools, event.result);
              yield { ...event, result: attachReceipt(event.result, request.receipt) };
            } else yield event;
          }
        } catch (error) {
          recordFailure(error);
          throw error;
        }
      },
    } : {}),
  });
}

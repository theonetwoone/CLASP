import type { Provider } from "./types";
import { captureIncident, frameworkIncidentIndex } from "../kernel/incidents";

/** Run-scoped adapter, not provider-global mutable context. No history/prompt
 * injection and no provider call is needed to record a transport failure. */
export function withProviderIncidents(provider: Provider, root: string, runId: string): Provider {
  const runtimeFingerprint = typeof provider.capabilities === "function"
    ? provider.capabilities().runtimeIdentity || provider.capabilities().runtimeFingerprint || `unknown:${provider.name}`
    : `unknown:${provider.name}`;
  const operation = `provider:${provider.name}`;
  const failed = (error: unknown, input: unknown) => captureIncident(root, { runId, operation, runtimeFingerprint, input,
    error: error instanceof Error ? error.message : String(error), scope: "framework", adapterVersion: "2" });
  const succeeded = () => {
    try {
      const index = frameworkIncidentIndex();
      for (const item of index.matching(operation, runtimeFingerprint)) {
        if (item.match === "confirmed") index.observeAttempt(item.record.id, runId, { operation, transportSucceeded: true, evidenceRefs: [] });
      }
    }
    catch (error) { console.warn("[CLASP incidents]", String(error)); }
  };
  return { ...provider, name: provider.name,
    capabilities: typeof provider.capabilities === "function" ? () => provider.capabilities() : () => ({
      streaming: false, nativeTools: true, vision: false, contextWindow: 128_000, maxOutputTokens: 32_000,
      reasoning: "none" as const, samplingWhileThinking: true,
    }),
    estimateTokens: text => typeof provider.estimateTokens === "function" ? provider.estimateTokens(text) : Math.ceil(String(text || "").length / 4),
    resolveReasoning: provider.resolveReasoning?.bind(provider), lastRequestReceipt: provider.lastRequestReceipt?.bind(provider),
    async chat(messages, tools, options) {
      try { const result = await provider.chat(messages, tools, options); succeeded(); return result; }
      catch (error) { if (!options?.signal?.aborted) failed(error, { tools, messages }); throw error; }
    },
    ...(provider.streamChat ? { async *streamChat(messages, tools, options) {
      try { for await (const event of provider.streamChat!(messages, tools, options)) { if (event.type === "result") succeeded(); yield event; } }
      catch (error) { if (!options?.signal?.aborted) failed(error, { tools, messages }); throw error; }
    } } as Pick<Provider, "streamChat"> : {}),
  };
}

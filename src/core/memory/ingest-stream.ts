import * as fs from "fs";
import * as path from "path";
import type { Provider, ChatMessage, ToolSpec, ChatOpts, ChatResult, StreamEvent } from "../providers/types";

/** Long semantic responses use inactivity rather than a short wall deadline.
 * Only native returned deltas are displayed/retained. Partial streams are
 * evidence of an interrupted call, never a reusable completed phase. */
export async function invokeIngestPhase(provider: Provider, messages: ChatMessage[], tools: ToolSpec[], options: ChatOpts, file: string,
  callbacks: { check: () => void; progress?: (message: string) => void; stream?: (event: StreamEvent) => void;
    interrupted?: (outputChars: number) => void }): Promise<ChatResult> {
  if (!provider.streamChat || !provider.capabilities().streaming || tools.length) return provider.chat(messages, tools, options);
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const idleMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 180000;
  let idle: NodeJS.Timeout | undefined;
  const reset = () => { clearTimeout(idle); idle = setTimeout(() => controller.abort(new Error(`ingest provider idle for ${idleMs}ms; retained partial stream is not replayable`)), idleMs); idle.unref(); };
  const hard = setTimeout(() => controller.abort(new Error("ingest semantic pass reached the 15-minute safety deadline; retained partial stream")), 900000); hard.unref();
  const partial = file.replace(/\.json$/, "-partial.jsonl");
  fs.mkdirSync(path.dirname(partial), { recursive: true });
  let outputChars = 0, lastProgress = 0, result: ChatResult | undefined;
  reset();
  try {
    for await (const event of provider.streamChat(messages, tools, { ...options, signal: controller.signal, timeoutMs: 0 })) {
      callbacks.check(); reset();
      if (event.type === "result") result = event.result;
      else if (event.type === "keepalive") {
        fs.appendFileSync(partial, `${JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), event })}\n`);
        callbacks.stream?.(event);
      } else if (event.type === "token" || event.type === "reasoning") {
        outputChars += event.text.length;
        fs.appendFileSync(partial, `${JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), event })}\n`);
        callbacks.stream?.(event);
        if (Date.now() - lastProgress > 3000) { lastProgress = Date.now(); callbacks.progress?.(`source model responding · ${outputChars} returned characters · ${event.type === "reasoning" ? "provider reasoning" : "source-note output"}`); }
      }
    }
    if (!result) throw new Error("ingest stream ended without a complete provider result; partial output retained, no source audit claimed");
    return result;
  } catch (error) {
    callbacks.interrupted?.(outputChars);
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(idle); clearTimeout(hard); options.signal?.removeEventListener("abort", abort);
  }
}

import { randomUUID } from "node:crypto";
import type { ChatResult, StreamEvent } from "./types";

const fmt = (n: number) => n.toLocaleString("en-US");
const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1) + "s";
const count = (n: unknown, limit = 1e9): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= limit;
const rate = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0 && n < 1e7;
const label = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 60);

export interface ClaspedStats {
  phase: string;
  finished: boolean;
  prompt: number;
  completion: number;
  decodeTps?: number;
  source?: "worker" | "stream";
  firstMs?: number;
  elapsedMs: number;
  cached?: number;
  draft?: number;
  accepted?: number;
}

/** One stream, one progress row. Measurements never enter the prompt or the
 * tool dispatcher. An older sidecar can still report stream and response data. */
export class ClaspedProgress {
  private start = Date.now();
  private first?: number;
  private last = 0;
  private ended = false;
  private phase = "";
  private detail = "";
  private chars = 0;
  private reason = 0;
  private arguments = 0;
  private nativeRate?: number;
  private sampledRate?: number;
  private measuredAt = 0;
  private lastDelta = 0;
  private input = 0;
  private output = 0;
  private processed = 0;
  private reuse?: number;
  private draft?: number;
  private accepted?: number;
  private pending?: AbortController;
  private tick?: NodeJS.Timeout;
  private snapshot = "";
  private workerPhase = "";
  private validUntil = 0;
  private plan = "";
  private request = "";
  #poll?: () => Promise<void>;

  constructor(private readonly model: string, private readonly emit: (message: string, stats: ClaspedStats) => void) {}

  /** A retry gets a fresh correlation ID. Never follow redirects with credentials. */
  headers(base: string, headers: Record<string,string>): Record<string,string> {
    if (this.ended || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(base)) return headers;
    this.pending?.abort();
    const id = this.request = randomUUID();
    this.validUntil = 0;
    this.nativeRate = this.reuse = this.sampledRate = this.draft = this.accepted = undefined;
    this.input = this.output = this.processed = this.measuredAt = 0;
    this.first = undefined;
    this.lastDelta = 0;
    this.phase = this.plan = this.snapshot = this.workerPhase = "";
    this.chars = this.reason = this.arguments = 0;
    const tagged = { ...headers, "X-Clasp-Request": id };
    this.#poll = async () => {
      if (this.pending || this.ended) return;
      const abort = this.pending = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 850);
      try {
        const res = await fetch(base.slice(0, -3) + "/progress", {
          method: "GET", headers: tagged, signal: abort.signal, redirect: "error",
        });
        if (this.ended || this.request !== id) { await res.body?.cancel(); return; }
        if (res.status === 404 || res.status === 401) this.#poll = undefined;
        if (res.status !== 200 || Number(res.headers.get("content-length")) > 4096) {
          await res.body?.cancel();
          return;
        }
        const data = await res.json();
        if (!this.ended && this.request === id) this.update(data);
      } catch { /* a missing or busy diagnostics endpoint must never block generation */ }
      finally { clearTimeout(timeout); if (this.pending === abort) this.pending = undefined; }
    };
    return tagged;
  }

  begin(tools: number, images: number, thinking: boolean) {
    this.detail = tools + (tools === 1 ? " tool" : " tools") + (images ? " · " + images + (images === 1 ? " image" : " images") : "") + (thinking ? " · thinking on" : "");
    this.publish();
    this.tick = setInterval(() => {
      if (this.ended) return;
      void this.#poll?.();
      if (Date.now() - this.last >= 700) this.publish();
    }, 1000);
    this.tick.unref?.();
  }

  private update(raw: unknown) {
    if (!raw || typeof raw !== "object") return;
    const d = raw as Record<string, unknown>;
    const phase = new Map([
      ["loading","Loading model"], ["encoding","Encoding images"], ["processing","Processing request"],
      ["prefill","Reading input"], ["generating","Generating"],
    ]).get(String(d.phase));
    if (!phase) return;
    const plan: string[] = [];
    if (count(d.depth, 8)) plan.push("T" + d.depth);
    if (count(d.expert_cache_mib, 131072)) plan.push(fmt(d.expert_cache_mib) + " MiB expert budget");
    if (d.experts === "disk") plan.push("disk experts");
    this.plan = plan.join(" · ");
    this.workerPhase = phase;
    this.validUntil = Date.now() + 2200;
    this.snapshot = "";
    this.sampledRate = undefined;
    if (typeof d.age_ms === "number" && d.age_ms >= 0 && d.age_ms <= 7000) {
      this.validUntil = Math.min(this.validUntil, Date.now() + 7000 - d.age_ms);
      if (count(d.prompt_tokens)) this.input = d.prompt_tokens;
      if (count(d.completion_tokens)) this.output = Math.max(this.output, d.completion_tokens);
      if (count(d.processed_tokens)) this.processed = Math.max(this.processed, d.processed_tokens);
      if (count(d.cache_n)) this.reuse = d.cache_n;
      if (rate(d.decode_tps)) this.sampledRate = d.decode_tps;
      else if (!this.first && rate(d.prefill_tps)) this.snapshot = fmt(Math.round(d.prefill_tps)) + " tok/s input";
    }
  }

  prefill(raw: unknown) {
    if (!raw || typeof raw !== "object" || this.first != null) return;
    const d = raw as Record<string,unknown>;
    if (!count(d.total)) return;
    const initial = !this.input;
    this.input = d.total;
    if (count(d.processed)) this.processed = Math.max(this.processed, d.processed);
    if (count(d.cache)) this.reuse = d.cache;
    this.workerPhase = "Reading input";
    this.validUntil = Date.now() + 2200;
    if (initial || Date.now() - this.last >= 700) this.publish();
  }

  timing(raw: unknown) {
    if (!raw || typeof raw !== "object") return;
    const t = raw as Record<string, unknown>;
    if (rate(t.predicted_per_second)) {
      this.nativeRate = t.predicted_per_second;
      this.measuredAt = Date.now();
    }
    if (count(t.cache_n)) this.reuse = t.cache_n;
    if (count(t.draft_n) && (count(t.draft_n_accepted) || t.draft_n_accepted === 0) && t.draft_n_accepted <= t.draft_n) {
      this.draft = t.draft_n;
      this.accepted = t.draft_n_accepted;
    }
    if ((count(t.prompt_n) || t.prompt_n === 0) && (count(t.cache_n) || t.cache_n === 0))
      this.input = t.prompt_n + t.cache_n;
    if (count(t.predicted_n)) {
      const now = Date.now();
      const firstSample = !this.output;
      this.output = t.predicted_n;
      // Metadata from the generator continues while a tool's JSON is buffered.
      if (this.first == null && typeof t.predicted_ms === "number" && t.predicted_ms >= 0 && t.predicted_ms <= now - this.start)
        this.first = now - t.predicted_ms;
      if (!this.phase || (this.lastDelta && now - this.lastDelta > 1400)) {
        this.phase = "";
        this.workerPhase = "Generating";
        this.validUntil = now + 2200;
      }
      if (firstSample || now - this.last >= 440) this.publish();
    }
  }

  private send(bits: string[], finished: boolean, usage?: ChatResult["usage"]) {
    const now = Date.now();
    const completion = usage?.completion || this.output;
    const prompt = usage?.prompt || this.input;
    const worker = (finished || now - this.measuredAt < 7000) && (!completion || completion >= 8)
      ? this.nativeRate : undefined;
    const measured = worker ?? (!finished && now < this.validUntil ? this.sampledRate : undefined);
    // Fallback measures delivery after first output. Never count characters or SSE packets as tokens.
    const elapsed = this.first == null ? 0 : now - this.first;
    const delivery = finished && usage && completion >= 8 && elapsed >= 250
      ? (completion - 1) * 1000 / elapsed : undefined;
    const decodeTps = measured ?? delivery;
    if (decodeTps) bits.splice(2, 0, decodeTps.toFixed(1) + " tok/s " + (measured ? "decode" : "delivered"));
    this.emit(bits.join(" · "), {
      phase: bits[0], finished, prompt, completion, decodeTps,
      source: measured ? "worker" : delivery ? "stream" : undefined,
      firstMs: this.first == null ? undefined : Math.round(this.first - this.start),
      elapsedMs: now - this.start, cached: usage?.cacheHit ?? this.reuse, draft: this.draft, accepted: this.accepted,
    });
  }

  observe(event: StreamEvent) {
    if (this.ended || event.type === "keepalive" || event.type === "result") return;
    let phase: string;
    if (event.type === "tool_progress") {
      this.arguments = event.argumentCharacters;
      phase = "Preparing " + (label(event.name) || "tool call");
    } else if (event.type === "reasoning") {
      if (!event.text) return;
      this.reason += event.text.length;
      phase = "Thinking";
    } else {
      if (!event.text) return;
      this.chars += event.text.length;
      phase = "Writing";
    }
    const now = Date.now();
    const first = this.first == null;
    this.lastDelta = now;
    this.first ??= now;
    const changed = phase !== this.phase;
    this.phase = phase;
    if (first || changed || now - this.last >= 950) this.publish();
  }

  private publish() {
    const now = this.last = Date.now();
    const fresh = now < this.validUntil;
    const phase = this.phase || (this.output && "Generating") || (fresh && this.workerPhase) || "Awaiting output";
    const bits = [phase, seconds(now - this.start)];
    if (fresh && this.snapshot && !(this.first && this.snapshot.endsWith("input"))) bits.push(this.snapshot);
    if (!this.phase && this.input && !this.output) {
      bits.push((this.processed ? fmt(Math.min(this.processed, this.input)) + " / " : "") + fmt(this.input) + " input tokens");
    }
    if (this.output) bits.push(fmt(this.output) + " out");
    if (this.phase) {
      const n = this.phase === "Thinking" ? this.reason : this.phase === "Writing" ? this.chars : this.arguments;
      bits.push(fmt(n) + (this.phase.startsWith("Preparing") ? " argument chars" : " chars"));
      bits.push("first output " + seconds(this.first! - this.start));
    } else bits.push(this.detail);
    bits.push(label(this.model));
    if (this.plan) bits.push(this.plan);
    this.send(bits, false);
  }

  finish(final: ChatResult | null, cancelled: boolean, incomplete: boolean) {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.tick);
    this.#poll = undefined;
    this.pending?.abort();
    const elapsed = Date.now() - this.start;
    const bits = [cancelled ? "Cancelled" : !final ? "Stream interrupted" :
      incomplete ? "Incomplete output" : "Response received", seconds(elapsed)];
    if (final) {
      const u = final.usage;
      if (count(u.prompt)) bits.push(fmt(u.prompt) + " in");
      if (count(u.completion)) bits.push(fmt(u.completion) + " out");
      const hit = u.cacheHit ?? this.reuse;
      if (count(hit) && hit <= u.prompt) bits.push(fmt(hit) + " cached");
      if (this.first != null) bits.push("first output " + seconds(this.first - this.start));
      if (final.toolCalls.length) bits.push(final.toolCalls.length + (final.toolCalls.length === 1 ? " tool request" : " tool requests"));
    }
    bits.push(label(this.model));
    this.send(bits, true, final?.usage);
  }
}

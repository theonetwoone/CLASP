// Shared HTTP helpers for providers: JSON POST with timeout, transient retry
// with exponential backoff, and an SSE line iterator. Kept tiny so each
// provider module stays focused on its API's shape.

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    message?: string,
  ) {
    const boundedBody = body.length <= 16_000
      ? body
      : `${body.slice(0, 16_000)}\n… provider error truncated after 16000 characters`;
    super(message ?? `HTTP ${status}: ${boundedBody}`);
    this.name = "HttpError";
  }

  /** Transient statuses worth retrying; 4xx (except 429) fail fast. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

type LinkedTimeout = {
  signal: AbortSignal;
  dispose: () => void;
  /** Restart an idle window. No-op for one-shot (non-idle) timers. */
  poke: () => void;
};

/** Combine an optional caller signal with an optional hard timeout.
 *  timeoutMs <= 0 skips the timer (Cancel/AbortSignal only).
 *  idle:true = silence window; poke() on stream bytes so reasoning does not
 *  inherit leftover wait from TTFB or the previous message.
 *  Must call `dispose()` when the request finishes — otherwise listeners
 *  pile up on the run AbortSignal (MaxListenersExceededWarning). */
function linkTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  opts?: { idle?: boolean },
): LinkedTimeout {
  const ctrl = new AbortController();
  const useTimer = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const idle = opts?.idle === true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  };

  const arm = () => {
    if (!useTimer || disposed || ctrl.signal.aborted) return;
    clearTimer();
    timer = setTimeout(
      () =>
        ctrl.abort(
          new Error(
            idle
              ? `request timed out after ${timeoutMs}ms idle`
              : `request timed out after ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
    if (typeof timer.unref === "function") timer.unref();
  };

  arm();

  const onParentAbort = () => ctrl.abort(signal!.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort);
  }

  const onChildAbort = () => {
    clearTimer();
  };
  ctrl.signal.addEventListener("abort", onChildAbort);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimer();
    if (signal) signal.removeEventListener("abort", onParentAbort);
    ctrl.signal.removeEventListener("abort", onChildAbort);
  };

  const poke = () => {
    if (!idle) return;
    arm();
  };

  return { signal: ctrl.signal, dispose, poke };
}

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * undici's default `headersTimeout` is 300s. A local llama.cpp server can
 * spend far longer than that in prompt processing before it writes a single
 * response header — observed as `UND_ERR_HEADERS_TIMEOUT` 300s into a
 * 131k-context call, killing it while CLASP was still willing to wait.
 *
 * Raise the transport ceiling for loopback only. Cloud providers keep
 * undici's normal protection, and CLASP's own idle timer plus CANCEL remain
 * the authority for local runs, so a genuinely dead server is still caught.
 * When Node's dispatcher is not reachable yet (it is installed lazily on the
 * first fetch) the init passes through unchanged: a missing override must
 * degrade to today's behaviour, never to a broken request.
 */
const LOOPBACK_URL = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i;
const LOCAL_HEADERS_TIMEOUT_MS = 3_600_000;

let localDispatcher: unknown = null;
let localDispatcherBlocked = false;

function localDispatcherFor(url: string): unknown | undefined {
  if (!LOOPBACK_URL.test(url)) return undefined;
  if (localDispatcher) return localDispatcher;
  if (localDispatcherBlocked) return undefined;
  const symbol = Symbol.for("undici.globalDispatcher.1");
  const globalDispatcher = (globalThis as unknown as Record<symbol, unknown>)[symbol];
  const Agent = globalDispatcher
    ? (globalDispatcher as { constructor?: unknown }).constructor
    : undefined;
  if (typeof Agent !== "function") return undefined;
  try {
    localDispatcher = new (Agent as new (opts: Record<string, unknown>) => unknown)({
      headersTimeout: LOCAL_HEADERS_TIMEOUT_MS,
      // Generation can pause between SSE chunks; CLASP's idle timer owns that.
      bodyTimeout: 0,
    });
  } catch {
    localDispatcherBlocked = true;
    return undefined;
  }
  return localDispatcher;
}

/** Attach the loopback dispatcher when available; otherwise pass init through. */
function withLocalDispatcher(url: string, init: RequestInit): RequestInit {
  const dispatcher = localDispatcherFor(url);
  return dispatcher ? ({ ...init, dispatcher } as RequestInit) : init;
}

/** POST JSON and parse the JSON response. Throws HttpError on non-2xx. */
export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const linked = linkTimeout(signal, timeoutMs);
  let res: Response;
  try {
    try {
      res = await fetch(url, withLocalDispatcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: linked.signal,
      }));
    } catch (err) {
      if (linked.signal.aborted) throw abortTransportError(linked.signal.reason);
      throw toTransportError(err);
    }
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, text);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`provider returned non-JSON response: ${text.slice(0, 300)}`);
    }
  } finally {
    linked.dispose();
  }
}

/** GET JSON with the same cancellation, timeout, and error semantics as POST. */
export async function getJson(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const linked = linkTimeout(signal, timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(url, withLocalDispatcher(url, {
        method: "GET",
        headers: { accept: "application/json", ...headers },
        signal: linked.signal,
      }));
    } catch (err) {
      if (linked.signal.aborted) throw abortTransportError(linked.signal.reason);
      throw toTransportError(err);
    }
    const body = await res.text();
    if (!res.ok) throw new HttpError(res.status, body);
    try {
      return JSON.parse(body);
    } catch {
      throw new Error(`provider returned non-JSON response: ${body.slice(0, 300)}`);
    }
  } finally {
    linked.dispose();
  }
}

/** POST and iterate server-sent-event `data:` payloads as parsed JSON.
 *  Stops at the literal `[DONE]` sentinel or stream end.
 *  Timeout is idle-only: it does not run between messages, and each SSE
 *  chunk (reasoning, tokens, keep-alives) restarts the silence window. */
export async function* postSse(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  onDone?: () => void,
  paired?: (signal:AbortSignal)=>Promise<Response>,
): AsyncGenerator<unknown> {
  const linked = linkTimeout(signal, timeoutMs, { idle: true });
  try {
    let res: Response;
    try {
      res = paired ? await paired(linked.signal) : await fetch(url, withLocalDispatcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
        body: JSON.stringify(body),
        signal: linked.signal,
      }));
    } catch (err) {
      if (linked.signal.aborted) throw abortTransportError(linked.signal.reason);
      if (paired) throw err;
      throw toTransportError(err);
    }
    if (!res.ok || !res.body) {
      throw new HttpError(res.status, await res.text());
    }
    linked.poke();
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let pending = "";
    let ended = false;
    const broken = (cause?: unknown) => Object.assign(
      new Error("Incomplete or malformed provider stream. Discarding partial tool arguments.", { cause }),
      { code: "CLASP_INCOMPLETE_STREAM" },
    );
    try {
      for (;;) {
        let done: boolean;
        try {
          const next = await reader.read();
          done = next.done;
          if (done) ended = true;
          if (next.value?.byteLength) linked.poke();
          buffer += decoder.decode(next.value, { stream: !done });
        } catch (cause) {
          if (linked.signal.aborted) throw abortTransportError(linked.signal.reason);
          if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) throw cause;
          throw broken(cause);
        }
        if (done && buffer.length) buffer += "\n";
        // Some local servers emit consecutive JSON lines. Join incomplete
        // multiline SSE data only inside a single event and fail on corruption.
        let nl: number;
        while ((nl = buffer.search(/[\r\n]/)) >= 0) {
          if (!done && nl === buffer.length - 1 && buffer[nl] === "\r") break;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + (buffer[nl] === "\r" && buffer[nl + 1] === "\n" ? 2 : 1));
          if (!line && pending) throw broken();
          if (line.startsWith(":")) {
            yield { __sseComment: line.slice(1).trim() };
            continue;
          }
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            if (pending) throw broken();
            if (paired) {
              // CLASP Link closes each response. Consume the last chunk before
              // releasing a tool turn, so the very next call cannot race its lock.
              if (buffer.trim()) throw broken();
              while (!ended) {
                const tail=await reader.read();
                ended=tail.done;
                if (tail.value && decoder.decode(tail.value).trim()) throw broken();
              }
            }
            onDone?.();
            return;
          }
          if (!pending && (!payload || payload === "ping")) continue;
          pending = pending ? pending + "\n" + payload : payload;
          let frame: unknown;
          try {
            frame = JSON.parse(pending);
          } catch {
            if (pending.length > 1024 * 1024) throw broken();
            continue;
          }
          pending = "";
          yield frame;
        }
        if (done) {
          if (pending) throw broken();
          return;
        }
      }
    } finally {
      if (!ended) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } finally {
    linked.dispose();
  }
}

function abortTransportError(reason: unknown): Error & { retryable: false } {
  const detail = reason instanceof Error ? reason.message : String(reason || "request aborted");
  const timedOut = /timed out|timeout/i.test(detail);
  const error = new Error(timedOut ? detail : `request aborted: ${detail}`) as Error & {
    retryable: false;
  };
  error.name = timedOut ? "TimeoutError" : "AbortError";
  error.retryable = false;
  return error;
}

function toTransportError(err: unknown): Error {
  if (err instanceof Error) {
    // fetch() throws TypeError on network failure, AbortError on abort.
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      const reason =
        err.cause instanceof Error
          ? err.cause.message
          : typeof (err as { cause?: unknown }).cause === "string"
            ? String((err as { cause?: unknown }).cause)
            : err.message;
      return new Error(
        /timed out|timeout/i.test(reason)
          ? reason
          : `request aborted: ${reason || err.message}`,
      );
    }
    // Node undici: TypeError "fetch failed" with useful .cause (ECONNRESET, etc.).
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error) {
      const code = (cause as NodeJS.ErrnoException).code;
      const detail = [code, cause.message].filter(Boolean).join(" — ");
      const wrapped = new Error(
        detail && detail !== err.message
          ? `fetch failed: ${detail}`
          : `fetch failed: ${err.message}`,
      ) as Error & { retryable?: boolean };
      wrapped.retryable = true;
      wrapped.cause = cause;
      return wrapped;
    }
    if (typeof cause === "string" && cause.trim()) {
      const wrapped = new Error(`fetch failed: ${cause}`) as Error & {
        retryable?: boolean;
      };
      wrapped.retryable = true;
      return wrapped;
    }
    const e = err as Error & { retryable?: boolean };
    e.retryable = true; // network-level failures are transient
    return e;
  }
  return new Error(String(err));
}

export interface RetryOpts {
  /** Max retries after the first attempt (default 3 → up to 4 attempts). */
  maxRetries?: number;
  baseDelayMs?: number;
  shouldRetry?: (err: unknown) => boolean;
}

function isTransient(err: unknown): boolean {
  if (err instanceof HttpError) return err.retryable;
  if (err instanceof Error && err.name === "AbortError") return false;
  return (err as { retryable?: boolean })?.retryable === true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry transient failures (429/5xx/network) with exponential backoff;
 *  permanent errors (401/400/etc.) fail fast. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOpts = {}): Promise<T> {
  const maxRetries = opts.maxRetries ?? 3;
  const base = opts.baseDelayMs ?? 500;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const retryable = opts.shouldRetry ? opts.shouldRetry(err) : isTransient(err);
      if (!retryable || attempt === maxRetries) throw err;
      await sleep(base * 2 ** attempt);
    }
  }
  throw lastErr;
}

// Capture console / exception / failed-load signals from a BrowserWindow load.
// Caps + dedupes so a noisy page cannot flood tool output / context.

import type { BrowserWindow } from "electron";

export type RuntimeProbeKind = "console" | "exception" | "failed_load";

export interface RuntimeProbeMessage {
  kind: RuntimeProbeKind;
  /** console level: 0=debug 1=info 2=warn 3=error (Electron). */
  level?: number;
  text: string;
  source?: string;
}

export interface RuntimeProbeSummary {
  consoleCount: number;
  exceptionCount: number;
  failedLoadCount: number;
  /** First few unique messages (deduped), for tool output. */
  messages: RuntimeProbeMessage[];
}

const MAX_MESSAGES = 8;
const MAX_TEXT = 280;

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);
}

function isExceptionText(text: string): boolean {
  return /\[uncaught\]|\[unhandledrejection\]|Uncaught |UnhandledPromiseRejection/i.test(
    text,
  );
}

/** Script injected early so load-time throws surface as console.error. */
export const RUNTIME_PROBE_BOOTSTRAP = `(() => {
  try {
    window.addEventListener("error", (e) => {
      console.error("[uncaught]", e.message || "error", e.filename || "", e.lineno || "");
    });
    window.addEventListener("unhandledrejection", (e) => {
      console.error("[unhandledrejection]", String(e.reason));
    });
  } catch {}
})();`;

export function formatRuntimeProbeBlock(probe?: RuntimeProbeSummary | null): string {
  if (!probe) return "";
  const { consoleCount, exceptionCount, failedLoadCount, messages } = probe;
  if (!consoleCount && !exceptionCount && !failedLoadCount) {
    return "RUNTIME: 0 console errors · 0 uncaught · 0 failed loads";
  }
  const lines = [
    `RUNTIME: ${consoleCount} console error/warn · ${exceptionCount} uncaught · ${failedLoadCount} failed load(s)`,
  ];
  for (const m of messages.slice(0, MAX_MESSAGES)) {
    const loc = m.source ? ` @ ${m.source}` : "";
    lines.push(`- [${m.kind}] ${m.text}${loc}`);
  }
  return lines.join("\n");
}

/**
 * Attach listeners before loadURL. Call flush() after settle to get a snapshot.
 */
export function attachRuntimeProbe(win: BrowserWindow): {
  flush: () => RuntimeProbeSummary;
  dispose: () => void;
} {
  const seen = new Set<string>();
  const messages: RuntimeProbeMessage[] = [];
  let consoleCount = 0;
  let exceptionCount = 0;
  let failedLoadCount = 0;

  const push = (msg: RuntimeProbeMessage) => {
    const text = normalizeText(msg.text);
    if (!text) return;
    const key = `${msg.kind}:${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (messages.length < MAX_MESSAGES) {
      messages.push({ ...msg, text });
    }
  };

  const onConsole = (
    _event: unknown,
    level: number,
    message: string,
    line: number,
    sourceId: string,
  ) => {
    const text = normalizeText(message);
    if (!text) return;
    // Count warn (2) and error (3); ignore debug/info noise.
    if (level < 2) return;
    // Filter Electron-internal sandbox/browser-process messages — not page code.
    const sid = String(sourceId || "");
    if (
      sid.includes("electron/js2c/") ||
      sid.includes("sandbox_bundle") ||
      sid.startsWith("node:electron/")
    ) {
      return;
    }
    consoleCount += 1;
    const source =
      sourceId || line
        ? `${sid.slice(0, 120)}${line ? `:${line}` : ""}`
        : undefined;
    if (isExceptionText(text) || level >= 3) {
      if (isExceptionText(text)) exceptionCount += 1;
      push({
        kind: isExceptionText(text) ? "exception" : "console",
        level,
        text,
        source,
      });
    } else {
      push({ kind: "console", level, text, source });
    }
  };

  const onFailLoad = (
    _event: unknown,
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    _isMainFrame: boolean,
  ) => {
    // Ignore aborts / cancels.
    if (errorCode === -3) return;
    failedLoadCount += 1;
    const text = normalizeText(
      `${errorDescription || "load failed"} (${errorCode}) ${validatedURL || ""}`,
    );
    push({ kind: "failed_load", text, source: validatedURL?.slice(0, 160) });
  };

  win.webContents.on("console-message", onConsole);
  win.webContents.on("did-fail-load", onFailLoad);

  return {
    flush: () => ({
      consoleCount,
      exceptionCount,
      failedLoadCount,
      messages: messages.slice(),
    }),
    dispose: () => {
      try {
        win.webContents.removeListener("console-message", onConsole);
        win.webContents.removeListener("did-fail-load", onFailLoad);
      } catch {
        /* window may already be destroyed */
      }
    },
  };
}

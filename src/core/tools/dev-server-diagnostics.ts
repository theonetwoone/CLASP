// DEV-SERVER DIAGNOSTICS.
//
// MEASURED (`run_example_9f6b8f`, run 2026-11-25): the model started Vite, then
// inspected `index.html`. The captured page was visibly broken (unstyled white page),
// `src/styles/hero.css` had corrupted keyframes, and Vite was printing on every
// request: `[vite] Internal server error: [postcss] ... hero.css:28:5: Unknown word
// opacity`. The tool result said only "RUNTIME: 0 console errors · 0 uncaught · 0
// failed loads" and the model spent 10 minutes rewriting main.css. The compile error
// lived in `.clasp/background-*.log` and nothing read it during verification.
//
// This module turns the running dev server's log into the same kind of evidence the
// browser runtime probe produces, so "the app is broken" is impossible to miss.

import * as fs from "fs";
import * as path from "path";

const ANSI_RE = /\x1b\[[0-9;]*m/g;
/** Lines that name an app-breaking compile/runtime failure. */
const ERROR_LINE_RE =
  /internal server error|error when starting|\[vite\].*error|syntaxerror|module not found|failed to resolve|cannot find module|unknown word|unexpected token|\[postcss\]|plugin:|transform failed|ERR_[A-Z]+|error: /i;
const NOISE_RE = /error-prone|onerror=|zerror|error\.js/i;

export interface DevServerDiagnostics {
  logPath: string;
  logName: string;
  updatedAt: number;
  errorCount: number;
  /** Deduped error text: the matching line plus a bounded detail tail. */
  errors: string[];
}

/** Newest `.clasp/background-*.log` for the project, if any. */
export function latestBackgroundLog(root: string): { file: string; mtimeMs: number } | null {
  try {
    const dir = path.join(root, ".clasp");
    const names = fs.readdirSync(dir).filter((name) => /^background-.*\.log$/.test(name));
    if (!names.length) return null;
    let best: { file: string; mtimeMs: number } | null = null;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const stat = fs.statSync(file);
        if (!best || stat.mtimeMs > best.mtimeMs) best = { file, mtimeMs: stat.mtimeMs };
      } catch {
        /* unreadable entry */
      }
    }
    return best;
  } catch {
    return null;
  }
}

/**
 * Read the running dev server's log for app-breaking errors.
 * Returns null when there is no recent log (an old log from a previous server must
 * not be reported as this run's breakage).
 */
export function readDevServerDiagnostics(
  root: string,
  options: { maxAgeMs?: number; maxErrors?: number } = {},
): DevServerDiagnostics | null {
  const latest = latestBackgroundLog(root);
  if (!latest) return null;
  const maxAgeMs = options.maxAgeMs ?? 30 * 60 * 1000;
  if (Date.now() - latest.mtimeMs > maxAgeMs) return null;
  let text = "";
  try {
    text = fs.readFileSync(latest.file, "utf8").replace(ANSI_RE, "");
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const maxErrors = Math.max(1, options.maxErrors ?? 6);
  const found: string[] = [];
  const seen = new Set<string>();
  // Walk backwards so the newest failure is first; capture a short detail tail.
  for (let i = lines.length - 1; i >= 0 && found.length < maxErrors; i -= 1) {
    const line = lines[i].replace(/\s+$/, "").trim();
    if (!line || !ERROR_LINE_RE.test(line) || NOISE_RE.test(line)) continue;
    const detail: string[] = [line.slice(0, 260)];
    for (let j = i + 1; j < lines.length && detail.length < 6; j += 1) {
      const next = lines[j].replace(/\s+$/, "").trim();
      if (!next) break;
      if (!/^\s/.test(lines[j]) && ERROR_LINE_RE.test(next)) break;
      // Continuation lines of a stack/frame are indented; stop at the next top-level log line.
      if (/^(?:20\d\d-|[0-9]{2}:[0-9]{2}:[0-9]{2}|\[|>|VITE|ready in)/.test(next)) break;
      detail.push(next.slice(0, 200));
    }
    const normalized = detail.join("\n").replace(/\s+/g, " ").trim().slice(0, 700);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    found.push(normalized);
  }
  return {
    logPath: latest.file,
    logName: path.basename(latest.file),
    updatedAt: latest.mtimeMs,
    errorCount: found.length,
    errors: found,
  };
}

/** Model-facing block. Empty string when the server is clean. */
export function formatDevServerDiagnostics(diag: DevServerDiagnostics | null | undefined): string {
  if (!diag || !diag.errorCount) return "";
  return [
    "DEV SERVER IS FAILING (the running app is broken — fix these before any visual polish):",
    ...diag.errors.map((error) => `- ${error}`),
    `Log: .clasp/${diag.logName}`,
    "Fix the file named in the first error, then inspect again. A stylesheet/JS compile error means the page the user sees is not the page on disk.",
  ].join("\n");
}

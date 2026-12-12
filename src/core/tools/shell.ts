// Shell tools: danger-classified command execution and a run_tests
// convenience wrapper. Classification is policy ported from
// claspide/tools/sandbox.py: blocked → refused outright, risky → approval
// callback, safe → run. Execution is non-interactive, cwd=root, output
// capped, timeout kills the whole process tree.

import { spawn, execFile, execFileSync } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { augmentedToolchainPath } from "../toolchain-path";
import { promisify } from "util";
import { Registry, ToolContext, ToolResult } from "./registry";
import { commandNamesSecretFile, SECRET_COMMAND_REFUSAL } from "../security/secrets";
import { getProjectAppUrl, rememberProjectAppUrl } from "./open-preview";
import { claspHome } from "../paths";
import {
  globalDependencyChangeReason,
  isGlobalDependencyChange,
  isPackageInstallCommand,
  rewriteInstallForProjectEnv,
} from "./project-env";

const execFileAsync = promisify(execFile);

export type DangerLevel = "safe" | "risky" | "blocked";

// Never run these — system-level destruction well outside any project.
const BLOCKED: Array<[RegExp, string]> = [
  [/\brm\s+-rf\s+(\/|~|\/\*|\$HOME)(\s|$)/i, "recursive delete of a system/home root"],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "fork bomb"],
  [/\bmkfs\b/i, "formatting a filesystem"],
  [/\bformat\s+[a-zA-Z]:/, "formatting a drive"],
  [/\b(shutdown|reboot|halt|poweroff)\b/i, "shutting down the machine"],
  [/\bdiskpart\b/i, "low-level disk partitioning"],
  [/\bdd\s+if=.*of=\/dev\//i, "raw write to a block device"],
  [/del\s+\/[sfq].*\\Windows/i, "deleting Windows system files"],
  [/(Remove-Item|rd|rmdir).*[/\\]Windows/i, "deleting Windows system files"],
];

// Plausibly dangerous → require an explicit human decision.
const RISKY: Array<[RegExp, string]> = [
  [/\bsudo\b/i, "runs as root"],
  [/\brm\s+-rf\b/i, "recursive force delete"],
  [/\b(del|erase)\s+\/[sq]\b/i, "recursive delete"],
  [/\b(rmdir|rd)\s+\/s\b/i, "recursive directory delete"],
  [/git\s+push\b.*(--force|-f)\b/i, "force push (rewrites remote history)"],
  [/git\s+reset\s+--hard\b/i, "discards uncommitted work"],
  [/git\s+clean\s+-[a-z]*f/i, "deletes untracked files"],
  [/(curl|wget|iwr|Invoke-WebRequest)\b.*\|\s*(sh|bash|zsh|python|pwsh|powershell)/i,
    "pipes a download straight into a shell"],
  [/\bchmod\s+-R?\s*777\b/i, "world-writable permissions"],
  [/\bchown\b/i, "changes file ownership"],
  [/-enc(odedcommand)?\b/i, "obfuscated (encoded) PowerShell"],
  [/\bnpm\s+publish\b/i, "publishes a package"],
  [/\b(npm|pnpm|yarn|bun)\s+(install|i|add)\b/i, "installs node packages"],
  [/\bnpm\s+i\b/i, "installs node packages"],
  [/\bpip(\d+)?\s+install\b/i, "installs Python packages"],
  [/\bpython(\d+(\.\d+)?)?\s+-m\s+pip\s+install\b/i, "installs Python packages"],
  [/\buv\s+pip\s+install\b/i, "installs Python packages (uv)"],
  [/\bnpx\s+skills\s+add\b/i, "pulls external agent skill pack"],
  [/\bnpx\s+hyperframes\s+skills\b/i, "pulls HyperFrames skills"],
  [/\b(scp|rsync|ftp|nc|netcat|telnet)\b/i, "network file transfer"],
  [/\bReg\s+(add|delete)\b|Set-ItemProperty\b.*HK(LM|CU)/i, "edits the Windows registry"],
];

// Absolute system locations that are out-of-scope if written to.
const SYSTEM_PATHS: RegExp[] = [
  /[A-Za-z]:\\Windows/i, /[A-Za-z]:\\Program Files/i, /%SystemRoot%/i,
  /(^|\s)\/etc\//, /(^|\s)\/usr\//, /(^|\s)\/bin\//, /(^|\s)\/sbin\//,
  /(^|\s)\/System\//, /(^|\s)\/Library\//, /(^|\s)\/boot\//,
];

// A slash-prefixed Windows command switch (/Y, /Q, /S, /D...) is not a POSIX
// absolute path. Treat it as a path only when the slash is followed by a path
// separator/component rather than one switch token.
//
// MEASURED (the owner's own session, 2026-09-21): requiring structure — a further
// slash, a dot, or a backslash anywhere in the token — is what separates a switch from a
// path, and the earlier rule (a letter followed by whitespace or end) missed the two shapes
// that actually occur. `start /b cmd /c "npm run start -- --p 3100 > .start.log 2>&1"` was
// refused as "references an absolute path outside the project" because `/c` is followed by
// a QUOTE, not a space; and `curl … http://localhost:3100/` was refused because the URL's
// `//` looked like a path — so the one command that proves a dev server is up was the one
// command the guard refused. Both are reproduced in prototype/devserver-guard-probe.cjs.
const PATH_TOKEN = /(?:[A-Za-z]:\\[^\s"']+|(?<![\w.])\/(?=[^\s"']*[\/.\\])[^\s"']+|\.\.[/\\][^\s"']*)/g;

/** A URL is not a filesystem path (see PATH_TOKEN). */
const URL_TOKEN = /[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi;

function escapesRoot(command: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const scrubbed = String(command || "").replace(URL_TOKEN, " ");
  for (const m of scrubbed.matchAll(PATH_TOKEN)) {
    const tok = m[0].replace(/^['"]|['"]$/g, "");
    let resolved: string;
    try {
      resolved = path.isAbsolute(tok) || /^[A-Za-z]:/.test(tok)
        ? path.resolve(tok)
        : path.resolve(resolvedRoot, tok);
    } catch {
      continue;
    }
    const rel = path.relative(resolvedRoot, resolved);
    if (rel.startsWith("..") || (path.isAbsolute(rel) && rel !== "")) return true;
  }
  return false;
}

/** dir/ls/find for PDFs (etc.) that leave the project — ingest cheat pattern. */
function isOutsideDocHunt(command: string, root: string): boolean {
  const cmd = command || "";
  const listing =
    /\b(dir|ls|ll|Get-ChildItem|gci|find|where\.exe|\bwhere\b|locate|forfiles|tree)\b/i.test(
      cmd,
    );
  if (!listing) return false;
  const docGlob = /\*\.(pdf|epub|md|txt|docx?|html?|pptx?)\b/i.test(cmd);
  const docWord = /\b(pdf|epub|docx?)\b/i.test(cmd);
  if (!docGlob && !docWord) {
    // Still block parent-directory recursive listings used to discover sources.
    if (/\.\.[/\\]/.test(cmd) && /(\/s\b|-Recurse|\brecur)/i.test(cmd)) return true;
    return false;
  }
  if (/\.\.[/\\]/.test(cmd)) return true;
  if (escapesRoot(cmd, root)) return true;
  if (/[A-Za-z]:\\/i.test(cmd) || /(^|[\s"'])\/(Users|home|Volumes)\//i.test(cmd)) {
    return true;
  }
  return false;
}

const FILE_IDENTITY_PROBE_REASON =
  "workspace file identity (hash/size/line count) — use read_file; it already returns full sha256, byte size, and line count";

/** Hash/size/line-count of a project file. File tools already return that receipt. */
export function isWorkspaceFileIdentityProbe(command: string): boolean {
  const cmd = String(command || "");
  if (!cmd.trim()) return false;
  if (/\bcertutil\b/i.test(cmd) && /\-hashfile\b/i.test(cmd)) return true;
  if (/\bGet-FileHash\b/i.test(cmd)) return true;
  if (/\b(sha256sum|sha1sum|md5sum|shasum)\b/i.test(cmd)) return true;
  if (/\bwc\s+-[lc]+\b/i.test(cmd)) return true;
  if (/(?:^|[;&|]\s*)(?:find\.exe\s+)?find\s+\/c\b/i.test(cmd) && /\/v\b/i.test(cmd)) return true;
  if (
    /\b(?:py(?:thon)?(?:\d+(?:\.\d+)?)?(?:\.exe)?|pythonw(?:\.exe)?)\b/i.test(cmd) &&
    /\s-c\s/.test(cmd) &&
    /\bhashlib\b/i.test(cmd)
  ) {
    return true;
  }
  return false;
}

/**
 * A lone `python -c "..."` / `py -3 -c '...'` invocation.
 * cmd.exe quote-stripping turns these into SyntaxError: unterminated string literal.
 */
export function splitPythonDashC(command: string): { executable: string; code: string } | undefined {
  const match = String(command || "").trim().match(
    /^((?:py(?:thon)?(?:\d+(?:\.\d+)?)?|pythonw)(?:\.exe)?)\s+(?:-3\s+)?-c\s+("((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*$/i,
  );
  if (!match) return undefined;
  const quoted = match[2];
  return { executable: match[1], code: quoted.slice(1, -1).replace(/\\(["'\\])/g, "$1") };
}

/**
 * A lone `node -e "..."` invocation — the Node half of the same defect.
 *
 * MEASURED (owner's session run_mueb52jm_5h9g6l, 2026-09-23): the run lost three calls to this and
 * could not tell why. `node -e "…fetch('http://127.0.0.1:3100/…')…"` came back as
 * `Unterminated string constant` at cmd's byte offset, and the model then composed other variants
 * that failed the same way. What actually happened: `run_command` runs `cmd.exe /c <command>`, and
 * cmd strips the outer quotes of an `-e` argument, so the code is re-split on its own single quotes
 * before node ever sees it. The error names the parse position, not the rule.
 *
 * Python already had exactly this repair (`splitPythonDashC` above). Node did not — which is why the
 * session's Python-shaped habits survived and its Node ones did not.
 *
 * ONLY a quote-free code body is hoisted to argv, and that restriction is the point: passing the code
 * as one argv element is what makes `'` inside it safe, and if the code contains `"` the reconstituted
 * command would be mangled exactly as cmd would have mangled it. In that case this returns undefined
 * and the caller's error hint explains the quoting rule instead of guessing.
 */
export function splitNodeDashE(command: string): { executable: string; code: string } | undefined {
  const match = splitNodeDashERaw(command);
  if (!match) return undefined;
  const { executable, flag, body } = match;
  if (!body) return undefined;
  // A double quote inside the code is what cmd breaks on, and spawning it as argv would NOT fix it.
  if (body.includes('"')) return undefined;
  return {
    executable,
    // `--input-type=module` is a real node flag and must survive the hoist, or `import` breaks.
    code: `${flag ? `${flag} ` : ""}${body}`,
  };
}

/** The parsed shape before the safety rule — used by the error hint to say WHICH rule applied. */
function splitNodeDashERaw(
  command: string,
): { executable: string; flag: string; body: string } | null {
  const text = String(command || "").trim();
  const match = text.match(
    /^((?:node|nodejs)(?:\.exe)?)\s+(--input-type=\w+\s+)?-e\s+("((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^"'\s][^\s]*))\s*$/i,
  );
  if (!match) return null;
  const quoted = match[3];
  const body = quoted ? quoted.slice(1, -1).replace(/\\(["'\\])/g, "$1") : String(match[6] ?? "");
  return { executable: match[1], flag: match[2] ? match[2].trim() : "", body };
}

/** Parse-node flags that belong to node, not to the code being evaluated. */
const NODE_EVAL_FLAG = /^(--input-type=\w+|--experimental-\S+|--no-warnings|--enable-source-maps)$/;

/**
 * Strip the leading node flags back out of the code body so the spawn can pass them as argv.
 * `node --input-type=module -e "code"` hoists to executable=node, argv=[--input-type=module, code].
 */
export function nodeDashEArgv(hoisted: { executable: string; code: string }): string[] {
  const parts = String(hoisted.code || "").split(" ");
  const flags: string[] = [];
  while (parts.length > 1 && NODE_EVAL_FLAG.test(parts[0])) {
    flags.push(parts.shift() as string);
  }
  return [...flags, "-e", parts.join(" ")];
}

/**
 * Did the SHELL fail to parse, rather than the command run and fail?
 *
 * These are the failures a caller cannot act on: `Unterminated string constant`,
 * `SyntaxError: Invalid or unexpected token`, cmd's `was unexpected at this time`. They describe a
 * byte position inside a line the caller never wrote in that form.
 */
export function shellSyntaxFailure(output: string): boolean {
  return /Unterminated string constant|Invalid or unexpected token|\bSyntaxError\b|was unexpected at this time|The syntax of the command is incorrect|Unexpected token/i.test(
    output || "",
  );
}

/**
 * What to tell the caller when the SHELL mangled the command.
 *
 * Naming the rule is the fix; the command itself cannot be repaired after the fact. The two causes
 * measured in the owner's session are quoted nesting and fetch-in-CommonJS.
 */
export function shellQuotingHint(command: string): string {
  const cmd = String(command || "");
  const parts: string[] = [];
  // Be exact about the hoist: it applies ONLY to a lone `node -e` whose body has no double quote.
  // Claiming "this would have run through argv" for a command the hoist REFUSES is the same class of
  // wrong reason that sent this investigation after a phantom dependency.
  const loneButUnteachable = splitNodeDashERaw(cmd) !== null && splitNodeDashE(cmd) === undefined;
  if (loneButUnteachable) {
    parts.push(
      "this is a lone `node -e`, but its code contains a `\"`, and no shell form carries that through reliably: put the one-liner in a .js file and run `node that-file.js`, or use `curl` for a URL check",
    );
  } else if (splitNodeDashE(cmd) !== undefined) {
    parts.push(
      "the code itself is fine for argv, so the failure came from something around it: a `&` chain, extra quotes, or a wrapper. Send the `node -e` as the WHOLE command",
    );
  } else if (/\bnode(?:js)?(?:\.exe)?\s/.test(cmd) && /-e\s/.test(cmd)) {
    parts.push(
      "`node -e \"…\"` was re-split by the shell before node saw it: cmd.exe /c strips the outer quotes of the -e argument, so a `'` inside your code splits the line. Pass it as a LONE command so CLASP runs it through argv, or put the code in a .js file and run that",
    );
  }
  if (/\bfetch\s*\(/.test(cmd)) {
    parts.push(
      "`fetch` is not defined in a CommonJS `node -e` context — use `curl` for a URL check, or `node --input-type=module -e` for fetch",
    );
  }
  if (!parts.length) {
    parts.push(
      "the shell could not parse the line as written: quoting inside `\"…\"` is the usual cause. Simplify to one command with no nested quotes, or write the script to a file and run the file.",
    );
  }
  return ` [shell quoting] ${parts.join(". ")}.`;
}

/** GUI browsers / OS open-URL — use open_preview / browse_page (CLASP Live), not shell. */
function isExternalBrowserLaunch(command: string): boolean {
  const cmd = command || "";
  if (
    /\b(chrome|msedge|msedge_proxy|firefox|brave|opera|chromium|google-chrome)(\.exe)?\b/i.test(
      cmd,
    ) ||
    /Google[/\\]Chrome[/\\]Application/i.test(cmd) ||
    /Microsoft[/\\]Edge[/\\]Application/i.test(cmd) ||
    /Program Files[/\\].*[/\\](Chrome|Edge|Firefox|Brave)/i.test(cmd)
  ) {
    return true;
  }
  // A real shell launch verb pointed at a page/local HTML. Match command
  // boundaries, not arbitrary source strings such as "body-open" inside a
  // node -e verification script.
  //
  // SEGMENT-AWARE (MEASURED: the owner's own session, 2026-09-21). The test used to scan the
  // WHOLE command line for a URL/html/localhost, so a chain that starts a program and then
  // checks the server with curl was refused as a browser launch:
  //
  //   start "nordfix" cmd /c "npx next start -p 4323 1> .srv.log 2>&1" & timeout /t 8 & curl … http://localhost:4323
  //   -> refused (blocked): external browser launch — use browse_page … not Chrome/Edge
  //
  // The `start` verb there launches a PROGRAM; the localhost mention belongs to a later segment
  // whose whole job is to prove the server answered. What makes a browser launch is the TARGET
  // of the launch verb — a URL, an HTML file, or a browser — not any URL anywhere in the line.
  for (const segment of cmd.split(/&&|\|\||[;&]|\r?\n/)) {
    const launch =
      segment.match(/(?:^|\s)(?:(?:cmd(?:\.exe)?\s+\/c)\s+)?(?:start|xdg-open|open)\s+([\s\S]*)$/i) ||
      segment.match(/\bStart-Process\s+([\s\S]*)$/i);
    if (!launch) continue;
    const target = String(launch[1] || "");
    if (
      /https?:\/\//i.test(target) ||
      /\.html?\b/i.test(target) ||
      /\b(browser|chrome|msedge|firefox|brave|opera|chromium)\b/i.test(target)
    ) {
      return true;
    }
  }
  return false;
}

/** Classify a command: "blocked" refuses outright, "risky" needs approval. */
export function classifyCommand(command: string, root: string): { level: DangerLevel; reason: string } {
  const cmd = command || "";
  for (const [pat, why] of BLOCKED) {
    if (pat.test(cmd)) return { level: "blocked", reason: why };
  }
  if (isExternalBrowserLaunch(cmd)) {
    return {
      level: "blocked",
      reason:
        "external browser launch — use browse_page to look/inspect or open_preview to show the user (CLASP Live sandbox), not Chrome/Edge via run_command",
    };
  }
  // File identity already comes from read_file/write_file. Shell hashing
  // on Windows also mangles quotes (python -c) and FIND /c /v "".
  if (isWorkspaceFileIdentityProbe(cmd)) {
    return { level: "blocked", reason: FILE_IDENTITY_PROBE_REASON };
  }
  // Hard refuse doc hunts outside the sandbox — use ingest(path=...), not dir ..\*.pdf.
  if (isOutsideDocHunt(cmd, root)) {
    return {
      level: "blocked",
      reason:
        "searching for documents outside the project — use the ingest tool with an absolute path, not run_command",
    };
  }
  for (const pat of SYSTEM_PATHS) {
    if (pat.test(cmd)) return { level: "risky", reason: "touches a protected system location" };
  }
  for (const [pat, why] of RISKY) {
    if (pat.test(cmd)) return { level: "risky", reason: why };
  }
  if (cmd.includes("..") && escapesRoot(cmd, root)) {
    return { level: "blocked", reason: "reaches a path outside the project sandbox" };
  }
  if (escapesRoot(cmd, root)) {
    return { level: "blocked", reason: "references an absolute path outside the project" };
  }
  return { level: "safe", reason: "" };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

const OUTPUT_HEAD = 60 * 1024;
const OUTPUT_TAIL = 40 * 1024;
const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;
/**
 * THE WAIT IS DECIDED BY WHAT IS BEING WAITED ON.
 *
 * MEASURED (owner's session run_mueb52jm_5h9g6l): `npm run build` ran **216.6 s** inside one
 * `run_command`, and because output is returned only at close the caller saw nothing at all for those
 * three and a half minutes — which reads as a hang, not as work. Meanwhile a `git status` gets the
 * same flat 120 s, so a genuinely stuck read blocks for two minutes before anyone finds out.
 *
 * So the default a caller receives when it does not state one is derived from the command's own
 * shape: work known to take minutes gets room, everything else fails fast so a hang is visible
 * quickly. An explicit `timeoutSeconds` always wins — the model knows things this heuristic cannot.
 */
const SLOW_COMMAND = /\b(build|compile|bundle|dist|release|install|ci|test|e2e|typecheck|lint|verify|bench|generate|migrate|deploy|prisma|docker|electron-builder|next\s+build|cargo|go\s+build|webpack|vite\s+build|rollup|esbuild|playwright|cypress|jest|vitest|npm\s+run\s+test|yarn\s+test|pnpm\s+test)\b/i;
/** A slow command gets this by default — enough for the 216 s build above, bounded so a hang ends. */
const SLOW_TIMEOUT_S = 600;
/** A caller may state any wait up to this, and the derived/retry waits may not exceed it. */
const MAX_DERIVED_TIMEOUT_S = 900;

/** The default timeout for a command that did not state one, from its own shape. */
export function deriveTimeoutSeconds(command: string): number {
  return SLOW_COMMAND.test(String(command || "")) ? SLOW_TIMEOUT_S : DEFAULT_TIMEOUT_S;
}

/**
 * WHEN THE WAIT WAS TOO SHORT, RE-WAIT — but only when the terminal says the work was progressing.
 *
 * The caller asks for one thing and should get one outcome, not a partial state to reason about. So a
 * command that is CUT OFF while it was visibly working is retried ONCE with a longer budget, and the
 * result says both waits. The decision is made from the terminal's own output, which is what the
 * caller would otherwise have to eyeball:
 *
 *   · any output at all, with no error marker → the process was alive and working (a silent process
 *     that produced nothing is a HANG; retrying that wastes the same wait again, so it is reported
 *     instead);
 *   · a completion marker → it was nearly done;
 *   · an error/unresolved marker, or no output → do not retry.
 *
 * NEVER retried: commands whose repetition is not safe (publish, commit, push, rm, kill, shutdown).
 * A second run of `npm run build` costs time; a second run of `npm publish` costs a release.
 */
const NEVER_RETRY = /\b(publish|git\s+(commit|push|tag|merge|rebase)|npm\s+version|rm\b|del\b|rmdir|taskkill|kill|shutdown|reboot|migrate\s+(up|deploy)|drop\s+table|deploy)\b/i;
/** How much longer a retry may wait. Bounded so a retried hang still ends. */
const RETRY_TIMEOUT_S = 900;

/** Did the terminal show work progressing, rather than a hang or a finished failure? */
export function terminalShowsProgress(output: string, stderr: string): boolean {
  const text = `${output}\n${stderr}`;
  if (!text.trim()) return false; // silence is a hang, not progress
  if (/\b(error|failed|cannot|unresolved|not found|denied)\b/i.test(text) && !/\b\d+%/.test(text)) return false;
  return true;
}

/** True when a cut-off command may be run again with a longer budget. */
export function shouldRetryWithLongerWait(command: string, output: string, stderr: string): boolean {
  if (NEVER_RETRY.test(String(command || ""))) return false;
  return terminalShowsProgress(output, stderr);
}

/** The longer budget a retry gets. */
export function retryTimeoutSeconds(): number {
  return RETRY_TIMEOUT_S;
}

export interface ExecResult {
  exitCode: number | null;
  output: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function capOutput(text: string): string {
  if (text.length <= OUTPUT_HEAD + OUTPUT_TAIL) return text;
  const omitted = text.length - OUTPUT_HEAD - OUTPUT_TAIL;
  return (
    text.slice(0, OUTPUT_HEAD) +
    `\n… [${omitted} chars omitted] …\n` +
    text.slice(text.length - OUTPUT_TAIL)
  );
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // /T kills the whole tree, /F forces it.
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => undefined);
  } else {
    try {
      process.kill(-pid, "SIGKILL"); // negative pid = process group
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

const BACKGROUND_LAUNCHER_B64 =
  "Ly8gQmFja2dyb3VuZC1wcm9jZXNzIGxhdW5jaGVyLCBlbWJlZGRlZCBpbnRvIHNyYy9jb3JlL3Rvb2xzL3NoZWxsLnRzIGJ5Ci8vIHByb3RvdHlwZS9iZy1lbWJlZC1sYXVuY2hlci5janMgKHRoaXMgZmlsZSBpcyB0aGUgc291cmNlIG9mIHRydXRoIGZvciB0aGUgdGV4dCkuCi8vIGFyZ3Y6IDxjb21tYW5kPiA8bG9nUGF0aD4gPGN3ZD4uIEl0IG93bnMgdGhlIGxvZyBmb3IgYXMgbG9uZyBhcyB0aGUgcHJvY2VzcyBpdCBzdGFydHMgbGl2ZXMuCmNvbnN0IHsgc3Bhd24gfSA9IHJlcXVpcmUoImNoaWxkX3Byb2Nlc3MiKTsKY29uc3QgZnMgPSByZXF1aXJlKCJmcyIpOwpjb25zdCBjb21tYW5kID0gU3RyaW5nKHByb2Nlc3MuYXJndlsyXSB8fCAiIik7CmNvbnN0IGxvZ1BhdGggPSBTdHJpbmcocHJvY2Vzcy5hcmd2WzNdIHx8ICIiKTsKY29uc3QgY3dkID0gU3RyaW5nKHByb2Nlc3MuYXJndls0XSB8fCBwcm9jZXNzLmN3ZCgpKTsKCmxldCBvdXQ7CnRyeSB7CiAgb3V0ID0gZnMuY3JlYXRlV3JpdGVTdHJlYW0obG9nUGF0aCwgeyBmbGFnczogImEiIH0pOwp9IGNhdGNoIChlcnJvcikgewogIHByb2Nlc3MuZXhpdCgzKTsKfQoKZnVuY3Rpb24gbm90ZSh0ZXh0KSB7CiAgdHJ5IHsgb3V0LndyaXRlKHRleHQpOyB9IGNhdGNoIHsgLyogdGhlIGxvZyBpcyBnb25lOyBub3RoaW5nIGVsc2UgdG8gZG8gKi8gfQp9Cgpjb25zdCBpbmhlcml0ZWQgPSB7IC4uLnByb2Nlc3MuZW52LCBDSTogIjEiLCBHSVRfVEVSTUlOQUxfUFJPTVBUOiAiMCIgfTsKLy8gVGhlIGxhdW5jaGVyIG1heSBpdHNlbGYgYmUgcnVubmluZyBhcyBFbGVjdHJvbi1hcy1Ob2RlOiB0aGUgcGFyZW50IHNldHMKLy8gRUxFQ1RST05fUlVOX0FTX05PREU9MSBzbyB0aGlzIGZpbGUgaXMgYSBOb2RlIHByb2Nlc3MgaW5zdGVhZCBvZiBhIHNlY29uZAovLyBFbGVjdHJvbiBhcHAuIFRoZSB1c2VyJ3MgY29tbWFuZCBtdXN0IG5vdCBpbmhlcml0IHRoYXQgbW9kZSDigJQgYSBkZXYgc2VydmVyCi8vIHRoYXQgbGF1bmNoZXMgRWxlY3Ryb24gaGFzIHRvIHN0YXkgYSByZWFsIEVsZWN0cm9uIGFwcCDigJQgc28gc3RyaXAgaXQgaGVyZS4KZGVsZXRlIGluaGVyaXRlZC5FTEVDVFJPTl9SVU5fQVNfTk9ERTsKCmNvbnN0IGNoaWxkID0gc3Bhd24oY29tbWFuZCwgewogIGN3ZCwKICBlbnY6IGluaGVyaXRlZCwKICBzdGRpbzogWyJpZ25vcmUiLCAicGlwZSIsICJwaXBlIl0sCiAgc2hlbGw6IHRydWUsCiAgd2luZG93c0hpZGU6IHRydWUsCn0pOwoKLy8gUHVibGlzaCB0aGUgUkVBTCBwcm9jZXNzIGlkIGJlc2lkZSB0aGUgbG9nLiBUaGUgc2hlbGwgaXMgYSBtaWRkbGUgcHJvY2Vzcywgc28gYSB0cmVlIGtpbGwgZnJvbQovLyB0aGUgY2FsbGVyIHN0b3BzIGF0IGl0IGFuZCB0aGUgc2VydmVyIHN1cnZpdmVzIGFzIGFuIG9ycGhhbiDigJQgbWVhc3VyZWQ6IGZvdXIgbGVha2VkIGxpc3RlbmVycwovLyBhZnRlciB0aGUgZmlyc3QgcHJvYmUgcnVucy4gVGhpcyBzaWRlY2FyIGlzIHdoYXQgbGV0cyB0aGUgY2FsbGVyIGVuZCB0aGUgd2hvbGUgdGhpbmcuCmlmICh0eXBlb2YgY2hpbGQucGlkID09PSAibnVtYmVyIikgewogIHRyeSB7IGZzLndyaXRlRmlsZVN5bmMobG9nUGF0aCArICIucGlkIiwgU3RyaW5nKGNoaWxkLnBpZCkpOyB9IGNhdGNoIHsgLyogYWRkaXRpdmUgb25seSAqLyB9Cn0KCmNoaWxkLnN0ZG91dC5waXBlKG91dCwgeyBlbmQ6IGZhbHNlIH0pOwpjaGlsZC5zdGRlcnIucGlwZShvdXQsIHsgZW5kOiBmYWxzZSB9KTsKY2hpbGQub24oImVycm9yIiwgKGVycm9yKSA9PiB7CiAgbm90ZSgiXG5bbGF1bmNoZXJdIGNvdWxkIG5vdCBzdGFydDogIiArIChlcnJvciAmJiBlcnJvci5tZXNzYWdlID8gZXJyb3IubWVzc2FnZSA6IFN0cmluZyhlcnJvcikpICsgIlxuIik7CiAgcHJvY2Vzcy5leGl0KDEpOwp9KTsKY2hpbGQub24oImNsb3NlIiwgKGNvZGUsIHNpZ25hbCkgPT4gewogIG5vdGUoIlxuW2xhdW5jaGVyXSBwcm9jZXNzIGNsb3NlZCAoY29kZSAiICsgY29kZSArIChzaWduYWwgPyAiLCBzaWduYWwgIiArIHNpZ25hbCA6ICIiKSArICIpXG4iKTsKICB0cnkgeyBvdXQuZW5kKCk7IH0gY2F0Y2ggeyAvKiBhbHJlYWR5IGNsb3NlZCAqLyB9CiAgdHJ5IHsgZnMucm1TeW5jKGxvZ1BhdGggKyAiLnBpZCIsIHsgZm9yY2U6IHRydWUgfSk7IH0gY2F0Y2ggeyAvKiBhZGRpdGl2ZSBvbmx5ICovIH0KICBwcm9jZXNzLmV4aXQoMCk7Cn0pOwo=";

/**
 * Start a long-lived process and return as soon as it exists.
 *
 * A server is not a command: `spawnCaptured` waits for the process to close and kills the tree
 * on timeout, so a dev server started through it either blocks until the timeout or dies. This
 * spawns detached, appends both streams to its own log, and hands back the pid immediately.
 *
 * ONE LOG PER PROCESS. The first version appended every server to a single
 * `.clasp/background.log`, which cannot work while a server is ALIVE: the running process holds
 * that file open through its redirection, so the next start's `appendFileSync` header write
 * throws EBUSY, `spawnBackground` reports "could not start", and the caller sees no pid — this
 * is the measured cause of the second-call failure (0.01 s, no `ready` field) that
 * prototype/background-server-probe.cjs caught.
 *
 * THE OUTPUT PATH IS A LAUNCHER, NOT A SHELL REDIRECT. Two shell forms were measured dead on
 * Windows: `spawn(line, {shell:true})` builds `cmd /d /s /c "( node … ) >> "log" 2>&1"`, and
 * cmd's own quote-stripping leaves the redirection unparsed — the server runs, answers HTTP, and
 * writes nothing. Passing the pieces as argv (`cmd /d /s /c`, quoted vs unquoted) dies the moment
 * the command contains its own quotes, which every real `node "path" arg` command does.
 *
 * So the log is written from the parent side, by a small detached launcher that owns the stream
 * for as long as the process it starts is alive. The launcher is referenced by the sha256 of its
 * own source: a change to the text writes a new file and leaves the old one alone, so a running
 * server never has its launcher rewritten underneath it.
 */
const BACKGROUND_LAUNCHER_SOURCE = Buffer.from(BACKGROUND_LAUNCHER_B64, "base64").toString("utf8");

function launcherPath(dir: string): string {
  const digest = createHash("sha256").update(BACKGROUND_LAUNCHER_SOURCE).digest("hex").slice(0, 12);
  return path.join(dir, `background-launcher-${digest}.cjs`);
}

function spawnBackground(
  command: string,
  root: string,
): { pid: number | null; log: string; launcher?: string; error?: string } {
  const dir = path.join(root, ".clasp");
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const log = path.join(dir, `background-${stamp}.log`);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    return {
      pid: null,
      log,
      error: `could not create ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const isWin = process.platform === "win32";
  // POSIX: the shell redirection is correct and needs no helper, so it stays as it was.
  const executable = isWin ? process.execPath : "sh";
  let argv: string[];
  let launcher: string | undefined;
  if (isWin) {
    launcher = launcherPath(dir);
    try {
      if (!fs.existsSync(launcher)) fs.writeFileSync(launcher, BACKGROUND_LAUNCHER_SOURCE, "utf8");
    } catch (error) {
      return {
        pid: null,
        log,
        error: `could not write the background launcher: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // `process.execPath` is the binary running the harness. Inside Electron that is
    // electron.exe, so the launcher must be told to behave as Node — otherwise it
    // starts a second Electron app (same failure class as clasp_dev_selftest). The
    // launcher strips this variable before spawning the user's command.
    argv = [launcher, command, log, root];
  } else {
    argv = ["-c", `( ${command} ) >> "${log}" 2>&1`];
  }
  try {
    const child = spawn(executable, argv, {
      cwd: root,
      env: {
        ...process.env,
        ...(isWin && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        CI: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.unref();
    if (typeof child.pid !== "number") {
      return { pid: null, log, launcher, error: "the launcher returned no process id" };
    }
    return { pid: child.pid, log, launcher };
  } catch (error) {
    return { pid: null, log, launcher, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Report reachability separately from application health; error pages are inspectable. */
async function waitForHttp(
  url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number | null; waitedMs: number; error?: string }> {
  const started = Date.now();
  let lastError = "";
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      return { ok: true, status: response.status, waitedMs: Date.now() - started };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return { ok: false, status: null, waitedMs: Date.now() - started, error: lastError };
}

/** The tail of a log file, so a failed start explains itself in the same tool result. */
function readLogTail(file: string, maxChars: number): string {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return "";
  }
}

/**
 * GUI apps launched from Explorer inherit a stale PATH. The owner's Rust toolchain
 * lives at %USERPROFILE%\.cargo\bin while `cargo` is "not recognized" inside
 * run_command; the same is true of common user package-manager bins. `spawnCaptured`
 * uses the shared augmented PATH helper from `../toolchain-path`.
 */

function isSearchOrListingCommand(command: string): boolean {
  const segments = String(command || "")
    .split(/(?:&&|\|\||&|;)/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (!segments.length) return false;
  return segments.every((segment) =>
    /^(?:cd|pushd|echo|where(?:\.exe)?|dir|type|rg|grep|findstr|find|cat|head|tail|sort)\b/i.test(segment),
  );
}

/**
 * Classify a non-zero exit that is the command's NORMAL answer rather than a
 * failure. Search/listing tools and a few query commands use exit 1 to mean
 * "nothing matched"/"differences exist"; pytest uses exit 5 for "no tests
 * collected". The caller still gets the real exit code and output; it is simply
 * not counted as a failed build/test.
 */
export function classifyExpectedCommandOutcome(
  command: string,
  exitCode: number | null,
  output: string,
): { observation: true; note: string } | null {
  const cmd = String(command || "").trim();
  if (!cmd) return null;
  const text = String(output || "");
  if (/is not recognized as an internal or external command|command not found|: not found\b/i.test(text)) {
    return null;
  }
  // Curl's transport codes: 6 = couldn't resolve host, 7 = couldn't connect,
  // 28 = operation timed out. These are environment/network observations, not
  // compiler or test failures. The output still reports the exact failure.
  if ((exitCode === 6 || exitCode === 7 || exitCode === 28) && /\b(?:curl|wget)\b/i.test(cmd)) {
    return {
      observation: true,
      note: "network transport failure (DNS/connection/timeout) — target did not answer; choose another source or fix the URL",
    };
  }
  if (exitCode !== 1 && exitCode !== 5) return null;
  // A diagnostic chain that pipes into a search/listing tool exits 1 when that
  // final stage finds nothing. It is still an observation even when earlier
  // stages were diagnostic commands.
  if (
    exitCode === 1 &&
    /\|\s*(?:findstr|rg|grep|find)\b/i.test(cmd) &&
    !/\b(?:failed|error)\b/i.test(text)
  ) {
    return { observation: true, note: "pipeline search found no matching result" };
  }
  if (exitCode === 5 && /^(?:pytest|py\.test)\b/i.test(cmd)) {
    return { observation: true, note: "pytest exit 5 = no tests collected" };
  }
  if (exitCode === 1 && /\bgit\s+(?:diff\s+.*(?:--quiet|--exit-code)|grep\b)/i.test(cmd)) {
    return {
      observation: true,
      note: /\bgit\s+diff\b/i.test(cmd)
        ? "git diff --quiet/--exit-code exit 1 = differences present"
        : "git grep exit 1 = no match",
    };
  }
  if (exitCode === 1 && isSearchOrListingCommand(cmd)) {
    return { observation: true, note: "search/listing exit 1 = no match or no result" };
  }
  return null;
}

/**
 * POSIX habits die hard: `head`, `tail`, `cat` and `ls` are not cmd.exe builtins.
 * Instead of returning "not recognized" and losing the command, expose tiny
 * per-user .cmd shims on the shell PATH. They handle both a file argument and a
 * piped stdin stage (`curl ... | head -n 20`).
 */
function ensurePosixShellShims(): string | null {
  if (process.platform !== "win32") return null;
  const dir = path.join(claspHome(), "bin", "posix-shims");
  try {
    fs.mkdirSync(dir, { recursive: true });
    const files: Record<string, string> = {
      "head.cmd": [
        "@echo off",
        "setlocal",
        "set \"N=10\"",
        "if /I \"%~1\"==\"-n\" (",
        "  set \"N=%~2\"",
        "  shift",
        "  shift",
        ")",
        "if /I \"%~1\"==\"-n%~2\" (",
        "  set \"N=%~2\"",
        "  shift",
        ")",
        "if \"%~1\"==\"\" (",
        "  powershell -NoProfile -ExecutionPolicy Bypass -Command \"$input | Select-Object -First %N%\"",
        ") else (",
        "  powershell -NoProfile -ExecutionPolicy Bypass -Command \"Get-Content -LiteralPath \\\"%~1\\\" -TotalCount %N%\"",
        ")",
      ].join("\r\n"),
      "tail.cmd": [
        "@echo off",
        "setlocal",
        "set \"N=10\"",
        "if /I \"%~1\"==\"-n\" (",
        "  set \"N=%~2\"",
        "  shift",
        "  shift",
        ")",
        "if /I \"%~1\"==\"-n%~2\" (",
        "  set \"N=%~2\"",
        "  shift",
        ")",
        "if \"%~1\"==\"\" (",
        "  powershell -NoProfile -ExecutionPolicy Bypass -Command \"$input | Select-Object -Last %N%\"",
        ") else (",
        "  powershell -NoProfile -ExecutionPolicy Bypass -Command \"Get-Content -LiteralPath \\\"%~1\\\" -Tail %N%\"",
        ")",
      ].join("\r\n"),
      "cat.cmd": [
        "@echo off",
        "if \"%~1\"==\"\" (",
        "  powershell -NoProfile -ExecutionPolicy Bypass -Command \"$input\"",
        ") else (",
        "  type %*",
        ")",
      ].join("\r\n"),
      "ls.cmd": "@echo off\r\ndir %*",
    };
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, name);
      try {
        if (!fs.existsSync(file) || fs.statSync(file).size < 20) fs.writeFileSync(file, content);
      } catch {
        /* a read-only profile still executes commands without the shim */
      }
    }
    return dir;
  } catch {
    return null;
  }
}

/**
 * A Rust project without its own rust-toolchain.toml inherits rustup's default,
 * which can be an old stable (measured: 1.70) and cannot parse edition-2024
 * dependency manifests. If rustup has a newer installed toolchain, retry the
 * cargo command under it once instead of failing the whole build.
 */
let rustToolchainCache: { at: number; value: string | null } | null = null;

function latestInstalledRustToolchain(): string | null {
  if (rustToolchainCache && Date.now() - rustToolchainCache.at < 5 * 60_000) return rustToolchainCache.value;
  const candidates = process.platform === "win32"
    ? [path.join(process.env.USERPROFILE || "", ".cargo", "bin", "rustup.exe"), "rustup.exe", "rustup"]
    : [path.join(process.env.HOME || "", ".cargo", "bin", "rustup"), "rustup"];
  for (const executable of candidates) {
    if (!executable) continue;
    try {
      const output = execFileSync(executable, ["toolchain", "list"], {
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }).toString();
      const versions = output
        .split(/\r?\n/)
        .map((line) => line.match(/^\s*(\d+\.\d+\.\d+)/)?.[1])
        .filter((version): version is string => !!version)
        .sort((a, b) => {
          const pa = a.split(".").map(Number);
          const pb = b.split(".").map(Number);
          return (pb[0] - pa[0]) || (pb[1] - pa[1]) || (pb[2] - pa[2]);
        });
      if (versions.length) {
        rustToolchainCache = { at: Date.now(), value: versions[0] };
        return versions[0];
      }
    } catch {
      /* try the next rustup spelling */
    }
  }
  rustToolchainCache = { at: Date.now(), value: null };
  return null;
}

/**
 * Does this command target a directory that already declares a Rust toolchain?
 * rustup honors `rust-toolchain.toml` / `rust-toolchain`; an explicit pin must win
 * over CLASP's newer-installed-toolchain default.
 */
function commandRustWorkingDir(command: string, root: string): string {
  const match = String(command || "").match(/^\s*(?:cd|pushd)(?:\s+\/d)?\s+(?:"([^"]+)"|([^\s&|]+))/i);
  const raw = match?.[1] || match?.[2];
  if (!raw) return path.resolve(root);
  try {
    return path.resolve(root, raw);
  } catch {
    return path.resolve(root);
  }
}

function hasRustToolchainPin(command: string, root: string): boolean {
  let dir = commandRustWorkingDir(command, root);
  const stop = path.resolve(root);
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(dir, "rust-toolchain.toml")) || fs.existsSync(path.join(dir, "rust-toolchain"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (path.relative(stop, parent).startsWith("..")) break;
    dir = parent;
  }
  return false;
}

/**
 * Pick the installed Rust toolchain a cargo/rustc command should use.
 *
 * Project pin wins (return null so rustup reads the file). Without a pin, the
 * newest installed toolchain is selected through RUSTUP_TOOLCHAIN, so a modern
 * dependency graph is not forced through an old default. Explicit `cargo +tool`
 * also wins.
 */
function selectInstalledRustToolchain(command: string, root: string): string | null {
  if (!/\b(?:cargo|rustc)\b/i.test(command)) return null;
  if (/\bcargo\s+\+[A-Za-z0-9._-]+/i.test(command)) return null;
  if (hasRustToolchainPin(command, root)) return null;
  return latestInstalledRustToolchain();
}

function spawnCaptured(
  executable: string,
  args: string[],
  root: string,
  timeoutSeconds: number,
  detached: boolean,
  /**
   * Pass `args` to Windows EXACTLY as written, skipping libuv's command-line quoting.
   *
   * MEASURED (live `run_mus2zgiw_kjzeyo`, 2026-10-03T09:59:32, the NORDFIX workspace) — the defect this
   * exists for. `more +29 "src\components\AppShell.tsx"` came back
   * `run_command failed (exit 1): [stderr] Cannot access file C:\src\components\AppShell.tsx\`, i.e. a
   * RELATIVE path resolved against the DRIVE ROOT — which reads as a cwd bug and is not one (the same
   * run's unquoted `type src\components\AppShell.tsx` succeeded from the same cwd).
   *
   * The mechanism: the whole command line was handed to cmd as ONE argv element with libuv's default
   * quoting, which escapes interior quotes CRT-style (`\"…\"`). cmd.exe has no backslash escape, so it
   * strips the outer pair and re-parses `\"src\…\"` with its own rules; the target program receives
   * `\src\components\AppShell.tsx\` — quotes gone — and a leading `\` is drive-rooted. Any double-quoted
   * argument in a run_command was mangled this way; `findstr /n "^" … | findstr /b /r "^[345][0-9]:"`
   * failed identically and silently (both stages matched nothing and wrote nothing, hence
   * "exit 1 — no output").
   *
   * The `cmd /d /s /c "<command>"` spelling with verbatim arguments is Node's own `exec` form: the outer
   * quotes are stripped as a pair by `/s`, and every interior quote reaches cmd untouched. It is applied
   * ONLY to the cmd/sh fallback — the `python -c` and `node -e` hoists pass real argv and would be broken
   * by verbatim. The flag is ignored on POSIX.
   */
  verbatim: boolean = false,
  envOverrides: Record<string, string> = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd: root,
      env: (() => {
        const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") || "PATH";
        const shimDir = ensurePosixShellShims();
        const inherited = augmentedToolchainPath(process.env[pathKey]);
        return {
          ...process.env,
          ...envOverrides,
          [pathKey]: [shimDir, inherited].filter(Boolean).join(path.delimiter),
          CI: "1",
          GIT_TERMINAL_PROMPT: "0",
        };
      })(),
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      windowsHide: true,
      ...(verbatim && process.platform === "win32" ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeoutMs = Math.min(Math.max(1, timeoutSeconds), MAX_TIMEOUT_S) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: null,
        output: `failed to start: ${err.message}`,
        stdout: "",
        stderr: err.message,
        timedOut,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const combined =
        stdout + (stderr ? (stdout ? "\n" : "") + `[stderr]\n${stderr}` : "");
      resolve({
        exitCode: code,
        output: capOutput(combined),
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

/** Run a shell command non-interactively with cwd=root. Never throws. */
export function executeCommand(
  command: string,
  root: string,
  timeoutSeconds: number = DEFAULT_TIMEOUT_S,
  envOverrides: Record<string, string> = {},
): Promise<ExecResult> {
  // XML/text transports may wrap a command in blank lines. cmd /c otherwise
  // executes the empty first line and returns 0 without running the command.
  command = command.trim();
  if (!command) return Promise.resolve({ exitCode: null, output: "empty command", stdout: "", stderr: "empty command", timedOut: false });
  const pythonDashC = splitPythonDashC(command);
  if (pythonDashC) {
    return spawnCaptured(pythonDashC.executable, ["-c", pythonDashC.code], root, timeoutSeconds, false, false, envOverrides);
  }
  // The Node half of the same repair: a lone `node -e "…"` is spawned as argv so the shell cannot
  // re-split its contents. See splitNodeDashE for why only a quote-free body qualifies.
  const nodeDashE = splitNodeDashE(command);
  if (nodeDashE) {
    return spawnCaptured(nodeDashE.executable, nodeDashEArgv(nodeDashE), root, timeoutSeconds, false, false, envOverrides);
  }
  const isWin = process.platform === "win32";
  // Windows: cmd /d /s /c "<command>" with VERBATIM arguments — see `spawnCaptured` for the measured
  // defect (every double-quoted argument arrived mangled) and why `/s` plus the outer pair is the fix.
  return spawnCaptured(
    isWin ? "cmd" : "sh",
    isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
    root,
    timeoutSeconds,
    !isWin,
    isWin,
    envOverrides,
  );
}

// ---------------------------------------------------------------------------
// run_tests detection
// ---------------------------------------------------------------------------

/**
 * The project's own verification command, read from the project's own
 * configuration (package.json test script, Cargo.toml, go.mod, Makefile test
 * target, pytest markers). Exported so the end-of-run host verification
 * (`src/core/agent/host-verification.ts`) reuses THIS detector instead of
 * growing a second one that could silently diverge.
 */
export function detectTestCommand(root: string): string | null {
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) return "npm test";
    } catch {
      // fall through to other detectors
    }
  }
  if (fs.existsSync(path.join(root, "Cargo.toml"))) return "cargo test";
  if (fs.existsSync(path.join(root, "go.mod"))) return "go test ./...";
  if (fs.existsSync(path.join(root, "Makefile"))) {
    try {
      const mk = fs.readFileSync(path.join(root, "Makefile"), "utf8");
      if (/^test\s*:/m.test(mk)) return "make test";
    } catch {
      // ignore
    }
  }
  const pytestMarkers = ["pytest.ini", "tox.ini", "pyproject.toml", "setup.cfg", "tests"];
  if (pytestMarkers.some((f) => fs.existsSync(path.join(root, f)))) {
    const venvPython = process.platform === "win32"
      ? path.join(root, ".venv", "Scripts", "python.exe")
      : path.join(root, ".venv", "bin", "python");
    const python = fs.existsSync(venvPython) ? `"${venvPython}"` : "python";
    return `${python} -m pytest -q`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerShellTools(
  registry: Registry,
  opts?: {
    /** When true, package installs skip the approval prompt (still use project .venv). */
    getAutoApproveInstalls?: () => boolean;
  },
): void {
  registry.register({
    name: "run_command",
    description:
      "Run a shell command in the project root (non-interactive, output capped, timeout enforced). " +
      "On Windows this is cmd.exe /c except a lone python/py -c script, which is spawned as argv so quotes stay intact. " +
      "Use cmd syntax (dir, findstr, &&), not PowerShell cmdlets, unless you deliberately invoke powershell -NoProfile -Command \"...\". On POSIX this is sh -c. " +
      "Never confuse the shell with GUI apps. " +
      "Do NOT launch Chrome/Edge/Firefox or `start http://…` / open HTML in an OS browser — use browse_page " +
      "(look/inspect) or open_preview (show user) in CLASP Live. " +
      "Do NOT hash, byte-count, or line-count a project file (python -c hashlib, certutil -hashfile, find /c /v \"\"). " +
      "Do NOT sample image pixels with PIL/Image.getpixel — use inspect_artifact or read_file. " +
      "read_file already returns full sha256, byte size, and line count. " +
      "Use to reproduce bugs, build, typecheck, start scripts, inspect logs — core for multi-file debugging. " +
      "Dangerous commands require approval; catastrophic ones are refused. " +
      "Package installs (npm/pip/npx skills) need approval unless SETUP auto-approve installs is on; " +
      "Python installs always target the project .venv (never global).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "the exact shell command to run" },
        timeoutSeconds: {
          type: "integer",
          description:
            "how long to wait before killing it. Omit and the wait is derived from the command: build/install/test/compile " +
            `get ${SLOW_TIMEOUT_S}s, everything else ${DEFAULT_TIMEOUT_S}s. State one when you know better than that shape.`,
        },
        retryOnTimeout: {
          type: "boolean",
          description:
            "default true. When a command is cut off and its own output shows it was working, it is re-run ONCE with a longer " +
            "wait (up to 900s) so you get one outcome instead of a partial state. Set false for a command you do not want run twice. " +
            "Commands whose repetition is unsafe (publish, git commit/push, rm, migrate, deploy) are never retried whatever this says.",
        },
        /**
         * A SERVER IS NOT A COMMAND.
         *
         * MEASURED (the owner's own session, 2026-09-21): the model tried to start a dev server
         * with `start /b … & timeout /t 7 /nobreak > nul & curl …` — cmd answered "Input
         * redirection is not supported", the sleep was not a wait, the port was still dead
         * (code=000), and it burned turns switching ports. `spawnCaptured` cannot help: it waits
         * for the process to CLOSE and then kills the tree, which is the opposite of a server.
         */
        background: {
          type: "boolean",
          description:
            "run a long-lived process (dev server, watcher) without waiting for it; returns immediately with its pid and logs to .clasp/background.log. Use with readyUrl so the call also proves the process is serving.",
        },
        readyUrl: {
          type: "string",
          description:
            "with background:true — poll this URL until it answers (any HTTP status counts as up) and report the status and how long it took. This is the readiness proof, so no sleep-and-hope is needed.",
        },
        readyTimeoutSeconds: {
          type: "integer",
          description: "with readyUrl — how long to wait for the first answer (default 30, max 300)",
        },
      },
      required: ["command"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      let command = String(args.command ?? "").trim();
      if (!command) return { ok: false, output: "", error: "command must contain an executable command" };
      // A shell command naming a secret file is refused before anything runs: it is the
      // one route that reaches a value without any file tool, so the path policy never
      // sees it. See tools/fs.ts for the file-tool half and
      // core/security/secrets.ts for the evidence-boundary backstop.
      if (commandNamesSecretFile(command)) {
        return { ok: false, output: "", error: SECRET_COMMAND_REFUSAL };
      }
      if (
        ctx.commandAllowlist &&
        !ctx.commandAllowlist.some((allowed) => String(allowed).trim() === command.trim())
      ) {
        return {
          ok: false,
          output: "",
          error: ctx.commandAllowlist.length
            ? `command is outside this controlled run; allowed: ${ctx.commandAllowlist.join(" | ")}`
            : "shell commands are unavailable in this controlled run",
        };
      }
      const installNotes: string[] = [];
      const globalChange = isGlobalDependencyChange(command);
      if (globalChange) {
        /**
         * GLOBAL CHANGES NEVER INHERIT AUTO-APPROVAL.
         *
         * Package-install auto-approval and a per-run Full Access grant are
         * workspace-scoped conveniences. Installing a global npm package, cargo
         * binary, rustup toolchain, system package or persistent environment
         * variable is a permanent machine/user change, so it asks for its own
         * exact, explicit approval every time.
         */
        const decision = await ctx.approval({
          tool: "run_command",
          args: { command },
          summary: command,
          reason: globalDependencyChangeReason(command),
          title: "GLOBAL MACHINE CHANGE",
          explicit: true,
        });
        if (decision === "deny" || decision === null) {
          return {
            ok: false,
            output: "",
            error: "denied by user: global dependency/toolchain changes require explicit approval",
          };
        }
        installNotes.push("explicit approval for this exact global change");
      } else if (isPackageInstallCommand(command)) {
        const rewritten = rewriteInstallForProjectEnv(command, ctx.root);
        if (rewritten.error) {
          return { ok: false, output: "", error: rewritten.error };
        }
        command = rewritten.command;
        installNotes.push(...rewritten.notes);
      }
      const { level, reason } = classifyCommand(command, ctx.root);
      if (level === "blocked") {
        return { ok: false, output: "", error: `refused (blocked): ${reason}` };
      }
      const isInstall = isPackageInstallCommand(command) || installNotes.length > 0 || isGlobalDependencyChange(command);
      const autoInstall = opts?.getAutoApproveInstalls?.() === true;
      if (!globalChange && (level === "risky" || (isInstall && !autoInstall))) {
        if (!(isInstall && autoInstall)) {
          const decision = await ctx.approval({
            tool: "run_command",
            args: { command },
            summary: command,
            reason:
              reason ||
              (isInstall
                ? "installs packages into this project (.venv / node_modules)"
                : "needs approval"),
          });
          if (decision === "deny") {
            return {
              ok: false,
              output: "",
              error: `denied by user: ${reason || "package install"}`,
            };
          }
        }
      }
      // ---- BACKGROUND: a server is not a command -------------------------------
      // Returns as soon as the process is started, then — when the caller named a URL —
      // polls until that URL answers, so ONE call both starts the server and proves it is
      // serving. The log is appended to .clasp/background.log for the case where it does not.
      if (args.background === true) {
        /**
         * ONE DEV SERVER PER PROJECT.
         *
         * MEASURED (27B e2e, 2026-11-27): a server was already running for the project,
         * the model started `npm run dev` again, Vite silently moved to :5174, and the
         * model then researched the new port and lost the thread. If the project already
         * has a reachable app URL, reuse it and say so instead of spawning a second one.
         */
        const requestedReadyUrl = String(args.readyUrl ?? "").trim();
        if (requestedReadyUrl) {
          const existingAppUrl = getProjectAppUrl(ctx.root);
          if (existingAppUrl) {
            const reuse = await waitForHttp(existingAppUrl, 1_500);
            if (reuse.ok) {
              return {
                ok: true,
                output:
                  `A dev server is already running at ${existingAppUrl} — reusing it instead of starting another.\n` +
                  `Inspect it with inspect_artifact({path:"${existingAppUrl}"}) or browse_page ${existingAppUrl}. ` +
                  "Do not start a second server: a second Vite instance silently moves to another port and the page you inspect may be the old one.",
                data: {
                  background: true,
                  pid: null,
                  log: null,
                  ready: true,
                  reachable: true,
                  status: reuse.status,
                  reusedAppUrl: existingAppUrl,
                },
              };
            }
          }
        }
        const started = spawnBackground(command, ctx.root);
        if (started.pid === null) {
          // Even the failure carries the log path and the reason, so the caller can read what the
          // shell said instead of guessing why there is no pid. A result that reports failure with
          // no `data` is what made the probe read `ready=undefined` and misname this as "the branch
          // was not reached" — the branch WAS reached; the start was refused.
          const failedTail = readLogTail(started.log, 1_000);
          return {
            ok: false,
            output: failedTail ? `--- log tail ---\n${failedTail}` : "",
            error: `could not start in background: ${started.error || "unknown error"}`,
            data: {
              background: true,
              pid: null,
              log: started.log,
              ready: false,
              status: null,
              level: isInstall ? "risky" : level,
            },
          };
        }
        const readyUrl = String(args.readyUrl ?? "").trim();
        const waitMs = Math.min(Math.max(1, Number(args.readyTimeoutSeconds ?? 30)), 300) * 1000;
        let ready = false;
        let status: number | null = null;
        let readiness = "";
        if (readyUrl) {
          const poll = await waitForHttp(readyUrl, waitMs);
          ready = poll.ok;
          status = poll.status;
          if (poll.ok) rememberProjectAppUrl(ctx.root, readyUrl);
          readiness = poll.ok
            ? `\n${poll.status !== null && poll.status < 400 ? "READY" : "REACHABLE, APPLICATION ERROR"} after ${(poll.waitedMs / 1000).toFixed(1)}s — HTTP ${poll.status} at ${readyUrl}. ` +
              `The server is up: look at it with browse_page ${readyUrl} (CLASP Live) and fix what the page reports, ` +
              "rather than probing it with scripts."
            : `\nNOT ANSWERING after ${(poll.waitedMs / 1000).toFixed(1)}s at ${readyUrl}` +
              (poll.error ? ` (${poll.error})` : "") +
              ". Read the log tail below, fix the cause, then start it again.";
        }
        const tail = readLogTail(started.log, 2_000);
        const output = [
          `started in background — pid ${started.pid}`,
          `log: ${path.relative(ctx.root, started.log) || started.log} (appended)`,
          `command: ${command}`,
          readiness.trim(),
          tail ? `--- log tail ---\n${tail}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        return {
          ok: true,
          output,
          data: {
            background: true,
            pid: started.pid,
            log: started.log,
            ready: ready && status !== null && status < 400,
            reachable: ready,
            status,
            level: isInstall ? "risky" : level,
          },
        };
      }

      /**
       * THE WAIT, DECIDED FROM THE COMMAND AND THEN FROM THE TERMINAL.
       *
       * Explicit `timeoutSeconds` wins. Otherwise the default comes from the command's shape (a
       * build gets 600 s, a status read 120 s). If it is cut off ANYWAY and the terminal shows the
       * work was progressing, it is re-run once with a longer budget, because the caller asked for
       * one outcome — not for a partial state to reason about.
       */
      const explicitTimeout =
        args.timeoutSeconds === undefined || args.timeoutSeconds === null
          ? null
          : Math.max(1, Math.min(MAX_DERIVED_TIMEOUT_S, Number(args.timeoutSeconds) || DEFAULT_TIMEOUT_S));
      const firstWait = explicitTimeout ?? deriveTimeoutSeconds(command);
      const retryAllowed = args.retryOnTimeout !== false && explicitTimeout === null;
      const installManifest = () => {
        const hash = createHash("sha256");
        for (const file of ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"]) {
          const target = path.join(ctx.root, file);
          hash.update(file);
          try { hash.update(fs.readFileSync(target)); } catch { hash.update("<absent>"); }
        }
        return hash.digest("hex");
      };
      const manifestBefore = isInstall ? installManifest() : "";
      const executionStarted = Date.now();
      const rustSelected = selectInstalledRustToolchain(command, ctx.root) || "";
      const rustEnv: Record<string, string> = rustSelected ? { RUSTUP_TOOLCHAIN: rustSelected } : {};
      let result = await executeCommand(command, ctx.root, firstWait, rustEnv);
      let waitUsed = firstWait;
      let retriedFrom: number | null = null;
      if (result.timedOut && retryAllowed && shouldRetryWithLongerWait(command, result.output, result.stderr)) {
        retriedFrom = waitUsed;
        waitUsed = retryTimeoutSeconds();
        result = await executeCommand(command, ctx.root, waitUsed, rustEnv);
      }
      // Old rustup default, modern dependency manifests. Retry once under the
      // newest installed Rust toolchain and report which toolchain was used.
      let rustRetriedWith = "";
      if (
        result.exitCode !== 0 &&
        /\bcargo\b/i.test(command) &&
        /(?:edition\s*key|2024|older than the .{0,12}edition|failed to parse the .{0,40}edition)/i.test(result.output || result.stderr)
      ) {
        const newer = latestInstalledRustToolchain();
        if (newer && newer !== rustSelected) {
          result = await executeCommand(command, ctx.root, waitUsed, { RUSTUP_TOOLCHAIN: newer });
          rustRetriedWith = newer;
        }
      }
      const retryNote = retriedFrom !== null
        ? `[wait] cut off at ${retriedFrom}s while the output showed it working; re-ran with ${waitUsed}s` +
          (result.timedOut
            ? " — and it was cut off AGAIN. It needs longer than this tool can wait: narrow the command (one target, one package) or run it with `background: true` and read its log.\n"
            : ` — completed on the second wait.\n`)
        : "";
      const rustNote = rustRetriedWith
        ? `[rust] the default toolchain could not parse the project manifests; re-ran with installed Rust ${rustRetriedWith} (RUSTUP_TOOLCHAIN).\n`
        : rustSelected
          ? `[rust] using installed Rust ${rustSelected} for this command (project has no toolchain pin).\n`
          : "";
      const notePrefix = installNotes.length
        ? `[project env] ${installNotes.join("; ")}\n`
        : "";
      const stderrNote =
        result.stderr.trim() && result.exitCode === 0 && !result.timedOut
          ? "[stderr was non-empty; that is not proof of success]\n"
          : "";
      // A cut-off command still explains itself: the tail of what it DID say is the difference
      // between "it hung" and "it was working and needed longer".
      const timeoutTail =
        result.timedOut && result.output.trim()
          ? `\n--- output before the cut-off ---\n${capOutput(result.output).slice(-2_000)}`
          : "";
      const header = result.timedOut
        ? `command timed out after ${waitUsed}s and was killed`
        : `exit code ${result.exitCode ?? "unknown"} (elapsed ${((Date.now() - executionStarted) / 1000).toFixed(2)}s; timeout ${waitUsed}s)`;
      const body = `${notePrefix}${stderrNote}${retryNote}${rustNote}${header}\n${result.output}${timeoutTail}`.trim();
      const ok = !result.timedOut && result.exitCode === 0;
      const expectedOutcome = !result.timedOut
        ? classifyExpectedCommandOutcome(command, result.exitCode, result.output)
        : null;
      if (ok || expectedOutcome) {
        const observationNote = expectedOutcome
          ? `[${expectedOutcome.note} — an observation, not a failed build]\n`
          : "";
        return {
          ok: true,
          output: observationNote + body,
          data: {
            level: isInstall ? "risky" : level,
            exitCode: result.exitCode,
            ...(expectedOutcome ? { expectedExitObservation: true, observationOnly: true } : {}),
            timedOut: result.timedOut,
            waitSeconds: waitUsed,
            elapsedMs: Date.now() - executionStarted,
            waitDerived: explicitTimeout === null,
            ...(retriedFrom !== null ? { retriedFromSeconds: retriedFrom } : {}),
            projectEnv: installNotes,
            ...(isInstall ? { workspaceChanged: manifestBefore !== installManifest() || !/\bup to date\b/i.test(result.stdout) || /\b(?:added|removed|changed)\s+\d+\s+packages?\b/i.test(result.stdout) } : {}),
            stderrPresent: result.stderr.trim().length > 0,
          },
        };
      }
      const errDetail =
        result.timedOut
          ? `timed out after ${waitUsed}s` + (retriedFrom !== null ? ` (re-ran from ${retriedFrom}s)` : " (raise timeoutSeconds, or use background:true for a long job)")
          : `exit ${result.exitCode ?? "null"}`;
      const snippet = (result.output || "").trim().slice(0, 4000);
      // The shell's own wording for "that program does not exist here". Measured on
      // Windows: `ls`/`cat` produce a bare cmd.exe error, which a model that habitually
      // writes POSIX commands will simply retry. The hint names this machine's shell
      // (the same fact the prompt carries) and the harness's own file tools, so the
      // recovery does not depend on memorising a translation table.
      const unknownProgram = /is not recognized as an internal or external command|command not found|: not found\b/i.test(
        result.output || "",
      );
      const dialectHint = unknownProgram
        ? ` The shell did not recognise that program. run_command uses ${
            process.platform === "win32"
              ? "cmd.exe /c (dir, type, findstr, del, &&) — not POSIX sh"
              : "sh -c"
          }; prefer CLASP's own file tools (read_file, list_files, search_files, write_file, delete_file) when a shell utility is not the point of the task.`
        : "";
      /**
       * THE SHELL MANGLED IT, RATHER THAN THE COMMAND FAILING.
       *
       * Measured (run_mueb52jm_5h9g6l): three calls came back as `Unterminated string constant` and
       * `Invalid or unexpected token` with cmd's byte offsets, and the run could not act on any of
       * them — it composed more variants of the same broken shape. The command cannot be repaired
       * after the fact, so the hint names the RULE and the working alternative.
       */
      const quotingHint = shellSyntaxFailure(result.output || "") ? shellQuotingHint(command) : "";
      return {
        ok: false,
        output: body,
        error: snippet
          ? `run_command failed (${errDetail}): ${snippet}${dialectHint}${quotingHint}`
          : `run_command failed (${errDetail}) — no output${dialectHint}${quotingHint}`,
        data: {
          level: isInstall ? "risky" : level,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          waitSeconds: waitUsed,
          waitDerived: explicitTimeout === null,
          ...(retriedFrom !== null ? { retriedFromSeconds: retriedFrom } : {}),
          projectEnv: installNotes,
          stderrPresent: result.stderr.trim().length > 0,
        },
      };
    },
    toolsets: ["shell"],
  });

  registry.register({
    name: "run_tests",
    description:
      "Detect and run the project's test suite (npm test, cargo test, go test, make test, or pytest). " +
      "Prefer this after a fix when a suite exists. Skips with a message when no runner is detected " +
      "(then use run_command with the project's real check).",
    parameters: { type: "object", properties: {} },
    handler: async (_args, ctx: ToolContext): Promise<ToolResult> => {
      const command = detectTestCommand(ctx.root);
      if (!command) {
        return {
          ok: true,
          output: "no test runner detected (no package.json test script, no pytest markers) — skipping",
          data: { skipped: true },
        };
      }
      const result = await executeCommand(command, ctx.root, 300);
      return {
        ok: !result.timedOut && result.exitCode === 0,
        output: `$ ${command}\n${result.timedOut ? "timed out\n" : ""}${result.output}`.trim(),
        data: { command, exitCode: result.exitCode, timedOut: result.timedOut },
      };
    },
    toolsets: ["shell"],
  });
}

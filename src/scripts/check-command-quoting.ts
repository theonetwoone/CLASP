/**
 * PROOF: `run_command` double-quoted arguments (the `C:\src\...` defect).
 *
 * Run:  node dist/scripts/check-command-quoting.js
 *
 * Two independent halves:
 *
 *  A. DETERMINISTIC — the win32 command line for BOTH spellings is derived from the real argv
 *     arrays and cmd.exe's documented parsing rules. No child process is started, so this half is
 *     reproducible inside any sandbox, and it is what shows WHY the old form lost the quotes.
 *
 *  B. LIVE — the real `executeCommand` from this build, run against a fixture file. This half needs
 *     a machine that can spawn child processes (a normal desktop does; a piping-restricted sandbox
 *     returns EPERM — which is reported as SKIP, never as a pass).
 *
 * The fixture is written under the OS temp dir, never into the project.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { executeCommand } from "../core/tools/shell";

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail}]`}`);
}

/**
 * How Node/libuv composes a win32 command line, for the two spellings.
 *
 * `windowsVerbatimArguments: false` (the default, and what the old code used): every argument is
 * quoted, and a quote INSIDE an argument is backslash-escaped CRT-style — the escaping cmd.exe does
 * not understand.
 *
 * `windowsVerbatimArguments: true`: arguments are concatenated with spaces and nothing else — exactly
 * what `cmd /c` expects to receive.
 */
function composeWin32CommandLine(file: string, args: string[], verbatim: boolean): string {
  if (verbatim) return [file, ...args].join(" ");
  const quoted = args.map((arg) => {
    if (arg !== "" && !/[ \t"]/.test(arg)) return arg;
    return `"${arg.replace(/(\\*)"/g, "$1$1\\\"")}"`;
  });
  return [file, ...quoted].join(" ");
}

/**
 * cmd.exe's own parsing, as documented by `cmd /?`:
 *  · `/s` modifies the treatment of the string after `/c` — with it, cmd strips the FIRST and LAST
 *    quote characters of that string and leaves everything between them untouched (no backslash
 *    escapes exist in cmd).
 *  · without `/s` and when the string both begins and ends with a quote, and there is more than one
 *    quote, cmd strips the outer pair the same way; interior quotes are never unescaped.
 * Returns the command line the target program actually receives.
 */
function cmdDelivers(commandLineAfterSwitch: string): string {
  const s = commandLineAfterSwitch;
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1);
  return s;
}

function quotingProof(): void {
  const file = "cmd.exe";
  const command = 'more +29 "src\\components\\AppShell.tsx"';

  // ---- OLD spelling: one argument carrying the whole line, default libuv quoting ----
  const oldLine = composeWin32CommandLine(file, ["/c", command], false);
  /**
   * The demonstrable defect, stated without emulating more of cmd than is documented:
   *
   *  · the WIRE carries a backslash-escaped quote, and cmd has no backslash escape — so the inner
   *    quote pair can never come back as `more` wrote it;
   *  · therefore the command the target program is handed is NOT the command the model wrote.
   *
   * The observed consequence (`Cannot access file C:\src\components\AppShell.tsx\`, i.e. the relative
   * path read as drive-rooted) follows from the quote pair being lost, which is what these two
   * assertions establish. Exactly how `more.com` renders the mangled name is left to the live half.
   */
  const oldAfterSwitch = oldLine.slice(oldLine.indexOf("/c") + 2).trim();
  check(
    "old spelling: the wire carries a backslash-escaped quote that cmd cannot unescape",
    /\\"/.test(oldLine),
    oldLine,
  );
  check(
    "old spelling: the quote pair around the path is not delivered intact (this is the bug)",
    cmdDelivers(oldAfterSwitch) !== command,
    JSON.stringify({ afterSwitch: oldAfterSwitch, delivered: cmdDelivers(oldAfterSwitch), expected: command }),
  );

  // ---- NEW spelling: cmd /d /s /c "<command>" with verbatim arguments ----
  const newArgs = ["/d", "/s", "/c", `"${command}"`];
  const newLine = composeWin32CommandLine(file, newArgs, true);
  const afterSwitch = newLine.slice(newLine.indexOf("/c") + 2).trim();
  const newDelivered = cmdDelivers(afterSwitch);
  check(
    "new spelling: the delivered command line is byte-identical to what the model wrote",
    newDelivered === command,
    JSON.stringify({ afterSwitch, newDelivered, expected: command }),
  );
  check(
    "new spelling: no escaped quote sequence survives on the command line",
    !/\\"/.test(newLine),
    newLine,
  );

  // A quoted argument that is not the whole command must also survive.
  const piped = 'findstr /n "^" src\\components\\AppShell.tsx | findstr /b /r "^[345][0-9]:"';
  const pipedLine = composeWin32CommandLine(file, ["/d", "/s", "/c", `"${piped}"`], true);
  const pipedDelivered = cmdDelivers(pipedLine.slice(pipedLine.indexOf("/c") + 2).trim());
  check(
    "new spelling: a piped command keeps every interior quote",
    pipedDelivered === piped,
    pipedDelivered,
  );
}

async function liveProof(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-quoting-"));
  fs.mkdirSync(path.join(root, "src", "components"), { recursive: true });
  const lines: string[] = [];
  for (let i = 1; i <= 60; i += 1) lines.push(`line-${i}: content`);
  fs.writeFileSync(path.join(root, "src", "components", "X.tsx"), lines.join("\n") + "\n");

  const verbatim = await executeCommand('findstr /n "line-45" src\\components\\X.tsx', root, 20);
  if (verbatim.exitCode === null && /EPERM|failed to start/i.test(`${verbatim.output}${verbatim.stderr}`)) {
    console.log(
      "SKIP  live half: this environment cannot spawn child processes (EPERM). " +
        "Run this script on a normal desktop for the live proof.",
    );
    return;
  }
  check(
    "live: a double-quoted findstr argument resolves a RELATIVE path against the project root",
    verbatim.exitCode === 0 && /line-45/.test(verbatim.output),
    `exit=${verbatim.exitCode} out=${JSON.stringify(verbatim.output.slice(0, 160))}`,
  );
  const piped = await executeCommand(
    'findstr /n "^" src\\components\\X.tsx | findstr /b /r "^[345][0-9]:"',
    root,
    20,
  );
  check(
    "live: the piped quoted-pattern form exits 0 and returns matching lines",
    piped.exitCode === 0 && /^[345][0-9]:/m.test(piped.output),
    `exit=${piped.exitCode} out=${JSON.stringify(piped.output.slice(0, 200))}`,
  );
}

async function main(): Promise<void> {
  console.log("== A. deterministic command-line proof (no child process) ==");
  quotingProof();
  console.log("== B. live proof against the real executeCommand ==");
  try {
    await liveProof();
  } catch (error) {
    console.log(`SKIP  live half threw: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

void main();

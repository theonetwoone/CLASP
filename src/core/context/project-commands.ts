// THE PROJECT'S OWN COMMANDS — what to run, and which of them are servers.
//
// MEASURED (owner's session run_mueb52jm_5h9g6l, nordfix, 2026-09-23): asked to redesign a frontend,
// the run probed `netstat | findstr :3100`, wiped `.next`, ran `npm run build` (216 s) and then
// `npm run start -- --port 3100` — a port the project does not use. The project's own
// `package.json` says `dev: next dev --webpack --port 4323`. The model never read it, spent the
// whole session on a server that could not serve, made ONE edit 17 minutes in, and closed
// `incomplete` with an unverified delivery. One unread line of configuration cost the task.
//
// The served context had REPOSITORY MAP, ENVIRONMENT, memory, skills and standards — and nothing
// that names a runnable command. So this is not a model failure to investigate; it is a fact the
// harness had on disk and never told it.
//
// WHAT THIS DELIBERATELY DOES NOT DO: guess. A port is reported only when the project's own script
// declares one; otherwise the block says the port is undeclared. A command is called a server only
// when its name or its program says so. Silence is better than a plausible wrong port, because a
// plausible wrong port is exactly what cost that session.
import * as fs from "fs";
import * as path from "path";

/** Script names that conventionally start a long-lived process. */
const SERVER_SCRIPT = /^(dev|start|serve|preview|watch|storybook|docs?)$/i;
/** Programs that are long-lived regardless of what the script is called. */
const SERVER_PROGRAM = /\b(next\s+dev|next\s+start|vite|webpack\s+serve|parcel|nodemon|tsx\s+watch|ts-node-dev|http-server|serve|uvicorn|gunicorn|flask\s+run|manage\.py\s+runserver|rails\s+server|php\s+-S)\b/i;
/** Commands where a long wait is EXPECTED, so a short default would kill real work. */
const SLOW_SCRIPT = /^(build|compile|bundle|dist|release|test|e2e|typecheck|lint|install|prepare|ci|verify|bench|gen)/i;
const SLOW_PROGRAM = /\b(next\s+build|tsc|vite\s+build|webpack|rollup|esbuild|electron-builder|cargo\s+build|go\s+build|docker\s+build|prisma\s+generate|playwright|cypress|jest|vitest)\b/i;

const MAX_SCRIPTS = 12;
const MAX_COMMAND_CHARS = 200;

export interface ProjectScript {
  name: string;
  command: string;
  /** A long-lived process: run it with `run_command({ background: true, readyUrl })`. */
  server: boolean;
  /** A port the script itself declares (`--port 4323`, `-p 3000`, `PORT=…`). */
  port?: number;
  /** True when the command is expected to take minutes (build/test), not seconds. */
  slow: boolean;
}

export interface ProjectCommands {
  /** The package manager the project actually has a lockfile for. */
  packageManager: "pnpm" | "yarn" | "bun" | "npm" | "none";
  scripts: ProjectScript[];
  /** The declared dev/test entry points, when present. */
  devScript?: ProjectScript;
  testScript?: ProjectScript;
  /** True when the project has a package.json but no scripts to run. */
  packageJsonWithoutScripts: boolean;
}

function readPackageJson(root: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function detectPackageManager(root: string): ProjectCommands["packageManager"] {
  const has = (file: string) => {
    try {
      return fs.existsSync(path.join(root, file));
    } catch {
      return false;
    }
  };
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("bun.lockb") || has("bun.lock")) return "bun";
  if (has("package-lock.json")) return "npm";
  return has("package.json") ? "npm" : "none";
}

/**
 * The port a script declares, or nothing. Only the script's own text is read: `next dev` without a
 * `--port` starts on Next's default, and reporting that default as "the project's port" would be the
 * same class of error as the session this module exists for.
 */
export function declaredPort(command: string): number | undefined {
  const text = String(command || "");
  const patterns = [
    /--port[= ](\d{2,5})\b/i,
    /(?:^|\s)-p\s*(\d{2,5})\b/i,
    /(?:^|\s)PORT=(\d{2,5})\b/,
    /--listen[= ](?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:)?(\d{2,5})\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const port = Number(match[1]);
      if (Number.isFinite(port) && port >= 1 && port <= 65535) return port;
    }
  }
  return undefined;
}

export function isServerScript(name: string, command: string): boolean {
  return SERVER_SCRIPT.test(String(name || "")) || SERVER_PROGRAM.test(String(command || ""));
}

export function isSlowScript(name: string, command: string): boolean {
  if (isServerScript(name, command)) return false; // a server does not finish at all
  return SLOW_SCRIPT.test(String(name || "")) || SLOW_PROGRAM.test(String(command || ""));
}

/** Read the project's runnable commands. Pure filesystem read; never throws. */
export function readProjectCommands(root: string): ProjectCommands {
  const pkg = readPackageJson(root);
  const packageManager = detectPackageManager(root);
  if (!pkg) return { packageManager, scripts: [], packageJsonWithoutScripts: false };
  const rawScripts = (pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}) as Record<string, unknown>;
  const scripts: ProjectScript[] = [];
  for (const [name, value] of Object.entries(rawScripts)) {
    const command = String(value ?? "").trim();
    if (!command) continue;
    scripts.push({
      name,
      command: command.slice(0, MAX_COMMAND_CHARS),
      server: isServerScript(name, command),
      ...(declaredPort(command) !== undefined ? { port: declaredPort(command) } : {}),
      slow: isSlowScript(name, command),
    });
  }
  // Servers first (they are what a UI task needs), then slow work, then the rest — each group in
  // declaration order so the output is stable across runs.
  const rank = (script: ProjectScript) => (script.server ? 0 : script.slow ? 2 : 1);
  scripts.sort((a, b) => rank(a) - rank(b));
  return {
    packageManager,
    scripts: scripts.slice(0, MAX_SCRIPTS),
    ...(scripts.find((s) => s.name === "dev") ? { devScript: scripts.find((s) => s.name === "dev") } : {}),
    ...(scripts.find((s) => s.name === "test") ? { testScript: scripts.find((s) => s.name === "test") } : {}),
    packageJsonWithoutScripts: scripts.length === 0,
  };
}

/**
 * The block the model is served. It states the commands, which ones are servers, and the two rules
 * that were violated in the session this exists for: use `background: true` for a server, and do not
 * invent a port.
 */
export function renderProjectCommands(commands: ProjectCommands): string {
  if (commands.packageJsonWithoutScripts) {
    return [
      "## PROJECT COMMANDS",
      "This project has a package.json but declares NO scripts. There is no dev server to start and no test command to run:",
      "do not invent one. Work with the source and the build output directly.",
    ].join("\n");
  }
  if (!commands.scripts.length) return "";

  const lines = [
    "## PROJECT COMMANDS (from this project's own package.json — these are the commands that exist)",
  ];
  const runner = commands.packageManager === "npm" || commands.packageManager === "none" ? "npm run" : `${commands.packageManager} run`;
  for (const script of commands.scripts) {
    const tags = [
      script.server ? "SERVER" : "",
      script.port !== undefined ? `port ${script.port}` : "",
      script.slow ? "slow (minutes)" : "",
    ].filter(Boolean);
    lines.push(`- \`${runner} ${script.name}\`${tags.length ? ` — ${tags.join(", ")}` : ""}: ${script.command}`);
  }
  const servers = commands.scripts.filter((s) => s.server);
  if (servers.length) {
    const withPort = servers.filter((s) => s.port !== undefined);
    lines.push(
      "",
      "A SERVER IS NOT A COMMAND. Start one with `run_command({ background: true, readyUrl })` so the call returns and proves the URL answers;",
      "a foreground run waits for the process to exit, which a server never does.",
    );
    if (withPort.length) {
      lines.push(
        `THE PORT IS DECLARED ABOVE, NOT CHOSEN: use ${withPort
          .map((s) => `\`${runner} ${s.name}\` on port ${s.port}`)
          .join(" and ")}. Do not pass a different port and do not probe one you guessed.`,
      );
    } else {
      lines.push(
        "No port is declared by these scripts: read the output the server prints to find the URL it bound, rather than guessing a port.",
      );
    }
  }
  if (commands.testScript) {
    lines.push(`The project's own test command is \`${runner} ${commands.testScript.name}\` — prefer it over an improvised check.`);
  }
  return lines.join("\n");
}

/**
 * Elevated Windows system control — a curated, opt-in capability.
 *
 * Ordinary Windows control is UIA application interaction. This capability is
 * for system-level operations that need an administrator token. It is NEVER
 * ambient: when the per-run ELEVATED CONTROL toggle is off, its tools are not in
 * the model's schema and its capability is not advertised. Turning it on still
 * does not bypass UAC: every elevating call starts an elevated PowerShell through
 * `Start-Process -Verb RunAs`, so Windows asks the operator for consent.
 *
 * The curated surface (A) is fixed: status/query plus a small allowlist of
 * service/DNS operations. The arbitrary UAC shell (B) is only registered as
 * available when the developer setting explicitly allows it.
 */
import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Registry, ToolContext, ToolResult } from "./registry";

const MAX_OUTPUT_CHARS = 48_000;
const ELEVATED_TIMEOUT_MS = 180_000;
const QUERY_TIMEOUT_MS = 30_000;

export const ELEVATED_TOOL_NAMES = [
  "system_elevated_status",
  "system_elevated_query",
  "system_elevated_exec",
  "system_elevated_shell",
] as const;

function clamp(text: string): string {
  const value = String(text || "");
  return value.length > MAX_OUTPUT_CHARS
    ? value.slice(0, MAX_OUTPUT_CHARS) + `\n… capped at ${MAX_OUTPUT_CHARS} chars`
    : value;
}

function psQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function powershell(script: string, timeoutMs: number): Promise<{ ok: boolean; output: string; error?: string }> {
  return await new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const output = clamp(String(stdout || "").trim());
        const errText = String(stderr || "").trim();
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const timedOut = code === "ETIMEDOUT" || /timed out/i.test(error.message);
          resolve({
            ok: false,
            output,
            error: timedOut
              ? `elevated operation timed out after ${Math.round(timeoutMs / 1000)}s; its outcome is uncertain — inspect the state before retrying`
              : (errText || error.message || "powershell failed"),
          });
          return;
        }
        resolve({ ok: true, output: output || "(no output)" });
      },
    );
  });
}

/**
 * Run one script under a UAC-elevated PowerShell. The elevated child writes its
 * stdout/stderr to temp files; the non-elevated wrapper waits and returns them.
 * A cancelled UAC prompt is reported as not-started, never as a successful call.
 */
async function elevatedPowerShell(script: string, timeoutMs = ELEVATED_TIMEOUT_MS): Promise<{ ok: boolean; output: string; error?: string }> {
  const token = crypto.randomUUID();
  const outPath = path.join(os.tmpdir(), `clasp-elevated-${token}.out`);
  const errPath = path.join(os.tmpdir(), `clasp-elevated-${token}.err`);
  const body = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  $result = & {",
    script,
    "  }",
    `  ($result | Out-String -Width 400) | Out-File -LiteralPath ${psQuote(outPath)} -Encoding utf8`,
    "  exit 0",
    "} catch {",
    "  ($_ | Out-String) | Out-File -LiteralPath " + psQuote(errPath) + " -Encoding utf8",
    "  exit 1",
    "}",
  ].join("\n");
  const encoded = Buffer.from(body, "utf16le").toString("base64");
  const wrapper = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',${psQuote(encoded)}) -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
    "  exit $p.ExitCode",
    "} catch {",
    "  ($_ | Out-String) | Out-File -LiteralPath " + psQuote(errPath) + " -Encoding utf8",
    "  exit 2",
    "}",
  ].join("\n");
  try {
    const wrapperResult = await powershell(wrapper, timeoutMs);
    const read = (file: string): string => {
      try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
    };
    const out = read(outPath);
    const err = read(errPath);
    if (!wrapperResult.ok) {
      if (/cancel|annull|afbrudt|cancelled/i.test(err + " " + wrapperResult.error)) {
        return { ok: false, output: "", error: "UAC elevation was not approved; the elevated operation did not start" };
      }
      return { ok: false, output: clamp(out), error: wrapperResult.error || err || "elevation failed" };
    }
    if (err) return { ok: false, output: clamp(out), error: err };
    return { ok: true, output: clamp(out || "(elevated operation completed with no output)") };
  } finally {
    for (const file of [outPath, errPath]) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
}

function requireEnabled(ctx: ToolContext): string | null {
  if (!ctx.elevatedControl) return "Elevated system control was not enabled by the user for this run";
  if (process.platform !== "win32") return "Elevated system control is available on Windows only";
  return null;
}

const QUERIES: Record<string, string> = {
  services: "Get-CimInstance Win32_Service | Select-Object Name,DisplayName,State,StartMode,ProcessId | ConvertTo-Json -Depth 3 -Compress",
  processes: "Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Depth 3 -Compress",
  startup: "Get-CimInstance Win32_StartupCommand | Select-Object Name,Command,Location,User | ConvertTo-Json -Depth 3 -Compress",
  drivers: "Get-CimInstance Win32_SystemDriver | Select-Object Name,DisplayName,State,StartMode,PathName | ConvertTo-Json -Depth 3 -Compress",
  firewall: "Get-NetFirewallRule | Select-Object DisplayName,Enabled,Direction,Action,Profile | ConvertTo-Json -Depth 3 -Compress",
  hotfixes: "Get-HotFix | Select-Object HotFixID,Description,InstalledOn | ConvertTo-Json -Depth 3 -Compress",
};

const SERVICE_RE = /^[A-Za-z0-9_.-]{1,120}$/;

export function registerElevatedTools(
  registry: Registry,
  opts: { isShellAllowed: () => boolean },
): void {
  const availability = () => process.platform === "win32";
  registry.register({
    name: "system_elevated_status",
    description:
      "Read the current Windows identity, administrator/UAC status, OS version and whether this process is already elevated. Read-only; does not trigger UAC.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    toolsets: ["system-elevated"],
    tier: "shell",
    availability,
    handler: async (_args, ctx): Promise<ToolResult> => {
      const blocked = requireEnabled(ctx);
      if (blocked) return { ok: false, output: "", error: blocked };
      const script = [
        "$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
        "$p = New-Object Security.Principal.WindowsPrincipal($id)",
        "$lua = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -Name EnableLUA -ErrorAction SilentlyContinue).EnableLUA",
        "[pscustomobject]@{",
        "  user = $id.Name",
        "  isAdmin = $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
        "  uacEnabled = $lua",
        "  computer = $env:COMPUTERNAME",
        "  os = [Environment]::OSVersion.VersionString",
        `  shellAllowed = ${ctx.elevatedShellAllowed ? "$true" : "$false"}`,
        "} | ConvertTo-Json -Compress",
      ].join("\n");
      const result = await powershell(script, QUERY_TIMEOUT_MS);
      return result.ok
        ? { ok: true, output: result.output }
        : { ok: false, output: "", error: result.error || "status query failed" };
    },
  });

  registry.register({
    name: "system_elevated_query",
    description:
      "Read-only system inventory for elevated troubleshooting: services, processes, startup entries, drivers, firewall rules or hotfixes. No UAC prompt; safe to inspect first.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: Object.keys(QUERIES), description: "inventory to read" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    toolsets: ["system-elevated"],
    tier: "shell",
    availability,
    handler: async (args, ctx): Promise<ToolResult> => {
      const blocked = requireEnabled(ctx);
      if (blocked) return { ok: false, output: "", error: blocked };
      const kind = String(args.kind || "");
      const query = QUERIES[kind];
      if (!query) return { ok: false, output: "", error: `unknown query kind: ${kind}` };
      const result = await powershell(`$ErrorActionPreference='Stop'\n$r = ${query}\n$r | Out-String -Width 400`, QUERY_TIMEOUT_MS);
      return result.ok
        ? { ok: true, output: result.output }
        : { ok: false, output: "", error: result.error || "query failed" };
    },
  });

  registry.register({
    name: "system_elevated_exec",
    description:
      "Perform ONE curated elevated Windows operation after CLASP approval AND the Windows UAC prompt. Operations: restart/start/stop a service, set a service start mode, flush DNS. UAC consent is required; a cancelled prompt means nothing ran.",
    parameters: {
      type: "object",
      properties: {
        operation: { type: "string", enum: ["start_service", "stop_service", "restart_service", "set_service_start_mode", "flush_dns"] },
        serviceName: { type: "string", description: "exact service name for service operations" },
        startMode: { type: "string", enum: ["Automatic", "Manual", "Disabled"], description: "required for set_service_start_mode" },
      },
      required: ["operation"],
      additionalProperties: false,
    },
    toolsets: ["system-elevated"],
    tier: "shell",
    availability,
    mutates: true,
    handler: async (args, ctx): Promise<ToolResult> => {
      const blocked = requireEnabled(ctx);
      if (blocked) return { ok: false, output: "", error: blocked };
      const operation = String(args.operation || "");
      const serviceName = String(args.serviceName || "").trim();
      if (["start_service", "stop_service", "restart_service", "set_service_start_mode"].includes(operation)) {
        if (!SERVICE_RE.test(serviceName)) return { ok: false, output: "", error: "serviceName is required and must match a Windows service name" };
      }
      if (operation === "set_service_start_mode" && !["Automatic", "Manual", "Disabled"].includes(String(args.startMode || ""))) {
        return { ok: false, output: "", error: "startMode must be Automatic, Manual or Disabled" };
      }
      const script =
        operation === "start_service"
          ? `Start-Service -Name ${psQuote(serviceName)}`
          : operation === "stop_service"
            ? `Stop-Service -Name ${psQuote(serviceName)} -Force`
            : operation === "restart_service"
              ? `Restart-Service -Name ${psQuote(serviceName)} -Force`
              : operation === "set_service_start_mode"
                ? `Set-Service -Name ${psQuote(serviceName)} -StartupType ${String(args.startMode)}`
                : "ipconfig /flushdns";
      const decision = await ctx.approval({
        tool: "system_elevated_exec",
        summary: `Elevated Windows operation: ${operation}${serviceName ? ` ${serviceName}` : ""}`,
        args: { operation, serviceName, startMode: args.startMode },
        reason: "Requires an administrator token; Windows will show a UAC prompt. A cancelled UAC prompt means nothing ran.",
      });
      if (decision !== "allow" && decision !== "always") return { ok: false, output: "", error: "elevated operation denied by user" };
      const result = await elevatedPowerShell(script);
      return result.ok
        ? { ok: true, output: result.output }
        : { ok: false, output: result.output || "", error: result.error || "elevated operation failed" };
    },
  });

  registry.register({
    name: "system_elevated_shell",
    description:
      "Hidden developer-only arbitrary elevated shell (UAC). Runs one cmd.exe command in an administrator PowerShell after CLASP approval AND Windows UAC consent. Never use unless the user explicitly enabled the developer UAC toggle and asked for it.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, description: "cmd.exe command to run elevated" },
        purpose: { type: "string", minLength: 1, description: "why this command is needed" },
      },
      required: ["command", "purpose"],
      additionalProperties: false,
    },
    toolsets: ["system-elevated"],
    tier: "shell",
    availability: () => process.platform === "win32" && opts.isShellAllowed(),
    mutates: true,
    handler: async (args, ctx): Promise<ToolResult> => {
      const blocked = requireEnabled(ctx);
      if (blocked) return { ok: false, output: "", error: blocked };
      if (!ctx.elevatedShellAllowed) return { ok: false, output: "", error: "arbitrary elevated shell is disabled in the hidden developer settings" };
      const command = String(args.command || "").trim();
      if (!command) return { ok: false, output: "", error: "command is required" };
      const decision = await ctx.approval({
        tool: "system_elevated_shell",
        summary: `ARBITRARY ELEVATED SHELL: ${command.slice(0, 240)}`,
        args: { command, purpose: String(args.purpose || "") },
        reason: "Developer-only UAC shell. Windows will ask for administrator consent; every command is visible here.",
      });
      if (decision !== "allow" && decision !== "always") return { ok: false, output: "", error: "elevated shell denied by user" };
      const script = `& cmd.exe /d /s /c ${psQuote(command)}`;
      const result = await elevatedPowerShell(script);
      return result.ok
        ? { ok: true, output: result.output }
        : { ok: false, output: result.output || "", error: result.error || "elevated shell failed" };
    },
  });
}

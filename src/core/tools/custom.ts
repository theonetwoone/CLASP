// Custom tools — user-gated shell templates. Agent may propose; human must
// approve in SETUP before a custom_* tool is callable. Always dangerous.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { executeCommand } from "./shell";
import { Registry, ToolContext, ToolResult } from "./registry";

export type CustomToolStatus = "pending" | "approved" | "rejected" | "disabled";

export interface CustomToolDef {
  id: string;
  name: string;
  description: string;
  status: CustomToolStatus;
  /** Shell command with {{param}} placeholders filled from args. */
  commandTemplate: string;
  parameters: Record<string, unknown>;
  proposedBy: "agent" | "user";
  createdAt: number;
  updatedAt: number;
}

interface CustomToolStoreFile {
  tools: CustomToolDef[];
}

function globalStorePath(): string {
  return path.join(os.homedir(), ".clasp", "custom-tools.json");
}

function projectStorePath(root: string): string {
  return path.join(root, ".clasp", "custom-tools.json");
}

function readStore(file: string): CustomToolStoreFile {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as CustomToolStoreFile;
    if (!raw || !Array.isArray(raw.tools)) return { tools: [] };
    return { tools: raw.tools };
  } catch {
    return { tools: [] };
  }
}

function writeStore(file: string, store: CustomToolStoreFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
}

function safeToolName(raw: string): string | null {
  const n = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (!n || !/^[a-z][a-z0-9_]*$/.test(n)) return null;
  if (n === "finish" || n.startsWith("memory_") || n.startsWith("git_")) return null;
  return n.startsWith("custom_") ? n : `custom_${n}`;
}

function fillTemplate(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z_][\w]*)\s*\}\}/g, (_m, key: string) => {
    const v = args[key];
    if (v === undefined || v === null) return "";
    // Reject shell metacharacters in interpolated values — keep custom tools bounded.
    const s = String(v);
    if (/[\n\r;|&`$<>]/.test(s)) {
      throw new Error(`unsafe value for {{${key}}} — refused`);
    }
    return s;
  });
}

/** Merge global + project custom tools (project wins on same name). */
export function listCustomTools(projectRoot?: string): CustomToolDef[] {
  const byName = new Map<string, CustomToolDef>();
  for (const t of readStore(globalStorePath()).tools) byName.set(t.name, t);
  if (projectRoot) {
    for (const t of readStore(projectStorePath(projectRoot)).tools) byName.set(t.name, t);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function proposeCustomTool(
  input: {
    name: string;
    description: string;
    commandTemplate: string;
    parameters?: Record<string, unknown>;
    scope?: "global" | "project";
  },
  projectRoot: string,
  proposedBy: "agent" | "user" = "agent",
): { ok: boolean; tool?: CustomToolDef; error?: string } {
  const name = safeToolName(input.name);
  if (!name) return { ok: false, error: "invalid tool name" };
  const commandTemplate = String(input.commandTemplate ?? "").trim();
  if (!commandTemplate) return { ok: false, error: "commandTemplate is required" };
  if (commandTemplate.length > 2000) return { ok: false, error: "commandTemplate too long" };
  const description = String(input.description ?? "").trim() || `Custom tool ${name}`;
  const parameters =
    input.parameters && typeof input.parameters === "object"
      ? input.parameters
      : { type: "object", properties: {} };

  const scope = input.scope === "global" ? "global" : "project";
  const file = scope === "global" ? globalStorePath() : projectStorePath(projectRoot);
  const store = readStore(file);
  if (store.tools.some((t) => t.name === name && t.status !== "rejected")) {
    return { ok: false, error: `tool "${name}" already exists (approve/disable it in SETUP)` };
  }

  const now = Date.now();
  const tool: CustomToolDef = {
    id: `ct_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    name,
    description,
    status: "pending",
    commandTemplate,
    parameters,
    proposedBy,
    createdAt: now,
    updatedAt: now,
  };
  store.tools = store.tools.filter((t) => t.name !== name);
  store.tools.push(tool);
  writeStore(file, store);
  return { ok: true, tool };
}

export function setCustomToolStatus(
  idOrName: string,
  status: CustomToolStatus,
  projectRoot: string,
): { ok: boolean; tool?: CustomToolDef; error?: string } {
  const files = [projectStorePath(projectRoot), globalStorePath()];
  for (const file of files) {
    const store = readStore(file);
    const idx = store.tools.findIndex((t) => t.id === idOrName || t.name === idOrName);
    if (idx < 0) continue;
    store.tools[idx] = { ...store.tools[idx], status, updatedAt: Date.now() };
    writeStore(file, store);
    return { ok: true, tool: store.tools[idx] };
  }
  return { ok: false, error: "custom tool not found" };
}

export function registerCustomTools(registry: Registry, projectRoot: string): void {
  const approved = listCustomTools(projectRoot).filter((t) => t.status === "approved");
  for (const tool of approved) {
    registry.register(
      {
        name: tool.name,
        description:
          `${tool.description} [custom — always asks for approval before running]`,
        parameters: tool.parameters,
        handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
          let command: string;
          try {
            command = fillTemplate(tool.commandTemplate, args);
          } catch (err) {
            return {
              ok: false,
              output: "",
              error: err instanceof Error ? err.message : String(err),
            };
          }
          const decision = await ctx.approval({
            tool: tool.name,
            args,
            summary: command,
            reason: "custom tool (user-approved template)",
          });
          if (decision === "deny") {
            return { ok: false, output: "", error: "denied by user" };
          }
          const result = await executeCommand(command, ctx.root, 120);
          const header = result.timedOut
            ? "command timed out and was killed"
            : `exit code ${result.exitCode ?? "unknown"}`;
          return {
            ok: !result.timedOut && result.exitCode === 0,
            output: `${header}\n${result.output}`.trim(),
            data: { custom: true, exitCode: result.exitCode, timedOut: result.timedOut },
          };
        },
        toolsets: ["custom", "core"],
        tier: "custom",
        dangerous: true,
      },
      { owner: "custom" },
    );
  }

  registry.register(
    {
      name: "tool_propose",
      description:
        "Propose a new custom shell tool for the user to approve in SETUP. " +
        "Does NOT run anything. Requires access level FULL. After approval it appears as custom_*.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "short tool name (becomes custom_<name>)" },
          description: { type: "string", description: "what the tool does" },
          commandTemplate: {
            type: "string",
            description: "shell command with {{param}} placeholders, e.g. npm run {{script}}",
          },
          parameters: {
            type: "object",
            description: "JSON-schema-like parameters object for the tool args",
          },
        },
        required: ["name", "description", "commandTemplate"],
      },
      handler: async (args, ctx): Promise<ToolResult> => {
        const res = proposeCustomTool(
          {
            name: String(args.name ?? ""),
            description: String(args.description ?? ""),
            commandTemplate: String(args.commandTemplate ?? ""),
            parameters: (args.parameters as Record<string, unknown>) || undefined,
            scope: "project",
          },
          ctx.root,
          "agent",
        );
        if (!res.ok || !res.tool) {
          return { ok: false, output: "", error: res.error || "propose failed" };
        }
        return {
          ok: true,
          output:
            `Proposed custom tool "${res.tool.name}" (pending). ` +
            `User must APPROVE it in SETUP → TOOL ACCESS before it can run.`,
          data: { tool: res.tool },
        };
      },
      toolsets: ["custom", "core"],
      tier: "meta",
    },
    { owner: "custom" },
  );

  registry.register(
    {
      name: "tool_list_custom",
      description: "List custom tools and their approval status (pending/approved/disabled/rejected).",
      parameters: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<ToolResult> => {
        const tools = listCustomTools(ctx.root);
        if (!tools.length) {
          return { ok: true, output: "no custom tools yet — use tool_propose or add one in SETUP" };
        }
        const lines = tools.map(
          (t) => `- ${t.name} [${t.status}] ${t.description.slice(0, 80)} :: ${t.commandTemplate.slice(0, 60)}`,
        );
        return { ok: true, output: lines.join("\n"), data: { tools } };
      },
      toolsets: ["custom", "core"],
      tier: "meta",
    },
    { owner: "custom" },
  );
}

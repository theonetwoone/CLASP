// CLASP MCP bridge — localhost Streamable HTTP so other agents/IDEs can use
// project memory, research hologram, ingest, skills, and curated CLASP tools.

import * as http from "http";
import { randomUUID } from "crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { Request, Response } from "express";
import { sanitizeLiveReceiptValue } from "../core/mcp/live-control";
import { RUN_STEP_MIN, runStepCeiling } from "../core/agent/budget";
import type { ToolResultContent } from "../core/providers/types";
import { toMcpToolResult } from "../core/mcp/tool-result";

export const DEFAULT_MCP_PORT = 7878;

/** MCP tools registered on the CLASP bridge (for handoff docs). */
export const CLASP_MCP_BRIDGE_TOOLS: Array<{ name: string; blurb: string }> = [
  { name: "clasp_project_info", blurb: "project root + bridge identity" },
  { name: "clasp_runtime_info", blurb: "redacted provider, budget, reasoning, and receiver runtime" },
  { name: "clasp_memory_list", blurb: "list memory capsules" },
  { name: "clasp_memory_field", blurb: "semantic peel of approved memory" },
  { name: "clasp_memory_set_status", blurb: "approve / reject / pend capsules" },
  { name: "clasp_memory_propose", blurb: "write a pending memory capsule" },
  { name: "clasp_research_query", blurb: "query research hologram" },
  { name: "clasp_research_list", blurb: "list research capsules" },
  { name: "clasp_research_capsule_write", blurb: "store a research technique capsule" },
  { name: "clasp_skills_list", blurb: "list skills" },
  { name: "clasp_skill_load", blurb: "load a skill body" },
  { name: "clasp_peel_status", blurb: "inspect receiver-peel calibration and active profile" },
  { name: "clasp_peel_calibrate", blurb: "run the receiver-peel protocol (project control only)" },
  { name: "clasp_peel_abort", blurb: "abort receiver-peel calibration (project control only)" },
  { name: "clasp_benchmark_run", blurb: "start one validated frozen benchmark trial" },
  { name: "clasp_run_task", blurb: "start the real CLASP task loop (project control only)" },
  { name: "clasp_run_status", blurb: "inspect the active CLASP run" },
  { name: "clasp_run_cancel", blurb: "cancel the active MCP-started benchmark run" },
  { name: "clasp_session_read", blurb: "read bounded evidence from a completed run" },
  { name: "clasp_tools_list", blurb: "curated CLASP tool names" },
  { name: "clasp_tool_call", blurb: "call a curated tool (memory/research/ingest/read…)" },
  { name: "clasp_dev_selftest", blurb: "DEV-LOCKED: run allowlisted compiled checks (project control only)" },
];

export interface ClaspMcpStatus {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  url: string;
  healthUrl: string;
  projectRoot: string;
  cursorSnippet: string;
  /** Ready-to-paste brief for another LLM / IDE. */
  handoffPrompt: string;
  /** Bridge tool names + blurbs. */
  bridgeTools: Array<{ name: string; blurb: string }>;
  /** Curated CLASP tools callable via clasp_tool_call. */
  curatedTools: string[];
  /** Ephemeral, explicitly confirmed developer capability. */
  fullControl: boolean;
  error?: string;
}

export function buildMcpHandoffPrompt(opts: {
  url: string;
  healthUrl: string;
  projectRoot: string;
  curatedTools: string[];
  fullControl?: boolean;
}): string {
  const tools = CLASP_MCP_BRIDGE_TOOLS.map((t) => `- ${t.name} — ${t.blurb}`).join("\n");
  const curated = (opts.curatedTools || []).slice(0, 40).join(", ");
  return [
    "You have access to CLASP via MCP (Model Context Protocol).",
    "",
    `Endpoint (Streamable HTTP): ${opts.url}`,
    `Health check: ${opts.healthUrl}`,
    `Project root: ${opts.projectRoot || "(open CLASP on the project first)"}`,
    "",
    "CLASP is a capsule memory + research + skills framework. Prefer CLASP memory/research before inventing.",
    "",
    "Bridge tools:",
    tools,
    "",
    "Via clasp_tool_call you can also reach curated tools such as:",
    curated || "(start MCP mode to refresh curated tool list)",
    "",
    opts.fullControl
      ? "DEV PROJECT CONTROL IS ACTIVE for this process: project-scoped writes, delete, visual verification, and the real CLASP task loop are available for a supervised benchmark. Arbitrary shell, installers, custom execution, git commit, and global-memory mutation are deliberately not exported through this bridge's tool surface. A task started with clasp_run_task(readOnly=false) runs CLASP's own loop in the project and may execute project commands (for example the project's test command), so grant that flag only where shell execution is intended."
      : "DEV PROJECT CONTROL is OFF: project file writes, task-loop starts, and delete tools are not exposed.",
    "",
    "Cursor / MCP client config:",
    JSON.stringify({ mcpServers: { clasp: { url: opts.url } } }, null, 2),
    "",
    opts.fullControl
      ? "Project control resets when MCP stops, the project changes, or CLASP relaunches."
      : "Do not call write_file / shell through this bridge — those are not exposed.",
  ].join("\n");
}

export interface ClaspMcpHandlers {
  getProjectRoot: () => string;
  isFullControl: () => boolean;
  runtimeInfo: () => Promise<unknown> | unknown;
  memoryList: () => Promise<unknown> | unknown;
  memoryField: (query: string) => Promise<unknown> | unknown;
  memorySetStatus: (
    id: string,
    status: "pending" | "approved" | "rejected",
  ) => Promise<unknown> | unknown;
  memoryPropose: (args: Record<string, unknown>) => Promise<unknown> | unknown;
  researchQuery: (query: string, limit?: number) => Promise<unknown> | unknown;
  researchListCapsules: (status?: string) => Promise<unknown> | unknown;
  researchCapsuleWrite: (args: Record<string, unknown>) => Promise<unknown> | unknown;
  skillsList: () => Promise<unknown> | unknown;
  skillLoad: (name: string) => Promise<unknown> | unknown;
  peelStatus: () => Promise<unknown> | unknown;
  peelCalibrate: (opts: {
    trialsPerLevel: number;
    levelIds?: string[];
    fixtureLimit?: number;
    resume?: boolean;
  }) => Promise<unknown> | unknown;
  peelAbort: () => Promise<unknown> | unknown;
  benchmarkRun: (
    runDirectory: string,
    opts: {
      maxIterations?: number;
      maxRunTokens?: number;
      effort?: "auto" | "compact" | "standard" | "detailed";
    },
  ) => Promise<unknown> | unknown;
  runTask: (
    task: string,
    opts: {
      maxIterations?: number;
      maxRunTokens?: number;
      effort?: "auto" | "compact" | "standard" | "detailed";
      researchStance?: "auto" | "eager" | "deep" | "off";
      adaptiveTaskLoop?: boolean;
      intentClarify?: "auto" | "on" | "off";
      brainJudgment?: "auto" | "on" | "off";
      serveMemory?: boolean;
      readOnly?: boolean;
      /**
       * 7g — GOAL MODE FROM OUTSIDE THE APP.
       *
       * `engine-host.ts` has read `goalMode`/`goalId` from run params all along, but this bridge did
       * not declare them, and the schema comment above states the rule: a flag the caller cannot pass
       * here is a flag nobody can set from outside. `goalMode` starts (or resumes) the durable Goal
       * Mode record; `goalId` names the goal to continue, so an external caller can pick up a paused
       * goal instead of starting a second one.
       */
      goalMode?: boolean;
      goalId?: string;
    },
  ) => Promise<unknown> | unknown;
  runStatus: () => Promise<unknown> | unknown;
  runCancel: () => Promise<unknown> | unknown;
  sessionRead: (runId: string) => Promise<unknown> | unknown;
  /** Dispatch a curated CLASP tool by name (read/research/memory/ingest/skills). */
  dispatchTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; output: string; error?: string; data?: unknown; content?: ToolResultContent }>;
  listToolNames: () => string[];
  /** Dev-locked troubleshooting only; handler must reject without full project control. */
  devSelfTest: (script?: string) => Promise<unknown> | unknown;
}

function textResult(payload: unknown) {
  const text =
    typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

function errResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function boundedSessionText(value: string, limit = 1_600): string {
  if (value.length <= limit) return value;
  const head = Math.floor(limit * 0.58);
  const tail = Math.floor(limit * 0.32);
  return (
    value.slice(0, head) +
    `\n… [${value.length - head - tail} chars elided by MCP session reader] …\n` +
    value.slice(-tail)
  );
}

function boundedSessionValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return boundedSessionText(value);
  if (value == null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested value elided by MCP session reader]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 24).map((item) => boundedSessionValue(item, depth + 1));
    if (value.length > 24) items.push(`[… ${value.length - 24} more items]`);
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
    out[key] = boundedSessionValue(item, depth + 1);
  }
  return out;
}

export function boundedSessionPayload(
  payload: unknown,
  tail: number,
  includeToolOutput: boolean,
) {
  if (!payload || typeof payload !== "object") return payload;
  const bundle = payload as { meta?: unknown; events?: unknown[] };
  const events = Array.isArray(bundle.events) ? bundle.events.slice(-tail) : [];
  const bounded = events.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const event = raw as Record<string, unknown>;
    const data =
      event.data && typeof event.data === "object"
        ? { ...(event.data as Record<string, unknown>) }
        : event.data;
    if (data && typeof data === "object") {
      const d = data as Record<string, unknown>;
      if (event.type === "tool_call" && d.args && typeof d.args === "object") {
        d.args = boundedSessionValue(d.args);
      }
      if (!includeToolOutput && event.type === "tool_result") {
        delete d.output;
        delete d.diff;
      } else {
        for (const key of ["output", "diff"] as const) {
          if (typeof d[key] === "string" && d[key].length > 6000) {
            d[key] = `${d[key].slice(0, 6000)}\n… [truncated by MCP session reader]`;
          }
        }
      }
    }
    return { ...event, data };
  });
  return sanitizeLiveReceiptValue({ meta: bundle.meta ?? null, events: bounded });
}

/**
 * 7g — THE `clasp_run_task` INPUT SCHEMA, exported so a check can prove what an external caller is
 * allowed to pass. Zod strips undeclared keys, so an omitted field is not a default — it is a
 * capability the bridge withholds. `engine-host.ts` has honoured `goalMode`/`goalId` in run params all
 * along; without these two lines an MCP caller could not set them.
 */
export const RUN_TASK_INPUT_SCHEMA = {
  task: z.string().min(1),
  // The ceiling is `runStepCeiling()` (default RUN_STEP_MAX_DEFAULT, `CLASP_MAX_STEPS` overrides) —
  // one source of truth shared with the engine and the UI, instead of a third hard-coded 500.
  maxIterations: z.number().int().min(RUN_STEP_MIN).max(runStepCeiling()).optional(),
  maxRunTokens: z.number().int().min(10000).max(5000000).optional(),
  effort: z.enum(["auto", "compact", "standard", "detailed"]).optional(),
  researchStance: z.enum(["auto", "eager", "deep", "off"]).optional(),
  adaptiveTaskLoop: z.boolean().optional(),
  intentClarify: z.enum(["auto", "on", "off"]).optional(),
  brainJudgment: z.enum(["auto", "on", "off"]).optional(),
  serveMemory: z.boolean().optional(),
  goalMode: z
    .boolean()
    .optional()
    .describe(
      "Start (or resume, with goalId) a durable Goal Mode record for this run. The run's result and " +
        "clasp_run_status then carry goalId and goalStatus; goalMode alone records the goal even when " +
        "the adaptive task brain is off.",
    ),
  goalId: z
    .string()
    .optional()
    .describe("Continue this exact goal instead of starting a new one. Ignored unless it names a goal in this project."),
  readOnly: z.boolean().optional().describe(
    "When true (default), run in plan/read-only mode. Set false only for an explicitly supervised workspace mutation; " +
      "readOnly=false also lets the started loop execute project commands (for example the project's test command), " +
      "which is a broader authority than file writes alone.",
  ),
};

function buildServer(handlers: ClaspMcpHandlers): McpServer {
  const server = new McpServer(
    { name: "clasp", version: "0.1.0" },
    { capabilities: { logging: {} } },
  );

  server.registerTool(
    "clasp_project_info",
    {
      description: "Current CLASP project root and MCP bridge identity.",
      inputSchema: {},
    },
    async () =>
      textResult({
        projectRoot: handlers.getProjectRoot(),
        bridge: "clasp-mcp",
        fullControl: handlers.isFullControl(),
        tools: CLASP_MCP_BRIDGE_TOOLS.map((tool) => tool.name),
        curatedTools: handlers.listToolNames(),
      }),
  );

  server.registerTool(
    "clasp_memory_list",
    {
      description:
        "List project + global memory capsules (id, title, status, scope).",
      inputSchema: {},
    },
    async () => {
      const all = (await handlers.memoryList()) as Array<Record<string, unknown>>;
      const slim = all.map((c) => ({
        id: c.id,
        title: c.title,
        status: c.status,
        scope: c.scope,
        kind: c.kind,
        trigger: c.trigger,
      }));
      return textResult({ count: slim.length, capsules: slim });
    },
  );

  server.registerTool(
    "clasp_memory_field",
    {
      description:
        "Semantic peel of approved capsules for a query (Cue/Grasp served text).",
      inputSchema: {
        query: z.string().describe("what you need from CLASP memory"),
      },
    },
    async ({ query }) => textResult(await handlers.memoryField(String(query || ""))),
  );

  server.registerTool(
    "clasp_memory_set_status",
    {
      description: "Approve / reject / re-pend a memory capsule by id.",
      inputSchema: {
        id: z.string(),
        status: z.enum(["pending", "approved", "rejected"]),
      },
    },
    async ({ id, status }) =>
      textResult(await handlers.memorySetStatus(String(id), status)),
  );

  server.registerTool(
    "clasp_memory_propose",
    {
      description:
        "Write a pending memory capsule (Cue/Grasp/Enact style fields). Lands pending until approve. " +
        "alwaysServe:true opts it into the always-served shared set (served on every task regardless of " +
        "trigger-key match, under its own bounded cap) — explicit data only, never inferred.",
      inputSchema: {
        title: z.string(),
        trigger: z.string().optional(),
        essence: z.string().optional(),
        procedure: z.string().optional(),
        kind: z.string().optional(),
        cue: z.string().optional(),
        grasp: z.string().optional(),
        enact: z.string().optional(),
        /**
         * Always-served shared set (spec §4a). This bridge schema is an explicit
         * field list like every other: a flag the caller cannot pass here is a
         * flag nobody can set from outside the app.
         */
        alwaysServe: z
          .boolean()
          .optional()
          .describe(
            "Serve this capsule on every task regardless of trigger-key match (invariants, STANDARD, " +
              "active task contract). Own bounded cap; never counted against the relevance cap. Default false.",
          ),
      },
    },
    async (args) => textResult(await handlers.memoryPropose(args as Record<string, unknown>)),
  );

  server.registerTool(
    "clasp_research_query",
    {
      description:
        "Query the research hologram (.clasp/research.sqlite) for prior findings.",
      inputSchema: {
        query: z.string(),
        limit: z.number().int().min(1).max(20).optional(),
      },
    },
    async ({ query, limit }) =>
      textResult(await handlers.researchQuery(String(query || ""), limit)),
  );

  server.registerTool(
    "clasp_research_list",
    {
      description: "List research capsules (optional status filter).",
      inputSchema: {
        status: z.enum(["pending", "approved", "rejected", "any"]).optional(),
      },
    },
    async ({ status }) =>
      textResult(
        await handlers.researchListCapsules(
          status && status !== "any" ? status : undefined,
        ),
      ),
  );

  server.registerTool(
    "clasp_research_capsule_write",
    {
      description:
        "Store a pending research technique capsule (Cue/Grasp/Enact + optional anchor URL).",
      inputSchema: {
        title: z.string(),
        cue: z.string(),
        grasp: z.string(),
        enact: z.string(),
        anchor: z.string().optional(),
        question: z.string().optional(),
      },
    },
    async (args) =>
      textResult(await handlers.researchCapsuleWrite(args as Record<string, unknown>)),
  );

  server.registerTool(
    "clasp_skills_list",
    {
      description: "List available CLASP skills in this project/global store.",
      inputSchema: {},
    },
    async () => textResult({ skills: await handlers.skillsList() }),
  );

  server.registerTool(
    "clasp_skill_load",
    {
      description: "Load a skill by name (full SKILL.md body).",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => textResult(await handlers.skillLoad(String(name || ""))),
  );

  server.registerTool(
    "clasp_runtime_info",
    {
      description:
        "Secret-free active provider, budgets, reasoning policy, task-loop modes, and receiver fingerprint.",
      inputSchema: {},
    },
    async () => textResult(await handlers.runtimeInfo()),
  );

  server.registerTool(
    "clasp_peel_status",
    {
      description:
        "Inspect the current receiver, all L0-L6 calibration conditions, active profile, drift, and peel mode.",
      inputSchema: {},
    },
    async () => textResult(await handlers.peelStatus()),
  );

  server.registerTool(
    "clasp_peel_calibrate",
    {
      description:
        "Run receiver-peel calibration in the current project. Three trials is the promotion protocol; " +
        "one trial or a level/fixture subset is diagnostic only. Requires ephemeral DEV PROJECT CONTROL.",
      inputSchema: {
        trialsPerLevel: z.union([z.literal(1), z.literal(3)]).default(3),
        levelIds: z.array(z.enum(["L0", "L1", "L2", "L3", "L4", "L5", "L6"])).max(7).optional(),
        fixtureLimit: z.number().int().min(1).max(3).optional(),
        resume: z.boolean().optional(),
      },
    },
    async ({ trialsPerLevel, levelIds, fixtureLimit, resume }) => {
      if (!handlers.isFullControl()) {
        return errResult("clasp_peel_calibrate requires ephemeral DEV PROJECT CONTROL");
      }
      return textResult(
        await handlers.peelCalibrate({
          trialsPerLevel: Number(trialsPerLevel || 3),
          levelIds,
          fixtureLimit,
          resume,
        }),
      );
    },
  );

  server.registerTool(
    "clasp_peel_abort",
    {
      description: "Abort the active receiver-peel calibration. Requires DEV PROJECT CONTROL.",
      inputSchema: {},
    },
    async () => {
      if (!handlers.isFullControl()) {
        return errResult("clasp_peel_abort requires ephemeral DEV PROJECT CONTROL");
      }
      return textResult(await handlers.peelAbort());
    },
  );

  server.registerTool(
    "clasp_benchmark_run",
    {
      description:
        "Start one prepared CLASP Benchmark Pack v1 trial. The directory is accepted only when its " +
        "pack hash, prompt, condition, capsule ids, memory, and generated runtime marker match the " +
        "bundled frozen pack. Local trials also require an exact, non-stale live peel profile.",
      inputSchema: {
        runDirectory: z.string().min(1),
        maxIterations: z.number().int().min(RUN_STEP_MIN).max(runStepCeiling()).optional(),
        maxRunTokens: z.number().int().min(10000).max(5000000).optional(),
        effort: z.enum(["auto", "compact", "standard", "detailed"]).optional(),
      },
    },
    async ({ runDirectory, ...opts }) => {
      if (!handlers.isFullControl()) {
        return errResult("clasp_benchmark_run requires ephemeral DEV PROJECT CONTROL");
      }
      return textResult(await handlers.benchmarkRun(String(runDirectory || ""), opts));
    },
  );

  server.registerTool(
    "clasp_run_task",
    {
      description:
        "Start CLASP's real coding/research task loop in the current project. Requires ephemeral DEV PROJECT CONTROL. " +
        "Use serveMemory=true/false for capsule A/B benchmarks; returns immediately with runId. " +
        "goalMode:true starts (or, with goalId, resumes) a durable Goal Mode record — the run then reports goalId and " +
        "goalStatus, and clasp_run_status carries them while it is active.",
      inputSchema: RUN_TASK_INPUT_SCHEMA,
    },
    async ({ task, readOnly, ...opts }) => {
      if (!handlers.isFullControl()) {
        return errResult("clasp_run_task requires ephemeral DEV PROJECT CONTROL");
      }
      return textResult(await handlers.runTask(String(task || ""), {
        ...opts,
        readOnly: readOnly !== false,
      }));
    },
  );

  server.registerTool(
    "clasp_run_status",
    {
      description: "Read current CLASP run state (running, runId, project root).",
      inputSchema: {},
    },
    async () => textResult(await handlers.runStatus()),
  );

  server.registerTool(
    "clasp_run_cancel",
    {
      description: "Cancel the active CLASP benchmark run. Requires DEV PROJECT CONTROL.",
      inputSchema: {},
    },
    async () => {
      if (!handlers.isFullControl()) {
        return errResult("clasp_run_cancel requires ephemeral DEV PROJECT CONTROL");
      }
      return textResult(await handlers.runCancel());
    },
  );

  server.registerTool(
    "clasp_session_read",
    {
      description:
        "Read bounded run evidence from .clasp/sessions. Tool outputs are omitted by default to avoid context blow-up.",
      inputSchema: {
        runId: z.string().min(1),
        tail: z.number().int().min(1).max(200).optional(),
        includeToolOutput: z.boolean().optional(),
      },
    },
    async ({ runId, tail, includeToolOutput }) =>
      textResult(
        boundedSessionPayload(
          await handlers.sessionRead(String(runId || "")),
          typeof tail === "number" ? tail : 80,
          includeToolOutput === true,
        ),
      ),
  );

  server.registerTool(
    "clasp_tools_list",
    {
      description:
        "Names of CLASP tools callable via clasp_tool_call. Curated safe tools normally; " +
        "the project-control allowlist while DEV PROJECT CONTROL is explicitly active.",
      inputSchema: {},
    },
    async () => textResult({ tools: handlers.listToolNames() }),
  );

  server.registerTool(
    "clasp_tool_call",
    {
      description:
        "Call a curated CLASP tool by name with JSON args. Prefer specialized clasp_* tools when available. " +
        "Project writes are absent normally and appear only during explicit DEV PROJECT CONTROL. " +
        "Arbitrary shell and host/global mutation are never exported.",
      inputSchema: {
        name: z.string(),
        args: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async ({ name, args }) => {
      const allowed = new Set(handlers.listToolNames());
      const tool = String(name || "");
      if (!allowed.has(tool)) {
        return errResult(
          `tool "${tool}" is not in the MCP allowlist. Allowed: ${[...allowed].join(", ")}`,
        );
      }
      const result = await handlers.dispatchTool(
        tool,
        (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      );
      return toMcpToolResult(result);
    },
  );

  server.registerTool(
    "clasp_dev_selftest",
    {
      description:
        "DEV-LOCKED troubleshooting tool. Runs an allowlisted set of compiled CLASP checks " +
        "inside the current checkout and returns exit codes plus bounded output tails. " +
        "Requires DEV PROJECT CONTROL; never available in safe curated MCP mode. " +
        "Pass a script filename to run one check so a long suite can be split across calls.",
      inputSchema: {
        script: z.string().optional().describe("Optional single compiled check filename, e.g. gap-closure-checks.js"),
      },
    },
    async ({ script }) => textResult(await handlers.devSelfTest(typeof script === "string" ? script : undefined)),
  );

  return server;
}

export class ClaspMcpBridge {
  private httpServer: http.Server | null = null;
  private app: ReturnType<typeof createMcpExpressApp> | null = null;
  private port = DEFAULT_MCP_PORT;
  private host = "127.0.0.1";
  private lastError = "";
  private handlers: ClaspMcpHandlers | null = null;
  /** Last requested enable flag from the host (config may lag a tick). */
  private wanted = false;

  status(): ClaspMcpStatus {
    const running = !!this.httpServer?.listening;
    const url = `http://${this.host}:${this.port}/mcp`;
    const healthUrl = `http://${this.host}:${this.port}/health`;
    const projectRoot = this.handlers?.getProjectRoot() || "";
    const curatedTools = this.handlers?.listToolNames() || [];
    const snippet = JSON.stringify(
      {
        mcpServers: {
          clasp: {
            url,
          },
        },
      },
      null,
      2,
    );
    return {
      enabled: this.wanted,
      running,
      host: this.host,
      port: this.port,
      url,
      healthUrl,
      projectRoot,
      cursorSnippet: snippet,
      handoffPrompt: buildMcpHandoffPrompt({
        url,
        healthUrl,
        projectRoot,
        curatedTools,
        fullControl: this.handlers?.isFullControl() || false,
      }),
      bridgeTools: CLASP_MCP_BRIDGE_TOOLS,
      curatedTools,
      fullControl: this.handlers?.isFullControl() || false,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  async start(handlers: ClaspMcpHandlers, opts?: { port?: number }): Promise<ClaspMcpStatus> {
    await this.stop();
    this.wanted = true;
    this.handlers = handlers;
    this.port =
      typeof opts?.port === "number" && opts.port > 0 && opts.port < 65536
        ? Math.floor(opts.port)
        : DEFAULT_MCP_PORT;
    this.lastError = "";

    const app = createMcpExpressApp({ host: this.host });
    this.app = app;

    app.post("/mcp", async (req: Request, res: Response) => {
      if (!this.handlers) {
        res.status(503).json({ error: "CLASP MCP bridge not ready" });
        return;
      }
      const server = buildServer(this.handlers);
      try {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: msg },
            id: null,
          });
        }
      }
    });

    app.get("/mcp", (_req: Request, res: Response) => {
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed — use POST /mcp" },
        id: null,
      });
    });

    app.get("/health", (_req: Request, res: Response) => {
      res.json({
        ok: true,
        clasp: true,
        projectRoot: this.handlers?.getProjectRoot() || "",
        requestId: randomUUID(),
      });
    });

    await new Promise<void>((resolve, reject) => {
      const srv = app.listen(this.port, this.host, () => resolve());
      srv.on("error", (err: Error) => reject(err));
      this.httpServer = srv;
    }).catch((err: unknown) => {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.httpServer = null;
      this.handlers = null;
      throw err;
    });

    return this.status();
  }

  async stop(opts?: { keepWanted?: boolean }): Promise<ClaspMcpStatus> {
    const srv = this.httpServer;
    this.httpServer = null;
    this.app = null;
    this.handlers = null;
    this.lastError = "";
    if (!opts?.keepWanted) this.wanted = false;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    return this.status();
  }
}

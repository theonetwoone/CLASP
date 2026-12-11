// scout_recon — main model asks a small instruct scout for repo evidence slices.

import { Registry, ScoutReconRequest, ToolResult } from "./registry";

const MAX_GOAL = 4_000;
const MAX_PATHS = 24;
const MAX_QUERIES = 12;
const MAX_SYSTEM = 6_000;

function cleanList(raw: unknown, max: number, itemMax: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item ?? "")
      .trim()
      .replace(/\\/g, "/")
      .slice(0, itemMax);
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function optNum(v: unknown, min: number, max: number): number | undefined {
  const n = Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, n));
}

export function parseScoutReconArgs(args: Record<string, unknown>): {
  req?: ScoutReconRequest;
  error?: string;
} {
  const goal = String(args.goal ?? "")
    .trim()
    .slice(0, MAX_GOAL);
  if (!goal) return { error: "goal is required" };
  const modeRaw = String(args.mode ?? "auto")
    .toLowerCase()
    .trim();
  const mode =
    modeRaw === "dual" || modeRaw === "swap" || modeRaw === "auto"
      ? modeRaw
      : "auto";
  const systemPrompt = String(args.systemPrompt ?? args.focusPrompt ?? "")
    .trim()
    .slice(0, MAX_SYSTEM);
  return {
    req: {
      goal,
      paths: cleanList(args.paths, MAX_PATHS, 500),
      queries: cleanList(args.queries, MAX_QUERIES, 200),
      needVision: args.needVision === true,
      systemPrompt: systemPrompt || undefined,
      mode,
      maxIterations: optNum(args.maxIterations, 4, 48),
      temperature: optNum(args.temperature, 0, 2),
      topP: optNum(args.topP, 0, 1),
    },
  };
}

export function registerScoutTools(registry: Registry): void {
  registry.register({
    name: "scout_recon",
    description:
      "Ask the SCOUT instruct model for a fast read-only recon of the project. " +
      "Use when you need evidence (paths, symbols, chunks) without flooding your own context. " +
      "You may pass systemPrompt (focused mission for scout), mode dual|swap|auto, and sampling " +
      "(temperature/topP) so scout runs at optimal params for this ask. " +
      "You wait while scout searches/reads; it returns structured findings only — not a finished user answer. " +
      "Prefer scout_recon for multi-file inspection; use search_files/read_file yourself for one known path. " +
      "Scout cannot write files or finish the parent task.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description:
            "What evidence you need (e.g. 'find where run_command picks the shell and quote the spawn line').",
        },
        systemPrompt: {
          type: "string",
          description:
            "Optional focused system instructions for this scout run (criteria, format, what to ignore). " +
            "Combined with fixed read-only scout rules.",
        },
        mode: {
          type: "string",
          enum: ["auto", "dual", "swap"],
          description:
            "dual = keep main loaded (needs free VRAM). swap = unload main for scout. auto = VRAM fit.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional project-relative paths to prioritize.",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "Optional search terms / symbols for scout to rg first.",
        },
        needVision: {
          type: "boolean",
          description:
            "True only if visual page inspection is required and the scout model has vision.",
        },
        maxIterations: {
          type: "number",
          description: "Scout tool-loop cap (4–48). Default 24.",
        },
        temperature: {
          type: "number",
          description: "Override scout sampling temperature for this call.",
        },
        topP: {
          type: "number",
          description: "Override scout top_p for this call.",
        },
      },
      required: ["goal"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      if (!ctx.scoutRecon) {
        return {
          ok: false,
          output: "",
          error:
            "scout_recon unavailable — enable SCOUT in SETUP → local models and select an instruct GGUF, " +
            "or scout is disabled inside nested children",
        };
      }
      const parsed = parseScoutReconArgs(args);
      if (!parsed.req) return { ok: false, output: "", error: parsed.error };
      const result = await ctx.scoutRecon(parsed.req);
      if (!result.ok) {
        return {
          ok: false,
          output: result.summary || "",
          error: result.error || "scout failed",
          data: { scout: true, mode: result.mode },
        };
      }
      const lines = [
        `SCOUT RECON [${result.mode}]`,
        result.summary,
        ...(result.findings.length
          ? ["Findings:", ...result.findings.map((f) => `- ${f}`)]
          : ["Findings: (none)"]),
        ...(result.gaps.length
          ? ["Gaps:", ...result.gaps.map((g) => `- ${g}`)]
          : []),
      ];
      return {
        ok: true,
        output: lines.join("\n"),
        data: {
          scout: true,
          mode: result.mode,
          findingCount: result.findings.length,
        },
      };
    },
    toolsets: ["project"],
    mutates: false,
  });
}

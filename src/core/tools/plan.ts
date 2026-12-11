// Plan tools — structured plan artifact + suggest plan mode to the UI.

import {
  assessPlanMarkdownQuality,
  looksLikePlanWorthyAsk,
  newPlanRejectionState,
  planRejectionBreaker,
  PlanRejectionState,
  savePlanFile,
  listPlanFiles,
  loadPlanFile,
} from "../agent/plan-mode";
import { Registry, ToolContext, ToolResult } from "./registry";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function registerPlanTools(registry: Registry): void {
  // Per-run plan_write rejection tracking for the validator deadlock breaker:
  // soft heuristic rejections downgrade to warnings once they deadlock a
  // materially complete plan (mechanical rejections stay hard). Keyed by runId
  // because the registry outlives a single run.
  let rejectionState: PlanRejectionState | null = null;
  const stateFor = (runId: string): PlanRejectionState => {
    if (!rejectionState || rejectionState.runId !== runId) {
      rejectionState = newPlanRejectionState(runId);
    }
    return rejectionState;
  };

  registry.register({
    name: "plan_write",
    description:
      "Save a proportional implementation plan under .clasp/plans/ (markdown). " +
      "Required in PLAN MODE before finish. Include Goal, one or more ordered Work actions, " +
      "and criterion-linked Acceptance evidence. Add constraints, current state, unknowns, " +
      "research, trade-offs, or risks only when they materially affect the task. " +
      "A small task can have one step. " +
      "Does not implement code.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "short plan title" },
        markdown: {
          type: "string",
          description:
            "proportional markdown with Goal, ordered Work, and Acceptance; optional sections only when useful",
        },
        id: {
          type: "string",
          description: "optional reuse id to overwrite (plan_…)",
        },
      },
      required: ["markdown"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const markdown = String(args.markdown ?? "");
      const quality = assessPlanMarkdownQuality(markdown);
      if (!quality.ok) {
        const breaker = planRejectionBreaker(
          stateFor(ctx.runId || "unknown-run"),
          markdown,
          quality,
        );
        if (!breaker.acceptWithWarnings) {
          return {
            ok: false,
            output: "",
            error: quality.message || "plan quality gate failed",
            data: {
              planQuality: quality,
            },
          };
        }
        // Deadlock breaker: materially complete plan deadlocked on soft
        // heuristics — accept and embed the failures as warnings.
        const warningsText = String(breaker.warnings || quality.message || "");
        const warnedMarkdown =
          markdown.trim() + `\n\n> ⚠ accepted with warnings: ${warningsText}\n`;
        const savedWarned = savePlanFile(ctx.root, warnedMarkdown, {
          title: str(args.title) || undefined,
          id: str(args.id) || undefined,
        });
        rejectionState = null;
        return {
          ok: true,
          output:
            `plan saved: ${savedWarned.path}\n` +
            `Title: ${savedWarned.title}\n` +
            `Id: ${savedWarned.id}\n` +
            `accepted with warnings: ${warningsText}\n` +
            "The plan is usable for BUILD — the warnings name what the validator " +
            "still disliked; address them during BUILD if they are real.",
          data: {
            id: savedWarned.id,
            path: savedWarned.path,
            title: savedWarned.title,
            planWritten: true,
            acceptedWithWarnings: warningsText,
            preview: warnedMarkdown.trim().slice(0, 1200),
            markdownChars: warnedMarkdown.trim().length,
            planQuality: quality.stats,
          },
        };
      }
      // Accepted clean — reset the rejection streak for this run.
      rejectionState = null;
      const saved = savePlanFile(ctx.root, markdown, {
        title: str(args.title) || undefined,
        id: str(args.id) || undefined,
      });
      const preview = markdown.trim().slice(0, 1200);
      return {
        ok: true,
        output:
          `plan saved: ${saved.path}\n` +
          `Title: ${saved.title}\n` +
          `Id: ${saved.id}\n` +
          `Quality: ${quality.stats?.chars ?? 0} chars · ${quality.stats?.steps ?? 0} work steps\n` +
          `User can BUILD this with a normal RUN (plan mode off) using the plan file.`,
        data: {
          id: saved.id,
          path: saved.path,
          title: saved.title,
          planWritten: true,
          preview,
          markdownChars: markdown.trim().length,
          planQuality: quality.stats,
        },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "plan_list",
    description: "List saved plans under .clasp/plans/ (newest first).",
    parameters: { type: "object", properties: {} },
    handler: async (_args, ctx): Promise<ToolResult> => {
      const list = listPlanFiles(ctx.root);
      if (!list.length) {
        return { ok: true, output: "No saved plans yet. Use plan_write in PLAN MODE.", data: { plans: [] } };
      }
      return {
        ok: true,
        output: list
          .map((p) => `- ${p.id} — ${p.title} (${p.path})`)
          .join("\n"),
        data: { plans: list },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "plan_load",
    description: "Load a saved plan markdown by id or path.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "plan id (plan_…) or relative/absolute path" },
      },
      required: ["id"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const res = loadPlanFile(ctx.root, str(args.id));
      if (!res.ok) return { ok: false, output: "", error: res.error };
      return {
        ok: true,
        output: res.markdown || "",
        data: { path: res.path },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "suggest_plan_mode",
    description:
      "Recommend PLAN MODE to the user when the ask is complex/architectural and " +
      "the current run is not already in plan mode. Surfaces a UI nudge; does not " +
      "switch modes by itself. Call early when you would otherwise start coding a " +
      "large multi-file change without a reviewed plan.",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "one-line why plan mode is better for this ask",
        },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const reason =
        str(args.reason) ||
        "Multi-step / architectural ask — explore + reviewable plan before edits";
      const worthy = looksLikePlanWorthyAsk(ctx.getTask?.() || reason);
      return {
        ok: true,
        output:
          `Suggested PLAN MODE: ${reason}\n` +
          `Ask the user to enable RUN → PLAN MODE (optional stronger plan provider in SETUP), ` +
          `re-run, then BUILD after plan_write. ` +
          (worthy ? "(Heuristic also marks this ask as plan-worthy.)" : ""),
        data: {
          suggestPlanMode: true,
          reason,
          planWorthy: worthy,
        },
      };
    },
    toolsets: ["core"],
  });
}

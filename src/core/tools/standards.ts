// Standards tools — the agent can distill a durable quality bar from the
// expectations/baseline corpus (any messy structure) via baseline_* then
// standard_save. Users need not hand-write bullets in the STANDARDS editor.
// standard_amend appends specific lived lessons from user critique (not bans).

import {
  judgeLessonSpecificity,
  judgeStandardQuality,
} from "../context/quality-judge";
import { normalizeBrainJudgment, BrainJudgmentMode } from "../agent/brain-judgment";
import { assessDistillFreshness } from "../context/distill";
import { loadConfig } from "../config";
import {
  amendStandard,
  deleteGlobalStandard,
  deleteStandard,
  loadStandards,
  safeStandardName,
  saveStandard,
} from "../context/standards";
import type { Provider } from "../providers/types";
import { Registry, ToolResult } from "./registry";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function registerStandardTools(
  registry: Registry,
  opts: {
    getProvider?: () => Provider | null | undefined;
    getBrainJudgment?: () => BrainJudgmentMode | string | undefined;
  } = {},
): void {
  registry.register({
    name: "standard_list",
    description:
      "List project standards already saved under .clasp/standard.md / .clasp/standards/. " +
      "Empty means none yet — distill opt-in via SETUP → DISTILL STANDARD (re-runnable anytime " +
      "when the baseline grows), or when the user asks you to (baseline_* + standard_save). " +
      "Do not distill unprompted every run.",
    parameters: { type: "object", properties: {} },
    handler: async (_args, ctx): Promise<ToolResult> => {
      // The same set the compiler serves: project standards over a promoted global
      // (~/.clasp) bar; project wins on a same-name collision.
      const list = loadStandards(ctx.root, { includeGlobal: true });
      const cfg = loadConfig(ctx.root);
      const freshness = assessDistillFreshness(
        ctx.root,
        ctx.baselineDir || cfg.baselineDir,
      );
      if (!list.length) {
        return {
          ok: true,
          output:
            "no standards configured yet. Distill is opt-in and repeatable: user can press " +
            "DISTILL STANDARD in SETUP (again after adding baseline material), or ask you to " +
            "survey the baseline (baseline_list/read) and standard_save. Do not distill unprompted. " +
            `Freshness: ${freshness.hint}`,
          data: { standards: [], freshness },
        };
      }
      const lines = list.map(
        (s) => `- ${s.name} (${s.content.length} chars)\n${s.content.slice(0, 400)}${s.content.length > 400 ? "…" : ""}`,
      );
      const staleNote =
        freshness.status === "stale"
          ? `\n\nREBASELINE NUDGE: ${freshness.hint}`
          : `\n\nFreshness: ${freshness.hint}`;
      return {
        ok: true,
        output: `standards (${list.length}):\n${lines.join("\n\n")}${staleNote}`,
        data: {
          standards: list.map((s) => ({ name: s.name, chars: s.content.length })),
          freshness,
        },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "standard_save",
    description:
      "Save a durable project STANDARD (markdown). Use when the user asks you to " +
      "(re)distill / rebaseline from the baseline after analysis — not unprompted every run " +
      "(SETUP also has DISTILL STANDARD; re-run anytime the corpus grows). " +
      "Preserve enough task-relative meaning for a fresh instance to reconstruct the intended quality bar without reopening the corpus. " +
      "The semantic judge evaluates usefulness; mechanics only enforce a non-empty bounded document. " +
      "Name 'standard' is the default bar. Next runs serve ## STANDARD.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "standard name (default 'standard')",
        },
        content: {
          type: "string",
          description: "markdown checklist of the quality bar",
        },
        sourceNote: {
          type: "string",
          description: "optional one-line provenance (e.g. distilled from baseline craft samples)",
        },
      },
      required: ["content"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const content = str(args.content);
      if (!content.trim()) {
        return {
          ok: false,
          output: "",
          error: "standard content is empty",
        };
      }
      if (Buffer.byteLength(content, "utf8") > 256 * 1024) {
        return {
          ok: false,
          output: "",
          error: "standard exceeds the 256 KiB storage boundary; preserve it as linked sections/capsules instead of one transport record",
        };
      }
      const mode = normalizeBrainJudgment(
        opts.getBrainJudgment?.() ?? loadConfig(ctx.root).brainJudgment ?? "off",
      );
      const quality = await judgeStandardQuality({
        provider: opts.getProvider?.() ?? null,
        mode,
        content,
      });
      if (!quality.ok) {
        return {
          ok: false,
          output: "",
          error: quality.reason || quality.issues[0]?.message || "standard failed quality check",
        };
      }
      const name = safeStandardName(str(args.name) || "standard");
      const note = str(args.sourceNote);
      const body = note
        ? `${content.trim()}\n\n---\n_Source: ${note}_\n`
        : content.trim() + "\n";
      const file = saveStandard(ctx.root, name, body);
      const warns = quality.issues.filter((issue) => issue.severity === "warn").map((issue) => issue.message);
      return {
        ok: true,
        output:
          `saved standard "${name}" → ${file} (${body.length} chars). Next run will serve ## STANDARD.` +
          (warns.length ? `\nwarnings: ${warns.join("; ")}` : ""),
        data: { name, file, chars: body.length },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "standard_amend",
    description:
      "Append one SPECIFIC lived lesson under ### Lived lessons in a project STANDARD " +
      "(default name 'standard'). Use after the user rejects a delivery: re-read the " +
      "artifact + original ask, name the concrete failure, then amend. " +
      "Refuse broad technique bans (never use purple / no glassmorphism / ban Inter). " +
      "Lesson must say when it fires + what failed + what to prefer instead. " +
      "`because` must cite the user critique and the artifact failure. Next run serves ## STANDARD.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "standard name (default 'standard')" },
        lesson: {
          type: "string",
          description: "one situated bullet: situation + failure + instead",
        },
        because: {
          type: "string",
          description: "one line: what the user said + what was wrong in the delivered work",
        },
      },
      required: ["lesson", "because"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const lesson = str(args.lesson);
      const because = str(args.because);
      const mode = normalizeBrainJudgment(
        opts.getBrainJudgment?.() ?? loadConfig(ctx.root).brainJudgment ?? "off",
      );
      const report = await judgeLessonSpecificity({
        provider: opts.getProvider?.() ?? null,
        mode,
        lesson,
        because,
      });
      if (!report.ok) {
        return {
          ok: false,
          output: "",
          error:
            "lesson refused (too broad or vague): " +
            report.issues
              .filter((i) => i.severity === "error")
              .map((i) => i.message)
              .join("; "),
          data: { issues: report.issues },
        };
      }
      const name = safeStandardName(str(args.name) || "standard");
      const file = amendStandard(ctx.root, name, lesson, because);
      const warns = report.issues.filter((i) => i.severity === "warn").map((i) => i.message);
      return {
        ok: true,
        output:
          `amended standard "${name}" → ${file} (lived lesson appended). ` +
          "Revise the delivery now; next run will serve the updated ## STANDARD." +
          (warns.length ? `\nwarnings: ${warns.join("; ")}` : ""),
        data: { name, file, warnings: warns },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "standard_delete",
    description:
      "Delete a named standard. Default removes the project copy; scope \"global\" removes the " +
      "promoted ~/.clasp copy (the one served in every project without its own override).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        scope: { type: "string", enum: ["project", "global"], description: "which copy to delete (default project, falling back to global)" },
      },
      required: ["name"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const name = safeStandardName(str(args.name));
      const scope = str(args.scope);
      if (scope === "global") {
        const ok = deleteGlobalStandard(name);
        if (!ok) return { ok: false, output: "", error: `global standard not found: ${name}` };
        return { ok: true, output: `deleted global standard "${name}" from ~/.clasp`, data: { name, scope: "global" } };
      }
      if (deleteStandard(ctx.root, name)) {
        return { ok: true, output: `deleted project standard "${name}"`, data: { name, scope: "project" } };
      }
      if (scope !== "project" && deleteGlobalStandard(name)) {
        return { ok: true, output: `deleted global standard "${name}" from ~/.clasp`, data: { name, scope: "global" } };
      }
      return { ok: false, output: "", error: `standard not found: ${name}` };
    },
    toolsets: ["core"],
  });
}

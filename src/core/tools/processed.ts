// processed_reconcile / processed_status — orphan decisions + skip visibility.

import {
  applyOrphanDecisions,
  formatOrphanBrief,
  listOrphans,
  loadProcessedRegistry,
  OrphanDecision,
  OrphanDecisionAction,
} from "../media/processed-registry";
import { CapsuleStore, MergedCapsuleStore } from "../memory/store";
import { Registry, ToolResult } from "./registry";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function registerProcessedTools(
  registry: Registry,
  store: CapsuleStore | MergedCapsuleStore,
): void {
  registry.register({
    name: "processed_status",
    description:
      "List processed ingest/baseline sources and orphans (files digested or benchmarked that " +
      "are missing on disk). Does not delete anything. Use before re-ingest / re-distill.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          description: "ingest | baseline | all (default all)",
        },
        corpusRoot: {
          type: "string",
          description: "optional folder to scope orphan scan",
        },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const kindRaw = str(args.kind).toLowerCase();
      const kind =
        kindRaw === "ingest" || kindRaw === "baseline" || kindRaw === "all"
          ? kindRaw
          : "all";
      const corpusRoot = str(args.corpusRoot) || undefined;
      const reg = loadProcessedRegistry(ctx.root);
      const entries = Object.values(reg.entries).filter(
        (e) => kind === "all" || e.kind === kind,
      );
      const orphans = listOrphans(ctx.root, { kind, corpusRoot, store });
      const remembered = Object.keys(reg.retentionKeep).length;
      return {
        ok: true,
        output: [
          `# PROCESSED STATUS`,
          `Tracked: ${entries.length} · Remembered keep: ${remembered} · Orphans needing decision: ${orphans.length}`,
          "",
          "## Orphans",
          formatOrphanBrief(orphans),
          "",
          "Decisions: processed_reconcile with actions remove | keep_once | remember_keep per key.",
          "remember_keep = never ask again about those specific missing sources.",
        ].join("\n"),
        data: {
          tracked: entries.length,
          remembered,
          orphans,
          retentionKeepKeys: Object.keys(reg.retentionKeep),
        },
      };
    },
    toolsets: ["core"],
  });

  registry.register({
    name: "processed_reconcile",
    description:
      "Apply user decisions for orphaned processed sources. actions: remove (delete matched " +
      "capsules/skills + drop log), keep_once (skip ask this time), remember_keep (never ask again " +
      "for those specific items). Only call after the user decided.",
    parameters: {
      type: "object",
      properties: {
        decisions: {
          type: "array",
          description: "array of { key, action: remove|keep_once|remember_keep }",
        },
      },
      required: ["decisions"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const raw = Array.isArray(args.decisions) ? args.decisions : [];
      const decisions: OrphanDecision[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const key = str(rec.key);
        const action = str(rec.action).toLowerCase() as OrphanDecisionAction;
        if (!key) continue;
        if (action !== "remove" && action !== "keep_once" && action !== "remember_keep") continue;
        decisions.push({ key, action });
      }
      if (!decisions.length) {
        return { ok: false, output: "", error: "no valid decisions — need [{key, action}]" };
      }
      const result = applyOrphanDecisions(ctx.root, decisions, store);
      return {
        ok: result.errors.length === 0,
        output: [
          `reconciled ${decisions.length} decision(s)`,
          result.removedEntries.length
            ? `removed log entries: ${result.removedEntries.length}`
            : null,
          result.deletedCapsules.length
            ? `deleted capsules: ${result.deletedCapsules.join(", ")}`
            : null,
          result.forgottenSkills.length
            ? `archived skills: ${result.forgottenSkills.join(", ")}`
            : null,
          result.rememberedKeep.length
            ? `remembered keep (never ask again): ${result.rememberedKeep.length}`
            : null,
          result.keptOnce.length ? `kept once: ${result.keptOnce.length}` : null,
          result.errors.length ? `errors: ${result.errors.join("; ")}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
        data: result as unknown as Record<string, unknown>,
        error: result.errors.length ? result.errors.join("; ") : undefined,
      };
    },
    toolsets: ["core"],
  });
}

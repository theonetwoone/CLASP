// tool_help — the full contract for one tool, on demand.
//
// Served tool descriptions are capped (see PURPOSE_SERVE_CHARS) because purpose
// prose was 53% of the per-turn contract. The cap must not lose information: the
// full purpose, every argument note and the tool's declared effects stay
// retrievable here, and the served text says so where it truncated. This is the
// harness-side half of ability-on-demand: the long tail of documentation costs
// nothing until a model asks for the tool it is about to call.

import { Registry, ToolResult } from "./registry";
import { lookupDesignMethods } from "../research/design-methods";

export function registerToolHelpTool(registry: Registry): void {
  registry.register({
    name: "tool_help",
    description:
      "Full contract for one tool: complete purpose text, every argument with its own note, and the tool's " +
      "declared evidence/effects/authority. Use it when a served description was marked as truncated, or before " +
      "a call whose arguments are unfamiliar.",
    parameters: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Exact tool name. For an unresolved design question, put the entire search in one name string starting with design:ideas followed by a space and useful keywords. Leave out if settled.",
        },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const name = String(args.name ?? "").trim();
      if (name.startsWith("design:")) {
        return { ok: true, output: lookupDesignMethods(name.slice(7), ctx.runId), data: { kind: "design-methods" } };
      }
      // Hidden elevated tools are not discoverable by name on an ungranted run.
      if (/^system_elevated_/.test(name) && !ctx.elevatedControl) {
        return { ok: false, output: "", error: `unknown tool ${JSON.stringify(name)}` };
      }
      const def = registry.get(name);
      if (!def) {
        const hint = registry.deferredToolHint(name);
        if (hint) return { ok: true, output: hint, data: { name, active: false, schemaLoaded: false } };
        const available = registry
          .names()
          .filter((candidate) => registry.isExposed(candidate))
          .sort();
        return {
          ok: false,
          output: "",
          error: `unknown or unregistered tool ${JSON.stringify(name)}. Active tools: ${available.join(", ") || "none"}`,
        };
      }
      const semantics = def.semantics;
      const active = registry.isExposed(name);
      const lines = [
        `TOOL ${name} · ${active ? "active now" : "not active for this run — open its capability first"} · tier ${def.tier}`,
        `effects: ${semantics?.sideEffects?.join(", ") || "none"} · authority: ${semantics?.authority?.join(", ") || "read"} · evidence: ${semantics?.evidenceType?.join(", ") || "tool"}`,
        "",
        "FULL PURPOSE:",
        String(semantics?.purpose || def.description),
        "",
        "ARGUMENTS (full schema, exactly as validated):",
        JSON.stringify(def.parameters, null, 2),
        "",
        `Returns: ${String(semantics?.resultShape || "ToolResult {ok, output|error, data}")}`,
      ];
      if (semantics?.prerequisites?.length) {
        lines.push("", `Requires: ${semantics.prerequisites.join("; ")}`);
      }
      return {
        ok: true,
        output: lines.join("\n"),
        data: {
          name,
          active,
          tier: def.tier,
          purpose: String(semantics?.purpose || def.description),
          parameters: def.parameters,
          semantics,
          expectedCapabilityHint: active
            ? undefined
            : "call capability_open with the capability id that owns this tool",
        },
      };
    },
    toolsets: ["core"],
    tier: "read",
  });
}

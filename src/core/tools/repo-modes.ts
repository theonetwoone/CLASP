// Evolve Mode repository absorption tools. The file layout and safety model
// live in ../repo-modes; this registrar is only the model-visible contract.

import type { Registry, ToolContext, ToolResult } from "./registry";
import type { RepoModeHost } from "../repo-modes";
import {
  absorbRepoMode,
  inspectRepo,
  listRepoModes,
  publicInspection,
} from "../repo-modes";

export interface RepoModeToolState {
  host?: RepoModeHost;
}

const REPO_ABSORB_DESCRIPTION =
  "Evolve Mode: absorb one local repository as a callable CLASP mode. Scans metadata, every SKILL.md, declared MCP servers and CLI/script entrypoints without a repository allowlist. " +
  "After one explicit approval it imports skills under collision-safe namespaced names, writes a provenance guide, and live-probes + registers the discovered MCP server through CLASP's MCP manager; the existing @name mention then mounts that mode's native tools. " +
  "Safe to repeat for CHECK / REPAIR: same-body skills are reused by content identity (even if a folder moved), only missing/changed files are written, a healthy same-name MCP registration can be adopted with its settings intact and live-verified, and the result reports verification. " +
  "Nothing is executed or written before approval; unrelated skills/MCP servers are never overwritten. Does not hot-patch CLASP source. Docker/desktop/kernel dependencies are not emulated.";

function summarizeMode(result: Awaited<ReturnType<typeof absorbRepoMode>>): Record<string, unknown> {
  const mode = result.mode;
  return {
    id: mode?.id,
    displayName: mode?.displayName,
    sourceRoot: mode?.sourceRoot,
    scope: mode?.scope,
    activation: mode?.activation || null,
    skillCount: mode?.skills.length || 0,
    guideSkill: mode?.guideSkill || null,
    mcp: mode?.mcp || null,
    failures: mode?.failures || result.failures || [],
    warnings: (mode?.warnings || result.warnings || []).slice(0, 20),
    nextSteps: mode?.nextSteps || [],
    reconciliation: result.reconciliation || null,
    verification: result.verification || null,
    manifestPath: result.manifestPath,
    skillRoot: result.skillRoot,
  };
}

export function registerRepoModeTools(registry: Registry, state: RepoModeToolState = {}): () => void {
  const disposers: Array<() => void> = [];

  disposers.push(registry.register({
    name: "repo_inspect",
    tier: "read",
    toolsets: ["core"],
    description:
      "Evolve Mode: inspect a local repository before absorbing it. Read-only, bounded scan of package metadata, license, SKILL.md files, MCP config/entrypoints and script hints. " +
      "Returns a mode plan with fingerprints and skill/MCP counts; environment and header values are redacted. No repository is hardcoded or excluded.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Local repository directory, absolute or relative to the current workspace." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    semantics: {
      purpose: "Read-only repository capability scan for a prospective CLASP mode.",
      prerequisites: ["Evolve Mode enabled", "a readable local repository directory"],
      authority: ["read"],
      evidenceType: ["source"],
      sideEffects: ["none"],
      resultShape: "RepoInspection JSON: repo metadata, counts, skill paths, redacted MCP candidates, command hints, warnings and bounded-scan flags.",
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const inspection = inspectRepo(String(args.path || ""), ctx.root);
        const value = publicInspection(inspection);
        const lines = [
          `${inspection.displayName} — ${inspection.skills.length} skill(s), ${inspection.mcpServers.length} MCP candidate(s), ${inspection.commands.length} command hint(s)`,
          `root: ${inspection.root}`,
          `fingerprint: ${inspection.fingerprint}`,
          inspection.description ? `description: ${inspection.description}` : "",
          inspection.warnings.length ? `warnings: ${inspection.warnings.slice(0, 4).join(" | ")}` : "",
          "Next: call repo_absorb with this path to review and approve the writes/registration.",
        ].filter(Boolean);
        return { ok: true, output: lines.join("\n") + "\n\n" + JSON.stringify(value, null, 2), data: value };
      } catch (error) {
        return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
      }
    },
  }));

  disposers.push(registry.register({
    name: "repo_absorb",
    tier: "shell",
    toolsets: ["core"],
    description: REPO_ABSORB_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Local repository directory to absorb." },
        name: { type: "string", description: "Optional mode id; default is the repository folder name." },
        mcpServer: { type: "string", description: "Optional MCP candidate name or source path when the repository declares more than one." },
        scope: { type: "string", enum: ["project", "global"], description: "Where skills, the mode manifest, and the MCP registration go. Default project." },
        importSkills: { type: "boolean", description: "Import discovered SKILL.md files. Default true." },
        connectMcp: { type: "boolean", description: "Live-probe and register the discovered MCP server. Default true." },
        adoptExisting: { type: "boolean", description: "Reuse and live-verify a healthy same-name MCP registration that predates this mode instead of asking you to remove it. Its launch settings are not rewritten. Default true." },
        python: { type: "string", description: "Optional Python executable to use for an inferred Python MCP entrypoint (for example a prepared venv's python)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    semantics: {
      purpose: REPO_ABSORB_DESCRIPTION,
      prerequisites: ["Evolve Mode enabled", "repo_inspect first", "explicit approval for this exact repository"],
      authority: ["read", "workspace-write", "persistent-memory", "process", "network", "approval"],
      evidenceType: ["source", "tool"],
      sideEffects: ["workspace-mutation", "persistent-memory", "process", "network"],
      resultShape: "Summary of the absorbed mode id, skill count/names, generated guide, MCP connection result/tool count, manifest path, failures and the @mention activation token.",
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const result = await absorbRepoMode({
          workspaceRoot: ctx.root,
          path: String(args.path || ""),
          name: args.name ? String(args.name) : undefined,
          mcpServer: args.mcpServer ? String(args.mcpServer) : undefined,
          scope: args.scope === "global" ? "global" : "project",
          importSkills: args.importSkills !== false,
          connectMcp: args.connectMcp !== false,
          adoptExisting: args.adoptExisting !== false,
          python: args.python ? String(args.python) : undefined,
          host: state.host,
          approval: ctx.approval,
        });
        if (!result.ok) {
          return {
            ok: false,
            output: "",
            error: result.error || "repository absorption failed",
            data: { failures: result.failures || [], manifestPath: result.manifestPath },
          };
        }
        const summary = summarizeMode(result);
        const mode = result.mode!;
        const names = mode.skills.map((item) => item.name);
        const lines = [
          `Absorbed ${mode.displayName} as mode "${mode.id}".`,
          `skills: ${mode.skills.length}${names.length ? ` — ${names.slice(0, 30).join(", ")}${names.length > 30 ? `, … (+${names.length - 30} more)` : ""}` : ""}`,
          ...(result.reconciliation
            ? [`reconcile: ${result.reconciliation.state} — ${result.reconciliation.skillsReused} reused, ${result.reconciliation.skillsAdded} added, ${result.reconciliation.skillsUpdated} updated, ${result.reconciliation.skillsRepaired} repaired; existing MCP ${result.reconciliation.adoptedMcp ? "adopted" : "not reused"}`]
            : []),
          `guide: ${mode.guideSkill || "not written"}`,
          mode.mcp
            ? `MCP ${mode.mcp.name}: ${mode.mcp.status}${mode.mcp.status === "connected" ? ` — ${mode.mcp.tools} live tool(s)` : ` — ${mode.mcp.error || "not connected"}`}`
            : "MCP: none declared/registered",
          mode.activation ? `Activate in a prompt with ${mode.activation} — it mounts the mode's MCP tools for that run.` : "No @mention adapter is connected yet; see nextSteps.",
          ...(result.verification
            ? [`verification: ${result.verification.ok ? "PASS" : "INCOMPLETE"} — ${result.verification.skillsPresent}/${result.verification.skillsExpected} recorded SKILL.md files present; guide ${result.verification.guidePresent ? "present" : "missing"}; MCP ${result.verification.mcpConnected === null ? "not requested" : result.verification.mcpConnected ? "live" : "not connected"}${result.verification.missingSkills.length ? `; missing: ${result.verification.missingSkills.slice(0, 20).join(", ")}` : ""}`]
            : []),
          `manifest: ${result.manifestPath}`,
          ...mode.nextSteps.map((step) => `next: ${step}`),
        ];
        return {
          ok: true,
          output: lines.join("\n") + "\n\n" + JSON.stringify(summary, null, 2),
          data: summary,
        };
      } catch (error) {
        return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
      }
    },
  }));

  disposers.push(registry.register({
    name: "repo_modes",
    tier: "read",
    toolsets: ["core"],
    description: "Evolve Mode: list absorbed repository modes from the project and global stores, including their @mention token, expected/present skill counts, missing skill names, last verification, manifest path and current MCP status. Use this to check whether a previous absorption is healthy before re-running repo_absorb.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    semantics: {
      purpose: "List repository modes previously absorbed by repo_absorb.",
      prerequisites: ["Evolve Mode enabled"],
      authority: ["read"],
      evidenceType: ["source"],
      sideEffects: ["none"],
      resultShape: "Rows with mode id/scope/source, activation mention, skill/guide counts, manifest path and current MCP connection status.",
    },
    handler: async (_args, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const rows = listRepoModes(ctx.root);
        return {
          ok: true,
          output: rows.length
            ? JSON.stringify(rows, null, 2)
            : "No absorbed repository modes yet. Run repo_inspect then repo_absorb on a local repository.",
          data: { modes: rows },
        };
      } catch (error) {
        return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
      }
    },
  }));

  return () => { for (const dispose of disposers.splice(0).reverse()) dispose(); };
}

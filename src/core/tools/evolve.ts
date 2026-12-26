import * as path from "path";

import type { Registry, ToolContext, ToolResult } from "./registry";
import type { CoreKernel } from "../kernel/core-kernel";
import type { RunComposition } from "../kernel/capabilities";
import type { PromptSection } from "../kernel/contracts";
import { buildFrameworkSnapshot } from "../kernel/framework-snapshot";
import { GateManager, type GateLease } from "../kernel/gate-manager";
import { claspInstallRoot, inspectImplementation, readBuildProvenance, validateBuildFiles } from "../kernel/build-provenance";
import { IncidentIndex, frameworkIncidentIndex } from "../kernel/incidents";
import { ImprovementStore, improvementApprovalTitle, renderImprovementApprovalDetail, type ImprovementHost } from "../kernel/improvements";
import { claspHome } from "../paths";
import type { Provider } from "../providers/types";
import { evolveSubsystemDirectory } from "../agent/evolve-map";
import { readEvolveFile, searchInstallSource, listEvolveEntries, sameResolvedPath } from "../kernel/evolve-source";
import { executeCommand } from "./shell";
import { registerRepoModeTools } from "./repo-modes";
import type { RepoModeHost } from "../repo-modes";

export interface EvolveToolState {
  kernel: CoreKernel;
  composition: () => RunComposition | undefined;
  gates: GateManager;
  promptSections: () => PromptSection[];
  provider?: Provider;
  improvementHost?: (ctx: ToolContext) => ImprovementHost;
  /** EngineSession-owned live MCP connector used by repo_absorb. */
  repoModeHost?: RepoModeHost;
}

export function registerEvolveTools(registry: Registry, state: EvolveToolState): () => void {
  const disposers: Array<() => void> = [];
  const gateLeases = new Map<string, GateLease>();
  const snapshot = () => buildFrameworkSnapshot({
    catalog: state.kernel.capabilities,
    composition: state.composition(),
    registry,
    gates: state.gates,
    promptSections: state.promptSections(),
    projectRoot: state.kernel.projectRoot,
    provider: state.provider,
  });
  // Repository absorption is an Evolve capability. Its tools are declared by
  // the same framework-introspection manifest, so enabling Evolve is the only
  // gate; the resulting @mention mode works in ordinary runs afterwards.
  disposers.push(registerRepoModeTools(registry, { host: state?.repoModeHost }));

  disposers.push(registry.register({
    name: "self_inspect",
    description: "Evolve Mode: inspect a redacted section of the live CLASP runtime (install tree, not the workdir unless they coincide). Sections include summary, subsystems, capabilities, tools, implementation, runtime. Does not expose secrets or hidden reasoning.",
    parameters: { type: "object", properties: { section: { type: "string", enum: ["summary", "invariants", "capabilities", "tools", "prompts", "integrations", "gates", "implementation", "schemas", "rpc", "runtime", "incidents", "contributions", "subsystems", "paths"] }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
    tier: "read",
    toolsets: ["core"],
    handler: async (args): Promise<ToolResult> => {
      const value = snapshot();
      const section = String(args.section || "summary");
      const sections: Record<string, unknown> = {
        invariants: value.invariants,
        capabilities: value.capabilities,
        tools: value.tools,
        prompts: value.promptSections,
        integrations: value.integrations,
        gates: value.activeGates,
        implementation: value.implementation,
        schemas: Object.entries(value.schemaOwners),
        rpc: Object.entries(value.rpcOwners),
        runtime: value.runtime,
        incidents: value.incidentRefs,
        contributions: { providers: value.contributionProviders, active: value.liveContributions },
        subsystems: evolveSubsystemDirectory(),
        paths: {
          installRoot: claspInstallRoot(),
          workdir: state.kernel.projectRoot,
          workdirIsInstall: sameResolvedPath(state.kernel.projectRoot, claspInstallRoot()),
          globalStore: claspHome(),
          projectStore: path.join(state.kernel.projectRoot, ".clasp"),
          provenance: path.join(claspInstallRoot(), "dist", "build-provenance.json"),
          tsconfig: path.join(claspInstallRoot(), "tsconfig.json"),
          provenanceScript: path.join(claspInstallRoot(), "scripts", "build-provenance.js"),
          note: "install = the running CLASP tree (read via self_read/self_search, changed only through self_propose/self_apply/self_build). workdir = this task's folder (ordinary workspace tools). Global and project stores hold skills, memory, incidents and improvement proposals.",
        },
      };
      let data = sections[section] || { build: value.build, runtime: value.runtime, toolCount: value.tools.length, moduleCount: value.implementation.length, activeCapabilities: value.capabilities.filter(item => item.active), incidentCount: value.incidentRefs.length,
        limitation: "Snapshot reports registered facts, not demonstrated semantic abilities. Use exact sections and self_diagnose to inspect implementation/evidence." };
      if (Array.isArray(data)) { const offset = Number(args.offset || 0), limit = Number(args.limit || 40); data = { items: data.slice(offset, offset + limit), total: data.length, nextOffset: offset + limit < data.length ? offset + limit : null }; }
      state.kernel.ledger.append("framework.snapshot", { sourceHash: value.build.sourceHash, section, generatedAt: value.generatedAt });
      return { ok: true, output: JSON.stringify(data, null, 2), data: { sourceHash: value.build.sourceHash, generatedAt: value.generatedAt } };
    },
  }));

  disposers.push(registry.register({
    name: "self_read",
    tier: "read",
    toolsets: ["core"],
    description:
      "Evolve Mode: read a slice of the CLASP install (root=install, provenance module path) or this run's workdir (root=workdir). " +
      "Pass a directory path to list its entries instead. Returns sha256 so a later self_propose patch can be hash-bound. Does not write.",
    parameters: {
      type: "object",
      properties: {
        root: { type: "string", enum: ["install", "workdir"] },
        path: { type: "string", description: "install: provenance module path like src/core/memory/retrieval-service.ts (or a directory); workdir: project-relative path" },
        startLine: { type: "integer", minimum: 1 },
        count: { type: "integer", minimum: 1, maximum: 200 },
      },
      required: ["root", "path"],
      additionalProperties: false,
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const root = args.root === "workdir" ? "workdir" as const : "install" as const;
      const rel = String(args.path || "");
      try {
        const data = readEvolveFile({
          root,
          workdir: ctx.root,
          rel,
          startLine: Number(args.startLine || 1),
          count: Number(args.count || 120),
        });
        return { ok: true, output: JSON.stringify(data, null, 2), data };
      } catch (readError) {
        try {
          const listing = listEvolveEntries({ root, workdir: ctx.root, rel, limit: Number(args.count || 200) });
          return { ok: true, output: JSON.stringify(listing, null, 2), data: listing };
        } catch {
          return { ok: false, output: "", error: readError instanceof Error ? readError.message : String(readError) };
        }
      }
    },
  }));

  disposers.push(registry.register({
    name: "self_search",
    tier: "read",
    toolsets: ["core"],
    description:
      "Evolve Mode: regex search CLASP install source (default prefix src/core). Use this instead of workdir search_files when the harness lives outside the current folder.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        pathPrefix: { type: "string", description: "provenance path prefix, default src/core" },
        limit: { type: "integer", minimum: 1, maximum: 80 },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    handler: async (args): Promise<ToolResult> => {
      try {
        const data = searchInstallSource({
          pattern: String(args.pattern || ""),
          pathPrefix: args.pathPrefix ? String(args.pathPrefix) : undefined,
          limit: Number(args.limit || 24),
        });
        return { ok: true, output: JSON.stringify(data, null, 2), data };
      } catch (error) {
        return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
      }
    },
  }));

  disposers.push(registry.register({
    name: "self_trace",
    tier: "read",
    description: "Evolve Mode: read typed lifecycle facts from the current run ledger. Use only when diagnosing or evolving CLASP, not as a substitute for workspace delivery.",
    parameters: { type: "object", properties: { kinds: { type: "array", items: { type: "string" }, maxItems: 32 }, limit: { type: "integer", minimum: 1, maximum: 500 } }, additionalProperties: false },
    toolsets: ["core"],
    handler: async (args) => {
      const kinds = new Set(Array.isArray(args.kinds) ? args.kinds.map(String) : []);
      const limit = Math.max(1, Math.min(500, Number(args.limit) || 100));
      const events = state.kernel.ledger.events().filter((event) => !kinds.size || kinds.has(event.kind)).slice(-limit);
      return { ok: true, output: JSON.stringify(events, null, 2), data: { count: events.length } };
    },
  }));

  disposers.push(registry.register({
    name: "self_validate",
    tier: "read",
    description: "Evolve Mode: validate snapshot/registry parity and sealed capability references without changing CLASP. Use only when the task is about CLASP itself.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    toolsets: ["core"],
    handler: async () => {
      const value = snapshot();
      const missingTools = state.composition()?.active.flatMap((capability) => capability.tools.filter((tool) => !registry.get(tool))) || [];
      const duplicateTools = value.tools.map((tool) => tool.id).filter((id, index, all) => all.indexOf(id) !== index);
      const integrity = validateBuildFiles();
      const ok = !missingTools.length && !duplicateTools.length && integrity.ok;
      const data = { sourceHash: value.build.sourceHash, missingTools, duplicateTools, integrity, limitation: "Only schema/reference parity and available compiled file hashes were checked. No compilation, provider calls, behavioral tests or semantic validation were performed." };
      return { ok, output: JSON.stringify(data, null, 2), data };
    },
  }));

  disposers.push(registry.register({
    name: "self_diagnose", tier: "read", toolsets: ["core"],
    description: "Follow one explicit incident to evidence and implementation owners, or open an install module by path when no incident exists yet. Use self_read for arbitrary install slices. Does not repair.",
    parameters: { type: "object", properties: { incidentId: { type: "string" }, module: { type: "string" }, line: { type: "integer", minimum: 1 }, count: { type: "integer", minimum: 1, maximum: 200 } }, additionalProperties: false },
    handler: async args => {
      const incidentId = String(args.incidentId || "").trim();
      const modulePath = String(args.module || "").trim();
      if (!incidentId && !modulePath) {
        return { ok: false, output: "", error: "self_diagnose needs incidentId and/or module (install provenance path)." };
      }
      let record: ReturnType<IncidentIndex["get"]> | undefined;
      if (incidentId) {
        try {
          record = new IncidentIndex(state.kernel.projectRoot).get(incidentId);
        } catch {
          try {
            record = frameworkIncidentIndex().get(incidentId);
          } catch (error) {
            return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
          }
        }
      }
      const manifest = readBuildProvenance();
      const tool = record ? record.operation.replace(/^tool:/, "") : "";
      const owners = tool ? manifest?.tools[tool] || [] : [];
      const data = {
        incident: record,
        mappedOwners: owners,
        providerOwners: record?.operation.startsWith("provider:") ? manifest?.modules.filter(module => module.owner === "core/providers").map(({ path, sha256 }) => ({ path, sha256 })) : undefined,
        implementation: modulePath ? inspectImplementation(modulePath, Number(args.line || 1), Number(args.count || 100)) : undefined,
        limitation: "Evidence references can be reopened with evidence_open. Owner mapping is compile-derived. This tool does not execute a diagnosis or a repair.",
      };
      return { ok: true, output: JSON.stringify(data, null, 2) };
    },
  }));

  const string = { type: "string", minLength: 1 }, strings = { type: "array", items: string };
  disposers.push(registry.register({
    name: "self_propose", tier: "read", toolsets: ["core"], availability: () => !!state.improvementHost,
    description: "Persist a full-explanation improvement proposal without executing it. Include observed facts vs hypotheses vs unknowns, affected install modules, expected delta, validation, compatibility, rollback. source-development may omit incidentId; hash-bound patches (path + expectedSha256 from self_read + unique oldText or full content) are what the user will approve. A file may receive several patches in one proposal only if each later patch's expectedSha256 is the hash of the text produced by the previous patch; otherwise use one full-content patch for that file. Nothing is written until self_apply.",
    parameters: { type: "object", properties: { incidentId: { type: "string" }, title: string, observedFacts: strings, hypotheses: strings, unknowns: strings, evidenceRefs: { type: "array", items: string }, affectedModules: strings, expectedCapabilityDelta: string, validationStrategy: string, compatibility: string, rollback: string,
      action: { anyOf: [
        { type: "object", properties: { kind: { enum: ["integration-restart"] }, id: string }, required: ["kind", "id"], additionalProperties: false },
        { type: "object", properties: { kind: { enum: ["mcp-reconnect"] }, id: string }, required: ["kind", "id"], additionalProperties: false },
        { type: "object", properties: { kind: { enum: ["memory-reindex"] }, scope: { enum: ["project", "global"] }, capsuleIds: { ...strings, minItems: 1 } }, required: ["kind", "scope", "capsuleIds"], additionalProperties: false },
        { type: "object", properties: { kind: { enum: ["memory-patch"] }, patch: registry.get("capsule_repair")?.parameters || { type: "object", additionalProperties: false } }, required: ["kind", "patch"], additionalProperties: false },
        { type: "object", properties: { kind: { enum: ["source-development"] }, brief: string, patches: { type: "array", minItems: 1, maxItems: 24, items: { type: "object", properties: { path: string, expectedSha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" }, oldText: { type: "string" }, newText: { type: "string" }, content: { type: "string" } }, required: ["path", "expectedSha256"], additionalProperties: false } } }, required: ["kind", "brief"], additionalProperties: false },
      ] } }, required: ["title", "observedFacts", "hypotheses", "unknowns", "affectedModules", "expectedCapabilityDelta", "validationStrategy", "compatibility", "rollback", "action"], additionalProperties: false },
    semantics: { sideEffects: ["persistent-memory"], authority: ["read"], evidenceType: ["tool"], resultShape: "Inactive immutable improvement proposal, exact contentHash, target facts and approval requirements; no fix has been applied." },
    handler: async (args, ctx) => {
      if (!state.improvementHost) throw new Error("Operational repair host unavailable.");
      const incidentId = String(args.incidentId || "").trim();
      const record = await new ImprovementStore(ctx.root).propose({
        ...args,
        incidentId: incidentId || undefined,
        evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [],
      }, ctx.runId, state.improvementHost(ctx));
      return { ok: true, output: JSON.stringify(record, null, 2) };
    },
  }));
  disposers.push(registry.register({
    name: "self_apply", tier: "shell", toolsets: ["core"], availability: () => !!state.improvementHost,
    description: "Apply one exact improvement proposal after the user approves that contentHash. The approval dialog shows the full explanation and the patch text. Operational repairs run immediately. source-development with hash-bound patches writes install source only (never dist), atomically as one set: every patch is validated before anything is written, a write failure rolls back this call's writes, and several patches to one file must chain (each later expectedSha256 is the previous patch's output hash). Compile with self_build and restart CLASP afterward. Brief-only source-development stays development-required. Interrupted actions are never replayed.",
    parameters: { type: "object", properties: { id: string, contentHash: string }, required: ["id", "contentHash"], additionalProperties: false },
    semantics: { sideEffects: ["process", "network", "persistent-memory"], authority: ["approval"], evidenceType: ["tool"], resultShape: "Durable repair receipt: applied-unverified, failed, uncertain or development-required; later user validation records whether it helped." },
    handler: async (args, ctx) => {
      if (!state.improvementHost) throw new Error("Operational repair host unavailable.");
      const record = await new ImprovementStore(ctx.root).apply(String(args.id), String(args.contentHash), ctx.runId, state.improvementHost(ctx), async prepared => {
        const choice = await ctx.approval({
          tool: "self_apply",
          args: prepared.proposal,
          summary: `Implement Evolve change: ${prepared.proposal.title}`,
          reason:
            `Exact change ${prepared.proposal.contentHash} (${prepared.proposal.action.kind}). ` +
            `${prepared.proposal.target.authority}`,
          title: improvementApprovalTitle(prepared),
          detail: renderImprovementApprovalDetail(prepared),
          explicit: true,
        });
        return choice === "allow" || choice === "always";
      }, ctx.signal);
      return { ok: !["failed", "uncertain"].includes(record.state), output: JSON.stringify(record, null, 2) };
    },
  }));

  disposers.push(registry.register({
    name: "self_build",
    tier: "shell",
    toolsets: ["core"],
    description:
      "Evolve Mode: compile the CLASP install source with the project's own toolchain and refresh build provenance so self_validate/self_read match the running tree. " +
      "Fixed steps only (npx tsc -p tsconfig.json, node scripts/build-provenance.js) — no arbitrary command. Requires its own approval; dist is rebuilt from source, never hot-patched. Restart CLASP afterward.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["compile", "provenance", "full"], description: "compile = tsc only; provenance = regenerate hashes only; full (default) = both" },
        timeoutSeconds: { type: "integer", minimum: 30, maximum: 600 },
      },
      additionalProperties: false,
    },
    semantics: {
      sideEffects: ["process", "workspace-mutation"],
      authority: ["read", "process"],
      evidenceType: ["test", "code"],
      resultShape: "Per-step exit codes and capped compiler output plus post-build integrity (aggregate source hash, compiled file mismatches).",
    },
    handler: async (args, ctx) => {
      const install = claspInstallRoot();
      const mode = ["compile", "provenance", "full"].includes(String(args.mode)) ? String(args.mode) : "full";
      const timeoutSeconds = Math.max(30, Math.min(600, Number(args.timeoutSeconds) || 300));
      const steps = mode === "compile" ? ["npx tsc -p tsconfig.json"]
        : mode === "provenance" ? ["node scripts/build-provenance.js"]
          : ["npx tsc -p tsconfig.json", "node scripts/build-provenance.js"];
      const decision = await ctx.approval({
        tool: "self_build",
        args: { mode, timeoutSeconds },
        summary: `Compile CLASP install source (${mode})`,
        reason: `Runs the project's own build steps in ${install}. Rebuilds dist/** from source; started only after the user approves.`,
        title: " EVOLVE — APPROVE BUILD",
        detail: [
          `INSTALL ROOT  ${install}`,
          `MODE          ${mode}`,
          `TIMEOUT       ${timeoutSeconds}s`,
          "",
          "STEPS (fixed, no shell input from the model)",
          ...steps.map((step, index) => `  ${index + 1}. ${step}`),
          "",
          "WHAT IT CHANGES",
          "  Recompiles dist/** from src/** and rewrites dist/build-provenance.json.",
          "  It does NOT touch src/**, does not patch dist by hand, and does not restart CLASP.",
          "  After a successful build, restart CLASP so the running process matches dist.",
          "",
          "ROLLBACK",
          "  Rebuild from the previous source revision (revert the approved source patch, then run this again).",
        ].join("\n"),
        explicit: true,
      });
      if (decision !== "allow" && decision !== "always") return { ok: false, output: "", error: "build was not approved" };

      const results: Array<{ command: string; exitCode: number | null; timedOut: boolean; output: string }> = [];
      for (const command of steps) {
        if (ctx.signal?.aborted) return { ok: false, output: "", error: "build cancelled", data: { steps: results } };
        const result = await executeCommand(command, install, timeoutSeconds);
        results.push({ command, exitCode: result.exitCode, timedOut: result.timedOut, output: result.output });
        if (result.timedOut || result.exitCode !== 0) {
          const text = results.map((step) => `$ ${step.command}\n${step.output}`).join("\n\n");
          return {
            ok: false,
            output: text,
            error: `${command} ${result.timedOut ? `timed out after ${timeoutSeconds}s` : `exited ${result.exitCode}`}`,
            data: { steps: results, installRoot: install, mode },
          };
        }
      }
      let integrity: unknown;
      let sourceHash = "unavailable";
      try {
        integrity = validateBuildFiles();
        sourceHash = readBuildProvenance()?.sourceHash || "unavailable";
      } catch (error) {
        integrity = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      return {
        ok: true,
        output:
          results.map((step) => `$ ${step.command}\n${step.output || "(no output)"}`).join("\n\n") +
          `\n\nbuild ok · sourceHash ${sourceHash} · integrity ${JSON.stringify(integrity)}\n` +
          "Restart CLASP so the running process matches the new dist.",
        data: { steps: results, installRoot: install, mode, sourceHash, integrity },
      };
    },
  }));

  disposers.push(registry.register({
    name: "gate_propose",
    description: "Propose a restrictive declarative gate. No code, shell, regex program, prompt patch, filesystem read, network action, or authority grant is accepted.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "user.gate.<name>" }, version: { type: "string", description: "semver, e.g. 1.0.0" },
        scope: { type: "string", enum: ["run", "goal", "project", "global"] },
        hook: { type: "string", enum: ["capability.beforeActivate", "tool.beforeExecute", "evidence.afterRecord", "criterion.beforeAssess", "completion.beforeAccept"] },
        predicate: { type: "object", description: "bounded typed predicate tree using all/any/not/eq/in/exists/path-within/number" },
        effect: { type: "object", properties: { kind: { type: "string", enum: ["deny", "requireApproval", "requireEvidence", "checkpoint", "redact", "limit"] }, message: { type: "string" }, evidenceKinds: { type: "array", items: { type: "string" } }, limit: { type: "number" } }, required: ["kind", "message"], additionalProperties: false },
      },
      required: ["id", "version", "scope", "hook", "predicate", "effect"], additionalProperties: false,
    },
    toolsets: ["core"],
    handler: async (args, ctx) => {
      try {
        const proposed = state.gates.propose({
          schemaVersion: 1,
          id: String(args.id) as `user.gate.${string}`,
          version: String(args.version),
          kernelApi: "1",
          scope: args.scope as "run" | "goal" | "project" | "global",
          hook: args.hook as never,
          predicate: args.predicate as never,
          effect: args.effect as never,
          limits: { maxDepth: 6, maxRules: 32 },
          provenance: { sourceRunId: ctx.runId, userRequest: ctx.getTask?.() || "explicit gate request", createdAt: new Date().toISOString() },
        });
        return { ok: true, output: `gate proposed: ${proposed.id}@${proposed.version}\nhash: ${proposed.contentHash}\nIt is inactive until the user approves this exact hash with gate_activate.`, data: { manifest: proposed } };
      } catch (error) { return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) }; }
    },
  }));

  disposers.push(registry.register({
    name: "gate_validate",
    description: "Validate a stored gate version and show the exact approval hash without activating it.",
    parameters: { type: "object", properties: { id: { type: "string" }, version: { type: "string" } }, required: ["id", "version"], additionalProperties: false },
    toolsets: ["core"],
    handler: async (args) => {
      try { const gate = state.gates.load(String(args.id), String(args.version)); return { ok: true, output: JSON.stringify(gate, null, 2), data: { contentHash: gate.contentHash, approved: gate.approvedHash === gate.contentHash } }; }
      catch (error) { return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) }; }
    },
  }));

  disposers.push(registry.register({
    name: "gate_activate",
    description: "Ask the user to approve an exact stored gate hash, then activate it for the current run lease.",
    parameters: { type: "object", properties: { id: { type: "string" }, version: { type: "string" }, contentHash: { type: "string" } }, required: ["id", "version", "contentHash"], additionalProperties: false },
    toolsets: ["core"],
    handler: async (args, ctx: ToolContext) => {
      const id = String(args.id); const version = String(args.version); const contentHash = String(args.contentHash);
      let prepared: ReturnType<GateManager["load"]>;
      try {
        prepared = state.gates.load(id, version);
      } catch (error) {
        return { ok: false, output: "", error: `gate activation was not prepared: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (prepared.contentHash !== contentHash) {
        return { ok: false, output: "", error: `gate hash does not match the prepared immutable manifest: ${prepared.contentHash}` };
      }
      const decision = await ctx.approval({
        tool: "gate_activate",
        args: { id, version, contentHash },
        summary: `Activate restrictive gate ${id}@${version}`,
        reason: "Approval binds the exact immutable manifest hash; the gate cannot grant authority or alter core policy.",
        title: " GATE — APPROVE ACTIVATION",
        detail: [
          `GATE      ${id}@${version}`,
          `SCOPE     ${prepared.scope}   HOOK  ${prepared.hook}`,
          `EFFECT    ${prepared.effect.kind}: ${prepared.effect.message}`,
          `HASH      ${prepared.contentHash}`,
          `ORIGIN    run ${prepared.provenance.sourceRunId} — "${String(prepared.provenance.userRequest).slice(0, 400)}"`,
          "",
          "PREDICATE (declarative, no code, no authority grant)",
          JSON.stringify(prepared.predicate, null, 2),
          "",
          "A gate can only restrict: deny, require approval, require evidence, checkpoint, redact or limit.",
          "It is active only for this run lease and can be released with gate_deactivate.",
        ].join("\n"),
        explicit: true,
      });
      if (decision !== "allow" && decision !== "always") return { ok: false, output: "", error: "gate activation was not approved" };
      try {
        state.gates.approve(id, version, contentHash);
        const lease = state.gates.activate(id, version);
        gateLeases.set(`${id}@${version}`, lease);
        return { ok: true, output: `gate active for this run: ${id}@${version}`, data: { id, version, contentHash } };
      } catch (error) { return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) }; }
    },
  }));

  disposers.push(registry.register({
    name: "gate_deactivate",
    description: "Release one active declarative gate from the current run.",
    parameters: { type: "object", properties: { id: { type: "string" }, version: { type: "string" } }, required: ["id", "version"], additionalProperties: false },
    toolsets: ["core"],
    handler: async (args) => {
      const key = `${String(args.id)}@${String(args.version)}`;
      gateLeases.get(key)?.release(); gateLeases.delete(key);
      return { ok: true, output: `gate released: ${key}` };
    },
  }));

  return () => {
    for (const lease of gateLeases.values()) lease.release();
    gateLeases.clear();
    for (const dispose of disposers.reverse()) dispose();
  };
}

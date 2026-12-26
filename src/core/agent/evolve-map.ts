/**
 * Host-owned Evolve orientation. This is a directory of live surfaces, not a
 * workflow ritual. The model still chooses tools; the host names where CLASP
 * actually lives, what the Evolve tools actually do, and the exact boundary
 * that makes this mode gated.
 */

export function renderEvolveOrientation(opts: {
  workdir: string;
  installRoot: string;
  workdirIsInstall: boolean;
  sourcePresent?: boolean;
  /** Live tool names exposed on this turn's schema (host-supplied, not a wish list). */
  tools?: string[];
  /** Absolute paths worth knowing without a tool call. */
  projectStore?: string;
  globalStore?: string;
  provenancePath?: string;
}): string {
  const workdir = opts.workdir.replace(/\\/g, "/");
  const install = opts.installRoot.replace(/\\/g, "/");
  const live = (opts.tools || []).slice().sort();
  return [
    "## EVOLVE MODE (host map — inspect freely; implement only after user approval)",
    `Install / running CLASP: ${install}`,
    `This run's workdir: ${workdir}` +
      (opts.sourcePresent === false
        ? " (no desktop source tree found in the install. Distinguish workspace changes and saved skills from changes to the running application.)"
        : opts.workdirIsInstall
        ? " (same as install — workspace writes to src/core, src/main, src/renderer, and dist are blocked; use self_propose + self_apply + self_build)"
        : " (ordinary workspace tools stay here; harness source is the install tree)"),
    `Project store: ${opts.projectStore || `${workdir}/.clasp`} — runs, evidence, incidents, improvements, plans, this project's skills`,
    `Global store: ${opts.globalStore || "~/.clasp"} — global skills, config, model profiles, integrator state`,
    `Build provenance: ${opts.provenancePath || `${install}/dist/build-provenance.json`} (compile-generated; the parity check for self_validate)`,
    ...(opts.sourcePresent === false ? ["Core patching and compilation require a writable source build with the toolchain. Treat the subsystem paths below as source references."] : []),
    ...(live.length ? [`Initial exposed tools: ${live.join(", ")}`] : []),
    "Check the current tool schema before calling a tool. This directory also describes tools that can be absent or deferred.",
    "",
    "WHAT EACH TOOL IS FOR (this mode)",
    "- self_inspect(section) — registered facts: summary, build/runtime, capabilities, tools, prompts, integrations, gates, implementation, schemas, rpc, incidents, contributions, subsystems, paths. Facts, not demonstrated ability.",
    "- self_read(root, path, startLine, count) — one slice of install (provenance module path) or workdir (project-relative). Returns sha256, so a later self_propose patch is hash-bound. Pass a directory to list its entries.",
    "- self_search(pattern, pathPrefix) — regex over install source (default src/core). Use this when the harness lives outside the workdir.",
    "- self_trace(kinds) — typed lifecycle facts from this run's ledger.",
    "- self_validate() — snapshot/registry parity plus available compiled-file hashes. It does not compile, call providers or test behaviour.",
    "- self_diagnose(incidentId?, module?, line?) — follow recorded evidence to compile-derived implementation owners.",
    "- self_propose(action, explanation...) — persist one immutable proposal: observedFacts vs hypotheses vs unknowns, affected modules, expected delta, validation, compatibility, rollback, hash-bound patches. Writes nothing.",
    "- self_apply(id, contentHash) — implement exactly that proposal AFTER the user approves that exact change in a dialog that shows the full explanation and patch text. Interrupted actions are never replayed.",
    "- self_build(mode) — compile the install with the project's own toolchain (npx tsc, then scripts/build-provenance.js) so src and dist match. Fixed steps only; never a hand patch of dist.",
    "- gate_propose / gate_validate / gate_activate / gate_deactivate — restrictive declarative gates; propose and activate are separate, and activation needs its own approval.",
    "- repo_inspect(path) — bounded read-only scan of one local repository: metadata, SKILL.md files, declared MCP servers and CLI/script hints.",
    "- repo_absorb(path, ...) — after one explicit approval, import all discovered skills under collision-safe namespaced names, write a provenance guide, and live-probe/register or adopt-and-verify the discovered MCP server. Re-running is the safe CHECK/REPAIR path: it reuses same-body skills by content, writes only missing/changed files, adopts a healthy same-name registration without rewriting its settings, and reports verification. No repository is hardcoded; nothing is executed before approval.",
    "- repo_modes() — check absorbed project/global modes: @mention token, expected vs present skills, missing names, last verification, manifest path and current MCP state.",
    "",
    "THE GATE (what 'gated' means here)",
    "- Every change is one exact proposal with a contentHash. Consent binds that hash: if the file changed since, the apply refuses and asks for a fresh proposal.",
    "- self_apply and self_build each raise their own explicit approval dialog. A per-run Full Access grant never covers them, and 'Always allow (this run)' is not offered for them — a new change asks again.",
    "- The dialog shows the full explanation and the patch text (old → new or full content), not only a hash.",
    "- Consequence: implement, then compile, then restart CLASP. Nothing hot-patches dist, and no core code is replaced silently.",
    "",
    "Subsystems (read these; patch only through the gate):",
    "- Memory retrieve/serve: src/core/memory/retrieval-service.ts, field.ts, field-rerank.ts, capsule.ts, bands.ts, capsule-planes.ts, store.ts",
    "- Capsule ingest / source abstraction: src/core/memory/ingest-job.ts, ingest-stream.ts, ingest-notebook.ts, reconstruction.ts, proposals.ts; src/core/tools/ingest.ts",
    "- Context compile (what the model sees): src/core/context/compiler.ts, framework-map.ts, skills.ts, compaction in src/core/agent/compaction.ts",
    "- Agent loop / tools / finish: src/core/agent/loop.ts, src/core/tools/*.ts, src/core/agent/finish.ts",
    "- Evolve itself: src/core/tools/evolve.ts, src/core/kernel/improvements.ts, src/core/kernel/evolve-source.ts, src/core/agent/evolve-map.ts, src/core/agent/approval-key.ts",
    "- Skills: src/core/tools/skills.ts, src/core/context/skills.ts — skill_load / skill_save / skill_import / skill_forget",
    "- MCP: src/core/mcp/register-tools.ts — mcp_list, mcp_resource, mcp_propose, mcp_install (approval), plus any mcp_* server tools on this schema",
    "",
    "Built-in skills ship with the harness. If the index was requested, empty ## SKILLS means no skill root was readable this turn — not that none exist. Some tasks defer the index.",
    "Report skill files, pending capsules, approvals and tested reuse separately. A proposal alone cannot establish integration. Confirm an MCP connection independently of registration.",
  ].join("\n");
}

export function evolveSubsystemDirectory(): Array<{ id: string; files: string[]; note: string }> {
  return [
    {
      id: "memory-retrieve",
      files: [
        "src/core/memory/retrieval-service.ts",
        "src/core/memory/field.ts",
        "src/core/memory/field-rerank.ts",
        "src/core/memory/capsule.ts",
        "src/core/memory/bands.ts",
      ],
      note: "Lexical indexer + persisted index pool + semantic fusion + serve receipts. Shared CORE vs routed capsules.",
    },
    {
      id: "capsule-ingest",
      files: [
        "src/core/tools/ingest.ts",
        "src/core/memory/ingest-job.ts",
        "src/core/memory/ingest-stream.ts",
        "src/core/memory/reconstruction.ts",
        "src/core/memory/proposals.ts",
      ],
      note: "Source material abstraction into pending capsules. Human promote stays the write gate.",
    },
    {
      id: "context",
      files: ["src/core/context/compiler.ts", "src/core/context/framework-map.ts", "src/core/context/skills.ts", "src/core/agent/compaction.ts"],
      note: "What is actually in the prompt: memory peel, skill index, framework map, compaction tiers.",
    },
    {
      id: "evolve-gate",
      files: ["src/core/tools/evolve.ts", "src/core/kernel/improvements.ts", "src/core/kernel/evolve-source.ts", "src/core/kernel/gate-manager.ts", "src/core/agent/approval-key.ts"],
      note: "Propose → explain → approve → implement → compile. Explicit consent per change; atomic patch application.",
    },
    {
      id: "skills-mcp",
      files: ["src/core/tools/skills.ts", "src/core/mcp/register-tools.ts"],
      note: "Reusable procedures and external servers. Save/load/list; mutating MCP/skill writes need approval.",
    },
  ];
}

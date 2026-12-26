import { CapabilityManifest, CapabilityManifestSchema } from "./contracts";
import type { Registry, ToolCapabilityRoute } from "../tools/registry";
import { integrationManager } from "../integrations/manager";
import { managedIntegration } from "../integrations/manifests";
// `craft-review`'s tool. Imported statically because the activation transaction is SYNCHRONOUS:
// `definition.activate` runs, then `activateTools(...)` reads the registry in the same tick, so a
// dynamically-imported registration would land one tick too late and the capability would report its
// own tool as unregistered.
import { registerJudgeArtifactTool } from "../tools/judge-artifact";
import { registerVerifyStatesTool, verifyStatesCapability } from "../tools/verify-states";
import { KNOW_HOW_CAPABILITY, registerKnowHowTool } from "../agent/know-how-router";
import { registerReportTools } from "../tools/reports";

export type CapabilityContributionKind = "context" | "prompt" | "evidence" | "integration" | "timer" | "process" | "listener";

export interface CapabilityContributionProvider {
  id: string;
  kind: CapabilityContributionKind;
  owner: "core" | "builtin" | "user-gate" | "mcp";
  apiVersion: "1";
  /** Real resource kinds may return a lease. Context/prompt/evidence stay refcounts. */
  acquire?: () => { dispose: () => void };
}

export interface CapabilityActivationTransaction {
  registerDisposer(dispose: () => void): void;
  acquireContribution(kind: CapabilityContributionKind, id: string): void;
}

export interface CapabilityActivationContext {
  manifest: CapabilityManifest;
  projectRoot: string;
  registry: Registry;
  transaction: CapabilityActivationTransaction;
}

export interface CapabilityContribution {
  tools?: string[];
  contextProviders?: string[];
  promptFragments?: string[];
  evidenceAdapters?: string[];
  integrationProviders?: string[];
  timerProviders?: string[];
  processProviders?: string[];
  listenerProviders?: string[];
  dispose?: () => void;
}

export interface CapabilityAvailability {
  available: boolean;
  reason?: string;
}

export interface CapabilityDefinition {
  manifest: CapabilityManifest;
  /** Cheap host/runtime preflight. Semantic selection remains model-owned. */
  availability?: (context: CapabilityActivationContext) => CapabilityAvailability;
  activate?: (context: CapabilityActivationContext) => CapabilityContribution | void;
}

export interface CapabilityLease {
  readonly manifest: CapabilityManifest;
  release(): void;
}

export interface RunComposition {
  readonly active: ReadonlyArray<CapabilityManifest>;
  activate(id: string, opts?: { allowMissing?: boolean }): CapabilityLease;
  releaseAll(): void;
  releaseCapability(id: string): void;
  isActive(id: string): boolean;
  activeIds(): string[];
  activeContributions(): Record<CapabilityContributionKind, string[]>;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export class CapabilityCatalog {
  private readonly definitions = new Map<string, CapabilityDefinition>();
  private readonly providers = new Map<string, CapabilityContributionProvider>();

  register(input: CapabilityManifest | CapabilityDefinition): () => void {
    const definition = "manifest" in input ? input : { manifest: input };
    const manifest = deepFreeze(CapabilityManifestSchema.parse(structuredClone(definition.manifest)));
    if (this.definitions.has(manifest.id)) throw new Error(`capability already registered: ${manifest.id}`);
    const stored = deepFreeze({
      manifest,
      ...(definition.availability ? { availability: definition.availability } : {}),
      ...(definition.activate ? { activate: definition.activate } : {}),
    });
    this.definitions.set(manifest.id, stored);
    return () => { if (this.definitions.get(manifest.id) === stored) this.definitions.delete(manifest.id); };
  }

  registerProvider(provider: CapabilityContributionProvider): () => void {
    const value = deepFreeze({ ...provider });
    const key = `${value.kind}:${value.id}`;
    if (this.providers.has(key)) throw new Error(`capability provider already registered: ${key}`);
    this.providers.set(key, value);
    return () => { if (this.providers.get(key) === value) this.providers.delete(key); };
  }

  provider(kind: CapabilityContributionKind, id: string): CapabilityContributionProvider | undefined {
    return this.providers.get(`${kind}:${id}`);
  }

  get(id: string): CapabilityManifest | undefined { return this.definitions.get(id)?.manifest; }
  definition(id: string): CapabilityDefinition | undefined { return this.definitions.get(id); }
  list(): CapabilityManifest[] { return [...this.definitions.values()].map((item) => item.manifest); }
  providerList(): CapabilityContributionProvider[] { return [...this.providers.values()]; }
}

/**
 * The catalogue every run composes from.
 *
 * Tool ownership is total: every registered tool is listed by at least one
 * manifest, and the `tool lease narrowing` check asserts zero orphans over the
 * whole registered catalogue. (A few tools are deliberately listed twice —
 * `browse_page` by `research` and `artifact-inspection`, `evidence_open` by
 * `base` and `capsule-ingest`.) Two entries own tools whose declaration is only
 * legible from the tool itself:
 *
 * - `research` owns the research-hologram human gates
 *   (`research_source_set_status`, `research_capsule_set_status`) beside the
 *   propose/list/write/query tools they gate: a source is deep-fetchable only
 *   after its approval, and a capsule serves in RESEARCH MEMORY only after its
 *   own. Same registrar, same `core`/`web` toolsets, same lifecycle — the
 *   access-policy *tier* of both is `memory`, which is a policy ceiling, not a
 *   capability home.
 * - `custom-tools` owns the user-defined-tool surface (`tool_propose`,
 *   `tool_list_custom`): a bounded shell template the agent may propose and the
 *   user must approve in SETUP before any `custom_*` tool can run. It is
 *   on-demand, because no ordinary turn carries a Full-access-only authoring
 *   surface, and it is advertised by id so the surface is reachable rather than
 *   merely registered.
 */
const DEFAULT_CAPABILITIES: CapabilityManifest[] = [
  { schemaVersion: 1, id: "reports", version: "1.0.0", description: "Native interactive overviews/reports: cards, charts, controls, tables, diagrams, maps, images and verified file exports. No npm server needed.", triggers: ["structured report or overview"], tools: ["report_schema", "present_report", "report_export", "report_validate"], contextProviders: [], promptFragments: [], evidenceAdapters: ["document"], integrations: [], authority: ["read", "workspace-write"], scope: "run" },
  { schemaVersion: 1, id: "windows-desktop", version: "1.0.0", description: "Task-scoped native Windows application inspection and interaction, when explicitly enabled.", triggers: ["Windows control enabled"], tools: ["desktop_apps", "desktop_open", "desktop_inspect", "desktop_act", "desktop_wait"], contextProviders: [], promptFragments: [], evidenceAdapters: ["tool", "render"], integrations: [], authority: ["read", "process"], scope: "run" },
  { schemaVersion: 1, id: "system-elevated", version: "1.0.0", description: "Opt-in elevated Windows system control: curated read-only inventory plus one-at-a-time UAC-approved service/DNS operations. Never ambient; UAC cannot be bypassed.", triggers: ["elevated control enabled"], tools: ["system_elevated_status", "system_elevated_query", "system_elevated_exec", "system_elevated_shell"], contextProviders: [], promptFragments: [], evidenceAdapters: ["tool"], integrations: [], authority: ["read", "process"], scope: "run" },
  { schemaVersion: 1, id: "base", version: "1.0.1", description: "Read workspace state, map what a symbol is connected to, track work, open capabilities, and finish.", triggers: ["all tasks"], tools: ["capability_open", "capability_close", "read_file", "read_files", "list_files", "search_files", "find_references", "semantic_search", "evidence_open", "run_notes", "project_info", "tool_help", "todo", "finish", "ingest", "ingest_note"], contextProviders: [], promptFragments: [], evidenceAdapters: ["source", "tool"], integrations: [], authority: ["read"], scope: "run" },
  { schemaVersion: 1, id: "workspace", version: "1.0.1", description: "Change workspace files and run bounded project checks.", triggers: ["workspace deliverable"], tools: ["write_file", "edit_file", "attachment_export", "create_dir", "delete_file", "run_command", "run_tests", "git_status", "git_diff", "git_log", "git_commit", "delegate_tasks", "scout_recon"], contextProviders: [], promptFragments: [], evidenceAdapters: ["code", "test"], integrations: [], authority: ["read", "workspace-write", "process"], scope: "run" },
  { schemaVersion: 1, id: "research", version: "1.0.1", description: "Acquire missing or current external evidence.", triggers: ["explicit research", "missing source"], tools: ["web_search", "browse_page", "research_brief", "fetch_url", "research_walk", "deep_research", "research_query", "research_page", "research_source_list", "research_source_propose", "research_source_set_status", "research_capsule_write", "research_capsule_set_status"], contextProviders: ["research-index"], promptFragments: [], evidenceAdapters: ["source", "browser-state"], integrations: [], authority: ["read", "network"], scope: "run" },
  { schemaVersion: 1, id: "artifact-inspection", version: "1.0.0", description: "Collect render, document, browser-state, and interaction evidence.", triggers: ["visible artifact"], tools: ["inspect_artifact", "verify_ui", "ocr_extract", "browse_page", "open_preview"], contextProviders: ["artifact-state"], promptFragments: [], evidenceAdapters: ["render", "browser-action", "browser-state", "document"], integrations: [{ id: "tesseract", mode: "optional", exports: ["ocr"] }], authority: ["read", "process"], scope: "run" },
  { schemaVersion: 1, id: "plan", version: "1.0.1", description: "Write a proportional read-only implementation plan.", triggers: ["plan mode"], tools: ["plan_write", "plan_list", "plan_load", "suggest_plan_mode"], contextProviders: [], promptFragments: [], evidenceAdapters: ["semantic-audit"], integrations: [], authority: ["read"], scope: "run" },
  { schemaVersion: 1, id: "capsule-ingest", version: "2.1.0", description: "Run a durable compound source queue through extraction, semantic notebooks, grouping, reconstruction, and pending proposals without target mutation.", triggers: ["imperative capsule request", "ingest"], tools: ["capsule_ingest", "capsule_ingest_status", "capsule_ingest_cancel", "capsule_repair", "evidence_open"], contextProviders: ["capsule-ingest-job"], promptFragments: [], evidenceAdapters: ["source", "semantic-audit"], integrations: [], authority: ["read", "network", "persistent-memory"], scope: "run" },
  { schemaVersion: 1, id: "capsule-authoring", version: "1.0.0", description: "Author a source-grounded capsule proposal for human approval (proposal shape, evidence ledger, GRASP decision record). Not the isolated ingest job, which owns that flow through capsule_ingest.", triggers: ["capsule authoring", "propose a capsule"], tools: ["memory_propose"], contextProviders: [], promptFragments: [], evidenceAdapters: ["document"], integrations: [], authority: ["persistent-memory"], scope: "run" },
  { schemaVersion: 1, id: "memory-maintenance", version: "1.0.0", description: "Repair or retire stored memory: archive/lineage inspection, coalition reconcile, failure scars, promotion to the global store, and permanent deletion.", triggers: ["memory repair", "retire a capsule"], tools: ["memory_archive", "memory_reconcile", "memory_scar", "memory_to_global", "memory_delete"], contextProviders: [], promptFragments: [], evidenceAdapters: ["semantic-audit"], integrations: [], authority: ["read", "persistent-memory"], scope: "run" },
  { schemaVersion: 1, id: "custom-tools", version: "1.0.0", description: "Propose and list user-defined custom shell tools; each needs the user's approval in SETUP before it can run.", triggers: ["custom tool proposal", "user-defined tool"], tools: ["tool_propose", "tool_list_custom"], contextProviders: [], promptFragments: [], evidenceAdapters: [], integrations: [], authority: ["read", "workspace-write"], scope: "run" },
  { schemaVersion: 1, id: "memory", version: "1.0.5", description: "Retrieve, navigate (map then open) or explicitly revise CLASP memory, and read capsule exposure/starvation telemetry.", triggers: ["memory action"], tools: ["memory_read", "memory_list", "memory_map", "memory_open", "memory_usage", "memory_write", "memory_update", "memory_promote"], contextProviders: ["memory-field"], promptFragments: [], evidenceAdapters: ["semantic-audit"], integrations: [], authority: ["read", "persistent-memory"], scope: "run" },
  { schemaVersion: 1, id: "skills", version: "1.0.2", description: "Load matching skills and save reusable procedures. Built-in skills ship with the harness, so the index is normally populated; an empty one means no skill root was readable this turn.", triggers: ["skill requested", "reusable procedure"], tools: ["skill_load", "skill_save", "skill_import", "skill_forget"], contextProviders: ["skills"], promptFragments: [], evidenceAdapters: ["source"], integrations: [], authority: ["read", "persistent-memory", "network"], scope: "run" },
  { schemaVersion: 1, id: "baseline", version: "1.0.0", description: "Read the configured expectations/baseline directory for craft review.", triggers: ["baseline directory configured"], tools: ["baseline_list", "baseline_read", "processed_status", "processed_reconcile"], contextProviders: [], promptFragments: [], evidenceAdapters: ["source"], integrations: [], authority: ["read"], scope: "run" },
  { schemaVersion: 1, id: "standards", version: "1.0.0", description: "List or revise saved quality standards for this project.", triggers: ["standard review"], tools: ["standard_list", "standard_save", "standard_amend", "standard_delete"], contextProviders: [], promptFragments: [], evidenceAdapters: ["semantic-audit"], integrations: [], authority: ["read", "workspace-write"], scope: "run" },
  { schemaVersion: 1, id: "cms", version: "1.0.0", description: "Use optional managed Instatic only when requested.", triggers: ["Instatic requested"], tools: ["instatic_status", "instatic_install", "instatic_start", "instatic_stop", "instatic_open"], contextProviders: [], promptFragments: [], evidenceAdapters: ["browser-state", "render"], integrations: [{ id: "instatic", mode: "optional", exports: ["cms"] }], authority: ["read", "network", "process"], scope: "run" },
  { schemaVersion: 1, id: "framework-introspection", version: "1.0.0", description: "Evolve Mode: inspect the live CLASP install and this workdir; propose approval-bound improvements; absorb local repositories into callable @mention modes. Ordinary workspace work still uses workspace tools.", triggers: ["Evolve Mode"], tools: ["self_inspect", "self_read", "self_search", "self_trace", "self_validate", "self_diagnose", "self_propose", "repo_inspect", "repo_absorb", "repo_modes"], contextProviders: [], promptFragments: [], evidenceAdapters: ["semantic-audit"], integrations: [], authority: ["read"], scope: "run" },
  { schemaVersion: 1, id: "framework-repair", version: "1.0.1", description: "Apply one exact user-approved Evolve proposal, then compile it with the project's own toolchain. Operational repairs or hash-bound source patches only; never a silent hot patch. Each apply and each build needs its own explicit approval (Full Access never covers them).", triggers: ["apply proposed improvement"], tools: ["self_apply", "self_build"], contextProviders: [], promptFragments: [], evidenceAdapters: ["tool", "test"], integrations: [], authority: ["read", "process"], scope: "run" },
  { schemaVersion: 1, id: "gate-authoring", version: "1.0.0", description: "Propose and activate user-approved declarative gates in Evolve Mode.", triggers: ["explicit gate request"], tools: ["gate_propose", "gate_validate", "gate_activate", "gate_deactivate"], contextProviders: [], promptFragments: [], evidenceAdapters: ["semantic-audit"], integrations: [], authority: ["read"], scope: "run" },
  { schemaVersion: 1, id: "nano-banana", version: "1.0.0", description: "Generate supplementary workspace images with the stored Gemini key only when explicitly enabled or @mentioned.", triggers: ["@nano-banana", "NANO toggle"], tools: ["nano_banana_generate"], contextProviders: [], promptFragments: [], evidenceAdapters: ["render", "tool"], integrations: [], authority: ["read", "workspace-write", "network"], scope: "run" },
  { schemaVersion: 1, id: "fal-media", version: "1.0.0", description: "Generate supplementary workspace images or video through fal.ai only when explicitly enabled or @mentioned.", triggers: ["@fal-media", "FAL toggle"], tools: ["fal_media_generate"], contextProviders: [], promptFragments: [], evidenceAdapters: ["render", "tool"], integrations: [], authority: ["read", "workspace-write", "network"], scope: "run" },
  /**
   * D1/D2 — the craft question, callable while working.
   *
   * WHY IT IS ON DEMAND RATHER THAN LEASED. MEASURED (`run_example_748eca`, ledger seq 757 of 766):
   * the craft verdict fired once, after the budget was spent, and reported "No render evidence
   * supplied … judged only on source files" while eight `verify-vision/vision_*.jpg` files and
   * `wide.png`/`narrow.png` had existed for 22 seconds. Making that judgment a TOOL is what turns it
   * from a terminal receipt into a gradient — but only if the tool is reachable when the model wants
   * it and costs nothing when it does not, which is exactly the on-demand capability contract:
   * `capability_open {"id":"craft-review"}` serves `judge_artifact` on the next turn.
   *
   * It is deliberately NOT in `wideLeaseCapabilityIds`, NOT in `defaultLeaseCapabilityIds`, and NOT
   * leased for any task shape: the served tool contract the prompt pays for every turn is unchanged.
   * `activate` registers the tool on the live registry (the tool is authored in
   * `core/tools/judge-artifact.ts` and is NOT in the always-on catalogue), then the manifest's own
   * tool list mounts it for the lease — so `capability_open`'s "which tools did this lease actually
   * serve" report reads from one place.
   *
   * Advice only: `judge_artifact` cannot block or approve anything, and no refusal path reads it.
   */
  {
    schemaVersion: 1,
    id: "craft-review",
    version: "1.0.0",
    description: "Ask the craft question about an artifact while working: what a generic template would have produced, the decisions only this work made, and the tells.",
    triggers: ["craft question", "artifact review while working"],
    tools: ["judge_artifact"],
    contextProviders: [],
    promptFragments: [],
    evidenceAdapters: ["render", "semantic-audit"],
    integrations: [],
    authority: ["read"],
    scope: "run",
  },
  /**
   * D3 — the coverage matrix (`verify_states`), also on demand.
   *
   * WHY ON DEMAND. Its own reason is the same as `craft-review`'s: a matrix costs a schema on every
   * turn of every run and is asked for only when a delivery or a research source has to be judged
   * rather than merely looked at. MEASURED (the user's report): the craft judgment was made from a
   * single image, so "impressive" and "readable" were decided on one viewport of one section — the
   * fix is that a matrix EXISTS to be captured and the model can ask for it in one
   * `capability_open {"id":"verify-states"}`.
   *
   * It is NOT in the wide lease and NOT in the default lease: `wideLeaseCapabilityIds` is an explicit
   * list, so a manifest registered here is registrable and openable and served to nobody until it is
   * asked for. Advice only — the tool writes shots and returns facts; no finish path reads it.
   *
   * The manifest and its sync activation travel together in `verifyStatesCapability` (the tool is
   * authored in `core/tools/verify-states.ts` and is not part of the always-on catalogue).
   */
  verifyStatesCapability.manifest,
  /**
   * THE GLOBAL KNOW-HOW PACK'S OWN SURFACE (`knowhow_open`), also on demand.
   *
   * The pack's TOP LAYER is not a tool and needs no lease: the router injects one bounded `knowHow`
   * block into the compiled context when a task's own wording matches an entry's cue, at 534 chars
   * (~134 tokens) for a matching task and exactly 0 for a non-matching one (MEASURED). What needs a
   * lease is EXPANSION — opening one entry's bands, its typed links and the linked entries' notches
   * — which is what a weaker model reaches for after the notch and a frontier model rarely does.
   *
   * So the pack is usable with this manifest never being leased, and the depth is one
   * `capability_open {"id":"know-how"}` away. Registered only: `wideLeaseCapabilityIds` is an
   * explicit list, so nothing is served until it is asked for by id.
   */
  KNOW_HOW_CAPABILITY.manifest,
];

const DEFAULT_PROVIDERS: CapabilityContributionProvider[] = [
  ...["research-index", "artifact-state", "capsule-source-map", "capsule-ingest-job", "memory-field", "skills"].map((id) => ({ id, kind: "context" as const, owner: "builtin" as const, apiVersion: "1" as const })),
  ...["source", "tool", "code", "test", "render", "browser-action", "browser-state", "document", "semantic-audit"].map((id) => ({ id, kind: "evidence" as const, owner: "core" as const, apiVersion: "1" as const })),
];

/**
 * The per-capability ACTIVATION half of the catalogue — what a manifest cannot carry.
 *
 * Two entries need one today, for the same structural reason rather than a stylistic one: their tools
 * (`judge_artifact` in `core/tools/judge-artifact.ts`, `verify_states` in `core/tools/verify-states.ts`)
 * are deliberately NOT part of the always-registered tool set, so the moment the capability is leased
 * is the moment the tool must become registrable. The composition's own activation order already
 * allows this: `definition.activate` runs before `activateTools(...)`, so a tool registered here is on
 * the live schema for the next turn and off it again when the lease is released.
 *
 * These imports are static on purpose: the activation transaction is SYNCHRONOUS (a dynamic import
 * would resolve after `activateTools` had already read the registry), so a catalogue that never opens
 * either capability pays their module load and nothing else. Both tools are small — the craft one was
 * the only heavy import here and it lives in the always-registered tool set's own module graph.
 */
const CAPABILITY_ACTIVATIONS: Record<string, NonNullable<CapabilityDefinition["activate"]> | undefined> = {
  "reports": context => { registerReportTools(context.registry); return {}; },
  "craft-review": (context) => {
    // No provider is supplied here: this catalogue has none. The tool answers with the mechanical
    // composition/clone-fit tells and says in its result which path produced the judgment.
    registerJudgeArtifactTool(context.registry);
    return {};
  },
  "verify-states": (context) => {
    registerVerifyStatesTool(context.registry);
    return {};
  },
  "know-how": (context) => {
    registerKnowHowTool(context.registry);
    return {};
  },
};

export function createDefaultCapabilityCatalog(): CapabilityCatalog {
  const catalog = new CapabilityCatalog();
  for (const provider of DEFAULT_PROVIDERS) catalog.registerProvider(provider);
  for (const manifest of DEFAULT_CAPABILITIES) {
    const activate = CAPABILITY_ACTIVATIONS[manifest.id];
    catalog.register(activate ? { manifest, activate } : manifest);
  }
  return catalog;
}

interface ActiveCapability {
  manifest: CapabilityManifest;
  count: number;
  disposers: Array<() => void>;
}

export class RegistryRunComposition implements RunComposition {
  private readonly leases = new Map<string, ActiveCapability>();
  private readonly contributionRefs: Record<CapabilityContributionKind, Map<string, number>> = {
    context: new Map(), prompt: new Map(), evidence: new Map(), integration: new Map(),
    timer: new Map(), process: new Map(), listener: new Map(),
  };

  constructor(
    private readonly registry: Registry,
    private readonly catalog: CapabilityCatalog,
    private readonly onEvent?: (kind: "capability.activated" | "capability.released" | "capability.rejected" | "capability.rollback", data: Record<string, unknown>) => void,
    private readonly projectRoot = process.cwd(),
  ) {
    this.registry.beginScopedExposure();
    // Scoped exposure is exactly the state in which a model can call a tool this
    // run does not serve, so the composition that owns the lease also owns the
    // route back to the capability that serves it.
    this.registry.setCapabilityRouter((tool) => this.capabilityRoute(tool));
  }

  /** Which manifest(s) serve one tool, and whether one of them is leased now. */
  private capabilityRoute(tool: string): ToolCapabilityRoute | undefined {
    const capabilityIds = this.catalog
      .list()
      .filter((manifest) => (manifest.tools || []).includes(tool))
      .map((manifest) => manifest.id);
    if (!capabilityIds.length) return undefined;
    // A built-in lazy registration has no tool definition until activation.
    // Describe its owner without running the activation or granting access.
    const lazyId = capabilityIds.find(id => Object.hasOwn(CAPABILITY_ACTIVATIONS, id));
    return {
      capabilityIds, active: capabilityIds.some((id) => this.isActive(id)),
      ...(lazyId ? { lazy: { id: lazyId, description: this.catalog.get(lazyId)?.description || "" } } : {}),
    };
  }

  get active(): ReadonlyArray<CapabilityManifest> { return [...this.leases.values()].map((entry) => entry.manifest); }
  activeContributions(): Record<CapabilityContributionKind, string[]> {
    return {
      context: [...this.contributionRefs.context.keys()],
      prompt: [...this.contributionRefs.prompt.keys()],
      evidence: [...this.contributionRefs.evidence.keys()],
      integration: [...this.contributionRefs.integration.keys()],
      timer: [...this.contributionRefs.timer.keys()],
      process: [...this.contributionRefs.process.keys()],
      listener: [...this.contributionRefs.listener.keys()],
    };
  }

  private mount(kind: CapabilityContributionKind, ids: string[], disposers: Array<() => void>): void {
    for (const id of ids) {
      if (!this.catalog.provider(kind, id)) throw new Error(`unknown ${kind} provider: ${id}`);
    }
    for (const id of ids) {
      const provider = this.catalog.provider(kind, id)!;
      const resourceKind = kind === "integration" || kind === "timer" || kind === "process" || kind === "listener";
      if (resourceKind && provider.acquire) {
        const handle = provider.acquire();
        disposers.push(() => { try { handle.dispose(); } catch { /* rollback continues */ } });
      }
      const refs = this.contributionRefs[kind];
      refs.set(id, (refs.get(id) || 0) + 1);
      disposers.push(() => {
        const count = refs.get(id) || 0;
        if (count <= 1) refs.delete(id); else refs.set(id, count - 1);
      });
    }
  }

  activate(id: string, opts?: { allowMissing?: boolean }): CapabilityLease {
    const definition = this.catalog.definition(id);
    if (!definition) throw new Error(`unknown capability: ${id}`);
    const current = this.leases.get(id);
    if (current) current.count += 1;
    else {
      const manifest = definition.manifest;
      const disposers: Array<() => void> = [];
      const transaction: CapabilityActivationTransaction = {
        registerDisposer: (dispose) => { disposers.push(dispose); },
        acquireContribution: (kind, contributionId) => this.mount(kind, [contributionId], disposers),
      };
      const activationContext: CapabilityActivationContext = {
        manifest,
        projectRoot: this.projectRoot,
        registry: this.registry,
        transaction,
      };
      try {
        const availability = definition.availability?.(activationContext) ?? { available: true };
        if (!availability.available) {
          const reason = availability.reason || "host/runtime requirement is unavailable";
          this.onEvent?.("capability.rejected", { capabilityId: id, reason });
          throw new Error(`capability ${id} unavailable: ${reason}`);
        }
        const unavailableRequired = manifest.integrations.flatMap((requirement) => {
          const declared = managedIntegration(requirement.id);
          const missingExports = requirement.exports.filter((exportId) => !declared?.capabilityExports.includes(exportId));
          const status = declared ? integrationManager.status(requirement.id) : undefined;
          if (requirement.mode === "required" && (!declared || missingExports.length || !status?.installed || !status.healthy)) {
            return [`${requirement.id}${missingExports.length ? ` missing exports ${missingExports.join(",")}` : status?.repair ? ` (${status.repair})` : " is unavailable"}`];
          }
          return [];
        });
        if (unavailableRequired.length) {
          this.onEvent?.("capability.rejected", { capabilityId: id, reason: unavailableRequired.join("; ") });
          throw new Error(`capability ${id} required integration preflight failed: ${unavailableRequired.join("; ")}`);
        }
        const contribution = definition.activate?.(activationContext) || {};
        if (contribution.dispose) disposers.push(contribution.dispose);
        const tools = [...new Set([...manifest.tools, ...(contribution.tools || [])])];
        const presentTools = tools.filter((name) => this.registry.get(name));
        const missingTools = tools.filter((name) => !this.registry.get(name));
        if (!presentTools.length) throw new Error(`unregistered tool: ${missingTools.join(", ") || id}`);
        if (missingTools.length && !opts?.allowMissing) throw new Error(`unregistered tool: ${missingTools.join(", ")}`);
        const contexts = [...new Set([...manifest.contextProviders, ...(contribution.contextProviders || [])])];
        const prompts = [...new Set([...manifest.promptFragments, ...(contribution.promptFragments || [])])];
        const evidence = [...new Set([...manifest.evidenceAdapters, ...(contribution.evidenceAdapters || [])])];
        const integrations = [...new Set(contribution.integrationProviders || [])];
        const timers = [...new Set(contribution.timerProviders || [])];
        const processes = [...new Set(contribution.processProviders || [])];
        const listeners = [...new Set(contribution.listenerProviders || [])];
        this.mount("context", contexts, disposers);
        this.mount("prompt", prompts, disposers);
        this.mount("evidence", evidence, disposers);
        this.mount("integration", integrations, disposers);
        this.mount("timer", timers, disposers);
        this.mount("process", processes, disposers);
        this.mount("listener", listeners, disposers);
        const leftoverMissing = this.registry.activateTools(presentTools);
        disposers.push(() => this.registry.deactivateTools(presentTools));
        this.leases.set(id, { manifest, count: 1, disposers });
        this.onEvent?.("capability.activated", { capabilityId: id, version: manifest.version, contexts, prompts, evidence, integrations, timers, processes, listeners, missingTools: [...missingTools, ...leftoverMissing] });
      } catch (error) {
        for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* rollback continues */ } }
        this.onEvent?.("capability.rollback", { capabilityId: id, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
    let released = false;
    const ownedEntry = this.leases.get(id);
    return {
      manifest: definition.manifest,
      release: () => {
        if (released) return;
        released = true;
        const live = this.leases.get(id);
        if (!live || live !== ownedEntry || --live.count > 0) return;
        this.leases.delete(id);
        for (const dispose of live.disposers.reverse()) { try { dispose(); } catch { /* release continues */ } }
        this.onEvent?.("capability.released", { capabilityId: id, version: live.manifest.version });
      },
    };
  }

  isActive(id: string): boolean {
    return this.leases.has(id);
  }

  activeIds(): string[] {
    return [...this.leases.keys()];
  }

  releaseAll(): void {
    for (const [id, entry] of [...this.leases.entries()].reverse()) {
      for (const dispose of entry.disposers.reverse()) { try { dispose(); } catch { /* release continues */ } }
      this.onEvent?.("capability.released", { capabilityId: id, version: entry.manifest.version });
    }
    this.leases.clear();
    for (const refs of Object.values(this.contributionRefs)) refs.clear();
    this.registry.endScopedExposure();
  }

  /**
   * Release this composition's ownership of one capability: its tools leave the
   * live schema and its context, prompt, evidence and integration contributions
   * unmount.
   *
   * Nothing about authority changes and nothing is deleted — the capability stays
   * in the catalog and can be opened again. This is what lets a model shape its own
   * toolbox once it knows the shape of the task: "open" was always available while
   * "close" was not, so a run carried every auto-leased capability to the end.
   *
   * `close` is also the end of the state that only a lease owns (context providers,
   * timers, listeners), so a capability that is closed and reopened starts clean.
   */
  releaseCapability(id: string): void {
    const entry = this.leases.get(id);
    if (!entry) return;
    this.leases.delete(id);
    for (const dispose of entry.disposers.reverse()) { try { dispose(); } catch { /* continue exact-owner cleanup */ } }
    this.onEvent?.("capability.released", { capabilityId: id, version: entry.manifest.version });
  }
}

/** Which capabilities a run leases on turn 1 (honest schema). */
export interface CapabilityLeasePolicy {
  /** Local inference pays prefill for every schema; maintenance stays on demand. */
  localProvider?: boolean;
  ingestIsolated: boolean;
  planMode: boolean;
  skipWorkspace: boolean;
  evolveMode: boolean;
  nanoBanana: boolean;
  falMedia: boolean;
  desktop: boolean;
  /** Hidden elevated system-control capability, granted explicitly for this run. */
  elevated?: boolean;
  hasMcp: boolean;
  hasCms: boolean;
  /**
   * Host fact: an expectations/baseline directory is configured for this project.
   * That is the baseline capability's own trigger, so a configured project keeps
   * the exact lease it had before narrowing.
   */
  baselineConfigured?: boolean;
  /** The host asked for a preview-only run: it will dispatch open_preview itself. */
  previewOnly?: boolean;
  /** Vision Q&A over supplied images — the mode artifact-inspection owns. */
  visionQa?: boolean;
  /**
   * This run IS a delegated work package, and this is its role. A package's toolbox
   * answers to its package, not to the session that spawned it: it starts from
   * PACKAGE_SCOPE_CAPABILITY_IDS and opens anything else on demand. Absent for a
   * parent run and for a user's own session, whose lease is unchanged.
   */
  packageRole?: "analyze" | "implement";
  /**
   * Revert control. True serves the pre-narrowing wide lease exactly, so the
   * before/after comparison is a set equality rather than a story. Hosts set it
   * explicitly (`runAgent({ wideToolLease: true })`) or through
   * `CLASP_WIDE_TOOL_LEASE=1`.
   */
  wideLease?: boolean;
}

/**
 * The wide lease: every capability a run served before narrowing, unconditionally.
 *
 * Kept as its own function because it is still a real, reachable composition —
 * the revert flag (`policy.wideLease`), the honest before/after measurement, and
 * any host that wants the old behaviour back.
 */
export function wideLeaseCapabilityIds(policy: CapabilityLeasePolicy): string[] {
  const ids = new Set<string>(["base"]);
  if (policy.ingestIsolated) {
    ids.add("capsule-ingest");
    ids.add("memory");
    return [...ids];
  }
  ids.add("memory");
  ids.add("skills");
  ids.add("research");
  ids.add("artifact-inspection");
  ids.add("baseline");
  ids.add("standards");
  if (policy.planMode) ids.add("plan");
  if (!policy.skipWorkspace) ids.add("workspace");
  if (!policy.skipWorkspace && !policy.planMode && policy.packageRole !== "analyze") ids.add("reports");
  if (policy.evolveMode) {
    ids.add("framework-introspection");
    ids.add("framework-repair");
  }
  if (policy.nanoBanana) ids.add("nano-banana");
  if (policy.falMedia) ids.add("fal-media");
  if (policy.desktop) ids.add("windows-desktop");
  if (policy.elevated) ids.add("system-elevated");
  if (policy.hasMcp) ids.add("mcp");
  if (policy.hasCms) ids.add("cms");
  return [...ids];
}

/**
 * Legacy name for the wide lease.
 *
 * Runs no longer call this: `defaultLeaseCapabilityIds` is the served lease, and
 * this resolves to `wideLeaseCapabilityIds` so direct callers keep their exact
 * pre-narrowing meaning.
 *
 * @deprecated Use `defaultLeaseCapabilityIds` (what a run serves) or
 * `wideLeaseCapabilityIds` (the explicit revert).
 */
export function autoLeaseCapabilityIds(policy: CapabilityLeasePolicy): string[] {
  return wideLeaseCapabilityIds(policy);
}

/**
 * Capabilities a run does not obviously need on turn 1, decided from the
 * manifests' own triggers/authority rather than from anything about the task text:
 *
 * - `baseline` — trigger "baseline directory configured". With no configured
 *   directory there is nothing to read, so the lease is pure context cost.
 * - `standards` — trigger "standard review". The project's saved standards are
 *   *served as prompt text* by the context compiler every turn; the tools only
 *   list/revise them, which is a deliberate act.
 *
 * `research` is deliberately NOT in this set, for the same reason
 * `artifact-inspection` is not: **the loop's own gates dead-end without it.**
 * `assessResearchHonestyGate` refuses a finish on a research-required ask
 * ("research is required for this run"), and `research-listing-only` refuses a
 * finish built on index pages — both demand tools the run must already hold. A
 * fallback contract declares nothing, so leaving `research` on demand left such a
 * run unable to satisfy a gate it could not see the tools for.
 *
 * MEASURED (`run_example_0fc308`, 2026-10-07): an ask opening with "research
 * impressive portfolio designs" ran with `research` unleased, so it had no
 * web_search / browse_page / deep_research at all. It "researched" by running
 * `echo "Researching impressive portfolio designs..."` three times, and the craft
 * review then failed the delivery for having no research grounding.
 *
 * The window still governs: `fitCapabilityLease` defers `research` when the
 * schemas genuinely will not fit, and for an ask that requires research the loop
 * passes it as `mandatory` so it cannot be deferred at all.
 */
export const ON_DEMAND_CAPABILITY_IDS: readonly string[] = ["baseline", "standards", "reports"];

/**
 * WHAT A DELEGATED PACKAGE STARTS WITH — and why it is smaller than a session's.
 *
 * MEASURED (live child run_example_441ef5_pkg2): a package was served **28 tools / 8,541
 * schema tokens on EVERY turn** (`boundaryReceipt.toolSchemaTokens`) — across the 6-8 turns
 * a package actually takes, roughly **60k of its 180k allowance** re-stating tools. The
 * attribution by capability was: `base` 14 (read/search/evidence/notes/help/finish/
 * capability_open), `memory` 5, `artifact-inspection` 4, `baseline` 3, `skills` 1,
 * `workspace` 1 (`attachment_export`). A read-only package scoped to project paths uses the
 * base and none of the rest — and the `baseline` tools were leased by a HOST fact (the
 * session's configured baseline directory, unrelated to the package), while
 * `attachment_export` needs attachments a package never has.
 *
 * Nothing is lost: every deferred capability stays one `capability_open` away — the
 * mechanism's own contract is "Nothing is forbidden and nothing was deleted — reopen it in
 * one step" — and `capability_open`/`capability_close` are both in `base`. An `implement`
 * package keeps `workspace`, because writing inside its scope is its job.
 */
export const PACKAGE_SCOPE_CAPABILITY_IDS: Readonly<Record<"analyze" | "implement", readonly string[]>> = {
  analyze: ["base"],
  implement: ["base", "workspace", "reports"],
};

/**
 * The lease a run actually serves: the wide lease minus the capabilities that
 * arrive on demand, plus the ones a *harness* signal makes non-optional here.
 *
 * Nothing is guessed from the task text. The three add-backs below are host facts
 * or mode contracts that already exist in the repo:
 * - Plan Mode: `plan-mode.ts` states the research pipeline stays allowed so
 *   scoping can deep-read and distil techniques.
 * - Preview-only / vision Q&A: the preview mode dispatches `open_preview` itself,
 *   and vision Q&A is the artifact-inspection mode.
 * - A configured baseline directory is the baseline capability's own trigger.
 *
 * A delegated package is the one caller that does NOT get those host add-backs: its
 * toolbox answers to its package, not to the session that spawned it (see
 * PACKAGE_SCOPE_CAPABILITY_IDS).
 */
export function defaultLeaseCapabilityIds(policy: CapabilityLeasePolicy): string[] {
  const wide = wideLeaseCapabilityIds(policy);
  // Isolated ingest already serves the smallest honest composition, and nothing
  // outside it may be opened there.
  if (policy.ingestIsolated) return wide;
  if (policy.wideLease) return wide;
  if (policy.packageRole) {
    const allowed = new Set(PACKAGE_SCOPE_CAPABILITY_IDS[policy.packageRole]);
    return wide.filter((id) => allowed.has(id) && !ON_DEMAND_CAPABILITY_IDS.includes(id));
  }
  const ids = new Set(wide);
  for (const id of ON_DEMAND_CAPABILITY_IDS) ids.delete(id);
  if (policy.localProvider) for (const id of ["memory", "skills", "mcp"]) ids.delete(id);
  if (policy.planMode) ids.add("research");
  if (policy.previewOnly || policy.visionQa) ids.add("artifact-inspection");
  if (policy.baselineConfigured) ids.add("baseline");
  return [...ids];
}

/**
 * What a run's own task contract declares it needs, as a structural subset of
 * `TaskRunContract` — the task controller stays free to evolve its type.
 */
export interface DeclaredTaskNeed {
  /** Model judgment: "required" | "optional" | "not_needed" | "unknown". */
  researchNeed?: string | null;
  /** The contract's own statement that the user asked this run to change project files. */
  workspaceDelivery?: "required" | "not_needed" | "unknown" | string | null;
  /** Concrete artifacts the run declared it will deliver or touch. */
  artifactTargets?: readonly string[] | null;
  criteria?: ReadonlyArray<{ acceptableEvidence?: readonly string[] | null }> | null;
}

/**
 * Capabilities the run's own declaration makes necessary, or none.
 *
 * Every signal below is declared by the model — never a keyword match on the task:
 *
 * - `researchNeed === "required"` → `research`. The loop's closure logic
 *   (`runClosureToolNames`) already treats exactly this field as "this run needs
 *   external evidence", and only `research` declares the network authority and
 *   the source/browser-state adapters that produce it. "optional"/"unknown" lease
 *   nothing: ability stays one `capability_open` away.
 * - Any criterion accepting `browser-action`/`browser-state` evidence → the
 *   `artifact-inspection` adapters. These two kinds are the run saying it will
 *   need rendered/interacted state, which is what the loop reads as a UI outcome.
 *   The broader kinds every deliverable criterion lists by default (`render`,
 *   `document`, `code`, `tool`) are deliberately not signals: they would lease the
 *   capability for every contract and defeat the narrowing.
 * - A named `artifactTargets` entry → `artifact-inspection`: the run declared a
 *   concrete artifact, which is the capability's own trigger ("visible artifact").
 *
 * A missing contract (`null`) declares nothing and leases nothing extra.
 */
export function declaredCapabilityIds(need: DeclaredTaskNeed | null | undefined): string[] {
  if (!need) return [];
  const ids = new Set<string>();
  if (need.researchNeed === "required") ids.add("research");
  /**
   * THE ASK'S OWN DELIVERY CONTRACT MAKES THE WRITE SURFACE MANDATORY.
   *
   * `workspace` owns write_file / edit_file / create_dir / delete_file /
   * run_command — the only tools that can satisfy a delivery contract. It used to
   * be an optional capability, so the window-shaped lease (which drops optional
   * capabilities largest-first) sacrificed it while keeping the cheaper analysis
   * capabilities. MEASURED (`run_example_05f243`, 2026-11-25): contract said
   * workspaceDelivery "required", the lease deferred `workspace` against a 13,312
   * schema-token ceiling, the model had no write tool for 20+ turns, and the finish
   * gate refused "write_file a new or fully rewritten page" — a tool the run was
   * never served. The model could only loop read_file/run_notes/todo.
   *
   * The contract's field is host-visible ("the user asked this run to change
   * files") and cheap to honour: mandatory capabilities are always served by
   * `fitCapabilityLease`, so a narrow window states the mandatory surface it cannot
   * carry instead of silently removing the ability to act.
   */
  if (need.workspaceDelivery === "required") ids.add("workspace");
  if ((need.artifactTargets?.length || 0) > 0) ids.add("artifact-inspection");
  const acceptsBrowserEvidence = (need.criteria || []).some((criterion) =>
    (criterion.acceptableEvidence || []).some(
      (kind) => kind === "browser-action" || kind === "browser-state",
    ),
  );
  if (acceptsBrowserEvidence) ids.add("artifact-inspection");
  return [...ids];
}

/**
 * Everything this policy allows a run to open but has not leased: the narrowed
 * on-demand capabilities plus the maintenance/authoring surfaces. Advertised by
 * id in `capability_open`'s description so the model can see the shape of the
 * full toolbox without carrying its schemas.
 */
export function deferredCapabilityIds(policy: CapabilityLeasePolicy): string[] {
  // Nothing may be opened during an isolated ingest run except the ingest and
  // memory surfaces, so the menu advertises nothing there.
  if (policy.ingestIsolated) return [];
  const leased = new Set(defaultLeaseCapabilityIds(policy));
  const onDemand = wideLeaseCapabilityIds(policy).filter((id) => !leased.has(id));
  // Capsule authoring is on demand in every run: the compound ingest job owns the
  // ingest flow (its own check forbids memory_propose from being model-visible
  // there), and a run that wants to author a proposal opens this capability. Its
  // schema is 7 217 chars — the largest single item in the catalogue — so carrying
  // it by default cost ~1 900 tokens per turn for a tool most turns never call.
  //
  // Custom-tool authoring is on demand in every run for the same reason and is
  // advertised here for the same reason: it is a Full-access-only authoring
  // surface (`tool_propose`, `tool_list_custom`) that no ordinary turn calls, and
  // an id in this menu is what makes it reachable by choice instead of only
  // through the refusal a blind call comes back with.
  const maintenance = policy.evolveMode
    ? ["gate-authoring", "capsule-authoring", "memory-maintenance", "custom-tools"]
    : ["capsule-authoring", "memory-maintenance", "custom-tools"];
  /**
   * D1 — `craft-review` is on demand in EVERY run and advertised here for the same reason the two
   * authoring surfaces are: it is not part of the lease and not part of the wide lease, so an id in
   * this menu is the ONLY thing that makes `judge_artifact` reachable rather than merely registered.
   *
   * It is not leased by any task shape on purpose. Craft judgment may be ASKED for at any turn — the
   * whole point of D1 — but it must not cost a schema on every turn to a run that never asks, so the
   * model decides with one `capability_open {"id":"craft-review"}`.
   *
   * D3's `verify-states` is advertised for exactly the same reason and is the same shape of surface:
   * not leased anywhere, one id in this menu is the only thing that makes the coverage matrix
   * reachable rather than merely registered.
   */
  const onDemandSurfaces = ["craft-review", "verify-states", "know-how"];
  return [...new Set([...onDemand, ...maintenance, ...onDemandSurfaces])];
}

/**
 * Fit a run's INTENT lease to the window it is actually served against.
 *
 * WHY THIS EXISTS. MEASURED (final-push §2, M4/M8): the served tool contract was ~14,012
 * schema tokens with no relationship to the window. At an 8,192-token window that is
 * larger than the entire window, so the request guard refused before any provider call;
 * at 32k it was 68% of what the window left for messages. The lease policy says what a
 * run is ALLOWED to serve; this decides how much of it fits right now.
 *
 * Rule, in order:
 *   1. `mandatory` capabilities are served whatever they cost — `base` owns `read_file`,
 *      `search_files`, `tool_help` and `finish`, and the run's own contract-declared
 *      capabilities are needed by definition. Dropping either would trade "cannot run"
 *      for "cannot act".
 *   2. The remaining intended capabilities are added LARGEST FIRST, so the ones dropped
 *      are the ones that buy the least room — the policy's own preference order decides
 *      what is kept, not this function.
 *   3. Whatever does not fit is deferred BY ID, still openable in one `capability_open`
 *      (`deferredCapabilityIds` advertises them).
 *
 * `fits: false` means even the mandatory set exceeds the ceiling. That is a fact about
 * the window, not a failure to report as success — the caller must state it (the program's
 * rule 1: a mechanism that detects insufficiency names it).
 */
export interface CapabilityLeaseFit {
  served: string[];
  /** Intended capabilities not served now; every one is still one `capability_open` away. */
  deferred: string[];
  /** Measured schema cost of `served`. */
  schemaTokens: number;
  /** The ceiling this fit was solved against. */
  capTokens: number;
  /** Cost of the mandatory set alone, for the caller's report. */
  mandatoryTokens: number;
  /** False when the mandatory set alone exceeds the ceiling. */
  fits: boolean;
}

export function fitCapabilityLease(input: {
  /** What the lease policy would serve with an unlimited window. */
  intended: readonly string[];
  /** Always served: `base`, plus whatever the run's own contract declared. */
  mandatory: readonly string[];
  /** Measured schema cost of one capability, as the provider will see it. */
  costOf: (capabilityId: string) => number;
  maxSchemaTokens: number;
}): CapabilityLeaseFit {
  const intended = [...new Set(input.intended)];
  const mandatory = new Set(input.mandatory.filter((id) => intended.includes(id)));
  const served = intended.filter((id) => mandatory.has(id));
  const cost = (id: string) => Math.max(0, Math.floor(input.costOf(id) || 0));
  const mandatoryTokens = served.reduce((sum, id) => sum + cost(id), 0);
  let total = mandatoryTokens;
  // Largest first: the smallest set of drops buys the most room, so the capabilities that
  // remain are the cheap ones the policy already chose to keep.
  const optional = intended
    .filter((id) => !mandatory.has(id))
    .map((id) => ({ id, cost: cost(id) }))
    .sort((a, b) => b.cost - a.cost || a.id.localeCompare(b.id));
  const dropped: string[] = [];
  for (const item of optional) {
    if (total + item.cost <= input.maxSchemaTokens) {
      served.push(item.id);
      total += item.cost;
      continue;
    }
    dropped.push(item.id);
  }
  return {
    served,
    deferred: intended.filter((id) => !served.includes(id)),
    schemaTokens: total,
    capTokens: Math.max(0, Math.floor(input.maxSchemaTokens)),
    mandatoryTokens,
    fits: total <= input.maxSchemaTokens,
  };
}

export function formatCapabilityOpenDescription(
  catalog: { list: () => Array<{ id: string; description: string }> },
  deferredIds: string[],
): string {
  const byId = new Map(catalog.list().map((item) => [item.id, item]));
  const listed = deferredIds
    .map((id) => byId.get(id))
    .filter((item): item is { id: string; description: string } => !!item);
  if (!listed.length) {
    return "Open a capability that is allowed for this run but not yet active. All allowed capabilities for this run are already on the live schema.";
  }
  return (
    "Open one allowed capability that is not already on the live schema. Remaining IDs: " +
    listed.map((item) => `${item.id} (${item.description})`).join("; ") +
    ". Do not use this to obtain tools that are already listed this turn."
  );
}

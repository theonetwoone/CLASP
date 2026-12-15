// Tool-contract narrowing against the current lease policy.
// Research remains initially available so fallback-contract runs can satisfy
// research gates. Baseline, reports and standards are deferred. These checks measure
// the actual before/after schemas, verify exact tool sets and exercise the
// advertised recovery route through real registry and loop dispatch.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  createDefaultCapabilityCatalog,
  declaredCapabilityIds,
  defaultLeaseCapabilityIds,
  deferredCapabilityIds,
  fitCapabilityLease,
  RegistryRunComposition,
  wideLeaseCapabilityIds,
  type CapabilityLeasePolicy,
} from "../core/kernel/capabilities";
import { Registry, type ToolContext, type ToolResult } from "../core/tools/registry";
import { renderToolsPrompt } from "../core/providers/toolparse";

type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

/**
 * Exact wide profile for the current catalogue. This is the pin the revert
 * flag has to reproduce: if a future change widens or narrows the wide profile,
 * the before/after comparison stops being a measurement.
 */
const PRE_NARROWING_LEASE = [
  "artifact-inspection",
  "base",
  "baseline",
  "memory",
  "reports",
  "research",
  "skills",
  "standards",
  "workspace",
] as const;

/** Independent pin for each deferred capability, including native reports. */
const NARROWED_TO_ON_DEMAND = ["baseline", "standards", "reports"] as const;

/**
 * The four tools that used to be registered by no capability manifest at all.
 *
 * They were PRE-EXISTING and unrelated to the lease narrowing: `custom.ts`
 * registers `tool_propose`/`tool_list_custom` (tier "meta", so policy-allowed
 * only at FULL access) and `research-hologram.ts` registers
 * `research_source_set_status`/`research_capsule_set_status`, and no manifest
 * named them — so a scoped run could not serve them at any access level. The
 * `tool surface reachability` smoke group cannot see them either, because its
 * group list omits `custom` and `research-hologram`.
 *
 * They have homes now: the two research gates sit in `research`, beside the
 * propose/list/write/query tools whose output they approve, and the two
 * custom-tool tools sit in the on-demand `custom-tools` capability. The orphan
 * assertion below is therefore name-free — it requires ZERO orphans across the
 * whole registered catalogue — and this list is only the set whose route back to
 * a capability is proven end to end. It has to be named because they were never
 * in the wide lease, so the `wideOnly` loop further down cannot reach them.
 */
const FORMERLY_ORPHANED_TOOLS = [
  "research_capsule_set_status",
  "research_source_set_status",
  "tool_list_custom",
  "tool_propose",
] as const;

const BASE_POLICY: CapabilityLeasePolicy = {
  ingestIsolated: false,
  planMode: false,
  skipWorkspace: false,
  evolveMode: false,
  nanoBanana: false,
  falMedia: false,
  desktop: false,
  hasMcp: false,
  hasCms: false,
};

const sameSet = (a: Iterable<string>, b: Iterable<string>): boolean => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
};

const sorted = (values: Iterable<string>): string[] => [...values].sort();

/**
 * The whole catalogue, registered from the current module names.
 *
 * `standards`, `ingest` and `delegate` export `registerStandardTools`,
 * `registerIngestTool` and `registerDelegateTools`; `diff` and `checkpoints`
 * export no registrar at all. A measurement that skipped five groups would be
 * measuring a smaller toolbox than the host can serve, so every group here is
 * resolved from the module itself and every failure is reported, not swallowed.
 */
async function buildCatalogue(root: string): Promise<{
  registry: Registry;
  registered: string[];
  skipped: string[];
}> {
  const { TodoStore } = await import("../core/tools/todo");
  const { CapsuleStore } = await import("../core/memory/store");
  const store = new CapsuleStore(root);
  const todoStore = new TodoStore();
  const registry = new Registry();
  const skipped: string[] = [];
  const groups: Array<[string, string, (mod: Record<string, unknown>) => void]> = [
    ["../core/tools/fs", "fs", (m) => (m.registerFsTools as (r: Registry) => void)(registry)],
    ["../core/tools/shell", "shell", (m) => (m.registerShellTools as (r: Registry) => void)(registry)],
    ["../core/tools/git", "git", (m) => (m.registerGitTools as (r: Registry) => void)(registry)],
    ["../core/tools/project-info", "project-info", (m) => (m.registerProjectInfoTool as (r: Registry) => void)(registry)],
    ["../core/tools/tool-help", "tool-help", (m) => (m.registerToolHelpTool as (r: Registry) => void)(registry)],
    ["../core/kernel/evidence-store", "evidence", (m) => (m.registerEvidenceTool as (r: Registry) => void)(registry)],
    ["../core/search/hybrid", "semantic-search", (m) => (m.registerSemanticSearchTool as (r: Registry) => void)(registry)],
    ["../core/tools/ocr", "ocr", (m) => (m.registerOcrTool as (r: Registry) => void)(registry)],
    ["../core/tools/generated-media", "generated-media", (m) =>
      (m.registerGeneratedMediaTools as (r: Registry, o: unknown) => void)(registry, {
        getGeminiApiKey: () => "",
        getFalApiKey: () => "",
      })],
    ["../core/tools/delegate", "delegate", (m) => (m.registerDelegateTools as (r: Registry) => void)(registry)],
    ["../core/tools/scout", "scout", (m) => (m.registerScoutTools as (r: Registry) => void)(registry)],
    ["../core/tools/todo", "todo", (m) =>
      (m.registerTodoTool as (r: Registry, s: unknown) => void)(registry, todoStore)],
    ["../core/tools/plan", "plan", (m) => (m.registerPlanTools as (r: Registry) => void)(registry)],
    ["../core/tools/fetch", "fetch", (m) => (m.registerFetchTool as (r: Registry) => void)(registry)],
    ["../core/tools/research", "research", (m) => (m.registerResearchTools as (r: Registry) => void)(registry)],
    ["../core/tools/research-hologram", "research-hologram", (m) =>
      (m.registerResearchHologramTools as (r: Registry, o: unknown) => void)(registry, {
        getGate: () => "ungated",
        getConfigAllowlist: () => [],
        memoryStore: store,
        getServeTokens: () => undefined,
      })],
    ["../core/tools/browse", "browse", (m) => (m.registerBrowseTools as (r: Registry) => void)(registry)],
    ["../core/tools/ingest", "ingest", (m) => (m.registerIngestTool as (r: Registry) => void)(registry)],
    ["../core/tools/memory", "memory", (m) =>
      (m.registerMemoryTools as (r: Registry, s: unknown) => void)(registry, store)],
    ["../core/tools/processed", "processed", (m) =>
      (m.registerProcessedTools as (r: Registry, s: unknown) => void)(registry, store)],
    ["../core/tools/skills", "skills", (m) => (m.registerSkillTools as (r: Registry) => void)(registry)],
    ["../core/tools/baseline", "baseline", (m) => (m.registerBaselineTools as (r: Registry) => void)(registry)],
    ["../core/tools/reports", "reports", (m) => (m.registerReportTools as (r: Registry) => void)(registry)],
    ["../core/tools/standards", "standards", (m) => (m.registerStandardTools as (r: Registry) => void)(registry)],
    ["../core/tools/windows-desktop", "windows-desktop", (m) =>
      (m.registerWindowsDesktopTools as (r: Registry) => void)(registry)],
    ["../core/tools/verify_ui", "verify-ui", (m) => (m.registerVerifyUiTool as (r: Registry) => void)(registry)],
    ["../core/tools/open-preview", "open-preview", (m) =>
      (m.registerOpenPreviewTool as (r: Registry) => void)(registry)],
    ["../core/tools/custom", "custom", (m) => (m.registerCustomTools as (r: Registry, p: string) => void)(registry, root)],
    ["../core/tools/evolve", "evolve", (m) => (m.registerEvolveTools as (r: Registry) => void)(registry)],
    ["../core/agent/finish", "finish", (m) =>
      (m.registerFinishTool as (r: Registry, f: () => void, o: unknown) => void)(registry, () => undefined, {
        workspaceMutated: () => false,
      })],
  ];
  for (const [module, label, register] of groups) {
    try {
      const mod = (await import(module)) as Record<string, unknown>;
      register(mod);
    } catch (error) {
      skipped.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { registry, registered: registry.names(), skipped };
}

/** One lease profile served exactly the way a run serves it. */
async function serve(ids: string[], root: string): Promise<{
  registry: Registry;
  composition: RegistryRunComposition;
  registered: string[];
  skipped: string[];
  served: string[];
  textChars: number;
  textTokens: number;
  schemaChars: number;
  schemaTokens: number;
}> {
  const { registry, registered, skipped } = await buildCatalogue(root);
  const composition = new RegistryRunComposition(registry, createDefaultCapabilityCatalog());
  for (const id of ids) composition.activate(id, { allowMissing: true });
  const specs = await registry.availableSpecs();
  const text = renderToolsPrompt(specs);
  const schema = JSON.stringify(specs);
  const tokens = (value: string) => Math.ceil(value.length / 4);
  return {
    registry,
    composition,
    registered,
    skipped,
    served: specs.map((spec) => spec.name).sort(),
    textChars: text.length,
    textTokens: tokens(text),
    schemaChars: schema.length,
    schemaTokens: tokens(schema),
  };
}

export async function runToolLeaseNarrowingCheck(
  checkFn: (name: string, ok?: boolean, detail?: string) => void,
): Promise<void> {
  const check: CheckFn = checkFn;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-lease-narrowing-"));
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const ctx = {
    root,
    runId: "tool-lease-narrowing",
    approval: async () => "allow",
    checkpoints: new CheckpointStore(root),
  } as unknown as ToolContext;
  try {
    const catalog = createDefaultCapabilityCatalog();
    const manifests = catalog.list();
    const manifestTools = new Map(manifests.map((manifest) => [manifest.id, manifest.tools || []]));
    const narrowed = [...NARROWED_TO_ON_DEMAND];

    // ---------------------------------------------------------------- catalogue
    const wideIds = wideLeaseCapabilityIds({ ...BASE_POLICY, wideLease: true });
    const defaultIds = defaultLeaseCapabilityIds(BASE_POLICY);
    const wide = await serve(wideIds, root);
    const narrow = await serve(defaultIds, root);

    const listed = new Set(manifests.flatMap((manifest) => manifest.tools || []));
    const orphans = wide.registered.filter((name) => !listed.has(name));
    const servedUnlisted = [...new Set([...wide.served, ...narrow.served])].filter((name) => !listed.has(name));
    // Which manifest(s) own each tool, for the legibility detail below. Ownership
    // is allowed to be plural (`browse_page` is served by `research` and
    // `artifact-inspection`), but every registered tool needs at least one owner:
    // a tool no manifest lists is a tool no `capability_open` can ever serve, so
    // the only tolerable orphan count is zero — not a pinned set of known gaps.
    const owners = new Map<string, string[]>();
    for (const manifest of manifests) {
      for (const name of manifest.tools || []) {
        owners.set(name, [...(owners.get(name) || []), manifest.id]);
      }
    }
    check(
      "the legibility proof runs on the whole catalogue: every group resolves, every served tool is listed in a manifest, and no registered tool is an orphan",
      wide.registered.length >= 90 &&
        wide.skipped.length === 0 &&
        servedUnlisted.length === 0 &&
        orphans.length === 0,
      JSON.stringify({
        registered: wide.registered.length,
        skipped: wide.skipped,
        servedUnlisted,
        orphans,
        formerlyOrphanedOwners: Object.fromEntries(
          FORMERLY_ORPHANED_TOOLS.map((name) => [name, owners.get(name) || []]),
        ),
      }),
    );
    check(
      "the default lease is strictly smaller: exactly the on-demand capabilities left the unconditional lease",
      narrowed.every((id) => !defaultIds.includes(id)) &&
        narrowed.every((id) => wideIds.includes(id)) &&
        defaultIds.length === wideIds.length - narrowed.length &&
        sameSet(defaultIds, wideIds.filter((id) => !narrowed.includes(id as (typeof narrowed)[number]))),
      JSON.stringify({ default: sorted(defaultIds), wide: sorted(wideIds) }),
    );
    check(
      "the on-demand capabilities are advertised by id in the capability_open menu",
      narrowed.every((id) => deferredCapabilityIds(BASE_POLICY).includes(id)),
      JSON.stringify({ onDemand: deferredCapabilityIds(BASE_POLICY) }),
    );

    // ------------------------------------------------------------- measurement
    const toolDrop = wide.served.length - narrow.served.length;
    const textDrop = wide.textChars - narrow.textChars;
    const schemaDrop = wide.schemaChars - narrow.schemaChars;
    check(
      "the served contract the model pays for every turn shrinks by the stated amount",
      toolDrop >= 8 && textDrop >= 4_000 && schemaDrop >= 5_000,
      JSON.stringify({
        tools: `${wide.served.length} -> ${narrow.served.length} (-${toolDrop})`,
        text: `${wide.textChars} -> ${narrow.textChars} chars (-${textDrop}); ~${wide.textTokens} -> ~${narrow.textTokens} tokens`,
        nativeSchema: `${wide.schemaChars} -> ${narrow.schemaChars} chars (-${schemaDrop}); ~${wide.schemaTokens} -> ~${narrow.schemaTokens} tokens`,
      }),
    );

    // ------------------------------------------------- reversibility, by set
    check(
      "the wide lease flag restores exactly the pre-narrowing lease (set equality against the pin, not a count)",
      sameSet(wideLeaseCapabilityIds({ ...BASE_POLICY, wideLease: true }), PRE_NARROWING_LEASE) &&
        sameSet(defaultLeaseCapabilityIds({ ...BASE_POLICY, wideLease: true }), PRE_NARROWING_LEASE) &&
        !sameSet(defaultIds, PRE_NARROWING_LEASE),
      JSON.stringify({ restored: sorted(wideLeaseCapabilityIds({ ...BASE_POLICY, wideLease: true })), pinned: [...PRE_NARROWING_LEASE] }),
    );
    const stillLeasedTools = new Set(defaultIds.flatMap((id) => manifestTools.get(id) || []));
    const expectedWideOnly = sorted(
      narrowed
        .flatMap((id) => manifestTools.get(id) || [])
        .filter((name) => wide.registered.includes(name))
        .filter((name) => wide.served.includes(name))
        .filter((name) => !stillLeasedTools.has(name)),
    );
    const wideOnly = wide.served.filter((name) => !narrow.served.includes(name));
    check(
      "the restored wide run serves exactly the narrow set plus the narrowed capabilities' own tools",
      wideOnly.length >= 12 && sameSet(wideOnly, expectedWideOnly) &&
        ["present_report", "report_export", "report_schema", "report_validate"].every(name => wideOnly.includes(name)),
      JSON.stringify({ wideOnly, expectedWideOnly }),
    );

    // ------------------------------- every narrowed capability is openable by id
    const openability: string[] = [];
    for (const id of narrowed) {
      narrow.composition.activate(id, { allowMissing: true });
      const tools = (manifestTools.get(id) || []).filter((name) => wide.registered.includes(name));
      const closed = tools.filter((name) => !narrow.registry.isExposed(name));
      const served = new Set((await narrow.registry.availableSpecs()).map((spec) => spec.name));
      const missing = tools.filter((name) => !served.has(name));
      if (!narrow.composition.isActive(id) || closed.length || missing.length) {
        openability.push(`${id}: closed=${closed.join(",")} missing=${missing.join(",")}`);
      }
      narrow.composition.releaseCapability(id);
    }
    check(
      "every capability removed from the default lease is still openable by id, and its tools appear once opened",
      openability.length === 0,
      JSON.stringify({ narrowed, opened: narrowed.length, failures: openability }),
    );

    // ------------------------------------------- the unserved call is a route
    const unservedTool = "baseline_list";
    const refusal: ToolResult = await narrow.registry.dispatch(unservedTool, {}, ctx);
    const refusalText = String(refusal.error || "");
    check(
      "a call to a tool this run does not serve names the tool, its capability, the exact open call and tool_help",
      refusal.ok === false &&
        new RegExp(`tool "${unservedTool}" exists`).test(refusalText) &&
        /capability "baseline"/.test(refusalText) &&
        /capability_open \{"id":"baseline"\}/.test(refusalText) &&
        new RegExp(`tool_help \\{"name":"${unservedTool}"\\}`).test(refusalText) &&
        /without opening or leasing anything/.test(refusalText),
      refusalText,
    );
    const helpBefore: ToolResult = await narrow.registry.dispatch("tool_help", { name: unservedTool }, ctx);
    check(
      "tool_help explains a tool that is not served, without opening anything",
      helpBefore.ok === true &&
        String(helpBefore.output).includes("FULL PURPOSE") &&
        String(helpBefore.output).includes("ARGUMENTS (full schema") &&
        !narrow.composition.isActive("baseline"),
      JSON.stringify({
        ok: helpBefore.ok,
        stillClosed: !narrow.composition.isActive("baseline"),
        head: String(helpBefore.output).slice(0, 80),
      }),
    );

    // ------------------------------------ every wide-served tool is still reachable
    const unreachable: string[] = [];
    for (const name of wideOnly) {
      const route = await narrow.registry.dispatch(name, {}, ctx);
      const text = String(route.error || "");
      const capabilityId = /capability "([a-z-]+)"/.exec(text)?.[1];
      const owns = capabilityId ? (manifestTools.get(capabilityId) || []).includes(name) : false;
      const help = await narrow.registry.dispatch("tool_help", { name }, ctx);
      if (route.ok !== false || !capabilityId || !owns || help.ok !== true) {
        unreachable.push(`${name} -> ${capabilityId || "no route"}`);
      }
    }
    check(
      "no tool that was served before is unreachable now: each names a capability that lists it and can be explained on demand",
      // The size guard is the non-vacuity half: with nothing narrowed, "nothing
      // is unreachable" would be true for the wrong reason.
      wideOnly.length >= 8 && unreachable.length === 0,
      JSON.stringify({ checked: wideOnly.length, unreachable }),
    );

    // --------------------------- the formerly-orphan tools have a route as well
    // The four tools that no manifest listed were never in the wide lease, so the
    // loop above cannot reach them. Now that they have homes, the same proof has
    // to hold for them: a call to one must name the capability that lists it, that
    // capability must be one this run can actually have (advertised by id in the
    // menu, or active), and `tool_help` must still explain the tool.
    const orphanRouteFailures: string[] = [];
    for (const name of FORMERLY_ORPHANED_TOOLS) {
      const activeOwner = (owners.get(name) || []).some(id => narrow.composition.isActive(id));
      if (activeOwner && narrow.registry.isExposed(name)) {
        const help = await narrow.registry.dispatch("tool_help", { name }, ctx);
        if (!help.ok) orphanRouteFailures.push(`${name}: active owner but help unavailable`);
        continue;
      }
      const route = await narrow.registry.dispatch(name, {}, ctx);
      const text = String(route.error || "");
      const capabilityId = /capability "([a-z-]+)"/.exec(text)?.[1];
      const owns = capabilityId ? (manifestTools.get(capabilityId) || []).includes(name) : false;
      const advertised = capabilityId
        ? deferredCapabilityIds(BASE_POLICY).includes(capabilityId) || narrow.composition.isActive(capabilityId)
        : false;
      const help = await narrow.registry.dispatch("tool_help", { name }, ctx);
      if (route.ok !== false || !capabilityId || !owns || !advertised || help.ok !== true) {
        orphanRouteFailures.push(
          `${name} -> ${capabilityId || "no route"} (owns=${owns} advertised=${advertised} help=${help.ok})`,
        );
      }
    }
    check(
      "each formerly-orphan tool is now served on demand: its refusal names a capability that lists it and that the open menu advertises",
      orphanRouteFailures.length === 0,
      JSON.stringify({ checked: [...FORMERLY_ORPHANED_TOOLS], failures: orphanRouteFailures }),
    );

    // ------------------------------------------------- model-declared need, unit
    const declares = {
      required: declaredCapabilityIds({ researchNeed: "required" }),
      browserEvidence: declaredCapabilityIds({ criteria: [{ acceptableEvidence: ["code", "browser-state"] }] }),
      artifact: declaredCapabilityIds({ artifactTargets: ["index.html"] }),
      silent: declaredCapabilityIds({ researchNeed: "optional", artifactTargets: [], criteria: [] }),
      absent: declaredCapabilityIds(null),
    };
    check(
      "the run's own declaration leases exactly the capability that owns the declared kind, and a silent or absent contract leases nothing",
      declares.required.includes("research") &&
        declares.browserEvidence.includes("artifact-inspection") &&
        declares.artifact.includes("artifact-inspection") &&
        declares.silent.length === 0 &&
        declares.absent.length === 0,
      JSON.stringify(declares),
    );

    // ------------------------------------- declared delivery, unit (the write surface)
    /**
     * MEASURED (`run_example_05f243`, 2026-11-25): the contract said
     * workspaceDelivery "required", but `declaredCapabilityIds` did not read that
     * field, so `workspace` stayed optional. `fitCapabilityLease` then dropped it
     * (largest optional) against the 13,312-token ceiling while keeping the cheap
     * baseline. The model was served base/research/artifact-inspection/baseline,
     * never held write_file/edit_file/run_command, and looped read/todo/notes for
     * 20+ turns while the finish gate refused "write_file a new or fully rewritten
     * page" — a tool the run could not call. A delivery contract must make the
     * write surface mandatory, and the over-cap fact must stay stated, not hidden.
     */
    const deliveryDeclares = {
      required: declaredCapabilityIds({ workspaceDelivery: "required" }),
      notNeeded: declaredCapabilityIds({ workspaceDelivery: "not_needed" }),
      unknown: declaredCapabilityIds({ workspaceDelivery: "unknown" }),
    };
    check(
      "a contract that requires a workspace delivery declares the write surface; analysis-only and unknown do not",
      deliveryDeclares.required.includes("workspace") &&
        !deliveryDeclares.notNeeded.includes("workspace") &&
        !deliveryDeclares.unknown.includes("workspace"),
      JSON.stringify(deliveryDeclares),
    );

    const deliveryFit = fitCapabilityLease({
      intended: ["base", "research", "artifact-inspection", "workspace", "baseline"],
      mandatory: ["base", "research", "artifact-inspection", "workspace"],
      costOf: (id) =>
        ({ base: 4429, research: 3727, "artifact-inspection": 2655, baseline: 779, workspace: 3295 } as Record<string, number>)[id] || 0,
      maxSchemaTokens: 13312,
    });
    check(
      "a delivery contract's write surface is served even when the window cannot carry the whole mandatory set, and the insufficiency is stated",
      deliveryFit.served.includes("workspace") &&
        !deliveryFit.deferred.includes("workspace") &&
        deliveryFit.fits === false &&
        deliveryFit.mandatoryTokens === 14106,
      JSON.stringify(deliveryFit),
    );

    // ------------------------------------------------------- declared need, live
    const { runAgent } = await import("../core/agent/loop");
    const { MockProvider } = await import("../core/providers/mock");
    const { Emitter } = await import("../core/events");
    const { loadConfig } = await import("../core/config");
    const { compileContext } = await import("../core/context/compiler");
    const { CapsuleStore } = await import("../core/memory/store");
    const { registerFsTools } = await import("../core/tools/fs");
    const { registerMemoryTools } = await import("../core/tools/memory");
    const { registerResearchTools } = await import("../core/tools/research");
    const { registerStandardTools } = await import("../core/tools/standards");
    const { registerBaselineTools } = await import("../core/tools/baseline");
    const { registerFinishTool } = await import("../core/agent/finish");
    const { registerToolHelpTool } = await import("../core/tools/tool-help");

    const contractReply = (researchNeed: string, workspaceDelivery: "required" | "not_needed" = "not_needed") =>
      JSON.stringify({
        objective: "Report the current facts and say what was verified",
        deliverables: ["A short report"],
        preserve: [],
        constraints: [],
        exclusions: [],
        sourceReferences: [],
        artifactTargets: [],
        unknowns: [],
        verification: ["direct evidence"],
        researchQuestions: [],
        researchNeed,
        researchNeedRationale: "lease probe",
        workspaceDelivery,
        workspaceDeliveryRationale: "analysis only",
        criteria: [{
          kind: "deliverable",
          statement: "A short report",
          evidenceRequired: ["direct evidence"],
          acceptableEvidence: ["code", "tool"],
        }],
        finishConditions: ["the report matches direct evidence"],
        blockedConditions: ["no evidence available"],
        risk: "low",
        firstMove: "read the workspace",
      });

    /**
     * One scripted live run. The model is never asked to call a network tool:
     * the point of these runs is the schema it is served and the message it gets
     * back for a tool this run does not serve.
     */
    const liveRun = async (opts: {
      researchNeed: string;
      wide?: boolean;
      /** Set CLASP_WIDE_TOOL_LEASE instead of passing the run option. */
      envWide?: boolean;
      /**
       * What the drafted contract declares about workspace delivery. "required"
       * is the failing run's shape; the window can be squeezed independently so a
       * fit that would defer an optional capability is actually exercised.
       */
      workspaceDelivery?: "required" | "not_needed";
      /** Override the served window, as a narrow-window lease probe. */
      window?: number;
      scripted?: { name: string; arguments: Record<string, unknown> };
    }) => {
      const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-lease-live-"));
      const store = new CapsuleStore(runRoot);
      // `baselineDir: undefined` keeps this run's lease deterministic: a machine
      // with a baseline directory in its global config would otherwise lease the
      // baseline capability, which is correct behaviour but not what this probe
      // is measuring.
      const config = { ...loadConfig(runRoot), baselineDir: undefined };
      const registry = new Registry();
      registerFsTools(registry);
      registerMemoryTools(registry, store);
      registerResearchTools(registry);
      registerStandardTools(registry);
      registerBaselineTools(registry, { isAvailable: () => true });
      registerToolHelpTool(registry);
      registerFinishTool(registry, () => undefined, { workspaceMutated: () => false });
      const scripted = opts.scripted ?? { name: "baseline_list", arguments: {} };
      const provider = new MockProvider([
        {
          match: (_last, all) => String(all[0]?.content || "").includes("optional adaptive task controller"),
          reply: { text: contractReply(opts.researchNeed, opts.workspaceDelivery ?? "not_needed") },
        },
        {
          match: (last) => last.role === "user",
          reply: { toolCalls: [{ name: scripted.name, arguments: scripted.arguments }] },
        },
        {
          match: (last) => last.role === "tool" && last.name === scripted.name,
          reply: {
            toolCalls: [{
              name: "finish",
              arguments: { summary: "Reported from direct evidence.", noWorkspaceChange: true },
            }],
          },
        },
      ]);
      if (opts.window !== undefined) {
        const declaredCaps = provider.capabilities();
        const window = opts.window;
        provider.capabilities = () => ({ ...declaredCaps, contextWindow: window, maxOutputTokens: 8192 });
      }
      let crashed: string | null = null;
      if (opts.envWide) process.env.CLASP_WIDE_TOOL_LEASE = "1";
      try {
        await runAgent({
          task: "Report the current facts and say what was verified.",
          projectRoot: runRoot,
          provider,
          registry,
          config,
          systemPrompt: "",
          compileContext: (task: string) => compileContext({ root: runRoot, task, store, config }),
          approval: async () => "allow",
          emitter: new Emitter(),
          intentClarify: "off",
          brainJudgment: "off",
          // The model-declared contract is the signal under test, so it must be
          // drafted rather than replaced by the deterministic fallback.
          forceAdaptiveTaskLoop: true,
          maxIterations: 5,
          ...(opts.wide ? { wideToolLease: true } : {}),
        });
      } catch (error) {
        crashed = error instanceof Error ? error.message : String(error);
      } finally {
        if (opts.envWide) delete process.env.CLASP_WIDE_TOOL_LEASE;
        fs.rmSync(runRoot, { recursive: true, force: true });
      }
      const live = provider.offeredTools.find((names) => names.includes("read_file")) || [];
      const toolMessages = new Map<string, string>();
      for (const call of provider.calls) {
        for (const message of call) {
          if (message.role === "tool") toolMessages.set(String(message.name), String(message.content || ""));
        }
      }
      return {
        crashed,
        live,
        registered: registry.names(),
        scriptedResult: toolMessages.get(scripted.name) || "",
      };
    };

    const silent = await liveRun({ researchNeed: "not_needed" });
    check(
      "a live run serves the narrow default: the widened capabilities are absent from turn 1",
      silent.crashed === null &&
        silent.live.includes("read_file") &&
        silent.live.includes("capability_open") &&
        silent.live.includes("tool_help") &&
        !silent.live.includes(unservedTool) &&
        !silent.live.includes("standard_list") &&
        !silent.live.includes("baseline_read"),
      JSON.stringify({ crashed: silent.crashed, served: silent.live.length, live: silent.live }),
    );
    check(
      "end to end: a live run's call to an unserved tool comes back with the four-part route",
      new RegExp(`error: tool "${unservedTool}" exists`).test(silent.scriptedResult) &&
        /capability "baseline"/.test(silent.scriptedResult) &&
        /capability_open \{"id":"baseline"\}/.test(silent.scriptedResult) &&
        new RegExp(`tool_help \\{"name":"${unservedTool}"\\}`).test(silent.scriptedResult),
      silent.scriptedResult,
    );

    const readOnly = { name: "read_file", arguments: { path: "notes.md" } };
    const declared = await liveRun({ researchNeed: "required", scripted: readOnly });
    check(
      "the model-declared contract leases the capability it declares before the turn that needs it",
      declared.crashed === null && declared.live.includes("research_brief"),
      JSON.stringify({ crashed: declared.crashed, hasResearchBrief: declared.live.includes("research_brief"), served: declared.live.length }),
    );

    // ------------------------- delivery contract, live (the failing run's exact shape)
    /**
     * The live pin for `run_example_05f243`: a window too small to carry the whole
     * intent lease used to drop `workspace` (the largest optional capability) while
     * the finish gate kept demanding a write, so the model looped read/todo/notes and
     * the run checkpointed. The window override below makes that squeeze real; a
     * contract that declares workspace delivery must still be offered the write
     * surface, and the scripted write must actually execute.
     */
    const deliveryWrite = { name: "write_file", arguments: { path: "notes.md", content: "delivered\n" } };
    const deliveryLease = await liveRun({
      researchNeed: "not_needed",
      workspaceDelivery: "required",
      window: 32768,
      scripted: deliveryWrite,
    });
    check(
      "a live delivery-contract run squeezed by a narrow window is still served write_file/edit_file, and the write executes",
      deliveryLease.crashed === null &&
        deliveryLease.live.includes("write_file") &&
        deliveryLease.live.includes("edit_file") &&
        /notes\.md/.test(deliveryLease.scriptedResult),
      JSON.stringify({
        crashed: deliveryLease.crashed,
        served: deliveryLease.live.length,
        hasWrite: deliveryLease.live.includes("write_file"),
        hasEdit: deliveryLease.live.includes("edit_file"),
        writeResult: deliveryLease.scriptedResult.slice(0, 120),
      }),
    );

    // ---------------- refusal remedy, unit (the loop opens the deferred write surface)
    let remedyCalls = 0;
    let remedyText = "";
    const remedyRegistry = new Registry();
    registerFinishTool(remedyRegistry, () => undefined, {
      workspaceMutated: () => false,
      deliveryEvidence: () => ({
        baselineReads: [],
        uiWrites: [],
        reviewedAfterWrite: false,
        expectationsServed: true,
        standardServed: true,
        attachmentComposeAsk: false,
        freshBuildAsk: true,
        openUiAsk: true,
      }),
      deliveryBarrierRemedy: () => {
        remedyCalls += 1;
        remedyText = "\n\nHOST SUPPORT — workspace capability is now open; call write_file next.";
        return remedyText;
      },
    });
    const remedyDenial = await remedyRegistry.dispatch(
      "finish",
      { summary: "Opened the existing page", noWorkspaceChange: true, assessment: "looked fine" },
      ctx,
    );
    check(
      "the delivery refusal appends the host remedy when the write capability was deferred",
      remedyDenial.ok === true &&
        remedyCalls === 1 &&
        String(remedyDenial.output).includes("requires delivering files") &&
        String(remedyDenial.output).trimEnd().endsWith(remedyText.trim()),
      String(remedyDenial.output).slice(0, 240),
    );

    const restored = await liveRun({ researchNeed: "not_needed", wide: true, scripted: readOnly });
    const envRestored = await liveRun({ researchNeed: "not_needed", envWide: true, scripted: readOnly });
    const expectedLiveWideOnly = sorted(
      narrowed
        .flatMap((id) => manifestTools.get(id) || [])
        .filter((name) => restored.registered.includes(name))
        .filter((name) => !stillLeasedTools.has(name)),
    );
    const liveWideOnly = restored.live.filter((name) => !silent.live.includes(name));
    check(
      "the wide-lease flag restores the pre-narrowing served set in a live run (set equality, and everything the narrow run served stays served)",
      restored.crashed === null &&
        liveWideOnly.length > 0 &&
        sameSet(liveWideOnly, expectedLiveWideOnly) &&
        silent.live.every((name) => restored.live.includes(name)),
      JSON.stringify({ restored: restored.live.length, default: silent.live.length, liveWideOnly, expectedLiveWideOnly, crashed: restored.crashed }),
    );
    check(
      "CLASP_WIDE_TOOL_LEASE=1 reaches the same restored lease as the run option, so the revert needs no code change",
      envRestored.crashed === null && sameSet(envRestored.live, restored.live),
      JSON.stringify({ env: envRestored.live.length, option: restored.live.length, crashed: envRestored.crashed }),
    );

    // ----------------------------------------------------------- help for all
    const helpFailures: string[] = [];
    for (const name of wide.registered) {
      const help: ToolResult = await wide.registry.dispatch("tool_help", { name }, ctx);
      if (help.ok !== true || !String(help.output).includes("FULL PURPOSE") || !String(help.output).includes("ARGUMENTS (full schema")) {
        helpFailures.push(name);
      }
    }
    check(
      "tool_help still explains every registered tool, served or not",
      helpFailures.length === 0,
      JSON.stringify({ registered: wide.registered.length, helpFailures }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

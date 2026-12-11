import * as crypto from "crypto";

import type { RunComposition, CapabilityCatalog } from "./capabilities";
import { FrameworkSnapshotSchema, type FrameworkSnapshot, type PromptSection } from "./contracts";
import type { GateManager } from "./gate-manager";
import { integrationManager } from "../integrations/manager";
import type { Registry } from "../tools/registry";
import { readBuildProvenance } from "./build-provenance";
import { IncidentIndex } from "./incidents";
import type { Provider } from "../providers/types";

function hash(value: unknown): string { return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

export function buildFrameworkSnapshot(input: {
  catalog: CapabilityCatalog;
  composition?: RunComposition;
  registry: Registry;
  gates?: GateManager;
  promptSections?: PromptSection[];
  buildVersion?: string;
  revision?: string;
  projectRoot?: string;
  provider?: Provider;
}): FrameworkSnapshot {
  let provenance: ReturnType<typeof readBuildProvenance>, limitation: string | undefined;
  try { provenance = readBuildProvenance(); } catch (error) { limitation = String(error); }
  const active = new Set(input.composition?.active.map((item) => item.id) || []);
  const capabilities = input.catalog.list().map((item) => ({ id: item.id, version: item.version, active: active.has(item.id), scope: item.scope }));
  const tools = input.registry.names().map((id) => {
    const definition = input.registry.get(id);
    return {
      id,
      owner: id === "finish" || id === "capability_open" ? "core" : "builtin",
      exposed: input.registry.isExposed(id),
      schemaHash: hash(definition?.parameters || {}),
      semanticsHash: hash(definition?.semantics || {}),
      implementation: provenance?.tools[id] || [],
    };
  });
  const promptSections = (input.promptSections || []).map((section) => ({ id: section.id, owner: section.owner, authority: section.authority, sha256: section.sha256, tokens: section.tokens }));
  const integrations = integrationManager.list().map((item) => ({ id: item.id, version: item.version, installed: item.installed, healthy: item.healthy, running: item.running, leases: item.leases }));
  const activeGates = (input.gates?.activeManifests() || []).map((gate) => ({ id: gate.id, version: gate.version, scope: gate.scope, hook: gate.hook }));
  let incidentRefs: FrameworkSnapshot["incidentRefs"] = [];
  if (input.projectRoot) {
    try { incidentRefs = new IncidentIndex(input.projectRoot).list().filter(item => item.status !== "obsolete").map(({ id, operation, status, runtimeFingerprint, evidenceRefs }) => ({ id, operation, status, runtimeFingerprint, evidenceRefs })); }
    catch (error) { limitation = [limitation, String(error)].filter(Boolean).join("; "); }
  }
  const caps = input.provider?.capabilities();
  return FrameworkSnapshotSchema.parse({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    build: { version: provenance?.version || input.buildVersion || "unavailable", revision: provenance?.revision || "unavailable", sourceHash: provenance?.sourceHash || "unavailable", provenance: provenance ? "available" : "unavailable", limitation: limitation || (!provenance ? "Compile to generate actual source/module provenance." : undefined) },
    implementation: (provenance?.modules || []).map(({ path, owner, sha256, compiledPath }) => ({ path, owner, sha256, compiledPath })),
    schemaOwners: provenance?.schemas || {}, rpcOwners: provenance?.rpc || {},
    runtime: input.provider ? { provider: input.provider.name, fingerprint: caps?.runtimeFingerprint || "unavailable", facts: caps?.facts || {} } : undefined,
    contributionProviders: input.catalog.providerList(), liveContributions: input.composition?.activeContributions() || {}, incidentRefs,
    invariants: ["instruction-precedence", "evidence-honesty", "session-isolation", "provider-integrity", "capsule-reconstruction", "delivery-semantics"].map((id) => ({ id, owner: "core" })),
    capabilities,
    tools,
    promptSections,
    integrations,
    activeGates,
  });
}

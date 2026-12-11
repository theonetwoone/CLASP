import type { Emitter } from "../events";
import type { Registry } from "../tools/registry";
import { CapabilityCatalog, createDefaultCapabilityCatalog, RegistryRunComposition } from "./capabilities";
import type { CapabilityManifest, TaskContract } from "./contracts";
import { EvidenceStore } from "./evidence-store";
import { RunLedger } from "./run-ledger";

/** Privileged invariant owner. Extensions receive registrations and leases, never the authority itself. */
export class CoreKernel {
  readonly ledger: RunLedger;
  readonly capabilities: CapabilityCatalog;
  readonly evidence: EvidenceStore;

  constructor(
    readonly projectRoot: string,
    readonly runId: string,
    capabilities = createDefaultCapabilityCatalog(),
  ) {
    this.ledger = RunLedger.forRun(projectRoot, runId);
    this.capabilities = capabilities;
    this.evidence = new EvidenceStore(projectRoot, runId);
  }

  registerCapability(manifest: CapabilityManifest): () => void {
    // Prompt fragments are provider IDs resolved by the capability registry,
    // never extension-authored system text.
    return this.capabilities.register(manifest);
  }

  compose(registry: Registry, emitter?: Emitter): RegistryRunComposition {
    return new RegistryRunComposition(registry, this.capabilities, (kind, data) => {
      this.ledger.append(kind, data);
      emitter?.emit("status", {
        message: kind === "capability.activated"
          ? `capability active: ${String(data.capabilityId || "")}`
          : `capability released: ${String(data.capabilityId || "")}`,
        capability: data,
      });
    }, this.projectRoot);
  }

  assessCompletion(contract: TaskContract): {
    accepted: boolean;
    remaining: Array<{ id: string; status: string; rationale: string }>;
    benchmarkWarnings: Array<{ id: string; status: string; rationale: string }>;
    nextAction?: { criterionId: string; action: string };
  } {
    // Only explicit user-derived criteria can authorize or block completion.
    // Inferred/benchmark criteria remain visible quality advice and can trigger
    // another model-chosen iteration, but never silently expand the ask.
    const benchmarkWarnings = contract.criteria
      .filter((criterion) => criterion.origin !== "user" && criterion.status !== "satisfied")
      .map((criterion) => ({ id: criterion.id, status: criterion.status, rationale: criterion.rationale }));
    const required = contract.criteria.filter((criterion) => criterion.required && criterion.origin === "user");
    if (!required.length) {
      if (contract.noDeliverable) {
        return { accepted: true, remaining: [], benchmarkWarnings };
      }
      return {
        accepted: false,
        remaining: [{
          id: "contract",
          status: "unknown",
          rationale: "task contract has no user-derived required criterion; clarify the ask or record an explicit no-deliverable contract",
        }],
        benchmarkWarnings,
        nextAction: {
          criterionId: "contract",
          action: "clarify the user ask or record an explicit no-deliverable contract",
        },
      };
    }
    const remaining = required.flatMap((criterion) => {
      if (criterion.status !== "satisfied") {
        return [{ id: criterion.id, status: criterion.status, rationale: criterion.rationale || "adequate evidence has not been recorded" }];
      }
      if (!criterion.evidenceRefs.length) {
        return [{ id: criterion.id, status: criterion.status, rationale: "adequate evidence has not been recorded" }];
      }
      const support = this.evidence.resolveAll(criterion.evidenceRefs);
      const missing = support.filter((item) => !item.exists);
      if (missing.length) {
        return [{ id: criterion.id, status: "unknown", rationale: `current supporting evidence is missing (${missing.map((item) => item.ref).join(", ")})` }];
      }
      const damaged = support.filter((item) => item.checksumValid === false);
      if (damaged.length) {
        return [{ id: criterion.id, status: "unknown", rationale: `supporting evidence is damaged (${damaged.map((item) => item.ref).join(", ")})` }];
      }
      const stale = support.filter((item) => item.supersededBy);
      if (stale.length) {
        return [{ id: criterion.id, status: "unknown", rationale: `evidence describes a superseded revision (${stale.map((item) => item.ref).join(", ")})` }];
      }
      if (criterion.acceptableEvidence.length) {
        const allowed = new Set(criterion.acceptableEvidence.map(String));
        const kinds = support.map((item) => item.kind).filter(Boolean) as string[];
        if (!kinds.some((kind) => allowed.has(kind))) {
          return [{ id: criterion.id, status: "unknown", rationale: `the recorded evidence kind cannot support this criterion (need ${criterion.acceptableEvidence.join("|")})` }];
        }
      }
      return [];
    });
    const first = remaining[0];
    return {
      accepted: remaining.length === 0,
      remaining,
      benchmarkWarnings,
      ...(first
        ? {
            nextAction: {
              criterionId: first.id,
              action: first.rationale || "collect or produce the missing criterion evidence",
            },
          }
        : {}),
    };
  }

  canComplete(contract: TaskContract): boolean {
    return this.assessCompletion(contract).accepted;
  }
}

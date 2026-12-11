import type { Emitter } from "../events";
import type { Registry } from "../tools/registry";
import { CapabilityCatalog, createDefaultCapabilityCatalog, RegistryRunComposition } from "./capabilities";
import type { CapabilityManifest, TaskContract } from "./contracts";
import { EvidenceStore } from "./evidence-store";
import { RunLedger } from "./run-ledger";

/**
 * Turn a rejected evidence-kind check into a concrete next move. The old
 * rationale only repeated the accepted kinds ("need tool|code|semantic-audit"),
 * so a model could re-call finish with the same refs indefinitely.
 */
function evidenceKindRemedy(kind: string): string {
  switch (kind) {
    case "tool":
      return "run one workspace tool whose result is recorded as tool evidence (read_file, list_files, search_files, run_command, verify_ui, inspect_artifact) and attach that new evidence reference";
    case "code":
      return "write or edit the artifact (or reopen it with a focused read_file) so this run records code evidence, then attach that reference";
    case "semantic-audit":
      return "run judge_artifact, verify_states or craft review so a semantic-audit evidence entry is recorded, then attach its reference";
    case "test":
      return "run the project's checks/tests (run_tests or run_command) and attach the test evidence reference";
    case "render":
      return "capture the running artifact with verify_ui/inspect_artifact and attach the render evidence reference";
    case "browser-state":
      return "run verify_states and attach the browser-state evidence reference";
    case "source":
    case "document":
      return "open the source/document with evidence_open or read_file and attach that evidence reference";
    default:
      return `produce evidence of kind ${kind || "unknown"} and attach its reference`;
  }
}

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
          const recordedRefs = support.map((item) => String(item.ref || "")).filter(Boolean).slice(0, 4);
          const recorded = kinds.length ? [...new Set(kinds)].join("|") : "none";
          const remedies = [...new Set(criterion.acceptableEvidence.map(String))].map(evidenceKindRemedy);
          const fix =
            `${criterion.id} has ${recorded} evidence` +
            (recordedRefs.length ? ` (${recordedRefs.join(", ")})` : "") +
            `, but accepts only ${criterion.acceptableEvidence.join("|")}. Fix before calling finish again: ${remedies.join(" OR ")}. ` +
            "Then call finish with the new reference included; do not call finish again with the same refs.";
          return [{
            id: criterion.id,
            status: "unknown",
            rationale: `recorded evidence kind ${recorded} cannot support this criterion (need ${criterion.acceptableEvidence.join("|")})`,
            action: fix,
          }];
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
              action:
                (first as { action?: string }).action ||
                first.rationale ||
                "collect or produce the missing criterion evidence",
            },
          }
        : {}),
    };
  }

  canComplete(contract: TaskContract): boolean {
    return this.assessCompletion(contract).accepted;
  }
}

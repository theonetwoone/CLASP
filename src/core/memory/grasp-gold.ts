import { eligibleGold } from "./reconstruction-receipt";
// GRASP gold export — approved ingest capsules + decision_record for future training.
// Fine-tune / LoRA is later; this is the dataset pipe only (GRASP §9.1 subset).

import * as fs from "fs";
import * as path from "path";
import { Capsule } from "./capsule";
import { IngestProposal, listProposals, ProposalDecisionRecord } from "./proposals";

export interface GraspGoldSourceRef {
  hash: string;
  label: string;
}

export interface GraspGoldRow {
  task_type: "ingest_compile";
  source: GraspGoldSourceRef;
  capsules: Array<{
    id: string;
    kind: string;
    title: string;
    trigger: string;
    essence: string;
    procedure: string;
    role?: string;
    sourceSchema?: string;
  }>;
  decision_record: ProposalDecisionRecord[];
  review: { status: "approved"; at: number; proposalId?: string };
}

function exportDir(root: string): string {
  return path.join(root, ".clasp", "exports", "grasp-gold");
}

function findProposalForCapsule(
  root: string,
  capsule: Capsule,
): IngestProposal | null {
  const hash = String(capsule.sourceHash || "").trim();
  if (!hash) return null;
  const all = listProposals(root);
  const promoted = all.filter(
    (p) => p.status === "promoted" && String(p.sourceHash) === hash,
  );
  if (promoted.length) {
    return promoted.sort((a, b) => b.createdAt - a.createdAt)[0];
  }
  const open = all.find((p) => String(p.sourceHash) === hash);
  return open || null;
}

/** Append one JSONL row when an ingest-lineage capsule is human-approved. */
export function appendGraspGoldExport(
  root: string,
  capsule: Capsule,
): { ok: boolean; path?: string; error?: string } {
  if (capsule.status !== "approved" || capsule.trainingEligibility !== "approved_gold" || !eligibleGold(capsule.reconstructionReceipt)) {
    return { ok:false, error:"Gold export requires approved, demonstrated source-grounded memory" };
  }
  if (!String(capsule.sourceHash || "").trim()) {
    return { ok: false, error: "no sourceHash — not ingest gold" };
  }
  const proposal = findProposalForCapsule(root, capsule);
  const decision_record: ProposalDecisionRecord[] = [
    ...(proposal?.decisionRecord || []),
    ...(proposal?.discarded || []).map((d) => ({
      decision: "reject" as const,
      subject: d.summary,
      reason: d.reason,
    })),
  ];
  const row: GraspGoldRow = {
    task_type: "ingest_compile",
    source: {
      hash: String(capsule.sourceHash),
      label: proposal?.sourceLabel || String(capsule.evidence || "source").slice(0, 200),
    },
    capsules: [
      {
        id: capsule.id,
        kind: capsule.kind,
        title: capsule.title,
        trigger: capsule.trigger,
        essence: capsule.essence,
        procedure: capsule.procedure,
        role: capsule.role,
        sourceSchema: capsule.sourceSchema,
      },
    ],
    decision_record,
    review: {
      status: "approved",
      at: Date.now(),
      proposalId: proposal?.id,
    },
  };
  try {
    const dir = exportDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(dir, `${day}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, "utf8");
    return { ok: true, path: file };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function graspGoldExportDir(root: string): string {
  return exportDir(root);
}

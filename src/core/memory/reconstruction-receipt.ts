import { z } from "zod";

export const ReconstructionProbeSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["application", "diagnosis", "causal", "transfer", "constraints", "exact-recovery"]),
  claimedCapability: z.string().min(1),
  instruction: z.string().min(1),
  sourceSliceIds: z.array(z.string()).min(1),
  executionRequired: z.boolean(),
  executionReason: z.string(),
}).strict();
export type ReconstructionProbe = z.infer<typeof ReconstructionProbeSchema>;

export const DemonstrationSchema = z.object({
  probe: ReconstructionProbeSchema,
  receiverFingerprint: z.string(), judgeFingerprint: z.string(), sharedRuntime: z.boolean(),
  sourceSlices: z.array(z.object({ id: z.string(), hash: z.string(), sourceRef: z.string().optional() }).strict()),
  observedResult: z.string(),
  status: z.enum(["supported", "deficient", "unverified"]),
  execution: z.enum(["not-executed", "simulated", "executed", "uncertain"]),
  toolsRun: z.array(z.string()).optional(),
  artifacts: z.array(z.string()).optional(),
  environment: z.string().optional(),
  executionLaneAuthorized: z.boolean().optional(),
  deficiencies: z.array(z.string()), demonstratedLimitations: z.array(z.string()),
  successfulBehaviors: z.array(z.string()), rationale: z.string(),
}).strict();
export type ReconstructionDemonstration = z.infer<typeof DemonstrationSchema>;

/** v1 receipts remain readable. Absent demonstrations mean legacy assessment,
 * never retroactive evidence of a probe or an executed external action. */
export const CapsuleReconstructionReceiptSchema = z.object({
  schemaVersion: z.literal(1), assessedAt: z.string(), rounds: z.number(), detail: z.string(),
  assessmentVersion: z.literal(2).optional(),
  sourceBasis: z.enum(["retained-source", "capsule-consistency-only"]).optional(),
  demonstrations: z.array(DemonstrationSchema).optional(),
  limitations: z.array(z.string()).optional(),
}).strict();
export type CapsuleReconstructionReceipt = z.infer<typeof CapsuleReconstructionReceiptSchema>;

export function makeReconstructionReceipt(assessment: {
  rounds: number; detail: string; demonstrations: ReconstructionDemonstration[];
  sourceBasis: "retained-source" | "capsule-consistency-only";
}): CapsuleReconstructionReceipt {
  return CapsuleReconstructionReceiptSchema.parse({
    schemaVersion: 1, assessmentVersion: 2, assessedAt: new Date().toISOString(),
    rounds: assessment.rounds, detail: assessment.detail, sourceBasis: assessment.sourceBasis,
    demonstrations: assessment.demonstrations,
    limitations: [...new Set(assessment.demonstrations.flatMap(item => item.demonstratedLimitations))],
  });
}

/** A failed reconstruction must be repaired or re-probed. Unverified material
 * may still be useful as an explicitly limited concept, never as gold. */
export function receiptSupport(receipt?: CapsuleReconstructionReceipt): "deficient" | "limited" | "supported" {
  const tests = receipt?.demonstrations || [];
  if (tests.some(d => d.status === "deficient")) return "deficient";
  if (receipt?.assessmentVersion !== 2 || !receipt.sourceBasis || !tests.length) return "limited";
  return tests.every(d => d.status === "supported" &&
    (!d.probe.executionRequired || (d.execution === "executed" && d.executionLaneAuthorized &&
      d.artifacts?.some(a => !!a.trim()))) &&
    (receipt.sourceBasis !== "retained-source" || d.probe.sourceSliceIds.every(id =>
      d.sourceSlices.some(slice => slice.id === id && !!slice.hash.trim())))) ? "supported" : "limited";
}

export function eligibleGold(receipt?: CapsuleReconstructionReceipt): boolean {
  return receipt?.sourceBasis === "retained-source" && receiptSupport(receipt) === "supported";
}

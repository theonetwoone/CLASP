import { createHash } from "crypto";
import type { Capsule } from "./capsule";
import type { CapsuleRef, SourceRelation } from "../kernel/contracts";
import type { VectorPlane } from "../search/hybrid";

/** One content definition for hashing, embeddings, mapping and stale checks.
 * Lifecycle counters, graph bookkeeping and receipt timestamps are not meaning. */
export function capsulePlaneContent(capsule: Capsule, plane: VectorPlane): string {
  switch (plane) {
    case "B0": return capsule.trigger || "";
    case "B1": return capsule.essence || "";
    case "B2": return [capsule.procedure, capsule.b2 ? JSON.stringify(capsule.b2) : ""].filter(Boolean).join("\n");
    case "B3": return [capsule.experience, capsule.b3 ? JSON.stringify(capsule.b3) : ""].filter(Boolean).join("\n");
    case "E": return [capsule.evidence, capsule.exactAtoms?.length ? JSON.stringify(capsule.exactAtoms) : ""].filter(Boolean).join("\n");
    case "metadata": return [capsule.title, capsule.kind, capsule.sourceSchema, capsule.role, capsule.sliceIdentity, ...(capsule.coversFamilies || [])].filter(Boolean).join("\n");
    case "capsule": return ["metadata", "B0", "B1", "B2", "B3", "E"].map(id => `${id}: ${capsulePlaneContent(capsule, id as VectorPlane)}`).join("\n");
    default: return ""; // Archive is cold and loaded explicitly by its owner.
  }
}
export function capsuleEndpointHash(capsule: Capsule, band?: CapsuleRef["band"]): string {
  return createHash("sha256").update(capsulePlaneContent(capsule, band || "capsule").trim()).digest("hex");
}
export function bandEdgeCurrent(capsule: Capsule, edge: NonNullable<Capsule["bandEdges"]>[number]): boolean {
  return edge.fromHash === capsuleEndpointHash(capsule, edge.from) && edge.toHash === capsuleEndpointHash(capsule, edge.to);
}
export function stampBandEdges(capsule: Capsule): void {
  capsule.bandEdges = capsule.bandEdges?.map(edge => ({ ...edge, fromHash: capsuleEndpointHash(capsule, edge.from), toHash: capsuleEndpointHash(capsule, edge.to) }));
}
export function relationFreshness(relation: SourceRelation, get: (ref: CapsuleRef) => Capsule | undefined): { current: boolean; reason?: string } {
  const from = get(relation.from), to = get(relation.to);
  if (!from || !to || from.status !== "approved" || to.status !== "approved") return { current: false, reason: "endpoint missing or no longer approved" };
  if (relation.hashVersion !== 2) return { current: false, reason: "legacy revision hashes need endpoint-specific confirmation" };
  if (relation.fromHash !== capsuleEndpointHash(from, relation.from.band) || relation.toHash !== capsuleEndpointHash(to, relation.to.band)) return { current: false, reason: "endpoint content changed; semantic reconfirmation needed" };
  return { current: true };
}

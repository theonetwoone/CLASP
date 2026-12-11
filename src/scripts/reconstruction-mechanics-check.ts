import * as assert from "assert";
import { assessAndRepairReconstruction } from "../core/memory/reconstruction";
import { applyReconstructionPatch } from "../core/memory/reconstruction-runner";
import { evidenceHash } from "../core/memory/reconstruction-evidence";
import { makeReconstructionReceipt, CapsuleReconstructionReceiptSchema } from "../core/memory/reconstruction-receipt";
import { capsuleEndpointHash, capsulePlaneContent, relationFreshness } from "../core/memory/capsule-planes";
import { normalizeCapsule } from "../core/memory/capsule";
import { projectCoalitionView } from "../core/memory/repair-graph";
import type { Provider, ChatMessage } from "../core/providers/types";
import type { SourceRelation } from "../core/kernel/contracts";

async function main() {
  const draft = { title: "fixture", kind: "skill", trigger: "cue", essence: "meaning", procedure: "before",
    experience: "limits", evidence: "provenance", exactAtoms: [{ kind: "constant", value: "42" }],
    edges: [{ from: "B0" as const, to: "B1" as const, relation: "explains" as const, statement: "retained", evidenceRefs: ["E1"] }] };
  const patch = { baseHash: evidenceHash(JSON.stringify(draft)), bands: { B2: "after" }, edgePatches: [] };
  const after = applyReconstructionPatch(draft, patch, ["B2"], []);
  for (const key of ["trigger", "essence", "experience", "evidence", "exactAtoms", "edges"] as const) assert.deepEqual(after[key], draft[key]);
  assert.throws(() => applyReconstructionPatch(after, patch, ["B2"], []), /stale/);
  assert.throws(() => applyReconstructionPatch(draft, { ...patch, bands: { B1: "unauthorized" } }, ["B2"], []), /unlisted/);
  const receiverMessages: ChatMessage[][] = [];
  const caps = { streaming: false, nativeTools: false, vision: false, contextWindow: 128000, maxOutputTokens: 32000 };
  const provider: Provider = { name: "receiver-fixture", capabilities: () => ({ ...caps, runtimeFingerprint: "receiver" }), estimateTokens: text => Math.ceil(text.length / 4),
    chat: async messages => { receiverMessages.push(messages); return { text: "applied reasoning fixture, not execution", toolCalls: [], usage: { prompt: 5, completion: 5 } }; } };
  let judges = 0;
  const judge: Provider = { ...provider, name: "judge-fixture", capabilities: () => ({ ...caps, runtimeFingerprint: "judge" }), chat: async () => ({
    text: JSON.stringify(++judges === 1 ? { probes: [{ id: "P1", kind: "application", claimedCapability: "fixture behavior", instruction: "Apply the capsule to input 2", sourceSliceIds: ["E1"], executionRequired: true, executionReason: "external execution needed" }] }
      : { decision: "PASS", rationale: "fixture acknowledgment", deficientBands: [], deficientEdges: [], missing: [], successfulBehaviors: ["fixture behavior"], limitations: [] }),
    toolCalls: [], usage: { prompt: 5, completion: 5 } }) };
  const result = await assessAndRepairReconstruction({ provider, judgeProvider: judge, draft, sourceContract: "PRIVATE SOURCE CONTRACT",
    sourceMap: { evidence: [{ id: "E1", section: "fixture", excerpt: "PRIVATE SOURCE ANSWER" }], edges: [] }, maxRepairRounds: 0 });
  assert.ok(result.ok);
  assert.ok(!JSON.stringify(receiverMessages).includes("PRIVATE SOURCE"));
  assert.equal(result.demonstrations[0].execution, "not-executed");
  assert.equal(result.demonstrations[0].status, "unverified");
  assert.equal(result.demonstrations[0].sharedRuntime, false);
  assert.equal(makeReconstructionReceipt(result).assessmentVersion, 2);
  assert.ok(CapsuleReconstructionReceiptSchema.safeParse({ schemaVersion: 1, assessedAt: "legacy", rounds: 1, detail: "old" }).success);
  const a = normalizeCapsule({ id: "a", kind: "skill", title: "a", trigger: "cue", essence: "meaning", procedure: "a procedure", experience: "a limit", status: "approved" });
  const b = normalizeCapsule({ ...a, id: "b", procedure: "b procedure" });
  const edge: SourceRelation = { id: "rel", from: { scope: "project", id: "a", band: "B1" }, to: { scope: "global", id: "b", band: "B2" }, relation: "implements", statement: "fixture", origin: "user", status: "accepted", createdAt: "fixture", evidenceRefs: [], hashVersion: 2,
    fromHash: capsuleEndpointHash(a, "B1"), toHash: capsuleEndpointHash(b, "B2") };
  const get = (ref: { id: string }) => ref.id === "a" ? a : b;
  assert.ok(relationFreshness(edge, get).current);
  a.updatedAt++; a.experience = "unrelated change";
  assert.ok(relationFreshness(edge, get).current, "unrelated plane/timestamp cannot invalidate an edge");
  b.procedure = "changed meaning";
  assert.equal(relationFreshness(edge, get).current, false);
  a.sourceRelations = [edge]; a.relatedIds = ["b"]; a.graph = { implements: ["b"] };
  const view = projectCoalitionView([a], [b]);
  assert.equal(view.project[0].sourceRelations?.[0].status, "stale");
  assert.ok(!view.project[0].graph?.implements?.includes("b"));
  assert.equal(a.sourceRelations[0].status, "accepted", "read-only stale view preserves original receipt");
  assert.notEqual(capsulePlaneContent({ ...a, b2: { shape: "procedure", steps: ["structured change"] } as any }, "B2"), capsulePlaneContent(a, "B2"));
  console.log("Reconstruction mechanics passed (schema/hash/transport fixtures only; no semantic calibration).");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

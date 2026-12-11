import * as crypto from "crypto";
import type { ReasoningConfig } from "../kernel/contracts";
import type { Provider } from "../providers/types";
import type { ReconstructionDemonstration } from "./reconstruction-receipt";
export { assessAndRepairReconstruction, assessCoalitionReconstruction } from "./reconstruction-runner";

export type CapsuleBandId = "B0" | "B1" | "B2" | "B3" | "E";

export interface CapsuleBandEdge {
  fromHash?: string;
  toHash?: string;
  from: CapsuleBandId;
  to: CapsuleBandId;
  relation: "activates" | "explains" | "executes" | "recovers" | "grounds" | "constrains";
  statement: string;
  /** Candidate ordering/provenance only; never semantic acceptance by itself. */
  evidenceRefs?: string[];
  origin?: "user" | "semantic-judge" | "source-map";
  embeddingReceipt?: {
    providerId: string;
    fingerprint: string;
    similarity: number;
  };
  reconstructionReceipt?: {
    assessedAt: string;
    rationale: string;
  };
}

export interface CapsuleSourceEvidence {
  id: string;
  section: string;
  excerpt: string;
  sourceRef?: string;
}

export interface CapsuleSourceMap {
  evidence: CapsuleSourceEvidence[];
  edges: CapsuleBandEdge[];
}

/** Reconstruction output must scale with the semantic surface being tested.
 * Fixed 1k-ish ceilings made a complex but valid capsule fail because its
 * receiver JSON was truncated, while wasting the same allowance on tiny
 * notes. Keep the budget bounded, but derive it from the actual evidence. */
function semanticOutputBudget(
  inputs: Array<string | undefined>,
  floor: number,
  ceiling: number,
  charsPerToken = 5,
): number {
  const chars = inputs.reduce((sum, value) => sum + String(value || "").length, 0);
  return Math.max(floor, Math.min(ceiling, floor + Math.ceil(chars / charsPerToken)));
}

export interface ReconstructionDraft {
  title: string;
  kind: string;
  /** Architect-owned boundary and coalition context. Without these fields a
   * judge had to infer the claimed slice from a title, rewarding vague drafts. */
  role?: string;
  sliceIdentity?: string;
  coversFamilies?: string[];
  relatedIds?: string[];
  graph?: unknown;
  trigger: string;
  essence: string;
  procedure?: string;
  experience?: string;
  evidence?: string;
  b2?: unknown;
  b3?: unknown;
  exactAtoms?: unknown;
  edges?: CapsuleBandEdge[];
}

export interface ReconstructionAssessment {
  demonstrations: ReconstructionDemonstration[];
  sourceBasis: "retained-source" | "capsule-consistency-only";
  ok: boolean;
  draft: ReconstructionDraft;
  reconstruction: Record<string, unknown> | null;
  deficientBands: CapsuleBandId[];
  deficientEdges: string[];
  missing: string[];
  rounds: number;
  detail: string;
}

export interface CoalitionReconstructionAssessment {
  demonstrations: ReconstructionDemonstration[];
  ok: boolean;
  missing: string[];
  deficientCapsules: Array<{ title: string; bands: CapsuleBandId[]; reason: string }>;
  rationale: string;
}

/** Build the comparison contract from retained source evidence, not from the
 * drafting model's recollection of the source. */
export async function deriveSourceContract(opts: {
  provider: Provider;
  sourceMap: CapsuleSourceMap;
  goal?: string;
  reasoning?: ReasoningConfig;
  signal?: AbortSignal;
}): Promise<string> {
  const response = await opts.provider.chat([
    {
      role: "system",
      content: [
        "You are the source-contract architect in an isolated ingest pipeline.",
        "Read only the retained evidence ledger. State the source's recoverable meaning, capabilities or story, procedures, constraints, exceptions, exact atoms, relationships, and unresolved gaps.",
        "Do not impose a capsule count, fixed domain template, or compression target. Return concise prose only.",
      ].join("\n"),
    },
    {
      role: "user",
      content: `${opts.goal ? `USER GOAL: ${opts.goal}\n\n` : ""}SOURCE EVIDENCE LEDGER:\n${JSON.stringify(opts.sourceMap)}`,
    },
  ], [], {
    reasoning: opts.reasoning,
    signal: opts.signal,
    maxTokens: semanticOutputBudget([JSON.stringify(opts.sourceMap), opts.goal], 2_400, 6_000, 10),
  });
  return String(response.text || "").trim();
}

function parseObject(text: string): Record<string, unknown> | null {
  const clean = String(text || "").replace(/```(?:json)?/gi, "").replace(/```/g, "");
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(clean.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function stringList(value: unknown, max = 64): string[] {
  return Array.isArray(value) ? value.map(String).map((v) => v.trim()).filter(Boolean).slice(0, max) : [];
}

function bands(value: unknown): CapsuleBandId[] {
  const allowed = new Set<CapsuleBandId>(["B0", "B1", "B2", "B3", "E"]);
  return stringList(value).filter((value): value is CapsuleBandId => allowed.has(value as CapsuleBandId));
}


export function buildCapsuleSourceMap(source: string, sourceRef?: string): CapsuleSourceMap {
  const blocks = String(source || "")
    .split(/(?=^#{1,4}\s)|\n{2,}/m)
    // Whitespace can be semantic in code, tables, formulae, dialogue, and
    // poetry. Keep the retained excerpt byte-faithful apart from outer trim;
    // display/retrieval layers may normalize a derived view later.
    .map((text) => text.trim())
    .filter(Boolean);
  // Preserve complete coverage. Long indivisible paragraphs/code blocks are
  // windowed with a small overlap so no middle section disappears merely
  // because it exceeded an excerpt-size heuristic.
  const chunks = blocks.flatMap((block) => {
    if (block.length <= 1_000) return [block];
    const out: string[] = [];
    for (let start = 0; start < block.length; start += 880) {
      out.push(block.slice(start, start + 1_000));
    }
    return out;
  });
  const evidence = chunks.map((excerpt, index) => ({
    // Content-addressed ids remain valid after later sequential packs merge.
    // Ordinal S1/S2 ids were silently rebound to older excerpts on merge.
    id: `E_${crypto.createHash("sha256").update(`${sourceRef || ""}\u0000${excerpt}`).digest("hex").slice(0, 16)}`,
    section: excerpt.match(/^#{1,4}\s+(.+?)(?:\s|$)/)?.[1]?.slice(0, 120) || `section ${index + 1}`,
    excerpt,
    ...(sourceRef ? { sourceRef } : {}),
  }));
  return { evidence, edges: [] };
}

export function capsuleOnly(draft: ReconstructionDraft): string {
  return [
    `Title: ${draft.title}`,
    `Kind: ${draft.kind}`,
    draft.role ? `Coalition role: ${draft.role}` : "",
    draft.sliceIdentity ? `Claimed source slice: ${draft.sliceIdentity}` : "",
    draft.coversFamilies?.length
      ? `Promised capability families: ${draft.coversFamilies.join("; ")}`
      : "",
    draft.relatedIds?.length ? `Related capsule ids: ${draft.relatedIds.join(", ")}` : "",
    draft.graph ? `Coalition graph: ${JSON.stringify(draft.graph)}` : "",
    `B0 Cue: ${draft.trigger}`,
    `B1 Grasp: ${draft.essence}`,
    `B2 Enact: ${draft.procedure || "(empty)"}`,
    draft.b2 ? `B2 structured: ${JSON.stringify(draft.b2)}` : "",
    `B3 Calibration: ${draft.experience || "(empty)"}`,
    draft.b3 ? `B3 structured: ${JSON.stringify(draft.b3)}` : "",
    `E provenance: ${draft.evidence || "(empty)"}`,
    draft.exactAtoms ? `E exact atoms: ${JSON.stringify(draft.exactAtoms)}` : "",
    `Edges: ${JSON.stringify((draft.edges || []).map(value => ({ hash: crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"), value })))}`,
  ].filter(Boolean).join("\n");
}

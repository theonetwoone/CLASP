// Depth × breadth serve planner — coalition graph edges beyond relatedIds.
// Planner may serve D1×many or D3×one; stop loading entire books.

import type { Capsule } from "./capsule";
import type { DepthGrade } from "./bands";

export type EdgeKind =
  | "prereq"
  | "related"
  | "contradict"
  | "macro_parent"
  | "micro_children"
  | "constrains"
  | "implements"
  | "specializes";

export interface CoalitionEdge {
  to: string;
  kind: EdgeKind;
}

export interface CapsuleGraphLinks {
  prereq?: string[];
  related?: string[];
  contradict?: string[];
  macroParent?: string;
  microChildren?: string[];
  /** Depth/rule constrains a spine or sibling stage. */
  constrains?: string[];
  /** Depth implements a spine stage / family beat. */
  implements?: string[];
  /** Specialized technique under a broader family card. */
  specializes?: string[];
}

/** Merge legacy baseDependencies/relatedIds with typed graph links. */
export function resolveGraph(capsule: Capsule): CapsuleGraphLinks {
  const g = capsule.graph ?? {};
  return {
    prereq: [...new Set([...(g.prereq ?? []), ...(capsule.baseDependencies ?? [])])],
    related: [...new Set([...(g.related ?? []), ...(capsule.relatedIds ?? [])])],
    contradict: [...(g.contradict ?? [])],
    macroParent: g.macroParent,
    microChildren: [...(g.microChildren ?? [])],
    constrains: [...(g.constrains ?? [])],
    implements: [...(g.implements ?? [])],
    specializes: [...(g.specializes ?? [])],
  };
}

export interface BreadthPlan {
  /** Primary capsule depth. */
  primaryDepth: DepthGrade;
  /** Whether to fan out to many shallow neighbors vs deepen one. */
  mode: "deep_one" | "broad_many";
  /** Max neighbor capsules to pull. */
  neighborBudget: number;
  /** Neighbor serve depth. */
  neighborDepth: DepthGrade;
}

/**
 * Choose depth×breadth from query salience and capsule role.
 * Macro spines → broad_many at D1; skill/formal → deep_one at D2/D3.
 */
export function planBreadth(
  capsule: Capsule,
  salienceNorm: number,
  intentBudget: DepthGrade,
): BreadthPlan {
  const role = capsule.role;
  const schema = capsule.sourceSchema;
  if (role === "spine" || schema === "narrative") {
    return {
      primaryDepth: intentBudget === "D0" ? "D1" : intentBudget === "D3" ? "D2" : intentBudget,
      mode: "broad_many",
      neighborBudget: Math.min(6, Math.max(2, Math.floor(4 * salienceNorm) + 2)),
      neighborDepth: "D1",
    };
  }
  if (schema === "formal" || capsule.kind === "skill") {
    return {
      primaryDepth: intentBudget,
      mode: "deep_one",
      neighborBudget: Math.min(2, Math.floor(2 * salienceNorm)),
      neighborDepth: "D1",
    };
  }
  // Default: moderate breadth
  return {
    primaryDepth: intentBudget,
    mode: salienceNorm > 0.75 ? "deep_one" : "broad_many",
    neighborBudget: salienceNorm > 0.75 ? 2 : 4,
    neighborDepth: "D1",
  };
}

export function edgesFromCapsule(capsule: Capsule): CoalitionEdge[] {
  const g = resolveGraph(capsule);
  const edges: CoalitionEdge[] = [];
  for (const id of g.prereq ?? []) edges.push({ to: id, kind: "prereq" });
  for (const id of g.related ?? []) edges.push({ to: id, kind: "related" });
  for (const id of g.contradict ?? []) edges.push({ to: id, kind: "contradict" });
  if (g.macroParent) edges.push({ to: g.macroParent, kind: "macro_parent" });
  for (const id of g.microChildren ?? []) edges.push({ to: id, kind: "micro_children" });
  for (const id of g.constrains ?? []) edges.push({ to: id, kind: "constrains" });
  for (const id of g.implements ?? []) edges.push({ to: id, kind: "implements" });
  for (const id of g.specializes ?? []) edges.push({ to: id, kind: "specializes" });
  return edges;
}

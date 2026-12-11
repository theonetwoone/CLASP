// Repair / link macro↔micro coalition when promote missed shared capsuleHint.
// Docs: scale via graph breadth (macroParent / microChildren / related), not more bands.

import { Capsule } from "./capsule";
import { relationFreshness } from "./capsule-planes";

const ROLEISH_HINT = /^(macro|micro|spine|depth|claim|book|source)$/i;

export interface GraphLinkReport {
  linked: number;
  spines: number;
  orphansFixed: number;
}

export type CoalitionScope = "project" | "global";

export interface CrossScopeCoalitionLink {
  spineId: string;
  spineScope: CoalitionScope;
  depthId: string;
  depthScope: CoalitionScope;
  basis: "explicit" | "capsuleHint" | "sourceHash";
}

export interface CoalitionIntegrityIssue {
  code: "ambiguous-parent" | "parent-conflict" | "missing-band-edge";
  scope: CoalitionScope;
  capsuleId: string;
  message: string;
}

export interface CrossScopeCoalitionReport {
  schemaVersion: 1;
  applied: boolean;
  projectScanned: number;
  globalScanned: number;
  linksResolved: number;
  linksAdded: number;
  staleLinksRemoved: number;
  invalidBandEdgesRemoved: number;
  changedProjectIds: string[];
  changedGlobalIds: string[];
  links: CrossScopeCoalitionLink[];
  issues: CoalitionIntegrityIssue[];
  projectCapsules: Capsule[];
  globalCapsules: Capsule[];
}

function isSpine(c: Capsule | undefined): boolean {
  return c?.role === "spine";
}

function isDepth(c: Capsule | undefined): boolean {
  return c?.role === "depth" || c?.role === "micro";
}

function hintKey(c: Capsule): string {
  return String(c.capsuleHint ?? "").trim().toLowerCase();
}

function cloneCapsule(capsule: Capsule): Capsule {
  return {
    ...capsule,
    baseDependencies: [...(capsule.baseDependencies || [])],
    relatedIds: [...(capsule.relatedIds || [])],
    graph: capsule.graph
      ? {
          ...capsule.graph,
          prereq: [...(capsule.graph.prereq || [])],
          related: [...(capsule.graph.related || [])],
          contradict: [...(capsule.graph.contradict || [])],
          microChildren: [...(capsule.graph.microChildren || [])],
          constrains: [...(capsule.graph.constrains || [])],
          implements: [...(capsule.graph.implements || [])],
          specializes: [...(capsule.graph.specializes || [])],
        }
      : undefined,
    bandEdges: capsule.bandEdges?.map((edge) => ({ ...edge })),
    sourceRelations: capsule.sourceRelations?.map((relation) => ({
      ...relation,
      from: { ...relation.from },
      to: { ...relation.to },
      evidenceRefs: [...relation.evidenceRefs],
      ...(relation.reconstructionReceipt ? { reconstructionReceipt: { ...relation.reconstructionReceipt } } : {}),
    })),
  };
}

const GRAPH_ARRAY_KEYS = [
  "prereq",
  "related",
  "contradict",
  "microChildren",
  "constrains",
  "implements",
  "specializes",
] as const;

function structuralSnapshot(capsule: Capsule): string {
  return JSON.stringify({
    relatedIds: capsule.relatedIds,
    baseDependencies: capsule.baseDependencies,
    graph: capsule.graph,
    bandEdges: capsule.bandEdges,
    sourceRelations: capsule.sourceRelations,
  });
}

function populatedBand(capsule: Capsule, band: string): boolean {
  if (band === "B0") return !!String(capsule.trigger || "").trim();
  if (band === "B1") return !!String(capsule.essence || "").trim();
  if (band === "B2") return !!String(capsule.procedure || "").trim() || !!capsule.b2;
  if (band === "B3") return !!String(capsule.experience || "").trim() || !!capsule.b3;
  if (band === "E") return !!String(capsule.evidence || "").trim() || !!capsule.exactAtoms?.length;
  return false;
}

function cleanStructuralLinks(
  capsule: Capsule,
  validIds: ReadonlySet<string>,
): { staleRemoved: number; invalidBandEdgesRemoved: number } {
  let staleRemoved = 0;
  const filterIds = (values: string[] | undefined): string[] => {
    const next = [...new Set((values || []).map(String).filter((id) => id && id !== capsule.id && validIds.has(id)))];
    staleRemoved += Math.max(0, (values || []).length - next.length);
    return next;
  };
  capsule.relatedIds = filterIds(capsule.relatedIds);
  capsule.baseDependencies = filterIds(capsule.baseDependencies);
  if (capsule.graph) {
    for (const key of GRAPH_ARRAY_KEYS) capsule.graph[key] = filterIds(capsule.graph[key]);
    if (
      capsule.graph.macroParent &&
      (capsule.graph.macroParent === capsule.id || !validIds.has(capsule.graph.macroParent))
    ) {
      delete capsule.graph.macroParent;
      staleRemoved += 1;
    }
  }

  const beforeEdges = capsule.bandEdges?.length || 0;
  const seen = new Set<string>();
  capsule.bandEdges = (capsule.bandEdges || []).filter((edge) => {
    const key = `${edge.from}|${edge.to}|${edge.relation}|${String(edge.statement || "").trim()}`;
    if (
      seen.has(key) ||
      !populatedBand(capsule, edge.from) ||
      !populatedBand(capsule, edge.to) ||
      !String(edge.statement || "").trim()
    ) return false;
    seen.add(key);
    return true;
  });
  if (!capsule.bandEdges.length) delete capsule.bandEdges;
  return {
    staleRemoved,
    invalidBandEdgesRemoved: Math.max(0, beforeEdges - (capsule.bandEdges?.length || 0)),
  };
}

function missingBandEdgeIssues(
  capsule: Capsule,
  scope: CoalitionScope,
): CoalitionIntegrityIssue[] {
  const pairs: Array<[string, string]> = [["B0", "B1"], ["B1", "B2"], ["B2", "B3"]];
  const edges = capsule.bandEdges || [];
  const issues = pairs
    .filter(([from, to]) =>
      populatedBand(capsule, from) &&
      populatedBand(capsule, to) &&
      !edges.some((edge) =>
        (edge.from === from && edge.to === to) ||
        (edge.from === to && edge.to === from),
      ),
    )
    .map(([from, to]) => ({
      code: "missing-band-edge" as const,
      scope,
      capsuleId: capsule.id,
      message: `${from}→${to} has content but no source-grounded semantic edge; reconstruct/repair that relation rather than inventing one mechanically.`,
    }));
  if (
    populatedBand(capsule, "E") &&
    ["B0", "B1", "B2", "B3"].some((band) => populatedBand(capsule, band)) &&
    !edges.some((edge) => edge.from === "E" || edge.to === "E")
  ) {
    issues.push({
      code: "missing-band-edge",
      scope,
      capsuleId: capsule.id,
      message: "E has evidence/exact content but no grounding relation to a hot band; reconstruct the source-supported edge.",
    });
  }
  return issues;
}

function addProjectSideLink(
  projectCapsule: Capsule,
  otherId: string,
  projectRole: "spine" | "depth",
): boolean {
  const before = structuralSnapshot(projectCapsule);
  projectCapsule.relatedIds = [...new Set([...(projectCapsule.relatedIds || []), otherId])];
  projectCapsule.graph = {
    ...(projectCapsule.graph || {}),
    related: [...new Set([...(projectCapsule.graph?.related || []), otherId])],
    ...(projectRole === "depth"
      ? { macroParent: otherId }
      : { microChildren: [...new Set([...(projectCapsule.graph?.microChildren || []), otherId])] }),
  };
  return before !== structuralSnapshot(projectCapsule);
}

/**
 * Reconcile strong project↔global coalition correlations. Only the project
 * endpoint persists the cross-scope edge, so one project's ids never pollute
 * reusable global memory. Reciprocal edges are materialized by
 * projectCoalitionView() when the two stores are served together.
 */
export function reconcileCrossScopeCoalitions(
  projectInput: Capsule[],
  globalInput: Capsule[],
  opts: { apply?: boolean; allowInferred?: boolean } = {},
): CrossScopeCoalitionReport {
  const applied = opts.apply !== false;
  const project = projectInput.map(cloneCapsule);
  const global = globalInput.map(cloneCapsule);
  const projectIds = new Set(project.map((capsule) => capsule.id));
  const globalIds = new Set(global.map((capsule) => capsule.id));
  const explicitCrossPairs = new Set<string>();
  const projectById = new Map(project.map((capsule) => [capsule.id, capsule]));
  const globalById = new Map(global.map((capsule) => [capsule.id, capsule]));
  const rememberExplicitPair = (spineId: string, depthId: string) => {
    if (spineId && depthId && spineId !== depthId) explicitCrossPairs.add(`${spineId}|${depthId}`);
  };
  // Capture old reciprocal/project-contaminated wires before cleanup so they
  // can be migrated to the canonical project-side representation.
  for (const capsule of project) {
    if (isDepth(capsule)) {
      const refs = [capsule.graph?.macroParent, ...(capsule.relatedIds || [])].filter(Boolean) as string[];
      for (const id of refs) if (isSpine(globalById.get(id))) rememberExplicitPair(id, capsule.id);
    } else if (isSpine(capsule)) {
      const refs = [...(capsule.graph?.microChildren || []), ...(capsule.relatedIds || [])];
      for (const id of refs) if (isDepth(globalById.get(id))) rememberExplicitPair(capsule.id, id);
    }
  }
  for (const capsule of global) {
    if (isDepth(capsule)) {
      const refs = [capsule.graph?.macroParent, ...(capsule.relatedIds || [])].filter(Boolean) as string[];
      for (const id of refs) if (isSpine(projectById.get(id))) rememberExplicitPair(id, capsule.id);
    } else if (isSpine(capsule)) {
      const refs = [...(capsule.graph?.microChildren || []), ...(capsule.relatedIds || [])];
      for (const id of refs) if (isDepth(projectById.get(id))) rememberExplicitPair(capsule.id, id);
    }
  }
  let staleLinksRemoved = 0;
  let invalidBandEdgesRemoved = 0;
  const beforeProject = new Map(project.map((capsule) => [capsule.id, structuralSnapshot(capsule)]));
  const beforeGlobal = new Map(global.map((capsule) => [capsule.id, structuralSnapshot(capsule)]));

  for (const capsule of project) {
    const cleaned = cleanStructuralLinks(capsule, new Set([...projectIds, ...globalIds]));
    staleLinksRemoved += cleaned.staleRemoved;
    invalidBandEdgesRemoved += cleaned.invalidBandEdgesRemoved;
  }
  // Global memory may only persist links to other global capsules. Any local
  // backlink there is project contamination and is removed during repair.
  for (const capsule of global) {
    const cleaned = cleanStructuralLinks(capsule, globalIds);
    staleLinksRemoved += cleaned.staleRemoved;
    invalidBandEdgesRemoved += cleaned.invalidBandEdgesRemoved;
  }

  const scoped = [
    ...project.map((capsule) => ({ capsule, scope: "project" as const })),
    ...global.map((capsule) => ({ capsule, scope: "global" as const })),
  ];
  const spines = scoped.filter((item) => isSpine(item.capsule));
  const depths = scoped.filter((item) => isDepth(item.capsule));
  const idMap = new Map<string, Capsule>();
  for (const item of scoped) if (!idMap.has(item.capsule.id)) idMap.set(item.capsule.id, item.capsule);
  const links: CrossScopeCoalitionLink[] = [];
  const issues: CoalitionIntegrityIssue[] = [
    ...project.flatMap((capsule) => missingBandEdgeIssues(capsule, "project")),
    ...global.flatMap((capsule) => missingBandEdgeIssues(capsule, "global")),
  ];
  let linksAdded = 0;

  for (const depth of depths) {
    const crossSpines = spines.filter((spine) => spine.scope !== depth.scope);
    const explicit = crossSpines.filter((spine) =>
      explicitCrossPairs.has(`${spine.capsule.id}|${depth.capsule.id}`) ||
      depth.capsule.graph?.macroParent === spine.capsule.id ||
      depth.capsule.relatedIds.includes(spine.capsule.id) ||
      spine.capsule.graph?.microChildren?.includes(depth.capsule.id) ||
      spine.capsule.relatedIds.includes(depth.capsule.id),
    );
    const hint = hintKey(depth.capsule);
    const byHint = hint && !ROLEISH_HINT.test(hint)
      ? crossSpines.filter((spine) => hintKey(spine.capsule) === hint)
      : [];
    const hash = String(depth.capsule.sourceHash || "").trim();
    const byHash = hash
      ? crossSpines.filter((spine) => String(spine.capsule.sourceHash || "").trim() === hash)
      : [];
    // Hash/hint matches are proposals, not meaning. They may be materialized
    // only from the explicit Memory-page confirmation path.
    const candidates = explicit.length
      ? explicit
      : opts.allowInferred === true
        ? (byHint.length ? byHint : byHash)
        : [];
    const basis: CrossScopeCoalitionLink["basis"] = explicit.length
      ? "explicit"
      : byHint.length ? "capsuleHint" : "sourceHash";
    if (!candidates.length) continue;
    if (candidates.length !== 1) {
      issues.push({
        code: "ambiguous-parent",
        scope: depth.scope,
        capsuleId: depth.capsule.id,
        message: `${candidates.length} cross-scope spines match by ${basis}; keep unresolved until one parent is selected.`,
      });
      continue;
    }
    const spine = candidates[0];
    const existingParent = String(depth.capsule.graph?.macroParent || "").trim();
    if (existingParent && existingParent !== spine.capsule.id && idMap.has(existingParent)) {
      issues.push({
        code: "parent-conflict",
        scope: depth.scope,
        capsuleId: depth.capsule.id,
        message: `existing parent ${existingParent} conflicts with cross-scope ${spine.capsule.id}; no automatic overwrite.`,
      });
      continue;
    }
    links.push({
      spineId: spine.capsule.id,
      spineScope: spine.scope,
      depthId: depth.capsule.id,
      depthScope: depth.scope,
      basis,
    });
    if (depth.scope === "project") {
      if (addProjectSideLink(depth.capsule, spine.capsule.id, "depth")) linksAdded += 1;
    } else if (spine.scope === "project") {
      if (addProjectSideLink(spine.capsule, depth.capsule.id, "spine")) linksAdded += 1;
    }
  }

  const changedProjectIds = project
    .filter((capsule) => beforeProject.get(capsule.id) !== structuralSnapshot(capsule))
    .map((capsule) => capsule.id);
  const changedGlobalIds = global
    .filter((capsule) => beforeGlobal.get(capsule.id) !== structuralSnapshot(capsule))
    .map((capsule) => capsule.id);
  return {
    schemaVersion: 1,
    applied,
    projectScanned: project.length,
    globalScanned: global.length,
    linksResolved: links.length,
    linksAdded,
    staleLinksRemoved,
    invalidBandEdgesRemoved,
    changedProjectIds,
    changedGlobalIds,
    links,
    issues,
    projectCapsules: applied ? project : projectInput.map(cloneCapsule),
    globalCapsules: applied ? global : globalInput.map(cloneCapsule),
  };
}

/** Materialize reciprocal links in a read-only merged holographic view. */
export function projectCoalitionView(
  projectInput: Capsule[],
  globalInput: Capsule[],
): { project: Capsule[]; global: Capsule[] } {
  const project = projectInput.map(cloneCapsule);
  const global = globalInput.map(cloneCapsule);
  const endpoints = new Map<string, Capsule>();
  for (const capsule of project) endpoints.set(`project:${capsule.id}`, capsule);
  for (const capsule of global) endpoints.set(`global:${capsule.id}`, capsule);
  for (const capsule of [...project, ...global]) {
    for (const relation of capsule.sourceRelations || []) {
      if (relation.status !== "accepted") continue;
      const freshness = relationFreshness(relation, ref => endpoints.get(`${ref.scope}:${ref.id}`));
      if (!freshness.current) { relation.status = "stale"; relation.staleReason = freshness.reason; }
    }
    // Legacy adjacency must not keep stale typed links active. Preserve other
    // confirmed relations to the same endpoint.
    const staleTargets = new Set((capsule.sourceRelations || []).filter(r => r.status === "stale").map(r => r.to.id));
    for (const id of staleTargets) {
      if ((capsule.sourceRelations || []).some(r => r.to.id === id && r.status === "accepted")) continue;
      capsule.relatedIds = (capsule.relatedIds || []).filter(value => value !== id);
      if (capsule.graph) for (const key of ["related", "contradict", "specializes", "implements", "constrains"] as const) {
        capsule.graph[key] = (capsule.graph[key] || []).filter(value => value !== id);
      }
    }
  }
  const map = new Map<string, Capsule>();
  for (const capsule of global) map.set(capsule.id, capsule);
  for (const capsule of project) map.set(capsule.id, capsule);
  for (const capsule of map.values()) {
    const parentId = capsule.graph?.macroParent;
    const parent = parentId ? map.get(parentId) : undefined;
    if (parent && parent.id !== capsule.id) {
      parent.graph = {
        ...(parent.graph || {}),
        microChildren: [...new Set([...(parent.graph?.microChildren || []), capsule.id])],
        related: [...new Set([...(parent.graph?.related || []), capsule.id])],
      };
      parent.relatedIds = [...new Set([...(parent.relatedIds || []), capsule.id])];
    }
    for (const childId of capsule.graph?.microChildren || []) {
      const child = map.get(childId);
      if (!child || child.id === capsule.id) continue;
      child.graph = {
        ...(child.graph || {}),
        ...(child.graph?.macroParent ? {} : { macroParent: capsule.id }),
        related: [...new Set([...(child.graph?.related || []), capsule.id])],
      };
      child.relatedIds = [...new Set([...(child.relatedIds || []), capsule.id])];
    }
    for (const relatedId of [
      ...(capsule.graph?.related || []),
      ...(capsule.relatedIds || []),
    ]) {
      const related = map.get(relatedId);
      if (!related || related.id === capsule.id) continue;
      related.graph = {
        ...(related.graph || {}),
        related: [...new Set([...(related.graph?.related || []), capsule.id])],
      };
      related.relatedIds = [...new Set([...(related.relatedIds || []), capsule.id])];
    }
    for (const conflictingId of capsule.graph?.contradict || []) {
      const conflicting = map.get(conflictingId);
      if (!conflicting || conflicting.id === capsule.id) continue;
      conflicting.graph = {
        ...(conflicting.graph || {}),
        contradict: [...new Set([...(conflicting.graph?.contradict || []), capsule.id])],
      };
    }
  }
  // Source relations are canonically persisted by their owning FROM capsule.
  // Mirror the same immutable receipt onto the TO clone for inspection/serving
  // in this merged view only; never write the reciprocal into global storage.
  const scopedMap = new Map<string, Capsule>();
  for (const capsule of project) scopedMap.set(`project:${capsule.id}`, capsule);
  for (const capsule of global) scopedMap.set(`global:${capsule.id}`, capsule);
  for (const source of [...project, ...global]) {
    for (const relation of source.sourceRelations || []) {
      if (relation.status !== "accepted") continue;
      const target = scopedMap.get(`${relation.to.scope}:${relation.to.id}`);
      if (!target) continue;
      const exists = (target.sourceRelations || []).some((item) => item.id === relation.id);
      if (!exists) {
        target.sourceRelations = [
          ...(target.sourceRelations || []),
          {
            ...relation,
            from: { ...relation.from },
            to: { ...relation.to },
            evidenceRefs: [...relation.evidenceRefs],
            ...(relation.reconstructionReceipt
              ? { reconstructionReceipt: { ...relation.reconstructionReceipt } }
              : {}),
          },
        ];
      }
    }
  }
  return { project, global };
}

function alreadyLinked(child: Capsule, spineId: string): boolean {
  if (child.graph?.macroParent === spineId) return true;
  if ((child.relatedIds || []).includes(spineId)) return true;
  return false;
}

function linkChildToSpine(child: Capsule, spine: Capsule): void {
  const spineId = spine.id;
  child.graph = {
    ...(child.graph ?? {}),
    macroParent: spineId,
    related: [...new Set([...(child.graph?.related ?? []), spineId])],
  };
  child.relatedIds = [...new Set([...(child.relatedIds ?? []), spineId])];
  spine.graph = {
    ...(spine.graph ?? {}),
    microChildren: [...new Set([...(spine.graph?.microChildren ?? []), child.id])],
  };
  spine.relatedIds = [...new Set([...(spine.relatedIds ?? []), child.id])];
}

/**
 * Materialize only explicit/model-authored coalition intent. A shared
 * non-role capsuleHint plus complementary spine/depth roles is an explicit
 * family declaration; source hashes, set size, and "sole spine" are not
 * semantic evidence and never create a relationship.
 */
export function linkCoalitionGraph(capsules: Capsule[]): GraphLinkReport {
  const byId = new Map(capsules.map((c) => [c.id, c]));
  const spines = capsules.filter(isSpine);
  const depths = capsules.filter(isDepth);
  let linked = 0;
  let orphansFixed = 0;

  const spineByHint = new Map<string, Capsule[]>();
  for (const s of spines) {
    const h = hintKey(s);
    if (h && !ROLEISH_HINT.test(h)) {
      const rows = spineByHint.get(h) || [];
      rows.push(s);
      spineByHint.set(h, rows);
    }
  }

  for (const child of depths) {
    const explicitIds = new Set([
      String(child.graph?.macroParent || "").trim(),
      ...(child.relatedIds || []),
    ].filter(Boolean));
    let candidates = spines.filter((spine) =>
      explicitIds.has(spine.id) ||
      spine.graph?.microChildren?.includes(child.id) ||
      spine.relatedIds.includes(child.id),
    );
    if (!candidates.length) {
      const h = hintKey(child);
      if (h && !ROLEISH_HINT.test(h)) candidates = spineByHint.get(h) || [];
    }
    const spine = candidates.length === 1 ? candidates[0] : undefined;
    if (!spine || !byId.has(spine.id)) continue;
    if (alreadyLinked(child, spine.id)) continue;
    linkChildToSpine(child, spine);
    linked++;
  }

  return { linked, spines: spines.length, orphansFixed };
}

/** A single proposal that kept one spine plus depth cards is an authored family. */
export function linkCreatedProposalGraph(created: Capsule[]): number {
  const spines = created.filter(isSpine);
  const depths = created.filter(isDepth);
  if (spines.length !== 1) return 0;
  let linked = 0;
  for (const child of depths) {
    if (alreadyLinked(child, spines[0]!.id)) continue;
    linkChildToSpine(child, spines[0]!);
    linked += 1;
  }
  return linked;
}

/** Mutate capsules in place; returns how many child→spine links were added. */
export function repairCoalitionGraph(capsules: Capsule[]): GraphLinkReport {
  return linkCoalitionGraph(capsules);
}

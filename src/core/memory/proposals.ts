// Unpacked ingest proposals — kept/discarded before permanence.
// Stored under .clasp/unpacked/<id>.json; promote creates pending capsules.
// Macro spine first: links depth → macroParent; spine gets microChildren.

import * as fs from "fs";
import * as path from "path";
import { appendArchiveLineage } from "./archive";
import {
  Capsule,
  CapsuleKind,
  CapsuleRole,
  newCapsuleId,
  normalizeCapsule,
} from "./capsule";
import { assessCapsuleQuality, initialConfidenceFromQuality } from "./quality";
import { CapsuleStore } from "./store";
import { inferSourceSchema, normalizeB2, normalizeB3, flattenB2, flattenB3, compileB2FromProse, compileB3FromProse, isCorruptEnactText } from "./schemas";
import { durableProvenance, normalizeExactAtoms, sanitizeExactAtomsForStore } from "./exact";
import { attachCapsuleIdsToProcessed } from "../media/processed-registry";
import { linkCoalitionGraph, linkCreatedProposalGraph } from "./repair-graph";
import { coalesceCapabilities, formatCoalesceReport } from "./coalesce";
import { crossDomainLinks, transferCoverage } from "./transfer-coverage";
import type { CapsuleBandEdge } from "./reconstruction";
import type { CapsuleReconstructionReceipt } from "./capsule";
import { stampBandEdges } from "./capsule-planes";
import { stampClaimOrigins } from "./claim-integrity";

export interface ProposalKept {
  kind: CapsuleKind;
  title: string;
  trigger: string;
  essence: string;
  procedure?: string;
  /** B3 calibration, stored under the legacy experience key. */
  experience?: string;
  evidence?: string;
  capsuleHint?: string;
  role?: CapsuleRole;
  sourceSchema?: string;
  b2?: unknown;
  b3?: unknown;
  exactAtoms?: unknown;
  embodimentRequired?: boolean;
  /**
   * Always-served shared set (DeepSeek spec §4a). Explicit opt-in carried from
   * the proposal into the capsule on write; absent means false. Without this
   * field here the flag would be silently dropped between propose and store.
   */
  alwaysServe?: boolean;
  /** Peer ids known at propose time (spine id often filled after promote). */
  relatedIds?: string[];
  /** Capability inventory entries this depth card covers (exact inventory strings). */
  coversFamilies?: string[];
  /**
   * Which slice of the resource this card owns —
   * e.g. "p.42–48 / §3.2 · owns capability: first-pass matching".
   */
  sliceIdentity?: string;
  /** Explicit repair target inside the same open source proposal. Title
   * similarity alone never authorizes replacement. */
  replacesTitle?: string;
  /** Typed coalition edges beyond relatedIds. */
  graph?: Capsule["graph"];
  /** Why this boundary / timing / exclusion was kept (GRASP decision note). */
  decisionNotes?: string;
  bandEdges?: CapsuleBandEdge[];
  reconstructionReceipt?: CapsuleReconstructionReceipt;
}

export interface ProposalDiscarded {
  summary: string;
  reason: string;
}

/** GRASP decision_record row — keep/reject with reason. */
export interface ProposalDecisionRecord {
  decision: "keep" | "reject" | "defer" | string;
  subject: string;
  reason: string;
}

export interface ProposalCoalitionReceipt {
  demonstrations?: import("./reconstruction-receipt").ReconstructionDemonstration[];
  schemaVersion: 1;
  assessedAt: string;
  status: "validated" | "incomplete";
  rationale: string;
  missing: string[];
  deficientCapsules: Array<{ title: string; bands: string[]; reason: string }>;
}

export interface IngestProposal {
  id: string;
  sourceLabel: string;
  sourceHash: string;
  goal?: string;
  createdAt: number;
  kept: ProposalKept[];
  discarded: ProposalDiscarded[];
  /** Architect keep/reject alternatives with reasons (training + audit). */
  decisionRecord?: ProposalDecisionRecord[];
  /** Fresh receiver + source-aware judgment over the exact final kept set.
   * Individual receipts alone cannot prove the complete source survived. */
  coalitionReceipt?: ProposalCoalitionReceipt;
  status: "open" | "promoted" | "rejected";
  /** Requested destination when the user explicitly chose global ingest. */
  targetScope?: "project" | "global";
  /** Durable source notebook owner, retained across repair/resume runs. */
  sourceRunId?: string;
}

function dir(root: string): string {
  return path.join(root, ".clasp", "unpacked");
}

function fileFor(root: string, id: string): string {
  return path.join(dir(root), `${id}.json`);
}

export function newProposalId(): string {
  return `prop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function saveProposal(root: string, proposal: IngestProposal): void {
  fs.mkdirSync(dir(root), { recursive: true });
  const file = fileFor(root, proposal.id);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(proposal, null, 2));
  fs.renameSync(tmp, file);
}

/** Normalize ingest book/source labels for family merge (strip pass suffixes). */
export function normalizeIngestSourceLabel(label: string): string {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/\.(pdf|md|txt|html?|epub)$/i, "")
    .replace(/\s+/g, " ");
}

/** Find an open proposal by exact corpus identity; label is legacy fallback only. */
export function findOpenFamilyProposal(
  root: string,
  opts: { sourceHash?: string; sourceLabel?: string },
): IngestProposal | undefined {
  const hash = String(opts.sourceHash || "").trim();
  const label = normalizeIngestSourceLabel(opts.sourceLabel || "");
  const open = listProposals(root).filter((p) => p.status === "open");
  if (hash && hash !== "unknown") {
    const byHash = open.find((p) => String(p.sourceHash) === hash);
    if (byHash) return byHash;
    // A matching display label cannot overrule a different retained corpus.
    return undefined;
  }
  if (label && !/^run-compaction:/i.test(label)) {
    const byLabel = open
      .filter((p) => normalizeIngestSourceLabel(p.sourceLabel) === label)
      .sort(
        (a, b) =>
          b.kept.length - a.kept.length || a.createdAt - b.createdAt,
      );
    if (byLabel.length) return byLabel[0];
  }
  return undefined;
}

/** Merge quality-ok drafts into an open proposal for the same exact source.
 * Replacement requires a shared sliceIdentity or explicit replacesTitle;
 * repeated byte-equivalent drafts are idempotent. */
export function mergeKeptIntoOpenProposal(
  root: string,
  opts: {
    sourceLabel: string;
    sourceHash: string;
    goal?: string;
    kept: ProposalKept[];
    discarded?: ProposalDiscarded[];
    decisionRecord?: ProposalDecisionRecord[];
  },
): IngestProposal {
  const hash = String(opts.sourceHash || "").trim() || "unknown";
  const existing = findOpenFamilyProposal(root, {
    sourceHash: hash,
    sourceLabel: opts.sourceLabel,
  });
  const kept = [...(existing?.kept || [])];
  const normalizeIdentity = (value: string | undefined): string =>
    String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  const contentIdentity = (item: ProposalKept): string => JSON.stringify({
    kind: item.kind,
    title: item.title,
    trigger: item.trigger,
    essence: item.essence,
    procedure: item.procedure,
    experience: item.experience,
    evidence: item.evidence,
    exactAtoms: item.exactAtoms,
    b2: item.b2,
    b3: item.b3,
    sliceIdentity: item.sliceIdentity,
  });
  for (const k of opts.kept) {
    const explicitTitle = normalizeIdentity(k.replacesTitle);
    const slice = normalizeIdentity(k.sliceIdentity);
    const replaceCandidates = explicitTitle
      ? kept.map((item, index) => ({ item, index })).filter(({ item }) => normalizeIdentity(item.title) === explicitTitle)
      : slice
        ? kept.map((item, index) => ({ item, index })).filter(({ item }) => normalizeIdentity(item.sliceIdentity) === slice)
        : [];
    if (replaceCandidates.length === 1) {
      const current = replaceCandidates[0].item;
      if (current.reconstructionReceipt && !k.reconstructionReceipt) {
        throw new Error(`validated draft ${current.title} cannot be overwritten by re-proposal; use capsule_repair with its current base hash and a non-regression reconstruction`);
      }
      kept[replaceCandidates[0].index] = { ...k, replacesTitle: undefined };
      continue;
    }
    if (kept.some((item) => contentIdentity(item) === contentIdentity(k))) continue;
    kept.push({ ...k, replacesTitle: undefined });
  }
  const discarded = [...(existing?.discarded || [])];
  for (const d of opts.discarded || []) {
    if (!discarded.some((x) => x.summary === d.summary && x.reason === d.reason)) {
      discarded.push(d);
    }
  }
  const decisionRecord = [...(existing?.decisionRecord || [])];
  for (const row of opts.decisionRecord || []) {
    if (
      !decisionRecord.some(
        (x) =>
          x.decision === row.decision &&
          x.subject === row.subject &&
          x.reason === row.reason,
      )
    ) {
      decisionRecord.push(row);
    }
  }
  // Prefer caller's hash when it looks like a stable corpus hash; else keep family hash.
  const existingHash = existing ? String(existing.sourceHash || "") : "";
  const useHash =
    hash.length >= 32
      ? hash
      : existingHash.length >= 16
        ? existingHash
        : hash;
  const proposal: IngestProposal = {
    id: existing?.id || newProposalId(),
    sourceLabel: opts.sourceLabel || existing?.sourceLabel || "unknown",
    sourceHash: useHash,
    goal: opts.goal || existing?.goal,
    createdAt: existing?.createdAt || Date.now(),
    kept,
    discarded,
    decisionRecord: decisionRecord.length ? decisionRecord : undefined,
    status: "open",
    ...(existing?.targetScope ? { targetScope: existing.targetScope } : {}),
    ...(existing?.sourceRunId ? { sourceRunId: existing.sourceRunId } : {}),
  };
  saveProposal(root, proposal);
  // Consolidate only sibling drafts carrying the exact same retained corpus
  // hash. A display label is never source identity.
  consolidateOpenProposalsByLabel(root, proposal.sourceLabel, proposal.id);
  return proposal;
}

/**
 * Legacy API name retained for RPC compatibility. Merge only other open
 * proposals with the exact same sourceHash into `keepId`, then delete them.
 * Same labels and same titles are not identity evidence.
 */
export function consolidateOpenProposalsByLabel(
  root: string,
  sourceLabel: string,
  keepId: string,
): { merged: number; deletedIds: string[] } {
  void sourceLabel;
  const keep = loadProposal(root, keepId);
  if (!keep || keep.status !== "open") return { merged: 0, deletedIds: [] };
  const sourceHash = String(keep.sourceHash || "").trim();
  if (!sourceHash || sourceHash === "unknown") return { merged: 0, deletedIds: [] };
  const normalizeIdentity = (value: string | undefined): string =>
    String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  const contentIdentity = (item: ProposalKept): string => JSON.stringify({
    kind: item.kind,
    title: item.title,
    trigger: item.trigger,
    essence: item.essence,
    procedure: item.procedure,
    experience: item.experience,
    evidence: item.evidence,
    exactAtoms: item.exactAtoms,
    b2: item.b2,
    b3: item.b3,
    sliceIdentity: item.sliceIdentity,
  });
  const addKept = (incoming: ProposalKept): void => {
    const explicitTitle = normalizeIdentity(incoming.replacesTitle);
    const slice = normalizeIdentity(incoming.sliceIdentity);
    const candidates = explicitTitle
      ? keep.kept.map((item, index) => ({ item, index })).filter(({ item }) => normalizeIdentity(item.title) === explicitTitle)
      : slice
        ? keep.kept.map((item, index) => ({ item, index })).filter(({ item }) => normalizeIdentity(item.sliceIdentity) === slice)
        : [];
    if (candidates.length === 1) {
      keep.kept[candidates[0].index] = { ...incoming, replacesTitle: undefined };
      return;
    }
    if (!keep.kept.some((item) => contentIdentity(item) === contentIdentity(incoming))) {
      keep.kept.push({ ...incoming, replacesTitle: undefined });
    }
  };
  const deletedIds: string[] = [];
  let merged = 0;
  for (const p of listProposals(root)) {
    if (p.id === keepId || p.status !== "open") continue;
    if (String(p.sourceHash || "").trim() !== sourceHash) continue;
    for (const k of p.kept) addKept(k);
    for (const d of p.discarded || []) {
      if (!keep.discarded.some((x) => x.summary === d.summary && x.reason === d.reason)) {
        keep.discarded.push(d);
      }
    }
    if (p.decisionRecord?.length) {
      keep.decisionRecord = keep.decisionRecord || [];
      for (const row of p.decisionRecord) {
        if (
          !keep.decisionRecord.some(
            (x) =>
              x.decision === row.decision &&
              x.subject === row.subject &&
              x.reason === row.reason,
          )
        ) {
          keep.decisionRecord.push(row);
        }
      }
    }
    merged += 1;
    const res = deleteProposal(root, p.id);
    if (res.ok) deletedIds.push(p.id);
  }
  if (merged > 0) saveProposal(root, keep);
  return { merged, deletedIds };
}

/**
 * Persist ephemeral run-compaction capsules as a pending ingest proposal
 * (human must approve — never auto-steer).
 * Replaces any existing OPEN proposal for the same run (no duplicate stack).
 */
export function proposeRunCompaction(
  root: string,
  runId: string,
  distilled: Array<{
    kind: string;
    title: string;
    cue: string;
    grasp: string;
    enact: string;
    scar: string;
    exact: unknown[];
  }>,
): { ok: boolean; id?: string; error?: string; replaced?: boolean } {
  if (!distilled.length) return { ok: false, error: "no distilled capsules" };
  const KINDS: CapsuleKind[] = ["skill", "memory", "concept", "experience", "failure"];
  const kept: ProposalKept[] = distilled.map((c, i) => {
    const kind = KINDS.includes(c.kind as CapsuleKind)
      ? (c.kind as CapsuleKind)
      : "experience";
    return {
      kind,
      title: (c.title || `run distill ${i + 1}`).slice(0, 120),
      trigger: c.cue || "continuing after context compaction",
      essence: c.grasp || "reconstruct prior run turns from this peel",
      procedure: c.enact || undefined,
      evidence: `.clasp/sessions/${runId}.jsonl`,
      capsuleHint: `run_compact_${runId}`,
      role: i === 0 ? ("spine" as CapsuleRole) : ("depth" as CapsuleRole),
      sourceSchema: "procedure",
      exactAtoms: c.exact,
    };
  });
  const sourceHash = `run_${runId}`;
  // Replace prior open peels for this run — do not stack identical drafts.
  let replaced = false;
  let reuseId: string | undefined;
  for (const prev of listProposals(root)) {
    if (prev.status !== "open") continue;
    if (String(prev.sourceHash) !== sourceHash && !String(prev.sourceLabel).includes(runId)) {
      continue;
    }
    if (!reuseId) reuseId = prev.id;
    else {
      deleteProposal(root, prev.id);
      replaced = true;
    }
  }
  const proposal: IngestProposal = {
    id: reuseId || newProposalId(),
    sourceLabel: `run-compaction:${runId}`,
    sourceHash,
    goal: "Auto-summary from a long run (context got full). Review before it becomes memory.",
    createdAt: Date.now(),
    kept,
    discarded: [],
    status: "open",
  };
  try {
    saveProposal(root, proposal);
    return { ok: true, id: proposal.id, replaced: replaced || !!reuseId };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function loadProposal(root: string, id: string): IngestProposal | null {
  try {
    return JSON.parse(fs.readFileSync(fileFor(root, id), "utf8")) as IngestProposal;
  } catch {
    return null;
  }
}

export function listProposals(root: string): IngestProposal[] {
  try {
    const d = dir(root);
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) as IngestProposal;
        } catch {
          return null;
        }
      })
      .filter((p): p is IngestProposal => !!p)
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

/** Delete one proposal file under .clasp/unpacked (any status). */
export function deleteProposal(root: string, id: string): { ok: boolean; error?: string } {
  const pid = String(id || "").trim();
  if (!pid) return { ok: false, error: "id required" };
  const file = fileFor(root, pid);
  if (!fs.existsSync(file)) return { ok: false, error: `proposal not found: ${pid}` };
  try {
    fs.unlinkSync(file);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface SanitizeProposalsResult {
  ok: boolean;
  deletedIds: string[];
  keptIds: string[];
  reasons: Record<string, string>;
}

/**
 * Remove stray proposals:
 * - status promoted | rejected (already handled or dead)
 * - duplicate open rows with the same sourceHash (keep newest by createdAt)
 * Does not delete the newest open proposal per sourceHash, or unique open ones.
 */
export function sanitizeProposals(root: string): SanitizeProposalsResult {
  const all = listProposals(root);
  const deletedIds: string[] = [];
  const reasons: Record<string, string> = {};
  const keep = new Set<string>();

  for (const p of all) {
    if (p.status === "promoted" || p.status === "rejected") {
      const res = deleteProposal(root, p.id);
      if (res.ok) {
        deletedIds.push(p.id);
        reasons[p.id] = `status=${p.status}`;
      }
    }
  }

  // Consolidate only exact retained corpus hashes. Preserve all cards using
  // explicit slice/replacement identity; never delete a same-label proposal.
  const byHash = new Map<string, IngestProposal[]>();
  for (const p of listProposals(root).filter((item) => item.status === "open")) {
    const hash = String(p.sourceHash || "").trim();
    if (!hash || hash === "unknown") {
      keep.add(p.id);
      continue;
    }
    const group = byHash.get(hash) || [];
    group.push(p);
    byHash.set(hash, group);
  }
  for (const [, group] of byHash) {
    if (group.length < 2) continue;
    group.sort(
      (a, b) => b.kept.length - a.kept.length || b.createdAt - a.createdAt,
    );
    const winner = group[0]!;
    const { deletedIds: more } = consolidateOpenProposalsByLabel(
      root,
      winner.sourceLabel,
      winner.id,
    );
    for (const id of more) {
      deletedIds.push(id);
      reasons[id] = "duplicate exact sourceHash (content preserved in merged proposal)";
      keep.delete(id);
    }
    keep.add(winner.id);
  }

  const keptIds = listProposals(root).map((p) => p.id);
  return { ok: true, deletedIds, keptIds, reasons };
}

export interface PromoteResult {
  ok: boolean;
  ids: string[];
  errors: string[];
  warnings: string[];
  /** Cross-source coalescing report: which existing capability each card joined. */
  coalesced?: string[];
  /** Cross-domain transfer coverage for the newly linked capsules. */
  transfer?: string[];
}

/** Promote kept items → pending capsules (gate still required for serve). */
export function promoteProposal(root: string, store: CapsuleStore, id: string): PromoteResult {
  const proposal = loadProposal(root, id);
  if (!proposal) return { ok: false, ids: [], errors: [`proposal not found: ${id}`], warnings: [] };
  if (proposal.status === "promoted") {
    return { ok: false, ids: [], errors: ["proposal already promoted"], warnings: [] };
  }
  if (/^run-compaction:/i.test(proposal.sourceLabel)) {
    return {
      ok: false,
      ids: [],
      errors: ["legacy run-summary drafts are archive/history material, not reconstruction-tested source capsules; explicitly re-ingest the intended source instead"],
      warnings: [],
    };
  }
  const missingItemReceipts = proposal.kept
    .filter((item) => !item.reconstructionReceipt)
    .map((item) => item.title);
  if (proposal.coalitionReceipt?.status !== "validated" || missingItemReceipts.length) {
    return {
      ok: false,
      ids: [],
      errors: [
        proposal.coalitionReceipt?.status === "incomplete"
          ? `coalition reconstruction incomplete: ${proposal.coalitionReceipt.rationale}`
          : "coalition reconstruction receipt missing; re-run memory_propose from the retained ingest handle",
        ...(missingItemReceipts.length
          ? [`capsule-only reconstruction receipt missing for: ${missingItemReceipts.slice(0, 8).join(", ")}`]
          : []),
      ],
      warnings: [],
    };
  }

  const ids: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const now = Date.now();
  const created: Array<{ id: string; role?: CapsuleRole; hint?: string }> = [];

  // Prefer writing spines before depth so we can link graph.
  const ordered = [...proposal.kept].sort((a, b) => {
    const rank = (r?: CapsuleRole): number =>
      r === "spine" ? 0 : r === "depth" || r === "micro" ? 1 : 2;
    return rank(a.role) - rank(b.role);
  });

  const writeOne = (items: ProposalKept[], titleFallback: string): string | null => {
    const primary = items[0];
    const kind = primary.kind;
    let trigger = primary.trigger;
    let essence = primary.essence;
    let procedure = primary.procedure ?? "";
    const b2 = normalizeB2(primary.b2);
    if (b2 && !procedure) procedure = flattenB2(b2);
    let evidence = durableProvenance({
      evidence: primary.evidence,
      sourceLabel: proposal.sourceLabel,
      sourceHash: proposal.sourceHash,
    });
    // Persist slice identity into evidence so serve works after the proposal is gone.
    const sliceLine = String(primary.sliceIdentity || "").trim();
    if (sliceLine && !/slice:/i.test(evidence)) {
      evidence = evidence ? `${evidence} · slice: ${sliceLine}` : `slice: ${sliceLine}`;
    }
    if (
      Array.isArray(primary.coversFamilies) &&
      primary.coversFamilies.length &&
      !/coversFamilies:/i.test(evidence)
    ) {
      const fam = `coversFamilies: ${primary.coversFamilies.join("; ")}`;
      evidence = evidence ? `${evidence} · ${fam}` : fam;
    }
    for (const extra of items.slice(1)) {
      if (extra.essence && !essence.includes(extra.essence)) {
        essence = `${essence} · ${extra.essence}`;
      }
      if (extra.procedure) {
        procedure = procedure ? `${procedure}\n${extra.procedure}` : extra.procedure;
      }
      if (extra.trigger && !trigger.includes(extra.trigger)) {
        trigger = `${trigger} ${extra.trigger}`;
      }
    }
    const role = primary.role;
    const sourceSchema =
      (primary.sourceSchema as ReturnType<typeof inferSourceSchema> | undefined) ||
      // A title is a retrieval cue, not semantic authority. When an older or
      // weaker proposal omitted its model-authored schema, preserve the body
      // under the neutral kind default and let reconstruction judge meaning.
      inferSourceSchema(kind);
    let b2Norm = b2 ?? undefined;
    if (!b2Norm && procedure && !isCorruptEnactText(procedure)) {
      b2Norm = compileB2FromProse(procedure, sourceSchema, {
        embodimentRequired: primary.embodimentRequired,
      });
    }
    if (b2Norm && (!procedure.trim() || isCorruptEnactText(procedure))) {
      procedure = flattenB2(b2Norm);
    }
    let experience = String(primary.experience || "").trim();
    let b3Norm = normalizeB3(primary.b3);
    if (!b3Norm && experience) b3Norm = compileB3FromProse(experience, {
      spoilComplete: role === "spine" && sourceSchema === "narrative",
    });
    if (b3Norm && !experience) experience = flattenB3(b3Norm);
    let relatedIds = Array.isArray(primary.relatedIds)
      ? primary.relatedIds.map(String).filter(Boolean)
      : [];
    let graph: Capsule["graph"] | undefined = primary.graph
      ? { ...primary.graph }
      : undefined;
    const draft = normalizeCapsule({
      id: newCapsuleId(),
      kind,
      title: primary.title || titleFallback,
      trigger,
      essence,
      procedure,
      context: "",
      experience,
      evidence,
      baseDependencies: [],
      relatedIds,
      confidence: 0.8,
      uses: 0,
      wins: 0,
      createdAt: now,
      updatedAt: now,
      sourceHash: proposal.sourceHash,
      status: "pending",
      capsuleHint: primary.capsuleHint,
      sliceIdentity: primary.sliceIdentity,
      coversFamilies: primary.coversFamilies,
      role,
      sourceSchema,
      b2: b2Norm,
      b3: b3Norm,
      exactAtoms: sanitizeExactAtomsForStore(normalizeExactAtoms(primary.exactAtoms)),
      embodimentRequired: primary.embodimentRequired,
      alwaysServe: primary.alwaysServe === true ? true : undefined,
      graph,
      bandEdges: primary.bandEdges,
      reconstructionReceipt: primary.reconstructionReceipt,
      trainingEligibility: "candidate",
    });
    if (draft.reconstructionReceipt?.assessmentVersion === 2) stampBandEdges(draft);
    const q = assessCapsuleQuality(draft, {
      allowScar: true,
      // The receipt is handed over for judgment, not pre-judged here: whether it may soften an
      // error is `reconstructionBypass`'s decision (final-push §4b), and a proposal is by
      // definition built from a source, so a consistency-only receipt refuses it.
      reconstructionReceipt: primary.reconstructionReceipt,
      ingestOrigin: true,
    });
    for (const issue of q.issues) {
      // The CODE rides the message: it is the machine-checkable half of the refusal, and a
      // reader that only gets prose cannot tell "no cue" from "thin enact" without parsing it.
      if (issue.severity === "error") {
        errors.push(
          `${draft.title}: ${issue.code}: ${issue.band ? `[${issue.band}] ` : ""}${issue.message}`,
        );
      } else {
        warnings.push(
          `${draft.title}: ${issue.code}: ${issue.band ? `[${issue.band}] ` : ""}${issue.message}`,
        );
      }
    }
    if (!q.ok) return null;
    stampClaimOrigins(draft, proposal.sourceRunId, undefined, proposal.createdAt || now);
    draft.confidence = initialConfidenceFromQuality(q);
    const idCap = store.upsert(draft);
    ids.push(idCap);
    created.push({ id: idCap, role, hint: primary.capsuleHint });
    appendArchiveLineage(root, idCap, {
      sourceRefs: [proposal.sourceLabel, `sha256:${proposal.sourceHash}`],
      discarded: proposal.discarded,
      compileTrace: [
        `promote:${proposal.id}`,
        role ? `role=${role}` : "role=item",
        primary.sliceIdentity
          ? `sliceIdentity:${primary.sliceIdentity.slice(0, 200)}`
          : "",
        Array.isArray(primary.coversFamilies) && primary.coversFamilies.length
          ? `coversFamilies:${primary.coversFamilies.join(",").slice(0, 200)}`
          : "",
        primary.decisionNotes ? `decisionNotes:${primary.decisionNotes.slice(0, 200)}` : "",
        "trainingEligibility=candidate",
      ].filter(Boolean) as string[],
    });
    return idCap;
  };

  // Write each kept item individually when roles differ (spine vs depth),
  // even if they share capsuleHint — hint is for relatedness, not forced merge.
  for (const k of ordered) {
    writeOne([k], k.title);
  }

  // Link depth → macroParent spine; spine → microChildren.
  // Include any existing family spine in the store (later passes are depth-only).
  const createdCaps = ids
    .map((cid) => store.get(cid))
    .filter((c): c is Capsule => !!c);
  const linkPool: Capsule[] = [...createdCaps];
  const seen = new Set(linkPool.map((c) => c.id));
  const explicitRefs = new Set(createdCaps.flatMap((capsule) => [
    String(capsule.graph?.macroParent || "").trim(),
    ...(capsule.relatedIds || []),
  ]).filter(Boolean));
  for (const c of store.all()) {
    if (c.role !== "spine") continue;
    const sameHint =
      !!c.capsuleHint &&
      proposal.kept.some(
        (k) => String(k.capsuleHint || "").trim() === String(c.capsuleHint || "").trim(),
      );
    if ((explicitRefs.has(c.id) || sameHint) && !seen.has(c.id)) {
      linkPool.push(c);
      seen.add(c.id);
    }
  }
  const linkReport = linkCoalitionGraph(linkPool);
  linkCreatedProposalGraph(createdCaps);
  for (const c of linkPool) {
    store.putById(c);
  }
  // Cross-source coalescing: a capability taught by an earlier source keeps its
  // identity, so a later source that declares the same capability key joins it
  // instead of becoming an unconnected sibling. Only declared-and-identical keys
  // add edges; overlaps are reported, never linked (see coalesce.ts).
  const coalesce = coalesceCapabilities(createdCaps, store.all(), { limit: 3 });
  for (const c of coalesce.changed) store.putById(c);
  const coalesced = coalesce.reports
    .filter((entry) => entry.report.action === "relate" || entry.report.action === "family")
    .map((entry) => formatCoalesceReport(entry.title, entry.report));
  for (const entry of coalesce.reports) {
    if (entry.report.action === "undeclared") warnings.push(formatCoalesceReport(entry.title, entry.report));
  }

  // Coalescing is what makes a capsule's links cross domains in the first place, so
  // the transfer claim is stated here, at the moment the link becomes real: the
  // receipt's probe mix decides whether "usable elsewhere" was shown or only
  // asserted. Reporting only — promotion policy stays where it lives.
  const refreshed = ids
    .map((cid) => store.get(cid))
    .filter((c): c is Capsule => !!c);
  const transfer: string[] = [];
  for (const capsule of refreshed) {
    const linked = crossDomainLinks(capsule, (otherId) => store.get(otherId));
    if (!linked.length) continue;
    const coverage = transferCoverage(capsule.reconstructionReceipt ?? {}, { claimed: true });
    transfer.push(`${capsule.id} "${capsule.title}" ↔ ${linked.join(", ")}: ${coverage.reason}`);
  }
  const orphanDepths = refreshed.filter((c) => {
    if (c.role !== "depth" && c.role !== "micro") return false;
    const parent = String(c.graph?.macroParent || "").trim();
    if (parent && store.get(parent)?.role === "spine") return false;
    if ((c.relatedIds || []).some((rid) => store.get(rid)?.role === "spine")) return false;
    return true;
  });
  if (orphanDepths.length > 0 && linkReport.linked === 0) {
    warnings.push(
      "coalition graph has unlinked depth/micro roles; preserve them and resolve relationships through semantic mapping rather than inventing a spine mechanically",
    );
  }

  if (!ids.length) {
    return { ok: false, ids, errors: errors.length ? errors : ["nothing promotable"], warnings };
  }

  proposal.status = "promoted";
  saveProposal(root, proposal);
  attachCapsuleIdsToProcessed(root, ids, {
    sourceHash: proposal.sourceHash,
    evidence: proposal.sourceLabel,
    sourceLabel: proposal.sourceLabel,
  });
  return { ok: true, ids, errors, warnings, coalesced, transfer };
}

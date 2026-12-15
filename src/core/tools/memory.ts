// Memory tools — B0–B3 (Cue/Grasp/Enact/Calibration) + cold E / Archive A.
// Archive (A) via memory_archive only — never default-served.
// Writes land as pending until human approve.

import {
  Capsule,
  CapsuleDraftProvenance,
  CapsuleKind,
  CapsuleRole,
  capsuleStatus,
  foldDeprecatedContext,
  newCapsuleId,
  normalizeCapsule,
} from "../memory/capsule";
import { appendArchiveLineage, serveArchive } from "../memory/archive";
import { assessCapsuleApprovalClaims, stampClaimOrigins } from "../memory/claim-integrity";
import { defaultContractForKind, enrichContractForCapsule, normalizeContract } from "../memory/contract";
import {
  durableProvenance,
  normalizeExactAtoms,
  sanitizeExactAtomsForStore,
  ungroundedExactAtoms,
  type ExactAtom,
} from "../memory/exact";
import { findSimilarMemoryCapsule } from "../memory/slice-identity";
import { coalesceCapabilities, formatCoalesceReport } from "../memory/coalesce";
import { activationBalanceSummary, capsuleStarvationReport, renderActivationBalance } from "../memory/exposure";
import { BAND_ORDER, renderCapsuleMap, renderCapsuleOpen } from "../memory/navigation";
import { type Band } from "../memory/bands";
// Mechanism 5 (multi-depth drafts) and mechanism 3 (per-chunk type experts) are
// reachable ONLY through the opt-in `multiDepth` flag wired below; with the flag
// absent every code path here is the pre-change one.
import {
  DEPTH_CONFIDENCE_LADDER,
  DEPTH_ORDER,
  hasCalibrationContent,
  multiDepthDraft,
} from "../memory/multi-depth-draft";
import { coverageHeatmap, routeSourceChunks } from "../memory/type-expert-router";
import {
  renderActivationReceipt,
  routeCapsules,
  type ActivationRoute,
} from "../memory/activation";
import { listFieldCandidates } from "../memory/field";
import { describeSemanticCoverage, formatSemanticCounts, memoryCoverageFrom, memoryRetrievalService, renderMemoryCoverage, semanticAdmissionsFrom } from "../memory/retrieval-service";
import {
  findReceiverProfileForRuntime,
  maxLayerCapFromProfile,
  serveFingerprintInputs,
} from "../memory/receiver-calibration";
import { loadConfig, normalizeReceiverPeelMode } from "../config";
import { rerankFieldCandidates } from "../memory/field-rerank";
import { assessCapsuleQuality, formatSurgicalRepairGuidance, initialConfidenceFromQuality } from "../memory/quality";
import { judgeCapsuleTaste } from "../context/quality-judge";
import { normalizeBrainJudgment, BrainJudgmentMode, shouldBrainJudge } from "../agent/brain-judgment";
import {
  flattenB2,
  flattenB3,
  inferSourceSchema,
  isCorruptEnactText,
  normalizeB2,
  normalizeB3,
  compileB2FromProse,
  compileB3FromProse,
  SourceSchema,
} from "../memory/schemas";
import {
  CapsuleStore,
  MemoryScope,
  MergedCapsuleStore,
} from "../memory/store";
import {
  findOpenFamilyProposal,
  listProposals,
  mergeKeptIntoOpenProposal,
  promoteProposal,
  saveProposal,
} from "../memory/proposals";
import { liveReconstructionProbe } from "../memory/live-probe";
import { assessAndRepairReconstruction, assessCoalitionReconstruction, deriveSourceContract, type CapsuleBandEdge, type CapsuleSourceMap } from "../memory/reconstruction";
import { makeReconstructionReceipt } from "../memory/reconstruction-receipt";
import {
  currentRunSourceHandles,
  mergeCapsuleSourceMaps,
  normalizeCapsuleSourceMap,
  resolveCurrentRunSourceHandle,
  type RunSourceHandle,
} from "../memory/source-map-ledger";
import { notebookReceipt, readIngestNotebook } from "../memory/ingest-notebook";
import { attachCapsuleIdsToProcessed } from "../media/processed-registry";
import { readCoverageState, noteDistilledCapsules } from "../media/ingest-coverage";
import type { Provider } from "../providers/types";
import type { EmbeddingProvider } from "../search/hybrid";
import { Registry, ToolResult } from "./registry";

const READ_TOKEN_BUDGET = 800;
const KINDS: CapsuleKind[] = ["skill", "memory", "concept", "experience", "failure"];
const BAND_IDS = ["B0", "B1", "B2", "B3", "E"];
const BAND_RELATIONS = ["activates", "explains", "executes", "recovers", "grounds", "constrains"];

const STRING_ARRAY_SCHEMA = { type: "array", items: { type: "string" } };
export const BAND_EDGE_SCHEMA = {
  type: "object",
  properties: {
    from: { type: "string", enum: BAND_IDS },
    to: { type: "string", enum: BAND_IDS },
    relation: { type: "string", enum: BAND_RELATIONS },
    statement: { type: "string", description: "source-grounded relationship needed to reconstruct how the bands work together" },
    evidenceRefs: STRING_ARRAY_SCHEMA,
    origin: { type: "string", enum: ["user", "semantic-judge", "source-map"] },
  },
  required: ["from", "to", "relation", "statement"],
};
export const B2_SCHEMA = {
  type: "object",
  properties: {
    shape: { type: "string", enum: ["procedure", "causal", "narrative", "argument", "formal"] },
    body: { type: "string" },
    embodimentRequired: { type: "boolean" },
    steps: STRING_ARRAY_SCHEMA,
    causalLinks: { type: "array", items: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, because: { type: "string" } }, required: ["from", "to"] } },
    beats: { type: "array", items: { type: "object", properties: { name: { type: "string" }, what: { type: "string" } }, required: ["name", "what"] } },
    claims: { type: "array", items: { type: "object", properties: { claim: { type: "string" }, warrant: { type: "string" } }, required: ["claim"] } },
    formalSteps: STRING_ARRAY_SCHEMA,
    calibration: { type: "object", properties: { source_supported: STRING_ARRAY_SCHEMA, unresolved: STRING_ARRAY_SCHEMA } },
    uncertainty: STRING_ARRAY_SCHEMA,
    inferences: { type: "array", items: { type: "object", properties: { claim: { type: "string" }, because: { type: "string" } }, required: ["claim"] } },
  },
  required: ["shape"],
};
export const B3_SCHEMA = {
  type: "object",
  properties: {
    body: { type: "string" }, boundaries: STRING_ARRAY_SCHEMA, variants: STRING_ARRAY_SCHEMA,
    failureModes: STRING_ARRAY_SCHEMA, counterexamples: STRING_ARRAY_SCHEMA,
    terminalConditions: STRING_ARRAY_SCHEMA, sourceSupported: STRING_ARRAY_SCHEMA,
    unresolved: STRING_ARRAY_SCHEMA,
    epistemicTags: { type: "array", items: { type: "object", properties: { claim: { type: "string" }, status: { type: "string", enum: ["observed", "inferred", "uncertain", "conflicted", "lived"] } }, required: ["claim", "status"] } },
    spoilComplete: { type: "boolean" }, recovery: { type: "string" },
  },
  required: [],
};
export const EXACT_ATOM_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["formula", "quote", "threshold", "checksum", "source_anchor", "constant", "snippet", "citation", "peer_ref", "calibration", "uncertainty", "inference"] },
    value: { type: "string" }, label: { type: "string" }, checksum: { type: "string" },
    version: { type: "integer" }, sourceRef: { type: "string" },
  },
  required: ["kind", "value"],
};
const CAPSULE_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: KINDS }, title: { type: "string" },
    trigger: { type: "string", description: "B0: when to activate, identity, and important exclusions" },
    essence: { type: "string", description: "B1: governing orientation and meaning" },
    procedure: { type: "string" }, experience: { type: "string" }, evidence: { type: "string" },
    b2: B2_SCHEMA, b3: B3_SCHEMA,
    exactAtoms: { type: "array", items: EXACT_ATOM_SCHEMA },
    bandEdges: { type: "array", items: BAND_EDGE_SCHEMA },
    relatedIds: STRING_ARRAY_SCHEMA, coversFamilies: STRING_ARRAY_SCHEMA,
    sliceIdentity: { type: "string" }, replacesTitle: { type: "string" },
    capsuleHint: { type: "string" },
    role: { type: "string", enum: ["spine", "depth", "claim", "micro"] },
    sourceSchema: { type: "string", enum: ["skill", "concept", "narrative", "formal", "argument", "causal", "procedure", "research"] },
    embodimentRequired: { type: "boolean" }, decisionNotes: { type: "string" },
    // Opt-in membership of the always-served shared set (spec §4a). Explicit
    // data only — the router never infers it from a title or a keyword. Omitted
    // means false, so existing callers are unaffected. The description is what
    // the model actually reads: without it nobody can ever set the flag on purpose.
    alwaysServe: {
      type: "boolean",
      description:
        "Opt this capsule into the ALWAYS-SERVED SHARED SET: served on every task regardless of " +
        "trigger-key match (invariants, house STANDARD, the active task contract's own constraints). " +
        "Explicit data — never inferred from a title or keyword. Bounded by its own cap (default 2, " +
        "max 4), never counted against the relevance activation cap. Omit/false = relevance-gated.",
    },
    graph: { type: "object", properties: { macroParent: { type: "string" }, prereq: STRING_ARRAY_SCHEMA, related: STRING_ARRAY_SCHEMA, contradict: STRING_ARRAY_SCHEMA, microChildren: STRING_ARRAY_SCHEMA, constrains: STRING_ARRAY_SCHEMA, implements: STRING_ARRAY_SCHEMA, specializes: STRING_ARRAY_SCHEMA } },
  },
  required: ["title", "trigger", "essence"],
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : [];
}

function isMerged(store: CapsuleStore | MergedCapsuleStore): store is MergedCapsuleStore {
  return store instanceof MergedCapsuleStore;
}

// ------------------------------------------------- mechanisms 3+5 write wiring
//
// OPT-IN (`multiDepth: true`, default OFF). With the flag absent none of this runs
// and every result is the pre-change one. With the flag on, a source-backed write
// drafts all five bands from the caller-supplied source text with
// ./memory/multi-depth-draft, fills ONLY the bands the target is missing (a
// model-authored band is never overwritten), and reports every gate refusal —
// including an E draft the module's own gate rejected for having no span anchor.
//
// The caller-supplied source text is the EXISTING one: the retained current-run
// ingest ledger's evidence excerpts (source-map-ledger), which is the only source
// text on this surface — `memory_write` has sourceLabel/sourceHash/evidence and no
// raw-source argument, and one is not invented here.
//
// Per-chunk type-expert routing (mechanism 3) is run twice on purpose:
//   * production routing (the module's default, source-schema prior ON) — which
//     expert set each chunk routes;
//   * a signal-only audit (prior OFF) — with the prior on every chunk is routed at
//     least one expert, so a chunk no expert's own signals reached can ONLY be
//     surfaced with the prior off. Both are reported, labelled, never merged.

type MultiDepthBandStatus = "filled" | "preserved" | "refused";

interface MultiDepthBandLine {
  band: Band;
  status: MultiDepthBandStatus;
  reason: string;
  /** Winning draft's depth-decayed confidence (DEPTH_CONFIDENCE_LADDER based). */
  confidence: number;
  winnerId: string | null;
  /** Characters written for text bands; anchored atom count for E. */
  size: number;
}

interface MultiDepthChunkLine {
  index: number;
  sliceId: string;
  routedTypes: string[];
  zeroExtraction: boolean;
  tokenCount: number;
  startByte: number;
  endByte: number;
}

interface MultiDepthWiring {
  /** False when no retained source text was resolvable — nothing was drafted. */
  sourceAvailable: boolean;
  sourceRef: string;
  bands: MultiDepthBandLine[];
  /** Only bands this wiring actually fills; never a caller-supplied band. */
  filled: Partial<Record<Band, string>>;
  atoms?: ExactAtom[];
  chunks: MultiDepthChunkLine[];
  provenance?: CapsuleDraftProvenance;
  receipt: string;
  data: Record<string, unknown>;
}

/** Verbatim caller-supplied source text = the retained evidence excerpts, joined
 *  exactly the way reconstruction.buildCapsuleSourceMap splits them. */
function sourceTextFromEvidence(evidence: Array<{ excerpt?: unknown }> | undefined): string {
  return (evidence ?? [])
    .map((entry) => String(entry?.excerpt ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

const ORDERED_STEP_LINE = /^\s*(?:\d+[.)]|[-*•])\s+\S/;

/** Explicit ordered/bulleted lines of the source: B2 draft material the source
 *  itself spells out. The module's own gate still decides whether they are
 *  performable (>= 2 ordered steps), so this is extraction, not acceptance. */
function orderedStepsFromSource(source: string): string[] {
  return String(source ?? "")
    .split(/\r?\n/)
    .filter((line) => ORDERED_STEP_LINE.test(line))
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, "").trim())
    .filter((step) => step.length >= 8)
    .slice(0, 24);
}

/** Sentences of the source that name a boundary/failure/unknown: B3 draft
 *  material. Single newlines inside a paragraph are line wrapping, so they are
 *  folded to spaces first — otherwise a wrapped boundary sentence would be drafted
 *  as a fragment. The module's own hasCalibrationContent gate still decides. */
function calibrationSentencesFromSource(source: string): string {
  const seen = new Set<string>();
  const picked: string[] = [];
  const text = String(source ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/([^\n])\n(?!\n)/g, "$1 ");
  for (const raw of text.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.replace(/\s+/g, " ").trim();
    if (sentence.length < 12 || !hasCalibrationContent(sentence) || seen.has(sentence)) continue;
    seen.add(sentence);
    picked.push(sentence);
    if (picked.length >= 6) break;
  }
  return picked.join(" ");
}

function unavailableMultiDepthWiring(sourceRef: string, reason: string): MultiDepthWiring {
  return {
    sourceAvailable: false,
    sourceRef,
    bands: [],
    filled: {},
    chunks: [],
    receipt: `multi-depth (opt-in): NOT RUN — ${reason}`,
    data: { sourceAvailable: false, sourceRef, reason, bands: [], routing: null },
  };
}

/**
 * Run mechanisms 3+5 over the caller-supplied source text and return ONLY the
 * bands the target is missing. `present` marks the bands the caller/model already
 * supplied: those are reported as preserved and never overwritten.
 */
function wireMultiDepthDrafting(input: {
  source: string;
  sourceRef: string;
  present: Partial<Record<Band, boolean>>;
}): MultiDepthWiring {
  const source = String(input.source ?? "");
  const sourceRef = input.sourceRef || "ingest://wire-multi-depth";
  const steps = orderedStepsFromSource(source);
  const calibration = calibrationSentencesFromSource(source);
  const draft = multiDepthDraft({
    source,
    sourceRef,
    ...(steps.length ? { steps } : {}),
    ...(calibration ? { bands: { B3: calibration } } : {}),
  });
  const routed = routeSourceChunks(source, { sourceRef });
  const audit = routeSourceChunks(source, { sourceRef, useSchemaPrior: false });
  const heatmap = coverageHeatmap(source, routed, []);

  const bands: MultiDepthBandLine[] = [];
  const filled: Partial<Record<Band, string>> = {};
  let atoms: ExactAtom[] | undefined;
  for (const band of DEPTH_ORDER) {
    const line = draft.drafts.find((entry) => entry.band === band)!;
    const confidence = Number(line.decision.keptConfidence ?? 0);
    if (input.present[band]) {
      bands.push({
        band,
        status: "preserved",
        reason: "target already carries this band (caller/model-supplied) — never overwritten",
        confidence,
        winnerId: line.winner?.id ?? null,
        size: 0,
      });
      continue;
    }
    if (!line.winner) {
      bands.push({
        band,
        status: "refused",
        reason: line.firstGate.reason,
        confidence,
        winnerId: null,
        size: 0,
      });
      continue;
    }
    if (band === "E") {
      // The module's own gate already required EVERY atom to carry a valid span
      // anchor; re-check it here so an unanchored atom can never reach the store.
      const anchored = line.winner.atoms ?? [];
      if (!anchored.length || anchored.some((atom) => !atom.anchor)) {
        bands.push({
          band,
          status: "refused",
          reason: "E draft carries an atom without a valid span anchor (refused at the write boundary)",
          confidence,
          winnerId: null,
          size: 0,
        });
        continue;
      }
      atoms = normalizeExactAtoms(anchored);
      bands.push({
        band,
        status: "filled",
        reason: line.firstGate.reason,
        confidence,
        winnerId: line.winner.id,
        size: atoms.length,
      });
      continue;
    }
    const text = String(line.winner.text ?? "").trim();
    filled[band] = text;
    bands.push({
      band,
      status: "filled",
      reason: line.firstGate.reason,
      confidence,
      winnerId: line.winner.id,
      size: text.length,
    });
  }

  const filledBands = bands.filter((entry) => entry.status === "filled").map((entry) => entry.band);
  const preservedBands = bands.filter((entry) => entry.status === "preserved").map((entry) => entry.band);
  const refusedBands = bands.filter((entry) => entry.status === "refused");
  const keptConfidence = filledBands.length
    ? Math.min(...bands.filter((entry) => entry.status === "filled").map((entry) => entry.confidence))
    : 0;
  const provenance: CapsuleDraftProvenance = {
    schemaVersion: 1,
    sourceId: draft.sourceId,
    sourceRef: draft.sourceRef,
    sourceSchema: draft.sourceSchema,
    // The weakest depth the capsule now carries: the depth-decayed prior of the
    // deepest filled band. 0 when nothing was filled.
    keptConfidence,
    decisions: draft.drafts.map((entry) => ({
      band: entry.band,
      winnerId: entry.decision.winnerId,
      reason: entry.decision.reason,
      replaced: entry.decision.replaced,
      firstConfidence: entry.decision.first.confidence,
      secondConfidence: entry.decision.second ? entry.decision.second.confidence : null,
    })),
    refused: draft.refused.map((entry) => ({ band: entry.band, pass: entry.pass, reason: entry.reason })),
  };

  const chunks: MultiDepthChunkLine[] = routed.chunks.map((chunk) => ({
    index: chunk.index,
    sliceId: chunk.sliceId,
    routedTypes: [...chunk.routedTypes],
    zeroExtraction: chunk.routedTypes.length === 0,
    tokenCount: chunk.tokenCount,
    startByte: chunk.startByte,
    endByte: chunk.endByte,
  }));
  const chunkLine = (entry: MultiDepthChunkLine): string =>
    `chunk ${entry.index} → ${entry.routedTypes.length ? entry.routedTypes.join(",") : "(none)"}`;
  const zeroSignal = audit.zeroExtractionChunks;
  const receipt = [
    "multi-depth (opt-in) receipt:",
    `- bands: ${bands
      .map((entry) =>
        `${entry.band} ${entry.status}` +
        (entry.status === "refused" ? ` (${entry.reason})` : entry.status === "filled" ? ` (${entry.size} ${entry.band === "E" ? "anchored atom(s)" : "chars"})` : ""),
      )
      .join(" · ") || "(none)"}`,
    `- depth-confidence: ladder B0 ${DEPTH_CONFIDENCE_LADDER.B0} · B1 ${DEPTH_CONFIDENCE_LADDER.B1} · B2 ${DEPTH_CONFIDENCE_LADDER.B2} · B3 ${DEPTH_CONFIDENCE_LADDER.B3} · E ${DEPTH_CONFIDENCE_LADDER.E}; winner per band ${bands
      .map((entry) => `${entry.band} ${entry.confidence}`)
      .join(", ")}; kept (weakest filled) ${keptConfidence}`,
    `- filled ${filledBands.length ? filledBands.join(",") : "none"} · preserved (caller-supplied) ${preservedBands.length ? preservedBands.join(",") : "none"} · refused ${refusedBands.length ? refusedBands.map((entry) => entry.band).join(",") : "none"}`,
    `- source-map spans: ${draft.sourceMap.evidence.length} (shared universal pass) · chunks ${routed.chunks.length} · source schema ${routed.sourceSchema}`,
    `- type-expert routing (production, source-schema prior on): ${chunks.map(chunkLine).join(" · ") || "(no chunks)"} · zero-routed chunks: ${
      routed.zeroExtractionChunks.length ? routed.zeroExtractionChunks.join(",") : "none"
    }`,
    `- signal-only audit (prior off): zero routed extraction in chunk(s) ${
      zeroSignal.length ? zeroSignal.join(",") : "none"
    }${zeroSignal.length ? " — no expert saw a signal there; production routing still assigns the schema-prior expert, so this is the honest coverage gap" : ""}`,
    `- coverage heatmap: gaps ${heatmap.coverage.gaps} (${heatmap.coverage.contentGaps} with content) · covered/progress ${heatmap.coverage.progress} · complete ${heatmap.coverage.complete} · gap bytes ${heatmap.gapBytes} · top-decile extraction share ${heatmap.concentration.topDecileExtractionShare} vs token share ${heatmap.concentration.topDecileTokenShare} (ratio ${heatmap.concentration.ratio ?? "n/a"}) · early-chapter ratio ${heatmap.earlyChapterRatio ?? "n/a"}`,
    `- per-band kept-capsule yield is NOT reported: this path fills bands on one capsule and emits no micro-capsules, so a kept/1k-token rate would be a fabricated number`,
    routed.chunks.length > 1
      ? `- routing record: capsule.microSlice carries one slice, so a durable per-chunk routing record is attached only for a one-chunk source; this receipt carries all ${routed.chunks.length} chunks`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    sourceAvailable: true,
    sourceRef,
    bands,
    filled,
    ...(atoms ? { atoms } : {}),
    chunks,
    provenance,
    receipt,
    data: {
      sourceAvailable: true,
      sourceRef,
      sourceSpans: draft.sourceMap.evidence.length,
      sourceSchema: draft.sourceSchema,
      bands,
      filled: filledBands,
      preserved: preservedBands,
      refused: refusedBands.map((entry) => ({ band: entry.band, reason: entry.reason })),
      depthConfidence: DEPTH_CONFIDENCE_LADDER,
      keptConfidence,
      routing: {
        chunks,
        zeroExtractionChunks: routed.zeroExtractionChunks,
        auditZeroSignalChunks: zeroSignal,
        productionChunkCount: routed.chunks.length,
      },
      heatmap: {
        chunkCount: heatmap.chunkCount,
        chunksWithNoKeptCapsule: heatmap.rows.map((row) => row.index),
        concentration: heatmap.concentration,
        coverage: heatmap.coverage,
        gapBytes: heatmap.gapBytes,
        totalSourceTokens: heatmap.totalSourceTokens,
      },
      receipt,
    },
  };
}

/** Resolve the caller-supplied source text from the EXISTING source fields of a
 *  write: `sourceHash` (or an ingest:// evidence handle) against the retained
 *  current-run ledger. No new source argument is introduced. */
function retainedSourceText(
  root: string,
  runId: string,
  sourceHash: string,
  evidence: string,
  title = "",
  sourceLabel = "",
): { text: string; sourceRef: string; handle: RunSourceHandle } | undefined {
  const handles = currentRunSourceHandles(root, runId);
  const usable = (handle: RunSourceHandle | undefined) => {
    if (!handle) return undefined;
    const text = sourceTextFromEvidence(handle.sourceMap.evidence);
    return text
      ? { text, sourceRef: handle.sourceLabel || `ingest://${handle.sourceHash}`, handle }
      : undefined;
  };
  // An explicit identity beats proximity. Never replace a missing source with the
  // only other book in the run, and never resolve collisions by insertion order.
  const byKey = (key: string) => {
    const value = key.trim().replace(/^(?:ingest:\/\/|sha256:)/i, "");
    if (!value) return undefined;
    const exact = handles.find(h => h.sourceHash === value);
    if (exact) return exact;
    if (!/^[\da-f]{16,64}$/i.test(value)) return undefined;
    const matches = handles.filter(h => h.sourceHash.toLowerCase().startsWith(value.toLowerCase()));
    return matches.length === 1 ? matches[0] : undefined;
  };
  if (sourceHash.trim()) return usable(byKey(sourceHash));
  const keys = [...evidence.matchAll(/\bingest:\/\/([a-z0-9._-]+)|\b(?:sha256:)?([a-f0-9]{16,64})\b/gi)]
    .map(m => (m[1] || m[2]).replace(/\.+$/, ""));
  if (keys.length) {
    const matches = keys.map(byKey);
    if (matches.some(h => !h) || new Set(matches.map(h => h?.sourceHash)).size !== 1) return undefined;
    return usable(matches[0]);
  }
  const label = sourceLabel.trim();
  if (label) {
    const matches = handles.filter(h => h.sourceLabel.trim() === label);
    return matches.length === 1 ? usable(matches[0]) : undefined;
  }
  const hay = title + "\n" + evidence;
  const matches = handles.filter(h => h.sourceLabel && hay.includes(h.sourceLabel));
  if (matches.length === 1) return usable(matches[0]);
  if (matches.length > 1 || /https?:\/\/\S+/i.test(hay)) return undefined;
  return handles.length === 1 ? usable(handles[0]) : undefined;
}

export interface MemoryToolOpts {
  getProvider?: () => Provider | null | undefined;
  getJudgeProvider?: () => Provider | null | undefined;
  getEmbeddingProvider?: (runId?: string) => EmbeddingProvider | undefined;
  getProbeOnPromote?: () => boolean;
  getBrainJudgment?: () => BrainJudgmentMode | string | undefined;
}

export function registerMemoryTools(
  registry: Registry,
  store: CapsuleStore | MergedCapsuleStore,
  opts: MemoryToolOpts = {},
): void {
  registry.register({
    name: "memory_write",
    description:
      "Store distilled knowledge as a reconstructable capsule (pending until human approve). " +
      "QUALITY over speed. Bands: trigger=B0/Cue (activation contract: when + identity + exclusions), " +
      "essence=B1/Grasp (governing orientation; no unsupported embellishments), procedure=B2/Enact " +
      "with a source-appropriate structured generative model, " +
      "experience/b3=B3 Calibration (boundaries, variants, failure/recovery, counterexamples, terminal states, epistemic tags; lived outcomes labelled lived), " +
      "evidence=FORBIDDEN local disk paths. ALLOWED: title/site/book/page/span/https/sha256 for research validation. " +
      "exactAtoms=THE durable Exact plane (quote/snippet/formula/threshold/citation/calibration/uncertainty/inference) — " +
      "must stand alone after the source is deleted or moved. " +
      "relatedIds=peer links to spine/siblings for extra context. " +
      "role=depth/micro requires an existing " +
      "role=spine (shared capsuleHint / relatedIds / graph.macroParent) — write spine first. " +
      "global:true writes to ~/.clasp/memory.sqlite (available in every project after approve). " +
      "Probe failures name the band to repair. Near-duplicates merge.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", description: `one of: ${KINDS.join(", ")}` },
        title: { type: "string" },
        trigger: {
          type: "string",
          description:
            "B0/Cue — activation contract: when to fire, specific identity, exclusions (not a topic label)",
        },
        essence: { type: "string", description: "B1/Grasp — activatable delta; no untagged inference" },
        procedure: {
          type: "string",
          description:
            "B2/Enact — method steps; prefer also passing b2.calibration / uncertainty / inferences",
        },
        context: {
          type: "string",
          description: "DEPRECATED — folded into essence/procedure; do not rely on this field",
        },
        experience: { type: "string", description: "B3/Calibration legacy text view — source-supported boundaries/variants/failures/closure and labelled lived outcomes" },
        exemplars: {
          type: "string",
          description:
            "Exemplars — one or more worked instances a receiver can copy (a concrete case, the decision made, and the observable outcome). " +
            "This is the field a weak or novice receiver is served when it cannot reconstruct from cue+grasp alone; a strong receiver is not served it. " +
            "Keep it a real instance, not a restatement of the procedure. Separate multiple instances with newlines.",
        },
        evidence: {
          type: "string",
          description:
            "FORBIDDEN: local disk paths. ALLOWED durable provenance: title/site/book/page/span/https/sha256 " +
            "(research + validation after the file is gone).",
        },
        sourceLabel: {
          type: "string",
          description:
            "Optional source title or URL — used to fill evidence title: (paths are stripped to basename title)",
        },
        sourceHash: {
          type: "string",
          description: "Optional content hash — stored as sha256:… in evidence, never as a path",
        },
        capsuleHint: { type: "string", description: "merge key for multi-element distill" },
        sliceIdentity: {
          type: "string",
          description:
            "Declared capability identity: \"sourceRef · owns capability: …\". Two cards that declare the " +
            "same capability are joined across sources by the host; leave it out and the card stays an island.",
        },
        coversFamilies: {
          type: "array",
          items: { type: "string" },
          description:
            "Capability-family identifiers this card covers. Declaring one lets a later source that covers the " +
            "same capability join this card instead of becoming a duplicate sibling.",
        },
        baseDependencies: {
          type: "array",
          items: { type: "string" },
          description: "prerequisite capsule ids",
        },
        relatedIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Peer capsule ids — prefer linking to spine/siblings over duplicating shared source context",
        },
        reconstructionContract: {
          type: "object",
          description: "receiver, taskFamilies, promisedGrades R0–R2, risk",
        },
        exactAtoms: {
          type: "array",
          items: { type: "object" },
          description:
            "E plane — {kind,value,label?,sourceRef?}: quote|snippet|formula|threshold|citation|constant|" +
            "calibration|uncertainty|inference|source_anchor|peer_ref. " +
            "sourceRef = page/span hint (never a disk path). Must work after the source file is deleted.",
        },
        b2: {
          type: "object",
          description:
            "polymorphic B2 — steps plus optional calibration{source_supported,unresolved}, uncertainty[], inferences[]",
        },
        b3: { type: "object", description: "polymorphic B3 calibration — body, boundaries, variants, failureModes, counterexamples, terminalConditions, sourceSupported, unresolved, epistemicTags, recovery" },
        sourceSchema: {
          type: "string",
          description: "skill | concept | narrative | formal | argument | causal | procedure",
        },
        role: { type: "string", description: "spine | depth | claim | micro" },
        alwaysServe: {
          type: "boolean",
          description:
            "Opt this capsule into the ALWAYS-SERVED SHARED SET: it is then served on every task " +
            "regardless of trigger-key match, for knowledge that is standing context rather than a " +
            "task fact (invariants, house STANDARD, the active task contract's own constraints). " +
            "Explicit data — never inferred from a title or keyword. Bounded by its own cap " +
            "(default 2, max 4) and never counted against the relevance activation cap. " +
            "Omit/false = normal relevance-gated serving.",
        },
        graph: {
          type: "object",
          description: "{prereq?,related?,contradict?,macroParent?,microChildren?}",
        },
        embodimentRequired: {
          type: "boolean",
          description: "skill needs body practice (bike limit)",
        },
        global: {
          type: "boolean",
          description: "save to ~/.clasp/memory.json (cross-project) instead of this project",
        },
        multiDepth: {
          type: "boolean",
          description:
            "DEFAULT ON; pass false to disable. Source-backed mechanical drafting (mechanisms 3+5): when this " +
            "write carries a retained current-run ingest handle (sourceHash / ingest:// evidence), the " +
            "caller-supplied source evidence is drafted at every depth band (B0–B3 + E) and the drafts FILL ONLY " +
            "the bands this call left empty — a band you supplied is never overwritten. Refused drafts (e.g. an " +
            "E draft with no span anchor) are reported in the result receipt, not silently dropped.",
        },
      },
      required: ["kind", "title", "trigger", "essence"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const kind = KINDS.includes(args.kind as CapsuleKind)
        ? (args.kind as CapsuleKind)
        : "memory";
      const now = Date.now();
      let b2 = normalizeB2(args.b2);
      let b3 = normalizeB3(args.b3);
      let procedure = str(args.procedure);
      let experience = str(args.experience);
      let trigger = str(args.trigger);
      let essence = str(args.essence);
      // The exemplar field (paper C4). Read explicitly here as well as in the schema below: the
      // capsule literal further down is an explicit enumeration, so a schema-only change would
      // accept the argument and silently drop it.
      const exemplars = str(args.exemplars);
      const roleRaw = str(args.role);
      const role: CapsuleRole | undefined =
        roleRaw === "spine" ||
        roleRaw === "depth" ||
        roleRaw === "claim" ||
        roleRaw === "micro"
          ? roleRaw
          : undefined;
      const sourceSchema = (str(args.sourceSchema) || inferSourceSchema(kind)) as SourceSchema;
      // Mechanism 3+5 wiring: OPT-IN, default OFF. It runs BEFORE the compile-up
      // below so a drafted B2/B3 is structured and quality-assessed like any other
      // band, and it only fills bands this call did not already supply.
      let exactAtomsForWrite = sanitizeExactAtomsForStore(normalizeExactAtoms(args.exactAtoms));
      let multiDepth: MultiDepthWiring | undefined;
      // DEFAULT ON, and the flag still turns it off (`multiDepth: false`).
      //
      // It shipped opt-in, which meant mechanism 5's multi-depth drafts and
      // mechanism 3's routed type experts were built, wired, probed — and reached
      // by NOTHING a real run does, because no caller passes the flag. A capsule
      // written by a normal run therefore still carried whatever bands one
      // extraction pass happened to produce. The behaviour is unchanged in the two
      // ways that matter: the pass only FILLS bands this call did not supply (a
      // supplied band is preserved and reported as "preserved"), and an
      // unresolvable source produces an explicitly unavailable receipt rather than
      // inventing content.
      // Resolve a retained current-run source once: it feeds multi-depth AND auto-fills the
      // sourceHash/identity the caller omitted, so a capsule written after a successful ingest
      // is source-linked instead of arriving source-less with "multi-depth NOT RUN".
      const retainedForWrite = retainedSourceText(
        ctx.root,
        ctx.runId,
        str(args.sourceHash),
        str(args.evidence),
        str(args.title),
        str(args.sourceLabel),
      );
      const effectiveSourceHash = retainedForWrite?.handle.sourceHash || str(args.sourceHash) || "";
      const effectiveSourceLabel = str(args.sourceLabel) || retainedForWrite?.handle.sourceLabel || "";
      const autoLinkedSource = !str(args.sourceHash) && !!effectiveSourceHash;
      if (args.multiDepth !== false) {
        const retained = retainedForWrite;
        if (!retained) {
          multiDepth = unavailableMultiDepthWiring(
            str(args.sourceLabel) || "memory_write",
            "no retained current-run source evidence was resolvable from sourceHash/evidence; supply the ingest handle for this source and re-run",
          );
        } else {
          multiDepth = wireMultiDepthDrafting({
            source: retained.text,
            sourceRef: retained.sourceRef,
            present: {
              B0: !!trigger,
              B1: !!essence,
              B2: !!procedure,
              B3: !!experience,
              E: exactAtomsForWrite.length > 0,
            },
          });
          if (multiDepth.filled.B0) trigger = multiDepth.filled.B0;
          if (multiDepth.filled.B1) essence = multiDepth.filled.B1;
          if (multiDepth.filled.B2) procedure = multiDepth.filled.B2;
          if (multiDepth.filled.B3) experience = multiDepth.filled.B3;
          if (multiDepth.atoms?.length) exactAtomsForWrite = sanitizeExactAtomsForStore(multiDepth.atoms);
        }
      }
      // Compile-up: flat procedure/experience → typed B2/B3 when model omitted them.
      if (!b2 && procedure && !isCorruptEnactText(procedure)) {
        b2 = compileB2FromProse(procedure, sourceSchema, {
          embodimentRequired: args.embodimentRequired === true,
        });
      }
      if (b2 && (!procedure || isCorruptEnactText(procedure))) {
        procedure = flattenB2(b2);
      }
      if (!b3 && experience) {
        b3 = compileB3FromProse(experience, {
          spoilComplete: role === "spine" || sourceSchema === "narrative",
        });
      }
      if (b3 && !experience) experience = flattenB3(b3);
      const graph =
        args.graph && typeof args.graph === "object"
          ? (args.graph as Capsule["graph"])
          : undefined;
      /**
       * Source-backed capsule with no declared capability identity → coalescing reported
       * "card declares no capability identity, so nothing can be coalesced mechanically" and
       * the capsule could not join later sources. Declare the identity the write already knows:
       * the retained source plus the capsule's own title. Explicit caller values always win.
       */
      const autoIdentity = !str(args.sliceIdentity) &&
        !strList(args.coversFamilies).length &&
        !!retainedForWrite &&
        !!str(args.title).trim()
        ? `${effectiveSourceLabel || retainedForWrite?.handle.handle || `ingest://${effectiveSourceHash.slice(0, 16)}`} · owns capability: ${str(args.title).trim()}`
        : "";

      let capsule: Capsule = normalizeCapsule(
        foldDeprecatedContext({
          id: newCapsuleId(),
          kind,
          title: str(args.title),
          trigger,
          essence,
          procedure,
          context: str(args.context),
          experience,
          exemplars: exemplars || undefined,
          evidence: durableProvenance({
            evidence: str(args.evidence),
            sourceLabel: effectiveSourceLabel,
            sourceHash: effectiveSourceHash,
          }),
          baseDependencies: strList(args.baseDependencies),
          relatedIds: strList(args.relatedIds),
          confidence: 0.6,
          uses: 0,
          wins: 0,
          createdAt: now,
          updatedAt: now,
          status: "pending",
          sourceHash: effectiveSourceHash || undefined,
          capsuleHint: str(args.capsuleHint) || undefined,
          // Required here as well as in the schema: this literal is explicit, so
          // a schema-only change would accept the flag and silently drop it.
          alwaysServe: args.alwaysServe === true ? true : undefined,
          // Declared capability identity. The capsule schema and the ingest
          // proposal path already carry these; without them on the direct write
          // path the same capability arriving from a second source could not be
          // recognised as the same one (see memory/coalesce.ts).
          sliceIdentity: str(args.sliceIdentity) || autoIdentity || undefined,
          coversFamilies: strList(args.coversFamilies),
          reconstructionContract: enrichContractForCapsule(
            normalizeContract(
              args.reconstructionContract ?? defaultContractForKind(kind),
              kind,
            ),
            {
              kind,
              exactAtoms: exactAtomsForWrite,
            },
          ),
          exactAtoms: exactAtomsForWrite,
          b2,
          b3,
          sourceSchema,
          role,
          graph,
          embodimentRequired: args.embodimentRequired === true || undefined,
          // Mechanism 5 durable receipt: which draft won each band, why, and every
          // gate refusal. Only present with the opt-in flag; both fields are
          // already threaded through normalizeCapsule and the store merge path.
          ...(multiDepth?.provenance ? { draftProvenance: multiDepth.provenance } : {}),
          // Mechanism 3 durable routing record. `microSlice` identifies ONE slice,
          // so it is attached only when the supplied source IS one chunk; for a
          // multi-chunk source the per-chunk routing is carried by the receipt
          // instead of a fabricated slice identity.
          ...(multiDepth && multiDepth.chunks.length === 1
            ? {
                microSlice: {
                  sliceId: multiDepth.chunks[0].sliceId,
                  ordinal: multiDepth.chunks[0].index,
                  tokenCount: multiDepth.chunks[0].tokenCount,
                  startByte: multiDepth.chunks[0].startByte,
                  endByte: multiDepth.chunks[0].endByte,
                  routedTypes: [...multiDepth.chunks[0].routedTypes],
                },
              }
            : {}),
        }),
      );

      let quality = assessCapsuleQuality(capsule, {
        allowScar: !!capsule.experience.trim(),
        deferKeywordTaste: shouldBrainJudge(
          normalizeBrainJudgment(
            opts.getBrainJudgment?.() ?? loadConfig(ctx.root).brainJudgment ?? "off",
          ),
        ),
      });
      const mode = normalizeBrainJudgment(
        opts.getBrainJudgment?.() ?? loadConfig(ctx.root).brainJudgment ?? "off",
      );
      if (shouldBrainJudge(mode) && opts.getProvider?.()) {
        const taste = await judgeCapsuleTaste({
          provider: opts.getProvider() ?? null,
          mode,
          essence: capsule.essence,
          cue: capsule.trigger,
          title: capsule.title,
          kind: capsule.kind,
        });
        if (taste.usedModel) {
          const TASTE = new Set([
            "lesson_broad_ban",
            "grasp_paraphrase",
            "grasp_not_actionable",
          ]);
          const tasteIssues = taste.issues.map((issue) => ({
            ...issue,
            severity: "warn" as const,
          }));
          const structural = quality.issues.filter((i) => !TASTE.has(i.code));
          const merged = [...structural, ...tasteIssues];
          quality = {
            ok: !merged.some((i) => i.severity === "error"),
            issues: merged,
          };
        }
      }
      if (!quality.ok) {
        const failures = [
          {
            title: capsule.title,
            errors: quality.issues
              .filter((i) => i.severity === "error")
              .map((i) => (i.band ? `[${i.band}] ${i.message}` : i.message)),
          },
        ];
        return {
          ok: false,
          output: "",
          error: formatSurgicalRepairGuidance({
            acceptedCount: 0,
            failures,
          }),
          ...(multiDepth ? { data: { multiDepth: multiDepth.data } } : {}),
        };
      }

      const scope: MemoryScope =
        args.global === true && isMerged(store) ? "global" : "project";
      const upsertCapsule = (c: Capsule): string => {
        if (isMerged(store)) return store.upsert(c, scope);
        return store.upsert(c);
      };
      // Similarity cannot distinguish duplicate, specialization, conflict, or
      // complement. Preserve the model-authored capsule by its exact id; the
      // semantic relation mapper (or user) may connect it later.
      capsule.confidence = initialConfidenceFromQuality(quality);
      stampClaimOrigins(capsule, ctx.runId);
      const id = upsertCapsule(capsule);

      const merged = id !== capsule.id;
      const warns = quality.issues.filter((i) => i.severity === "warn").map((i) =>
        i.band ? `[${i.band}] ${i.message}` : i.message,
      );

      if (capsule.claimOrigins?.length) warns.push("Saved as a pending claim only. A capsule write does not verify the stated result.");
      const archiveRoot =
        scope === "global" && isMerged(store) ? store.global.root : ctx.root;
      appendArchiveLineage(archiveRoot, id, {
        sourceRefs: capsule.evidence ? [capsule.evidence] : [],
        compileTrace: [
          `memory_write@${now}`,
          `scope=${scope}`,
          `schema=${capsule.sourceSchema}`,
          role ? `role=${role}` : "",
        ].filter(Boolean),
      });

      attachCapsuleIdsToProcessed(ctx.root, [id], {
        sourceHash: capsule.sourceHash,
        evidence: capsule.evidence,
      });

      // A second source that declares the same capability key joins the existing
      // card instead of becoming an unconnected sibling. Only declared-and-equal
      // keys add edges; overlaps are reported for the model to decide.
      const putter = isMerged(store) ? (scope === "global" ? store.global : store.project) : store;
      const written = putter.get(id) ?? store.get(id);
      const pool = store.all();
      if (written && !pool.some((capsule) => capsule.id === written.id)) pool.push(written);
      const coalesce = written
        ? coalesceCapabilities([written], pool, { limit: 3 })
        : { reports: [], changed: [] as Capsule[] };
      for (const c of coalesce.changed) putter.putById(c);
      const coalesceLines = coalesce.reports
        .filter((entry) => entry.report.action !== "new-capability")
        .map((entry) => formatCoalesceReport(entry.title, entry.report));

      return {
        ok: true,
        output:
          (merged
            ? `updated exact-id capsule ${id} (${scope}; status preserved)`
            : `stored pending ${scope} capsule ${id} — human must approve in MEMORY before it steers runs`) +
          (scope === "global"
            ? "\n(global → ~/.clasp/memory.sqlite — available in every project once approved)"
            : "") +
          (warns.length ? `\nquality warnings: ${warns.join("; ")}` : "") +
          (autoLinkedSource
            ? `\nsource auto-linked to this run's ingest: ingest://${effectiveSourceHash}${effectiveSourceLabel ? ` (${effectiveSourceLabel})` : ""}`
            : "") +
          (autoIdentity ? `\ncapability identity auto-declared: ${autoIdentity}` : "") +
          (coalesceLines.length ? `\ncoalesced: ${coalesceLines.join("; ")}` : "") +
          (multiDepth ? `\n${multiDepth.receipt}` : ""),
        data: {
          id,
          merged,
          status: "pending",
          scope,
          warnings: warns,
          coalesce: coalesce.reports,
          ...(multiDepth ? { multiDepth: multiDepth.data } : {}),
        },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_list",
    description:
      "List compact project/global capsule metadata for exact duplicate, source, status, and coalition checks. " +
      "This does not serve capsule knowledge; use memory_read for task-ranked B0–E content.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"], description: "default all" },
        status: { type: "string", enum: ["all", "pending", "approved", "rejected"], description: "default all" },
        sourceHash: { type: "string", description: "optional exact source hash" },
        query: { type: "string", description: "optional title, id, kind, role, source-hash, or evidence filter" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "default 80" },
      },
    },
    handler: async (args): Promise<ToolResult> => {
      const requestedScope = ["project", "global"].includes(str(args.scope))
        ? str(args.scope) as MemoryScope
        : "all";
      const requestedStatus = ["pending", "approved", "rejected"].includes(str(args.status))
        ? str(args.status)
        : "all";
      const sourceHash = str(args.sourceHash).toLowerCase();
      const query = str(args.query).toLowerCase();
      const limitArg = Number(args.limit);
      const limit = Number.isInteger(limitArg) ? Math.max(1, Math.min(200, limitArg)) : 80;
      const rows = (isMerged(store)
        ? store.allScoped()
        : store.all().map((capsule) => ({ ...capsule, scope: store.scope })))
        .filter((capsule) => requestedScope === "all" || capsule.scope === requestedScope)
        .filter((capsule) => requestedStatus === "all" || capsuleStatus(capsule) === requestedStatus)
        .filter((capsule) => !sourceHash || String(capsule.sourceHash || "").toLowerCase() === sourceHash)
        .filter((capsule) => {
          if (!query) return true;
          return [
            capsule.id,
            capsule.title,
            capsule.kind,
            capsule.role,
            capsule.sourceHash,
            capsule.evidence,
            capsule.capsuleHint,
          ].some((value) => String(value || "").toLowerCase().includes(query));
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const selected = rows.slice(0, limit);
      const output = selected.length
        ? selected.map((capsule) =>
            `- ${capsule.id} · ${capsule.scope} · ${capsuleStatus(capsule)} · ${capsule.kind}` +
            `${capsule.role ? `/${capsule.role}` : ""} · ${capsule.title}` +
            `${capsule.sourceHash ? ` · source ${capsule.sourceHash}` : ""}`,
          ).join("\n")
        : "no capsules matched the metadata filters";
      return {
        ok: true,
        output: `${output}\n\nshowing ${selected.length} of ${rows.length} matching capsule(s)`,
        data: {
          capsules: selected.map((capsule) => ({
            id: capsule.id,
            title: capsule.title,
            scope: capsule.scope,
            status: capsuleStatus(capsule),
            kind: capsule.kind,
            role: capsule.role,
            sourceHash: capsule.sourceHash,
            updatedAt: capsule.updatedAt,
          })),
          matched: rows.length,
          truncated: rows.length > selected.length,
        },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_usage",
    description:
      "Read the capsule exposure ledger: how often each approved capsule was actually placed in a prompt, and which " +
      "approved capsules have never been served (starvation) — plus the activation window: how often each capsule's own " +
      "declared keys matched (eligible) versus how often the cap activated it, which is the counter store the routing " +
      "load-balancing tie-break reads back. Exposure counts use, not relevance, quality, truth or approval — and it " +
      "cannot show a capsule that was ranked but dropped by the token budget. Read-only.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"], description: "default all" },
        top: { type: "integer", minimum: 1, maximum: 100, description: "rows of most-served and starved samples, default 25" },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const requestedScope = ["project", "global"].includes(str(args.scope))
        ? str(args.scope) as MemoryScope
        : "all";
      const topN = Number.isInteger(Number(args.top)) ? Math.max(1, Math.min(100, Number(args.top))) : 25;
      const approved = (isMerged(store)
        ? store.allScoped()
        : store.all().map((capsule) => ({ ...capsule, scope: store.scope })))
        .filter((capsule) => requestedScope === "all" || capsule.scope === requestedScope)
        .filter((capsule) => capsuleStatus(capsule) === "approved");
      const report = capsuleStarvationReport(ctx.root, approved.map((capsule) => capsule.id), topN);
      const activation = activationBalanceSummary(ctx.root, topN);
      const title = new Map(approved.map((capsule) => [capsule.id, capsule.title]));
      const line = (id: string, served: number, lastServedAt: number) =>
        `- ${id} · served ${served} · last ${lastServedAt ? new Date(lastServedAt).toISOString() : "never"} · ${title.get(id) || "(unknown title)"}`;
      const output = [
        `retrievals observed: ${report.retrievals} · approved capsules in scope: ${report.eligible} · ever served: ${report.everServed}`,
        report.starved.length
          ? `never served (${report.starved.length}${report.eligible > topN ? `, first ${report.starved.length}` : ""}):\n` +
            report.starved.map((id) => line(id, 0, 0)).join("\n")
          : "never served: none in scope",
        report.mostServed.length
          ? `most served:\n${report.mostServed.map((row) => line(row.id, row.served, row.lastServedAt)).join("\n")}`
          : "most served: no serves recorded yet",
        `limitation: ${report.limitation}`,
        // The ROUTING view the load-balancing term reads back. Different question
        // from exposure above: "did its own keys match and did the cap ever let it
        // through", not "was it placed in a prompt".
        `activation window: ${activation.window} routing decision(s) recorded · ` +
          `${activation.eligibleObserved} eligible · ${activation.activatedObserved} activated · ` +
          `${activation.tieObservations} tie(s) observed · ${activation.tieDecisions} decided by the balance tie-break`,
        activation.starving.length
          ? `starving at the activation cap (matched keys repeatedly, pushed below the cap every time):\n` +
            activation.starving
              .map((row) => `- ${row.id} · eligible ${row.eligible} · activated ${row.activated} · ${title.get(row.id) || "(unknown title)"}`)
              .join("\n")
          : activation.window > 0
            ? "starving at the activation cap: none in the recorded window"
            : "starving at the activation cap: no routing history recorded yet (nothing is inferred from an empty window)",
        // Load-time repair must not be silent: a capsule whose Enact text was corrupt
        // has been rewritten or demoted from approved, which changes what memory
        // serves. The store has always recorded that report; nobody read it.
        ...
        (() => {
          const repair = store.lastRepairReport;
          if (!repair || (!repair.repaired && !repair.demoted && !repair.ids.length)) return [];
          return [
            `load-time repairs: ${repair.repaired} rewritten (corrupt Enact rebuilt from their own steps) · ` +
              `${repair.demoted} demoted from approved to pending (they stop being served until re-approved) · ` +
              `scanned ${repair.scanned}` +
              (repair.ids.length
                ? `\nrepaired/demoted ids: ${repair.ids.slice(0, 12).join(", ")}${repair.ids.length > 12 ? ` … +${repair.ids.length - 12} more` : ""}`
                : ""),
          ];
        })(),
      ].join("\n\n");
      return { ok: true, output, data: { ...report, repairs: store.lastRepairReport ?? null } };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_map",
    description:
      "Overview of the whole approved memory as an index: one line per capsule with its id, scope/status, " +
      "kind/role, which bands (B0–B3, E) carry content, its B0 cue, and its typed coalition links, grouped " +
      "by parent. Use this to see what knowledge exists before deciding what to open. Bodies are never " +
      "included — open a specific capsule with memory_open. Read-only; nothing is promoted or changed. With a query the index is ordered by relevance, otherwise by track record and richness.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"], description: "default all" },
        query: { type: "string", description: "optional title/id/kind/hint substring filter" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "capsules to show, default 200" },
        cueChars: { type: "integer", minimum: 40, maximum: 400, description: "cue truncation, default 120" },
      },
    },
    handler: async (args): Promise<ToolResult> => {
      const requestedScope = ["project", "global"].includes(str(args.scope))
        ? str(args.scope) as MemoryScope
        : "all";
      const query = str(args.query).toLowerCase();
      const rows = (isMerged(store)
        ? store.allScoped()
        : store.all().map((capsule) => ({ ...capsule, scope: store.scope })))
        .filter((capsule) => capsuleStatus(capsule) === "approved")
        .filter((capsule) => requestedScope === "all" || capsule.scope === requestedScope)
        .filter((capsule) => {
          if (!query) return true;
          return [capsule.id, capsule.title, capsule.kind, capsule.capsuleHint]
            .some((value) => String(value || "").toLowerCase().includes(query));
        });
      const map = renderCapsuleMap(
        rows.map((capsule) => ({ capsule, scope: capsule.scope })),
        { limit: Number(args.limit) || undefined, cueChars: Number(args.cueChars) || undefined, query },
      );
      return {
        ok: true,
        output: map.text,
        data: { shown: map.shown, total: map.total, truncated: map.truncated },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_open",
    description:
      "Open ONE named capsule (from memory_map or memory_list) to a band ceiling: B0 cue → B1 grasp → " +
      "B2 enact → B3 calibration → E exact plane. Returns that capsule's own bands, the deeper bands still " +
      "available, and its typed links so the linked capsule can be opened the same way. Deterministic: no " +
      "query ranking and no embeddings, so the capsule you name is the capsule you get — escalate the band " +
      "only where the task actually needs more. Read-only.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "capsule id from memory_map / memory_list" },
        throughBand: { type: "string", enum: ["B0", "B1", "B2", "B3", "E"], description: "band ceiling, default B0 (cheapest)" },
        includeLinks: { type: "boolean", description: "include typed coalition links, default true" },
        bandChars: { type: "integer", minimum: 200, maximum: 20000, description: "per-band char cap, default 4000" },
        offset: { type: "integer", minimum: 0, description: "Page only throughBand, up to 4000 chars. Start at 0, then use the returned offset and revision." },
        revision: { type: "string", description: "Copy the returned band revision when continuing after offset 0." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    handler: async (args): Promise<ToolResult> => {
      const id = str(args.id);
      if (!id) return { ok: false, output: "", error: "memory_open needs a capsule id (see memory_map)" };
      const rows = isMerged(store)
        ? store.allScoped()
        : store.all().map((capsule) => ({ ...capsule, scope: store.scope }));
      const row = rows.find((capsule) => capsule.id === id);
      if (!row) {
        return { ok: false, output: "", error: `no capsule with id ${id} in project or global memory; call memory_map for the index` };
      }
      const status = capsuleStatus(row);
      if (status !== "approved") {
        // The approval gate is the write gate: reading pending material back as
        // knowledge would quietly bypass it.
        return {
          ok: false,
          output: "",
          error: `capsule ${id} is ${status}, not approved. Pending material is not served as knowledge — review it in MEMORY, then open it once approved.`,
          data: { id, status },
        };
      }
      let opened: ReturnType<typeof renderCapsuleOpen>;
      try {
        opened = renderCapsuleOpen(row, {
          throughBand: BAND_ORDER.includes(String(args.throughBand) as never)
            ? String(args.throughBand) as (typeof BAND_ORDER)[number]
            : undefined,
          includeLinks: args.includeLinks !== false,
          bandChars: Number(args.bandChars) || undefined,
          scope: row.scope,
          ...(args.offset !== undefined ? { offset: Number(args.offset) } : {}),
          ...(args.revision !== undefined ? { revision: str(args.revision) } : {}),
        });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return { ok: false, output: "", error: error.message, data: { id, status } };
      }
      return {
        ok: true,
        output: opened.text,
        data: {
          id,
          status,
          bandsServed: opened.bandsServed,
          deeperBands: opened.deeperBands,
          links: opened.links,
          chars: opened.chars,
          ...(opened.cursors ? { cursors: opened.cursors } : {}),
          ...(opened.page ? { page: opened.page } : {}),
        },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_read",
    description:
      "Recall distilled memory from this project and ~/.clasp global capsules (approved). " +
      "Pass serveIntent explicitly: spark=B0+B1, perform=+B2, harden=+B3, audit=+Anchor/E. " +
      "Escalate intent only when the peel is too thin. Archive (A) is NOT included — use memory_archive. " +
      "Sparse by default: only capsules whose declared B0 contract (cue/scope/exclusions) matches the query " +
      "activate, up to a small cap; the receipt names the matched keys, what was excluded by anti-trigger, " +
      "what stayed below the cap, and — when a repeatedly-eligible capsule keeps losing — that it is starving. " +
      "Equally-relevant capsules are ordered by a bounded load-balancing tie-break (fewer activations first); when that " +
      "decides the order the receipt says so, and it never displaces a strictly stronger key match. " +
      "Pass activation=\"ranked\" for the dense score-ranked path. Empty = nothing relevant.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        intent: {
          type: "string",
          description:
            "REQUIRED prefer: spark | perform | harden | audit (default perform). Escalate for deeper peel.",
        },
        depth: { type: "integer", description: "legacy max layer 0-5 (optional cap)" },
        throughBand: { type: "string", enum: ["B0", "B1", "B2", "B3", "E"], description: "explicit canonical maximum band" },
        activation: {
          type: "string",
          enum: ["sparse", "ranked"],
          description:
            "sparse (default) activates only capsules whose declared B0 trigger keys match the query, capped; " +
            "ranked keeps the previous dense score-ranked path. The receipt always states which one ran.",
        },
      },
      required: ["query"],
    },
    semantics: {
      purpose: "Retrieve approved project/global capsules at an explicit reconstruction depth; sparse activation decides which capsules are candidates, embeddings only order them within the activated set.",
      prerequisites: ["a non-empty retrieval query"],
      authority: ["read", "persistent-memory"],
      evidenceType: ["semantic-audit"],
      sideEffects: ["none"],
      resultShape: "activation receipt (matched keys, activated ids, exclusions, cap) plus served capsule sections, semantic-coverage receipt, rendered bands, band links, reconstruction contract, and stable evidenceRef",
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const intentRaw = String(args.intent ?? "perform").toLowerCase();
      const serveIntent =
        intentRaw === "spark" || intentRaw === "harden" || intentRaw === "audit"
          ? intentRaw
          : "perform";
      const depthArg = Number(args.depth);
      const query = String(args.query ?? "");
      const mode = normalizeBrainJudgment(
        opts.getBrainJudgment?.() ?? loadConfig(ctx.root).brainJudgment ?? "off",
      );
      // Sparse activation gate. The capsule's own B0 declaration decides who is a
      // candidate; `activation: "ranked"` asks for the previous dense path and is
      // then stated in the receipt, so a dense read can never be mistaken for a
      // sparse one. An index with no keys is reported as a fallback, not hidden.
      const activationMode = String(args.activation ?? "sparse").toLowerCase() === "ranked"
        ? "ranked"
        : "sparse";
      const semanticProvider = opts.getEmbeddingProvider?.(ctx.runId);
      // The retrieval lane runs FIRST now, because the route needs what it found. Its ids used
      // to arrive only as `preferOrder`, which reorders the capsules the sparse gate already
      // admitted — so for a task sharing no token with any declared cue there was nothing to
      // reorder and the semantic lane was unreachable. They now enter the route as a read head.
      const retrieval = await memoryRetrievalService.retrieve({
        store,
        projectRoot: ctx.root,
        query,
        embedding: semanticProvider,
        limit: 16,
        sessionId: ctx.runId,
      });
      const semanticAdmissions = semanticAdmissionsFrom(retrieval);
      const activationRoute: ActivationRoute = routeCapsules(store, query, {
        requestedBy: "memory_read",
        // The bounded routing window the load-balancing tie-break reads and then
        // records into (after the decision is frozen). With no window the term is
        // a reported no-op.
        projectRoot: ctx.root,
        ...(semanticAdmissions.length ? { semanticAdmissions } : {}),
        ...(activationMode === "ranked"
          ? { fallbackReason: 'activation="ranked" requested — the dense score-ranked path is in force for this read' }
          : {}),
      });
      // Anti-triggers are exclusions: a capsule that declared "not for this" must
      // not arrive through a preferOrder either. Its own declaration wins over
      // the embedding lane's ordering.
      const excludedByActivation = new Set(activationRoute.excludedIds);
      const retrievalCandidates = excludedByActivation.size
        ? { ...retrieval, ids: retrieval.ids.filter((id) => !excludedByActivation.has(id)) }
        : retrieval;
      let preferOrder: string[] | undefined = retrievalCandidates.ids;
      // The printed line and `data.semanticCoverage` share one derivation, so the
      // header can never claim "active" for a lane that contributed no candidates.
      const semanticCoverage = describeSemanticCoverage(retrieval.receipt);
      const semanticCounts = formatSemanticCounts(retrieval.receipt.semantic);
      const retrieveStage = retrieval.receipt.stage
        ? `retrieve stage: ${retrieval.receipt.stage}${retrieval.receipt.fusion ? ` (${retrieval.receipt.fusion})` : ""}`
        : "";
      if (shouldBrainJudge(mode) && opts.getProvider?.()) {
        const semantic = retrieval.capsules
          .map((capsule) => ({
            id: capsule.id,
            title: capsule.title,
            trigger: capsule.trigger,
            essence: capsule.essence,
            sal: 0,
          }));
        const cands = semantic.slice(0, 16);
        if (cands.length >= 1) {
          const rr = await rerankFieldCandidates({
            provider: opts.getProvider() ?? null,
            mode,
            query,
            candidates: cands,
          });
          if (rr.usedModel) preferOrder = rr.ids;
        }
      }
      const served = memoryRetrievalService.serve(store, query, retrievalCandidates, {
        tokenBudget: READ_TOKEN_BUDGET,
        serveIntent,
        projectRoot: ctx.root,
        sessionId: ctx.runId,
        activation: { route: activationRoute },
        throughBand: ["B0", "B1", "B2", "B3", "E"].includes(String(args.throughBand))
          ? String(args.throughBand) as import("../kernel/contracts").ThroughBand
          : undefined,
        preferOrder,
        depthHint:
          Number.isInteger(depthArg) && depthArg >= 0 && depthArg <= 5 ? depthArg : undefined,
        maxLayerCap: (() => {
          const cfg = loadConfig(ctx.root);
          // 2.4: caps apply in live mode only; shadow/off serve stock depth.
          if (normalizeReceiverPeelMode(cfg) !== "live") return undefined;
          // A drifted or incomplete profile is diagnostic only. Read at stock depth until recalibrated.
          const lookup = findReceiverProfileForRuntime(serveFingerprintInputs(cfg));
          // A per-run override may use a different receiver than the saved project defaults.
          if (ctx.getReceiverFingerprint && ctx.getReceiverFingerprint() !== lookup.fingerprintId) return undefined;
          return maxLayerCapFromProfile(lookup.servableProfile, serveIntent);
        })(),
      });
      const field = served.field;
      // The path in force is printed, not implied: which capsules the task's own
      // declared keys activated, which fired an anti-trigger, which stayed below
      // the cap — and that memory_map/memory_open still reach all of them.
      const activationLine = renderActivationReceipt(activationRoute.receipt);
      // Balancing and starvation, on the same receipt the router produced: when
      // the tie-break decided the order, this line SAYS so instead of letting a
      // balanced choice read as a pure relevance choice.
      const balanceLine = renderActivationBalance(activationRoute.receipt);
      const memoryCoverage = memoryCoverageFrom(
        activationRoute.receipt,
        field.served.map((node) => node.id),
      );
      const coverageLine = renderMemoryCoverage(memoryCoverage);
      const approvedInStore = store.all().filter((capsule) => capsuleStatus(capsule) === "approved").length;
      return {
        ok: true,
        output:
          `semantic coverage: ${semanticCoverage}\n` +
          `${semanticCounts}\n` +
          (retrieveStage ? `${retrieveStage}\n` : "") +
          `${activationLine}\n` +
          (balanceLine ? `${balanceLine}\n` : "") +
          `${coverageLine}\n` +
          `reachability: ${activationRoute.receipt.indexCapsules} approved capsule(s) routed · ` +
          `${field.served.length} served on the ${field.activation?.mode ?? "ranked"} path · ` +
          "memory_map lists every approved capsule and memory_open <id> opens any of them, activated or not.\n" +
          (field.text || "no relevant memory found"),
        data: {
          served: field.served,
          serveIntent: field.serveIntent,
          semanticCoverage,
          semantic: served.receipt.semantic,
          activation: activationRoute.receipt,
          activationMode: activationMode,
          memoryCoverage,
          activationExcludedIds: activationRoute.excludedIds.slice(),
          activationBalance: activationRoute.receipt.balance,
          approvedCapsules: approvedInStore,
          retrievalReceipt: served.receipt,
        },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_archive",
    description:
      "Fetch Archive (A) lineage for a capsule — source refs, discarded spans, compile trace, " +
      "approvals, prior versions. NEVER part of default spark/perform serve.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "capsule id" } },
      required: ["id"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const id = str(args.id);
      if (!store.get(id)) return { ok: false, output: "", error: `unknown capsule ${id}` };
      const roots = isMerged(store)
        ? [store.project.root, store.global.root]
        : [ctx.root];
      let text = "";
      for (const root of roots) {
        text = serveArchive(root, id);
        if (text) break;
      }
      return {
        ok: true,
        output: text || `no archive lineage yet for ${id}`,
        data: { id },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_scar",
    description:
      "Add a Scar line to a pending capsule, or create a pending revision of an approved capsule, from a real failure or lesson in this run. " +
      "The active approved version is never rewritten in place. Do not invent scars from books — only lived outcomes.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        scar: { type: "string", description: "one failure/recovery line" },
      },
      required: ["id", "scar"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const id = str(args.id);
      const scar = str(args.scar);
      const target = store.get(id);
      if (!target) return { ok: false, output: "", error: `unknown capsule ${id}` };
      if (capsuleStatus(target) === "approved") {
        const decision = await ctx.approval({
          tool: "memory_scar",
          args: { id, scar },
          summary: `append lived Scar to approved capsule "${target.title}"`,
          reason:
            "This changes active memory and may affect future projects if the capsule is global. " +
            "Confirm only when the failure and recovery were actually observed.",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "approved-memory Scar update denied" };
        }
      }
      const updated = store.appendScar(id, scar);
      if (!updated) return { ok: false, output: "", error: `Scar update failed for ${id}` };
      return {
        ok: true,
        output: updated.id === id
          ? `Scar appended to pending capsule ${id}; reconstruction approval remains required.`
          : `Created pending Scar revision ${updated.id} of approved capsule ${id}; the approved original remains active until the revision is reconstruction-tested.`,
        data: { id: updated.id, revisionOf: updated.revisionOf },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_update",
    description:
      "Edit an existing capsule (project or global) by id. Patch any of: title, trigger, essence, " +
      "procedure, experience, exemplars, evidence, kind, capsuleHint. Use when the user asks to revise memory, " +
      "or when SETUP baseline work needs capsule cleanup. Prefer small precise patches.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        trigger: { type: "string" },
        essence: { type: "string" },
        procedure: { type: "string" },
        experience: { type: "string" },
        exemplars: {
          type: "string",
          description:
            "Exemplars — worked instances a weak/novice receiver is served and a strong one is not. " +
            "Pass an empty string to clear them.",
        },
        evidence: { type: "string" },
        kind: {
          type: "string",
          enum: ["skill", "memory", "concept", "experience", "failure"],
        },
        capsuleHint: {
          type: "string",
          enum: ["macro", "micro", "scar", "preference", "fact"],
        },
      },
      required: ["id"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const id = str(args.id);
      const target = store.get(id);
      if (!target) return { ok: false, output: "", error: `unknown capsule ${id}` };
      const patch: Record<string, string> = {};
      for (const k of [
        "title",
        "trigger",
        "essence",
        "procedure",
        "experience",
        "exemplars",
        "evidence",
        "kind",
        "capsuleHint",
      ] as const) {
        if (args[k] !== undefined && args[k] !== null) patch[k] = str(args[k]);
      }
      if (Object.keys(patch).length === 0) {
        return { ok: false, output: "", error: "no fields to update" };
      }
      if (patch.evidence !== undefined) {
        patch.evidence = durableProvenance({ evidence: patch.evidence });
      }
      if (capsuleStatus(target) === "approved") {
        const decision = await ctx.approval({
          tool: "memory_update",
          args: { id, fields: Object.keys(patch) },
          summary: `edit approved capsule "${target.title}"`,
          reason:
            "This changes active capsule guidance. Post-run learning should normally create a pending amendment; " +
            "approve a direct edit only when the user explicitly requested it.",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "approved-memory update denied" };
        }
      }
      const updated = store.update(id, patch as Parameters<typeof store.update>[1], ctx.runId);
      if (!updated) return { ok: false, output: "", error: "update failed for " + id };
      const review = assessCapsuleApprovalClaims(ctx.root, updated);
      return {
        ok: true,
        output: (updated.id === id
          ? `updated ${capsuleStatus(updated)} capsule ${id}: ${Object.keys(patch).join(", ")}`
          : `created pending revision ${updated.id} of approved capsule ${id}: ${Object.keys(patch).join(", ")}`) +
          (review.ok ? "" : "\nA verification claim still conflicts with a user correction. Correct the affected claim with evidence or withdraw it before approval."),
        data: { id: updated.id, status: capsuleStatus(updated), revisionOf: updated.revisionOf, fields: Object.keys(patch),
          ...(review.ok ? {} : { approvalBlocked: true, qualityIssues: review.qualityIssues }) },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_delete",
    description:
      "Permanently delete a capsule by id from project or global memory. Irreversible. " +
      "Pass scope when you know which store holds it (global vs project) so the other is not touched.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description:
            "Which store to delete from. Prefer explicit scope; omit only if the id is unique across both.",
        },
        confirm: {
          type: "boolean",
          description: "must be true to delete",
        },
      },
      required: ["id", "confirm"],
    },
    handler: async (args): Promise<ToolResult> => {
      const id = str(args.id);
      if (args.confirm !== true) {
        return { ok: false, output: "", error: "confirm:true required to delete" };
      }
      const scopeRaw = String(args.scope ?? "")
        .toLowerCase()
        .trim();
      const scope: MemoryScope | undefined =
        scopeRaw === "global" || scopeRaw === "project"
          ? (scopeRaw as MemoryScope)
          : undefined;
      if (isMerged(store)) {
        const resolved = scope ?? store.scopeOf(id);
        if (!resolved) {
          return { ok: false, output: "", error: `unknown capsule ${id}` };
        }
        if (scope === "project" && !store.project.get(id)) {
          return {
            ok: false,
            output: "",
            error: `capsule ${id} is not in project memory`,
          };
        }
        if (scope === "global" && !store.global.get(id)) {
          return {
            ok: false,
            output: "",
            error: `capsule ${id} is not in global memory`,
          };
        }
        const ok = store.delete(id, resolved);
        if (!ok) return { ok: false, output: "", error: `delete failed for ${id}` };
        return {
          ok: true,
          output: `deleted ${resolved} capsule ${id}`,
          data: { id, scope: resolved },
        };
      }
      if (!store.get(id)) return { ok: false, output: "", error: `unknown capsule ${id}` };
      const ok = store.delete(id);
      if (!ok) return { ok: false, output: "", error: `delete failed for ${id}` };
      return { ok: true, output: `deleted capsule ${id}`, data: { id } };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_propose",
    description:
      "Save a source-grounded ingest proposal under .clasp/unpacked. Build one global source map/evidence ledger, " +
      "For current ingest runs, finalize the durable ingest notebook first; its synthesis is the authoritative source contract. " +
      "draft at natural semantic boundaries, and validate through a fresh capsule-only receiver plus separate semantic judge. " +
      "Good bands remain stable; only named deficiencies are repaired. Large sources scale horizontally through linked " +
      "spine/depth/micro coalitions when shared context actually requires them—never through target counts or rigid band sizes. " +
      "Pass capabilityFamilies when present and identify each depth slice with coversFamilies + sliceIdentity. " +
      "Derived control models → Exact kind=inference; " +
      "verbatim source formulas → formula + citation. Optional graph: constrains|implements|specializes. " +
      "Include decisionRecord [{decision,subject,reason}] for GRASP keep/reject notes. " +
      "Promote via UI or memory_promote.",
    parameters: {
      type: "object",
      properties: {
        sourceHandle: {
          type: "string",
          description:
            "Opaque ingest:// handle returned by ingest (required). memory_propose refuses invented sourceMaps without a retained handle.",
        },
        sourceLabel: { type: "string" },
        sourceHash: {
          type: "string",
          description: "Optional alias for sourceHandle lookup; retained ingest hash wins.",
        },
        goal: { type: "string" },
        sourceContract: {
          type: "string",
          description: "Source-grounded intended meaning, procedures, constraints, exceptions, and relationships used by the semantic reconstruction judge",
        },
        sourceMap: {
          type: "object",
          description:
            "Optional additional citations merged onto the retained ingest sourceMap. Cannot replace ingest — a resolvable sourceHandle is required.",
          properties: {
            evidence: {
              type: "array",
              description: "Source evidence ledger entries",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  section: { type: "string" },
                  excerpt: { type: "string" },
                  sourceRef: { type: "string" },
                },
                required: ["id", "section", "excerpt"],
              },
            },
            edges: {
              type: "array",
              description: "Typed B0/B1/B2/B3/E band relations; may be empty",
              items: {
                type: "object",
                properties: {
                  from: { type: "string", enum: BAND_IDS },
                  to: { type: "string", enum: BAND_IDS },
                  relation: { type: "string", enum: BAND_RELATIONS },
                  statement: { type: "string" },
                },
                required: ["from", "to", "relation", "statement"],
              },
            },
          },
        },
        capabilityFamilies: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional source-derived facets for retrieval and coalition review; they do not imply a capsule quota or one-card-per-facet mapping",
        },
        kept: {
          type: "array",
          items: CAPSULE_DRAFT_SCHEMA,
          description:
            "array of {kind,title,trigger,essence,procedure?,experience?,b2?,b3?,evidence?,exactAtoms?,bandEdges?,relatedIds?,coversFamilies?,sliceIdentity?,replacesTitle?,graph?,capsuleHint?,role?,sourceSchema?,alwaysServe?}. Use replacesTitle only to explicitly replace one deficient card in the same source proposal; matching titles alone never merge. alwaysServe:true opts a card into the always-served shared set (served on every task regardless of trigger-key match; own cap, never counted against the relevance cap) — standing context only, never inferred.",
        },
        discarded: {
          type: "array",
          items: { type: "object", properties: { summary: { type: "string" }, reason: { type: "string" } }, required: ["summary", "reason"] },
          description: "array of {summary, reason} — reason required (non-empty)",
        },
        decisionRecord: {
          type: "array",
          items: { type: "object", properties: { decision: { type: "string", enum: ["keep", "reject", "defer"] }, subject: { type: "string" }, reason: { type: "string" } }, required: ["decision", "subject", "reason"] },
          description:
            "GRASP decision_record: array of {decision: keep|reject|defer, subject, reason}",
        },
        decision_record: {
          type: "array",
          items: { type: "object", properties: { decision: { type: "string", enum: ["keep", "reject", "defer"] }, subject: { type: "string" }, reason: { type: "string" } }, required: ["decision", "subject", "reason"] },
          description: "alias for decisionRecord",
        },
        multiDepth: {
          type: "boolean",
          description:
            "DEFAULT ON; pass false to disable. Mechanical multi-depth drafting (mechanisms 3+5) over the " +
            "retained source evidence: each kept draft's MISSING bands (B0/B1/B2/B3/E) are filled from the " +
            "caller-supplied source and model-authored bands are never overwritten. Gate refusals (e.g. an E " +
            "draft with no span anchor) and the per-chunk type-expert routing / coverage heatmap are reported " +
            "in the result receipt.",
        },
      },
      required: ["kept"],
    },
    semantics: {
      purpose: "Create pending, reconstruction-tested capsule revisions from the finalized current-run ingest notebook; approval remains a separate user action.",
      prerequisites: ["current-run ingest sourceHandle", "finalized notebook coverage", "source-grounded B0/B1/B2/B3/E content and relationships"],
      authority: ["read", "persistent-memory"],
      evidenceType: ["semantic-audit", "source"],
      sideEffects: ["persistent-memory"],
      resultShape: "pending proposal receipt with kept/discarded decisions, reconstruction deficiencies or acceptance, proposal IDs, and stable evidenceRef",
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const keptRaw = Array.isArray(args.kept) ? args.kept : [];
      const discardedRaw = Array.isArray(args.discarded) ? args.discarded : [];
      const decisionRaw = Array.isArray(args.decisionRecord)
        ? args.decisionRecord
        : Array.isArray(args.decision_record)
          ? args.decision_record
          : [];
      const kept = keptRaw.map((k) => {
        const o = (k && typeof k === "object" ? k : {}) as Record<string, unknown>;
        const role =
          o.role === "spine" || o.role === "depth" || o.role === "claim" || o.role === "micro"
            ? (o.role as CapsuleRole)
            : undefined;
        return {
          kind: (KINDS.includes(o.kind as CapsuleKind) ? o.kind : "memory") as CapsuleKind,
          title: str(o.title),
          trigger: str(o.trigger),
          essence: str(o.essence),
          procedure: str(o.procedure) || undefined,
          experience: str(o.experience) || undefined,
          evidence: str(o.evidence) || undefined,
          capsuleHint: str(o.capsuleHint) || undefined,
          role,
          sourceSchema: str(o.sourceSchema) || undefined,
          b2: o.b2,
          b3: o.b3,
          exactAtoms: o.exactAtoms,
          relatedIds: Array.isArray(o.relatedIds)
            ? o.relatedIds.map((x) => String(x)).filter(Boolean)
            : undefined,
          coversFamilies: Array.isArray(o.coversFamilies)
            ? o.coversFamilies.map((x) => String(x)).filter(Boolean)
            : undefined,
          sliceIdentity: str(o.sliceIdentity) || undefined,
          replacesTitle: str(o.replacesTitle) || undefined,
          graph:
            o.graph && typeof o.graph === "object"
              ? (o.graph as Record<string, unknown>)
              : undefined,
          embodimentRequired: o.embodimentRequired === true,
          alwaysServe: o.alwaysServe === true,
          decisionNotes: str(o.decisionNotes) || undefined,
          bandEdges: Array.isArray(o.bandEdges) ? o.bandEdges as CapsuleBandEdge[] : undefined,
          reconstructionReceipt: undefined as Capsule["reconstructionReceipt"],
        };
      }).filter((k) => k.title && k.trigger && k.essence);

      if (!kept.length) {
        return { ok: false, output: "", error: "kept is empty — nothing to propose" };
      }

      const requestedSourceHandle = str(args.sourceHandle) || str(args.sourceHash);
      const sourceHandle = resolveCurrentRunSourceHandle(
        ctx.root,
        ctx.runId,
        requestedSourceHandle,
      );
      if (!sourceHandle) {
        return {
          ok: false,
          output: "",
          error:
            "no current-run ingest sourceHandle is available. Run ingest first in this session, then call memory_propose with the returned sourceHandle (ingest://…). Old project/session source maps and model-supplied sourceMap data are not imported implicitly.",
        };
      }
      // Handle is the source of truth — never trust model-invented hashes/labels.
      const sourceLabel = sourceHandle.sourceLabel || "ingested source";
      let sourceHash = sourceHandle.sourceHash || "";
      const ingestNotebook = readIngestNotebook(ctx.root, ctx.runId, sourceHash);
      const matchingNotebook = ingestNotebook?.sourceHash === sourceHash ? ingestNotebook : undefined;
      if (matchingNotebook && (!matchingNotebook.finalizedAt || !matchingNotebook.synthesis)) {
        return {
          ok: false,
          output: "",
          error:
            "the retained ingest notebook is not finalized. Continue sequential coverage; each pack is researched automatically when possible. If the notebook reports manual research required, repair it with ingest_note, then finalize before proposing capsules.",
          data: { reconstructionValidated: false, notebook: notebookReceipt(matchingNotebook) },
        };
      }
      const goal = str(args.goal) || matchingNotebook?.goal || undefined;
      let sourceContract = str(args.sourceContract);
      const suppliedSourceMap = normalizeCapsuleSourceMap(args.sourceMap);
      // Supplied map may add citations onto the retained handle only — never sole basis.
      const sourceMap = mergeCapsuleSourceMaps(sourceHandle.sourceMap, suppliedSourceMap);
      if (
        !sourceMap ||
        !Array.isArray(sourceMap.evidence) ||
        sourceMap.evidence.length === 0 ||
        !Array.isArray(sourceMap.edges)
      ) {
        return {
          ok: false,
          output: "",
          error:
            "retained sourceHandle has no evidence ledger. Re-run ingest for this source, then pass its sourceHandle.",
        };
      }
      const reconstructionProvider = ctx.ingestProvider ?? opts.getProvider?.() ?? null;
      if (!reconstructionProvider) {
        return {
          ok: false,
          output: "",
          error:
            "capsule-only reconstruction is unavailable because no receiver provider is configured; the proposal was not accepted as validated memory",
          data: { reconstructionValidated: false },
        };
      }
      // A model may not write the contract used to judge its own capsules.
      // The complete, source-grounded notebook wins whenever this is a current ingest run.
      if (matchingNotebook?.synthesis) sourceContract = matchingNotebook.synthesis;
      if (!sourceContract) {
        sourceContract = await deriveSourceContract({
          provider: reconstructionProvider,
          sourceMap,
          goal,
          reasoning: loadConfig(ctx.root).reasoning,
          signal: ctx.signal,
        });
        if (!sourceContract) {
          return { ok: false, output: "", error: "the isolated source-contract architect returned no usable contract" };
        }
      }

      // Prefer durable corpusHash from coverage so sequential packs merge into one proposal.
      try {
        const cov = readCoverageState(ctx.root);
        const corpus = String(cov?.corpusHash || "").trim();
        if (corpus.length >= 32) sourceHash = corpus;
      } catch {
        /* ignore */
      }

      // Mechanical sanitize before quality — evidence comes from the retained
      // handle only (title + real sha256). Model-authored evidence strings are
      // discarded so a fabricated hash cannot be laundered into memory.
      for (const k of kept) {
        k.evidence = durableProvenance({
          sourceLabel,
          sourceHash,
        });
        k.exactAtoms = sanitizeExactAtomsForStore(normalizeExactAtoms(k.exactAtoms));
      }

      const openForHash = findOpenFamilyProposal(ctx.root, {
        sourceHash: sourceHash || "unknown",
        sourceLabel,
      });
      // Mechanism 3+5 wiring: DEFAULT ON, `multiDepth: false` turns it off. The
      // caller-supplied source text on this path is the retained evidence ledger
      // (the handle the caller passed); each kept draft is filled band-by-band
      // below, and the receipt is appended to whatever result this call returns.
      // See the memory_write site for why the default is on rather than opt-in.
      const multiDepthOn = args.multiDepth !== false;
      const multiDepthSourceText = multiDepthOn
        ? sourceTextFromEvidence(sourceMap.evidence)
        : "";
      const multiDepthLines: string[] = [];
      const multiDepthItems: Array<Record<string, unknown>> = [];

      // Role and coalition shape are semantic claims from the isolated
      // architect/reconstruction cycle. Multiple coalitions, multiple spines,
      // or no spine can all be valid; mechanics must not rewrite those roles.

      // Partial accept: keep quality-ok drafts; steer surgical repair for the rest.
      const okKept: typeof kept = [];
      const failures: Array<{ title: string; errors: string[] }> = [];
      const brainMode = normalizeBrainJudgment(
        opts.getBrainJudgment?.() ?? loadConfig(ctx.root).brainJudgment ?? "off",
      );
      const brainOn = shouldBrainJudge(brainMode) && !!opts.getProvider?.();
      const reconstructionOn = true;
      let coverageIncomplete = false;
      let capabilityInventory: string[] = [];
      try {
        const cov = readCoverageState(ctx.root);
        coverageIncomplete = !!(cov && !cov.done);
        capabilityInventory = Array.isArray(cov?.carry?.capabilityFamilies)
          ? cov!.carry!.capabilityFamilies!.map(String).filter(Boolean)
          : [];
      } catch {
        /* ignore */
      }
      const capFamArg = Array.isArray(args.capabilityFamilies)
        ? args.capabilityFamilies.map((x) => String(x)).filter(Boolean)
        : [];
      if (capFamArg.length) {
        capabilityInventory = [...new Set([...capabilityInventory, ...capFamArg])];
      }
      if (matchingNotebook?.capabilityFamilies.length) {
        capabilityInventory = [...new Set([
          ...capabilityInventory,
          ...matchingNotebook.capabilityFamilies,
        ])];
      }
      for (const k of kept) {
        // Mechanism 3+5 wiring (opt-in) runs FIRST for this draft, so the filled
        // bands go through the SAME gates as model-authored bands: the retained-
        // evidence check below, then the capsule-only reconstruction probe (a receipt
        // that did not see the filled bands would be a stale proof), then quality.
        if (multiDepthOn && multiDepthSourceText) {
          const wired = wireMultiDepthDrafting({
            source: multiDepthSourceText,
            sourceRef: sourceLabel,
            present: {
              B0: !!k.trigger,
              B1: !!k.essence,
              B2: !!k.procedure,
              B3: !!k.experience,
              E: normalizeExactAtoms(k.exactAtoms).length > 0,
            },
          });
          if (wired.filled.B0) k.trigger = wired.filled.B0;
          if (wired.filled.B1) k.essence = wired.filled.B1;
          if (wired.filled.B2) k.procedure = wired.filled.B2;
          if (wired.filled.B3) k.experience = wired.filled.B3;
          if (wired.atoms?.length) k.exactAtoms = sanitizeExactAtomsForStore(wired.atoms);
          multiDepthLines.push(`[${k.title}] ${wired.receipt}`);
          multiDepthItems.push({ title: k.title, ...wired.data });
        }
        const ungrounded = ungroundedExactAtoms(
          normalizeExactAtoms(k.exactAtoms),
          sourceMap,
        );
        if (ungrounded.length) {
          failures.push({
            title: k.title,
            errors: ungrounded.slice(0, 12).map((atom) =>
              `[E] ${atom.kind} is not present in retained source evidence: ${atom.value.slice(0, 180)}`,
            ),
          });
          continue;
        }
        if (reconstructionOn) {
          const reconstructed = await assessAndRepairReconstruction({
            provider: reconstructionProvider,
            judgeProvider: ctx.ingestJudgeProvider || opts.getJudgeProvider?.() || undefined,
            sourceContract,
            sourceMap,
            reasoning: loadConfig(ctx.root).reasoning,
            signal: ctx.signal,
            draft: {
              title: k.title,
              kind: k.kind,
              role: k.role,
              sliceIdentity: k.sliceIdentity,
              coversFamilies: k.coversFamilies,
              relatedIds: k.relatedIds,
              graph: k.graph,
              trigger: k.trigger,
              essence: k.essence,
              procedure: k.procedure,
              experience: k.experience,
              evidence: k.evidence,
              b2: k.b2,
              b3: k.b3,
              exactAtoms: k.exactAtoms,
              edges: k.bandEdges,
            },
          });
          k.trigger = reconstructed.draft.trigger;
          k.essence = reconstructed.draft.essence;
          k.b2 = reconstructed.draft.b2;
          k.procedure = reconstructed.draft.procedure;
          k.b3 = reconstructed.draft.b3;
          k.experience = reconstructed.draft.experience;
          k.evidence = reconstructed.draft.evidence;
          k.exactAtoms = reconstructed.draft.exactAtoms;
          k.bandEdges = reconstructed.draft.edges;
          if (!reconstructed.ok) {
            failures.push({
              title: k.title,
              errors: [
                `[semantic reconstruction] ${reconstructed.detail}`,
                ...reconstructed.deficientBands.map((band) => `[${band}] receiver reconstruction needs repair`),
              ],
            });
            // Retain an editable pending candidate, never an acceptance
            // receipt. Promotion already requires every receiver to pass.
            k.reconstructionReceipt = undefined;
            okKept.push(k);
            continue;
          }
          k.reconstructionReceipt = makeReconstructionReceipt(reconstructed);
        }
        const schema = (k.sourceSchema || inferSourceSchema(k.kind)) as SourceSchema;
        let procedure = k.procedure || "";
        let b2 = normalizeB2(k.b2);
        let b3 = normalizeB3(k.b3);
        if (!b2 && procedure && !isCorruptEnactText(procedure)) {
          b2 = compileB2FromProse(procedure, schema, {
            embodimentRequired: k.embodimentRequired,
          });
        }
        if (b2 && (!procedure || isCorruptEnactText(procedure))) procedure = flattenB2(b2);
        if (b2) k.b2 = b2;
        if (procedure) k.procedure = procedure;
        let experience = k.experience || "";
        if (!b3 && experience) b3 = compileB3FromProse(experience, {
          spoilComplete: k.role === "spine" && schema === "narrative",
        });
        if (b3 && !experience) experience = flattenB3(b3);
        if (b3) k.b3 = b3;
        if (experience) k.experience = experience;
        k.sourceSchema = schema;
        const draft = {
          kind: k.kind,
          title: k.title,
          trigger: k.trigger,
          essence: k.essence,
          procedure,
          experience,
          evidence: k.evidence || "",
          role: k.role,
          sourceSchema: schema,
          b2: b2 || undefined,
          b3: b3 || undefined,
          exactAtoms: normalizeExactAtoms(k.exactAtoms),
          embodimentRequired: k.embodimentRequired,
        };
        const corpusPartTrust =
          coverageIncomplete &&
          (k.role === "depth" || k.role === "micro") &&
          (normalizeExactAtoms(k.exactAtoms).length > 0);
        let q = assessCapsuleQuality(draft, {
          allowScar: true,
          deferKeywordTaste: brainOn,
          corpusPartTrust,
          // Judged from the receipt, never asserted: a stub softens nothing (§4b), and an
          // ingest-origin capsule with a consistency-only receipt fails outright.
          reconstructionReceipt: k.reconstructionReceipt,
          ingestOrigin: true,
        });
        if (brainOn) {
          const taste = await judgeCapsuleTaste({
            provider: opts.getProvider?.() ?? null,
            mode: brainMode,
            essence: k.essence,
            cue: k.trigger,
            title: k.title,
            kind: k.kind,
          });
          if (taste.usedModel) {
            const TASTE = new Set([
              "lesson_broad_ban",
              "grasp_paraphrase",
              "grasp_not_actionable",
            ]);
            const tasteIssues = taste.issues.map((issue) => ({
              ...issue,
              severity: "warn" as const,
            }));
            const structural = q.issues.filter((i) => !TASTE.has(i.code));
            const merged = [...structural, ...tasteIssues];
            q = {
              ok: !merged.some((i) => i.severity === "error"),
              issues: merged,
            };
          }
        }
        const fatalQuality = q.issues.some((issue) => issue.severity === "error" && [
          "no_title", "no_cue", "no_grasp", "skill_no_enact", "b2_corrupt_object_string",
          "b2_corrupt_steps", "local_path_evidence", "exact_path_only", "honesty_contradicts_steering",
        ].includes(issue.code));
        if (q.ok || (reconstructionOn && !fatalQuality)) {
          okKept.push(k);
        } else {
          failures.push({
            title: k.title,
            errors: q.issues
              .filter((i) => i.severity === "error")
              .map((i) => (i.band ? `[${i.band}] ${i.message}` : i.message)),
          });
        }
      }

      const allFailures = failures;
      // The opt-in receipt is carried by whatever result this call returns. It is
      // empty string when the flag is off, so the flag-off result is byte-identical.
      const multiDepthReceiptText = !multiDepthOn
        ? ""
        : multiDepthSourceText
          ? `\nmulti-depth proposal receipt (opt-in):\n${multiDepthLines.join("\n")}`
          : "\nmulti-depth proposal receipt (opt-in): NOT RUN — the retained source ledger carries no excerpt text to draft from";
      const multiDepthResultData = multiDepthOn
        ? {
            sourceAvailable: !!multiDepthSourceText,
            sourceSpans: sourceMap.evidence.length,
            items: multiDepthItems,
            receipt: multiDepthReceiptText.trim(),
          }
        : undefined;
      const knownRedirects: string[] = [];
      const novelKept = okKept.filter((item) => {
        const hit = findSimilarMemoryCapsule(item, store.all());
        if (!hit) return true;
        knownRedirects.push(`already known as ${hit.other.id}`);
        return false;
      });
      if (knownRedirects.length) {
        okKept.length = 0;
        okKept.push(...novelKept);
      }

      if (!okKept.length) {
        if (knownRedirects.length && !allFailures.length) {
          return {
            ok: true,
            output: knownRedirects.join("\n") + multiDepthReceiptText,
            data: {
              kept: 0,
              redirected: knownRedirects.length,
              ...(multiDepthResultData ? { multiDepth: multiDepthResultData } : {}),
            },
          };
        }
        return {
          ok: false,
          output: "",
          error: formatSurgicalRepairGuidance({
            acceptedCount: openForHash?.kept.length ?? 0,
            proposalId: openForHash?.id,
            failures: allFailures,
          }),
          data: {
            qualityErrors: allFailures,
            partial: false,
            ...(multiDepthResultData ? { multiDepth: multiDepthResultData } : {}),
          },
        };
      }

      const discardedMapped = discardedRaw.map((d) => {
        const o = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
        return { summary: str(o.summary) || "(item)", reason: str(o.reason) };
      });
      const emptyDiscard = discardedMapped.find((d) => !d.reason.trim());
      if (emptyDiscard) {
        return {
          ok: false,
          output: "",
          error: `discarded requires non-empty reason (got empty for "${emptyDiscard.summary}")`,
        };
      }
      const decisionMapped = decisionRaw
        .map((d) => {
          const o = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
          return {
            decision: str(o.decision) || "keep",
            subject: str(o.subject) || str(o.title) || "(subject)",
            reason: str(o.reason),
          };
        })
        .filter((d) => d.reason.trim());

      const proposal = mergeKeptIntoOpenProposal(ctx.root, {
        sourceLabel: sourceLabel || "unknown",
        sourceHash: sourceHash || "unknown",
        goal,
        kept: okKept as import("../memory/proposals").ProposalKept[],
        discarded: discardedMapped,
        decisionRecord: decisionMapped.length ? decisionMapped : undefined,
      });
      proposal.sourceRunId = ctx.runId;
      saveProposal(ctx.root, proposal);
      let coalition: Awaited<ReturnType<typeof assessCoalitionReconstruction>>;
      try {
        coalition = await assessCoalitionReconstruction({
          provider: reconstructionProvider,
          judgeProvider: ctx.ingestJudgeProvider || opts.getJudgeProvider?.() || undefined,
          drafts: proposal.kept.map((item) => ({
            title: item.title,
            kind: item.kind,
            role: item.role,
            sliceIdentity: item.sliceIdentity,
            coversFamilies: item.coversFamilies,
            relatedIds: item.relatedIds,
            graph: item.graph,
            trigger: item.trigger,
            essence: item.essence,
            procedure: item.procedure,
            experience: item.experience,
            evidence: item.evidence,
            b2: item.b2,
            b3: item.b3,
            exactAtoms: item.exactAtoms,
            edges: item.bandEdges,
          })),
          sourceContract,
          sourceMap,
          reasoning: loadConfig(ctx.root).reasoning,
          signal: ctx.signal,
        });
      } catch (error) {
        coalition = {
          demonstrations: [],
          ok: false,
          missing: ["fresh coalition reconstruction unavailable"],
          deficientCapsules: [],
          rationale: error instanceof Error ? error.message : String(error),
        };
      }
      proposal.coalitionReceipt = {
        demonstrations: coalition.demonstrations,
        schemaVersion: 1,
        assessedAt: new Date().toISOString(),
        status: coalition.ok ? "validated" : "incomplete",
        rationale: coalition.rationale,
        missing: coalition.missing,
        deficientCapsules: coalition.deficientCapsules,
      };
      saveProposal(ctx.root, proposal);
      const missingProposalReceipts = proposal.kept
        .filter((item) => !item.reconstructionReceipt)
        .map((item) => item.title);
      const proposalValidated = coalition.ok && missingProposalReceipts.length === 0;
      if (!coalition.ok) {
        allFailures.push({
          title: "coalition-wide reconstruction",
          errors: [
            coalition.rationale,
            ...coalition.missing.map((item) => `[coalition] ${item}`),
            ...coalition.deficientCapsules.map((item) =>
              `[${item.bands.join(",") || "relation"}] ${item.title}: ${item.reason}`,
            ),
          ],
        });
      }
      if (missingProposalReceipts.length) {
        allFailures.push({
          title: "capsule-only reconstruction receipts",
          errors: missingProposalReceipts.map((title) =>
            `${title}: repair/re-propose this exact pending capsule before promotion`,
          ),
        });
      }
      try {
        const capFam = capabilityInventory.length ? capabilityInventory : undefined;
        noteDistilledCapsules(
          ctx.root,
          okKept.map((k) => ({
            title: k.title,
            role: k.role,
            capsuleHint: k.capsuleHint,
            trigger: k.trigger,
            coversFamilies: (k as { coversFamilies?: string[] }).coversFamilies,
          })),
          { capabilityFamilies: capFam },
        );
      } catch {
        /* carry additive */
      }
      const spines = proposal.kept.filter((k) => k.role === "spine").length;
      const depthNow = proposal.kept.filter(
        (k) => k.role === "depth" || k.role === "micro",
      ).length;
      // Counts and compression are diagnostic metadata only. Reconstruction
      // decides whether another capsule or band-edge repair is needed.

      if (!proposalValidated) {
        const guidance = formatSurgicalRepairGuidance({
          acceptedCount: proposal.kept.length,
          proposalId: proposal.id,
          failures: allFailures,
        });
        return {
          ok: true,
          output:
            `PARTIAL ACCEPT — proposal ${proposal.id} now has ${proposal.kept.length} kept` +
            ` (${okKept.length} newly accepted this call` +
            `${spines ? `, ${spines} spine` : ""}` +
            `${depthNow ? `, ${depthNow} depth` : ""}).` +
            `\n` +
            guidance +
            multiDepthReceiptText,
          data: {
            id: proposal.id,
            kept: proposal.kept.length,
            newlyAccepted: okKept.length,
            discarded: proposal.discarded.length,
            partial: true,
            reconstructionValidated: false,
            failures: allFailures,
            depthUnderYield: false,
            ...(matchingNotebook ? { notebook: notebookReceipt(matchingNotebook) } : {}),
            ...(multiDepthResultData ? { multiDepth: multiDepthResultData } : {}),
          },
        };
      }

      return {
        ok: true,
        output:
          `proposal ${proposal.id} saved (${proposal.kept.length} kept, ${proposal.discarded.length} discarded` +
          `${spines ? `, ${spines} spine` : ""}` +
          `${depthNow ? `, ${depthNow} depth` : ""}). Promote in MEMORY UI or call memory_promote.` +
          multiDepthReceiptText,
        data: {
          id: proposal.id,
          kept: proposal.kept.length,
          discarded: proposal.discarded.length,
          partial: false,
          reconstructionValidated: proposalValidated,
          depthUnderYield: false,
          ...(matchingNotebook ? { notebook: notebookReceipt(matchingNotebook) } : {}),
          ...(multiDepthResultData ? { multiDepth: multiDepthResultData } : {}),
        },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_promote",
    description:
      "Promote an open ingest proposal into pending capsules (still needs human approve to steer runs). " +
      "Links spine↔depth via graph.macroParent / microChildren. Writes A-plane discarded lineage. " +
      "When probeOnPromote is on in SETUP, runs a live R-probe with the configured AI provider.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "proposal id" } },
      required: ["id"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const target = isMerged(store) ? store.project : store;
      const result = promoteProposal(ctx.root, target, str(args.id));
      if (!result.ok) {
        return {
          ok: false,
          output: "",
          error: result.errors.join("; ") || "promote failed",
          data: { ...result },
        };
      }
      const wantProbe =
        opts.getProbeOnPromote?.() ?? !!loadConfig(ctx.root).probeOnPromote;
      if (wantProbe && result.ids.length) {
        const provider = opts.getProvider?.() ?? null;
        const probeErrors: string[] = [];
        for (const id of result.ids) {
          const cap = target.get(id);
          if (!cap) continue;
          const probe = await liveReconstructionProbe(
            provider ?? ({ name: "unconfigured" } as Provider),
            cap,
          );
          if (!probe.ok) {
            target.setStatus(id, "rejected");
            probeErrors.push(`${id}: ${probe.detail}`);
          }
        }
        if (probeErrors.length) {
          return {
            ok: false,
            output: "",
            error:
              "live R-probe failed — capsules rejected (not approved). Fix Cue/Grasp/Enact and re-propose.\n" +
              probeErrors.join("\n"),
            data: { ...result, probeErrors },
          };
        }
      }
      return {
        ok: true,
        output:
          `promoted ${result.ids.length} pending capsule(s): ${result.ids.join(", ")}` +
          (result.warnings.length ? `\nwarnings: ${result.warnings.join("; ")}` : "") +
          (result.coalesced?.length ? `\ncoalesced: ${result.coalesced.join("; ")}` : "") +
          (result.transfer?.length ? `\ntransfer: ${result.transfer.join("; ")}` : "") +
          (wantProbe ? "\nlive R-probe passed" : ""),
        data: { ...result },
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_reconcile",
    description:
      "Inspect or repair the merged project↔global capsule coalition graph. Resolves only " +
      "explicit/shared-hint/shared-source correlations, removes dangling structural wires, " +
      "and reports missing semantic band edges without inventing them. To resolve an ambiguous " +
      "pair explicitly, pass one projectId and one globalId; relation=related preserves existing parents.",
    parameters: {
      type: "object",
      properties: {
        apply: {
          type: "boolean",
          description: "false = inspect only; true/default = persist safe structural repairs",
        },
        projectId: {
          type: "string",
          description: "optional explicit project capsule endpoint; requires globalId and apply=true",
        },
        globalId: {
          type: "string",
          description: "optional explicit global capsule endpoint; requires projectId and apply=true",
        },
        relation: {
          type: "string",
          enum: ["auto", "related"],
          description:
            "auto forms a spine/depth parent coalition when valid; related makes a non-parent peer link",
        },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      if (!isMerged(store)) {
        return { ok: false, output: "", error: "global memory layer not available in this session" };
      }
      const projectId = str(args.projectId);
      const globalId = str(args.globalId);
      if (!!projectId !== !!globalId) {
        return {
          ok: false,
          output: "",
          error: "manual reconciliation requires both projectId and globalId",
        };
      }
      const manual = !!projectId && !!globalId;
      const apply = args.apply !== false;
      if (manual && !apply) {
        return {
          ok: false,
          output: "",
          error: "manual project/global linking requires apply=true",
        };
      }
      if (apply) {
        const decision = await ctx.approval({
          tool: "memory_reconcile",
          args: manual
            ? { apply: true, projectId, globalId, relation: str(args.relation) || "auto" }
            : { apply: true },
          summary: manual
            ? `link project capsule ${projectId} to global capsule ${globalId}`
            : "repair project/global capsule coalition and holographic links",
          reason: manual
            ? "This persists the explicit wire on the project capsule and projects the reciprocal global link only in the merged view."
            : "This persists safe graph cleanup in CLASP memory. Ambiguous parents and missing semantic relations remain unresolved.",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "capsule link reconciliation denied" };
        }
      }
      if (manual) {
        const result = store.linkProjectGlobal(
          projectId,
          globalId,
          str(args.relation) === "related" ? "related" : "auto",
        );
        if (!result.ok) return { ok: false, output: "", error: result.error || "manual link failed" };
        return {
          ok: true,
          output:
            `linked project=${projectId} global=${globalId} as ${result.relation}; ` +
            "reciprocal global wire is merged-view only",
          data: result,
        };
      }
      const report = store.reconcileCoalitions({ apply });
      const semantic = report.issues.filter((issue) => issue.code === "missing-band-edge").length;
      const conflicts = report.issues.length - semantic;
      return {
        ok: true,
        output: [
          `${apply ? "reconciled" : "inspected"} project=${report.projectScanned} global=${report.globalScanned}`,
          `cross-scope=${report.linksResolved}; added=${report.linksAdded}; staleRemoved=${report.staleLinksRemoved}`,
          `invalidBandEdgesRemoved=${report.invalidBandEdgesRemoved}; conflicts=${conflicts}; semanticRepairsNeeded=${semantic}`,
        ].join("\n"),
        data: report,
      };
    },
    toolsets: ["memory"],
  });

  registry.register({
    name: "memory_to_global",
    description:
      "Copy an approved project capsule into ~/.clasp/memory.json so every project can " +
      "serve it. Use after you distilled a reusable ability from a large source and the " +
      "human approved it. Does not remove the project copy.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "approved project capsule id" } },
      required: ["id"],
    },
    handler: async (args): Promise<ToolResult> => {
      if (!isMerged(store)) {
        return {
          ok: false,
          output: "",
          error: "global memory layer not available in this session",
        };
      }
      const result = store.promoteToGlobal(str(args.id));
      if (!result.ok) {
        return { ok: false, output: "", error: result.error || "promote failed" };
      }
      return {
        ok: true,
        output: `copied to global memory as ${result.id} (~/.clasp/memory.sqlite)`,
        data: { id: result.id, scope: "global" },
      };
    },
    toolsets: ["memory"],
  });
}

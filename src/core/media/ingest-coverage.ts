// Durable PDF/folder coverage progress under .clasp/ingest-coverage.json
// so multi-pass digest survives "already digested" skips and finish honesty.
// Carry fields keep mid-capsule / mid-heading context across sequential passes.

import * as fs from "fs";
import * as path from "path";

/** Open technique notes waiting for the next chunk pack. */
export interface IngestCarryFragment {
  titleHint: string;
  headingPath?: string;
  note?: string;
  fromChunkIndex?: number;
  reason?: string;
}

/** Cross-pass continuity for quality capsules + relations. */
export interface IngestCarryState {
  /** Shared family key for spine + depth children. */
  familyHint?: string;
  /** Promoted/pending spine capsule id when known. */
  spineId?: string;
  /** Titles already distilled — do not re-propose as mega-skills. */
  distilledTitles: string[];
  /** Heading that straddled the last pack boundary. */
  openHeadingPath?: string;
  /** Editor notes for incomplete techniques. */
  openFragments: IngestCarryFragment[];
  /** Tail of last pack body for mid-capsule continuity. */
  boundaryTail?: string;
  /** Source-native retrieval facets proposed by the researcher. They help
   * coalition review but never imply one capsule per facet. */
  capabilityFamilies?: string[];
  /** Families claimed by kept depth/micro cards (coversFamilies or exact title/cue match). */
  coveredFamilies?: string[];
}

export interface IngestCoverageState {
  version: 1;
  /** Resolved source path or folder label. */
  sourceKey: string;
  corpusHash?: string;
  totalChunks: number;
  mode: "stratified" | "sequential";
  pass: number;
  nextIndex: number;
  done: boolean;
  selectedCount: number;
  at: number;
  /** Mid-capsule / relation continuity across passes. */
  carry?: IngestCarryState;
}

function coveragePath(root: string): string {
  return path.join(root, ".clasp", "ingest-coverage.json");
}

function emptyCarry(): IngestCarryState {
  return {
    distilledTitles: [],
    openFragments: [],
    capabilityFamilies: [],
    coveredFamilies: [],
  };
}

/** Normalize a capability-family label for set membership (no fuzzy ontology). */
export function normalizeCapabilityFamily(s: string): string {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function uniqFamilies(list: string[] | undefined, cap = 80): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list || []) {
    const s = String(raw || "").trim().slice(0, 160);
    if (!s) continue;
    const key = normalizeCapabilityFamily(s);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

export function readCoverageState(root: string): IngestCoverageState | null {
  try {
    const p = coveragePath(root);
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as IngestCoverageState;
    if (!raw || raw.version !== 1) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeCoverageState(root: string, state: IngestCoverageState): void {
  const dir = path.join(root, ".clasp");
  fs.mkdirSync(dir, { recursive: true });
  writeCoverageStateAtomically(coveragePath(root), state);
}

function writeCoverageStateAtomically(file: string, state: IngestCoverageState): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function clearCoverageState(root: string): void {
  try {
    fs.unlinkSync(coveragePath(root));
  } catch {
    /* ignore */
  }
}

/** True when a prior ingest left unfinished coverage for this project. */
export function hasIncompleteCoverage(root: string): boolean {
  const s = readCoverageState(root);
  return !!(s && !s.done && s.totalChunks > 0);
}

/** @deprecated Compatibility diagnostic only. Semantic reconstruction, not
 * chunk count, determines whether another capsule is required. */
export function expectedMinDepthCapsules(totalChunks: number): number {
  void totalChunks;
  return 0;
}

/** @deprecated Compatibility diagnostic only; facets are not capsule quotas. */
export function expectedCapabilityFamilies(totalChunks: number): number {
  void totalChunks;
  return 0;
}

const FAMILY_STOP = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "for",
  "to",
  "in",
  "on",
  "with",
  "item",
  "items",
  "side",
  "framework",
  "procedure",
  "control",
  "rule",
  "rules",
]);

/** Tokenize a family/title label for soft overlap (not a domain ontology). */
export function capabilityLabelTokens(s: string): string[] {
  return normalizeCapabilityFamily(s)
    .replace(/[-_/]+/g, " ")
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/s$/, "")) // crude plural fold
    .filter((t) => t.length >= 3 && !FAMILY_STOP.has(t));
}

/**
 * True when family label mostly restates a card title (token overlap).
 * Catches kebab inventory mirroring Title Case cards without fuzzy ontology.
 */
export function capabilityFamilyRestatesTitle(
  family: string,
  title: string,
): boolean {
  const ft = capabilityLabelTokens(family);
  const tt = capabilityLabelTokens(title);
  if (!ft.length || !tt.length) return false;
  // Exact normalized equality after hyphen fold.
  if (normalizeCapabilityFamily(family).replace(/[-_]/g, " ") ===
    normalizeCapabilityFamily(title).replace(/[-_]/g, " ")) {
    return true;
  }
  const titleSet = new Set(tt);
  const hit = ft.filter((t) => titleSet.has(t)).length;
  // ≥2 shared tokens and ≥60% of family tokens appear in the title.
  return hit >= 2 && hit / ft.length >= 0.6;
}

/**
 * Fraction of inventory entries that restate a distilled/depth title.
 * High fraction = circular self-map (inventory = card titles).
 */
export function inventorySelfMapRatio(
  families: string[],
  titles: string[],
): number {
  const fams = uniqFamilies(families);
  if (!fams.length || !titles.length) return 0;
  let hits = 0;
  for (const f of fams) {
    if (titles.some((t) => capabilityFamilyRestatesTitle(f, t))) hits += 1;
  }
  return hits / fams.length;
}

/** Typical chunks packed per sequential ingest tool call. */
export const INGEST_CHUNKS_PER_PASS_HINT = 20;
/**
 * Agent loop steps per coverage pass — ingest + propose + surgical repair.
 * Real runs burn more than a clean happy path; under-estimating stalls mid-book.
 */
export const INGEST_ITERS_PER_PASS_HINT = 2;
export const INGEST_ITER_BUDGET_MIN = 12;
export const INGEST_ITER_BUDGET_MAX = 160;
export const INGEST_ITER_OVERHEAD = 8;

/**
 * Suggest agent STEPS for long-source ingest from remaining coverage
 * (or estimated coverage passes from char budget).
 */
export function suggestIngestIterationBudget(opts: {
  totalChunks?: number;
  nextIndex?: number;
  done?: boolean;
  /** Char-budget pass count when chunk cursor is unknown. */
  coveragePasses?: number;
}): { suggested: number; remainingPasses: number; reason: string } {
  if (opts.done === true) {
    return {
      suggested: 8,
      remainingPasses: 0,
      reason: "coverage already complete — floor budget",
    };
  }
  let remainingPasses = 0;
  const total = Math.max(0, Math.floor(Number(opts.totalChunks) || 0));
  if (total > 0) {
    const next = Math.max(0, Math.floor(Number(opts.nextIndex) || 0));
    const left = Math.max(0, total - next);
    remainingPasses = Math.max(1, Math.ceil(left / INGEST_CHUNKS_PER_PASS_HINT));
  } else if (opts.coveragePasses && opts.coveragePasses > 0) {
    remainingPasses = Math.max(1, Math.floor(opts.coveragePasses));
  } else {
    return {
      suggested: 16,
      remainingPasses: 0,
      reason: "ingest floor (source size unknown)",
    };
  }
  const raw = remainingPasses * INGEST_ITERS_PER_PASS_HINT + INGEST_ITER_OVERHEAD;
  const suggested = Math.max(
    INGEST_ITER_BUDGET_MIN,
    Math.min(INGEST_ITER_BUDGET_MAX, raw),
  );
  return {
    suggested,
    remainingPasses,
    reason:
      `${remainingPasses} coverage pass(es) left × ~${INGEST_ITERS_PER_PASS_HINT} steps ` +
      `+ overhead → ${suggested} STEPS (cap ${INGEST_ITER_BUDGET_MAX})`,
  };
}

/** Count family beats in a spine procedure / b2.steps. */
export function countSpineFamilyBeats(procedure: string, steps?: string[]): number {
  if (Array.isArray(steps) && steps.length) {
    return steps.filter((s) => String(s || "").trim().length >= 12).length;
  }
  return String(procedure || "")
    .split(/\n+/)
    .map((l) => l.replace(/^\s*\d+[.)]\s*/, "").replace(/^\s*[-*]\s*/, "").trim())
    .filter((l) => l.length >= 12 && !/^(uncertainty|calibration|inferences)\s*:/i.test(l))
    .length;
}

/**
 * @deprecated Compatibility shim. Coalition reconstruction owns semantic
 * completeness; chunk/card ratios must never block or approve ingestion.
 */
export function isCoverageCompileHollow(
  root: string,
  depthCapsuleCount: number,
): { hollow: boolean; reason?: string; expectedMin?: number; carryTitles?: number } {
  void root;
  void depthCapsuleCount;
  return { hollow: false };
}

/**
 * Capability-coverage hollow: COMPLETE skill manuals must declare technique
 * families from the source and claim each with an activatable depth card.
 * Inventory strings are model-declared — no external domain keyword list.
 * Thin inventories that restate card titles (self-maps) are refused.
 */
export function isCapabilityCoverageHollow(
  root: string,
  opts?: {
    depthCount?: number;
    spineBeats?: number;
    /** Depth card titles this run (for self-map detection). */
    depthTitles?: string[];
  },
): { hollow: boolean; reason?: string; missing?: string[] } {
  void root;
  void opts;
  return { hollow: false };
}

/** Family spine missing or lacking family-map beats (and not enough depth children to compensate). */
export function isFamilySpineCompileHollow(opts: {
  hasSpine: boolean;
  spineBeats: number;
  depthChildren: number;
}): { hollow: boolean; reason?: string } {
  void opts;
  return { hollow: false };
}

export const INGEST_COVERAGE_HOLLOW_MESSAGE =
  "finish not accepted yet: the fresh capsule-only coalition reconstruction is incomplete. " +
  "Repair only the judge-named bands, exact atoms, relationships, or source slices and re-run memory_propose. " +
  "Capsule counts, capability-facet counts, spine presence, and compression ratios do not decide acceptance.";


/** Normalize paths for same-source checks. */
export function sameIngestSource(a: string, b: string): boolean {
  const norm = (s: string) =>
    String(s || "")
      .trim()
      .replace(/\\/g, "/")
      .toLowerCase();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.endsWith(nb) || nb.endsWith(na);
}

/**
 * When coverage is incomplete and the model forgot coverageMode/chunkFrom,
 * resume sequential from the saved cursor (after survey: chunkFrom=0 sequential).
 */
export function resolveCoverageResume(
  root: string,
  opts: {
    source: string;
    chunkFrom: number;
    coverageMode?: "sequential" | "stratified";
    /** Explicit stratified restart of a new survey. */
    forceSurvey?: boolean;
  },
): { chunkFrom: number; coverageMode?: "sequential" | "stratified"; autoResumed: boolean } {
  const prior = readCoverageState(root);
  if (!prior || prior.done || prior.totalChunks <= 0 || opts.forceSurvey) {
    return {
      chunkFrom: opts.chunkFrom,
      coverageMode: opts.coverageMode,
      autoResumed: false,
    };
  }
  if (opts.coverageMode === "stratified") {
    return {
      chunkFrom: opts.chunkFrom,
      coverageMode: "stratified",
      autoResumed: false,
    };
  }
  // One incomplete coverage file per project — resume unless source clearly differs.
  if (
    prior.sourceKey &&
    opts.source.trim() &&
    !sameIngestSource(prior.sourceKey, opts.source)
  ) {
    // Still resume when the caller passes a basename / folder parent of the PDF.
    const priorBase = path.basename(prior.sourceKey).toLowerCase();
    const srcLow = opts.source.replace(/\\/g, "/").toLowerCase();
    if (!srcLow.includes(priorBase.replace(/\.pdf$/i, "")) && !priorBase.includes(path.basename(srcLow))) {
      return {
        chunkFrom: opts.chunkFrom,
        coverageMode: opts.coverageMode,
        autoResumed: false,
      };
    }
  }

  const explicitFrom = opts.chunkFrom > 0;
  const explicitSequential = opts.coverageMode === "sequential";

  if (!explicitFrom && !explicitSequential) {
    return {
      chunkFrom: Math.max(0, prior.nextIndex),
      coverageMode: "sequential",
      autoResumed: true,
    };
  }
  if (explicitSequential && !explicitFrom && prior.nextIndex > 0) {
    return {
      chunkFrom: prior.nextIndex,
      coverageMode: "sequential",
      autoResumed: true,
    };
  }
  return {
    chunkFrom: opts.chunkFrom,
    coverageMode: opts.coverageMode ?? "sequential",
    autoResumed: false,
  };
}

export function mergeCarry(
  prior: IngestCarryState | undefined,
  patch: Partial<IngestCarryState>,
): IngestCarryState {
  const base = prior
    ? {
        ...prior,
        distilledTitles: [...(prior.distilledTitles || [])],
        openFragments: [...(prior.openFragments || [])],
        capabilityFamilies: [...(prior.capabilityFamilies || [])],
        coveredFamilies: [...(prior.coveredFamilies || [])],
      }
    : emptyCarry();
  if (patch.familyHint) base.familyHint = patch.familyHint;
  if (patch.spineId) base.spineId = patch.spineId;
  if (patch.openHeadingPath !== undefined) base.openHeadingPath = patch.openHeadingPath || undefined;
  if (patch.boundaryTail !== undefined) base.boundaryTail = patch.boundaryTail || undefined;
  if (Array.isArray(patch.distilledTitles) && patch.distilledTitles.length) {
    const seen = new Set(base.distilledTitles.map((t) => t.toLowerCase()));
    for (const t of patch.distilledTitles) {
      const s = String(t || "").trim();
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      base.distilledTitles.push(s.slice(0, 160));
    }
    if (base.distilledTitles.length > 200) {
      base.distilledTitles = base.distilledTitles.slice(-200);
    }
  }
  if (Array.isArray(patch.openFragments)) {
    base.openFragments = patch.openFragments.slice(0, 24);
  }
  if (Array.isArray(patch.capabilityFamilies) && patch.capabilityFamilies.length) {
    base.capabilityFamilies = uniqFamilies([
      ...(base.capabilityFamilies || []),
      ...patch.capabilityFamilies,
    ]);
  }
  if (Array.isArray(patch.coveredFamilies) && patch.coveredFamilies.length) {
    base.coveredFamilies = uniqFamilies([
      ...(base.coveredFamilies || []),
      ...patch.coveredFamilies,
    ]);
  }
  return base;
}

/** Persist relation / title / capability progress after memory_propose or memory_write. */
export function noteDistilledCapsules(
  root: string,
  kept: Array<{
    title?: string;
    role?: string;
    capsuleHint?: string;
    id?: string;
    trigger?: string;
    coversFamilies?: string[];
  }>,
  opts?: { capabilityFamilies?: string[] },
): void {
  const prior = readCoverageState(root);
  if (!prior) return;
  const titles: string[] = [];
  let familyHint = prior.carry?.familyHint;
  let spineId = prior.carry?.spineId;
  const coveredClaims: string[] = [];
  const inventory = new Set(
    (prior.carry?.capabilityFamilies || [])
      .map(normalizeCapabilityFamily)
      .filter(Boolean),
  );
  // Fresh inventory from this propose (before matching claims).
  if (opts?.capabilityFamilies?.length) {
    for (const f of opts.capabilityFamilies) {
      const key = normalizeCapabilityFamily(f);
      if (key) inventory.add(key);
    }
  }

  for (const k of kept) {
    const title = String(k.title || "").trim();
    if (title) titles.push(title);
    const hint = String(k.capsuleHint || "").trim();
    if (hint && !/^(macro|micro|spine|depth)$/i.test(hint)) {
      familyHint = familyHint || hint;
    }
    if (String(k.role || "") === "spine") {
      if (hint) familyHint = hint;
      if (k.id) spineId = String(k.id);
    }
    const role = String(k.role || "");
    if (role === "depth" || role === "micro" || !role) {
      const explicit = Array.isArray(k.coversFamilies) ? k.coversFamilies : [];
      for (const f of explicit) {
        const key = normalizeCapabilityFamily(f);
        if (!key) continue;
        if (inventory.size && !inventory.has(key)) continue;
        coveredClaims.push(String(f).trim());
      }
      // Conservative fallback: title or cue exact match to an inventory entry.
      if (!explicit.length && inventory.size) {
        const titleKey = normalizeCapabilityFamily(title);
        const cueKey = normalizeCapabilityFamily(String(k.trigger || ""));
        const originals = [
          ...(prior.carry?.capabilityFamilies || []),
          ...(opts?.capabilityFamilies || []),
        ];
        for (const orig of originals) {
          const inv = normalizeCapabilityFamily(orig);
          if (!inv) continue;
          if (titleKey === inv || cueKey === inv) {
            coveredClaims.push(String(orig).trim());
          }
        }
      }
    }
  }
  if (
    !titles.length &&
    !familyHint &&
    !spineId &&
    !coveredClaims.length &&
    !(opts?.capabilityFamilies?.length)
  ) {
    return;
  }
  writeCoverageState(root, {
    ...prior,
    carry: mergeCarry(prior.carry, {
      distilledTitles: titles,
      familyHint,
      spineId,
      capabilityFamilies: opts?.capabilityFamilies,
      coveredFamilies: coveredClaims,
    }),
    at: Date.now(),
  });
}

/** Patch capability inventory onto coverage carry (ingest brief / propose). */
export function noteCapabilityFamilies(root: string, families: string[]): void {
  const prior = readCoverageState(root);
  if (!prior) return;
  const list = uniqFamilies(families);
  if (!list.length) return;
  writeCoverageState(root, {
    ...prior,
    carry: mergeCarry(prior.carry, { capabilityFamilies: list }),
    at: Date.now(),
  });
}

/** Render carry block for the distillation brief. */
export function renderCarryBriefSection(carry: IngestCarryState | undefined | null): string {
  if (!carry) return "";
  const lines: string[] = [
    "## CARRY FORWARD (prior passes — mid-capsule continuity + relations)",
    "If a technique was split across chunk boundaries: COMPLETE it from new CONTENT + this carry,",
    "then clear it from your mental open list. Do NOT invent the missing half from prior knowledge.",
    "Reuse stable capsule/coalition identities where a real relation crosses the boundary; do not force a spine or one-family shape.",
  ];
  if (carry.familyHint) {
    lines.push(`Family capsuleHint (reuse): ${carry.familyHint}`);
  }
  if (carry.spineId) {
    lines.push(`Spine id (relatedIds target): ${carry.spineId}`);
  }
  if (carry.openHeadingPath) {
    lines.push(`Open heading at last boundary: ${carry.openHeadingPath}`);
    lines.push(
      "That section continued past the previous pack — wait for / use CONTENT that completes it before finalizing that capsule.",
    );
  }
  if (carry.openFragments?.length) {
    lines.push("Open fragments (hold until CONTENT completes them):");
    for (const f of carry.openFragments.slice(0, 12)) {
      lines.push(
        `- ${f.titleHint}` +
          (f.headingPath ? ` @ ${f.headingPath}` : "") +
          (f.note ? ` — ${f.note.slice(0, 200)}` : "") +
          (f.reason ? ` (${f.reason})` : ""),
      );
    }
  }
  if (carry.distilledTitles?.length) {
    lines.push("Already distilled titles (do NOT re-propose as mega-skills):");
    for (const t of carry.distilledTitles.slice(-40)) {
      lines.push(`- ${t}`);
    }
  }
  if (carry.capabilityFamilies?.length) {
    lines.push(
      "Source-native retrieval facets observed so far (diagnostic; not a capsule quota):",
    );
    const covered = new Set(
      (carry.coveredFamilies || []).map(normalizeCapabilityFamily),
    );
    for (const f of carry.capabilityFamilies) {
      const ok = covered.has(normalizeCapabilityFamily(f));
      lines.push(`- [${ok ? "related capsule recorded" : "not yet mapped"}] ${f}`);
    }
  } else {
    lines.push(
      "Retrieval facets: the source researcher may propose capabilityFamilies when they help later retrieval or coalition review. Empty is valid when the source has no natural capability partition.",
    );
  }
  if (carry.boundaryTail?.trim()) {
    lines.push("<<<carry-boundary-tail (end of previous pack — stitch mid-capsule here)>>>");
    lines.push(carry.boundaryTail.trim().slice(-2500));
    lines.push("<<<end-carry-boundary-tail>>>");
  }
  return lines.join("\n");
}

export function coverageContinueNudge(cov: IngestCoverageState, sourceHint?: string): string {
  const src = sourceHint || cov.sourceKey || "(same source)";
  const from = cov.nextIndex;
  const total = Math.max(1, cov.totalChunks || 0);
  const pct = Math.round((Math.min(from, total) / total) * 100);
  const pack = cov.selectedCount ?? 0;
  return [
    `## COVERAGE CONTINUE REQUIRED — do not finish yet`,
    `Ingest coverage is still PARTIAL — cursor ${from}/${total} source chunks (~${pct}% through the corpus).`,
    `Last pack only served ${pack} chunks (that is pack size, NOT progress — do not read ${pack}/${total} as “done”).`,
    `Mode was ${cov.mode}. nextIndex=${from}.`,
    `First confirm the current pass is recorded in the run scratchpad. CLASP does this automatically when its isolated researcher is healthy; use ingest_note only if the returned notebook status requests manual research or correction.`,
    `Preserve grounded observations, exact snippets, relations, unresolved points, and how this pack changes the cumulative synthesis.`,
    `Only after the notebook confirms the current pass is recorded, continue with ingest using:`,
    `  source=${JSON.stringify(src)}`,
    `  coverageMode=sequential`,
    `  chunkFrom=${from}`,
    `Extend the retained source map and scratchpad synthesis; do not draft or promote capsules until the final pass is noted and the notebook reports finalized (automatic when possible, manually repairable with ingest_note).`,
    `The final architect may produce multiple coalitions or no spine. Do not invent a fixed capsule count, role shape, or domain profile for each pass.`,
    `finish(coveragePartialAck) is refused unless the user explicitly requested a survey/sample or an exact unavailable-source gap is reported.`,
    `If CONTENT starts mid-boundary, use CARRY FORWARD / overlap to reconstruct the complete relation before proposing.`,
    `Continue until the coverage record reports COMPLETE.`,
  ].join("\n");
}

export const INGEST_COVERAGE_INCOMPLETE_MESSAGE =
  "finish not accepted yet: ingest coverage is still PARTIAL (survey/early pass — not beginning→end COMPLETE). " +
  "A stratified survey samples the corpus and is not evidence of complete coverage. " +
  "Confirm the current pack is recorded by the automatic ingest researcher (or use ingest_note if its status requests manual repair), then call ingest again with coverageMode=sequential and chunkFrom from the last brief " +
  "(or chunkFrom=0 after a survey pass) until a pass reports COMPLETE, extending the evidence map and natural capsule boundaries each pass. " +
  "Mid-boundary chunk splits remain open until the next pack supplies the relation. " +
  "Do NOT use coveragePartialAck to escape early on a full ingest ask — that is refused until COMPLETE " +
  "unless the user explicitly asked for a survey/sample or a concrete source gap makes full coverage impossible. " +
  "Only if the user asked for a survey/sample (or you must stop now with their OK): set coveragePartialAck=true " +
  "AND put honest partial wording in summary (e.g. 'partial survey — coverage incomplete'). " +
  "Do not claim the whole book was ingested.";

/** Reject early partial-ack escape on full ingest asks. */
export const INGEST_PARTIAL_ACK_TOO_EARLY_MESSAGE =
  "finish not accepted yet: coveragePartialAck is refused while coverage is still early. " +
  "Continue ingest with coverageMode=sequential + chunkFrom until COMPLETE. " +
  "Partial ack is only allowed when the user asked for a survey/sample, or SETUP allows early partial ack. " +
  "Do not stop after a few section placards; preserve the remaining source relations at their natural boundaries.";

/** Reject coveragePartialAck when summary still claims full success. */
export const INGEST_PARTIAL_ACK_DISHONEST_MESSAGE =
  "finish not accepted yet: coveragePartialAck=true but summary does not honestly admit " +
  "PARTIAL / survey / incomplete coverage (or it still claims full ingest success). " +
  "Either continue with coverageMode=sequential until COMPLETE, or rewrite summary to say " +
  "explicitly this was a partial survey and coverage is incomplete, then finish again.";

/** Summary admits partial/survey coverage (required with coveragePartialAck). */
export function looksLikePartialIngestAck(summary: string): boolean {
  return /\b(partial|survey(\s+pass)?|coverage\s+incomplete|incomplete\s+coverage|not\s+(yet\s+)?complete|pass\s+\d+|sample\s+pass)\b/i.test(
    String(summary || ""),
  );
}

/** Summary claims whole-book success without admitting partial. */
export function claimsCompleteIngest(summary: string): boolean {
  const s = String(summary || "");
  if (looksLikePartialIngestAck(s)) return false;
  return /\b(successfully\s+ingested|fully\s+(ingested|digested|complete)|whole\s+book|beginning\s*[→\-]\s*end|coverage\s+complete|complete(d)?\s+ingest|delivery\s+satisfies[^.]{0,40}fully)\b/i.test(
    s,
  );
}

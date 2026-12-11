// Post-ingest integrity pass for multi-selected capsules.
// Mechanics may normalize safe provenance and exact-atom storage. They never
// choose semantic roles, rewrite source identity, or invent coalition edges.

import { Capsule } from "./capsule";
import { assessCapsuleQuality } from "./quality";
import { durableProvenance, sanitizeExactAtomsForStore } from "./exact";

export interface SanitizePassOpts {
  /** Capsules to sanitize (already loaded). */
  capsules: Capsule[];
  /** Preferred shared source hash (from ingest ledger / user). */
  sourceHash?: string;
  /** Display title for provenance. */
  sourceLabel?: string;
  /** When true, prefer the first role=spine with matching hint as family spine. */
  preferHint?: string;
  /** Optional coverage cursor for actionable re-distill recipes. */
  coverageNextIndex?: number;
  coverageTotalChunks?: number;
  coverageDone?: boolean;
  /** Absolute or display source path for the next ingest RUN. */
  sourcePath?: string;
}

export interface SanitizeIssue {
  id: string;
  title: string;
  code: string;
  message: string;
  severity: "error" | "warn" | "info";
}

export interface SanitizePassResult {
  ok: boolean;
  patched: Capsule[];
  issues: SanitizeIssue[];
  /** Capsules that remain too thin for approve — recommend re-distill against source. */
  needsRedistillIds: string[];
  summary: string;
  spineId?: string;
  /** Copy-ready next steps for the human / next RUN (sanitize itself does not invent content). */
  nextActions: string[];
}

/** Mechanical integrity normalization — no semantic role or edge decisions. */
export function runSanitizePass(opts: SanitizePassOpts): SanitizePassResult {
  const issues: SanitizeIssue[] = [];
  const input = opts.capsules.filter(Boolean);
  if (!input.length) {
    return {
      ok: false,
      patched: [],
      issues: [
        {
          id: "",
          title: "",
          code: "empty",
          message: "no capsules selected",
          severity: "error",
        },
      ],
      needsRedistillIds: [],
      summary: "nothing to sanitize",
      nextActions: [],
    };
  }

  const requestedHash = String(opts.sourceHash || "").trim() || undefined;
  const label =
    String(opts.sourceLabel || "").trim() ||
    String(input[0]?.evidence || "")
      .split(/\n/)
      .find((l) => /^title\s*:/i.test(l))
      ?.replace(/^title\s*:\s*/i, "") ||
    input[0]?.title ||
    "source";

  const patched: Capsule[] = input.map((raw) => {
    const c: Capsule = { ...raw };
    const now = Date.now();

    // An explicit source hash may fill missing provenance, but conflicting
    // identities are evidence for semantic review and must never be voted away.
    if (requestedHash && !String(c.sourceHash || "").trim()) {
      issues.push({
        id: c.id,
        title: c.title,
        code: "source_hash_filled",
        message: `missing sourceHash filled from explicit selection (${requestedHash.slice(0, 12)}…)`,
        severity: "info",
      });
      c.sourceHash = requestedHash;
    } else if (requestedHash && c.sourceHash !== requestedHash) {
      issues.push({
        id: c.id,
        title: c.title,
        code: "source_hash_conflict",
        message: "existing sourceHash differs from the explicit selection; preserved for semantic/user resolution",
        severity: "warn",
      });
    }

    // Provenance without local paths.
    const beforeEv = String(c.evidence || "");
    c.evidence = durableProvenance({
      evidence: beforeEv,
      sourceLabel: label,
      sourceHash: c.sourceHash,
    });
    if (c.evidence !== beforeEv) {
      issues.push({
        id: c.id,
        title: c.title,
        code: "provenance_cleaned",
        message: "evidence normalized (title/sha — no local paths)",
        severity: "info",
      });
    }

    c.exactAtoms = sanitizeExactAtomsForStore(c.exactAtoms);
    c.updatedAt = now;
    return c;
  });

  const needsRedistillIds: string[] = [];
  for (const c of patched) {
    if (!c.reconstructionReceipt) {
      needsRedistillIds.push(c.id);
      issues.push({
        id: c.id,
        title: c.title,
        code: "reconstruction_receipt_missing",
        message:
          "no fresh capsule-only reconstruction receipt; meaning-level repair must run through the semantic receiver",
        severity: "warn",
      });
    }
    const q = assessCapsuleQuality(c, {
      allowScar: !!String(c.experience || "").trim(),
    });
    for (const iss of q.issues.filter((i) => i.severity === "error")) {
      issues.push({
        id: c.id,
        title: c.title,
        code: iss.code,
        message: iss.message,
        severity: "error",
      });
    }
  }

  const unresolved = needsRedistillIds.length;
  const nextActions: string[] = [];
  if (unresolved) {
    const idList = needsRedistillIds.slice(0, 10).join(", ");
    const from =
      typeof opts.coverageNextIndex === "number" && opts.coverageNextIndex >= 0
        ? opts.coverageNextIndex
        : undefined;
    const src =
      String(opts.sourcePath || "").trim() ||
      String(opts.sourceLabel || label || "").trim() ||
      "<source>";
    nextActions.push(
      `Integrity checks do not decide meaning — ${unresolved} capsule(s) need capsule-only reconstruction and source-aware semantic repair.`,
    );
    nextActions.push(
      from != null && opts.coverageDone !== true
        ? `Record the current pack, resume ingest source="${src}" coverageMode=sequential chunkFrom=${from}, finalize the notebook, then repair only receiver-named bands/edges (ids: ${idList}).`
        : `Run reconstruction against source "${src}" for ids: ${idList}; preserve sound bands and repair only named gaps.`,
    );
  } else {
    nextActions.push(
      "Mechanical integrity is clean. Use the semantic mapping/reconstruction controls for any role or coalition change.",
    );
  }
  if (
    typeof opts.coverageTotalChunks === "number" &&
    opts.coverageTotalChunks > 0 &&
    opts.coverageDone !== true
  ) {
    const nxt = opts.coverageNextIndex ?? 0;
    const pct = Math.round((nxt / opts.coverageTotalChunks) * 100);
    nextActions.push(
      `Coverage still incomplete: ${nxt}/${opts.coverageTotalChunks} (${pct}%). Do not approve as a finished book digest.`,
    );
  }

  const summary = [
    `integrity-checked ${patched.length} capsule(s)`,
    requestedHash ? `explicit hash=${requestedHash.slice(0, 12)}… (fill-only)` : null,
    unresolved ? `${unresolved} missing reconstruction receipts` : "all have reconstruction receipts",
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    ok: !issues.some((i) => i.severity === "error"),
    patched,
    issues,
    needsRedistillIds,
    summary,
    spineId: undefined,
    nextActions,
  };
}

/** Large-source heuristic for recommending a sanitize pass after ingest. */
export function shouldRecommendSanitizePass(opts: {
  mode: "auto" | "on" | "off";
  estimatedTokens?: number;
  totalChunks?: number;
  pageCount?: number;
  capsuleCount?: number;
}): boolean {
  if (opts.mode === "off") return false;
  if (opts.mode === "on") return true;
  // The compound ingest/reconstruction pipeline already performs integrity
  // work. Batch size cannot prove that another semantic rewrite is needed.
  return false;
}

export function isSurveyOrPartialIngestAsk(task: string): boolean {
  const t = String(task || "").toLowerCase();
  return /\b(survey|sample\s+pass|partial\s+only|quick\s+look|just\s+a\s+(sample|survey)|coveragepartialack)\b/.test(
    t,
  );
}

/** Full-book / continue-until-complete asks must not escape early via partial ack. */
export function isFullBookIngestAsk(task: string): boolean {
  const t = String(task || "").toLowerCase();
  return /\b(until\s+complete|continue\s+(sequential\s+)?ingest|full\s+(book|ingest|coverage)|complete\s+coverage|whole\s+book|beginning\s*[→\-]\s*end)\b/.test(
    t,
  );
}

export function coverageProgress(opts: {
  nextIndex?: number;
  totalChunks?: number;
  done?: boolean;
}): number {
  if (opts.done) return 1;
  const total = Math.max(0, opts.totalChunks ?? 0);
  if (!total) return 0;
  return Math.min(1, Math.max(0, (opts.nextIndex ?? 0) / total));
}

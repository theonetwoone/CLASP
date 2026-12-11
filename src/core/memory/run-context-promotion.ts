/**
 * 6b, second half — CAPSULES ON THE FLY: the run-context promotion handoff.
 *
 * WHY THIS EXISTS
 *
 * Compaction distils a run into ephemeral capsules and, until now, they died with the run: they were
 * rendered into the warm summary and parked in `latestRunContinuity`, which nothing reads. The one
 * durable path — `self-improvement.ts`'s post-run review — drafts its OWN capsule from the evidence
 * packet, so a finding the run had already articulated in its own words reached the store only if a
 * second model happened to phrase it again.
 *
 * WHAT THIS DOES, AND WHAT IT REFUSES TO DO
 *
 * It takes the MODEL's distilled capsules from a compaction pass (the caller passes exactly those —
 * the deterministic tool-evidence excerpts are never among them, see
 * `CompactionResult.runContextCapsules`) and, for a bounded number per run, runs the tree's OWN
 * promotion gate in the order `self-improvement.ts` established:
 *
 *     assessCapsuleQuality  →  liveReconstructionProbe  →  putById
 *
 * The row is written **pending**. Nothing here can approve: `putById` honours the capsule's own
 * status, and `CapsuleStore.setStatus(..., "approved")` requires a reconstruction receipt plus a
 * human decision through `memory_write`. A capsule that fails the quality gate or the probe produces
 * **nothing**, and says which gate refused it — never a silent skip and never a fabricated receipt.
 *
 * The probe costs a model call (its own default signal is 180 s), so the handoff is explicitly
 * bounded and belongs at the END of a run, not inside the compaction hot path.
 */

import { newCapsuleId, normalizeCapsule, type Capsule, type CapsuleKind, type CapsuleRole } from "./capsule";
import { sanitizeExactAtomsForStore, type ExactAtom } from "./exact";
import { assessCapsuleQuality } from "./quality";
import { liveReconstructionProbe } from "./live-probe";
import type { MemoryBackend } from "./store";
import type { Provider } from "../providers/types";

/**
 * The fields this handoff reads off a compaction capsule.
 *
 * Deliberately structural rather than `import type { EphemeralCapsule } from "../agent/compaction"`:
 * `memory/` must not depend on `agent/` (the dependency runs the other way), and a structural input
 * states exactly what is used instead of inheriting a whole envelope type.
 */
export interface RunContextCandidate {
  continuityId?: string;
  kind: string;
  role?: string;
  title: string;
  cue: string;
  grasp: string;
  enact: string;
  calibration?: { sourceSupported?: string[]; unresolved?: string[]; conflicts?: string[] };
  scar?: string;
  exact?: ExactAtom[];
  relatedIds?: string[];
}

export interface RunContextPromotionContext {
  runId: string;
  /** The compaction pass the capsule came from, when the caller knows it. */
  pass?: number;
  /**
   * The sufficiency question this run CLOSED, when it closed one. Recorded verbatim in the capsule's
   * evidence; never inferred, and absent when nothing was closed.
   */
  closedQuestion?: string;
}

export interface RunContextPromotionSkip {
  title: string;
  reason: string;
}

export interface RunContextPromotionResult {
  considered: number;
  promoted: Array<{ id: string; title: string; basis: string }>;
  skipped: RunContextPromotionSkip[];
}

/** The store surface this handoff needs: the read/merge API plus the explicit by-id write. */
export type RunContextStore = MemoryBackend & {
  putById?: (capsule: Capsule, scope?: "project" | "global") => string;
};

const MAX_TITLE = 240;
const MAX_TEXT = 6_000;
const DEFAULT_MAX_PROMOTIONS = 2;

const squash = (value: unknown, max: number): string =>
  String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

const stringList = (value: unknown, max: number): string[] =>
  Array.isArray(value)
    ? value
        .map((item) => squash(item, 600))
        .filter(Boolean)
        .slice(0, max)
    : [];

function capsuleKindFor(kind: string): CapsuleKind {
  const value = String(kind || "").toLowerCase();
  if (value === "skill" || value === "concept" || value === "experience" || value === "failure") {
    return value;
  }
  return "memory";
}

function capsuleRoleFor(role: string | undefined): CapsuleRole | undefined {
  // The compactor's `role` vocabulary is `spine | state | depth`; the store's is
  // `spine | depth | claim | micro`, and "state" is not a store role. An unmapped role stays ABSENT
  // rather than being renamed into a different meaning.
  return role === "spine" || role === "depth" ? role : undefined;
}

/**
 * Build the store capsule for one run-context candidate.
 *
 * Returns `null` when the candidate cannot be a capsule at all (no cue, grasp or enact — the same
 * emptiness test `compaction.ts`'s own sanitizer applies). Nothing is invented to fill a band: an
 * absent calibration stays absent, so the quality gate judges it as missing rather than satisfied.
 */
export function runContextCapsuleFrom(
  candidate: RunContextCandidate,
  ctx: RunContextPromotionContext,
): Capsule | null {
  const title = squash(candidate.title, MAX_TITLE);
  const cue = squash(candidate.cue, 2_000);
  const grasp = squash(candidate.grasp, MAX_TEXT);
  const enact = String(candidate.enact ?? "").trim().slice(0, MAX_TEXT);
  const scar = String(candidate.scar ?? "").trim().slice(0, MAX_TEXT);
  if (!title || (!cue && !grasp && !enact)) return null;

  const sourceSupported = stringList(candidate.calibration?.sourceSupported, 32);
  const unresolved = stringList(candidate.calibration?.unresolved, 24);
  const conflicts = stringList(candidate.calibration?.conflicts, 16);
  const atoms = sanitizeExactAtomsForStore(candidate.exact).slice(0, 32);
  const steps = enact
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 32);
  const anchors = atoms
    .map((atom) => String(atom.value ?? "").trim())
    .filter(Boolean)
    .slice(0, 6);

  const evidence = [
    `run:${ctx.runId}`,
    ctx.pass ? `compaction pass ${ctx.pass}` : "",
    ctx.closedQuestion ? `closed open question: ${squash(ctx.closedQuestion, 300)}` : "",
    anchors.length ? `anchors: ${anchors.join(" ")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const kind = capsuleKindFor(candidate.kind);
  const now = Date.now();
  return normalizeCapsule({
    id: newCapsuleId(),
    kind,
    title,
    trigger: cue,
    essence: grasp,
    procedure: enact,
    context: "",
    experience: scar,
    // Run-context provenance lives HERE, on the row. The probe's receipt states what it was actually
    // checked against (`retained-source` or `capsule-consistency-only`), and that vocabulary is not
    // widened to say "run-context" — a receipt that mislabels its own basis is worse than a row that
    // states where it came from.
    evidence,
    baseDependencies: [],
    relatedIds: stringList(candidate.relatedIds, 24),
    confidence: 0.6,
    uses: 0,
    wins: 0,
    createdAt: now,
    updatedAt: now,
    status: "pending",
    capsuleHint: `run-context:${squash(candidate.continuityId || title, 120)}`,
    role: capsuleRoleFor(candidate.role),
    sourceSchema: kind === "skill" ? "skill" : kind === "concept" ? "concept" : "procedure",
    exactAtoms: atoms,
    ...(steps.length
      ? {
          b2: {
            shape: "procedure" as const,
            body: enact,
            steps,
            calibration: {
              source_supported: sourceSupported.length
                ? sourceSupported
                : [`Distilled from run ${ctx.runId}`],
              unresolved,
            },
          },
        }
      : {}),
    ...(scar || sourceSupported.length || unresolved.length || conflicts.length
      ? {
          b3: {
            body: [scar, ...conflicts.map((conflict) => `conflict: ${conflict}`)].filter(Boolean).join("\n"),
            sourceSupported,
            unresolved,
          },
        }
      : {}),
  });
}

/**
 * Promote a bounded number of run-context capsules into PENDING store rows.
 *
 * Every refusal is reported with its reason. A candidate the store already holds (same trigger) is
 * not written twice; the cap is counted and the surplus is named, never dropped in silence.
 */
export async function promoteRunContextCapsules(opts: {
  store: RunContextStore;
  provider: Provider;
  candidates: RunContextCandidate[];
  runId: string;
  pass?: number;
  closedQuestion?: string;
  max?: number;
  signal?: AbortSignal;
}): Promise<RunContextPromotionResult> {
  const candidates = Array.isArray(opts.candidates) ? opts.candidates : [];
  const skipped: RunContextPromotionSkip[] = [];
  const promoted: RunContextPromotionResult["promoted"] = [];

  // THE REVERT PROOF'S OWN EXIT. `CLASP_REVERT_RUN_CONTEXT_PROMOTION=1` restores the pre-6b world:
  // every candidate is reported as reverted and NOTHING is written. It lives here, in the write path
  // the acceptance checks drive, so setting it reddens exactly those checks — a switch the checks
  // cannot reach (for instance one at the loop's call site) would prove nothing.
  if (process.env.CLASP_REVERT_RUN_CONTEXT_PROMOTION === "1") {
    return {
      considered: candidates.length,
      promoted: [],
      skipped: candidates.map((candidate) => ({
        title: squash(candidate.title, MAX_TITLE) || "(untitled)",
        reason: "reverted",
      })),
    };
  }

  if (typeof opts.store.putById !== "function") {
    return {
      considered: candidates.length,
      promoted: [],
      skipped: candidates.map((candidate) => ({
        title: squash(candidate.title, MAX_TITLE) || "(untitled)",
        reason: "store has no explicit by-id write path",
      })),
    };
  }

  const cap = Math.max(0, Math.floor(opts.max ?? DEFAULT_MAX_PROMOTIONS));
  const held = new Set(
    opts.store
      .all()
      .filter((row) => row.status !== "rejected")
      .map((row) => String(row.trigger || "").trim().toLowerCase())
      .filter(Boolean),
  );

  for (const candidate of candidates) {
    const title = squash(candidate.title, MAX_TITLE) || "(untitled)";
    if (promoted.length >= cap) {
      skipped.push({ title, reason: `over-cap (max ${cap} per run)` });
      continue;
    }
    const capsule = runContextCapsuleFrom(candidate, {
      runId: opts.runId,
      ...(opts.pass !== undefined ? { pass: opts.pass } : {}),
      ...(opts.closedQuestion ? { closedQuestion: opts.closedQuestion } : {}),
    });
    if (!capsule) {
      skipped.push({ title, reason: "not a capsule: no cue, grasp or enact" });
      continue;
    }
    const cueKey = String(capsule.trigger || "").trim().toLowerCase();
    if (cueKey && held.has(cueKey)) {
      skipped.push({ title, reason: "already in memory with this cue" });
      continue;
    }

    const quality = assessCapsuleQuality(capsule, {
      allowScar: !!capsule.experience,
      deferKeywordTaste: true,
    });
    if (!quality.ok) {
      skipped.push({
        title,
        reason: `quality: ${quality.issues
          .filter((issue) => issue.severity === "error")
          .map((issue) => issue.code)
          .join(", ")
          .slice(0, 160)}`,
      });
      continue;
    }

    const probe = await liveReconstructionProbe(opts.provider, capsule, {
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!probe.ok || !probe.receipt) {
      skipped.push({ title, reason: `probe: ${squash(probe.detail, 160)}` });
      continue;
    }
    /**
     * The receipt is the PROBE's, never a hand-built stub: the quality gate reads
     * `assessmentVersion` and `sourceBasis` off it, and a stub would clear recoverability errors
     * while saying nothing about what was checked (the §4b defect, in the one other place it could
     * be repeated).
     */
    capsule.reconstructionReceipt = probe.receipt;
    opts.store.putById(capsule, "project");
    held.add(cueKey);
    promoted.push({ id: capsule.id, title: capsule.title, basis: probe.receipt.sourceBasis || "unstated" });
  }

  return { considered: candidates.length, promoted, skipped };
}

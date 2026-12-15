// Mechanical capsule integrity checks. Semantic recoverability belongs to the
// fresh receiver + separate judge; fixed lengths, word choices, and counts do
// not decide whether a capsule is good.

import { receiptSupport } from "./reconstruction-receipt";
import { assessLessonSpecificity } from "../context/lesson";
import { Capsule, CapsuleKind, tokenize } from "./capsule";
import { runReconstructionProbes } from "./contract";
import { isLazyPathOnlyExact, isLocalFileLocator } from "./exact";
import { assessSpoilComplete } from "./macro";
import {
  b2HasStructuredPayload,
  isCorruptEnactText,
  isPaddingStep,
  PolymorphicB2,
} from "./schemas";

export interface QualityIssue {
  code: string;
  message: string;
  severity: "error" | "warn";
  /** Band to repair when set (from reconstruction probes). */
  band?: string;
  /** Reconstruction grade when from R-probes. */
  grade?: string;
}

export interface QualityReport {
  ok: boolean;
  issues: QualityIssue[];
  /**
   * What the reconstruction receipt was allowed to do, and why. Reported rather than implied:
   * "the errors were softened" and "there was no receipt" are different states, and a caller
   * that only sees `ok` cannot tell them apart.
   */
  reconstruction?: ReconstructionBypass;
}

export interface ReconstructionBypass {
  /** The receipt may downgrade the recoverability errors. */
  softens: boolean;
  incompleteDemonstration?: boolean;
  /** The receipt names a source it could not consult, on a capsule built from a source. */
  ingestOriginWithoutSource: boolean;
  reason: string;
}

/**
 * THE ONE PLACE that decides whether a receipt may soften a quality error.
 *
 * `!!receipt` was the whole test before this, and it is not a test: the self-improvement path
 * wrote `{schemaVersion: 1, assessedAt, rounds: 1, detail}` by hand — no assessmentVersion, no
 * sourceBasis — and that stub cleared every recoverability error for the capsule it was attached
 * to. So: the receipt must be one this build can read (`assessmentVersion: 2`) and it must SAY
 * what it was checked against (`sourceBasis`). Absent either, nothing is softened and the reason
 * names what was missing.
 */
export function reconstructionBypass(
  receipt: Capsule["reconstructionReceipt"] | undefined,
  opts: { ingestOrigin?: boolean } = {},
): ReconstructionBypass {
  const ingestOriginWithoutSource = opts.ingestOrigin === true && receipt?.sourceBasis === "capsule-consistency-only";
  if (!receipt) {
    return { softens: false, ingestOriginWithoutSource, reason: "no reconstruction receipt" };
  }
  if (receipt.assessmentVersion !== 2) {
    return {
      softens: false,
      ingestOriginWithoutSource,
      reason: "receipt has no assessmentVersion 2 — it records no assessment this build can read",
    };
  }
  if (!receipt.sourceBasis) {
    return {
      softens: false,
      ingestOriginWithoutSource,
      reason: "receipt does not state its sourceBasis — what it was checked against is unknown",
    };
  }
  if (ingestOriginWithoutSource) {
    return {
      softens: false,
      ingestOriginWithoutSource,
      reason: "capsule-consistency-only on an ingest-origin capsule: the source was unavailable",
    };
  }
  // A receiver can explain a method while its required execution is still
  // unverified. Keep the receipt and its limitations, but it cannot waive defects.
  const unsupported = receipt.demonstrations?.find(item => item.status !== "supported" ||
    (item.probe.executionRequired && (item.execution !== "executed" || !item.executionLaneAuthorized || !item.artifacts?.length)));
  // A v2 assessment without a demonstration remains valid for the older
  // prose checks. Training eligibility always requires a positive demonstration.
  if (!unsupported && receipt.demonstrations?.length && receiptSupport(receipt) !== "supported") return {
    softens:false, ingestOriginWithoutSource, incompleteDemonstration:true,
    reason:"No complete demonstrated reconstruction is available."
  };
  if (unsupported) return { softens: false, ingestOriginWithoutSource, incompleteDemonstration: true,
    reason: "Reconstruction includes a deficient or unverified demonstration (" + unsupported.probe.id + ")." };
  return {
    softens: true,
    ingestOriginWithoutSource,
    reason: `fresh-receiver reconstruction against ${receipt.sourceBasis}`,
  };
}

const HONESTY_GAP =
  /\b(not explicitly|not (?:specified|mentioned|stated)|listed but|unclear whether|whether .{0,40} (?:should|is|are)|ambigu|unresolved|does not (?:say|specify|mention)|source does not)\b/i;

const STEERING_ASSERT =
  /\b(use|apply|include|exclude|require|must|always|never|set|choose|accept|reject|start with|begin with|treat as)\b/i;

/** Strip honesty metadata so we only inspect active steering text. */
function steeringBandsText(opts: {
  trigger?: string;
  essence?: string;
  procedure?: string;
  steps?: string[];
}): string {
  const steps = (opts.steps || []).join("\n");
  let procedure = String(opts.procedure || "");
  procedure = procedure
    .replace(/\n*calibration:[\s\S]*$/i, "")
    .replace(/\n*uncertainty:[\s\S]*$/i, "")
    .replace(/\n*inferences:[\s\S]*$/i, "");
  return [opts.trigger, opts.essence, steps, procedure].filter(Boolean).join("\n");
}

function honestyGapLines(capsule: {
  procedure?: string;
  b2?: PolymorphicB2;
  exactAtoms?: Capsule["exactAtoms"];
}): string[] {
  const lines: string[] = [];
  const b2 = capsule.b2;
  for (const u of b2?.uncertainty || []) lines.push(String(u));
  for (const u of b2?.calibration?.unresolved || []) lines.push(String(u));
  for (const a of capsule.exactAtoms || []) {
    if (a.kind === "uncertainty") lines.push(String(a.value || ""));
  }
  const proc = String(capsule.procedure || "");
  const unc = proc.match(/\nuncertainty:\s*([\s\S]*?)(?=\n(?:inferences|calibration):|\s*$)/i);
  if (unc) {
    for (const line of unc[1].split(/\n/)) {
      const t = line.replace(/^\s*[-*]\s*/, "").trim();
      if (t) lines.push(t);
    }
  }
  const unr = proc.match(
    /\nunresolved:\s*([\s\S]*?)(?=\n(?:uncertainty|inferences|source_supported|calibration):|\s*$)/i,
  );
  if (unr) {
    for (const line of unr[1].split(/\n/)) {
      const t = line.replace(/^\s*[-*]\s*/, "").trim();
      if (t) lines.push(t);
    }
  }
  return lines.map((l) => l.trim()).filter(Boolean);
}

/** Pull source-language subject phrases without a domain vocabulary. */
function gapSubjects(gap: string): string[] {
  const g = gap.toLowerCase();
  const out: string[] = [];
  for (const match of g.matchAll(/["“'‘]([^"”'’]{2,48})["”'’]/g)) {
    const t = String(match[1] || "").trim();
    if (t && !out.includes(t)) out.push(t);
  }
  const whether = g.match(/\b(?:whether|if)\s+([^,.;:]{2,48}?)\s+(?:should|is|are|must|needs|was|were)\b/i);
  if (whether) {
    const t = whether[1].trim().toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 6);
}

/**
 * Self-contradiction only: honesty admits ambiguity, steering asserts it.
 * Not a source oracle — we never claim to know what the PDF said.
 */
export function detectHonestySteeringContradiction(
  capsule: {
    trigger?: string;
    essence?: string;
    procedure?: string;
    b2?: PolymorphicB2;
    exactAtoms?: Capsule["exactAtoms"];
  },
  b2?: PolymorphicB2,
): string | null {
  const gaps = honestyGapLines({ ...capsule, b2: b2 || capsule.b2 });
  if (!gaps.length) return null;
  const steering = steeringBandsText({
    trigger: capsule.trigger,
    essence: capsule.essence,
    procedure: capsule.procedure,
    steps: (b2 || capsule.b2)?.steps,
  });
  if (!steering.trim()) return null;

  for (const gap of gaps) {
    if (!HONESTY_GAP.test(gap)) continue;
    for (const subject of gapSubjects(gap)) {
      const esc = subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      const near = new RegExp(
        `(.{0,48}\\b${esc}\\b.{0,48})`,
        "i",
      );
      const m = steering.match(near);
      if (!m) continue;
      const window = m[1];
      if (STEERING_ASSERT.test(window)) {
        return (
          `Honesty registers uncertainty about "${subject}", but Cue/Grasp/Enact asserts it ` +
          `(e.g. heat/add/use). Keep the gap in uncertainty/unresolved — do not resolve it in active steps. ` +
          `Gap: ${gap.slice(0, 140)}`
        );
      }
    }
  }
  return null;
}

/**
 * Completeness / reconstructability check for promote or write.
 * Structural corruption and unsafe provenance are hard failures. Size,
 * wording, counts, and domain-taste heuristics are warnings; a fresh receiver
 * and semantic judge own reconstruction acceptance.
 */
export function assessCapsuleQuality(
  capsule: Pick<
    Capsule,
    | "kind"
    | "title"
    | "trigger"
    | "essence"
    | "procedure"
    | "experience"
    | "evidence"
    | "reconstructionContract"
    | "role"
    | "sourceSchema"
    | "embodimentRequired"
    | "b2"
    | "b3"
    | "exactAtoms"
  >,
  opts: {
    allowScar?: boolean;
    requireEnactForSkill?: boolean;
    /** When true (brain judgment on), keyword taste probes are warn-only. */
    deferKeywordTaste?: boolean;
    /**
     * Sequential corpus depth card — part of a chunked source, not a standalone essay.
     * Thin-enact / paraphrase become warn when ≥1 real step + Exact exist.
     */
    corpusPartTrust?: boolean;
    /**
     * The capsule's reconstruction receipt, JUDGED HERE rather than trusted as a caller's
     * boolean. A receipt may soften the recoverability errors (not the hard ones) only when it
     * is one this build can read: `assessmentVersion: 2`, and a `sourceBasis` that says what it
     * was checked against. A v1 stub, or a receipt that does not state its basis, is not
     * evidence of anything and softens nothing.
     */
    reconstructionReceipt?: Capsule["reconstructionReceipt"];
    /**
     * Whether this capsule was built FROM a source. A `capsule-consistency-only` receipt means
     * the source was unavailable and the capsule was checked against itself, so for an
     * ingest-origin capsule it is not merely weak evidence — it is the exact claim the capsule
     * cannot support, and the report says `ok: false` because of it.
     */
    ingestOrigin?: boolean;
  } = {},
): QualityReport {
  const issues: QualityIssue[] = [];
  const kind = capsule.kind as CapsuleKind;
  const requireEnact = opts.requireEnactForSkill !== false;
  const b2 = capsule.b2 as PolymorphicB2 | undefined;
  const schema = capsule.sourceSchema;

  if (!String(capsule.title ?? "").trim()) {
    issues.push({ code: "no_title", message: "title is required", severity: "error" });
  }
  if (!String(capsule.trigger ?? "").trim()) {
    issues.push({
      code: "no_cue",
      message: "Cue (trigger) is required — when does this fire?",
      severity: "error",
    });
  }
  if (!String(capsule.essence ?? "").trim()) {
    issues.push({
      code: "no_grasp",
      message: "Grasp (essence) is required — what can you now do/decide/avoid?",
      severity: "error",
    });
  }

  if (requireEnact && kind === "skill" && !String(capsule.procedure ?? "").trim()) {
    issues.push({
      code: "skill_no_enact",
      message: "skill capsules need Enact (procedure) — how to do/teach the moves",
      severity: "error",
      band: "B2",
    });
  }

  // Cue must be a situation signature / activation contract, not a noun-pile topic label.
  {
    const cue = String(capsule.trigger ?? "").trim();
    const situationCue =
      /\b(when|if|after|before|while|during|need(?:ing)?|building|want(?:ing)?|must|should|trying|about to|activate)\b/i.test(
        cue,
      ) || /[.!?:]/.test(cue);
    if (
      (kind === "skill" || kind === "concept") &&
      cue.length > 0 &&
      cue.length < 120 &&
      !situationCue &&
      cue.split(/\s+/).length >= 3
    ) {
      issues.push({
        code: "cue_topic_label",
        message:
          "Cue is an activation contract (when to fire + identity + exclusions) — not a noun-pile topic label",
        severity: "warn",
        band: "B0",
      });
    }
  }

  const enactText = String(capsule.procedure ?? "");
  if (isCorruptEnactText(enactText)) {
    issues.push({
      code: "b2_corrupt_object_string",
      message:
        "Enact (B2) is corrupt ([object Object]) — repair steps as real text before promote/approve",
      severity: "error",
      band: "B2",
    });
  } else if (
    Array.isArray(b2?.steps) &&
    b2!.steps!.some((s) => isCorruptEnactText(String(s ?? "")))
  ) {
    issues.push({
      code: "b2_corrupt_steps",
      message: "B2 steps contain [object Object] — coerce step objects to text before promote",
      severity: "error",
      band: "B2",
    });
  }

  // Skills: prefer structured procedure B2 (steps), not a lone essay paragraph.
  if (kind === "skill" && String(capsule.procedure ?? "").trim()) {
    const structured =
      b2HasStructuredPayload(b2) ||
      (b2?.shape === "procedure" && (b2.steps?.length ?? 0) >= 1);
    const paragraphOnly =
      !/\n/.test(capsule.procedure) &&
      !/^\s*\d+[.)]/.test(capsule.procedure) &&
      capsule.procedure.length > 120 &&
      !structured;
    if (paragraphOnly) {
      issues.push({
        code: "skill_b2_unstructured",
        message:
          "skill Enact should be structured B2 (steps / procedure shape) — not a single paragraph dump",
        severity: "warn",
        band: "B2",
      });
    }

    // Thin Enact = rushed distill. Quality over speed.
    const stepTexts: string[] = Array.isArray(b2?.steps)
      ? b2!.steps!.map((s) => String(s ?? "").trim()).filter(Boolean)
      : String(capsule.procedure)
          .split(/\n/)
          .map((l) => l.replace(/^\s*\d+[.)]\s*/, "").replace(/^\s*[-*]\s*/, "").trim())
          .filter((l) => l.length > 0);
    // Calibration/uncertainty lines are honesty metadata — not enact steps.
    // Numeric padding ("2","7") never counts as a real step.
    const realSteps = stepTexts.filter(
      (s) =>
        s.length >= 24 &&
        !isPaddingStep(s) &&
        !/^(calibration|source_supported|unresolved|uncertainty|inferences)\s*:?\s*$/i.test(s) &&
        !/^source_supported\s*:/i.test(s),
    );
    const enactLen = String(capsule.procedure ?? "").trim().length;
    const calOnly =
      !b2?.steps?.length &&
      /calibration\s*:/i.test(String(capsule.procedure ?? "")) &&
      !/^\s*\d+[.)]/m.test(String(capsule.procedure ?? ""));
    if (calOnly) {
      issues.push({
        code: "enact_is_calibration_only",
        message:
          "Enact was stuffed into calibration — put executable steps in b2.steps (or numbered procedure). " +
          "calibration.source_supported is endpoints/gaps, not the method itself",
        severity: "error",
        band: "B2",
      });
    } else if (!b2HasStructuredPayload(b2) && realSteps.length === 0 && enactLen < 120) {
      issues.push({
        code: "skill_enact_thin",
        message:
          "skill Enact does not yet preserve an executable observation/action/checkpoint or other reconstructable transition. " +
          "Repair the missing generative structure from the source; do not pad it to a target length or step count",
        severity: "warn",
        band: "B2",
      });
    } else if (realSteps.length >= 2) {
      const avg = realSteps.reduce((n, s) => n + s.length, 0) / realSteps.length;
      if (avg < 36) {
        issues.push({
          code: "skill_enact_shallow",
          message:
            "skill Enact steps are shallow one-liners — add checkpoints / failure modes / concrete values from the source",
          severity: "warn",
          band: "B2",
        });
      }
    }
  }

  // Narrative spines: need beats, not paragraph-only procedure.
  // Craft/family spines (instrumental manuals) use procedure steps like skills — not story beats.
  if (
    schema === "narrative" &&
    String(capsule.procedure ?? "").trim()
  ) {
    const hasBeats = (b2?.beats?.length ?? 0) >= 2 || b2?.shape === "narrative";
    if (!hasBeats && !b2HasStructuredPayload(b2)) {
      issues.push({
        code: "narrative_b2_no_beats",
        message:
          "narrative spine Enact needs B2 beats (named acts/movements) — not a paragraph-only procedure",
        severity: "warn",
        band: "B2",
      });
    }
  }
  if (schema === "formal" && String(capsule.procedure ?? "").trim()) {
    const hasFormal =
      (b2?.formalSteps?.length ?? 0) >= 2 ||
      b2?.shape === "formal" ||
      b2HasStructuredPayload(b2);
    if (!hasFormal && !/\n/.test(capsule.procedure) && capsule.procedure.length > 100) {
      issues.push({
        code: "formal_b2_unstructured",
        message: "formal Enact may need explicit formalSteps for reliable reconstruction",
        severity: "warn",
        band: "B2",
      });
    }
  }

  // B3 is calibration, not an experience-only slot. Source-supported
  // boundaries, variants, counterexamples, terminal states, and epistemic
  // tags are valid during ingest; lived outcomes should simply be labelled.

  const evidence = String(capsule.evidence ?? "").trim();
  // Long prose without provenance keys → warn. Structured title/site/page/sha is fine.
  if (
    evidence.length > 500 &&
    !/^(https?:\/\/|sha256:|title:|site:|book:|page:)/im.test(evidence) &&
    !/\n\s*(title|site|book|page|sha256|anchors?)\s*:/i.test(evidence)
  ) {
    issues.push({
      code: "anchor_is_prose",
      message:
        "evidence is optional durable provenance (title/site/page/https/sha256) — " +
        "put reconstructable Exact content in exactAtoms, not chapter dumps",
      severity: "warn",
      band: "E",
    });
  }
  if (isLocalFileLocator(evidence)) {
    issues.push({
      code: "local_path_forbidden",
      message:
        "evidence must NOT store a local file path — that invites lazy reopen of the source " +
        "(same failure mode as raiding the benchmark folder). Use title/site/page/https/sha256 only; " +
        "Cue/Grasp/Enact + Exact must stand alone after the file is moved or deleted",
      severity: "error",
      band: "E",
    });
  }

  // Path-only "anchor" is lazy: technique capsules need Exact atoms (+ peers), not just a PDF path.
  // Media path capsules are exempt — pixels stay on disk; E holds source_anchor/checksum.
  const mediaPathExempt =
    (capsule.exactAtoms || []).some((a) => a.kind === "source_anchor") &&
    (capsule.embodimentRequired === true ||
      /^Media anchor/i.test(String(capsule.title ?? "")) ||
      (kind === "memory" && capsule.sourceSchema === "procedure"));
  const needsRichExact =
    !mediaPathExempt &&
    (kind === "skill" || kind === "concept") &&
    (String(capsule.procedure ?? "").trim().length >= 40 ||
      (capsule.b2 && Object.keys(capsule.b2).length > 0));
  if (
    needsRichExact &&
    isLazyPathOnlyExact({
      evidence,
      exactAtoms: capsule.exactAtoms,
    })
  ) {
    issues.push({
      code: "lazy_path_only_anchor",
      message:
        "Exact is path-only laziness — add exactAtoms (quote/snippet/formula/threshold/citation) " +
        "so the capsule works after the source file is deleted; use relatedIds for peer context. " +
        "Provenance may name the book/site/page — never a local disk path",
      severity: "error",
      band: "E",
    });
  }

  // B3 and Exact requirements are source-relative. The fresh receiver/judge
  // identifies missing calibration or exactness without count/length quotas.
  {
    const atoms = capsule.exactAtoms || [];
    const hasCitation = atoms.some(
      (a) =>
        a.kind === "citation" ||
        (a.kind === "source_anchor" && String(a.value || "").trim().length > 0),
    );
    for (const a of atoms) {
      if (a.kind !== "formula") continue;
      if (a.sourceRef && String(a.sourceRef).trim()) continue;
      if (hasCitation) continue;
      const v = String(a.value || "");
      // Length + operator heuristic only — not domain keywords.
      const ops = (v.match(/[+\−\-=≈]/g) || []).length;
      if (v.length >= 24 && ops >= 2) {
        issues.push({
          code: "formula_uncited_derived",
          message:
            "Exact formula looks reconstructed without citation/sourceRef — " +
            "use kind=inference (or label derived) for control models you built; " +
            "keep kind=formula for verbatim source equations with citation",
          severity: "warn",
          band: "E",
        });
        break;
      }
    }
  }

  // Narrow poison check: honesty fields admit a gap, but Cue/Grasp/Enact assert it.
  // Does NOT judge source fidelity (too wide without the PDF) — only self-contradiction.
  {
    const poison = detectHonestySteeringContradiction(capsule, b2);
    if (poison) {
      issues.push({
        code: "honesty_contradicts_steering",
        message: poison,
        severity: "error",
        band: "B2",
      });
    }
  }

  // Double numbering ("1. 1. Fry…") breaks step indexing — mechanical, not fidelity.
  {
    const steps = Array.isArray(b2?.steps) ? b2!.steps! : [];
    const proc = String(capsule.procedure ?? "");
    const doubled =
      steps.some((s) => /^(?:\d+[.)]\s*){2,}/.test(String(s ?? "").trim())) ||
      /(?:^|\n)\s*(?:\d+[.)]\s*){2,}\S/.test(proc);
    if (doubled) {
      issues.push({
        code: "double_step_numbering",
        message:
          "Enact steps are double-numbered (e.g. '1. 1. …') — emit bare step text in b2.steps; flatten adds numbering once",
        severity: "error",
        band: "B2",
      });
    }
  }

  if (kind === "failure") {
    const lessonReport = assessLessonSpecificity(
      String(capsule.essence ?? ""),
      String(capsule.experience ?? capsule.procedure ?? "").trim() ||
        `failure cue: ${String(capsule.trigger ?? "").trim()}`,
    );
    for (const li of lessonReport.issues) {
      if (li.code === "lesson_no_because" || li.code === "lesson_because_thin") continue;
      issues.push({
        code: li.code,
        message: li.message,
        severity: li.severity === "error" ? "error" : "warn",
      });
    }
  }

  const probes = runReconstructionProbes(capsule);
  for (const pi of probes.issues) {
    issues.push({
      code: pi.code,
      message: pi.message,
      severity: pi.severity,
      band: pi.band,
      grade: pi.grade,
    });
  }

  if (schema === "narrative" && capsule.role === "spine") {
    if (!assessSpoilComplete(String(capsule.essence ?? ""), String(capsule.trigger ?? ""))) {
      issues.push({
        code: "macro_spoil_incomplete",
        message:
          "narrative spine failed spoil-complete probe — shorten Grasp (B1) to stakes+shape, not chapter dump",
        severity: "warn",
        band: "B1",
      });
    }
  } else if (capsule.role === "spine" && schema !== "narrative") {
    if (!assessSpoilComplete(String(capsule.essence ?? ""), String(capsule.trigger ?? ""))) {
      issues.push({
        code: "family_spine_grasp_loose",
        message:
          "family spine Grasp should name stakes/shape of the technique domain — tighten the opening boil",
        severity: "warn",
        band: "B1",
      });
    }
  }

  if (capsule.embodimentRequired && kind === "skill" && !String(capsule.procedure ?? "").trim()) {
    issues.push({
      code: "embodiment_needs_enact",
      message: "embodiment-required skill needs Enact (B2) — bike limit: text alone is not enough",
      severity: "error",
      band: "B2",
    });
  }

  /**
   * THE PROOF GATE (final-push §4b). A receipt that softens errors is a claim that a fresh
   * receiver rebuilt this capsule; the claim is only as good as what the receipt records.
   */
  const reconstruction = reconstructionBypass(opts.reconstructionReceipt, {
    ingestOrigin: opts.ingestOrigin === true,
  });
  const receiptHardErrors = new Set([
    "no_title",
    // Routability, not recoverability: a capsule with no cue or no grasp cannot be found or
    // used by ANY receiver, so a passing reconstruction says nothing about these two.
    "no_cue",
    "no_grasp",
    "b2_corrupt_object_string",
    "b2_corrupt_steps",
    "double_step_numbering",
  ]);
  const resolvedIssues = reconstruction.softens
    ? issues.map((issue) =>
        issue.severity === "error" && !receiptHardErrors.has(issue.code)
          ? { ...issue, severity: "warn" as const }
          : issue,
      )
    : issues;
  /**
   * Not a softened issue and not a hint: an ingest-origin capsule whose receipt admits the
   * source was never available is a source claim nobody checked, and the report refuses it
   * whatever the capsule's own prose looks like.
   */
  const sourceFidelityIssues: QualityIssue[] =
    reconstruction.ingestOriginWithoutSource
      ? [
          {
            code: "source_fidelity_unverified",
            message:
              "ingest-origin capsule with a capsule-consistency-only receipt — the source was unavailable, so nothing here was checked against it",
            severity: "error" as const,
          },
        ]
      : [];
  const allIssues = [...resolvedIssues, ...sourceFidelityIssues];
  if (receiptSupport(opts.reconstructionReceipt) === "deficient") allIssues.push({
    severity: "error", code: "reconstruction_deficient", message: "A reconstruction test failed. Repair the claim or supply new evidence before approval.",
  });
  else if (reconstruction.incompleteDemonstration) allIssues.push({
    severity: "warn", code: "reconstruction_unverified", message: reconstruction.reason,
  });
  const ok = !allIssues.some((i) => i.severity === "error");
  return { ok, issues: allIssues, reconstruction };
}

/**
 * New drafts start from a neutral prior. Heuristic warning counts and prose
 * shape are not evidence of semantic reliability; reconstruction receipts and
 * subsequent verified outcomes carry that information separately.
 */
export function initialConfidenceFromQuality(_result: {
  ok: boolean;
  issues: Array<{ severity: string }>;
}): number {
  return 0.6;
}

/**
 * Steering after a partial/failed quality check — additive patch, not destroy-and-rewrite.
 */
export function formatSurgicalRepairGuidance(opts: {
  acceptedCount: number;
  proposalId?: string;
  failures: Array<{ title: string; errors: string[] }>;
}): string {
  const lines = [
    "# SURGICAL CAPSULE REPAIR — additive, not a rewrite",
    opts.acceptedCount > 0
      ? `PARTIAL ACCEPT: ${opts.acceptedCount} draft(s) already saved` +
        (opts.proposalId ? ` in proposal ${opts.proposalId}` : "") +
        ". Do NOT destroy or resubmit rewritten versions of those."
      : "No drafts accepted yet — patch the failing bands only; keep every good field.",
    "For EACH failing title below:",
    "  • KEEP Cue / Grasp / Enact / Exact / calibration / sliceIdentity that already work",
    "  • ONLY change the named band(s) — surgical patch, not a full rewrite",
    "  • Do NOT rewrite from scratch, drop Exact atoms, or invent new claims",
    "  • If missing slice identity: add coversFamilies + sliceIdentity (sourceRef · owns capability)",
    "Then memory_propose again with the repaired capsules (same sourceHash).",
    "Already-accepted titles: omit them, or resubmit unchanged — never thrash them.",
    "",
    "## Failures (patch only these)",
  ];
  for (const f of opts.failures.slice(0, 16)) {
    lines.push(`- ${f.title}`);
    for (const e of f.errors.slice(0, 6)) lines.push(`    → ${e}`);
  }
  if (opts.failures.length > 16) {
    lines.push(`… and ${opts.failures.length - 16} more`);
  }
  return lines.join("\n");
}

export function essenceSourceOverlap(essence: string, sourceSample: string): number {
  const et = new Set(tokenize(essence));
  const st = new Set(tokenize(sourceSample));
  if (!et.size || !st.size) return 0;
  let inter = 0;
  for (const t of et) if (st.has(t)) inter += 1;
  return inter / et.size;
}
